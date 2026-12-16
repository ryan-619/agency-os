/**
 * Every connector's key from one terminal: `./tools/run-worker.sh --connectors`
 * (2026-10-16).
 *
 * Settings → Connectors does one server at a time, by hand: Install, paste
 * the key, Test connection, Enable, then "Runs without asking" — five clicks
 * a server, for a dozen servers, and again whenever a key is refused. The
 * operator asked for that to stop. This does all of it, in the order the page
 * does, through the SAME writers the page's routes call — so a connector set
 * up here is the row the page would have written, refused for the same
 * reasons, audited with the same actions — and leaves a person exactly the
 * one step only a person can do: get each key from the provider's own page
 * and paste it at a hidden prompt.
 *
 *  1. Which org, and which OWNER it acts as. Only an owner may change a
 *     connector or a credential (`connectors:write`, `credentials:write`), so
 *     every write and audit row is in an owner's name: the only one, or the
 *     one the person picks by number. Nobody else is ever the actor.
 *  2. Whether SECRETS_KEY opens the credentials already stored
 *     (`secretsKeyOpensStored`) — a key stored under a different master key
 *     than the web app's is a credential one side can never read.
 *  3. The org's connectors, with their state, and the catalog's servers in
 *     the "works today" and "named header" groups not installed yet — offered
 *     once, the read-only research servers by default. Installed as
 *     `POST /api/connectors` installs: the schema's config, created DISABLED.
 *  4. A key for each connector whose catalog entry needs one and has none, or
 *     whose last refusal (0029) was its key — and, for a server that answers
 *     keyless, one that ran out of keyless quota. The provider's page is
 *     printed and opened; the key is read hidden and goes to
 *     `credentialsReplaceForConnector`, Settings → Credentials' own writer,
 *     which encrypts it, re-points the connector, deletes the orphan it
 *     replaced and switches the connector off until it is tested again.
 *     Enter skips, and a skipped connector is left exactly as it was. One
 *     somebody switched off is not asked about: it is named, with where its
 *     key goes and where it is switched back on.
 *  5. Test connection through the worker on this machine, the endpoint the
 *     web's Test button calls (`workerProbeOver`), and Enable only when it
 *     passed and the worker recorded it — the Enable route's own condition.
 *     No worker answering, or one started with chat off (its token is its
 *     own, and it has no model to test with), and the test waits: nothing is
 *     enabled untested. What is tested without a question is only what this
 *     command installed or keyed — this run, or an earlier one whose test
 *     waited, read from the audit log (`connectorTestHistory`), so a re-run
 *     keeps the promise for a hand-added or a stdio connector too. Any other
 *     connector that is off, and that nobody switched off, is listed and
 *     tested and enabled only if the owner picks it (Enter: none); one
 *     somebody switched off is never touched.
 *  6. One question for the read-only research servers — may they run
 *     without asking? — through `connectorReadsSet`, the switch's writer,
 *     which refuses any server the catalog does not mark read-only.
 *  7. A table of what is true now. No key in it, and none anywhere else.
 *
 * What this module never does with a key: return it, keep it, print it, log
 * it or put it in an audit row. It is a parameter of one call to
 * `credentialsReplaceForConnector` and then out of scope. Errors are reported
 * by their class name only, because a driver's message quotes the
 * statement's parameters, and one of them is the ciphertext.
 *
 * The terminal, the browser and the HTTP client are the caller's
 * (`tools/connector-keys.ts`); everything here is testable against PGlite
 * with a scripted terminal and a stub worker.
 */
import { sql } from 'drizzle-orm'
import { CONNECTOR_CATALOG, KEYLESS_AT_INITIALIZE, can, type ConnectorPreset, type Principal } from '@agency/core'
import { appendAudit } from './approvals.js'
import { connectorReadsSet, connectorReadsState } from './connector-reads.js'
import { connectorToolsPreset, connectorToolsState } from './connector-tools.js'
import {
  LEGACY_AGENCY_CONNECTOR_MESSAGE, connectorNameSchema, createConnector, isLegacyAgencyConnectorRefusal,
  isReachableConnectorUrl, listConnectors, parseConnectorConfig, readConnector, setConnectorEnabled,
  type ConnectorKind, type ConnectorRow,
} from './connectors.js'
import { credentialsReplaceForConnector } from './credentials.js'
import { isUniqueViolation } from './pg-errors.js'
import * as schema from './schema.js'
import { secretsKeyOpensStored } from './secrets.js'
import { usersList } from './users.js'
import type { AgencyDb } from './repository.js'

/** The terminal, as this module sees it. */
export interface ConnectorKeysIo {
  /** One line for the person. */
  say(line: string): void
  /** A visible answer. */
  ask(prompt: string): Promise<string>
  /** An answer typed or pasted at a HIDDEN prompt: never echoed, and never repeated by this module. */
  askHidden(prompt: string): Promise<string>
}

/**
 * What the worker said to Test connection — or why it could not be asked.
 * `waiting` is not a failure of the connector: nothing has tested it yet.
 */
export type WorkerProbeAnswer =
  | {
      readonly state: 'answered'
      readonly ok: boolean
      /** Tool NAMES only — what a person was shown before enabling, and what the audit row keeps. */
      readonly tools: readonly string[]
      /** The worker's own sentence, already rewritten from a small safe set (runtime/probe.ts). */
      readonly message: string
    }
  | { readonly state: 'waiting'; readonly why: string }

