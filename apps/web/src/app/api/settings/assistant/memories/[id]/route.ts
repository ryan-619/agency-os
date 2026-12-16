import { NextResponse } from 'next/server'
import type { AgencyDb } from '@agency/db/queries'
import { auth } from '@/auth'
import { getDb } from '@/lib/db'
import { log } from '@/lib/logger'
import { memoryDeleteAnswer } from '../../outcome'
import { MEMORY_MAX_REQUEST_BYTES, firstIssue, mayKeepOwnMemory, memoryDeleteSchema } from '../../rules'

/**
 * Delete one of the signed-in person's own memories (0030), while its words
 * are still the ones the page showed (`expectedText`). The person is the
 * session's, never the body's: a teammate's memory, one already gone and one
 * whose words changed are all the same 404. Audited
 * `assistant.memory_deleted` with the id and the length, never the words.
 */
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const session = await auth()
  const user = session?.user
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (!mayKeepOwnMemory({ id: user.id, orgId: user.orgId, role: user.role })) {
    return NextResponse.json({ error: 'Only somebody who uses chat keeps memories for it.' }, { status: 403 })
  }
  const { id } = await context.params
  if (!UUID.test(id)) return NextResponse.json({ error: 'No memory of yours reads that.', reason: 'not_found' }, { status: 404 })

  const raw = await request.text()
  if (raw.length > MEMORY_MAX_REQUEST_BYTES) {
    return NextResponse.json({ error: 'That memory is far too long.' }, { status: 413 })
  }
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 })
  }
  const parsed = memoryDeleteSchema.safeParse(body)
  if (!parsed.success) return NextResponse.json({ error: firstIssue(parsed.error) }, { status: 400 })

  const answer = await memoryDeleteAnswer(
    getDb() as unknown as AgencyDb,
    { orgId: user.orgId, userId: user.id, id: id.toLowerCase(), expectedText: parsed.data.expectedText },
    log,
  )
  return NextResponse.json(answer.body, { status: answer.status })
}
