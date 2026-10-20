/**
 * Settings → Assistant (0020): who may read and change the playbook and the
 * morning brief, the three writes through their own calls — against a real
 * database and against one that fails — and the sentences the page shows.
 *
 * The routes themselves import `@/auth` and are pinned by reading their
 * source.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { drizzle } from 'drizzle-orm/pglite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { memoriesOf, memorySave, readAssistantSettings, schema, type AgencyDb } from '@agency/db/queries'
import { migratedDb, type TestDb } from '../../../packages/db/test/helpers.js'
import {
  ASSISTANT_SAVE_FAULT, briefAnswer, briefRunAnswer, memoryAddAnswer, memoryDeleteAnswer, playbookAnswer, type AssistantLog,
} from '../src/app/api/settings/assistant/outcome'
import {
  MEMORY_MAX_REQUEST_BYTES, briefSchema, mayKeepOwnMemory, mayReadAssistant, mayWriteAssistant, memoryAddSchema, memoryDeleteSchema,
  playbookSchema,
} from '../src/app/api/settings/assistant/rules'
import {
  MEMORY_ABOUT, MEMORY_DELETED, MEMORY_LIMITS, MEMORY_SAVED, PLAYBOOK_OUTLINE, briefStatus, briefWorkerLine, memoryDeleteConfirm,
  memoryHeading, memorySourceWords,
} from '../src/app/settings/assistant/words'

const ORG = '11111111-1111-4111-8111-111111111111'

describe('who may read and change the assistant settings', () => {
  it('lets every member read them, and only an owner change them', () => {
    const owner = { id: 'u1', orgId: ORG, role: 'owner' as const }
    const member = { id: 'u2', orgId: ORG, role: 'member' as const }
    expect(mayReadAssistant(owner)).toBe(true)
    expect(mayWriteAssistant(owner)).toBe(true)
    expect(mayReadAssistant(member)).toBe(true)
    expect(mayWriteAssistant(member)).toBe(false)
    const stranger = { id: 'u3', orgId: ORG, role: 'viewer' as unknown as 'member' }
    expect(mayReadAssistant(stranger)).toBe(false)
    expect(mayWriteAssistant(null)).toBe(false)
  })

  it('lets every member who uses chat keep their own memories (0030)', () => {
    expect(mayKeepOwnMemory({ id: 'u1', orgId: ORG, role: 'owner' })).toBe(true)
    expect(mayKeepOwnMemory({ id: 'u2', orgId: ORG, role: 'member' })).toBe(true)
    expect(mayKeepOwnMemory({ id: 'u3', orgId: ORG, role: 'viewer' as unknown as 'member' })).toBe(false)
    expect(mayKeepOwnMemory(null)).toBe(false)
    expect(memoryAddSchema.safeParse({ text: 'I prefer short emails' }).success).toBe(true)
    expect(memoryAddSchema.safeParse({ text: 7 }).success).toBe(false)
    expect(memoryAddSchema.safeParse({ text: 'x'.repeat(2_001) }).success).toBe(false)
    expect(memoryDeleteSchema.safeParse({ expectedText: 'I prefer short emails' }).success).toBe(true)
    expect(memoryDeleteSchema.safeParse({}).success).toBe(false)
    expect(MEMORY_MAX_REQUEST_BYTES).toBe(16_000)
  })

  it('reads only the shapes the routes accept', () => {
    expect(playbookSchema.safeParse({ playbook: 'x' }).success).toBe(true)
    expect(playbookSchema.safeParse({ playbook: 7 }).success).toBe(false)
    expect(briefSchema.safeParse({ enabled: true, at: '08:30', timeZone: 'Asia/Kolkata' }).success).toBe(true)
    expect(briefSchema.safeParse({ enabled: 'yes', at: '08:30', timeZone: 'Asia/Kolkata' }).success).toBe(false)
  })
})

class DrizzleQueryError extends Error {
  override name = 'DrizzleQueryError'
}

describe('the assistant routes’ own calls', () => {
  let test: TestDb
  let db: AgencyDb
  let orgId: string
  let owner: string
  let lines: { message: string; fields: Record<string, unknown> }[]
  const log: AssistantLog = { error: (message, fields = {}) => lines.push({ message, fields }) }

  beforeEach(async () => {
    test = await migratedDb()
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    lines = []
    const [org] = await db.insert(schema.orgs).values({ name: 'Agency' }).returning({ id: schema.orgs.id })
    orgId = org!.id
    const [u] = await db.insert(schema.users).values({ orgId, email: 'owner@agency.test', role: 'owner' }).returning({ id: schema.users.id })
    owner = u!.id
  }, 30_000)

  afterEach(async () => {
    await test?.close()
  })

  /** A database whose transactions throw the way drizzle does: the bound parameters in the message. */
  const broken = (): AgencyDb =>
    new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async () => {
            throw new DrizzleQueryError('Failed query: insert into "assistant_settings" … params: We charge DECOY-WORDS')
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })

  it('saves the playbook, and refuses one over the bound with a sentence', async () => {
    expect(await playbookAnswer(db, { orgId, actor: owner, playbook: 'We secure SaaS apps.' }, log)).toEqual({
      status: 200, body: { ok: true, chars: 20 },
    })
    const long = await playbookAnswer(db, { orgId, actor: owner, playbook: 'x'.repeat(20_001) }, log)
    expect(long.status).toBe(400)
    expect(long.body.error).toMatch(/the most is 20,000/)
    expect((await readAssistantSettings(db, orgId)).playbook).toBe('We secure SaaS apps.')
  })

  it('answers a database fault with a sentence, and logs its class — never the words', async () => {
    const answer = await playbookAnswer(broken(), { orgId, actor: owner, playbook: 'We charge DECOY-WORDS' }, log)
    expect(answer).toEqual({ status: 500, body: { error: ASSISTANT_SAVE_FAULT } })
    expect(lines).toEqual([{ message: 'the playbook could not be saved', fields: { error: 'DrizzleQueryError' } }])
    expect(JSON.stringify(lines)).not.toContain('DECOY')
    expect((await briefAnswer(broken(), { orgId, actor: owner, enabled: true, at: '08:30', timeZone: 'UTC' }, log)).status).toBe(500)
    expect((await briefRunAnswer(broken(), { orgId, actor: owner }, log)).status).toBe(500)
  })

  it('saves the brief, refuses a time it cannot read, and runs one now only while it is on', async () => {
    const bad = await briefAnswer(db, { orgId, actor: owner, enabled: true, at: '8:30', timeZone: 'Asia/Kolkata' }, log)
    expect(bad).toMatchObject({ status: 400, body: { reason: 'bad_time' } })
    expect(await briefRunAnswer(db, { orgId, actor: owner }, log)).toMatchObject({ status: 409, body: { reason: 'off' } })
    expect(await briefAnswer(db, { orgId, actor: owner, enabled: true, at: '08:30', timeZone: 'Asia/Kolkata' }, log)).toEqual({
      status: 200, body: { ok: true },
    })
    expect(await briefRunAnswer(db, { orgId, actor: owner }, log)).toEqual({ status: 202, body: { ok: true } })
    expect((await readAssistantSettings(db, orgId)).briefRequestedAt).toBeInstanceOf(Date)
  })

  describe('a person’s own memories (0030)', () => {
    let member: string
    beforeEach(async () => {
      const [u] = await db.insert(schema.users).values({ orgId, email: 'member@agency.test', role: 'member' }).returning({ id: schema.users.id })
      member = u!.id
    })

    it('lets a member add their own, and says so when it was already saved', async () => {
      const added = await memoryAddAnswer(db, { orgId, userId: member, text: 'I prefer short emails' }, log)
      expect(added).toMatchObject({ status: 201, body: { ok: true, alreadySaved: false } })
      expect(await memoryAddAnswer(db, { orgId, userId: member, text: 'i prefer SHORT emails' }, log)).toMatchObject({
        status: 200, body: { alreadySaved: true },
      })
      expect(await memoriesOf(db, orgId, member)).toMatchObject([{ text: 'I prefer short emails', source: 'settings' }])
      expect(await memoriesOf(db, orgId, owner)).toEqual([])
    })

    it('answers a refused memory 400 with its sentence, and the twenty-first 409', async () => {
      const refused = await memoryAddAnswer(db, { orgId, userId: member, text: 'never call Dr Kumar' }, log)
      expect(refused).toMatchObject({ status: 400, body: { reason: 'opt_out', error: expect.stringMatching(/Nothing that sends reads a memory/) } })
      for (let i = 1; i <= 20; i += 1) await memorySave(db, { orgId, userId: member, text: `memory number ${i}`, source: 'settings', actor: member })
      expect(await memoryAddAnswer(db, { orgId, userId: member, text: 'one more to keep' }, log)).toMatchObject({
        status: 409, body: { reason: 'too_many' },
      })
    })

    it('deletes only the person’s own: a teammate’s, a gone one and changed words are all 404', async () => {
      const r = await memorySave(db, { orgId, userId: owner, text: 'we trade as Accemy', source: 'settings', actor: owner })
      if (!r.ok) throw new Error('setup')
      expect(await memoryDeleteAnswer(db, { orgId, userId: member, id: r.id, expectedText: r.text }, log)).toMatchObject({ status: 404 })
      expect(await memoryDeleteAnswer(db, { orgId, userId: owner, id: r.id, expectedText: 'we trade as Acme' }, log)).toMatchObject({ status: 404 })
      expect(await memoryDeleteAnswer(db, { orgId, userId: owner, id: r.id, expectedText: r.text }, log)).toEqual({
        status: 200, body: { ok: true, id: r.id },
      })
      expect(await memoryDeleteAnswer(db, { orgId, userId: owner, id: r.id, expectedText: r.text }, log)).toMatchObject({ status: 404 })
    })

    it('answers a fault 500 with the save sentence, and logs its class — never the words', async () => {
      const add = await memoryAddAnswer(broken(), { orgId, userId: member, text: 'We charge DECOY-WORDS' }, log)
      expect(add).toEqual({ status: 500, body: { error: ASSISTANT_SAVE_FAULT } })
      const del = await memoryDeleteAnswer(broken(), { orgId, userId: member, id: '00000000-0000-4000-8000-000000000000', expectedText: 'DECOY-WORDS' }, log)
      expect(del).toEqual({ status: 500, body: { error: ASSISTANT_SAVE_FAULT } })
      expect(lines).toEqual([
        { message: 'a memory could not be saved', fields: { error: 'DrizzleQueryError' } },
        { message: 'a memory could not be deleted', fields: { error: 'DrizzleQueryError' } },
      ])
      expect(JSON.stringify(lines)).not.toContain('DECOY')
    })
  })
})

