/**
 * Enrolling a campaign: one draft per enrollable contact, the first
 * production caller of `draftOpener` (§8.4).
 *
 * Enrolment QUEUES; the single send path decides. Every row written here is
 * `awaiting_approval` — or `queued` when the campaign auto-sends — and never
 * `approved`: a person approves the words (§2.4), and 0011 makes an approval
 * without an approver unstorable anyway. Whichever it is, the worker runs it
 * through `decideSend` at the moment of sending, so a rule that changed in
 * the hour since (an opt-out, a pause, the cap) still wins.
 *
 * What it deliberately does NOT read is the suppression list. §2.1 says
 * suppression is checked "in the send path, not the campaign builder": a
 * builder that also checked would be a second opinion that could be right
 * while the sender was wrong. A suppressed contact is therefore enrolled, and
 * refused `suppressed` by `dispatchTouch` — recorded on the row, counted on
 * the campaign card. The one exception is a dry run, which reports a HINT —
 * how many of the drafts the sender would refuse as suppressed today — read
 * through `previewSend`, which reads exactly what the sender reads and
 * decides nothing about the plan.
 *
 * The rules — who may be drafted to, what the draft says, which earlier rows
 * count and what they mean — are pure and live in
 * `packages/core/src/enrolment.ts`. This file gathers the rows and writes the
 * drafts, and says the earlier-row rule twice: once in the read that names a
 * skip, and again in the INSERT's own NOT EXISTS. That statement runs in a
 * short transaction under a per-person advisory lock (`insertDraft`), so two
 * enrolments racing for one person write one draft: the NOT EXISTS alone
 * could not see the other's uncommitted row.
 *
 * A model may reword an opener's body (`refine`), only for drafts a person
 * reads — never under auto-send — and the template it reworded is kept
 * beside the draft in the same transaction (`draft_originals`, 0031), so
 * /approvals can say the assistant changed it, and show what.
 */
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import {
  ENROL_IGNORED_REFUSALS, ENROL_LIMIT_DEFAULT, ENROL_LIMIT_MAX, enrolCompanyGate,
  enrolIgnoredStatuses, enrolPriorScope, enrolPriorSkip, enrolSkipCounts, enrollableContact, enrolmentDraft, isStale,
  parseIcpDefinition, staleAfterDaysOf, type Draft, type EnrolChannel, type EnrolPriorRow, type EnrolSkip,
  type IcpDefinition,
} from '@agency/core'
import * as schema from './schema.js'
import type { AgencyDb } from './repository.js'
import { activeIcpProfile, companyList, latestScanWithFindings } from './repository.js'
import { appendAudit } from './approvals.js'
import { readCampaign } from './campaigns.js'
import { listContactsForCompany } from './contacts.js'
import { previewSend } from './send-preview.js'
import { draftWordsProblem } from './outreach.js'

export interface EnrolQueued {
  /** The draft written, or null in a dry run, which writes nothing. */
  readonly touchId: string | null
  readonly contactId: string
  readonly companyId: string
}

export interface EnrolSkipped {
  readonly companyId: string
  /** Null when the whole company was skipped before its people were read. */
  readonly contactId: string | null
  readonly why: EnrolSkip
}

export type EnrolOutcome =
  | {
      readonly ok: true
      readonly dryRun: boolean
      /** What every draft was (or would be) written as. Never `approved`. */
      readonly status: 'queued' | 'awaiting_approval'
      readonly queued: readonly EnrolQueued[]
      readonly skipped: readonly EnrolSkipped[]
      /**
       * True when at least one more person would have been drafted to but the
       * limit was reached. Enrolling again continues: everyone drafted this
       * time is `already_enrolled` next time.
       */
      readonly truncated: boolean
      /**
       * True when the caller's `stopWhen` ended the run before the limit —
       * `truncated` is true beside it, and enrolling again continues the same
       * way. Always false for a caller that passes none.
       */
      readonly outOfTime: boolean
      readonly limit: number
      /**
       * Dry run only: how many of the planned drafts the send path would
       * refuse as suppressed if they were sent now. A hint read through
       * `previewSend`; the plan does not change because of it. Null when
       * drafts were actually written, or when `stopWhen` ended the check
       * before every planned draft was read.
       */
      readonly suppressedHint: number | null
      /**
       * How many of the drafts stored hold words the refiner reworded from the
       * template (0031: each with its `draft_originals` row). Always 0 on a dry
       * run, under auto-send — a model never polishes words stored `queued` —
       * and for a caller that passes no refiner.
       */
      readonly polished: number
    }
  | {
      readonly ok: false
      readonly reason: 'no_such_campaign' | 'campaign_done' | 'campaign_channel_unsupported' | 'no_icp'
      readonly message: string
    }

