import { hostname } from 'node:os'
import { and, eq } from 'drizzle-orm'
import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import {
  appendAudit, appendChatMessage, cancelPendingApprovals, clearTurnRunning,
  createSmtpProvider, ensureChatSessionTitle, markTurnRunning, masterKey, pgConnectionString, readConnector, schema,
  sessionCostUsd, setSdkSessionId, usd, type AgencyDb, type MessageProvider,
} from '@agency/db'
import type { Channel, Draft } from '@agency/core'
import type { OpsContext, PageSpeedClient, PlacesClient } from '@agency/tools'
import type { AgentCredential } from './runtime/options.js'
import type { Env } from './env.js'
import type { Logger } from './logger.js'
import { answerHealth, startHealthServer, type HealthInputs } from './health.js'
import { acquireWorkerLock, type WorkerLock } from './boot/singleton.js'
import { reconcileAfterRestart, recoverStuckSends, sweepExpired } from './boot/reconcile.js'
import { lastHeartbeatAt, startHeartbeat, workerVersion } from './boot/heartbeat.js'
import { watchIdleConnections } from './boot/pool-errors.js'
import { createRecentLog, recordingLogger } from './ops/recent-log.js'
import { opsContextFrom, withRescanTimeouts } from './ops/context.js'
import { startSender, WORKER_SEND_CHANNELS } from './outreach/sender.js'
import { createDoveSoftProvider, doveSoftConfigFrom } from './outreach/dovesoft.js'
import { outreachOptions } from './outreach/options.js'
import { providerFrom } from '@agency/llm'
import { startInbox } from './outreach/inbox.js'
import { watchSmtpLogin, type MailLogin, type SmtpLoginWatch } from './outreach/mail-login.js'
import { refineDraft } from './outreach/draft.js'
import { startMorningBriefs } from './brief/scheduler.js'
import { startSequences } from './sequences/scheduler.js'
import { startSuggestions } from './outreach/suggest.js'
import { startNightShift } from './night/scheduler.js'
import { createAgentHttpServer, type StartTurnRequest, type TurnHandle } from './http/server.js'
import { createDeferredEmitter, startTurn } from './chat/turn.js'
import { buildTurnRuntime, createHalt, resolvePrincipal, type RuntimeHalt } from './runtime/session.js'
import { probeConnector } from './runtime/probe.js'
import { inspectSkillsRoot } from './runtime/skills.js'
import { agencyToolsToOmit } from './mcp/agency.js'
import { placesClient } from './google/places.js'
import { pageSpeedClient } from './google/pagespeed.js'
import { faultFields } from './log-fields.js'
import { webReader, type WebReader } from './web/reader.js'
import { ConversationLedgers } from './chat/ledger.js'

export interface WorkerDeps {
  /** Already validated — `loadEnv()` in `index.ts`, or a test's own. */
  readonly env: Env
  readonly log: Logger
}

export interface RunningWorker {
  /**
   * Stop everything this worker started, in order, and resolve once it has.
   *
   * Memoised: a second signal while the first stop is still running gets the
   * SAME promise, so whoever awaits it waits for the real work rather than
   * returning at once beside it (the voice service's `done()`, for the same
   * reason). It never exits the process — that is the entrypoint's to do —
   * and it rejects, after logging, when a step failed.
   */
  stop(signal: string): Promise<void>
}

/**
 * The agent worker.
 *
 * PROMPT.md §3 keeps this a separate long-running process so the web app never
 * blocks on an agent turn. It has a second effect that matters just as much:
 * the Agent SDK and `ANTHROPIC_API_KEY` stay out of the Next module graph, and
 * CI builds the web app with no secrets on purpose.
 *
 * Starting it is something a caller DOES. `index.ts` is the entrypoint that
 * calls this and owns the process — its signals and its exit code — so this
 * module can be imported, by a test or a script, without booting a server
 * against a real pool or calling `process.exit` out from under whatever
 * imported it. The voice service was split the same way.
 *
 * Boot order matters and is not rearrangeable:
 *
 *   1. health, so an orchestrator gets an answer while the rest comes up;
 *   2. the database;
 *   3. the SINGLE-WORKER LOCK, because step 4 is destructive;
 *   4. reconcile what the last worker left behind;
 *   5. only then accept a turn.
 *
 * Reconciling before taking the lock would let this worker cancel a healthy
 * second worker's live turns. Accepting a turn before reconciling would mean
 * serving a conversation whose previous turn is still marked as running.
 */
