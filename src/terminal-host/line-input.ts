// Conservative tracker for unsubmitted input sitting on a terminal's shell line.
// Whenever it cannot be certain the prompt line is empty (e.g. after editing keys, history
// navigation, bracketed paste, or multi-line shell syntax), it stays marked dirty so an agent's
// `terminal_run` never appends its command onto what the user typed. Once Enter is pressed on an
// uncertain line at the prompt, reliable proof that the shell returned to a clean prompt—either an
// OSC 133 primary prompt mark or a foreground child process transitioning busy -> idle with no
// intervening user input—clears the dirty flag again. When a foreground program itself reads keys
// (alternate screen active or non-canonical tty mode `icanon === false`), keys typed while it runs
// count as consumed by that program and the line state restores to what it was before it started.

import { ControlWait } from '@shared/control'
import type { Platform } from '@shared/platform'
import type {
  TerminalCall,
  TerminalCallAnswer,
  TerminalCallErrorCode,
} from '@shared/terminal-agent'
import { stripTerminalReports } from '@shared/terminal-input'
import type { TtyModes } from './password'
import { hasRunningChildProcess, type WindowsProcess } from './windows-busy'

const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'
const MAX_TRACKED_LINE = 4096

// Any character, trailing operator, or compound keyword that could leave a POSIX shell, fish,
// PowerShell, or cmd.exe waiting on a continuation prompt (PS2) after Enter.
const MAY_CONTINUE_CHAR = /['"`\\()[\]{}<>]/
const TRAILING_CONTINUATION = /(?:[|&^;]|&&|\|\|)\s*$/
const COMPOUND_KEYWORD =
  /(?:^|[\s;|&])(?:if|then|elif|else|for|while|until|case|select|do|function|begin|switch|try|catch|finally)(?:$|[\s;|&])/

/** Whether pressing Enter after `line` could leave a shell in multi-line continuation mode. */
export function mayContinueAcrossLines(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed.length === 0) return false
  return (
    MAY_CONTINUE_CHAR.test(trimmed) ||
    TRAILING_CONTINUATION.test(trimmed) ||
    COMPOUND_KEYWORD.test(trimmed)
  )
}

/**
 * The terminal's foreground process as a title, or null when it cannot be read. Linux reports
 * argv[0], which may be a path or "-bash"; macOS reports the short process name.
 */
export function foregroundName(pty: { readonly process: string } | null): string | null {
  let raw: unknown
  try {
    raw = pty?.process
  } catch {
    return null
  }
  if (typeof raw !== 'string') return null
  return (raw.split(/[\\/]/).pop() ?? '').replace(/^-/, '')
}

export interface RecordInputOptions {
  /** True while the terminal holds the alternate screen buffer (e.g. vim, less, htop). */
  alternateScreen?: boolean
  /** True while the terminal waits for a password response. */
  isPasswordPrompt?: boolean
  /** True while a foreground child process is running. */
  busy?: boolean
}

type RecoveryState = 'none' | 'awaiting' | 'running'
type BusyInputState = 'none' | 'consumed' | 'pending' | 'typeahead'
type BusyRawMode = 'unknown' | 'raw' | 'canonical'

/** Tracks whether unsubmitted text may currently sit on a terminal's input line. */
export class UnsubmittedInputTracker {
  private unsubmitted = false
  private inBracketedPaste = false
  private pasteCarry = ''
  /** Simple printable text typed since the last clean prompt, or null when line state is uncertain. */
  private line: string | null = ''
  private recovery: RecoveryState = 'none'
  private busyActive = false
  private busyProgram: string | null = null
  private busyProgramSeq = 0
  private busyRawMode: BusyRawMode = 'unknown'
  private busyProbeInFlight = false
  private busyInputState: BusyInputState = 'none'
  private preBusyDirty = false

  get hasUnsubmitted(): boolean {
    return this.unsubmitted || this.inBracketedPaste
  }

  /** Monotonic token for the active foreground program; changes on program switch or exit. */
  get currentProbeKey(): number {
    return this.busyProgramSeq
  }

