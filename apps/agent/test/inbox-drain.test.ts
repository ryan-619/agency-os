/**
 * The IMAP drain: what is marked `\Seen`, and when the mailbox is read again.
 *
 * Round 4 made `recordInboundReply` one transaction, so a database fault
 * leaves NO row where it used to leave one with a NULL kind — and the drain
 * marked every UID seen in a `finally`. A "stop" that met a transient fault
 * was therefore never retried and never recorded: an error line was all that
 * remained of it. And nothing would have retried it anyway: imapflow's
 * `idle()` ends only when another command breaks it, so an EXISTS for new
 * mail woke nothing, and the mailbox was read again only after a reconnect.
 *
 * `drainUnseen` is driven against a fake client for its rules; `startInbox`
 * against a fake mailbox, a real migrated database, and a fault the engine
 * raises, for the whole loop. The fake's `idle()` behaves as imapflow's does:
 * it resolves on a command (NOOP, LOGOUT) and never on an EXISTS.
 *
 * And a "stop" the drain cannot record takes the webhooks' loud path on its
 * first failure (review round 6): the contact paused, a
 * `contact.opt_out_not_recorded` row, and the awaited alarm — once per
 * message, however often it is retried. Before, it was retried and then
 * abandoned with log lines only: nothing paused them, nothing alarmed, and
 * /compliance and the digest counted nothing.
 *
 * And `\Seen` is for what the worker RECORDED (2026-10-22): the mailbox is
 * the operator's own, and an enquiry from somebody not in the CRM, marked
 * read because the worker had looked at it, looked read in Gmail. Mail it
 * settles without recording keeps `INBOX_LOOKED_KEYWORD` instead and stays
 * unread; a mailbox that will not keep the keyword falls back to `\Seen`
 * for everything. The fake's PERMANENTFLAGS decide which, and it drops a
 * keyword they do not allow in silence, as imapflow does.
 */
import { createRequire } from 'node:module'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { drizzle } from 'drizzle-orm/pglite'
import { and, eq } from 'drizzle-orm'
import { pauseReasonClass, type SlackOptOutNotRecordedEvent } from '@agency/core'
import { contactResumeByHand, schema, type AgencyDb } from '@agency/db'
import { fakeProvider } from '@agency/llm'
import { migratedDb, type TestDb } from '../../../packages/db/test/helpers.js'
import { failOnce, throughTransactions } from '../../../packages/db/test/fault-db.js'
import {
  DRAIN_TIMING,
  INBOUND_MAX_ATTEMPTS,
  INBOX_LOOKED_KEYWORD,
  UnreadableInboundMessage,
  drainUnseen,
  handleInboundMessage,
  inboundSettled,
  inboxWatchFor,
  lookedKeywordFor,
  mailboxRenumbered,
  mailboxValidity,
  startInbox,
  uidSet,
  type InboxClient,
  type InboundSettled,
} from '../src/outreach/inbox.js'
import type { Logger } from '../src/logger.js'

const NOON = new Date('2026-09-15T12:00:00.000Z')

/** A Logger that keeps every line it is handed, as the JSON the real one would print. */
function captureLog(): { log: Logger; lines: string[] } {
  const lines: string[] = []
  const at = (level: string) => (msg: string, fields?: Record<string, unknown>) => {
    lines.push(JSON.stringify({ level, msg, ...fields }))
  }
  return { log: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }, lines }
}

/**
 * PERMANENTFLAGS with `\*`: any keyword may be created — the fake's default,
 * a mailbox that keeps the worker's keyword.
 */
const ANY_KEYWORD: ReadonlySet<string> = new Set(['\\Answered', '\\Flagged', '\\Draft', '\\Deleted', '\\Seen', '$NotPhishing', '$Phishing', '\\*'])
/** A mailbox that keeps the system flags and nothing else: no keyword of the worker's own. */
const SYSTEM_FLAGS_ONLY: ReadonlySet<string> = new Set(['\\Seen', '\\Answered', '\\Flagged', '\\Deleted', '\\Draft'])

/**
 * A mailbox, and a client of it that behaves as imapflow does where it
 * matters: `idle()` resolves only when a command breaks it; the mailbox's
 * PERMANENTFLAGS, UIDNEXT and UIDVALIDITY are known once it is opened
 * (`getMailboxLock`); a keyword they do not allow is DROPPED in silence —
 * from a search's UNKEYWORD (imapflow's search compiler) and from a STORE
 * (its `messageFlagsAdd`, which then answers false) — by imapflow's own
 * rule, `canUseFlag` in lib/tools.js; a UID set is the server's, RFC
 * 3501's: `*` is the largest UID in use, so `n:*` with nothing at or above n
 * still matches the newest message; a search answers `[]` for none and
 * `false` for one the server refused, as imapflow's does; and a fetch hands
 * back the INTERNALDATE only when it was asked for, as a Date or, unparsed,
 * the raw string.
 */
class FakeMailbox implements InboxClient {
  readonly messages = new Map<number, { source: Buffer | null; flags: Set<string>; internalDate?: Date | string }>()
  mailbox: { permanentFlags?: ReadonlySet<string>; uidNext?: number; uidValidity?: bigint } | false = false
  private readonly listeners = new Set<() => void>()
  private readonly errorListeners = new Set<(err: Error) => void>()
  private endIdle: (() => void) | null = null
  /** Set by `drop`: every command after it is refused, as imapflow refuses one on a closed connection. */
  private closed = false
  searches = 0
  idles = 0
  /** Every search the drain asked for, as it asked. */
  readonly queries: Array<{ seen?: false; unKeyword?: string; uid?: string }> = []
  /** A search the server refuses — imapflow then answers `false`, never throws. */
  refuseSearch: ((query: { seen?: false; unKeyword?: string; uid?: string }) => boolean) | null = null
  /** Per UID, how many times its source was fetched — once per drain that read it. */
  readonly fetches = new Map<number, number>()

  /**
   * `permanentFlags`: what SELECT will say; undefined is a mailbox that sent
   * none. `uidValidity`: the same on two fakes is the same mailbox, seen
   * again on a new connection.
   */
  constructor(
    private readonly permanentFlags: ReadonlySet<string> | undefined = ANY_KEYWORD,
    private readonly uidValidity: bigint = 1n,
  ) {}

  private live(): void {
    if (this.closed) throw Object.assign(new Error('Connection not available'), { code: 'NoConnection' })
  }
  /** imapflow's `canUseFlag`. */
  private usable(flag: string): boolean {
    const permanent = this.mailbox ? this.mailbox.permanentFlags : undefined
    return !this.mailbox || !permanent || permanent.has('\\*') || permanent.has(flag)
  }

  async connect(): Promise<void> {}
  async getMailboxLock(): Promise<{ release(): void }> {
    this.mailbox = {
      ...(this.permanentFlags ? { permanentFlags: this.permanentFlags } : {}),
      uidNext: this.newestUid() + 1,
      uidValidity: this.uidValidity,
    }
    return { release: () => {} }
  }
  private newestUid(): number {
    return Math.max(0, ...this.messages.keys())
  }
  /** A UID set the drain may send — `n`, `a:b` and `n:*`, comma-separated — read as the server reads it. */
  private uidRange(set: string): (uid: number) => boolean {
    const newest = this.newestUid()
    const parts = set.split(',').map((part) => {
      const m = /^([1-9][0-9]*)(?::([1-9][0-9]*|\*))?$/.exec(part)
      if (!m) throw new Error(`the fake reads a UID set of n, a:b and n:*, not ${set}`)
      const a = Number(m[1])
      const b = m[2] === undefined ? a : m[2] === '*' ? newest : Number(m[2])
      const [low, high] = a <= b ? [a, b] : [b, a]
      return (uid: number) => uid >= low && uid <= high
    })
    return (uid) => parts.some((inPart) => inPart(uid))
  }
  idle(): Promise<boolean> {
    if (this.closed) return Promise.reject(Object.assign(new Error('Connection not available'), { code: 'NoConnection' }))
    this.idles++
    return new Promise((resolve) => {
      this.endIdle = () => {
        this.endIdle = null
        resolve(true)
      }
    })
  }
  get idling(): boolean {
    return this.endIdle !== null
  }
  async noop(): Promise<void> {
    this.live()
    this.endIdle?.()
  }
  async logout(): Promise<void> {
    this.endIdle?.()
  }
  async search(query: { seen?: false; unKeyword?: string; uid?: string }): Promise<number[] | false> {
    this.live()
    this.searches++
    this.queries.push({ ...query })
    if (this.refuseSearch?.(query)) return false
    // The UNKEYWORD term goes only where imapflow would send it.
    const without = query.unKeyword !== undefined && this.usable(query.unKeyword) ? query.unKeyword : null
    const inRange = query.uid === undefined ? () => true : this.uidRange(query.uid)
    const hits = [...this.messages]
      .filter(([uid, m]) =>
        (query.seen !== false || !m.flags.has('\\Seen')) && (without === null || !m.flags.has(without)) && inRange(uid))
      .map(([uid]) => uid)
      .sort((a, b) => a - b)
    return hits
  }
  async fetchOne(uid: string, query: { internalDate?: true } = {}): Promise<{ source?: Buffer; internalDate?: Date | string } | false> {
    this.live()
    const n = Number(uid)
    this.fetches.set(n, (this.fetches.get(n) ?? 0) + 1)
    const m = this.messages.get(n)
    if (!m) return false
    const date = query.internalDate && m.internalDate !== undefined ? { internalDate: m.internalDate } : {}
    return m.source ? { source: m.source, ...date } : date
  }
  async messageFlagsAdd(uid: string, flags: string[]): Promise<boolean> {
    this.live()
    const kept = flags.filter((f) => this.usable(f))
    const m = this.messages.get(Number(uid))
    if (m) for (const f of kept) m.flags.add(f)
    return kept.length > 0
  }
  on(event: 'exists', listener: () => void): this
  on(event: 'error', listener: (err: Error) => void): this
  on(event: 'exists' | 'error', listener: (() => void) | ((err: Error) => void)): this {
    if (event === 'error') this.errorListeners.add(listener as (err: Error) => void)
    else this.listeners.add(listener as () => void)
    return this
  }
  off(_event: 'exists', listener: () => void): this {
    this.listeners.delete(listener)
    return this
  }

