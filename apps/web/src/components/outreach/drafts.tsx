'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { When } from '@/components/when'
import { toast } from '../toast/toast'
import {
  EDIT_BODY_MAX, EDIT_SUBJECT_MAX, EDITING_BLOCKS_APPROVAL, EVIDENCE_LINES_SHOWN, KEY_HELP, OTHER_CAMPAIGN_NOTE, POLISH_NOTE,
  addressedByLabel, approvability, approveBlock, approveFootnote, approvedMessage, approvedToast, candidateLine, checkedUnderLabel,
  draftTitle, editNote, evidenceHeading, evidenceNote, keyAction, polishLine, polishSummary, queueNoSenderNote, templateLine,
  wordsEditable,
  type AddressedBy, type Approvability, type CandidateDecision, type CheckedUnder, type DraftEvidence, type DraftPolish,
  type DraftTemplate,
} from '@/lib/approval-view'
import { wordDiff } from '@/lib/word-diff'
import type { RecipientAddressSource } from '@/lib/address-source'

/**
 * Message drafts waiting for a person (PROMPT.md §2.4, §8.4).
 *
 * The agent's `queue_touch` writes a draft ABOUT a company, to nobody.
 * Enrolment and the inbox write one already addressed, and the card says who
 * chose and that the choice can be changed. Either way the person approving
 * names the recipient and the campaign, and their name goes on the row.
 *
 * Nothing is sent by approving: the worker's next tick re-checks every §2.1
 * rule at the moment of sending — and a LinkedIn draft is never the
 * worker's at all: approved, it is a step on /tasks that a person starts,
 * the rules are checked then, and they send it from their own account. The
 * words say which (`approvedMessage`, `approveFootnote`, by the draft's
 * channel). What this card adds is the rule IN VIEW
 * while the person reads the words — each candidate's `previewSend` answer,
 * from the sender's own fact-gatherer, in `REFUSAL_WORDS` — and the evidence
 * the draft may quote, dated, with §2.2's warning when it is stale. The
 * display is read-only; the check stays in the send path. The one thing it
 * changes is that Approve is disabled for a rule nobody may approve past,
 * and says why, rather than recording a yes the worker must refuse.
 *
 * The body is shown whole and unformatted. Someone deciding whether this may
 * be sent has to see exactly what will be sent.
 *
 * The words of an email or LinkedIn draft can be EDITED here (2026-10-08),
 * through `editDraft`: saved only over the words this page loaded, and while
 * an edit is open the card cannot be approved — by button or by key — because
 * approval is of the saved words. A text cannot be edited: it is a registered
 * template filled for one person.
 */

export interface DraftCandidate {
  readonly id: string
  readonly label: string
  /** `previewSend` under `DraftView.checkedUnder`; null when there was no campaign to check under. */
  readonly decision: CandidateDecision | null
  /**
   * Where the address this draft would use came from (0029), worded on the
   * server; null on LinkedIn and for a person without the address. Shown
   * beside the chosen person — an <option> holds text only.
   */
  readonly addressSource?: RecipientAddressSource | null
}

export interface DraftView {
  readonly id: string
  readonly channel: string
  readonly subject: string | null
  readonly body: string | null
  readonly createdAt: string
  readonly company: { readonly id: string; readonly domain: string; readonly name: string | null } | null
  /** Preselected when the row already carries them — enrolment rows and inbox answers do. */
  readonly contactId?: string | null
  readonly campaignId?: string | null
  readonly addressedBy: AddressedBy
  /** The campaign every candidate's decision was computed under, or null when the channel has none. */
  readonly checkedUnder: CheckedUnder | null
  /** Everyone at the draft's company, plus the preselected person if they are not. */
  readonly candidates: readonly DraftCandidate[]
  /** The quotable evidence and its scan's date; null when there is no successful scan. */
  readonly evidence: DraftEvidence | null
  /** The registered template an SMS draft was rendered from (0019); absent on every other channel. */
  readonly template?: DraftTemplate | null
  /**
   * The template an enrolment opener was reworded from, beside the model's
   * words (0031). Absent when the words are not a model's rewording — which
   * is NOT a promise they are the template's: a chat draft is written whole,
   * and a polish stored before 0031 carries no row.
   */
  readonly polish?: DraftPolish | null
}