  /** Whether a non-alternate-screen busy program has input waiting for a one-time `icanon` check. */
  get needsTtyModeProbe(): boolean {
    return (
      this.busyActive &&
      this.busyInputState === 'pending' &&
      this.busyRawMode === 'unknown' &&
      !this.busyProbeInFlight
    )
  }

  reset(): void {
    this.unsubmitted = false
    this.inBracketedPaste = false
    this.pasteCarry = ''
    this.line = ''
    this.recovery = 'none'
    this.busyActive = false
    this.busyProgram = null
    this.busyProgramSeq += 1
    this.busyRawMode = 'unknown'
    this.busyProbeInFlight = false
    this.busyInputState = 'none'
    this.preBusyDirty = false
  }

  /** Marks the line as holding unsubmitted text whose exact contents are uncertain. */
  markDirty(): void {
    this.unsubmitted = true
    this.line = null
    this.recovery = 'none'
  }

  /** Called when a primary OSC 133 prompt mark (A or B) arrives from the shell. */
  notePrompt(): void {
    if (this.inBracketedPaste || this.recovery === 'none') return
    this.unsubmitted = false
    this.line = ''
    this.recovery = 'none'
  }

  /** Called when a foreground child process starts running (or switches to another program). */
  noteBusy(program: string | null = null): void {
    if (!this.busyActive) {
      this.busyActive = true
      if (this.recovery === 'awaiting') this.recovery = 'running'
      this.preBusyDirty = this.unsubmitted && this.recovery !== 'running'
      this.busyProgram = program
      this.busyProgramSeq += 1
      this.busyRawMode = 'unknown'
      this.busyProbeInFlight = false
      this.busyInputState = 'none'
      return
    }
    if (program !== this.busyProgram) {
      this.busyProgram = program
      this.busyProgramSeq += 1
      this.busyRawMode = 'unknown'
      this.busyProbeInFlight = false
    }
  }

  /** Called when the running foreground child process finishes and the shell is idle again. */
  noteIdle(): void {
    if (this.inBracketedPaste) {
      this.clearBusyState()
      return
    }
    if (this.busyActive) {
      const inputState = this.busyInputState
      const preDirty = this.preBusyDirty
      this.clearBusyState()
      if (inputState === 'consumed') {
        this.unsubmitted = preDirty
        this.line = preDirty ? null : ''
        this.recovery = 'none'
      } else if (inputState === 'none' && this.recovery === 'running') {
        this.unsubmitted = false
        this.line = ''
        this.recovery = 'none'
      }
      return
    }
    if (this.recovery === 'running') {
      this.unsubmitted = false
      this.line = ''
      this.recovery = 'none'
    }
  }

  /** Claims the single `ttyModes` probe for the current foreground program, or null if unnecessary. */
  beginTtyModeProbe(): number | null {
    if (!this.busyActive || this.busyRawMode !== 'unknown' || this.busyProbeInFlight) return null
    this.busyProbeInFlight = true
    return this.busyProgramSeq
  }

  /** Applies the `icanon` probe result only if it still matches the active foreground program. */
  finishTtyModeProbe(probeKey: number, rawInput: boolean): void {
    if (!this.busyActive || this.busyProgramSeq !== probeKey) return
    this.busyProbeInFlight = false
    this.recordTtyMode(probeKey, rawInput)
  }

  /** Records a verified `icanon` reading (e.g. from `checkPassword`) for the active foreground program. */
  recordTtyMode(probeKey: number, rawInput: boolean): void {
    if (!this.busyActive || this.busyProgramSeq !== probeKey) return
    this.busyRawMode = rawInput ? 'raw' : 'canonical'
    if (this.busyInputState === 'pending') {
      this.busyInputState = rawInput ? 'consumed' : 'typeahead'
    }
  }

