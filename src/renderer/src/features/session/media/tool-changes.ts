// Which files a finished tool call may have written, so only media it can have changed is checked
// again.

import { mediaKindOfName } from '@shared/media'
import { diffPathOf, toolContentItems, type ToolEntry } from '@shared/thread'

export type ToolFileChange =
  /** Reads, searches and questions write nothing. */
  | { kind: 'none' }
  /** The call says which files it wrote, moved or deleted. */
  | { kind: 'paths'; paths: string[] }
  /** A command or another tool may have written any file; `text` is what it ran and printed. */
  | { kind: 'unknown'; text: string }

/** Programs that only read, whatever their arguments; one missing here only costs a later check. */
const READ_ONLY_PROGRAMS = new Set([
  'basename',
  'cat',
  'cd',
  'cut',
  'df',
  'dirname',
  'du',
  'echo',
  'egrep',
  'fgrep',
  'file',
  'find',
  'grep',
  'head',
  'jq',
  'ls',
  'nl',
  'printf',
  'ps',
  'pwd',
  'readlink',
  'realpath',
  'rg',
  'stat',
  'tail',
  'test',
  'tr',
  'true',
  'wc',
  'which',
])
const READ_ONLY_GIT = /^git\s+(?:blame|diff|log|ls-files|rev-parse|show|status)(?:\s|$)/
const READ_ONLY_SED = /^sed\s+-n\s+(['"]?)[\d,$]+p\1(?:\s|$)/
const HARMLESS_REDIRECT = /\d?>\s*\/dev\/null|\d>&\d/g
/** Substitutions run commands of their own, and these options write a file or run a program. */
const MAY_WRITE = /[>`]|[$<]\(|\s-(?:delete|exec|ok|fprint|fls)|\s--(?:output|pre)\b/

/**
 * Whether a command surely writes no file. Quotes are not parsed: a separator inside them only
 * makes more parts, each of which must then read, so a mistake errs toward "may write".
 */
export function isReadOnlyCommand(command: string): boolean {
  const plain = command.replace(HARMLESS_REDIRECT, ' ').trim()
  if (plain === '' || MAY_WRITE.test(plain)) return false
  return plain.split(/[;|&\n]+/).every((part) => {
    const step = part.trim()
    if (step === '') return true
    if (READ_ONLY_GIT.test(step) || READ_ONLY_SED.test(step)) return true
    return READ_ONLY_PROGRAMS.has(step.split(/\s/, 1)[0]!)
  })
}

function textOf(entry: ToolEntry): string {
  const parts = [entry.title, entry.rawInput ?? '']
  for (const item of toolContentItems(entry)) {
    if (item.type === 'markdown') parts.push(item.markdown)
  }
  for (const location of entry.locations) parts.push(location.path)
  return parts.join('\n')
}

/** What a finished tool call may have changed on disk. */
export function toolFileChange(entry: ToolEntry): ToolFileChange {
  switch (entry.toolKind) {
    case 'read':
    case 'search':
    case 'fetch':
    case 'switch_mode':
      return { kind: 'none' }
    case 'edit':
    case 'delete':
    case 'move': {
      const paths = new Set<string>()
      for (const item of toolContentItems(entry)) {
        const path = diffPathOf(item)
        if (path !== null) paths.add(path)
      }
      for (const location of entry.locations) paths.add(location.path)
      // A move may name only where the file was.
      if (paths.size === 0 || entry.toolKind === 'move') {
        return { kind: 'unknown', text: textOf(entry) }
      }
      const written = [...paths]
      return {
        kind: 'paths',
        // An edited file that is no media changes none; a deleted folder may have held some.
        paths:
          entry.toolKind === 'edit'
            ? written.filter((path) => mediaKindOfName(path) !== null)
            : written,
      }
    }
    case 'execute':
      return isReadOnlyCommand(entry.rawInput ?? entry.title)
        ? { kind: 'none' }
        : { kind: 'unknown', text: textOf(entry) }
    default:
      return entry.question === undefined && !entry.elicitation
        ? { kind: 'unknown', text: textOf(entry) }
        : { kind: 'none' }
  }
}
