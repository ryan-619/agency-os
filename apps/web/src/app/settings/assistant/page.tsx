import { redirect } from 'next/navigation'
import { MEMORY_PER_PERSON_MAX, MEMORY_TEXT_MAX } from '@agency/core'
import {
  PLAYBOOK_MAX_CHARS, heartbeatBrief, heartbeatSilentAfter, heartbeatStatus, latestBrief, memoriesOf,
  readAssistantSettings, readLatestHeartbeat, usersList, type AgencyDb,
} from '@agency/db/queries'
import { auth, signOut } from '@/auth'
import { Shell } from '@/components/shell'
import { getDb } from '@/lib/db'
import { mayKeepOwnMemory, mayReadAssistant, mayWriteAssistant } from '../../api/settings/assistant/rules'
import { AssistantPanel } from './panel'
import { ASSISTANT_LEDE, briefStatus, briefWorkerLine } from './words'

/**
 * Settings → Assistant (0020): the agency's playbook, which the AI reads with
 * every message, and the morning brief, which the worker writes once a day —
 * and, since 0030, the signed-in person's OWN memories, which only they see.
 *
 * Every member reads both; only an owner changes them (`agents:write`, as a
 * subagent's prompt is). The playbook is shown whole, because it is the
 * agency's own words and not a secret. Whether anything will write the brief
 * is read from the newest heartbeat — an observation, never configuration —
 * because the web app has no model and the worker's host is not visible here.
 */
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export default async function AssistantPage() {
  const session = await auth()
  if (!session?.user) redirect('/signin')
  const user = session.user
  const principal = { id: user.id, orgId: user.orgId, role: user.role }
  if (!mayReadAssistant(principal)) redirect('/settings')

  const db = getDb() as unknown as AgencyDb
  const now = new Date()
  const keepsMemory = mayKeepOwnMemory(principal)
  const [settings, members, latest, heartbeat, memories] = await Promise.all([
    readAssistantSettings(db, user.orgId),
    usersList(db, user.orgId),
    latestBrief(db, user.orgId),
    // A missing heartbeat table is a deployment question for /settings/deployment, not a reason to 500 here.
    readLatestHeartbeat(db).catch(() => null),
    // This person's own, and nobody else's. A read that fails (a database still at 0029) costs the
    // section, never the page: it says so in place of the list.
    keepsMemory ? memoriesOf(db, user.orgId, user.id).catch(() => null) : Promise.resolve(null),
  ])

  const byId = new Map(members.map((m) => [m.id, m]))
  const named = (id: string | null): string | null => {
    const m = id ? byId.get(id) : undefined
    return m ? (m.name ?? m.email) : null
  }
  const briefPerson = settings.briefUserId ? byId.get(settings.briefUserId) : undefined

  const status = briefStatus({
    enabled: settings.briefEnabled,
    at: settings.briefAt,
    timeZone: settings.briefTimeZone,
    person: named(settings.briefUserId),
    personCannotRun: !briefPerson || briefPerson.revokedAt !== null,
    lastRunOn: settings.briefLastRunOn,
    requested: settings.briefRequestedAt !== null,
  })
  const worker = briefWorkerLine(heartbeatStatus(heartbeat, now, heartbeatSilentAfter(heartbeat)), heartbeatBrief(heartbeat))

  const signOutAction = async () => {
    'use server'
    await signOut({ redirectTo: '/signin' })
  }

  return (
    <Shell user={user} current="assistant" signOut={signOutAction}>
      <p className="crumb"><a href="/settings">Settings</a> /</p>
      <h1>Assistant</h1>
      <p className="lede">{ASSISTANT_LEDE}</p>

      <AssistantPanel
        canWrite={mayWriteAssistant(principal)}
        playbook={settings.playbook}
        playbookMax={PLAYBOOK_MAX_CHARS}
        playbookSavedBy={named(settings.playbookUpdatedBy)}
        playbookSavedAt={settings.playbookUpdatedAt?.toISOString() ?? null}
        brief={{
          enabled: settings.briefEnabled,
          at: settings.briefAt,
          timeZone: settings.briefTimeZone,
          runsAs: named(settings.briefUserId),
        }}
        status={status}
        worker={worker}
        memory={
          keepsMemory
            ? {
                rows:
                  memories?.map((m) => ({ id: m.id, text: m.text, source: m.source, savedAt: m.createdAt.toISOString() })) ??
                  null,
                max: MEMORY_PER_PERSON_MAX,
                textMax: MEMORY_TEXT_MAX,
              }
            : null
        }
        latest={
          latest
            ? {
                // Only its owner can open a thread (`chatReadOwnSession`), so the link is theirs alone.
                href: latest.userId === user.id ? `/chat/${latest.chatSessionId}` : null,
                date: latest.date,
                startedAt: latest.startedAt.toISOString(),
                owner: named(latest.userId),
              }
            : null
        }
      />
    </Shell>
  )
}
