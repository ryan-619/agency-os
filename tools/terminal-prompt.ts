/**
 * Questions at the terminal, for the tools that ask for a credential.
 *
 * run-worker.sh asks with `read -r -s` on /dev/tty; this is the same thing
 * for a TypeScript entry (`tools/connector-keys.ts`): the terminal itself,
 * never a pipe or a file, and a HIDDEN answer that is never echoed — so a
 * key pasted here reaches no screen, scrollback, file, log, argument list or
 * shell history (§2.3). Enter ends an answer, Backspace and Ctrl-U edit it,
 * Ctrl-C or Ctrl-D stops the tool, and an arrow key's escape sequence is
 * dropped rather than typed into a key.
 *
 * An answer is what was typed AFTER its question appeared, up to the first
 * Enter — and nothing else (review, 2026-10-16). Two things used to break
 * that. What came after the Enter waited for the next question, so a
 * two-line paste at a key's hidden prompt answered the NEXT question with its
 * second line: a visible one echoed it character by character, a second key
 * in plain sight in the scrollback, and a hidden one stored it as ANOTHER
 * connector's key, which its test then sent to that provider. And the
 * terminal went back to its normal mode between questions, where the kernel
 * echoes whatever is typed: a key pasted while the tool was storing the last
 * one, or waiting up to a minute on a test, was printed in clear and then
 * read by the next hidden prompt. So the terminal is held in raw mode — no
 * echo — from the moment it is opened until it is closed or the process
 * exits; what arrives while nothing is asked is dropped unread, and the next
 * question says so; and what follows the Enter that ends an answer is
 * dropped, with a line saying only the first line was taken. A paste of
 * several lines answers one question.
 *
 * Ctrl-D used to be read as an empty answer for good: every later question
 * answered "" at once, which the tool reads as Enter — the defaults installed,
 * enabled and switched to run without asking, in an owner's name, and a
 * numbered question asked again in a loop that never yielded. Now Ctrl-D on
 * an empty line, and the terminal closing, stop the tool as Ctrl-C does:
 * `interrupted` is called once, with the terminal back to normal, and every
 * question from then on rejects with `TerminalStopped` without being asked —
 * so not even a caller whose `interrupted` returns can read a stop as Enter.
 * In raw mode the keyboard sends no SIGINT, so Ctrl-C is read here, between
 * questions as well as at one.
 *
 * `lineReader` takes any readable stream, so the tests drive it with a
 * scripted one: where the input cannot be put in raw mode it echoes nothing
 * at all, which is the right answer for a pipe.
 *
 * No `@agency/*` import: a test imports this file directly.
 */
import { openSync } from 'node:fs'
import { ReadStream, WriteStream } from 'node:tty'

export interface Terminal {
  say(line: string): void
  ask(prompt: string): Promise<string>
  askHidden(prompt: string): Promise<string>
  close(): void
}

/** A readable stream, and the raw-mode switch a terminal's has. */
export interface KeyInput {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  on(event: 'end', listener: () => void): unknown
  off(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  off(event: 'end', listener: () => void): unknown
  resume(): unknown
  pause(): unknown
  setRawMode?: (on: boolean) => unknown
}

export interface Output {
  write(text: string): unknown
}

/**
 * The person stopped the tool — Ctrl-C, Ctrl-D on an empty line, or the
 * terminal went away. Every question asked after it rejects with this, so a
 * stop is never an answer.
 */
export class TerminalStopped extends Error {
  override readonly name = 'TerminalStopped'
  constructor() {
    super('Stopped at the terminal.')
  }
}

/** Said before a question when something typed while nothing was asked was dropped. */
export const IGNORED_BEFORE = '(What was typed before this question was ignored — answer it now.)'
/** Said after an answer when more than one line arrived with it. */
export const IGNORED_AFTER = '(Only the first line was taken: what came after it was ignored.)'

/** Whether some text holds anything a person typed on purpose: not a key's escape sequence, a line break or a space. */
function typed(text: string): boolean {
  const bare = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001bO[@-~]|\u001b/g, '')
  return /[^\s\u0000-\u001f\u007f]/.test(bare)
}

/**
 * Answers read from `input`, one line each, prompts written to `output`.
 * Only what is typed while a question is being asked answers it, and only up
 * to its first Enter. `interrupted` is called once, on Ctrl-C, Ctrl-D on an
 * empty line or the end of the input, after the terminal is back to normal.
 */
