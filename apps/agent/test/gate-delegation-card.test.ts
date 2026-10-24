/**
 * Handing a helper a job, if the operator ever puts its card back
 * (review, 2026-10-23).
 *
 * Delegation runs at once because `runsWithoutApproval` says so for rule
 * `delegation` (operator decision, 2026-10-23) — and only because it does.
 * The gate checked the call in a branch of its own and allowed it there,
 * before the general question was asked, so the predicate's answer changed
 * nothing: a maintainer reversing the decision where CLAUDE.md and risk.ts
 * say the line is drawn would have left delegation running with no card,
 * and every test green. Here the predicate is made to say no, and the job
 * waits on a card — over the job as the gate would hand it on, never what
 * the model sent.
 */
import { describe, expect, it, vi } from 'vitest'
import type { ChatEventBody, RiskVerdict } from '@agency/core'
import type { ApprovalRow } from '@agency/db'
import type { Decision } from '../src/gate/waiter.js'

vi.mock('@agency/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agency/core')>()
  return {
    ...actual,
    // Delegation keeps its card; everything else is answered as shipped.
    runsWithoutApproval: (v: RiskVerdict) => (v.rule === 'delegation' ? false : actual.runsWithoutApproval(v)),
  }
})

const { makeCanUseTool } = await import('../src/gate/can-use-tool.js')
const { createHelperJobs } = await import('../src/gate/helpers.js')
const { createLedger } = await import('../src/gate/ledger.js')

const MINUTE = 60_000

function approvalRow(over: Partial<ApprovalRow> = {}): ApprovalRow {
  return {
    id: 'approval-1', orgId: 'org-1', requestedBy: 'agent', toolName: 'Agent', payload: {}, risk: 'medium',
    status: 'pending', decidedBy: null, decidedAt: null, decidedReason: null,
    expiresAt: new Date(Date.now() + 30 * MINUTE), chatSessionId: 'session-1', turnId: 'turn-1',
    toolUseId: 'toolu_1', payloadSha256: 'abc', createdAt: new Date(), updatedAt: null,
    ...over,
  } as ApprovalRow
}

const options = (over: Record<string, unknown> = {}) =>
  ({ signal: new AbortController().signal, toolUseID: 'toolu_1', requestId: 'req_1', ...over }) as never

const asked = {
  description: 'Research acme.in',
  prompt: 'Find out who runs acme.in and what it sells.',
  subagent_type: 'researcher',
  model: 'opus',
  isolation: 'worktree',
  run_in_background: true,
}
const handedOn = {
  description: 'Research acme.in',
  prompt: 'Find out who runs acme.in and what it sells.',
  subagent_type: 'researcher',
  run_in_background: false,
}

function gate(decision: Decision, over: Record<string, unknown> = {}) {
  const emitted: ChatEventBody[] = []
  const audited: string[] = []
  const ledger = createLedger()
  const ensureApproval = vi.fn(async (req: { payload: Record<string, unknown> }) => {
    void req
    return approvalRow()
  })
  const canUseTool = makeCanUseTool({
    orgId: 'org-1', chatSessionId: 'session-1', turnId: 'turn-1', ttlMs: 30 * MINUTE,
    turnDeadline: new Date(Date.now() + 35 * MINUTE), now: () => new Date(),
    parseToolInput: (_n, input) => ({ ok: true, value: input }),
    ensureApproval,
    waiter: { healthy: true, await: async () => decision },
    ledger,
    disabledTools: new Set(),
    helpers: new Set(['researcher']),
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
  })
  return { canUseTool, ensureApproval, emitted, audited, ledger }
}

describe('a job for a helper, when the rule says it waits for a person', () => {
  it('raises a card over the job as it would be handed on, and hands that on once approved', async () => {
    const g = gate({ status: 'approved' })
    const result = await g.canUseTool('Agent', asked, options())
    expect(result).toEqual({ behavior: 'allow', updatedInput: handedOn })
    expect(g.ensureApproval).toHaveBeenCalledTimes(1)
    expect(g.ensureApproval.mock.calls[0]![0].payload).toEqual(handedOn)
    expect(g.emitted.find((e) => e.kind === 'approval_requested')).toMatchObject({ payload: handedOn })
    // Not allowed at once, and no grant: `Agent` is not an in-process handler.
    expect(g.audited).not.toContain('agent.tool_allow')
    expect(g.audited).toEqual(['approval.requested', 'approval.approved'])
    expect(g.ledger.outstanding).toBe(0)
  })

  it('hands nothing on when the person says no', async () => {
    const g = gate({ status: 'denied', decidedBy: 'user-1', reason: 'not now' })
    expect(await g.canUseTool('Agent', asked, options())).toMatchObject({ behavior: 'deny' })
  })

  it('still checks the helper first — a job for nobody of this turn raises no card', async () => {
    const g = gate({ status: 'approved' })
    expect(await g.canUseTool('Agent', { ...asked, subagent_type: 'fork' }, options())).toMatchObject({ behavior: 'deny' })
    expect(g.ensureApproval).not.toHaveBeenCalled()
  })

  it('takes a place for the helper only once approved, and refuses when all three are working', async () => {
    const helperJobs = createHelperJobs()
    for (const id of ['a', 'b', 'c']) helperJobs.start(id)
    const g = gate({ status: 'approved' }, { helperJobs })
    expect(await g.canUseTool('Agent', asked, options())).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/At most 3 helpers/) })
    expect(g.audited).toEqual(['approval.requested', 'approval.approved', 'agent.tool_refused'])
  })
})
