// Turns the difference between two statuses into the git entries of a session's thread.

import type { GitStatus } from '@shared/git'
import type { ToolEntry, ToolKind } from '@shared/thread'
import type { GitEventDraft } from './api'
import { expectOk, GIT_TIMEOUT_MS, type Exec } from './exec'
import { parseLog } from './parse'

/** Tool kinds that can change a repository; others never refresh or produce events. */
const REPOSITORY_TOOL_KINDS: ReadonlySet<ToolKind> = new Set([
  'edit',
  'delete',
  'move',
  'execute',
  'other',
])

export function canChangeRepository(kind: ToolKind): boolean {
  return REPOSITORY_TOOL_KINDS.has(kind)
}

const MAX_LISTED_COMMITS = 3
const NEW_COMMIT_LIMIT = 200
const SCANNED_OUTPUT_LIMIT = 1024 * 1024
const MAX_PARSE_DEPTH = 4
const PULL_REQUEST_IN_TEXT = /(?<![\w/])https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g
const EXACT_PULL_REQUEST_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=.*$/
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:\\/
const LEADING_SHELL_KEYWORDS: ReadonlySet<string> = new Set([
  '!',
  'if',
  'then',
  'elif',
  'else',
  'do',
  'while',
  'until',
  '&',
])
const POSIX_SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'])
const POWERSHELLS: ReadonlySet<string> = new Set(['pwsh', 'powershell'])

const GH_PR_CREATE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--assignee',
  '--attach',
  '--base',
  '--body',
  '--body-file',
  '--head',
  '--label',
  '--milestone',
  '--project',
  '--recover',
  '--repo',
  '--reviewer',
  '--template',
  '--title',
])
const GH_PR_CREATE_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'a',
  'B',
  'b',
  'F',
  'H',
  'l',
  'm',
  'p',
  'r',
  'R',
  'T',
  't',
])

const DIRECT_PR_TOOL_NAME = /^(?:create_pull_request|createPullRequest)$/i
// A `__` between the first names is part of a name here, so that there is one way to read many.
const NAMESPACED_PR_TOOL_NAME =
  /^[A-Za-z0-9][A-Za-z0-9_-]*(?:(?:\s*[:：]\s*|\/|\.)[A-Za-z0-9][A-Za-z0-9_-]*)*(?:\s*[:：]\s*|\/|\.|__)(?:create_pull_request|createPullRequest)$/i
const UNDERSCORE_PR_TOOL_NAME = /^(?:mcp_)?[A-Za-z0-9][A-Za-z0-9_-]*_create_pull_request$/i

const GH_PR_MUTATING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'create',
  'new',
  'merge',
  'close',
  'reopen',
  'ready',
  'edit',
  'review',
  'comment',
])
const GH_ISSUE_MUTATING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'create',
  'close',
  'reopen',
  'edit',
  'comment',
  'develop',
])
const GH_API_MUTATING_METHODS: ReadonlySet<string> = new Set(['POST', 'PATCH', 'PUT', 'DELETE'])
const GH_API_REFERENCE_PATH = /(?:^|\/)(?:pulls|issues)(?:\/|\?|$)/i
const GH_MUTATION_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--repo',
  '--hostname',
  '--body',
  '--body-file',
  '--comment',
  '--title',
  '--base',
  '--head',
  '--assignee',
  '--add-assignee',
  '--remove-assignee',
  '--label',
  '--add-label',
  '--remove-label',
  '--reviewer',
  '--add-reviewer',
  '--remove-reviewer',
  '--milestone',
  '--project',
  '--add-project',
  '--remove-project',
  '--subject',
  '--match-head-commit',
  '--author-email',
  '--reason',
])
const GH_MUTATION_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'a',
  'B',
  'b',
  'F',
  'H',
  'l',
  'm',
  'p',
  'r',
  'R',
  't',
])
const GH_API_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--hostname',
  '--header',
  '--preview',
  '--jq',
  '--template',
  '--cache',
])
const GH_API_BODY_VALUE_FLAGS: ReadonlySet<string> = new Set(['--field', '--raw-field', '--input'])
const REF_MUTATION_TOOL_SUFFIX =
  '(?:(?:create|merge|update|close|reopen|review|comment)_(?:pull_request|issue)|(?:create|merge|update|close|reopen|review|comment)(?:PullRequest|Issue))'
const DIRECT_REF_MUTATION_TOOL_NAME = new RegExp(`^${REF_MUTATION_TOOL_SUFFIX}$`, 'i')
const NAMESPACED_REF_MUTATION_TOOL_NAME = new RegExp(
  `^[A-Za-z0-9][A-Za-z0-9_-]*(?:(?:\\s*[:：]\\s*|\\/|\\.)[A-Za-z0-9][A-Za-z0-9_-]*)*(?:\\s*[:：]\\s*|\\/|\\.|__)${REF_MUTATION_TOOL_SUFFIX}$`,
  'i',
)
const UNDERSCORE_REF_MUTATION_TOOL_NAME = new RegExp(
  `^(?:mcp_)?[A-Za-z0-9][A-Za-z0-9_-]*_${REF_MUTATION_TOOL_SUFFIX}$`,
  'i',
)

export interface NewCommit {
  oid: string
  subject: string
}

export interface ToolCallContext {
  toolKind: ToolKind
  status: ToolEntry['status']
  title?: string
  rawInput?: string
}

/**
 * Commits that are on `to` but not on `from` and were committed at or after `sinceSeconds`.
 * The time filter keeps commits that arrived from elsewhere, by a pull or a checkout, out of
 * the list; only commits made during the tool call count.
 */
export async function listNewCommits(
  exec: Exec,
  cwd: string,
  from: string | null,
  to: string,
  sinceSeconds: number,
): Promise<NewCommit[]> {
  const result = await exec(
    'git',
    [
      'log',
      '-n',
      String(NEW_COMMIT_LIMIT),
      '--no-show-signature',
      '--encoding=UTF-8',
      '--format=%H%x00%s%x00%ct',
      from === null ? to : `${from}..${to}`,
      '--',
    ],
    { cwd, timeoutMs: GIT_TIMEOUT_MS },
  )
  return parseLog(expectOk('git log', result).stdout)
    .filter((line) => line.time >= sinceSeconds)
    .map(({ oid, subject }) => ({ oid, subject }))
}

function normalizeExactPullRequestUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = EXACT_PULL_REQUEST_URL.exec(value.trim())
  return match ? `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}` : null
}

/** Extracts the created PR URL from a JSON object payload when an MCP tool returns one. */
function extractStructuredPullRequestUrl(text: string): string | null {
  let body = text.trim()
  const fenced = /^`{3,}[^\n]*\n([\s\S]*?)\n`{3,}$/.exec(body)
  if (fenced) body = fenced[1]!.trim()
  if (!body.startsWith('{') || !body.endsWith('}')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const direct =
    normalizeExactPullRequestUrl(record.html_url) ?? normalizeExactPullRequestUrl(record.url)
  if (direct) return direct
  const nested = record.pull_request
  if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
    const pr = nested as Record<string, unknown>
    return normalizeExactPullRequestUrl(pr.html_url) ?? normalizeExactPullRequestUrl(pr.url)
  }
  return null
}

/**
 * The pull request URL printed by a PR creation tool. For structured MCP tool responses, top-level
 * JSON `html_url` / `url` fields take precedence over URLs mentioned in a PR body.
 */