/**
 * Queue one draft per enrollable contact of every qualifying, fresh,
 * reachable company — or, with `dryRun`, say what that would do and write
 * nothing at all.
 *
 * Companies are taken highest score first, so the limit keeps the best leads.
 * Freshness is decided from the scan's `ran_at` through `isStale`, never from
 * `findings.stale`, which is a cache as of the last scan (§2.2).
 */
export async function enrolCampaign(
  db: AgencyDb,
  args: {
    readonly orgId: string
    readonly campaignId: string
    /** A users.id, for the audit row. */
    readonly actor: string
    /** Who signs the drafts. Null leaves them unsigned, as `draftOpener` does. */
    readonly senderName?: string | null
    readonly dryRun?: boolean
    readonly limit?: number
    readonly now?: Date
    /**
     * Asked before each company, each draft and each dry-run preview: true
     * ends the run there, as the limit does (`truncated`, `outOfTime`), so a
     * caller with a time budget — the agent's tool, which an MCP call cuts
     * off at 30 s — answers inside it rather than drafting on after it has
     * been told the call failed. The web route passes none.
     */
    readonly stopWhen?: () => boolean
    /**
     * Polishes a company's opener before it is written: once per company,
     * outside any transaction, and only when a draft is about to be stored
     * for a person to read — never when the campaign auto-sends, read as
     * enrolment reads the campaign, because a `queued` row goes out with
     * nobody reading its words (review, 2026-10-16: the tool refuses an
     * auto-send campaign before it calls, and an owner switching auto-send on
     * in between got model words queued). Only the BODY is taken, and only
     * when it can be stored (`draftWordsProblem`) and differs from the
     * template; the subject is always the template's, and the template is
     * kept beside the words (`draft_originals`, 0031). The agent's tool
     * passes the worker's model (`refineDraft`, which keeps every observed
     * claim or hands the words back unchanged); the web route passes none,
     * and the template stands. A refiner that throws, or answers with words
     * that could not be stored — a U+0000 failed the INSERT and enrolment
     * with it — leaves the template too: a model is an improvement, never a
     * requirement.
     */
    readonly refine?: (draft: Draft) => Promise<Draft>
  },
): Promise<EnrolOutcome> {
  const now = args.now ?? new Date()
  const dryRun = args.dryRun === true
  const limit = boundedLimit(args.limit)

  const campaign = await readCampaign(db, args.orgId, args.campaignId)
  if (!campaign) {
    return { ok: false, reason: 'no_such_campaign', message: 'No campaign with that id is in this org. Nothing was queued.' }
  }
  if (campaign.status === 'done') {
    return {
      ok: false,
      reason: 'campaign_done',
      message: `${campaign.name} is marked done, so nothing is enrolled into it. Set it back to draft or active first.`,
    }
  }
  // §2.1: enrolment is cold outreach, and cold is email and LinkedIn only.
  // `campaignInput` also offers SMS (0019) — a campaign every SMS is filed
  // under, never one enrolment fills — and the column's CHECK allows five
  // channels, so a row on any other must not become cold SMS here. The
  // sentence for an SMS campaign says where its messages ARE written, or
  // the refusal points nowhere.
  if (campaign.channel !== 'email' && campaign.channel !== 'linkedin') {
    return {
      ok: false,
      reason: 'campaign_channel_unsupported',
      message:
        `${campaign.name} is on ${campaign.channel}, which is not a cold channel. Enrolment writes email and LinkedIn drafts only.` +
        (campaign.channel === 'sms' ? ' SMS is drafted per person with Draft SMS on /contacts.' : ''),
    }
  }
  const channel: EnrolChannel = campaign.channel

  const icpRow = await activeIcpProfile(db, args.orgId)
  let icp: IcpDefinition | null = null
  try {
    icp = icpRow ? parseIcpDefinition(icpRow.definition) : null
  } catch {
    icp = null
  }
  if (!icp) {
    return {
      ok: false,
      reason: 'no_icp',
      message: 'There is no readable active ICP profile, so nothing can say which companies qualify or what their gaps mean.',
    }
  }
  const staleAfter = staleAfterDaysOf(icp)

  const [org] = await db.select({ name: schema.orgs.name }).from(schema.orgs).where(eq(schema.orgs.id, args.orgId)).limit(1)
  const agencyName = org?.name ?? ''

  // The contact's zone falls back to the company's, as the sender's does.
  const zoneRows = await db
    .select({ id: schema.companies.id, timeZone: schema.companies.timeZone })
    .from(schema.companies)
    .where(eq(schema.companies.orgId, args.orgId))
  const companyZone = new Map(zoneRows.map((r) => [r.id, r.timeZone]))

  // Highest score first; `companyList` is already by domain, and the sort is
  // stable, so ties stay alphabetical.
  const companies = [...(await companyList(db, args.orgId))].sort((a, b) => (b.score ?? -1) - (a.score ?? -1))

  const status = campaign.autoSend ? ('queued' as const) : ('awaiting_approval' as const)
  const prior: PriorRule = {
    orgId: args.orgId,
    campaignId: campaign.id,
    channel,
    autoSend: campaign.autoSend,
  }
  const queued: EnrolQueued[] = []
  const skipped: EnrolSkipped[] = []
  let polishedCount = 0
  let truncated = false
  let outOfTime = false
  const stop = (): boolean => {
    if (args.stopWhen?.() !== true) return false
    truncated = true
    outOfTime = true
    return true
  }

  companies: for (const c of companies) {
    if (stop()) break
    // A cheap first pass from the list's own scan and score, so findings are
    // read only for companies that could qualify. The decision that counts is
    // the one below, over the rows `latestScanWithFindings` returns.
    const early = enrolCompanyGate(
      c.lastScanAt ? { ok: c.lastScanOk === true, stale: isStale(c.lastScanAt, staleAfter, now) } : null,
      c.lastScanAt ? { score: c.score ?? 0, tier: c.tier, qualified: c.qualified, disqualifiedReason: c.disqualifiedReason } : null,
    )
    if (early) {
      skipped.push({ companyId: c.companyId, contactId: null, why: early })
      continue
    }

    const found = await latestScanWithFindings(db, args.orgId, c.companyId)
    const verdict = enrolmentDraft({
      company: { domain: c.domain, name: c.name },
      icp,
      findings: (found?.findings ?? []).map((f) => ({
        signalKey: f.signalKey,
        observed: f.observed,
        gap: f.gap,
        weight: f.weight,
        detail: f.detail,
        evidence: (f.evidence ?? {}) as Record<string, unknown>,
        scored: f.scored,
      })),
      scan: found
        ? { ranAt: found.scan.ranAt, ok: found.scan.ok, error: found.scan.error, stale: isStale(found.scan.ranAt, staleAfter, now) }
        : null,
      score: found?.score
        ? {
            score: found.score.score,
            tier: found.score.tier,
            qualified: found.score.qualified,
            disqualifiedReason: found.score.disqualifiedReason,
          }
        : null,
      agencyName,
      senderName: args.senderName ?? null,
    })
    if (!verdict.ok) {
      skipped.push({ companyId: c.companyId, contactId: null, why: verdict.why })
      continue
    }

    const people = await listContactsForCompany(db, args.orgId, c.companyId)
    if (people.length === 0) {
      skipped.push({ companyId: c.companyId, contactId: null, why: 'no_contact' })
      continue
    }

    const earlierRows = await priorRows(db, prior, people.map((p) => p.id))
    // The opener depends on the company alone, so it is polished once, for
    // the first person a draft is stored for, and reused for the rest.
    let opener: Opener | null = null

    for (const p of people) {
      const who = enrollableContact(p, companyZone.get(c.companyId) ?? null, channel)
      if (!who.ok) {
        skipped.push({ companyId: c.companyId, contactId: p.id, why: who.why })
        continue
      }
      const earlier = enrolPriorSkip(
        earlierRows.filter((t) => t.contactId === p.id),
        campaign.autoSend,
      )
      if (earlier) {
        skipped.push({ companyId: c.companyId, contactId: p.id, why: earlier })
        continue
      }
      if (queued.length >= limit) {
        truncated = true
        break companies
      }
      if (stop()) break companies
      if (dryRun) {
        queued.push({ touchId: null, contactId: p.id, companyId: c.companyId })
        continue
      }

      if (opener === null) opener = await polished(verdict.draft, status === 'awaiting_approval' ? args.refine : undefined, channel)
      const touchId = await insertDraft(db, prior, {
        contactId: p.id,
        companyId: c.companyId,
        status,
        subject: opener.words.subject,
        body: opener.words.body,
        templateBody: opener.templateBody,
      })
      if (touchId) {
        queued.push({ touchId, contactId: p.id, companyId: c.companyId })
        if (opener.templateBody !== null) polishedCount += 1
        continue
      }
      // No row means a row that counts landed between the read above and
      // this statement — another enrolment's draft, a send, a denial — and
      // the INSERT's NOT EXISTS saw it. Read again to say which.
      const recheck = enrolPriorSkip(await priorRows(db, prior, [p.id]), campaign.autoSend)
      skipped.push({ companyId: c.companyId, contactId: p.id, why: recheck ?? 'already_enrolled' })
    }
  }

  let suppressedHint: number | null = null
  if (dryRun) {
    suppressedHint = 0
    for (const q of queued) {
      if (args.stopWhen?.() === true) {
        // A count of some of them would read as a count of all.
        suppressedHint = null
        outOfTime = true
        break
      }
      const preview = await previewSend(db, { orgId: args.orgId, contactId: q.contactId, campaignId: campaign.id, now })
      if (preview.ok && preview.facts.suppressed) suppressedHint++
    }
  } else {
    // Counts only: never an id list, an address, a subject or a body (§2.3).
    await appendAudit(db, {
      orgId: args.orgId,
      actor: args.actor,
      action: 'campaign.enrolled',
      subjectType: 'campaign',
      subjectId: campaign.id,
      detail: {
        campaignId: campaign.id,
        queued: queued.length,
        skipped: enrolSkipCounts(skipped),
        status,
        limit,
        truncated,
      },
    }).catch(() => {})
  }

  return { ok: true, dryRun, status, queued, skipped, truncated, outOfTime, limit, suppressedHint, polished: polishedCount }
}

function boundedLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return ENROL_LIMIT_DEFAULT
  return Math.min(Math.max(Math.trunc(limit), 1), ENROL_LIMIT_MAX)
}

/** What the earlier-row rule needs to know, for the read and for the insert. */
interface PriorRule {
  readonly orgId: string
  readonly campaignId: string
  readonly channel: EnrolChannel
  readonly autoSend: boolean
}

/**
 * The earlier outbound rows that `enrolPriorSkip` reads for these people:
 * this campaign's, and — under auto-send, `enrolPriorScope` — every
 * campaign's on the same channel too. Ignored rows are returned as well; the
 * rule in core decides what they mean.
 */
async function priorRows(
  db: AgencyDb,
  rule: PriorRule,
  contactIds: readonly string[],
): Promise<(EnrolPriorRow & { readonly contactId: string | null })[]> {
  if (contactIds.length === 0) return []
  const thisCampaign = eq(schema.touches.campaignId, rule.campaignId)
  return db
    .select({
      contactId: schema.touches.contactId,
      status: schema.touches.status,
      refusalCode: schema.touches.refusalCode,
    })
    .from(schema.touches)
    .where(
      and(
        eq(schema.touches.orgId, rule.orgId),
        eq(schema.touches.direction, 'out'),
        inArray(schema.touches.contactId, [...contactIds]),
        enrolPriorScope(rule.autoSend) === 'channel'
          ? or(thisCampaign, eq(schema.touches.channel, rule.channel))
          : thisCampaign,
      ),
    )
}

