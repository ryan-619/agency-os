import seed from '@agency/db/seed/agents.json'
import {
  addMissingRecommendedAgents, appendAudit, recommendedAgentsFrom, updateAgentDefToRecommended,
  type AgencyDb, type RecommendedAgent,
} from '@agency/db/queries'

/**
 * The recommended helpers on Settings → Agents (2026-10-23).
 *
 * The seed writes the four helpers into a NEW database and never touches a
 * live one's rows (`ON CONFLICT DO NOTHING`), so when they were rewritten for
 * a full-service agency a live database kept the old ones. These are the two
 * acts an owner takes instead, each one click:
 *
 *  - "Update to the recommended version" on a helper whose slug is one of the
 *    four and whose description, instructions, tools or model differ from the
 *    file's. It goes through the writer an edit uses, keeps the helper's name
 *    and whether it is on, and is audited `agent.updated` like any edit, with
 *    `recommended: true` and which fields changed.
 *  - "Add the recommended helpers" inserts any of the four the org has no row
 *    for, through the writer "Add an agent" uses, each audited
 *    `agent.created` with `recommended: true` — the inserts and their audit
 *    rows in one transaction (`addMissingRecommendedAgents`), so a fault
 *    adds nothing and its 500 is true.
 *
 * `seed/agents.json` is the one source: it is imported here through the
 * package's `./seed/agents.json` export (the package root reads `seed/` off
 * disk and cannot be in the Next graph) and read through
 * `recommendedAgentsFrom`, the check the seed itself uses.
 *
 * Kept with no `server-only` and no `@/` import, so
 * `apps/web/test/agent-recommended.test.ts` runs the routes' own calls
 * against a real database, and against one that fails.
 */

export interface WireAnswer {
  readonly status: number
  readonly body: Record<string, unknown>
}

export interface AnswerLog {
  error(message: string, fields?: Record<string, unknown>): void
}

/** Who is asking: an owner, which the route has already checked. */
export interface Asker {
  readonly id: string
  readonly orgId: string
}

let read: readonly RecommendedAgent[] | null = null

/** The four recommended helpers, read once per process. */
export function recommendedAgents(): readonly RecommendedAgent[] {
  read ??= recommendedAgentsFrom(seed)
  return read
}

/**
 * A helper stored with a slug that is now reserved (before 2026-10-23) is
 * skipped by the worker, and cannot be edited or switched on: its slug cannot
 * change, because every audit row about it names it.
 */
export function reservedRowSentence(slug: string): string {
  return (
    `“${slug}” is now the name of one of Claude Code’s own agent types or of its delegation tool, so chat ` +
    `never offers this helper. Remove it and add it again under another slug.`
  )
}

const faultClass = (err: unknown): string => (err instanceof Error ? err.name : 'UnknownError')

/** `POST /api/agents/recommended`. */
export async function addRecommendedAnswer(db: AgencyDb, who: Asker, log: AnswerLog): Promise<WireAnswer> {
  let result: Awaited<ReturnType<typeof addMissingRecommendedAgents>>
  try {
    // Each helper added and its `agent.created` row, in one transaction.
    result = await addMissingRecommendedAgents(db, who.orgId, recommendedAgents(), { actor: who.id })
  } catch (err) {
    // Drizzle's message lists every bound parameter — here a helper's whole
    // prompt — so the class is all that is logged.
    log.error('adding the recommended helpers failed', { error: faultClass(err) })
    return {
      status: 500,
      body: {
        error: 'fault',
        message: 'The recommended helpers could not be added because the database did not answer. Nothing was added — try again.',
      },
    }
  }
  return {
    status: 200,
    body: { added: result.added.map((r) => r.slug), alreadyPresent: result.alreadyPresent },
  }
}

/** `POST /api/agents/[id]/recommended`. */
export async function updateToRecommendedAnswer(
  db: AgencyDb,
  who: Asker,
  id: string,
  log: AnswerLog,
): Promise<WireAnswer> {
  let result: Awaited<ReturnType<typeof updateAgentDefToRecommended>>
  try {
    result = await updateAgentDefToRecommended(db, who.orgId, id, recommendedAgents())
  } catch (err) {
    log.error('updating a helper to the recommended version failed', { error: faultClass(err) })
    return {
      status: 500,
      body: {
        error: 'fault',
        message: 'The helper could not be updated because the database did not answer. Nothing was changed — try again.',
      },
    }
  }
  switch (result.kind) {
    case 'not_found':
      return { status: 404, body: { error: 'not_found', message: 'No such agent.' } }
    case 'not_recommended':
      return {
        status: 409,
        body: { error: 'not_recommended', message: 'This helper is not one of the recommended four, so there is no recommended version of it.' },
      }
    case 'unchanged':
      return { status: 200, body: { id, changed: [] } }
    case 'changed_meanwhile':
      return {
        status: 409,
        body: {
          error: 'changed_meanwhile',
          message: 'Somebody changed this helper while you were looking at it, so nothing was changed. Reload the page and look again.',
        },
      }
    case 'updated':
      await appendAudit(db, {
        orgId: who.orgId,
        actor: who.id,
        action: 'agent.updated',
        subjectType: 'agent_def',
        subjectId: id,
        detail: {
          slug: result.row.slug,
          model: result.row.model,
          tools: result.row.tools,
          recommended: true,
          changed: result.changed,
        },
      }).catch(() => {})
      return { status: 200, body: { id, changed: result.changed } }
  }
}
