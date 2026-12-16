/**
 * What the assistant changed in an enrolment opener (0031): the template a
 * draft was written from, beside the words the model put in its place.
 *
 * Written only by `enrolCampaign`, in the draft's own advisory-locked
 * transaction, and only for a draft a person will read (`awaiting_approval`):
 * a model never polishes words stored `queued`. Display-only — the one reader
 * is /approvals, which marks the card and can show a word-level diff. The
 * send path, `previewSend`, search, exports, compliance, Slack, the company
 * page, `get_draft` and `list_drafts` never read it. `editDraft` leaves the
 * row alone, so a person's edit, or chat's `edit_draft`, never wipes the
 * marker: the card says "edited since" instead, by comparing `polished_body`
 * with the draft's words now. Gone with its draft (CASCADE).
 *
 * No personal data: the template opens "Hi," and names only the company and
 * the sender, and the model is shown the draft and the scan's claims, never a
 * person — the same class of words as an outbound message's body, which an
 * erasure keeps.
 */
import { and, eq, inArray } from 'drizzle-orm'
import * as schema from './schema.js'
import type { AgencyDb } from './repository.js'

export interface DraftOriginal {
  readonly touchId: string
  /** What `draftOpener` wrote. */
  readonly templateBody: string
  /** What the draft said when it was stored — the model's words. */
  readonly polishedBody: string
}

/** The originals of these drafts, in this org, by touch id. An empty list asks nothing. */
export async function draftOriginalsFor(
  db: AgencyDb,
  orgId: string,
  touchIds: readonly string[],
): Promise<Map<string, DraftOriginal>> {
  const out = new Map<string, DraftOriginal>()
  if (touchIds.length === 0) return out
  const rows = await db
    .select({
      touchId: schema.draftOriginals.touchId,
      templateBody: schema.draftOriginals.templateBody,
      polishedBody: schema.draftOriginals.polishedBody,
    })
    .from(schema.draftOriginals)
    .where(and(eq(schema.draftOriginals.orgId, orgId), inArray(schema.draftOriginals.touchId, [...new Set(touchIds)])))
  for (const r of rows) out.set(r.touchId, r)
  return out
}
