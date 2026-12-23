// What a program that failed printed: the line that says why, and the causes Kettu can name.

import { redactLogText } from '@shared/log/process-log'
import type { ProgramFailureCause } from '@shared/agent-host'

// ANSI CSI and OSC escape sequences.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~])/g

/**
 * A line that names the failure: an uncaught error of a script, with the stack after it, an
 * installer's `error:`, or what the system's loader and a panicking program print.
 */
const TELLING: readonly RegExp[] = [
  /^(?:Uncaught )?(?:[A-Za-z_$][\w$.]*)?(?:Error|Exception)(?: \[[\w-]+\])?: \S/,
  /^(?:error|fatal|panic): \S/i,
  /\b(?:Library not loaded|Symbol not found): \S/,
  /error while loading shared libraries: \S/,
]

/** The line that says why a program failed, the last when there are several; null when none does. */
export function failureLine(lines: readonly string[]): string | null {
  return lines.findLast((line) => TELLING.some((pattern) => pattern.test(line))) ?? null
}

/** What to say of a program that ended before it was ready: that line, else the last it printed. */
export function startFailure(lines: readonly string[]): string {
  return failureLine(lines) ?? lines.slice(-3).join(' ')
}

// Node.js lacks what the program uses, or the program names the versions it needs.
const NODE_TOO_OLD =
  /No such built-in module|Cannot find (?:module|package) 'node:|Unsupported engine|requires? (?:at least )?Node(?:\.js)?\b|unsupported Node(?:\.js)? version|ERR_REQUIRE_ESM|^SyntaxError: /im
const INCOMPLETE =
  /Missing optional dependency|Cannot find (?:module|package)|MODULE_NOT_FOUND|Library not loaded|\bspawn \S+ ENOENT/

/** The cause a failed start names, of those with a known fix. */
export function failureCause(output: string): ProgramFailureCause | null {
  if (NODE_TOO_OLD.test(output)) return 'node'
  return INCOMPLETE.test(output) ? 'incomplete' : null
}

/** What the program printed, to show and copy, and the cause it names; nothing when it was silent. */
export function failureDetails(printed: string): { output?: string; cause?: ProgramFailureCause } {
  const output = redactLogText(printed.replace(ANSI_ESCAPE, '').replace(/\r\n/g, '\n')).trim()
  if (output === '') return {}
  const cause = failureCause(output)
  return { output, ...(cause ? { cause } : {}) }
}
