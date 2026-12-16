'use client'

import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import { PURGE_WORDS, purgeNote, sendDelete } from '../../lib/delete-view'
import { toast } from '../toast/toast'
import { PurgeDialog } from '../delete/purge-dialog'

/**
 * "Delete everywhere" on a company's page (2026-10-22) — owners only, as the
 * route is. One confirm that says what goes and what stays, then the
 * company, its people and every row about either are gone, and the page
 * moves to /companies with a pop-up that names the kind, never the company.
 * A refusal — a message being sent right now, or a "no" that could not be
 * kept — is the writer's sentence, in the dialog.
 */
export function DeleteEverywhere({ companyId, name, noWebsite }: { companyId: string; name: string; noWebsite: boolean }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const run = async (): Promise<void> => {
    setBusy(true)
    setError('')
    const r = await sendDelete(`/api/companies/${companyId}/everywhere`, { kind: 'company' })
    if (!r.ok) {
      setBusy(false)
      setError(r.failure.message)
      return
    }
    toast.afterReload(PURGE_WORDS.done)
    window.location.assign('/companies')
  }

  return (
    <>
      <button type="button" className="danger" onClick={() => setOpen(true)}>
        <Trash2 aria-hidden="true" style={{ width: 13, height: 13, verticalAlign: '-2px', marginRight: 6 }} />
        Delete everywhere
      </button>
      <PurgeDialog
        open={open}
        count={1}
        name={name}
        note={purgeNote(noWebsite ? 'no_website' : 'website')}
        busy={busy}
        error={error}
        onCancel={() => {
          setOpen(false)
          setError('')
        }}
        onConfirm={() => void run()}
      />
    </>
  )
}
