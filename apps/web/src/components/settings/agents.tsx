'use client'

import { useState } from 'react'
import type { RecommendedField } from '@agency/db/queries'
import { grantOffered, noGrantOffered } from '../../lib/helper-grants'
import { toast } from '../toast/toast'

/**
 * Settings → Agents (PROMPT.md §7).
 *
 * A row here becomes a subagent the main agent can delegate to, at the start
 * of the next turn. Four fields reach the SDK — description, prompt, tools,
 * model — and the narrowing is enforced in the worker against a frozen
 * whitelist, because `AgentDefinition` also accepts `permissionMode` and a
 * settings form must never be a route to `bypassPermissions`.
 *
 * The description is the field people get wrong, so the form says what it is
 * for: the MODEL reads it to decide when to delegate. A vague one produces a
 * subagent that is either never used or used for everything.
 *
 * Since 2026-10-23 chat hands a helper work at once, with no card, so this
 * panel also offers the recommended versions of the four seeded helpers
 * (`seed/agents.json`) to a database whose rows the seed never updates, and
 * says when a helper's slug is one the worker now skips.
 */

export interface AgentView {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly systemPrompt: string
  readonly tools: readonly string[]
  readonly model: string | null
  readonly enabled: boolean
  /** Its slug is one of the CLI's own agent types or its delegation tool: the worker never offers it. */
  readonly reserved: boolean
  /** How it differs from its recommended version; null when it is not one of the four, [] when it is that version. */
  readonly recommendedDiff: readonly RecommendedField[] | null
}

/** One of the four recommended helpers this org has no row for. */
export interface MissingRecommended {
  readonly slug: string
  readonly name: string
  readonly enabled: boolean
}

const FIELD_WORDS: Readonly<Record<RecommendedField, string>> = {
  description: 'description',
  instructions: 'instructions',
  tools: 'tools',
  model: 'model',
}

