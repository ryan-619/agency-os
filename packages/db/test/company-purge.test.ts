/**
 * Delete everywhere (2026-10-22), against a real engine.
 *
 * The operator: "clear up all the previous companies, all of them from
 * everywhere … one click". `companyPurge` takes a company and every row about
 * it or its people — whatever went or came — and keeps exactly two things:
 * the suppression list, which it only ever ADDS to, and the audit log.
 *
 * What is held here:
 *
 *  - a company with every kind of row (sent and received email, a STOP, a
 *    colleague's STOP, a refusal, an unrecorded opt-out, an SMS from a
 *    template, calls, a won deal, a sent quote with its link, a sent proposal
 *    with its share, a held meeting, a LinkedIn step, an "asked to stop"
 *    call, notes, research, scans, a site audit, a follow-up run, a reply
 *    suggestion and a draft's original) leaves NO row anywhere naming it or
 *    its people — every table with a `company_id` or `contact_id` column is
 *    found from the database's own catalogue, never listed by hand;
 *  - every "no" is on the suppression list afterwards, and a person who
 *    never said no gets nothing;
 *  - another company and another org are untouched, and the audit row says
 *    what went;
 *  - it refuses only a message being sent right now and a "no" it could not
 *    keep — a row it cannot read, or a suppression the database will not
 *    write — and then nothing is written; a "no" with no key of theirs on
 *    file at all has nothing to keep, and is counted, not refused;
 *  - an "asked to stop" call keeps the number THAT outcome suppressed, not
 *    the company's phone as it reads now;
 *  - an email that went keeps what its opt-out needs (0032) — the rest is in
 *    `purged-messages.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { drizzle } from 'drizzle-orm/pglite'
import { and, eq } from 'drizzle-orm'
import * as schema from '../src/schema.js'
import type { AgencyDb } from '../src/repository.js'
import { companyPurge, deletedCompanyKeys, sharedNumberOptOutReason, tasksRecordOutcome } from '../src/queries.js'
import { migratedDb, type TestDb } from './helpers.js'

const NOON = new Date('2026-09-15T12:00:00.000Z')
const LATER = new Date('2026-10-22T09:00:00.000Z')
const NOWHERE = '00000000-0000-4000-8000-000000000000'
// A link's expiry is far in the future: share links refuse one that expires before the database's own
// now(), and an expiry near the test's dates broke the test the day the calendar passed it (2026-10-22).
const FAR = new Date('2099-01-01T00:00:00.000Z')

describe('companyPurge — delete everywhere', () => {
  let test: TestDb
  let db: AgencyDb
  let orgId: string
  let otherOrgId: string
  let ownerId: string
  let icpId: string
  let companyId: string
  let campaignId: string
  let tokens = 0
  const tokenHash = () => (++tokens).toString(16).padStart(64, '0')

  beforeEach(async () => {
    test = await migratedDb()
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    orgId = (await db.insert(schema.orgs).values({ name: 'Accemy' }).returning())[0]!.id
    otherOrgId = (await db.insert(schema.orgs).values({ name: 'Somebody Else' }).returning())[0]!.id
    ownerId = (await db.insert(schema.users).values({ orgId, email: 'owner@accemy.test', role: 'owner' }).returning())[0]!.id
    icpId = (await db.insert(schema.icpProfiles).values({ orgId, name: 'Default', definition: {}, active: true }).returning())[0]!.id
    companyId = (
      await db
        .insert(schema.companies)
        .values({
          orgId, domain: 'rentman.io', name: 'Rentman', googlePlaceId: 'ChIJrentman', listingCheckedAt: NOON,
          phone: '+914422223333',
        })
        .returning()
    )[0]!.id
    campaignId = (
      await db.insert(schema.campaigns).values({ orgId, name: 'Q4', channel: 'email', status: 'active' }).returning()
    )[0]!.id
  }, 30_000)

  afterEach(async () => {
    await test?.close()
  })

  const contact = async (values: Partial<typeof schema.contacts.$inferInsert> = {}, company = companyId, org = orgId) =>
    (await db.insert(schema.contacts).values({ orgId: org, companyId: company, firstName: 'Alex', ...values }).returning())[0]!.id
  const touch = async (values: Partial<typeof schema.touches.$inferInsert>, org = orgId) =>
    (await db.insert(schema.touches).values({ orgId: org, channel: 'email', direction: 'out', status: 'awaiting_approval', ...values }).returning())[0]!.id
  const companyDeleted = () =>
    db.select().from(schema.auditLog).where(and(eq(schema.auditLog.orgId, orgId), eq(schema.auditLog.action, 'company.deleted')))
  const suppressed = async (org = orgId) =>
    (await db.select().from(schema.suppressions).where(eq(schema.suppressions.orgId, org)))
      .map((s) => `${s.kind}:${s.value}`)
      .sort()
  const exists = async (id: string) =>
    (await db.select({ id: schema.companies.id }).from(schema.companies).where(eq(schema.companies.id, id))).length === 1

  /** Every (table, column) the database itself says names a company or a contact. */
  const namingColumns = async (): Promise<{ table: string; column: string }[]> => {
    const r = await test.pg.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name IN ('company_id', 'contact_id')
        ORDER BY table_name, column_name`,
    )
    return r.rows.map((x) => ({ table: x.table_name, column: x.column_name }))
  }
  /** How many rows anywhere still name one of these ids. */
  const stillNaming = async (ids: readonly string[]): Promise<Record<string, number>> => {
    const out: Record<string, number> = {}
    for (const { table, column } of await namingColumns()) {
      const r = await test.pg.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM "${table}" WHERE "${column}" = ANY($1::uuid[])`,
        [ids],
      )
      const n = r.rows[0]!.n
      if (n > 0) out[`${table}.${column}`] = n
    }
    return out
  }

  it('finds every table that names a company or a contact from the catalogue, so the check below cannot pass on an empty list', async () => {
    const tables = new Set((await namingColumns()).map((c) => c.table))
    for (const t of [
      'contacts', 'touches', 'calls', 'consents', 'notes', 'tasks', 'meetings', 'proposals', 'quotes', 'share_links',
      'deals', 'scans', 'findings', 'scores', 'site_audits', 'company_research', 'sequence_runs',
    ]) {
      expect(tables, t).toContain(t)
    }
  })

  it('removes a company with every kind of row, keeps every “no” on the suppression list and nothing else', async () => {
    // --- its people -------------------------------------------------------
    // Alex: written to, answered, called — and never said no.
    const alex = await contact({ email: 'alex@rentman.io', phone: '+919876543210', linkedinUrl: 'https://www.linkedin.com/in/alex-r' })
    // Sam: replied STOP.
    const sam = await contact({ firstName: 'Sam', email: 'sam@rentman.io' })
    // Ravi: said no to SMS on /contacts.
    const ravi = await contact({ firstName: 'Ravi', email: 'ravi@rentman.io', phone: '+919812345678' })
    // Meena: an opt-out of hers could not be recorded.
    const meena = await contact({
      firstName: 'Meena', email: 'meena@rentman.io', linkedinUrl: 'https://linkedin.com/in/meena-k',
      pausedAt: NOON, pausedReason: `opt-out not recorded: reply ${NOON.toISOString()} (suppression_failed)`,
    })
    // Kiran: texted from a registered template, never said no.
    const kiran = await contact({ firstName: 'Kiran', phone: '+919811111111' })
    const people = [alex, sam, ravi, meena, kiran]

    // --- messages ---------------------------------------------------------
    const opener = await touch({
      campaignId, contactId: alex, companyId, status: 'sent', sentAt: NOON, recipient: 'alex@rentman.io', subject: 'Hi', body: 'An opener.',
    })
    const reply = await touch({ contactId: alex, companyId, direction: 'in', status: 'replied', recipient: 'alex@rentman.io', body: 'Tell me more', replyKind: 'interested', inReplyTo: opener })
    const answer = await touch({ contactId: alex, companyId, answersTouchId: reply, recipient: 'alex@rentman.io', body: 'Gladly.' })
    // Sam's STOP: already suppressed when it came in, as a reply's opt-out is.
    await db.insert(schema.suppressions).values({ orgId, kind: 'email', value: 'sam@rentman.io', reason: 'replied stop', source: 'reply' })
    await touch({ contactId: sam, companyId, direction: 'in', status: 'replied', recipient: 'sam@rentman.io', body: 'STOP', replyKind: 'opted_out' })
    // A colleague's STOP, filed under Alex: the colleague's address is the one that asked.
    await touch({ contactId: alex, companyId, direction: 'in', status: 'replied', recipient: 'priya@rentman.io', body: 'Remove me', replyKind: 'opted_out' })
    // An SMS to Kiran, from its registered template.
    const template = (await db.insert(schema.messageTemplates).values({ orgId, channel: 'sms', externalId: '1107', senderId: 'ACMEIN', category: 'transactional', body: 'Hi {#var#}' }).returning())[0]!.id
    await touch({ contactId: kiran, companyId, channel: 'sms', templateId: template, status: 'sent', sentAt: NOON, recipient: '+919811111111', body: 'Hi Kiran' })
    // A LinkedIn step a person sent from /tasks.
    const linkedin = await touch({ campaignId, contactId: alex, companyId, channel: 'linkedin', status: 'sent', sentAt: NOON, recipient: 'https://www.linkedin.com/in/alex-r' })
    // A reworded opener, and a suggested answer to the reply.
    const polished = await touch({ campaignId, contactId: ravi, companyId, body: 'Polished words.' })
    await db.insert(schema.draftOriginals).values({ orgId, touchId: polished, templateBody: 'Template words.', polishedBody: 'Polished words.' })
    await db.insert(schema.replySuggestions).values({ orgId, touchId: reply, status: 'drafted', body: 'A suggested answer.', model: 'test' })
    // A company-only draft (the agent's), with no campaign.
    await touch({ companyId, subject: 'Hello', body: 'From queue_touch.' })

    // --- consents, calls ------------------------------------------------
    await db.insert(schema.consents).values([
      { orgId, contactId: alex, channel: 'email', granted: true, source: 'form' },
      { orgId, contactId: ravi, channel: 'sms', granted: false, source: 'said no on the phone' },
    ])
    await db.insert(schema.calls).values([
      { orgId, contactId: alex, companyId, direction: 'in', fromNumber: '+919876543210', toNumber: '+914400000000' },
      { orgId, companyId, direction: 'in', fromNumber: '+14155550100', toNumber: '+914400000000', optedOutAt: NOON, outcome: 'opted_out' },
      { orgId, contactId: kiran, direction: 'out', touchId: opener, fromNumber: '+914400000000', toNumber: '+919811111111' },
    ])

    // --- the pipeline -----------------------------------------------------
    const dealId = (await db.insert(schema.deals).values({ orgId, companyId, stage: 'won', closedAt: NOON }).returning())[0]!.id
    await db.insert(schema.meetings).values({ orgId, companyId, contactId: alex, dealId, startsAt: NOON, timeZone: 'UTC', outcome: 'held' })
    const scanId = (await db.insert(schema.scans).values({ orgId, companyId, ok: true }).returning())[0]!.id
    await db.insert(schema.findings).values({ orgId, scanId, companyId, signalKey: 'csp', observed: true, gap: false })
    await db.insert(schema.scores).values({ orgId, companyId, icpProfileId: icpId, score: 50, scanId })
    const proposalId = (await db.insert(schema.proposals).values({ orgId, companyId, dealId, scanId, title: 'Proposal', document: {}, status: 'sent' }).returning())[0]!.id
    const share = (await db.insert(schema.proposalShares).values({ orgId, proposalId, tokenHash: tokenHash(), createdBy: ownerId, expiresAt: FAR }).returning())[0]!.id
    const quoteId = (
      await db
        .insert(schema.quotes)
        .values({
          orgId, companyId, contactId: alex, number: 'Q-2026-0007', title: 'Website', validUntil: '2026-10-30', status: 'sent', sentAt: NOON,
          seller: { name: 'Accemy' }, items: [{ name: 'Website', quantity: 1, unit: 'one_off', unitPrice: 25000 }],
        })
        .returning()
    )[0]!.id
    await db.insert(schema.shareLinks).values([
      { orgId, kind: 'quote', companyId, quoteId, tokenHash: tokenHash(), expiresAt: FAR },
      { orgId, kind: 'report', companyId, tokenHash: tokenHash(), expiresAt: FAR },
    ])
    await db.insert(schema.tasks).values([
      { orgId, companyId, touchId: linkedin, kind: 'linkedin_send', title: 'Send it', doneAt: NOON, doneBy: ownerId },
      { orgId, companyId, kind: 'call', title: 'Call Rentman', doneAt: NOON, doneBy: ownerId, outcome: 'asked_to_stop' },
      { orgId, companyId, dealId, kind: 'todo', title: 'Collect the advance' },
    ])
    await db.insert(schema.notes).values([
      { orgId, companyId, authorUserId: ownerId, body: 'A note.' },
      { orgId, companyId, contactId: alex, authorUserId: ownerId, body: 'Alex prefers mornings.' },
    ])
    await db.insert(schema.companyResearch).values({ orgId, companyId, claim: 'Has three offices', sourceUrl: 'https://inc42.com/rentman' })
    await db.insert(schema.siteAudits).values({ orgId, companyId, strategy: 'mobile', url: 'https://rentman.io/', ok: true })
    await db.insert(schema.sequenceRuns).values({ orgId, campaignId, contactId: alex, startedAt: NOON, anchorAt: NOON })

    // --- what must be left alone ------------------------------------------
    const otherCompany = (await db.insert(schema.companies).values({ orgId, domain: 'carbonmaps.io', name: 'Carbon Maps' }).returning())[0]!.id
    const otherPerson = await contact({ email: 'jo@carbonmaps.io' }, otherCompany)
    const otherTouch = await touch({ campaignId, contactId: otherPerson, companyId: otherCompany, status: 'sent', sentAt: NOON })
    const theirCompany = (await db.insert(schema.companies).values({ orgId: otherOrgId, domain: 'rentman.io' }).returning())[0]!.id
    const theirPerson = await contact({ email: 'sam@rentman.io' }, theirCompany, otherOrgId)
    await db.insert(schema.consents).values({ orgId: otherOrgId, contactId: theirPerson, channel: 'email', granted: false, source: 'said no' })
    const before = await suppressed()

    const r = await companyPurge(db, { orgId, companyId, actor: ownerId, now: LATER })
    expect(r).toEqual({
      ok: true,
      contacts: 5, messages: 9, replies: 3, calls: 3, consents: 2, notes: 2, tasks: 3, meetings: 1, proposals: 1, quotes: 1,
      links: 3, deals: 1, scans: 1, research: 1, siteAudits: 1, suppressionsWritten: 6, suppressionsKept: 7, noKeyNos: 0,
      messagesKept: 1,
    })

    // Nothing anywhere names the company or its people.
    expect(await exists(companyId)).toBe(false)
    expect(await stillNaming([companyId, ...people])).toEqual({})
    // Nor the rows that hang off its messages and proposal.
    expect(await db.select().from(schema.replySuggestions).where(eq(schema.replySuggestions.orgId, orgId))).toHaveLength(0)
    expect(await db.select().from(schema.draftOriginals).where(eq(schema.draftOriginals.orgId, orgId))).toHaveLength(0)
    expect(await db.select().from(schema.proposalShares).where(eq(schema.proposalShares.id, share))).toHaveLength(0)
    expect(await db.select().from(schema.touches).where(eq(schema.touches.id, answer))).toHaveLength(0)

    // Every "no" is kept — and nothing for Alex or Kiran, who never said one.
    expect(before).toEqual(['email:sam@rentman.io'])
    expect(await suppressed()).toEqual([
      'email:meena@rentman.io', // her opt-out could not be recorded: every key of hers
      'email:priya@rentman.io', // the colleague who asked, never the contact it was filed under
      'email:sam@rentman.io', // already there from his STOP
      'linkedin:in/meena-k',
      'phone:+14155550100', // a caller asked to stop
      'phone:+914422223333', // the company's phone, from the call where they asked to stop
      'phone:+919812345678', // Ravi said no to SMS
    ])
    const written = await db.select().from(schema.suppressions).where(and(eq(schema.suppressions.orgId, orgId), eq(schema.suppressions.value, '+919812345678')))
    expect(written[0]).toMatchObject({ source: 'erasure' })
    expect(written[0]!.reason).toBe('they said no to sms — kept when rentman.io was deleted everywhere, 2026-10-22')
    // The opener that went to Alex keeps what an unsubscribe from it needs — and
    // nothing else of any message: not the reply, the draft, the text or the step.
    const keptMessages = await db.select().from(schema.purgedMessages)
    expect(keptMessages.map((m) => ({ orgId: m.orgId, touchId: m.touchId, recipient: m.recipient, sentAt: m.sentAt }))).toEqual([
      { orgId, touchId: opener, recipient: 'alex@rentman.io', sentAt: NOON },
    ])
    // The template a message was checked against is the registration's record, untouched.
    expect(await db.select().from(schema.messageTemplates).where(eq(schema.messageTemplates.id, template))).toHaveLength(1)

    // Another company, and another org, untouched.
    expect(await exists(otherCompany)).toBe(true)
    expect(await db.select().from(schema.touches).where(eq(schema.touches.id, otherTouch))).toHaveLength(1)
    expect(await exists(theirCompany)).toBe(true)
    expect(await db.select().from(schema.consents).where(eq(schema.consents.orgId, otherOrgId))).toHaveLength(1)
    expect(await suppressed(otherOrgId)).toEqual([])

    // The audit row: a delete, marked purged, with the company's keys and what went.
    const [row] = await companyDeleted()
    expect(row).toMatchObject({ actor: ownerId, subjectType: 'company', subjectId: companyId })
    expect(row!.detail).toEqual({
      purged: true, domain: 'rentman.io', name: 'Rentman', placeId: 'ChIJrentman',
      contacts: 5, messages: 9, replies: 3, calls: 3, consents: 2, notes: 2, tasks: 3, meetings: 1, proposals: 1, quotes: 1,
      links: 3, deals: 1, scans: 1, research: 1, siteAudits: 1, suppressionsWritten: 6, suppressionsKept: 7, noKeyNos: 0,
      messagesKept: 1,
    })
    expect(JSON.stringify(row)).not.toMatch(/@|\+91/)
    // …which keeps the night shift and the agent from filing it again.
    const keys = await deletedCompanyKeys(db, orgId)
    expect(keys.domains.has('rentman.io')).toBe(true)
    expect(keys.placeIds.has('ChIJrentman')).toBe(true)
  })

  it('purges a company with nothing filed under it, by an id in capitals', async () => {
    const r = await companyPurge(db, { orgId, companyId: companyId.toUpperCase(), actor: 'agent' })
    expect(r).toMatchObject({ ok: true, contacts: 0, messages: 0, suppressionsWritten: 0, suppressionsKept: 0 })
    expect(await exists(companyId)).toBe(false)
    const [row] = await companyDeleted()
    expect(row).toMatchObject({ actor: 'agent', subjectId: companyId })
  })

  it('answers not_found for another org’s company, a made-up id and a malformed one, writing nothing', async () => {
    const theirs = (await db.insert(schema.companies).values({ orgId: otherOrgId, domain: 'theirs.test' }).returning())[0]!.id
    for (const id of [theirs, NOWHERE, 'not-a-uuid']) {
      expect(await companyPurge(db, { orgId, companyId: id, actor: ownerId }), id).toMatchObject({ ok: false, code: 'not_found' })
    }
    expect(await exists(theirs)).toBe(true)
    expect(await companyDeleted()).toHaveLength(0)
  })

  it('keeps a booking page’s placeholder out of its row, and names it "their company" in a reason', async () => {
    const inbound = (await db.insert(schema.companies).values({ orgId, domain: 'jo-gmail-com.inbound', name: 'Jo Bloggs', source: 'inbound' }).returning())[0]!.id
    const jo = await contact({ email: 'jo@gmail.com' }, inbound)
    await db.insert(schema.consents).values({ orgId, contactId: jo, channel: 'email', granted: false, source: 'said no' })
    expect(await companyPurge(db, { orgId, companyId: inbound, actor: ownerId, now: LATER })).toMatchObject({ ok: true, suppressionsKept: 1 })
    const [row] = await companyDeleted()
    expect(row!.detail).toMatchObject({ purged: true, domain: null, name: null })
    const [s] = await db.select().from(schema.suppressions).where(eq(schema.suppressions.orgId, orgId))
    expect(s).toMatchObject({ kind: 'email', value: 'jo@gmail.com' })
    expect(s!.reason).toBe('they said no to email — kept when their company was deleted everywhere, 2026-10-22')
    expect(s!.reason).not.toContain('gmail')
  })

  it('keeps a shared number’s STOP on the number alone — never the holder’s email', async () => {
    const holder = await contact({
      email: 'holder@rentman.io', phone: '+919800000001',
      pausedAt: NOON, pausedReason: sharedNumberOptOutReason(NOON, 'suppression_failed'),
    })
    // Listed by a row that still governs them, with a pause of their own (a teammate's).
    const listed = await contact({ firstName: 'Listed', email: 'listed@rentman.io', phone: '+919800000002', pausedAt: NOON, pausedReason: 'checking (by Owner)' })
    await db.insert(schema.auditLog).values({
      orgId, actor: 'system', action: 'contact.opt_out_not_recorded', subjectType: 'touch', subjectId: null,
      detail: { channel: 'sms', why: 'suppression_failed', sharedNumber: true, contacts: 2, paused: 2, holders: [holder, listed] },
    })
    expect(await companyPurge(db, { orgId, companyId, actor: ownerId })).toMatchObject({ ok: true, suppressionsKept: 2 })
    expect(await suppressed()).toEqual(['phone:+919800000001', 'phone:+919800000002'])
  })

  it('keeps a recorded unsubscribe’s and an unfinished erasure’s keys, read from their audit rows and pauses', async () => {
    const unsub = await contact({ email: 'unsub@rentman.io', phone: '+919800000003', pausedAt: NOON, pausedReason: `unsubscribed ${NOON.toISOString()}` })
    const erased = await contact({ email: 'erased@rentman.io', phone: '+919800000004' })
    await db.insert(schema.auditLog).values({
      orgId, actor: ownerId, action: 'contact.erasure_failed', subjectType: 'contact', subjectId: erased, detail: { why: 'x', paused: true },
    })
    const viaDetail = await contact({ email: 'detail@rentman.io' })
    await db.insert(schema.auditLog).values({
      orgId, actor: 'system', action: 'unsubscribe.not_recorded', subjectType: 'touch', subjectId: NOWHERE, detail: { contactId: viaDetail },
    })
    expect(await companyPurge(db, { orgId, companyId, actor: ownerId })).toMatchObject({ ok: true })
    expect(unsub).toBeTruthy()
    // The unsubscribe: email only. The erasure: every key of theirs. The row by detail.contactId: email.
    expect(await suppressed()).toEqual([
      'email:detail@rentman.io', 'email:erased@rentman.io', 'email:unsub@rentman.io', 'phone:+919800000004',
    ])
  })

  /** Each refusal leaves the company, its people, their rows and the suppression list exactly as they were. */
  const refusals: Array<[string, 'in_flight' | 'opt_out_not_recorded', () => Promise<unknown>, RegExp]> = [
    ['a message being sent right now', 'in_flight', async () => touch({ contactId: await contact({ email: 'a@rentman.io' }), companyId, status: 'sending' }), /being sent right now/],
    [
      'a refusal whose number on the row cannot be read',
      'opt_out_not_recorded',
      async () =>
        db.insert(schema.consents).values({ orgId, contactId: await contact({ phone: '98765 43210' }), channel: 'sms', granted: false, source: 'said no' }),
      /phone number on their row cannot be read[\s\S]*country code/,
    ],
  ]
  for (const [what, code, arrange, says] of refusals) {
    it(`refuses ${what} (${code}), writing nothing`, async () => {
      const kept = await contact({ firstName: 'Kept', email: 'kept@rentman.io' })
      await db.insert(schema.consents).values({ orgId, contactId: kept, channel: 'email', granted: false, source: 'said no' })
      const draft = await touch({ contactId: kept, companyId })
      await arrange()
      const r = await companyPurge(db, { orgId, companyId: companyId.toUpperCase(), actor: ownerId })
      expect(r).toMatchObject({ ok: false, code })
      if (!r.ok) {
        expect(r.message).toMatch(says)
        expect(r.message).toContain('Nothing was deleted')
        expect(r.message).not.toMatch(/@|\+91|98765/)
      }
      expect(await exists(companyId)).toBe(true)
      expect(await db.select().from(schema.touches).where(eq(schema.touches.id, draft))).toHaveLength(1)
      expect(await db.select().from(schema.consents).where(eq(schema.consents.contactId, kept))).toHaveLength(1)
      expect(await suppressed()).toEqual([])
      expect(await companyDeleted()).toHaveLength(0)
    })
  }

  it('goes on past a “no” with no key of theirs on file — nothing to keep, nothing on file to reach them by — and counts it', async () => {
    // Said no to calls, with only an email address on file: no number to keep (review, 2026-10-22: this
    // refused, kept the company for good, and named an erasure — which keeps no more of this "no").
    const callsNo = await contact({ email: 'x@rentman.io' })
    await db.insert(schema.consents).values({ orgId, contactId: callsNo, channel: 'voice', granted: false, source: 'said no' })
    // A shared number's holder with no number on their row.
    await contact({ email: 'y@rentman.io', pausedAt: NOON, pausedReason: sharedNumberOptOutReason(NOON, 'record_failed') })
    const r = await companyPurge(db, { orgId, companyId, actor: ownerId })
    expect(r).toMatchObject({ ok: true, contacts: 2, noKeyNos: 2, suppressionsKept: 0, suppressionsWritten: 0 })
    // Neither email is suppressed: nobody said no to email.
    expect(await suppressed()).toEqual([])
    expect(await exists(companyId)).toBe(false)
    const [row] = await companyDeleted()
    expect(row!.detail).toMatchObject({ purged: true, noKeyNos: 2 })
  })

  it('keeps the number an “asked to stop” call suppressed — not the company’s phone as it reads now', async () => {
    const call = (await db.insert(schema.tasks).values({ orgId, companyId, kind: 'call', title: 'Call Rentman' }).returning())[0]!.id
    const done = await tasksRecordOutcome(db, { orgId, id: call, byUserId: ownerId, actor: ownerId, outcome: 'asked_to_stop', now: NOON })
    expect(done).toMatchObject({ ok: true, suppressed: true })
    // A person removed that suppression since, and the listing gave the company another number.
    await db.delete(schema.suppressions).where(eq(schema.suppressions.orgId, orgId))
    await db.update(schema.companies).set({ phone: '+914455556666' }).where(eq(schema.companies.id, companyId))
    expect(await companyPurge(db, { orgId, companyId, actor: ownerId, now: LATER })).toMatchObject({ ok: true, suppressionsKept: 1 })
    // The number that asked is back on the list; the one that never said no is not on it.
    expect(await suppressed()).toEqual(['phone:+914422223333'])
  })

  it('refuses when the suppression list will not take a row, and rolls back every row it wrote', async () => {
    // Two "no"s: the first suppression is written, the second is refused by
    // the engine — and the first must not survive the refusal.
    const a = await contact({ email: 'first@rentman.io' })
    const b = await contact({ email: 'second@rentman.io' })
    await db.insert(schema.consents).values([
      { orgId, contactId: a, channel: 'email', granted: false, source: 'said no' },
      { orgId, contactId: b, channel: 'email', granted: false, source: 'said no' },
    ])
    await test.pg.exec(`
      CREATE FUNCTION refuse_second() RETURNS trigger AS $$
      BEGIN
        IF NEW.value = 'second@rentman.io' THEN RAISE EXCEPTION 'the suppression list is down'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER refuse_second BEFORE INSERT ON suppressions FOR EACH ROW EXECUTE FUNCTION refuse_second();
    `)
    const r = await companyPurge(db, { orgId, companyId, actor: ownerId })
    expect(r).toMatchObject({ ok: false, code: 'opt_out_not_recorded' })
    if (!r.ok) expect(r.message).toMatch(/suppression list could not be written, so nothing was deleted/)
    expect(await suppressed()).toEqual([])
    expect(await exists(companyId)).toBe(true)
    expect(await db.select().from(schema.contacts).where(eq(schema.contacts.companyId, companyId))).toHaveLength(2)
    expect(await companyDeleted()).toHaveLength(0)
  })
})
