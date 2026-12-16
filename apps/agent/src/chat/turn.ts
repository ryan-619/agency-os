/**
 * One agent turn, start to finish (PROMPT.md §5.1, §5.2, §5.3).
 *
 * The shape of this file is dictated by one requirement: a turn must always
 * END. It can end well, badly, early, or because someone stopped it, but a
 * turn that simply stops producing events leaves a browser showing a spinner
 * that never resolves — and that is indistinguishable from the model thinking.
 * So the loop is wrapped, the finish is in a `finally`, and the session claim
 * is released on every path including a crash.
 *
 * Everything the browser sees passes through `emit`, which stamps the sequence
 * number. Everything worth keeping is written to `chat_messages` as it
 * happens, so a reattaching browser can rebuild the conversation from the
 * database rather than from a buffer the worker may have lost.
 */
import { randomUUID } from 'node:crypto'
import type { McpServerConfig, Options } from '@anthropic-ai/claude-agent-sdk'
import type { ChatEvent, ChatEventBody, TurnEndReason } from '@agency/core'
import { openQuery } from '../runtime/open-query.js'
import { mapSdkMessage, type MapContext } from './map-sdk.js'
import { isLostTranscript, sdkFailureFields } from './sdk-failure.js'

export interface TurnDeps {
  readonly orgId: string
  readonly sessionId: string
  readonly userId: string
  readonly turnId: string
  /** Claim the thread. False when another turn already holds it. */
  readonly claim: () => Promise<boolean>
  readonly release: () => Promise<void>
  /** What this session has cost so far, before this turn. */
  readonly sessionCostSoFar: () => Promise<number>
  readonly sessionBudgetUsd: number
  readonly persist: (event: ChatEvent) => Promise<void>
  readonly setSdkSessionId: (id: string) => Promise<void>
  /**
   * Close out any approval this turn left pending, and say so on the stream.
   *
   * A turn can end while a card is still on screen: Stop, the wall clock, a
   * crash, a budget refusal. The gate stops waiting, but the ROW stayed
   * pending — so the request kept sitting in /approvals looking live, and
   * whoever eventually clicked Approve was approving into a turn that no
   * longer existed. Returns how many it closed.
   */
  readonly cancelPendingApprovals: () => Promise<readonly { id: string; toolName: string }[]>
  readonly usd: (n: number) => string
  readonly now: () => Date
  readonly log: {
    info: (msg: string, fields?: Record<string, unknown>) => void
    warn: (msg: string, fields?: Record<string, unknown>) => void
    error: (msg: string, fields?: Record<string, unknown>) => void
  }
}

export interface TurnRequest {
  readonly text: string
  readonly options: Options
  /**
   * The connectors, handed to the CLI over its control channel before the
   * prompt (`openQuery`) rather than in `options.mcpServers`, which the SDK
   * writes onto the CLI's argv with their credentials. Absent or empty when
   * there is nothing to hand over.
   */
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>
  readonly abort: AbortController
  /** Wall clock for the whole turn. Must exceed the approval TTL. */
  readonly timeoutMs: number
}

export interface RunningTurn {
  readonly turnId: string
  /** Every event, in order. Ends after `turn_finished`. */
  events(): AsyncGenerator<ChatEvent, void>
  /** Stop the turn. The generator still finishes cleanly. */
  interrupt(): void
  /**
   * Push an event from outside the SDK loop.
   *
   * The approval gate produces cards while the turn is mid-flight, and it is
   * built BEFORE the turn exists — it closes over the turn id, which is what
   * the approval rows are keyed on. So the gate is handed a deferred emitter
   * that forwards here once there is a turn to forward to, and the card
   * appears in the stream exactly where the pause happened.
   */
  emit(body: ChatEventBody): void
}

/**
 * An emitter that can be handed out before its destination exists.
 *
 * Buffers until bound, then forwards. Nothing is lost in the window between
 * building the gate and starting the turn, which is where a synchronous gate
 * failure would otherwise vanish.
 */
export interface DeferredEmitter {
  emit(body: ChatEventBody): void
  bind(sink: (body: ChatEventBody) => void): void
}

