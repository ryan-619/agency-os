/**
 * Every connector's key, from one terminal. Run by
 *
 *   ./tools/run-worker.sh --connectors
 *
 * which reads the database string, SECRETS_KEY and AGENT_INTERNAL_TOKEN this
 * Mac saved in its Keychain and starts this with them in its ENVIRONMENT —
 * the way the worker is started — never on an argument list. The work is
 * `connectorKeysRun` (packages/db/src/connector-keys.ts); this file is what a
 * terminal, a browser and the worker's port are to it:
 *
 *  - the questions, the keys among them, are asked on the terminal itself
 *    (`tools/terminal-prompt.ts`): a key is read hidden, straight into this
 *    process — it never passes through the shell, an argument list or an
 *    environment, and the only place it goes is `credentialsReplaceForConnector`,
 *    encrypted;
 *  - a provider's key page is opened with `open` on a Mac, from an empty
 *    environment, the page's address the one argument;
 *  - Test connection is the worker's own, on 127.0.0.1 (`workerProbeOver`).
 *
 * The three values are taken out of `process.env` the moment they are read,
 * so nothing this starts inherits them. Errors are named by class, never by
 * message: a driver's message quotes the statement's parameters (§2.3).
 */
import { spawn } from 'node:child_process'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import {
  ConnectorKeysNoAnswer, connectorKeysRun, pgConnectionString, safeTarget, schema, secretsKeyFromEnv, workerProbeOver,
  type AgencyDb,
} from '@agency/db'
import { TerminalStopped, openTerminal } from './terminal-prompt.js'
import { DATABASE_GONE_HINT, NETWORK_HINT, faultFields } from '../apps/agent/src/log-fields.js'

/** Open a provider's key page in the browser — a Mac only, best effort. */
function openPage(url: string): void {
  if (process.platform !== 'darwin') return
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return
    const child = spawn('/usr/bin/open', [parsed.href], { stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } })
    child.on('error', () => {})
  } catch {
    // The address is printed whatever happens here.
  }
}

async function main(): Promise<number> {
  const url = process.env['DATABASE_URL']
  const rawKey = process.env['SECRETS_KEY']
  const token = process.env['AGENT_INTERNAL_TOKEN'] || undefined
  const agentPort = Number(process.env['AGENT_PORT'] || '3001')
  for (const name of ['DATABASE_URL', 'SECRETS_KEY', 'AGENT_INTERNAL_TOKEN']) delete process.env[name]

  if (!url || !/^postgres(ql)?:\/\//.test(url)) {
    console.error('There is no saved postgres:// DATABASE_URL to work on. Run this as ./tools/run-worker.sh --connectors.')
    return 1
  }
  // The same reading the worker gives it: base64 of 32 bytes, or nothing.
  const key = secretsKeyFromEnv(rawKey)
  if (!key) {
    console.error(
      'No usable SECRETS_KEY, so a connector’s key cannot be stored encrypted. ' +
        "Run './tools/run-worker.sh --secrets-key' with the value Vercel holds, then run this again. Nothing was changed.",
    )
    return 1
  }

  const terminal = openTerminal(() => {
    // Ctrl-C (at a question or between two), or Ctrl-D at an empty one. What
    // was written before it stays written: each change is its own
    // transaction, and its audit row is beside it.
    console.error('Stopped. What was done before it stays done; nothing after it was changed.')
    process.exit(130)
  })
  if (!terminal) {
    console.error('This needs a terminal — it asks for each key at a hidden prompt, so a key never reaches a file,')
    console.error('a log, an argument list or shell history (§2.3). Run it in a Terminal tab.')
    return 1
  }

  const pool = new Pool({ connectionString: pgConnectionString(url), max: 2 })
  // A dropped idle connection is the pool's to replace; unheard, it would end the process (worker.ts's rule).
  pool.on('error', () => {})
  const db = drizzle(pool, { schema }) as unknown as AgencyDb
  terminal.say(`database: ${safeTarget(url)}`)
  try {
    const outcome = await connectorKeysRun({
      db,
      key,
      io: terminal,
      probe: workerProbeOver({ port: agentPort + 1, token }),
      openPage,
    })
    return outcome.ok ? 0 : 1
  } catch (err) {
    // A stop, or a question nobody answered in ten tries, has already said so.
    if (err instanceof TerminalStopped) return 130
    if (err instanceof ConnectorKeysNoAnswer) return 1
    // The class and the code, never the message (a driver's quotes the DSN).
    // A plain `Error` said nothing on 2026-10-22, when the Mac was offline and
    // the database's name did not resolve.
    const fault = faultFields(err)
    terminal.say(`Stopped on a fault (${fault.error}${fault.code ? ` ${fault.code}` : ''}). What was done before it stays done.`)
    if (fault.hint === NETWORK_HINT) {
      terminal.say('This Mac could not reach the database: check it is online (Wi-Fi, VPN), then run it again.')
    } else if (fault.hint === DATABASE_GONE_HINT) {
      terminal.say('The database closed the connection: run it again in a minute.')
    }
    return 1
  } finally {
    terminal.close()
    await pool.end().catch(() => {})
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`connector-keys failed (${err instanceof Error ? err.name : 'Error'}).`)
    process.exit(1)
  },
)
