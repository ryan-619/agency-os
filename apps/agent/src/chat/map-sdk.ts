/**
 * SDK messages in, wire events out (PROMPT.md §5.2).
 *
 * A pure function, deliberately. There is no API key in this environment and
 * the SDK ships no mock transport, so the only way the translation layer gets
 * tested at all is if it is a function over recorded message shapes rather
 * than something tangled into the loop that produces them. Hand it a message,
 * get events; the turn runner does the I/O.
 *
 * Two shapes here are easy to get wrong and both show up as a visible bug:
 *
 *  - **Deltas and the complete message would double-render.** The SDK streams
 *    `text_delta` events and then delivers the finished `SDKAssistantMessage`
 *    carrying the same text. Emitting text from both paints the answer twice.
 *    Deltas carry the text; the complete message carries only its id and the
 *    tool calls, and the browser uses it to close the block.
 *  - **`total_cost_usd` is CUMULATIVE**, documented as "each result carries
 *    the running total so far, so read the latest result rather than summing
 *    across results". Adding them up across turns multiplies the bill.
 *
 * And a third, since helpers run (2026-10-23): **a frame with
 * `parent_tool_use_id` set is a helper's**, labelled with the id of the
 * `Agent` call that started it. A helper's words are not the agent's answer,
 * so such a frame never closes or writes an answer block; only its tool calls
 * are shown, each naming the helper. The `Agent` call itself is a tool card,
 * "Asked the <helper>: <what for>", which completes when the helper's report
 * comes back as its result — and the main agent's next message says what it
 * found.
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import {
  classifyRisk, correctedCostUsd, isDelegationTool, truncateJson, type ChatEventBody, type TurnEndReason,
} from '@agency/core'

/** Tool input and result bodies are capped; an approval payload never is. */
export const WIRE_BUDGET_BYTES = 8 * 1024

export interface MapContext {
  /** Cumulative cost already seen this session, so the turn cost is a delta. */
  readonly costSeenUsd: number
  /** Formats money as a string, matching the numeric column. */
  readonly usd: (n: number) => string
  /** The running session total, including this turn. */
  readonly sessionCostUsd: (turnUsd: number) => string
  /**
   * This turn's `Agent` calls, by tool_use id (2026-10-23): which helper
   * each named and what for. Filled as the calls arrive and read when a
   * helper's frames, and the call's own result, come back. The turn owns
   * it (one per turn); without it a helper is named from its frame alone.
   */
  readonly helperCalls?: Map<string, HelperCall>
}

/** One `Agent` call: the helper it named, and the short description the model gave it. */
export interface HelperCall {
  readonly helper: string | null
  readonly description: string
}

/** The longest description shown in a card's header; the whole input is a click away. */
const HELPER_DESCRIPTION_MAX = 120

/** "Asked the researcher: Research acme.in" — the card for a job handed to a helper. */
export function helperCallTitle(call: HelperCall): string {
  const what = call.description.replace(/\s+/g, ' ').trim()
  const short = what.length > HELPER_DESCRIPTION_MAX ? `${what.slice(0, HELPER_DESCRIPTION_MAX)}…` : what
  const who = call.helper ? `the ${call.helper}` : 'a helper'
  return short ? `Asked ${who}: ${short}` : `Asked ${who}`
}

/** A friendlier label than `mcp__agency__search_companies` for a card header. */
export function displayNameFor(toolName: string): string {
  const bare = toolName.startsWith('mcp__') ? (toolName.split('__')[2] ?? toolName) : toolName
  return bare.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
}

function endReasonFor(subtype: string): TurnEndReason {
  switch (subtype) {
    case 'success':
      return 'success'
    case 'error_max_turns':
      return 'max_turns'
    case 'error_max_budget_usd':
      return 'max_budget'
    default:
      return 'error'
  }
}