export function createDeferredEmitter(): DeferredEmitter {
  const buffered: ChatEventBody[] = []
  let sink: ((body: ChatEventBody) => void) | null = null
  return {
    emit(body) {
      if (sink) sink(body)
      else buffered.push(body)
    },
    bind(next) {
      sink = next
      while (buffered.length > 0) next(buffered.shift()!)
    },
  }
}

/**
 * A queue one producer writes and one consumer reads.
 *
 * The SDK loop and the HTTP response run at different speeds: the model can
 * produce a hundred deltas while a browser is mid-reconnect. Buffering here
 * rather than awaiting the consumer means a slow or vanished reader cannot
 * stall the turn — the turn is doing real work with real money attached and
 * has to finish whether anyone is watching or not.
 */
class EventQueue {
  private readonly buffer: ChatEvent[] = []
  private waiting: (() => void) | null = null
  private closed = false

  push(event: ChatEvent): void {
    if (this.closed) return
    this.buffer.push(event)
    this.waiting?.()
    this.waiting = null
  }

  close(): void {
    this.closed = true
    this.waiting?.()
    this.waiting = null
  }

  async *drain(): AsyncGenerator<ChatEvent, void> {
    for (;;) {
      while (this.buffer.length > 0) {
        yield this.buffer.shift()!
      }
      if (this.closed) return
      await new Promise<void>((resolve) => {
        this.waiting = resolve
      })
    }
  }
}

