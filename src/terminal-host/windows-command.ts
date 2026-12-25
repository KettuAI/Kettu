// Follows one command typed into a Windows shell until the shell is back at its prompt. Windows
// has no foreground process group, so this weighs two signs: the shell's child processes, and the
// prompt it printed before the command showing again. Reading the process table starts a
// PowerShell, so output decides when that is worth it, never a fixed fast poll.

import { stripTerminalReports } from '@shared/terminal-input'
import { plainTail } from '@shared/terminal-text'
import { commandProcesses, isRemoteClient, type WindowsProcess } from './windows-busy'

// A bracketed paste, whose line ends do not submit what is typed.
// eslint-disable-next-line no-control-regex
const PASTED = /\x1b\[200~[\s\S]*?\x1b\[201~/g
const CTRL_C = '\x03'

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
  private interruptedAt: number | null = null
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

  /** Marks Ctrl+C input so the next process-table check runs soon instead of waiting on slow poll. */
  interrupted(at: number): void {
    this.interruptedAt = at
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
      const promptDue = this.atPrompt(terminal.tail) ? lastOutputAt + PROMPT_SETTLED_MS : Infinity
      const interruptDue =
        this.interruptedAt !== null ? this.interruptedAt + PROMPT_SETTLED_MS : Infinity
      return Math.min(first, promptDue, interruptDue)
    }
    const since = this.checkedAt
    if (this.failures > 0) {
      return since + Math.min(SLOW_GAP_MS, RETRY_MS * 2 ** Math.min(this.failures - 1, 5))
    }
    if (this.withoutProcess > 0) return since + MIN_CHECK_GAP_MS
    if (this.interruptedAt !== null && this.interruptedAt > since) {
      return Math.max(this.interruptedAt + PROMPT_SETTLED_MS, since + MIN_CHECK_GAP_MS)
    }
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

export interface WindowsCommandState {
  shell: { readonly name: string }
  pty: { readonly pid: number } | null
  info: { busy: boolean; exitCode: number | null; commandHeld?: true }
  autoRun: boolean
  command: unknown | null
  watchWindowsBusy: boolean
  windowsCommand: WindowsCommandWatch | null
  windowsPrompt: string | null
  windowsBackground: ReadonlySet<number>
  commandCompleted: boolean
  tail: string
}

/** Whether a Windows command was submitted or is starting and has not yet been confirmed idle. */
export function isWindowsCommandPending(terminal: WindowsCommandState, enabled: boolean): boolean {
  if (!enabled || !terminal.pty || terminal.info.exitCode !== null || terminal.info.busy) {
    return false
  }
  return (
    terminal.windowsCommand !== null ||
    (terminal.autoRun && terminal.command !== null && !terminal.info.commandHeld)
  )
}

/** Records Ctrl+C against an active Windows command watch; returns true when rescheduling is needed. */
export function interruptWindowsCommand(terminal: WindowsCommandState, now: number): boolean {
  if (!terminal.windowsCommand) return false
  terminal.windowsCommand.interrupted(now)
  return true
}

/** Updates Windows command watch state right before `data` is written to the PTY. */
export function noteWindowsCommandInput(
  terminal: WindowsCommandState,
  data: string,
  now: number,
  enabled: boolean,
): { schedule: boolean; changed: boolean } {
  if (
    !enabled ||
    !terminal.pty ||
    terminal.watchWindowsBusy ||
    terminal.command !== null ||
    stripTerminalReports(data).length === 0
  ) {
    return { schedule: false, changed: false }
  }
  const { windowsCommand } = terminal
  const interrupted = data.includes(CTRL_C) && interruptWindowsCommand(terminal, now)
  // Typed into the program that runs, not at the prompt.
  if (windowsCommand && !windowsCommand.atPrompt(terminal.tail)) {
    return { schedule: interrupted, changed: false }
  }
  terminal.windowsPrompt ??= cursorLine(terminal.tail)
  if (!data.replace(PASTED, '').includes('\r')) {
    return { schedule: interrupted, changed: false }
  }
  const hadPending = isWindowsCommandPending(terminal, enabled)
  const hadCompleted = terminal.commandCompleted
  terminal.commandCompleted = false
  terminal.windowsCommand = new WindowsCommandWatch(
    terminal.shell.name,
    now,
    terminal.windowsPrompt,
    terminal.windowsBackground,
  )
  terminal.windowsPrompt = null
  return { schedule: true, changed: !hadPending || hadCompleted }
}

/** Evaluates one Windows process-table check for an active command watch. */
export function evaluateWindowsCommandCheck(
  terminal: WindowsCommandState,
  command: WindowsCommandWatch,
  at: number,
  processes: readonly WindowsProcess[] | null,
): { verdict: CommandVerdict; runs: boolean } {
  const verdict = command.check(at, terminal.tail, terminal.pty!.pid, processes)
  if (verdict === 'idle') return { verdict, runs: false }
  // Without a reading to go by, a command that has not come back to a prompt still runs; one
  // reading without a process only waits for the next.
  const runs =
    verdict === 'running' ||
    (!command.atPrompt(terminal.tail) && (!processes || !hasNativeChildren(terminal.shell.name)))
  return { verdict, runs }
}

/** Applies a confirmed Windows command completion to `terminal` and reports what changed. */
export function finishWindowsCommand(
  terminal: WindowsCommandState,
  command: WindowsCommandWatch,
  enabled: boolean,
): { wasBusy: boolean; changed: boolean } {
  const wasBusy = terminal.info.busy
  const wasPending = isWindowsCommandPending(terminal, enabled)
  const wasCompleted = terminal.commandCompleted
  terminal.windowsCommand = null
  terminal.windowsBackground = command.background
  if (!wasBusy) terminal.info.busy = false
  terminal.commandCompleted = true
  return { wasBusy, changed: wasBusy || wasPending || !wasCompleted }
}
