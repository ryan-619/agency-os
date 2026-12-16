/**
 * What "Delete everywhere" keeps of an email that went (0032), and for how
 * long.
 *
 * `companyPurge` removes a company, its people and every message about them,
 * and keeps per outbound email that went or may have gone exactly what its
 * opt-out needs later: the message's id (what its one-click unsubscribe token
 * names), its Message-ID (what a reply's References name), the address it
 * went to and when. `recordUnsubscribe` suppresses that address on a click;
 * `handleInboundEmail` suppresses the From of a reply to it that asks to stop.
 * Nobody is suppressed who did not ask.
 *
 * The record is kept `PURGED_MESSAGE_KEEP_DAYS` from the delete — three times
 * the thirty days a sender's opt-out mechanism must keep working after a
 * message goes (CAN-SPAM) — and then pruned here, by the daily digest cron:
 * one DELETE per run, one audit row per org that had any
 * (`purged_messages.pruned { messages, olderThanDays }`). A click after that,
 * on a message whose `send.sent` audit row still names it, takes the loud
 * path (`unsubscribe.not_recorded`, why `message_deleted`).
 */
import { lt } from 'drizzle-orm'
import * as schema from './schema.js'
import type { AgencyDb } from './repository.js'
import { appendAudit } from './approvals.js'

export const PURGED_MESSAGE_KEEP_DAYS = 90

/** The instant before which a kept record is pruned. */
export const purgedMessageCutoff = (now: Date): Date => new Date(now.getTime() - PURGED_MESSAGE_KEEP_DAYS * 86_400_000)

export async function prunePurgedMessages(
  db: AgencyDb,
  args: { readonly now: Date },
): Promise<{ readonly pruned: number; readonly orgs: number }> {
  const rows = await db
    .delete(schema.purgedMessages)
    .where(lt(schema.purgedMessages.createdAt, purgedMessageCutoff(args.now)))
    .returning({ orgId: schema.purgedMessages.orgId })
  const byOrg = new Map<string, number>()
  for (const r of rows) byOrg.set(r.orgId, (byOrg.get(r.orgId) ?? 0) + 1)
  for (const [orgId, messages] of byOrg) {
    await appendAudit(db, {
      orgId, actor: 'system', action: 'purged_messages.pruned', detail: { messages, olderThanDays: PURGED_MESSAGE_KEEP_DAYS },
    }).catch(() => {})
  }
  return { pruned: rows.length, orgs: byOrg.size }
}
