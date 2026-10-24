/**
 * Subagent definitions as data (PROMPT.md §7).
 *
 * `agent_defs` rows become the SDK's `agents` option on every turn, the same
 * way connectors become `mcpServers` — so a definition edited in Settings is
 * live in the next message.
 *
 * The mapping itself is NOT here. It lives in `apps/agent/src/runtime/agents.ts`
 * with a frozen key whitelist, because `AgentDefinition` in this SDK carries
 * `permissionMode` among other things and a row written through a web form
 * must never be able to reach it. This module is the rows and what makes one
 * valid before it is stored.
 */
import { AGENCY_TOOL_NAMES, RESERVED_HELPER_SLUGS, isReservedHelperSlug, parseToolName } from '@agency/core'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import * as schema from './schema.js'
import { appendAudit } from './approvals.js'
import { isUniqueViolation } from './pg-errors.js'
import type { AgencyDb } from './repository.js'

export type AgentDefRow = typeof schema.agentDefs.$inferSelect

/**
 * A slug becomes the subagent's name in the SDK and in every audit row that
 * mentions it. Kept to the same shape as an MCP server name so that neither
 * can contain something that changes how a tool name parses.
 */
export const agentSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'Use lower-case letters, digits and hyphens.')

/**
 * Slugs a helper may not have (2026-10-23): the CLI's own agent types and the
 * delegation tool's names. One list, in `@agency/core` beside the gate that
 * hands work to helpers by slug (`RESERVED_HELPER_SLUGS`, which says why each
 * is there); named here too for the form and the routes. `agentDefInput`
 * refuses one whatever its case, and the worker skips a row stored before
 * this check.
 */
export const RESERVED_AGENT_SLUGS: readonly string[] = RESERVED_HELPER_SLUGS

export function isReservedAgentSlug(slug: string): boolean {
  return isReservedHelperSlug(slug)
}

/** The sentence a reserved slug is refused with, on the form and in the routes. */
export function reservedAgentSlugMessage(slug: string): string {
  return (
    `“${slug}” is the name of one of Claude Code’s own agent types or of its delegation tool, ` +
    `so a helper called that could not be told apart from it. Choose another slug.`
  )
}

/** A connector's server name, as `connectors_name_is_a_valid_mcp_server_name` holds it. */
const SERVER_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/

/**
 * Why a helper may not be granted this tool entry, or null when it may.
 *
 * A helper's `tools` only NARROWS what it can reach — measured against
 * CLI 2.1.308, a name in it never approves a call, and every call it makes
 * still reaches the gate — so what is checked here is that an entry names
 * something that exists in a shape the CLI reads, never what it allows:
 *
 *   - an agency tool by its name, `mcp__agency__<tool>`, one that ships;
 *   - a connector's tool, `mcp__<server>__<tool>`, or all of a connector's
 *     tools, `mcp__<server>__*` — measured: a helper listing `mcp__remote__*`
 *     was offered that connector's tool, the connector handed over by
 *     `setMcpServers` as a turn hands them. The server is shape-checked, not
 *     looked up: a connector can be switched off or deleted after the helper
 *     is saved, and the entry then names a tool the session does not have.
 *
 * Anything else is refused: a built-in (`Bash`, `WebFetch` — the session
 * forbids them anyway, so the entry would only mislead), the delegation tool
 * (`Agent`, `Task` — a helper never hands work on), and `mcp__agency__*`,
 * because a helper with no tools listed already has every agency tool.
 */
export function agentToolProblem(entry: string): string | null {
  if (entry.startsWith('mcp__') && entry.endsWith('__*')) {
    const server = entry.slice('mcp__'.length, -'__*'.length)
    if (server === 'agency') {
      return 'Name the agency’s tools one by one — a helper with no tools ticked already has every one of them.'
    }
    if (SERVER_NAME.test(server)) return null
    return `“${entry}” does not name a connector: a connector’s name is lower-case letters, digits and hyphens.`
  }
  const parsed = parseToolName(entry)
  if (parsed.source === 'agency') {
    return (AGENCY_TOOL_NAMES as readonly string[]).includes(parsed.bareName)
      ? null
      : `“${entry}” is not one of the agency’s tools.`
  }
  if (parsed.source === 'connector') return null
  if (parsed.source === 'delegation') return 'A helper cannot hand work on to another helper, so it cannot be given that tool.'
  return (
    `“${entry}” cannot be granted: a helper may be given the agency’s tools (mcp__agency__<tool>) and ` +
    `connector tools (mcp__<connector>__<tool>, or mcp__<connector>__* for all of one), and nothing else.`
  )
}

