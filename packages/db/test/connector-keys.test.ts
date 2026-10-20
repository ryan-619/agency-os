/**
 * `./tools/run-worker.sh --connectors` — every connector's key from one
 * terminal (2026-10-16), against a real engine.
 *
 * `connectorKeysRun` is driven here with a scripted terminal (each question
 * answered in order, and a question nobody expected is a failure), a stub
 * worker that answers Test connection as the real one does — recording
 * `last_ok_at` itself — and PGlite. The worker's HTTP side is
 * `workerProbeOver`, driven against a real HTTP server on a port the kernel
 * picks; the terminal side is `lineReader`, driven with a stream.
 *
 * What is pinned:
 *  - a key never appears in anything this prints, in an audit row, or
 *    anywhere but the `secrets` row, encrypted — and the prompt it is read at
 *    is hidden;
 *  - Enter at a key's prompt leaves that connector exactly as it was;
 *  - a connector whose key was refused (0029) is asked again, and the new key
 *    replaces the old one — the orphan deleted — through Settings →
 *    Credentials' own writer;
 *  - nothing is enabled untested: a worker that is not there, or one that
 *    holds another token, makes the test wait; a test that failed, or one the
 *    worker did not record, leaves the connector off;
 *  - only what this command installed or keyed is tested unasked — and a
 *    re-run keeps that promise, a hand-added connector included; anything
 *    else that is off is tested only if picked, and one somebody switched off
 *    is never touched (review, 2026-10-16);
 *  - the terminal answers only the question on it: a pasted second line, or
 *    a key typed between questions, answers nothing and reaches no screen;
 *    Ctrl-D and the end of the input stop the run, never answer "";
 *  - every write is in an owner's name — the only one, or the one picked by
 *    number — and never a revoked owner's or a member's;
 *  - "runs without asking" is offered, and written, only for a server the
 *    catalog marks read-only;
 *  - a SECRETS_KEY that does not open what is stored stops the run first.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { PassThrough } from 'node:stream'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { drizzle } from 'drizzle-orm/pglite'
import { eq } from 'drizzle-orm'
import { CONNECTOR_CATALOG } from '@agency/core'
import {
  CONNECTOR_KEYS_ASK_TRIES, ConnectorKeysNoAnswer, connectorKeyNeed, connectorKeysChoice, connectorKeysInstallable,
  connectorKeysRun, connectorKeysTable, connectorTestHistory, connectorsRecordFailure, createConnector, listConnectors,
  putSecret, readConnector, recordConnectorProbe, revealSecret, schema, setConnectorEnabled, workerProbeOver,
  type AgencyDb, type ConnectorKeysIo, type ConnectorRow, type WorkerProbeAnswer,
} from '../src/index.js'
import { IGNORED_AFTER, IGNORED_BEFORE, TerminalStopped, lineReader } from '../../../tools/terminal-prompt.js'
import { migratedDb, type TestDb } from './helpers.js'

const KEY = randomBytes(32)
const OTHER_KEY = randomBytes(32)
const TAVILY_KEY = 'tvly-dev-key-never-on-a-screen-4c1f'
const OLD_APOLLO = 'apollo-old-key-never-on-a-screen-77'
const NEW_APOLLO = 'apollo-new-key-never-on-a-screen-88'
const HUNTER_KEY = 'hunter-key-never-on-a-screen-12ab'
const KEYS = [TAVILY_KEY, OLD_APOLLO, NEW_APOLLO, HUNTER_KEY]

const urlOf = (id: string) => (CONNECTOR_CATALOG.find((p) => p.id === id)!.config as { url: string }).url
/** The number the install question shows a preset at, with `installed` already here and so not offered. */
const numberOf = (id: string, installed: readonly string[] = []) =>
  connectorKeysInstallable().filter((p) => !installed.includes(p.id)).findIndex((p) => p.id === id) + 1

type Turn = readonly [prompt: string, answer: string]

/** A terminal that answers each question in order, and records what it was shown — never the answers. */
function scripted(turns: readonly Turn[]) {
  const queue = [...turns]
  const shown: string[] = []
  const asked: { prompt: string; hidden: boolean }[] = []
  const next = async (prompt: string, hidden: boolean) => {
    asked.push({ prompt, hidden })
    shown.push(prompt)
    const turn = queue.shift()
    if (!turn) throw new Error(`a question nobody expected: ${prompt}`)
    if (!prompt.includes(turn[0])) throw new Error(`expected a question with "${turn[0]}", was asked: ${prompt}`)
    return turn[1]
  }
  const io: ConnectorKeysIo = {
    say: (line) => {
      shown.push(line)
    },
    ask: (p) => next(p, false),
    askHidden: (p) => next(p, true),
  }
  return { io, asked, transcript: () => shown.join('\n'), unanswered: () => queue.map(([p]) => p) }
}

/** A stream that can be put in raw mode, as a terminal's can; it records each switch. */
function rawInput() {
  const stream = new PassThrough() as PassThrough & { setRawMode: (on: boolean) => void; modes: boolean[] }
  stream.modes = []
  stream.setRawMode = (on: boolean) => {
    stream.modes.push(on)
  }
  return stream
}

/** What reached the screen, and a wait for the next thing to reach it. */
function screen() {
  let text = ''
  let seen = 0
  return {
    write: (s: string) => {
      text += s
    },
    text: () => text,
    /** Wait until `what` is shown after whatever was last waited for. */
    async shows(what: string): Promise<void> {
      for (let i = 0; i < 2_500; i++) {
        const at = text.indexOf(what, seen)
        if (at >= 0) {
          seen = at + what.length
          return
        }
        await new Promise((r) => setTimeout(r, 2))
      }
      throw new Error(`never shown: ${what}`)
    },
  }
}

