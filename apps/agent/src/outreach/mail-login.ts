/**
 * Whether the worker's mailboxes accept its logins, said before a message
 * depends on it.
 *
 * On 2026-10-08 the outgoing mailbox was switched from Resend to Google with
 * the app password typed at the username prompt. Nothing said so: the
 * worker booted "sending: ON", and the first approved email of the morning
 * would have failed at the server's login and been left `failed`, to be
 * drafted again. So the SMTP login is tried at boot — nodemailer's
 * `verify()`: connect, greet, authenticate, quit, nothing sent — and again
 * while it is not known to work, and the IMAP inbox reports each session's
 * outcome. The state rides on the heartbeat (`detail.smtpLogin`,
 * `detail.imapLogin`), so the dashboard can say a login was refused.
 *
 * And since 2026-10-16 a refused login HOLDS email. That day Gmail refused
 * the operator's login for hours (SMTP 534, IMAP AUTHENTICATIONFAILED), and
 * every approved email in that window would have failed at the login and
 * been lost to a re-draft. Now the sender reads this watch: while it says
 * `refused`, no email row is claimed or dispatched, and a send that the
 * server refuses at its login is put back and told to the watch
 * (`refusedAtSend`). A refused login is tried again every five minutes
 * (`SMTP_REFUSED_RECHECK_MS`), so a block Google lifts ends the hold on its
 * own; a server not reached holds nothing and is tried every half hour.
 *
 * A failure is logged by a reason, a hint and — where the server's reply
 * opened with one — its RFC 3463 enhanced status code (`5.7.9`), which says
 * WHICH refusal it was and so which fix. Never the error's message or the
 * rest of the reply: a server's refusal can quote the username, a username
 * typed at the wrong prompt can be a password, and Google's 5.7.14 quotes a
 * sign-in link carrying a token.
 */
import { isSmtpLoginRefusal, type MessageProvider } from '@agency/db'
import type { Logger } from '../logger.js'

/** `unchecked` until the first answer; `ok`, `refused` or `unreachable` after. */
export type MailLogin = 'unchecked' | 'ok' | 'refused' | 'unreachable'

export interface MailLoginFailure {
  readonly state: 'refused' | 'unreachable'
  readonly reason: string
  readonly hint: string
  /**
   * The server's enhanced status code (`5.7.9`, `5.7.14`, `5.7.8`) when its
   * reply opened with one (`smtpEnhancedStatus`) — and nothing else of it.
   */
  readonly status?: string
}

/** How long one try may take. A server that never answers is `unreachable`. */
export const SMTP_VERIFY_TIMEOUT_MS = 20_000
/** How often a login not reached, or not yet checked, is tried again. */
export const SMTP_RECHECK_MS = 30 * 60_000
/**
 * How often a REFUSED login is tried again (2026-10-16). Email is held while
 * it is refused, so the hold should end soon after the cause does — a block
 * Google lifts by itself, an app password made on the phone.
 */
export const SMTP_REFUSED_RECHECK_MS = 5 * 60_000

/** What the worker says, at error, of a refused outgoing login — at boot, on a recheck, or at a send. */
export const SMTP_LOGIN_REFUSED_LINE = 'SMTP LOGIN REFUSED — approved email is held until this is fixed'

/**
 * An RFC 3463 enhanced status code at the head of an SMTP reply: the reply
 * code, a space or a dash, then class.subject.detail — the class the reply
 * code's own first digit, each part one to three digits — then a space or
 * the end. Anchored and exact, because the rest of the reply is free text
 * that can carry a URL with a token.
 */
const ENHANCED_STATUS = /^([245])[0-9]{2}[ -]([245])\.([0-9]{1,3})\.([0-9]{1,3})(?=[ \t\r\n]|$)/

/**
 * The enhanced status code an SMTP reply opens with (`534-5.7.9 Application-
 * specific password required…` is `5.7.9`), or undefined. Only the code
 * leaves: it is digits and dots by construction.
 */
