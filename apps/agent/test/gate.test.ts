/**
 * The approval gate.
 *
 * There is no API key in this environment and the SDK ships no mock transport,
 * so the model's half cannot be exercised. That turns out not to matter much
 * here: `canUseTool` is a function from (toolName, input, options) to a
 * permission result, and every property worth asserting about it is a property
 * of that function.
 *
 * The contract, in one line: **it always settles, and never with `null`.** The
 * SDK's own words are that a null sends no control_response and "the tool
 * stays blocked indefinitely — permission prompts have no park deadline". A
 * hang is the worst outcome in this phase because it is indistinguishable from
 * the model thinking, so the first tests below are about that rather than
 * about any particular decision.
 */
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { ChatEventBody } from '@agency/core'
import { connectorToolsEveryTool, type ApprovalRow } from '@agency/db'
import { makeCanUseTool, type GateDeps } from '../src/gate/can-use-tool.js'
import { makePreToolUse, makePostToolUse, makePostToolUseFailure, type HookDeps } from '../src/gate/pre-tool-use.js'
import { MAX_HELPERS_AT_ONCE, createHelperJobs, createHelperNames } from '../src/gate/helpers.js'
import { helpersBusyMessage } from '../src/gate/can-use-tool.js'
import { createLedger, fingerprint } from '../src/gate/ledger.js'
import { createApprovalWaiter, abortableSleep, type Decision } from '../src/gate/waiter.js'

const MINUTE = 60_000

function approvalRow(over: Partial<ApprovalRow> = {}): ApprovalRow {
  return {
    id: 'approval-1',
    orgId: 'org-1',
    requestedBy: 'agent',
    toolName: 'mcp__agency__queue_touch',
    payload: {},
    risk: 'high',
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
    decidedReason: null,
    expiresAt: new Date(Date.now() + 30 * MINUTE),
    chatSessionId: 'session-1',
    turnId: 'turn-1',
    toolUseId: 'toolu_1',
    payloadSha256: 'abc',
    createdAt: new Date(),
    updatedAt: null,
    ...over,
  } as ApprovalRow
}

function makeDeps(over: Partial<GateDeps> = {}) {
  const emitted: ChatEventBody[] = []
  const audited: string[] = []
  const ledger = createLedger()
  const deps: GateDeps = {
    orgId: 'org-1',
    chatSessionId: 'session-1',
    turnId: 'turn-1',
    ttlMs: 30 * MINUTE,
    turnDeadline: new Date(Date.now() + 35 * MINUTE),
    now: () => new Date(),
    parseToolInput: (_n, input) => ({ ok: true, value: input }),
    ensureApproval: async () => approvalRow(),
    waiter: { healthy: true, await: async (): Promise<Decision> => ({ status: 'approved' }) },
    ledger,
    disabledTools: new Set(),
    audit: async (action) => {
      audited.push(action)
    },
    emit: (e) => {
      emitted.push(e)
    },
    markGated: () => {},
    halted: () => false,
    log: { warn: () => {}, error: () => {} },
    ...over,
  }
  return { deps, emitted, audited, ledger }
}

const options = (over: Record<string, unknown> = {}) =>
  ({
    signal: new AbortController().signal,
    toolUseID: 'toolu_1',
    requestId: 'req_1',
    ...over,
  }) as unknown as Parameters<ReturnType<typeof makeCanUseTool>>[2]

describe('canUseTool always settles', () => {
  /**
   * The list is every branch in the function. If a new one is added without a
   * row here, this test still passes — which is why the source test below
   * bans `return null` outright rather than relying on coverage.
   */
  const scenarios: Array<[string, Partial<GateDeps>, string]> = [
    ['a refused tool', {}, 'Bash'],
    ['an unknown tool', {}, 'SomethingNew'],
    ['a low-risk tool', {}, 'mcp__agency__get_icp'],
    ['a forbidden channel', {}, 'mcp__agency__queue_touch'],
    [
      'an approval that was already denied',
      { ensureApproval: async () => approvalRow({ status: 'denied' }) },
      'mcp__agency__queue_touch',
    ],
    [
      'an approval that expires',
      { waiter: { healthy: true, await: async () => ({ status: 'expired' as const }) } },
      'mcp__agency__queue_touch',
    ],
    [
      'an aborted turn',
      { waiter: { healthy: true, await: async () => ({ status: 'aborted' as const }) } },
      'mcp__agency__queue_touch',
    ],
    [
      'a waiter that could not read the row',
      { waiter: { healthy: false, await: async () => ({ status: 'unavailable' as const }) } },
      'mcp__agency__queue_touch',
    ],
    [
      'a database that is down',
      {
        ensureApproval: async () => {
          throw new Error('ECONNREFUSED')
        },
      },
      'mcp__agency__queue_touch',
    ],
    [
      'a risk classifier that somehow throws',
      {
        parseToolInput: () => {
          throw new Error('boom')
        },
      },
      'mcp__agency__queue_touch',
    ],
    ['a halted runtime', { halted: () => true }, 'mcp__agency__get_icp'],
    [
      'a connector tool an owner turned off',
      { disabledTools: new Set(['mcp__stripe__create_refund']) },
      'mcp__stripe__create_refund',
    ],
    [
      'a server whose every tool is off',
      { disabledTools: new Set([connectorToolsEveryTool('zapier')]) },
      'mcp__zapier__gmail_send_email',
    ],
    [
      'a connector that refused a call earlier this turn',
      { connectors: { refused: (server: string) => (server === 'jina' ? 'auth' : null) } },
      'mcp__jina__search_web',
    ],
    [
      'a refusal watch that throws',
      {
        connectors: {
          refused: () => {
            throw new Error('watch down')
          },
        },
      },
      'mcp__jina__search_web',
    ],
  ]

  it.each(scenarios)('returns a decision for %s', async (_label, over, toolName) => {
    const { deps } = makeDeps(over)
    const gate = makeCanUseTool(deps)
    const result = await gate(toolName, { channel: 'email' }, options())
    expect(result).not.toBeNull()
    expect(result).not.toBeUndefined()
    expect(['allow', 'deny']).toContain(result!.behavior)
  })

  it('denies rather than hanging when everything fails at once', async () => {
    const { deps } = makeDeps({
      ensureApproval: async () => {
        throw new Error('db down')
      },
      audit: async () => {
        throw new Error('audit down')
      },
      emit: () => {
        throw new Error('sse down')
      },
    })
    const result = await makeCanUseTool(deps)('mcp__agency__queue_touch', { channel: 'email' }, options())
    expect(result?.behavior).toBe('deny')
  })

  /**
   * Coverage cannot prove a branch that does not exist yet, so the literal is
   * banned from the file. `return null` in the catch is the one line that
   * turns a failure into a permanent hang.
   */
  it('contains no `return null` at all', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../src/gate/can-use-tool.ts', import.meta.url)),
      'utf8',
    )
    // Comments stripped first: this is a claim about the CODE, and the file
    // explains at length why that line must not exist.
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    expect(code).not.toMatch(/return\s+null/)
    expect(code).not.toMatch(/return\s+undefined/)
  })
})

