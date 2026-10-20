/**
 * What a person may ask the assistant to remember (0030): one line in their
 * own words, never an address, a number, a link, a request not to contact
 * somebody or a hidden character — each refused with where it belongs, in
 * full-width forms too — and found in what they typed only as a whole clause
 * of theirs, never a span that leaves off a "never" or an "only".
 */
import { describe, expect, it } from 'vitest'
import {
  MEMORY_PER_PERSON_MAX, MEMORY_TEXT_MAX, MEMORY_TEXT_MIN, appearsIn, foldMemoryText, memoryTextProblem, memoryWordingKey,
  normaliseMemoryText, saidIn,
} from '../src/index.js'

const problem = (text: string) => memoryTextProblem(normaliseMemoryText(text))?.code ?? null

describe('memoryTextProblem', () => {
  it.each([
    ['an email address', 'write to me at priya@accemy.in', 'email'],
    ['a number with its country code', 'my desk is +91 98765 43210', 'phone'],
    ['a bare Indian mobile (India’s default)', 'my desk is 98765 43210', 'phone'],
    ['a link with a scheme', 'see https://x for the deck', 'link'],
    ['a www. host', 'our deck is on www.x.in now', 'link'],
    ['a company’s bare domain', 'we pitch acme.in first', 'link'],
    ['a shortener', 'our deck is bit.ly/x', 'link'],
    ['do-not-contact wording', "don't email them", 'opt_out'],
    ['the same with a curly apostrophe', 'don’t email them', 'opt_out'],
    ['a call request', 'never call Dr Kumar', 'opt_out'],
    ['a verb form', 'stop texting Ravi', 'opt_out'],
    ['an unsubscribe', 'unsubscribe the Kumar clinic', 'opt_out'],
    ['an opt-out', 'they opted out last week', 'opt_out'],
    // Review, 2026-10-16: ordinary ways of asking not to write to somebody, each saved at once before.
    ['“not to” and a verb', 'Dr Kumar asked us not to email him again', 'opt_out'],
    ['send, which was not a verb', 'never send Ravi anything', 'opt_out'],
    ['send, with the person after it', 'never send anything to the Kumar clinic', 'opt_out'],
    ['a word between the negation and the verb', "don't ever call Dr Kumar", 'opt_out'],
    ['two words between', 'please do not ever again email Priya', 'opt_out'],
    ['no more of a message', 'no more emails to Dr Kumar', 'opt_out'],
    ['no further contact', 'no further contact with the Rao clinic', 'opt_out'],
    ['a follow-up', "don't follow up with Ravi", 'opt_out'],
    ['a follow-up, hyphenated', 'no follow-ups for Ravi please', 'opt_out'],
    ['left alone', 'Ravi asked to be left alone', 'opt_out'],
    ['leave … alone', 'leave the Kumar clinic alone', 'opt_out'],
    ['pitch … again', 'never pitch Dr Kumar again', 'opt_out'],
    ['reaching', 'stop reaching out to Ravi', 'opt_out'],
    ['off the list', 'take Dr Kumar off the mailing list', 'opt_out'],
    ['out of a campaign', 'remove Ravi from every campaign', 'opt_out'],
    ['skipped in every campaign', 'skip Dr Kumar in every campaign', 'opt_out'],
    // Review, 2026-10-20: the past tense, and nothing between the verb and the list, were missed.
    ['removed from a list', 'Ravi asked to be removed from our mailing list', 'opt_out'],
    ['taken off a list', 'Dr Kumar asked to be taken off our list', 'opt_out'],
    ['removed from a campaign', 'Kumar Dental asked to be removed from the campaign', 'opt_out'],
    ['taken out of a sequence', 'Priya was taken out of the sequence', 'opt_out'],
    ['do not disturb', 'the Rao clinic is do not disturb', 'opt_out'],
    ['a contraction with a curly apostrophe', 'we shouldn’t message Priya', 'opt_out'],
    // Review, 2026-10-16: full-width forms are ASCII to the model, and to the readers once folded.
    ['a full-width email address', 'my email is ａｒｙａｎ＠ａｃｃｅｍｙ．ｉｎ', 'email'],
    ['a full-width number', 'my desk is ９８７６５ ４３２１０', 'phone'],
    ['a full-width domain', 'our site is ａｃｃｅｍｙ．ｉｎ', 'link'],
    ['a full-width scheme', 'see ｈｔｔｐｓ://evil.example/x', 'link'],
    ['NUL', 'I prefer\u0000 short emails', 'control'],
    ['NEL, which \\s does not collapse', 'I prefer\u0085short emails', 'control'],
    ['a direction override', 'I prefer ‮slieme trohs', 'control'],
    ['a zero-width space', 'I prefer​short emails', 'control'],
    ['under six characters', 'short', 'too_short'],
    ['over 240', 'a'.repeat(MEMORY_TEXT_MAX + 1), 'too_long'],
  ])('refuses %s', (_why, text, code) => {
    expect(problem(text)).toBe(code)
  })

  it.each([
    ['an emoji, counted as one character', `${'a'.repeat(MEMORY_TEXT_MAX - 1)}🙂`],
    ['a trading name', 'we trade as Accemy'],
    ['a preference about a kind of business', 'never pitch pharma'],
    ['a preference about length', 'I prefer short emails under 120 words'],
    ['an honorific with no space, which is not a link', 'Dr.Rao prefers mornings'],
    ['durations, since there is no price rule', '9 hours 5 days'],
    ['a word about what to call our work', 'never call it a security test'],
    ['“no more than”, a length', 'no more than 120 words a message'],
    ['a negation far from any message', 'I am not a morning person, so pitch after lunch'],
  ])('allows %s', (_why, text) => {
    expect(problem(text)).toBeNull()
  })

  it('names where each refused thing belongs, and says nothing about the words', () => {
    expect(memoryTextProblem('write to priya@accemy.in')?.message).toMatch(/belongs on the contact/)
    expect(memoryTextProblem('see https://acme.in/deck')?.message).toMatch(/belongs on the company/)
    expect(memoryTextProblem('never call Dr Kumar')?.message).toMatch(/Nothing that sends reads a memory/)
    expect(memoryTextProblem('never call Dr Kumar')?.message).toMatch(/quiet hours/)
    expect(memoryTextProblem('never call Dr Kumar')?.message).not.toContain('Kumar')
  })

  it('counts code points, as Postgres does', () => {
    expect(MEMORY_TEXT_MIN).toBe(6)
    expect(MEMORY_PER_PERSON_MAX).toBe(20)
    expect(problem('🙂🙂🙂🙂🙂🙂')).toBeNull()
    expect(problem('🙂🙂🙂🙂🙂')).toBe('too_short')
  })
})