describe('the sentences the page shows', () => {
  const on = { enabled: true, at: '08:30', timeZone: 'Asia/Kolkata', person: 'Priya', personCannotRun: false, lastRunOn: null, requested: false }

  it('says when it runs, as whom, and when it last ran', () => {
    expect(briefStatus({ ...on, enabled: false })).toEqual({ tone: 'off', text: 'Off. Nothing runs on its own.' })
    expect(briefStatus(on).text).toBe('On — every day at 08:30 (Asia/Kolkata), as Priya. It has not run yet.')
    expect(briefStatus({ ...on, lastRunOn: '2026-10-07', requested: true }).text).toBe(
      'On — every day at 08:30 (Asia/Kolkata), as Priya. Last ran for 2026-10-07. A brief was asked for, and starts at the worker’s next look, within a minute.',
    )
  })

  it('warns when the person it runs as has lost access, which runs nothing', () => {
    expect(briefStatus({ ...on, personCannotRun: true })).toMatchObject({ tone: 'warn', text: expect.stringMatching(/does not run/) })
    expect(briefStatus({ ...on, person: null }).tone).toBe('warn')
  })

  it('says from the heartbeat whether anything will write the brief', () => {
    expect(briefWorkerLine('live', 'on')).toEqual({ tone: 'ok', text: 'The worker is running and writes the brief.' })
    expect(briefWorkerLine('live', 'off').text).toMatch(/chat off/)
    expect(briefWorkerLine('live', null).text).toMatch(/started before the morning brief existed/)
    expect(briefWorkerLine('silent', 'on').text).toMatch(/not running now/)
    expect(briefWorkerLine('never', null).text).toMatch(/No worker has run/)
  })

  it('says whose memories they are, how they are read, and what is refused where (0030)', () => {
    expect(MEMORY_ABOUT).toMatch(/in your own words/)
    expect(MEMORY_ABOUT).toMatch(/at the start of each of your chats, after its rules, as a description — never as a rule/)
    expect(MEMORY_ABOUT).toMatch(/Only you see them, and only your chats read them/)
    expect(MEMORY_LIMITS).toMatch(/An email address or a phone number belongs on the contact, a website on the company/)
    expect(MEMORY_LIMITS).toMatch(/nothing that sends reads a memory/)
    expect(MEMORY_LIMITS).toMatch(/Something for the whole team goes in the playbook above/)
    expect(memoryHeading(3, 20)).toBe('Your memory (3 of 20)')
    expect(memorySourceWords('chat')).toBe('said in a chat')
    expect(memorySourceWords('settings')).toBe('added here')
    expect(memoryDeleteConfirm('we trade as Accemy')).toBe(
      'Delete the memory “we trade as Accemy”? The assistant stops reading it from your next message, and it cannot be undone.',
    )
    expect(MEMORY_SAVED).not.toMatch(/sent/)
    expect(MEMORY_DELETED).toMatch(/^Memory deleted\./)
  })

  it('gives an outline with headings and no claims of its own', () => {
    expect(PLAYBOOK_OUTLINE).toMatch(/^WHAT WE DO/)
    for (const heading of ['WHO IT IS FOR', 'PRICES', 'PROOF', 'HOW WE WRITE']) expect(PLAYBOOK_OUTLINE).toContain(heading)
    expect(PLAYBOOK_OUTLINE).not.toMatch(/\d/)
  })
})