/** "instructions and tools", "description, instructions, tools and model". */
function fieldList(fields: readonly RecommendedField[]): string {
  const words = fields.map((f) => FIELD_WORDS[f])
  return words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`
}

const MODELS = ['inherit', 'haiku', 'sonnet', 'opus', 'fable'] as const

export function AgentsPanel({
  agents,
  missingRecommended,
  availableTools,
  canWrite,
}: {
  agents: readonly AgentView[]
  /** The recommended helpers this org has no row for, offered with "Add the recommended helpers". */
  readonly missingRecommended: readonly MissingRecommended[]
  /** Every tool name the agent could grant — the app's own plus every enabled connector's. */
  readonly availableTools: readonly string[]
  canWrite: boolean
}) {
  const [editing, setEditing] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})

  const act = async (id: string, run: () => Promise<Response>, done: string): Promise<void> => {
    setBusy(id)
    setErrors((e) => ({ ...e, [id]: '' }))
    try {
      const res = await run()
      if (!res.ok) {
        // The recommended routes answer `{ error: <code>, message }`; the older ones `{ error: <sentence> }`.
        const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string }
        setErrors((e) => ({ ...e, [id]: body.message ?? body.error ?? 'That did not work.' }))
        return
      }
      toast.afterReload(done)
      window.location.reload()
    } catch {
      setErrors((e) => ({ ...e, [id]: 'The request did not complete. Try again.' }))
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <div className="rows">
        {agents.length === 0 ? (
          <p className="muted" style={{ fontSize: 13.5 }}>No agents defined.</p>
        ) : null}

        {agents.map((a) =>
          editing === a.id ? (
            <AgentForm
              key={a.id}
              agent={a}
              availableTools={availableTools}
              onCancel={() => setEditing(null)}
            />
          ) : (
            <div key={a.id} className="row-card">
              <div className="row-head">
                <div>
                  <strong>{a.name}</strong>
                  <code className="tag">{a.slug}</code>
                  {a.model ? <span className="tag">{a.model}</span> : null}
                  {a.enabled ? (
                    <span className="tag on">enabled</span>
                  ) : (
                    <span className="tag">disabled</span>
                  )}
                  {a.recommendedDiff !== null && a.recommendedDiff.length === 0 ? (
                    <span className="tag">recommended version</span>
                  ) : null}
                </div>
                {canWrite ? (
                  <div className="row-actions">
                    {a.reserved ? null : (
                      <button type="button" onClick={() => setEditing(a.id)} disabled={busy === a.id}>
                        Edit
                      </button>
                    )}
                    {a.reserved && !a.enabled ? null : (
                      <button
                        type="button"
                        disabled={busy === a.id}
                        onClick={() =>
                          void act(
                            a.id,
                            () =>
                              fetch(`/api/agents/${a.id}`, {
                                method: 'PATCH',
                                headers: { 'content-type': 'application/json' },
                                body: JSON.stringify({ enabled: !a.enabled }),
                              }),
                            a.enabled ? `The ${a.slug} agent is disabled.` : `The ${a.slug} agent is enabled.`,
                          )
                        }
                      >
                        {a.enabled ? 'Disable' : 'Enable'}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy === a.id}
                      onClick={() => {
                        if (!window.confirm(`Remove the "${a.slug}" agent?`)) return
                        void act(a.id, () => fetch(`/api/agents/${a.id}`, { method: 'DELETE' }), `The ${a.slug} agent is removed.`)
                      }}
                    >
                      Remove
                    </button>
                  </div>
                ) : null}
              </div>

              {a.reserved ? (
                <div className="err-line">
                  “{a.slug}” is now the name of one of Claude Code&rsquo;s own agent types or of its
                  delegation tool, so chat never offers this helper. Remove it and add it again under
                  another slug.
                </div>
              ) : null}
              {!a.reserved && a.enabled && noGrantOffered(a.tools, availableTools) ? (
                <div className="err-line">
                  None of the tools it is given is on offer now — a connector switched off or removed — so
                  chat does not offer this helper. Edit it to give it another.
                </div>
              ) : null}
              <div className="muted" style={{ fontSize: 12.5 }}>{a.description}</div>
              <div style={{ fontSize: 12, marginTop: 6 }}>
                {a.tools.length > 0 ? (
                  a.tools.map((t) => (
                    <code key={t} className="tag">
                      {t}
                      {grantOffered(t, availableTools) ? null : ' (not on offer now)'}
                    </code>
                  ))
                ) : (
                  <span className="muted">
                    No tools listed, so it has every tool chat has — the agency&rsquo;s and every enabled
                    connector&rsquo;s — except handing work on, which no helper can do.
                  </span>
                )}
              </div>
              {a.recommendedDiff !== null && a.recommendedDiff.length > 0 ? (
                <div style={{ fontSize: 12.5, marginTop: 8 }}>
                  <span className="muted">
                    This is one of the recommended helpers, and its {fieldList(a.recommendedDiff)}{' '}
                    {a.recommendedDiff.length === 1 ? 'differs' : 'differ'} from the recommended version.
                  </span>
                  {canWrite ? (
                    <button
                      type="button"
                      style={{ marginLeft: 8 }}
                      disabled={busy === a.id}
                      onClick={() => {
                        if (
                          !window.confirm(
                            `Replace the ${a.slug} helper's ${fieldList(a.recommendedDiff ?? [])} with the recommended version? ` +
                              'Its name, and whether it is on, stay as they are. Any edits the team made to those fields are lost.',
                          )
                        ) {
                          return
                        }
                        void act(
                          a.id,
                          () => fetch(`/api/agents/${a.id}/recommended`, { method: 'POST' }),
                          `The ${a.slug} helper is now the recommended version.`,
                        )
                      }}
                    >
                      Update to the recommended version
                    </button>
                  ) : null}
                </div>
              ) : null}
              {errors[a.id] ? <div className="err-line">{errors[a.id]}</div> : null}
            </div>
          ),
        )}
      </div>

      {canWrite && missingRecommended.length > 0 ? (
        <div className="row-card" style={{ marginTop: 16 }}>
          <div style={{ fontSize: 13 }}>
            {missingRecommended.length === 1 ? 'One recommended helper is' : `${missingRecommended.length} recommended helpers are`}{' '}
            not here: {missingRecommended.map((m) => `${m.name} (switched ${m.enabled ? 'on' : 'off'} when added)`).join(', ')}.
          </div>
          <div className="row-actions" style={{ marginTop: 8 }}>
            <button
              type="button"
              disabled={busy === 'recommended'}
              onClick={() =>
                void act(
                  'recommended',
                  () => fetch('/api/agents/recommended', { method: 'POST' }),
                  missingRecommended.length === 1 ? 'The recommended helper is added.' : 'The recommended helpers are added.',
                )
              }
            >
              Add the recommended helpers
            </button>
          </div>
          {errors['recommended'] ? <div className="err-line">{errors['recommended']}</div> : null}
        </div>
      ) : null}

      {canWrite ? (
        adding ? (
          <AgentForm availableTools={availableTools} onCancel={() => setAdding(false)} />
        ) : (
          <button type="button" style={{ marginTop: 16 }} onClick={() => setAdding(true)}>
            Add an agent
          </button>
        )
      ) : (
        <p className="muted" style={{ fontSize: 12.5, marginTop: 16 }}>
          Only an owner can add or change an agent.
        </p>
      )}
    </>
  )
}

