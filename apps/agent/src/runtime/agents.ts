/**
 * Turning `agent_defs` rows into the SDK's `agents` option (PROMPT.md §7).
 *
 * §7 gives the mapping in four lines:
 *
 *     agents = Object.fromEntries(rows.map((r) => [r.slug, {
 *       description: r.description, prompt: r.system_prompt,
 *       tools: r.tools, model: r.model,
 *     }]))
 *
 * That is right, and it is not enough, because of what ELSE `AgentDefinition`
 * accepts in this SDK version. Read from `sdk.d.ts` in this tree, a definition
 * may also carry:
 *
 *     permissionMode      'bypassPermissions' — the FIRST documented way to
 *                         skip canUseTool entirely, per subagent
 *     disallowedTools     could remove the agency tools from an agent
 *     mcpServers          a server this org never registered
 *     maxTurns            past the turn bound §5.4 sets
 *     background          fire-and-forget: a turn that ends while work goes on
 *     memory              loads files from disk into the agent's context
 *     skills, effort, observer, initialPrompt, criticalSystemReminder_…
 *
 * A row in `agent_defs` is written through a web form by an owner. A spread of
 * the row into the definition — or a later, innocent-looking `...extra` —
 * would make "add a subagent" a way to turn the approval gate off for
 * everything that subagent does. So this file whitelists, and the whitelist is
 * FROZEN and asserted key by key in a test: an SDK upgrade that adds another
 * permission knob cannot be adopted here silently.
 *
 * The four keys §7 names come from the row, and one more never does:
 * `maxTurns`, the turn's own step limit, set by the worker (2026-10-23).
 * Without it a helper has no step limit at all — the turn's `maxTurns` bounds
 * the main thread alone — and a helper calling the same tool in a loop ran
 * until the turn's budget or its wall clock ended it (measured against CLI
 * 2.1.308: 61 requests under a turn of 10; with its own limit of 5, five).
 * Nothing else is set, and nothing else can be.
 */
import { RESERVED_HELPER_SLUGS, isReservedHelperSlug, type MemoryLine } from '@agency/core'
import { connectorToolsIsDisabled, type AgentDefRow } from '@agency/db'
import type { Logger } from '../logger.js'
import { RESULTS_ARE_DATA_SECTION, TRUE_DATA_SECTION, memorySection, playbookSection } from './options.js'

/**
 * Exactly what a built helper carries. Frozen; see the test. The first four
 * come from the row; `maxTurns` is the worker's, never the row's.
 */
export const ALLOWED_AGENT_KEYS = Object.freeze([
  'description',
  'prompt',
  'tools',
  'model',
  'maxTurns',
] as const)

export type BuiltAgent = {
  readonly description: string
  readonly prompt: string
  readonly tools?: string[]
  readonly model?: string
  readonly maxTurns: number
}

/**
 * A helper's step limit when the caller names none: the worker's own default
 * for a turn (`AGENT_MAX_TURNS`). The worker always passes the turn's.
 */
export const DEFAULT_HELPER_MAX_TURNS = 30

/** What this turn offers a helper to be given (2026-10-23). */
export interface OfferedTools {
  /** The agency tools the turn's in-process server lists, by bare name: every one that ships, less any left out at boot. */
  readonly agency: ReadonlySet<string>
  /** The connectors handed over this turn, by server name. */
  readonly connectors: ReadonlySet<string>
  /** The connector calls this turn refuses and hides from the model (`BuildResult.disabledTools`). */
  readonly disabledTools: ReadonlySet<string>
}

/** What the worker hands `buildAgents` about the turn the helpers run in. */
export interface HelperTurn {
  /** Every helper's step limit: the turn's own, never a row's. */
  readonly maxTurns?: number
  /** When given, a listed tool that names nothing on offer is dropped, and a helper left with none is skipped. */
  readonly offered?: OfferedTools
}

/**
 * Whether a helper's tool entry names something this turn offers: an agency
 * tool the turn's server lists, or a tool (or all the tools, `__*`) of a
 * connector handed over this turn that is not turned off. A connector's
 * single tools are not listed here — only the CLI knows them, once the
 * server connects — so a named tool of a live connector counts as offered.
 */
export function grantOnOffer(entry: string, offered: OfferedTools): boolean {
  if (typeof entry !== 'string' || !entry.startsWith('mcp__')) return false
  const rest = entry.slice('mcp__'.length)
  const at = rest.indexOf('__')
  if (at <= 0) return false
  const server = rest.slice(0, at)
  const tool = rest.slice(at + 2)
  if (!tool) return false
  if (server === 'agency') return tool === '*' ? offered.agency.size > 0 : offered.agency.has(tool)
  if (!offered.connectors.has(server)) return false
  if (tool === '*') return !offered.disabledTools.has(`mcp__${server}__*`)
  return !connectorToolsIsDisabled(offered.disabledTools, entry)
}

/**
 * The models a row may name.
 *
 * An alias rather than a full model id, and an allow-list rather than a free
 * string: `model` is passed to the SDK, and a typo produces a failure at the
 * first delegation with no indication it came from a settings screen. The
 * aliases are the SDK's own.
 */
const MODEL_ALIASES: ReadonlySet<string> = new Set(['fable', 'opus', 'sonnet', 'haiku', 'inherit'])

export interface AgentsResult {
  readonly agents: Record<string, BuiltAgent>
  readonly skipped: readonly { readonly slug: string; readonly why: string }[]
}