export function extractPullRequestUrl(output: string, preferStructured = false): string | null {
  const text = output.length > SCANNED_OUTPUT_LIMIT ? output.slice(-SCANNED_OUTPUT_LIMIT) : output
  if (preferStructured) {
    const structured = extractStructuredPullRequestUrl(text)
    if (structured) return structured
  }
  let last: string | null = null
  for (const match of text.matchAll(PULL_REQUEST_IN_TEXT)) {
    last = `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`
  }
  return last
}

interface HeredocSpec {
  delimiter: string
  stripTabs: boolean
}

/** Consumes queued heredoc bodies starting at `start` (right after a newline). */
function consumeHeredocs(text: string, start: number, queue: HeredocSpec[]): number {
  let i = start
  while (queue.length > 0 && i < text.length) {
    const spec = queue.shift()!
    while (i < text.length) {
      const nl = text.indexOf('\n', i)
      const rawLine = nl === -1 ? text.slice(i) : text.slice(i, nl)
      i = nl === -1 ? text.length : nl + 1
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      const candidate = spec.stripTabs ? line.replace(/^\t+/, '') : line
      if (candidate === spec.delimiter) break
    }
  }
  return i
}

/** Reads a heredoc delimiter word after `<<` or `<<-`, returning the delimiter and next index. */
function readHeredocDelimiter(
  text: string,
  start: number,
): { delimiter: string; nextIndex: number } | null {
  let i = start
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++
  let delimiter = ''
  while (i < text.length) {
    const c = text[i]!
    if (
      c === ' ' ||
      c === '\t' ||
      c === '\n' ||
      c === '\r' ||
      c === ';' ||
      c === '&' ||
      c === '|'
    ) {
      break
    }
    if (c === ')' || c === '(') break
    if (c === "'") {
      const close = text.indexOf("'", i + 1)
      if (close === -1) return null
      delimiter += text.slice(i + 1, close)
      i = close + 1
      continue
    }
    if (c === '"') {
      const close = text.indexOf('"', i + 1)
      if (close === -1) return null
      delimiter += text.slice(i + 1, close)
      i = close + 1
      continue
    }
    if (c === '\\' && i + 1 < text.length) {
      delimiter += text[i + 1]!
      i += 2
      continue
    }
    delimiter += c
    i++
  }
  return delimiter === '' ? null : { delimiter, nextIndex: i }
}

/**
 * Finds the matching `)` for a `$(...)` command substitution starting right after `$(`,
 * respecting quotes, escapes, nested parentheses, comments, and heredoc bodies.
 */
function findDollarParenEnd(text: string, start: number): number {
  let depth = 1
  let i = start
  let atWordStart = true
  const heredocs: HeredocSpec[] = []

  while (i < text.length && depth > 0) {
    const c = text[i]!
    const next = text[i + 1]

    if (c === '\n') {
      i++
      if (heredocs.length > 0) i = consumeHeredocs(text, i, heredocs)
      atWordStart = true
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      atWordStart = true
      i++
      continue
    }
    if (c === '#' && atWordStart) {
      const nl = text.indexOf('\n', i)
      i = nl === -1 ? text.length : nl
      continue
    }
    if (c === "'") {
      const close = text.indexOf("'", i + 1)
      if (close === -1) return -1
      i = close + 1
      atWordStart = false
      continue
    }
    if (c === '"') {
      i++
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < text.length) {
          i += 2
        } else if (text[i] === '$' && text[i + 1] === '(') {
          if (text[i + 2] === '(') {
            const endArith = text.indexOf('))', i + 3)
            if (endArith === -1) return -1
            i = endArith + 2
          } else {
            const nested = findDollarParenEnd(text, i + 2)
            if (nested === -1) return -1
            i = nested + 1
          }
        } else {
          i++
        }
      }
      if (i >= text.length) return -1
      i++
      atWordStart = false
      continue
    }
    if (c === '\\') {
      i += i + 1 < text.length ? 2 : 1
      atWordStart = false
      continue
    }
    if (c === '<' && next === '<' && text[i + 2] !== '<') {
      const stripTabs = text[i + 2] === '-'
      const parsed = readHeredocDelimiter(text, i + (stripTabs ? 3 : 2))
      if (parsed) {
        heredocs.push({ delimiter: parsed.delimiter, stripTabs })
        i = parsed.nextIndex
        atWordStart = true
        continue
      }
    }
    if (c === '(') {
      depth++
      atWordStart = true
      i++
      continue
    }
    if (c === ')') {
      depth--
      if (depth === 0) return i
      atWordStart = true
      i++
      continue
    }
    atWordStart = c === ';' || c === '&' || c === '|'
    i++
  }
  return -1
}

interface ParsedShellCommand {
  clauses: string[][]
  substitutions: string[]
  incomplete: boolean
  touchesGitDir: boolean
}

function isGitDirPath(value: string): boolean {
  return /(?:^|[\\/])\.git(?:[\\/]|$)/.test(value)
}