  /** Updates line state for bytes written to the pty; pure xterm protocol replies are ignored. */
  recordInput(raw: string, options: RecordInputOptions = {}): void {
    if (raw.length === 0) return
    const data = this.inBracketedPaste ? raw : stripTerminalReports(raw)
    if (data.length === 0) return
    const text = this.pasteCarry + data
    this.pasteCarry = ''

    const alt = options.alternateScreen === true
    const inBusyProgram = this.busyActive && options.busy === true
    let i = 0
    let prevWasBareEsc = false
    while (i < text.length) {
      if (text.startsWith(PASTE_START, i)) {
        this.inBracketedPaste = true
        this.unsubmitted = true
        this.line = null
        this.recovery = 'none'
        if (inBusyProgram) this.noteBusyKey(alt)
        prevWasBareEsc = false
        i += PASTE_START.length
        continue
      }
      if (text.startsWith(PASTE_END, i)) {
        this.inBracketedPaste = false
        this.unsubmitted = true
        this.line = null
        this.recovery = 'none'
        if (inBusyProgram) this.noteBusyKey(alt)
        prevWasBareEsc = false
        i += PASTE_END.length
        continue
      }
      if (text.charCodeAt(i) === 0x1b && text.length - i < PASTE_START.length) {
        const tail = text.slice(i)
        if (PASTE_START.startsWith(tail) || PASTE_END.startsWith(tail)) {
          // Could be a bare Escape key or a split bracketed-paste marker: stay dirty now while
          // preserving the prefix so the next chunk can still match the complete marker.
          this.unsubmitted = true
          this.line = null
          this.recovery = 'none'
          if (inBusyProgram) this.noteBusyKey(alt)
          this.pasteCarry = tail
          break
        }
      }
      if (this.inBracketedPaste) {
        this.unsubmitted = true
        this.line = null
        this.recovery = 'none'
        if (inBusyProgram) this.noteBusyKey(alt)
        prevWasBareEsc = false
        i += 1
        continue
      }

      const ch = text[i]!
      const code = text.charCodeAt(i)
      if (ch === '\x03') {
        if (!alt) {
          this.unsubmitted = false
          this.line = ''
          if (inBusyProgram) {
            this.preBusyDirty = false
            this.busyInputState = 'none'
          }
        } else {
          this.unsubmitted = true
          this.line = null
          if (inBusyProgram) this.noteBusyKey(true)
        }
        this.recovery = 'none'
        prevWasBareEsc = false
        i += 1
      } else if (ch === '\r' || ch === '\n') {
        if (options.isPasswordPrompt) {
          this.unsubmitted = false
          this.line = ''
          this.recovery = 'none'
          if (inBusyProgram) this.busyInputState = 'none'
        } else if (inBusyProgram) {
          this.unsubmitted = true
          this.line = null
          this.recovery = 'none'
          this.noteBusyKey(alt)
        } else if (!this.unsubmitted) {
          this.line = ''
          this.recovery = 'none'
        } else if (this.line !== null && !mayContinueAcrossLines(this.line)) {
          this.unsubmitted = false
          this.line = ''
          this.recovery = 'none'
        } else {
          this.unsubmitted = true
          this.line = null
          // Alt+Enter (`ESC CR`) inserts a newline without submitting; Enter typed while a
          // foreground process is already busy is handled in the `inBusyProgram` branch above.
          this.recovery = !prevWasBareEsc && !alt && !options.busy ? 'awaiting' : 'none'
        }
        prevWasBareEsc = false
        i += 1
      } else if (code === 0x1b) {
        this.unsubmitted = true
        this.line = null
        this.recovery = 'none'
        if (inBusyProgram) this.noteBusyKey(alt)
        const next = advanceEscapeSequence(text, i)
        prevWasBareEsc = next === i + 1
        i = next
      } else if (code < 0x20 || code === 0x7f) {
        this.unsubmitted = true
        this.line = null
        this.recovery = 'none'
        if (inBusyProgram) this.noteBusyKey(alt)
        prevWasBareEsc = false
        i += 1
      } else {
        this.unsubmitted = true
        this.recovery = 'none'
        if (inBusyProgram) this.noteBusyKey(alt)
        prevWasBareEsc = false
        if (this.line !== null) {
          if (this.line.length < MAX_TRACKED_LINE) this.line += ch
          else this.line = null
        }
        i += 1
      }
    }
  }