/**
 * The models a definition may name — the SDK's own aliases, not a free string.
 *
 * `model` is passed to the SDK, and a typo fails at the first delegation with
 * nothing pointing back at the settings screen that caused it.
 */
export const AGENT_MODELS = ['inherit', 'haiku', 'sonnet', 'opus', 'fable'] as const

export type AgentModel = (typeof AGENT_MODELS)[number]

export const agentDefInput = z.object({
  slug: agentSlugSchema.superRefine((slug, ctx) => {
    if (isReservedAgentSlug(slug)) ctx.addIssue({ code: 'custom', message: reservedAgentSlugMessage(slug) })
  }),
  name: z.string().min(1).max(80),
  /** The model reads this to decide when to delegate, so it is required. */
  description: z.string().min(10, 'Say when this agent should be used — the model reads it.').max(1000),
  systemPrompt: z.string().min(10, 'An agent with no instructions is a worse version of the main one.').max(20_000),
  tools: z
    .array(
      z.string().max(120).superRefine((entry, ctx) => {
        const why = agentToolProblem(entry)
        if (why) ctx.addIssue({ code: 'custom', message: why })
      }),
    )
    .max(64)
    .default([]),
  model: z.enum(AGENT_MODELS).optional(),
  enabled: z.boolean().default(false),
})

export type AgentDefInput = z.infer<typeof agentDefInput>

// ---------------------------------------------------------------------------
// The recommended helpers (2026-10-23)
// ---------------------------------------------------------------------------

/**
 * One of the four helpers `seed/agents.json` defines, read and checked.
 *
 * The JSON file is the one source: the seed inserts these into a new
 * database, and Settings → Agents offers them to a live one — whose rows the
 * seed never touches (`ON CONFLICT DO NOTHING`) — as "Update to the
 * recommended version" and "Add the recommended helpers". The web imports the
 * file through the package's `./seed/agents.json` export, because the
 * package root reads `seed/` off disk and cannot be in the Next graph.
 */
export interface RecommendedAgent {
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly systemPrompt: string
  readonly tools: readonly string[]
  readonly model: AgentModel | null
  readonly enabled: boolean
}

const agentSeedEntry = z
  .object({
    slug: z.string(),
    name: z.string(),
    description: z.string(),
    system_prompt: z.string(),
    tools: z.array(z.string()),
    model: z.string().nullable(),
    enabled: z.boolean(),
  })
  .strict()

/**
 * Read `seed/agents.json` into recommended helpers, each held to the same
 * `agentDefInput` a person's form is. Throws, naming the entry, on anything
 * that would not save — the file is ours, and a seed that cannot be stored is
 * a bug to see at once, not a row to skip.
 */
export function recommendedAgentsFrom(json: unknown): readonly RecommendedAgent[] {
  const entries = z.array(agentSeedEntry).parse(json)
  const seen = new Set<string>()
  return entries.map((e, i) => {
    const parsed = agentDefInput.safeParse({
      slug: e.slug,
      name: e.name,
      description: e.description,
      systemPrompt: e.system_prompt,
      tools: e.tools,
      model: e.model ?? undefined,
      enabled: e.enabled,
    })
    if (!parsed.success) {
      const first = parsed.error.issues[0]
      throw new Error(
        `seed/agents.json entry ${i} (${e.slug}): ${first?.path.join('.') ?? 'input'}: ${first?.message ?? 'invalid'}`,
      )
    }
    if (seen.has(parsed.data.slug)) throw new Error(`seed/agents.json lists "${parsed.data.slug}" twice`)
    seen.add(parsed.data.slug)
    return Object.freeze({
      slug: parsed.data.slug,
      name: parsed.data.name,
      description: parsed.data.description,
      systemPrompt: parsed.data.systemPrompt,
      tools: Object.freeze([...parsed.data.tools]),
      model: parsed.data.model ?? null,
      enabled: parsed.data.enabled,
    })
  })
}

/** What "Update to the recommended version" would change on a helper. */
export type RecommendedField = 'description' | 'instructions' | 'tools' | 'model'

/**
 * How a helper differs from the recommended version of it: `null` when its
 * slug is not one of the recommended helpers, `[]` when it is that version.
 *
 * The description is compared and written with the prompt, tools and model,
 * because it is what the main agent reads to choose a helper: the recommended
 * instructions under an old description would be chosen by the old one. The
 * name (a label for people) and whether it is switched on are the team's, and
 * are neither compared nor changed. Tools compare as a set — the same grants
 * in another order are the same grants.
 */
