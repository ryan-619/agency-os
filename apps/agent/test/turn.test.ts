/**
 * The translation layer and the turn loop.
 *
 * Both are written as functions over data precisely so that they can be tested
 * without a model: there is no API key here and the SDK has no mock transport,
 * so anything tangled into the live loop would be untestable. The mapper takes
 * recorded message shapes; the turn loop takes an injected `query`.
 *
 * The turn's contract matches the gate's: **it always ends.** Well, badly,
 * early, or because someone stopped it — but a turn that simply stops
 * producing events leaves a spinner that never resolves.
 */
import { describe, it, expect, vi } from 'vitest'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ChatEvent } from '@agency/core'
import { displayNameFor, helperCallTitle, mapSdkMessage, type HelperCall, type MapContext } from '../src/chat/map-sdk.js'

const ctx: MapContext = {
  costSeenUsd: 0,
  usd: (n) => n.toFixed(6),
  sessionCostUsd: (n) => n.toFixed(6),
}

const kinds = (msg: SDKMessage, c: MapContext = ctx) => mapSdkMessage(msg, c).map((e) => e.kind)

describe('mapping SDK messages to wire events', () => {
  const delta = (text: string, parent: string | null = null) =>
    ({
      type: 'stream_event',
      parent_tool_use_id: parent,
      uuid: 'u1',
      session_id: 's1',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    }) as unknown as SDKMessage

  it('turns a text delta into a text event', () => {
    const [event] = mapSdkMessage(delta('hello'), ctx)
    expect(event).toMatchObject({ kind: 'text_delta', text: 'hello', blockIndex: 0 })
  })

  /**
   * A subagent narrating its own work would interleave two voices into one
   * answer. Its tool calls still surface; its prose does not.
   */
  it('drops a subagent’s narration', () => {
    expect(kinds(delta('thinking…', 'toolu_parent'))).toEqual([])
  })

  it('ignores stream events that are not text', () => {
    const ping = {
      type: 'stream_event', parent_tool_use_id: null, uuid: 'u', session_id: 's',
      event: { type: 'message_start' },
    } as unknown as SDKMessage
    expect(kinds(ping)).toEqual([])
  })

  const assistant = (blocks: unknown[]) =>
    ({
      type: 'assistant',
      parent_tool_use_id: null,
      uuid: 'u2',
      session_id: 's1',
      message: { id: 'msg_1', content: blocks },
    }) as unknown as SDKMessage

  /**
   * The deltas already carried the text. Emitting it again from the complete
   * message paints the answer twice.
   */
  it('closes the block without re-emitting the text as a delta', () => {
    expect(kinds(assistant([{ type: 'text', text: 'hello' }]))).toEqual(['message_complete'])
  })

  it('surfaces each tool call with the risk the gate will apply', () => {
    const events = mapSdkMessage(
      assistant([
        { type: 'text', text: 'looking' },
        { type: 'tool_use', id: 'toolu_a', name: 'mcp__agency__search_companies', input: { limit: 3 } },
        { type: 'tool_use', id: 'toolu_b', name: 'mcp__agency__queue_touch', input: { channel: 'email' } },
      ]),
      ctx,
    )
    expect(events.map((e) => e.kind)).toEqual(['message_complete', 'tool_call', 'tool_call'])
    expect(events[1]).toMatchObject({ toolUseId: 'toolu_a', risk: 'low', displayName: 'Search companies' })
    expect(events[2]).toMatchObject({ toolUseId: 'toolu_b', risk: 'high' })
  })

  it('marks a call that came from a helper, so the card can say so', () => {
    const fromSub = {
      type: 'assistant', parent_tool_use_id: 'toolu_parent', uuid: 'u', session_id: 's',
      message: { id: 'm', content: [{ type: 'tool_use', id: 't', name: 'mcp__agency__get_icp', input: {} }] },
    } as unknown as SDKMessage
    const call = mapSdkMessage(fromSub, ctx).find((e) => e.kind === 'tool_call')
    expect(call).toMatchObject({ agentId: 'toolu_parent', helper: null })
  })

  /**
   * Helpers (2026-10-23), in the frame shapes CLI 2.1.308 streams them in
   * (measured with a fake API): the main agent's `Agent` call, then the
   * helper's frames labelled `parent_tool_use_id` = that call's id, then the
   * call's own result carrying the helper's report.
   */
  describe('a job handed to a helper', () => {
    const turnCtx = (): MapContext => ({ ...ctx, helperCalls: new Map<string, HelperCall>() })
    const handOver = assistant([
      { type: 'text', text: 'Handing it over.' },
      {
        type: 'tool_use', id: 'toolu_agent_1', name: 'Agent',
        input: { description: 'Research acme.in', prompt: 'Find out who runs acme.in.', subagent_type: 'researcher' },
      },
    ])
    const helperFrame = (blocks: unknown[], extra: Record<string, unknown> = {}) =>
      ({
        type: 'assistant', parent_tool_use_id: 'toolu_agent_1', uuid: 'u3', session_id: 's1',
        message: { id: 'msg_helper', content: blocks }, ...extra,
      }) as unknown as SDKMessage

    it('shows the job as a card named for the helper and what it is for', () => {
      const c = turnCtx()
      const events = mapSdkMessage(handOver, c)
      expect(events.map((e) => e.kind)).toEqual(['message_complete', 'tool_call'])
      expect(events[1]).toMatchObject({
        toolName: 'Agent', displayName: 'Asked the researcher: Research acme.in', risk: 'medium', riskRule: 'delegation',
        agentId: null,
      })
      expect(events[1]).not.toHaveProperty('helper')
      expect(c.helperCalls?.get('toolu_agent_1')).toEqual({ helper: 'researcher', description: 'Research acme.in' })
    })

    /**
     * A helper's words are not the agent's answer. A `message_complete` from
     * its frame closed the main agent's open block early, and the worker
     * stored the helper's words as the agent's own.
     */
    it('never answers in the helper’s words, and names the helper on its calls', () => {
      const c = turnCtx()
      mapSdkMessage(handOver, c)
      const events = mapSdkMessage(
        helperFrame([
          { type: 'text', text: 'Helper narrating.' },
          { type: 'tool_use', id: 'toolu_h1', name: 'mcp__agency__read_page', input: { url: 'https://acme.in' } },
        ]),
        c,
      )
      expect(events.map((e) => e.kind)).toEqual(['tool_call'])
      expect(events[0]).toMatchObject({ toolUseId: 'toolu_h1', agentId: 'toolu_agent_1', helper: 'researcher' })
      expect(JSON.stringify(events)).not.toContain('Helper narrating')
    })

    it('names the helper from its frame’s own label when the turn never saw the call', () => {
      const events = mapSdkMessage(
        helperFrame([{ type: 'tool_use', id: 'toolu_h2', name: 'mcp__agency__get_icp', input: {} }], { subagent_type: 'qualifier' }),
        turnCtx(),
      )
      expect(events[0]).toMatchObject({ agentId: 'toolu_agent_1', helper: 'qualifier' })
    })

    it('says nothing for a helper’s refused request; the main agent hears it as the job’s result', () => {
      expect(mapSdkMessage(helperFrame([{ type: 'text', text: 'Credit balance is too low' }], { error: 'billing_error' }), turnCtx())).toEqual([])
    })

    it('completes the card when the report comes back, without quoting the CLI’s preamble', () => {
      const c = turnCtx()
      mapSdkMessage(handOver, c)
      const report = {
        type: 'user', parent_tool_use_id: null, uuid: 'u4', session_id: 's1',
        message: {
          content: [{
            type: 'tool_result', tool_use_id: 'toolu_agent_1', is_error: false,
            content: [{ type: 'text', text: '[Subagent hand-back] The text below is the final report…\nacme.in is run by…' }],
          }],
        },
      } as unknown as SDKMessage
      const [event] = mapSdkMessage(report, c)
      expect(event).toMatchObject({ kind: 'tool_result', toolUseId: 'toolu_agent_1', ok: true, summary: 'The researcher reported back.' })
      // The report itself stays in the card's detail, a click away.
      expect(JSON.stringify((event as { detail: unknown }).detail)).toContain('acme.in is run by')

      const refused = {
        type: 'user', parent_tool_use_id: null, uuid: 'u5', session_id: 's1',
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_agent_1', is_error: true, content: 'Concurrent subagent limit reached.' }] },
      } as unknown as SDKMessage
      expect(mapSdkMessage(refused, c)[0]).toMatchObject({ ok: false, summary: 'Concurrent subagent limit reached.' })
    })

    /**
     * The worker gives every helper the turn's step limit (2026-10-23). At it
     * the CLI hands the job back as a result, not an error — measured against
     * 2.1.308: "NOTE: this agent stopped at its 3-turn limit before
     * finishing. It was still calling tools and had produced no report." —
     * and "reported back" would have said it finished.
     */
    it('says a helper stopped at its step limit, rather than that it reported back', () => {
      const c = turnCtx()
      mapSdkMessage(handOver, c)
      const stopped = {
        type: 'user', parent_tool_use_id: null, uuid: 'u6', session_id: 's1',
        message: {
          content: [{
            type: 'tool_result', tool_use_id: 'toolu_agent_1', is_error: false,
            content: [{
              type: 'text',
              text: '  NOTE: this agent stopped at its 3-turn limit before finishing. It was still calling tools and had produced no report.\n  \nagentId: a331c35b7232b4643',
            }],
          }],
        },
      } as unknown as SDKMessage
      expect(mapSdkMessage(stopped, c)[0]).toMatchObject({
        ok: true, summary: 'The researcher stopped at its step limit before it reported back.',
      })
    })

    it('titles a job with no helper named, and a long description, plainly', () => {
      expect(helperCallTitle({ helper: null, description: '' })).toBe('Asked a helper')
      expect(helperCallTitle({ helper: 'qualifier', description: `Check\n${'x'.repeat(200)}` })).toMatch(/^Asked the qualifier: Check x{114}…$/)
    })
  })

  it('caps a huge tool input and says it did', () => {
    const big = { blob: 'x'.repeat(20_000) }
    const call = mapSdkMessage(
      assistant([{ type: 'tool_use', id: 't', name: 'mcp__agency__get_icp', input: big }]),
      ctx,
    ).find((e) => e.kind === 'tool_call')
    expect(call).toMatchObject({ inputTruncated: true })
  })

  it('pairs a tool result with the call it answers', () => {
    const result = {
      type: 'user', parent_tool_use_id: null, uuid: 'u', session_id: 's',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_a', is_error: false, content: 'rentman.io 77/100\nmore' },
        ],
      },
    } as unknown as SDKMessage
    const [event] = mapSdkMessage(result, ctx)
    expect(event).toMatchObject({ kind: 'tool_result', toolUseId: 'toolu_a', ok: true })
    expect((event as { summary: string }).summary).toBe('rentman.io 77/100')
  })

  it('marks a failed tool as failed', () => {
    const failed = {
      type: 'user', parent_tool_use_id: null, uuid: 'u', session_id: 's',
      message: { content: [{ type: 'tool_result', tool_use_id: 't', is_error: true, content: 'not_found: no' }] },
    } as unknown as SDKMessage
    expect(mapSdkMessage(failed, ctx)[0]).toMatchObject({ ok: false })
  })

  const result = (over: Record<string, unknown> = {}) =>
    ({
      type: 'result', subtype: 'success', session_id: 'sdk-1',
      total_cost_usd: 0.05, num_turns: 3,
      usage: { input_tokens: 1200, output_tokens: 340 },
      ...over,
    }) as unknown as SDKMessage

  it('reports the cost and finishes', () => {
    const events = mapSdkMessage(result(), ctx)
    expect(events.map((e) => e.kind)).toEqual(['cost', 'turn_finished'])
    expect(events[0]).toMatchObject({ turnCostUsd: '0.050000', numTurns: 3, tokensIn: 1200 })
    expect(events[1]).toMatchObject({ reason: 'success', sdkSessionId: 'sdk-1' })
  })

  /**
   * `input_tokens` counts only what was NOT served from cache, and this
   * product caches aggressively on purpose — a frozen system prompt and a
   * deterministic tool list. So the uncached figure alone is not a small
   * number, it is a wrong one: a real turn against the live database recorded
   * EIGHT input tokens against 2,485 out, because the cache served the rest.
   * `cost_usd` was always right (the SDK computes it), so nothing was
   * mis-billed — but `tokens_in` read near zero for anyone using it to
   * attribute spend per person. Found while pricing the API for a team.
   */
  it('counts cached input tokens, not just the uncached remainder', () => {
    const events = mapSdkMessage(
      result({
        usage: {
          input_tokens: 8,
          output_tokens: 2485,
          cache_read_input_tokens: 31_000,
          cache_creation_input_tokens: 1_400,
        },
      }),
      ctx,
    )
    expect(events[0]).toMatchObject({ tokensIn: 8 + 31_000 + 1_400, tokensOut: 2485 })
    // The shape of the bug, asserted so a regression reads as one.
    expect(events[0]).not.toMatchObject({ tokensIn: 8 })
  })

  it('still works when the SDK reports no cache fields at all', () => {
    const events = mapSdkMessage(result({ usage: { input_tokens: 900, output_tokens: 10 } }), ctx)
    expect(events[0]).toMatchObject({ tokensIn: 900, tokensOut: 10 })
  })

  /**
   * total_cost_usd is documented as cumulative: "each result carries the
   * running total so far". Treating it as a per-turn figure bills a long
   * conversation several times over.
   */
  it('reports the turn cost as a delta, not the running total', () => {
    const events = mapSdkMessage(result({ total_cost_usd: 0.08 }), { ...ctx, costSeenUsd: 0.05 })
    expect(events[0]).toMatchObject({ turnCostUsd: '0.030000' })
  })

  it('never reports a negative cost, whatever the SDK says', () => {
    const events = mapSdkMessage(result({ total_cost_usd: 0 }), { ...ctx, costSeenUsd: 0.05 })
    expect(events[0]).toMatchObject({ turnCostUsd: '0.000000' })
  })

  /**
   * The CLI the SDK bundled until 2026-10-22 (2.1.269) predates Sonnet 5.5
   * and Opus 5.5, and prices a model it does not know at its $5 / $25
   * fallback, saying so as `costBasis: "unknown"` (measured 2026-10-15
   * against a fake API). The worker re-prices such an entry from its tokens,
   * so Settings → Spend and the thread's budget see what the turn cost.
   */
  it('re-prices a model the CLI could not, from its own tokens', () => {
    const modelUsage = {
      'claude-sonnet-5-5': {
        inputTokens: 1_000, outputTokens: 500, cacheReadInputTokens: 30_000, cacheCreationInputTokens: 2_000,
        costUSD: 0.045, costBasis: 'unknown',
      },
    }
    const events = mapSdkMessage(result({ total_cost_usd: 0.045, modelUsage }), ctx)
    // 1,000 × $2 + 500 × $10 + 30,000 × $0.10 + 2,000 × $2.50, per million.
    expect(events[0]).toMatchObject({ turnCostUsd: '0.015000' })
  })

  it('keeps the figure the CLI priced from its own list', () => {
    const modelUsage = {
      'claude-sonnet-5-5': { inputTokens: 1_000, outputTokens: 500, costUSD: 0.045, costBasis: 'list' },
    }
    const events = mapSdkMessage(result({ total_cost_usd: 0.045, modelUsage }), ctx)
    expect(events[0]).toMatchObject({ turnCostUsd: '0.045000' })
  })

  /**
   * The same tokens through CLI 2.1.308, which lists both 5.5 models: its
   * result, as read from a fake API on 2026-10-22, is recorded as it came.
   */
  it('records what CLI 2.1.308 charged for Sonnet 5.5, which it prices itself', () => {
    const modelUsage = {
      'claude-sonnet-5-5': {
        inputTokens: 1_000, outputTokens: 500, cacheReadInputTokens: 30_000, cacheCreationInputTokens: 2_000,
        webSearchRequests: 0, costUSD: 0.015, contextWindow: 1_000_000, maxOutputTokens: 128_000, thinkingTokens: 0,
        canonicalModel: 'claude-sonnet-5-5', provider: 'firstParty', costBasis: 'list',
      },
    }
    const events = mapSdkMessage(result({ total_cost_usd: 0.015, modelUsage }), ctx)
    expect(events[0]).toMatchObject({ turnCostUsd: '0.015000' })
  })

  it.each([
    ['error_max_turns', 'max_turns'],
    ['error_max_budget_usd', 'max_budget'],
    ['error_during_execution', 'error'],
    ['success', 'success'],
  ])('maps the %s result to %s', (subtype, reason) => {
    const events = mapSdkMessage(result({ subtype }), ctx)
    expect(events[1]).toMatchObject({ reason })
  })

  /**
   * The SDK's message union has thirty-odd members and gains more. A turn must
   * not die because a new status frame appeared.
   */
  /**
   * Found by running a real turn: the account had no credit, and the API's own
   * words — "Credit balance is too low" — arrived as the assistant's TEXT.
   * Rendering that as the agent speaking is misleading twice: it reads as an
   * answer, and it says nothing about who has to do what. The generic
   * "try again" that followed was worse, because retrying cannot work.
   */
  /**
   * 2026-10-22: the API refused CLI 2.1.269 for claude-sonnet-5-5 and every
   * chat turn failed. Read from CLI 2.1.308 against a fake API answering the
   * same 400: the frame is `error: 'unknown'` with the API's words as its
   * text, which read as "Anthropic refused the request (unknown)" and as
   * worth retrying. Only an update fixes it, so the person is told that.
   */
  it('says the worker’s Claude Code is too old for the model, and that retrying cannot help', () => {
    const refused = {
      type: 'assistant', parent_tool_use_id: null, uuid: 'u', session_id: 's',
      error: 'unknown',
      message: {
        id: 'm',
        content: [{ type: 'text', text: 'API Error: 400 Claude Code 2.1.269 does not support this model; version 2.1.280 or newer is required' }],
      },
    } as unknown as SDKMessage
    const events = mapSdkMessage(refused, ctx)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'error', code: 'chat_account', retryable: false })
    const message = (events[0] as { message: string }).message
    expect(message).toMatch(/newer Claude Code than the worker runs \(version 2\.1\.280 or newer\)/)
    expect(message).toMatch(/npm install/)
    expect(message).toMatch(/AGENT_MODEL/)
    // The API's own sentence is read, never shown.
    expect(message).not.toMatch(/API Error/)
  })

  it('names no version it cannot read as one', () => {
    const refused = {
      type: 'assistant', parent_tool_use_id: null, uuid: 'u', session_id: 's',
      error: 'unknown',
      message: { id: 'm', content: [{ type: 'text', text: 'does not support this model; version <script> or newer is required' }] },
    } as unknown as SDKMessage
    expect(mapSdkMessage(refused, ctx)[0]).toMatchObject({ code: 'sdk_error', retryable: true })
  })

  it.each([
    ['billing_error', 'chat_account', false, /no credit/i],
    ['authentication_failed', 'chat_account', false, /API key/i],
    ['rate_limit', 'chat_busy', true, /rate limiting/i],
    ['overloaded', 'chat_busy', true, /overloaded/i],
    ['model_not_found', 'chat_account', false, /AGENT_MODEL/],
  ])('turns the %s refusal into something a person can act on', (err, code, retryable, matches) => {
    const refused = {
      type: 'assistant', parent_tool_use_id: null, uuid: 'u', session_id: 's',
      error: err,
      message: { id: 'm', content: [{ type: 'text', text: 'Credit balance is too low' }] },
    } as unknown as SDKMessage
    const events = mapSdkMessage(refused, ctx)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'error', code, retryable })
    expect((events[0] as { message: string }).message).toMatch(matches)
  })

  /**
   * Seen on the live site on 2026-10-07: a connector with 98 tools took every
   * request past the model's context, and the person was told "This is a
   * bug" — of a request that was too big, which a new thread or fewer
   * connector tools fixes.
   */
  it('says what to do when the API answers that the prompt is too long', () => {
    const refused = {
      type: 'assistant', parent_tool_use_id: null, uuid: 'u', session_id: 's',
      error: 'invalid_request',
      message: { id: 'm', content: [{ type: 'text', text: 'Prompt is too long' }] },
    } as unknown as SDKMessage
    const events = mapSdkMessage(refused, ctx)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'error', code: 'sdk_error', retryable: false })
    const message = (events[0] as { message: string }).message
    expect(message).toMatch(/new thread/i)
    expect(message).toMatch(/Settings → Connectors/)
    expect(message).not.toMatch(/bug/i)
    expect(JSON.stringify(events)).not.toContain('Prompt is too long')
  })

  it('still calls any other rejected request a bug', () => {
    const refused = {
      type: 'assistant', parent_tool_use_id: null, uuid: 'u', session_id: 's',
      error: 'invalid_request',
      message: { id: 'm', content: [{ type: 'text', text: 'tools.3.custom.name: String should match pattern' }] },
    } as unknown as SDKMessage
    const [event] = mapSdkMessage(refused, ctx)
    expect((event as { message: string }).message).toMatch(/bug/i)
  })

  it('does not render the API’s diagnostic as if the agent had said it', () => {
    const refused = {
      type: 'assistant', parent_tool_use_id: null, uuid: 'u', session_id: 's',
      error: 'billing_error',
      message: { id: 'm', content: [{ type: 'text', text: 'Credit balance is too low' }] },
    } as unknown as SDKMessage
    const events = mapSdkMessage(refused, ctx)
    expect(events.some((e) => e.kind === 'message_complete')).toBe(false)
    expect(JSON.stringify(events)).not.toContain('Credit balance is too low')
  })

  it('still says something useful for a refusal it has never seen', () => {
    const refused = {
      type: 'assistant', parent_tool_use_id: null, uuid: 'u', session_id: 's',
      error: 'some_new_reason_from_a_later_sdk',
      message: { id: 'm', content: [] },
    } as unknown as SDKMessage
    const [event] = mapSdkMessage(refused, ctx)
    expect(event).toMatchObject({ kind: 'error' })
    expect((event as { message: string }).message).toContain('some_new_reason_from_a_later_sdk')
  })

  it('ignores the many frame kinds the chat does not render', () => {
    for (const type of ['system', 'status', 'hook_started', 'task_started', 'rate_limit', 'auth_status']) {
      expect(kinds({ type } as unknown as SDKMessage), type).toEqual([])
    }
  })
})

