/**
 * The installed Agent SDK's surface, read from the package itself (§6, §8).
 *
 * `ALLOWED_OPTION_KEYS` and `ALLOWED_AGENT_KEYS` are frozen, so an option the
 * SDK adds is never SET by accident. That is half the rule. The other half is
 * that somebody looks at it: an upgrade is the moment a new way round the
 * gate arrives — 0.3.308 brought `projectConfigRoot`, which moves where
 * project settings (hooks, permission rules) are read from — and nothing
 * made anyone read the new keys. So every key of `Options` and of
 * `AgentDefinition` in the installed `sdk.d.ts` must be classified here:
 * set by this product, or refused with a reason. An upgrade that adds one
 * fails this file until it is decided, in the commit that takes the upgrade.
 *
 * It also re-checks, from `sdk.mjs` and the bundled CLI's manifest, the
 * facts the gate's comments rest on, so a later SDK cannot make them stale
 * without a red test: the policy tier keeps the three keys `buildQueryOptions`
 * sets, the SDK still names the three documented bypasses, and the bundled
 * CLI is new enough for the models the chat runs on.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { ALLOWED_OPTION_KEYS } from '../src/runtime/options.js'
import { ALLOWED_AGENT_KEYS } from '../src/runtime/agents.js'

const SDK_DIR = dirname(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'))
const TYPES = readFileSync(join(SDK_DIR, 'sdk.d.ts'), 'utf8')
const RUNTIME = readFileSync(join(SDK_DIR, 'sdk.mjs'), 'utf8')

/** The keys of one top-level `export declare type <name> = { … }`, read at its own indentation. */
function typeKeys(name: string): string[] {
  const lines = TYPES.split('\n')
  const start = lines.findIndex((l) => l.startsWith(`export declare type ${name} = {`))
  if (start < 0) throw new Error(`sdk.d.ts has no "export declare type ${name} = {" — read the new shape by hand`)
  const keys: string[] = []
  let depth = 0
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i]!
    if (depth === 1) {
      const key = /^ {4}([A-Za-z_][A-Za-z0-9_]*)\??:/.exec(line)?.[1]
      if (key) keys.push(key)
    }
    for (const ch of line) {
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
    }
    if (depth === 0 && i > start) break
  }
  return keys
}

/**
 * Refused because each can decide, route or widen what runs, or load
 * instructions or configuration from somewhere this product does not
 * control. Several are exactly the shape §8's table is about.
 */
const OPTIONS_REFUSED_AS_PERMISSION_SHAPED: Readonly<Record<string, string>> = Object.freeze({
  additionalDirectories: 'widens the directories tools may reach',
  agent: 'runs the main thread as a named agent, with its own tools and permission mode',
  executable: 'chooses the runtime that starts the CLI',
  executableArgs: 'puts arbitrary arguments on that runtime',
  extraArgs: 'puts arbitrary flags on the CLI — any of them, `--allowedTools` included',
  onElicitation: 'a second channel that answers an MCP server’s questions, outside the gate',
  onUserDialog: 'a second channel that answers the CLI’s questions, outside the gate',
  permissionPromptToolName: 'routes approvals to an MCP tool instead of canUseTool',
  pluginDelivery: 'how plugins arrive — and a plugin brings hooks, commands, agents and MCP servers',
  plugins: 'loads plugins: hooks, commands, agents and MCP servers nobody registered',
  projectConfigRoot: 'new in 0.3.308: reads project settings — hooks, permission rules, .mcp.json — from another root',
  sandbox: 'its own allow lists for the filesystem and the network',
  settings: 'a settings object or file: an allow rule there shadows canUseTool, invisibly',
  spawnClaudeCodeProcess: 'replaces how the CLI is started, environment included',
  supportedDialogKinds: 'which questions the CLI may ask this process, outside the gate',
  toolAliases: 'redirects a tool name the model emits to another tool',
  toolConfig: 'configures built-in tools, of which this product enables none',
})

