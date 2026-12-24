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
/** A backslash that a space after it keeps from carrying the line on, as it was meant to. */
const SPOILED = /\\[ \t]+$/
/** An option, a pipe or an operator that starts a line belongs to a command, not to output. */
const LOOKS_CONTINUED = /^\s+(?:--?\w|\||&&)/
/** Yarn 1 prints the script it runs after a `$ ` of its own. */
const PRINTS_PROMPTS = /^yarn run v\d/

const SPACE = /\s/
const NAME = /[\w.-]/

function skip(line: string, from: number, chars: RegExp): number {
  let i = from
  while (i < line.length && chars.test(line[i]!)) i++
  return i
}

/**
 * Other prompts, whose commands would be taken for output: root's `# `, which a comment looks
 * like too, an indented one, and one that names an environment, a user or a folder:
 * `(?:\([^)]+\)\s*|\[[^\]]+\]\s*|[\w.-]+@[\w.-]+\S*\s*|[~/]\S*\s*)+[$#%] `. As a regular expression
 * that takes twice as long with each `/` of a line, so it is read in one pass here.
 */
function hasOtherPrompt(line: string): boolean {
  if (line[0] === '#' && SPACE.test(line[1] ?? '')) return true
  const start = skip(line, 0, SPACE)
  if (start > 0) return line.startsWith('$ ', start)
  /** The places where a part of the prompt can end, and so the next one or its sign can start. */
  const ends = new Uint8Array(line.length + 1)
  ends[0] = 1
  /** Up to here every place is one already, after a user or a folder, which end anywhere. */
  let filled = 0
  /** Where the next `)` and `]` are, looked for again only once they are passed. */
  const closes: Record<string, number> = { ')': -1, ']': -1 }
  for (let i = 0; i < line.length; i++) {
    if (!ends[i]) continue
    const char = line[i]!
    if (i > 0 && (char === '$' || char === '#' || char === '%') && line[i + 1] === ' ') return true
    if (char === '(' || char === '[') {
      const closer = char === '(' ? ')' : ']'
      if (closes[closer]! <= i) {
        const next = line.indexOf(closer, i + 1)
        closes[closer] = next < 0 ? line.length : next
      }
      const close = closes[closer]!
      // Marked places after it are those of an earlier bracket that it closes too.
      if (close > i + 1 && close < line.length && !ends[close + 1]) {
        ends.fill(1, close + 1, skip(line, close + 1, SPACE) + 1)
      }
    } else if (i >= filled) {
      let from = i + 1
      if (char !== '~' && char !== '/') {
        const at = skip(line, i, NAME)
        if (at === i || line[at] !== '@' || !NAME.test(line[at + 1] ?? '')) continue
        from = at + 2
      }
      let end = from
      while (end < line.length && !SPACE.test(line[end]!)) end++
      filled = skip(line, end, SPACE)
      ends.fill(1, from, filled + 1)
    }
  }
  return false
}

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
    if (hasOtherPrompt(line)) return null
    printsPrompts ||= PRINTS_PROMPTS.test(line)
  }
  // The last command may be cut off, with nothing after it that could be output.
  const complete = typed === null || shellEnd(typed) === 'complete'
  if (typed !== null) commands.push(typed)
  return commands.length === 0 ? null : { text: commands.join('\n'), complete }
}
