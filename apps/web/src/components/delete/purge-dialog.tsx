'use client'

import { useEffect, useId, useRef } from 'react'
import { Trash2 } from 'lucide-react'
import { PURGE_WORDS, purgeTitle } from '../../lib/delete-view'

/**
 * The one confirm "Delete everywhere" asks (2026-10-22): what goes, what
 * stays, Cancel and Delete everywhere — nothing to type. A native `<dialog>`
 * opened modal, so focus stays inside it and Escape is Cancel; Cancel has
 * the focus when it opens, so Enter never deletes by accident. While the
 * delete runs the dialog cannot be dismissed and says how far it has got.
 */
export function PurgeDialog({
  open,
  count,
  name,
  note,
  busy,
  progress,
  error,
  onCancel,
  onConfirm,
}: {
  open: boolean
  /** How many companies the confirm is for. */
  count: number
  /** One company's name, for its title; never shown for several. */
  name?: string | null
  /** What files it again, by kind (`purgeNote`): a business with no website is not promised back on /companies. */
  note: string
  busy: boolean
  /** "Deleted 120 of 340…", while it runs. */
  progress?: string
  error?: string
  onCancel: () => void
  onConfirm: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const titleId = useId()

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      d.showModal()
      cancel.current?.focus()
    } else if (!open && d.open) {
      d.close()
    }
  }, [open])

  return (
    <dialog
      ref={ref}
      className="confirm-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        // Escape: Cancel — never while the delete is running.
        e.preventDefault()
        if (!busy) onCancel()
      }}
    >
      <h2 id={titleId}>{purgeTitle(count, name)}</h2>
      <p style={{ margin: '0 0 4px', fontSize: 13 }}>
        {count === 1 ? 'This removes, for good:' : 'For each of them, this removes for good:'}
      </p>
      <ul>
        {PURGE_WORDS.goes.map((line) => <li key={line}>{line}</li>)}
      </ul>
      <p style={{ margin: '0 0 4px', fontSize: 13 }}>What stays:</p>
      <ul>
        {PURGE_WORDS.keeps.map((line) => <li key={line}>{line}</li>)}
      </ul>
      <p className="muted" style={{ margin: '0 0 4px', fontSize: 12.5 }}>{note}</p>
      {progress ? <p role="status" style={{ margin: '8px 0 0', fontSize: 13, fontWeight: 600 }}>{progress}</p> : null}
      {error ? <div className="err-line" role="alert">{error}</div> : null}
      <div className="row-actions">
        <button ref={cancel} type="button" className="secondary" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="danger" disabled={busy} onClick={onConfirm}>
          <Trash2 aria-hidden="true" style={{ width: 13, height: 13, verticalAlign: '-2px', marginRight: 6 }} />
          {busy ? 'Deleting…' : 'Delete everywhere'}
        </button>
      </div>
    </dialog>
  )
}
