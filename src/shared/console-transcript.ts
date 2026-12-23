// The commands of a `console` block, which shows a terminal: what follows a `$ ` prompt was typed,
// with the lines that carry it on, and the rest is output. Copy takes the commands alone, and Run
// runs them, so a line that could be either makes the whole block one that is not told apart.

import { shellEnd } from './shell-open'

export interface TranscriptCommands {
  /** The commands without their prompts, a line each and more for one that goes on. */
  text: string
  /** Whether every command is there to its end, so that it may run. */
  complete: boolean
}

const PROMPT = /^\$(?: |$)/
const CONTINUED = /^>(?: |$)/
/**
 * Other prompts, whose commands would be taken for output: root's `# `, which a comment looks
 * like too, an indented one, and one that names an environment, a user or a folder.
 */
const OTHER_PROMPT =
  /^(?:#\s|\s+\$ |(?:\([^)]+\)\s*|\[[^\]]+\]\s*|[\w.-]+@[\w.-]+\S*\s*|[~/]\S*\s*)+[$#%] )/
/** A backslash that a space after it keeps from carrying the line on, as it was meant to. */
const SPOILED = /\\[ \t]+$/
/** An option, a pipe or an operator that starts a line belongs to a command, not to output. */
const LOOKS_CONTINUED = /^\s+(?:--?\w|\||&&)/
/** Yarn 1 prints the script it runs after a `$ ` of its own. */
const PRINTS_PROMPTS = /^yarn run v\d/

/** The commands of a transcript, or null when there are none or they cannot be told from output. */
export function transcriptCommands(code: string): TranscriptCommands | null {
  const commands: string[] = []
  /** The command the line before belongs to; null once its output began. */
  let typed: string | null = null
  let printsPrompts = false
  for (const line of code.trimEnd().split(/\r?\n/)) {
    if (PROMPT.test(line)) {
      if (printsPrompts || (typed !== null && shellEnd(typed) !== 'complete')) return null
      if (typed !== null) commands.push(typed)
      typed = line.slice(2).trim() === '' ? null : line.slice(2)
      continue
    }
    if (typed !== null) {
      const end = shellEnd(typed)
      const continued = CONTINUED.test(line)
      if (end === 'unsure' || SPOILED.test(typed)) return null
      if (end === 'complete' && (continued || LOOKS_CONTINUED.test(line))) return null
      if (end !== 'complete') {
        // Without its `> `, only a backslash tells that a line goes on.
        if (!continued && (end !== 'line' || line.trim() === '')) return null
        typed += `\n${continued ? line.slice(2) : line}`
        continue
      }
      commands.push(typed)
      typed = null
    }
    if (OTHER_PROMPT.test(line)) return null
    printsPrompts ||= PRINTS_PROMPTS.test(line)
  }
  // The last command may be cut off, with nothing after it that could be output.
  const complete = typed === null || shellEnd(typed) === 'complete'
  if (typed !== null) commands.push(typed)
  return commands.length === 0 ? null : { text: commands.join('\n'), complete }
}