  /**
   * `flags`: what it carries already — `\\Seen` for one a person has opened.
   * `internalDate`: when the server took it in — a Date, or the raw string
   * imapflow hands back when it cannot parse one.
   */
  put(uid: number, source: string | null, flags: readonly string[] = [], internalDate?: Date | string): void {
    this.messages.set(uid, {
      source: source === null ? null : Buffer.from(source),
      flags: new Set(flags),
      ...(internalDate !== undefined ? { internalDate } : {}),
    })
  }
  /** A person archiving or deleting it: it leaves the mailbox, and its UID names nothing. */
  remove(uid: number): void {
    this.messages.delete(uid)
  }
  /** A person opening it in their mail client. */
  open(uid: number): void {
    this.messages.get(uid)?.flags.add('\\Seen')
  }
  /** A person marking it unread again, to come back to it. */
  markUnread(uid: number): void {
    this.messages.get(uid)?.flags.delete('\\Seen')
  }
  /**
   * The connection lost, as imapflow's `emitError` loses it: the close is put
   * off to the next tick — it ends the IDLE in flight, and every command after
   * it is refused — and the 'error' event is emitted now, which, with nobody
   * listening, an EventEmitter throws out of the process.
   */
  drop(err: Error): void {
    setImmediate(() => {
      this.closed = true
      this.endIdle?.()
    })
    if (this.errorListeners.size === 0) throw err
    for (const l of this.errorListeners) l(err)
  }
  /** New mail: the server's untagged EXISTS, which imapflow turns into an event and nothing more. */
  deliver(uid: number, source: string): void {
    this.put(uid, source)
    for (const l of this.listeners) l()
  }
  /** `\Seen`: read, as a person's mail client shows it. */
  seen(uid: number): boolean {
    return this.messages.get(uid)?.flags.has('\\Seen') ?? false
  }
  /** The worker's keyword: it read the message and recorded nothing. */
  looked(uid: number): boolean {
    return this.messages.get(uid)?.flags.has(INBOX_LOOKED_KEYWORD) ?? false
  }
  /**
   * Done with — and so left out of every later search: the keyword where
   * the mailbox keeps one, which the worker gives everything it settles;
   * `\\Seen` where it keeps none.
   */
  settled(uid: number): boolean {
    return this.looked(uid) || (!this.usable(INBOX_LOOKED_KEYWORD) && this.seen(uid))
  }
}

const dbFault = (): Error => Object.assign(new Error('terminating connection due to administrator command'), { name: 'DatabaseError' })

type Handle = (source: Buffer, uid: number, receivedAt: Date | null) => Promise<InboundSettled>

/**
 * Handed no keyword: a mailbox that keeps none, where every settled message
 * is marked `\Seen` — exactly the drain before 2026-10-22, retry rules and
 * all. The keyword's rules are the next block's.
 */
describe('drainUnseen', () => {
  let box: FakeMailbox
  let attempts: Map<number, number>
  let log: Logger
  let lines: string[]

  beforeEach(async () => {
    box = new FakeMailbox()
    await box.getMailboxLock()
    attempts = new Map()
    ;({ log, lines } = captureLog())
  })

  const drain = (handle: Handle) => drainUnseen(box, { log, handle, attempts })

  it('marks a message seen once it was handled', async () => {
    box.put(1, 'a reply')
    expect(await drain(async () => 'recorded')).toEqual({ retryInMs: null })
    expect(box.seen(1)).toBe(true)
  })

  /**
   * Without the keyword, `\\Seen` is the only mark the worker leaves, so it
   * cannot tell mail it settled from mail a person opened: a watch is not
   * acted on, and only unseen mail is read, as before.
   */
  it('reads unseen mail alone, whatever watch it is handed', async () => {
    box.put(5, 'opened by a person', ['\\Seen'])
    box.put(6, 'not opened')
    const handled: number[] = []
    await drainUnseen(box, {
      log, attempts, keyword: null, openedFrom: 5,
      handle: async (_source, uid) => {
        handled.push(uid)
        return 'recorded'
      },
    })
    expect(handled).toEqual([6])
    expect(box.queries).toEqual([{ seen: false }])
  })

  /** The fix: a fault while recording it is not handling it. */
  it('leaves a message whose recording threw UNSEEN, counts the attempt, and asks to be run again', async () => {
    box.put(7, 'Stop')
    const r = await drain(async () => {
      throw dbFault()
    })
    expect(box.seen(7)).toBe(false)
    expect(attempts.get(7)).toBe(1)
    expect(r).toEqual({ retryInMs: DRAIN_TIMING.retryMs })
    const line = JSON.parse(lines.at(-1)!) as Record<string, unknown>
    expect(line).toEqual({
      level: 'error', msg: 'could not record an inbound message; left unseen to retry',
      uid: 7, error: 'DatabaseError', attempt: 1, of: INBOUND_MAX_ATTEMPTS,
    })
  })

  it('marks seen what can never be handled: unreadable, or with no source', async () => {
    box.put(2, '\u0000 not a mail')
    box.put(3, null)
    const handled: number[] = []
    const r = await drain(async (_source, uid) => {
      handled.push(uid)
      throw new UnreadableInboundMessage('TypeError')
    })
    expect(r).toEqual({ retryInMs: null })
    expect(box.seen(2)).toBe(true)
    expect(box.seen(3)).toBe(true)
    // No source is never handed to the handler at all.
    expect(handled).toEqual([2])
    expect(attempts.size).toBe(0)
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>)).toEqual([
      { level: 'error', msg: 'could not read an inbound message; marked seen', uid: 2, error: 'TypeError' },
    ])
  })

  it(`abandons a message on its ${INBOUND_MAX_ATTEMPTS}th failure: seen, and said at error with the uid and the error's name only`, async () => {
    box.put(9, 'From: priya@rentman.io\r\n\r\nPlease unsubscribe me.')
    const failing = async (): Promise<never> => {
      throw dbFault()
    }
    const asked: (number | null)[] = []
    for (let i = 1; i < INBOUND_MAX_ATTEMPTS; i++) {
      asked.push((await drain(failing)).retryInMs)
      expect(box.seen(9)).toBe(false)
      expect(attempts.get(9)).toBe(i)
    }
    // Doubling from the base, so the attempts span a quarter of an hour, not five minutes.
    expect(asked).toEqual([60_000, 120_000, 240_000, 480_000])

    expect(await drain(failing)).toEqual({ retryInMs: null })
    expect(box.seen(9)).toBe(true)
    expect(attempts.has(9)).toBe(false)
    expect(JSON.parse(lines.at(-1)!)).toEqual({
      level: 'error', msg: 'INBOUND MESSAGE ABANDONED — handle it by hand', uid: 9, error: 'DatabaseError',
    })
    expect(lines.join('\n')).not.toContain('priya@')
    expect(lines.join('\n')).not.toContain('unsubscribe')
    expect(lines.join('\n')).not.toContain('administrator command')
  })

  it('caps the wait at the refresh', async () => {
    box.put(4, 'x')
    attempts.set(4, 3)
    expect(await drainUnseen(box, { log, handle: async () => { throw dbFault() }, attempts }, { retryMs: 60_000, refreshMs: 100_000 }))
      .toEqual({ retryInMs: 100_000 })
  })

  it('forgets the count once a retry records it', async () => {
    box.put(5, 'Stop')
    let fail = true
    const flaky = async (): Promise<InboundSettled> => {
      if (fail) throw dbFault()
      return 'recorded'
    }
    await drain(flaky)
    expect(attempts.get(5)).toBe(1)
    fail = false
    expect(await drain(flaky)).toEqual({ retryInMs: null })
    expect(box.seen(5)).toBe(true)
    expect(attempts.size).toBe(0)
  })

  /**
   * The stops already said out loud are remembered beside the count, and
   * forgotten with it: a UID handled, unreadable or abandoned is settled,
   * and one still to be retried keeps its entry, so its retry alarms nobody
   * twice.
   */
  it('forgets a stop it said out loud once the message is settled, and keeps it while it is retried', async () => {
    const unrecordedStops = new Map<string, { readonly written: boolean }>([
      ['1', { written: true }], ['2', { written: true }], ['3', { written: true }], ['4', { written: false }],
    ])
    attempts.set(3, INBOUND_MAX_ATTEMPTS - 1)
    box.put(1, 'recorded now')
    box.put(2, 'unreadable')
    box.put(3, 'abandoned')
    await drainUnseen(box, {
      log,
      attempts,
      unrecordedStops,
      handle: async (source) => {
        const said = source.toString()
        if (said === 'unreadable') throw new UnreadableInboundMessage('TypeError')
        if (said === 'abandoned') throw dbFault()
        return 'recorded'
      },
    })
    expect([...unrecordedStops.keys()]).toEqual(['4'])

    box.put(4, 'still failing')
    await drainUnseen(box, { log, attempts, unrecordedStops, handle: async () => { throw dbFault() } })
    expect(box.seen(4)).toBe(false)
    expect(unrecordedStops.get('4')).toEqual({ written: false })
  })

  /**
   * A database that is down fails every message, and charging each would
   * abandon the whole inbox to one outage; and one message that will never
   * record must not hold up a "stop" behind it.
   */
  it('charges only the first failure of a drain, and still tries the messages behind it', async () => {
    box.put(1, 'poison')
    box.put(2, 'also failing')
    box.put(3, 'Stop')
    await drain(async (source) => {
      if (source.toString() !== 'Stop') throw dbFault()
      return 'recorded'
    })
    // The one behind it is owed a retry too, with nothing charged (review,
    // 2026-10-22): with no entry, nothing said it was still owed one.
    expect(attempts).toEqual(new Map([[1, 1], [2, 0]]))
    expect([box.seen(1), box.seen(2), box.seen(3)]).toEqual([false, false, true])
  })

  /**
   * Review (2026-10-22): a message whose recording threw is owed a retry
   * whatever a person does with it. Opened in a mail client meanwhile — and
   * here `\\Seen` is all a search can go by — it matched no search for
   * unseen mail again: never retried, never abandoned, no line said so,
   * and its count stayed in memory for the life of the process.
   */
  it('retries a message whose recording threw although a person opened it meanwhile', async () => {
    box.put(7, 'Stop')
    let fail = true
    const handled: number[] = []
    const handle: Handle = async (_source, uid) => {
      handled.push(uid)
      if (fail) throw dbFault()
      return 'recorded'
    }
    expect(await drain(handle)).toEqual({ retryInMs: DRAIN_TIMING.retryMs })
    box.open(7)
    fail = false
    expect(await drain(handle)).toEqual({ retryInMs: null })
    expect(handled).toEqual([7, 7])
    expect(attempts.size).toBe(0)
    // Asked for by its UID, not by what it no longer is.
    expect(box.queries).toEqual([{ seen: false }, { seen: false }, { uid: '7' }])
  })

  /** And so is one that failed behind another, which was not charged. */
  it('retries an uncharged failure a person opened too', async () => {
    box.put(1, 'poison')
    box.put(2, 'Stop')
    let fail = true
    const handled: number[] = []
    const handle: Handle = async (_source, uid) => {
      handled.push(uid)
      if (fail) throw dbFault()
      return 'recorded'
    }
    await drain(handle)
    box.open(1)
    box.open(2)
    fail = false
    await drain(handle)
    expect(handled).toEqual([1, 2, 1, 2])
    expect(attempts.size).toBe(0)
    expect(box.queries.at(-1)).toEqual({ uid: '1:2' })
  })

  /**
   * A message owed a retry that a person archived or deleted before it was
   * recorded is not in the mailbox to read: said at error, forgotten, and
   * the drain goes on — never a count and a stop kept for ever.
   */
  it('says at error, and forgets, a message owed a retry that left the mailbox before it was recorded', async () => {
    const unrecordedStops = new Map<string, { readonly written: boolean }>()
    box.put(7, 'Stop')
    box.put(8, 'still here')
    const failing: Handle = async (_source, uid) => {
      unrecordedStops.set(String(uid), { written: true })
      throw dbFault()
    }
    await drainUnseen(box, { log, attempts, unrecordedStops, handle: failing })
    expect(attempts).toEqual(new Map([[7, 1], [8, 0]]))
    box.remove(7)
    const handled: number[] = []
    expect(await drainUnseen(box, {
      log, attempts, unrecordedStops,
      handle: async (_source, uid) => {
        handled.push(uid)
        return 'recorded'
      },
    })).toEqual({ retryInMs: null })
    expect(handled).toEqual([8])
    expect(attempts.size).toBe(0)
    expect(unrecordedStops.size).toBe(0)
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => String(l.msg).startsWith('INBOUND MESSAGE GONE'))).toEqual([
      {
        level: 'error',
        msg: 'INBOUND MESSAGE GONE — a message waiting to be retried left the mailbox before it could be recorded (archived, deleted or moved); find it in the mail client and handle it by hand',
        uid: 7, failures: 1,
      },
    ])
  })

  /**
   * imapflow answers a SEARCH the server refused with `false`, not an
   * error. That is no answer about the owed UIDs, so none is called gone:
   * each is tried as it is.
   */
  it('calls nothing gone when the server refuses the search for what is owed, and still retries it', async () => {
    box.put(7, 'Stop')
    let fail = true
    const handled: number[] = []
    const handle: Handle = async (_source, uid) => {
      handled.push(uid)
      if (fail) throw dbFault()
      return 'recorded'
    }
    await drain(handle)
    box.open(7)
    box.refuseSearch = (query) => query.uid !== undefined
    fail = false
    expect(await drain(handle)).toEqual({ retryInMs: null })
    expect(handled).toEqual([7, 7])
    expect(attempts.size).toBe(0)
    expect(lines.join('\n')).not.toContain('INBOUND MESSAGE GONE')
  })

  /**
   * INTERNALDATE (review, 2026-10-22): when the server took the message in,
   * so a reply recorded late is dated when it came. A string is imapflow's
   * answer for a date it could not parse, and reads as none.
   */
  it('hands the handler the message’s INTERNALDATE, and null where the server gave none it could read', async () => {
    const friday = new Date('2026-09-11T16:00:00.000Z')
    box.put(1, 'dated', [], friday)
    box.put(2, 'undated')
    box.put(3, 'unparsed', [], 'Fri, 31 Feb 2026 99:99:99 +0000')
    const got: Array<[number, Date | null]> = []
    await drain(async (_source, uid, receivedAt) => {
      got.push([uid, receivedAt])
      return 'recorded'
    })
    expect(got).toEqual([[1, friday], [2, null], [3, null]])
  })
})

