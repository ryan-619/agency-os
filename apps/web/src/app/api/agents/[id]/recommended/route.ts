import { NextResponse } from 'next/server'
import { can } from '@agency/core'
import type { AgencyDb } from '@agency/db/queries'
import { auth } from '@/auth'
import { updateToRecommendedAnswer } from '@/lib/agent-recommended'
import { getDb } from '@/lib/db'
import { log } from '@/lib/logger'

/**
 * "Update to the recommended version" on Settings → Agents (2026-10-23): puts
 * one of the four seeded helpers back to the description, instructions,
 * tools and model `seed/agents.json` gives it, through the writer an edit
 * uses, audited `agent.updated` with `recommended: true`. Its name and
 * whether it is on stay as the team set them. Owner-only (`agents:write`).
 */
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const session = await auth()
  const user = session?.user
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  if (!can({ id: user.id, orgId: user.orgId, role: user.role }, 'agents:write')) {
    return NextResponse.json({ error: 'forbidden', message: 'Only an owner can change an agent.' }, { status: 403 })
  }
  const { id } = await context.params
  if (!UUID.test(id)) return NextResponse.json({ error: 'not_found', message: 'No such agent.' }, { status: 404 })
  const a = await updateToRecommendedAnswer(
    getDb() as unknown as AgencyDb,
    { id: user.id, orgId: user.orgId },
    id.toLowerCase(),
    log,
  )
  return NextResponse.json(a.body, { status: a.status })
}