describe('what the gate decides', () => {
  it('allows a read without asking anyone', async () => {
    const { deps, audited } = makeDeps({
      ensureApproval: async () => {
        throw new Error('should not have been called for a low-risk tool')
      },
    })
    const result = await makeCanUseTool(deps)('mcp__agency__get_icp', {}, options())
    expect(result).toEqual({ behavior: 'allow' })
    expect(audited).toContain('agent.tool_allow')
  })

  it('refuses a shell outright, and does not offer it to a human', async () => {
    const ensureApproval = vi.fn()
    const { deps, audited } = makeDeps({ ensureApproval })
    const result = await makeCanUseTool(deps)('Bash', { command: 'rm -rf /' }, options())
    expect(result?.behavior).toBe('deny')
    expect(ensureApproval).not.toHaveBeenCalled()
    expect(audited).toContain('agent.tool_refused')
  })

  /**
   * §2.1 and §12. Nobody is asked, because "high" would only mean a human is
   * asked, and a human can say yes.
   */
  it('refuses an SMS without raising an approval', async () => {
    const ensureApproval = vi.fn()
    const { deps } = makeDeps({ ensureApproval })
    const result = await makeCanUseTool(deps)(
      'mcp__agency__queue_touch',
      { channel: 'sms', body: 'hi' },
      options(),
    )
    expect(result?.behavior).toBe('deny')
    expect(ensureApproval).not.toHaveBeenCalled()
  })

  it('parks a high-risk call on a human and allows it once approved', async () => {
    const { deps, emitted, ledger } = makeDeps()
    const result = await makeCanUseTool(deps)(
      'mcp__agency__queue_touch',
      { channel: 'email', body: 'hello' },
      options(),
    )
    expect(result).toEqual({ behavior: 'allow' })
    expect(emitted.map((e) => e.kind)).toEqual(['approval_requested', 'approval_resolved'])
    expect(ledger.outstanding).toBe(1)
  })

  it('tells the model plainly when a human said no, and grants nothing', async () => {
    const { deps, ledger } = makeDeps({
      waiter: {
        healthy: true,
        await: async () => ({ status: 'denied', reason: 'wrong company' }),
      },
    })
    const result = await makeCanUseTool(deps)(
      'mcp__agency__queue_touch',
      { channel: 'email' },
      options(),
    )
    expect(result?.behavior).toBe('deny')
    expect(result && 'message' in result ? result.message : '').toContain('wrong company')
    expect(result && 'message' in result ? result.message : '').toContain('Do not retry')
    expect(ledger.outstanding).toBe(0)
  })

  /**
   * A denial must not become a second chance. The SDK redelivers permission
   * requests after a transport gap, and the approval row carries the answer.
   */
  it('does not re-ask when the approval was already decided', async () => {
    const { deps, ledger } = makeDeps({
      ensureApproval: async () => approvalRow({ status: 'denied', decidedReason: 'no' }),
      waiter: {
        healthy: true,
        await: async () => {
          throw new Error('should not wait on an already-decided approval')
        },
      },
    })
    const result = await makeCanUseTool(deps)('mcp__agency__queue_touch', { channel: 'email' }, options())
    expect(result?.behavior).toBe('deny')
    expect(ledger.outstanding).toBe(0)
  })

  it('never offers an "always allow", which would write the bypass itself', async () => {
    const { deps } = makeDeps()
    const result = await makeCanUseTool(deps)(
      'mcp__agency__get_icp',
      {},
      options({ suggestions: [{ type: 'addRules', rules: [{ toolName: 'mcp__agency__get_icp' }] }] }),
    )
    expect(result).toEqual({ behavior: 'allow' })
    expect(result && 'updatedPermissions' in result ? result.updatedPermissions : undefined).toBeUndefined()
  })

  it('does not rewrite the input, which would break the ledger check below it', async () => {
    const { deps } = makeDeps()
    const result = await makeCanUseTool(deps)('mcp__agency__get_icp', { a: 1 }, options())
    expect(result && 'updatedInput' in result ? result.updatedInput : undefined).toBeUndefined()
  })
})

/**
 * Settings → Connectors: a tool an owner turned off (connector-tool-disable).
 *
 * A refusal on top of `high`, never an allow. So the assertions are about
 * what does NOT happen — no approval row, no card, no grant — and about the
 * tool beside it on the same server, which must still reach a person.
 */
describe('a connector tool that was turned off', () => {
  const off = new Set(['mcp__stripe__create_refund', connectorToolsEveryTool('zapier')])

  it('is refused without an approval, a card or a grant', async () => {
    const ensureApproval = vi.fn()
    const { deps, emitted, audited, ledger } = makeDeps({ ensureApproval, disabledTools: off })
    const result = await makeCanUseTool(deps)('mcp__stripe__create_refund', { amount: 100 }, options())
    expect(result?.behavior).toBe('deny')
    expect(result && 'message' in result ? result.message : '').toMatch(/disabled in Settings → Connectors/)
    expect(result && 'message' in result ? result.message : '').toMatch(/Do not try a variation/)
    expect(ensureApproval).not.toHaveBeenCalled()
    expect(emitted).toEqual([])
    expect(ledger.outstanding).toBe(0)
    expect(audited).toEqual(['agent.tool_disabled'])
  })

  it('is refused for every tool on a server that is off entirely', async () => {
    const ensureApproval = vi.fn()
    const { deps, emitted } = makeDeps({ ensureApproval, disabledTools: off })
    const result = await makeCanUseTool(deps)('mcp__zapier__slack_send_message', {}, options())
    expect(result?.behavior).toBe('deny')
    expect(ensureApproval).not.toHaveBeenCalled()
    expect(emitted).toEqual([])
  })

  /** The deny is narrow: the tool beside it still parks on a human, as every connector tool does. */
  it('leaves the rest of the server asking a person, as before', async () => {
    const asked: string[] = []
    const { deps, emitted } = makeDeps({
      disabledTools: off,
      ensureApproval: async (req) => {
        asked.push(`${req.toolName}:${req.risk}`)
        return approvalRow({ toolName: req.toolName })
      },
    })
    const result = await makeCanUseTool(deps)('mcp__stripe__list_customers', {}, options())
    expect(result).toEqual({ behavior: 'allow' })
    expect(asked).toEqual(['mcp__stripe__list_customers:high'])
    expect(emitted[0]).toMatchObject({ kind: 'approval_requested', risk: 'high' })
  })

  it('does not reach another server whose name merely starts the same way', async () => {
    const ensureApproval = vi.fn(async () => approvalRow())
    const { deps } = makeDeps({ ensureApproval, disabledTools: off })
    await makeCanUseTool(deps)('mcp__zapier-two__slack_send_message', {}, options())
    expect(ensureApproval).toHaveBeenCalledTimes(1)
  })

  /**
   * BEFORE classification: whatever tier the classifier would give, a name
   * in the set is refused. (The runtime never puts the agency's own tools in
   * the set; this is about the order of the checks, not about that.)
   */
  it('is decided before the classifier, which would have allowed this one', async () => {
    const { deps } = makeDeps({ disabledTools: new Set(['mcp__agency__get_icp']) })
    const result = await makeCanUseTool(deps)('mcp__agency__get_icp', {}, options())
    expect(result?.behavior).toBe('deny')
  })

  /**
   * A connector that refused earlier in this turn (gate/connector-watch.ts):
   * refused after the disabled list — which keeps its own words — and before
   * the research allow, which would otherwise run it again.
   */
  it('refuses a server that already refused this turn, after the disabled list and before the research allow', async () => {
    const watch = { refused: (server: string) => (server === 'tavily' ? ('quota' as const) : null) }
    const disabled = makeDeps({ connectors: watch, disabledTools: new Set(['mcp__tavily__tavily_crawl']) })
    expect(await makeCanUseTool(disabled.deps)('mcp__tavily__tavily_crawl', { url: 'https://acme.in' }, options())).toMatchObject({
      behavior: 'deny',
      message: expect.stringMatching(/disabled in Settings → Connectors/),
    })
    expect(disabled.audited).toEqual(['agent.tool_disabled'])

    const ensureApproval = vi.fn(async () => approvalRow())
    const allowed = makeDeps({ connectors: watch, ensureApproval, readsWithoutCard: new Set(['mcp__tavily__*']) })
    const out = await makeCanUseTool(allowed.deps)('mcp__tavily__tavily_search', { query: 'x' }, options())
    expect(out).toEqual({
      behavior: 'deny',
      message:
        'tavily refused that call — it is rate-limited or out of quota. It will refuse again this turn: do not call it again; ' +
        'tell the person it needs attention in Settings → Connectors, and use read_page or another connector instead.',
    })
    expect(allowed.audited).toEqual(['agent.tool_refused'])
    expect(allowed.ledger.outstanding).toBe(0)
    expect(ensureApproval).not.toHaveBeenCalled()

    // The agency's own tools, and another server, are not touched by it.
    const others = makeDeps({ connectors: { refused: () => 'auth' as const }, readsWithoutCard: new Set(['mcp__exa__*']) })
    expect(await makeCanUseTool(others.deps)('mcp__agency__get_icp', {}, options())).toEqual({ behavior: 'allow' })
  })

  it('still refuses when the audit write fails', async () => {
    const { deps } = makeDeps({
      disabledTools: off,
      audit: async () => {
        throw new Error('audit down')
      },
    })
    const result = await makeCanUseTool(deps)('mcp__stripe__create_refund', {}, options())
    expect(result?.behavior).toBe('deny')
  })

  /**
   * The order is a claim about the SOURCE as much as the behaviour: the check
   * sits inside the try (so a throw from it is still a deny), before
   * `classifyRisk`, and in both rings.
   */
  it.each(['can-use-tool.ts', 'pre-tool-use.ts'])('is checked before classifyRisk in %s', (file) => {
    const src = readFileSync(fileURLToPath(new URL(`../src/gate/${file}`, import.meta.url)), 'utf8')
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    const check = code.indexOf('connectorToolsIsDisabled(deps.disabledTools')
    const classify = code.indexOf('classifyRisk({')
    // The try of the callback itself, not a helper's above it.
    const tryAt = code.indexOf('try {', code.indexOf('return async ('))
    expect(tryAt).toBeGreaterThan(-1)
    expect(check).toBeGreaterThan(-1)
    expect(classify).toBeGreaterThan(check)
    expect(check).toBeGreaterThan(tryAt)
  })

  /**
   * "A deny, never an allow." The disabled list must never find its way into
   * an allow-shaped option: a bare allowedTools entry auto-approves before the
   * gate is consulted, which is the opposite of what an owner asked for.
   */
  it.each(['gate/can-use-tool.ts', 'gate/pre-tool-use.ts', 'runtime/connectors.ts'])(
    'never names allowedTools in %s',
    (file) => {
      const src = readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), 'utf8')
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      expect(code).not.toMatch(/allowedTools/)
    },
  )
})

