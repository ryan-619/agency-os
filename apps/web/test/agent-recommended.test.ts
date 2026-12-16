/**
 * Settings → Agents' recommended helpers (2026-10-23), through the routes'
 * own calls (`lib/agent-recommended.ts`) against a real database and against
 * one that fails, and each route pinned by reading its source — the routes
 * import `@/auth` and cannot be imported here.
 *
 * What is held:
 *
 *  - "Add the recommended helpers" inserts only the ones the org has no row
 *    for, on or off as `seed/agents.json` says, each audited `agent.created`
 *    with `recommended: true`, and leaves the team's own rows alone;
 *  - "Update to the recommended version" writes the file's description,
 *    instructions, tools and model over one helper, keeps its name and
 *    whether it is on, and is audited `agent.updated` with `recommended:
 *    true` and the fields that changed; a helper that is not one of the four
 *    is 409, a missing one 404, and another org's 404;
 *  - a fault is a 500 with a sentence and one log line naming its class;
 *  - both routes, and the edit route's refusal of a reserved slug, are an
 *    owner's (`agents:write`).
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { drizzle } from 'drizzle-orm/pglite'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAgentDef, listAgentDefs, recommendedDifferences, schema, type AgencyDb } from '@agency/db/queries'
import { migratedDb, type TestDb } from '../../../packages/db/test/helpers.js'
import {
  addRecommendedAnswer, recommendedAgents, reservedRowSentence, updateToRecommendedAnswer, type AnswerLog,
} from '../src/lib/agent-recommended'

const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
/** The source without comments, so a sentence ABOUT a call does not count as one. */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const NOWHERE = '00000000-0000-4000-8000-000000000000'

class DrizzleQueryError extends Error {
  override name = 'DrizzleQueryError'
}

