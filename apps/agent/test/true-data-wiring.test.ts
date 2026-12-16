/**
 * The worker's page reader and the conversation ledgers reach every turn
 * (2026-10-13) — pinned by reading the source, as ops-wiring.test.ts pins
 * the ops context, because booting a worker needs a database and a lock.
 *
 * What must hold: `startWorker` builds ONE reader and ONE set of ledgers and
 * hands both to chat and the morning brief alike; `buildTurnRuntime` puts
 * them in the tool context from its deps (never from an argument the model
 * could reach), feeds the ledger from the hooks after every call, registers
 * the failure hook beside the other two, shares one connector watch between
 * the hooks and `canUseTool`, and names the connectors that refused lately in
 * the prompt; and only a person's message — never the brief's prompt, which
 * is ours — is added to the ledger as a turn starts.
 */
import { afterEach, beforeEach, describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createChatSession, memorySave, type AgencyDb } from '@agency/db'
import { AGENCY_OUTSIDE_READERS } from '@agency/tools'
import { migratedDb, type TestDb } from '../../../packages/db/test/helpers.js'
import { ConversationLedgers, READS_FROM_OUTSIDE } from '../src/chat/ledger.js'
import { buildTurnRuntime, createHalt } from '../src/runtime/session.js'
import { MEMORIES_UNREAD, MEMORY_HEADER } from '../src/runtime/options.js'

const read = (file: string) =>
  readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')