export function recommendedDifferences(
  row: Pick<AgentDefRow, 'slug' | 'description' | 'systemPrompt' | 'tools' | 'model'>,
  recommended: readonly RecommendedAgent[],
): readonly RecommendedField[] | null {
  const rec = recommended.find((r) => r.slug === row.slug)
  if (!rec) return null
  const out: RecommendedField[] = []
  if (row.description !== rec.description) out.push('description')
  if (row.systemPrompt !== rec.systemPrompt) out.push('instructions')
  const have = new Set(row.tools)
  const want = new Set(rec.tools)
  if (have.size !== want.size || [...want].some((t) => !have.has(t))) out.push('tools')
  if ((row.model ?? null) !== rec.model) out.push('model')
  return out
}

/** The recommended helpers no row of this org has the slug of. */
export function missingRecommendedAgents(
  rows: readonly Pick<AgentDefRow, 'slug'>[],
  recommended: readonly RecommendedAgent[],
): readonly RecommendedAgent[] {
  const have = new Set(rows.map((r) => r.slug))
  return recommended.filter((r) => !have.has(r.slug))
}

/** A recommended helper as the create writer takes it, switched on or off as the seed says. */
export function recommendedAgentInput(rec: RecommendedAgent): AgentDefInput {
  return {
    slug: rec.slug,
    name: rec.name,
    description: rec.description,
    systemPrompt: rec.systemPrompt,
    tools: [...rec.tools],
    ...(rec.model ? { model: rec.model } : {}),
    enabled: rec.enabled,
  }
}

export type RecommendedUpdate =
  | { readonly kind: 'updated'; readonly row: AgentDefRow; readonly changed: readonly RecommendedField[] }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'changed_meanwhile' }
  | { readonly kind: 'not_recommended' }
  | { readonly kind: 'not_found' }

/**
 * Put one helper back to its recommended version: its description,
 * instructions, tools and model. Its name and whether it is on are the
 * team's, and the UPDATE does not write them — not even with the values it
 * read: a teammate's Disable landing between the read and the write was
 * undone by writing back the `enabled` that was read, so a helper somebody
 * switched off was handed work again with no `agent.enabled` row (review,
 * 2026-10-23). The four it writes are written only over the values it read,
 * so an edit made meanwhile is never overwritten unseen: that answers
 * `changed_meanwhile`, and nothing is written. The caller audits it, as it
 * audits any edit.
 */
export async function updateAgentDefToRecommended(
  db: AgencyDb,
  orgId: string,
  id: string,
  recommended: readonly RecommendedAgent[],
): Promise<RecommendedUpdate> {
  const row = await readAgentDef(db, orgId, id)
  if (!row) return { kind: 'not_found' }
  const changed = recommendedDifferences(row, recommended)
  const rec = recommended.find((r) => r.slug === row.slug)
  if (changed === null || !rec) return { kind: 'not_recommended' }
  if (changed.length === 0) return { kind: 'unchanged' }
  const t = schema.agentDefs
  const rows = await db
    .update(t)
    .set({
      description: rec.description,
      systemPrompt: rec.systemPrompt,
      tools: [...rec.tools],
      model: rec.model,
    })
    .where(
      and(
        eq(t.orgId, orgId),
        eq(t.id, id),
        eq(t.description, row.description),
        eq(t.systemPrompt, row.systemPrompt),
        eq(t.tools, row.tools),
        row.model === null ? isNull(t.model) : eq(t.model, row.model),
      ),
    )
    .returning()
  const updated = rows[0]
  if (updated) return { kind: 'updated', row: updated, changed }
  return (await readAgentDef(db, orgId, id)) ? { kind: 'changed_meanwhile' } : { kind: 'not_found' }
}

/**
 * Insert every recommended helper this org has no row for, each through the
 * create writer, each with its `agent.created { recommended: true }` row —
 * all in ONE transaction. A fault anywhere rolls every insert and every
 * audit row back, so a 500 means nothing was added; before, the inserts were
 * separate statements audited after the loop, and a fault on the third left
 * the first two switched on with no record of who added them (review,
 * 2026-10-23). A slug a teammate added in the same moment is reported as
 * already present, never as a fault: each insert runs in a savepoint, so its
 * unique violation costs that row and not the transaction.
 */
