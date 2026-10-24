/**
 * What a helper may be (2026-10-23), and the recommended versions of the four
 * the seed defines.
 *
 * Chat can hand helpers work from 2026-10-23, so what Settings → Agents lets
 * an owner store reaches a running turn. Three things are held here: a slug
 * may not be the name of one of the CLI's own agent types or of its
 * delegation tool; a tool entry names an agency tool that ships or a
 * connector's tool in the shape the CLI reads, and nothing else; and the
 * seed file — the one source of the recommended helpers — is read through
 * the same check, and offered to a live database without overwriting what
 * the team chose (a helper's name, and whether it is on).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { drizzle } from 'drizzle-orm/pglite'
import { eq } from 'drizzle-orm'
import {
  RESERVED_AGENT_SLUGS, addMissingRecommendedAgents, agentDefInput, agentToolProblem, createAgentDef,
  isReservedAgentSlug, listAgentDefs, missingRecommendedAgents, readAgentDef, recommendedAgentsFrom,
  recommendedDifferences, schema, updateAgentDefToRecommended, type AgencyDb, type RecommendedAgent,
} from '../src/index.js'
import { SEED_DIR } from '../src/paths.js'
import { migratedDb, type TestDb } from './helpers.js'

const SEED_JSON: unknown = JSON.parse(readFileSync(join(SEED_DIR, 'agents.json'), 'utf8'))
const RECOMMENDED = recommendedAgentsFrom(SEED_JSON)

const valid = {
  slug: 'local-seo',
  name: 'Local SEO',
  description: 'Checks a business’s Google listing and search basics. Use it for one business at a time.',
  systemPrompt: 'You check one business’s listing and search basics, from what the tools show.',
  tools: ['mcp__agency__get_company'],
  model: 'sonnet' as const,
  enabled: true,
}

describe('a helper’s slug', () => {
  it('may not be one of the CLI’s own agent types or its delegation tool, whatever its case', () => {
    expect([...RESERVED_AGENT_SLUGS].sort()).toEqual(
      ['agent', 'claude', 'explore', 'fork', 'general-purpose', 'plan', 'statusline-setup', 'task'],
    )
    for (const slug of RESERVED_AGENT_SLUGS) {
      const parsed = agentDefInput.safeParse({ ...valid, slug })
      expect(parsed.success, slug).toBe(false)
      expect(parsed.error?.issues[0]?.message, slug).toContain(`“${slug}” is the name of one of Claude Code’s own`)
    }
    // The form's slug is lower-case by its own rule; the list is asked case-blind for rows stored by hand.
    for (const slug of ['Explore', 'Plan', 'GENERAL-PURPOSE', ' fork ']) expect(isReservedAgentSlug(slug), slug).toBe(true)
    expect(isReservedAgentSlug('explorer')).toBe(false)
    expect(agentDefInput.safeParse({ ...valid, slug: 'researcher' }).success).toBe(true)
  })
})

describe('a helper’s tools', () => {
  it('takes an agency tool that ships, a connector’s tool, or all of one connector', () => {
    for (const entry of ['mcp__agency__get_icp', 'mcp__agency__read_page', 'mcp__exa__web_search_exa', 'mcp__exa__*', 'mcp__close-crm__*']) {
      expect(agentToolProblem(entry), entry).toBeNull()
    }
    const parsed = agentDefInput.safeParse({ ...valid, tools: ['mcp__agency__get_icp', 'mcp__tavily__*', 'mcp__tavily__tavily_search'] })
    expect(parsed.success).toBe(true)
  })

  it('refuses a built-in, the delegation tool, an agency wildcard, an unknown agency tool and a malformed name', () => {
    const refused: Record<string, RegExp> = {
      Bash: /cannot be granted/,
      WebFetch: /cannot be granted/,
      Agent: /cannot hand work on/,
      Task: /cannot hand work on/,
      'mcp__agency__*': /one by one/,
      mcp__agency__no_such_tool: /not one of the agency’s tools/,
      'mcp__Exa__*': /does not name a connector/,
      'mcp__exa_x__*': /does not name a connector/,
      mcp__exa__a__b: /cannot be granted/,
      'mcp__exa__': /cannot be granted/,
      '': /cannot be granted/,
    }
    for (const [entry, why] of Object.entries(refused)) {
      expect(agentToolProblem(entry), entry).toMatch(why)
      const parsed = agentDefInput.safeParse({ ...valid, tools: ['mcp__agency__get_icp', entry] })
      expect(parsed.success, entry).toBe(false)
      expect(parsed.error?.issues[0]?.path, entry).toEqual(['tools', 1])
    }
  })

  it('still lets a helper have no tools listed — every tool chat has', () => {
    const parsed = agentDefInput.safeParse({ ...valid, tools: [] })
    expect(parsed.success).toBe(true)
    expect(parsed.data?.tools).toEqual([])
  })
})

describe('the recommended helpers (seed/agents.json)', () => {
  it('are the four the seed inserts, each one the form would store', () => {
    expect(RECOMMENDED.map((r) => r.slug)).toEqual(['qualifier', 'researcher', 'prospector', 'closer'])
    for (const r of RECOMMENDED) {
      expect(r.model, r.slug).toBe('sonnet')
      expect(r.tools.every((t) => t.startsWith('mcp__agency__')), r.slug).toBe(true)
    }
  })

  it('refuse a file whose entry would not save, naming it', () => {
    const entries = SEED_JSON as Record<string, unknown>[]
    const first = entries[0]!
    expect(() => recommendedAgentsFrom([{ ...first, slug: 'fork' }])).toThrow(/entry 0 \(fork\): slug: “fork”/)
    expect(() => recommendedAgentsFrom([{ ...first, tools: ['Bash'] }])).toThrow(/tools\.0: “Bash” cannot be granted/)
    expect(() => recommendedAgentsFrom([{ ...first, model: 'claude-sonnet-5-5' }])).toThrow(/model/)
    expect(() => recommendedAgentsFrom([first, first])).toThrow(/lists "qualifier" twice/)
    // A key the file has no column for is a mistake, never ignored.
    expect(() => recommendedAgentsFrom([{ ...first, permissionMode: 'bypassPermissions' }])).toThrow()
  })

  it('say how a helper differs from its recommended version — description, instructions, tools, model', () => {
    const rec = RECOMMENDED.find((r) => r.slug === 'researcher')!
    const same = { slug: rec.slug, description: rec.description, systemPrompt: rec.systemPrompt, tools: [...rec.tools], model: rec.model }
    expect(recommendedDifferences(same, RECOMMENDED)).toEqual([])
    // The same grants in another order are the same grants.
    expect(recommendedDifferences({ ...same, tools: [...rec.tools].reverse() }, RECOMMENDED)).toEqual([])
    expect(
      recommendedDifferences(
        { ...same, description: 'old words about a security agency', systemPrompt: 'edited', tools: ['mcp__agency__get_icp'], model: null },
        RECOMMENDED,
      ),
    ).toEqual(['description', 'instructions', 'tools', 'model'])
    expect(recommendedDifferences({ ...same, tools: [...rec.tools, 'mcp__exa__*'] }, RECOMMENDED)).toEqual(['tools'])
    // A helper the team made is not one of the recommended four.
    expect(recommendedDifferences({ ...same, slug: 'local-seo' }, RECOMMENDED)).toBeNull()
  })

  /**
   * Review, 2026-10-23: `queue_touch` stores a draft with no recipient — the
   * approver chooses one on /approvals — and the closer's prompt said it
   * "writes one draft for one person" and asked it to report "for whom".
   */
  it('tell the closer that queue_touch drafts name nobody, and to report it so', () => {
    const closer = RECOMMENDED.find((r) => r.slug === 'closer')!.systemPrompt
    expect(closer).not.toMatch(/queue_touch writes one draft for one person/)
    expect(closer).toMatch(/queue_touch writes one draft about a business and names nobody/)
    expect(closer).toMatch(/chooses who it goes to, and on which campaign, on the approvals page/)
    expect(closer).not.toMatch(/Report what you drafted and for whom/)
  })

  it('name the ones an org has no row for', () => {
    expect(missingRecommendedAgents([{ slug: 'qualifier' }, { slug: 'local-seo' }], RECOMMENDED).map((r) => r.slug)).toEqual(
      ['researcher', 'prospector', 'closer'],
    )
    expect(missingRecommendedAgents(RECOMMENDED, RECOMMENDED)).toEqual([])
  })
})