/** A company's opener as stored: its words, and the template's body when a model reworded it. */
interface Opener {
  readonly words: Draft
  /** The template's body when `words.body` is the refiner's, else null. */
  readonly templateBody: string | null
}

/**
 * The refiner's BODY under the template's subject, or the template alone when
 * there is no refiner, it throws, or its body is one that cannot be stored
 * (`draftWordsProblem`: blank, over `DRAFT_BODY_MAX`, a U+0000) or is the
 * template's own. `refineDraft` only ever changes the body; taking its whole
 * draft let a refiner's subject through unread by any check.
 */
async function polished(
  draft: Draft,
  refine: ((d: Draft) => Promise<Draft>) | undefined,
  channel: string,
): Promise<Opener> {
  const template: Opener = { words: draft, templateBody: null }
  if (!refine) return template
  try {
    const out = await refine(draft)
    const body = typeof out?.body === 'string' ? out.body : ''
    if (!body.trim() || body === draft.body || draftWordsProblem(channel, draft.subject, body) !== null) return template
    return { words: { ...draft, body }, templateBody: draft.body }
  } catch {
    return template
  }
}

/**
 * One draft, written only if the person has no earlier row that counts.
 *
 * The check lives in the INSERT's own SELECT rather than in a read before it,
 * and the statement runs in a short transaction that first takes
 * `pg_advisory_xact_lock` on (org, contact, channel). On its own the NOT
 * EXISTS could not see an uncommitted row, so two enrolments pressed at once
 * — or two auto-send campaigns on one channel, the case `enrolPriorScope`
 * exists for — could both insert an opener for the same person, and under
 * auto-send both are `queued` and go out unread; they never reach
 * /approvals. Review round 3, finding 10. With the lock, the second INSERT
 * waits for the first transaction to commit and, under READ COMMITTED,
 * takes its snapshot after it, so its NOT EXISTS sees the first draft. The
 * key covers every row that can count for the person: a row of this
 * campaign is on its channel, and under auto-send the rule reads the
 * channel. The pattern 0018's other writers use (`claimRescan`,
 * `usersRevoke`), and one that works through a transaction pooler.
 *
 * Not a constraint on purpose: the table legitimately holds several rows for
 * one pair (`sender.test.ts`'s batch-order test inserts five approved rows
 * for one), and a partial unique index would be a migration this feature
 * does not own.
 *
 * It is `enrolPriorSkip`'s rule in SQL, over `priorRows`'s rows: a row
 * counts unless it is `refused` with a code in `ENROL_IGNORED_REFUSALS`, or
 * has a status `enrolIgnoredStatuses` ignores. A `refused` row with no code
 * (0010 makes one unstorable) counts, as core reads it.
 *
 * Raw SQL because the typed builder's INSERT … SELECT must list every column
 * of `touches` in table order; naming only the columns written leaves the
 * rest to their defaults, as `.values()` would.
 */