export function smtpEnhancedStatus(response: unknown): string | undefined {
  if (typeof response !== 'string') return undefined
  const m = ENHANCED_STATUS.exec(response)
  if (m === null || m[1] !== m[2]) return undefined
  return `${m[2]}.${m[3]}.${m[4]}`
}

/** Google's refusals, each its own fix (2026-10-16). */
const GOOGLE_STATUS_HINTS: Readonly<Record<string, string>> = {
  '5.7.9': 'Google wants an app password, not the account password — make one for this mailbox, then ./tools/run-worker.sh --gmail',
  '5.7.14':
    'Google blocked the sign-in as unusual — sign in to the mailbox in a browser and confirm it was you (Security → Recent security activity), then restart',
  '5.7.8':
    'Google did not accept this address and password — check the app password was made for this exact mailbox (./tools/run-worker.sh --gmail sets both)',
}

const GOOGLE_HINT =
  'Google refused the login: the username must be the whole address and the password an app password — ./tools/run-worker.sh --gmail sets both'

const token = (v: unknown): string | undefined =>
  typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_]{1,39}$/.test(v) ? v : undefined

/**
 * What a failed SMTP login was, from nodemailer's error: `EAUTH` (or a 534
 * or 535 reply — `isSmtpLoginRefusal`, the rule the send path holds email
 * by) is the server refusing the username or password; anything else is the
 * server not being reached, which the hint does not blame on the settings —
 * a laptop offline answers ENOTFOUND for every name. Google's enhanced status
 * code picks Google's hint, because each of its refusals has another fix.
 */
export function smtpFailure(err: unknown, host: string): MailLoginFailure {
  const e = (typeof err === 'object' && err !== null ? err : {}) as {
    code?: unknown
    responseCode?: unknown
    response?: unknown
  }
  const code = token(e.code) ?? (err instanceof Error && err.name === 'SmtpVerifyTimeout' ? 'TIMEOUT' : 'UNKNOWN')
  const responseCode = typeof e.responseCode === 'number' ? e.responseCode : null
  const status = smtpEnhancedStatus(e.response)
  const withStatus = status !== undefined ? { status } : {}
  if (isSmtpLoginRefusal(err)) {
    const google = /(^|\.)gmail\.com$|(^|\.)googlemail\.com$/i.test(host)
    const resend = /(^|\.)resend\.com$/i.test(host)
    return {
      state: 'refused',
      reason: responseCode !== null ? `${code} ${responseCode}` : code,
      ...withStatus,
      hint: google
        ? (status !== undefined && Object.hasOwn(GOOGLE_STATUS_HINTS, status) ? GOOGLE_STATUS_HINTS[status]! : GOOGLE_HINT)
        : resend
          ? "Resend refused the login: the username is `resend` and the password an API key — ./tools/run-worker.sh --smtp"
          : 'the mail server refused SMTP_USER or SMTP_PASSWORD — ./tools/run-worker.sh --smtp',
    }
  }
  return {
    state: 'unreachable',
    reason: code,
    ...withStatus,
    hint:
      code === 'TIMEOUT'
        ? 'the mail server did not answer in time — this machine may be offline; it is tried again'
        : 'the mail server could not be reached — check SMTP_HOST and SMTP_PORT, and that this machine is online; it is tried again',
  }
}

/** A failure's fields for a log line: reason, status where there is one, hint — names and codes only. */
function failureFields(host: string, failure: MailLoginFailure): Record<string, unknown> {
  return {
    host,
    reason: failure.reason,
    ...(failure.status !== undefined ? { status: failure.status } : {}),
    hint: failure.hint,
  }
}

/**
 * Try the outgoing login once, within `SMTP_VERIFY_TIMEOUT_MS`, and log the
 * outcome. Never throws.
 */