export function startTurn(deps: TurnDeps, req: TurnRequest): RunningTurn {
  const queue = new EventQueue()
  let seq = 0
  let costSeenUsd = 0
  let sessionCostBefore = 0

  const stamp = (body: ChatEventBody): ChatEvent =>
    ({
      ...body,
      seq: (seq += 1),
      sessionId: deps.sessionId,
      turnId: deps.turnId,
      at: deps.now().toISOString(),
    }) as ChatEvent

  const emit = (body: ChatEventBody): ChatEvent => {
    const event = stamp(body)
    queue.push(event)
    // Persisting is best-effort and must never stop the turn: a failed insert
    // costs the reattach path a frame, a thrown one costs the whole answer.
    void deps.persist(event).catch((err: unknown) => {
      deps.log.warn('could not persist a chat event', {
        kind: event.kind,
        error: err instanceof Error ? err.name : 'UnknownError',
      })
    })
    return event
  }

  const mapCtx: MapContext = {
    get costSeenUsd() {
      return costSeenUsd
    },
    usd: deps.usd,
    sessionCostUsd: (turnUsd) => deps.usd(sessionCostBefore + turnUsd),
    // This turn's jobs for helpers, so their frames and results are named.
    helperCalls: new Map(),
  }

  /**
   * The tool calls shown this turn that no result has answered yet, so the
   * turn can close them when it ends (2026-10-23). Stop or the wall clock
   * kills the CLI with its helpers (measured against 2.1.308: no request
   * after the abort), and nothing then answers the `Agent` call or a
   * helper's call in flight: the card said "working…" under a finished turn,
   * and again after a reload, from the stored rows. A call left open only
   * by a worker that died stays open, as it was when it died.
   */
  const unanswered = new Set<string>()
  const closeUnanswered = (): void => {
    for (const toolUseId of unanswered) {
      const job = mapCtx.helperCalls?.get(toolUseId)
      emit({
        kind: 'tool_result',
        toolUseId,
        ok: false,
        summary: job
          ? `The turn ended before ${job.helper ? `the ${job.helper}` : 'the helper'} reported back.`
          : 'No answer came back before the turn ended.',
        detail: null,
        detailTruncated: false,
        durationMs: 0,
      })
    }
    unanswered.clear()
  }

  const run = async (): Promise<void> => {
    let reason: TurnEndReason = 'error'
    let sdkSessionId: string | null = null
    let claimed = false
    // Whether the turn has already told the user WHY it is failing. The SDK
    // reports a refusal on the assistant message — "the account has no credit"
    // — and then the iteration throws. Emitting a second, generic "stopped
    // unexpectedly, try again" on top of that reads as two separate problems
    // and the advice contradicts the first message.
    let explained = false
    // WHY the abort fired, because the AbortController cannot say. A turn
    // killed by its own wall clock aborts exactly as a person pressing Stop
    // does, so both used to end as `interrupted` and the browser rendered
    // "Stopped." — telling someone they cancelled an answer they were waiting
    // for. `turn_timeout` exists in the wire protocol and the reducer has
    // always had words for it; nothing ever emitted it.
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      deps.log.warn('turn timed out', { turnId: deps.turnId, timeoutMs: req.timeoutMs })
      req.abort.abort()
    }, req.timeoutMs)

    try {
      // Claim the thread. Two browser tabs starting a turn on one conversation
      // would interleave two exchanges into a single SDK transcript.
      claimed = await deps.claim()
      if (!claimed) {
        emit({
          kind: 'error',
          code: 'internal',
          retryable: true,
          message: 'Another turn is already running in this conversation. Wait for it to finish.',
        })
        reason = 'error'
        return
      }

      // §5.4 bounds one turn with maxTurns and maxBudgetUsd, and nothing
      // bounds a person who keeps typing. One query, one refusal.
      sessionCostBefore = await deps.sessionCostSoFar()
      if (sessionCostBefore >= deps.sessionBudgetUsd) {
        emit({
          kind: 'error',
          code: 'session_budget_exceeded',
          retryable: false,
          message:
            `This conversation has reached its spending limit of $${deps.sessionBudgetUsd.toFixed(2)}. ` +
            'Start a new one to continue.',
        })
        reason = 'session_budget'
        return
      }

      emit({ kind: 'turn_started', userMessageId: randomUUID() })

      // A thread resumes the CLI's own transcript of it (§5.3). When that
      // transcript is gone — on 2026-12-16 the Mac's copies had been deleted
      // with the CLI binary itself — the CLI answers "No conversation found
      // with session ID" before any model request, and every later message in
      // the thread failed the same way. So a resume the CLI cannot find is
      // asked again ONCE as a fresh conversation, only when nothing has been
      // shown yet; the new session id is stored as the thread's handle.
      let options = req.options
      let freshAfterLostTranscript = false
      for (;;) {
        let shown = false
        // Each attempt gets its own controller, which Stop and the wall clock
        // (req.abort) abort. The SDK aborts the controller it was handed when
        // it closes its transport, so handing it req.abort's own spent the
        // turn's: a retry after a lost transcript started already aborted and
        // ended as "Stopped" (2026-12-16), and Stop did nothing afterwards.
        const attempt = new AbortController()
        const relay = (): void => attempt.abort()
        if (req.abort.signal.aborted) attempt.abort()
        else req.abort.signal.addEventListener('abort', relay, { once: true })
        options = { ...options, abortController: attempt }
        try {
          const messages = openQuery({ prompt: req.text, options, mcpServers: req.mcpServers, log: deps.log })
          for await (const message of messages) {
            for (const body of mapSdkMessage(message, mapCtx)) {
              if (body.kind !== 'cost' && body.kind !== 'turn_finished') shown = true
              if (body.kind === 'error') explained = true
              if (body.kind === 'turn_finished') {
                // Held back: the finish is emitted once, in the finally, so every
                // exit path produces exactly one and the browser has a single
                // thing to wait for.
                reason = body.reason
                sdkSessionId = body.sdkSessionId
                continue
              }
              if (body.kind === 'cost') {
                costSeenUsd += Number.parseFloat(body.turnCostUsd)
              }
              if (body.kind === 'tool_call' && body.toolUseId) unanswered.add(body.toolUseId)
              if (body.kind === 'tool_result') unanswered.delete(body.toolUseId)
              emit(body)
            }
          }
          break
        } catch (err) {
          if (
            !freshAfterLostTranscript && options.resume !== undefined && !shown &&
            !req.abort.signal.aborted && isLostTranscript(err)
          ) {
            freshAfterLostTranscript = true
            deps.log.warn('this thread’s saved conversation is gone; starting it afresh', { turnId: deps.turnId })
            const { resume: _lost, ...rest } = options
            options = rest
            continue
          }
          throw err
        } finally {
          req.abort.signal.removeEventListener('abort', relay)
        }
      }
    } catch (err) {
      if (req.abort.signal.aborted) {
        reason = timedOut ? 'turn_timeout' : 'interrupted'
      } else {
        reason = 'error'
        deps.log.error('turn failed', {
          turnId: deps.turnId,
          ...sdkFailureFields(err),
          alreadyExplained: explained,
        })
        if (!explained) {
          emit({
            kind: 'error',
            code: 'sdk_error',
            retryable: true,
            message: 'The agent stopped unexpectedly. Nothing further was done. Try again.',
          })
        }
      }
    } finally {
      clearTimeout(timer)
      if (sdkSessionId) {
        // §5.3: the handle the next turn resumes from.
        await deps.setSdkSessionId(sdkSessionId).catch((err: unknown) => {
          deps.log.warn('could not record the sdk session id', {
            error: err instanceof Error ? err.name : 'UnknownError',
          })
        })
      }
      // Before the claim and before the finish: a person watching this turn
      // should see the card resolve rather than watch it sit there under a
      // chat that has stopped. Never allowed to throw — a failure here must
      // not cost the turn its `turn_finished`, which is the event the browser
      // stops spinning on.
      try {
        for (const orphan of await deps.cancelPendingApprovals()) {
          emit({
            kind: 'approval_resolved',
            approvalId: orphan.id,
            toolUseId: '',
            status: 'expired',
            decidedByEmail: null,
            reason: 'The turn ended before anyone decided, so nothing was done.',
          })
          deps.log.info('cancelled an approval the turn left pending', {
            turnId: deps.turnId, approvalId: orphan.id, toolName: orphan.toolName, reason,
          })
        }
      } catch (err) {
        deps.log.error('could not cancel the approvals this turn left pending', {
          turnId: deps.turnId,
          error: err instanceof Error ? err.name : 'UnknownError',
        })
      }
      // Every call still shown as working is answered: the turn is over, and
      // nothing else will. Never allowed to throw, like the cancel above.
      try {
        closeUnanswered()
      } catch (err) {
        deps.log.error('could not close the calls this turn left unanswered', {
          turnId: deps.turnId,
          error: err instanceof Error ? err.name : 'UnknownError',
        })
      }
      if (claimed) await releaseClaim(deps)
      // Exactly one, on every path — including a crash, a timeout and an
      // interrupt. This is the event the browser stops spinning on.
      emit({ kind: 'turn_finished', reason, sdkSessionId })
      queue.close()
    }
  }

  void run()

  return {
    turnId: deps.turnId,
    events: () => queue.drain(),
    interrupt: () => req.abort.abort(),
    emit: (body) => {
      emit(body)
    },
  }
}

/**
 * Give the conversation back, and try more than once.
 *
 * A single attempt that failed left `running_turn_id` set for good: every
 * later message on that thread was refused as "already running", under a panel
 * showing a finished turn, and nothing cleared it short of restarting the
 * worker — the reconciler only looks at rows that predate ITS OWN boot. So a
 * two-second database blip wedged a conversation permanently.
 *
 * Three attempts over about a second and a half, then give up loudly. It
 * cannot throw, and it cannot be allowed to delay `turn_finished` for long: a
 * spinner that never resolves is worse than a thread that needs a restart.
 */
async function releaseClaim(deps: TurnDeps): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await deps.release()
      return
    } catch (err) {
      const last = attempt === 3
      const fields = {
        turnId: deps.turnId,
        attempt,
        error: err instanceof Error ? err.name : 'UnknownError',
      }
      if (last) {
        deps.log.error('could not release the session claim', {
          ...fields,
          consequence:
            'This conversation will refuse new messages until the worker restarts, which clears it.',
        })
      } else {
        deps.log.warn('could not release the session claim; retrying', fields)
        await new Promise<void>((r) => setTimeout(r, 500 * attempt))
      }
    }
  }
}
