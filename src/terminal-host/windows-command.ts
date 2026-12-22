// Follows one command typed into a Windows shell until the shell is back at its prompt. Windows
// has no foreground process group, so this weighs two signs: the shell's child processes, and the
// prompt it printed before the command showing again. Reading the process table starts a
// PowerShell, so output decides when that is worth it, never a fixed fast poll.

import { plainTail } from '@shared/terminal-text'
import { commandProcesses, isRemoteClient, type WindowsProcess } from './windows-busy'

// How soon a started command is first looked at.
const FIRST_CHECK_MS = 1_000
// Output has settled: at once behind a prompt, later after any other line.
const PROMPT_SETTLED_MS = 300
const OUTPUT_SETTLED_MS = 1_000
// The least time between two checks.
export const MIN_CHECK_GAP_MS = 1_000
// A build that pauses now and then is looked at no more often than this, sooner while an agent
// waits on it.
const PAUSED_GAP_MS = 10_000
const WAITED_GAP_MS = 3_000
// Without a pause, or without any output since the last check, little can have changed.
const SLOW_GAP_MS = 60_000
const RETRY_MS = 3_000

const DEFAULT_PROMPT = /^(?:PS )?[A-Za-z]:\\[^<>|"]*>+$/
const NATIVE_SHELLS = new Set(['pwsh', 'powershell', 'cmd'])

export type CommandVerdict = 'running' | 'idle' | 'unknown'

/** The line the cursor is on, as plain text. */
export function cursorLine(tail: string): string {
  return plainTail(tail.slice(tail.lastIndexOf('\n') + 1), 1)
}

/**
 * Whether the shell's commands are its child processes. Those of WSL are not in Windows' process
 * table, and a program an MSYS shell runs may name a parent that is gone.
 */
export function hasNativeChildren(shell: string): boolean {
  return !/^(?:bash|sh|zsh|fish|wsl|ssh)$/i.test(shell)
}

export class WindowsCommandWatch {
  /** What the last check left running behind the prompt. */
  background: ReadonlySet<number>
  private checkedAt: number | null = null
  private withoutProcess = 0
  private failures = 0
  private startedLine = false

  constructor(
    private readonly shell: string,
    private readonly typedAt: number,
    private readonly prompt: string,
    background: ReadonlySet<number>,
  ) {
    this.background = background
  }

  output(data: string): void {
    this.startedLine ||= data.includes('\n')
  }

  /** Whether the cursor is back behind a prompt, on a line after the command's own. */
  atPrompt(tail: string): boolean {
    if (!this.startedLine) return false
    const line = cursorLine(tail)
    if (!line) return false
    if (line === this.prompt) return true
    return NATIVE_SHELLS.has(this.shell.toLowerCase()) && DEFAULT_PROMPT.test(line)
  }

  /** When to check next, in the clock's time. */
  dueAt(terminal: { tail: string; lastOutputAt: number; waited: boolean }): number {
    const { lastOutputAt } = terminal
    if (this.checkedAt === null) {
      const first = this.typedAt + FIRST_CHECK_MS
      return this.atPrompt(terminal.tail)
        ? Math.min(first, lastOutputAt + PROMPT_SETTLED_MS)
        : first
    }
    const since = this.checkedAt
    if (this.failures > 0) {
      return since + Math.min(SLOW_GAP_MS, RETRY_MS * 2 ** Math.min(this.failures - 1, 5))
    }
    if (this.withoutProcess > 0) return since + MIN_CHECK_GAP_MS
    if (lastOutputAt <= since) return since + SLOW_GAP_MS
    if (this.atPrompt(terminal.tail)) {
      return Math.max(lastOutputAt + PROMPT_SETTLED_MS, since + MIN_CHECK_GAP_MS)
    }
    const gap = terminal.waited ? WAITED_GAP_MS : PAUSED_GAP_MS
    return Math.min(Math.max(lastOutputAt + OUTPUT_SETTLED_MS, since + gap), since + SLOW_GAP_MS)
  }

  /**
   * What a process table read at `at` says, null when it could not be read. Whatever cannot be
   * told is `unknown`, never `idle`.
   */
  check(
    at: number,
    tail: string,
    shellPid: number,
    processes: readonly WindowsProcess[] | null,
  ): CommandVerdict {
    this.checkedAt = at
    const atPrompt = this.atPrompt(tail)
    if (!hasNativeChildren(this.shell)) return atPrompt ? 'idle' : 'unknown'
    if (!processes?.some((process) => process.pid === shellPid)) {
      this.failures += 1
      return 'unknown'
    }
    this.failures = 0
    // Windows gives the pid of a process that ended to another one.
    const alive = new Set(processes.map((process) => process.pid))
    this.background = new Set([...this.background].filter((pid) => alive.has(pid)))
    const running = commandProcesses(shellPid, processes, this.background)
    if (running.length === 0) {
      this.withoutProcess += 1
      // A prompt that changes each time is not recognized, and a command may not have started its
      // process yet: without the prompt, one empty reading is not enough.
      return atPrompt || this.withoutProcess > 1 ? 'idle' : 'unknown'
    }
    this.withoutProcess = 0
    // The prompt on screen may be the one of the computer or distribution they are connected to.
    if (!atPrompt || running.some((process) => isRemoteClient(process.name))) return 'running'
    this.background = new Set([...this.background, ...running.map((process) => process.pid)])
    return 'idle'
  }
}
