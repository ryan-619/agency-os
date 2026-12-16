/**
 * Whether the worker's mailboxes accept its logins, said before a message
 * depends on it (`src/outreach/mail-login.ts`).
 *
 * On 2026-10-08 an app password was typed at the SMTP username prompt and
 * nothing said so until a send would have failed. These pin what the boot
 * check reports for each answer a server can give, and that what it logs is
 * a reason and a hint — never the error's message, which can quote a
 * username typed where a password belonged.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Logger } from '../src/logger.js'
import {
  SMTP_RECHECK_MS, SMTP_REFUSED_RECHECK_MS, checkSmtpLogin, imapLoginFrom, smtpEnhancedStatus, smtpFailure,
  watchSmtpLogin, type MailLogin,
} from '../src/outreach/mail-login.js'

function captureLog(): { log: Logger; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = []
  const at = (level: string) => (msg: string, fields?: Record<string, unknown>) => {
    lines.push({ level, msg, ...fields })
  }
  return { log: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }, lines }
}

/** What nodemailer throws when the server answers 535 to AUTH. */
const refused = (): Error =>
  Object.assign(new Error('Invalid login: 535-5.7.8 Username and Password not accepted. user qwer tyui opas dfgh'), {
    code: 'EAUTH', responseCode: 535, command: 'AUTH PLAIN',
  })

/**
 * Gmail's three refusals, as nodemailer carries them: `response` is the
 * server's reply, multi-line, and 5.7.14's quotes a sign-in link with a token.
 */
const gmail = {
  appPassword: (): Error =>
    Object.assign(new Error('Invalid login: 534-5.7.9 Application-specific password required.'), {
      code: 'EAUTH', responseCode: 534, command: 'AUTH PLAIN',
      response: '534-5.7.9 Application-specific password required. Learn more at\n534 5.7.9  https://support.google.com/mail/?p=InvalidSecondFactor d2e1a72fcca58-7-gsmtp',
    }),
  blocked: (): Error =>
    Object.assign(new Error('Invalid login: 534-5.7.14 <https://accounts.google.com/signin/continue?sarp=1&plt=SECRET-TOKEN>'), {
      code: 'EAUTH', responseCode: 534, command: 'AUTH PLAIN',
      response: '534-5.7.14 <https://accounts.google.com/signin/continue?sarp=1&scc=1&plt=SECRET-TOKEN>\n534-5.7.14 Please log in via your web browser and\n534-5.7.14 then try again.\n534 5.7.14  Learn more at https://support.google.com/mail/answer/78754 - gsmtp',
    }),
  badCredentials: (): Error =>
    Object.assign(new Error('Invalid login: 535-5.7.8 Username and Password not accepted. qwer tyui'), {
      code: 'EAUTH', responseCode: 535, command: 'AUTH PLAIN',
      response: '535-5.7.8 Username and Password not accepted. For more information, go to\n535 5.7.8  https://support.google.com/mail/?p=BadCredentials - gsmtp',
    }),
}