describe('offering the recommended helpers to a live database', () => {
  let test: TestDb
  let db: AgencyDb
  let orgId: string
  let otherOrgId: string

  beforeEach(async () => {
    test = await migratedDb()
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    const [org, other] = await db.insert(schema.orgs).values([{ name: 'Agency' }, { name: 'Elsewhere' }]).returning()
    orgId = org!.id
    otherOrgId = other!.id
  })
  afterEach(async () => {
    await test.close()
  })

  const old = (rec: RecommendedAgent) => ({
    slug: rec.slug,
    name: `${rec.name} (ours)`,
    description: 'Reads one company for an application-security agency. Use it before anyone writes to them.',
    systemPrompt: 'You qualify companies for an application-security agency.',
    tools: ['mcp__agency__get_icp', 'mcp__exa__*'],
    model: 'haiku' as const,
    enabled: !rec.enabled,
  })

  it('adds only the missing ones, through the create writer, on or off as the seed says', async () => {
    const researcher = RECOMMENDED.find((r) => r.slug === 'researcher')!
    await createAgentDef(db, orgId, old(researcher))
    const result = await addMissingRecommendedAgents(db, orgId, RECOMMENDED, { actor: 'user-1' })
    expect(result.added.map((r) => r.slug).sort()).toEqual(['closer', 'prospector', 'qualifier'])
    expect(result.alreadyPresent).toEqual(['researcher'])
    const rows = await listAgentDefs(db, orgId)
    for (const row of rows) {
      const rec = RECOMMENDED.find((r) => r.slug === row.slug)!
      if (row.slug === 'researcher') {
        // The team's own row is left exactly as it was.
        expect(row.systemPrompt).toBe(old(researcher).systemPrompt)
        continue
      }
      expect(recommendedDifferences(row, RECOMMENDED), row.slug).toEqual([])
      expect(row.enabled, row.slug).toBe(rec.enabled)
      expect(row.name, row.slug).toBe(rec.name)
    }
    // Again: nothing more to add, and another org was never touched.
    expect((await addMissingRecommendedAgents(db, orgId, RECOMMENDED, { actor: 'user-1' })).added).toEqual([])
    expect(await listAgentDefs(db, otherOrgId)).toEqual([])
    // Each one added has its row, written by the same writer in the same transaction.
    const created = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'agent.created'))
    expect(created.map((r) => [(r.detail as { slug: string }).slug, r.actor, (r.detail as { recommended?: unknown }).recommended]).sort())
      .toEqual([['closer', 'user-1', true], ['prospector', 'user-1', true], ['qualifier', 'user-1', true]])
  })

  /**
   * Review, 2026-10-23: the inserts were separate statements, audited after
   * the loop, so a fault on the third left the first two switched on with no
   * `agent.created` row. Now one transaction: a real engine fault on the third
   * insert — a trigger that raises — adds nothing and audits nothing.
   */
  it('adds nothing, and audits nothing, when one insert fails', async () => {
    await test.pg.exec(`
      CREATE FUNCTION refuse_closer() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.slug = 'closer' THEN RAISE EXCEPTION 'the connection dropped'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER refuse_closer BEFORE INSERT ON agent_defs FOR EACH ROW EXECUTE FUNCTION refuse_closer();
    `)
    await expect(addMissingRecommendedAgents(db, orgId, RECOMMENDED, { actor: 'user-1' })).rejects.toThrow()
    expect(await listAgentDefs(db, orgId)).toEqual([])
    expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'agent.created'))).toEqual([])
  })

  it('puts one helper back to its recommended version, keeping its name and whether it is on', async () => {
    const qualifier = RECOMMENDED.find((r) => r.slug === 'qualifier')!
    const row = await createAgentDef(db, orgId, old(qualifier))
    const done = await updateAgentDefToRecommended(db, orgId, row.id, RECOMMENDED)
    expect(done.kind).toBe('updated')
    if (done.kind !== 'updated') return
    expect(done.changed).toEqual(['description', 'instructions', 'tools', 'model'])
    const after = (await readAgentDef(db, orgId, row.id))!
    expect(recommendedDifferences(after, RECOMMENDED)).toEqual([])
    expect(after.name).toBe('Qualifier (ours)')
    expect(after.enabled).toBe(!qualifier.enabled)
    expect(after.slug).toBe('qualifier')

    expect(await updateAgentDefToRecommended(db, orgId, row.id, RECOMMENDED)).toEqual({ kind: 'unchanged' })
  })

  /**
   * Review, 2026-10-23: the update read the row and wrote it back whole, its
   * name and `enabled` included, so a teammate's Disable landing between the
   * read and the write was undone — a helper switched off was handed work
   * again. The UPDATE now writes only the four recommended fields, and only
   * over the values it read.
   */
  it('leaves a Disable made between its read and its write in place', async () => {
    const qualifier = RECOMMENDED.find((r) => r.slug === 'qualifier')!
    const row = await createAgentDef(db, orgId, { ...old(qualifier), enabled: true })
    // The Disable lands just before the update's own statement.
    const racing = new Proxy(db, {
      get(target, key, receiver) {
        if (key === 'update') {
          return (table: unknown) => {
            void table
            return {
              set: (values: Record<string, unknown>) => ({
                where: (where: unknown) => ({
                  returning: async () => {
                    await target.update(schema.agentDefs).set({ enabled: false }).where(eq(schema.agentDefs.id, row.id))
                    return target.update(schema.agentDefs).set(values).where(where as never).returning()
                  },
                }),
              }),
            }
          }
        }
        return Reflect.get(target, key, receiver)
      },
    }) as AgencyDb
    const done = await updateAgentDefToRecommended(racing, orgId, row.id, RECOMMENDED)
    expect(done.kind).toBe('updated')
    const after = (await readAgentDef(db, orgId, row.id))!
    expect(after.enabled).toBe(false)
    expect(recommendedDifferences(after, RECOMMENDED)).toEqual([])
  })

  it('writes nothing over an edit made since it read the helper, and says so', async () => {
    const qualifier = RECOMMENDED.find((r) => r.slug === 'qualifier')!
    const row = await createAgentDef(db, orgId, old(qualifier))
    const racing = new Proxy(db, {
      get(target, key, receiver) {
        if (key === 'update') {
          return (table: unknown) => {
            void table
            return {
              set: (values: Record<string, unknown>) => ({
                where: (where: unknown) => ({
                  returning: async () => {
                    await target.update(schema.agentDefs).set({ systemPrompt: 'a teammate’s new words' }).where(eq(schema.agentDefs.id, row.id))
                    return target.update(schema.agentDefs).set(values).where(where as never).returning()
                  },
                }),
              }),
            }
          }
        }
        return Reflect.get(target, key, receiver)
      },
    }) as AgencyDb
    expect(await updateAgentDefToRecommended(racing, orgId, row.id, RECOMMENDED)).toEqual({ kind: 'changed_meanwhile' })
    const after = (await readAgentDef(db, orgId, row.id))!
    expect(after.systemPrompt).toBe('a teammate’s new words')
    expect(after.description).toBe(old(qualifier).description)
  })

  it('refuses a helper that is not one of the four, another org’s, and one that is gone', async () => {
    const own = await createAgentDef(db, orgId, valid)
    expect(await updateAgentDefToRecommended(db, orgId, own.id, RECOMMENDED)).toEqual({ kind: 'not_recommended' })
    const theirs = await createAgentDef(db, otherOrgId, old(RECOMMENDED[0]!))
    expect(await updateAgentDefToRecommended(db, orgId, theirs.id, RECOMMENDED)).toEqual({ kind: 'not_found' })
    const untouched = (await readAgentDef(db, otherOrgId, theirs.id))!
    expect(untouched.systemPrompt).toBe(old(RECOMMENDED[0]!).systemPrompt)
    await db.delete(schema.agentDefs).where(eq(schema.agentDefs.id, own.id))
    expect(await updateAgentDefToRecommended(db, orgId, own.id, RECOMMENDED)).toEqual({ kind: 'not_found' })
  })
})