describe('connectorKeysRun', () => {
  let test: TestDb
  let db: AgencyDb
  let orgId: string
  let ownerId: string

  beforeEach(async () => {
    test = await migratedDb()
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    const [org] = await db.insert(schema.orgs).values({ name: 'Accemy' }).returning({ id: schema.orgs.id })
    orgId = org!.id
    const [owner] = await db
      .insert(schema.users)
      .values({ orgId, email: 'owner@accemy.test', role: 'owner' })
      .returning({ id: schema.users.id })
    ownerId = owner!.id
    await db.insert(schema.users).values({ orgId, email: 'member@accemy.test', role: 'member' })
  }, 30_000)

  afterEach(async () => {
    await test?.close()
  })

  /**
   * The worker's Test connection, as `runtime/probe.ts` answers it: it records
   * the outcome on the row itself. `decide` says, per connector name, what
   * this one answers; the default is a pass.
   */
  function worker(decide: (name: string) => 'ok' | 'fail' | 'unrecorded' | WorkerProbeAnswer = () => 'ok') {
    const probed: string[] = []
    const probe = async (org: string, id: string): Promise<WorkerProbeAnswer> => {
      const row = await readConnector(db, org, id)
      probed.push(row!.name)
      const d = decide(row!.name)
      if (typeof d === 'object') return d
      if (d === 'fail') {
        await recordConnectorProbe(db, org, id, { ok: false, error: 'The server rejected the credential.' })
        return { state: 'answered', ok: false, tools: [], message: 'The server rejected the credential. Check the API key in Settings.' }
      }
      if (d === 'ok') await recordConnectorProbe(db, org, id, { ok: true })
      return { state: 'answered', ok: true, tools: ['search'], message: 'Connected. 1 tool available.' }
    }
    return { probe, probed }
  }

  /** An audit row about a connector at a stated moment — PGlite's clock is millisecond-grained, and order matters here. */
  async function auditAt(action: string, connectorId: string, detail: Record<string, unknown>, createdAt: Date) {
    await db.insert(schema.auditLog).values({
      orgId, actor: ownerId, action, subjectType: 'connector', subjectId: connectorId, detail, createdAt,
    })
  }

  async function audit() {
    return db.select().from(schema.auditLog).where(eq(schema.auditLog.orgId, orgId)).orderBy(schema.auditLog.createdAt)
  }

  async function secretIds(): Promise<string[]> {
    const rows = await db.select({ id: schema.secrets.id }).from(schema.secrets).where(eq(schema.secrets.orgId, orgId))
    return rows.map((r) => r.id).sort()
  }

  async function byName(name: string): Promise<ConnectorRow> {
    return (await listConnectors(db, orgId)).find((r) => r.name === name)!
  }

  /** Apollo with a key, tested and live — and then refusing a call because of that key. */
  async function refusedApollo(): Promise<ConnectorRow> {
    const secretRef = await putSecret(db, { orgId, label: 'apollo: Apollo master API key', plaintext: OLD_APOLLO }, KEY)
    const row = await createConnector(db, {
      orgId, name: 'apollo', kind: 'http',
      config: { url: urlOf('apollo'), headers: {}, secretHeader: 'x-api-key', secretPrefix: '' }, secretRef,
    })
    await recordConnectorProbe(db, orgId, row.id, { ok: true })
    await setConnectorEnabled(db, orgId, row.id, true)
    await connectorsRecordFailure(db, { orgId, name: 'apollo', kind: 'auth' })
    return (await readConnector(db, orgId, row.id))!
  }

  /** Assert no key reached the screen or the audit log, and every key prompt was hidden. */
  async function nothingLeaked(t: ReturnType<typeof scripted>) {
    const said = t.transcript()
    const rows = JSON.stringify(await audit())
    for (const k of KEYS) {
      expect(said).not.toContain(k)
      expect(rows).not.toContain(k)
    }
    for (const a of t.asked) if (/ for [a-z0-9-]+ \(hidden/.test(a.prompt)) expect(a.hidden, a.prompt).toBe(true)
  }

  it('installs the read-only research servers on Enter, takes the one key needed hidden, tests, enables, and lets them run without asking', async () => {
    const t = scripted([
      ['Install which?', ''],
      ['for tavily (hidden', TAVILY_KEY],
      ['Run without asking?', ''],
    ])
    const w = worker()
    const opened: string[] = []
    const out = await connectorKeysRun({ db, key: KEY, io: t.io, probe: w.probe, openPage: (u) => opened.push(u) })
    expect(t.unanswered()).toEqual([])
    expect(out.ok).toBe(true)
    if (!out.ok) return
    const readOnly = ['exa', 'firecrawl', 'tavily', 'jina', 'context7', 'deepwiki', 'cloudflare-docs']
    expect([...out.installed].sort()).toEqual([...readOnly].sort())
    expect(out.ownerId).toBe(ownerId)

    const rows = await listConnectors(db, orgId)
    expect(rows.map((r) => r.name).sort()).toEqual([...readOnly].sort())
    for (const r of rows) {
      expect(r.enabled, r.name).toBe(true)
      expect(r.lastOkAt, r.name).not.toBeNull()
      expect((r.config as { readsWithoutCard?: unknown }).readsWithoutCard, r.name).toBe(true)
    }
    // The key is in the database once, encrypted, and readable only through revealSecret.
    const tavily = rows.find((r) => r.name === 'tavily')!
    expect(tavily.secretRef).not.toBeNull()
    expect(await revealSecret(db, orgId, tavily.secretRef!, KEY)).toBe(TAVILY_KEY)
    const [cipher] = await db.select({ c: schema.secrets.ciphertext }).from(schema.secrets)
    expect(cipher!.c).not.toContain(TAVILY_KEY)
    // Only the server that needs one was asked, and its page was opened.
    expect(t.asked.filter((a) => a.hidden).map((a) => a.prompt)).toEqual([
      expect.stringContaining('Tavily API key (tvly-…) for tavily (hidden'),
    ])
    expect(opened).toEqual(['https://docs.tavily.com/documentation/mcp'])
    expect([...w.probed].sort()).toEqual([...readOnly].sort())

    // Every write in the owner's name, as the routes record it, and marked as done from here.
    const rowsWritten = await audit()
    for (const a of rowsWritten) {
      expect(a.actor).toBe(ownerId)
      expect((a.detail as { via?: unknown }).via).toBe('terminal')
    }
    const count = (action: string) => rowsWritten.filter((a) => a.action === action).length
    expect(count('connector.created')).toBe(7)
    expect(count('credential.rotated')).toBe(1)
    expect(count('connector.probe_ok')).toBe(7)
    expect(count('connector.enabled')).toBe(7)
    expect(count('connector.reads_without_card')).toBe(7)
    await nothingLeaked(t)
    expect(out.rows.find((r) => r.name === 'tavily')).toMatchObject({ key: 'stored', tested: 'passed', enabled: true, runsWithoutAsking: true })
  })

  it('leaves a connector exactly as it was when its key prompt is skipped', async () => {
    const before = await refusedApollo()
    const t = scripted([
      ['Install which?', 'none'],
      ['for apollo (hidden', ''],
    ])
    const w = worker()
    const out = await connectorKeysRun({ db, key: KEY, io: t.io, probe: w.probe })
    expect(t.unanswered()).toEqual([])
    expect(out.ok).toBe(true)
    const after = (await readConnector(db, orgId, before.id))!
    expect(after).toEqual(before)
    expect(await revealSecret(db, orgId, after.secretRef!, KEY)).toBe(OLD_APOLLO)
    expect(await audit()).toEqual([])
    expect(w.probed).toEqual([])
    expect(t.transcript()).toContain('Skipped: apollo is left exactly as it was.')
  })

  it('offers a key the server refused again, and the new one replaces it — the old row deleted — then re-tests and re-enables', async () => {
    const before = await refusedApollo()
    const oldSecret = before.secretRef!
    const t = scripted([
      ['Install which?', 'none'],
      ['for apollo (hidden', NEW_APOLLO],
    ])
    const w = worker()
    const out = await connectorKeysRun({ db, key: KEY, io: t.io, probe: w.probe })
    expect(t.unanswered()).toEqual([])
    expect(out.ok).toBe(true)
    expect(t.transcript()).toContain('apollo refused a call')
    expect(t.transcript()).toContain('switches it off until it passes a test')

    const after = (await readConnector(db, orgId, before.id))!
    expect(after.secretRef).not.toBe(oldSecret)
    expect(await revealSecret(db, orgId, after.secretRef!, KEY)).toBe(NEW_APOLLO)
    expect(await secretIds()).toEqual([after.secretRef])
    // The refusal was about the old key: gone with it. Tested again, and live again.
    expect(after.lastFailureKind).toBeNull()
    expect(after.enabled).toBe(true)
    expect(w.probed).toEqual(['apollo'])
    // PGlite's clock is millisecond-grained, so rows written together may share a time: compared as a set.
    const actions = (await audit()).map((a) => a.action).sort()
    expect(actions).toEqual(['connector.enabled', 'connector.probe_ok', 'credential.rotated'])
    const rotated = (await audit()).find((a) => a.action === 'credential.rotated')!.detail as Record<string, unknown>
    expect(rotated).toMatchObject({ connectorId: before.id, previousDeleted: true, label: 'apollo: Apollo master API key' })
    await nothingLeaked(t)
  })

  it('asks again for a pasted value no key could be, and never repeats it', async () => {
    const t = scripted([
      ['Install which?', `${numberOf('tavily')}`],
      ['for tavily (hidden', 'tvly-dev two words'],
      ['for tavily (hidden', TAVILY_KEY],
      ['Run without asking?', 'n'],
    ])
    const out = await connectorKeysRun({ db, key: KEY, io: t.io, probe: worker().probe })
    expect(t.unanswered()).toEqual([])
    expect(out.ok).toBe(true)
    expect(t.transcript()).toContain('which no API key has')
    expect(t.transcript()).not.toContain('two words')
    expect(await revealSecret(db, orgId, (await byName('tavily')).secretRef!, KEY)).toBe(TAVILY_KEY)
    // A no leaves the switch off.
    expect(((await byName('tavily')).config as { readsWithoutCard?: unknown }).readsWithoutCard).toBeUndefined()
  })

  it('enables nothing untested: with no worker to ask, the test waits, once, and everything stays disabled — and the next run tests and enables it, unasked', async () => {
    const t = scripted([
      ['Install which?', `${numberOf('exa')} ${numberOf('deepwiki')}`],
      ['Run without asking?', 'n'],
    ])
    let asked = 0
    const out = await connectorKeysRun({
      db, key: KEY, io: t.io,
      probe: async () => {
        asked++
        return { state: 'waiting', why: 'no worker is answering on this machine (port 3002)' }
      },
    })
    expect(t.unanswered()).toEqual([])
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(asked).toBe(1)
    for (const r of await listConnectors(db, orgId)) expect(r.enabled, r.name).toBe(false)
    expect(t.transcript()).toContain('Not tested: no worker is answering on this machine (port 3002)')
    expect(t.transcript()).toContain('nothing is enabled untested')
    expect(out.rows.map((r) => r.tested)).toEqual(['waiting', 'waiting'])
    expect((await audit()).map((a) => a.action)).toEqual(['connector.created', 'connector.created'])

    // The promise "run it again": the worker is up now, and what this command installed is tested and enabled.
    const again = scripted([
      ['Install which?', 'none'],
      ['Run without asking?', 'n'],
    ])
    const w = worker()
    const second = await connectorKeysRun({ db, key: KEY, io: again.io, probe: w.probe })
    expect(again.unanswered()).toEqual([])
    expect(second.ok).toBe(true)
    expect([...w.probed].sort()).toEqual(['deepwiki', 'exa'])
    for (const r of await listConnectors(db, orgId)) expect(r.enabled, r.name).toBe(true)
    expect(again.transcript()).not.toContain('Test and enable which?')
  })

  it('leaves off a connector whose test failed, and one whose passing test the worker did not record', async () => {
    const t = scripted([
      ['Install which?', `${numberOf('exa')} ${numberOf('deepwiki')}`],
      ['Run without asking?', 'n'],
    ])
    const w = worker((name) => (name === 'exa' ? 'fail' : 'unrecorded'))
    const out = await connectorKeysRun({ db, key: KEY, io: t.io, probe: w.probe })
    expect(out.ok).toBe(true)
    expect((await byName('exa')).enabled).toBe(false)
    expect((await byName('deepwiki')).enabled).toBe(false)
    const actions = (await audit()).map((a) => a.action).sort()
    expect(actions).toEqual(['connector.created', 'connector.created', 'connector.probe_failed', 'connector.probe_ok'])
    expect(t.transcript()).toContain('Enable needs a recorded test')
    expect(t.transcript()).toContain('exa: The server rejected the credential.')
  })

  it('never tests a connector that still lacks the key it needs, nor re-enables one somebody switched off — nor asks about it', async () => {
    const off = await createConnector(db, { orgId, name: 'exa', kind: 'http', config: { url: urlOf('exa'), headers: {} } })
    await recordConnectorProbe(db, orgId, off.id, { ok: true })
    // Enabled on the web, and switched off there afterwards: the rows the Enable route writes.
    await auditAt('connector.enabled', off.id, {}, new Date(Date.UTC(2026, 9, 1, 9, 0, 0)))
    await auditAt('connector.disabled', off.id, {}, new Date(Date.UTC(2026, 9, 1, 9, 5, 0)))
    const t = scripted([
      ['Install which?', `${numberOf('hunter', ['exa'])}`],
      ['for hunter (hidden', ''],
      ['Run without asking?', 'n'],
    ])
    const w = worker()
    const out = await connectorKeysRun({ db, key: KEY, io: t.io, probe: w.probe })
    expect(t.unanswered()).toEqual([])
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(w.probed).toEqual([])
    expect((await byName('exa')).enabled).toBe(false)
    expect(out.rows.find((r) => r.name === 'hunter')).toMatchObject({ key: 'missing', tested: 'not_tested', enabled: false })
    expect(t.transcript()).toContain('Still without the key it needs: hunter')
    expect(t.transcript()).not.toContain('Test and enable which?')
  })

  // Review, 2026-10-20: switching off does not clear a refusal, so a connector an owner turned
  // off BECAUSE its key was refused was asked for a key, and the new key tested and enabled.
  it('asks no key of a connector somebody switched off, even one whose key was refused, and never tests or enables it', async () => {
    const apollo = await refusedApollo()
    await auditAt('connector.enabled', apollo.id, {}, new Date(Date.UTC(2026, 9, 1, 9, 0, 0)))
    await setConnectorEnabled(db, orgId, apollo.id, false)
    await auditAt('connector.disabled', apollo.id, {}, new Date(Date.UTC(2026, 9, 1, 9, 5, 0)))
    expect((await readConnector(db, orgId, apollo.id))!.lastFailureKind).toBe('auth')

    // And one an earlier run keyed AFTER a person switched it off, its test left waiting.
    const secretRef = await putSecret(db, { orgId, label: 'own: key', plaintext: NEW_APOLLO }, KEY)
    const own = await createConnector(db, {
      orgId, name: 'own', kind: 'http', config: { url: 'https://mcp.example.test/own', headers: {} }, secretRef,
    })
    await auditAt('connector.disabled', own.id, {}, new Date(Date.UTC(2026, 9, 1, 9, 0, 0)))
    await auditAt('credential.rotated', own.id, { via: 'terminal' }, new Date(Date.UTC(2026, 9, 1, 9, 10, 0)))
    const h = await connectorTestHistory(db, orgId)
    expect(h.switchedOff.has(apollo.id) && h.switchedOff.has(own.id) && h.waiting.has(own.id)).toBe(true)

    const secretsBefore = await secretIds()
    const t = scripted([['Install which?', 'none']])
    const w = worker()
    const out = await connectorKeysRun({ db, key: KEY, io: t.io, probe: w.probe })
    expect(t.unanswered()).toEqual([])
    expect(out.ok).toBe(true)
    expect(t.asked.some((a) => a.hidden)).toBe(false)
    expect(w.probed).toEqual([])
    for (const id of [apollo.id, own.id]) expect((await readConnector(db, orgId, id))!.enabled).toBe(false)
    expect((await readConnector(db, orgId, apollo.id))!.lastFailureKind).toBe('auth')
    expect(await secretIds()).toEqual(secretsBefore)
    expect(t.transcript()).toContain('Left alone, because somebody switched it off: apollo.')
    expect(t.transcript()).not.toContain('refused a call on')
    expect(t.transcript()).not.toContain('Test and enable which?')
    const written = (await audit()).filter((a) => (a.detail as { via?: unknown } | null)?.via === 'terminal').map((a) => a.action)
    expect(written).toEqual(['credential.rotated']) // the one this test wrote, nothing more
    await nothingLeaked(t)
  })

  it('tests and enables, on the next run, a hand-added connector it re-keyed while the test waited', async () => {
    // Not from the catalog: enabled, live, and then refusing a call because of its key.
    const secretRef = await putSecret(db, { orgId, label: 'own: key', plaintext: OLD_APOLLO }, KEY)
    const own = await createConnector(db, {
      orgId, name: 'own', kind: 'http',
      config: { url: 'https://mcp.example.test/own', headers: {} }, secretRef,
    })
    await recordConnectorProbe(db, orgId, own.id, { ok: true })
    await setConnectorEnabled(db, orgId, own.id, true)
    await connectorsRecordFailure(db, { orgId, name: 'own', kind: 'auth' })

    // Run 1: a new key, and no worker to test it with — so it waits, off.
    const first = scripted([
      ['Install which?', 'none'],
      ['for own (hidden', NEW_APOLLO],
    ])
    const waitingProbe = async (): Promise<WorkerProbeAnswer> => ({ state: 'waiting', why: 'no worker is answering on this machine (port 3002)' })
    expect((await connectorKeysRun({ db, key: KEY, io: first.io, probe: waitingProbe })).ok).toBe(true)
    expect(first.unanswered()).toEqual([])
    expect((await readConnector(db, orgId, own.id))!.enabled).toBe(false)
    expect(first.transcript()).toContain('it tests and enables what it installed or keyed')

    // Run 2: the worker is up. Nothing is asked about it; it is tested and switched back on.
    const second = scripted([['Install which?', 'none']])
    const w = worker()
    const out = await connectorKeysRun({ db, key: KEY, io: second.io, probe: w.probe })
    expect(second.unanswered()).toEqual([])
    expect(w.probed).toEqual(['own'])
    expect((await readConnector(db, orgId, own.id))!.enabled).toBe(true)
    expect(out.ok && out.rows.find((r) => r.name === 'own')).toMatchObject({ key: 'on_file', tested: 'passed', enabled: true })
    expect(await revealSecret(db, orgId, (await readConnector(db, orgId, own.id))!.secretRef!, KEY)).toBe(NEW_APOLLO)
    await nothingLeaked(first)
    await nothingLeaked(second)
  })

  it('never tests or enables a connector it did not install or key unless the owner picks it, and Enter picks none', async () => {
    // Stripe, installed on Settings → Connectors with its key, and left off on purpose, untested.
    const secretRef = await putSecret(db, { orgId, label: 'stripe: key', plaintext: OLD_APOLLO }, KEY)
    const stripe = await createConnector(db, {
      orgId, name: 'stripe', kind: 'http', config: { url: urlOf('stripe'), headers: {} }, secretRef, createdBy: ownerId,
    })
    await auditAt('connector.created', stripe.id, { name: 'stripe', kind: 'http', hasCredential: true }, new Date(Date.UTC(2026, 9, 1, 9, 0, 0)))
    // Linear, tested on the web and never enabled — not switched off by anybody either.
    const linearKey = await putSecret(db, { orgId, label: 'linear: key', plaintext: OLD_APOLLO }, KEY)
    const linear = await createConnector(db, {
      orgId, name: 'linear', kind: 'http', config: { url: urlOf('linear'), headers: {} }, secretRef: linearKey,
    })
    await recordConnectorProbe(db, orgId, linear.id, { ok: true })
    await auditAt('connector.probe_ok', linear.id, { name: 'linear', kind: 'http', tools: [] }, new Date(Date.UTC(2026, 9, 1, 9, 1, 0)))
    const before = await audit()

    const t = scripted([
      ['Install which?', 'none'],
      ['Test and enable which?', ''],
    ])
    const w = worker()
    const out = await connectorKeysRun({ db, key: KEY, io: t.io, probe: w.probe })
    expect(t.unanswered()).toEqual([])
    expect(out.ok).toBe(true)
    expect(w.probed).toEqual([])
    expect((await byName('stripe')).enabled).toBe(false)
    expect((await byName('linear')).enabled).toBe(false)
    expect(await audit()).toEqual(before)
    const listing = t.transcript()
    expect(listing).toContain('1. linear — Linear (read-only); tested ')
    expect(listing).toContain('2. stripe — Stripe; never tested')

    // Picked by number, it is tested and enabled like the rest, in the owner's name.
    const again = scripted([
      ['Install which?', 'none'],
      ['Test and enable which?', '2'],
    ])
    await connectorKeysRun({ db, key: KEY, io: again.io, probe: w.probe })
    expect(again.unanswered()).toEqual([])
    expect(w.probed).toEqual(['stripe'])
    expect((await byName('stripe')).enabled).toBe(true)
    expect((await byName('linear')).enabled).toBe(false)
    const written = (await audit()).filter((a) => !before.some((b) => b.id === a.id))
    expect(written.map((a) => a.action).sort()).toEqual(['connector.enabled', 'connector.probe_ok'])
    for (const a of written) expect(a.actor).toBe(ownerId)
  })

  it('offers "run without asking" only for read-only servers, and writes it for nothing else', async () => {
    const t = scripted([
      ['Install which?', `${numberOf('exa')} ${numberOf('hunter')}`],
      ['for hunter (hidden', HUNTER_KEY],
      ['Run without asking?', 'y'],
    ])
    const out = await connectorKeysRun({ db, key: KEY, io: t.io, probe: worker().probe })
    expect(t.unanswered()).toEqual([])
    expect(out.ok).toBe(true)
    if (!out.ok) return
    const offer = t.transcript().split('\n').find((l) => l.startsWith('These only search and read'))!
    expect(offer).toContain('exa')
    expect(offer).not.toContain('hunter')
    expect(((await byName('exa')).config as { readsWithoutCard?: unknown }).readsWithoutCard).toBe(true)
    expect('readsWithoutCard' in ((await byName('hunter')).config as object)).toBe(false)
    expect(out.rows.find((r) => r.name === 'hunter')!.runsWithoutAsking).toBeNull()
    expect(out.rows.find((r) => r.name === 'exa')!.runsWithoutAsking).toBe(true)
    // Hunter's key went in its named header's slot, untouched by the switch.
    expect(await revealSecret(db, orgId, (await byName('hunter')).secretRef!, KEY)).toBe(HUNTER_KEY)
    await nothingLeaked(t)
  })

  it('acts as the owner picked by number, and never offers a revoked owner or a member', async () => {
    await db.insert(schema.users).values({ orgId, email: 'zed@accemy.test', role: 'owner' })
    await db.insert(schema.users).values({ orgId, email: 'gone@accemy.test', role: 'owner', revokedAt: new Date() })
    const [second] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'zed@accemy.test'))
    const t = scripted([
      ['Which one are you?', '2'],
      ['Install which?', `${numberOf('deepwiki')}`],
      ['Run without asking?', ''],
    ])
    const out = await connectorKeysRun({ db, key: KEY, io: t.io, probe: worker().probe })
    expect(t.unanswered()).toEqual([])
    expect(out.ok && out.ownerId).toBe(second!.id)
    const said = t.transcript()
    expect(said).toContain('1. owner@accemy.test')
    expect(said).toContain('2. zed@accemy.test')
    expect(said).not.toContain('gone@accemy.test')
    expect(said).not.toContain('member@accemy.test')
    const rows = await audit()
    expect(rows.length).toBeGreaterThan(0)
    for (const a of rows) expect(a.actor).toBe(second!.id)
  })

  it('changes nothing in an org with no owner who has access', async () => {
    await db.update(schema.users).set({ revokedAt: new Date() }).where(eq(schema.users.id, ownerId))
    const t = scripted([])
    const out = await connectorKeysRun({ db, key: KEY, io: t.io, probe: worker().probe })
    expect(out).toMatchObject({ ok: false, reason: 'no_owner' })
    expect(await listConnectors(db, orgId)).toEqual([])
  })

  it('asks which organisation when the database holds several, and works only in that one', async () => {
    const [other] = await db.insert(schema.orgs).values({ name: 'Zeta Labs' }).returning({ id: schema.orgs.id })
    await db.insert(schema.users).values({ orgId: other!.id, email: 'owner@zeta.test', role: 'owner' })
    const t = scripted([
      ['Which one? [1-2]', '2'],
      ['Install which?', `${numberOf('deepwiki')}`],
      ['Run without asking?', 'n'],
    ])
    const out = await connectorKeysRun({ db, key: KEY, io: t.io, probe: worker().probe })
    expect(t.unanswered()).toEqual([])
    expect(out.ok && out.orgId).toBe(other!.id)
    expect(await listConnectors(db, orgId)).toEqual([])
    expect((await listConnectors(db, other!.id)).map((r) => r.name)).toEqual(['deepwiki'])
  })

  it('stops before changing anything when SECRETS_KEY does not open what is already stored', async () => {
    await putSecret(db, { orgId, label: 'stored on the web', plaintext: OLD_APOLLO }, KEY)
    const t = scripted([])
    const out = await connectorKeysRun({ db, key: OTHER_KEY, io: t.io, probe: worker().probe })
    expect(out).toMatchObject({ ok: false, reason: 'wrong_key' })
    expect(t.transcript()).toContain('--secrets-key')
    expect(t.transcript()).not.toContain(OLD_APOLLO)
    expect(await listConnectors(db, orgId)).toEqual([])
    expect(await audit()).toEqual([])
  })

  it('gives a preset whose name is taken its own id, and adds neither when both are taken', async () => {
    await createConnector(db, { orgId, name: 'linear', kind: 'http', config: { url: 'https://mcp.example.test/linear', headers: {} } })
    const t = scripted([
      ['Install which?', `${numberOf('linear')} ${numberOf('linear-full')}`],
      ['for linear-full (hidden', ''],
      // The hand-added linear is off, and was not added from here: asked about, and Enter leaves it.
      ['Test and enable which?', ''],
    ])
    const w = worker()
    const out = await connectorKeysRun({ db, key: KEY, io: t.io, probe: w.probe })
    expect(t.unanswered()).toEqual([])
    expect(w.probed).toEqual([])
    expect(out.ok && out.installed).toEqual(['linear-full'])
    expect(t.transcript()).toContain('a connector here is already called linear, so it was not added')
    expect((await byName('linear-full')).config).toMatchObject({ url: urlOf('linear-full') })
  })
})