/** Refused because nothing in this product needs them. None allows anything. */
const OPTIONS_NOT_USED: Readonly<Record<string, string>> = Object.freeze({
  agentProgressSummaries: 'a model-written status line per helper, from a fork of its conversation; the chat shows a helper’s tool calls instead',
  betas: 'API betas; none is used',
  continue: 'continues the most recent session on disk; a turn resumes its own thread by id',
  debug: 'CLI debug output',
  debugFile: 'CLI debug output to a file',
  effort: 'the CLI chooses per model (medium for the 5.5 models on 2.1.308)',
  enableFileCheckpointing: 'file checkpoints; there are no file tools',
  fallbackModel: 'a second model on overload; AGENT_MODEL names one',
  forkSession: 'forks a resumed session; threads are linear',
  forwardSubagentText: 'a helper’s narration; its words are not the answer — the chat shows its tool calls and its report',
  includeHookEvents: 'hook events in the stream; the hooks are this process’s own',
  loadTimeoutMs: 'session-store load timeout; there is no session store',
  maxThinkingTokens: 'a thinking budget; the 5.5 models take effort, not budget_tokens',
  outputFormat: 'structured output; the chat is prose',
  perTaskStopAffordance: 'a stop control per background task; helpers run in the foreground (CLAUDE_CODE_DISABLE_BACKGROUND_TASKS)',
  persistSession: 'transcripts stay on disk so `resume` can read them',
  planModeInstructions: 'plan mode, which this product never enters',
  promptSuggestions: 'suggested next prompts',
  resumeDropsTurn: 'rewinds a resumed session',
  resumeSessionAt: 'rewinds a resumed session',
  sessionId: 'a chosen session id; the CLI assigns one and the thread stores it',
  sessionStore: 'an alternative transcript store',
  sessionStoreFlush: 'an alternative transcript store',
  stderr: 'the CLI’s stderr; it carries nothing the turn needs',
  taskBudget: 'an API task budget; maxBudgetUsd bounds a turn',
  thinking: 'thinking configuration; the CLI chooses adaptive thinking for the 5.5 models',
  title: 'a session title; threads carry their own',
})

/** Every key of `AgentDefinition` a row may NOT set, and why (agents.ts). */
const AGENT_KEYS_REFUSED: Readonly<Record<string, string>> = Object.freeze({
  autoCompactWindow: 'new in 0.3.308: a compaction threshold; nothing to tune from a form',
  background: 'runs the helper detached from the turn the gate is watching; every helper runs in the foreground',
  criticalSystemReminder_EXPERIMENTAL: 'extra instructions from a form, above the system prompt',
  disallowedTools: 'the gate refuses; a row need not',
  effort: 'per-helper effort; inherited',
  initialPrompt: 'words sent as if a person typed them',
  mcpServers: 'MCP servers a form could name — connectors are owner-reviewed rows, handed over by the worker',
  memory: 'the CLI’s file-backed memory, not the product’s (0030)',
  observer: 'a helper watching another',
  observerMessage: 'a helper watching another',
  omitClaudeMd: 'new in 0.3.308: CLAUDE.md files are already off for every turn (CLAUDE_CODE_DISABLE_CLAUDE_MDS)',
  permissionMode: '`bypassPermissions` from a web form — the first documented way round canUseTool',
  skills: 'skills are the worker’s decision (AGENT_SKILLS_DIR), never a row’s',
})

describe('every Options key of the installed SDK is decided', () => {
  const keys = typeKeys('Options')

  it('reads the Options type at all', () => {
    expect(keys.length).toBeGreaterThan(40)
    expect(keys).toEqual(expect.arrayContaining(['canUseTool', 'permissionMode', 'allowedTools', 'settingSources']))
  })

  it('sets only keys the SDK still has', () => {
    for (const key of ALLOWED_OPTION_KEYS) expect(keys, `ALLOWED_OPTION_KEYS names "${key}", which this SDK no longer has`).toContain(key)
  })

  it('classifies every other key as refused, with a reason — an upgrade that adds one fails here until it is decided', () => {
    const unclassified = keys.filter(
      (key) =>
        !(ALLOWED_OPTION_KEYS as readonly string[]).includes(key) &&
        !Object.hasOwn(OPTIONS_REFUSED_AS_PERMISSION_SHAPED, key) &&
        !Object.hasOwn(OPTIONS_NOT_USED, key),
    )
    expect(
      unclassified,
      'New Options keys in the installed SDK. Read each in sdk.d.ts: one that can allow, route or widen what runs ' +
        'goes in OPTIONS_REFUSED_AS_PERMISSION_SHAPED; one this product needs goes in ALLOWED_OPTION_KEYS (and options.ts sets it).',
    ).toEqual([])
  })

  it('keeps no stale entry, and no key both set and refused', () => {
    for (const key of [...Object.keys(OPTIONS_REFUSED_AS_PERMISSION_SHAPED), ...Object.keys(OPTIONS_NOT_USED)]) {
      expect(keys, `"${key}" is no longer an Options key`).toContain(key)
      expect(ALLOWED_OPTION_KEYS as readonly string[]).not.toContain(key)
    }
  })
})