  private noteBusyKey(alternateScreen: boolean): void {
    if (!this.busyActive || this.busyInputState === 'typeahead') return
    if (alternateScreen || this.busyRawMode === 'raw') {
      if (this.busyInputState === 'none') this.busyInputState = 'consumed'
    } else if (this.busyRawMode === 'canonical') {
      this.busyInputState = 'typeahead'
    } else {
      this.busyInputState = 'pending'
    }
  }

  private clearBusyState(): void {
    this.busyActive = false
    this.busyProgram = null
    this.busyProgramSeq += 1
    this.busyRawMode = 'unknown'
    this.busyProbeInFlight = false
    this.busyInputState = 'none'
    this.preBusyDirty = false
  }
}

function advanceEscapeSequence(text: string, start: number): number {
  const next = text.charCodeAt(start + 1)
  if (next === 0x5b) {
    // CSI sequence: ESC [ <params/intermediates 0x20..0x3f>* <final 0x40..0x7e>
    let j = start + 2
    while (j < text.length) {
      const c = text.charCodeAt(j)
      if (c >= 0x40 && c <= 0x7e) return j + 1
      if (c < 0x20 || c > 0x3f) return start + 1
      j += 1
    }
    return j
  }
  if (next === 0x4f && start + 2 < text.length) {
    const fin = text.charCodeAt(start + 2)
    if (fin >= 0x40 && fin <= 0x7e) return start + 3
  }
  return start + 1
}

export interface TtyModeProbeState {
  key: number
  promise: Promise<void>
}

export interface LineInputHost {
  info: { busy: boolean; exitCode: number | null }
  program: string | null
  shell: { name: string }
  shellProcess: string | null
  lineInput: UnsubmittedInputTracker
  ttyModeProbe: TtyModeProbeState | null
  scanner: {
    readonly alternateScreen: boolean
    readonly promptSeq: number
    scan(chunk: string): void
  }
}

export function scanTerminalOutput(terminal: LineInputHost, data: string): void {
  const prevPrompt = terminal.scanner.promptSeq
  terminal.scanner.scan(data)
  if (terminal.scanner.promptSeq !== prevPrompt && !terminal.scanner.alternateScreen) {
    terminal.lineInput.notePrompt()
  }
}

export function recordTerminalInput(
  terminal: LineInputHost,
  data: string,
  isPasswordPrompt = false,
): void {
  terminal.lineInput.recordInput(data, {
    alternateScreen: terminal.scanner.alternateScreen,
    isPasswordPrompt,
    busy: terminal.info.busy,
  })
}

export interface BusyTtyProbeEnv<P extends { readonly process: string }> {
  platform: Platform
  ttyModes?: (pty: P) => Promise<TtyModes | null>
}

export function recordUserTerminalInput<P extends { readonly process: string }>(
  terminal: LineInputHost & { pty: P | null },
  data: string,
  isPasswordPrompt: boolean,
  env: BusyTtyProbeEnv<P>,
): void {
  recordTerminalInput(terminal, data, isPasswordPrompt)
  if (!isPasswordPrompt && terminal.lineInput.needsTtyModeProbe) {
    void probeBusyTtyMode(terminal, env)
  }
}

export function recordAgentTerminalInput(
  terminal: LineInputHost,
  text: string,
  enter: boolean,
): void {
  recordTerminalInput(terminal, enter ? `${text}\r` : text)
}

export function setTerminalBusy(terminal: LineInputHost, busy: boolean): void {
  terminal.info.busy = busy
  if (busy) terminal.lineInput.noteBusy(terminal.program)
  else terminal.lineInput.noteIdle()
}