describe('uidSet', () => {
  it('writes runs as a:b and the rest listed, ascending, once each', () => {
    expect(uidSet([12, 3, 1, 2, 9, 10, 5, 3])).toBe('1:3,5,9:10,12')
    expect(uidSet([990])).toBe('990')
    expect(uidSet([])).toBe('')
  })
})

/**
 * A UID names a message only within one UIDVALIDITY (RFC 3501), so what the
 * inbox remembers per UID is forgotten when it changes — or when a mailbox
 * did not say it, which leaves nothing to trust across connections.
 */
describe('mailboxRenumbered', () => {
  it('is never true for the first session, and true whenever the UIDVALIDITY differs or is unknown', () => {
    expect(mailboxRenumbered(undefined, '7')).toBe(false)
    expect(mailboxRenumbered(undefined, null)).toBe(false)
    expect(mailboxRenumbered('7', '7')).toBe(false)
    expect(mailboxRenumbered('7', '8')).toBe(true)
    expect(mailboxRenumbered('7', null)).toBe(true)
    expect(mailboxRenumbered(null, '7')).toBe(true)
    expect(mailboxRenumbered(null, null)).toBe(true)
  })

  it('reads the open mailbox’s UIDVALIDITY as text', () => {
    expect(mailboxValidity({ uidValidity: 7n })).toBe('7')
    expect(mailboxValidity({})).toBeNull()
    expect(mailboxValidity(false)).toBeNull()
  })
})

/**
 * imapflow's own pieces, read from the package: `canUseFlag`, the search
 * compiler, and the STORE command. They decide in silence whether a keyword
 * is sent at all, so `lookedKeywordFor` is held to them, not to a restatement.
 */
const requireFromHere = createRequire(import.meta.url)
const imapflowTools = requireFromHere('imapflow/lib/tools.js') as { canUseFlag(mailbox: unknown, flag: string): boolean }
const { searchCompiler } = requireFromHere('imapflow/lib/search-compiler.js') as {
  searchCompiler(connection: unknown, query: object): Array<{ readonly value: unknown }>
}
const imapflowStore = requireFromHere('imapflow/lib/commands/store.js') as (
  connection: unknown, range: string, flags: string[], options: object,
) => Promise<boolean>

/** Every shape of open mailbox the rule distinguishes. */
const OPEN_MAILBOXES: ReadonlyArray<{ readonly name: string; readonly permanentFlags?: ReadonlySet<string> }> = [
  { name: 'no PERMANENTFLAGS' },
  { name: 'any keyword (\\*)', permanentFlags: ANY_KEYWORD },
  { name: 'the keyword named', permanentFlags: new Set([...SYSTEM_FLAGS_ONLY, INBOX_LOOKED_KEYWORD]) },
  { name: 'system flags only', permanentFlags: SYSTEM_FLAGS_ONLY },
  { name: 'none at all', permanentFlags: new Set() },
]

describe('lookedKeywordFor', () => {
  it('takes the keyword where imapflow would send it, and nowhere else', async () => {
    for (const { name, permanentFlags } of OPEN_MAILBOXES) {
      const mailbox = { flags: new Set<string>(), ...(permanentFlags ? { permanentFlags } : {}) }
      const ours = lookedKeywordFor(mailbox)
      expect(ours === null || ours === INBOX_LOOKED_KEYWORD, name).toBe(true)
      // Its rule…
      expect(ours !== null, name).toBe(imapflowTools.canUseFlag(mailbox, INBOX_LOOKED_KEYWORD))
      // …its search: UNKEYWORD sent exactly where the keyword is taken, dropped in silence elsewhere…
      const terms = searchCompiler({ capabilities: new Set(), enabled: new Set(), mailbox }, { seen: false, unKeyword: INBOX_LOOKED_KEYWORD })
        .map((t) => t.value)
      expect(terms, name).toEqual(ours ? ['UNSEEN', 'UNKEYWORD', INBOX_LOOKED_KEYWORD] : ['UNSEEN'])
      // …and its STORE, which sends nothing and answers false for a keyword it will not set.
      const sent: string[] = []
      const stored = await imapflowStore(
        {
          state: 'selected', states: { SELECTED: 'selected' }, capabilities: new Set(), enabled: new Set(), mailbox,
          log: { warn: () => {} },
          exec: async (command: string) => {
            sent.push(command)
            return { next: () => {} }
          },
        },
        '1', [INBOX_LOOKED_KEYWORD], { uid: true },
      )
      expect([stored, sent], name).toEqual(ours ? [true, ['UID STORE']] : [false, []])
    }
  })

  it('sends the watch’s search as UID n:* UNKEYWORD, where the keyword is taken', () => {
    const mailbox = { flags: new Set<string>(), permanentFlags: ANY_KEYWORD }
    expect(lookedKeywordFor(mailbox)).toBe(INBOX_LOOKED_KEYWORD)
    const terms = searchCompiler({ capabilities: new Set(), enabled: new Set(), mailbox }, { uid: '5:*', unKeyword: INBOX_LOOKED_KEYWORD })
      .map((t) => t.value)
    expect(terms).toEqual(['UID', '5:*', 'UNKEYWORD', INBOX_LOOKED_KEYWORD])
  })

  it('falls back with no mailbox open, where imapflow would call any flag usable', () => {
    expect(imapflowTools.canUseFlag(false, INBOX_LOOKED_KEYWORD)).toBe(true)
    expect(lookedKeywordFor(false)).toBeNull()
  })

  it('is an IMAP atom: a $ and letters, no backslash', () => {
    expect(INBOX_LOOKED_KEYWORD).toMatch(/^\$[A-Za-z]+$/)
  })
})

/**
 * Where the worker's watch begins: the mailbox's UIDNEXT when this worker
 * first opened it, kept across reconnects to the same mailbox, begun again
 * only when the mailbox is not the one it was (UIDVALIDITY).
 */
