import { NextResponse } from 'next/server'
import { can } from '@agency/core'
import type { AgencyDb } from '@agency/db/queries'
import { auth } from '@/auth'
import { addRecommendedAnswer } from '@/lib/agent-recommended'
import { getDb } from '@/lib/db'
import { log } from '@/lib/logger'

/**
 * "Add the recommended helpers" on Settings → Agents (2026-10-23): inserts
 * each of the four helpers `seed/agents.json` defines that this org has no
 * row for, through the writer "Add an agent" uses, on or off as the file
 * says. A helper the team already has is left exactly as it is. Owner-only
 * (`agents:write`), like every change to a helper, because a helper is an
 * instruction set chat follows with the agency's tools in its hands.
 */
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function POST(): Promise<NextResponse> {
  const session = await auth()
  const user = session?.user
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (!can({ id: user.id, orgId: user.orgId, role: user.role }, 'agents:write')) {
    return NextResponse.json({ error: 'forbidden', message: 'Only an owner can add an agent.' }, { status: 403 })
  }
  const a = await addRecommendedAnswer(getDb() as unknown as AgencyDb, { id: user.id, orgId: user.orgId }, log)
  return NextResponse.json(a.body, { status: a.status })
}
