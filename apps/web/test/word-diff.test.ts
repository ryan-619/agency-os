/**
 * The word diff behind "Show what changed" on /approvals (0031): it rebuilds
 * both texts exactly, reads removals before additions, counts words and not
 * spaces, never splits a character, and past its cap shows the changed
 * stretch whole and says so.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { WORD_DIFF_MAX_CELLS, wordDiff, type WordDiff } from '../src/lib/word-diff'

const rebuild = (d: WordDiff, side: 'removed' | 'added'): string =>
  d.segments.filter((s) => s.kind === 'same' || s.kind === side).map((s) => s.text).join('')

/** A small seeded generator, so a failure names a case that can be run again. */
function seeded(seed: number): () => number {
  let x = seed >>> 0 || 1
  return () => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) / 0x100000000
  }
}

const PIECES = ['Hi', 'your', 'homepage', 'sends', 'no', 'policy', '—', '🙂', '漢字', 'Rao,', ' ', '  ', '\n', '\n\n', '\t']

function randomText(rand: () => number, length: number): string {
  let out = ''
  for (let i = 0; i < length; i += 1) out += PIECES[Math.floor(rand() * PIECES.length)]
  return out
}

describe('wordDiff', () => {
  it('reads identical texts as one unchanged stretch', () => {
    expect(wordDiff('Hi there,\nall fine.', 'Hi there,\nall fine.')).toEqual({
      segments: [{ kind: 'same', text: 'Hi there,\nall fine.' }],
      added: 0,
      removed: 0,
      exact: true,
    })
  })

  it('rebuilds both texts exactly, over seeded random words, spaces, line breaks, emoji and CJK', () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const rand = seeded(seed)
      const before = randomText(rand, Math.floor(rand() * 40))
      const after = randomText(rand, Math.floor(rand() * 40))
      const d = wordDiff(before, after)
      expect(d.exact, `seed ${seed}`).toBe(true)
      expect(rebuild(d, 'removed'), `seed ${seed}`).toBe(before)
      expect(rebuild(d, 'added'), `seed ${seed}`).toBe(after)
    }
  })

  it('keeps a common start and end as they are, and reads a removal before the addition in its place', () => {
    const d = wordDiff('Hi, your homepage sends no policy.', 'Hi, your site sends no policy.')
    expect(d.segments).toEqual([
      { kind: 'same', text: 'Hi, your ' },
      { kind: 'removed', text: 'homepage' },
      { kind: 'added', text: 'site' },
      { kind: 'same', text: ' sends no policy.' },
    ])
    expect(d).toMatchObject({ added: 1, removed: 1 })
  })

  it('folds a lone space between two changes into both runs', () => {
    expect(wordDiff('a b c', 'x y z').segments).toEqual([
      { kind: 'removed', text: 'a b c' },
      { kind: 'added', text: 'x y z' },
    ])
  })

  it('counts words, never whitespace — and a change of spacing alone is no words at all', () => {
    expect(wordDiff('one two', 'one  three four')).toMatchObject({ added: 2, removed: 1 })
    const spacing = wordDiff('one two', 'one\ntwo')
    expect(spacing).toMatchObject({ added: 0, removed: 0, exact: true })
    expect(spacing.segments.some((s) => s.kind !== 'same')).toBe(true)
  })

  it('reads a CRLF as a line break, and either side may be empty', () => {
    expect(wordDiff('a\r\nb', 'a\nb').segments).toEqual([{ kind: 'same', text: 'a\nb' }])
    expect(wordDiff('', 'new words')).toMatchObject({ segments: [{ kind: 'added', text: 'new words' }], added: 2, removed: 0 })
    expect(wordDiff('old words', '')).toMatchObject({ segments: [{ kind: 'removed', text: 'old words' }], added: 0, removed: 2 })
    expect(wordDiff('', '')).toEqual({ segments: [], added: 0, removed: 0, exact: true })
  })

  it('never splits a surrogate pair', () => {
    const d = wordDiff('hello 🙂 there', 'hello 🙃 there')
    for (const s of d.segments) expect(s.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    expect(d.segments.filter((s) => s.kind !== 'same').map((s) => s.text)).toEqual(['🙂', '🙃'])
  })

  it('shows a middle too long to compare word by word whole, says so, and still rebuilds both', () => {
    const words = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ')
    // 1,001 tokens a side and nothing in common: over the cap.
    const before = `Start ${words('a', 501)} end.`
    const after = `Start ${words('b', 501)} end.`
    const d = wordDiff(before, after)
    expect(1001 * 1001).toBeGreaterThan(WORD_DIFF_MAX_CELLS)
    expect(d.exact).toBe(false)
    expect(rebuild(d, 'removed')).toBe(before)
    expect(rebuild(d, 'added')).toBe(after)
    expect(d.segments.map((s) => s.kind)).toEqual(['same', 'removed', 'added', 'same'])
  })

  it('is safe to import from a client component and from a test', () => {
    const source = readFileSync(fileURLToPath(new URL('../src/lib/word-diff.ts', import.meta.url)), 'utf8')
    expect(source).not.toMatch(/import\s+['"]server-only['"]/)
    expect(source).not.toMatch(/from ['"]@\//)
    expect(source).not.toMatch(/^import /m)
  })
})