function isSameNonShellForeground<P extends { readonly process: string }>(
  terminal: Pick<LineInputHost, 'shell' | 'shellProcess'>,
  pty: P,
  program: string,
): boolean {
  const fg = foregroundName(pty)
  return Boolean(fg && fg === program && fg !== terminal.shell.name && fg !== terminal.shellProcess)
}

/**
 * Reuses a `ttyModes` reading already taken by `checkPassword` so programs like `less -X`
 * (which emit a prompt line and go quiet before the user presses a single `q`) do not need a
 * second `stty` call and stay known as non-canonical even when `q` exits immediately.
 */
export function recordCheckedTtyMode<P extends { readonly process: string }>(
  terminal: LineInputHost & { pty: P | null },
  pty: P,
  program: string | null,
  probeKey: number,
  modes: TtyModes | null,
): void {
  if (!modes || !program || terminal.pty !== pty || terminal.info.exitCode !== null) return
  if (!isSameNonShellForeground(terminal, pty, program)) return
  terminal.lineInput.recordTtyMode(probeKey, !modes.icanon)
}

/**
 * Probes `ttyModes` once for the active foreground program to distinguish raw/non-canonical
 * interactive programs (e.g. `less -X`, interactive pickers) from canonical programs (`sleep`),
 * verifying before and after the read that the foreground is still the same non-shell process.
 */
export function probeBusyTtyMode<P extends { readonly process: string }>(
  terminal: LineInputHost & { pty: P | null },
  env: BusyTtyProbeEnv<P>,
): Promise<void> {
  const { pty, program } = terminal
  if (
    env.platform === 'win32' ||
    !pty ||
    !terminal.info.busy ||
    !program ||
    terminal.scanner.alternateScreen
  ) {
    return Promise.resolve()
  }
  if (terminal.ttyModeProbe?.key === terminal.lineInput.currentProbeKey) {
    return terminal.ttyModeProbe.promise
  }
  const probeKey = terminal.lineInput.beginTtyModeProbe()
  if (probeKey === null) return Promise.resolve()
  if (!env.ttyModes || !isSameNonShellForeground(terminal, pty, program)) {
    terminal.lineInput.finishTtyModeProbe(probeKey, false)
    return Promise.resolve()
  }
  const readModes = env.ttyModes
  const promise = (async () => {
    const modes = await readModes(pty).catch(() => null)
    if (
      terminal.pty !== pty ||
      terminal.info.exitCode !== null ||
      !isSameNonShellForeground(terminal, pty, program)
    ) {
      return
    }
    terminal.lineInput.finishTtyModeProbe(probeKey, modes !== null && !modes.icanon)
  })().finally(() => {
    if (terminal.ttyModeProbe?.promise === promise) terminal.ttyModeProbe = null
  })
  terminal.ttyModeProbe = { key: probeKey, promise }
  return promise
}

/** Refreshes POSIX foreground state and resolves any needed `icanon` probe before agent input. */
export async function prepareAgentBusyInput<P extends { readonly process: string }>(
  terminal: LineInputHost & { pty: P | null },
  refresh: () => void,
  env: BusyTtyProbeEnv<P>,
): Promise<void> {
  if (env.platform !== 'win32') refresh()
  if (terminal.info.busy && !terminal.scanner.alternateScreen) {
    await probeBusyTtyMode(terminal, env)
    if (env.platform !== 'win32' && terminal.pty && terminal.info.exitCode === null) refresh()
  }
}

export interface AgentInputTarget<P extends { readonly process: string }> extends LineInputHost {
  pty: P | null
  generation: number
  info: LineInputHost['info'] & {
    owner: unknown
    waiting: 'password' | null
  }
}

export type VerifiedAgentInput<P> =
  | { kind: 'ok'; pty: P }
  | { kind: 'gone' }
  | { kind: 'restarted' }
  | { kind: 'exited' }
  | { kind: 'held'; waiting?: 'password' }
  | { kind: 'stopped' }
  | { kind: 'password' }

/**
 * Runs `prepareAgentBusyInput` and synchronously re-verifies terminal identity, pty instance,
 * generation, exit state, control, ownership, and password wait before writing so a restart,
 * revocation, turn end, or user takeover during the tty mode probe cannot write to the wrong shell.
 */