export async function startWorker(deps: WorkerDeps): Promise<RunningWorker> {
  const { env } = deps
  /**
   * Every warn and error line this worker writes is also noted, as a kind
   * and a count, for chat's `recent_errors` — the terminal this product does
   * not have (§12). The line itself is written exactly as before; what is
   * noted keeps no field value but an error's class or code (§2.3).
   */
  const recentLog = createRecentLog()
  const log = recordingLogger(deps.log, recentLog)

  let pool: Pool | null = null
  // Nothing below exists yet, which is the point: /livez answers immediately
  // and /readyz reports "starting" rather than refusing the connection.
  let halt: RuntimeHalt | null = null
  let lock: WorkerLock | null = null
  /**
   * How this worker authenticates, decided ONCE (§5).
   *
   * The question every gate below should have been asking is "can I reach a
   * model?", and what they asked was "is ANTHROPIC_API_KEY set?". Those were
   * the same thing when they were written; the SDK's own types say they are
   * not — `apiKeySource: 'none'` is documented as "no API key in use - e.g.
   * claude.ai OAuth login". So a machine already logged into Claude Code was
   * told `chat_disabled` while holding a perfectly good credential.
   *
   * `null` is still a complete configuration: the reconciler, the approval
   * sweeper, the outreach tick and health all run, and chat says why.
   */
  /**
   * AGENT_USE_LOCAL_LOGIN WINS over a key that happens to be in the
   * environment, and that ordering is the point.
   *
   * The other way round looks more cautious and is worse in practice: a `.env`
   * on a developer's machine nearly always has an ANTHROPIC_API_KEY in it —
   * stale, revoked, belonging to a different account — and letting it beat an
   * explicit instruction means the operator asks for their own login, gets a
   * 401 from a key they had forgotten about, and debugs the wrong thing.
   * Explicit intent beats an ambient variable, the same way OLLAMA_IS_LOCAL is
   * declared rather than inferred.
   */
  const credential: AgentCredential | null = env.AGENT_USE_LOCAL_LOGIN
    ? { kind: 'local_login' }
    : env.ANTHROPIC_API_KEY
      ? {
          kind: 'api_key',
          apiKey: env.ANTHROPIC_API_KEY,
          ...(env.ANTHROPIC_WORKSPACE_ID ? { workspaceId: env.ANTHROPIC_WORKSPACE_ID } : {}),
        }
      : null

  /**
   * §5.5's triage model, or null — built once, like the voice service's.
   * Null is complete: the deterministic reply kind stands.
   */
  const triage = providerFrom(
    {
      provider: env.LLM_PROVIDER,
      model: env.LLM_MODEL,
      ollamaBaseUrl: env.OLLAMA_BASE_URL,
      ollamaIsLocal: env.OLLAMA_IS_LOCAL,
      openaiApiKey: env.OPENAI_API_KEY,
      anthropicApiKey: env.ANTHROPIC_API_KEY,
    },
    (provider) => log.warn('a triage model is named but its credential is missing', { provider }),
  )

  /**
   * The same model polishing the openers chat drafts (`enrol_contacts`),
   * through `refineDraft`, which keeps every observed claim or hands the
   * template back. Undefined without a model: the template stands.
   */
  const refineOpener = triage
    ? (draft: Draft, signal: AbortSignal): Promise<Draft> =>
        refineDraft({ log, llm: triage, allowRemoteForLeadData: env.LLM_ALLOW_REMOTE_LEAD_DATA, draft, signal })
    : undefined

  /**
   * Google, for the opportunity tools (2026-10-08): Maps search only with a
   * key, capped per org per day; PageSpeed always, keyless at Google's small
   * shared quota until a key raises it. Said at boot by name, never the key.
   */
  const places = env.GOOGLE_API_KEY
    ? placesClient({ apiKey: env.GOOGLE_API_KEY, dailyLimit: env.PLACES_DAILY_SEARCHES })
    : undefined
  const pagespeed = pageSpeedClient({ apiKey: env.GOOGLE_API_KEY ?? null })
  log.info(
    `google maps search: ${places ? 'on' : 'off'}`,
    places ? { dailySearches: env.PLACES_DAILY_SEARCHES } : { missing: ['GOOGLE_API_KEY'] },
  )

  const outreachMode = outreachModeFrom(env)
  // Decided once, and said once (`sms: dovesoft on|off`), before the sender
  // starts; the heartbeat row carries the same answer.
  const senders = senderProvidersFrom(env, log)
  // Whether the mailboxes accept this worker's logins (`mail-login.ts`), on
  // the heartbeat so the dashboard can say a refused one: the outgoing login
  // is tried at boot and again until it works — every five minutes while it
  // is refused, when the sender holds email, and every half hour while the
  // server is not reached — and each inbox session says how it went.
  let smtpLogin: MailLogin = 'unchecked'
  let imapLogin: MailLogin = 'unchecked'
  const healthInputs = (): HealthInputs => ({
    pool,
    halted: halt?.halted() ?? false,
    chatEnabled: credential !== null,
    lockHeld: lock?.held ?? null,
    outreach: outreachMode,
    heartbeatAt: lastHeartbeatAt(),
  })
  const health = await startHealthServer(env.AGENT_PORT, healthInputs, log)

  // `sslmode=require` spelled as the `verify-full` pg already treats it as (pgConnectionString).
  const databaseUrl = pgConnectionString(env.DATABASE_URL)
  // TCP keepalive (2026-10-16): on the operator's Mac a network change can
  // kill a socket with no reset, and a query on it then waits for an answer
  // that never comes — the heartbeat stopped for five hours that way. With
  // keepalive the dead socket errors, and the pool opens another.
  pool = new Pool({
    connectionString: databaseUrl,
    max: env.DATABASE_POOL_MAX,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  })
  watchIdleConnections(pool, log)
  const db = drizzle(pool, { schema }) as unknown as AgencyDb

  try {
    await pool.query('SELECT 1')
    log.info('database reachable')
  } catch (err) {
    log.error('database unreachable at startup', faultFields(err))
  }

  lock = await acquireWorkerLock({ connectionString: databaseUrl, log })
  // Stamped AFTER the lock. Everything before this instant is the outgoing
  // worker's — including a message it claimed during the seconds this one
  // spent waiting for the lock, which a stamp taken at process start would
  // have read as this worker's own and left mid-send forever. Found by review.
  const bootAt = new Date()
  await reconcileAfterRestart(db, bootAt, log)
  await recoverStuckSends(db, bootAt, log)

  const sweeper = setInterval(() => {
    void sweepExpired(db, log)
  }, env.APPROVAL_SWEEP_MS)
  sweeper.unref()

  halt = createHalt(log)
  const running = new Map<string, TurnHandle>()

  /**
   * The worker's view of itself for chat's ops tools (packages/tools/src/ops.ts):
   * read from `healthInputs()`, the object /readyz and the heartbeat answer
   * from, so the three cannot disagree. Built after the lock, with the boot
   * instant the heartbeat stamps; the scanner it carries is bound to the
   * nightly rescan's timeouts.
   */
  const ops: OpsContext = opsContextFrom({
    health: healthInputs,
    sms: senders.sms,
    bootedAt: bootAt,
    version: workerVersion(),
    recentLog,
  })

  /**
   * The open web, read from the worker (2026-10-13): public pages, and whether
   * a domain resolves and receives mail, for the tools that find and check a
   * contact or a website. One reader for every turn, so a page read twice in a
   * conversation is one request to the business.
   */
  const web = webReader()
  /**
   * What each conversation has shown the agent (chat/ledger.ts): the person's
   * own words and what its tools read from outside the agency, held per chat
   * session across its turns, so an address, a person or a website the agent
   * writes can be checked against them. In memory only; the person's words
   * are read back from the database after a restart.
   */
  const conversations = new ConversationLedgers({ log })

  /**
   * Resolved ONCE, here, rather than on every turn.
   *
   * A malformed SECRETS_KEY is a configuration mistake, and it should be a
   * line in the boot log — not a surprise at the moment someone asks a
   * question that happens to need a connector. Unset is not an error: a
   * deployment with no connectors needs no key, and a connector that does need
   * one is skipped with a reason.
   */
  /**
   * §6's skills, decided once from what is actually on the volume.
   *
   * Loading skills means loading the project setting source, and a settings
   * file in that source can allow tool calls the gate never sees. So this
   * REFUSES rather than warns, and it refuses loudly — but it never stops the
   * worker: the agent works perfectly well without skills.
   */
  const skills = inspectSkillsRoot(env.AGENT_SKILLS_DIR)
  log[skills.status === 'refused' ? 'error' : 'info'](`skills: ${skills.status}`, {
    reason: skills.reason,
    ...(skills.names.length > 0 ? { names: skills.names } : {}),
  })

  /**
   * Whether the model can be shown every agency tool, asked once the way the
   * CLI asks (mcp/agency.ts). A tool it cannot be shown is left out of every
   * turn, loudly — left in, it empties the whole agency server, and chat
   * carries on with the connectors alone and no error anywhere (2026-10-07).
   * Only a worker that runs turns needs to know.
   */
  const omitTools: ReadonlySet<string> = credential ? await agencyToolsToOmit(log) : new Set()

  let secretsKey: Buffer | null = null
  if (env.SECRETS_KEY) {
    try {
      secretsKey = masterKey(env.SECRETS_KEY)
      log.info('connector credentials can be decrypted')
    } catch (err) {
      // The message names a length, never a value (§2.3).
      log.error('SECRETS_KEY is set but unusable; connectors that need a credential will be skipped', {
        error: err instanceof Error ? err.message : 'unknown',
      })
    }
  }

  if (!credential) {
    log.warn('no model credential — chat refuses turns; everything else still runs')
  } else if (credential.kind === 'local_login') {
    if (env.ANTHROPIC_API_KEY) {
      log.warn('ANTHROPIC_API_KEY is set and is being IGNORED — AGENT_USE_LOCAL_LOGIN was asked for explicitly')
    }
    // Loud on purpose. Every turn this worker runs is billed to, rate-limited
    // by and revocable with ONE PERSON's account, and nothing downstream can
    // tell the service apart from them. `loadEnv` refuses this outright in
    // production; here it is a line somebody reads in a log and questions.
    log.warn(
      'authenticating as a PERSON — the developer’s own Claude Code login, not a deployment ' +
        'credential. Development only; production must set ANTHROPIC_API_KEY (§2.3).',
    )
  }

  const server = createAgentHttpServer({
    port: env.AGENT_PORT,
    token: env.AGENT_INTERNAL_TOKEN,
    log,
    // The same implementation the health port serves, so the two can never
    // disagree about whether the runtime is halted.
    health: (url) => answerHealth(url, healthInputs()),
    probeConnector: async (orgId, connectorId) => {
      if (!credential) {
        return {
          ok: false,
          tools: [],
          message: 'The worker has no model credential, so it cannot start a session to test with.',
        }
      }
      const row = await readConnector(db, orgId, connectorId)
      // Answered identically to a connector that does not exist. The id is the
      // only thing that crosses the boundary, so this is not a way to learn
      // that one belongs to somebody else.
      if (!row) return { ok: false, tools: [], message: 'That connector no longer exists.' }
      return probeConnector(db, row, secretsKey, credential, process.cwd(), log, env.CLAUDE_CODE_PATH)
    },
    interrupt: (turnId) => {
      const turn = running.get(turnId)
      if (!turn) return false
      turn.interrupt()
      return true
    },
    startTurn: (req) =>
      beginTurn({
        req, db, env, log, halt, running, secretsKey, skills, credential, ops, refineOpener, omitTools, places, pagespeed,
        web, conversations,
      }),
  })

  const apiPort = env.AGENT_PORT + 1
  await new Promise<void>((resolve) => server.listen(apiPort, env.AGENT_BIND, resolve))

  /**
   * Outreach (Phase 4, §8.4). Started AFTER the lock and the reconciler, like
   * the HTTP server: a second worker must never run a sender tick, and a tick
   * must never run before mid-send rows from the last worker have been
   * settled. Both halves are optional and independent — a mailbox that can
   * send but has no IMAP still sends, and is reported as 'send-only'.
   *
   * One tick, with one provider per channel: the mailbox for email and
   * DoveSoft for SMS (0019), whichever are configured. It runs when either
   * is, and leaves rows on the other channel exactly where they are.
   */
  // Only the origin: a path or query in the variable is never part of a link.
  const webOrigin = env.WEB_PUBLIC_URL ? new URL(env.WEB_PUBLIC_URL).origin : null
  const stops: Array<() => Promise<void>> = []
  const smtpProvider = senders.providers.find((p) => p.name === 'smtp')
  let smtpWatch: SmtpLoginWatch | null = null
  if (smtpProvider && env.SMTP_HOST) {
    const watch = watchSmtpLogin(smtpProvider, {
      host: env.SMTP_HOST,
      log,
      onState: (state) => {
        smtpLogin = state
      },
    })
    smtpWatch = watch
    stops.push(async () => watch.stop())
  }
  if (senders.providers.length > 0) {
    // The required settings are named here; the optional ones — whatever a
    // later feature derives from the environment — arrive through the spread,
    // so adding one never edits this file. `emailLogin` is not derived from
    // the environment but from the running watch above (2026-10-16): while
    // it reads the mailbox's login as refused, the sender holds email.
    stops.push(
      startSender({
        db,
        provider: senders.providers,
        unserved: senders.unserved,
        log,
        batch: env.OUTREACH_BATCH,
        intervalMs: env.OUTREACH_TICK_MS,
        ...(smtpWatch ? { emailLogin: smtpWatch } : {}),
        ...outreachOptions(env, log),
      }),
    )
  }
  if (env.IMAP_HOST && env.IMAP_USER && env.IMAP_PASSWORD) {
    stops.push(
      startInbox({
        db,
        log,
        llm: triage,
        allowRemoteForLeadData: env.LLM_ALLOW_REMOTE_LEAD_DATA,
        webOrigin,
        config: {
          host: env.IMAP_HOST,
          port: env.IMAP_PORT,
          secure: env.IMAP_SECURE,
          user: env.IMAP_USER,
          password: env.IMAP_PASSWORD,
          mailbox: env.IMAP_MAILBOX,
        },
        onLogin: (state) => {
          imapLogin = state
        },
      }),
    )
  }

  /**
   * The heartbeat (§2.4): a row that says this worker is alive, rewritten
   * every tick, so a silent worker is a timestamp in `/api/health` rather
   * than a queue somebody notices has stopped moving. Started here, AFTER the
   * lock, for the same reason the sender is: a worker that could not take the
   * lock has already exited above, and so never writes a row claiming to be
   * the one serving. What the row says is read through `healthInputs()`, so
   * it cannot disagree with `/readyz` about the halt or the lock.
   */
  const workerId = `${hostname()}:${process.pid}`
  stops.push(
    startHeartbeat({
      db,
      log,
      intervalMs: env.OUTREACH_TICK_MS,
      workerId,
      bootedAt: bootAt,
      inputs: () => {
        const now = healthInputs()
        return {
          outreach: now.outreach,
          chat: now.chatEnabled ? 'enabled' : 'disabled',
          // `brief`: whether this worker writes the morning brief (0020) — it
          // needs a model, as chat does — so the Assistant page can say so.
          detail: {
            halted: now.halted,
            lockHeld: now.lockHeld,
            sms: senders.sms,
            brief: credential ? 'on' : 'off',
            // Whether it runs the night shift (0025): Places is its search, so it needs GOOGLE_API_KEY.
            night: places ? 'on' : 'off',
            // Only for a mailbox this worker has: absent means not configured.
            ...(smtpProvider ? { smtpLogin } : {}),
            ...(env.IMAP_HOST && env.IMAP_USER && env.IMAP_PASSWORD ? { imapLogin } : {}),
          },
        }
      },
    }),
  )

  /**
   * Follow-up sequences (0024): every five minutes, the next step for each
   * person a campaign with steps has written to — a draft for /approvals, a
   * call or a visit task — until they reply. No model needed; after the lock,
   * like the sender, and claimed step by step, so the web's daily cron
   * advancing the same runs takes each step once.
   */
  const stopSequences = startSequences({ db, log, now: () => new Date() })
  stops.push(async () => stopSequences())
  /**
   * Suggested answers (0026): every five minutes, a short draft for each
   * recent email reply with none — the ones the web's webhooks recorded, or
   * that arrived while the model was away. Needs the triage model, and one
   * that may read a reply: a remote model with lead data off would refuse
   * every one, so no sweep starts then (the log says why).
   */
  if (triage && (triage.local || env.LLM_ALLOW_REMOTE_LEAD_DATA)) {
    const stopSuggestions = startSuggestions({
      db, log, llm: triage, allowRemoteForLeadData: env.LLM_ALLOW_REMOTE_LEAD_DATA, webOrigin, now: () => new Date(),
    })
    stops.push(async () => stopSuggestions())
  } else if (triage) {
    log.info('suggested answers: off — the model is remote and LLM_ALLOW_REMOTE_LEAD_DATA is not set (./tools/run-worker.sh --ai)')
  } else {
    log.info('suggested answers: off on this worker — no model (./tools/run-worker.sh --ai)')
  }
  /**
   * The night shift (0025): once a night per org that switched it on, its saved
   * Google Maps searches, the new businesses filed, scanned and measured, and a
   * morning list. Places is the search, so only a worker with GOOGLE_API_KEY
   * runs it; scans take the nightly rescan's timeouts.
   */
  if (places) {
    const stopNights = startNightShift({ db, log, now: () => new Date(), places, pagespeed, scan: withRescanTimeouts() })
    stops.push(async () => stopNights())
  } else {
    log.info('night shift: off on this worker — it searches Google Maps, which needs GOOGLE_API_KEY (./tools/run-worker.sh --google)')
  }
  /**
   * The morning brief (0020): one unattended turn a day per org that switched
   * it on, through the same `beginTurn` as chat — with `unattended`, so the
   * gate declines anything that would need a person. It needs a model, so a
   * worker with chat off starts none.
   */
  if (credential) {
    const stopBriefs = startMorningBriefs({
      db,
      log,
      now: () => new Date(),
      start: async (req) => {
        const begun = await beginTurn({
          req: { ...req, deep: false, unattended: true },
          db, env, log, halt, running, secretsKey, skills, credential, ops, refineOpener, omitTools, places, pagespeed,
          web, conversations,
        })
        if (!begun.ok) return { ok: false, message: begun.message }
        // Nobody reads this stream: the turn writes its own messages as it
        // goes, and draining it is what lets the turn's events be released.
        const finished = (async () => {
          for await (const _ of begun.turn.events()) {
            // drained
          }
        })()
        return { ok: true, finished }
      },
    })
    stops.push(async () => stopBriefs())
  }

  log.info('agent worker started', {
    nodeEnv: env.NODE_ENV,
    workerId,
    healthPort: env.AGENT_PORT,
    apiPort,
    apiBind: env.AGENT_BIND,
    chat: credential ? `enabled (${credential.kind})` : 'disabled',
    outreach: outreachMode,
    sms: senders.sms,
    triage: triage ? `${triage.name} (${triage.local ? 'local' : 'REMOTE'})` : 'deterministic',
    morningBrief: credential ? 'on' : 'off (no model)',
  })

  const heldLock = lock
  let stopping: Promise<void> | null = null
  const shutdown = async (signal: string): Promise<void> => {
    log.info('shutting down', { signal, runningTurns: running.size })
    clearInterval(sweeper)
    // Interrupt rather than abandon: an aborted turn still runs its `finally`,
    // which releases the conversation claim and emits turn_finished. Leaving
    // them for the next boot's reconciler would work, but a clean stop is
    // better than a recovery.
    for (const turn of running.values()) turn.interrupt()
    try {
      // The sender first, and it waits for a tick in flight: a message half
      // way to the provider must finish or fail, never be abandoned as
      // `sending` for the next boot to write off.
      await Promise.all(stops.map((stop) => stop()))
      await new Promise<void>((res) => server.close(() => res()))
      await health.close()
      await heldLock.release()
      await pool?.end()
      log.info('shutdown complete')
    } catch (err) {
      log.error('shutdown failed', { error: err instanceof Error ? err.message : String(err) })
      throw err
    }
  }

  return {
    stop: (signal) => (stopping ??= shutdown(signal)),
  }
}


