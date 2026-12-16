import Link from 'next/link'
import { memo, type ReactNode } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { safeHref, type SafeHref } from '../../lib/safe-href'

/**
 * The agent's answers as GitHub-flavoured Markdown (2026-10-24): headings,
 * emphasis, code, lists, quotes, rules, links and — what the operator asked
 * for — TABLES, where a plain-text bubble showed a table as rows of pipes.
 * The person's own messages stay plain text (panel.tsx).
 *
 * The words come from a model that reads strangers' pages and replies, so
 * the rendering is narrower than Markdown allows:
 *
 *  - no raw HTML, ever. react-markdown turns an HTML node into its text
 *    unless a rehype plugin says otherwise, and none is passed: `<b>` in an
 *    answer reads `<b>`;
 *  - no images. An `<img>` fetches its address as soon as it is drawn — and
 *    React 19 adds a `<link rel="preload">` for it before that — so a page
 *    could plant a URL that reports who read the answer and when. An image
 *    is its alt text, linked to its address only where `safeHref` would
 *    follow that address as a link;
 *  - a link is followed only where `safeHref` says so: the web and `mailto:`
 *    (the web in a new tab, `noopener noreferrer nofollow`), or a page of
 *    this app (next/link, same tab). Anything else is its words with no
 *    link. The check runs twice — as react-markdown's `urlTransform`, which
 *    strips a refused address before any component sees it, and in the
 *    link itself, which decides how a kept one opens;
 *  - only the elements GFM produces and the stylesheet styles
 *    (`MARKDOWN_ELEMENTS`); anything else is unwrapped to its children.
 *
 * A single newline is a line break (remark-breaks), as it was in the plain
 * bubble, so an answer the model laid out line by line reads as it did.
 * Headings are moved down to h3–h6 — the page has its own h1 — and sized
 * for a bubble in globals.css. A table sits in a box that scrolls sideways,
 * so a wide one never widens the page on a phone.
 *
 * Streaming: the whole text is parsed again as each piece arrives, and a
 * half-written table or an unclosed code fence is valid Markdown at every
 * step — a table is paragraph text until its delimiter row arrives, a fence
 * runs to the end. The caret is the last child, after the last block.
 * Memoised on the text, so an answer already finished is not parsed again
 * while a later one streams.
 *
 * No `server-only` and no `@/` import: `test/chat-markdown.test.ts` renders it.
 */

/** Every element an answer may contain — what GFM produces, footnotes and task lists included. */
export const MARKDOWN_ELEMENTS: readonly string[] = Object.freeze([
  'p', 'br', 'strong', 'em', 'del', 'code', 'pre',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'input',
  'blockquote', 'hr',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'a', 'img',
  'section', 'sup',
])

const PLUGINS = [remarkGfm, remarkBreaks]

/** Keeps an address `safeHref` would follow, normalised; drops every other one. */
function urlTransform(url: string): string | null {
  return safeHref(url)?.href ?? null
}

function SafeLink({ to, title, children }: { to: SafeHref; title?: string; children: ReactNode }) {
  if (to.kind === 'internal') {
    return (
      <Link href={to.href} prefetch={false} title={title}>
        {children}
      </Link>
    )
  }
  // A mail client opens a mailto: link; a new tab for it would be left blank.
  if (to.mail) {
    return (
      <a href={to.href} rel="noopener noreferrer nofollow" title={title}>
        {children}
      </a>
    )
  }
  return (
    <a href={to.href} target="_blank" rel="noopener noreferrer nofollow" className="md-ext" title={title}>
      {children}
    </a>
  )
}

const COMPONENTS: Components = {
  a({ href, title, children }) {
    const to = safeHref(href)
    return to ? (
      <SafeLink to={to} title={title}>
        {children}
      </SafeLink>
    ) : (
      <span className="md-unlinked">{children}</span>
    )
  },
  img({ src, alt }) {
    const description = typeof alt === 'string' ? alt.trim() : ''
    const words = description ? `Image: ${description}` : 'Image'
    const to = typeof src === 'string' ? safeHref(src) : null
    return to ? <SafeLink to={to}>{words}</SafeLink> : <span className="md-image">{words}</span>
  },
  h1: 'h3',
  h2: 'h4',
  h3: 'h5',
  h4: 'h6',
  h5: 'h6',
  h6: 'h6',
  table({ children }) {
    return (
      <div className="md-table">
        <table>{children}</table>
      </div>
    )
  },
}

export const ChatMarkdown = memo(function ChatMarkdown({
  text,
  streaming = false,
}: {
  readonly text: string
  readonly streaming?: boolean
}) {
  return (
    <div className={streaming ? 'md md-streaming' : 'md'}>
      <Markdown
        remarkPlugins={PLUGINS}
        components={COMPONENTS}
        allowedElements={MARKDOWN_ELEMENTS}
        unwrapDisallowed
        urlTransform={urlTransform}
      >
        {text}
      </Markdown>
      {streaming ? <span className="caret" /> : null}
    </div>
  )
})