/**
 * What the API said when it refused, translated into something a person can
 * act on.
 *
 * The SDK reports these on the assistant message as `error`, and the model's
 * "text" in that case is the raw API string — "Credit balance is too low",
 * say. Rendering that as if the AGENT said it is misleading twice over: it
 * reads as the agent's answer, and it arrives with no indication of who has to
 * do what about it. Found by running a turn against an account with no credit.
 */
const API_REFUSALS: Readonly<
  Record<string, { readonly code: 'chat_account' | 'chat_busy' | 'sdk_error'; readonly retryable: boolean; readonly message: string }>
> = {
  billing_error: {
    code: 'chat_account', retryable: false,
    message: 'The Anthropic account has no credit left, so the agent cannot run. Add credit and try again.',
  },
  authentication_failed: {
    code: 'chat_account', retryable: false,
    message: 'Anthropic rejected the API key. Check ANTHROPIC_API_KEY on the agent worker.',
  },
  cloud_credential_error: {
    code: 'chat_account', retryable: false,
    message: 'The agent could not authenticate with its cloud provider. Check the worker credentials.',
  },
  account_on_hold: {
    code: 'chat_account', retryable: false,
    message: 'The Anthropic account is on hold. Someone with access to the account has to resolve it.',
  },
  verification_required: {
    code: 'chat_account', retryable: false,
    message: 'The Anthropic account needs verification before it can be used.',
  },
  oauth_org_not_allowed: {
    code: 'chat_account', retryable: false,
    message: 'This Anthropic organisation is not permitted to use the API.',
  },
  model_not_found: {
    code: 'chat_account', retryable: false,
    message: 'The configured model does not exist. Check AGENT_MODEL on the worker.',
  },
  rate_limit: {
    code: 'chat_busy', retryable: true,
    message: 'Anthropic is rate limiting this account. Wait a moment and ask again.',
  },
  overloaded: {
    code: 'chat_busy', retryable: true,
    message: 'Anthropic is overloaded right now. Wait a moment and ask again.',
  },
  server_error: {
    code: 'chat_busy', retryable: true,
    message: 'Anthropic returned a server error. Nothing was done. Try again.',
  },
  max_output_tokens: {
    code: 'sdk_error', retryable: true,
    message: 'The answer was cut off at the model output limit. Ask for something narrower.',
  },
  invalid_request: {
    code: 'sdk_error', retryable: false,
    message: 'The agent sent a request the API rejected. This is a bug; nothing was done.',
  },
}

/**
 * The one `invalid_request` a person can do something about.
 *
 * "Prompt is too long" is the API saying the thread, the system prompt and
 * the tool descriptions no longer fit the model's context together — not a
 * malformed request, so "this is a bug" sent people looking for one. Seen on
 * the live site on 2026-10-07, when a connector with 98 tools was added: the
 * CLI compacted the thread and retried, and the retry was refused too, so a
 * new thread is the first thing to try and the connector's tool list the
 * second. Matched on the API's own words, read and never shown.
 */
const PROMPT_TOO_LONG: ChatEventBody = {
  kind: 'error',
  code: 'sdk_error',
  retryable: false,
  message:
    'This conversation no longer fits what the model can read at once — the thread, its instructions and ' +
    'the tools it carries together. Nothing was done. Start a new thread to carry on. If a new thread ' +
    'fails the same way, a connector is offering too many tools: in Settings → Connectors, turn off the ' +
    'ones nobody uses.',
}

function tooLong(blocks: readonly ContentBlock[]): boolean {
  return blocks.some((b) => b?.type === 'text' && typeof b.text === 'string' && /prompt is too long/i.test(b.text))
}