describe('the rules', () => {
  it('is exported from the package root, which the CLIs import, and not from the web’s queries', async () => {
    const src = (name: string) => readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src', name), 'utf8')
    expect(src('index.ts')).toContain("export * from './connector-keys.js'")
    expect(src('queries.ts')).not.toContain("export * from './connector-keys.js'")
    const q = await import('../src/queries.js')
    expect('connectorKeysRun' in q).toBe(false)
  })

  it('offers the "works today" and "named header" servers only, works-today first', () => {
    const offered = connectorKeysInstallable()
    const classes = offered.map((p) => p.auth.cls)
    expect(new Set(classes)).toEqual(new Set(['bearer', 'none', 'named-header']))
    expect(classes.indexOf('named-header')).toBe(classes.length - offered.filter((p) => p.auth.cls === 'named-header').length)
    for (const p of offered) {
      expect(p.kind, p.id).not.toBe('stdio')
      expect(p.installable, p.id).toBe(true)
    }
    expect(offered.filter((p) => p.readOnly).map((p) => p.id)).toEqual([
      'exa', 'firecrawl', 'tavily', 'jina', 'context7', 'deepwiki', 'cloudflare-docs',
    ])
  })

  it('reads why a connector is asked for a key', () => {
    const row = (id: string, extra: Partial<ConnectorRow> = {}) => ({
      name: id, kind: 'http', config: { url: urlOf(id), headers: {} }, secretRef: null, lastFailureKind: null, ...extra,
    })
    expect(connectorKeyNeed(row('apollo'))).toBe('missing')
    expect(connectorKeyNeed(row('apollo', { secretRef: 'x' }))).toBeNull()
    expect(connectorKeyNeed(row('apollo', { secretRef: 'x', lastFailureKind: 'auth' }))).toBe('refused')
    expect(connectorKeyNeed(row('exa'))).toBeNull()
    expect(connectorKeyNeed(row('exa', { lastFailureKind: 'quota' }))).toBe('quota')
    expect(connectorKeyNeed(row('exa', { secretRef: 'x', lastFailureKind: 'quota' }))).toBeNull()
    expect(connectorKeyNeed(row('deepwiki', { lastFailureKind: 'auth' }))).toBeNull()
    expect(connectorKeyNeed({ ...row('apollo'), name: 'agency' })).toBeNull()
    expect(
      connectorKeyNeed({ name: 'own', kind: 'http', config: { url: 'https://mcp.example.test/x' }, secretRef: 'x', lastFailureKind: 'auth' }),
    ).toBe('refused')
    expect(
      connectorKeyNeed({ name: 'own', kind: 'http', config: { url: 'https://mcp.example.test/x' }, secretRef: null, lastFailureKind: null }),
    ).toBeNull()
  })

  it('reads a choice of numbers', () => {
    expect(connectorKeysChoice('', 5)).toBeNull()
    expect(connectorKeysChoice('all', 3)).toEqual([0, 1, 2])
    expect(connectorKeysChoice('none', 3)).toEqual([])
    expect(connectorKeysChoice(' 3, 1 3 ', 3)).toEqual([0, 2])
    expect(connectorKeysChoice('4', 3)).toBeUndefined()
    expect(connectorKeysChoice('1 two', 3)).toBeUndefined()
  })

  it('draws the closing table with no key in it', () => {
    const lines = connectorKeysTable([
      { connectorId: 'a', name: 'exa', preset: 'Exa', key: 'not_needed', tested: 'passed', enabled: true, runsWithoutAsking: true },
      { connectorId: 'b', name: 'apollo', preset: 'Apollo.io', key: 'stored', tested: 'waiting', enabled: false, runsWithoutAsking: null },
    ])
    expect(lines[0]).toMatch(/^ {2}connector +key +tested +enabled +runs without asking$/)
    expect(lines[1]).toMatch(/^ {2}exa +not needed +passed now +yes +yes$/)
    expect(lines[2]).toMatch(/^ {2}apollo +stored now +waiting for the worker +no +— every call asks$/)
  })
})