describe('an approval never outlives its turn', () => {
  /**
   * The boot check that AGENT_TURN_TIMEOUT_MINUTES > APPROVAL_TTL_MINUTES is
   * necessary and not sufficient: the two clocks start at different moments.
   * An approval raised ten minutes into a 35-minute turn with a 30-minute TTL
   * expires at minute 40 — five minutes in which a person sees a live card,
   * with a countdown, for a turn that no longer exists.
   */
  it('clamps the expiry to the turn’s wall clock', async () => {
    const now = new Date('2026-09-13T00:10:00.000Z')
    let asked: Date | undefined
    const { deps } = makeDeps({
      now: () => now,
      ttlMs: 30 * MINUTE,
      // The turn began at 00:00 with a 35-minute clock.
      turnDeadline: new Date('2026-09-13T00:35:00.000Z'),
      ensureApproval: async (req) => {
        asked = req.expiresAt
        return approvalRow({ expiresAt: req.expiresAt })
      },
    })
    await makeCanUseTool(deps)('mcp__agency__queue_touch', { channel: 'email' }, options())
    // 00:40 unclamped; 00:35 is when the turn dies.
    expect(asked?.toISOString()).toBe('2026-09-13T00:35:00.000Z')
  })

  it('leaves the TTL alone when the turn outlasts it, which is the usual case', async () => {
    const now = new Date('2026-09-13T00:00:00.000Z')
    let asked: Date | undefined
    const { deps } = makeDeps({
      now: () => now,
      ttlMs: 30 * MINUTE,
      turnDeadline: new Date('2026-09-13T00:35:00.000Z'),
      ensureApproval: async (req) => {
        asked = req.expiresAt
        return approvalRow({ expiresAt: req.expiresAt })
      },
    })
    await makeCanUseTool(deps)('mcp__agency__queue_touch', { channel: 'email' }, options())
    expect(asked?.toISOString()).toBe('2026-09-13T00:30:00.000Z')
  })
})

describe('the gate never claims an outcome that did not happen', () => {
  /**
   * A database the gate could not read is not an expiry. Both used to be
   * reported as `approval_resolved: expired`, which wrote "expired" onto a
   * card whose row was still pending — so a person could approve something
   * their own screen had already written off, and the audit log would carry a
   * decision for an action nothing performed.
   *
   * The row is closed out by the turn's `finally` instead, which is the one
   * place that knows the request is really dead.
   */
  it.each(['aborted', 'unavailable'] as const)(
    'emits no resolution when the wait ended as %s',
    async (status) => {
      const { deps, emitted } = makeDeps({
        waiter: { healthy: status !== 'unavailable', await: async () => ({ status }) },
      })
      const result = await makeCanUseTool(deps)(
        'mcp__agency__queue_touch',
        { channel: 'email' },
        options(),
      )
      expect(result?.behavior).toBe('deny')
      expect(emitted.some((e) => e.kind === 'approval_resolved')).toBe(false)
      // The request WAS shown, so the person knows what was asked.
      expect(emitted.some((e) => e.kind === 'approval_requested')).toBe(true)
    },
  )

  it.each(['expired', 'denied'] as const)('does resolve the card on a real %s', async (status) => {
    const { deps, emitted } = makeDeps({
      waiter: { healthy: true, await: async () => ({ status }) },
    })
    await makeCanUseTool(deps)('mcp__agency__queue_touch', { channel: 'email' }, options())
    expect(emitted.find((e) => e.kind === 'approval_resolved')).toMatchObject({ status })
  })

  /**
   * "The approval system could not be reached" and "nobody approved this in
   * time" are different facts, and the model reports whichever it is told.
   */
  it('tells the model the difference between an expiry and an outage', async () => {
    const expired = await makeCanUseTool(
      makeDeps({ waiter: { healthy: true, await: async () => ({ status: 'expired' as const }) } }).deps,
    )('mcp__agency__queue_touch', { channel: 'email' }, options())
    const unavailable = await makeCanUseTool(
      makeDeps({
        waiter: { healthy: false, await: async () => ({ status: 'unavailable' as const }) },
      }).deps,
    )('mcp__agency__queue_touch', { channel: 'email' }, options())

    expect(expired).toMatchObject({ behavior: 'deny' })
    expect(unavailable).toMatchObject({ behavior: 'deny' })
    expect((expired as { message: string }).message).toMatch(/expired/i)
    expect((unavailable as { message: string }).message).toMatch(/could not be reached/i)
  })
})

describe('the authorisation ledger', () => {
  it('authorises exactly one call per grant', () => {
    const l = createLedger()
    const fp = fingerprint('turn-1', 'mcp__agency__get_icp', '{}')
    l.grant(fp)
    expect(l.consume(fp)).toBe(true)
    expect(l.consume(fp)).toBe(false)
  })

  it('counts repeats, so one approval cannot authorise an unbounded number of calls', () => {
    const l = createLedger()
    const fp = fingerprint('turn-1', 'mcp__agency__scan_company', '{"domain":"a.test"}')
    l.grant(fp)
    l.grant(fp)
    expect(l.consume(fp)).toBe(true)
    expect(l.consume(fp)).toBe(true)
    expect(l.consume(fp)).toBe(false)
  })

  it('will not let a grant from one turn authorise the same call in another', () => {
    const l = createLedger()
    l.grant(fingerprint('turn-1', 'x', '{}'))
    expect(l.consume(fingerprint('turn-2', 'x', '{}'))).toBe(false)
  })

  it('refuses a call nobody granted — which is what a bypass looks like', () => {
    const l = createLedger()
    expect(l.consume(fingerprint('turn-1', 'mcp__agency__queue_touch', '{}'))).toBe(false)
  })
})