function AgentForm({
  agent,
  availableTools,
  onCancel,
}: {
  agent?: AgentView
  availableTools: readonly string[]
  onCancel: () => void
}) {
  const [slug, setSlug] = useState(agent?.slug ?? '')
  const [name, setName] = useState(agent?.name ?? '')
  const [description, setDescription] = useState(agent?.description ?? '')
  const [prompt, setPrompt] = useState(agent?.systemPrompt ?? '')
  const [tools, setTools] = useState<string[]>([...(agent?.tools ?? [])])
  const [model, setModel] = useState(agent?.model ?? 'sonnet')
  const [enabled, setEnabled] = useState(agent?.enabled ?? false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // A tool it was given that is not on offer now — a connector switched off,
  // a tool renamed — is still listed, so it can be unticked: a list that
  // kept it unseen would be refused on save with no way to remove it.
  const shownTools = [...availableTools, ...(agent?.tools ?? []).filter((t) => !availableTools.includes(t))]

  const submit = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const payload = { name, description, systemPrompt: prompt, tools, model, enabled }
      const res = await fetch(agent ? `/api/agents/${agent.id}` : '/api/agents', {
        method: agent ? 'PATCH' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(agent ? payload : { ...payload, slug }),
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        setError(body.error ?? 'That did not work.')
        return
      }
      toast.afterReload(agent ? 'Agent saved.' : 'Agent added.')
      window.location.reload()
    } catch {
      setError('The request did not complete. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="row-card">
      <h3 style={{ margin: '0 0 10px' }}>{agent ? `Edit ${agent.slug}` : 'Add an agent'}</h3>

      {agent ? null : (
        <label>
          Slug
          <input value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="researcher" autoComplete="off" />
          <span className="hint">
            Lower-case letters, digits and hyphens. It cannot be changed later — it is how the model
            names this agent and what every audit entry about it refers to. It may not be the name of
            one of Claude Code&rsquo;s own agent types (general-purpose, claude, explore, plan,
            statusline-setup, fork) or of its delegation tool (agent, task).
          </span>
        </label>
      )}

      <label>
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Researcher" autoComplete="off" />
      </label>

      <label>
        When to use it
        <textarea
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Reads one company deeply and works out the angle. Use after it is qualified and before anyone writes to them."
        />
        <span className="hint">
          The MODEL reads this to decide when to delegate — it is not a label for people. Say what
          the agent is for and when it should be reached for; a vague one is either never used or
          used for everything.
        </span>
      </label>

      <label>
        Instructions
        <textarea
          rows={10}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="You work out how to open a conversation with one company, from the evidence the agency has already gathered…"
        />
        <span className="hint">
          Its system prompt. The §2.2 rule applies to whatever this agent says: it must never state
          a finding that was not observed, and the tools it is given already refuse to return one.
        </span>
      </label>

      <label>
        Model
        <select value={model} onChange={(e) => setModel(e.target.value)}>
          {MODELS.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
        <span className="hint">
          <code>inherit</code> uses whatever the main agent is running. A cheaper model is usually
          right for narrow, mechanical work.
        </span>
      </label>

      <fieldset style={{ border: 0, padding: 0, margin: '10px 0 0' }}>
        <legend style={{ fontSize: 12.5, fontWeight: 600, padding: 0 }}>Tools</legend>
        <span className="hint" style={{ display: 'block', marginBottom: 6 }}>
          Tick nothing and it has every tool chat has — the agency&rsquo;s and every enabled
          connector&rsquo;s — except handing work on, which no helper can do. Ticking narrows it, which
          is usually what you want: a helper with one job should not be able to do the others. A
          connector is granted whole. Whatever it calls is checked exactly as chat&rsquo;s own calls are, so
          a draft, a send or a connector call still waits for a person.
        </span>
        <div className="tool-grid">
          {shownTools.map((t) => (
            <label key={t} className="tool-check">
              <input
                type="checkbox"
                checked={tools.includes(t)}
                onChange={(e) =>
                  setTools((prev) => (e.target.checked ? [...prev, t] : prev.filter((x) => x !== t)))
                }
              />
              <code>{t}</code>
              {grantOffered(t, availableTools) ? null : <span className="muted"> (not on offer now)</span>}
            </label>
          ))}
        </div>
      </fieldset>

      <label className="tool-check" style={{ marginTop: 12 }}>
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        Enabled — the main agent can delegate to it from the next message
      </label>

      {error ? <div className="err-line">{error}</div> : null}

      <div className="row-actions" style={{ marginTop: 10 }}>
        <button type="button" disabled={busy || !name || !description} onClick={() => void submit()}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        <button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </div>
  )
}
