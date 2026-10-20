/**
 * What a person asked the assistant to remember (0030) — the pure rules.
 *
 * A memory is one line in the person's OWN words, about how they work —
 * "I prefer short emails under 120 words", "we trade as Accemy" — saved for
 * their own chats and nobody else's. The worker reads it at the start of
 * each of their later turns, after the playbook, as a description: never a
 * rule, never evidence about anybody, never consent and never an opt-out.
 * Team-wide facts stay where they already live, in the playbook an owner
 * edits on Settings → Assistant.
 *
 * So the rules here are about what a memory must NOT carry, each refused
 * with a sentence naming where the thing belongs instead:
 *
 *  - an email address, a phone number or a link. Memories are system-prompt
 *    text, which the conversation's ledger never reads, so a memory can never
 *    make an address count as "shown" (0029) — and the model would otherwise
 *    read one in its own instructions, try to store it, and be refused in a
 *    loop. The readers are the ones the true-data checks and the DLT rule
 *    already use (`findEmailsIn`, `findPhonesIn` with India's default,
 *    `textHasLink`), so the two can never disagree about what each is — run
 *    on the NFKC form as well as the stored one, because a full-width
 *    "ａｒｙａｎ＠ａｃｃｅｍｙ．ｉｎ" or "９８７６５ ４３２１０" reads as ASCII to the
 *    model and to `saidIn`, and to none of the readers until it is folded.
 *  - a request not to contact somebody. Nothing that sends reads a memory: a
 *    "never call Dr Kumar" saved here would be a promise nothing keeps. It is
 *    read on the FOLDED text, so a curly "don’t email" is caught as well, and
 *    widely — a negation and a contact verb up to two words apart ("don't
 *    ever call", "never send Ravi anything", "asked us not to email him"),
 *    "no more emails", "left alone", "follow up", "pitch … again", "take
 *    them off the list" — because a false refusal costs a sentence pointing
 *    at the suppression list, and a missed one is an opt-out nobody recorded.
 *  - a control or invisible formatting character (`\p{Cc}`, `\p{Cf}`), read
 *    AFTER normalising — which already collapses every `\s` run, line breaks
 *    included — so what is left is NUL, NEL, a bidi override or a zero-width
 *    character: nothing that could forge a prompt line or reorder the words
 *    on the page.
 *
 * The database's CHECKs (0030) hold only bounds, trimming and no-control;
 * what is refused here is a strict superset of each, so a text this accepts
 * never meets a constraint and a 500.
 */
import { findEmailsIn, findPhonesIn } from './contact-evidence.js'
import { textHasLink } from './dlt.js'

/** The shortest a memory may be, in code points — as Postgres counts. */
export const MEMORY_TEXT_MIN = 6
/** The longest a memory may be, in code points: every one is sent with every message. */
export const MEMORY_TEXT_MAX = 240
/** The most memories one person keeps. */
export const MEMORY_PER_PERSON_MAX = 20

/** One saved memory as the prompt reads it: the words, and the UTC day it was saved (YYYY-MM-DD). */
export interface MemoryLine {
  readonly text: string
  readonly savedOn: string
}

/**
 * One pair of quotation marks around the WHOLE text — the model quoting the
 * person, or a person typing a memory "in quotes" on the page — and the pairs
 * it may be. A mark of the pair inside the words means the quotes are the
 * person's own (`"Dr" Rao likes "mornings"`) and they stay, except a closing
 * single mark between two letters, which is an apostrophe ("don’t").
 */
const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['«', '»']]
const LETTER = /\p{L}/u

function unquoteWhole(t: string): string {
  for (const [open, close] of QUOTE_PAIRS) {
    if (t.length < 2 || !t.startsWith(open) || !t.endsWith(close)) continue
    const inner = t.slice(open.length, t.length - close.length)
    let alone = true
    for (let i = 0; i < inner.length && alone; i += 1) {
      const ch = inner[i]
      if (ch !== open && ch !== close) continue
      const apostrophe =
        ch === close && (close === "'" || close === '’') && LETTER.test(inner[i - 1] ?? '') && LETTER.test(inner[i + 1] ?? '')
      if (!apostrophe) alone = false
    }
    if (alone) return inner.trim()
  }
  return t
}