/**
 * The API refusing the worker's Claude Code CLI as too old for the model.
 *
 * On 2026-10-22 every chat turn failed with "API Error: 400 Claude Code
 * 2.1.269 does not support this model; version 2.1.280 or newer is
 * required" for claude-sonnet-5-5, and the CLI reports it as `error:
 * 'unknown'` (measured against 2.1.308 and a fake API answering the same
 * 400) — which this file read as "Anthropic refused the request (unknown)"
 * and called worth retrying, when nothing but an update can work. Matched on
 * the API's own words; only the version number it names is repeated, and
 * only when it reads as one.
 */
const CLI_TOO_OLD = /does not support this model; version (\d{1,4}\.\d{1,4}\.\d{1,6}) or newer is required/i

function cliTooOld(blocks: readonly ContentBlock[]): ChatEventBody | null {
  for (const b of blocks) {
    if (b?.type !== 'text' || typeof b.text !== 'string') continue
    const match = CLI_TOO_OLD.exec(b.text)
    if (!match) continue
    return {
      kind: 'error',
      code: 'chat_account',
      retryable: false,
      message:
        `The model needs a newer Claude Code than the worker runs (version ${match[1]} or newer). Nothing was ` +
        'done. Update the worker — npm install brings the Agent SDK and the Claude Code it bundles up to date, ' +
        'or update the one CLAUDE_CODE_PATH names — and restart it; or set AGENT_MODEL to a model it supports.',
    }
  }
  return null
}

interface ContentBlock {
  readonly type?: string
  readonly text?: string
  readonly id?: string
  readonly name?: string
  readonly input?: unknown
  readonly tool_use_id?: string
  readonly is_error?: boolean
  readonly content?: unknown
}

/** The first line of a tool result, for the collapsed card. */
function summarise(content: unknown): string {
  if (typeof content === 'string') return content.split('\n')[0]?.slice(0, 200) ?? ''
  if (Array.isArray(content)) {
    for (const block of content as ContentBlock[]) {
      if (typeof block?.text === 'string') return block.text.split('\n')[0]?.slice(0, 200) ?? ''
    }
  }
  return ''
}

/**
 * The CLI's own words when a helper stopped at its step limit
 * (`AgentDefinition.maxTurns`, which the worker sets to the turn's): the job
 * still comes back as a result, not an error, reading "NOTE: this agent
 * stopped at its 3-turn limit before finishing. It was still calling tools
 * and had produced no report." (measured against CLI 2.1.308). Read, never
 * shown.
 */
const STOPPED_AT_LIMIT = /this agent stopped at its \d+-turn limit before finishing/i

/** All the text of a tool result, for reading the CLI's own words in it. */
function allText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return (content as ContentBlock[]).map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n')
}

/** What the card says when a helper's job comes back. */
function handedBackSummary(call: HelperCall, content: unknown): string {
  const who = call.helper ? `The ${call.helper}` : 'The helper'
  return STOPPED_AT_LIMIT.test(allText(content))
    ? `${who} stopped at its step limit before it reported back.`
    : `${who} reported back.`
}

/**
 * Which helper a frame came from: the `Agent` call it hangs off, as this turn
 * remembered it, else the SDK's own label on the frame (`subagent_type`,
 * typed in 0.3.308 and measured on 2.1.308's frames) — a turn that resumed
 * mid-job never saw the call. Null when neither says.
 */
function helperOf(parent: string, msg: SDKMessage, ctx: MapContext): string | null {
  const remembered = ctx.helperCalls?.get(parent)?.helper
  if (remembered) return remembered
  const labelled = (msg as { subagent_type?: unknown }).subagent_type
  return typeof labelled === 'string' && labelled !== '' ? labelled : null
}

/**
 * Translate one SDK message.
 *
 * Returns an array because one message can be several events — an assistant
 * message with two tool calls is one `message_complete` and two `tool_call`s —
 * and an empty array for the many message kinds the chat does not render.
 * Unknown kinds are dropped rather than throwing: the SDK's message union has
 * thirty-odd members and gains more, and a turn must not die because a new
 * status frame appeared.
 */
