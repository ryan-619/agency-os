import { NextResponse } from 'next/server'
import type { AgencyDb } from '@agency/db/queries'
import { auth } from '@/auth'
import { getDb } from '@/lib/db'
import { log } from '@/lib/logger'
import { memoryAddAnswer } from '../outcome'
import { MEMORY_MAX_REQUEST_BYTES, firstIssue, mayKeepOwnMemory, memoryAddSchema } from '../rules'

/**
 * Add a memory for the person signed in (0030) — their own words, which the
 * assistant reads at the start of each of THEIR chats, after its rules, as a
 * description. Every member keeps their own (`chat:use`); the person is the
 * session's, never the body's, so nobody can add one to a teammate's.
 * `memorySave` refuses, with a sentence, an address, a number, a link, a
 * request not to contact somebody, a hidden character, the wrong length and
 * the twenty-first; it audits the id and the length, never the words.
 */
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function POST(request: Request): Promise<NextResponse> {
  const session = await auth()
  const user = session?.user
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (!mayKeepOwnMemory({ id: user.id, orgId: user.orgId, role: user.role })) {
    return NextResponse.json({ error: 'Only somebody who uses chat keeps memories for it.' }, { status: 403 })
  }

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
  const parsed = memoryAddSchema.safeParse(body)
  if (!parsed.success) return NextResponse.json({ error: firstIssue(parsed.error) }, { status: 400 })

  const answer = await memoryAddAnswer(
    getDb() as unknown as AgencyDb,
    { orgId: user.orgId, userId: user.id, text: parsed.data.text },
    log,
  )
  return NextResponse.json(answer.body, { status: answer.status })
}