export async function addMissingRecommendedAgents(
  db: AgencyDb,
  orgId: string,
  recommended: readonly RecommendedAgent[],
  by: { readonly actor: string },
): Promise<{ readonly added: readonly AgentDefRow[]; readonly alreadyPresent: readonly string[] }> {
  return db.transaction(async (transaction) => {
    const tx = transaction as unknown as AgencyDb
    const rows = await listAgentDefs(tx, orgId)
    const added: AgentDefRow[] = []
    const alreadyPresent = recommended.filter((r) => rows.some((row) => row.slug === r.slug)).map((r) => r.slug)
    for (const rec of missingRecommendedAgents(rows, recommended)) {
      let row: AgentDefRow
      try {
        row = await tx.transaction((sp) => createAgentDef(sp as unknown as AgencyDb, orgId, recommendedAgentInput(rec)))
      } catch (err) {
        if (!isUniqueViolation(err)) throw err
        alreadyPresent.push(rec.slug)
        continue
      }
      await appendAudit(tx, {
        orgId,
        actor: by.actor,
        action: 'agent.created',
        subjectType: 'agent_def',
        subjectId: row.id,
        // The prompt is never on the row: the helper's row IS the record of it.
        detail: { slug: row.slug, model: row.model, tools: row.tools, recommended: true },
      })
      added.push(row)
    }
    return { added, alreadyPresent }
  })
}

export async function listAgentDefs(db: AgencyDb, orgId: string): Promise<AgentDefRow[]> {
  return db
    .select()
    .from(schema.agentDefs)
    .where(eq(schema.agentDefs.orgId, orgId))
    .orderBy(asc(schema.agentDefs.slug))
}

/**
 * What the worker assembles a turn from. Read fresh every turn, never cached —
 * the same promise §6 makes for connectors.
 */
export async function enabledAgentDefs(db: AgencyDb, orgId: string): Promise<AgentDefRow[]> {
  return db
    .select()
    .from(schema.agentDefs)
    .where(and(eq(schema.agentDefs.orgId, orgId), eq(schema.agentDefs.enabled, true)))
    .orderBy(asc(schema.agentDefs.slug))
}

export async function readAgentDef(
  db: AgencyDb,
  orgId: string,
  id: string,
): Promise<AgentDefRow | null> {
  const rows = await db
    .select()
    .from(schema.agentDefs)
    .where(and(eq(schema.agentDefs.orgId, orgId), eq(schema.agentDefs.id, id)))
    .limit(1)
  return rows[0] ?? null
}

export async function createAgentDef(
  db: AgencyDb,
  orgId: string,
  input: AgentDefInput,
): Promise<AgentDefRow> {
  const rows = await db
    .insert(schema.agentDefs)
    .values({
      orgId,
      slug: input.slug,
      name: input.name,
      description: input.description,
      systemPrompt: input.systemPrompt,
      tools: input.tools,
      model: input.model ?? null,
      enabled: input.enabled,
    })
    .returning()
  const row = rows[0]
  if (!row) throw new Error('agent_def insert returned no row')
  return row
}

export async function updateAgentDef(
  db: AgencyDb,
  orgId: string,
  id: string,
  input: Omit<AgentDefInput, 'slug'>,
): Promise<AgentDefRow | null> {
  const rows = await db
    .update(schema.agentDefs)
    .set({
      name: input.name,
      description: input.description,
      systemPrompt: input.systemPrompt,
      tools: input.tools,
      model: input.model ?? null,
      enabled: input.enabled,
    })
    .where(and(eq(schema.agentDefs.orgId, orgId), eq(schema.agentDefs.id, id)))
    .returning()
  return rows[0] ?? null
}

export async function setAgentDefEnabled(
  db: AgencyDb,
  orgId: string,
  id: string,
  enabled: boolean,
): Promise<AgentDefRow | null> {
  const rows = await db
    .update(schema.agentDefs)
    .set({ enabled })
    .where(and(eq(schema.agentDefs.orgId, orgId), eq(schema.agentDefs.id, id)))
    .returning()
  return rows[0] ?? null
}

export async function deleteAgentDef(db: AgencyDb, orgId: string, id: string): Promise<boolean> {
  const rows = await db
    .delete(schema.agentDefs)
    .where(and(eq(schema.agentDefs.orgId, orgId), eq(schema.agentDefs.id, id)))
    .returning({ id: schema.agentDefs.id })
  return rows.length === 1
}
