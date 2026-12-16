/**
 * Handing jobs to helpers, against the REAL Claude Code CLI (2026-10-23).
 *
 * Everything the gate and the options say about delegation rests on what the
 * bundled CLI does with them, and that is not in any type: which agent types
 * it offers, whether a helper runs in the foreground, whether the gate's
 * rewrite of an `Agent` call takes effect, whether a helper can hand work on.
 * So this runs the CLI the SDK bundles, through the real SDK, the real
 * `buildQueryOptions`, `buildAgents`, `childEnv`, gate and PreToolUse hook,
 * against a FAKE Messages API on 127.0.0.1 that records every request and
 * answers from a script. The key is fake, `ANTHROPIC_BASE_URL` points at the
 * fake, and no request reaches Anthropic: nothing here spends credit.
 *
 * Skipped, not failed, where this platform's CLI binary is not installed
 * (`@anthropic-ai/claude-agent-sdk-<platform>-<arch>` is an optional
 * dependency of the SDK).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createSdkMcpServer, tool, type CanUseTool, type SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ChatEventBody } from '@agency/core'
import type { AgentDefRow } from '@agency/db'
import { helpersBusyMessage, makeCanUseTool } from '../src/gate/can-use-tool.js'
import { createHelperJobs, createHelperNames } from '../src/gate/helpers.js'
import { createLedger } from '../src/gate/ledger.js'
import {
  HOOK_TIMEOUT_SECONDS, makePostToolUse, makePostToolUseFailure, makePreToolUse,
} from '../src/gate/pre-tool-use.js'
import { mapSdkMessage, type HelperCall } from '../src/chat/map-sdk.js'
import { buildAgents } from '../src/runtime/agents.js'
import { openQuery } from '../src/runtime/open-query.js'
import { RESULTS_ARE_DATA_SECTION, buildQueryOptions, childEnv, systemPrompt } from '../src/runtime/options.js'

/** The CLI binary the SDK runs when no path is given, or null where this platform has none installed. */
function bundledCli(): string | null {
  try {
    const sdk = createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk')
    const pkg = createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`)
    const binary = join(dirname(pkg), process.platform === 'win32' ? 'claude.exe' : 'claude')
    return existsSync(binary) ? binary : null
  } catch {
    return null
  }
}

const CLI = bundledCli()
const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

const MARK_RESEARCHER = 'MARK-RESEARCHER-7Q'
const MARK_QUALIFIER = 'MARK-QUALIFIER-3K'
const MAIN_MARK = 'You are the agent inside Agency OS'

function defRow(over: Partial<AgentDefRow>): AgentDefRow {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    orgId: 'org-1',
    slug: 'researcher',
    name: 'Researcher',
    description: 'Researches one company from its public pages.',
    systemPrompt: `${MARK_RESEARCHER} You research one company.`,
    tools: [],
    model: 'haiku',
    enabled: true,
    createdAt: new Date(),
    updatedAt: null,
    ...over,
  } as AgentDefRow
}

// ---------------------------------------------------------------- the fake Messages API

interface Block {
  readonly type: 'text' | 'tool_use'
  readonly text?: string
  readonly id?: string
  readonly name?: string
  readonly input?: unknown
}
interface Recorded {
  readonly at: number
  readonly who: 'main' | 'researcher' | 'qualifier' | 'other'
  readonly step: number
  readonly model: string
  readonly tools: string[]
  readonly body: Record<string, unknown>
}
type Brain = (who: Recorded['who'], step: number) => { blocks: Block[]; delayMs?: number }

const systemText = (body: Record<string, unknown>): string => {
  const system = body['system']
  if (typeof system === 'string') return system
  return Array.isArray(system) ? system.map((b) => (b as { text?: string }).text ?? '').join('\n') : ''
}

/** Everything the model was shown in messages, as text — where the CLI lists the agent types. */
const messagesText = (body: Record<string, unknown>): string => JSON.stringify(body['messages'] ?? [])

/** The agent types the CLI listed for the model: the "- <name>: …" lines under its heading. */
function listedTypes(body: Record<string, unknown>): string[] {
  const all = (body['messages'] as Array<{ content?: unknown }> | undefined) ?? []
  for (const message of all) {
    const parts = typeof message.content === 'string'
      ? [message.content]
      : Array.isArray(message.content) ? message.content.map((c) => (c as { text?: string }).text ?? '') : []
    for (const part of parts) {
      const at = part.indexOf('Available agent types')
      if (at < 0) continue
      const block = part.slice(at).split('\n\n')[0] ?? ''
      return block.split('\n').slice(1).map((line) => /^- ([^:]+):/.exec(line)?.[1] ?? '').filter(Boolean)
    }
  }
  return []
}

async function fakeApi(brain: Brain): Promise<{ url: string; requests: Recorded[]; close: () => Promise<void> }> {
  const requests: Recorded[] = []
  const t0 = Date.now()
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      void (async () => {
        let body: Record<string, unknown> = {}
        try {
          body = JSON.parse(raw || '{}') as Record<string, unknown>
        } catch {
          body = {}
        }
        const url = req.url ?? ''
        if (!url.startsWith('/v1/messages') || url.startsWith('/v1/messages/count_tokens')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ input_tokens: 10 }))
          return
        }
        const system = systemText(body)
        const who: Recorded['who'] = system.includes(MARK_RESEARCHER)
          ? 'researcher'
          : system.includes(MARK_QUALIFIER) ? 'qualifier' : system.includes(MAIN_MARK) ? 'main' : 'other'
        const step = ((body['messages'] as Array<{ role?: string }> | undefined) ?? []).filter((m) => m.role === 'assistant').length
        requests.push({
          at: Date.now() - t0, who, step, model: String(body['model'] ?? ''),
          tools: ((body['tools'] as Array<{ name?: string }> | undefined) ?? []).map((t) => t.name ?? ''), body,
        })
        const plan = who === 'other' ? { blocks: [{ type: 'text' as const, text: 'ok' }] } : brain(who, step)
        if (plan.delayMs) await new Promise((r) => setTimeout(r, plan.delayMs))
        const stop = plan.blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn'
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        send('message_start', {
          type: 'message_start',
          message: {
            id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: body['model'], content: [],
            stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 },
          },
        })
        plan.blocks.forEach((b, index) => {
          if (b.type === 'text') {
            send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
            send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } })
          } else {
            send('content_block_start', {
              type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} },
            })
            send('content_block_delta', {
              type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) },
            })
          }
          send('content_block_stop', { type: 'content_block_stop', index })
        })
        send('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 10 } })
        send('message_stop', { type: 'message_stop' })
        res.end()
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

// ---------------------------------------------------------------- one turn, as the worker builds it

interface TurnRecord {
  readonly messages: SDKMessage[]
  readonly events: ChatEventBody[]
  readonly gate: Array<{ toolName: string; input: Record<string, unknown>; agentID: string | null; helper: string | null }>
  readonly audit: Array<[string, Record<string, unknown>]>
  readonly handled: string[]
}

async function runTurn(
  apiUrl: string,
  rows: readonly AgentDefRow[],
  home: string,
  turn: { readonly helperMaxTurns?: number } = {},
): Promise<TurnRecord> {
  const record: TurnRecord = { messages: [], events: [], gate: [], audit: [], handled: [] }
  const audit = async (action: string, detail: Record<string, unknown>): Promise<void> => {
    record.audit.push([action, detail])
  }
  const agency = createSdkMcpServer({
    name: 'agency',
    version: '1.0.0',
    tools: [
      tool('get_icp', 'Reads the active ideal-customer profile.', {}, async () => {
        record.handled.push('get_icp')
        return { content: [{ type: 'text', text: 'ICP: small businesses that need a website' }] }
      }),
    ],
  })
  const { agents } = buildAgents(rows, silent, '', [], turn.helperMaxTurns ? { maxTurns: turn.helperMaxTurns } : {})
  const helperNames = createHelperNames()
  const helperJobs = createHelperJobs()
  const gate = makeCanUseTool({
    orgId: 'org-1', chatSessionId: 'session-1', turnId: 'turn-1', ttlMs: 60_000,
    turnDeadline: new Date(Date.now() + 120_000), now: () => new Date(),
    parseToolInput: (_name, input) => ({ ok: true, value: input }),
    ensureApproval: async () => {
      throw new Error('no card is expected in this turn')
    },
    waiter: { healthy: true, await: async () => ({ status: 'denied' as const, decidedBy: null, reason: null }) } as never,
    ledger: createLedger(),
    disabledTools: new Set(),
    helpers: new Set(Object.keys(agents)),
    helperNames,
    helperJobs,
    audit,
    emit: () => {},
    markGated: () => {},
    halted: () => false,
    log: silent,
  })
  const canUseTool: CanUseTool = async (toolName, input, options) => {
    record.gate.push({
      toolName, input, agentID: options.agentID ?? null, helper: helperNames.slugOf(options.agentID),
    })
    return gate(toolName, input, options)
  }
  const config = join(home, 'config')
  mkdirSync(config, { recursive: true })
  mkdirSync(join(home, 'tmp'), { recursive: true })
  const cwd = mkdtempSync(join(home, 'cwd-'))
  const options = buildQueryOptions({
    canUseTool,
    mcpServers: { agency },
    agents,
    skills: { settingSources: [] },
    hooks: {
      PreToolUse: [{
        hooks: [makePreToolUse({ audit, log: silent, disabledTools: new Set(), helpers: helperNames })],
        timeout: HOOK_TIMEOUT_SECONDS,
      }],
      PostToolUse: [{
        hooks: [makePostToolUse({ audit, log: silent, disabledTools: new Set(), helperJobs })],
        timeout: HOOK_TIMEOUT_SECONDS,
      }],
      PostToolUseFailure: [{
        hooks: [makePostToolUseFailure({ audit, log: silent, disabledTools: new Set(), helperJobs })],
        timeout: HOOK_TIMEOUT_SECONDS,
      }],
    },
    systemPrompt: systemPrompt('Agency', null),
    cwd,
    abortController: new AbortController(),
    maxTurns: 10,
    maxBudgetUsd: 5,
    model: 'claude-sonnet-5-5',
    env: {
      ...childEnv({ kind: 'api_key', apiKey: 'sk-ant-api03-FAKE-not-a-real-key-000000000000' }),
      // A scratch home, config and temp directory: nothing of the developer's
      // Claude Code is read or written, and the CLI's per-session task
      // directories go where the test removes them.
      HOME: home,
      CLAUDE_CONFIG_DIR: config,
      CLAUDE_CODE_TMPDIR: join(home, 'tmp'),
      // The fake API, and nothing else on the network.
      ANTHROPIC_BASE_URL: apiUrl,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      DISABLE_AUTOUPDATER: '1',
    },
  })
  const ctx = {
    costSeenUsd: 0, usd: (n: number) => n.toFixed(6), sessionCostUsd: (n: number) => n.toFixed(6),
    helperCalls: new Map<string, HelperCall>(),
  }
  for await (const message of openQuery({ prompt: 'Please qualify ONE.test and TWO.test.', options, log: silent })) {
    record.messages.push(message)
    record.events.push(...mapSdkMessage(message, ctx))
  }
  return record
}

// ---------------------------------------------------------------- the turns

const HELPER_ROWS: readonly AgentDefRow[] = [
  // A narrowed helper on the cheaper model.
  defRow({ tools: ['mcp__agency__get_icp'] }),
  // One that lists no tools, and so inherits the turn's — never `Agent`.
  defRow({
    id: '22222222-2222-4222-8222-222222222222', slug: 'qualifier', name: 'Qualifier',
    description: 'Qualifies one company against the profile.', systemPrompt: `${MARK_QUALIFIER} You qualify one company.`,
    tools: [], model: 'sonnet',
  }),
]

const tu = (id: string, name: string, input: unknown): Block => ({ type: 'tool_use', id, name, input })

/**
 * The main agent hands two jobs over in ONE message, the first asking for
 * what it may not choose; each helper reads, tries to hand work on, and
 * reports.
 */
const twoJobs: Brain = (who, step) => {
  if (who === 'main') {
    if (step === 0) {
      return {
        blocks: [
          { type: 'text', text: 'Handing both over.' },
          tu('toolu_job_1', 'Agent', {
            description: 'Research one', prompt: 'Research ONE.test and report.', subagent_type: 'researcher',
            model: 'opus', effort: 'max', isolation: 'worktree', run_in_background: true,
          }),
          tu('toolu_job_2', 'Agent', { description: 'Qualify two', prompt: 'Qualify TWO.test and report.', subagent_type: 'qualifier' }),
        ],
      }
    }
    return { blocks: [{ type: 'text', text: 'MAIN-DONE' }] }
  }
  const tag = who === 'researcher' ? 'R' : 'Q'
  if (step === 0) {
    return {
      delayMs: 600,
      blocks: [
        tu(`toolu_${tag}_read`, 'mcp__agency__get_icp', {}),
        tu(`toolu_${tag}_nest`, 'Agent', { description: 'nest', prompt: 'nest', subagent_type: 'researcher' }),
      ],
    }
  }
  return { delayMs: 200, blocks: [{ type: 'text', text: `REPORT-${tag}` }] }
}

describe.skipIf(CLI === null)('helpers, against the real CLI and a fake API (no credit)', () => {
  let home = ''
  let api: Awaited<ReturnType<typeof fakeApi>>
  let turn: TurnRecord

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'agency-delegation-'))
    api = await fakeApi(twoJobs)
    turn = await runTurn(api.url, HELPER_ROWS, home)
  }, 120_000)

  afterAll(async () => {
    await api?.close()
    if (home) rmSync(home, { recursive: true, force: true })
  })

  const main = () => api.requests.filter((r) => r.who === 'main')
  const helper = (who: 'researcher' | 'qualifier') => api.requests.filter((r) => r.who === who)

  it('offers the delegation tool beside the agency’s, and nothing else built in', () => {
    expect(main().length).toBeGreaterThanOrEqual(2)
    for (const request of main()) expect([...request.tools].sort()).toEqual(['Agent', 'mcp__agency__get_icp'])
  })

  it('lists exactly this turn’s helpers as the agent types — none of the CLI’s own', () => {
    const listed = listedTypes(main()[0]!.body)
    expect(listed.sort()).toEqual(['qualifier', 'researcher'])
    const shown = messagesText(main()[0]!.body)
    for (const builtin of ['general-purpose', 'statusline-setup', '- claude:', '- Explore:', '- Plan:', '- fork:']) {
      expect(shown, builtin).not.toContain(builtin)
    }
  })

  it('runs both jobs of one message at once, in the foreground, and ends the turn with ONE result', () => {
    const results = turn.messages.filter((m) => m.type === 'result')
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ subtype: 'success' })
    // Concurrent, not one after the other: each helper started before the
    // other had made its last request (each takes 800 ms of the fake's time).
    const [researcher, qualifier] = [helper('researcher'), helper('qualifier')]
    expect(researcher.length).toBe(2)
    expect(qualifier.length).toBe(2)
    expect(qualifier[0]!.at).toBeLessThan(researcher.at(-1)!.at)
    expect(researcher[0]!.at).toBeLessThan(qualifier.at(-1)!.at)
    // The main agent's next request carries both reports as the jobs' results —
    // a background job would have answered "launched" at once instead.
    const reports = JSON.stringify(main()[1]!.body['messages'])
    expect(reports).toContain('REPORT-R')
    expect(reports).toContain('REPORT-Q')
    expect(reports).not.toMatch(/Async agent launched/i)
  })

  it('hands each job to the gate, which allows it with no card and records the helper', () => {
    const jobs = turn.gate.filter((g) => g.toolName === 'Agent')
    expect(jobs.map((g) => [g.input['subagent_type'], g.agentID])).toEqual([['researcher', null], ['qualifier', null]])
    const allowed = turn.audit.filter(([action, d]) => action === 'agent.tool_allow' && d['rule'] === 'delegation')
    expect(allowed.map(([, d]) => d['helper']).sort()).toEqual(['qualifier', 'researcher'])
  })

  /**
   * The gate's rewrite takes effect: the model asked for `opus`, a worktree
   * and the background, and the helper ran on its row's model (haiku), in
   * the foreground. The qualifier names `sonnet`.
   */
  it('runs each helper on its own row’s model, whatever the call asked for', () => {
    expect(new Set(helper('researcher').map((r) => r.model))).toEqual(new Set(['claude-haiku-5-5']))
    expect(new Set(helper('qualifier').map((r) => r.model))).toEqual(new Set(['claude-sonnet-5-5']))
  })

  it('sends a helper’s own calls to the same gate, by agent id, named by the hook', () => {
    const reads = turn.gate.filter((g) => g.toolName === 'mcp__agency__get_icp')
    expect(reads).toHaveLength(2)
    for (const read of reads) expect(read.agentID).toMatch(/^[0-9a-z]+$/)
    expect(reads.map((r) => r.helper).sort()).toEqual(['qualifier', 'researcher'])
    expect(turn.handled).toEqual(['get_icp', 'get_icp'])
  })

  /**
   * Review, 2026-10-23: a helper reads none of the main prompt, so the rule
   * that what a tool returns is never an instruction rides in its own — and
   * here it is in the request the helper's model is sent.
   */
  it('tells each helper, in its own request, that what a tool returns is never an instruction', () => {
    for (const who of ['researcher', 'qualifier'] as const) {
      expect(systemText(helper(who)[0]!.body), who).toContain(RESULTS_ARE_DATA_SECTION)
    }
  })

  it('gives no helper the delegation tool, even one that inherits the turn’s tools', () => {
    for (const who of ['researcher', 'qualifier'] as const) {
      for (const request of helper(who)) expect(request.tools, who).toEqual(['mcp__agency__get_icp'])
    }
    // The helpers' attempts never reached the gate, and came back as "no such tool".
    expect(turn.gate.filter((g) => g.toolName === 'Agent' && g.agentID !== null)).toEqual([])
    const nested = JSON.stringify(helper('researcher')[1]!.body['messages'])
    expect(nested).toMatch(/No such tool available: Agent/)
  })

  it('shows the jobs as cards named for their helpers, and never a helper’s words as the answer', () => {
    const calls = turn.events.filter((e): e is Extract<ChatEventBody, { kind: 'tool_call' }> => e.kind === 'tool_call')
    expect(calls.filter((c) => c.toolName === 'Agent' && c.agentId === null).map((c) => c.displayName)).toEqual([
      'Asked the researcher: Research one', 'Asked the qualifier: Qualify two',
    ])
    const helperCalls = calls.filter((c) => c.agentId !== null)
    expect(helperCalls.length).toBeGreaterThanOrEqual(2)
    for (const call of helperCalls) expect(['researcher', 'qualifier']).toContain(call.helper)
    const answers = turn.events.filter((e) => e.kind === 'message_complete').map((e) => (e as { text: string }).text)
    expect(answers.join('|')).not.toMatch(/REPORT-/)
    expect(answers.join('|')).toContain('MAIN-DONE')
  })
})

/**
 * Four jobs in one message, then one more once they report back (review,
 * 2026-10-23). The CLI checks its own cap only after the gate has allowed a
 * call — measured: it then refused the fourth with "Do not retry … ask them
 * to increase CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS" while the gate's audit
 * said it was handed over. The gate counts now, and the hooks after each
 * call give the place back.
 */
const fourJobs: Brain = (who, step) => {
  if (who === 'main') {
    if (step === 0) {
      return {
        blocks: ['a', 'b', 'c', 'd'].map((n, i) =>
          tu(`toolu_four_${n}`, 'Agent', {
            description: `Job ${n}`, prompt: `Do job ${n} and report.`, subagent_type: i % 2 === 0 ? 'researcher' : 'qualifier',
          }),
        ),
      }
    }
    if (step === 1) {
      return { blocks: [tu('toolu_four_e', 'Agent', { description: 'Job e', prompt: 'Do job e and report.', subagent_type: 'qualifier' })] }
    }
    return { blocks: [{ type: 'text', text: 'MAIN-DONE' }] }
  }
  return { delayMs: 300, blocks: [{ type: 'text', text: `REPORT-${who}` }] }
}

describe.skipIf(CLI === null)('three helpers at once, against the real CLI (no credit)', () => {
  let home = ''
  let api: Awaited<ReturnType<typeof fakeApi>>
  let turn: TurnRecord

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'agency-delegation-four-'))
    api = await fakeApi(fourJobs)
    turn = await runTurn(api.url, HELPER_ROWS, home)
  }, 120_000)

  afterAll(async () => {
    await api?.close()
    if (home) rmSync(home, { recursive: true, force: true })
  })

  it('runs three of four jobs in one message, refuses the fourth in its own words, and takes the next once they report', () => {
    const helperRuns = api.requests.filter((r) => r.who !== 'main' && r.who !== 'other')
    // Three in the first message, one in the second: four helpers ran, each one request.
    expect(helperRuns).toHaveLength(4)
    const allowed = turn.audit.filter(([a, d]) => a === 'agent.tool_allow' && d['rule'] === 'delegation').map(([, d]) => d['toolUseId'])
    expect(allowed).toEqual(['toolu_four_a', 'toolu_four_b', 'toolu_four_c', 'toolu_four_e'])
    expect(turn.audit.filter(([a, d]) => a === 'agent.tool_refused' && d['atCapacity'] === true).map(([, d]) => d['toolUseId'])).toEqual([
      'toolu_four_d',
    ])
    // The main agent was told in the product's words, never the CLI's.
    const told = JSON.stringify(api.requests.filter((r) => r.who === 'main')[1]!.body['messages'])
    expect(told).toContain(helpersBusyMessage().slice(0, 40))
    expect(told).not.toMatch(/Concurrent subagent limit|CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS/)
    expect(turn.messages.filter((m) => m.type === 'result')).toHaveLength(1)
  })
})

/**
 * A helper that never stops calling a tool (review, 2026-10-23). The turn's
 * `maxTurns` bounds the main thread alone: measured against CLI 2.1.308, such
 * a helper made 61 requests under a turn of 10. Each helper now carries a
 * step limit of its own, the turn's, set by the worker.
 */
const looping: Brain = (who, step) => {
  if (who === 'main') {
    if (step === 0) {
      return { blocks: [tu('toolu_loop', 'Agent', { description: 'Loop', prompt: 'Research one.test.', subagent_type: 'researcher' })] }
    }
    return { blocks: [{ type: 'text', text: 'MAIN-DONE' }] }
  }
  return { blocks: [tu(`toolu_loop_${step}`, 'mcp__agency__get_icp', {})] }
}

describe.skipIf(CLI === null)('a helper that loops, against the real CLI (no credit)', () => {
  let home = ''
  let api: Awaited<ReturnType<typeof fakeApi>>
  let turn: TurnRecord

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'agency-delegation-loop-'))
    api = await fakeApi(looping)
    turn = await runTurn(api.url, [HELPER_ROWS[0]!], home, { helperMaxTurns: 4 })
  }, 120_000)

  afterAll(async () => {
    await api?.close()
    if (home) rmSync(home, { recursive: true, force: true })
  })

  it('stops it at its own step limit, and the card says so', () => {
    expect(api.requests.filter((r) => r.who === 'researcher')).toHaveLength(4)
    expect(turn.messages.filter((m) => m.type === 'result')).toEqual([expect.objectContaining({ subtype: 'success' })])
    const told = JSON.stringify(api.requests.filter((r) => r.who === 'main')[1]!.body['messages'])
    expect(told).toMatch(/stopped at its 4-turn limit/)
    const job = turn.events.find((e) => e.kind === 'tool_result' && (e as { toolUseId: string }).toolUseId === 'toolu_loop')
    expect(job).toMatchObject({ summary: 'The researcher stopped at its step limit before it reported back.' })
  })
})

describe.skipIf(CLI === null)('no helper switched on, against the real CLI (no credit)', () => {
  let home = ''
  let api: Awaited<ReturnType<typeof fakeApi>>

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'agency-delegation-none-'))
    api = await fakeApi(() => ({ blocks: [{ type: 'text', text: 'MAIN-DONE' }] }))
    await runTurn(api.url, [defRow({ enabled: false })], home)
  }, 120_000)

  afterAll(async () => {
    await api?.close()
    if (home) rmSync(home, { recursive: true, force: true })
  })

  it('offers no delegation tool and lists no agent type', () => {
    const main = api.requests.filter((r) => r.who === 'main')
    expect(main.length).toBeGreaterThanOrEqual(1)
    for (const request of main) {
      expect(request.tools).toEqual(['mcp__agency__get_icp'])
      expect(listedTypes(request.body)).toEqual([])
    }
  })
})
