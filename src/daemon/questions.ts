// The questions a CLI command asks on the terminal, such as kettu pair's whether to add a device.

import { createInterface, type Interface } from 'node:readline'

/** The terminal of a command that gives access, which only a person at it may confirm. */
export interface ConfirmTerminal {
  /** What kept the command from starting, as a line on stderr. */
  error(message: string): void
  /** Answers come from a terminal, not from a pipe or a file. */
  stdinIsTTY: boolean
  /** What to confirm, such as a code to compare, shows on a terminal. */
  stdoutIsTTY: boolean
}

/** Whether a person can both read what to confirm and answer it. */
export function canConfirm(terminal: Pick<ConfirmTerminal, 'stdinIsTTY' | 'stdoutIsTTY'>): boolean {
  return terminal.stdinIsTTY && terminal.stdoutIsTTY
}

export interface Questions {
  /** Asks with `initial` typed for the owner to edit; null once input ends or `signal` aborts. */
  ask(question: string, initial?: string, signal?: AbortSignal): Promise<string | null>
  /** Lets go of the input, so the command can exit. */
  close(): void
}

/**
 * Questions on one readline for the whole command, opened at the first one. A readline reads
 * ahead, so one per question would lose the lines it read past its own answer, as piped answers.
 */
export function terminalQuestions(
  input: NodeJS.ReadableStream & { isTTY?: boolean },
  output: NodeJS.WritableStream,
): Questions {
  let lines: Interface | null = null
  let ended = false
  const ahead: string[] = []
  let pending: ((answer: string | null) => void) | null = null
  const typed = input.isTTY === true

  const answer = (value: string | null): void => {
    const resolve = pending
    pending = null
    resolve?.(value)
  }

  const open = (): Interface => {
    if (lines) return lines
    const opened = createInterface({ input, output })
    // Lines that come while no question waits answer the next ones for piped input only; on a
    // TTY, stray keystrokes between prompts must not auto-answer a future confirmation.
    opened.on('line', (line) => {
      if (!typed) ahead.push(line)
    })
    opened.on('close', () => {
      ended = true
      answer(null)
    })
    opened.on('SIGINT', () => {
      const asking = pending !== null
      opened.close()
      // The terminal stays raw between questions, so Ctrl+C there goes to the command as usual.
      if (!asking) process.kill(process.pid, 'SIGINT')
    })
    lines = opened
    return opened
  }

  return {
    ask(question, initial, signal) {
      if (signal?.aborted) return Promise.resolve(null)
      if (ended) return Promise.resolve(ahead.shift() ?? null)
      const opened = open()
      // Typed ahead only on a terminal; piped input would be read after it on the same line.
      const prompt = initial && !typed ? `${question}[${initial}] ` : question
      const next = ahead.shift()
      if (next !== undefined) {
        output.write(prompt)
        return Promise.resolve(next)
      }
      return new Promise<string | null>((resolve) => {
        const questionAbort = new AbortController()
        let done = false
        const finish = (value: string | null): void => {
          if (done) return
          done = true
          signal?.removeEventListener('abort', onAbort)
          if (pending === finish) pending = null
          resolve(value)
        }
        const onAbort = (): void => {
          ahead.length = 0
          // Clear any pre-filled or partially typed text before cancelling readline's question.
          if (opened.terminal) opened.write(null, { ctrl: true, name: 'u' })
          questionAbort.abort()
          finish(null)
        }
        pending = finish
        signal?.addEventListener('abort', onAbort, { once: true })
        opened.question(prompt, { signal: questionAbort.signal }, finish)
        if (initial && typed) opened.write(initial)
      })
    },
    close() {
      lines?.close()
    },
  }
}
