'use client'

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'
import { Trash2 } from 'lucide-react'
import {
  PURGE_UNKNOWN_CODE, PURGE_WORDS, purgeGroups, purgeInBatches, purgeNote, purgeProgress, purgeSettledIds, purgeSummary,
  purgeTone, sendDelete, type BulkRowResult,
} from '../../lib/delete-view'
import { toast } from '../toast/toast'
import { PurgeDialog } from './purge-dialog'

/**
 * /companies' "Delete everywhere" (2026-10-22): the operator's clean-up —
 * "all of them from everywhere … one click". Owners only, as the route is.
 *
 * `PurgeSelection` wraps the list the server rendered and holds which rows
 * are chosen; each row's `PurgeCheck` and `PurgeRowButton`, and the
 * header's `PurgeSelectAll`, read it through context, so the table stays a
 * server render. "Select all N" chooses every company the current filter
 * matches — /companies is not paged, so every match is already a row here.
 *
 * Nothing is sent until the one dialog is confirmed. Then the chosen ids go
 * to `POST /api/companies/purge` fifty at a time, one request after another
 * (`purgeInBatches`), with a line saying how far it has got, and the answer
 * is shown row by row: how many went, and for the rest what happened —
 * the writer's sentence, "not known" for a request that did not complete,
 * "already gone" — with their names, until the list is refreshed. A row
 * that went, or was found already gone, is marked deleted where it stands
 * and is never offered again: not by its checkbox, its button or "Select
 * all" (review, 2026-10-22: the list is the server's render and never
 * shrank, so a second run sent them again and reported them "kept"). The careful
 * "Delete selected" is not offered beside it: two bulk deletes with
 * opposite rules side by side invite the wrong one, and the careful delete
 * stays on each company's page.
 */

interface Purging {
  readonly selected: ReadonlySet<string>
  /** Every row still on offer: the page's, less any a run settled. */
  readonly ids: readonly string[]
  /** Rows a run deleted, or found already gone: marked where they stand, offered nothing. */
  readonly gone: ReadonlySet<string>
  readonly busy: boolean
  toggle(id: string, on: boolean): void
  setAll(on: boolean): void
  /** Open the confirm for these ids — one row's button, or the chosen set. */
  ask(ids: readonly string[]): void
}

const Chosen = createContext<Purging | null>(null)

const NOUN = { one: 'company', many: 'companies' } as const

/** One row of the page, with the words a result names it by and whether it is a business with no website. */
interface PurgeItem {
  readonly id: string
  readonly label: string
  readonly noWebsite?: boolean
}

export function PurgeSelection({
  items,
  enabled,
  children,
}: {
  /** Every row on the page — every company the filter matches — with the words a result names it by. */
  items: readonly PurgeItem[]
  /** False for somebody who is not an owner: no checkboxes, no buttons, no bar. */
  enabled: boolean
  children: ReactNode
}) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [asking, setAsking] = useState<readonly string[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [error, setError] = useState('')
  const [results, setResults] = useState<readonly BulkRowResult[] | null>(null)
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set())
  const ids = useMemo(() => items.map((i) => i.id).filter((id) => !gone.has(id)), [items, gone])
  const labels = useMemo(() => new Map(items.map((i) => [i.id, i.label])), [items])
  const noWebsite = useMemo(() => new Set(items.filter((i) => i.noWebsite).map((i) => i.id)), [items])

  const value = useMemo<Purging>(
    () => ({
      selected,
      ids,
      gone,
      busy,
      toggle: (id, on) =>
        setSelected((s) => {
          const next = new Set(s)
          if (on) next.add(id)
          else next.delete(id)
          return next
        }),
      setAll: (on) => setSelected(on ? new Set(ids) : new Set()),
      ask: (chosen) => {
        setError('')
        setProgress('')
        setAsking(chosen)
      },
    }),
    [selected, ids, gone, busy],
  )

  if (!enabled) return <>{children}</>

  const n = selected.size
  const allChosen = ids.length > 0 && n === ids.length

  const run = async (): Promise<void> => {
    if (!asking || asking.length === 0) return
    setBusy(true)
    setError('')
    const { results: rows, stopped } = await purgeInBatches(
      asking,
      (batch) => sendDelete('/api/companies/purge', { method: 'POST', body: { ids: batch }, kind: 'company' }),
      (done, total) => setProgress(purgeProgress(done, total)),
    )
    setBusy(false)
    if (stopped && rows.every((r) => !r.ok) && !rows.some((r) => r.code === PURGE_UNKNOWN_CODE)) {
      // Refused before anything was done: the dialog stays open with the reason, and the choice stands.
      setError(stopped.message)
      return
    }
    const settled = purgeSettledIds(rows)
    setGone((was) => new Set([...was, ...settled]))
    setResults(rows)
    setSelected(new Set())
    setAsking(null)
    setProgress('')
    const line = rows.length === 1 && rows[0]!.ok ? PURGE_WORDS.done : purgeSummary(rows)
    const tone = purgeTone(rows)
    if (tone === 'success') toast.success(line)
    else if (tone === 'info') toast.info(line)
    else toast.error(line)
  }

  const chosenNote = (chosen: readonly string[] | null): string =>
    !chosen || chosen.length !== 1 ? purgeNote('several') : purgeNote(noWebsite.has(chosen[0]!) ? 'no_website' : 'website')

  return (
    <Chosen.Provider value={value}>
      {results ? <PurgeResults results={results} labelOf={(id) => labels.get(id) ?? id} /> : null}
      <div
        className="note"
        role="region"
        aria-label="Delete companies everywhere"
        style={{ marginTop: 14, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}
      >
        {n > 0 ? (
          <strong>
            {n} {n === 1 ? NOUN.one : NOUN.many} chosen
          </strong>
        ) : (
          <span className="muted" style={{ fontSize: 13 }}>Choose companies to delete everywhere, or</span>
        )}
        {!allChosen && ids.length > 0 ? (
          <button
            type="button"
            className="linkish"
            disabled={busy}
            onClick={() => setSelected(new Set(ids))}
          >
            Select all {ids.length} matching
          </button>
        ) : null}
        {n > 0 ? (
          <>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => value.ask(ids.filter((id) => selected.has(id)))}
            >
              <Trash2 aria-hidden="true" style={{ width: 13, height: 13, verticalAlign: '-2px', marginRight: 6 }} />
              Delete everywhere
            </button>
            <button type="button" className="linkish" disabled={busy} onClick={() => setSelected(new Set())}>
              Clear the choice
            </button>
          </>
        ) : null}
      </div>
      <PurgeDialog
        open={asking !== null}
        count={asking?.length ?? 0}
        name={asking?.length === 1 ? labels.get(asking[0]!) : null}
        note={chosenNote(asking)}
        busy={busy}
        progress={busy ? progress : undefined}
        error={error}
        onCancel={() => {
          setAsking(null)
          setError('')
          setProgress('')
        }}
        onConfirm={() => void run()}
      />
      {children}
    </Chosen.Provider>
  )
}