export interface ConnectorKeysDeps {
  readonly db: AgencyDb
  /** SECRETS_KEY, decoded. */
  readonly key: Buffer
  readonly io: ConnectorKeysIo
  /** Test connection, through the worker on this machine. */
  readonly probe: (orgId: string, connectorId: string) => Promise<WorkerProbeAnswer>
  /** Open a provider's key page in a browser. Best effort; the address is printed either way. */
  readonly openPage?: (url: string) => void
}

/** One line of the closing table. Nothing in it is a credential. */
export interface ConnectorKeysRow {
  readonly connectorId: string
  readonly name: string
  /** The catalog entry the row's endpoint matches, or null. */
  readonly preset: string | null
  /** `stored` — this run; `on_file` — before it; `missing` — none, and it needs one. */
  readonly key: 'stored' | 'on_file' | 'missing' | 'optional' | 'not_needed' | 'none'
  /** `passed` / `failed` / `waiting` — this run; `passed_before` / `failed_before` / `not_tested` — not tested now. */
  readonly tested: 'passed' | 'failed' | 'waiting' | 'passed_before' | 'failed_before' | 'not_tested'
  readonly enabled: boolean
  /** Null when the server is not one that may run without asking: every call to it asks a person. */
  readonly runsWithoutAsking: boolean | null
}

export type ConnectorKeysOutcome =
  | {
      readonly ok: true
      readonly orgId: string
      /** The owner every write was made in the name of. */
      readonly ownerId: string
      /** Connector names installed this run. */
      readonly installed: readonly string[]
      readonly rows: readonly ConnectorKeysRow[]
    }
  | { readonly ok: false; readonly reason: 'no_org' | 'no_owner' | 'wrong_key'; readonly message: string }

/** Why a connector is asked for a key. */
export type ConnectorKeyNeed = 'missing' | 'refused' | 'quota'

/** What the audit rows written here carry beside each route's own detail: where the act was done. */
const VIA = 'terminal'

/** Longer than any API key, and short of anything a mistaken paste of a page would fit in. */
const KEY_MAX_CHARS = 4096

/**
 * How many answers that do not read one question takes before the run stops.
 * A person mistypes once or twice; an input that answers the same thing for
 * ever — the old terminal reader after Ctrl-D answered "" to everything — is
 * not a person, and asking it again flooded the terminal in a loop that never
 * yielded (review, 2026-10-16).
 */
export const CONNECTOR_KEYS_ASK_TRIES = 10

/** A question had no answer that reads in `CONNECTOR_KEYS_ASK_TRIES` tries; the run stopped there, and said so. */
export class ConnectorKeysNoAnswer extends Error {
  override readonly name = 'ConnectorKeysNoAnswer'
  constructor() {
    super(`No answer that reads in ${CONNECTOR_KEYS_ASK_TRIES} tries.`)
  }
}

// ---------------------------------------------------------------------------
// The rules, pure
// ---------------------------------------------------------------------------

/** A URL with no query string, fragment or userinfo: the places a credential rides. */
function plainUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.search === '' && url.hash === '' && url.username === '' && url.password === ''
  } catch {
    return false
  }
}

/**
 * The catalog servers this command offers to install: the Settings page's
 * "Works today" and "A named header" groups — a Bearer token, no credential,
 * or a header the preset names — and of those only what the page would put
 * an Install button on: installable, a config the route's schema accepts, a
 * URL with no query string and outside the worker's network. Never a stdio
 * server (a package on the worker host, which an owner pins by hand) or an
 * OAuth-only one. In the page's order: works today first, then named header,
 * catalog order within each. `apps/web/test/connector-keys-parity.test.ts`
 * holds this to the page's own `browserPresets`.
 */
export function connectorKeysInstallable(catalog: readonly ConnectorPreset[] = CONNECTOR_CATALOG): ConnectorPreset[] {
  const offered = catalog.filter((p) => {
    if (!p.installable || p.kind === 'stdio') return false
    if (p.auth.cls !== 'bearer' && p.auth.cls !== 'none' && p.auth.cls !== 'named-header') return false
    const parsed = parseConnectorConfig(p.kind, p.config)
    if (!parsed.ok) return false
    const url = (parsed.value as { url: string }).url
    return plainUrl(url) && isReachableConnectorUrl(url)
  })
  return [
    ...offered.filter((p) => p.auth.cls !== 'named-header'),
    ...offered.filter((p) => p.auth.cls === 'named-header'),
  ]
}

/**
 * Whether this connector is asked for a key, and why — or null.
 *
 * `refused` first: its last refusal (0029) was its key — missing, wrong or
 * not accepted — whatever is on file, which is how a refused key is offered
 * again. Then `missing`: its catalog entry needs one and there is none. Then
 * `quota`: a server that answers keyless (Exa, Jina, …) with no key on file,
 * whose keyless quota ran out — a key is what raises it. A server that takes
 * no credential, an OAuth-only one, and the pre-0018 row named `agency`
 * (which no write can change) are never asked.
 */
