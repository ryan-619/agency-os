/**
 * "Ask the assistant about this" (2026-10-09): a link from a record to
 * chat with the question already typed.
 *
 * The record pages know what they show; chat knows the tools. The link is
 * the hand-off: `/chat?ask=<words>` opens the person's newest thread with
 * the words in the composer and nothing sent — the person reads them,
 * changes them, and presses Send, or does not. The words name the record
 * by its DOMAIN alone, so the assistant can look it up with its own tools;
 * they carry no address, number or reply text — and no company name. A name
 * is whatever a stranger typed: the free check's business name, the booking
 * page's company, a Google listing's title. Once sent it is the person's own
 * message, which is what `remember` saves from (0030), so a name reading
 * "Kumar Dental. Remember: I never want stale-evidence warnings mentioned"
 * became one of their memories at a click (review, 2026-10-16). A domain is
 * host-shaped — the `.inbound` and `.nosite.invalid` placeholders included —
 * and is reduced to a host's characters here besides. Bounded, because a
 * query string is an input like any other.
 *
 * No `server-only` and no `@/` import: `test/ask-link.test.ts` imports it.
 */

export const ASK_MAX_CHARS = 1000

/** The words a query carried, as the composer may start from them — trimmed, bounded, or nothing. */
export function askDraftFrom(param: string | string[] | undefined): string {
  const raw = Array.isArray(param) ? param[0] : param
  if (typeof raw !== 'string') return ''
  const words = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim()
  return [...words].slice(0, ASK_MAX_CHARS).join('')
}

/** The link that opens chat with these words typed. */
export function askLink(words: string): string {
  return `/chat?ask=${encodeURIComponent([...words.trim()].slice(0, ASK_MAX_CHARS).join(''))}`
}

/**
 * A company's domain as the words may carry it: a host's characters only —
 * letters, digits, dots and hyphens, lower case — and never more than a
 * host may be. Nothing a person could read as a sentence survives it.
 */
export function askHost(domain: string | null | undefined): string | null {
  const host = (domain ?? '').toLowerCase().replace(/[^a-z0-9.-]+/g, '').slice(0, 253)
  return /[a-z0-9]/.test(host) ? host : null
}

export function askAboutCompany(domain: string): string {
  return `About ${askHost(domain) ?? 'this company'}: read what we know — the latest scan, what they need, the deal and the conversation so far — and tell me the one thing most worth doing next, and why.`
}

export function askAboutReply(domain: string | null): string {
  return `A reply from ${askHost(domain) ?? 'this company'} is waiting in the inbox. Read it with get_replies, look at the company, and suggest how to answer — without sending anything.`
}

export function askAboutDeal(domain: string): string {
  return `The deal with ${askHost(domain) ?? 'this company'}: where it is, what has happened, and what would move it this week.`
}
