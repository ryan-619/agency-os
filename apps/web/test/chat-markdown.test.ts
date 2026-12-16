/**
 * Formatted chat answers (2026-10-24): the agent's words are rendered as
 * Markdown — tables above all — and nothing a stranger's page could plant
 * through the model is followed or fetched: no raw HTML, no image, and a
 * link only to the web, a mail client or a page of this app.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ChatMarkdown, MARKDOWN_ELEMENTS } from '../src/components/chat/markdown'
import { SAFE_HREF_MAX, safeHref } from '../src/lib/safe-href'

// The suite compiles JSX with the classic runtime, as site-preview.test.ts says: the
// component calls `React.createElement` on a global at render time.
;(globalThis as { React?: typeof React }).React = React

const render = (text: string, streaming = false) =>
  renderToStaticMarkup(React.createElement(ChatMarkdown, { text, streaming }))

const source = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

/** Every tag name in a piece of markup. */
const tagsIn = (html: string) => new Set([...html.matchAll(/<([a-z][a-z0-9]*)\b/g)].map((m) => m[1]))

describe('safeHref', () => {
  it('follows the web and a mail client, normalised', () => {
    expect(safeHref('https://kumardental.in')).toEqual({ kind: 'external', href: 'https://kumardental.in/', mail: false })
    expect(safeHref('http://kumardental.in/contact?x=1#map')).toEqual({
      kind: 'external', href: 'http://kumardental.in/contact?x=1#map', mail: false,
    })
    expect(safeHref('HTTPS://KumarDental.IN/Path')).toEqual({ kind: 'external', href: 'https://kumardental.in/Path', mail: false })
    expect(safeHref('  https://kumardental.in  ')?.href).toBe('https://kumardental.in/')
    expect(safeHref('mailto:dr.kumar@kumardental.in')).toEqual({ kind: 'external', href: 'mailto:dr.kumar@kumardental.in', mail: true })
    expect(safeHref('MAILTO:a@b.in?subject=Hello%20there')?.kind).toBe('external')
  })

  it("follows this app's own pages, in the same tab", () => {
    expect(safeHref('/companies/kumardental.in')).toEqual({ kind: 'internal', href: '/companies/kumardental.in' })
    expect(safeHref('/approvals')).toEqual({ kind: 'internal', href: '/approvals' })
    expect(safeHref('/tasks?open=1#today')).toEqual({ kind: 'internal', href: '/tasks?open=1#today' })
    expect(safeHref('/')).toEqual({ kind: 'internal', href: '/' })
    expect(safeHref('/pipeline/../inbox')).toEqual({ kind: 'internal', href: '/inbox' })
  })

  it('refuses every other scheme', () => {
    for (const href of [
      'javascript:alert(1)',
      'JavaScript:alert(document.cookie)',
      ' javascript:alert(1)',
      'javascript://kumardental.in/%0Aalert(1)',
      'data:text/html,<script>alert(1)</script>',
      'data:image/png;base64,iVBORw0KGgo=',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'blob:https://kumardental.in/0b6e1c4e',
      'ftp://kumardental.in/',
      'ws://kumardental.in/',
      'tel:+918041234567',
      'sms:+918041234567',
      'intent://scan/#Intent;scheme=zxing;end',
      'chrome://settings',
    ]) {
      expect(safeHref(href), href).toBeNull()
    }
  })

  it('refuses another site dressed as a path, and a host dressed as ours', () => {
    for (const href of [
      '//evil.example/approvals',
      '///evil.example',
      '/\\evil.example',
      '\\\\evil.example',
      'https:\\\\evil.example',
      'https://myagencyos.in@evil.example/approvals',
      'https://user:pass@kumardental.in/',
      'https://',
      'http://',
      'https:',
      'mailto:',
    ]) {
      expect(safeHref(href), href).toBeNull()
    }
  })

  it('refuses a GET to an API route with the person’s cookie, however it is spelled', () => {
    for (const href of [
      '/api',
      '/api/export/companies',
      '/api/companies/abc/everywhere',
      '/companies/../api/export/companies',
      '/x/%2e%2e/api/export/consents',
      '/api?x=1',
    ]) {
      expect(safeHref(href), href).toBeNull()
    }
    // A page whose name merely begins the same way is a page.
    expect(safeHref('/apiary')?.kind).toBe('internal')
  })

  it('refuses a relative address, a fragment and a bare host', () => {
    for (const href of ['companies/kumardental.in', './approvals', '../inbox', '#top', '?q=1', 'www.kumardental.in', 'kumardental.in']) {
      expect(safeHref(href), href).toBeNull()
    }
  })

  it('refuses anything carrying a character that changes what the browser reads', () => {
    for (const href of [
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      'https://kumar\u0000dental.in',
      'https://kumardental.in/‮exe.txt',
      'https://kumar​dental.in',
      'https://kumar dental.in',
      'https://kumardental.in/ x',
      '/companies/kumar dental.in',
      '/companies\\kumardental.in',
    ]) {
      expect(safeHref(href), JSON.stringify(href)).toBeNull()
    }
  })

  it('refuses nothing at all, and an address past its limit', () => {
    expect(safeHref('')).toBeNull()
    expect(safeHref('   ')).toBeNull()
    expect(safeHref(null)).toBeNull()
    expect(safeHref(undefined)).toBeNull()
    expect(safeHref(`https://kumardental.in/${'a'.repeat(SAFE_HREF_MAX)}`)).toBeNull()
    expect(safeHref(`https://kumardental.in/${'a'.repeat(SAFE_HREF_MAX - 40)}`)?.kind).toBe('external')
  })

  it('reads its own answer the same way again', () => {
    for (const href of [
      'https://kumardental.in', 'HTTPS://KumarDental.IN/a b'.replace(' ', '%20'), 'mailto:a@b.in',
      '/companies/kumardental.in', '/pipeline/../inbox?x=1#y', 'https://例え.jp/パス',
    ]) {
      const once = safeHref(href)
      expect(once, href).not.toBeNull()
      expect(safeHref(once!.href), href).toEqual(once)
    }
  })
})