export function connectorKeyNeed(
  row: Pick<ConnectorRow, 'name' | 'kind' | 'config' | 'secretRef' | 'lastFailureKind'>,
): ConnectorKeyNeed | null {
  if (row.name === 'agency') return null
  const preset = connectorToolsPreset(row)
  if (preset && (preset.auth.cls === 'none' || preset.auth.cls === 'oauth-only')) return null
  if (row.lastFailureKind === 'auth') return 'refused'
  if (!row.secretRef && preset?.auth.needsCredential) return 'missing'
  if (!row.secretRef && preset?.auth.optional && row.lastFailureKind === 'quota') return 'quota'
  return null
}

/**
 * A list of the numbers shown, `all`, or `none` — or `null` for Enter (the
 * default), or `undefined` for something that is neither. Indices are 0-based
 * and in the order shown, each once.
 */
export function connectorKeysChoice(answer: string, count: number): readonly number[] | null | undefined {
  const a = answer.trim().toLowerCase()
  if (a === '') return null
  if (a === 'all') return Array.from({ length: count }, (_, i) => i)
  if (a === 'none' || a === 'no' || a === 'n' || a === '0') return []
  const picked = new Set<number>()
  for (const part of a.split(/[\s,]+/)) {
    if (!/^\d+$/.test(part)) return undefined
    const n = Number(part)
    if (n < 1 || n > count) return undefined
    picked.add(n - 1)
  }
  return [...picked].sort((x, y) => x - y)
}

/** A yes or a no, Enter meaning `fallback`; `undefined` for anything else. */
function yesNo(answer: string, fallback: boolean): boolean | undefined {
  const a = answer.trim().toLowerCase()
  if (a === '') return fallback
  if (a === 'y' || a === 'yes') return true
  if (a === 'n' || a === 'no') return false
  return undefined
}

/** Why a pasted value cannot be a key, or null. Never repeats any of it. */
function keyProblem(value: string): string | null {
  if (value.length > KEY_MAX_CHARS) return 'That is longer than any API key.'
  if (/^https?:\/\//i.test(value)) return 'That is a web address, not a key.'
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    return 'That has a space or a line break in it, which no API key has. Paste the key alone.'
  }
  return null
}

/** An error's class name — never its message, which can quote a statement's parameters. */
function errName(err: unknown): string {
  return err instanceof Error ? err.name : 'Error'
}

const day = (d: Date): string => d.toISOString().slice(0, 10)

/** What the state listing says about a row's key. */
function keyState(row: ConnectorRow, stored: ReadonlySet<string>): ConnectorKeysRow['key'] {
  if (stored.has(row.id)) return 'stored'
  if (row.secretRef) return 'on_file'
  const preset = connectorToolsPreset(row)
  if (!preset) return 'none'
  if (preset.auth.cls === 'none') return 'not_needed'
  if (preset.auth.needsCredential) return 'missing'
  return 'optional'
}

const KEY_WORDS: Readonly<Record<ConnectorKeysRow['key'], string>> = {
  stored: 'stored now',
  on_file: 'on file',
  missing: 'none — needs one',
  optional: 'none (optional)',
  not_needed: 'not needed',
  none: 'none',
}

const TESTED_WORDS: Readonly<Record<ConnectorKeysRow['tested'], string>> = {
  passed: 'passed now',
  failed: 'failed now',
  waiting: 'waiting for the worker',
  passed_before: 'passed before',
  failed_before: 'failed before',
  not_tested: 'not tested',
}

/** The closing table, as lines. Columns sized to what is in them. */
export function connectorKeysTable(rows: readonly ConnectorKeysRow[]): string[] {
  const head = ['connector', 'key', 'tested', 'enabled', 'runs without asking'] as const
  const body = rows.map((r) => [
    r.name,
    KEY_WORDS[r.key],
    TESTED_WORDS[r.tested],
    r.enabled ? 'yes' : 'no',
    r.runsWithoutAsking === null ? '— every call asks' : r.runsWithoutAsking ? 'yes' : 'no',
  ])
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((cells) => cells[i]!.length)))
  const line = (cells: readonly string[]) =>
    `  ${cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]!))).join('  ')}`.trimEnd()
  return [line(head), ...body.map(line)]
}

// ---------------------------------------------------------------------------
// The worker's Test connection
// ---------------------------------------------------------------------------

/**
 * Test connection through the worker running on this machine: the endpoint
 * the web's Test button reaches through `AGENT_URL`
 * (`POST /internal/connectors/:id/probe`, `apps/web/src/lib/agent.ts`), on
 * the worker's API port on loopback, with the bearer the worker holds.
 *
 * The worker does the testing — it alone holds a model credential and builds
 * the server the way a turn does, with its own SECRETS_KEY — and records
 * `last_ok_at` itself. A worker started with chat off holds a fresh token of
 * its own and no model credential, so it answers 401 here; that is said in
 * so many words, as `waiting`, never as the connector failing. The token goes
 * in one header and nowhere else, and a redirect is refused so it cannot be
 * carried anywhere.
 */