/** Splits a shell command line into executed simple-command word lists and command substitutions. */
function parseShellClauses(command: string): ParsedShellCommand {
  const clauses: string[][] = []
  const substitutions: string[] = []
  let incomplete = false
  let touchesGitDir = false
  const heredocs: HeredocSpec[] = []
  let words: string[] = []
  let word: string | null = null
  let pendingRedirect: 'target' | null = null

  const pushWord = (text: string): void => {
    if (pendingRedirect === 'target') {
      pendingRedirect = null
      if (isGitDirPath(text)) touchesGitDir = true
      return
    }
    words.push(text)
  }

  const endWord = (): void => {
    if (word !== null) {
      pushWord(word)
      word = null
    }
  }

  const endClause = (): void => {
    endWord()
    pendingRedirect = null
    if (words.length > 0) {
      clauses.push(words)
      words = []
    }
  }

  let i = 0
  while (i < command.length) {
    const c = command[i]!
    const next = command[i + 1]

    if (c === '\r') {
      i++
      continue
    }

    if (c === '\n') {
      endClause()
      i++
      if (heredocs.length > 0) i = consumeHeredocs(command, i, heredocs)
      continue
    }

    if (c === ' ' || c === '\t') {
      endWord()
      i++
      continue
    }

    if (c === '#' && word === null) {
      const nl = command.indexOf('\n', i)
      i = nl === -1 ? command.length : nl
      continue
    }

    if (c === "'") {
      const close = command.indexOf("'", i + 1)
      if (close === -1) {
        incomplete = true
        word = (word ?? '') + command.slice(i + 1)
        break
      }
      word = (word ?? '') + command.slice(i + 1, close)
      i = close + 1
      continue
    }

    if (c === '"') {
      let text = ''
      let j = i + 1
      while (j < command.length && command[j] !== '"') {
        const d = command[j]!
        const dn = command[j + 1]
        if (d === '\\' && dn !== undefined) {
          if (dn === '\n') {
            j += 2
          } else if ('$`"\\'.includes(dn)) {
            text += dn
            j += 2
          } else {
            text += d + dn
            j += 2
          }
        } else if (d === '$' && dn === '(') {
          if (command[j + 2] === '(') {
            const endArith = command.indexOf('))', j + 3)
            if (endArith === -1) {
              incomplete = true
              text += command.slice(j)
              j = command.length
              break
            }
            text += command.slice(j, endArith + 2)
            j = endArith + 2
          } else {
            const close = findDollarParenEnd(command, j + 2)
            if (close === -1) {
              incomplete = true
              text += command.slice(j)
              j = command.length
              break
            }
            substitutions.push(command.slice(j + 2, close))
            text += command.slice(j, close + 1)
            j = close + 1
          }
        } else if (d === '`') {
          let k = j + 1
          let sub = ''
          while (k < command.length && command[k] !== '`') {
            if (command[k] === '\\' && k + 1 < command.length) {
              sub += command[k + 1]!
              k += 2
            } else {
              sub += command[k]!
              k++
            }
          }
          if (k < command.length) {
            substitutions.push(sub)
            text += command.slice(j, k + 1)
            j = k + 1
          } else {
            incomplete = true
            text += command.slice(j)
            j = command.length
          }
        } else {
          text += d
          j++
        }
      }
      if (j >= command.length) incomplete = true
      word = (word ?? '') + text
      i = j < command.length ? j + 1 : command.length
      continue
    }

    if (c === '\\') {
      if (next === '\n') {
        i += 2
        continue
      }
      if (word !== null && WINDOWS_DRIVE_PREFIX.test(word + c)) {
        word += c
        i++
        continue
      }
      if (next === undefined) {
        incomplete = true
        break
      }
      word = (word ?? '') + next
      i += 2
      continue
    }

    if (c === '$' && next === '(') {
      if (command[i + 2] === '(') {
        const endArith = command.indexOf('))', i + 3)
        if (endArith === -1) {
          incomplete = true
          break
        }
        word = (word ?? '') + command.slice(i, endArith + 2)
        i = endArith + 2
        continue
      }
      const close = findDollarParenEnd(command, i + 2)
      if (close === -1) {
        incomplete = true
        break
      }
      substitutions.push(command.slice(i + 2, close))
      word = (word ?? '') + command.slice(i, close + 1)
      i = close + 1
      continue
    }

    if (c === '`') {
      let k = i + 1
      let sub = ''
      while (k < command.length && command[k] !== '`') {
        if (command[k] === '\\' && k + 1 < command.length) {
          sub += command[k + 1]!
          k += 2
        } else {
          sub += command[k]!
          k++
        }
      }
      if (k < command.length) {
        substitutions.push(sub)
        word = (word ?? '') + command.slice(i, k + 1)
        i = k + 1
      } else {
        incomplete = true
        break
      }
      continue
    }

    // Redirections (including numeric fd prefixes like `2>&1` or `2>/dev/null`).
    if ((word === null || /^\d+$/.test(word)) && (c === '>' || c === '<')) {
      if (word === null && next === '(') incomplete = true
      word = null
      if (c === '>' && next === '&') {
        if (/^\d$/.test(command[i + 2] ?? '')) {
          i += 3
          continue
        }
        pendingRedirect = 'target'
        i += 2
        continue
      }
      if (c === '>') {
        i += next === '>' || next === '|' ? 2 : 1
        pendingRedirect = 'target'
        continue
      }
      if (c === '<' && next === '<') {
        if (command[i + 2] === '<') {
          i += 3
          pendingRedirect = 'target'
          continue
        }
        const stripTabs = command[i + 2] === '-'
        const parsed = readHeredocDelimiter(command, i + (stripTabs ? 3 : 2))
        if (parsed) {
          heredocs.push({ delimiter: parsed.delimiter, stripTabs })
          i = parsed.nextIndex
          continue
        }
        incomplete = true
      }
      i += 1
      pendingRedirect = 'target'
      continue
    }

    if (c === '&' && next === '>') {
      endWord()
      i += command[i + 2] === '>' ? 3 : 2
      pendingRedirect = 'target'
      continue
    }

    if (c === '&' || c === '|' || c === ';') {
      if (c === '&' && next === '&') {
        endClause()
        i += 2
        continue
      }
      if (c === '&') {
        // Standalone `&` at the start of a clause is PowerShell's call operator (`& gh pr create`).
        if (word === null && words.length === 0) {
          i += 1
          continue
        }
        endClause()
        i += 1
        continue
      }
      if (c === '|' && (next === '|' || next === '&')) {
        endClause()
        i += 2
        continue
      }
      endClause()
      i += 1
      continue
    }

    if ((c === '(' || c === ')' || c === '{' || c === '}') && word === null) {
      endClause()
      i++
      continue
    }

    word = (word ?? '') + c
    i++
  }

  endClause()
  return { clauses, substitutions, incomplete, touchesGitDir }
}

function commandBaseName(word: string): string {
  const base = word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1)
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1)$/, '')
}

/** Unwraps common command prefix wrappers (`env`, `command`, `timeout`, `nice`, `nohup`, etc.). */
function unwrapCommandWrapper(
  head: string,
  args: readonly string[],
): readonly string[] | null | undefined {
  let i = 0
  switch (head) {
    case 'env':
      while (i < args.length) {
        const arg = args[i]!
        if (
          arg === '-i' ||
          arg === '-' ||
          arg === '--ignore-environment' ||
          arg === '-0' ||
          arg === '--null' ||
          arg === '-v' ||
          arg === '--debug'
        ) {
          i++
        } else if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') {
          i += 2
        } else if (/^(?:-[uC]|--(?:unset|chdir)=)./.test(arg) || ENV_ASSIGNMENT.test(arg)) {
          i++
        } else {
          break
        }
      }
      break
    case 'command':
      while (i < args.length) {
        const arg = args[i]!
        if (arg === '-v' || arg === '-V') return null
        if (arg === '-p') i++
        else break
      }
      break
    case 'time':
      while (args[i] === '-p' || args[i] === '-l' || args[i] === '-v') i++
      break
    case 'nohup':
      break
    case 'nice':
      while (i < args.length) {
        const arg = args[i]!
        if (arg === '-n' || arg === '--adjustment') i += 2
        else if (/^(?:-n-?\d+|--adjustment=-?\d+|-\d+)$/.test(arg)) i++
        else break
      }
      break
    case 'timeout':
      while (i < args.length) {
        const arg = args[i]!
        if (['--preserve-status', '--foreground', '-v', '--verbose'].includes(arg)) i++
        else if (['-s', '--signal', '-k', '--kill-after'].includes(arg)) i += 2
        else if (/^(?:-[sk].|--(?:signal|kill-after)=)/.test(arg)) i++
        else break
      }
      if (!/^\d+(?:\.\d+)?[smhd]?$/.test(args[i] ?? '')) return null
      i++
      break
    case 'stdbuf':
      while (i < args.length) {
        const arg = args[i]!
        if (['-i', '-o', '-e', '--input', '--output', '--error'].includes(arg)) i += 2
        else if (/^(?:-[ioe].|--(?:input|output|error)=)/.test(arg)) i++
        else break
      }
      break
    case 'caffeinate':
      while (i < args.length) {
        const arg = args[i]!
        if (arg === '-t' || arg === '-w') i += 2
        else if (/^-[dimsu]+$/.test(arg)) i++
        else break
      }
      break
    case 'exec':
      while (i < args.length) {
        const arg = args[i]!
        if (arg === '-a') i += 2
        else if (arg === '-c' || arg === '-l') i++
        else break
      }
      break
    default:
      return undefined
  }
  if (args[i] === '--') i++
  return args.slice(i)
}

/** Extracts an inline script passed to `sh -c`, `bash -lc`, `pwsh -Command`, etc. */
function shellInlineScript(head: string, args: readonly string[]): string | null {
  if (POSIX_SHELLS.has(head)) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (arg === '--') return null
      if (arg === '-o' || arg === '+o') {
        i++
        continue
      }
      if (arg === '-c' || /^-[A-Za-z]*c$/.test(arg)) return args[i + 1] ?? null
      if (!arg.startsWith('-') && !arg.startsWith('+')) return null
    }
    return null
  }
  if (POWERSHELLS.has(head)) {
    for (let i = 0; i < args.length; i++) {
      const lower = args[i]!.toLowerCase()
      if (lower === '-c' || lower === '-command') {
        const rest = args.slice(i + 1)
        return rest.length > 0 ? rest.join(' ') : null
      }
    }
  }
  return null
}

