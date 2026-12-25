// Conservative tracker for unsubmitted input sitting on a terminal's shell line.
// Whenever it cannot be certain the prompt line is empty (e.g. after editing keys, history
// navigation, bracketed paste, or multi-line shell syntax), it stays marked dirty so an agent's
// `terminal_run` never appends its command onto what the user typed. Once Enter is pressed on an
// uncertain line at the prompt, reliable proof that the shell returned to a clean prompt—either an
// OSC 133 primary prompt mark or a foreground child process transitioning busy -> idle with no
// intervening user input—clears the dirty flag again.

import { stripTerminalReports } from '@shared/terminal-input'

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

export interface RecordInputOptions {
  /** True while the terminal holds the alternate screen buffer (e.g. vim, less, htop). */
  alternateScreen?: boolean
  /** True while the terminal waits for a password response. */
  isPasswordPrompt?: boolean
  /** True while a foreground child process is running (typeahead must not clear on exit). */
  busy?: boolean
}

/**
 * Post-Enter recovery state while `unsubmitted` is still conservatively true:
 * - `none`: no clean prompt-level Enter has been pressed since the latest input.
 * - `awaiting`: Enter was pressed at an idle prompt on an uncertain line; waiting for either a
 *   primary OSC 133 prompt mark or a child process starting (`busy`).
 * - `running`: a child process started after that Enter with no user input since; returning to
 *   idle proves the submitted command finished and the prompt is empty again.
 */
type RecoveryState = 'none' | 'awaiting' | 'running'

/** Tracks whether unsubmitted text may currently sit on a terminal's input line. */
export class UnsubmittedInputTracker {
  private unsubmitted = false
  private inBracketedPaste = false
  private pasteCarry = ''
  /** Simple printable text typed since the last clean prompt, or null when line state is uncertain. */
  private line: string | null = ''
  private recovery: RecoveryState = 'none'

  get hasUnsubmitted(): boolean {
    return this.unsubmitted || this.inBracketedPaste
  }

  reset(): void {
    this.unsubmitted = false
    this.inBracketedPaste = false
    this.pasteCarry = ''
    this.line = ''
    this.recovery = 'none'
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

  /** Called when a foreground child process starts running in this terminal. */
  noteBusy(): void {
    if (this.recovery === 'awaiting') this.recovery = 'running'
  }

  /** Called when the running foreground child process finishes and the shell is idle again. */
  noteIdle(): void {
    if (this.inBracketedPaste || this.recovery !== 'running') return
    this.unsubmitted = false
    this.line = ''
    this.recovery = 'none'
  }

  /** Updates line state for bytes written to the pty; pure xterm protocol replies are ignored. */
  recordInput(raw: string, options: RecordInputOptions = {}): void {
    if (raw.length === 0) return
    const data = this.inBracketedPaste ? raw : stripTerminalReports(raw)
    if (data.length === 0) return
    const text = this.pasteCarry + data
    this.pasteCarry = ''

    let i = 0
    let prevWasBareEsc = false
    while (i < text.length) {
      if (text.startsWith(PASTE_START, i)) {
        this.inBracketedPaste = true
        this.unsubmitted = true
        this.line = null
        this.recovery = 'none'
        prevWasBareEsc = false
        i += PASTE_START.length
        continue
      }
      if (text.startsWith(PASTE_END, i)) {
        this.inBracketedPaste = false
        this.unsubmitted = true
        this.line = null
        this.recovery = 'none'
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
          this.pasteCarry = tail
          break
        }
      }
      if (this.inBracketedPaste) {
        this.unsubmitted = true
        this.line = null
        this.recovery = 'none'
        prevWasBareEsc = false
        i += 1
        continue
      }

      const ch = text[i]!
      const code = text.charCodeAt(i)
      if (ch === '\x03') {
        if (!options.alternateScreen) {
          this.unsubmitted = false
          this.line = ''
        } else {
          this.unsubmitted = true
          this.line = null
        }
        this.recovery = 'none'
        prevWasBareEsc = false
        i += 1
      } else if (ch === '\r' || ch === '\n') {
        if (options.isPasswordPrompt) {
          this.unsubmitted = false
          this.line = ''
          this.recovery = 'none'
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
          // foreground process is already busy is typeahead whose completion cannot be proven
          // by the current command's exit or prompt.
          this.recovery =
            !prevWasBareEsc && !options.alternateScreen && !options.busy ? 'awaiting' : 'none'
        }
        prevWasBareEsc = false
        i += 1
      } else if (code === 0x1b) {
        this.unsubmitted = true
        this.line = null
        this.recovery = 'none'
        const next = advanceEscapeSequence(text, i)
        prevWasBareEsc = next === i + 1
        i = next
      } else if (code < 0x20 || code === 0x7f) {
        this.unsubmitted = true
        this.line = null
        this.recovery = 'none'
        prevWasBareEsc = false
        i += 1
      } else {
        this.unsubmitted = true
        this.recovery = 'none'
        prevWasBareEsc = false
        if (this.line !== null) {
          if (this.line.length < MAX_TRACKED_LINE) this.line += ch
          else this.line = null
        }
        i += 1
      }
    }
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

export interface LineInputHost {
  info: { busy: boolean }
  lineInput: UnsubmittedInputTracker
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

export function recordAgentTerminalInput(
  terminal: LineInputHost,
  text: string,
  enter: boolean,
): void {
  if (enter) recordTerminalInput(terminal, `${text}\r`)
  else if (text.length > 0) terminal.lineInput.markDirty()
}

export function setTerminalBusy(terminal: LineInputHost, busy: boolean): void {
  terminal.info.busy = busy
  if (busy) terminal.lineInput.noteBusy()
  else terminal.lineInput.noteIdle()
}

export function unsubmittedInputMessage(terminalId: string): string {
  return `Terminal ${terminalId} has unsubmitted input on its command line. Leave the user's input intact and omit terminalId to open a new terminal, or wait until the user submits or clears it.`
}

export interface ExistingRunTarget {
  info: { owner: unknown; exitCode: number | null; title: string }
  pty: unknown
  command: unknown
  lineInput: UnsubmittedInputTracker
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
  if (busy) {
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
