import { NextResponse } from 'next/server'
import { can } from '@agency/core'
import { companyPurge, type AgencyDb } from '@agency/db/queries'
import { auth } from '@/auth'
import { getDb } from '@/lib/db'
import { bulkDeleteAnswer, parseBulkDelete, readDeleteBody } from '@/lib/delete-answer'
import { log } from '@/lib/logger'
import { BULK_MAX } from '@/lib/delete-view'

/**
 * Delete several companies everywhere (2026-10-22) — what /companies'
 * "Delete everywhere" sends, fifty at a time, to clear the CRM in one go.
 *
 * An owner's (`users:write`), with no count typed back: the page asks once,
 * in a dialog that says what goes and what stays. At most fifty a request.
 * Each goes through `companyPurge` in a transaction of its own, one after
 * another, so a company kept — a message about it being sent right now, or a
 * "no" that could not be kept — keeps only itself, and the answer says per
 * company which went and, for the rest, the writer's sentence
 * (`{ results: [{ id, ok, code?, message? }] }`).
 *
 * A company is not STARTED once `PURGE_BUDGET_MS` has passed: it is answered
 * `not_reached`, untouched, and the page sends it again in its next request,
 * so a slow database costs a round trip, never a request the platform kills
 * half-way through the list.
 */
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 300

/** Inside `maxDuration`, with room for the one company in hand to finish. */
const PURGE_BUDGET_MS = 200_000

export async function POST(request: Request): Promise<NextResponse> {
  const started = Date.now()
  const session = await auth()
  const user = session?.user
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (!can({ id: user.id, orgId: user.orgId, role: user.role }, 'users:write')) {
    return NextResponse.json({ error: 'forbidden', message: 'Only an owner can delete companies.' }, { status: 403 })
  }
  const read = readDeleteBody(await request.text())
  if (!read.ok) return NextResponse.json(read.answer.body, { status: read.answer.status })
  const asked = parseBulkDelete(read.body, { max: BULK_MAX.companies, confirmCount: false, noun: 'company' })
  if (!asked.ok) return NextResponse.json(asked.answer.body, { status: asked.answer.status })

  const db = getDb() as unknown as AgencyDb
  const a = await bulkDeleteAnswer(
    'company',
    asked.ids,
    (companyId) => companyPurge(db, { orgId: user.orgId, companyId, actor: user.id }),
    log,
    { outOfTime: () => Date.now() - started > PURGE_BUDGET_MS },
  )
  return NextResponse.json(a.body, { status: a.status })
}