function isDisablingLongFlag(arg: string, name: string): boolean {
  if (arg === name) return true
  if (!arg.startsWith(`${name}=`)) return false
  const value = arg.slice(name.length + 1).toLowerCase()
  return value !== 'false' && value !== '0'
}

/** Whether a `gh` invocation creates a pull request (`gh pr create` / `gh pr new`). */
function isGhPrCreate(args: readonly string[]): boolean {
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '-h' || arg === '--help' || arg === '--version') return false
    if (arg === '-R' || arg === '--repo') {
      i += 2
      continue
    }
    if (arg.startsWith('-R') || arg.startsWith('--repo=')) {
      i++
      continue
    }
    return false
  }
  if (args[i] !== 'pr') return false
  i++

  // Flags like `-R owner/repo` may appear between `pr` and `create`.
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '-h' || arg === '--help') return false
    if (arg === '-R' || arg === '--repo') {
      i += 2
      continue
    }
    if (arg.startsWith('-R') || arg.startsWith('--repo=')) {
      i++
      continue
    }
    return false
  }
  const sub = args[i]
  if (sub !== 'create' && sub !== 'new') return false
  i++

  for (; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') break
    if (arg.startsWith('--')) {
      if (
        isDisablingLongFlag(arg, '--help') ||
        isDisablingLongFlag(arg, '--web') ||
        isDisablingLongFlag(arg, '--dry-run')
      ) {
        return false
      }
      if (!arg.includes('=') && GH_PR_CREATE_VALUE_FLAGS.has(arg)) i++
      continue
    }
    if (arg.startsWith('-') && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]!
        if (flag === 'h' || flag === 'w') return false
        if (GH_PR_CREATE_SHORT_VALUE_FLAGS.has(flag)) {
          if (j === arg.length - 1) i++
          break
        }
      }
    }
  }
  return true
}

function clauseCreatesPullRequest(rawWords: readonly string[], depth: number): boolean {
  let words = rawWords
  for (;;) {
    while (
      words.length > 0 &&
      (LEADING_SHELL_KEYWORDS.has(words[0]!) || ENV_ASSIGNMENT.test(words[0]!))
    ) {
      words = words.slice(1)
    }
    if (words.length === 0) return false
    const head = commandBaseName(words[0]!)
    const rest = words.slice(1)
    const unwrapped = unwrapCommandWrapper(head, rest)
    if (unwrapped === null) return false
    if (unwrapped !== undefined) {
      words = unwrapped
      continue
    }
    if (depth < MAX_PARSE_DEPTH) {
      const inline = shellInlineScript(head, rest)
      if (inline !== null) return commandCreatesPullRequest(inline, depth + 1)
    }
    return head === 'gh' && isGhPrCreate(rest)
  }
}

/** Whether a shell command invokes `gh pr create` (or its alias `gh pr new`) to open a PR. */
export function commandCreatesPullRequest(command: string, depth = 0): boolean {
  if (depth > MAX_PARSE_DEPTH || command.trim() === '') return false
  const { clauses, substitutions } = parseShellClauses(command)
  if (clauses.some((words) => clauseCreatesPullRequest(words, depth))) return true
  if (depth < MAX_PARSE_DEPTH) {
    return substitutions.some((sub) => commandCreatesPullRequest(sub, depth + 1))
  }
  return false
}

/** Whether an MCP/non-shell tool title identifies a PR creation tool (e.g. `create_pull_request`). */
export function isPullRequestCreationToolTitle(title: string): boolean {
  const trimmed = title.trim()
  if (trimmed === '') return false
  for (const rawSegment of trimmed.split(/\s*,\s*/)) {
    const segment = rawSegment.replace(/^Run\s+/i, '').trim()
    if (
      DIRECT_PR_TOOL_NAME.test(segment) ||
      NAMESPACED_PR_TOOL_NAME.test(segment) ||
      UNDERSCORE_PR_TOOL_NAME.test(segment)
    ) {
      return true
    }
  }
  return false
}

/** Whether a finished tool call actually created a pull request rather than merely mentioning one. */
export function canOpenPullRequest(tool: ToolCallContext): boolean {
  if (tool.status !== 'completed') return false
  if (tool.toolKind === 'execute') {
    const command = tool.rawInput?.trim() || tool.title?.trim() || ''
    return command !== '' && commandCreatesPullRequest(command)
  }
  if (tool.toolKind === 'other') {
    return typeof tool.title === 'string' && isPullRequestCreationToolTitle(tool.title)
  }
  return false
}

function isGhApiReferenceMutation(args: readonly string[]): boolean {
  let explicitMethod: string | null = null
  let hasBody = false
  let targetsReference = false
  let afterDoubleDash = false

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      if (arg === '-h' || arg === '--help' || isDisablingLongFlag(arg, '--help')) return false
      if (arg === '-X' || arg === '--method') {
        explicitMethod = (args[i + 1] ?? '').toUpperCase()
        i++
        continue
      }
      if (arg.startsWith('--method=')) {
        explicitMethod = arg.slice('--method='.length).toUpperCase()
        continue
      }
      if (arg.startsWith('-X') && arg.length > 2) {
        explicitMethod = arg.slice(2).toUpperCase()
        continue
      }
      if (
        arg === '-f' ||
        arg === '-F' ||
        GH_API_BODY_VALUE_FLAGS.has(arg) ||
        arg.startsWith('-f') ||
        arg.startsWith('-F') ||
        arg.startsWith('--field=') ||
        arg.startsWith('--raw-field=') ||
        arg.startsWith('--input=')
      ) {
        hasBody = true
        if (arg === '-f' || arg === '-F' || GH_API_BODY_VALUE_FLAGS.has(arg)) i++
        continue
      }
      if (
        arg === '-H' ||
        arg === '-p' ||
        arg === '-q' ||
        arg === '-t' ||
        GH_API_VALUE_FLAGS.has(arg)
      ) {
        i++
        continue
      }
      continue
    }
    if (GH_API_REFERENCE_PATH.test(arg)) targetsReference = true
  }

  if (!targetsReference) return false
  if (explicitMethod !== null) return GH_API_MUTATING_METHODS.has(explicitMethod)
  return hasBody
}

/** Whether a `gh` invocation mutates a GitHub pull request or issue state. */
function isGhReferenceMutation(args: readonly string[]): boolean {
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '-h' || arg === '--help' || arg === '--version') return false
    if (arg === '-R' || arg === '--repo' || arg === '--hostname') {
      i += 2
      continue
    }
    if (arg.startsWith('-R') || arg.startsWith('--repo=') || arg.startsWith('--hostname=')) {
      i++
      continue
    }
    return false
  }
  const group = args[i]
  if (group === 'api') return isGhApiReferenceMutation(args.slice(i + 1))
  if (group !== 'pr' && group !== 'issue') return false
  i++

  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '-h' || arg === '--help') return false
    if (arg === '-R' || arg === '--repo' || arg === '--hostname') {
      i += 2
      continue
    }
    if (arg.startsWith('-R') || arg.startsWith('--repo=') || arg.startsWith('--hostname=')) {
      i++
      continue
    }
    return false
  }
  const sub = args[i]
  const allowed = group === 'pr' ? GH_PR_MUTATING_SUBCOMMANDS : GH_ISSUE_MUTATING_SUBCOMMANDS
  if (!sub || !allowed.has(sub)) return false
  i++

  for (; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') break
    if (arg.startsWith('--')) {
      if (
        isDisablingLongFlag(arg, '--help') ||
        isDisablingLongFlag(arg, '--web') ||
        isDisablingLongFlag(arg, '--dry-run')
      ) {
        return false
      }
      if (!arg.includes('=') && GH_MUTATION_VALUE_FLAGS.has(arg)) i++
      continue
    }
    if (arg.startsWith('-') && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]!
        if (flag === 'h' || flag === 'w') return false
        if (GH_MUTATION_SHORT_VALUE_FLAGS.has(flag)) {
          if (j === arg.length - 1) i++
          break
        }
      }
    }
  }
  return true
}