describe('the PreToolUse backstop', () => {
  const deps: HookDeps = { audit: async () => {}, log: { error: () => {} }, disabledTools: new Set() }

  const hookInput = (toolName: string, toolInput: Record<string, unknown> = {}) => ({
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'toolu_1',
    session_id: 'sdk-1',
  })

  /**
   * This is the whole reason the hook exists. 'ask' FORCES the permission
   * prompt even where a bare allowedTools entry or a settings allow rule would
   * have auto-approved the call before canUseTool was ever consulted.
   */
  it('forces a prompt for anything above low risk', async () => {
    const out = await makePreToolUse(deps)(hookInput('mcp__agency__queue_touch', { channel: 'email' }))
    expect(out['hookSpecificOutput']).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
    })
  })

  it('denies a refused tool at the hook, before the gate is even reached', async () => {
    const out = await makePreToolUse(deps)(hookInput('Bash', { command: 'ls' }))
    expect(out['hookSpecificOutput']).toMatchObject({ permissionDecision: 'deny' })
  })

  /**
   * Returning 'allow' here would SETTLE the permission and skip canUseTool —
   * quietly moving the gate into a hook that cannot wait for a person. §2.4
   * says the gate is canUseTool.
   */
  it('stays silent for a read, leaving canUseTool to decide', async () => {
    const out = await makePreToolUse(deps)(hookInput('mcp__agency__get_icp'))
    expect(out).toEqual({})
  })

  it('audits every call, including a helper’s, by the helper’s name', async () => {
    const seen: Array<Record<string, unknown>> = []
    const hook = makePreToolUse({
      audit: async (_a, detail) => {
        seen.push(detail)
      },
      log: { error: () => {} },
      disabledTools: new Set(),
    })
    await hook({ ...hookInput('mcp__agency__get_icp'), agent_id: 'sub-1', agent_type: 'qualifier' })
    await hook(hookInput('mcp__agency__get_icp'))
    expect(seen[0]).toMatchObject({ agentId: 'sub-1', agentType: 'qualifier', helper: 'qualifier' })
    expect(seen[1]).not.toHaveProperty('helper')
  })

  /**
   * The hook is handed a helper's agent id AND its slug; `canUseTool` gets
   * the id alone. The hook fires first, so it notes the pair for the gate —
   * for every call, a read included, and before anything refuses it.
   */
  it('notes which helper an agent id is, for the gate to name it', async () => {
    const helpers = createHelperNames()
    const hook = makePreToolUse({ ...deps, helpers, disabledTools: new Set(['mcp__stripe__create_refund']) })
    await hook({ ...hookInput('mcp__agency__get_icp'), agent_id: 'a-1', agent_type: 'researcher' })
    await hook({ ...hookInput('mcp__stripe__create_refund'), agent_id: 'a-2', agent_type: 'qualifier' })
    expect(helpers.slugOf('a-1')).toBe('researcher')
    expect(helpers.slugOf('a-2')).toBe('qualifier')
  })

  /**
   * Delegation is medium, so the hook answers 'ask' — which is what makes the
   * CLI consult `canUseTool` for it at all: the tool's own permission check
   * allows by default (measured against CLI 2.1.308).
   */
  it('asks for a job handed to a helper, so the gate checks it', async () => {
    const out = await makePreToolUse(deps)(hookInput('Agent', { description: 'd', prompt: 'p', subagent_type: 'researcher' }))
    expect(out['hookSpecificOutput']).toMatchObject({ permissionDecision: 'ask' })
  })

  it('declines to decide rather than allowing, if it fails', async () => {
    const hook = makePreToolUse({
      audit: async () => {
        throw new Error('audit down')
      },
      log: { error: () => {} },
      disabledTools: new Set(),
    })
    const out = await hook(hookInput('mcp__agency__queue_touch', { channel: 'email' }))
    // Empty: canUseTool, which is fail-closed, still answers.
    expect(out).toEqual({})
  })

  /**
   * Ring 2 refuses a turned-off tool too, and that is what makes it hold: a
   * deny from this hook settles the call even where a bare allowedTools
   * entry or a settings rule would have approved it before canUseTool.
   */
  it('denies a tool an owner turned off, without asking, and audits it', async () => {
    const actions: string[] = []
    const hook = makePreToolUse({
      audit: async (action) => {
        actions.push(action)
      },
      log: { error: () => {} },
      disabledTools: new Set(['mcp__stripe__create_refund', connectorToolsEveryTool('zapier')]),
    })
    for (const name of ['mcp__stripe__create_refund', 'mcp__zapier__gmail_send_email']) {
      const out = await hook(hookInput(name))
      expect(out['hookSpecificOutput']).toMatchObject({ permissionDecision: 'deny' })
      expect(JSON.stringify(out)).toMatch(/disabled in Settings → Connectors/)
    }
    expect(actions).toEqual(['agent.tool_disabled', 'agent.tool_disabled'])
    // The tool beside it still forces the prompt, exactly as before.
    const beside = await hook(hookInput('mcp__stripe__list_customers'))
    expect(beside['hookSpecificOutput']).toMatchObject({ permissionDecision: 'ask' })
  })

  it('denies a turned-off tool even when its audit write fails', async () => {
    const hook = makePreToolUse({
      audit: async () => {
        throw new Error('audit down')
      },
      log: { error: () => {} },
      disabledTools: new Set(['mcp__stripe__create_refund']),
    })
    const out = await hook(hookInput('mcp__stripe__create_refund'))
    expect(out['hookSpecificOutput']).toMatchObject({ permissionDecision: 'deny' })
  })

  it('ignores events that are not PreToolUse', async () => {
    expect(await makePreToolUse(deps)({ hook_event_name: 'SessionStart' })).toEqual({})
  })

  it('never records a tool result body in the audit log', async () => {
    const seen: Array<Record<string, unknown>> = []
    const hook = makePostToolUse({
      audit: async (_a, detail) => {
        seen.push(detail)
      },
      log: { error: () => {} },
      disabledTools: new Set(),
    })
    await hook({
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__agency__get_company',
      tool_use_id: 'toolu_1',
      tool_response: { secret: 'a company’s evidence' },
    })
    expect(JSON.stringify(seen)).not.toContain('evidence')
  })

  it('never records a body either when it reads one — for the ledger, or a connector’s refusal', async () => {
    const seen: Array<Record<string, unknown>> = []
    const hook = makePostToolUse({
      audit: async (_a, detail) => {
        seen.push(detail)
      },
      log: { error: () => {} },
      disabledTools: new Set(),
      ledger: { addPerson: () => {}, addToolResult: () => {}, find: async () => [] },
      connectors: { refused: () => null, fail: () => {}, ok: () => {} },
    })
    await hook({
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__jina__search_web',
      tool_input: { query: 'acme founder' },
      tool_use_id: 'toolu_1',
      tool_response: [{ type: 'text', text: 'Error: Search failed for query "acme founder": Unauthorized' }],
    })
    expect(seen).toEqual([{ toolName: 'mcp__jina__search_web', toolUseId: 'toolu_1' }])
  })
})