export async function checkSmtpLogin(
  provider: Pick<MessageProvider, 'verify'>,
  opts: { readonly host: string; readonly log: Logger; readonly timeoutMs?: number },
): Promise<MailLogin> {
  if (!provider.verify) return 'unchecked'
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      provider.verify(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const e = new Error('the SMTP login did not answer in time')
          e.name = 'SmtpVerifyTimeout'
          reject(e)
        }, opts.timeoutMs ?? SMTP_VERIFY_TIMEOUT_MS)
      }),
    ])
    opts.log.info('smtp login: ok', { host: opts.host })
    return 'ok'
  } catch (err) {
    const failure = smtpFailure(err, opts.host)
    if (failure.state === 'refused') {
      opts.log.error(SMTP_LOGIN_REFUSED_LINE, failureFields(opts.host, failure))
    } else {
      opts.log.warn('smtp login: the mail server was not reached', failureFields(opts.host, failure))
    }
    return failure.state
  } finally {
    clearTimeout(timer)
  }
}

/** The outgoing login, watched: what the heartbeat and the sender read. */
export interface SmtpLoginWatch {
  /** The latest answer — `unchecked` until the first. The sender holds email while it is `refused`. */
  state(): MailLogin
  /**
   * A send the server refused at its LOGIN (`SendHeldError`), handed the
   * transport's own error: said at error with the server's status and the
   * fix, read as `refused` at once, and tried again at the refused pace —
   * the watch had stopped trying once the login worked. A retry already
   * waiting at that pace is kept, so a second refusal never puts it off.
   */
  refusedAtSend(err: unknown): void
  stop(): void
}

/**
 * Check at once, then again while the answer is not `ok`: every
 * `SMTP_REFUSED_RECHECK_MS` while it is refused, every `SMTP_RECHECK_MS`
 * while the server is not reached — a laptop that booted offline gets its
 * answer once it is online. `onState` hears each answer, and each refusal
 * at a send.
 */
export function watchSmtpLogin(
  provider: Pick<MessageProvider, 'verify'>,
  opts: {
    readonly host: string
    readonly log: Logger
    readonly onState: (state: MailLogin) => void
    readonly recheckMs?: number
    readonly refusedRecheckMs?: number
    readonly timeoutMs?: number
  },
): SmtpLoginWatch {
  let stopped = false
  let current: MailLogin = 'unchecked'
  let checking = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const refusedMs = opts.refusedRecheckMs ?? SMTP_REFUSED_RECHECK_MS
  const set = (state: MailLogin): void => {
    current = state
    opts.onState(state)
  }
  const schedule = (ms: number): void => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void run()
    }, ms)
  }
  const run = async (): Promise<void> => {
    if (stopped || checking) return
    checking = true
    let state: MailLogin
    try {
      state = await checkSmtpLogin(provider, opts)
    } finally {
      checking = false
    }
    if (stopped) return
    set(state)
    if (state === 'refused') schedule(refusedMs)
    else if (state !== 'ok') schedule(opts.recheckMs ?? SMTP_RECHECK_MS)
  }
  void run()
  return {
    state: () => current,
    refusedAtSend(err) {
      if (stopped) return
      opts.log.error(SMTP_LOGIN_REFUSED_LINE, { ...failureFields(opts.host, smtpFailure(err, opts.host)), at: 'send' })
      const waitingAtRefusedPace = current === 'refused' && timer !== undefined
      set('refused')
      // A check in flight schedules the next one itself when it answers.
      if (checking || waitingAtRefusedPace) return
      schedule(refusedMs)
    },
    stop() {
      stopped = true
      clearTimeout(timer)
      timer = undefined
    },
  }
}

/**
 * The inbox's session outcome as a login state: `authentication_failed` is
 * refused, any other failure unreachable — and so is a sign-in the server
 * could not check just now (`UNAVAILABLE`, RFC 5530), which is not a no.
 */
export function imapLoginFrom(failure: {
  readonly reason?: string | undefined
  readonly status?: string | undefined
}): 'refused' | 'unreachable' {
  if (failure.status === 'UNAVAILABLE') return 'unreachable'
  return failure.reason === 'authentication_failed' || failure.reason === 'AUTHENTICATIONFAILED' ? 'refused' : 'unreachable'
}