async function insertDraft(
  db: AgencyDb,
  rule: PriorRule,
  d: {
    readonly contactId: string
    readonly companyId: string
    readonly status: 'queued' | 'awaiting_approval'
    readonly subject: string
    readonly body: string
    /**
     * The template's body when `body` is a model's (0031): written beside the
     * draft, in its transaction, so polished words never exist without their
     * original. No savepoint — a fault rolls the draft back with it and
     * throws, as any fault here does.
     */
    readonly templateBody?: string | null
  },
): Promise<string | null> {
  const list = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `)
  const ignoredStatuses = enrolIgnoredStatuses(rule.autoSend)
  const res: unknown = await db.transaction(async (tx) => {
    const t = tx as unknown as AgencyDb
    await t.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('enrol.draft'), hashtext(${`${rule.orgId}:${d.contactId}:${rule.channel}`}))`,
    )
    const inserted: unknown = await t.execute(sql`
      INSERT INTO touches (org_id, campaign_id, contact_id, company_id, channel, direction, status, subject, body)
      SELECT ${rule.orgId}::uuid, ${rule.campaignId}::uuid, ${d.contactId}::uuid, ${d.companyId}::uuid,
             ${rule.channel}, 'out', ${d.status}, ${d.subject}, ${d.body}
      WHERE NOT EXISTS (
        SELECT 1 FROM touches t
         WHERE t.org_id = ${rule.orgId}::uuid
           AND t.contact_id = ${d.contactId}::uuid
           AND t.direction = 'out'
           AND (t.campaign_id = ${rule.campaignId}::uuid${
             enrolPriorScope(rule.autoSend) === 'channel' ? sql` OR t.channel = ${rule.channel}` : sql``
           })
           AND NOT (t.status = 'refused' AND coalesce(t.refusal_code, '') IN (${list(ENROL_IGNORED_REFUSALS)}))${
             ignoredStatuses.length > 0 ? sql` AND t.status NOT IN (${list(ignoredStatuses)})` : sql``
           }
      )
      RETURNING id`)
    const id = insertedId(inserted)
    if (id !== null && d.templateBody != null) {
      await t.insert(schema.draftOriginals).values({ orgId: rule.orgId, touchId: id, templateBody: d.templateBody, polishedBody: d.body })
    }
    return id
  })
  return typeof res === 'string' ? res : null
}

/** The id an `INSERT … RETURNING id` answered, or null when it inserted nothing. */
function insertedId(res: unknown): string | null {
  // node-postgres and PGlite both answer `{ rows }`; an array is accepted too
  // so a driver that returns rows bare cannot read as "nothing inserted".
  const rows = Array.isArray(res) ? res : ((res as { rows?: unknown[] } | null)?.rows ?? [])
  const first = rows[0] as { id?: unknown } | undefined
  return typeof first?.id === 'string' ? first.id : null
}
