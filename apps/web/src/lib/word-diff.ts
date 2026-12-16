/**
 * A word-level diff, for one card on /approvals (0031): what the assistant
 * changed in an enrolment opener, from the template it was written from.
 *
 * Pure and client-safe — it runs in the browser, and only when a person
 * opens the diff. No `server-only` and no `@/` import: `test/word-diff.test.ts`
 * imports it.
 *
 * Whitespace runs are tokens of their own, so the diff rebuilds both texts
 * exactly (`same` + `removed` is the template, `same` + `added` the words
 * now) and a line break the model added shows. A token is a run of
 * non-whitespace, so a surrogate pair is never split. The common start and
 * end are taken off first; what is left is compared by the longest common
 * subsequence in a `Uint16Array` of at most `WORD_DIFF_MAX_CELLS` cells
 * (2 MB), which a realistic polish (about 360 × 575 tokens) and an edit up to
 * 4,000 characters both fit; past it the changed stretch is shown whole,
 * one removed run and one added run, and `exact` says so.
 */

export interface DiffSegment {
  readonly kind: 'same' | 'added' | 'removed'
  readonly text: string
}

export interface WordDiff {
  readonly segments: readonly DiffSegment[]
  /** Words (non-whitespace tokens) added and removed — whitespace is never counted. */
  readonly added: number
  readonly removed: number
  /** False when the middle was too long to compare word by word, and is shown whole. */
  readonly exact: boolean
}

/** The most cells the comparison table may hold. Every count fits a Uint16 below it. */
export const WORD_DIFF_MAX_CELLS = 1_000_000

const TOKEN = /\s+|\S+/g
const WHITESPACE = /^\s+$/

function tokensOf(s: string): string[] {
  return s.replace(/\r\n?/g, '\n').match(TOKEN) ?? []
}

interface Op {
  readonly kind: DiffSegment['kind']
  readonly text: string
}

/** Each run of changes as its removals first, then its additions — the order a reader expects. */
function grouped(ops: readonly Op[]): Op[] {
  const out: Op[] = []
  let removed: Op[] = []
  let added: Op[] = []
  const flush = (): void => {
    out.push(...removed, ...added)
    removed = []
    added = []
  }
  for (const op of ops) {
    if (op.kind === 'same') {
      flush()
      out.push(op)
    } else if (op.kind === 'removed') removed.push(op)
    else added.push(op)
  }
  flush()
  return out
}

export function wordDiff(before: string, after: string): WordDiff {
  const a = tokensOf(before)
  const b = tokensOf(after)

  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1
  const am = a.slice(start, a.length - end)
  const bm = b.slice(start, b.length - end)

  const ops: Op[] = a.slice(0, start).map((text) => ({ kind: 'same', text }))
  let exact = true
  const n = am.length
  const m = bm.length
  if (n * m > WORD_DIFF_MAX_CELLS) {
    exact = false
    for (const text of am) ops.push({ kind: 'removed', text })
    for (const text of bm) ops.push({ kind: 'added', text })
  } else if (n > 0 || m > 0) {
    // lcs[i * (m + 1) + j]: the longest common subsequence of am[i..] and bm[j..].
    const w = m + 1
    const lcs = new Uint16Array((n + 1) * w)
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        lcs[i * w + j] = am[i] === bm[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        ops.push({ kind: 'same', text: am[i]! })
        i += 1
        j += 1
      } else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) {
        ops.push({ kind: 'removed', text: am[i]! })
        i += 1
      } else {
        ops.push({ kind: 'added', text: bm[j]! })
        j += 1
      }
    }
    for (; i < n; i += 1) ops.push({ kind: 'removed', text: am[i]! })
    for (; j < m; j += 1) ops.push({ kind: 'added', text: bm[j]! })
  }
  for (const text of a.slice(a.length - end)) ops.push({ kind: 'same', text })

  let added = 0
  let removed = 0
  for (const op of ops) {
    if (op.kind !== 'same' && !WHITESPACE.test(op.text)) {
      if (op.kind === 'added') added += 1
      else removed += 1
    }
  }

  // A lone space kept between two changes reads as noise ("a b c" → "x y z"
  // would alternate word, space, word): it is folded into both runs.
  const first = grouped(ops)
  const folded: Op[] = []
  for (let k = 0; k < first.length; k += 1) {
    const op = first[k]!
    const between = k > 0 && k < first.length - 1 && first[k - 1]!.kind !== 'same' && first[k + 1]!.kind !== 'same'
    if (op.kind === 'same' && between && WHITESPACE.test(op.text)) {
      folded.push({ kind: 'removed', text: op.text }, { kind: 'added', text: op.text })
    } else folded.push(op)
  }

  const segments: DiffSegment[] = []
  for (const op of grouped(folded)) {
    const last = segments[segments.length - 1]
    if (last && last.kind === op.kind) segments[segments.length - 1] = { kind: op.kind, text: last.text + op.text }
    else segments.push({ kind: op.kind, text: op.text })
  }
  return { segments, added, removed, exact }
}
