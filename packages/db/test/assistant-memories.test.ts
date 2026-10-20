/**
 * A person's saved memories (0030): saved once per wording, at most twenty a
 * person even when twenty-five saves race, read back oldest first for that
 * person alone, deleted only by their own words, and audited with ids,
 * counts and where each came from — never the words. And only the turn's
 * reader asks for them: nothing that sends, searches, exports or erases.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { drizzle } from 'drizzle-orm/pglite'
import { eq, like } from 'drizzle-orm'
import { MEMORY_PER_PERSON_MAX } from '@agency/core'
import { migratedDb, type TestDb } from './helpers.js'
import * as schema from '../src/schema.js'
import type { AgencyDb } from '../src/repository.js'
import { memoriesForTurn, memoriesOf, memoryDelete, memorySave } from '../src/assistant.js'

describe('assistant memories', () => {
  let test: TestDb
  let db: AgencyDb
  let orgId: string
  let priya: string
  let ravi: string

  beforeEach(async () => {
    test = await migratedDb()
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    orgId = (await db.insert(schema.orgs).values({ name: 'Accemy' }).returning({ id: schema.orgs.id }))[0]!.id
    priya = (await db.insert(schema.users).values({ orgId, email: 'priya@accemy.test', role: 'owner' }).returning({ id: schema.users.id }))[0]!.id
    ravi = (await db.insert(schema.users).values({ orgId, email: 'ravi@accemy.test', role: 'member' }).returning({ id: schema.users.id }))[0]!.id
  }, 30_000)
  afterEach(async () => {
    await test?.close()
  })

  const save = (userId: string, text: string, source: 'chat' | 'settings' = 'settings') =>
    memorySave(db, { orgId, userId, text, source, actor: source === 'chat' ? 'agent' : userId })
  const audits = () => db.select().from(schema.auditLog).where(like(schema.auditLog.action, 'assistant.memory_%'))

  it('saves normalised words and reads them back oldest first, for that person alone', async () => {
    const a = await save(priya, '  I prefer short\nemails  ', 'chat')
    const b = await save(priya, 'we trade as Accemy')
    expect(a).toMatchObject({ ok: true, alreadySaved: false, text: 'I prefer short emails' })
    expect(b).toMatchObject({ ok: true, alreadySaved: false })
    const lines = await memoriesForTurn(db, orgId, priya)
    expect(lines.map((l) => l.text)).toEqual(['I prefer short emails', 'we trade as Accemy'])
    expect(lines[0]!.savedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect((await memoriesOf(db, orgId, priya)).map((m) => m.source)).toEqual(['chat', 'settings'])
    // Ravi's chats read nothing of Priya's.
    expect(await memoriesForTurn(db, orgId, ravi)).toEqual([])
  })

  it('keeps one per wording whatever its case, and writes nothing the second time', async () => {
    const first = await save(priya, 'never pitch pharma')
    const again = await save(priya, 'Never Pitch PHARMA')
    expect(first.ok && again.ok && again.alreadySaved && again.id === first.id).toBe(true)
    expect(await memoriesOf(db, orgId, priya)).toHaveLength(1)
    expect(await audits()).toHaveLength(1)
    // The same words are Ravi's own, not a duplicate of Priya's.
    expect(await save(ravi, 'never pitch pharma')).toMatchObject({ ok: true, alreadySaved: false })
  })

  it('refuses what core refuses, with its sentence, and writes nothing', async () => {
    for (const [text, reason] of [
      ['email me at priya@accemy.in', 'email'],
      ['our deck is acme.in', 'link'],
      ['never call Dr Kumar', 'opt_out'],
      ['tiny', 'too_short'],
    ] as const) {
      expect(await save(priya, text), text).toMatchObject({ ok: false, reason })
    }
    expect(await memoriesOf(db, orgId, priya)).toEqual([])
    expect(await audits()).toEqual([])
  })

  it('holds twenty a person when twenty-five saves race', async () => {
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => save(priya, `memory number ${i + 1}`)))
    expect(results.filter((r) => r.ok)).toHaveLength(MEMORY_PER_PERSON_MAX)
    const refused = results.filter((r) => !r.ok)
    expect(refused).toHaveLength(5)
    expect(refused[0]).toMatchObject({ reason: 'too_many', message: expect.stringMatching(/Settings → Assistant/) })
    expect(await memoriesOf(db, orgId, priya)).toHaveLength(MEMORY_PER_PERSON_MAX)
  })

  it('deletes only the person’s own, only while the words are the ones read', async () => {
    const r = await save(priya, 'I prefer short emails')
    if (!r.ok) throw new Error('setup')
    // Another person's delete of Priya's id matches nothing.
    expect(await memoryDelete(db, { orgId, userId: ravi, id: r.id, expectedText: r.text, actor: ravi, via: 'settings' })).toMatchObject({
      ok: false, reason: 'not_found',
    })
    // Words that changed since the page was read match nothing.
    expect(await memoryDelete(db, { orgId, userId: priya, id: r.id, expectedText: 'I prefer long emails', actor: priya, via: 'settings' })).toMatchObject({
      ok: false, reason: 'not_found',
    })
    expect(await memoryDelete(db, { orgId, userId: priya, id: r.id, expectedText: r.text, actor: priya, via: 'settings' })).toEqual({
      ok: true, id: r.id,
    })
    expect(await memoriesOf(db, orgId, priya)).toEqual([])
    expect(await memoryDelete(db, { orgId, userId: priya, id: r.id, expectedText: r.text, actor: priya, via: 'settings' })).toMatchObject({
      ok: false, reason: 'not_found',
    })
  })

  it('audits ids, counts and where it came from — never the words', async () => {
    const r = await save(priya, 'remember the Kumar clinic prefers mornings', 'chat')
    if (!r.ok) throw new Error('setup')
    await memoryDelete(db, { orgId, userId: priya, id: r.id, expectedText: r.text, actor: 'agent', via: 'chat' })
    const rows = await audits()
    expect(rows.map((a) => a.action).sort()).toEqual(['assistant.memory_deleted', 'assistant.memory_saved'])
    for (const row of rows) {
      expect(row).toMatchObject({ subjectType: 'user', subjectId: priya, actor: 'agent' })
      expect(JSON.stringify(row.detail)).not.toMatch(/Kumar|mornings|clinic/)
    }
    const saved = rows.find((a) => a.action === 'assistant.memory_saved')!
    expect(saved.detail).toEqual({ memoryId: r.id, chars: [...r.text].length, source: 'chat' })
    const deleted = rows.find((a) => a.action === 'assistant.memory_deleted')!
    expect(deleted.detail).toEqual({ memoryId: r.id, chars: [...r.text].length, via: 'chat' })
  })

  it('goes with the person: a deleted teammate’s memories are deleted with them', async () => {
    await save(ravi, 'I handle Bengaluru visits')
    await db.delete(schema.users).where(eq(schema.users.id, ravi))
    expect(await db.select().from(schema.assistantMemories)).toEqual([])
  })
})

/**
 * §5.5 and the send path: a memory is read by the turn's prompt and the
 * page, and by nothing that drafts, sends, suggests, searches, exports or
 * erases. The table is named in this package by the module that owns it.
 */
describe('who reads the memories', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url))
  it('is assistant.ts alone in packages/db', () => {
    for (const file of readdirSync(src)) {
      if (!file.endsWith('.ts') || file === 'assistant.ts' || file === 'schema.ts') continue
      const text = readFileSync(join(src, file), 'utf8')
      expect(text, file).not.toMatch(/assistantMemories|assistant_memories|memoriesForTurn|memoriesOf\b/)
    }
  })
})