/**
 * NFC, every whitespace run one space, the ends trimmed, and one pair of
 * quotation marks around the whole of it taken off. What is stored — by
 * `memorySave` for a chat and the page alike, so a memory typed
 * `"Sign off as Aryan"` is stored, rendered and forgotten as the words.
 */
export function normaliseMemoryText(s: string): string {
  return unquoteWhole(s.normalize('NFC').replace(/\s+/g, ' ').trim())
}

const SINGLE_QUOTES = /[‘’‚‛′`´]/g
const DOUBLE_QUOTES = /[“”„‟″]/g

/**
 * The form two texts are compared in: NFKC, lower case, curly quotes and
 * apostrophes made straight, whitespace collapsed. Never stored.
 */
export function foldMemoryText(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(SINGLE_QUOTES, "'").replace(DOUBLE_QUOTES, '"').replace(/\s+/g, ' ').trim()
}

/** A letter, a digit or a combining mark: what makes a match part of a longer word. */
const WORDLIKE_END = /[\p{L}\p{N}\p{M}]$/u
const WORDLIKE_START = /^[\p{L}\p{N}\p{M}]/u
/** Punctuation a person ends a sentence with, left off before the words are looked for. */
const TRAILING_PUNCTUATION = /[.,;:!?…]+$/u

/** Whitespace that breaks a line: kept apart while a message is folded, because it ends a clause. */
const LINE_BREAK = /[\n\r\v\f\u2028\u2029]/

/**
 * `foldMemoryText(message)`, and where in it a space stands for a run of
 * whitespace that held a line break — the same text, character for
 * character, so a needle folded the other way finds the same places.
 */
function foldMarkingBreaks(s: string): { readonly text: string; readonly breaks: ReadonlySet<number> } {
  const folded = s.normalize('NFKC').toLowerCase().replace(SINGLE_QUOTES, "'").replace(DOUBLE_QUOTES, '"')
  const breaks = new Set<number>()
  let text = ''
  let inRun = false
  let runBreaks = false
  for (const ch of folded) {
    if (/\s/.test(ch)) {
      inRun = true
      runBreaks ||= LINE_BREAK.test(ch)
      continue
    }
    if (inRun && text !== '') {
      if (runBreaks) breaks.add(text.length)
      text += ' '
    }
    inRun = false
    runBreaks = false
    text += ch
  }
  return { text, breaks }
}

/** What ends a sentence, so whatever follows starts one. NFKC has made "…" three full stops. */
const SENTENCE_END: ReadonlySet<string> = new Set(['.', '!', '?'])
/** Marks after which a clause starts, or before which one ends. */
const CLAUSE_MARK: ReadonlySet<string> = new Set([';', ':', '—', '–'])
const OPENERS: ReadonlySet<string> = new Set(['"', '(', '[', '«'])
const CLOSERS: ReadonlySet<string> = new Set(['"', ')', ']', '»'])

/**
 * Words that set up what follows as the thing to remember — "remember (that)",
 * "remember to", "note that", "keep in mind", "from now on", "going forward",
 * "in future" — ending where the words to remember begin.
 */
const CUE = /(?:(?:remember|note|keep in mind|bear in mind)(?: that| to)?|from now on|going forward|in (?:the )?future)[,:]?$/u
/** A please before the words, or after them, which a memory may leave off. */
const POLITE_BEFORE = /(?:please|pls|plz|kindly)$/u
const POLITE_AFTER = /^(?:please|pls|plz|thanks|thank you|thx|ok|okay|cheers)(?:$|[^\p{L}\p{N}'])/u
/** The last word of what stands before a clause, when it turns the clause around: "never", "don't", "not". */
const NEGATED = /(?:^|[^\p{L}\p{N}'])(?:never|not|no|nor|cannot|without|avoid|stop|forget|\p{L}+n't|dont|doesnt|didnt|wont|cant|shouldnt|mustnt|isnt|arent)['"(\[«\s]*$/u
/** The same words anywhere in what it is asked of, not only last: "never SAY …", "do not use THE PHRASE …". */
const NEGATED_ANYWHERE = /(?:^|[^\p{L}\p{N}'])(?:never|not|no|nor|cannot|without|avoid|stop|forget|\p{L}+n't|dont|doesnt|didnt|wont|cant|shouldnt|mustnt|isnt|arent)(?:$|[^\p{L}\p{N}'])/u

/** What a quote, a colon or a dash may be negated from: the sentence it stands in, back to its end or a semicolon. */
const SENTENCE_BOUNDS: ReadonlySet<string> = new Set([...SENTENCE_END, ';'])
/** What a cue ("from now on,") may be negated from: its own clause, back to any mark that starts one. */
const CLAUSE_BOUNDS: ReadonlySet<string> = new Set([...SENTENCE_END, ...CLAUSE_MARK])

/**
 * What stands before `at`, back to the nearest of `bounds`, a line break, a
 * spaced hyphen when `hyphens` (a dash typed as one), or the message's start.
 */
function leadIn(hay: string, breaks: ReadonlySet<number>, at: number, bounds: ReadonlySet<string>, hyphens: boolean): string {
  let from = at
  while (from > 0) {
    const ch = hay[from - 1]!
    if (bounds.has(ch) || breaks.has(from - 1)) break
    if (hyphens && ch === '-' && hay[from] === ' ' && (from === 1 || hay[from - 2] === ' ')) break
    from -= 1
  }
  return hay.slice(from, at)
}

/** Whether the match ending at `at` stands after something that is not part of a longer word. */
function standsAfter(hay: string, at: number): boolean {
  return !WORDLIKE_END.test(hay.slice(Math.max(0, at - 2), at))
}

/**
 * Whether the words starting at `at` start a clause of the message: its
 * start, a line break, the end of a sentence, a colon, a semicolon, a dash or
 * an opening quote — and then never after a negation ("never: tell…") — or
 * words that set up what to remember ("remember that", "from now on,"),
 * themselves not negated ("don't remember that…"). A "please" between them
 * and the words is passed over once.
 */
function opensAClause(hay: string, breaks: ReadonlySet<number>, at: number): boolean {
  let end = at
  for (let pass = 0; pass < 2; pass += 1) {
    let spaced = false
    if (end > 0 && hay[end - 1] === ' ') {
      if (breaks.has(end - 1)) return true
      spaced = true
      end -= 1
    }
    if (end === 0) return true
    const ch = hay[end - 1]!
    if (SENTENCE_END.has(ch)) return true
    const standing =
      CLAUSE_MARK.has(ch) ||
      OPENERS.has(ch) ||
      (ch === '-' && spaced && (end === 1 || hay[end - 2] === ' ')) ||
      (ch === "'" && (end === 1 || hay[end - 2] === ' '))
    // A semicolon ends the clause before it, so only a negation right before
    // it turns this one around ("…; we only look at public pages" stands).
    // A quote, a colon or a dash is what the sentence before it introduces —
    // "Never say “…”", "Never do this: …", "Things we never do — …" — so a
    // negation ANYWHERE in that sentence turns it around (review, 2026-10-20).
    if (standing) {
      return ch === ';'
        ? !NEGATED.test(hay.slice(0, end - 1))
        : !NEGATED_ANYWHERE.test(leadIn(hay, breaks, end - 1, SENTENCE_BOUNDS, false))
    }
    const before = hay.slice(0, end)
    const cue = CUE.exec(before)
    if (cue && standsAfter(hay, cue.index) && (spaced || /[,:]$/.test(cue[0]))) {
      // "Never, from now on, tell…": a negation anywhere in the cue's own clause.
      return !NEGATED_ANYWHERE.test(leadIn(hay, breaks, cue.index, CLAUSE_BOUNDS, true))
    }
    const polite = pass === 0 && spaced ? POLITE_BEFORE.exec(before) : null
    if (!polite || !standsAfter(hay, polite.index)) return false
    end = polite.index
  }
  return false
}

/**
 * Whether the words ending at `end` end a clause of the message: its end, a
 * line break, sentence punctuation, a colon, a semicolon, a dash or a closing
 * quote — or only a "please", a "thanks" or an "ok" after them. Never a
 * comma before more words, nor an opening bracket: "approve every draft,
 * after reading it" does not end at "draft".
 */
function closesAClause(hay: string, breaks: ReadonlySet<number>, end: number): boolean {
  let at = end
  let spaced = false
  if (hay[at] === ' ') {
    if (breaks.has(at)) return true
    spaced = true
    at += 1
  }
  if (at >= hay.length) return true
  const ch = hay[at]!
  if (SENTENCE_END.has(ch) || CLAUSE_MARK.has(ch) || CLOSERS.has(ch)) return true
  if (ch === '-' && spaced && (at + 1 >= hay.length || hay[at + 1] === ' ')) return true
  if (ch === "'" && (at + 1 >= hay.length || !WORDLIKE_START.test(hay.slice(at + 1)))) return true
  if (ch === ',') return POLITE_AFTER.test(hay.slice(at + 1).trimStart())
  return spaced && POLITE_AFTER.test(hay.slice(at))
}

/** The folded needle `text` is looked for as: its trailing punctuation off. */
function needleOf(text: string): string {
  return foldMemoryText(text).replace(TRAILING_PUNCTUATION, '').trim()
}

/**
 * How two memories are told apart when one is named by its words
 * (`delete_memory`): normalised as stored, every pair of quotation marks
 * around the whole taken off — the prompt's own “…” around a memory that
 * kept its quotes, copied back with it — folded, the last punctuation off.
 * Never stored, so taking off more than `normaliseMemoryText` does costs
 * nothing.
 */
export function memoryWordingKey(s: string): string {
  let t = normaliseMemoryText(s)
  for (let next = unquoteWhole(t); next !== t; next = unquoteWhole(t)) t = next
  return foldMemoryText(t).replace(TRAILING_PUNCTUATION, '').trim()
}

/**
 * Whether `text` appears in `message` as words of its own at all — through
 * case, spacing, line breaks and curly quotes — whether or not it is the
 * whole of a clause. Only what a refusal says is decided by this; `saidIn`
 * decides what is saved.
 */
export function appearsIn(message: string, text: string): boolean {
  const needle = needleOf(text)
  if (needle === '') return false
  const hay = foldMemoryText(message)
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) {
    const after = hay.slice(at + needle.length, at + needle.length + 2)
    if (standsAfter(hay, at) && !WORDLIKE_START.test(after)) return true
  }
  return false
}

/**
 * Whether `text` is something the person SAID in `message`: their own words —
 * through case, spacing, line breaks and curly quotes, its trailing
 * punctuation left off — standing as a whole clause of theirs, from where
 * it starts to where it ends (`opensAClause`, `closesAClause`). A span of
 * their words is not enough: "tell a prospect we tested their systems" is a
 * span of "Never tell a prospect we tested their systems", and saying the
 * opposite of what they typed in their own words is the thing a page that
 * asks the model to "remember …" would try. A paraphrase is never a match,
 * and "never pitch pharma" is not said by a message about "pharmacies".
 */
export function saidIn(message: string, text: string): boolean {
  const needle = needleOf(text)
  if (needle === '') return false
  const { text: hay, breaks } = foldMarkingBreaks(message)
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) {
    if (opensAClause(hay, breaks, at) && closesAClause(hay, breaks, at + needle.length)) return true
  }
  return false
}

/**
 * A request not to contact somebody, on the folded text. A negation — never,
 * not, don't, stop, avoid, no longer and their spellings — then, at most two
 * words on ("don't ever call", "never send Ravi anything", "not to email
 * him"), a way of reaching somebody in any of its forms ("stop texting",
 * "never calling"); "no more" or "no further" before one ("no more emails"),
 * or "no" before a message or a call ("no follow-ups for Ravi");
 * "left alone", "leave … alone", "do not disturb", "follow up" and "pitch …
 * again" after a negation; "take … off", "remove … from" or "skip … in" a
 * list, a campaign or a sequence, in any tense and with nothing between
 * ("asked to be removed from our list", "taken off the campaign" — review,
 * 2026-10-20); and the words of the list itself. "never pitch
 * pharma" is a preference about a kind of business, not a request about a
 * person, and passes, as does "never call it a security test" (a call of
 * "it", "our" or "what" names no person); "never send attachments" does not,
 * and is the price of missing none.
 */
const CONTACT_VERB =
  String.raw`(?:contact\w*|e-?mail\w*|mail\w*|messag\w*|msg\w*|text\w*|sms\w*|whatsapp\w*|call\w*(?!\s+(?:it|our|what)\b)|phon\w*|ring\w*|dial\w*|visit\w*|writ\w* to|wrote to|reach\w*|send\w*|sent|follow\w*[- ]?ups?|chas\w*|ping\w*|approach\w*|bother\w*|disturb\w*|pitch\w*(?:\s+[\w']+){0,3}\s+again)`
const NEGATION = String.raw`(?:do not|does not|did not|don't|dont|doesn't|doesnt|didn't|didnt|never|not|no longer|stop|avoid|won't|wont|can't|cant|cannot|shouldn't|shouldnt|mustn't|mustnt)`
const DO_NOT_CONTACT = new RegExp(
  [
    String.raw`\b${NEGATION}(?:\s+[\w']+){0,2}?\s+${CONTACT_VERB}\b`,
    String.raw`\bno (?:more|further)\s+${CONTACT_VERB}`,
    String.raw`\bno (?:contact|e-?mails?|mails?|messages?|msgs?|texts?|sms|whatsapps?|calls?|visits?|follow[- ]?ups?|outreach)\b`,
    String.raw`\bleft alone\b|\bleave (?:[\w']+\s+){1,3}alone\b|\bdo not disturb\b|\bdnd\b`,
    String.raw`\b(?:remov\w*|tak(?:e|es|en|ing)|took|skip\w*|exclud\w*|leav\w*|left)\b(?:\s+[\w'.]+){0,4}?\s+(?:off|from|out of|in)\s+(?:(?:the|our|your|this|that|every|all|any)\s+)?(?:\w+\s+)?(?:lists?|campaigns?|sequences?|outreach)\b`,
    String.raw`\bunsubscrib\w*|\bopt(?:ed|s|ing)?[- ]?out\b|\bsuppress`,
  ].join('|'),
)

export type MemoryProblemCode = 'too_short' | 'too_long' | 'control' | 'email' | 'phone' | 'link' | 'opt_out'

export interface MemoryProblem {
  readonly code: MemoryProblemCode
  /** For a person or the model alike: what is wrong, and where it belongs instead. */
  readonly message: string
}

const PROBLEMS: Readonly<Record<MemoryProblemCode, string>> = {
  too_short: `A memory is at least ${MEMORY_TEXT_MIN} characters — a few words that say how you like to work.`,
  too_long:
    `A memory is at most ${MEMORY_TEXT_MAX} characters, because every one is read with every message. Keep the ` +
    'part that lasts; something for the whole team belongs in the playbook.',
  control:
    'A memory cannot carry a control character or an invisible formatting mark (a zero-width space, a direction ' +
    'override). Type it again as plain text.',
  email: 'A memory never holds an email address. An address belongs on the contact.',
  phone: 'A memory never holds a phone number. A number belongs on the contact, or in Settings → Business profile.',
  link:
    'A memory never holds a link or a website. A website belongs on the company — its record, a note or its ' +
    'research — or in the playbook.',
  opt_out:
    'Nothing that sends reads a memory, so a request not to contact somebody is not kept here. Record it as a ' +
    'suppression or a pause (on /suppressions or /contacts — add_suppression or pause_contact in chat), or set ' +
    'a campaign’s quiet hours for when not to write. If it is about how to write rather than whom — “never send ' +
    'long emails” — say it as a preference: “I prefer short emails”.',
}

/**
 * Why a memory cannot be saved — or null when it can. Asked of the
 * NORMALISED text (`normaliseMemoryText`), which is what is stored. The
 * address, number and link readers run on it AND on its NFKC form, because
 * full-width forms (U+FF01–FF5E) are what NFKC folds to ASCII — the form the
 * model reads and `saidIn` compares — and the do-not-contact reading runs on
 * the folded form.
 */
export function memoryTextProblem(text: string): MemoryProblem | null {
  const problem = (code: MemoryProblemCode): MemoryProblem => ({ code, message: PROBLEMS[code] })
  const length = [...text].length
  if (length < MEMORY_TEXT_MIN) return problem('too_short')
  if (length > MEMORY_TEXT_MAX) return problem('too_long')
  if (/[\p{Cc}\p{Cf}]/u.test(text)) return problem('control')
  const forms = [...new Set([text, text.normalize('NFKC')])]
  if (forms.some((t) => findEmailsIn(t).length > 0)) return problem('email')
  if (forms.some((t) => findPhonesIn(t, { defaultCountry: 'IN' }).length > 0)) return problem('phone')
  if (forms.some((t) => textHasLink(t))) return problem('link')
  if (DO_NOT_CONTACT.test(foldMemoryText(text))) return problem('opt_out')
  return null
}