/**
 * Start one turn.
 *
 * The order inside here is the interesting part. The gate is built BEFORE the
 * turn, because it closes over the turn id that its approval rows are keyed
 * on — so it is handed a deferred emitter, which buffers until there is a
 * stream to write into. The user's own message is written before the turn
 * runs, so a browser that reattaches sees what was asked even if the answer
 * never arrived.
 */
async function beginTurn(args: {
  req: StartTurnRequest
  db: AgencyDb
  env: Env
  log: Logger
  halt: RuntimeHalt
  running: Map<string, TurnHandle>
  /** Resolved once at boot; null when SECRETS_KEY is unset or unusable. */
  secretsKey: Buffer | null
  /** Decided once at boot from what is on the skills volume (§6). */
  skills: { settingSources: readonly 'project'[]; skills?: 'all' }
  /** Decided once at boot; null when nothing can reach a model. */
  credential: AgentCredential | null
  /** The worker's view of itself, for the ops tools — the same object every turn. */
  ops: OpsContext
  /** The worker's model polishing openers, built once at boot; undefined without one. */
  refineOpener: ((draft: Draft, signal: AbortSignal) => Promise<Draft>) | undefined
  /** Agency tools the model cannot be shown, decided once at boot; empty when every one can. */
  omitTools: ReadonlySet<string>
  /** Google Maps search, built once at boot with GOOGLE_API_KEY; undefined without one. */
  places: PlacesClient | undefined
  /** Google PageSpeed, built once at boot. */
  pagespeed: PageSpeedClient | undefined
  /** The open web, read from the worker — the same reader every turn. */
  web: WebReader
  /** What each conversation has shown the agent, one per worker process. */
  conversations: ConversationLedgers
}): Promise<{ ok: true; turn: TurnHandle } | { ok: false; status: number; message: string }> {
  const {
    req, db, env, log, halt, running, secretsKey, skills, credential, ops, refineOpener, omitTools, places, pagespeed,
    web, conversations,
  } = args

  if (!credential) return { ok: false, status: 503, message: 'chat_disabled' }
  if (halt.halted()) return { ok: false, status: 503, message: 'runtime_halted' }

  // The user named in the body is a CLAIM. This checks the conversation
  // actually belongs to them, so a forged body can only address a thread that
  // already exists and already belongs to the user it names.
  const who = await resolvePrincipal(db, req.chatSessionId, req.userId)
  if (!who) return { ok: false, status: 404, message: 'no_such_conversation' }

  const gateEmitter = createDeferredEmitter()

  const runtime = await buildTurnRuntime(
    {
      db,
      log,
      halt,
      credential,
      ...(env.CLAUDE_CODE_PATH ? { claudeCodePath: env.CLAUDE_CODE_PATH } : {}),
      model: modelForTurn(env, req.deep),
      maxTurns: env.AGENT_MAX_TURNS,
      maxBudgetUsd: env.AGENT_MAX_BUDGET_USD,
      approvalTtlMs: env.APPROVAL_TTL_MINUTES * 60_000,
      approvalPollMs: env.APPROVAL_POLL_MS,
      secretsKey,
      turnTimeoutMs: env.AGENT_TURN_TIMEOUT_MINUTES * 60_000,
      skills,
      cwd: process.cwd(),
      now: () => new Date(),
      ops,
      refineOpener,
      omitTools,
      places,
      pagespeed,
      web,
      conversations,
      // Only the origin: a path or query in the variable is never part of a link.
      ...(env.WEB_PUBLIC_URL ? { webOrigin: new URL(env.WEB_PUBLIC_URL).origin } : {}),
    },
    {
      orgId: who.orgId,
      orgName: who.orgName,
      chatSessionId: req.chatSessionId,
      principal: who.principal,
      resume: who.sdkSessionId,
      emit: (body) => gateEmitter.emit(body),
      unattended: req.unattended === true,
    },
  )

  let seq = 0
  await appendChatMessage(db, {
    orgId: who.orgId,
    sessionId: req.chatSessionId,
    turnId: runtime.turnId,
    seq: seq++,
    role: 'user',
    content: { text: req.text },
  })
  // The person's own words are what this conversation has shown the agent
  // first. The morning brief's prompt is OUR words, written as if a person
  // had asked, so it never counts as theirs.
  if (req.unattended !== true) runtime.conversation?.addPerson(req.text)
  await ensureChatSessionTitle(db, who.orgId, req.chatSessionId, req.text)

  const turn = startTurn(
    {
      orgId: who.orgId,
      sessionId: req.chatSessionId,
      userId: req.userId,
      turnId: runtime.turnId,
      claim: () => markTurnRunning(db, who.orgId, req.chatSessionId, runtime.turnId),
      release: () => clearTurnRunning(db, who.orgId, req.chatSessionId, runtime.turnId),
      sessionCostSoFar: () => sessionCostUsd(db, who.orgId, req.chatSessionId),
      sessionBudgetUsd: env.AGENT_SESSION_BUDGET_USD,
      setSdkSessionId: (id) => setSdkSessionId(db, who.orgId, req.chatSessionId, id),
      cancelPendingApprovals: async () => {
        const orphans = await cancelPendingApprovals(db, who.orgId, runtime.turnId)
        // §2.4's audit trail records the lapse, since the row itself cannot:
        // `approvals_reason_belongs_to_a_decision` forbids a reason on a row
        // nobody decided, which is the right constraint — this was not a
        // decision.
        for (const orphan of orphans) {
          await appendAudit(db, {
            orgId: who.orgId,
            actor: 'system',
            action: 'approval.cancelled',
            subjectType: 'approval',
            subjectId: orphan.id,
            detail: { toolName: orphan.toolName, turnId: runtime.turnId, why: 'the turn ended first' },
          }).catch(() => {
            // §5.4: the audit log remembers, but a failed insert must not stop
            // the work. The cancellation itself already landed.
          })
        }
        return orphans.map((o) => ({ id: o.id, toolName: o.toolName }))
      },
      usd,
      now: () => new Date(),
      log,
      persist: async (event) => {
        // Only what a reattaching browser needs to rebuild the thread. Text
        // deltas are not persisted: the completed message carries the same
        // words, and there are hundreds of the former per answer.
        if (event.kind === 'message_complete') {
          if (!event.text) return
          await appendChatMessage(db, {
            orgId: who.orgId, sessionId: req.chatSessionId, turnId: runtime.turnId,
            seq: seq++, role: 'assistant', content: { text: event.text },
          })
        } else if (event.kind === 'tool_call') {
          // A helper's call keeps the helper's slug in its content (jsonb, no
          // migration), so a reloaded thread can name it (2026-10-23). Rows
          // written before then carry none, and reload without the helper's
          // pill; nor does a reload know which `Agent` call a helper's call
          // hung off.
          await appendChatMessage(db, {
            orgId: who.orgId, sessionId: req.chatSessionId, turnId: runtime.turnId,
            seq: seq++, role: 'assistant', toolName: event.toolName, toolUseId: event.toolUseId,
            content: {
              kind: 'tool_call', input: event.input, risk: event.risk, displayName: event.displayName,
              ...(event.helper ? { helper: event.helper } : {}),
            },
          })
        } else if (event.kind === 'tool_result') {
          await appendChatMessage(db, {
            orgId: who.orgId, sessionId: req.chatSessionId, turnId: runtime.turnId,
            seq: seq++, role: 'tool', toolUseId: event.toolUseId,
            content: { kind: 'tool_result', ok: event.ok, summary: event.summary },
          })
        } else if (event.kind === 'cost') {
          // The turn's cost rides on the USER's row: one turn, one cost, and
          // no ambiguity about which of several assistant rows carries it.
          await db
            .update(schema.chatMessages)
            .set({
              costUsd: event.turnCostUsd,
              tokensIn: event.tokensIn,
              tokensOut: event.tokensOut,
            })
            .where(
              and(
                eq(schema.chatMessages.sessionId, req.chatSessionId),
                eq(schema.chatMessages.turnId, runtime.turnId),
                eq(schema.chatMessages.role, 'user'),
              ),
            )
        }
      },
    },
    {
      text: req.text,
      options: runtime.options,
      mcpServers: runtime.mcpServers,
      abort: runtime.abort,
      timeoutMs: env.AGENT_TURN_TIMEOUT_MINUTES * 60_000,
    },
  )

  // Now there is a stream. Anything the gate buffered goes first, and
  // everything after forwards straight through.
  gateEmitter.bind((body) => turn.emit(body))

  running.set(runtime.turnId, turn)
  return {
    ok: true,
    turn: {
      turnId: turn.turnId,
      interrupt: () => turn.interrupt(),
      async *events() {
        try {
          yield* turn.events()
        } finally {
          running.delete(turn.turnId)
        }
      },
    } satisfies TurnHandle,
  }
}

