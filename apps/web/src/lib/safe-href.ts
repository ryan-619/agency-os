/**
 * Which links in a chat answer may be followed (2026-10-24).
 *
 * The agent's answers are rendered as Markdown now, and its words come from
 * a model that reads strangers' pages and replies: a link it writes may be
 * one a page planted. So a link is followed only when it is one of three
 * shapes, and everything else is shown as its words with no link:
 *
 *  - `https:` or `http:` on a named host with no userinfo — external, opened
 *    in a new tab. A `user@` before the host is refused because
 *    `https://myagencyos.in@evil.example/` reads as this app and goes
 *    elsewhere;
 *  - `mailto:` — external, handed to the mail client;
 *  - a path of THIS app, beginning with one `/` — opened in the same tab
 *    with next/link. Never `//host` (another site, protocol-relative), and
 *    never `/api/…`: a link in chat is a page a person reads, and a GET to an
 *    API route with their cookie is not one.
 *
 * `javascript:`, `data:`, `vbscript:`, `file:`, `blob:` and every other
 * scheme, a relative `foo` or `#x`, and anything carrying a control, format,
 * space or backslash character are refused — a browser strips a tab or a
 * newline out of `java\tscript:` and reads `\` as `/` in `/\evil.example`,
 * so a character that changes what the browser reads is never let through.
 *
 * Pure and client-safe — no `server-only`, no `@/` import — because
 * `test/chat-markdown.test.ts` imports it.
 */

export type SafeHref =
  /** A page of this app: a path, opened in the same tab. */
  | { readonly kind: 'internal'; readonly href: string }
  /** The web or a mail client: opened in a new tab, or by the mail client. */
  | { readonly kind: 'external'; readonly href: string; readonly mail: boolean }

/** Longer than any page address a person reads; a longer one is shown as words. */
export const SAFE_HREF_MAX = 2048

/** Controls (C0, DEL, C1), format characters (bidi overrides, zero-width), every space, and a backslash. */
const UNSAFE_CHARACTER = /[\p{Cc}\p{Cf}\p{Z}\s\\]/u

/** A scheme, as RFC 3986 spells one, and its colon. */
const SCHEME = /^[a-z][a-z0-9+.-]*:/i

/** The origin a path is resolved against, which no real request ever reaches. */
const APP_BASE = 'https://app.invalid'

/** The link a chat answer may follow for this address, or null when it is shown as words. */
export function safeHref(raw: string | null | undefined): SafeHref | null {
  if (typeof raw !== 'string') return null
  const href = raw.trim()
  if (href === '' || href.length > SAFE_HREF_MAX || UNSAFE_CHARACTER.test(href)) return null

  if (href.startsWith('/')) {
    if (href.startsWith('//')) return null
    let url: URL
    try {
      url = new URL(href, APP_BASE)
    } catch {
      return null
    }
    if (url.origin !== APP_BASE) return null
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return null
    return { kind: 'internal', href: `${url.pathname}${url.search}${url.hash}` }
  }

  if (!SCHEME.test(href)) return null
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return null
  }
  if (url.protocol === 'https:' || url.protocol === 'http:') {
    if (url.hostname === '' || url.username !== '' || url.password !== '') return null
    return { kind: 'external', href: url.href, mail: false }
  }
  if (url.protocol === 'mailto:') {
    if (url.pathname === '') return null
    return { kind: 'external', href: url.href, mail: true }
  }
  return null
}