describe('smtpFailure', () => {
  it('reads a refused login as refused, with the fix for Google', () => {
    const f = smtpFailure(refused(), 'smtp.gmail.com')
    expect(f).toMatchObject({ state: 'refused', reason: 'EAUTH 535' })
    expect(f.hint).toMatch(/whole address/)
    expect(f.hint).toMatch(/--gmail/)
  })

  it('names Resend’s username for a Resend login', () => {
    expect(smtpFailure(refused(), 'smtp.resend.com').hint).toMatch(/username is `resend`/)
  })

  it('reads a 534 or a bare EAUTH as refused too', () => {
    expect(smtpFailure(Object.assign(new Error('x'), { responseCode: 534 }), 'mail.example.com').state).toBe('refused')
    expect(smtpFailure(Object.assign(new Error('x'), { code: 'EAUTH' }), 'mail.example.com').state).toBe('refused')
  })

  it('reads anything else as unreachable, without blaming the settings for a machine offline', () => {
    for (const code of ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'ENOTFOUND']) {
      const f = smtpFailure(Object.assign(new Error('x'), { code }), 'smtp.gmail.com')
      expect(f.state, code).toBe('unreachable')
      expect(f.reason).toBe(code)
      expect(f.hint).toMatch(/tried again/)
    }
    expect(smtpFailure('not even an error', 'smtp.gmail.com')).toMatchObject({ state: 'unreachable', reason: 'UNKNOWN' })
  })

  it('takes only a token-shaped code, never free text', () => {
    expect(smtpFailure(Object.assign(new Error('x'), { code: 'user@example.com said no' }), 'h').reason).toBe('UNKNOWN')
  })

  /**
   * 2026-10-16: Google refused the operator's login for hours, and the line
   * said `EAUTH 534` — the same for an app password wanted, a sign-in
   * blocked as unusual, and a wrong password, which each have a different
   * fix. Google's enhanced status code says which; only it is kept.
   */
  it('names Google’s enhanced status code, with the fix for each', () => {
    const app = smtpFailure(gmail.appPassword(), 'smtp.gmail.com')
    expect(app).toMatchObject({ state: 'refused', reason: 'EAUTH 534', status: '5.7.9' })
    expect(app.hint).toMatch(/^Google wants an app password, not the account password/)

    const blocked = smtpFailure(gmail.blocked(), 'smtp.gmail.com')
    expect(blocked).toMatchObject({ state: 'refused', reason: 'EAUTH 534', status: '5.7.14' })
    expect(blocked.hint).toBe(
      'Google blocked the sign-in as unusual — sign in to the mailbox in a browser and confirm it was you (Security → Recent security activity), then restart',
    )

    const bad = smtpFailure(gmail.badCredentials(), 'smtp.gmail.com')
    expect(bad).toMatchObject({ state: 'refused', reason: 'EAUTH 535', status: '5.7.8' })
    expect(bad.hint).toMatch(/^Google did not accept this address and password — check the app password was made for this exact mailbox/)
  })

  it('keeps the status and nothing else of the server’s reply: no URL, no token, no words', () => {
    for (const err of [gmail.appPassword(), gmail.blocked(), gmail.badCredentials()]) {
      const out = JSON.stringify(smtpFailure(err, 'smtp.gmail.com'))
      expect(out).not.toMatch(/SECRET-TOKEN|accounts\.google|support\.google|Username and Password|qwer|gsmtp|log in via/)
    }
  })

  it('keeps the status for another server, with the plain hint, and for Google’s other codes, Google’s', () => {
    const elsewhere = smtpFailure(gmail.badCredentials(), 'mail.example.com')
    expect(elsewhere).toMatchObject({ status: '5.7.8' })
    expect(elsewhere.hint).toMatch(/SMTP_USER or SMTP_PASSWORD/)
    const other = smtpFailure(Object.assign(refused(), { response: '535 5.7.3 Authentication unsuccessful' }), 'smtp.gmail.com')
    expect(other.status).toBe('5.7.3')
    expect(other.hint).toMatch(/--gmail/)
  })

  it('has no status when the reply carries none', () => {
    expect(smtpFailure(refused(), 'smtp.gmail.com')).not.toHaveProperty('status')
    expect(smtpFailure(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }), 'smtp.gmail.com')).not.toHaveProperty('status')
  })
})

describe('smtpEnhancedStatus', () => {
  it('reads the enhanced code at the head of the reply, single or multi-line', () => {
    expect(smtpEnhancedStatus('534-5.7.9 Application-specific password required.')).toBe('5.7.9')
    expect(smtpEnhancedStatus('535 5.7.8 Username and Password not accepted')).toBe('5.7.8')
    expect(smtpEnhancedStatus('534-5.7.14 <https://accounts.google.com/x?plt=T>\n534 5.7.14 more')).toBe('5.7.14')
    expect(smtpEnhancedStatus('454 4.7.0 Too many login attempts, please try again later.')).toBe('4.7.0')
    expect(smtpEnhancedStatus('535 5.7.139 Authentication unsuccessful')).toBe('5.7.139')
  })

  it('reads nothing that is not exactly that shape — strict, so no other text can ride out', () => {
    for (const r of [
      '535 Authentication failed',
      '535 Error: 5.7.8 later in the line',
      '5.7.8 with no reply code',
      '535 4.7.8 a class that disagrees with the reply',
      '534-5.7.9x glued on',
      '534-5.7.9999 too many digits',
      '535 5.7.8.1 another part',
      '535 5.7.',
      ' 535 5.7.8 indented',
      '',
      undefined,
      null,
      535,
      { response: '535 5.7.8' },
    ]) {
      expect(smtpEnhancedStatus(r), String(r)).toBeUndefined()
    }
  })
})