export async function prepareAndVerifyAgentInput<
  P extends { readonly process: string },
  TTarget extends AgentInputTarget<P>,
>(
  terminal: TTarget,
  options: {
    passwords?: boolean
    refresh: () => void
    isLive: () => boolean
    owned: () => TTarget
    controlKind: () => 'idle' | 'agent' | 'you' | 'asks'
  },
  env: BusyTtyProbeEnv<P>,
): Promise<VerifiedAgentInput<P>> {
  const pty = terminal.pty
  if (!pty || terminal.info.exitCode !== null) return { kind: 'exited' }
  const generation = terminal.generation
  await prepareAgentBusyInput(terminal, options.refresh, env)
  if (!options.isLive()) return { kind: 'gone' }
  if (terminal.pty !== pty || terminal.generation !== generation) {
    return terminal.pty ? { kind: 'restarted' } : { kind: 'exited' }
  }
  if (terminal.info.exitCode !== null) return { kind: 'exited' }
  const control = options.controlKind()
  if (control === 'you' || control === 'asks') {
    return {
      kind: 'held',
      ...(terminal.info.waiting === 'password' ? { waiting: 'password' as const } : {}),
    }
  }
  if (control !== 'agent') return { kind: 'stopped' }
  if (options.owned() !== terminal) return { kind: 'gone' }
  if (!options.passwords && terminal.info.waiting === 'password') return { kind: 'password' }
  return { kind: 'ok', pty }
}

export function unsubmittedInputMessage(terminalId: string): string {
  return `Terminal ${terminalId} has unsubmitted input on its command line. Leave the user's input intact and omit terminalId to open a new terminal, or wait until the user submits or clears it.`
}

export interface ExistingRunTarget {
  staleCwd?: boolean
  info: {
    owner: unknown
    exitCode: number | null
    title: string
    busy: boolean
    waiting: 'password' | null
  }
  pty: { readonly pid: number } | null
  generation: number
  command: unknown
  lineInput: UnsubmittedInputTracker
  windowsBackground: ReadonlySet<number>
}

export interface ExistingRunCheckEnv {
  platform: Platform
  windowsProcesses?: () =>
    Promise<readonly WindowsProcess[] | null> | readonly WindowsProcess[] | null
}

/** Returns why an explicit `terminalId` cannot accept a new `terminal_run` command, or null. */
export function existingTerminalRunProblem(
  terminalId: string,
  target: ExistingRunTarget,
  readOnly: boolean | undefined,
  busy: boolean,
): { code: 'not_allowed' | 'failed'; message: string } | null {
  if (readOnly && target.info.owner === null) {
    return {
      code: 'not_allowed',
      message: "The session plans, so it may only read the user's terminal, not run commands in it",
    }
  }
  if (target.staleCwd) return { code: 'failed', message: 'Project moved. Omit terminalId.' }
  if (!target.pty || target.info.exitCode !== null) {
    return {
      code: 'failed',
      message: `Terminal ${terminalId} has exited. Close it with terminal_stop (close: true) or omit terminalId to open a new terminal.`,
    }
  }
  if (target.command !== null) {
    return {
      code: 'failed',
      message: `Terminal ${terminalId} is still starting its previous command. Wait for it or omit terminalId to open another terminal.`,
    }
  }
  if (busy || target.info.waiting !== null) {
    return {
      code: 'failed',
      message: `Terminal ${terminalId} is still running "${target.info.title}". Stop it first, pass another terminalId, or omit terminalId to open a new terminal.`,
    }
  }
  if (target.lineInput.hasUnsubmitted) {
    return { code: 'failed', message: unsubmittedInputMessage(terminalId) }
  }
  return null
}