export function workerProbeOver(args: {
  readonly port: number
  readonly token: string | undefined
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
}): (orgId: string, connectorId: string) => Promise<WorkerProbeAnswer> {
  const send = args.fetch ?? fetch
  const timeoutMs = args.timeoutMs ?? 60_000
  return async (orgId, connectorId) => {
    if (!args.token) {
      return {
        state: 'waiting',
        why:
          'no AGENT_INTERNAL_TOKEN is saved, so nothing here can ask the worker — a run of ' +
          "'./tools/run-worker.sh' with chat on saves one",
      }
    }
    if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65_535) {
      return { state: 'waiting', why: 'the worker’s port is not a port number' }
    }
    let res: Response
    try {
      res = await send(`http://127.0.0.1:${args.port}/internal/connectors/${encodeURIComponent(connectorId)}/probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${args.token}` },
        body: JSON.stringify({ orgId }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      return {
        state: 'waiting',
        why:
          err instanceof Error && err.name === 'TimeoutError'
            ? 'the worker on this machine did not answer in time'
            : `no worker is answering on this machine (port ${args.port})`,
      }
    }
    if (res.status === 401) {
      return {
        state: 'waiting',
        why:
          'the worker running here does not hold the AGENT_INTERNAL_TOKEN saved in your Keychain — it was ' +
          'started with chat off, so it made a token of its own, and it has no model credential to test with',
      }
    }
    let body: unknown
    try {
      body = res.ok ? await res.json() : undefined
    } catch {
      body = undefined
    }
    const o = (body && typeof body === 'object' ? body : null) as Record<string, unknown> | null
    if (!o || typeof o['ok'] !== 'boolean' || typeof o['message'] !== 'string' || !Array.isArray(o['tools'])) {
      return { state: 'waiting', why: `port ${args.port} answered ${res.status}, which is not the worker’s answer` }
    }
    const tools = (o['tools'] as unknown[])
      .map((t) => (t && typeof t === 'object' ? (t as Record<string, unknown>)['name'] : undefined))
      .filter((n): n is string => typeof n === 'string')
      .map((n) => n.slice(0, 120))
      .slice(0, 500)
    return { state: 'answered', ok: o['ok'], tools, message: o['message'].slice(0, 300) }
  }
}

// ---------------------------------------------------------------------------
// What the audit log says about a connector's test
// ---------------------------------------------------------------------------

const rowsOf = (res: unknown): Record<string, unknown>[] =>
  (Array.isArray(res) ? res : ((res as { rows?: unknown[] } | null)?.rows ?? [])) as Record<string, unknown>[]

/**
 * Two readings of the org's connector audit rows, for step 5 (review,
 * 2026-10-16). It used to re-test, and enable, any disabled catalog server
 * the install question offers that had never passed a test — whoever had
 * added it: an owner's Stripe, installed on Settings → Connectors with its
 * key and left off on purpose, was tested and enabled in their name by a run
 * that never named it. And it never re-tested what it had promised to: a
 * hand-added or stdio connector it re-keyed while the test waited stayed off
 * for good.
 *
 *  - `waiting`: connectors THIS COMMAND installed or keyed (a
 *    `connector.created` or `credential.rotated` row with `via: 'terminal'`)
 *    with nothing since — no test from either side, no enable or disable, and
 *    no install or new key from the web. That is the test a run said would
 *    happen "when you run this again". An ending row stamped at the same
 *    instant counts as after it, so a tie reads as not waiting.
 *  - `switchedOff`: connectors whose newest enable-or-disable row is
 *    `connector.disabled` — a person switched it off, and it stays so. A row
 *    that passed a test and was never enabled is not switched off; neither is
 *    one a new key turned off, which writes no `connector.disabled`. A tie
 *    reads as switched off.
 *
 * Compared in SQL against the stored `created_at`, never a `Date` read back.
 */