describe('checkSmtpLogin', () => {
  it('answers ok when the login works, and says so once', async () => {
    const { log, lines } = captureLog()
    expect(await checkSmtpLogin({ verify: async () => {} }, { host: 'smtp.gmail.com', log })).toBe('ok')
    expect(lines).toEqual([{ level: 'info', msg: 'smtp login: ok', host: 'smtp.gmail.com' }])
  })

  it('answers refused, loudly, with a reason and a hint and never the server’s words', async () => {
    const { log, lines } = captureLog()
    const state = await checkSmtpLogin({ verify: async () => { throw refused() } }, { host: 'smtp.gmail.com', log })
    expect(state).toBe('refused')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ level: 'error', reason: 'EAUTH 535' })
    expect(String(lines[0]!.msg)).toMatch(/^SMTP LOGIN REFUSED/)
    expect(JSON.stringify(lines)).not.toMatch(/qwer|Username and Password|535-5/)
  })

  it('says approved email is HELD while the login is refused, and names Google’s status', async () => {
    const { log, lines } = captureLog()
    await checkSmtpLogin({ verify: async () => { throw gmail.blocked() } }, { host: 'smtp.gmail.com', log })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ level: 'error', reason: 'EAUTH 534', status: '5.7.14' })
    expect(String(lines[0]!.msg)).toMatch(/approved email is held/)
    expect(String(lines[0]!.msg)).not.toMatch(/will fail/)
    expect(JSON.stringify(lines)).not.toMatch(/SECRET-TOKEN|accounts\.google|log in via/)
  })

  it('answers unreachable when the server never answers, within its timeout', async () => {
    const { log, lines } = captureLog()
    const state = await checkSmtpLogin({ verify: () => new Promise(() => {}) }, { host: 'smtp.gmail.com', log, timeoutMs: 20 })
    expect(state).toBe('unreachable')
    expect(lines[0]).toMatchObject({ level: 'warn', reason: 'TIMEOUT' })
  })

  it('answers unchecked for a transport that cannot verify', async () => {
    const { log, lines } = captureLog()
    expect(await checkSmtpLogin({}, { host: 'h', log })).toBe('unchecked')
    expect(lines).toEqual([])
  })
})