function clauseMutatesGitHubReference(rawWords: readonly string[], depth: number): boolean {
  let words = rawWords
  for (;;) {
    while (
      words.length > 0 &&
      (LEADING_SHELL_KEYWORDS.has(words[0]!) || ENV_ASSIGNMENT.test(words[0]!))
    ) {
      words = words.slice(1)
    }
    if (words.length === 0) return false
    const head = commandBaseName(words[0]!)
    const rest = words.slice(1)
    const unwrapped = unwrapCommandWrapper(head, rest)
    if (unwrapped === null) return false
    if (unwrapped !== undefined) {
      words = unwrapped
      continue
    }
    if (depth < MAX_PARSE_DEPTH) {
      const inline = shellInlineScript(head, rest)
      if (inline !== null) return commandMutatesGitHubReference(inline, depth + 1)
    }
    return head === 'gh' && isGhReferenceMutation(rest)
  }
}

/** Whether a shell command mutates a GitHub pull request or issue (e.g. `gh pr merge`). */
export function commandMutatesGitHubReference(command: string, depth = 0): boolean {
  if (depth > MAX_PARSE_DEPTH || command.trim() === '') return false
  const { clauses, substitutions } = parseShellClauses(command)
  if (clauses.some((words) => clauseMutatesGitHubReference(words, depth))) return true
  if (depth < MAX_PARSE_DEPTH) {
    return substitutions.some((sub) => commandMutatesGitHubReference(sub, depth + 1))
  }
  return false
}

/** Whether an MCP/non-shell tool title identifies a PR/issue mutation tool. */
export function isGitHubReferenceMutationToolTitle(title: string): boolean {
  const trimmed = title.trim()
  if (trimmed === '') return false
  for (const rawSegment of trimmed.split(/\s*,\s*/)) {
    const segment = rawSegment.replace(/^Run\s+/i, '').trim()
    if (
      DIRECT_REF_MUTATION_TOOL_NAME.test(segment) ||
      NAMESPACED_REF_MUTATION_TOOL_NAME.test(segment) ||
      UNDERSCORE_REF_MUTATION_TOOL_NAME.test(segment)
    ) {
      return true
    }
  }
  return false
}

/** Whether a completed tool call may have changed a GitHub PR or issue's state on GitHub. */
export function canMutateGitHubReference(tool: ToolCallContext): boolean {
  if (tool.status !== 'completed') return false
  if (tool.toolKind === 'execute') {
    const command = tool.rawInput?.trim() || tool.title?.trim() || ''
    return command !== '' && commandMutatesGitHubReference(command)
  }
  if (tool.toolKind === 'other') {
    return typeof tool.title === 'string' && isGitHubReferenceMutationToolTitle(tool.title)
  }
  return false
}

const SAFE_SYSTEM_BIN_PREFIX =
  /^(?:\/(?:usr\/(?:local\/)?)?(?:s?bin)\/|\/opt\/homebrew\/bin\/|(?:\.\/)?node_modules\/\.bin\/|[A-Za-z]:\\(?:Windows\\System32|Program Files(?: \(x86\))?\\Git\\(?:usr\\bin|cmd|mingw64\\bin))\\)/i

const SAFE_NON_GIT_COMMANDS: ReadonlySet<string> = new Set([
  // Shell builtins and checks
  'cd',
  'pwd',
  'pushd',
  'popd',
  'dirs',
  'export',
  'unset',
  'local',
  'declare',
  'typeset',
  'readonly',
  'set',
  'shopt',
  'true',
  'false',
  ':',
  'test',
  '[',
  '[[',
  'echo',
  'printf',
  'sleep',
  'wait',
  'umask',
  'alias',
  'unalias',
  'hash',
  'type',
  'which',
  'where',
  'whereis',
  'fi',
  // File listing, reading, search, and text processing
  'ls',
  'll',
  'la',
  'dir',
  'tree',
  'cat',
  'tac',
  'nl',
  'head',
  'tail',
  'less',
  'more',
  'bat',
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'ag',
  'ack',
  'fd',
  'fdfind',
  'wc',
  'stat',
  'file',
  'readlink',
  'realpath',
  'dirname',
  'basename',
  'du',
  'df',
  'md5',
  'md5sum',
  'sha1sum',
  'sha256sum',
  'sha512sum',
  'shasum',
  'cksum',
  'sum',
  'od',
  'hexdump',
  'xxd',
  'strings',
  'diff',
  'cmp',
  'comm',
  'colordiff',
  'delta',
  'jq',
  'yq',
  'cut',
  'paste',
  'join',
  'sort',
  'uniq',
  'tr',
  'fold',
  'fmt',
  'column',
  'expand',
  'unexpand',
  'rev',
  'seq',
  'expr',
  'bc',
  'base64',
  'iconv',
  'dos2unix',
  'unix2dos',
  // System and network inspection
  'uname',
  'hostname',
  'whoami',
  'id',
  'groups',
  'date',
  'cal',
  'uptime',
  'printenv',
  'ps',
  'pgrep',
  'lsof',
  'free',
  'vm_stat',
  'nproc',
  'sysctl',
  'sw_vers',
  'arch',
  'getconf',
  'locale',
  'clear',
  'ping',
  'dig',
  'nslookup',
  'host',
  'ifconfig',
  'netstat',
  'curl',
  'wget',
  'pbcopy',
  'pbpaste',
  // Test runners, typecheckers, linters, formatters, and compilers
  'vitest',
  'jest',
  'mocha',
  'ava',
  'pytest',
  'mypy',
  'ruff',
  'flake8',
  'pylint',
  'black',
  'isort',
  'tsc',
  'tsgo',
  'eslint',
  'oxlint',
  'prettier',
  'biome',
  'stylelint',
  'vite',
  'esbuild',
  'rollup',
  'webpack',
  'swc',
  'rustc',
  'rustfmt',
  'gofmt',
  'golangci-lint',
  'gcc',
  'g++',
  'clang',
  'clang++',
  'javac',
  'kotlinc',
  'swiftc',
  'phpstan',
  'rubocop',
  'rspec',
  'shellcheck',
  'shfmt',
  'hadolint',
])

const SAFE_FILE_MUTATION_COMMANDS: ReadonlySet<string> = new Set([
  'mkdir',
  'rmdir',
  'touch',
  'cp',
  'mv',
  'rm',
  'ln',
  'chmod',
  'chown',
  'chgrp',
  'mktemp',
  'truncate',
  'tee',
  'tar',
  'zip',
  'unzip',
  'gzip',
  'gunzip',
  'bzip2',
  'xz',
  'zcat',
  'gzcat',
  'rsync',
])