/** The answer, row by row: how many went, and for the rest what happened and why. */
function PurgeResults({ results, labelOf }: { results: readonly BulkRowResult[]; labelOf: (id: string) => string }) {
  const groups = purgeGroups(results, labelOf)
  const went = results.filter((r) => r.ok).map((r) => labelOf(r.id))
  return (
    <div className="row-card slim" style={{ marginTop: 14, fontSize: 13 }} role="status">
      <div className={groups.length === 0 ? 'ok-line' : undefined} style={{ marginTop: 0, fontWeight: 600 }}>
        {purgeSummary(results)}
      </div>
      {went.length > 0 && went.length <= 30 ? (
        <div className="muted" style={{ fontSize: 12.5, marginTop: 4 }}>Deleted everywhere: {went.join(', ')}</div>
      ) : null}
      {groups.map((g) => (
        <div key={`${g.heading}:${g.message}`} style={{ marginTop: 6 }}>
          <div className={g.heading === 'Already gone' ? 'muted' : 'err-line'} style={{ marginTop: 0 }}>{g.message}</div>
          <div className="muted" style={{ fontSize: 12.5 }}>
            {g.heading}: {g.labels.join(', ')}
          </div>
        </div>
      ))}
      <div className="row-actions" style={{ marginTop: 10 }}>
        <button type="button" onClick={() => window.location.reload()}>
          Refresh the list
        </button>
      </div>
    </div>
  )
}

/** A row's checkbox. Nothing at all where nobody may delete; a mark where a run deleted it. */
export function PurgeCheck({ id, label }: { id: string; label: string }) {
  const ctx = useContext(Chosen)
  if (!ctx) return null
  if (ctx.gone.has(id)) return <span className="sr-only">{label} was deleted</span>
  return (
    <input
      type="checkbox"
      aria-label={`Choose ${label}`}
      checked={ctx.selected.has(id)}
      disabled={ctx.busy}
      onChange={(e) => ctx.toggle(id, e.target.checked)}
      style={{ width: 'auto', margin: 0 }}
    />
  )
}

/** The header's checkbox: every row — every company the filter matches — or none. */
export function PurgeSelectAll() {
  const ctx = useContext(Chosen)
  if (!ctx || ctx.ids.length === 0) return null
  const all = ctx.ids.every((id) => ctx.selected.has(id))
  return (
    <input
      type="checkbox"
      aria-label={all ? 'Choose none' : `Choose all ${ctx.ids.length} matching`}
      checked={all}
      disabled={ctx.busy}
      onChange={(e) => ctx.setAll(e.target.checked)}
      style={{ width: 'auto', margin: 0 }}
    />
  )
}

/** One row's "Delete everywhere": the same confirm, for that company alone — or "Deleted" once a run took it. */
export function PurgeRowButton({ id, label }: { id: string; label: string }) {
  const ctx = useContext(Chosen)
  if (!ctx) return null
  if (ctx.gone.has(id)) return <span className="muted" style={{ fontSize: 12.5 }}>Deleted</span>
  return (
    <button
      type="button"
      className="linkish danger-link"
      disabled={ctx.busy}
      title={`Delete ${label} everywhere`}
      onClick={() => ctx.ask([id])}
    >
      <Trash2 aria-hidden="true" style={{ width: 12, height: 12, verticalAlign: '-1px', marginRight: 4 }} />
      Delete everywhere
    </button>
  )
}