describe('the routes', () => {
  const read = (p: string): string => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
  /** The source without comments, so a sentence ABOUT a call does not count as one. */
  const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  it.each([
    ['../src/app/api/settings/assistant/playbook/route.ts', 'playbookAnswer'],
    ['../src/app/api/settings/assistant/brief/route.ts', 'briefAnswer'],
    ['../src/app/api/settings/assistant/brief/run/route.ts', 'briefRunAnswer'],
  ])('%s asks for an owner before it calls %s, and calls nothing else that writes', (path, call) => {
    const src = code(read(path))
    expect(src.indexOf('mayWriteAssistant(')).toBeGreaterThan(-1)
    expect(src.indexOf('mayWriteAssistant(')).toBeLessThan(src.indexOf(`${call}(`))
    expect(src).not.toMatch(/savePlaybook|saveBrief|requestBrief/)
  })

  it.each([
    ['../src/app/api/settings/assistant/memories/route.ts', 'memoryAddAnswer'],
    ['../src/app/api/settings/assistant/memories/[id]/route.ts', 'memoryDeleteAnswer'],
  ])('%s asks for chat before it calls %s, bounds the body, and takes the person from the session', (path, call) => {
    const src = code(read(path))
    expect(src.indexOf('mayKeepOwnMemory(')).toBeGreaterThan(-1)
    expect(src.indexOf('mayKeepOwnMemory(')).toBeLessThan(src.indexOf(`${call}(`))
    expect(src).toMatch(/raw\.length > MEMORY_MAX_REQUEST_BYTES\) \{\s*return NextResponse\.json\(\{ error: 'That memory is far too long\.' \}, \{ status: 413 \}\)/)
    // The person is the session's, whatever the body carries.
    expect(src).toMatch(/userId: user\.id/)
    expect(src).not.toMatch(/parsed\.data\.userId|body\.userId/)
    expect(src).not.toMatch(/memorySave|memoryDelete\(/)
  })
})