const FIND_EXEC_FLAGS: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir'])
const AWK_COMMANDS: ReadonlySet<string> = new Set(['awk', 'gawk', 'mawk', 'nawk'])
const AWK_UNSAFE_EXPR = /\bsystem\s*\(|\|\s*getline\b|getline\s*</i
const SED_EXEC_EXPR = /(?:^|[;\n])\s*e(?:\s|$)/

const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--attr-source',
])
const GIT_GLOBAL_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '-p',
  '--paginate',
  '-P',
  '--no-pager',
  '--bare',
  '--no-replace-objects',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
  '--no-advice',
])
const GIT_GLOBAL_INFO_FLAGS: ReadonlySet<string> = new Set([
  '--version',
  '-v',
  '--help',
  '-h',
  '--html-path',
  '--man-path',
  '--info-path',
  '--exec-path',
])
const GIT_UNSAFE_CONFIG_KEY = /^(?:alias\.|core\.fsmonitor|diff\.external|core\.pager)/i
const READ_ONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'rev-list',
  'ls-files',
  'ls-tree',
  'cat-file',
  'grep',
  'blame',
  'annotate',
  'shortlog',
  'describe',
  'name-rev',
  'merge-base',
  'check-ignore',
  'check-attr',
  'check-ref-format',
  'for-each-ref',
  'show-ref',
  'count-objects',
  'var',
  'help',
  'version',
  'whatchanged',
  'range-diff',
  'diff-index',
  'diff-files',
  'diff-tree',
  'ls-remote',
  'verify-commit',
  'verify-tag',
  'fsck',
])
const GIT_BRANCH_READ_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--format',
  '--sort',
  '--column',
  '--abbrev',
  '--color',
])
const GIT_BRANCH_READ_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--show-current',
  '-l',
  '--list',
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '-i',
  '--ignore-case',
  '--no-column',
  '--no-abbrev',
  '--no-color',
  '--no-merged',
  '--merged',
  '--contains',
  '--no-contains',
  '--points-at',
])
const GIT_TAG_MUTATING_FLAGS: ReadonlySet<string> = new Set([
  '-d',
  '--delete',
  '-a',
  '--annotate',
  '-s',
  '--sign',
  '-u',
  '--local-user',
  '-f',
  '--force',
  '-m',
  '--message',
  '-F',
  '--file',
])
const GIT_CONFIG_READ_FLAGS: ReadonlySet<string> = new Set([
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--list',
  '-l',
])
const GIT_CONFIG_WRITE_FLAGS: ReadonlySet<string> = new Set([
  '--add',
  '--replace-all',
  '--unset',
  '--unset-all',
  '--rename-section',
  '--remove-section',
  '--edit',
  '-e',
])

const GH_READ_ONLY_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  pr: new Set(['view', 'list', 'status', 'checks', 'diff']),
  issue: new Set(['view', 'list', 'status']),
  repo: new Set(['view', 'list']),
  run: new Set(['view', 'list', 'watch']),
  workflow: new Set(['view', 'list']),
  release: new Set(['view', 'list']),
  auth: new Set(['status', 'token']),
}
const GLAB_READ_ONLY_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  mr: new Set(['view', 'list', 'diff']),
  issue: new Set(['view', 'list']),
  ci: new Set(['view', 'list', 'status', 'trace']),
  repo: new Set(['view', 'list']),
  auth: new Set(['status']),
}

const CARGO_SAFE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'check',
  'test',
  'clippy',
  'fmt',
  'build',
  'doc',
  'bench',
  'tree',
  'metadata',
  'verify-project',
  'version',
  '--version',
  '-V',
  '--help',
  '-h',
])
const GO_SAFE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'test',
  'vet',
  'build',
  'fmt',
  'doc',
  'list',
  'env',
  'version',
  'help',
])
const GO_SAFE_MOD_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'tidy',
  'verify',
  'graph',
  'why',
  'download',
])

const PKG_MANAGERS: ReadonlySet<string> = new Set(['pnpm', 'npm', 'yarn', 'bun'])
const PKG_EXEC_WRAPPERS: ReadonlySet<string> = new Set(['npx', 'pnpx', 'bunx'])
const PKG_MANAGER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--dir',
  '-C',
  '--filter',
  '-F',
  '--prefix',
  '--workspace',
  '--cwd',
])
const PKG_MANAGER_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '-s',
  '--silent',
  '-r',
  '--recursive',
  '-w',
  '--workspace-root',
  '--if-present',
  '--no-bail',
])
const SAFE_PKG_MANAGER_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'ls',
  'list',
  'why',
  'outdated',
  'audit',
  'view',
  'info',
  'explain',
  'licenses',
  'help',
  '--version',
  '-v',
  '--help',
  '-h',
])
const SAFE_PACKAGE_SCRIPT_RE =
  /^(?:test|lint|typecheck|type-check|types|check|format|fmt|prettier|eslint|oxlint|biome|build|compile|vitest|jest|tsc|tsgo)(?::[\w.-]+)?$/i

const PYTHON_SAFE_MODULES: ReadonlySet<string> = new Set([
  'pytest',
  'unittest',
  'mypy',
  'ruff',
  'flake8',
  'pylint',
  'black',
  'isort',
  'json.tool',
  'py_compile',
  'compileall',
])
const PYTHON_PIP_READ_ONLY: ReadonlySet<string> = new Set([
  'list',
  'show',
  'freeze',
  'check',
  '--version',
  '-V',
])
const PYTHON_UNSAFE_INLINE =
  /\b(?:git|gh|glab|subprocess|popen|spawn|exec[lvp]*|system|pty|__import__|importlib)\b|['"]\.git(?:[\\/]|['"])/i
const NODE_UNSAFE_INLINE =
  /\b(?:git|gh|glab|child_process|spawn|exec|fork)\b|['"]\.git(?:[\\/]|['"])/i

function isAllowedCommandPath(word: string): boolean {
  if (!word.includes('/') && !word.includes('\\')) return true
  return SAFE_SYSTEM_BIN_PREFIX.test(word)
}

function isReadOnlyGitBranch(args: readonly string[]): boolean {
  let hasExplicitList = false
  let hasShowCurrent = false
  let positionals = 0
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      positionals += args.length - i - 1
      break
    }
    if (!arg.startsWith('-')) {
      positionals += 1
      continue
    }
    if (arg === '--show-current') {
      hasShowCurrent = true
      continue
    }
    if (arg === '-l' || arg === '--list') {
      hasExplicitList = true
      continue
    }
    if (/^-[alrvi]+$/.test(arg)) {
      if (arg.includes('l')) hasExplicitList = true
      continue
    }
    const eq = arg.indexOf('=')
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    if (GIT_BRANCH_READ_VALUE_FLAGS.has(flag)) {
      if (eq === -1 && i + 1 < args.length && !args[i + 1]!.startsWith('-')) i++
      continue
    }
    if (GIT_BRANCH_READ_BOOL_FLAGS.has(arg)) continue
    return false
  }
  if (hasShowCurrent) return positionals === 0
  return positionals === 0 || hasExplicitList
}

function isReadOnlyGitTag(args: readonly string[]): boolean {
  if (args.length === 0) return true
  let hasReadFlag = false
  for (const arg of args) {
    if (arg === '--') break
    if (arg === '-l' || arg === '--list' || arg === '-v' || arg === '--verify') {
      hasReadFlag = true
      continue
    }
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    if (GIT_TAG_MUTATING_FLAGS.has(flag)) return false
  }
  return hasReadFlag
}