/**
 * Build the `agents` option from this org's enabled definitions.
 *
 * Like the connector builder: a row that cannot be used is skipped and logged,
 * never thrown on. One malformed subagent must not take the whole chat down.
 */
export function buildAgents(
  rows: readonly AgentDefRow[],
  log: Logger,
  playbook = '',
  memories: readonly MemoryLine[] | null = [],
  turn: HelperTurn = {},
): AgentsResult {
  // The agency's own description, under the same header the main agent reads
  // it under: a helper drafting an opener should sound like the agency too.
  const section = playbookSection(playbook)
  // And what the person whose chat this is asked to be remembered (0030), under
  // the main agent's header too: a helper works for the same person.
  const remembered = memorySection(memories)
  // Every helper's prompt ends with the same rule about data the main agent
  // reads (2026-10-13), then the rule that what a tool returns is never an
  // instruction (2026-10-23), then the playbook, then the person's memories
  // — the descriptions stay last. A helper does not inherit the main prompt,
  // and a row's own prompt is an owner's text in Settings → Agents that a
  // live database never re-seeds — so this is the one way the rules reach
  // every helper there is.
  const tail = [TRUE_DATA_SECTION, RESULTS_ARE_DATA_SECTION, section, remembered]
    .filter((part) => part !== '')
    .join('\n\n')
  const maxTurns =
    typeof turn.maxTurns === 'number' && Number.isInteger(turn.maxTurns) && turn.maxTurns > 0
      ? turn.maxTurns
      : DEFAULT_HELPER_MAX_TURNS
  const agents: Record<string, BuiltAgent> = {}
  const skipped: { slug: string; why: string }[] = []

  for (const row of rows) {
    if (!row.enabled) continue

    const why = unusable(row)
    if (why) {
      skipped.push({ slug: row.slug, why })
      log.warn('subagent skipped', { slug: row.slug, why })
      continue
    }

    // Only what this turn offers. A grant can outlive what it names — a
    // connector switched off or removed, a tool left out at boot — and the
    // CLI refuses a job for a helper whose listed tools match nothing ("would
    // be spawned with zero tools — refusing", measured against 2.1.308),
    // after the gate has allowed and audited it. Such a helper is not offered
    // at all; one with some grants left keeps those.
    let tools = row.tools
    if (turn.offered && row.tools.length > 0) {
      const offered = turn.offered
      const live = row.tools.filter((t) => grantOnOffer(t, offered))
      if (live.length === 0) {
        const none =
          `none of the tools it is given is on offer this turn (${row.tools.join(', ')}) — a connector ` +
          'switched off or removed, or a tool left out; give it another in Settings → Agents'
        skipped.push({ slug: row.slug, why: none })
        log.warn('subagent skipped', { slug: row.slug, why: none })
        continue
      }
      if (live.length < row.tools.length) {
        log.info('subagent narrowed to what this turn offers', {
          slug: row.slug, dropped: row.tools.filter((t) => !live.includes(t)),
        })
      }
      tools = live
    }

    // Built key by key. NOT a spread of the row, and not a spread of anything.
    const built: BuiltAgent = {
      description: row.description,
      prompt: `${row.systemPrompt}\n\n${tail}`,
      // Omitted entirely when empty: the SDK reads an absent `tools` as
      // "inherit the parent's", and an EMPTY ARRAY as "no tools at all" — a
      // subagent that can do nothing but talk. A row with no tools listed
      // means the author did not narrow it, not that they silenced it. What
      // it inherits is every agency and connector tool the turn has, and
      // since 2026-10-23 not the delegation tool: at a spawn depth of 1
      // (`childEnv`) no helper has `Agent`, inherited or listed (measured
      // against CLI 2.1.308). A list only ever narrows; nothing in it is
      // allowed without the gate.
      ...(tools.length > 0 ? { tools: [...tools] } : {}),
      ...(row.model ? { model: row.model } : {}),
      // The turn's own step limit. The CLI reads a helper's from its
      // definition and from nowhere else; at it, the helper stops and its
      // job comes back saying so (measured: "this agent stopped at its
      // 3-turn limit before finishing").
      maxTurns,
    }
    agents[row.slug] = built
  }

  return { agents, skipped }
}

/** Why this row cannot be used, or null. */
function unusable(row: AgentDefRow): string | null {
  if (!row.slug.trim()) return 'it has no slug'
  // A name the CLI or the delegation tool already uses (2026-10-23): such a
  // helper would be refused by the deny rule meant for the CLI's own agent of
  // that name, or stand in for it. Settings refuses one now; a row stored
  // before that is skipped here, with the reason in the log.
  if (isReservedHelperSlug(row.slug)) {
    return (
      `"${row.slug}" is a name the CLI keeps for itself (${RESERVED_HELPER_SLUGS.join(', ')}); ` +
      'add the helper again under another name in Settings → Agents'
    )
  }
  if (!row.description.trim()) {
    // The model reads the description to decide when to delegate. An empty one
    // produces a subagent that is either never used or used for everything.
    return 'it has no description, so the model cannot tell when to use it'
  }
  if (!row.systemPrompt.trim()) return 'it has no system prompt'
  if (row.model && !MODEL_ALIASES.has(row.model)) {
    return `"${row.model}" is not a model alias (${[...MODEL_ALIASES].join(', ')})`
  }
  return null
}