describe('ChatMarkdown', () => {
  it('renders a table — the operator’s ask — inside a box that scrolls sideways', () => {
    const html = render(
      [
        'Three qualified companies:',
        '',
        '| Company | Score | Next step |',
        '|---|---:|---|',
        '| kumardental.in | 72 | Draft an opener |',
        '| rentman.io | 64 | not known |',
        '| acme.in | 58 | Re-scan |',
      ].join('\n'),
    )
    expect(html).toContain('<p>Three qualified companies:</p>')
    expect(html).toContain('<div class="md-table"><table><thead><tr><th>Company</th>')
    expect(html).toContain('<th style="text-align:right">Score</th>')
    expect(html).toContain('<td>kumardental.in</td><td style="text-align:right">72</td><td>Draft an opener</td>')
    expect(html).toContain('<td>not known</td>')
    expect(html.match(/<tr>/g)).toHaveLength(4)
    expect(html).not.toContain('|---')
  })

  it('renders lists, emphasis, quotes, rules and code', () => {
    const html = render(
      [
        '- one', '- **two**', '- _three_ and ~~four~~', '', '1. first', '2. second', '', '> quoted', '', '---', '',
        'Inline `get_pipeline` code.', '', '```ts', 'const a = 1 < 2', '```', '', '- [x] done', '- [ ] open',
      ].join('\n'),
    )
    expect(html).toContain('<ul>\n<li>one</li>\n<li><strong>two</strong></li>\n<li><em>three</em> and <del>four</del></li>\n</ul>')
    expect(html).toContain('<ol>\n<li>first</li>\n<li>second</li>\n</ol>')
    expect(html).toContain('<blockquote>\n<p>quoted</p>\n</blockquote>')
    expect(html).toContain('<hr/>')
    expect(html).toContain('<code>get_pipeline</code>')
    expect(html).toContain('<pre><code class="language-ts">const a = 1 &lt; 2\n</code></pre>')
    expect(html).toContain('<input type="checkbox" disabled="" checked=""/>')
    expect(html).toContain('class="contains-task-list"')
  })

  it('moves headings below the page’s own, and keeps a single newline a line break', () => {
    const html = render('# Today\n\n## Replies\n\n### One\n\n#### Two\n\nLine one\nLine two')
    expect(html).toContain('<h3>Today</h3>')
    expect(html).toContain('<h4>Replies</h4>')
    expect(html).toContain('<h5>One</h5>')
    expect(html).toContain('<h6>Two</h6>')
    expect(html).not.toMatch(/<h[12]\b/)
    expect(html).toContain('<p>Line one<br/>\nLine two</p>')
  })

  it('opens the web in a new tab, a mail client as itself, and this app in the same tab', () => {
    const html = render(
      '[their site](https://kumardental.in) · [write](mailto:dr.kumar@kumardental.in) · [Approvals](/approvals) · ' +
        '[the company](/companies/kumardental.in) · https://rentman.io/pricing · www.acme.in',
    )
    expect(html).toContain('<a href="https://kumardental.in/" target="_blank" rel="noopener noreferrer nofollow" class="md-ext">their site</a>')
    expect(html).toContain('<a href="mailto:dr.kumar@kumardental.in" rel="noopener noreferrer nofollow">write</a>')
    expect(html).toContain('<a href="/approvals">Approvals</a>')
    expect(html).toContain('<a href="/companies/kumardental.in">the company</a>')
    // GFM's bare addresses are links too, through the same check.
    expect(html).toContain('<a href="https://rentman.io/pricing" target="_blank" rel="noopener noreferrer nofollow" class="md-ext">https://rentman.io/pricing</a>')
    expect(html).toContain('<a href="http://www.acme.in/" target="_blank"')
  })

  it('shows a refused link as its words, with no address on the page', () => {
    for (const href of [
      'javascript:alert(1)', 'data:text/html,hi', 'vbscript:msgbox(1)', '//evil.example', '/api/export/companies',
      'https://myagencyos.in@evil.example', '#top', 'companies/x',
    ]) {
      const html = render(`Open [the page](${href}) now.`)
      expect(html, href).toContain('<span class="md-unlinked">the page</span>')
      expect(html, href).not.toContain('<a')
      expect(html, href).not.toContain('href')
    }
    // A reference-style link and an autolink go through the same check.
    const ref = render('[click][x]\n\n[x]: javascript:alert(1)')
    expect(ref).toContain('<span class="md-unlinked">click</span>')
    expect(ref).not.toContain('href')
    const auto = render('<javascript:alert(1)>')
    expect(auto).not.toContain('href')
  })

  it('never draws an image — its alt text, linked only where a link would be', () => {
    const planted = render('![our logo](https://tracker.example/p.png?who=you) and ![](https://tracker.example/q.gif)')
    expect(planted).not.toContain('<img')
    expect(planted).not.toContain('preload')
    expect(planted).toContain('<a href="https://tracker.example/p.png?who=you" target="_blank" rel="noopener noreferrer nofollow" class="md-ext">Image: our logo</a>')
    expect(planted).toContain('>Image</a>')
    const scripted = render('![x](javascript:alert(1)) ![y][r]\n\n[r]: data:image/png;base64,AAAA')
    expect(scripted).not.toContain('<img')
    expect(scripted).not.toContain('href')
    expect(scripted).toContain('<span class="md-image">Image: x</span>')
    expect(scripted).toContain('<span class="md-image">Image: y</span>')
  })

  it('shows HTML in the text as text, never as markup', () => {
    const html = render(
      [
        '<script>alert(1)</script>',
        '',
        'Inline <b>bold</b>, <img src=x onerror=alert(1)> and <a href="javascript:alert(1)">a link</a>.',
        '',
        '<iframe src="https://evil.example"></iframe>',
        '',
        '<details open><summary>hi</summary></details>',
      ].join('\n'),
    )
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&lt;b&gt;bold&lt;/b&gt;')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('&lt;iframe')
    for (const tag of ['script', 'b', 'img', 'a', 'iframe', 'details', 'summary']) {
      expect(tagsIn(html).has(tag), tag).toBe(false)
    }
    // The words of the HTML are there, escaped; no attribute of it is.
    expect(html).toContain('&lt;a href=&quot;javascript:alert(1)&quot;&gt;a link&lt;/a&gt;')
    expect(html).not.toMatch(/<[a-z][^>]*\s(?:href|src|onerror|open)=/)
  })

  it('makes only the elements it allows, footnotes included', () => {
    const allowed = new Set([...MARKDOWN_ELEMENTS.filter((t) => !/^h[12]$/.test(t)), 'div', 'span'])
    const html = render(
      [
        '# H', 'Text with a note.[^1] **b** _i_ ~~s~~ `c`', '', '| a | b |', '|---|---|', '| 1 | 2 |', '',
        '- [ ] task', '> q', '', '```', 'code', '```', '', '---', '', '![img](https://x.example/i.png)',
        '[link](https://x.example) [ref][r] <https://y.example>', '', '[r]: /inbox', '', '[^1]: The note.',
      ].join('\n'),
    )
    for (const tag of tagsIn(html)) expect(allowed.has(tag!), tag).toBe(true)
  })

  it('renders every prefix of an answer as it streams, with the caret last', () => {
    const answer = [
      'Two replies wait, and **kumardental.in** is the one to answer first.',
      '',
      '| Company | Reply | Next step |',
      '|---|---|---|',
      '| kumardental.in | "Call me next week" | [Answer it](/inbox) |',
      '| rentman.io | auto-reply | not known |',
      '',
      '```',
      'still open',
    ].join('\n')
    for (let i = 0; i <= answer.length; i += 1) {
      const html = render(answer.slice(0, i), true)
      expect(html.startsWith('<div class="md md-streaming">'), String(i)).toBe(true)
      expect(html.endsWith('<span class="caret"></span></div>'), String(i)).toBe(true)
    }
    // A table whose delimiter row is still arriving is its words until the row is whole.
    const half = render('| Company | Score |\n|---', true)
    expect(half).not.toContain('<table')
    expect(half).toContain('| Company | Score |')
    const whole = render('| Company | Score |\n|---|---|\n| kumardental.in', true)
    expect(whole).toContain('<table>')
    expect(whole).toContain('<td>kumardental.in</td><td></td>')
    // An unclosed fence runs to the end of what has arrived.
    expect(render('Here:\n\n```ts\nconst a = 1', true)).toContain('<pre><code class="language-ts">const a = 1\n</code></pre>')
    // Once the answer is finished, the caret goes.
    const done = render(answer, false)
    expect(done.startsWith('<div class="md">')).toBe(true)
    expect(done).not.toContain('caret')
  })

  it('renders nothing for no words, without failing', () => {
    expect(render('')).toBe('<div class="md"></div>')
    expect(render('', true)).toBe('<div class="md md-streaming"><span class="caret"></span></div>')
  })
})