/** Samples the Windows process table when needed to judge whether `target` is busy. */
export async function sampleExistingRunProcesses(
  target: ExistingRunTarget,
  env: ExistingRunCheckEnv,
): Promise<readonly WindowsProcess[] | null | undefined> {
  if (
    env.platform !== 'win32' ||
    !env.windowsProcesses ||
    !target.pty ||
    target.info.exitCode !== null ||
    target.command !== null
  ) {
    return undefined
  }
  return await Promise.resolve(env.windowsProcesses()).catch(() => null)
}

/**
 * Synchronously checks whether `target` can accept a `terminal_run` command using an already
 * sampled Windows process snapshot (if any), so no await happens between the check and writing.
 */
export function recheckExistingTerminalRun(
  terminalId: string,
  target: ExistingRunTarget,
  readOnly: boolean | undefined,
  platform: Platform,
  refreshInfo: () => void,
  windowsProcesses?: readonly WindowsProcess[] | null,
): { code: 'not_allowed' | 'failed'; message: string } | null {
  let busy = false
  if (target.pty && target.info.exitCode === null && target.command === null) {
    if (platform !== 'win32') {
      refreshInfo()
      busy = target.info.busy
    } else if (windowsProcesses) {
      busy = hasRunningChildProcess(target.pty.pid, windowsProcesses, target.windowsBackground)
      if (!busy && target.info.busy) target.lineInput.noteIdle()
    } else {
      busy = target.info.busy
    }
  }
  return existingTerminalRunProblem(terminalId, target, readOnly, busy)
}

export type VerifiedErrorKind = 'gone' | 'restarted' | 'exited' | 'problem'

export type VerifiedExistingRun<TResult> =
  | { kind: 'ok'; result: TResult }
  | { kind: 'held'; waiting?: 'password'; processes?: readonly WindowsProcess[] | null }
  | { kind: 'stopped'; processes?: readonly WindowsProcess[] | null }
  | { kind: 'restarted'; processes?: readonly WindowsProcess[] | null }
  | { kind: 'exited'; processes?: readonly WindowsProcess[] | null }
  | { kind: 'gone'; processes?: readonly WindowsProcess[] | null }
  | {
      kind: 'problem'
      problem: { code: 'not_allowed' | 'failed'; message: string }
      processes?: readonly WindowsProcess[] | null
    }

/**
 * Re-checks terminal eligibility after control is acquired and runs `run` synchronously with no
 * await between the final check and writing to the pty. Captures `pty` and `generation` before
 * any async Windows process sampling so a restart, exit, ownership revocation, turn end, or user
 * takeover during sampling cannot write into the wrong shell.
 */
export async function verifyAndRunExisting<TTarget extends ExistingRunTarget, TResult>(
  terminalId: string,
  getTarget: () => TTarget | null,
  readOnly: boolean | undefined,
  env: ExistingRunCheckEnv & {
    refreshInfo: (target: TTarget) => void
    isLive: (target: TTarget) => boolean
    controlKind: () => 'idle' | 'agent' | 'you' | 'asks'
  },
  run: (target: TTarget) => TResult,
): Promise<VerifiedExistingRun<TResult>> {
  const initial = getTarget()
  if (!initial) return { kind: 'gone' }
  const pty = initial.pty
  if (!pty || initial.info.exitCode !== null) {
    const problem = existingTerminalRunProblem(terminalId, initial, readOnly, false)
    return problem ? { kind: 'problem', problem } : { kind: 'exited' }
  }
  const generation = initial.generation
  const processes =
    env.platform === 'win32' ? await sampleExistingRunProcesses(initial, env) : undefined
  if (!env.isLive(initial)) return { kind: 'gone', processes }
  if (initial.pty !== pty || initial.generation !== generation) {
    return { kind: initial.pty ? 'restarted' : 'exited', processes }
  }
  if (initial.info.exitCode !== null) return { kind: 'exited', processes }
  const control = env.controlKind()
  if (control === 'you' || control === 'asks') {
    return {
      kind: 'held',
      ...(initial.info.waiting === 'password' ? { waiting: 'password' as const } : {}),
      processes,
    }
  }
  if (control !== 'agent') return { kind: 'stopped', processes }
  const target = getTarget()
  if (target !== initial) return { kind: 'gone', processes }
  const problem = recheckExistingTerminalRun(
    terminalId,
    target,
    readOnly,
    env.platform,
    () => env.refreshInfo(target),
    processes,
  )
  if (problem) return { kind: 'problem', problem, processes }
  if (target.pty !== pty || target.generation !== generation || target.info.exitCode !== null) {
    return { kind: target.pty ? 'restarted' : 'exited', processes }
  }
  return { kind: 'ok', result: run(target) }
}