describe('workerProbeOver — the worker on this machine', () => {
  const TOKEN = 'w'.repeat(64)
  let server: Server | null = null
  let seen: { url: string; auth: string | undefined; body: string }[] = []

  async function listen(answer: (req: IncomingMessage) => { status: number; body: string }): Promise<number> {
    seen = []
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (c: Buffer) => (body += c.toString('utf8')))
      req.on('end', () => {
        seen.push({ url: req.url ?? '', auth: req.headers.authorization, body })
        const a = answer(req)
        res.writeHead(a.status, { 'content-type': 'application/json' })
        res.end(a.body)
      })
    })
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
    return (server!.address() as { port: number }).port
  }

  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()))
    server = null
  })

  it('asks the endpoint the web asks, with the bearer in its header alone, and reads tool names', async () => {
    const port = await listen(() => ({
      status: 200,
      body: JSON.stringify({ ok: true, tools: [{ name: 'web_search_exa', description: 'x' }], message: 'Connected. 1 tool available.' }),
    }))
    const a = await workerProbeOver({ port, token: TOKEN })('org-1', 'conn/1')
    expect(a).toEqual({ state: 'answered', ok: true, tools: ['web_search_exa'], message: 'Connected. 1 tool available.' })
    expect(seen).toEqual([{ url: '/internal/connectors/conn%2F1/probe', auth: `Bearer ${TOKEN}`, body: '{"orgId":"org-1"}' }])
  })

  it('waits, in words, for a worker started with chat off — never calling the connector broken — and never says the token', async () => {
    const port = await listen(() => ({ status: 401, body: '{"error":"unauthorized"}' }))
    const a = await workerProbeOver({ port, token: TOKEN })('org-1', 'c')
    expect(a.state).toBe('waiting')
    expect(a.state === 'waiting' && a.why).toContain('started with chat off')
    expect(JSON.stringify(a)).not.toContain(TOKEN)
  })

  it('waits for a worker that is not there, and for something on the port that is not the worker', async () => {
    const port = await listen(() => ({ status: 404, body: 'not here' }))
    expect(await workerProbeOver({ port, token: TOKEN })('o', 'c')).toEqual({
      state: 'waiting', why: `port ${port} answered 404, which is not the worker’s answer`,
    })
    await new Promise<void>((r) => server!.close(() => r()))
    server = null
    expect(await workerProbeOver({ port, token: TOKEN })('o', 'c')).toEqual({
      state: 'waiting', why: `no worker is answering on this machine (port ${port})`,
    })
  })

  it('asks nothing without a token', async () => {
    let called = false
    const a = await workerProbeOver({
      port: 3002,
      token: undefined,
      fetch: (async () => {
        called = true
        throw new Error('no')
      }) as typeof fetch,
    })('o', 'c')
    expect(a.state).toBe('waiting')
    expect(called).toBe(false)
  })
})