/**
 * The marker under a reworded opener, and the diff behind it (0031): the
 * template's words struck through, the draft's underlined, each with a word
 * a screen reader says. Computed only while open, from the words on the
 * card now — so a save in this card shows at once, and the diff is hidden
 * while the editor is open. Text nodes only: no HTML is built from either
 * body. A component of its own because hooks cannot run inside the map.
 */
function PolishDiff({ polish, body }: { polish: DraftPolish; body: string }) {
  const [open, setOpen] = useState(false)
  const line = polishLine(polish, body)
  const diff = useMemo(() => (open ? wordDiff(polish.templateBody, body) : null), [open, polish.templateBody, body])
  return (
    <div style={{ margin: '-4px 0 10px' }}>
      <p className="hint" style={{ margin: 0 }}>
        {line.label}{' '}
        <button type="button" className="linkish" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? 'Hide it' : line.toggle}
        </button>
      </p>
      {diff ? (
        <>
          <p className="hint" style={{ margin: '6px 0 4px' }}>{polishSummary(diff)}.</p>
          <pre className="mono approval-payload polish-diff">
            {diff.segments.map((seg, i) =>
              seg.kind === 'same' ? (
                <span key={i}>{seg.text}</span>
              ) : seg.kind === 'removed' ? (
                <del key={i}>
                  <span className="sr-only">removed: </span>
                  {seg.text}
                </del>
              ) : (
                <ins key={i}>
                  <span className="sr-only">added: </span>
                  {seg.text}
                </ins>
              ),
            )}
          </pre>
          <p className="hint" style={{ margin: '4px 0 0' }}>{POLISH_NOTE}</p>
        </>
      ) : null}
    </div>
  )
}

/**
 * Where the chosen person's address came from (0029), under the recipient:
 * a page it was seen on is a link, opened as the Research card opens a
 * source; a source nobody can vouch for reads as a warning — somebody is
 * about to approve a message to it.
 */
function RecipientFrom({ source }: { source: RecipientAddressSource }) {
  const { label, line } = source
  return (
    <span className={line.tone === 'warn' ? 'address-source err-line' : 'address-source'}>
      {label}:{' '}
      {line.href ? (
        <>
          {line.before}
          <a href={line.href} target="_blank" rel="noopener noreferrer nofollow" title={line.href}>
            {line.linkText}
          </a>
        </>
      ) : (
        line.words
      )}
      .
    </span>
  )
}

export interface CampaignChoice {
  readonly id: string
  readonly name: string
  readonly channel: string
  readonly autoSend: boolean
  readonly status: string
}

type Settled = { outcome: 'approved' | 'refused' | 'taken'; message: string }
type Choice = { contactId: string; campaignId: string; note: string }
type Words = { subject: string | null; body: string | null }
type Editor = { subject: string; body: string }

const EMPTY: Choice = { contactId: '', campaignId: '', note: '' }