/**
 * The providers the sender tick gets, one per channel, and what is left
 * unserved — from the configuration, decided once at boot.
 *
 *  - email: the SMTP mailbox, with SMTP_HOST and MAIL_FROM;
 *  - sms: DoveSoft, with DOVESOFT_API_KEY and DOVESOFT_ENTITY_ID — both, or
 *    SMS is off and says which is missing, by NAME (§2.3).
 *
 * Nothing here carries LinkedIn (a person sends it, from /tasks), voice
 * (there is no code path that places a call) or WhatsApp (not built), so the
 * tick can never pick a row up on one of those. `unserved` is every channel
 * a worker provider exists for that this one lacks: the tick reports its due
 * rows by id and leaves them alone. Logs `sms: dovesoft on|off` once.
 */
export function senderProvidersFrom(
  env: Env,
  log: Logger,
): { readonly providers: readonly MessageProvider[]; readonly unserved: readonly Channel[]; readonly sms: 'on' | 'off' } {
  const providers: MessageProvider[] = []
  if (env.SMTP_HOST && env.MAIL_FROM) {
    providers.push(
      createSmtpProvider({
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: env.SMTP_SECURE,
        user: env.SMTP_USER,
        password: env.SMTP_PASSWORD,
        from: env.MAIL_FROM,
      }),
    )
  }

  const dovesoft = doveSoftConfigFrom(env)
  if (dovesoft.on) {
    providers.push(createDoveSoftProvider(dovesoft.config))
    log.info('sms: dovesoft on')
  } else if (dovesoft.missing.length < 2) {
    // Half configured is a mistake somebody made, not a choice: say it louder.
    log.warn('sms: dovesoft off', { missing: dovesoft.missing })
  } else {
    log.info('sms: dovesoft off', { missing: dovesoft.missing })
  }

  const carried = new Set(providers.flatMap((p) => p.channels))
  return {
    providers,
    unserved: WORKER_SEND_CHANNELS.filter((c) => !carried.has(c)),
    sms: dovesoft.on ? 'on' : 'off',
  }
}

/** What the mailbox configuration adds up to, for the boot log and /readyz. */
/**
 * The model a turn runs on: AGENT_MODEL, or AGENT_DEEP_MODEL for a turn the
 * person asked to "think harder" — that one turn only, since the stronger
 * model costs several times as much.
 */
export function modelForTurn(env: Pick<Env, 'AGENT_MODEL' | 'AGENT_DEEP_MODEL'>, deep: boolean): string | undefined {
  return deep ? env.AGENT_DEEP_MODEL : env.AGENT_MODEL
}

function outreachModeFrom(env: Env): HealthInputs['outreach'] {
  const send = Boolean(env.SMTP_HOST && env.MAIL_FROM)
  const receive = Boolean(env.IMAP_HOST && env.IMAP_USER && env.IMAP_PASSWORD)
  if (send && receive) return 'send-and-receive'
  if (send) return 'send-only'
  if (receive) return 'receive-only'
  return 'disabled'
}