export function lineReader(input: KeyInput, output: Output, interrupted: () => void): Terminal {
  const raw = typeof input.setRawMode === 'function'
  let rawOn = false
  const setRaw = (on: boolean) => {
    if (!raw || rawOn === on) return
    rawOn = on
    try {
      input.setRawMode!(on)
    } catch {
      // A terminal already gone has no mode to restore.
    }
  }

  /** The question being asked, or null: what arrives then is its answer. */
  let reading: { buffer: string[]; wake: (() => void) | null } | null = null
  let ignoredWhileIdle = false
  let ended = false
  let stopped = false
  let closed = false

  const stop = () => {
    if (stopped) return
    stopped = true
    setRaw(false)
    interrupted()
  }

  const onData = (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (!reading) {
      // Typed ahead, or pasted early: no question is on the screen, so it
      // answers none. Ctrl-C still stops — the keyboard sends no signal in raw mode.
      if (text.includes('\u0003')) stop()
      else if (typed(text)) ignoredWhileIdle = true
      return
    }
    reading.buffer.push(...Array.from(text))
    const w = reading.wake
    reading.wake = null
    w?.()
  }
  const onEnd = () => {
    ended = true
    const w = reading?.wake
    if (reading) reading.wake = null
    w?.()
  }
  input.on('data', onData)
  input.on('end', onEnd)
  // Raw for the whole life of the reader, so the kernel never echoes a key
  // typed between two questions; and flowing, so what arrives then is seen
  // arriving then, and dropped.
  setRaw(true)
  input.resume()

  async function read(prompt: string, hidden: boolean): Promise<string> {
    if (stopped || closed) throw new TerminalStopped()
    if (reading) throw new Error('One question at a time.')
    if (ignoredWhileIdle) {
      ignoredWhileIdle = false
      output.write(`${IGNORED_BEFORE}\n`)
    }
    output.write(prompt)
    const current: { buffer: string[]; wake: (() => void) | null } = { buffer: [], wake: null }
    reading = current
    const echo = raw && !hidden
    let text: string[] = []
    let rest: string[] = []
    let escape = false
    let stopping = false
    try {
      for (;;) {
        if (current.buffer.length === 0) {
          if (ended) {
            stopping = true
            break
          }
          await new Promise<void>((resolve) => {
            current.wake = resolve
          })
          continue
        }
        const ch = current.buffer.shift()!
        if (escape) {
          // An escape sequence ends at its final byte: a letter or `~`.
          if (/[A-Za-z~]/.test(ch)) escape = false
          continue
        }
        if (ch === '\u001b') {
          escape = true
          continue
        }
        if (ch === '\r' || ch === '\n') {
          // Everything after this Enter — a CR LF pair is one Enter — answers nothing.
          rest = current.buffer.splice(0)
          if (ch === '\r' && rest[0] === '\n') rest.shift()
          break
        }
        if (ch === '\u0003') {
          stopping = true
          break
        }
        if (ch === '\u0004') {
          if (text.length === 0) {
            stopping = true
            break
          }
          continue
        }
        if (ch === '\u007f' || ch === '\b') {
          if (text.length > 0) {
            text.pop()
            if (echo) output.write('\b \b')
          }
          continue
        }
        if (ch === '\u0015') {
          if (echo) output.write('\b \b'.repeat(text.length))
          text = []
          continue
        }
        if (ch < ' ') continue
        text.push(ch)
        if (echo) output.write(ch)
      }
    } finally {
      reading = null
      // The line the person ended: a hidden one ends here too, on its own line.
      output.write('\n')
    }
    if (stopping) {
      stop()
      throw new TerminalStopped()
    }
    if (typed(rest.join(''))) output.write(`${IGNORED_AFTER}\n`)
    return text.join('')
  }

  return {
    say: (line) => {
      output.write(`${line}\n`)
    },
    ask: (prompt) => read(prompt, false),
    askHidden: (prompt) => read(prompt, true),
    close: () => {
      if (closed) return
      closed = true
      input.off('data', onData)
      input.off('end', onEnd)
      input.pause()
      setRaw(false)
    },
  }
}

/**
 * The terminal this process runs in, or null without one. Opening /dev/tty is
 * the test — the shell's `ask_open` makes the same one — so an answer can come
 * from a person and never from a pipe or a file. It is in raw mode from here
 * until `close`, or the process's exit, whichever comes first.
 */
export function openTerminal(interrupted: () => void): (Terminal & { readonly raw: boolean }) | null {
  let inFd: number
  let outFd: number
  try {
    inFd = openSync('/dev/tty', 'r')
    outFd = openSync('/dev/tty', 'w')
  } catch {
    return null
  }
  const input = new ReadStream(inFd)
  const output = new WriteStream(outFd)
  const reader = lineReader(input, output, interrupted)
  // A process.exit from anywhere — a stop, a fault — leaves the terminal as it found it.
  const restore = () => reader.close()
  process.once('exit', restore)
  return {
    ...reader,
    raw: true,
    close: () => {
      process.off('exit', restore)
      reader.close()
      input.destroy()
      output.destroy()
    },
  }
}