describe('lineReader — the terminal', () => {
  function capture() {
    let text = ''
    return { write: (s: string) => (text += s), text: () => text }
  }

  it('echoes a visible answer, echoes nothing of a hidden one, and holds raw mode until it is closed', async () => {
    const input = rawInput()
    const out = capture()
    const term = lineReader(input, out, () => {})
    const visible = term.ask('Install which? ')
    input.write('12\u007f3\r')
    expect(await visible).toBe('13')
    const hidden = term.askHidden('key (hidden): ')
    input.write('secret-k3y\u001b[Dz\r')
    expect(await hidden).toBe('secret-k3yz')
    expect(out.text()).toContain('Install which? 12\b \b3')
    expect(out.text()).not.toContain('secret')
    // Raw — no echo from the kernel — between the two questions too, and normal again once closed.
    expect(input.modes).toEqual([true])
    term.close()
    expect(input.modes).toEqual([true, false])
  })

  it('takes only the first line of a paste at a hidden prompt: the rest answers, and echoes, nothing', async () => {
    const input = rawInput()
    const out = capture()
    const term = lineReader(input, out, () => {})
    const key = term.askHidden('key (hidden): ')
    input.write('TVLY-KEY\rSECOND-KEY-222\r')
    expect(await key).toBe('TVLY-KEY')
    expect(out.text()).toContain(IGNORED_AFTER)
    // The visible question that follows reads only what is typed after it appears.
    const visible = term.ask('Run without asking? [Y/n]: ')
    await new Promise((r) => setTimeout(r, 10))
    input.write('n\r')
    expect(await visible).toBe('n')
    expect(out.text()).not.toContain('SECOND')
    expect(out.text()).not.toContain('TVLY')
    term.close()
  })

  it('never lets a second pasted line answer the next hidden prompt', async () => {
    const input = rawInput()
    const term = lineReader(input, capture(), () => {})
    const first = term.askHidden('hunter key (hidden): ')
    input.write('HUNTER-KEY\r\nTAVILY-KEY\r\n')
    expect(await first).toBe('HUNTER-KEY')
    const second = term.askHidden('tavily key (hidden): ')
    let answered: string | null = null
    void second.then((a) => (answered = a))
    await new Promise((r) => setTimeout(r, 20))
    expect(answered).toBeNull()
    input.write('\r')
    expect(await second).toBe('')
    term.close()
  })

  it('reads a CR LF as one Enter, saying nothing about it', async () => {
    const input = rawInput()
    const out = capture()
    const term = lineReader(input, out, () => {})
    const a = term.ask('one: ')
    input.write('first\r\n')
    expect(await a).toBe('first')
    expect(out.text()).not.toContain(IGNORED_AFTER)
    term.close()
  })

  it('drops what is typed while nothing is asked, echoes none of it, and says so at the next question', async () => {
    const input = rawInput()
    const out = capture()
    const term = lineReader(input, out, () => {})
    input.write('EARLY-KEY\r')
    await new Promise((r) => setTimeout(r, 10))
    const key = term.askHidden('key (hidden): ')
    input.write('REAL-KEY\r')
    expect(await key).toBe('REAL-KEY')
    expect(out.text()).toBe(`${IGNORED_BEFORE}\nkey (hidden): \n`)
    // An arrow key or an Enter pressed while waiting is not worth a line.
    input.write('\u001b[A\r\r')
    await new Promise((r) => setTimeout(r, 10))
    const next = term.ask('next: ')
    input.write('x\r')
    expect(await next).toBe('x')
    expect(out.text().split(IGNORED_BEFORE)).toHaveLength(2)
    term.close()
  })

  it('stops on Ctrl-C once the terminal is back to normal, and every later question rejects unasked', async () => {
    const input = rawInput()
    const out = capture()
    let stops = 0
    let stoppedInRaw: boolean | null = null
    const term = lineReader(input, out, () => {
      stops++
      stoppedInRaw = input.modes[input.modes.length - 1] ?? null
    })
    const answer = term.askHidden('key: ')
    input.write('half\u0003')
    await expect(answer).rejects.toBeInstanceOf(TerminalStopped)
    expect(stoppedInRaw).toBe(false)
    await expect(term.ask('next: ')).rejects.toBeInstanceOf(TerminalStopped)
    expect(out.text()).not.toContain('next: ')
    expect(stops).toBe(1)
    term.close()
  })

  it('stops on Ctrl-D at an empty line — never an empty answer, then or after', async () => {
    const input = rawInput()
    let stops = 0
    const term = lineReader(input, capture(), () => {
      stops++
    })
    const answer = term.ask('Install which? ')
    input.write('\u0004')
    await expect(answer).rejects.toBeInstanceOf(TerminalStopped)
    for (const q of ['again: ', 'and again: ']) await expect(term.ask(q)).rejects.toBeInstanceOf(TerminalStopped)
    expect(stops).toBe(1)
    term.close()
  })

  it('ignores Ctrl-D with something typed, as a shell does', async () => {
    const input = rawInput()
    const term = lineReader(input, capture(), () => {})
    const answer = term.ask('q: ')
    input.write('ab\u0004c\r')
    expect(await answer).toBe('abc')
    term.close()
  })

  it('stops on Ctrl-C pressed while nothing is asked', async () => {
    const input = rawInput()
    let stops = 0
    const term = lineReader(input, capture(), () => {
      stops++
    })
    input.write('\u0003')
    await new Promise((r) => setTimeout(r, 10))
    expect(stops).toBe(1)
    expect(input.modes).toEqual([true, false])
    await expect(term.askHidden('key: ')).rejects.toBeInstanceOf(TerminalStopped)
    term.close()
  })

  it('stops when the input ends — a terminal gone is not an answer', async () => {
    const input = rawInput()
    let stops = 0
    const term = lineReader(input, capture(), () => {
      stops++
    })
    const answer = term.ask('q: ')
    input.end('half a line')
    await expect(answer).rejects.toBeInstanceOf(TerminalStopped)
    expect(stops).toBe(1)
    term.close()
  })

  it('echoes nothing at all from a pipe, which has no raw mode', async () => {
    const input = new PassThrough()
    const out = capture()
    const term = lineReader(input, out, () => {})
    const a = term.ask('a: ')
    input.write('visible\n')
    expect(await a).toBe('visible')
    const b = term.askHidden('b: ')
    input.write('hidden\n')
    expect(await b).toBe('hidden')
    expect(out.text()).toBe('a: \nb: \n')
    term.close()
  })
})

