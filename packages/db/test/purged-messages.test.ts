/**
 * What "Delete everywhere" keeps of an email that went (0032), against a real
 * engine.
 *
 * Review, 2026-10-22: `companyPurge` deleted every message about a company,
 * and an email already in somebody's inbox still carried a one-click
 * unsubscribe link naming only its row, and a Message-ID a "please stop"
 * reply names. With the row gone the click answered "This link is not
 * valid." and recorded nothing, and the reply was dropped as a stranger's
 * mail — the one write a stranger must always be able to make, switched off
 * in silence. Held here:
 *
 *  - the purge keeps, per email that went or may have, its id, Message-ID,
 *    address and time — and nothing of a draft, a text, a step or a reply;
 *  - a click on such a message's link suppresses the address it went to,
 *    once, and its page names the org;
 *  - once that record is pruned (ninety days from the delete), a click on a
 *    message the audit log says went is LOUD, never "not valid";
 *  - a reply to such a message that asks to stop suppresses its sender; any
 *    other reply writes nothing; and a database a migration behind, with no
 *    such table, answers as before rather than throwing.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { drizzle } from 'drizzle-orm/pglite'
import { and, eq } from 'drizzle-orm'
import * as schema from '../src/schema.js'
import type { AgencyDb } from '../src/repository.js'
import {
  PURGED_MESSAGE_KEEP_DAYS, companyPurge, erasureErase, handleInboundEmail, prunePurgedMessages, recordUnsubscribe,
  unsubscribeOrgName,
} from '../src/queries.js'
import { migratedDb, type TestDb } from './helpers.js'

const NOON = new Date('2026-09-15T12:00:00.000Z')
const DAY = 86_400_000
const NOWHERE = '00000000-0000-4000-8000-000000000000'
const silent = { error: () => {} }

describe('what Delete everywhere keeps of an email that went (0032)', () => {
  let test: TestDb
  let db: AgencyDb
  let orgId: string
  let ownerId: string
  let companyId: string
  let campaignId: string
  let jo: string
  /** The opener that went to Jo, with a Message-ID and a link in it. */
  let opener: string

  beforeEach(async () => {
    test = await migratedDb()
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    orgId = (await db.insert(schema.orgs).values({ name: 'Accemy' }).returning())[0]!.id
    ownerId = (await db.insert(schema.users).values({ orgId, email: 'owner@accemy.test', role: 'owner' }).returning())[0]!.id
    companyId = (await db.insert(schema.companies).values({ orgId, domain: 'rentman.io', name: 'Rentman' }).returning())[0]!.id
    campaignId = (await db.insert(schema.campaigns).values({ orgId, name: 'Q4', channel: 'email', status: 'active' }).returning())[0]!.id
    // Jo never said no.
    jo = (await db.insert(schema.contacts).values({ orgId, companyId, firstName: 'Jo', email: 'jo@rentman.io' }).returning())[0]!.id
    opener = await touch({
      contactId: jo, status: 'sent', sentAt: NOON, recipient: 'Jo@Rentman.io', providerId: '<m1@accemy.test>', subject: 'Hi', body: 'An opener.',
    })
  }, 30_000)

  afterEach(async () => {
    await test?.close()
  })

  async function touch(values: Partial<typeof schema.touches.$inferInsert>): Promise<string> {
    return (
      await db
        .insert(schema.touches)
        .values({ orgId, companyId, campaignId, channel: 'email', direction: 'out', status: 'awaiting_approval', ...values })
        .returning()
    )[0]!.id
  }
  const suppressions = async () =>
    (await db.select().from(schema.suppressions).where(eq(schema.suppressions.orgId, orgId))).map((s) => ({
      kind: s.kind, value: s.value, source: s.source,
    }))
  const audits = (action: string) =>
    db.select().from(schema.auditLog).where(and(eq(schema.auditLog.orgId, orgId), eq(schema.auditLog.action, action)))
  const purge = async () => {
    const r = await companyPurge(db, { orgId, companyId, actor: ownerId, now: NOON })
    if (!r.ok) throw new Error(r.message)
    return r
  }

  it('keeps, per email that went or may have, its id, Message-ID, address and time — and nothing of a draft, a text or a reply', async () => {
    const failed = await touch({ contactId: jo, status: 'failed', recipient: 'jo@rentman.io' })
    await touch({ contactId: jo, recipient: 'jo@rentman.io' }) // a draft: nothing went
    await touch({ contactId: jo, channel: 'linkedin', status: 'sent', sentAt: NOON, recipient: 'https://linkedin.com/in/jo' })
    await touch({ contactId: jo, status: 'sent', sentAt: NOON }) // no recipient on file: nothing to keep
    await touch({ contactId: jo, direction: 'in', status: 'replied', recipient: 'jo@rentman.io', providerId: '<r1@x>', body: 'Hi' })
    const r = await purge()
    expect(r.messagesKept).toBe(2)
    const kept = await db.select().from(schema.purgedMessages)
    expect(
      kept.map((k) => ({ orgId: k.orgId, touchId: k.touchId, providerId: k.providerId, recipient: k.recipient })).sort((a, b) =>
        a.touchId.localeCompare(b.touchId),
      ),
    ).toEqual(
      [
        { orgId, touchId: opener, providerId: '<m1@accemy.test>', recipient: 'jo@rentman.io' },
        { orgId, touchId: failed, providerId: null, recipient: 'jo@rentman.io' },
      ].sort((a, b) => a.touchId.localeCompare(b.touchId)),
    )
    // The record is no "no": nobody is suppressed for having been written to.
    expect(await suppressions()).toEqual([])
    const [row] = await audits('company.deleted')
    expect(row!.detail).toMatchObject({ purged: true, messagesKept: 2 })
    expect(JSON.stringify(row!.detail)).not.toContain('@')
  })

  it('records a one-click unsubscribe from a message deleted everywhere — the address it went to, once — and its page names the org', async () => {
    await purge()
    expect(await unsubscribeOrgName(db, opener)).toBe('Accemy')
    const first = await recordUnsubscribe(db, { touchId: opener, log: silent })
    expect(first).toMatchObject({ ok: true, orgId, contactId: null, alreadyPresent: false, addresses: 1, deletedEverywhere: true })
    expect(await suppressions()).toEqual([{ kind: 'email', value: 'jo@rentman.io', source: 'unsubscribe' }])
    const [row] = await audits('contact.unsubscribed')
    expect(row).toMatchObject({ subjectType: 'touch', subjectId: opener })
    expect(row!.detail).toEqual({ contactId: null, touchId: opener, addresses: 1, paused: false, cancelledQueued: 0, deletedEverywhere: true })
    // A mail client's POST and the person's own click are one opt-out.
    expect(await recordUnsubscribe(db, { touchId: opener, log: silent })).toMatchObject({ ok: true, alreadyPresent: true })
    expect(await audits('contact.unsubscribed')).toHaveLength(1)
  })

  it('is loud once the record is pruned — never "not valid" for a message the log says went — and prunes only what is old', async () => {
    // The sender's own record that it went (dispatchTouch writes it); append-only, so it outlives the row.
    await db.insert(schema.auditLog).values({
      orgId, actor: 'system', action: 'send.sent', subjectType: 'touch', subjectId: opener,
      detail: { campaignId, contactId: jo, channel: 'email', provider: 'smtp', providerId: '<m1@accemy.test>', approvedBy: ownerId },
    })
    await purge()
    // Inside the window nothing is pruned; past it, the record goes, with one row for the org.
    expect(await prunePurgedMessages(db, { now: new Date(Date.now() + (PURGED_MESSAGE_KEEP_DAYS - 1) * DAY) })).toEqual({ pruned: 0, orgs: 0 })
    expect(await prunePurgedMessages(db, { now: new Date(Date.now() + (PURGED_MESSAGE_KEEP_DAYS + 1) * DAY) })).toEqual({ pruned: 1, orgs: 1 })
    expect((await audits('purged_messages.pruned'))[0]!.detail).toEqual({ messages: 1, olderThanDays: PURGED_MESSAGE_KEEP_DAYS })

    expect(await unsubscribeOrgName(db, opener)).toBe('Accemy')
    const errors: unknown[] = []
    const r = await recordUnsubscribe(db, { touchId: opener, log: { error: (m, f) => errors.push({ m, f }) } })
    expect(r).toMatchObject({ ok: false, reason: 'not_recorded', why: 'message_deleted', orgId, contactId: null })
    const [loud] = await audits('unsubscribe.not_recorded')
    expect(loud).toMatchObject({ subjectType: 'touch', subjectId: opener })
    expect(loud!.detail).toMatchObject({ touchId: opener, why: 'message_deleted' })
    expect(JSON.stringify(errors)).toContain('OPT-OUT NOT RECORDED')
    expect(await suppressions()).toEqual([])

    // A token naming nothing this deployment ever sent is still the stranger's answer.
    expect(await recordUnsubscribe(db, { touchId: NOWHERE, log: silent })).toMatchObject({ ok: false, reason: 'not_found' })
    expect(await unsubscribeOrgName(db, NOWHERE)).toBeNull()
  })

  // Review of the 0032 fix, 2026-10-22: an erasure blanks the message's
  // recipient, so the purge keeps nothing of it — and a click after the purge
  // went to the loud path (a 500, the awaited alarm and an
  // `unsubscribe.not_recorded` row /compliance counts for good) over an
  // address the erasure had already put on the list. Before the purge the
  // same click answered done.
  describe('a message whose person was erased before the purge', () => {
    const sentRow = () =>
      db.insert(schema.auditLog).values({
        orgId, actor: 'system', action: 'send.sent', subjectType: 'touch', subjectId: opener,
        detail: { campaignId, contactId: jo, channel: 'email', provider: 'smtp', providerId: '<m1@accemy.test>', approvedBy: ownerId },
      })
    const erase = async () => {
      const e = await erasureErase(db, { orgId, contactId: jo, actor: ownerId, now: NOON, log: silent })
      if (!e.ok) throw new Error(e.message)
      // As on the live row: the erasure's own suppression answers the click.
      expect(await recordUnsubscribe(db, { touchId: opener, log: silent })).toMatchObject({ ok: true, erased: true })
    }

    it('answers the click done, as before the purge, with no alarm and nothing written', async () => {
      await sentRow()
      await erase()
      expect((await purge()).messagesKept).toBe(0)
      expect(await db.select().from(schema.purgedMessages)).toEqual([])

      const errors: unknown[] = []
      const r = await recordUnsubscribe(db, { touchId: opener, log: { error: (m, f) => errors.push({ m, f }) } })
      expect(r).toEqual({
        ok: true, touchId: opener, orgId, contactId: null, alreadyPresent: true, addresses: 1, paused: false, cancelled: 0,
        erased: true, deletedEverywhere: true,
      })
      expect(await audits('unsubscribe.not_recorded')).toEqual([])
      expect(await audits('contact.unsubscribed')).toEqual([])
      expect(errors).toEqual([])
      expect(await suppressions()).toEqual([{ kind: 'email', value: 'jo@rentman.io', source: 'erasure' }])
      expect(await unsubscribeOrgName(db, opener)).toBe('Accemy')
    })

    it('finds the org from the erasure when no send.sent row names the message (a send that may have gone)', async () => {
      await erase()
      await purge()
      expect(await unsubscribeOrgName(db, opener)).toBe('Accemy')
      expect(await recordUnsubscribe(db, { touchId: opener, log: silent })).toMatchObject({
        ok: true, orgId, erased: true, deletedEverywhere: true, alreadyPresent: true,
      })
      expect(await audits('unsubscribe.not_recorded')).toEqual([])
    })

    it('is loud once an owner has taken the erasure’s suppression off the list — the click is not honoured', async () => {
      await sentRow()
      await erase()
      await purge()
      await db.delete(schema.suppressions).where(eq(schema.suppressions.orgId, orgId))
      const r = await recordUnsubscribe(db, { touchId: opener, log: silent })
      expect(r).toMatchObject({ ok: false, reason: 'not_recorded', why: 'message_deleted', orgId })
      expect(await audits('unsubscribe.not_recorded')).toHaveLength(1)
    })
  })

  it('puts the sender of a reply that asks to stop on the list; any other reply writes nothing', async () => {
    await purge()
    // Somebody else on the thread — a colleague Jo forwarded it to — asks to be removed.
    const stop = await handleInboundEmail(db, {
      from: 'priya@rentman.io', subject: 'Re: Hi', text: 'Please remove me from your list',
      messageId: '<r2@rentman.io>', references: ['<m1@accemy.test>'], now: NOON,
    })
    expect(stop).toMatchObject({ matched: 'none' })
    expect(stop.matched === 'none' && stop.why).toContain('on the suppression list')
    expect(await suppressions()).toEqual([{ kind: 'email', value: 'priya@rentman.io', source: 'reply' }])
    const [added] = await audits('suppression.added')
    expect(added!.detail).toMatchObject({ kind: 'email', value: 'priya@rentman.io' })

    // Jo answering with interest is not an opt-out: nothing is written, and nothing is filed.
    const interested = await handleInboundEmail(db, {
      from: 'jo@rentman.io', subject: 'Re: Hi', text: 'Tell me more', messageId: '<r3@rentman.io>', references: ['<m1@accemy.test>'], now: NOON,
    })
    expect(interested).toMatchObject({ matched: 'none' })
    expect(interested.matched === 'none' && interested.why).toContain('deleted everywhere')
    expect(await suppressions()).toHaveLength(1)
    expect(await db.select().from(schema.touches).where(eq(schema.touches.orgId, orgId))).toHaveLength(0)

    // A reply naming no kept message is a stranger's mail, as before.
    expect(
      await handleInboundEmail(db, { from: 'x@elsewhere.test', subject: null, text: 'Unsubscribe', references: ['<other@x>'], now: NOON }),
    ).toEqual({ matched: 'none', why: 'no contact has this address' })
  })

  // Review of the 0032 fix, 2026-10-22: the kept message was asked only when
  // the address matched no single contact, so a From that ONE contact in
  // another org held filed the reply there — that org's contact paused, its
  // deal moved, its suppression written — while the org that sent the
  // message and was asked to stop recorded nothing. The References name the
  // org; they outrank the address, as a live message's do.
  describe('a reply to it from an address another org holds', () => {
    let otherOrg: string
    let theirJo: string

    beforeEach(async () => {
      otherOrg = (await db.insert(schema.orgs).values({ name: 'Other agency' }).returning())[0]!.id
      const theirCompany = (
        await db.insert(schema.companies).values({ orgId: otherOrg, domain: 'rentman.io', name: 'Rentman' }).returning()
      )[0]!.id
      theirJo = (
        await db.insert(schema.contacts).values({ orgId: otherOrg, companyId: theirCompany, firstName: 'Jo', email: 'jo@rentman.io' }).returning()
      )[0]!.id
      await purge()
    })

    const inOtherOrg = async () => ({
      suppressions: await db.select().from(schema.suppressions).where(eq(schema.suppressions.orgId, otherOrg)),
      touches: await db.select().from(schema.touches).where(eq(schema.touches.orgId, otherOrg)),
      deals: await db.select().from(schema.deals).where(eq(schema.deals.orgId, otherOrg)),
      paused: (await db.select().from(schema.contacts).where(eq(schema.contacts.id, theirJo)))[0]!.pausedAt,
    })

    it('records a stop in the org that sent the message, and nothing in the other', async () => {
      const r = await handleInboundEmail(db, {
        from: 'jo@rentman.io', subject: 'Re: Hi', text: 'Please remove me from your list',
        messageId: '<r9@rentman.io>', references: ['<m1@accemy.test>'], now: NOON,
      })
      expect(r).toMatchObject({ matched: 'none' })
      expect(r.matched === 'none' && r.why).toContain('on the suppression list')
      expect(await suppressions()).toEqual([{ kind: 'email', value: 'jo@rentman.io', source: 'reply' }])
      expect(await inOtherOrg()).toEqual({ suppressions: [], touches: [], deals: [], paused: null })
    })

    it('files nothing in the other org for a reply that does not ask to stop', async () => {
      const r = await handleInboundEmail(db, {
        from: 'jo@rentman.io', subject: 'Re: Hi', text: 'Tell me more', messageId: '<r10@rentman.io>', references: ['<m1@accemy.test>'], now: NOON,
      })
      expect(r).toMatchObject({ matched: 'none' })
      expect(r.matched === 'none' && r.why).toContain('deleted everywhere')
      expect(await suppressions()).toEqual([])
      expect(await inOtherOrg()).toEqual({ suppressions: [], touches: [], deals: [], paused: null })
    })

    it('files it under the one contact the sending org holds at that address — added again since — and never the other org’s', async () => {
      const again = (await db.insert(schema.companies).values({ orgId, domain: 'rentman.io', name: 'Rentman' }).returning())[0]!.id
      const joAgain = (
        await db.insert(schema.contacts).values({ orgId, companyId: again, firstName: 'Jo', email: 'jo@rentman.io' }).returning()
      )[0]!.id
      const r = await handleInboundEmail(db, {
        from: 'jo@rentman.io', subject: 'Re: Hi', text: 'Please remove me from your list',
        messageId: '<r11@rentman.io>', references: ['<m1@accemy.test>'], now: NOON,
      })
      expect(r).toMatchObject({ matched: 'contact', orgId, contactId: joAgain, suppressed: true })
      expect(await suppressions()).toEqual([{ kind: 'email', value: 'jo@rentman.io', source: 'reply' }])
      expect(await inOtherOrg()).toEqual({ suppressions: [], touches: [], deals: [], paused: null })
    })
  })

  it('answers as before on a database a migration behind, which keeps nothing', async () => {
    await purge()
    await test.pg.exec('DROP TABLE purged_messages')
    expect(
      await handleInboundEmail(db, {
        from: 'jo@rentman.io', subject: 'Re: Hi', text: 'Unsubscribe', messageId: '<r4@rentman.io>', references: ['<m1@accemy.test>'], now: NOON,
      }),
    ).toEqual({ matched: 'none', why: 'no contact has this address' })
  })

  it('on a database 0032 was reverted on, a click on a message the log says went is loud and names the org — never a bare fault', async () => {
    await db.insert(schema.auditLog).values({
      orgId, actor: 'system', action: 'send.sent', subjectType: 'touch', subjectId: opener,
      detail: { campaignId, contactId: jo, channel: 'email', provider: 'smtp', providerId: '<m1@accemy.test>', approvedBy: ownerId },
    })
    await purge()
    await test.pg.exec('DROP TABLE purged_messages')
    expect(await unsubscribeOrgName(db, opener)).toBe('Accemy')
    const r = await recordUnsubscribe(db, { touchId: opener, log: silent })
    expect(r).toMatchObject({ ok: false, reason: 'not_recorded', why: 'message_deleted', orgId })
    expect(await audits('unsubscribe.not_recorded')).toHaveLength(1)
  })
})
