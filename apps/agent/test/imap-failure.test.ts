import { describe, expect, it } from 'vitest'
import { imapFailure } from '../src/outreach/inbox.js'

/**
 * The reconnect line's `reason` and `hint`: what a person reads to learn that
 * the host or the password is wrong — and nothing the error's message quotes.
 */
describe('imapFailure', () => {
  it('names a refused sign-in, with the fix', () => {
    const err = Object.assign(new Error('Invalid credentials (Failure) for ryan@example.com'), {
      authenticationFailed: true,
      serverResponseCode: 'AUTHENTICATIONFAILED',
      responseText: 'Invalid credentials (Failure)',
    })
    const out = imapFailure(err)
    expect(out.reason).toBe('authentication_failed')
    expect(out.hint).toContain('app password')
    expect(JSON.stringify(out)).not.toContain('ryan@example.com')
  })

  /**
   * 2026-10-16: Gmail refused the reply-reading login for hours, and the line
   * said only `authentication_failed`. The server's bracketed code says WHY —
   * an app password wanted, a sign-in blocked as unusual — and it is kept as
   * `status` when it is a code word this knows, and nothing else: the text
   * beside it carries Google's help URLs, and WEBALERT's carries a sign-in
   * link with a token.
   */
  describe('the server’s response code on a refused sign-in', () => {
    const refusedWith = (serverResponseCode: unknown, responseText = 'Application-specific password required: https://support.google.com/accounts/answer/185833 (Failure)') =>
      Object.assign(new Error(`Command failed for ryan@example.com: ${responseText}`), {
        authenticationFailed: true,
        serverResponseCode,
        responseText,
        response: `3 NO [${String(serverResponseCode)}] ${responseText}`,
      })

    it('keeps a known code word as `status`, with a hint for it', () => {
      const alert = imapFailure(refusedWith('ALERT'))
      expect(alert).toMatchObject({ reason: 'authentication_failed', status: 'ALERT' })
      expect(alert.hint).toMatch(/app password/)
      expect(alert.hint).toMatch(/browser/)

      const web = imapFailure(refusedWith('WEBALERT', 'Web login required: https://accounts.google.com/ContinueSignIn?sarp=1&plt=SECRET'))
      expect(web).toMatchObject({ reason: 'authentication_failed', status: 'WEBALERT' })
      expect(web.hint).toMatch(/Recent security activity/)

      const failed = imapFailure(refusedWith('AUTHENTICATIONFAILED', 'Invalid credentials (Failure)'))
      expect(failed).toMatchObject({ reason: 'authentication_failed', status: 'AUTHENTICATIONFAILED' })
      expect(failed.hint).toMatch(/app password/)

      expect(imapFailure(refusedWith('UNAVAILABLE', 'Temporary System Problem'))).toMatchObject({
        reason: 'authentication_failed', status: 'UNAVAILABLE', hint: expect.stringMatching(/retried/),
      })
    })

    it('never carries the server’s words, its URLs or the user', () => {
      for (const code of ['ALERT', 'WEBALERT', 'AUTHENTICATIONFAILED']) {
        const out = JSON.stringify(imapFailure(refusedWith(code, 'Please log in: https://accounts.google.com/x?plt=SECRET')))
        expect(out, code).not.toMatch(/SECRET|accounts\.google|support\.google|ryan@example\.com|Please log in/)
      }
    })

    it('keeps no status for a code it does not know, or one that is not a bare code word', () => {
      for (const code of ['SOMETHINGNEW', 'alert', 'WEBALERT https://accounts.google.com/x?plt=SECRET', 'ALERT ryan@example.com', 42, null]) {
        const out = imapFailure(refusedWith(code))
        expect(out.status, String(code)).toBeUndefined()
        expect(out.reason, String(code)).toBe('authentication_failed')
        expect(out.hint, String(code)).toMatch(/app password/)
      }
    })
  })

  it('names a host that does not resolve, with the fix', () => {
    const err = Object.assign(new Error('getaddrinfo ENOTFOUND ryan@myagencyos.in'), { code: 'ENOTFOUND' })
    const out = imapFailure(err)
    expect(out).toEqual({ reason: 'ENOTFOUND', hint: expect.stringContaining('IMAP_HOST') })
    expect(JSON.stringify(out)).not.toContain('myagencyos')
  })

  it('does not blame the host for a lookup that may only mean the machine is offline', () => {
    const notFound = imapFailure(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))
    expect(notFound.hint).toContain('online')
    const timedOut = imapFailure(Object.assign(new Error('x'), { code: 'EAI_AGAIN' }))
    expect(timedOut).toEqual({ reason: 'EAI_AGAIN', hint: expect.stringContaining('may be offline') })
    expect(timedOut.hint).not.toContain('IMAP_HOST')
  })

  it("says a socket that went quiet is the machine sleeping, not a fault to fix", () => {
    const out = imapFailure(Object.assign(new Error('Socket timeout'), { code: 'ETIMEOUT' }))
    expect(out).toEqual({ reason: 'ETIMEOUT', hint: expect.stringContaining('slept') })
    expect(out.hint).not.toContain('IMAP_')
  })

  it("passes imapflow's own codes, and the server's bracketed code, through bare", () => {
    expect(imapFailure(Object.assign(new Error('x'), { code: 'NoConnection' }))).toEqual({ reason: 'NoConnection' })
    expect(imapFailure(Object.assign(new Error('x'), { serverResponseCode: 'UNAVAILABLE' }))).toEqual({ reason: 'UNAVAILABLE' })
  })

  it('says nothing for a code that is not a bare token, or no error at all', () => {
    expect(imapFailure(Object.assign(new Error('x'), { code: 'user ryan@example.com refused' }))).toEqual({})
    expect(imapFailure(Object.assign(new Error('x'), { code: 42 }))).toEqual({})
    expect(imapFailure(new Error('plain'))).toEqual({})
    expect(imapFailure('a string')).toEqual({})
    expect(imapFailure(null)).toEqual({})
  })
})