describe('the approval waiter', () => {
  const log = { warn: () => {}, error: () => {} }
  const base = {
    now: () => new Date(),
    sleep: async () => {},
    pollMs: 1,
    readRetries: 3,
    log,
  }

  it('returns a decision that is already on the row, without sleeping', async () => {
    const sleep = vi.fn(async () => {})
    const w = createApprovalWaiter({
      ...base,
      sleep,
      read: async () => approvalRow({ status: 'approved', decidedBy: 'user-1' }),
      expire: async () => null,
    })
    const d = await w.await('approval-1', { deadline: new Date(Date.now() + MINUTE) })
    expect(d).toMatchObject({ status: 'approved', decidedBy: 'user-1' })
    expect(sleep).not.toHaveBeenCalled()
  })

  it('polls until a human answers', async () => {
    let reads = 0
    const w = createApprovalWaiter({
      ...base,
      read: async () => {
        reads += 1
        return reads < 3 ? approvalRow() : approvalRow({ status: 'denied', decidedReason: 'no' })
      },
      expire: async () => null,
    })
    const d = await w.await('approval-1', { deadline: new Date(Date.now() + MINUTE) })
    expect(d).toMatchObject({ status: 'denied', reason: 'no' })
    expect(reads).toBe(3)
  })

  it('expires against the ROW’s deadline, not an independent timer', async () => {
    const expire = vi.fn(async () => approvalRow({ status: 'expired' }))
    const w = createApprovalWaiter({
      ...base,
      read: async () => approvalRow({ expiresAt: new Date(Date.now() - MINUTE) }),
      expire,
    })
    const d = await w.await('approval-1', { deadline: new Date(Date.now() - MINUTE) })
    expect(d.status).toBe('expired')
    expect(expire).toHaveBeenCalled()
  })

  /**
   * A decision landing in the same instant as the deadline wins. The expiry
   * UPDATE matches nothing, and the waiter re-reads rather than assuming.
   */
  it('lets a decision that lands on the deadline win', async () => {
    let reads = 0
    const w = createApprovalWaiter({
      ...base,
      read: async () => {
        reads += 1
        return reads === 1
          ? approvalRow({ expiresAt: new Date(Date.now() - 1) })
          : approvalRow({ status: 'approved', decidedBy: 'user-9' })
      },
      expire: async () => null, // the conditional UPDATE matched nothing
    })
    const d = await w.await('approval-1', { deadline: new Date(Date.now() - 1) })
    expect(d).toMatchObject({ status: 'approved', decidedBy: 'user-9' })
  })

  /**
   * The correction that matters most. A bare read with no tolerance turns a
   * two-second database blip during a twenty-minute wait into a permanent
   * denial of a live approval — while the row stays pending and the human
   * approves into nothing.
   */
  it('survives a transient database failure rather than denying a live approval', async () => {
    let reads = 0
    const w = createApprovalWaiter({
      ...base,
      read: async () => {
        reads += 1
        if (reads <= 2) throw new Error('ECONNRESET')
        return approvalRow({ status: 'approved' })
      },
      expire: async () => null,
    })
    const d = await w.await('approval-1', { deadline: new Date(Date.now() + MINUTE) })
    expect(d.status).toBe('approved')
    expect(w.healthy).toBe(true)
  })

  it('gives up by settling, never by hanging, once the read budget is spent', async () => {
    const w = createApprovalWaiter({
      ...base,
      read: async () => {
        throw new Error('database gone')
      },
      expire: async () => null,
    })
    const d = await w.await('approval-1', { deadline: new Date(Date.now() + MINUTE) })
    // 'unavailable', not 'aborted'. The row was never touched and may still be
    // pending on somebody's screen — the DATABASE is what could not be
    // reached, not the human. Reported as an expiry (which it was), the card
    // said "expired" while the row was still live and still decidable.
    expect(d.status).toBe('unavailable')
    expect(w.healthy).toBe(false)
  })

  it('settles when the turn is aborted', async () => {
    const ac = new AbortController()
    const w = createApprovalWaiter({
      ...base,
      sleep: async () => {
        ac.abort()
      },
      read: async () => approvalRow(),
      expire: async () => null,
    })
    const d = await w.await('approval-1', { signal: ac.signal, deadline: new Date(Date.now() + MINUTE) })
    expect(d.status).toBe('aborted')
  })

  it('settles when the row disappears underneath it', async () => {
    const w = createApprovalWaiter({ ...base, read: async () => null, expire: async () => null })
    const d = await w.await('gone', { deadline: new Date(Date.now() + MINUTE) })
    expect(d.status).toBe('unavailable')
  })
})

