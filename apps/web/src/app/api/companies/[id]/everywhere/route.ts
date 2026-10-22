import { NextResponse } from 'next/server'
import { can } from '@agency/core'
import { companyPurge, type AgencyDb } from '@agency/db/queries'
import { auth } from '@/auth'
import { getDb } from '@/lib/db'
import { deleteAnswer } from '@/lib/delete-answer'
import { log } from '@/lib/logger'

/**
 * Delete a company everywhere (2026-10-22) — the company page's "Delete
 * everywhere", after its one confirm. An OWNER's (`users:write`), as the
 * careful delete is, and with nothing typed back: the operator asked for a
 * clean-up that is one click, and the dialog says what goes and what stays.
 *
 * Its own path, never a flag on `DELETE /api/companies/[id]`: that route
 * removes only what nothing outside ever depended on, with the domain typed
 * back, and a query string that turned it into a purge would be one typo
 * away from the opposite rule. `companyPurge` takes the company, its people
 * and every row about either — whatever went or came — after putting every
 * "no" on file on the suppression list; it refuses (409) only while a
 * message about it is being sent, or when a "no" could not be kept, and
 * answers 404 for a company that is not there, another org's included.
 */
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const session = await auth()
  const user = session?.user
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (!can({ id: user.id, orgId: user.orgId, role: user.role }, 'users:write')) {
    return NextResponse.json({ error: 'forbidden', message: 'Only an owner can delete a company.' }, { status: 403 })
  }
  const { id } = await context.params
  if (!UUID.test(id)) return NextResponse.json({ error: 'not_found', message: 'No such company.' }, { status: 404 })
  const db = getDb() as unknown as AgencyDb
  const a = await deleteAnswer(
    'company',
    () => companyPurge(db, { orgId: user.orgId, companyId: id.toLowerCase(), actor: user.id }),
    log,
  )
  return NextResponse.json(a.body, { status: a.status })
}