describe('every AgentDefinition key of the installed SDK is decided', () => {
  const keys = typeKeys('AgentDefinition')

  it('maps only keys the SDK still has, and refuses the rest with a reason', () => {
    expect(keys).toEqual(expect.arrayContaining(['permissionMode', 'tools', 'prompt']))
    for (const key of ALLOWED_AGENT_KEYS) expect(keys).toContain(key)
    const unclassified = keys.filter(
      (key) => !(ALLOWED_AGENT_KEYS as readonly string[]).includes(key) && !Object.hasOwn(AGENT_KEYS_REFUSED, key),
    )
    expect(unclassified, 'New AgentDefinition keys: decide each in AGENT_KEYS_REFUSED (a row never sets it) or ALLOWED_AGENT_KEYS').toEqual([])
    for (const key of Object.keys(AGENT_KEYS_REFUSED)) expect(keys, `"${key}" is no longer an AgentDefinition key`).toContain(key)
    // None both set and refused. `maxTurns` moved across on 2026-10-23: the
    // worker sets every helper's to the turn's own, because the turn's bounds
    // the main thread alone (measured against CLI 2.1.308), and a row never
    // sets it.
    for (const key of ALLOWED_AGENT_KEYS) expect(Object.hasOwn(AGENT_KEYS_REFUSED, key), key).toBe(false)
  })
})

describe('the facts the gate rests on, read from the installed package', () => {
  /**
   * `managedSettings` is filtered restrictive-only. The three keys
   * `buildQueryOptions` sets must be among those the filter keeps, and the
   * permissions block keeps only deny, ask and the two `disable…` locks —
   * which is why `permissions.defaultMode` would read as protection that is
   * not there. Matched on the filter's data literals; a reformatted bundle
   * fails here and is re-read by hand.
   */
  it('keeps allowManagedPermissionRulesOnly, disableBypassPermissionsMode and disableAutoMode in the policy tier', () => {
    expect(RUNTIME).toContain('{path:["allowManagedPermissionRulesOnly"],restrictive:!0}')
    expect(RUNTIME).toContain('{path:["permissions","disableBypassPermissionsMode"],restrictive:"disable"}')
    expect(RUNTIME).toContain('{path:["permissions","disableAutoMode"],restrictive:"disable"}')
    expect(RUNTIME).toContain('["deny","ask","disableBypassPermissionsMode","disableAutoMode"]')
  })

  it('still documents the three ways canUseTool is skipped, as options.ts quotes them', () => {
    expect(RUNTIME).toContain(
      "permissionMode 'bypassPermissions' auto-approves every tool call (except explicit deny rules) before the callback is consulted",
    )
    expect(RUNTIME).toContain('Bare allowedTools entries auto-approve the whole tool before the callback is consulted')
    expect(RUNTIME).toContain('Allow rules from settings files can also shadow the callback but are not visible here')
  })

  it('still types a remote server’s per-tool allow, which handOverServers refuses', () => {
    expect(TYPES).toMatch(/export declare type McpServerToolPolicy = \{[^}]*'always_allow'/)
  })

  /**
   * 2026-10-22: the API began refusing Claude Code 2.1.269 for
   * claude-sonnet-5-5 — "version 2.1.280 or newer is required" — and every
   * chat turn failed. The bundled CLI must not fall back below that.
   */
  it('bundles a Claude Code new enough for the 5.5 models', () => {
    const manifest = JSON.parse(readFileSync(join(SDK_DIR, 'manifest.json'), 'utf8')) as { version?: unknown }
    const pkg = JSON.parse(readFileSync(join(SDK_DIR, 'package.json'), 'utf8')) as { claudeCodeVersion?: unknown }
    const parts = (v: unknown) => String(v).split('.').map((n) => Number.parseInt(n, 10))
    const atLeast = (v: unknown, floor: string) => {
      const [a, b] = [parts(v), parts(floor)]
      for (let i = 0; i < 3; i += 1) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
      return true
    }
    expect(manifest.version).toBe(pkg.claudeCodeVersion)
    expect(atLeast(manifest.version, '2.1.280'), `bundled Claude Code ${String(manifest.version)}`).toBe(true)
  })
})