/** Pre-checks, waits for terminal control, re-verifies idleness, and runs in an explicit terminal. */
export async function runAgentInExisting<TTarget extends ExistingRunTarget>(
  call: Extract<TerminalCall, { kind: 'run' }>,
  terminalId: string,
  env: ExistingRunCheckEnv & {
    owned: () => TTarget
    isLive: (target: TTarget) => boolean
    refreshInfo: (target: TTarget) => void
    controlKind: () => 'idle' | 'agent' | 'you' | 'asks'
    fail: (kind: VerifiedErrorKind, message?: string) => Error
    failure: (code: TerminalCallErrorCode, message: string) => TerminalCallAnswer
    agentAct: (
      act: () => Promise<Extract<TerminalCallAnswer, { result: unknown }>['result']>,
    ) => Promise<TerminalCallAnswer>
    execute: (target: TTarget) => Extract<TerminalCallAnswer, { result: unknown }>['result']
  },
): Promise<TerminalCallAnswer> {
  const target = env.owned()
  const pre = await sampleExistingRunProcesses(target, env)
  const problem = recheckExistingTerminalRun(
    terminalId,
    target,
    call.readOnly,
    env.platform,
    () => env.refreshInfo(target),
    pre,
  )
  if (problem) return env.failure(problem.code, problem.message)
  return await env.agentAct(async () => {
    const outcome = await verifyAndRunExisting(
      terminalId,
      env.owned,
      call.readOnly,
      env,
      env.execute,
    )
    if (outcome.kind === 'ok') return outcome.result
    if (outcome.kind === 'held') {
      return { kind: 'held', ...(outcome.waiting ? { waiting: outcome.waiting } : {}) }
    }
    if (outcome.kind === 'stopped') throw new ControlWait('stopped')
    throw env.fail(outcome.kind, outcome.kind === 'problem' ? outcome.problem.message : undefined)
  })
}

/** Acquires turn control for a reuse candidate, re-verifies it is still idle, and runs `execute`. */
export async function runReusedTerminal<TTarget extends ExistingRunTarget>(
  terminalId: string,
  env: ExistingRunCheckEnv & {
    begin: () => Promise<() => void>
    getTarget: () => TTarget | null
    refreshInfo: (target: TTarget) => void
    controlKind: () => 'idle' | 'agent' | 'you' | 'asks'
    failure: (code: TerminalCallErrorCode, message: string) => TerminalCallAnswer
    execute: (target: TTarget) => Extract<TerminalCallAnswer, { result: unknown }>['result']
  },
): Promise<{ answer: TerminalCallAnswer | null; processes?: readonly WindowsProcess[] | null }> {
  let end: () => void
  try {
    end = await env.begin()
  } catch (error) {
    if (!(error instanceof ControlWait)) throw error
    return {
      answer:
        error.reason === 'stopped'
          ? env.failure('stopped', 'The turn ended before the user handed the terminal back')
          : null,
    }
  }
  try {
    const outcome = await verifyAndRunExisting(
      terminalId,
      env.getTarget,
      undefined,
      {
        ...env,
        isLive: (live) => env.getTarget() === live,
      },
      env.execute,
    )
    if (outcome.kind === 'ok') return { answer: { result: outcome.result } }
    if (outcome.kind === 'stopped') {
      return {
        answer: env.failure('stopped', 'The turn ended before the user handed the terminal back'),
      }
    }
    return { answer: null, processes: outcome.processes }
  } finally {
    end()
  }
}