describe('the recommended helpers’ own calls', () => {
  let test: TestDb
  let db: AgencyDb
  let orgId: string
  let otherOrgId: string
  let ownerId: string
  let lines: { message: string; fields: Record<string, unknown> }[]
  const log: AnswerLog = { error: (message, fields = {}) => lines.push({ message, fields }) }

  beforeEach(async () => {
    lines = []
    test = await migratedDb()
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    const [org, other] = await db.insert(schema.orgs).values([{ name: 'Agency' }, { name: 'Elsewhere' }]).returning()
    orgId = org!.id
    otherOrgId = other!.id
    const [owner] = await db
      .insert(schema.users)
      .values({ orgId, email: 'owner@example.com', name: 'Owner', role: 'owner' })
      .returning()
    ownerId = owner!.id
  })
  afterEach(async () => {
    await test.close()
  })

  const audits = (action: string) =>
    db.select().from(schema.auditLog).where(and(eq(schema.auditLog.orgId, orgId), eq(schema.auditLog.action, action)))

  const teamResearcher = {
    slug: 'researcher',
    name: 'Our researcher',
    description: 'Reads one company for an application-security agency before anyone writes to them.',
    systemPrompt: 'You work out how to open a conversation with one company.',
    tools: ['mcp__agency__get_icp'],
    model: 'haiku' as const,
    enabled: false,
  }

  it('reads the four helpers from the seed file', () => {
    expect(recommendedAgents().map((r) => r.slug)).toEqual(['qualifier', 'researcher', 'prospector', 'closer'])
  })

  it('adds the missing ones, audited, and leaves the team’s own row alone', async () => {
    await createAgentDef(db, orgId, teamResearcher)
    const a = await addRecommendedAnswer(db, { id: ownerId, orgId }, log)
    expect(a.status).toBe(200)
    expect(a.body).toEqual({ added: ['qualifier', 'prospector', 'closer'], alreadyPresent: ['researcher'] })
    const rows = await listAgentDefs(db, orgId)
    expect(rows.find((r) => r.slug === 'researcher')!.systemPrompt).toBe(teamResearcher.systemPrompt)
    const created = await audits('agent.created')
    expect(created.map((r) => (r.detail as { slug: string }).slug).sort()).toEqual(['closer', 'prospector', 'qualifier'])
    for (const r of created) {
      expect(r.actor).toBe(ownerId)
      expect((r.detail as { recommended?: unknown }).recommended).toBe(true)
      // The prompt is never on the row: the row IS the record of it.
      expect(JSON.stringify(r.detail)).not.toMatch(/You (qualify|find|prepare)/)
    }
    // Nothing left to add.
    expect((await addRecommendedAnswer(db, { id: ownerId, orgId }, log)).body).toEqual({
      added: [], alreadyPresent: ['qualifier', 'researcher', 'prospector', 'closer'],
    })
    expect(await listAgentDefs(db, otherOrgId)).toEqual([])
  })

  it('puts one helper back to its recommended version, audited with what changed', async () => {
    const row = await createAgentDef(db, orgId, teamResearcher)
    const a = await updateToRecommendedAnswer(db, { id: ownerId, orgId }, row.id, log)
    expect(a).toEqual({ status: 200, body: { id: row.id, changed: ['description', 'instructions', 'tools', 'model'] } })
    const [after] = await listAgentDefs(db, orgId)
    expect(recommendedDifferences(after!, recommendedAgents())).toEqual([])
    expect(after!.name).toBe('Our researcher')
    expect(after!.enabled).toBe(false)
    const [audit] = await audits('agent.updated')
    expect(audit!.detail).toMatchObject({ slug: 'researcher', model: 'sonnet', recommended: true, changed: ['description', 'instructions', 'tools', 'model'] })

    // Again: nothing to change, and nothing audited.
    expect(await updateToRecommendedAnswer(db, { id: ownerId, orgId }, row.id, log)).toEqual({
      status: 200, body: { id: row.id, changed: [] },
    })
    expect(await audits('agent.updated')).toHaveLength(1)
  })

  it('answers a helper that is not one of the four 409, and a missing or another org’s 404', async () => {
    const own = await createAgentDef(db, orgId, { ...teamResearcher, slug: 'local-seo' })
    const notOne = await updateToRecommendedAnswer(db, { id: ownerId, orgId }, own.id, log)
    expect(notOne.status).toBe(409)
    expect(notOne.body.error).toBe('not_recommended')
    const theirs = await createAgentDef(db, otherOrgId, teamResearcher)
    expect((await updateToRecommendedAnswer(db, { id: ownerId, orgId }, theirs.id, log)).status).toBe(404)
    expect((await updateToRecommendedAnswer(db, { id: ownerId, orgId }, NOWHERE, log)).status).toBe(404)
    expect(await audits('agent.updated')).toEqual([])
  })

  /**
   * Review, 2026-10-23: a fault on the third insert left the first two
   * switched on with no `agent.created` row, under a 500. The inserts and
   * their rows are one transaction now, so the 500 is true: nothing was added.
   */
  it('adds nothing and audits nothing when an insert fails part of the way', async () => {
    await test.pg.exec(`
      CREATE FUNCTION refuse_closer() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.slug = 'closer' THEN RAISE EXCEPTION 'the connection dropped'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER refuse_closer BEFORE INSERT ON agent_defs FOR EACH ROW EXECUTE FUNCTION refuse_closer();
    `)
    const a = await addRecommendedAnswer(db, { id: ownerId, orgId }, log)
    expect(a.status).toBe(500)
    expect(await listAgentDefs(db, orgId)).toEqual([])
    expect(await audits('agent.created')).toEqual([])
    expect(lines).toHaveLength(1)
  })

  it('answers an edit made meanwhile 409, changing nothing', async () => {
    const row = await createAgentDef(db, orgId, teamResearcher)
    const racing = new Proxy(db, {
      get(target, key, receiver) {
        if (key !== 'update') return Reflect.get(target, key, receiver)
        return () => ({
          set: (values: Record<string, unknown>) => ({
            where: (where: unknown) => ({
              returning: async () => {
                await target.update(schema.agentDefs).set({ description: 'A teammate’s new description of it.' }).where(eq(schema.agentDefs.id, row.id))
                return target.update(schema.agentDefs).set(values).where(where as never).returning()
              },
            }),
          }),
        })
      },
    }) as AgencyDb
    const a = await updateToRecommendedAnswer(racing, { id: ownerId, orgId }, row.id, log)
    expect(a.status).toBe(409)
    expect(a.body.error).toBe('changed_meanwhile')
    const [after] = await listAgentDefs(db, orgId)
    expect(after!.description).toBe('A teammate’s new description of it.')
    expect(after!.systemPrompt).toBe(teamResearcher.systemPrompt)
    expect(await audits('agent.updated')).toEqual([])
  })

  it('answers a database fault 500 with a sentence, logging its class only', async () => {
    const failing: AgencyDb = {
      select: () => {
        throw new DrizzleQueryError('Failed query: select … params: You prepare what the agency sends')
      },
      transaction: (work: (tx: unknown) => Promise<unknown>) => work(failing),
    } as unknown as AgencyDb
    const add = await addRecommendedAnswer(failing, { id: ownerId, orgId }, log)
    expect(add.status).toBe(500)
    expect(add.body.message).toMatch(/could not be added because the database did not answer\. Nothing was added/)
    const upd = await updateToRecommendedAnswer(failing, { id: ownerId, orgId }, NOWHERE, log)
    expect(upd.status).toBe(500)
    expect(upd.body.message).toMatch(/Nothing was changed/)
    expect(lines).toEqual([
      { message: 'adding the recommended helpers failed', fields: { error: 'DrizzleQueryError' } },
      { message: 'updating a helper to the recommended version failed', fields: { error: 'DrizzleQueryError' } },
    ])
  })
})