function isReadOnlyGitConfig(args: readonly string[]): boolean {
  let hasReadFlag = false
  for (const arg of args) {
    if (arg === '--') break
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    if (GIT_CONFIG_WRITE_FLAGS.has(flag)) return false
    if (GIT_CONFIG_READ_FLAGS.has(flag)) hasReadFlag = true
  }
  return hasReadFlag
}

function isReadOnlyGitSymbolicRef(args: readonly string[]): boolean {
  let positionals = 0
  for (const arg of args) {
    if (arg === '--') continue
    if (arg === '-d' || arg === '--delete') return false
    if (arg.startsWith('-')) {
      if (arg !== '-q' && arg !== '--quiet' && arg !== '--short') return false
      continue
    }
    positionals += 1
  }
  return positionals === 1
}

function isReadOnlyGitCommand(args: readonly string[]): boolean {
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (GIT_GLOBAL_INFO_FLAGS.has(arg)) return true
    if (GIT_GLOBAL_BOOL_FLAGS.has(arg)) {
      i++
      continue
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      if (arg === '-c' && GIT_UNSAFE_CONFIG_KEY.test(args[i + 1] ?? '')) return false
      i += 2
      continue
    }
    if (arg.startsWith('-c') && arg.length > 2) {
      if (GIT_UNSAFE_CONFIG_KEY.test(arg.slice(2))) return false
      i++
      continue
    }
    if (arg.startsWith('-C') && arg.length > 2) {
      i++
      continue
    }
    const eq = arg.indexOf('=')
    if (eq !== -1 && GIT_GLOBAL_VALUE_FLAGS.has(arg.slice(0, eq))) {
      i++
      continue
    }
    return false
  }

  const sub = args[i]
  if (!sub) return true
  const subArgs = args.slice(i + 1)
  if (subArgs.length === 1 && (subArgs[0] === '-h' || subArgs[0] === '--help')) return true
  if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return true

  switch (sub) {
    case 'stash':
      return subArgs[0] === 'list' || subArgs[0] === 'show'
    case 'worktree':
      return subArgs[0] === 'list'
    case 'remote':
      return (
        subArgs.length === 0 ||
        subArgs.every((arg) => arg === '-v' || arg === '--verbose') ||
        subArgs[0] === 'show' ||
        subArgs[0] === 'get-url'
      )
    case 'reflog':
      return subArgs.length === 0 || subArgs[0] === 'show'
    case 'branch':
      return isReadOnlyGitBranch(subArgs)
    case 'tag':
      return isReadOnlyGitTag(subArgs)
    case 'config':
      return isReadOnlyGitConfig(subArgs)
    case 'symbolic-ref':
      return isReadOnlyGitSymbolicRef(subArgs)
    default:
      return false
  }
}

function isReadOnlyGhCommand(args: readonly string[]): boolean {
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '-h' || arg === '--help' || arg === '--version') return true
    if (arg === '-R' || arg === '--repo' || arg === '--hostname') {
      i += 2
      continue
    }
    if (arg.startsWith('-R') || arg.startsWith('--repo=') || arg.startsWith('--hostname=')) {
      i++
      continue
    }
    return false
  }
  const group = args[i]
  if (!group || group === 'help' || group === 'search') return true
  if (group === 'api') return !isGhApiReferenceMutation(args.slice(i + 1))
  const allowed = GH_READ_ONLY_SUBCOMMANDS[group]
  if (!allowed) return false
  i++
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '-h' || arg === '--help') return true
    if (arg === '-R' || arg === '--repo' || arg === '--hostname') {
      i += 2
      continue
    }
    if (arg.startsWith('-R') || arg.startsWith('--repo=') || arg.startsWith('--hostname=')) {
      i++
      continue
    }
    return false
  }
  const sub = args[i]
  return sub !== undefined && allowed.has(sub)
}

function isReadOnlyGlabCommand(args: readonly string[]): boolean {
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '-h' || arg === '--help' || arg === '--version' || arg === '-v') return true
    if (arg === '-R' || arg === '--repo') {
      i += 2
      continue
    }
    if (arg.startsWith('-R') || arg.startsWith('--repo=')) {
      i++
      continue
    }
    return false
  }
  const group = args[i]
  if (!group || group === 'help') return true
  const allowed = GLAB_READ_ONLY_SUBCOMMANDS[group]
  if (!allowed) return false
  const sub = args[i + 1]
  return sub !== undefined && allowed.has(sub)
}

function isSafePythonCommand(args: readonly string[]): boolean {
  if (args.length === 0) return false
  let i = 0
  while (i < args.length) {
    const arg = args[i]!
    if (arg === '-V' || arg === '--version' || arg === '-h' || arg === '--help') return true
    if (
      arg === '-u' ||
      arg === '-B' ||
      arg === '-s' ||
      arg === '-S' ||
      arg === '-E' ||
      arg === '-I'
    ) {
      i++
      continue
    }
    if (arg === '-m') {
      const mod = args[i + 1]
      if (!mod) return false
      if (mod === 'pip') return PYTHON_PIP_READ_ONLY.has(args[i + 2] ?? '')
      return PYTHON_SAFE_MODULES.has(mod)
    }
    if (arg === '-c') {
      const code = args[i + 1]
      return code !== undefined && !PYTHON_UNSAFE_INLINE.test(code)
    }
    return false
  }
  return false
}

function isSafeNodeCommand(args: readonly string[]): boolean {
  if (args.length === 0) return false
  let hasSafeAction = false
  let afterDoubleDash = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (afterDoubleDash) continue
    if (arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (arg === '-v' || arg === '--version' || arg === '-h' || arg === '--help') return true
    if (arg === '--test' || arg.startsWith('--test-')) {
      hasSafeAction = true
      continue
    }
    if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') {
      const code = args[i + 1]
      if (code === undefined || NODE_UNSAFE_INLINE.test(code)) return false
      hasSafeAction = true
      i++
      continue
    }
    if (arg.startsWith('--eval=') || arg.startsWith('--print=')) {
      const code = arg.slice(arg.indexOf('=') + 1)
      if (NODE_UNSAFE_INLINE.test(code)) return false
      hasSafeAction = true
      continue
    }
    if (arg === '--no-warnings' || arg === '--experimental-strip-types') continue
    if (!arg.startsWith('-') && hasSafeAction) continue
    return false
  }
  return hasSafeAction
}

function isSafePackageManagerCommand(args: readonly string[], depth: number): boolean {
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '--version' || arg === '-v' || arg === '--help' || arg === '-h') return true
    if (PKG_MANAGER_BOOL_FLAGS.has(arg)) {
      i++
      continue
    }
    if (PKG_MANAGER_VALUE_FLAGS.has(arg)) {
      i += 2
      continue
    }
    const eq = arg.indexOf('=')
    if (eq !== -1 && PKG_MANAGER_VALUE_FLAGS.has(arg.slice(0, eq))) {
      i++
      continue
    }
    return false
  }
  const sub = args[i]
  if (!sub) return true
  if (SAFE_PKG_MANAGER_SUBCOMMANDS.has(sub)) return true
  if (sub === 'exec') {
    let next = i + 1
    if (args[next] === '--') next++
    const inner = args.slice(next)
    return (
      inner.length > 0 && depth < MAX_PARSE_DEPTH && !clauseCanProduceGitEvent(inner, depth + 1)
    )
  }
  if (sub === 'run' || sub === 'run-script') {
    const script = args[i + 1]
    return script !== undefined && SAFE_PACKAGE_SCRIPT_RE.test(script)
  }
  return SAFE_PACKAGE_SCRIPT_RE.test(sub)
}