describe('connectorKeysRun through the terminal reader', () => {
  let test: TestDb
  let db: AgencyDb
  let orgId: string

  beforeEach(async () => {
    test = await migratedDb()
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    const [org] = await db.insert(schema.orgs).values({ name: 'Accemy' }).returning({ id: schema.orgs.id })
    orgId = org!.id
    await db.insert(schema.users).values({ orgId, email: 'owner@accemy.test', role: 'owner' })
  }, 30_000)

  afterEach(async () => {
    await test?.close()
  })

  const passing = async (org: string, id: string): Promise<WorkerProbeAnswer> => {
    await recordConnectorProbe(db, org, id, { ok: true })
    return { state: 'answered', ok: true, tools: ['search'], message: 'Connected. 1 tool available.' }
  }

  const changes = async () => ({
    connectors: await listConnectors(db, orgId),
    audit: await db.select().from(schema.auditLog).where(eq(schema.auditLog.orgId, orgId)),
  })

  it('Ctrl-D at the first question installs, enables and switches on nothing', async () => {
    const input = rawInput()
    const out = screen()
    let stops = 0
    const term = lineReader(input, out, () => {
      stops++
    })
    const run = connectorKeysRun({ db, key: KEY, io: term, probe: passing })
    await out.shows('Install which?')
    input.write('\u0004')
    await expect(run).rejects.toBeInstanceOf(TerminalStopped)
    expect(stops).toBe(1)
    expect(await changes()).toEqual({ connectors: [], audit: [] })
    term.close()
  })

  it('Ctrl-D at "Which one are you?" stops — it does not ask again for ever', async () => {
    await db.insert(schema.users).values({ orgId, email: 'zed@accemy.test', role: 'owner' })
    const input = rawInput()
    const out = screen()
    const term = lineReader(input, out, () => {})
    const run = connectorKeysRun({ db, key: KEY, io: term, probe: passing })
    await out.shows('Which one are you?')
    input.write('\u0004')
    await expect(run).rejects.toBeInstanceOf(TerminalStopped)
    expect(out.text()).not.toContain('Type a number')
    expect(await changes()).toEqual({ connectors: [], audit: [] })
    term.close()
  })

  it('a two-key paste at one connector’s prompt never becomes the next connector’s key, nor reaches the screen', async () => {
    const input = rawInput()
    const out = screen()
    const term = lineReader(input, out, () => {})
    const run = connectorKeysRun({ db, key: KEY, io: term, probe: passing })
    await out.shows('Install which?')
    input.write(`${numberOf('tavily')} ${numberOf('hunter')}\r`)
    // Asked in name order: hunter, then tavily. Both keys pasted at hunter's prompt.
    await out.shows('for hunter (hidden')
    input.write(`${HUNTER_KEY}\r${TAVILY_KEY}\r`)
    await out.shows('for tavily (hidden')
    await new Promise((r) => setTimeout(r, 20))
    input.write('\r')
    await out.shows('Run without asking?')
    input.write('n\r')
    const done = await run
    expect(done.ok).toBe(true)
    term.close()

    const rows = await listConnectors(db, orgId)
    const hunter = rows.find((r) => r.name === 'hunter')!
    expect(await revealSecret(db, orgId, hunter.secretRef!, KEY)).toBe(HUNTER_KEY)
    expect(rows.find((r) => r.name === 'tavily')!.secretRef).toBeNull()
    expect(out.text()).toContain(IGNORED_AFTER)
    expect(out.text()).toContain('Skipped: tavily is left exactly as it was.')
    for (const k of KEYS) expect(out.text()).not.toContain(k)
  })

  it('stops a question that never gets an answer that reads, rather than asking for ever', async () => {
    await db.insert(schema.users).values({ orgId, email: 'zed@accemy.test', role: 'owner' })
    let asked = 0
    const said: string[] = []
    const io: ConnectorKeysIo = {
      say: (line) => {
        said.push(line)
      },
      ask: async () => {
        asked++
        return ''
      },
      askHidden: async () => {
        throw new Error('no key is asked for here')
      },
    }
    await expect(connectorKeysRun({ db, key: KEY, io, probe: passing })).rejects.toBeInstanceOf(ConnectorKeysNoAnswer)
    expect(asked).toBe(CONNECTOR_KEYS_ASK_TRIES)
    expect(said.join('\n')).toContain('so this stops here')
    expect(await changes()).toEqual({ connectors: [], audit: [] })
  })
})