describe('the worker builds the reader and the ledgers once', () => {
  const worker = read('worker.ts')
  const body = worker.slice(worker.indexOf('export async function startWorker'), worker.indexOf('async function beginTurn'))

  it('builds each once, in startWorker, before the HTTP server takes a turn', () => {
    expect(body.match(/webReader\(/g)).toHaveLength(1)
    expect(body.match(/new ConversationLedgers\(/g)).toHaveLength(1)
    expect(body.indexOf('webReader(')).toBeLessThan(body.indexOf('createAgentHttpServer('))
    expect(body.indexOf('new ConversationLedgers(')).toBeLessThan(body.indexOf('createAgentHttpServer('))
    // Nowhere else: a reader or a ledger built per turn would forget between turns.
    expect(worker.match(/webReader\(/g)).toHaveLength(1)
    expect(worker.match(/new ConversationLedgers\(/g)).toHaveLength(1)
  })

  it('hands both to chat and to the morning brief', () => {
    const calls = [...body.matchAll(/beginTurn\(\{([\s\S]*?)\}\)/g)].map((m) => m[1] ?? '')
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call).toMatch(/\bweb\b/)
      expect(call).toMatch(/\bconversations\b/)
    }
  })

  it('passes them to buildTurnRuntime’s deps', () => {
    const runtime = worker.slice(worker.indexOf('await buildTurnRuntime('))
    const deps = runtime.slice(0, runtime.indexOf('    {\n      orgId: who.orgId'))
    expect(deps).toMatch(/\bweb,/)
    expect(deps).toMatch(/\bconversations,/)
  })

  it('adds the person’s message as the turn starts — and never the morning brief’s prompt', () => {
    const turn = worker.slice(worker.indexOf('async function beginTurn'))
    const added = turn.indexOf('runtime.conversation?.addPerson(req.text)')
    expect(added).toBeGreaterThan(turn.indexOf("role: 'user'"))
    expect(turn.slice(added - 60, added)).toMatch(/if \(req\.unattended !== true\)/)
    expect(turn.match(/addPerson\(/g)).toHaveLength(1)
  })
})

describe('every turn gets them, from its deps', () => {
  const session = read('runtime/session.ts')
  const runtime = session.slice(session.indexOf('export async function buildTurnRuntime'))

  it('puts the reader and this session’s ledger in the tool context, never from an argument', () => {
    const context = runtime.slice(runtime.indexOf('const toolContext = (): ToolContext => ({'))
    const body = context.slice(0, context.indexOf('createAgencyMcpServer('))
    expect(body).toMatch(/\.\.\.\(deps\.web \? \{ web: deps\.web \} : \{\}\)/)
    expect(body).toMatch(/\.\.\.\(conversation \? \{ conversation \} : \{\}\)/)
    expect(session).not.toMatch(/args\.web\b/)
    expect(session).not.toMatch(/args\.conversation/)
    // The ledger is this chat session's, in this org.
    expect(runtime).toMatch(
      /deps\.conversations\?\.forSession\(\{\s*db: deps\.db,\s*orgId: args\.orgId,\s*sessionId: args\.chatSessionId,?\s*\}\)/,
    )
  })

  it('shares one connector watch between the hooks and canUseTool, and feeds the ledger from the hooks', () => {
    expect(runtime.match(/createConnectorWatch\(/g)).toHaveLength(1)
    const gate = runtime.slice(runtime.indexOf('makeCanUseTool({'), runtime.indexOf('const toolContext'))
    expect(gate).toMatch(/connectors: connectorWatch/)
    const hooks = runtime.slice(runtime.indexOf('const hookDeps = {'), runtime.indexOf('const icpRow'))
    expect(hooks).toMatch(/ledger: conversation/)
    expect(hooks).toMatch(/connectors: connectorWatch/)
  })

  it('registers the failure hook beside the other two, with the same timeout', () => {
    expect(runtime).toMatch(/PreToolUse: \[\{ hooks: \[makePreToolUse\(hookDeps\)\], timeout: HOOK_TIMEOUT_SECONDS \}\]/)
    expect(runtime).toMatch(/PostToolUse: \[\{ hooks: \[makePostToolUse\(hookDeps\)\], timeout: HOOK_TIMEOUT_SECONDS \}\]/)
    expect(runtime).toMatch(
      /PostToolUseFailure: \[\{ hooks: \[makePostToolUseFailure\(hookDeps\)\], timeout: HOOK_TIMEOUT_SECONDS \}\]/,
    )
  })

  it('records a refusal and clears one through the db, for this org', () => {
    const watch = runtime.slice(runtime.indexOf('createConnectorWatch('))
    const call = watch.slice(0, watch.indexOf('})\n'))
    expect(call).toMatch(/connectorsRecordFailure\(deps\.db, \{ orgId: args\.orgId, name, kind/)
    expect(call).toMatch(/connectorsClearFailure\(deps\.db, \{ orgId: args\.orgId, name \}\)/)
  })

  it('names the connectors that refused in the last day in the prompt, and a failed read costs the turn nothing', () => {
    expect(runtime).toMatch(/connectorFailuresSince\(deps\.db, args\.orgId, new Date\(deps\.now\(\)\.getTime\(\) - CONNECTOR_TROUBLE_WINDOW_MS\)\)\.catch\(/)
    const prompt = runtime.slice(runtime.indexOf('systemPrompt: systemPrompt('))
    // The person's memories follow it, last of all (0030).
    expect(prompt.slice(0, prompt.indexOf('cwd: deps.cwd'))).toMatch(/\btroubled,\s*memories,\s*\)/)
    expect(session).toMatch(/CONNECTOR_TROUBLE_WINDOW_MS = 24 \* 60 \* 60_000/)
  })
})

/**
 * Operator memory (0030). A person's memories reach their own turns' prompt
 * and the helpers' — read with the principal's id, never another's — and
 * nothing else: no tool's context, no ledger, nothing that sends or drafts.
 * A memory is system-prompt text, so a name or an address in one never
 * counts as "shown" (0029).
 */
describe('the person’s memories reach their own turns, and nothing else', () => {
  const session = read('runtime/session.ts')
  const runtime = session.slice(session.indexOf('export async function buildTurnRuntime'))

  it('reads them with the org and the principal’s id, beside the playbook, and a failed read costs the turn nothing', () => {
    expect(runtime).toMatch(/memoriesForTurn\(deps\.db, args\.orgId, args\.principal\.id\)\.catch\(/)
    const failed = runtime.slice(runtime.indexOf('memoriesForTurn('), runtime.indexOf('buildAgents('))
    expect(failed).toMatch(/deps\.log\.warn\('could not read the person’s saved memories; this turn runs without them', \{\s*error: err instanceof Error \? err\.name : 'UnknownError',/)
    expect(failed).toMatch(/return null/)
  })

  it('hands them to the prompt and the helpers, and to nothing else', () => {
    // Since 2026-10-23 the turn's limits and what it offers follow them (helpers-wiring.test.ts).
    expect(runtime).toMatch(/buildAgents\(agentRows, deps\.log, playbook, memories, \{/)
    const prompt = runtime.slice(runtime.indexOf('systemPrompt: systemPrompt('))
    expect(prompt.slice(0, prompt.indexOf('cwd: deps.cwd'))).toMatch(/\btroubled,\s*memories,\s*\)/)
    // Exactly four mentions: the read's binding, its warning's words, the helpers and the prompt.
    expect(runtime.match(/\bmemories\b/g)).toHaveLength(4)
  })

  it('is read by runtime/session.ts alone — never under outreach/, never by a suggestion', () => {
    const root = fileURLToPath(new URL('../src/', import.meta.url))
    const readers: string[] = []
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name)
        if (statSync(full).isDirectory()) walk(full)
        else if (name.endsWith('.ts') && /memoriesForTurn|memoriesOf\b/.test(readFileSync(full, 'utf8'))) readers.push(full.slice(root.length))
      }
    }
    walk(root)
    expect(readers).toEqual(['runtime/session.ts'])
    const suggestions = readFileSync(fileURLToPath(new URL('../../../packages/db/src/suggestions.ts', import.meta.url)), 'utf8')
    expect(suggestions).not.toMatch(/memor/i)
  })

  it('names neither memory tool a reader of the outside world', () => {
    for (const tool of ['remember', 'delete_memory']) {
      expect([...READS_FROM_OUTSIDE].some((name) => name.endsWith(`__${tool}`) || name === tool), tool).toBe(false)
      expect(AGENCY_OUTSIDE_READERS.has(tool), tool).toBe(false)
    }
  })

  describe('a turn built against a real database', () => {
    let test: TestDb
    let db: AgencyDb
    let orgId: string
    let priya: string
    let ravi: string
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
      priya = (await db.insert(schema.users).values({ orgId, email: 'priya@accemy.test', role: 'owner' }).returning({ id: schema.users.id }))[0]!.id
      ravi = (await db.insert(schema.users).values({ orgId, email: 'ravi@accemy.test', role: 'member' }).returning({ id: schema.users.id }))[0]!.id
    }, 30_000)
    afterEach(async () => {
      await test?.close()
    })

    const turnFor = async (userId: string, conversations?: ConversationLedgers) =>
      buildTurnRuntime(
        {
          db, log, halt: createHalt(log), credential: { kind: 'api_key', apiKey: 'sk-ant-test' },
          maxTurns: 1, maxBudgetUsd: 1, secretsKey: null, skills: { settingSources: [] },
          approvalTtlMs: 60_000, approvalPollMs: 50, turnTimeoutMs: 120_000, cwd: '/tmp', now: () => new Date(),
          ...(conversations ? { conversations } : {}),
        },
        {
          orgId, orgName: 'Accemy', chatSessionId: (await createChatSession(db, { orgId, userId })).id,
          principal: { id: userId, orgId, role: userId === priya ? 'owner' : 'member' }, resume: null, emit: () => {},
        },
      )
    const promptOf = (r: Awaited<ReturnType<typeof turnFor>>): string => String(r.options.systemPrompt)

    it('puts the person’s own memories last in their prompt — and none in a teammate’s', async () => {
      await memorySave(db, { orgId, userId: priya, text: 'Dr Venkataraman likes Tuesday mornings', source: 'settings', actor: priya })
      const mine = promptOf(await turnFor(priya))
      expect(mine.endsWith(`${MEMORY_HEADER}\n- “Dr Venkataraman likes Tuesday mornings” (saved ${new Date().toISOString().slice(0, 10)})`)).toBe(true)
      expect(promptOf(await turnFor(ravi))).not.toContain(MEMORY_HEADER)
    })

    it('never makes a name in a memory "shown": the ledger the tools ask does not hold it', async () => {
      await memorySave(db, { orgId, userId: priya, text: 'Dr Venkataraman likes Tuesday mornings', source: 'settings', actor: priya })
      const runtime = await turnFor(priya, new ConversationLedgers())
      runtime.conversation?.addPerson('Who should I call today?')
      expect(promptOf(runtime)).toContain('Venkataraman')
      expect(await runtime.conversation!.find((t) => t.includes('Venkataraman'))).toEqual([])
    })

    it('runs the turn when the memories cannot be read, says so in the prompt, and logs the class once', async () => {
      await test.pg.exec('DROP TABLE assistant_memories')
      const prompt = promptOf(await turnFor(priya))
      expect(prompt.endsWith(`${MEMORY_HEADER}\n${MEMORIES_UNREAD}`)).toBe(true)
      const lines = warnings.filter((w) => w.msg.startsWith('could not read the person’s saved memories'))
      expect(lines).toHaveLength(1)
      expect(Object.keys(lines[0]!.fields ?? {})).toEqual(['error'])
    })
  })
})