describe('normaliseMemoryText', () => {
  it('collapses a line break and a tab into one space rather than refusing them', () => {
    expect(normaliseMemoryText('  I prefer\n\tshort   emails \r\n')).toBe('I prefer short emails')
    expect(problem('I prefer\nshort emails')).toBeNull()
  })

  it('composes as NFC, so the stored words compare as typed', () => {
    expect(normaliseMemoryText('café owners first')).toBe('café owners first')
  })
  // Review, 2026-10-16: a memory typed "in quotes" on the page kept them, and chat could then never name it.
  it('takes one pair of quotation marks around the whole of it off, for every writer', () => {
    expect(normaliseMemoryText('"Sign off as Aryan"')).toBe('Sign off as Aryan')
    expect(normaliseMemoryText('  “Sign off as Aryan”  ')).toBe('Sign off as Aryan')
    expect(normaliseMemoryText("'don't pitch on Fridays'")).toBe("don't pitch on Fridays")
    expect(normaliseMemoryText('‘don’t pitch on Fridays’')).toBe('don’t pitch on Fridays')
    expect(normaliseMemoryText('«toujours bref»')).toBe('toujours bref')
    // Quotes that are the person's own stay: a mark of the pair inside the words.
    expect(normaliseMemoryText('"Dr" Rao likes "mornings"')).toBe('"Dr" Rao likes "mornings"')
    expect(normaliseMemoryText("'Dr' Rao likes 'mornings'")).toBe("'Dr' Rao likes 'mornings'")
    // Only one pair, and only around the whole.
    expect(normaliseMemoryText('""twice""')).toBe('""twice""')
    expect(normaliseMemoryText('say "hello" first')).toBe('say "hello" first')
  })
})

describe('memoryWordingKey', () => {
  it('reads a memory as stored, folded, its quotes and last punctuation off', () => {
    expect(memoryWordingKey('“"Sign off as Aryan"”')).toBe(memoryWordingKey('Sign off as Aryan'))
    expect(memoryWordingKey('I prefer SHORT emails.')).toBe('i prefer short emails')
    expect(memoryWordingKey('I prefer short emails.')).toBe(memoryWordingKey('I prefer short emails'))
  })
})