describe('connectorTestHistory — what the audit log says', () => {
  let test: TestDb
  let db: AgencyDb
  let orgId: string

  beforeEach(async () => {
    test = await migratedDb()
    db = drizzle(test.pg, { schema }) as unknown as AgencyDb
    const [org] = await db.insert(schema.orgs).values({ name: 'Accemy' }).returning({ id: schema.orgs.id })
    orgId = org!.id
  }, 30_000)

  afterEach(async () => {
    await test?.close()
  })

  it('reads waiting from this command’s installs and keys with nothing since, and switched off from the newest enable or disable', async () => {
    const ids: Record<string, string> = {}
    for (const n of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) ids[n] = randomUUID()
    let second = 0
    const at = async (name: string, action: string, detail: Record<string, unknown> = {}, sameMoment = false) => {
      if (!sameMoment) second++
      await db.insert(schema.auditLog).values({
        orgId, actor: 'system', action, subjectType: 'connector', subjectId: ids[name]!, detail,
        createdAt: new Date(Date.UTC(2026, 9, 1, 9, 0, second)),
      })
    }
    const terminal = { via: 'terminal' }
    await at('a', 'connector.created', terminal) //                          waiting
    await at('b', 'connector.created', terminal)
    await at('b', 'connector.probe_failed') //                                tested since: not waiting
    await at('c', 'credential.rotated', terminal)
    await at('c', 'credential.rotated') //                                    a new key on the web since
    await at('d', 'connector.created')
    await at('d', 'credential.rotated', terminal) //                          keyed here last: waiting
    await at('e', 'connector.enabled')
    await at('e', 'connector.disabled') //                                    switched off
    await at('f', 'connector.disabled')
    await at('f', 'connector.enabled') //                                     on again: not switched off
    await at('g', 'connector.created', terminal)
    await at('g', 'connector.probe_ok', {}, true) //                          the same instant reads as after
    await at('h', 'connector.enabled')
    await at('h', 'connector.disabled', {}, true) //                          a tie reads as switched off
    const h = await connectorTestHistory(db, orgId)
    expect([...h.waiting].sort()).toEqual([ids['a'], ids['d']].sort())
    expect([...h.switchedOff].sort()).toEqual([ids['e'], ids['h']].sort())
  })

  it('reads another org’s rows for nobody', async () => {
    const [other] = await db.insert(schema.orgs).values({ name: 'Zeta' }).returning({ id: schema.orgs.id })
    await db.insert(schema.auditLog).values({
      orgId: other!.id, actor: 'system', action: 'connector.created', subjectType: 'connector',
      subjectId: randomUUID(), detail: { via: 'terminal' },
    })
    const h = await connectorTestHistory(db, orgId)
    expect(h.waiting.size + h.switchedOff.size).toBe(0)
  })
})

describe('tools/connector-keys.ts', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  const entry = (env: Record<string, string>) =>
    spawnSync(resolve(root, 'node_modules/.bin/tsx'), [resolve(root, 'tools/connector-keys.ts')], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
      encoding: 'utf8',
      timeout: 30_000,
    })

  it('refuses, before it opens a terminal or a database, without a usable SECRETS_KEY — and prints neither value', () => {
    const DB = 'postgresql://owner:pw-never-printed-91@127.0.0.1:1/agency'
    const runs: Record<string, string>[] = [{ DATABASE_URL: DB }, { DATABASE_URL: DB, SECRETS_KEY: 'short-and-never-printed' }]
    for (const env of runs) {
      const r = entry(env)
      expect(r.status, r.stderr).toBe(1)
      expect(r.stderr).toContain('--secrets-key')
      expect(r.stdout + r.stderr).not.toContain('pw-never-printed-91')
      expect(r.stdout + r.stderr).not.toContain('short-and-never-printed')
    }
  })
})