describe('displayNameFor', () => {
  it.each([
    ['mcp__agency__search_companies', 'Search companies'],
    ['mcp__apollo__find_people', 'Find people'],
    ['Agent', 'Agent'],
  ])('renders %s as %s', (name, expected) => {
    expect(displayNameFor(name)).toBe(expected)
  })
})

// ---------------------------------------------------------------------------

describe('a turn always ends', () => {
  /**
   * The loop is exercised with an injected `query`, because the real one needs
   * a model. What is being asserted is the SHAPE of the turn — one
   * turn_finished on every path, the claim released, the spinner stopped —
   * which is exactly the part that does not depend on what the model said.
   */
  const collect = async (events: AsyncGenerator<ChatEvent, void>) => {
    const out: ChatEvent[] = []
    for await (const e of events) out.push(e)
    return out
  }

  const baseDeps = (over: Record<string, unknown> = {}) => ({
    orgId: 'org-1',
    sessionId: 'session-1',
    userId: 'user-1',
    turnId: 'turn-1',
    claim: async () => true,
    release: async () => {},
    sessionCostSoFar: async () => 0,
    sessionBudgetUsd: 20,
    persist: async () => {},
    setSdkSessionId: async () => {},
    cancelPendingApprovals: async () => [],
    usd: (n: number) => n.toFixed(6),
    now: () => new Date('2026-09-13T00:00:00.000Z'),
    log: { info: () => {}, warn: () => {}, error: () => {} },
    ...over,
  })

  it('refuses a second concurrent turn on one conversation, and still ends', async () => {
    const { startTurn } = await import('../src/chat/turn.js')
    const turn = startTurn(baseDeps({ claim: async () => false }) as never, {
      text: 'hello',
      options: {} as never,
      abort: new AbortController(),
      timeoutMs: 1000,
    })
    const events = await collect(turn.events())
    expect(events.map((e) => e.kind)).toEqual(['error', 'turn_finished'])
    expect(events.at(-1)).toMatchObject({ reason: 'error' })
  })

  /**
   * maxTurns and maxBudgetUsd bound ONE turn. Nothing bounds a person who
   * keeps typing, so twenty $2 turns in an hour is within every SDK limit.
   */
  it('refuses once the conversation has spent its budget, and says so plainly', async () => {
    const { startTurn } = await import('../src/chat/turn.js')
    const released = vi.fn(async () => {})
    const turn = startTurn(
      baseDeps({ sessionCostSoFar: async () => 25, sessionBudgetUsd: 20, release: released }) as never,
      { text: 'hello', options: {} as never, abort: new AbortController(), timeoutMs: 1000 },
    )
    const events = await collect(turn.events())
    expect(events[0]).toMatchObject({ kind: 'error', code: 'session_budget_exceeded' })
    expect(events.at(-1)).toMatchObject({ kind: 'turn_finished', reason: 'session_budget' })
    // The claim was taken, so it has to be given back even on this path.
    expect(released).toHaveBeenCalled()
  })

  /**
   * A turn can end while an approval card is still on screen: Stop, the wall
   * clock, a crash, a budget refusal. The gate stops waiting — but the ROW
   * stayed `pending`, so the request kept sitting in /approvals looking live,
   * and whoever clicked Approve was approving into a turn that no longer
   * existed. An approval with no action behind it is exactly what §2.4's
   * audit trail must never contain.
   */
  /**
   * A turn killed by its own wall clock aborts exactly as a person pressing
   * Stop does, so both ended as `interrupted` and the browser rendered
   * "Stopped." — telling someone they cancelled an answer they were waiting
   * for. `turn_timeout` has been in the wire protocol and in the reducer's
   * vocabulary since they were written; nothing ever emitted it.
   */
  /**
   * Stands in for the SDK loop: it produces nothing and rejects when the turn
   * is aborted, which is what the real `query()` does. A generator that simply
   * returned would prove nothing — the turn would end as a clean success.
   */
  const runUntilAborted = async (
    abort: AbortController,
    timeoutMs: number,
  ): Promise<ChatEvent[]> => {
    vi.resetModules()
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      query: () =>
        (async function* (): AsyncGenerator<never, void> {
          await new Promise<never>((_resolve, reject) => {
            abort.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        })(),
    }))
    const { startTurn } = await import('../src/chat/turn.js')
    const turn = startTurn(baseDeps() as never, {
      text: 'hello', options: {} as never, abort, timeoutMs,
    })
    if (timeoutMs > 1000) setTimeout(() => turn.interrupt(), 20)
    const events = await collect(turn.events())
    vi.doUnmock('@anthropic-ai/claude-agent-sdk')
    vi.resetModules()
    return events
  }

  it('reports its own wall clock as a timeout, not as a cancellation', async () => {
    const events = await runUntilAborted(new AbortController(), 20)
    expect(events.at(-1)).toMatchObject({ kind: 'turn_finished', reason: 'turn_timeout' })
  })

  it('still reports a person pressing Stop as an interruption', async () => {
    const events = await runUntilAborted(new AbortController(), 60_000)
    expect(events.at(-1)).toMatchObject({ kind: 'turn_finished', reason: 'interrupted' })
  })

  /**
   * Review, 2026-10-23. Stop or the wall clock kills the CLI with its helpers,
   * and nothing then answers the `Agent` call, nor a helper's call in flight:
   * their cards said "working…" under a finished turn, live and again after a
   * reload, from the stored rows. The turn answers each one itself, before
   * `turn_finished` and through `persist`, so the reload reads it too.
   */
  it('answers every call it showed and nothing answered, before it finishes', async () => {
    const abort = new AbortController()
    vi.resetModules()
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      query: () =>
        (async function* (): AsyncGenerator<SDKMessage, void> {
          yield {
            type: 'assistant', parent_tool_use_id: null, uuid: 'a1', session_id: 's1',
            message: {
              id: 'm1',
              content: [
                { type: 'tool_use', id: 'toolu_job', name: 'Agent', input: { description: 'Research one', prompt: 'p', subagent_type: 'researcher' } },
                { type: 'tool_use', id: 'toolu_read', name: 'mcp__agency__get_icp', input: {} },
              ],
            },
          } as unknown as SDKMessage
          yield {
            type: 'user', parent_tool_use_id: null, uuid: 'u1', session_id: 's1',
            message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_read', is_error: false, content: 'ICP' }] },
          } as unknown as SDKMessage
          yield {
            type: 'assistant', parent_tool_use_id: 'toolu_job', uuid: 'a2', session_id: 's1',
            message: { id: 'm2', content: [{ type: 'tool_use', id: 'toolu_helper_read', name: 'mcp__agency__read_page', input: {} }] },
          } as unknown as SDKMessage
          await new Promise<never>((_resolve, reject) => {
            abort.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        })(),
    }))
    const { startTurn } = await import('../src/chat/turn.js')
    const persisted: ChatEvent[] = []
    const turn = startTurn(
      baseDeps({ persist: async (e: ChatEvent) => void persisted.push(e) }) as never,
      { text: 'hello', options: {} as never, abort, timeoutMs: 60_000 },
    )
    setTimeout(() => turn.interrupt(), 20)
    const events = await collect(turn.events())
    vi.doUnmock('@anthropic-ai/claude-agent-sdk')
    vi.resetModules()

    const closing = events.filter((e) => e.kind === 'tool_result' && !e.ok)
    expect(closing.map((e) => [(e as { toolUseId: string }).toolUseId, (e as { summary: string }).summary])).toEqual([
      ['toolu_job', 'The turn ended before the researcher reported back.'],
      ['toolu_helper_read', 'No answer came back before the turn ended.'],
    ])
    // The call that was answered is not answered twice.
    expect(events.filter((e) => e.kind === 'tool_result' && (e as { toolUseId: string }).toolUseId === 'toolu_read')).toHaveLength(1)
    const finished = events.findIndex((e) => e.kind === 'turn_finished')
    for (const e of closing) expect(events.indexOf(e)).toBeLessThan(finished)
    expect(events.at(-1)).toMatchObject({ kind: 'turn_finished', reason: 'interrupted' })
    expect(persisted.filter((e) => e.kind === 'tool_result' && !e.ok)).toHaveLength(2)
  })

  /**
   * A single failed release left `running_turn_id` set for good: every later
   * message on the thread was refused as "already running", under a panel
   * showing a finished turn, and only a worker restart cleared it — the
   * reconciler looks at rows predating its OWN boot. A two-second blip wedged
   * a conversation permanently.
   */
  it('retries a failed release rather than wedging the conversation', async () => {
    const { startTurn } = await import('../src/chat/turn.js')
    let calls = 0
    const release = vi.fn(async () => {
      calls += 1
      if (calls < 3) throw new Error('the database blinked')
    })
    const turn = startTurn(
      baseDeps({ sessionCostSoFar: async () => 25, sessionBudgetUsd: 20, release }) as never,
      { text: 'hello', options: {} as never, abort: new AbortController(), timeoutMs: 5000 },
    )
    const events = await collect(turn.events())
    expect(calls).toBe(3)
    expect(events.at(-1)).toMatchObject({ kind: 'turn_finished' })
  }, 10_000)

  it('gives up after three attempts rather than holding the turn open', async () => {
    const { startTurn } = await import('../src/chat/turn.js')
    const release = vi.fn(async () => {
      throw new Error('the database is gone')
    })
    const errors: string[] = []
    const turn = startTurn(
      baseDeps({
        sessionCostSoFar: async () => 25,
        sessionBudgetUsd: 20,
        release,
        log: { info: () => {}, warn: () => {}, error: (m: string) => errors.push(m) },
      }) as never,
      { text: 'hello', options: {} as never, abort: new AbortController(), timeoutMs: 5000 },
    )
    const events = await collect(turn.events())
    expect(release).toHaveBeenCalledTimes(3)
    expect(errors.some((e) => e.includes('release the session claim'))).toBe(true)
    expect(events.at(-1)).toMatchObject({ kind: 'turn_finished' })
  }, 10_000)

  describe('approvals the turn left pending', () => {
    const orphan = [{ id: 'approval-1', toolName: 'mcp__agency__queue_touch' }]

    it('closes them out on a budget refusal, and says so on the stream', async () => {
      const { startTurn } = await import('../src/chat/turn.js')
      const cancel = vi.fn(async () => orphan)
      const turn = startTurn(
        baseDeps({
          sessionCostSoFar: async () => 25,
          sessionBudgetUsd: 20,
          cancelPendingApprovals: cancel,
        }) as never,
        { text: 'hello', options: {} as never, abort: new AbortController(), timeoutMs: 1000 },
      )
      const events = await collect(turn.events())
      expect(cancel).toHaveBeenCalled()
      const resolved = events.find((e) => e.kind === 'approval_resolved')
      expect(resolved).toMatchObject({ approvalId: 'approval-1', status: 'expired' })
      // Before the finish, so the card resolves rather than sitting under a
      // chat that has already stopped.
      expect(events.findIndex((e) => e.kind === 'approval_resolved')).toBeLessThan(
        events.findIndex((e) => e.kind === 'turn_finished'),
      )
    })

    it('closes them out when the turn throws', async () => {
      vi.resetModules()
      vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
        query: () => {
          throw new Error('the model exploded')
        },
      }))
      const { startTurn } = await import('../src/chat/turn.js')
      const cancel = vi.fn(async () => orphan)
      const turn = startTurn(baseDeps({ cancelPendingApprovals: cancel }) as never, {
        text: 'hello', options: {} as never, abort: new AbortController(), timeoutMs: 1000,
      })
      await collect(turn.events())
      expect(cancel).toHaveBeenCalled()
      vi.doUnmock('@anthropic-ai/claude-agent-sdk')
      vi.resetModules()
    })

    /**
     * `turn_finished` is the event the browser stops spinning on. A database
     * blip while cancelling must not cost the turn its ending — that trades a
     * stale approval card for a spinner that never resolves.
     */
    it('still ends the turn when the cancellation itself fails', async () => {
      const { startTurn } = await import('../src/chat/turn.js')
      const turn = startTurn(
        baseDeps({
          sessionCostSoFar: async () => 25,
          sessionBudgetUsd: 20,
          cancelPendingApprovals: async () => {
            throw new Error('the database went away')
          },
        }) as never,
        { text: 'hello', options: {} as never, abort: new AbortController(), timeoutMs: 1000 },
      )
      const events = await collect(turn.events())
      expect(events.at(-1)).toMatchObject({ kind: 'turn_finished' })
    })

    it('emits nothing when there were none, which is the usual case', async () => {
      const { startTurn } = await import('../src/chat/turn.js')
      const turn = startTurn(
        baseDeps({ sessionCostSoFar: async () => 25, sessionBudgetUsd: 20 }) as never,
        { text: 'hello', options: {} as never, abort: new AbortController(), timeoutMs: 1000 },
      )
      const events = await collect(turn.events())
      expect(events.some((e) => e.kind === 'approval_resolved')).toBe(false)
    })
  })

  it('releases the conversation claim even when the turn throws', async () => {
    vi.resetModules()
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      query: () => {
        throw new Error('the model exploded')
      },
    }))
    const { startTurn } = await import('../src/chat/turn.js')
    const released = vi.fn(async () => {})
    const turn = startTurn(baseDeps({ release: released }) as never, {
      text: 'hello',
      options: {} as never,
      abort: new AbortController(),
      timeoutMs: 1000,
    })
    const events = await collect(turn.events())
    expect(released).toHaveBeenCalled()
    expect(events.at(-1)).toMatchObject({ kind: 'turn_finished', reason: 'error' })
    expect(events.some((e) => e.kind === 'error')).toBe(true)
    vi.doUnmock('@anthropic-ai/claude-agent-sdk')
    vi.resetModules()
  })

  it('emits exactly one turn_finished, whatever happened', async () => {
    vi.resetModules()
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      // eslint-disable-next-line require-yield
      query: async function* () {
        yield {
          type: 'result', subtype: 'success', session_id: 'sdk-9',
          total_cost_usd: 0.01, num_turns: 1, usage: {},
        } as unknown as SDKMessage
      },
    }))
    const { startTurn } = await import('../src/chat/turn.js')
    const turn = startTurn(baseDeps() as never, {
      text: 'hello',
      options: {} as never,
      abort: new AbortController(),
      timeoutMs: 1000,
    })
    const events = await collect(turn.events())
    expect(events.filter((e) => e.kind === 'turn_finished')).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ reason: 'success', sdkSessionId: 'sdk-9' })
    vi.doUnmock('@anthropic-ai/claude-agent-sdk')
    vi.resetModules()
  })

  it('numbers events monotonically, so a reconnect can say where it got to', async () => {
    const { startTurn } = await import('../src/chat/turn.js')
    const turn = startTurn(baseDeps({ claim: async () => false }) as never, {
      text: 'hello',
      options: {} as never,
      abort: new AbortController(),
      timeoutMs: 1000,
    })
    const events = await collect(turn.events())
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1))
  })

  /**
   * A browser that vanished mid-turn must not stall work that costs money and
   * is already running. Persisting is best-effort for the same reason.
   */
  it('finishes even when every persist fails', async () => {
    const { startTurn } = await import('../src/chat/turn.js')
    const turn = startTurn(
      baseDeps({
        claim: async () => false,
        persist: async () => {
          throw new Error('database gone')
        },
      }) as never,
      { text: 'hello', options: {} as never, abort: new AbortController(), timeoutMs: 1000 },
    )
    const events = await collect(turn.events())
    expect(events.at(-1)).toMatchObject({ kind: 'turn_finished' })
  })
})
