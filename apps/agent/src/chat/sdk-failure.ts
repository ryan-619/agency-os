/**
 * What a failed turn says about WHY it failed, in a form a log may carry.
 *
 * On 2026-12-16 every chat turn failed and the worker's line read
 * `"error":"Error"` and nothing else: the Claude Code binary had been deleted
 * from node_modules, and once restored the CLI still exited during startup,
 * with no way to tell why from the log. The SDK's own error carries what is
 * safe to log — `errorClass` (e.g. `process_exited_nonzero`), `exitCode` and
 * a `telemetryMessage` built for telemetry, with no stderr in it — and its
 * message carries a tail of the CLI's stderr, which can name a URL or echo a
 * header. So the safe fields go as they are, and the stderr tail only after
 * every URL, bearer, key-shaped run and long token-shaped run is blanked, cut
 * to `STDERR_TAIL_MAX` characters (§2.3: never a credential in a log line).
 */

export const STDERR_TAIL_MAX = 400

const MASKS: readonly (readonly [RegExp, string])[] = [
  [/\bhttps?:\/\/\S+/gi, '<url>'],
  [/\b(?:bearer|basic)\s+\S+/gi, '<credential>'],
  [/\b(?:sk|pk|rk|ghp|gho|xox[a-z]?|whsec)[-_][A-Za-z0-9_-]{6,}/gi, '<key>'],
  [/[A-Za-z0-9+/_=-]{24,}/g, '<token>'],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>'],
]

export function maskDiagnostic(text: string): string {
  let out = text
  for (const [re, by] of MASKS) out = out.replace(re, by)
  return out
}

export type SdkFailureFields = {
  readonly error: string
  readonly errorClass?: string
  readonly exitCode?: number
  readonly reason?: string
  readonly stderrTail?: string
  /** For `error_result`: the CLI's own words for why the turn ended (an API error, most often). */
  readonly resultText?: string
}

export function sdkFailureFields(err: unknown): SdkFailureFields {
  if (!(err instanceof Error)) return { error: 'UnknownError' }
  const e = err as Error & { errorClass?: unknown; exitCode?: unknown; telemetryMessage?: unknown }
  const out: { -readonly [K in keyof SdkFailureFields]: SdkFailureFields[K] } = { error: err.name }
  if (typeof e.errorClass === 'string' && /^[a-z_]{1,64}$/.test(e.errorClass)) out.errorClass = e.errorClass
  if (typeof e.exitCode === 'number' && Number.isInteger(e.exitCode)) out.exitCode = e.exitCode
  if (typeof e.telemetryMessage === 'string') out.reason = maskDiagnostic(e.telemetryMessage).slice(0, 200)
  else out.reason = maskDiagnostic(err.message.split('\n')[0] ?? '').slice(0, 200)
  const RESULT = 'Claude Code returned an error result: '
  if (err.message.startsWith(RESULT)) {
    const text = maskDiagnostic(err.message.slice(RESULT.length)).replace(/\s+/g, ' ').trim()
    if (text) out.resultText = text.slice(0, STDERR_TAIL_MAX)
  }
  const at = err.message.indexOf('stderr: ')
  if (at >= 0) {
    const tail = maskDiagnostic(err.message.slice(at + 8)).replace(/\s+/g, ' ').trim()
    if (tail) out.stderrTail = tail.slice(-STDERR_TAIL_MAX)
  }
  return out
}

/**
 * The CLI could not find the transcript a turn asked it to resume: it was
 * deleted, or the worker runs with another config directory than the one
 * that wrote it. Read from 2.1.308's words, on the error the SDK throws for
 * an error result.
 */
export function isLostTranscript(err: unknown): boolean {
  return err instanceof Error && /No conversation found with session ID/i.test(err.message)
}