function isSafePkgExecCommand(args: readonly string[], depth: number): boolean {
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const arg = args[i]!
    if (arg === '--') {
      i++
      break
    }
    if (
      arg === '-y' ||
      arg === '--yes' ||
      arg === '--no' ||
      arg === '--no-install' ||
      arg === '-q' ||
      arg === '--silent'
    ) {
      i++
      continue
    }
    if (arg === '-p' || arg === '--package') {
      i += 2
      continue
    }
    if (arg.startsWith('--package=')) {
      i++
      continue
    }
    return false
  }
  const inner = args.slice(i)
  return inner.length > 0 && depth < MAX_PARSE_DEPTH && !clauseCanProduceGitEvent(inner, depth + 1)
}

function clauseCanProduceGitEvent(rawWords: readonly string[], depth: number): boolean {
  let words = rawWords
  for (;;) {
    while (
      words.length > 0 &&
      (LEADING_SHELL_KEYWORDS.has(words[0]!) || ENV_ASSIGNMENT.test(words[0]!))
    ) {
      words = words.slice(1)
    }
    if (words.length === 0) return false
    const rawHead = words[0]!
    if (!isAllowedCommandPath(rawHead)) return true
    const head = commandBaseName(rawHead)
    const rest = words.slice(1)
    const unwrapped = unwrapCommandWrapper(head, rest)
    if (unwrapped === null) return head !== 'command'
    if (unwrapped !== undefined) {
      words = unwrapped
      continue
    }
    if (POSIX_SHELLS.has(head) || POWERSHELLS.has(head)) {
      if (depth >= MAX_PARSE_DEPTH) return true
      const inline = shellInlineScript(head, rest)
      return inline === null ? true : commandCanProduceGitEvent(inline, depth + 1)
    }
    if (SAFE_NON_GIT_COMMANDS.has(head)) return false
    if (SAFE_FILE_MUTATION_COMMANDS.has(head)) return rest.some(isGitDirPath)
    if (head === 'find') return rest.some((arg) => FIND_EXEC_FLAGS.has(arg))
    if (head === 'sed') return rest.some((arg) => isGitDirPath(arg) || SED_EXEC_EXPR.test(arg))
    if (AWK_COMMANDS.has(head)) {
      return rest.some((arg) => isGitDirPath(arg) || AWK_UNSAFE_EXPR.test(arg))
    }
    if (head === 'git') return !isReadOnlyGitCommand(rest)
    if (head === 'gh') return !isReadOnlyGhCommand(rest)
    if (head === 'glab') return !isReadOnlyGlabCommand(rest)
    if (head === 'cargo') {
      const sub = rest[0]?.startsWith('+') ? rest[1] : rest[0]
      return sub === undefined || !CARGO_SAFE_SUBCOMMANDS.has(sub)
    }
    if (head === 'go') {
      const sub = rest[0]
      if (sub === 'mod') return !GO_SAFE_MOD_SUBCOMMANDS.has(rest[1] ?? '')
      return sub === undefined || !GO_SAFE_SUBCOMMANDS.has(sub)
    }
    if (PKG_MANAGERS.has(head)) return !isSafePackageManagerCommand(rest, depth)
    if (PKG_EXEC_WRAPPERS.has(head)) return !isSafePkgExecCommand(rest, depth)
    if (head === 'python' || head === 'python3') return !isSafePythonCommand(rest)
    if (head === 'node') return !isSafeNodeCommand(rest)
    return true
  }
}

/**
 * Whether a shell command may produce a git session event (`branch`, `commit`, `push`, or
 * `pull_request`). Returns `false` only for known non-mutating or non-VCS commands; unknown
 * commands, scripts, git writes, and PR creation commands conservatively return `true`.
 */
export function commandCanProduceGitEvent(command: string, depth = 0): boolean {
  if (depth > MAX_PARSE_DEPTH || command.trim() === '') return true
  const { clauses, substitutions, incomplete, touchesGitDir } = parseShellClauses(command)
  if (incomplete || touchesGitDir) return true
  if (clauses.some((words) => clauseCanProduceGitEvent(words, depth))) return true
  if (substitutions.length > 0) {
    if (depth >= MAX_PARSE_DEPTH) return true
    if (substitutions.some((sub) => commandCanProduceGitEvent(sub, depth + 1))) return true
  }
  return false
}

/** Whether a completed or failed tool call may emit branch, commit, push, or PR session events. */
export function canToolProduceGitEvent(tool: ToolCallContext): boolean {
  if (tool.toolKind === 'edit' || tool.toolKind === 'delete' || tool.toolKind === 'move') {
    return false
  }
  if (tool.toolKind === 'execute') {
    if (canOpenPullRequest(tool)) return true
    const command = tool.rawInput?.trim() || tool.title?.trim() || ''
    return command === '' || commandCanProduceGitEvent(command)
  }
  return true
}

export interface EventInput {
  before: GitStatus
  after: GitStatus
  /** From `listNewCommits` between the two statuses, newest first. */
  newCommits: readonly NewCommit[]
  /** The tool's output, or an empty string for a tool that cannot open a pull request. */
  output: string
  /** Finished tool call metadata; required to emit an opened pull request event. */
  tool?: ToolCallContext
}

/** Branch, commit, push and pull request events, in the order they happen in a workflow. */
export function computeGitEvents({
  before,
  after,
  newCommits,
  output,
  tool,
}: EventInput): GitEventDraft[] {
  const events: GitEventDraft[] = []
  if (before.repo === null || after.repo === null || after.stale) return events

  // A switch from a detached head is not reported: a finished rebase looks the same.
  if (
    before.head.branch !== null &&
    after.head.branch !== null &&
    before.head.branch !== after.head.branch
  ) {
    events.push({ kind: 'git', event: 'branch', branch: after.head.branch })
  }

  if (newCommits.length > 0) {
    events.push({
      kind: 'git',
      event: 'commit',
      commits: newCommits.slice(0, MAX_LISTED_COMMITS),
      more: Math.max(0, newCommits.length - MAX_LISTED_COMMITS),
    })
  }

  const push = detectPush(before, after, newCommits)
  if (push) events.push({ kind: 'git', event: 'push', ...push })

  if (tool && canOpenPullRequest(tool)) {
    const url = extractPullRequestUrl(output, tool.toolKind === 'other')
    if (url) events.push({ kind: 'git', event: 'pull_request', url })
  }
  return events
}

function detectPush(
  before: GitStatus,
  after: GitStatus,
  newCommits: readonly NewCommit[],
): { upstream: string; count: number } | null {
  const upstream = after.upstream
  if (!upstream) return null

  if (before.head.branch !== after.head.branch) {
    // After a switch, the new branch's own upstream says nothing; only commits made
    // during the call that are already on the upstream were pushed by it.
    const made = new Set(newCommits.map((commit) => commit.oid))
    const count = after.commits.filter((commit) => commit.pushed && made.has(commit.oid)).length
    return count > 0 ? { upstream: upstream.name, count } : null
  }

  if (before.upstream?.name === upstream.name) {
    // Commits that were unpushed or made now, minus the ones still unpushed. This also
    // sees a commit that was pushed in the same call.
    const count = before.upstream.ahead + newCommits.length - upstream.ahead
    return count > 0 ? { upstream: upstream.name, count } : null
  }

  // The branch gained an upstream, which is a push even when no commit is listed.
  const published = after.commits.filter((commit) => commit.pushed).length
  return { upstream: upstream.name, count: published > 0 ? published : newCommits.length }
}