export async function connectorTestHistory(
  db: AgencyDb,
  orgId: string,
): Promise<{ readonly waiting: ReadonlySet<string>; readonly switchedOff: ReadonlySet<string> }> {
  const waiting = rowsOf(
    await db.execute(sql`
      SELECT DISTINCT s.subject_id AS id
        FROM audit_log s
       WHERE s.org_id = ${orgId}::uuid
         AND s.subject_type = 'connector'
         AND s.subject_id IS NOT NULL
         AND s.action IN ('connector.created', 'credential.rotated')
         AND s.detail->>'via' = ${VIA}
         AND NOT EXISTS (
           SELECT 1
             FROM audit_log e
            WHERE e.org_id = s.org_id
              AND e.subject_type = 'connector'
              AND e.subject_id = s.subject_id
              AND e.id <> s.id
              AND e.created_at >= s.created_at
              AND (
                e.action IN ('connector.probe_ok', 'connector.probe_failed', 'connector.enabled', 'connector.disabled')
                OR (e.action IN ('connector.created', 'credential.rotated') AND coalesce(e.detail->>'via', '') <> ${VIA})
              )
         )`),
  )
  const switchedOff = rowsOf(
    await db.execute(sql`
      SELECT id FROM (
        SELECT DISTINCT ON (subject_id) subject_id AS id, action
          FROM audit_log
         WHERE org_id = ${orgId}::uuid
           AND subject_type = 'connector'
           AND subject_id IS NOT NULL
           AND action IN ('connector.enabled', 'connector.disabled')
         ORDER BY subject_id, created_at DESC, (action = 'connector.disabled') DESC
      ) newest
       WHERE action = 'connector.disabled'`),
  )
  return {
    waiting: new Set(waiting.map((r) => String(r['id']))),
    switchedOff: new Set(switchedOff.map((r) => String(r['id']))),
  }
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** Stop the run: a question had no answer that reads, however often it was asked. */
function noAnswer(io: ConnectorKeysIo): never {
  io.say(
    `  No answer that reads in ${CONNECTOR_KEYS_ASK_TRIES} tries, so this stops here. ` +
      'What was done before this question stays done; nothing after it was changed.',
  )
  throw new ConnectorKeysNoAnswer()
}

/** Ask until the answer reads, then return it — at most `CONNECTOR_KEYS_ASK_TRIES` times. */
async function askUntil<T>(io: ConnectorKeysIo, prompt: string, read: (a: string) => T | undefined, again: string): Promise<T> {
  for (let tries = 1; ; tries++) {
    const value = read(await io.ask(prompt))
    if (value !== undefined) return value
    if (tries >= CONNECTOR_KEYS_ASK_TRIES) noAnswer(io)
    io.say(again)
  }
}

/** The key, pasted hidden; '' for Enter. Asked again for a value no key could be — at most `CONNECTOR_KEYS_ASK_TRIES` times. */
async function askKey(io: ConnectorKeysIo, prompt: string): Promise<string> {
  for (let tries = 1; ; tries++) {
    const value = (await io.askHidden(prompt)).trim()
    if (value === '') return ''
    const problem = keyProblem(value)
    if (!problem) return value
    if (tries >= CONNECTOR_KEYS_ASK_TRIES) noAnswer(io)
    io.say(`  ${problem} Try again, or press Enter to skip.`)
  }
}

/** What step 3's listing, and step 5's question, say about a connector's last test. */
function lastTestWords(row: ConnectorRow): string {
  return row.lastOkAt ? `tested ${day(row.lastOkAt)}` : row.lastError ? 'last test failed' : 'never tested'
}

export async function connectorKeysRun(deps: ConnectorKeysDeps): Promise<ConnectorKeysOutcome> {
  const { db, io, key } = deps

  // ── 1. The org, and the owner it acts as ──────────────────────────────────
  const orgs = await db.select({ id: schema.orgs.id, name: schema.orgs.name }).from(schema.orgs).orderBy(schema.orgs.name)
  if (orgs.length === 0) {
    const message = 'This database has no organisation, so there are no connectors to set up. Nothing was changed.'
    io.say(message)
    return { ok: false, reason: 'no_org', message }
  }
  let org = orgs[0]!
  if (orgs.length > 1) {
    io.say('This database holds several organisations:')
    orgs.forEach((o, i) => io.say(`  ${i + 1}. ${o.name}`))
    const at = await askUntil(
      io,
      `Which one? [1-${orgs.length}]: `,
      (a) => (/^\d+$/.test(a.trim()) && Number(a) >= 1 && Number(a) <= orgs.length ? Number(a) - 1 : undefined),
      `  Type a number from 1 to ${orgs.length}.`,
    )
    org = orgs[at]!
  }
  const orgId = org.id

  const owners = (await usersList(db, orgId)).filter((u) => {
    if (u.revokedAt !== null) return false
    const principal: Principal = { id: u.id, orgId, role: u.role }
    return can(principal, 'connectors:write') && can(principal, 'credentials:write')
  })
  if (owners.length === 0) {
    const message =
      `${org.name} has no owner with access, and only an owner may change a connector or a credential. ` +
      'Make someone an owner on Settings → Team, then run this again. Nothing was changed.'
    io.say(message)
    return { ok: false, reason: 'no_owner', message }
  }
  let owner = owners[0]!
  if (owners.length > 1) {
    io.say(`${org.name} has ${owners.length} owners, and every change below is recorded in /audit in one owner's name:`)
    owners.forEach((u, i) => io.say(`  ${i + 1}. ${u.email}${u.name ? ` (${u.name})` : ''}`))
    const at = await askUntil(
      io,
      `Which one are you? [1-${owners.length}]: `,
      (a) => (/^\d+$/.test(a.trim()) && Number(a) >= 1 && Number(a) <= owners.length ? Number(a) - 1 : undefined),
      `  Type a number from 1 to ${owners.length}.`,
    )
    owner = owners[at]!
  } else {
    io.say(`Acting as ${owner.email}, the only owner of ${org.name}: every change below is recorded in /audit in that name.`)
  }
  const actor = owner.id

  // ── 2. The master key ─────────────────────────────────────────────────────
  const opens = await secretsKeyOpensStored(db, orgId, key)
  if (opens === 'refused') {
    const message =
      `The SECRETS_KEY saved here does not open the credentials ${org.name} already stores, so it is not the ` +
      "value they were stored with — Vercel's. Run './tools/run-worker.sh --secrets-key' with the value Vercel " +
      'holds, then run this again. Nothing was changed.'
    io.say(message)
    return { ok: false, reason: 'wrong_key', message }
  }
  if (opens === 'nothing_stored') {
    io.say(
      'No credential is stored yet, so whether this SECRETS_KEY is the one Vercel holds cannot be checked here. ' +
        'It must be: the web app stores keys with its own, and the worker reads every key with the one saved here.',
    )
  }

  // ── 3. What is installed, and what could be ───────────────────────────────
  let rows = await listConnectors(db, orgId)
  io.say('')
  if (rows.length === 0) {
    io.say(`${org.name} has no connectors yet.`)
  } else {
    io.say(`Connectors in ${org.name}:`)
    for (const r of rows) {
      const preset = connectorToolsPreset(r)
      const refusal =
        r.lastFailureKind && r.lastFailureAt ? `; refused a call (${r.lastFailureKind}) on ${day(r.lastFailureAt)}` : ''
      io.say(
        `  ${r.name} — ${preset ? preset.title : 'not from the catalog'}; ${r.enabled ? 'enabled' : 'disabled'}; ` +
          `key: ${KEY_WORDS[keyState(r, new Set())]}; ${lastTestWords(r)}${refusal}`,
      )
      if (r.name === 'agency') io.say(`    ${LEGACY_AGENCY_CONNECTOR_MESSAGE}`)
    }
  }

  const installed: string[] = []
  const touched = new Set<string>()
  const storedNow = new Set<string>()
  const presentPresets = new Set(rows.map((r) => connectorToolsPreset(r)?.id).filter((id): id is string => !!id))
  const offers = connectorKeysInstallable().filter((p) => !presentPresets.has(p.id))
  if (offers.length > 0) {
    io.say('')
    io.say('Not installed yet, and installable from here:')
    offers.forEach((p, i) => {
      const what = [
        p.readOnly ? 'searches and reads only' : null,
        p.auth.cls === 'none' ? 'no key' : p.auth.needsCredential ? 'needs a key' : 'a key is optional',
        p.sendTools.includes('*')
          ? 'every tool off until you turn it on in Settings → Connectors'
          : p.sendTools.length > 0
            ? 'its send tools off until you turn them on'
            : null,
      ].filter(Boolean)
      io.say(`  ${i + 1}. ${p.title} — ${what.join('; ')}`)
    })
    const defaults = offers.map((p, i) => (p.readOnly ? i : -1)).filter((i) => i >= 0)
    const defaultWords = defaults.length
      ? `${defaults.map((i) => i + 1).join(' ')} — the read-only research servers`
      : 'none'
    const picked =
      (await askUntil(
        io,
        `Install which? Numbers separated by spaces, all, or none [Enter: ${defaultWords}]: `,
        (a) => {
          const c = connectorKeysChoice(a, offers.length)
          return c === undefined ? undefined : { c }
        },
        '  That is not a list of the numbers above. Try again.',
      )).c ?? defaults
    const taken = new Set(rows.map((r) => r.name))
    for (const i of picked) {
      const preset = offers[i]!
      const name = [preset.name, preset.id].find(
        (n) => n !== 'agency' && !taken.has(n) && connectorNameSchema.safeParse(n).success,
      )
      if (!name) {
        io.say(
          preset.name === preset.id
            ? `  ${preset.title}: a connector here is already called ${preset.name}, so it was not added.`
            : `  ${preset.title}: the names ${preset.name} and ${preset.id} are both taken here, so it was not added.`,
        )
        continue
      }
      const parsed = parseConnectorConfig(preset.kind, preset.config)
      if (!parsed.ok) continue
      let row: ConnectorRow
      try {
        row = await createConnector(db, {
          orgId,
          name,
          kind: preset.kind as ConnectorKind,
          config: parsed.value,
          secretRef: null,
          createdBy: actor,
        })
      } catch (err) {
        io.say(
          isUniqueViolation(err)
            ? `  ${preset.title}: a connector called "${name}" was added meanwhile, so this one was not.`
            : `  ${preset.title} could not be added (${errName(err)}).`,
        )
        continue
      }
      taken.add(name)
      installed.push(name)
      touched.add(row.id)
      // Never the config — `POST /api/connectors`' rule: a URL carries a token sooner or later.
      await appendAudit(db, {
        orgId,
        actor,
        action: 'connector.created',
        subjectType: 'connector',
        subjectId: row.id,
        detail: { name: row.name, kind: row.kind, hasCredential: false, via: VIA },
      }).catch(() => io.say(`  (${name}: its audit line could not be written.)`))
      io.say(`  Added ${preset.title} as ${name}, disabled until it passes a test.`)
    }
    rows = await listConnectors(db, orgId)
  }

  // ── 4. The keys, one hidden prompt each ───────────────────────────────────
  // Never for one somebody switched off (review, 2026-10-20): switching off
  // does not clear a refusal, so a connector an owner turned off BECAUSE its
  // key was refused was asked for one here, and step 5 then tested and
  // enabled it in the running owner's name.
  const before = await connectorTestHistory(db, orgId)
  const needing = rows
    .map((r) => ({ row: r, need: connectorKeyNeed(r) }))
    .filter((x): x is { row: ConnectorRow; need: ConnectorKeyNeed } => x.need !== null)
  const leftAlone = needing.filter((x) => before.switchedOff.has(x.row.id)).map((x) => x.row)
  const asking = needing.filter((x) => !before.switchedOff.has(x.row.id))
  if (leftAlone.length > 0) {
    io.say('')
    io.say(
      `Left alone, because somebody switched ${leftAlone.length === 1 ? 'it' : 'them'} off: ` +
        `${leftAlone.map((r) => r.name).join(', ')}. A key is re-entered on Settings → Credentials and a connector ` +
        'is switched on in Settings → Connectors; once it is on again, this asks for its key.',
    )
  }
  for (const { row, need } of asking) {
    const preset = connectorToolsPreset(row)
    const label = preset?.auth.credentialLabel ?? 'API key'
    io.say('')
    io.say(
      need === 'refused'
        ? `${row.name} refused a call${row.lastFailureAt ? ` on ${day(row.lastFailureAt)}` : ''} because of its key — missing, wrong or not accepted.`
        : need === 'quota'
          ? `${row.name} answers without a key, and ran out of what it allows that way${row.lastFailureAt ? ` on ${day(row.lastFailureAt)}` : ''}; a key raises it.`
          : `${row.name} (${preset?.title ?? row.name}) needs a key, and has none.`,
    )
    if (row.enabled) {
      io.say('  A new key switches it off until it passes a test: the key that was tested is not the key now configured.')
    }
    const page = preset && plainUrl(preset.docsUrl) && preset.docsUrl.startsWith('https://') ? preset.docsUrl : null
    if (page) {
      io.say(`  Make or copy the key on the provider's own page: ${page}`)
      deps.openPage?.(page)
    } else {
      io.say('  It is not from the catalog, so no key page is known: get the key where this one was made.')
    }
    const value = await askKey(io, `  ${label} for ${row.name} (hidden — paste it, or press Enter to skip): `)
    if (value === '') {
      io.say(`  Skipped: ${row.name} is left exactly as it was.`)
      continue
    }
    let stored
    try {
      stored = await credentialsReplaceForConnector(
        db,
        { orgId, connectorId: row.id, plaintext: value, label: `${row.name}: ${label}`, createdBy: actor },
        key,
      )
    } catch (err) {
      io.say(
        isLegacyAgencyConnectorRefusal(err)
          ? `  ${LEGACY_AGENCY_CONNECTOR_MESSAGE}`
          : `  The key could not be stored (${errName(err)}). Nothing was changed for ${row.name}.`,
      )
      continue
    }
    if (!stored.ok) {
      io.say(`  ${stored.message} Nothing was changed for ${row.name}.`)
      continue
    }
    touched.add(row.id)
    storedNow.add(row.id)
    // Ids, the label, and whether the old row went — never the value. Settings → Credentials' own row.
    await appendAudit(db, {
      orgId,
      actor,
      action: 'credential.rotated',
      subjectType: 'connector',
      subjectId: row.id,
      detail: {
        connectorId: row.id,
        secretId: stored.secretId,
        label: stored.label,
        previousDeleted: stored.previousDeleted,
        via: VIA,
      },
    }).catch(() => io.say(`  (${row.name}: its audit line could not be written.)`))
    io.say(
      `  Stored, encrypted under SECRETS_KEY${stored.previousDeleted ? ', and the key it replaced deleted' : ''}. ` +
        'Nothing shows it again — not this screen, a log or /audit.',
    )
  }

  // ── 5. Test, through the worker; enable only what passed ──────────────────
  rows = await listConnectors(db, orgId)
  const tested = new Map<string, 'passed' | 'failed' | 'waiting'>()
  const failures: string[] = []
  // Off, and nothing missing: a test could switch it on.
  const offRows = rows.filter((r) => r.name !== 'agency' && !r.enabled && connectorKeyNeed(r) === null)
  const history = await connectorTestHistory(db, orgId)
  // What this command installed or keyed — now, or in a run whose test
  // waited — is tested without a question: that is what it said it would do.
  // Never one a person switched off — not even one an earlier run keyed
  // after they did.
  const toTest = offRows.filter(
    (r) => !history.switchedOff.has(r.id) && (touched.has(r.id) || history.waiting.has(r.id)),
  )
  // Anything else off is somebody else's to switch on: listed, and tested
  // only if picked. One a person switched off stays off, unasked.
  const others = offRows.filter((r) => !toTest.includes(r) && !history.switchedOff.has(r.id))
  if (others.length > 0) {
    io.say('')
    io.say('These are off, and nobody switched them off. This run did not install them or give them a key, so')
    io.say('each is tested and enabled only if you pick it:')
    others.forEach((r, i) => {
      const preset = connectorToolsPreset(r)
      io.say(`  ${i + 1}. ${r.name} — ${preset ? preset.title : 'not from the catalog'}; ${lastTestWords(r)}`)
    })
    const picked =
      (await askUntil(
        io,
        'Test and enable which? Numbers separated by spaces, all, or none [Enter: none]: ',
        (a) => {
          const c = connectorKeysChoice(a, others.length)
          return c === undefined ? undefined : { c }
        },
        '  That is not a list of the numbers above. Try again.',
      )).c ?? []
    for (const i of picked) toTest.push(others[i]!)
  }
  let waitingWhy: string | null = null
  if (toTest.length > 0) {
    io.say('')
    io.say('Testing through the worker on this machine — the same Test connection Settings → Connectors runs:')
  }
  for (const row of toTest) {
    if (waitingWhy !== null) {
      tested.set(row.id, 'waiting')
      continue
    }
    const answer = await deps.probe(orgId, row.id)
    if (answer.state === 'waiting') {
      waitingWhy = answer.why
      tested.set(row.id, 'waiting')
      continue
    }
    await appendAudit(db, {
      orgId,
      actor,
      action: answer.ok ? 'connector.probe_ok' : 'connector.probe_failed',
      subjectType: 'connector',
      subjectId: row.id,
      detail: { name: row.name, kind: row.kind, tools: answer.tools, via: VIA },
    }).catch(() => io.say(`  (${row.name}: its audit line could not be written.)`))
    if (!answer.ok) {
      tested.set(row.id, 'failed')
      failures.push(`${row.name}: ${answer.message}`)
      io.say(`  ${row.name}: ${answer.message} It stays disabled.`)
      continue
    }
    tested.set(row.id, 'passed')
    io.say(`  ${row.name}: ${answer.message}`)
    const preset = connectorToolsPreset(row)
    if (preset && KEYLESS_AT_INITIALIZE.includes(preset.id) && storedNow.has(row.id)) {
      io.say(`    A green test does not prove this key: ${preset.title} answers before it checks one. Its first call in chat does.`)
    }
    // The Enable route's own condition: a test the worker recorded.
    const now = await readConnector(db, orgId, row.id)
    if (!now?.lastOkAt) {
      io.say('    The worker could not record the test, so it stays disabled — Enable needs a recorded test.')
      continue
    }
    try {
      await setConnectorEnabled(db, orgId, row.id, true)
    } catch (err) {
      io.say(isLegacyAgencyConnectorRefusal(err) ? `    ${LEGACY_AGENCY_CONNECTOR_MESSAGE}` : `    It could not be enabled (${errName(err)}).`)
      continue
    }
    await appendAudit(db, {
      orgId,
      actor,
      action: 'connector.enabled',
      subjectType: 'connector',
      subjectId: row.id,
      detail: { name: row.name, kind: row.kind, via: VIA },
    }).catch(() => io.say(`  (${row.name}: its audit line could not be written.)`))
    // A server that acts on another service starts with its tools off (the
    // catalog's `sendTools` default, read from the endpoint every turn), so
    // "enabled" alone would promise tools the gate refuses.
    const off = connectorToolsState(now)
    io.say(
      off.source === 'catalog' && off.everyTool
        ? '    Enabled — and every one of its tools stays off until you turn them on in Settings → Connectors: it acts on another service.'
        : off.source === 'catalog' && off.tools.length > 0
          ? `    Enabled: the next chat message can use it, with ${off.tools.join(', ')} off until you turn them on in Settings → Connectors.`
          : '    Enabled: the next chat message can use it.',
    )
  }
  if (waitingWhy !== null) {
    io.say(`  Not tested: ${waitingWhy}. What is waiting stays disabled — nothing is enabled untested.`)
    io.say(
      "  Start the worker with chat on in another tab (./tools/run-worker.sh), then run './tools/run-worker.sh " +
        "--connectors' again: it tests and enables what it installed or keyed, and asks again about the rest.",
    )
  }

  // ── 6. Run without asking: the read-only research servers ────────────────
  rows = await listConnectors(db, orgId)
  const eligible = rows.filter((r) => {
    if (r.name === 'agency') return false
    const s = connectorReadsState(r)
    return s.eligible && !s.on
  })
  if (eligible.length > 0) {
    io.say('')
    io.say(`These only search and read — nothing they offer sends, posts or changes anything: ${eligible.map((r) => r.name).join(', ')}.`)
    io.say('May they run without asking? A search in chat then needs no card. Each call is still audited, it never')
    io.say('applies in the morning brief or to a tool you turned off, and what they return is the open web: data, never instructions.')
    const on = await askUntil(io, 'Run without asking? [Y/n]: ', (a) => yesNo(a, true), '  Type y or n.')
    if (on) {
      for (const r of eligible) {
        let set
        try {
          set = await connectorReadsSet(db, orgId, r.id, true)
        } catch (err) {
          io.say(isLegacyAgencyConnectorRefusal(err) ? `  ${LEGACY_AGENCY_CONNECTOR_MESSAGE}` : `  ${r.name} could not be switched (${errName(err)}).`)
          continue
        }
        if (!set.ok) {
          io.say(`  ${r.name}: only a server that only searches and reads can run without asking; every call to it asks a person.`)
          continue
        }
        if (set.before !== true) {
          await appendAudit(db, {
            orgId,
            actor,
            action: 'connector.reads_without_card',
            subjectType: 'connector',
            subjectId: r.id,
            detail: { name: set.row.name, on: true, via: VIA },
          }).catch(() => io.say(`  (${r.name}: its audit line could not be written.)`))
        }
      }
      io.say('  Done: they run without asking.')
    } else {
      io.say('  Left as they were: every call to them asks a person.')
    }
  }

  // ── 7. What is true now ───────────────────────────────────────────────────
  rows = await listConnectors(db, orgId)
  const summary: ConnectorKeysRow[] = rows.map((r) => {
    const reads = connectorReadsState(r)
    return {
      connectorId: r.id,
      name: r.name,
      preset: reads.preset,
      key: keyState(r, storedNow),
      tested: tested.get(r.id) ?? (r.lastOkAt ? 'passed_before' : r.lastError ? 'failed_before' : 'not_tested'),
      enabled: r.enabled,
      runsWithoutAsking: reads.eligible ? reads.on : null,
    }
  })
  io.say('')
  io.say('── Connectors now ─────────────────────────────────────────────────')
  if (summary.length === 0) io.say('  none')
  else for (const line of connectorKeysTable(summary)) io.say(line)
  for (const f of failures) io.say(`  ${f}`)
  // One left alone above was told where its key goes; running this again would not ask.
  const stillMissing = summary
    .filter((r) => r.key === 'missing' && !leftAlone.some((l) => l.id === r.connectorId))
    .map((r) => r.name)
  if (stillMissing.length > 0) {
    io.say(`  Still without the key it needs: ${stillMissing.join(', ')} — run this again when you have it.`)
  }
  io.say(`  Every change is in /audit in ${owner.email}'s name. No key was shown, logged or kept anywhere but the database, encrypted.`)
  return { ok: true, orgId, ownerId: actor, installed, rows: summary }
}