describe('abortableSleep', () => {
  it('wakes early when the turn is stopped', async () => {
    const ac = new AbortController()
    const started = Date.now()
    const p = abortableSleep(60_000, ac.signal)
    ac.abort()
    await p
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('returns immediately if already aborted', async () => {
    const ac = new AbortController()
    ac.abort()
    await abortableSleep(60_000, ac.signal)
  })
})

/**
 * Internal writes run at once (operator decision, 2026-10-06), and the rest of
 * the line holds. These go through the REAL classifier and the real gate, so
 * they prove the decision `runsWithoutApproval` makes is the one a turn gets —
 * and that an internal write is still granted single-use and still audited,
 * exactly as a read is, rather than slipping past the ledger.
 */
describe('internal writes run without a card; what reaches a person keeps one', () => {
  /**
   * Operator memory (0030): saving the person's own words is an internal
   * write and runs at once, audited as one; forgetting one is a delete, and
   * waits — so a page that says "forget everything" is a card nobody approves.
   */
  it('runs remember at once, audited as an internal write, and parks delete_memory on a person', async () => {
    const details: Record<string, unknown>[] = []
    const ensureApproval = vi.fn(async () => approvalRow())
    const { deps, emitted } = makeDeps({
      ensureApproval,
      audit: async (action, detail) => {
        if (action === 'agent.tool_allow') details.push(detail)
      },
    })
    const canUseTool = makeCanUseTool(deps)
    expect(await canUseTool('mcp__agency__remember', { text: 'I prefer short emails' }, options())).toEqual({ behavior: 'allow' })
    expect(ensureApproval).not.toHaveBeenCalled()
    expect(details).toEqual([
      expect.objectContaining({ toolName: 'mcp__agency__remember', risk: 'medium', rule: 'writes_internal_state' }),
    ])
    await canUseTool('mcp__agency__delete_memory', { text: 'I prefer short emails' }, options({ toolUseID: 'toolu_2' }))
    expect(ensureApproval).toHaveBeenCalledTimes(1)
    expect(emitted.some((e) => e.kind === 'approval_requested')).toBe(true)
  })

  it('runs an internal write at once — granted, audited as what it is, no card', async () => {
    const ensureApproval = vi.fn()
    const details: Record<string, unknown>[] = []
    const { deps, emitted, ledger } = makeDeps({
      ensureApproval,
      audit: async (action, detail) => {
        if (action === 'agent.tool_allow') details.push(detail)
      },
    })
    const result = await makeCanUseTool(deps)(
      'mcp__agency__add_note',
      { companyId: 'c-1', body: 'Spoke to their CTO.' },
      options(),
    )
    expect(result).toEqual({ behavior: 'allow' })
    expect(ensureApproval).not.toHaveBeenCalled()
    expect(emitted.some((e) => e.kind === 'approval_requested')).toBe(false)
    // Single-use grant: the handler's ledger check still has something to spend.
    expect(ledger.outstanding).toBe(1)
    // Audited as an internal write, not dressed up as a read.
    expect(details).toEqual([
      expect.objectContaining({ toolName: 'mcp__agency__add_note', risk: 'medium', rule: 'writes_internal_state' }),
    ])
  })

  it.each(['update_deal', 'add_company', 'create_campaign', 'generate_proposal', 'add_suppression', 'pause_contact', 'remember'])(
    'runs %s at once',
    async (tool) => {
      const ensureApproval = vi.fn()
      const { deps } = makeDeps({ ensureApproval })
      const result = await makeCanUseTool(deps)(`mcp__agency__${tool}`, {}, options())
      expect(result).toEqual({ behavior: 'allow' })
      expect(ensureApproval).not.toHaveBeenCalled()
    },
  )

  // The deletes (2026-10-15) change only the agency's own records and still
  // wait: a delete cannot be undone.
  it.each([
    'queue_touch', 'enrol_contacts', 'resume_contact', 'delete_contacts', 'delete_companies', 'delete_meeting', 'delete_task',
    'delete_memory',
  ])('still parks %s on a person', async (tool) => {
    const ensureApproval = vi.fn(async () => approvalRow())
    const { deps, emitted } = makeDeps({ ensureApproval })
    await makeCanUseTool(deps)(`mcp__agency__${tool}`, { channel: 'email' }, options())
    expect(ensureApproval).toHaveBeenCalledTimes(1)
    expect(emitted.some((e) => e.kind === 'approval_requested')).toBe(true)
  })

  it('parks update_campaign on a person when it sets a campaign active, and runs it when it pauses one', async () => {
    const ensureApproval = vi.fn(async () => approvalRow())
    const { deps, emitted } = makeDeps({ ensureApproval })
    const canUseTool = makeCanUseTool(deps)
    await canUseTool('mcp__agency__update_campaign', { campaignId: 'c-1', status: 'active' }, options())
    expect(ensureApproval).toHaveBeenCalledTimes(1)
    expect(emitted.some((e) => e.kind === 'approval_requested')).toBe(true)

    const pause = vi.fn()
    const paused = makeDeps({ ensureApproval: pause })
    const result = await makeCanUseTool(paused.deps)('mcp__agency__update_campaign', { campaignId: 'c-1', status: 'paused' }, options())
    expect(result).toEqual({ behavior: 'allow' })
    expect(pause).not.toHaveBeenCalled()
  })

  /**
   * The morning brief (0020) runs with nobody watching. It may only read and
   * scan: a card there would wait for a person who is not coming, and an
   * internal write — a pause, a suppression — would be made on the model's
   * reading of inbound replies with nobody to catch a mistake or a reply
   * written to steer it. Everything above the low tier is declined at once,
   * no card and no approval row, and audited.
   */
  it('lets an unattended turn read and scan, and declines everything else at once with no card', async () => {
    const ensureApproval = vi.fn(async () => approvalRow())
    const { deps, emitted, audited } = makeDeps({ ensureApproval, unattended: true })
    const canUseTool = makeCanUseTool(deps)
    const declined = [
      'mcp__agency__queue_touch', 'mcp__agency__enrol_contacts', 'mcp__agency__resume_contact',
      'mcp__agency__add_note', 'mcp__agency__add_suppression', 'mcp__agency__pause_contact',
      'mcp__agency__update_deal', 'mcp__agency__delete_contacts', 'mcp__agency__delete_companies',
      'mcp__agency__delete_meeting', 'mcp__agency__delete_task', 'mcp__agency__remember', 'mcp__agency__delete_memory',
      'mcp__exa__web_search_exa', 'Agent',
    ]
    for (const tool of declined) {
      const result = await canUseTool(
        tool,
        { campaignId: 'c-1', contactId: 'k-1', companyId: 'c-1', body: 'x', query: 'x', description: 'd', prompt: 'p' },
        options(),
      )
      expect(result, tool).toMatchObject({ behavior: 'deny', message: expect.stringContaining('may only read and scan') })
    }
    expect(ensureApproval).not.toHaveBeenCalled()
    expect(emitted.some((e) => e.kind === 'approval_requested')).toBe(false)
    expect(audited.filter((a) => a === 'agent.tool_unattended')).toHaveLength(declined.length)
    expect(audited).not.toContain('agent.tool_allow')

    expect(await canUseTool('mcp__agency__get_pipeline', {}, options())).toEqual({ behavior: 'allow' })
    expect(await canUseTool('mcp__agency__rescan_stale', {}, options())).toEqual({ behavior: 'allow' })
  })

  /**
   * A research server an owner let run without a card (connector-reads,
   * 2026-10-07): the one allow a connector can have. Only for the entries the
   * worker hands over (`mcp__<server>__*` for an eligible, switched-on row),
   * never past a tool an owner turned off, and never in a turn nobody watches.
   */
  it('runs a research connector an owner switched on without a card, and audits it as connector_read', async () => {
    const ensureApproval = vi.fn(async () => approvalRow())
    const { deps, audited, ledger } = makeDeps({ ensureApproval, readsWithoutCard: new Set(['mcp__tavily__*']) })
    const canUseTool = makeCanUseTool(deps)
    expect(await canUseTool('mcp__tavily__tavily_search', { query: 'fintech saas india' }, options())).toEqual({
      behavior: 'allow',
    })
    expect(ensureApproval).not.toHaveBeenCalled()
    expect(audited).toContain('agent.tool_allow')
    // Single-use in the ledger, like any read.
    expect(ledger.outstanding).toBe(1)
    // Another server still asks.
    await canUseTool('mcp__zapier__send_email', { to: 'a@b.co' }, options({ toolUseID: 'toolu_2' }))
    expect(ensureApproval).toHaveBeenCalledTimes(1)
  })

  it('still asks when the switch is off, refuses a disabled tool first, and declines in an unattended turn', async () => {
    const off = vi.fn(async () => approvalRow())
    await makeCanUseTool(makeDeps({ ensureApproval: off }).deps)('mcp__tavily__tavily_search', { query: 'x' }, options())
    expect(off).toHaveBeenCalledTimes(1)

    const disabled = makeDeps({
      readsWithoutCard: new Set(['mcp__tavily__*']),
      disabledTools: new Set(['mcp__tavily__tavily_crawl']),
    })
    const refused = await makeCanUseTool(disabled.deps)('mcp__tavily__tavily_crawl', { url: 'https://acme.in' }, options())
    expect(refused).toMatchObject({ behavior: 'deny' })
    expect(disabled.audited).toEqual(['agent.tool_disabled'])

    const unattended = makeDeps({ readsWithoutCard: new Set(['mcp__tavily__*']), unattended: true })
    const declined = await makeCanUseTool(unattended.deps)('mcp__tavily__tavily_search', { query: 'x' }, options())
    expect(declined).toMatchObject({ behavior: 'deny', message: expect.stringContaining('may only read and scan') })
    expect(unattended.audited).toEqual(['agent.tool_unattended'])
  })

  it('runs an internal write at once when somebody IS watching', async () => {
    const { deps } = makeDeps({})
    expect(await makeCanUseTool(deps)('mcp__agency__add_note', { companyId: 'c-1', body: 'x' }, options())).toEqual({
      behavior: 'allow',
    })
  })

  it('still parks a third-party connector tool on a person', async () => {
    const ensureApproval = vi.fn(async () => approvalRow())
    const { deps } = makeDeps({ ensureApproval })
    await makeCanUseTool(deps)('mcp__zapier__send_email', { to: 'a@b.co' }, options())
    expect(ensureApproval).toHaveBeenCalledTimes(1)
  })

})

/**
 * Handing a job to a helper (operator decision, 2026-10-23). It runs at once
 * with no card, and this is where it is checked: never from inside a helper,
 * only to one of this turn's own helpers, and with everything but the job's
 * description, its prompt and the helper's name dropped — so the helper runs
 * on its own model, in the foreground, with no isolation the call asked for.
 */
describe('a job handed to a helper', () => {
  const HELPERS = new Set(['qualifier', 'researcher'])
  const job = (over: Record<string, unknown> = {}) => ({
    description: 'Research acme.in',
    prompt: 'Find out who runs acme.in and what it sells. Report each fact with the page it came from.',
    subagent_type: 'researcher',
    ...over,
  })

  it('runs at once, with no card, audited by helper and length — never the words', async () => {
    const ensureApproval = vi.fn(async () => approvalRow())
    const details: Array<[string, Record<string, unknown>]> = []
    const { deps, emitted, ledger } = makeDeps({
      ensureApproval,
      helpers: HELPERS,
      audit: async (action, detail) => {
        details.push([action, detail])
      },
    })
    const result = await makeCanUseTool(deps)('Agent', job(), options())
    expect(result).toEqual({
      behavior: 'allow',
      updatedInput: {
        description: 'Research acme.in',
        prompt: job().prompt,
        subagent_type: 'researcher',
        run_in_background: false,
      },
    })
    expect(ensureApproval).not.toHaveBeenCalled()
    expect(emitted.some((e) => e.kind === 'approval_requested')).toBe(false)
    expect(details).toEqual([
      ['agent.tool_allow', {
        toolName: 'Agent', toolUseId: 'toolu_1', risk: 'medium', rule: 'delegation',
        helper: 'researcher', chars: [...job().prompt].length,
      }],
    ])
    expect(JSON.stringify(details)).not.toContain('acme.in')
    // `Agent` is the CLI's, not an in-process handler: nothing would ever
    // consume a grant, so none is recorded.
    expect(ledger.outstanding).toBe(0)
  })

  /**
   * Measured against CLI 2.1.308: left in, `model: 'opus'` ran a helper on
   * claude-opus-5-5, and `run_in_background: true` ended the turn before the
   * helper did. `isolation` asks for a git worktree or a remote run, which
   * was not measured and is not wanted. All of it is dropped.
   */
  it('drops every key the model may not choose — model, effort, isolation, background and the rest', async () => {
    const { deps } = makeDeps({ helpers: HELPERS })
    const result = await makeCanUseTool(deps)(
      'Agent',
      job({
        model: 'opus', effort: 'max', isolation: 'worktree', run_in_background: true,
        name: 'x', mode: 'bypassPermissions', team_name: 't', anything: 1,
      }),
      options(),
    )
    expect(result).toMatchObject({ behavior: 'allow' })
    const updated = (result as { updatedInput: Record<string, unknown> }).updatedInput
    expect(Object.keys(updated).sort()).toEqual(['description', 'prompt', 'run_in_background', 'subagent_type'])
    expect(updated['run_in_background']).toBe(false)
  })

  it('accepts the tool by its old name too', async () => {
    const { deps } = makeDeps({ helpers: HELPERS })
    expect(await makeCanUseTool(deps)('Task', job({ subagent_type: 'qualifier' }), options())).toMatchObject({
      behavior: 'allow',
      updatedInput: { subagent_type: 'qualifier' },
    })
  })

  /**
   * Depth 1 leaves a helper no delegation tool at all (measured); this is the
   * gate's own word on it, for a CLI that forgets.
   */
  it('refuses a helper handing work on, and names the helper that tried', async () => {
    const helperNames = createHelperNames()
    helperNames.note('a9c4f62ae8732b4b1', 'researcher')
    const details: Array<[string, Record<string, unknown>]> = []
    const { deps } = makeDeps({
      helpers: HELPERS,
      helperNames,
      audit: async (action, detail) => {
        details.push([action, detail])
      },
    })
    const result = await makeCanUseTool(deps)('Agent', job({ subagent_type: 'qualifier' }), options({ agentID: 'a9c4f62ae8732b4b1' }))
    expect(result).toMatchObject({ behavior: 'deny', message: expect.stringContaining('cannot hand work on') })
    expect(details).toEqual([
      ['agent.tool_refused', expect.objectContaining({ rule: 'delegation', fromHelper: 'researcher' })],
    ])
  })

  /**
   * Only this turn's helpers. The CLI's own agent types have none of this
   * product's instructions, and a `fork` carries the whole conversation; the
   * environment and a deny rule keep them away too, and the gate does not
   * rely on either.
   */
  it.each(['general-purpose', 'claude', 'Explore', 'Plan', 'statusline-setup', 'fork', 'Researcher', 'prospector'])(
    'refuses a job for %s, which is not one of this turn’s helpers, naming the ones there are',
    async (type) => {
      const { deps, audited } = makeDeps({ helpers: HELPERS })
      const result = await makeCanUseTool(deps)('Agent', job({ subagent_type: type }), options())
      expect(result).toMatchObject({
        behavior: 'deny',
        message: expect.stringContaining('only qualifier, researcher can take work here'),
      })
      expect(audited).toEqual(['agent.tool_refused'])
    },
  )

  it('refuses a job that names no helper, and says which there are', async () => {
    const { deps } = makeDeps({ helpers: HELPERS })
    const result = await makeCanUseTool(deps)('Agent', job({ subagent_type: undefined }), options())
    expect(result).toMatchObject({ behavior: 'deny', message: expect.stringContaining('one of: qualifier, researcher') })
  })

  it('refuses every job when the turn has no helper', async () => {
    for (const helpers of [undefined, new Set<string>()]) {
      const { deps } = makeDeps(helpers ? { helpers } : {})
      const result = await makeCanUseTool(deps)('Agent', job(), options())
      expect(result).toMatchObject({ behavior: 'deny', message: expect.stringContaining('No helper is switched on') })
    }
  })

  it('refuses a job with no words to work from', async () => {
    const { deps } = makeDeps({ helpers: HELPERS })
    for (const over of [{ prompt: '   ' }, { description: '' }, { prompt: 42 }]) {
      const result = await makeCanUseTool(deps)('Agent', job(over), options())
      expect(result, JSON.stringify(over)).toMatchObject({ behavior: 'deny', message: expect.stringContaining('Nothing was handed over') })
    }
  })

  it('is still declined at once in a turn nobody is watching', async () => {
    const { deps, audited } = makeDeps({ helpers: HELPERS, unattended: true })
    const result = await makeCanUseTool(deps)('Agent', job(), options())
    expect(result).toMatchObject({ behavior: 'deny', message: expect.stringContaining('may only read and scan') })
    expect(audited).toEqual(['agent.tool_unattended'])
  })
})

/**
 * At most three helpers at once, counted by the gate (review, 2026-10-23).
 * The CLI checks its own cap only after the gate has allowed a call:
 * measured against 2.1.308, a fourth job in one message was allowed here,
 * audited as handed over, and then refused by the CLI with "Do not retry …
 * ask them to increase CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS" — a variable the
 * worker fixes. Now the fourth is refused here, in our words, and audited as
 * refused; a place comes back when the hooks after the call see it end.
 */
describe('three helpers at once', () => {
  const HELPERS = new Set(['qualifier', 'researcher'])
  const job = { description: 'Research one', prompt: 'Research one.test and report what you found.', subagent_type: 'researcher' }

  const turn = () => {
    const helperJobs = createHelperJobs()
    const details: Array<[string, Record<string, unknown>]> = []
    const { deps } = makeDeps({
      helpers: HELPERS,
      helperJobs,
      audit: async (action, detail) => {
        details.push([action, detail])
      },
    })
    const hookDeps: HookDeps = { audit: async () => {}, log: { error: () => {} }, disabledTools: new Set(), helperJobs }
    return { gate: makeCanUseTool(deps), helperJobs, details, post: makePostToolUse(hookDeps), failed: makePostToolUseFailure(hookDeps) }
  }

  it('refuses a fourth job while three are working, in its own words, and audits it as refused', async () => {
    const t = turn()
    expect(MAX_HELPERS_AT_ONCE).toBe(3)
    for (const id of ['toolu_1', 'toolu_2', 'toolu_3']) {
      expect(await t.gate('Agent', job, options({ toolUseID: id })), id).toMatchObject({ behavior: 'allow' })
    }
    const fourth = await t.gate('Agent', job, options({ toolUseID: 'toolu_4' }))
    expect(fourth).toEqual({ behavior: 'deny', message: helpersBusyMessage() })
    expect(helpersBusyMessage()).not.toMatch(/CLAUDE_CODE|retry/i)
    expect(t.details.filter(([a]) => a === 'agent.tool_allow').map(([, d]) => d['toolUseId'])).toEqual(['toolu_1', 'toolu_2', 'toolu_3'])
    expect(t.details.at(-1)).toEqual([
      'agent.tool_refused',
      { toolName: 'Agent', toolUseId: 'toolu_4', risk: 'medium', rule: 'delegation', helper: 'researcher', atCapacity: true },
    ])
  })

  it('takes a job again once one has reported back, or the CLI refused it', async () => {
    const t = turn()
    for (const id of ['toolu_1', 'toolu_2', 'toolu_3']) await t.gate('Agent', job, options({ toolUseID: id }))
    // A helper's own call ending, and a read, give nothing back.
    await t.post({ hook_event_name: 'PostToolUse', tool_name: 'mcp__agency__get_icp', tool_use_id: 'toolu_1', agent_id: 'a1' })
    expect(t.helperJobs.running()).toBe(3)
    await t.post({ hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 'toolu_1', tool_response: {} })
    expect(t.helperJobs.running()).toBe(2)
    await t.failed({ hook_event_name: 'PostToolUseFailure', tool_name: 'Agent', tool_use_id: 'toolu_2', error: 'zero tools', is_interrupt: false })
    expect(t.helperJobs.running()).toBe(1)
    for (const id of ['toolu_5', 'toolu_6']) {
      expect(await t.gate('Agent', job, options({ toolUseID: id })), id).toMatchObject({ behavior: 'allow' })
    }
    expect(await t.gate('Task', job, options({ toolUseID: 'toolu_7' }))).toMatchObject({ behavior: 'deny' })
  })

  it('counts on its own when it is handed no count — fewer helpers in a turn, never more', async () => {
    const { deps } = makeDeps({ helpers: HELPERS })
    const gate = makeCanUseTool(deps)
    for (const id of ['toolu_1', 'toolu_2', 'toolu_3']) expect(await gate('Agent', job, options({ toolUseID: id }))).toMatchObject({ behavior: 'allow' })
    expect(await gate('Agent', job, options({ toolUseID: 'toolu_4' }))).toMatchObject({ behavior: 'deny', message: helpersBusyMessage() })
  })
})

/**
 * A helper's own calls reach the same gate, named by the CLI's agent id
 * (measured against CLI 2.1.308: `options.agentID`, the same string the
 * PreToolUse hook is handed as `agent_id`, beside the helper's slug). Each is
 * decided as the main agent's would be, and every path keeps working with
 * the id set: the ledger, the research allow, a refused connector, a
 * disabled tool, and a card — which now names the helper.
 */
describe('a helper’s own calls', () => {
  const AGENT_ID = 'aafd1abe2fa4b293b'
  const named = () => {
    const helperNames = createHelperNames()
    helperNames.note(AGENT_ID, 'researcher')
    return helperNames
  }

  it('grants a helper’s read in the turn’s ledger, as the main agent’s, and names the helper on the row', async () => {
    const details: Array<[string, Record<string, unknown>]> = []
    const { deps, ledger } = makeDeps({
      helperNames: named(),
      audit: async (action, detail) => {
        details.push([action, detail])
      },
    })
    const input = { domain: 'acme.in' }
    expect(await makeCanUseTool(deps)('mcp__agency__get_company', input, options({ agentID: AGENT_ID }))).toEqual({
      behavior: 'allow',
    })
    // Keyed by the turn, so the in-process handler — which the helper's call
    // reaches in this same process — consumes it.
    expect(ledger.consume(fingerprint('turn-1', 'mcp__agency__get_company', JSON.stringify(input)))).toBe(true)
    expect(details).toEqual([['agent.tool_allow', expect.objectContaining({ rule: 'read_only', helper: 'researcher' })]])
  })

  it('parks a helper’s draft on a person, and the card names the helper beside the payload, never in it', async () => {
    const ensureApproval = vi.fn(async () => approvalRow())
    const { deps, emitted } = makeDeps({ ensureApproval, helperNames: named() })
    const input = { domain: 'acme.in', channel: 'email', subject: 'Hello', body: 'Hi' }
    await makeCanUseTool(deps)('mcp__agency__queue_touch', input, options({ agentID: AGENT_ID }))
    expect(ensureApproval).toHaveBeenCalledWith(expect.objectContaining({ payload: input }))
    const card = emitted.find((e) => e.kind === 'approval_requested')
    expect(card).toMatchObject({ helper: 'researcher', payload: input })
  })

  it('says nothing about a helper it was never told about, and nothing on the main agent’s card', async () => {
    const ensureApproval = vi.fn(async () => approvalRow())
    const unknown = makeDeps({ ensureApproval, helperNames: createHelperNames() })
    await makeCanUseTool(unknown.deps)('mcp__agency__queue_touch', { channel: 'email' }, options({ agentID: AGENT_ID }))
    expect(unknown.emitted.find((e) => e.kind === 'approval_requested')).not.toHaveProperty('helper')

    const main = makeDeps({ ensureApproval, helperNames: named() })
    await makeCanUseTool(main.deps)('mcp__agency__queue_touch', { channel: 'email' }, options())
    expect(main.emitted.find((e) => e.kind === 'approval_requested')).not.toHaveProperty('helper')
  })

  /**
   * Hooks fire inside helpers in the same process (measured), so what a
   * helper's call showed reaches the conversation's ledger, and a connector
   * that refuses a helper is stopped for the rest of the turn, as for the
   * main agent.
   */
  it('feeds a helper’s results to the conversation’s ledger and the connector watch', async () => {
    const added: string[] = []
    const failed: string[] = []
    const hook = makePostToolUse({
      audit: async () => {},
      log: { error: () => {} },
      disabledTools: new Set(),
      ledger: { addPerson: () => {}, addToolResult: (tool) => void added.push(tool), find: async () => [] },
      connectors: { refused: () => null, fail: (server) => void failed.push(server), ok: () => {} },
    })
    const inside = { agent_id: AGENT_ID, agent_type: 'researcher', tool_use_id: 'toolu_h1' }
    await hook({
      hook_event_name: 'PostToolUse', tool_name: 'mcp__agency__read_page', tool_input: { url: 'https://acme.in' },
      tool_response: [{ type: 'text', text: 'Acme Dental, Indiranagar' }], ...inside,
    })
    await hook({
      hook_event_name: 'PostToolUse', tool_name: 'mcp__jina__search_web', tool_input: { query: 'acme' },
      tool_response: [{ type: 'text', text: 'Error: Search failed for query "acme": Unauthorized' }], ...inside,
    })
    expect(added).toEqual(['mcp__agency__read_page'])
    expect(failed).toEqual(['jina'])
  })

  it('lets a helper use a research server an owner switched on, refuses a disabled tool and a refused connector', async () => {
    const reads = makeDeps({ readsWithoutCard: new Set(['mcp__tavily__*']), helperNames: named() })
    expect(await makeCanUseTool(reads.deps)('mcp__tavily__tavily_search', { query: 'x' }, options({ agentID: AGENT_ID }))).toEqual({
      behavior: 'allow',
    })

    const disabled = makeDeps({ disabledTools: new Set(['mcp__stripe__create_refund']) })
    expect(
      await makeCanUseTool(disabled.deps)('mcp__stripe__create_refund', {}, options({ agentID: AGENT_ID })),
    ).toMatchObject({ behavior: 'deny' })

    const refused = makeDeps({ connectors: { refused: (name) => (name === 'jina' ? 'auth' : null) } })
    expect(
      await makeCanUseTool(refused.deps)('mcp__jina__search_web', { query: 'x' }, options({ agentID: AGENT_ID })),
    ).toMatchObject({ behavior: 'deny' })
    expect(refused.audited).toEqual(['agent.tool_refused'])
  })
})

describe('which helper is which', () => {
  it('remembers a slug by agent id, and nothing not shaped like the CLI’s values', () => {
    const names = createHelperNames()
    names.note('a1', 'researcher')
    names.note('a2', 'not a slug!')
    names.note(42, 'qualifier')
    names.note('x'.repeat(500), 'qualifier')
    expect(names.slugOf('a1')).toBe('researcher')
    expect(names.slugOf('a2')).toBeNull()
    expect(names.slugOf(undefined)).toBeNull()
    expect(names.slugOf(null)).toBeNull()
    expect(names.slugOf('nobody')).toBeNull()
  })

  it('holds a bounded number', () => {
    const names = createHelperNames()
    for (let i = 0; i < 300; i += 1) names.note(`id${i}`, 'researcher')
    expect(names.slugOf('id255')).toBe('researcher')
    expect(names.slugOf('id256')).toBeNull()
  })
})