describe('saidIn', () => {
  const message = 'Hi! From now on, remember: I PREFER short\nemails — and “never pitch pharma”, ok?'

  it('finds the words through case, spacing, line breaks and curly quotes', () => {
    expect(saidIn(message, 'I prefer short emails')).toBe(true)
    expect(saidIn('remember: don’t pitch on Fridays', "don't pitch on Fridays")).toBe(true)
    expect(saidIn('remember: don\'t pitch on Fridays', 'don’t pitch on Fridays')).toBe(true)
  })

  it('leaves the trailing punctuation off the memory', () => {
    expect(saidIn(message, 'never pitch pharma.')).toBe(true)
    expect(saidIn('I prefer short emails, thanks', 'I prefer short emails!')).toBe(true)
  })

  it('refuses a paraphrase, and a match inside a longer word', () => {
    expect(saidIn(message, 'I like brief emails')).toBe(false)
    expect(saidIn('we never pitch pharmacies', 'never pitch pharma')).toBe(false)
    expect(saidIn('xnever pitch pharma', 'never pitch pharma')).toBe(false)
    expect(saidIn(message, '...')).toBe(false)
  })

  // Review, 2026-10-16: any word-bounded span counted, so a page could have the model save the
  // person's own words with their "never" left off — the opposite of what they typed.
  it('refuses a span that leaves off the negation in front of it', () => {
    const typed = 'Never tell a prospect we tested their systems; we only look at public pages.'
    expect(saidIn(typed, 'tell a prospect we tested their systems')).toBe(false)
    expect(appearsIn(typed, 'tell a prospect we tested their systems')).toBe(true)
    expect(saidIn(typed, 'Never tell a prospect we tested their systems')).toBe(true)
    expect(saidIn(typed, 'we only look at public pages')).toBe(true)
    expect(saidIn('remember: never “tell them we tested”', 'tell them we tested')).toBe(false)
    expect(saidIn("don't remember that we pitch pharma", 'we pitch pharma')).toBe(false)
    expect(saidIn('I do not — tell them we tested', 'tell them we tested')).toBe(false)
  })

  // Review, 2026-10-20: only the word right before the quote, colon or dash was read, so the
  // commonest way to name a phrase somebody must never use gave that phrase up as a clause.
  it('refuses a quoted phrase, or what a colon or a dash introduces, from a sentence that negates it', () => {
    const negated: Array<[string, string]> = [
      ['Never say "we tested your systems" to a prospect.', 'we tested your systems'],
      ["Don't write 'we tested your systems' in an email.", 'we tested your systems'],
      ['Never do this: tell a prospect we tested their systems.', 'tell a prospect we tested their systems'],
      ['Things we never do — tell a prospect we tested their systems.', 'tell a prospect we tested their systems'],
      ['Do not use the phrase "we hacked your site".', 'we hacked your site'],
      ['Never, from now on, tell a prospect we tested their systems.', 'tell a prospect we tested their systems'],
    ]
    for (const [typed, text] of negated) {
      expect(saidIn(typed, text), typed).toBe(false)
      expect(appearsIn(typed, text), typed).toBe(true)
      // The whole sentence, never-and-all, still saves.
      expect(saidIn(typed, typed), typed).toBe(true)
    }
    // A negation in an EARLIER sentence, or before a semicolon, turns nothing after it around.
    expect(saidIn('We never pitch pharma. Say "Kind regards, Aryan" at the end.', 'Kind regards, Aryan')).toBe(true)
    expect(saidIn('Never pitch pharma\nsay "Kind regards, Aryan"', 'Kind regards, Aryan')).toBe(true)
    expect(saidIn("Don't forget: from now on, sign off as Aryan", 'sign off as Aryan')).toBe(true)
    expect(saidIn('No rush — from now on, sign off as Aryan', 'sign off as Aryan')).toBe(true)
  })

  it('refuses a span that leaves off what comes after it in the same clause', () => {
    const typed = 'Approve every draft only after reading it, and sign off as Aryan.'
    expect(saidIn(typed, 'Approve every draft')).toBe(false)
    expect(appearsIn(typed, 'Approve every draft')).toBe(true)
    expect(saidIn('Approve every draft, but only after reading it', 'Approve every draft')).toBe(false)
    expect(saidIn('I prefer short emails (under 120 words)', 'I prefer short emails')).toBe(false)
    expect(saidIn(typed, 'Approve every draft only after reading it, and sign off as Aryan')).toBe(true)
  })

  it('takes a whole clause wherever one starts and ends', () => {
    // After the words that set up a memory, a please, a line break, a dash or a quote.
    expect(saidIn('remember I prefer short emails', 'I prefer short emails')).toBe(true)
    expect(saidIn('Please remember that we trade as Accemy.', 'we trade as Accemy')).toBe(true)
    expect(saidIn('remember to cc the owner', 'cc the owner')).toBe(true)
    expect(saidIn('From now on, sign off as Aryan please', 'sign off as Aryan')).toBe(true)
    expect(saidIn('from now on please sign off as Aryan', 'sign off as Aryan')).toBe(true)
    expect(saidIn('Going forward: mornings only for clinics', 'mornings only for clinics')).toBe(true)
    expect(saidIn('Thanks!\nI prefer short emails\nAnd mornings', 'I prefer short emails')).toBe(true)
    expect(saidIn('Two things - I prefer short emails - and mornings', 'I prefer short emails')).toBe(true)
    expect(saidIn("say 'I prefer short emails' to them", 'I prefer short emails')).toBe(true)
    expect(saidIn('Can you remember that I prefer short emails?', 'I prefer short emails')).toBe(true)
    // Never after a bare comma, a hyphen or a word: the clause it is part of is longer.
    expect(saidIn('ok, never pitch pharma', 'never pitch pharma')).toBe(false)
    expect(saidIn('ok, never pitch pharma', 'ok, never pitch pharma')).toBe(true)
    expect(saidIn('pre-never pitch pharma', 'never pitch pharma')).toBe(false)
    expect(saidIn('I said remember-me said', 'me said')).toBe(false)
  })

  it('folds as it compares, never as it stores', () => {
    expect(foldMemoryText('  Don’t  “Pitch” ')).toBe('don\'t "pitch"')
  })
})