export function DraftQueue({
  drafts,
  campaigns,
  canDecide,
  noSenderNote = null,
}: {
  drafts: readonly DraftView[]
  campaigns: readonly CampaignChoice[]
  canDecide: boolean
  /**
   * `nothingWillSendNote()`: null when a worker is configured. Set on a
   * deployment that is not configured to reach one — and telling somebody
   * "it will send on the next pass" would be the product claiming something
   * it does not know. Shown above the queue only while a draft on it is one
   * a worker would send (`queueNoSenderNote`): LinkedIn is a person's.
   */
  noSenderNote?: string | null
}) {
  const [settled, setSettled] = useState<Record<string, Settled>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [choice, setChoice] = useState<Record<string, Choice>>(() =>
    Object.fromEntries(
      drafts.map((d) => [d.id, { contactId: d.contactId ?? '', campaignId: d.campaignId ?? '', note: '' }]),
    ),
  )
  /** The card with DOM focus, for the outline. The keys read the event's own target. */
  const [focused, setFocused] = useState<string | null>(null)
  /** The card `a` armed. Only Enter on this same card approves it. */
  const [armed, setArmed] = useState<string | null>(null)
  /** Why `a` did nothing, shown on the card that was asked. */
  const [explained, setExplained] = useState<Record<string, string>>({})
  /** The words as last saved — the page's, until an edit is saved here. */
  const [words, setWords] = useState<Record<string, Words>>(() =>
    Object.fromEntries(drafts.map((d) => [d.id, { subject: d.subject, body: d.body }])),
  )
  /** An open, unsaved edit. While one is open the card cannot be approved. */
  const [editing, setEditing] = useState<Record<string, Editor | undefined>>({})
  const cards = useRef(new Map<string, HTMLDivElement>())

  const wordsOf = (d: DraftView): Words => words[d.id] ?? { subject: d.subject, body: d.body }

  const saveWords = async (draft: DraftView): Promise<void> => {
    const edit = editing[draft.id]
    if (!edit) return
    const before = wordsOf(draft)
    setBusy(draft.id)
    setErrors((e) => ({ ...e, [draft.id]: '' }))
    try {
      const res = await fetch(`/api/touches/${draft.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          subject: before.subject === null && edit.subject.trim() === '' ? null : edit.subject,
          body: edit.body,
          expectedSubject: before.subject,
          expectedBody: before.body,
        }),
      })
      const answer = (await res.json().catch(() => ({}))) as {
        error?: string
        subject?: string | null
        body?: string | null
        changed?: boolean
      }
      if (res.ok) {
        setWords((w) => ({ ...w, [draft.id]: { subject: answer.subject ?? null, body: answer.body ?? null } }))
        setEditing((x) => ({ ...x, [draft.id]: undefined }))
        if (answer.changed) toast.success('Saved. Approve the new words when they are right.')
        else toast.info('Nothing had changed.')
      } else {
        setErrors((e) => ({ ...e, [draft.id]: answer.error ?? 'That did not save.' }))
      }
    } catch {
      setErrors((e) => ({ ...e, [draft.id]: 'The request did not complete. Nothing was saved; try again.' }))
    } finally {
      setBusy(null)
    }
  }

  const pick = (id: string, patch: Partial<Choice>) => {
    setChoice((c) => ({ ...c, [id]: { ...EMPTY, ...c[id], ...patch } }))
    setExplained((x) => ({ ...x, [id]: '' }))
  }

  const decisionFor = (d: DraftView, contactId: string): CandidateDecision | null =>
    d.candidates.find((c) => c.id === contactId)?.decision ?? null

  const decide = async (draft: DraftView, decision: 'approved' | 'denied'): Promise<void> => {
    const chosen = choice[draft.id] ?? EMPTY
    setBusy(draft.id)
    setArmed(null)
    setErrors((e) => ({ ...e, [draft.id]: '' }))
    try {
      const res = await fetch(`/api/touches/${draft.id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision, ...chosen }),
      })
      const body = (await res.json().catch(() => ({}))) as { error?: string }
      if (res.ok) {
        const message =
          decision === 'approved'
            ? approvedMessage(draft.channel, noSenderNote)
            : 'Denied. Nothing was sent, and the note is kept with the draft.'
        setSettled((s) => ({
          ...s,
          [draft.id]: { outcome: decision === 'approved' ? 'approved' : 'refused', message },
        }))
        // The card keeps the whole sentence; the pop-up says its gist.
        toast.success(decision === 'approved' ? approvedToast(draft.channel, noSenderNote) : message)
      } else if (res.status === 409) {
        setSettled((s) => ({ ...s, [draft.id]: { outcome: 'taken', message: 'Someone else decided this first.' } }))
      } else {
        setErrors((e) => ({ ...e, [draft.id]: body.error ?? 'That did not work.' }))
      }
    } catch {
      setErrors((e) => ({ ...e, [draft.id]: 'The request did not complete. Try again.' }))
    } finally {
      setBusy(null)
    }
  }

  const approvableNow = (d: DraftView): Approvability => {
    const chosen = choice[d.id] ?? EMPTY
    return approvability({
      canDecide,
      settled: Boolean(settled[d.id]),
      busy: busy === d.id,
      contactId: chosen.contactId,
      campaignId: chosen.campaignId,
      block: approveBlock(decisionFor(d, chosen.contactId), d.channel),
      editing: editing[d.id] !== undefined,
    })
  }

  /**
   * The keyboard (§2.4). Approving is `a` and then Enter on the SAME card
   * the person focused — never one key — because a stray keypress in the
   * wrong tab must not end with a message leaving the building. The listener
   * is bound once; it reads the latest render through this ref, which an
   * effect refreshes after every render.
   */
  const latest = useRef<{
    drafts: readonly DraftView[]
    armed: string | null
    approvableNow: (d: DraftView) => Approvability
    decide: (d: DraftView, decision: 'approved' | 'denied') => Promise<void>
    open: (id: string) => boolean
    deniable: (id: string) => boolean
  }>({
    drafts,
    armed,
    approvableNow,
    decide,
    open: () => false,
    deniable: () => false,
  })
  useEffect(() => {
    latest.current = {
      drafts,
      armed,
      approvableNow,
      decide,
      open: (id: string) => !settled[id],
      deniable: (id: string) => canDecide && !settled[id] && busy !== id,
    }
  })
  useEffect(() => {
    if (!canDecide) return
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
      const target = e.target instanceof HTMLElement ? e.target : null
      const card = target?.dataset.draftCard ?? null
      // A key typed into a field, on a button or a link belongs to that
      // control. Only a focused card, or the page itself (for j/k), is ours.
      const onPage = target === null || target === document.body || target === document.documentElement
      if (card === null && !onPage) return

      const s = latest.current
      const byId = new Map(s.drafts.map((d) => [d.id, d]))
      const action = keyAction({
        key: e.key,
        // j/k walk the cards still waiting; a decided one is behind the person.
        ids: s.drafts.filter((d) => s.open(d.id)).map((d) => d.id),
        focused: card,
        armed: s.armed,
        approvable: (id) => {
          const d = byId.get(id)
          return d ? s.approvableNow(d) : { ok: false, why: 'That draft is no longer on this page.' }
        },
        deniable: s.deniable,
      })
      switch (action.kind) {
        case 'none':
          return
        case 'disarm':
          s.armed = null
          setArmed(null)
          return
        case 'focus':
          e.preventDefault()
          s.armed = null
          setArmed(null)
          cards.current.get(action.id)?.focus()
          cards.current.get(action.id)?.scrollIntoView({ block: 'nearest' })
          return
        case 'arm':
          e.preventDefault()
          // Written through at once as well as into state, so an Enter that
          // lands before the re-render still finds the card armed — and a
          // disarm still finds it disarmed.
          s.armed = action.id
          setArmed(action.id)
          setExplained((x) => ({ ...x, [action.id]: '' }))
          return
        case 'explain':
          e.preventDefault()
          s.armed = null
          setArmed(null)
          setExplained((x) => ({ ...x, [action.id]: action.why }))
          return
        case 'approve':
        case 'deny': {
          e.preventDefault()
          s.armed = null
          const d = byId.get(action.id)
          if (d) void s.decide(d, action.kind === 'approve' ? 'approved' : 'denied')
          return
        }
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [canDecide])

  const queueNote = queueNoSenderNote(drafts.map((d) => d.channel), noSenderNote)

  return (
    <>
      {queueNote ? (
        <div className="note note-warn" style={{ marginBottom: 10 }}>
          {queueNote}
        </div>
      ) : null}
      {canDecide ? (
        <p className="muted" style={{ fontSize: 12, margin: '0 0 8px' }}>
          {KEY_HELP}
        </p>
      ) : null}
      <div className="queue">
        {drafts.map((d) => {
          const done = settled[d.id]
          const chosen = choice[d.id] ?? EMPTY
          const forChannel = campaigns.filter((c) => c.channel === d.channel)
          const decision = decisionFor(d, chosen.contactId)
          const block = chosen.contactId ? approveBlock(decision, d.channel) : null
          const note = evidenceNote(d.evidence, d.company !== null)
          const addressed = addressedByLabel(d.addressedBy)
          const companyHref = d.company ? `/companies/${encodeURIComponent(d.company.domain)}` : null
          const shownLines = d.evidence && !d.evidence.stale ? d.evidence.lines.slice(0, EVIDENCE_LINES_SHOWN) : []
          const moreLines = d.evidence && !d.evidence.stale ? d.evidence.lines.length - shownLines.length : 0
          const chosenCampaign = forChannel.find((c) => c.id === chosen.campaignId)
          const chosenPerson = d.candidates.find((c) => c.id === chosen.contactId)
          return (
            <div
              key={d.id}
              ref={(el) => {
                if (el) cards.current.set(d.id, el)
                else cards.current.delete(d.id)
              }}
              data-draft-card={d.id}
              tabIndex={0}
              role="group"
              aria-label={`Draft: ${draftTitle(wordsOf(d).subject, d.template)}`}
              onFocus={(e) => {
                if (e.target === e.currentTarget) setFocused(d.id)
              }}
              onBlur={(e) => {
                if (e.target !== e.currentTarget) return
                setFocused((f) => (f === d.id ? null : f))
                // Focus leaving the card disarms it: Enter elsewhere must never approve this one.
                setArmed((a) => (a === d.id ? null : a))
              }}
              className={`approval ${done ? `approval-${done.outcome}` : ''}`}
              style={{ outline: focused === d.id ? '2px solid var(--accent)' : 'none', outlineOffset: 2 }}
            >
              <div className="approval-head">
                <strong>{draftTitle(wordsOf(d).subject, d.template)}</strong>
                <span className="pill">{d.channel}</span>
                {d.company && companyHref ? (
                  <a href={companyHref} className="muted" style={{ fontSize: 12.5 }}>
                    about {d.company.name ?? d.company.domain}
                  </a>
                ) : null}
                <span className="muted" style={{ fontSize: 12 }}>
                  drafted <When iso={d.createdAt} />
                </span>
              </div>

              {editing[d.id] ? (
                <div className="draft-edit">
                  <label>
                    Subject
                    <input
                      value={editing[d.id]!.subject}
                      maxLength={EDIT_SUBJECT_MAX}
                      onChange={(e) => {
                        const subject = e.target.value
                        setEditing((x) => ({ ...x, [d.id]: { ...x[d.id]!, subject } }))
                      }}
                    />
                  </label>
                  <label>
                    Message
                    <textarea
                      rows={Math.min(18, Math.max(6, (editing[d.id]!.body.match(/\n/g)?.length ?? 0) + 2))}
                      value={editing[d.id]!.body}
                      maxLength={EDIT_BODY_MAX}
                      onChange={(e) => {
                        const body = e.target.value
                        setEditing((x) => ({ ...x, [d.id]: { ...x[d.id]!, body } }))
                      }}
                    />
                    <span className="hint">
                      {[...editing[d.id]!.body].length.toLocaleString('en')} / {EDIT_BODY_MAX.toLocaleString('en')} characters.{' '}
                      {editNote(d.channel)}
                    </span>
                  </label>
                  <div className="approval-actions">
                    <button type="button" disabled={busy === d.id} onClick={() => void saveWords(d)}>
                      Save words
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy === d.id}
                      onClick={() => setEditing((x) => ({ ...x, [d.id]: undefined }))}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <pre className="mono approval-payload">{wordsOf(d).body ?? ''}</pre>
                  {d.polish ? <PolishDiff polish={d.polish} body={wordsOf(d).body ?? ''} /> : null}
                  {canDecide && !done && wordsEditable(d.channel) ? (
                    <p style={{ margin: '-4px 0 10px' }}>
                      <button
                        type="button"
                        className="linkish"
                        disabled={busy === d.id}
                        onClick={() => {
                          const w = wordsOf(d)
                          setArmed((a) => (a === d.id ? null : a))
                          setEditing((x) => ({ ...x, [d.id]: { subject: w.subject ?? '', body: w.body ?? '' } }))
                        }}
                      >
                        Edit the words
                      </button>
                    </p>
                  ) : null}
                </>
              )}
              {d.template ? (
                <p className="hint" style={{ margin: '-4px 0 10px' }}>
                  {templateLine(d.template)}
                </p>
              ) : null}

              {/*
                The evidence BEFORE the decision, so the words are read against
                what was observed. Only quotable lines — observed, a gap, scored,
                from the latest successful scan, fresh — the same filter the draft
                generator reads. A stale scan lists nothing: nothing stale may be
                quoted, and the warning says so instead.
              */}
              {note ? (
                <div className={`note${note.tone === 'warn' ? ' note-warn' : ''}`} style={{ margin: '0 0 10px', fontSize: 12.5 }}>
                  {note.tone === 'warn' ? <strong>{note.text}</strong> : note.text}
                  {companyHref && note.tone === 'warn' ? (
                    <>
                      {' '}
                      <a href={companyHref}>Open the company page</a>.
                    </>
                  ) : null}
                </div>
              ) : null}
              {d.evidence && shownLines.length ? (
                <div style={{ margin: '0 0 10px', fontSize: 12.5 }}>
                  <span className="muted">{evidenceHeading(d.evidence)}</span>
                  <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                    {shownLines.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                  {moreLines > 0 && companyHref ? (
                    <span className="hint">
                      …and {moreLines} more on <a href={companyHref}>the company page</a>.
                    </span>
                  ) : null}
                </div>
              ) : null}

              {done ? (
                <p className="muted">{done.message}</p>
              ) : !canDecide ? (
                <p className="muted">Waiting for someone who can approve this.</p>
              ) : (
                <>
                  {addressed ? (
                    <p className="hint" style={{ margin: '0 0 2px' }}>
                      {addressed}
                    </p>
                  ) : null}
                  <p className="hint" style={{ margin: 0 }}>
                    {checkedUnderLabel(d.checkedUnder, d.channel)}
                  </p>
                  <div className="draft-choices">
                    <label>
                      To
                      <select
                        value={chosen.contactId}
                        onChange={(e) => pick(d.id, { contactId: e.target.value })}
                        disabled={d.candidates.length === 0}
                      >
                        <option value="">
                          {d.candidates.length === 0 ? 'No contacts at this company yet' : 'Choose a person'}
                        </option>
                        {d.candidates.map((c) => (
                          <option
                            key={c.id}
                            value={c.id}
                            // Nobody may approve past these, so they are not offered — except
                            // the person the row came addressed to, who must stay visible.
                            disabled={approveBlock(c.decision, d.channel) !== null && c.id !== d.contactId}
                          >
                            {c.label} — {candidateLine(c.decision)}
                          </option>
                        ))}
                      </select>
                      {chosenPerson ? (
                        <span className="hint">
                          {candidateLine(decision)}.
                          {decision?.reason && decision.code !== 'unchecked' ? <> The rule: {decision.reason}</> : null}
                        </span>
                      ) : null}
                      {chosenPerson?.addressSource ? <RecipientFrom source={chosenPerson.addressSource} /> : null}
                      {d.candidates.length === 0 && companyHref ? (
                        <span className="hint">
                          Add a contact on <a href={companyHref}>the company page</a> first — with their timezone, or
                          nothing can be sent to them.
                        </span>
                      ) : null}
                    </label>

                    <label>
                      Under campaign
                      <select value={chosen.campaignId} onChange={(e) => pick(d.id, { campaignId: e.target.value })}>
                        <option value="">
                          {forChannel.length === 0 ? `No ${d.channel} campaign exists yet` : 'Choose a campaign'}
                        </option>
                        {forChannel.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                            {c.autoSend ? ' (auto-send)' : ''}
                            {c.status !== 'active' ? ` (${c.status})` : ''}
                          </option>
                        ))}
                      </select>
                      <span className="hint">
                        The campaign is where the daily cap and quiet hours come from.
                        {forChannel.length === 0 ? (
                          <>
                            {' '}
                            <a href="/campaigns">Create one</a>.
                          </>
                        ) : null}
                        {chosenCampaign && d.checkedUnder && chosenCampaign.id !== d.checkedUnder.id ? (
                          <> {OTHER_CAMPAIGN_NOTE}</>
                        ) : null}
                      </span>
                    </label>

                    <label>
                      Note <span className="muted">(optional; kept with the decision)</span>
                      <input value={chosen.note} onChange={(e) => pick(d.id, { note: e.target.value })} maxLength={500} />
                    </label>
                  </div>

                  {errors[d.id] ? <div className="err-line">{errors[d.id]}</div> : null}
                  {explained[d.id] ? <div className="err-line">{explained[d.id]}</div> : null}
                  {armed === d.id ? (
                    <div className="note" style={{ margin: '6px 0 8px', fontSize: 12.5 }}>
                      <strong>Press Enter to approve</strong> — to {chosenPerson?.label ?? 'the chosen person'} under{' '}
                      {chosenCampaign?.name ?? 'the chosen campaign'}. Any other key cancels.
                    </div>
                  ) : null}

                  <div className="approval-actions">
                    <button
                      type="button"
                      disabled={
                        busy === d.id || !chosen.contactId || !chosen.campaignId || block !== null || editing[d.id] !== undefined
                      }
                      title={editing[d.id] !== undefined ? EDITING_BLOCKS_APPROVAL : undefined}
                      onClick={() => void decide(d, 'approved')}
                    >
                      Approve
                    </button>
                    <button type="button" className="deny" disabled={busy === d.id} onClick={() => void decide(d, 'denied')}>
                      Deny
                    </button>
                    {block ? (
                      <span className="err-line" style={{ marginTop: 0 }}>
                        {block}
                      </span>
                    ) : (
                      <span className="muted">{approveFootnote(noSenderNote, d.channel)}</span>
                    )}
                  </div>
                </>
              )}
            </div>
          )
        })}
      </div>
    </>
  )
}