describe('the wiring', () => {
  it('renders the agent’s words through ChatMarkdown and the person’s as typed', () => {
    const panel = source('../src/components/chat/panel.tsx')
    const view = panel.slice(panel.indexOf('function TextView'), panel.indexOf('function ToolCard'))
    expect(view).toMatch(/if \(block\.role === 'user'\) \{[\s\S]*?<div className="msg msg-user">\s*\{block\.text\}/)
    expect(view).toMatch(/<div className="msg msg-agent">\s*<ChatMarkdown text=\{block\.text\} streaming=\{block\.streaming\} \/>/)
  })

  it('passes no rehype plugin, no HTML and no permissive URL rule', () => {
    const md = source('../src/components/chat/markdown.tsx')
    expect(md).not.toMatch(/rehype-raw|rehypePlugins|dangerouslySetInnerHTML|skipHtml|defaultUrlTransform/)
    expect(md).toMatch(/urlTransform=\{urlTransform\}/)
    expect(md).toMatch(/allowedElements=\{MARKDOWN_ELEMENTS\}/)
    // The repo's rule for a module a test imports.
    for (const file of [md, source('../src/lib/safe-href.ts')]) {
      expect(file).not.toMatch(/^import [^\n]*'(?:@\/[^']*|server-only)'/m)
    }
  })

  it('styles answers from the design tokens, with tables that scroll on their own', () => {
    const css = source('../src/app/globals.css')
    const start = css.indexOf('/* Formatted chat answers (2026-10-24)')
    const block = css.slice(start, css.indexOf('/* Tool cards', start))
    expect(start).toBeGreaterThan(-1)
    expect(block).toMatch(/\.md-table \{[^}]*overflow-x: auto/)
    expect(block).toMatch(/\.md-table \{[^}]*max-width: 100%/)
    expect(block).toMatch(/\.md pre \{[^}]*overflow: auto/)
    expect(block).toMatch(/\.md-table tbody tr:nth-child\(even\)/)
    // Tokens, never a literal colour, so light and dark both read.
    expect(block).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i)
    expect(block).not.toMatch(/prefers-color-scheme/)
  })

  it('never hides a table in the chat log until the window scrolls to it', () => {
    const motion = source('../src/components/motion/motion-root.tsx')
    expect(motion).toContain("export const OWN_SCROLLER_SELECTOR = '.chat-log'")
    expect(motion).toMatch(/!el\.closest\(OWN_SCROLLER_SELECTOR\)/)
  })
})