export function mapSdkMessage(msg: SDKMessage, ctx: MapContext): ChatEventBody[] {
  switch (msg.type) {
    case 'stream_event': {
      const event = msg.event as { type?: string; index?: number; delta?: { type?: string; text?: string } }
      // Only the main thread's text. A subagent's narration would interleave
      // two voices into one answer.
      if (msg.parent_tool_use_id !== null) return []
      if (event?.type !== 'content_block_delta') return []
      if (event.delta?.type !== 'text_delta') return []
      const text = event.delta.text ?? ''
      if (!text) return []
      return [{ kind: 'text_delta', blockIndex: event.index ?? 0, text }]
    }

    case 'assistant': {
      const message = msg.message as unknown as { id?: string; content?: ContentBlock[] }
      const blocks = message?.content ?? []
      const out: ChatEventBody[] = []
      // A helper's frame (2026-10-23): labelled with the `Agent` call that
      // started it. The CLI forwards a foreground helper's tool calls and not
      // its narration (measured against 2.1.308), and nothing a helper says
      // is the agent's answer either way.
      const parent = msg.parent_tool_use_id
      const helper = parent === null ? null : helperOf(parent, msg, ctx)

      // The API refused. Its own words are in `content`, but they are an API
      // diagnostic rather than an answer, so they are NOT rendered as the
      // agent speaking — the reader gets a sentence naming who has to do what.
      const refusal = (msg as { error?: string }).error
      // Inside a helper, nothing: the helper's job comes back to the main
      // agent as a failed `Agent` result, and a refusal that is about the
      // account refuses the main agent's next request too, which says so.
      if (refusal && parent !== null) return []
      if (refusal) {
        if (refusal === 'invalid_request' && tooLong(blocks)) return [PROMPT_TOO_LONG]
        const outdated = cliTooOld(blocks)
        if (outdated) return [outdated]
        const known = API_REFUSALS[refusal]
        return [
          {
            kind: 'error',
            code: known?.code ?? 'sdk_error',
            retryable: known?.retryable ?? true,
            message:
              known?.message ??
              `Anthropic refused the request (${refusal}). Nothing was done.`,
          },
        ]
      }

      // No text here: the deltas above already carried it. This closes the
      // block and gives the browser a stable id for the finished message.
      // Never for a helper's frame: it would close the main agent's block
      // early, and the worker would store the helper's words as the agent's.
      if (parent === null) {
        out.push({
          kind: 'message_complete',
          messageId: message?.id ?? msg.uuid,
          text: blocks
            .filter((b) => b?.type === 'text')
            .map((b) => b.text ?? '')
            .join(''),
        })
      }

      for (const block of blocks) {
        if (block?.type !== 'tool_use') continue
        const toolName = block.name ?? ''
        const rawInput = (block.input ?? {}) as Record<string, unknown>
        const verdict = classifyRisk({ toolName, input: rawInput, agentId: parent })
        const [input, inputTruncated] = truncateJson(block.input ?? {}, WIRE_BUDGET_BYTES)
        let displayName = displayNameFor(toolName)
        // The main agent handing a job over: remembered, so the helper's
        // frames and the job's result can be named, and titled for a person.
        if (parent === null && isDelegationTool(toolName)) {
          const call: HelperCall = {
            helper: typeof rawInput['subagent_type'] === 'string' ? rawInput['subagent_type'] : null,
            description: typeof rawInput['description'] === 'string' ? rawInput['description'] : '',
          }
          if (block.id) ctx.helperCalls?.set(block.id, call)
          displayName = helperCallTitle(call)
        }
        out.push({
          kind: 'tool_call',
          toolUseId: block.id ?? '',
          toolName,
          displayName,
          input,
          inputTruncated,
          risk: verdict.risk,
          riskRule: verdict.rule,
          // Non-null means a helper made this call, which the card shows so
          // a person can tell delegated work from the main thread — by the
          // helper's name, where it is known.
          agentId: parent,
          ...(parent !== null ? { helper } : {}),
        })
      }
      return out
    }

    case 'user': {
      const message = msg.message as unknown as { content?: ContentBlock[] | string }
      const blocks = Array.isArray(message?.content) ? message.content : []
      const out: ChatEventBody[] = []
      for (const block of blocks) {
        if (block?.type !== 'tool_result') continue
        const [detail, detailTruncated] = truncateJson(block.content ?? null, WIRE_BUDGET_BYTES)
        const ok = block.is_error !== true
        // A helper's report, handed back as its `Agent` call's result. Its
        // first line is the CLI's own preamble ("[Subagent hand-back] …"),
        // which says nothing to a person; the report is in the card's detail,
        // and the main agent's next message says what it found.
        const handedBack =
          ok && msg.parent_tool_use_id === null && block.tool_use_id
            ? ctx.helperCalls?.get(block.tool_use_id)
            : undefined
        out.push({
          kind: 'tool_result',
          toolUseId: block.tool_use_id ?? '',
          ok,
          summary: handedBack ? handedBackSummary(handedBack, block.content) : summarise(block.content),
          detail,
          detailTruncated,
          // The SDK does not report per-tool duration on this frame; the turn
          // runner fills it in from its own clock, and 0 means unknown rather
          // than instantaneous.
          durationMs: 0,
        })
      }
      return out
    }

    case 'result': {
      const result = msg as unknown as {
        subtype: string
        session_id: string
        total_cost_usd?: number
        modelUsage?: unknown
        num_turns?: number
        usage?: {
          input_tokens?: number
          output_tokens?: number
          cache_read_input_tokens?: number
          cache_creation_input_tokens?: number
        }
      }
      // A DELTA, not the raw value. Phase 2 runs one query() per turn so the
      // two are usually the same, but the documented shape is cumulative and
      // a resumed session that carried a total forward would bill it twice.
      // And re-priced for a model the CLI does not know, which it charges at
      // its Opus 4.x fallback rate (`correctedCostUsd`,
      // packages/core/src/model-prices.ts). CLI 2.1.308 prices Sonnet 5.5
      // and Opus 5.5 from its own list (`costBasis: 'list'`), so for them it
      // changes nothing; 2.1.269 did not.
      const totalUsd = correctedCostUsd(result.total_cost_usd ?? 0, result.modelUsage)
      const turnUsd = Math.max(0, totalUsd - ctx.costSeenUsd)
      return [
        {
          kind: 'cost',
          turnCostUsd: ctx.usd(turnUsd),
          sessionCostUsd: ctx.sessionCostUsd(turnUsd),
          numTurns: result.num_turns ?? 0,
          /**
           * EVERY input token, not just the uncached ones.
           *
           * `input_tokens` counts only what was not served from cache, and
           * this product caches aggressively — a frozen system prompt and a
           * deterministic tool list, which is the whole point of §prompt
           * caching. So a real turn recorded EIGHT input tokens against 2,485
           * out: not a small number, a wrong one, off by whatever the cache
           * served. `cost_usd` was right all along because the SDK computes
           * it, so nothing was mis-billed — but anyone reading `tokens_in`
           * for per-user attribution or a burn-rate chart would have been
           * reading close to zero. Found while pricing the API for a team.
           */
          tokensIn:
            (result.usage?.input_tokens ?? 0) +
            (result.usage?.cache_read_input_tokens ?? 0) +
            (result.usage?.cache_creation_input_tokens ?? 0),
          tokensOut: result.usage?.output_tokens ?? 0,
        },
        {
          kind: 'turn_finished',
          reason: endReasonFor(result.subtype),
          sdkSessionId: result.session_id ?? null,
        },
      ]
    }

    default:
      // Every other frame kind — status, hook, task, compaction, retry. The
      // union has thirty-odd members and gains more; a turn must not die
      // because a new one appeared.
      return []
  }
}