describe('watchSmtpLogin', () => {
  /** Answers each verify from the list, `null` meaning the login worked; the last answer repeats. */
  const verifying = (answers: (Error | null)[]) =>
    vi.fn(async () => {
      const next = answers.length > 1 ? answers.shift() : answers[0]
      if (next) throw next
    })
  const timedOut = () => Object.assign(new Error('x'), { code: 'ETIMEDOUT' })

  it('tries again until the login works, then stops trying', async () => {
    const { log } = captureLog()
    const verify = verifying([refused(), timedOut(), null])
    const states: MailLogin[] = []
    const watch = watchSmtpLogin({ verify }, {
      host: 'smtp.gmail.com', log, recheckMs: 5, refusedRecheckMs: 5, onState: (s) => states.push(s),
    })
    await vi.waitFor(() => expect(states).toEqual(['refused', 'unreachable', 'ok']))
    await new Promise((r) => setTimeout(r, 30))
    expect(verify).toHaveBeenCalledTimes(3)
    expect(watch.state()).toBe('ok')
    watch.stop()
  })

  /**
   * 2026-10-16: approved email is HELD while the login is refused, so the
   * hold must end on its own once Google lifts a block — tried every five
   * minutes, where a server not reached waits the half hour it always did.
   */
  it('tries a REFUSED login again sooner than an unreachable one', async () => {
    expect(SMTP_REFUSED_RECHECK_MS).toBe(5 * 60_000)
    expect(SMTP_REFUSED_RECHECK_MS).toBeLessThan(SMTP_RECHECK_MS)

    const { log } = captureLog()
    const refusedStates: MailLogin[] = []
    const a = watchSmtpLogin({ verify: verifying([refused(), refused(), null]) }, {
      host: 'h', log, recheckMs: 60_000, refusedRecheckMs: 5, onState: (s) => refusedStates.push(s),
    })
    await vi.waitFor(() => expect(refusedStates).toEqual(['refused', 'refused', 'ok']))
    a.stop()

    const offlineStates: MailLogin[] = []
    const b = watchSmtpLogin({ verify: verifying([timedOut(), null]) }, {
      host: 'h', log, recheckMs: 5, refusedRecheckMs: 60_000, onState: (s) => offlineStates.push(s),
    })
    await vi.waitFor(() => expect(offlineStates).toEqual(['unreachable', 'ok']))
    b.stop()

    // And the other way about, neither one is tried at the other's pace.
    const slow: MailLogin[] = []
    const c = watchSmtpLogin({ verify: verifying([refused(), null]) }, {
      host: 'h', log, recheckMs: 5, refusedRecheckMs: 60_000, onState: (s) => slow.push(s),
    })
    await vi.waitFor(() => expect(slow).toEqual(['refused']))
    await new Promise((r) => setTimeout(r, 40))
    expect(slow).toEqual(['refused'])
    c.stop()
  })

  /**
   * A login can be refused AFTER it was verified — Google blocks a sign-in
   * mid-morning. The sender hears it from a send that failed at the login
   * and says so here: the watch reads refused at once (the sender holds
   * email on it), says so loudly with Google's status, and starts trying
   * again at the refused pace, so the hold ends on its own.
   */
  it('hears a login refused at a SEND, holds on it, and tries again until it works', async () => {
    const { log, lines } = captureLog()
    const verify = verifying([null, refused(), null])
    const states: MailLogin[] = []
    const watch = watchSmtpLogin({ verify }, {
      host: 'smtp.gmail.com', log, recheckMs: 60_000, refusedRecheckMs: 5, onState: (s) => states.push(s),
    })
    await vi.waitFor(() => expect(states).toEqual(['ok']))
    lines.length = 0

    watch.refusedAtSend(gmail.blocked())
    expect(watch.state()).toBe('refused')
    expect(states).toEqual(['ok', 'refused'])
    expect(lines[0]).toMatchObject({ level: 'error', reason: 'EAUTH 534', status: '5.7.14' })
    expect(String(lines[0]!.msg)).toMatch(/^SMTP LOGIN REFUSED/)
    expect(String(lines[0]!.msg)).toMatch(/held/)
    expect(JSON.stringify(lines)).not.toMatch(/SECRET-TOKEN|accounts\.google/)

    // Tried again at the refused pace: refused once more, then working.
    await vi.waitFor(() => expect(states).toEqual(['ok', 'refused', 'refused', 'ok']))
    expect(watch.state()).toBe('ok')
    watch.stop()
  })

  it('a second refusal at a send while one is waiting does not put the retry off', async () => {
    vi.useFakeTimers()
    try {
      const { log } = captureLog()
      const verify = verifying([null])
      const states: MailLogin[] = []
      const watch = watchSmtpLogin({ verify }, {
        host: 'h', log, recheckMs: 60_000, refusedRecheckMs: 30_000, onState: (s) => states.push(s),
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(states).toEqual(['ok'])
      watch.refusedAtSend(refused())
      await vi.advanceTimersByTimeAsync(20_000)
      watch.refusedAtSend(refused())
      // Due 30 s after the FIRST refusal; a reset would make it 50.
      await vi.advanceTimersByTimeAsync(10_000)
      expect(verify).toHaveBeenCalledTimes(2)
      expect(states.at(-1)).toBe('ok')
      watch.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops when told to, without another try', async () => {
    const { log } = captureLog()
    const verify = vi.fn(async () => { throw refused() })
    const states: MailLogin[] = []
    const watch = watchSmtpLogin({ verify }, { host: 'h', log, recheckMs: 200, refusedRecheckMs: 200, onState: (s) => states.push(s) })
    await vi.waitFor(() => expect(states).toEqual(['refused']))
    watch.stop()
    const calls = verify.mock.calls.length
    watch.refusedAtSend(refused())
    await new Promise((r) => setTimeout(r, 30))
    expect(verify.mock.calls.length).toBe(calls)
    expect(states).toEqual(['refused'])
  })
})

describe('imapLoginFrom', () => {
  it('reads the inbox’s refused login as refused and anything else as unreachable', () => {
    expect(imapLoginFrom({ reason: 'authentication_failed' })).toBe('refused')
    expect(imapLoginFrom({ reason: 'AUTHENTICATIONFAILED' })).toBe('refused')
    expect(imapLoginFrom({ reason: 'ETIMEOUT' })).toBe('unreachable')
    expect(imapLoginFrom({})).toBe('unreachable')
  })

  it('reads a sign-in the server could not check just now (UNAVAILABLE) as unreachable, not refused', () => {
    expect(imapLoginFrom({ reason: 'authentication_failed', status: 'UNAVAILABLE' })).toBe('unreachable')
    expect(imapLoginFrom({ reason: 'authentication_failed', status: 'ALERT' })).toBe('refused')
    expect(imapLoginFrom({ reason: 'authentication_failed', status: 'WEBALERT' })).toBe('refused')
  })
})
