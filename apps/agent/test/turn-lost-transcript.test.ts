/**
 * A thread whose CLI transcript is gone (2026-12-16: deleted from the Mac
 * with the CLI binary) is asked again once as a fresh conversation, and the
 * worker's log carries why a turn failed without carrying a credential.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import type { ChatEvent } from '@agency/core'
import { isLostTranscript, maskDiagnostic, sdkFailureFields } from '../src/chat/sdk-failure.js'

const collect = async (events: AsyncGenerator<ChatEvent, void>) => {
  const out: ChatEvent[] = []
  for await (const e of events) out.push(e)
  return out
}

const deps = (over: Record<string, unknown> = {}) => ({
  orgId: 'org-1', sessionId: 'session-1', userId: 'user-1', turnId: 'turn-1',
  claim: async () => true, release: async () => {}, sessionCostSoFar: async () => 0, sessionBudgetUsd: 20,
  persist: async () => {}, setSdkSessionId: async () => {}, cancelPendingApprovals: async () => [],
  usd: (n: number) => n.toFixed(6), now: () => new Date('2026-12-16T00:00:00.000Z'),
  log: { info: () => {}, warn: () => {}, error: () => {} },
  ...over,
})

const lost = () =>
  Object.assign(new Error('Claude Code returned an error result: No conversation found with session ID: 0d1-abc'), {
    errorClass: 'error_result', telemetryMessage: 'Claude Code returned an error result',
  })

const result = {
  type: 'result', subtype: 'success', is_error: false, session_id: 'new-session', uuid: 'u',
  total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1, duration_ms: 1,
  duration_api_ms: 1, result: 'hi', permission_denials: [],
}

afterEach(() => vi.resetModules())

describe('a thread whose saved conversation is gone', () => {
  it('is asked again once without resume, and the new session id is kept', async () => {
    const calls: Array<Record<string, unknown>> = []
    vi.resetModules()
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      query: ({ options }: { options: Record<string, unknown> }) => {
        calls.push(options)
        const first = calls.length === 1
        return (async function* () {
          if (first) throw lost()
          yield result
        })()
      },
    }))
    const { startTurn } = await import('../src/chat/turn.js')
    const setSdkSessionId = vi.fn(async () => {})
    const warn = vi.fn()
    const turn = startTurn(deps({ setSdkSessionId, log: { info: () => {}, warn, error: () => {} } }) as never, {
      text: 'hello', options: { resume: 'old-session', model: 'm' } as never, abort: new AbortController(), timeoutMs: 5000,
    })
    const events = await collect(turn.events())
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ resume: 'old-session' })
    expect(calls[1]).not.toHaveProperty('resume')
    expect(calls[1]).toMatchObject({ model: 'm' })
    expect(events.some((e) => e.kind === 'error')).toBe(false)
    expect(setSdkSessionId).toHaveBeenCalledWith('new-session')
    expect(warn).toHaveBeenCalledWith('this thread’s saved conversation is gone; starting it afresh', expect.anything())
  })

  it('survives the SDK aborting the controller it was handed, and Stop still reaches the retry', async () => {
    const seen: AbortController[] = []
    vi.resetModules()
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      query: ({ options }: { options: { abortController: AbortController } }) => {
        seen.push(options.abortController)
        const first = seen.length === 1
        return (async function* () {
          if (first) {
            // What the SDK's transport does on close: abort what it was handed.
            options.abortController.abort()
            throw lost()
          }
          if (options.abortController.signal.aborted) throw new Error('aborted')
          yield result
        })()
      },
    }))
    const { startTurn } = await import('../src/chat/turn.js')
    const abort = new AbortController()
    const events = await collect(startTurn(deps() as never, {
      text: 'hi', options: { resume: 'gone', abortController: abort } as never, abort, timeoutMs: 5000,
    }).events())
    expect(seen).toHaveLength(2)
    expect(seen[0]).not.toBe(abort)
    expect(abort.signal.aborted).toBe(false)
    expect(events.at(-1)).toMatchObject({ kind: 'turn_finished' })
    expect(events.at(-1)).not.toMatchObject({ reason: 'interrupted' })
  })

  it('lets Stop reach the fresh attempt while it runs', async () => {
    let calls = 0
    vi.resetModules()
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      query: ({ options }: { options: { abortController: AbortController } }) => {
        calls += 1
        const first = calls === 1
        return (async function* () {
          if (first) {
            options.abortController.abort()
            throw lost()
          }
          await new Promise<never>((_r, reject) => {
            options.abortController.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        })()
      },
    }))
    const { startTurn } = await import('../src/chat/turn.js')
    const abort = new AbortController()
    const turn = startTurn(deps() as never, {
      text: 'hi', options: { resume: 'gone', abortController: abort } as never, abort, timeoutMs: 5000,
    })
    setTimeout(() => abort.abort(), 50)
    const events = await collect(turn.events())
    expect(calls).toBe(2)
    expect(events.at(-1)).toMatchObject({ kind: 'turn_finished', reason: 'interrupted' })
  })

  it('does not retry a turn that did not resume, nor retry twice', async () => {
    let n = 0
    vi.resetModules()
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      query: () => {
        n += 1
        return (async function* () { throw lost() })()
      },
    }))
    const { startTurn } = await import('../src/chat/turn.js')
    const fresh = await collect(startTurn(deps() as never, {
      text: 'hi', options: {} as never, abort: new AbortController(), timeoutMs: 5000,
    }).events())
    expect(n).toBe(1)
    expect(fresh.at(-1)).toMatchObject({ kind: 'turn_finished', reason: 'error' })
    n = 0
    await collect(startTurn(deps() as never, {
      text: 'hi', options: { resume: 'x' } as never, abort: new AbortController(), timeoutMs: 5000,
    }).events())
    expect(n).toBe(2)
  })
})

describe('what a failed turn logs', () => {
  it('names the class and the CLI’s words, and blanks anything credential-shaped', () => {
    const err = Object.assign(
      new Error('Claude Code returned an error result: 401 Bearer abc.def sk-ant-api03-SECRETVALUE x@y.com https://h.example/?k=v'),
      { errorClass: 'error_result', telemetryMessage: 'Claude Code returned an error result', exitCode: 1 },
    )
    const f = sdkFailureFields(err)
    expect(f).toMatchObject({ error: 'Error', errorClass: 'error_result', exitCode: 1 })
    expect(f.resultText).toContain('401')
    expect(JSON.stringify(f)).not.toMatch(/SECRETVALUE|abc\.def|x@y\.com|h\.example/)
  })

  it('keeps a stderr tail, masked and bounded', () => {
    const f = sdkFailureFields(new Error(`Claude Code process exited with code 1. stderr: ${'x '.repeat(500)}token ${'A'.repeat(40)}`))
    expect(f.stderrTail!.length).toBeLessThanOrEqual(400)
    expect(f.stderrTail).toContain('<token>')
  })

  it('recognises a lost transcript', () => {
    expect(isLostTranscript(lost())).toBe(true)
    expect(isLostTranscript(new Error('other'))).toBe(false)
    expect(maskDiagnostic('Bearer abc')).toBe('<credential>')
  })
})