describe('inboxWatchFor', () => {
  const opened = (uidNext: number, uidValidity: bigint = 7n) => ({ permanentFlags: ANY_KEYWORD, uidNext, uidValidity })

  it('begins at the UIDNEXT the mailbox said when first opened', () => {
    expect(inboxWatchFor(null, opened(42))).toEqual({ uidValidity: '7', from: 42 })
  })

  it('keeps where it began across a reconnect to the same mailbox, however much mail came since', () => {
    expect(inboxWatchFor({ uidValidity: '7', from: 42 }, opened(97))).toEqual({ uidValidity: '7', from: 42 })
  })

  it('begins again when the UIDs are not the ones it watched (UIDVALIDITY changed)', () => {
    expect(inboxWatchFor({ uidValidity: '7', from: 42 }, opened(3, 8n))).toEqual({ uidValidity: '8', from: 3 })
  })

  it('watches nothing where the mailbox did not say its UIDNEXT or UIDVALIDITY, or none is open', () => {
    expect(inboxWatchFor(null, false)).toBeNull()
    expect(inboxWatchFor(null, { permanentFlags: ANY_KEYWORD })).toBeNull()
    expect(inboxWatchFor(null, { permanentFlags: ANY_KEYWORD, uidValidity: 7n })).toBeNull()
    expect(inboxWatchFor(null, { permanentFlags: ANY_KEYWORD, uidNext: 0, uidValidity: 7n })).toBeNull()
    expect(inboxWatchFor({ uidValidity: '7', from: 42 }, { permanentFlags: ANY_KEYWORD, uidValidity: 7n })).toBeNull()
  })
})

/**
 * Which flag a settled message gets is whether the worker RECORDED it, read
 * from `handleInboundEmail`'s answer.
 */
describe('inboundSettled', () => {
  const reply = {
    matched: 'message', contactId: 'c', orgId: 'o', touchId: 't', paused: true, suppressed: false, replyKind: 'other',
    duplicate: false, companyId: null, companyDomain: null, optOutNotRecorded: false,
  } as const
  const bounce = { orgId: 'o', contactId: 'c', touchId: 't', permanent: true, code: '5.1.1', marked: true } as const

  it('recorded: a reply matched by its message or its address, a redelivery of one, a report about a message we sent', () => {
    expect(inboundSettled(reply)).toBe('recorded')
    expect(inboundSettled({ ...reply, matched: 'contact' })).toBe('recorded')
    expect(inboundSettled({ ...reply, duplicate: true, paused: false })).toBe('recorded')
    expect(inboundSettled({ matched: 'none', why: 'a permanent bounce', bounce })).toBe('recorded')
    expect(inboundSettled({ matched: 'none', why: 'a temporary failure', bounce: { ...bounce, permanent: false, marked: false } }))
      .toBe('recorded')
  })

  it('not recorded: matched nobody, or no readable sender', () => {
    expect(inboundSettled({ matched: 'none', why: 'no contact has this address' })).toBe('not_recorded')
    expect(inboundSettled({ matched: 'none', why: 'a delivery report that names no message this system sent' })).toBe('not_recorded')
    expect(inboundSettled(null)).toBe('not_recorded')
  })
})

/**
 * The operator's choice on 2026-10-22: the mailbox is theirs, and mail the
 * worker looked at and did not record — an enquiry from somebody not in the
 * CRM — must not look read in Gmail. It keeps the worker's keyword instead,
 * which the search leaves out. Every test here fails on the drain before
 * that day, which marked everything it settled `\Seen`.
 */
describe('drainUnseen, where the mailbox keeps the keyword', () => {
  let box: FakeMailbox
  let attempts: Map<number, number>
  let log: Logger
  let lines: string[]

  beforeEach(async () => {
    box = new FakeMailbox()
    await box.getMailboxLock()
    attempts = new Map()
    ;({ log, lines } = captureLog())
  })

  const drain = (handle: Handle) => drainUnseen(box, { log, handle, attempts, keyword: INBOX_LOOKED_KEYWORD })

  it('leaves mail it did not record unread, with its own keyword, and does not read it again', async () => {
    box.put(1, 'a new enquiry from somebody not in the CRM')
    const handled: number[] = []
    const handle: Handle = async (_source, uid) => {
      handled.push(uid)
      return 'not_recorded'
    }
    expect(await drain(handle)).toEqual({ retryInMs: null })
    expect([box.seen(1), box.looked(1)]).toEqual([false, true])

    expect(await drain(handle)).toEqual({ retryInMs: null })
    expect(handled).toEqual([1])
    expect(box.fetches.get(1)).toBe(1)
    expect(box.queries).toEqual([
      { seen: false, unKeyword: INBOX_LOOKED_KEYWORD },
      { seen: false, unKeyword: INBOX_LOOKED_KEYWORD },
    ])
  })

  it('marks \\Seen only what it recorded — and gives that its keyword too', async () => {
    box.put(1, 'recorded')
    box.put(2, 'a stranger')
    await drain(async (source) => (source.toString() === 'recorded' ? 'recorded' : 'not_recorded'))
    expect([box.seen(1), box.looked(1)]).toEqual([true, true])
    expect([box.seen(2), box.looked(2)]).toEqual([false, true])
  })

  /**
   * Review (2026-10-22): a person who marks a recorded reply unread in
   * Gmail, to come back to it, owns that. Marked `\\Seen` alone, it matched
   * the search again: the next drain fetched it, handed it to the triage
   * model again, and marked it read over the person — and one with no
   * Message-ID was recorded twice. With the keyword beside `\\Seen`, in one
   * STORE, the search leaves it out whatever a person does with `\\Seen`.
   */
  it('does not read a recorded reply again when a person marks it unread, nor mark it read over them', async () => {
    box.put(1, 'a reply it records')
    const handled: number[] = []
    const handle: Handle = async (_source, uid) => {
      handled.push(uid)
      return 'recorded'
    }
    await drain(handle)
    expect([box.seen(1), box.looked(1)]).toEqual([true, true])

    box.markUnread(1)
    expect(await drain(handle)).toEqual({ retryInMs: null })
    expect(handled).toEqual([1])
    expect(box.fetches.get(1)).toBe(1)
    expect([box.seen(1), box.looked(1)]).toEqual([false, true])
  })

  /**
   * Review (2026-10-22): the worker's Mac sleeps overnight, a "Stop"
   * arrives, and the operator reads it on their phone before the worker
   * wakes. Gmail marks it `\\Seen`, and a search for unseen mail never
   * found it again: no suppression, no pause, and the follow-ups went on.
   * From the UID the worker began watching at, everything it settles carries
   * its keyword, so there the keyword alone says what it has read — mail
   * a person opened first included. Below it, `\\Seen` still decides: that
   * mail was marked read by the worker before the keyword, and is never
   * read again.
   */
  it('reads mail a person opened first from the UID it began watching at, and nothing older', async () => {
    box.put(1, 'read in the mail client long ago', ['\\Seen'])
    box.put(4, 'opened before the worker began watching', ['\\Seen'])
    box.put(5, 'Stop', ['\\Seen'])
    box.put(6, 'not opened yet')
    const handled: number[] = []
    const handle: Handle = async (_source, uid) => {
      handled.push(uid)
      return uid === 5 ? 'recorded' : 'not_recorded'
    }
    const watching = { log, handle, attempts, keyword: INBOX_LOOKED_KEYWORD, openedFrom: 5 }
    expect(await drainUnseen(box, watching)).toEqual({ retryInMs: null })
    expect(handled).toEqual([5, 6])
    expect([5, 6].map((uid) => [box.seen(uid), box.looked(uid)])).toEqual([[true, true], [false, true]])
    expect(box.queries).toEqual([
      { seen: false, unKeyword: INBOX_LOOKED_KEYWORD },
      { uid: '5:*', unKeyword: INBOX_LOOKED_KEYWORD },
    ])

    // Nothing is read twice, and nothing from before the watch at all.
    await drainUnseen(box, watching)
    expect(handled).toEqual([5, 6])
    expect([1, 4].map((uid) => [box.fetches.get(uid), box.looked(uid)])).toEqual([[undefined, false], [undefined, false]])
  })

  /**
   * RFC 3501: `*` is the largest UID in use, and a range is unordered, so
   * `n:*` with nothing at or above n still matches the newest message. Taken
   * at its word, a drain just after the watch began would read the newest
   * message from before it — mail the worker marked read before the
   * keyword, or one a person opened before the worker was watching.
   */
  it('keeps from the watch only what is at or above its UID, as n:* does not', async () => {
    box.put(4, 'opened before the worker began watching', ['\\Seen'])
    const handled: number[] = []
    await drainUnseen(box, {
      log, attempts, keyword: INBOX_LOOKED_KEYWORD, openedFrom: 5,
      handle: async (_source, uid) => {
        handled.push(uid)
        return 'not_recorded'
      },
    })
    expect(handled).toEqual([])
    expect([box.fetches.get(4), box.looked(4)]).toEqual([undefined, false])
    // The control: the server's answer to that search did name it.
    expect(await box.search({ uid: '5:*', unKeyword: INBOX_LOOKED_KEYWORD })).toEqual([4])
  })

  /**
   * The review's scenario (2026-10-22): the worker restarts and its watch
   * begins at UIDNEXT 1000. UID 990, a reply from just before, is still
   * unseen; the boot drain cannot reach the database, so it is left to
   * retry — and the operator then opens it in Gmail. `\\Seen` takes it out
   * of the search for unseen mail, and 990 < 1000 keeps it out of the
   * watch's: drains two to seven read nothing, its count stayed at 1, and
   * no line said a reply was lost.
   */
  it('retries a reply that failed below the watch, although a person then opened it', async () => {
    box.put(990, 'Stop')
    let fail = true
    const handled: number[] = []
    const watching = {
      log, attempts, keyword: INBOX_LOOKED_KEYWORD, openedFrom: 1000,
      handle: async (_source: Buffer, uid: number): Promise<InboundSettled> => {
        handled.push(uid)
        if (fail) throw dbFault()
        return 'recorded'
      },
    }
    expect(await drainUnseen(box, watching)).toEqual({ retryInMs: DRAIN_TIMING.retryMs })
    box.open(990)
    fail = false
    expect(await drainUnseen(box, watching)).toEqual({ retryInMs: null })
    expect(handled).toEqual([990, 990])
    expect([box.seen(990), box.looked(990)]).toEqual([true, true])
    expect(attempts.size).toBe(0)
    expect(box.queries.at(-1)).toEqual({ uid: '990', unKeyword: INBOX_LOOKED_KEYWORD })
  })

  it('leaves unread, with the keyword, what can never be handled: unreadable, or with no source', async () => {
    box.put(2, '\u0000 not a mail')
    box.put(3, null)
    const r = await drain(async () => {
      throw new UnreadableInboundMessage('TypeError')
    })
    expect(r).toEqual({ retryInMs: null })
    expect([2, 3].map((uid) => [box.seen(uid), box.looked(uid)])).toEqual([[false, true], [false, true]])
    expect(attempts.size).toBe(0)
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>)).toEqual([
      { level: 'error', msg: 'could not read an inbound message; left unread for a person', uid: 2, error: 'TypeError' },
    ])
  })

  it(`abandons a message on its ${INBOUND_MAX_ATTEMPTS}th failure unread, with the keyword, and says it stays unread`, async () => {
    box.put(9, 'From: priya@rentman.io\r\n\r\nPlease unsubscribe me.')
    attempts.set(9, INBOUND_MAX_ATTEMPTS - 1)
    expect(await drain(async () => { throw dbFault() })).toEqual({ retryInMs: null })
    expect([box.seen(9), box.looked(9)]).toEqual([false, true])
    expect(attempts.has(9)).toBe(false)
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>)).toEqual([
      {
        level: 'error', msg: 'INBOUND MESSAGE ABANDONED — it stays unread in the mailbox for a person; handle it by hand',
        uid: 9, error: 'DatabaseError',
      },
    ])
  })

  /**
   * Unchanged: a fault while recording is neither flag, retried on the same
   * clock and charged by the same rule — beside a stranger's mail, which is
   * settled with the keyword on the first pass and never read again.
   */
  it('still leaves a message whose recording threw with neither flag, and records it on the retry', async () => {
    box.put(7, 'Stop')
    box.put(8, 'a stranger')
    let fail = true
    const handled: number[] = []
    const handle: Handle = async (source, uid) => {
      handled.push(uid)
      if (source.toString() === 'a stranger') return 'not_recorded'
      if (fail) throw dbFault()
      return 'recorded'
    }
    expect(await drain(handle)).toEqual({ retryInMs: DRAIN_TIMING.retryMs })
    expect([box.seen(7), box.looked(7), attempts.get(7)]).toEqual([false, false, 1])
    expect([box.seen(8), box.looked(8)]).toEqual([false, true])
    expect(JSON.parse(lines.at(-1)!)).toEqual({
      level: 'error', msg: 'could not record an inbound message; left unseen to retry',
      uid: 7, error: 'DatabaseError', attempt: 1, of: INBOUND_MAX_ATTEMPTS,
    })

    fail = false
    expect(await drain(handle)).toEqual({ retryInMs: null })
    expect([box.seen(7), box.looked(7)]).toEqual([true, true])
    expect(attempts.size).toBe(0)
    expect(handled).toEqual([7, 8, 7])
  })

  /**
   * The control: handed the keyword on a mailbox that will not keep it,
   * imapflow drops it from the search AND from the flag in silence, and the
   * same mail is read on every drain for ever. That is why the decision is
   * `lookedKeywordFor`'s, from the mailbox, and never assumed.
   */
  it('the control: on a mailbox that will not keep the keyword, asking anyway reads the same mail every time', async () => {
    const plain = new FakeMailbox(SYSTEM_FLAGS_ONLY)
    await plain.getMailboxLock()
    plain.put(1, 'a stranger')
    const deps = { log, attempts, keyword: INBOX_LOOKED_KEYWORD, handle: async (): Promise<InboundSettled> => 'not_recorded' }
    await drainUnseen(plain, deps)
    await drainUnseen(plain, deps)
    expect([plain.seen(1), plain.looked(1), plain.fetches.get(1)]).toEqual([false, false, 2])
    // What the session hands the drain for that mailbox instead: no keyword, so `\Seen`.
    expect(lookedKeywordFor(plain.mailbox)).toBeNull()
  })
})

