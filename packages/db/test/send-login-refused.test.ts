/**
 * A refused LOGIN is not a failed message (2026-10-16), against a real
 * engine.
 *
 * Gmail refused the operator's mailbox login for hours (SMTP 534, IMAP
 * AUTHENTICATIONFAILED). Every approved email the tick picked up in that
 * window failed at the login and was left `failed` — which nothing retries,
 * so a person would have had to draft each one again. But a login is refused
 * before any message is offered to the server: the message was provably NOT
 * accepted, so the honest state is the one it was in before the tick claimed
 * it. `dispatchTouch` asks the provider (`MessageProvider.loginRefused`)
 * whether the failure was its login, puts the row back exactly as it was,
 * and throws `SendHeldError` so the sender stops sending email.
 *
 * The provider here throws what nodemailer throws and never sends.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { drizzle } from 'drizzle-orm/pglite'
import { and, eq } from 'drizzle-orm'
import {
  SendHeldError, createSmtpProvider, dispatchTouch, isSmtpLoginRefusal, schema, sendOne,
  type AgencyDb, type MessageProvider, type TouchRow,
} from '../src/index.js'
import { migratedDb, type TestDb } from './helpers.js'

const NOON = new Date('2026-09-15T12:00:00.000Z')

/** What nodemailer throws when Gmail answers 534 to AUTH: the reply quotes a sign-in URL with a token. */
const gmail534 = (): Error =>
  Object.assign(
    new Error('Invalid login: 534-5.7.14 <https://accounts.google.com/signin/continue?sarp=1&plt=SECRET-TOKEN> Please log in'),
    {
      code: 'EAUTH',
      responseCode: 534,
      command: 'AUTH PLAIN',
      response: '534-5.7.14 <https://accounts.google.com/signin/continue?sarp=1&plt=SECRET-TOKEN> Please log in',
    },
  )

/** A mailbox whose login is refused, classified as the SMTP provider classifies it. */
function refusingMailbox(err: () => unknown = gmail534): MessageProvider & { attempts: number } {
  const box = {
    name: 'smtp',
    channels: ['email'] as const,
    attempts: 0,
    loginRefused: isSmtpLoginRefusal,
    async send(): Promise<{ providerId: string }> {
      box.attempts += 1
      throw err()
    },
  }
  return box
}

