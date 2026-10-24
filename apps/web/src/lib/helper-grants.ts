/**
 * Whether a helper's tool grants name anything on offer now (review,
 * 2026-10-23), for Settings → Agents.
 *
 * A grant can outlive what it names: a connector switched off or removed
 * after the helper was saved. The worker drops such a grant from the helper
 * each turn, and offers chat no helper left with none — the CLI refused
 * every job for one, "would be spawned with zero tools" (measured against
 * CLI 2.1.308). The page says so beside the helper rather than leave its tags
 * looking live.
 *
 * `available` is what the page offers: every agency tool by name and a
 * `mcp__<connector>__*` for each enabled connector, whose single tools the
 * page cannot list — so a single tool of an enabled connector counts as on
 * offer. The worker also knows the tools an owner turned off on a server and
 * any agency tool left out at boot; this page does not, and says only what
 * it knows. Pure and client-safe.
 */

/** Whether one grant names something the page offers. */
export function grantOffered(entry: string, available: readonly string[]): boolean {
  if (available.includes(entry)) return true
  const match = /^mcp__([a-z0-9][a-z0-9-]{0,62})__(.+)$/.exec(entry)
  if (!match || match[1] === 'agency') return false
  return available.includes(`mcp__${match[1]}__*`)
}

/** True when a helper lists tools and none of them is on offer: chat does not offer it. */
export function noGrantOffered(tools: readonly string[], available: readonly string[]): boolean {
  return tools.length > 0 && !tools.some((t) => grantOffered(t, available))
}
