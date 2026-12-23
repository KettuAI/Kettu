// Whether a shell waits for a command, so one Kettu types is never the answer to a question its
// startup files ask. A line editor (zsh, bash, fish) turns bracketed paste on at each prompt, and
// the terminal's echo and canonical input off; a question read by a startup file keeps one of the
// two on. Windows has no such modes, so there the line the cursor waits on is all there is.

import { plainTail } from '@shared/terminal-text'
import type { TtyModes } from './password'
import { cursorLine } from './windows-command'

/** How long a shell may take before a prompt that is not recognized is taken for one. */
export const READY_LIMIT_MS = 3000
/** The same where the cursor is on an empty line, as while a profile still loads. */
export const EMPTY_LINE_LIMIT_MS = 15_000

const CHOICE = /[[(（]\s*(?:y|yes|是)\s*[/|,]\s*(?:n|no|否)\b[^\])）]*[\])）]?/i
const QUESTION = /[?？:：]\s*$/
// Not a percentage, which progress ends with.
const PROMPT = /(?:[$#>❯➜λ»›]|(?<!\d)%)\s*$/
// Shells that may read their commands without a line editor, in the modes a question has.
const PLAIN_SHELLS = /^(?:sh|dash|ash|ksh|mksh|busybox)$/

/** The line the cursor waits on, else the last one with anything on it. */
export function lastLine(tail: string): string {
  return cursorLine(tail) || plainTail(tail, 1)
}

export function looksLikePrompt(line: string): boolean {
  return PROMPT.test(line) && !CHOICE.test(line)
}

export function asksQuestion(line: string): boolean {
  return CHOICE.test(line) || QUESTION.test(line)
}

export interface ShellState {
  shell: string
  /** Bracketed paste is on. */
  paste: boolean
  /** The terminal's modes; null where they cannot be read, as on Windows. */
  modes: TtyModes | null
  /** Another program than the shell is in the foreground. */
  busy: boolean
  tail: string
  /** The last line when the command was held back; null while it never was. */
  heldLine: string | null
  /** How long the shell has had to come to its prompt. */
  elapsedMs: number
}

/**
 * `prompt`: it surely waits for a command. `likely`: nothing says it does not. `no`: it still
 * starts, or asks something.
 */
export function shellReadiness(state: ShellState): 'prompt' | 'likely' | 'no' {
  if (state.paste) return 'prompt'
  const { modes, tail, elapsedMs } = state
  const cursor = cursorLine(tail)
  const line = lastLine(tail)
  if (modes) {
    if (!modes.echo && !modes.icanon) {
      if (CHOICE.test(line)) return 'no'
      return !state.busy || looksLikePrompt(line) ? 'prompt' : 'no'
    }
    const plain = PLAIN_SHELLS.test(state.shell) && modes.echo && modes.icanon
    return plain && !state.busy && looksLikePrompt(cursor) ? 'prompt' : 'no'
  }
  if (asksQuestion(line)) return 'no'
  if (looksLikePrompt(line)) return 'likely'
  // The user may still be typing their answer behind the question.
  if (state.heldLine && line.startsWith(state.heldLine)) return 'no'
  return elapsedMs >= (cursor ? READY_LIMIT_MS : EMPTY_LINE_LIMIT_MS) ? 'likely' : 'no'
}

/**
 * Turns off the update question of the frameworks that ask one as the shell starts (Oh My Zsh and
 * Oh My Bash), for a terminal opened to run a command. A setting in the user's own files wins.
 */
export const NO_UPDATE_QUESTION: Readonly<Record<string, string>> = { DISABLE_AUTO_UPDATE: 'true' }
