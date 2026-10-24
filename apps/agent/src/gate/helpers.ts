/**
 * Which helper is which, and how many are working, within one turn
 * (2026-10-23). The second is at the foot of the file.
 *
 * A helper's own tool calls reach the gate from two sides. The PreToolUse
 * hook is handed the CLI's agent id AND its type — the helper's slug — while
 * `canUseTool` is handed the id alone (`options.agentID`). Measured against
 * CLI 2.1.308 and a fake API: the two ids are the same string, and the hook
 * fires first for every call, a read included, because it is the hook's
 * 'ask' that makes the CLI consult `canUseTool` at all for anything above
 * low. So the hook notes the pair here and the gate reads the slug back, to
 * name the helper on an approval card and an audit row.
 *
 * Per turn, like the ledger: an agent id means nothing outside the turn that
 * started the helper. Bounded, because the hook's input is the CLI's and a
 * turn has no business holding thousands of helpers; a pair past the bound is
 * simply not noted, and the card then says only that a helper asked.
 */

/** A slug as `agent_defs` stores one — and the CLI's own agent types, which the gate refuses anyway. */
const SLUG_SHAPE = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/
/** The CLI's agent ids are short hex strings; anything far longer is not one. */
const MAX_AGENT_ID = 128
/** More helpers than one turn can start: three at once, each bounded by the turn's own limits. */
const MAX_NOTED = 256

export interface HelperNames {
  /** Remember which helper an agent id is. Ignores anything not shaped like the CLI's own values. */
  note(agentId: unknown, agentType: unknown): void
  /** The helper's slug for an agent id, or null when it was never noted (or there is no id). */
  slugOf(agentId: string | null | undefined): string | null
}

export function createHelperNames(): HelperNames {
  const byId = new Map<string, string>()
  return {
    note(agentId, agentType) {
      if (typeof agentId !== 'string' || agentId.length === 0 || agentId.length > MAX_AGENT_ID) return
      if (typeof agentType !== 'string' || !SLUG_SHAPE.test(agentType)) return
      if (!byId.has(agentId) && byId.size >= MAX_NOTED) return
      byId.set(agentId, agentType)
    },
    slugOf(agentId) {
      if (typeof agentId !== 'string' || agentId.length === 0) return null
      return byId.get(agentId) ?? null
    },
  }
}

/**
 * How many helpers may work at once, in one turn (2026-10-23). The CLI is
 * told the same (`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`, `childEnv`), and the
 * gate counts for itself, because the CLI checks its cap only AFTER the gate
 * has allowed a call. Measured against CLI 2.1.308 and a fake API: a fourth
 * job in one message was allowed here, audited as handed over, and then
 * refused by the CLI — "Concurrent subagent limit reached … Do not retry. If
 * the user wants more concurrent subagents, ask them to increase
 * CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", a variable this worker fixes and
 * never reads. So a fourth is refused here, in the product's own words,
 * before anything is audited as handed over.
 */
export const MAX_HELPERS_AT_ONCE = 3

export interface HelperJobs {
  /**
   * Take a place for the `Agent` call with this tool_use id. False, and
   * nothing taken, when MAX_HELPERS_AT_ONCE are already working. Synchronous,
   * so two calls the CLI asks about at the same moment cannot both take the
   * last place.
   */
  start(toolUseId: string): boolean
  /** The call has ended — reported back, or failed. Unknown ids are ignored. */
  end(toolUseId: unknown): void
  /** How many are working now. */
  running(): number
}

/**
 * The jobs one turn's helpers are working on, by the `Agent` call's
 * tool_use id. Taken by the gate as it allows a call, given back by the
 * hooks after it: the CLI fires PostToolUse for the main agent's `Agent` call
 * once the helper has reported back, and PostToolUseFailure when it refuses
 * the call after the gate allowed it (measured against 2.1.308: its own cap,
 * and a helper whose tools matched nothing). A turn that is stopped takes its
 * helpers with it, and the next turn starts with none working.
 */
export function createHelperJobs(limit: number = MAX_HELPERS_AT_ONCE): HelperJobs {
  const working = new Set<string>()
  let unnamed = 0
  return {
    start(toolUseId) {
      // A call with no id cannot be given back, so it holds its place for
      // the rest of the turn: fewer helpers, never more.
      const key = toolUseId || `unnamed:${(unnamed += 1)}`
      if (working.has(key)) return true
      if (working.size >= limit) return false
      working.add(key)
      return true
    },
    end(toolUseId) {
      if (typeof toolUseId === 'string') working.delete(toolUseId)
    },
    running: () => working.size,
  }
}