describe('a send the server refused at its login', () => {
  let test: TestDb
  let db: AgencyDb
  let orgId: string
  let userId: string
  let companyId: string
  let contactId: string
  let campaignId: string

  beforeEach(async () => {
    test = await migratedDb()
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    const [org] = await db.insert(schema.orgs).values({ name: 'Agency' }).returning({ id: schema.orgs.id })
    orgId = org!.id
    const [user] = await db
      .insert(schema.users)
      .values({ orgId, email: 'owner@agency.test', role: 'owner' })
      .returning({ id: schema.users.id })
    userId = user!.id
    const [company] = await db
      .insert(schema.companies)
      .values({ orgId, domain: 'rentman.io', timeZone: 'Europe/London' })
      .returning({ id: schema.companies.id })
    companyId = company!.id
    const [contact] = await db
      .insert(schema.contacts)
      .values({ orgId, companyId, email: 'priya@rentman.io', timeZone: 'Europe/London' })
      .returning({ id: schema.contacts.id })
    contactId = contact!.id
    const [campaign] = await db
      .insert(schema.campaigns)
      .values({ orgId, name: 'Q4', channel: 'email', autoSend: true, dailyCap: 25, status: 'active' })
      .returning({ id: schema.campaigns.id })
    campaignId = campaign!.id
  }, 30_000)

  afterEach(async () => {
    await test?.close()
  })

  const row = async (over: Record<string, unknown>): Promise<TouchRow> => {
    const [r] = await db
      .insert(schema.touches)
      .values({
        orgId, campaignId, contactId, companyId, channel: 'email', direction: 'out',
        subject: 'A gap on your security page', body: 'Hello.',
        ...over,
      })
      .returning()
    return r!
  }
  const reread = async (id: string) => (await db.select().from(schema.touches).where(eq(schema.touches.id, id)))[0]!
  /** A row's columns but `updated_at`, which its trigger moves on every UPDATE — the claim's included. */
  const columns = (r: TouchRow) => {
    const { updatedAt: _moved, ...rest } = r
    return rest
  }
  /** What the sender's tick does: claim the row `sending`, then dispatch the row as it read it. */
  const claimAndSend = async (touch: TouchRow, p: MessageProvider) => {
    await db.update(schema.touches).set({ status: 'sending' }).where(eq(schema.touches.id, touch.id))
    return dispatchTouch(db, p, touch, { now: NOON })
  }
  const audits = async (action: string) =>
    db.select().from(schema.auditLog).where(and(eq(schema.auditLog.orgId, orgId), eq(schema.auditLog.action, action)))

  it('puts an approved email back exactly as it was, and throws SendHeldError', async () => {
    const before = await row({ status: 'approved', approvedBy: userId, approvedAt: NOON })
    const box = refusingMailbox()
    const thrown = await claimAndSend(before, box).catch((e: unknown) => e)
    expect(thrown).toBeInstanceOf(SendHeldError)
    expect(box.attempts).toBe(1)

    const after = await reread(before.id)
    // Every column as it was before the claim — the row is not failed, refused, deferred or addressed.
    expect(columns(after)).toEqual(columns(before))
    expect(await audits('send.failed')).toEqual([])
  })

  it('leaves a deferral’s time as it was, and puts a queued (auto-send) message back to queued', async () => {
    const earlier = new Date(NOON.getTime() - 60_000)
    const before = await row({ status: 'queued', scheduledFor: earlier })
    await expect(claimAndSend(before, refusingMailbox())).rejects.toBeInstanceOf(SendHeldError)
    const after = await reread(before.id)
    expect(columns(after)).toEqual(columns(before))
    expect(after.status).toBe('queued')
    expect(after.scheduledFor).toEqual(earlier)
  })

  it('says nothing of what the server said: a fixed sentence, the provider’s name, and the error kept only for its codes', async () => {
    const before = await row({ status: 'approved', approvedBy: userId, approvedAt: NOON })
    const thrown = (await claimAndSend(before, refusingMailbox()).catch((e: unknown) => e)) as SendHeldError
    expect(thrown.name).toBe('SendHeldError')
    expect(thrown.provider).toBe('smtp')
    expect(thrown.message).not.toMatch(/SECRET-TOKEN|accounts\.google|534/)
    expect(JSON.stringify({ ...thrown, message: thrown.message })).not.toMatch(/SECRET-TOKEN/)
    // The transport's error rides along for the worker to read its codes from, never to log.
    expect((thrown.providerError as { responseCode?: number }).responseCode).toBe(534)
  })

  it('a provider that does not say its login was refused still fails the message, as before', async () => {
    const before = await row({ status: 'approved', approvedBy: userId, approvedAt: NOON })
    const unclassified: MessageProvider = {
      name: 'other',
      channels: ['email'],
      async send() {
        throw gmail534()
      },
    }
    const thrown = await claimAndSend(before, unclassified).catch((e: unknown) => e)
    expect(thrown).not.toBeInstanceOf(SendHeldError)
    expect((await reread(before.id)).status).toBe('failed')
  })

  it('any other failure at the provider is still a failure: the network, a 421, a 550', async () => {
    for (const err of [
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNECTION' }),
      Object.assign(new Error('421 try later'), { code: 'EENVELOPE', responseCode: 421 }),
      Object.assign(new Error('550 no such user'), { code: 'EENVELOPE', responseCode: 550 }),
    ]) {
      const before = await row({ status: 'approved', approvedBy: userId, approvedAt: NOON })
      const thrown = await claimAndSend(before, refusingMailbox(() => err)).catch((e: unknown) => e)
      expect(thrown, String(err)).not.toBeInstanceOf(SendHeldError)
      expect((await reread(before.id)).status, String(err)).toBe('failed')
    }
  })

  it('sendOne’s message goes back to queued for the tick to send once the login works', async () => {
    const thrown = await sendOne(db, refusingMailbox(), {
      orgId, campaignId, contactId, companyId, subject: 's', body: 'b', now: NOON,
    }).catch((e: unknown) => e)
    expect(thrown).toBeInstanceOf(SendHeldError)
    const rows = await db.select().from(schema.touches)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'queued', refusalCode: null, sentAt: null, error: null })
  })
})

describe('isSmtpLoginRefusal, and the SMTP provider that answers with it', () => {
  it('reads nodemailer’s refused login — EAUTH, or a 534 or 535 to AUTH — as refused', () => {
    expect(isSmtpLoginRefusal(gmail534())).toBe(true)
    expect(isSmtpLoginRefusal(Object.assign(new Error('x'), { code: 'EAUTH' }))).toBe(true)
    expect(isSmtpLoginRefusal(Object.assign(new Error('x'), { responseCode: 535 }))).toBe(true)
    expect(isSmtpLoginRefusal(Object.assign(new Error('x'), { responseCode: 534 }))).toBe(true)
  })

  it('reads nothing else as a refused login: the network, a timeout, another reply, no error at all', () => {
    for (const err of [
      Object.assign(new Error('x'), { code: 'ECONNECTION' }),
      Object.assign(new Error('x'), { code: 'ETIMEDOUT' }),
      Object.assign(new Error('x'), { code: 'EENVELOPE', responseCode: 550 }),
      Object.assign(new Error('x'), { responseCode: 421 }),
      Object.assign(new Error('x'), { code: 'eauth' }),
      Object.assign(new Error('x'), { responseCode: '535' }),
      new Error('535 in the message only'),
      'EAUTH',
      null,
      undefined,
    ]) {
      expect(isSmtpLoginRefusal(err), String(err)).toBe(false)
    }
  })

  it('is what the SMTP provider answers with, and building the provider connects to nothing', () => {
    const provider = createSmtpProvider({ host: 'smtp.gmail.com', port: 465, secure: true, user: 'a@b.test', password: 'x', from: 'a@b.test' })
    expect(provider.loginRefused?.(gmail534())).toBe(true)
    expect(provider.loginRefused?.(Object.assign(new Error('x'), { code: 'ECONNECTION' }))).toBe(false)
  })
})