describe('the routes', () => {
  const add = code(read('../src/app/api/agents/recommended/route.ts'))
  const update = code(read('../src/app/api/agents/[id]/recommended/route.ts'))
  const edit = code(read('../src/app/api/agents/[id]/route.ts'))
  const create = code(read('../src/app/api/agents/route.ts'))

  /**
   * `POST /api/agents` answered every fault "already exists" (review,
   * 2026-10-23): a database that did not answer told the owner their slug
   * was taken. Only a unique violation is that now; anything else is a 500
   * with a sentence, logged by its class — drizzle's message lists the bound
   * parameters, the whole prompt among them.
   */
  it('answer only a duplicate slug 409 when adding one, and any other fault 500 by its class', () => {
    expect(create).toMatch(/\} catch \(err\) \{\s*if \(isUniqueViolation\(err\)\) \{\s*return NextResponse\.json\(\s*\{ error: `An agent with the slug/)
    expect(create).toMatch(/log\.error\('adding an agent failed', \{ error: err instanceof Error \? err\.name : 'UnknownError' \}\)/)
    expect(create).toMatch(/\{ status: 500 \}/)
    expect(create).not.toMatch(/\} catch \{\s*return NextResponse\.json\(\s*\{ error: `An agent with the slug/)
  })

  /**
   * The edit and the removal (review, 2026-10-23): an id that is not a uuid
   * was a Postgres 22P02 and a bare 500, and a fault escaped whole — logged by
   * Next with the query's parameters, a helper's prompt among them.
   */
  it('answer an id that is not a uuid 404, and a fault 500 with a sentence logged by its class', () => {
    expect(edit.match(/if \(!UUID\.test\(raw\)\) return noSuchAgent\(\)/g)).toHaveLength(2)
    expect(edit).toMatch(/try \{\s*return await patch\(request, db, user, id\)\s*\} catch \(err\) \{\s*return fault\('changing an agent', err\)/)
    expect(edit).toMatch(/\} catch \(err\) \{\s*return fault\('removing an agent', err\)/)
    expect(edit).toMatch(/log\.error\(`\$\{what\} failed`, \{ error: err instanceof Error \? err\.name : 'UnknownError' \}\)/)
    // Every read and write of the row is inside the guarded code: the edit's
    // in `patch`, which PATCH calls inside its try, the removal's inside its own.
    const patchBody = edit.slice(edit.indexOf('async function patch('), edit.indexOf('export async function DELETE'))
    for (const call of ['readAgentDef(', 'setAgentDefEnabled(', 'updateAgentDef(']) expect(patchBody, call).toContain(call)
    const removal = edit.slice(edit.indexOf('export async function DELETE'), edit.indexOf('type Who'))
    const guarded = removal.slice(removal.indexOf('try {'), removal.indexOf('} catch (err)'))
    for (const call of ['readAgentDef(', 'deleteAgentDef(']) expect(guarded, call).toContain(call)
    const handler = edit.slice(edit.indexOf('export async function PATCH'), edit.indexOf('async function patch('))
    expect(handler).not.toMatch(/readAgentDef\(|updateAgentDef\(|setAgentDefEnabled\(/)
  })

  it('are an owner’s, and call the answers above', () => {
    for (const src of [add, update]) {
      expect(src).toMatch(/can\(\{ id: user\.id, orgId: user\.orgId, role: user\.role \}, 'agents:write'\)/)
      expect(src).toMatch(/^export const dynamic = 'force-dynamic'$/m)
      expect(src).toMatch(/^export const runtime = 'nodejs'$/m)
    }
    expect(add).toContain('addRecommendedAnswer(')
    expect(update).toContain('updateToRecommendedAnswer(')
    // An id that is not a uuid never reaches the database as one.
    expect(update).toMatch(/if \(!UUID\.test\(id\)\)/)
  })

  it('refuse to switch on or edit a helper stored with a slug now reserved', () => {
    expect(edit).toMatch(/if \(enabled && isReservedAgentSlug\(row\.slug\)\)/)
    expect(edit).toMatch(/if \(isReservedAgentSlug\(row\.slug\)\) \{\s*return NextResponse\.json\(\{ error: reservedRowSentence\(row\.slug\) \}, \{ status: 409 \}\)/)
    expect(reservedRowSentence('fork')).toBe(
      '“fork” is now the name of one of Claude Code’s own agent types or of its delegation tool, so chat never offers ' +
        'this helper. Remove it and add it again under another slug.',
    )
  })
})
