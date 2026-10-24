/**
 * The helpers reach a real turn (review, 2026-10-23).
 *
 * `delegation-cli.test.ts` builds its own gate, hooks and mapping context,
 * so it copies the wiring rather than testing it: deleting the helpers from
 * `buildTurnRuntime`'s gate and hook deps, the turn's `helperCalls` and the
 * worker's stored `helper` left all 921 agent tests green, while chat
 * refused every job ("No helper is switched on for this chat"). So the turn
 * is built here against a real database, the way the worker builds it, and
 * its own gate and hooks are driven; and the two lines that cannot be
 * reached without a model are pinned by reading the source.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createAgentDef, createChatSession, type AgencyDb } from '@agency/db'
import { migratedDb, type TestDb } from '../../../packages/db/test/helpers.js'
import { helpersBusyMessage } from '../src/gate/can-use-tool.js'
import { buildTurnRuntime, createHalt } from '../src/runtime/session.js'
import { RESULTS_ARE_DATA_SECTION } from '../src/runtime/options.js'

const read = (file: string) =>
  readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')

describe('what the model streams is named for its helper', () => {
  it('gives every turn its own record of the jobs it handed over', () => {
    const turn = read('chat/turn.ts')
    const ctx = turn.slice(turn.indexOf('const mapCtx: MapContext = {'), turn.indexOf('const unanswered'))
    expect(ctx).toMatch(/helperCalls: new Map\(\)/)
  })

  it('stores a helper’s slug on the call’s row, so a reload names it', () => {
    const worker = read('worker.ts')
    const row = worker.slice(worker.indexOf("event.kind === 'tool_call'"), worker.indexOf("event.kind === 'tool_result'"))
    expect(row).toMatch(/\.\.\.\(event\.helper \? \{ helper: event\.helper \} : \{\}\)/)
  })
})

describe('a turn built against a real database', () => {
  let test: TestDb
  let db: AgencyDb
  let orgId: string
  let userId: string
  const warnings: Array<{ msg: string; fields?: Record<string, unknown> }> = []
  const log = {
    debug: () => {}, info: () => {}, error: () => {},
    warn: (msg: string, fields?: Record<string, unknown>) => void warnings.push({ msg, ...(fields ? { fields } : {}) }),
  }

  beforeEach(async () => {
    test = await migratedDb()
    const { drizzle } = await import('drizzle-orm/pglite')
    const schema = await import('@agency/db/schema')
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    warnings.length = 0
    orgId = (await db.insert(schema.orgs).values({ name: 'Accemy' }).returning({ id: schema.orgs.id }))[0]!.id
    userId = (await db.insert(schema.users).values({ orgId, email: 'priya@accemy.test', role: 'owner' }).returning({ id: schema.users.id }))[0]!.id
    const helper = {
      name: 'Helper', description: 'Researches one business from its public pages.', systemPrompt: 'You research one business.',
      model: 'sonnet' as const, enabled: true,
    }
    await createAgentDef(db, orgId, { ...helper, slug: 'researcher', tools: ['mcp__agency__get_icp'] })
    // Granted only a connector this org does not have: nothing on offer, so not offered.
    await createAgentDef(db, orgId, { ...helper, slug: 'qualifier', tools: ['mcp__tavily__*'] })
  }, 30_000)
  afterEach(async () => {
    await test?.close()
  })

  const runtime = async () =>
    buildTurnRuntime(
      {
        db, log, halt: createHalt(log), credential: { kind: 'api_key', apiKey: 'sk-ant-test' },
        maxTurns: 7, maxBudgetUsd: 1, secretsKey: null, skills: { settingSources: [] },
        approvalTtlMs: 60_000, approvalPollMs: 50, turnTimeoutMs: 120_000, cwd: '/tmp', now: () => new Date(),
      },
      {
        orgId, orgName: 'Accemy', chatSessionId: (await createChatSession(db, { orgId, userId })).id,
        principal: { id: userId, orgId, role: 'owner' }, resume: null, emit: () => {},
      },
    )

  const opts = (toolUseID: string, agentID?: string) =>
    ({ signal: new AbortController().signal, toolUseID, requestId: 'r', ...(agentID ? { agentID } : {}) }) as never
  const job = { description: 'Research one', prompt: 'Research one.test and report what you found.', subagent_type: 'researcher' }

  it('offers the helpers it built, under the turn’s step limit, with only what the turn offers', async () => {
    const r = await runtime()
    expect(r.options.tools).toEqual(['Agent'])
    expect(Object.keys(r.options.agents ?? {})).toEqual(['researcher'])
    const researcher = r.options.agents!['researcher']!
    expect(researcher.maxTurns).toBe(7)
    expect(researcher.tools).toEqual(['mcp__agency__get_icp'])
    expect(researcher.prompt).toContain(RESULTS_ARE_DATA_SECTION)
    expect(warnings.find((w) => w.msg === 'subagent skipped')?.fields).toMatchObject({
      slug: 'qualifier', why: expect.stringMatching(/none of the tools it is given is on offer/),
    })
  })

  it('hands this turn’s helpers work through its own gate, three at once, and takes work again as one reports back', async () => {
    const r = await runtime()
    const gate = r.options.canUseTool!
    const post = r.options.hooks!.PostToolUse![0]!.hooks[0]!
    for (const id of ['t1', 't2', 't3']) {
      expect(await gate('Agent', job, opts(id)), id).toMatchObject({ behavior: 'allow', updatedInput: { subagent_type: 'researcher' } })
    }
    expect(await gate('Agent', job, opts('t4'))).toEqual({ behavior: 'deny', message: helpersBusyMessage() })
    await post({ hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 't1', tool_response: {} } as never, 't1', {
      signal: new AbortController().signal,
    })
    expect(await gate('Agent', job, opts('t5'))).toMatchObject({ behavior: 'allow' })
    // The helper it skipped is not one of this turn's.
    expect(await gate('Agent', { ...job, subagent_type: 'qualifier' }, opts('t6'))).toMatchObject({
      behavior: 'deny', message: expect.stringContaining('only researcher can take work here'),
    })
  })

  it('names the helper on what its own calls write, from the id the hook saw', async () => {
    const r = await runtime()
    const pre = r.options.hooks!.PreToolUse![0]!.hooks[0]!
    await pre(
      { hook_event_name: 'PreToolUse', tool_name: 'mcp__agency__get_icp', tool_input: {}, tool_use_id: 'h1', agent_id: 'a77', agent_type: 'researcher' } as never,
      'h1',
      { signal: new AbortController().signal },
    )
    expect(await r.options.canUseTool!('mcp__agency__get_icp', {}, opts('h1', 'a77'))).toMatchObject({ behavior: 'allow' })
    const schema = await import('@agency/db/schema')
    const rows = await db.select().from(schema.auditLog)
    const allow = rows.find((row) => row.action === 'agent.tool_allow')
    expect(allow?.detail).toMatchObject({ toolName: 'mcp__agency__get_icp', helper: 'researcher' })
  })
})