/**
 * The whole loop, minus the server: `startInbox` on a fake mailbox, a real
 * database, and the real `handleInboundMessage`.
 */
describe('startInbox', () => {
  let test: TestDb
  let db: AgencyDb
  let stop: (() => Promise<void>) | null
  let orgId: string
  let contactId: string
  let sentId: string

  const raw = (headers: string, body: string): string => `${headers.trim()}\r\n\r\n${body}`
  const reply = (body: string, id: string, from = 'Priya <priya@rentman.io>'): string =>
    raw(
      `From: ${from}
To: outreach@agency.test
Subject: Re: A gap on your security page
Message-ID: ${id}
In-Reply-To: <sent-1@agency.test>`,
      body,
    )
  /** A new enquiry from somebody no contact anywhere is: what a person must not miss. */
  const enquiry = (id: string): string =>
    raw(
      `From: Neha <neha@newclinic.in>
To: outreach@agency.test
Subject: A website for our clinic
Message-ID: ${id}`,
      'Hello — could you build us a website? Please call.',
    )
  /** A delivery report, the way Postfix writes one, returning the message `messageId`. */
  const bounceOf = (messageId: string): string =>
    [
      'From: Mail Delivery System <MAILER-DAEMON@mx.example.org>',
      'To: outreach@agency.test',
      'Subject: Undelivered Mail Returned to Sender',
      'MIME-Version: 1.0',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="B"',
      '',
      '--B',
      'Content-Type: text/plain',
      '',
      'Your message could not be delivered.',
      '--B',
      'Content-Type: message/delivery-status',
      '',
      'Reporting-MTA: dns; mx.example.org',
      '',
      'Final-Recipient: rfc822; priya@rentman.io',
      'Action: failed',
      'Status: 5.1.1',
      '',
      '--B',
      'Content-Type: message/rfc822',
      '',
      'From: outreach@agency.test',
      'To: priya@rentman.io',
      `Message-ID: ${messageId}`,
      '',
      'Hello.',
      '--B--',
      '',
    ].join('\r\n')

  beforeEach(async () => {
    test = await migratedDb()
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    stop = null
    const [org] = await db.insert(schema.orgs).values({ name: 'Agency' }).returning({ id: schema.orgs.id })
    orgId = org!.id
    const [company] = await db
      .insert(schema.companies)
      .values({ orgId, domain: 'rentman.io', timeZone: 'Europe/London' })
      .returning({ id: schema.companies.id })
    const [contact] = await db
      .insert(schema.contacts)
      .values({ orgId, companyId: company!.id, email: 'priya@rentman.io', timeZone: 'Europe/London' })
      .returning({ id: schema.contacts.id })
    contactId = contact!.id
    const [sent] = await db.insert(schema.touches).values({
      orgId, contactId, companyId: company!.id, channel: 'email', direction: 'out', status: 'sent',
      recipient: 'priya@rentman.io', sentAt: NOON, providerId: '<sent-1@agency.test>',
      subject: 'A gap on your security page', body: 'Hello.',
    }).returning({ id: schema.touches.id })
    sentId = sent!.id
    // `recordInboundReply` says OPT-OUT NOT RECORDED on stderr when a stop is rolled back.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
  }, 30_000)

  afterEach(async () => {
    await stop?.()
    vi.restoreAllMocks()
    await test?.close()
  })

  const start = (
    box: FakeMailbox,
    target: AgencyDb,
    timing: { retryMs: number; refreshMs: number },
    alarms: SlackOptOutNotRecordedEvent[] | null = null,
  ) => {
    const { log, lines } = captureLog()
    stop = startInbox({
      db: target,
      log,
      config: { host: 'imap.test', port: 993, secure: true, user: 'outreach', password: 'x', mailbox: 'INBOX' },
      optOutAlarm: alarms
        ? async (event) => {
            alarms.push(event)
          }
        : null,
      now: () => NOON,
      connect: () => box,
      timing,
    })
    return lines
  }
  const suppressions = async () =>
    (await db.select().from(schema.suppressions)).map((s) => ({ kind: s.kind, value: s.value, source: s.source }))
  const notRecordedRows = async () =>
    db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.orgId, orgId), eq(schema.auditLog.action, 'contact.opt_out_not_recorded')))
  const contactRow = async () => (await db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId)))[0]!
  /** Every write of an inbound row fails, whatever transaction it is in; everything else works. */
  const refusingReplies = (): AgencyDb =>
    throughTransactions(db, {
      get(target, prop, receiver) {
        if (prop === 'insert') {
          return (table: unknown) => {
            if (table === schema.touches) throw Object.assign(new Error('the database is down'), { name: 'DatabaseError' })
            return (target as AgencyDb).insert(table as typeof schema.suppressions)
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })
  const said = (lines: string[]) => lines.map((l) => JSON.parse(l) as Record<string, unknown>)

  /**
   * The probe: a "stop" whose transaction the engine aborts. Before, it was
   * marked seen with nothing recorded; now it stays unseen, the retry timer
   * wakes the idle, and the next drain records it — suppression and all.
   */
  it('retries a "stop" whose recording the database refused, and records it, while the mailbox idles', async () => {
    await failOnce(test.pg, { table: 'contacts', event: 'UPDATE' })
    const box = new FakeMailbox()
    box.put(7, reply('Stop', '<stop-7@rentman.io>'))
    // Beside it, an enquiry from somebody not in the CRM (2026-10-22).
    box.put(8, enquiry('<enquiry-8@newclinic.in>'))
    const alarms: SlackOptOutNotRecordedEvent[] = []
    const lines = start(box, db, { retryMs: 20, refreshMs: 60_000 }, alarms)

    await vi.waitFor(() => expect(box.seen(7)).toBe(true), { timeout: 10_000 })
    expect(box.searches).toBeGreaterThanOrEqual(2)
    // The stop: retried, recorded, read — and given the keyword once it was
    // recorded, never before. The enquiry: settled on the first pass, unread,
    // and never read again.
    expect(box.looked(7)).toBe(true)
    expect(box.fetches.get(7)).toBeGreaterThanOrEqual(2)
    expect([box.seen(8), box.looked(8), box.fetches.get(8)]).toEqual([false, true, 1])
    expect(await suppressions()).toEqual([{ kind: 'email', value: 'priya@rentman.io', source: 'reply' }])
    const inbound = await db.select().from(schema.touches).where(eq(schema.touches.direction, 'in'))
    expect(inbound.map((t) => t.replyKind)).toEqual(['opted_out'])
    expect(lines.some((l) => l.includes('left unseen to retry') && l.includes('"uid":7'))).toBe(true)
    expect(lines.join('\n')).not.toContain('ABANDONED')
    // The first failure was said out loud, as the webhooks say it — once —
    // and the pause it wrote stands over the retry's.
    expect(alarms).toEqual([{ kind: 'opt_out_not_recorded', orgId, touchId: sentId, contactId, path: 'reply' }])
    expect(await notRecordedRows()).toHaveLength(1)
    expect(pauseReasonClass((await contactRow()).pausedReason)).toBe('opt_out_not_recorded')
  })

  /**
   * The operator's mailbox (2026-10-22): a stranger's enquiry, and a mail
   * with no readable sender, stay UNREAD for a person — they carry the
   * worker's keyword instead, so no later drain reads them again — while a
   * reply it recorded, and a redelivery of that reply, are marked read.
   */
  it('leaves mail it did not record unread for a person, marks what it recorded read, and reads none of it twice', async () => {
    const box = new FakeMailbox()
    box.put(1, reply('Thursday works — send an invite.', '<yes-1@rentman.io>'))
    box.put(2, enquiry('<enquiry-2@newclinic.in>'))
    box.put(3, raw('To: outreach@agency.test\nSubject: (nobody)\nMessage-ID: <nobody-3@agency.test>', 'Hello.'))
    // The same reply again — a server that presented it twice.
    box.put(5, reply('Thursday works — send an invite.', '<yes-1@rentman.io>'))
    const lines = start(box, db, { retryMs: 20, refreshMs: 60_000 })

    await vi.waitFor(() => expect([1, 2, 3, 5].every((uid) => box.settled(uid))).toBe(true), { timeout: 10_000 })
    expect([1, 2, 3, 5].map((uid) => [box.seen(uid), box.looked(uid)])).toEqual([
      [true, true],
      [false, true],
      [false, true],
      [true, true],
    ])
    const inbound = await db.select().from(schema.touches).where(eq(schema.touches.direction, 'in'))
    expect(inbound).toHaveLength(1)

    // Another drain, on new mail: nothing settled before is fetched again.
    await vi.waitFor(() => expect(box.idling).toBe(true), { timeout: 10_000 })
    box.deliver(6, reply('One more thing.', '<more-6@rentman.io>'))
    await vi.waitFor(() => expect(box.seen(6)).toBe(true), { timeout: 10_000 })
    expect([1, 2, 3, 5].map((uid) => box.fetches.get(uid))).toEqual([1, 1, 1, 1])
    expect(box.queries.every((q) => q.unKeyword === INBOX_LOOKED_KEYWORD)).toBe(true)
    expect(said(lines).filter((l) => l.msg === 'inbound mail did not match a contact')).toEqual([
      { level: 'info', msg: 'inbound mail did not match a contact', uid: 2, why: 'no contact has this address' },
    ])
    // Said once for the session, however many drains it ran — with where
    // its watch began: the UIDNEXT the mailbox said when it was opened.
    expect(said(lines).filter((l) => String(l.msg).startsWith('inbox: '))).toEqual([
      {
        level: 'info', msg: 'inbox: mail the worker does not record stays unread for a person',
        keyword: INBOX_LOOKED_KEYWORD, readsOpenedMailFromUid: 6,
      },
    ])
    expect(lines.join('\n')).not.toContain('neha@')
  })

  it('marks a delivery report about a message we sent read, and leaves one about nothing we sent unread', async () => {
    const box = new FakeMailbox()
    box.put(1, bounceOf('<sent-1@agency.test>'))
    box.put(2, bounceOf('<never-sent@agency.test>'))
    start(box, db, { retryMs: 20, refreshMs: 60_000 })

    await vi.waitFor(() => expect(box.settled(1) && box.settled(2)).toBe(true), { timeout: 10_000 })
    expect([box.seen(1), box.looked(1)]).toEqual([true, true])
    expect([box.seen(2), box.looked(2)]).toEqual([false, true])
    // The first was recorded: the address is marked, by its report's code.
    const contact = await contactRow()
    expect([contact.emailBouncedAt, contact.emailBounceCode]).toEqual([NOON, '5.1.1'])
  })

  /**
   * A mailbox that will not keep a keyword of the worker's own: everything
   * it settles is marked read, exactly as before 2026-10-22 — the search asks
   * for unseen alone, so nothing is read twice — and the session says so,
   * once, at warn, because the operator reads that mailbox too.
   */
  it('falls back to marking everything read on a mailbox that will not keep the keyword, says so once, and reads nothing twice', async () => {
    const box = new FakeMailbox(SYSTEM_FLAGS_ONLY)
    box.put(1, reply('Thursday works — send an invite.', '<yes-1@rentman.io>'))
    box.put(2, enquiry('<enquiry-2@newclinic.in>'))
    const lines = start(box, db, { retryMs: 20, refreshMs: 60_000 })

    await vi.waitFor(() => expect(box.seen(1) && box.seen(2)).toBe(true), { timeout: 10_000 })
    await vi.waitFor(() => expect(box.idling).toBe(true), { timeout: 10_000 })
    box.deliver(3, enquiry('<enquiry-3@newclinic.in>'))
    await vi.waitFor(() => expect(box.seen(3)).toBe(true), { timeout: 10_000 })

    expect([1, 2, 3].map((uid) => [box.looked(uid), box.fetches.get(uid)])).toEqual([[false, 1], [false, 1], [false, 1]])
    expect(box.queries.length).toBeGreaterThanOrEqual(2)
    expect(box.queries.every((q) => q.unKeyword === undefined)).toBe(true)
    expect(said(lines).filter((l) => String(l.msg).startsWith('inbox: '))).toEqual([
      {
        level: 'warn',
        msg: 'inbox: this mailbox will not keep a keyword of the worker’s own, so every message the worker reads is marked read — a new enquiry from somebody not in the CRM will look read in the mail client too',
        keyword: INBOX_LOOKED_KEYWORD,
      },
    ])
  })

  /**
   * The crash this fixes: imapflow reports a connection it lost as an
   * 'error' EVENT, and an EventEmitter throws one nobody listens for out of
   * the process — so the Mac's network going quiet across a sleep stopped
   * the whole worker ("Socket timeout", ETIMEOUT), the sender and chat with
   * it. The session hears it now: it ends, the reconnect line names the
   * cause rather than the "Connection not available" the close turns it
   * into, and a new connection reads the mailbox again.
   */
  it('survives a connection imapflow reports lost, and reads the mailbox again on a new one', async () => {
    const first = new FakeMailbox()
    const second = new FakeMailbox()
    second.put(5, reply('Thanks, tell me more.', '<more-5@rentman.io>'))
    const boxes = [first, second]
    let connects = 0
    const { log, lines } = captureLog()
    const logins: string[] = []
    stop = startInbox({
      db,
      log,
      config: { host: 'imap.test', port: 993, secure: true, user: 'outreach', password: 'x', mailbox: 'INBOX' },
      optOutAlarm: null,
      now: () => NOON,
      connect: () => boxes[Math.min(connects++, boxes.length - 1)]!,
      timing: { retryMs: 20, refreshMs: 60_000 },
      onLogin: (state) => logins.push(state),
    })
    await vi.waitFor(() => expect(first.idling).toBe(true))

    // With nobody listening, this throws — out of the worker, in production.
    expect(() => first.drop(Object.assign(new Error('Socket timeout'), { code: 'ETIMEOUT' }))).not.toThrow()

    const reconnecting = () => said(lines).filter((l) => l.msg === 'inbox connection dropped; reconnecting')
    await vi.waitFor(() => expect(reconnecting()).toHaveLength(1))
    expect(reconnecting()[0]).toMatchObject({ level: 'warn', reason: 'ETIMEOUT', hint: expect.stringContaining('slept') })
    // The back-off is five seconds; then the new connection drains what came in meanwhile.
    await vi.waitFor(() => expect(second.seen(5)).toBe(true), { timeout: 12_000 })
    expect(connects).toBe(2)
    // One drain on the first connection: its search for unseen mail.
    expect(first.queries.filter((q) => q.seen === false)).toHaveLength(1)
    // Each session's outcome reaches the heartbeat: open, dropped, open again.
    expect(logins).toEqual(['ok', 'unreachable', 'ok'])
  }, 30_000)

  /**
   * Review (2026-10-22): the Mac slept, the connection dropped, a "Stop"
   * arrived, and the operator opened it on their phone before the worker
   * woke. Read as unseen-only, it was never recorded — no suppression, no
   * pause, and the follow-ups went on. It is read on the new connection now,
   * because the watch began when this worker first opened the mailbox and
   * the reconnect is to the same one; and a reply read in the mail client
   * before the watch began is not read at all.
   */
  it('records a "stop" a person opened while the worker slept, on the next connection — and nothing from before the watch', async () => {
    const old = reply('Thanks — we will think about it.', '<old-1@rentman.io>')
    const first = new FakeMailbox()
    first.put(1, old, ['\\Seen'])
    const second = new FakeMailbox()
    second.put(1, old, ['\\Seen'])
    second.put(2, reply('Stop', '<stop-2@rentman.io>'), ['\\Seen'])
    const boxes = [first, second]
    let connects = 0
    const { log, lines } = captureLog()
    stop = startInbox({
      db,
      log,
      config: { host: 'imap.test', port: 993, secure: true, user: 'outreach', password: 'x', mailbox: 'INBOX' },
      optOutAlarm: null,
      now: () => NOON,
      connect: () => boxes[Math.min(connects++, boxes.length - 1)]!,
      timing: { retryMs: 20, refreshMs: 60_000 },
    })
    await vi.waitFor(() => expect(first.idling).toBe(true))
    first.drop(Object.assign(new Error('Socket timeout'), { code: 'ETIMEOUT' }))

    await vi.waitFor(() => expect(second.looked(2)).toBe(true), { timeout: 12_000 })
    expect(await suppressions()).toEqual([{ kind: 'email', value: 'priya@rentman.io', source: 'reply' }])
    const inbound = await db.select().from(schema.touches).where(eq(schema.touches.direction, 'in'))
    expect(inbound.map((t) => t.replyKind)).toEqual(['opted_out'])
    expect([first.fetches.get(1), second.fetches.get(1), second.looked(1)]).toEqual([undefined, undefined, false])
    // Said each session: where the watch began, which the reconnect kept.
    expect(said(lines).filter((l) => String(l.msg).startsWith('inbox: '))).toEqual([
      { level: 'info', msg: 'inbox: mail the worker does not record stays unread for a person', keyword: INBOX_LOOKED_KEYWORD, readsOpenedMailFromUid: 2 },
      { level: 'info', msg: 'inbox: mail the worker does not record stays unread for a person', keyword: INBOX_LOOKED_KEYWORD, readsOpenedMailFromUid: 2 },
    ])
  }, 30_000)

  /**
   * Review (2026-10-22): the inbox remembers per UID — the failures, and the
   * stops already said out loud — and a UID names a message only within one
   * UIDVALIDITY. A stop mid-retry at UID 7, then a mailbox rebuilt under a
   * new UIDVALIDITY with a DIFFERENT stop at UID 7 whose recording throws:
   * the old `{ written: true }` silenced it — no pause, no row, no alarm —
   * and it inherited the first stop's failures. Both are forgotten when the
   * UIDVALIDITY changes now, whether or not the session keeps the keyword.
   */
  it('forgets what it was retrying when the mailbox’s UIDs are renumbered: a new stop at an old UID is said out loud', async () => {
    const first = new FakeMailbox(ANY_KEYWORD, 1n)
    first.put(7, reply('Stop', '<stop-a@rentman.io>'))
    const second = new FakeMailbox(ANY_KEYWORD, 2n)
    second.put(7, reply('Please unsubscribe me.', '<stop-b@rentman.io>'))
    const boxes = [first, second]
    let connects = 0
    const { log, lines } = captureLog()
    const alarms: SlackOptOutNotRecordedEvent[] = []
    stop = startInbox({
      db: refusingReplies(),
      log,
      config: { host: 'imap.test', port: 993, secure: true, user: 'outreach', password: 'x', mailbox: 'INBOX' },
      optOutAlarm: async (event) => {
        alarms.push(event)
      },
      now: () => NOON,
      connect: () => boxes[Math.min(connects++, boxes.length - 1)]!,
      // A retry far off: the first stop is mid-retry when the mailbox changes.
      timing: { retryMs: 60_000, refreshMs: 60_000 },
    })
    await vi.waitFor(() => expect(first.idling).toBe(true))
    expect(alarms).toHaveLength(1)
    first.drop(Object.assign(new Error('Socket timeout'), { code: 'ETIMEOUT' }))

    await vi.waitFor(() => expect(alarms).toHaveLength(2), { timeout: 12_000 })
    expect(alarms[1]).toEqual({ kind: 'opt_out_not_recorded', orgId, touchId: sentId, contactId, path: 'reply' })
    expect(await notRecordedRows()).toHaveLength(2)
    const out = said(lines)
    expect(out.filter((l) => String(l.msg).startsWith('inbox: the mailbox’s UIDs'))).toEqual([
      {
        level: 'warn',
        msg: 'inbox: the mailbox’s UIDs are not the ones last read (UIDVALIDITY changed); what was waiting to be retried is read again as new',
        forgotten: 1,
      },
    ])
    // The second stop's first failure is its first, not the first stop's second.
    expect(out.filter((l) => l.msg === 'could not record an inbound message; left unseen to retry').map((l) => l.attempt)).toEqual([1, 1])
    // And the new mailbox was never asked for the old one's UIDs.
    expect(second.queries.some((q) => q.uid === '7')).toBe(false)
  }, 30_000)

  /**
   * Review (2026-10-22): a reply read late — the watch exists to record
   * replies a person opened first, so late is the usual case — was dated
   * when it was recorded, and "call me on Monday", sent on a Friday and
   * recorded the Tuesday after, became a task for the Monday a week on,
   * saying the reply came on Tuesday. It is dated by its INTERNALDATE now;
   * the pause is still when it was recorded.
   */
  it('dates a reply read late by when it came, and reads "on Monday" from that day', async () => {
    // Friday 11 September 2026; recorded Tuesday the 15th (NOON).
    const friday = new Date('2026-09-11T16:00:00.000Z')
    const box = new FakeMailbox()
    box.put(4, reply('Busy this week. Please call me on Monday.', '<later-4@rentman.io>'), [], friday)
    start(box, db, { retryMs: 20, refreshMs: 60_000 })

    await vi.waitFor(() => expect(box.seen(4)).toBe(true), { timeout: 10_000 })
    const [inbound] = await db.select().from(schema.touches).where(eq(schema.touches.direction, 'in'))
    expect(inbound!.sentAt).toEqual(friday)
    const tasks = await db.select().from(schema.tasks)
    expect(tasks).toHaveLength(1)
    // Monday 14 September, 10:00 in London (BST) — not the 21st.
    expect(tasks[0]!.dueAt).toEqual(new Date('2026-09-14T09:00:00.000Z'))
    expect(tasks[0]!.detail).toContain('Their reply on 2026-09-11')
    expect((await contactRow()).pausedReason).toBe(`replied ${NOON.toISOString()}`)
  })

  it('says a mailbox that refuses the login is refused, for the heartbeat', async () => {
    class Refusing extends FakeMailbox {
      override async connect(): Promise<void> {
        throw Object.assign(new Error('Authentication failed.'), { authenticationFailed: true })
      }
    }
    const { log } = captureLog()
    const logins: string[] = []
    stop = startInbox({
      db,
      log,
      config: { host: 'imap.test', port: 993, secure: true, user: 'outreach', password: 'x', mailbox: 'INBOX' },
      optOutAlarm: null,
      now: () => NOON,
      connect: () => new Refusing(),
      onLogin: (state) => logins.push(state),
    })
    await vi.waitFor(() => expect(logins[0]).toBe('refused'))
  })

  /**
   * The probe (review round 6): a "stop" that never records. It used to be
   * retried and abandoned with log lines only — the contact live, nothing
   * in /audit, nothing in Slack. Now its FIRST failure pauses them, writes
   * the row /compliance and the digest count and raises the alarm, and the
   * retries and the abandonment say nothing more.
   */
  it(`pauses, audits and alarms a "stop" it cannot record on its first failure — once in ${INBOUND_MAX_ATTEMPTS} attempts`, async () => {
    const box = new FakeMailbox()
    box.put(9, reply('Please unsubscribe me.', '<stop-9@rentman.io>'))
    const alarms: SlackOptOutNotRecordedEvent[] = []
    const lines = start(box, refusingReplies(), { retryMs: 2, refreshMs: 60_000 }, alarms)

    await vi.waitFor(() => expect(box.looked(9)).toBe(true), { timeout: 10_000 })
    const out = said(lines)
    expect(out.filter((l) => String(l.msg).startsWith('INBOUND MESSAGE ABANDONED'))).toHaveLength(1)

    expect(alarms).toEqual([{ kind: 'opt_out_not_recorded', orgId, touchId: sentId, contactId, path: 'reply' }])
    const rows = await notRecordedRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actor: 'system', subjectType: 'contact', subjectId: contactId, detail: { channel: 'email', why: 'record_failed' },
    })
    const contact = await contactRow()
    expect(contact.pausedAt).toEqual(NOON)
    expect(contact.pausedReason).toBe(`opt-out not recorded: reply ${NOON.toISOString()} (record_failed)`)

    // Said once, before the first retry was asked for — ids, never the words.
    const loud = out.filter((l) => String(l.msg).startsWith('OPT-OUT NOT RECORDED — a reply that asked to stop'))
    expect(loud).toEqual([
      {
        level: 'error',
        msg: expect.stringContaining('could not be recorded'),
        uid: 9, error: 'DatabaseError', orgId, contactId, fromIsContact: true, paused: true, audited: true, alarm: 'raised',
      },
    ])
    expect(out.indexOf(loud[0]!)).toBeLessThan(out.findIndex((l) => l.msg === 'could not record an inbound message; left unseen to retry'))
    // The recorder's own rolled-back line still goes where it always went.
    const stderr = vi.mocked(console.error).mock.calls.map((c) => String(c[0]))
    expect(stderr.filter((l) => l.includes('the reply was rolled back'))).toHaveLength(INBOUND_MAX_ATTEMPTS)
    expect(JSON.stringify([lines, stderr, rows])).not.toContain('priya@')
    expect(JSON.stringify([lines, stderr, rows])).not.toContain('unsubscribe me')
  })

  it('writes on a later failure the row the first could not, and raises the alarm only once', async () => {
    await failOnce(test.pg, { table: 'audit_log', event: 'INSERT', when: `NEW.action = 'contact.opt_out_not_recorded'` })
    const box = new FakeMailbox()
    box.put(9, reply('Stop', '<stop-9@rentman.io>'))
    const alarms: SlackOptOutNotRecordedEvent[] = []
    const lines = start(box, refusingReplies(), { retryMs: 2, refreshMs: 60_000 }, alarms)

    await vi.waitFor(() => expect(box.looked(9)).toBe(true), { timeout: 10_000 })
    expect(alarms).toHaveLength(1)
    expect(await notRecordedRows()).toHaveLength(1)
    const loud = said(lines).filter((l) => String(l.msg).startsWith('OPT-OUT NOT RECORDED — a reply that asked to stop'))
    expect(loud.map((l) => [l.audited, l.alarm])).toEqual([
      [false, 'raised'],
      [true, 'already_raised'],
    ])
  })

  /**
   * Review round 7, [7], on IMAP. Priya's colleague replies all to our
   * message asking to be taken off; the reply is filed under Priya, and its
   * first recording fails. `stopNotRecorded` held PRIYA as an opt-out nobody
   * recorded — a pause no Resume lifts and a row /inbox reads however old —
   * and the retry, which suppressed the colleague, left her locked out for
   * good. She is held as any reply holds her now, and the row and the alarm
   * are about the colleague.
   */
  it('holds the contact only as a reply when a colleague’s stop cannot be recorded, and frees them once it is', async () => {
    await failOnce(test.pg, { table: 'touches', event: 'INSERT', when: "NEW.direction = 'in'" })
    const box = new FakeMailbox()
    box.put(8, reply('Please remove me from your list.', '<sam-8@rentman.io>', 'Sam <sam@rentman.io>'))
    const alarms: SlackOptOutNotRecordedEvent[] = []
    const lines = start(box, db, { retryMs: 20, refreshMs: 60_000 }, alarms)

    await vi.waitFor(() => expect(box.seen(8)).toBe(true), { timeout: 10_000 })
    // The retry recorded it: the colleague's address, never Priya's.
    expect(await suppressions()).toEqual([{ kind: 'email', value: 'sam@rentman.io', source: 'reply' }])
    expect(alarms).toEqual([
      { kind: 'opt_out_not_recorded', orgId, touchId: sentId, contactId: null, path: 'reply', fromIsContact: false },
    ])
    const rows = await notRecordedRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actor: 'system', subjectType: 'touch', subjectId: sentId,
      detail: { channel: 'email', why: 'record_failed', fromIsContact: false, filedUnder: contactId },
    })
    const loud = said(lines).filter((l) => String(l.msg).startsWith('OPT-OUT NOT RECORDED — a reply that asked to stop'))
    expect(loud).toEqual([expect.objectContaining({ uid: 8, contactId, fromIsContact: false, paused: true, audited: true })])

    // Priya: paused as any reply pauses her, and a person's to resume.
    const contact = await contactRow()
    expect(contact.pausedReason).toBe(`replied ${NOON.toISOString()}`)
    const [owner] = await db.insert(schema.users).values({ orgId, email: 'owner@agency.test', role: 'owner' })
      .returning({ id: schema.users.id })
    expect(await contactResumeByHand(db, {
      orgId, contact: { id: contactId }, expectedReason: contact.pausedReason, actor: owner!.id,
    })).toEqual({ ok: true })
    expect(JSON.stringify([lines, rows])).not.toContain('sam@')
  })

  /**
   * Review round 8, [2], on IMAP: the colleague is a contact here too. The
   * recorder names them on its rolled-back line, and the first failure holds
   * them as the one who asked — the retry, which suppresses them, leaves that
   * standing, as it leaves the contact's own.
   */
  it('holds a colleague who is a contact here as the one who asked, on the first failure', async () => {
    const [sam] = await db
      .insert(schema.contacts)
      .values({ orgId, companyId: (await db.select().from(schema.companies))[0]!.id, email: 'sam@rentman.io', timeZone: 'Europe/London' })
      .returning({ id: schema.contacts.id })
    await failOnce(test.pg, { table: 'touches', event: 'INSERT', when: "NEW.direction = 'in'" })
    const box = new FakeMailbox()
    box.put(8, reply('Please remove me from your list.', '<sam-8@rentman.io>', 'Sam <sam@rentman.io>'))
    const lines = start(box, db, { retryMs: 20, refreshMs: 60_000 }, [])

    await vi.waitFor(() => expect(box.seen(8)).toBe(true), { timeout: 10_000 })
    expect(await suppressions()).toEqual([{ kind: 'email', value: 'sam@rentman.io', source: 'reply' }])
    const [held] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, sam!.id))
    expect(held!.pausedReason).toBe(`opt-out not recorded: reply ${NOON.toISOString()} (record_failed)`)
    const rows = await notRecordedRows()
    expect(rows.map((r) => [r.subjectType, r.subjectId])).toEqual(
      expect.arrayContaining([['touch', sentId], ['contact', sam!.id]]),
    )
    expect(rows).toHaveLength(2)
    expect((await contactRow()).pausedReason).toBe(`replied ${NOON.toISOString()}`)
    const loud = said(lines).filter((l) => String(l.msg).startsWith('OPT-OUT NOT RECORDED — a reply that asked to stop'))
    expect(loud).toEqual([
      expect.objectContaining({ uid: 8, fromIsContact: false, senders: 1, sendersHeld: 1, sendersAudited: 1 }),
    ])
    expect(JSON.stringify([lines, rows])).not.toContain('sam@')
  })

  /** The control: Priya's OWN stop is still held as hers — that lockout is right. */
  it('still holds the contact as an opt-out nobody recorded when the stop was their own', async () => {
    await failOnce(test.pg, { table: 'touches', event: 'INSERT', when: "NEW.direction = 'in'" })
    const box = new FakeMailbox()
    box.put(8, reply('Please remove me from your list.', '<priya-8@rentman.io>'))
    const alarms: SlackOptOutNotRecordedEvent[] = []
    start(box, db, { retryMs: 20, refreshMs: 60_000 }, alarms)

    await vi.waitFor(() => expect(box.seen(8)).toBe(true), { timeout: 10_000 })
    expect(alarms).toEqual([{ kind: 'opt_out_not_recorded', orgId, touchId: sentId, contactId, path: 'reply' }])
    expect(pauseReasonClass((await contactRow()).pausedReason)).toBe('opt_out_not_recorded')
  })

  it('pauses nobody and raises nothing for an ordinary reply it cannot record', async () => {
    const box = new FakeMailbox()
    box.put(9, reply('Thursday works — send an invite.', '<yes-9@rentman.io>'))
    const alarms: SlackOptOutNotRecordedEvent[] = []
    const lines = start(box, refusingReplies(), { retryMs: 2, refreshMs: 60_000 }, alarms)

    await vi.waitFor(() => expect(box.looked(9)).toBe(true), { timeout: 10_000 })
    expect(alarms).toEqual([])
    expect(await notRecordedRows()).toEqual([])
    expect((await contactRow()).pausedAt).toBeNull()
    expect(lines.join('\n')).not.toContain('OPT-OUT NOT RECORDED')
  })

  /** A caller with no inbox around it — nothing to remember a UID — takes the loud path on every failure. */
  /**
   * Review (2026-10-22): a reply delivered again — a mailbox that presents it
   * twice, one marked unread where no keyword is kept, a flag write that
   * failed — was triaged when it was first recorded. Asked again, the model
   * was shown the reply again (remote, under --ai), and its kind written over
   * the stored one with that stored kind as the guard, so a kind a PERSON
   * chose on /inbox was overwritten — what the guard exists to prevent.
   */
  it('does not triage a redelivered reply again: the model is not asked, and a kind a person chose stands', async () => {
    const source = reply('Sounds good, tell me more about pricing.', '<again-1@rentman.io>')
    const { log } = captureLog()
    const first = await handleInboundMessage(source, 1, { db, log, optOutAlarm: null, now: () => NOON })
    expect(first?.matched).toBe('message')
    // A person sorts it on /inbox.
    await db.update(schema.touches).set({ replyKind: 'interested' }).where(eq(schema.touches.direction, 'in'))

    const llm = fakeProvider('not_now')
    const again = await handleInboundMessage(source, 2, {
      db, log, optOutAlarm: null, now: () => NOON, llm, allowRemoteForLeadData: true,
    })
    expect(again !== null && again.matched !== 'none' && again.duplicate).toBe(true)
    expect(llm.seen).toHaveLength(0)
    const inbound = await db.select().from(schema.touches).where(eq(schema.touches.direction, 'in'))
    expect(inbound.map((t) => t.replyKind)).toEqual(['interested'])
  })

  /** The control: a first delivery is still triaged. */
  it('still triages a reply the first time it is recorded', async () => {
    const llm = fakeProvider('not_now')
    const { log } = captureLog()
    await handleInboundMessage(reply('Maybe next quarter.', '<first-1@rentman.io>'), 1, {
      db, log, optOutAlarm: null, now: () => NOON, llm, allowRemoteForLeadData: true,
    })
    expect(llm.seen.filter((r) => r.task === 'classify_reply')).toHaveLength(1)
  })

  it('takes the loud path from handleInboundMessage itself, before rethrowing the fault', async () => {
    const { log } = captureLog()
    const alarms: SlackOptOutNotRecordedEvent[] = []
    const deps = {
      db: refusingReplies(), log, now: () => NOON,
      optOutAlarm: async (event: SlackOptOutNotRecordedEvent) => {
        alarms.push(event)
      },
    }
    await expect(handleInboundMessage(reply('Stop', '<stop-3@rentman.io>'), 3, deps)).rejects.toMatchObject({ name: 'DatabaseError' })
    expect(alarms).toHaveLength(1)
    expect(await notRecordedRows()).toHaveLength(1)
    expect(pauseReasonClass((await contactRow()).pausedReason)).toBe('opt_out_not_recorded')
  })

  /**
   * imapflow's `idle()` ends only to run another command. An EXISTS is an
   * event, so the inbox breaks the idle itself; the refresh is a minute
   * away here, so only the EXISTS can explain the drain.
   */
  it('drains new mail when the server announces it, not only after a reconnect', async () => {
    const box = new FakeMailbox()
    start(box, db, { retryMs: 20, refreshMs: 60_000 })
    await vi.waitFor(() => expect(box.idling).toBe(true), { timeout: 10_000 })

    box.deliver(8, reply('Thursday works — send an invite.', '<yes-8@rentman.io>'))
    await vi.waitFor(() => expect(box.seen(8)).toBe(true), { timeout: 10_000 })
    const inbound = await db.select().from(schema.touches).where(eq(schema.touches.direction, 'in'))
    expect(inbound).toHaveLength(1)
  })

  /** And with nothing to wake it, the refresh re-reads the mailbox anyway. */
  it('re-reads the mailbox on the refresh with no EXISTS at all', async () => {
    const box = new FakeMailbox()
    start(box, db, { retryMs: 20, refreshMs: 30 })
    await vi.waitFor(() => expect(box.idling).toBe(true), { timeout: 10_000 })
    // Arrived without an announcement.
    box.put(6, reply('Interested.', '<quiet-6@rentman.io>'))
    await vi.waitFor(() => expect(box.seen(6)).toBe(true), { timeout: 10_000 })
  })

  it(`abandons a message that never records, after ${INBOUND_MAX_ATTEMPTS} attempts, and says so`, async () => {
    const failing = refusingReplies()
    const box = new FakeMailbox()
    box.put(9, reply('Please unsubscribe me.', '<stop-9@rentman.io>'))
    const lines = start(box, failing, { retryMs: 2, refreshMs: 60_000 })

    await vi.waitFor(() => expect(box.looked(9)).toBe(true), { timeout: 10_000 })
    // Abandoned unread, for a person to find in the mailbox (2026-10-22).
    expect(box.seen(9)).toBe(false)
    const said = lines.map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(said.filter((l) => l.msg === 'could not record an inbound message; left unseen to retry')).toHaveLength(INBOUND_MAX_ATTEMPTS - 1)
    expect(said.filter((l) => l.level === 'error' && String(l.msg).startsWith('INBOUND MESSAGE ABANDONED'))).toEqual([
      {
        level: 'error', msg: 'INBOUND MESSAGE ABANDONED — it stays unread in the mailbox for a person; handle it by hand',
        uid: 9, error: 'DatabaseError',
      },
    ])
    expect(lines.join('\n')).not.toContain('priya@')
    expect(lines.join('\n')).not.toContain('unsubscribe me')
  })
})
