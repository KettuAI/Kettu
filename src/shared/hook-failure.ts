// Parsing, summarizing, and formatting hook failure entries so long commands (such as Windows
// PowerShell hook invocations) and their exit codes, stderr, and stdout remain readable and
// expandable across agent mappers and the session timeline.

import {
  cutToolOutput,
  fenceToolOutput,
  isToolContentDigest,
  toolContentItems,
  type AnyToolContent,
  type ToolEntry,
} from './thread'

/** Safety cap for a hook failure title when an agent passes a massive inline script. */
const MAX_HOOK_TITLE_CHARS = 4096

/** Threshold above which a failed tool call's header title may truncate and needs an expandable body. */
export const FAILED_TITLE_EXPAND_CHARS = 50

const HOOK_FAILED_PREFIX_RE = /^Hook\s+failed(?:\s*\(([^()\r\n]+)\))?(?:\s*:\s*([\s\S]*))?$/i
const EVENT_HOOK_FAILED_RE = /^([A-Za-z][A-Za-z0-9_.-]+)\s+hook\s+failed(?:\s*:\s*([\s\S]*))?$/i
const REPEAT_SUFFIX_RE = /\s*\(\s*[×x](\d+)\s*\)\s*$/i
const KNOWN_HOOK_EVENTS = new Set([
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'Stop',
  'SubagentStart',
  'SubagentStop',
  'Notification',
  'PreCompact',
  'PermissionRequest',
  'PostModelSwitch',
  'Setup',
  'ConfigChange',
])
const INLINE_EVENT_PREFIX_RE = /^([A-Za-z][A-Za-z0-9_-]{1,47}):(?![\\/])([\s\S]+)$/
/** Events whose matcher is a name people choose, which may hold spaces or slashes as a command does. */
const NAMED_MATCHER_EVENTS = new Set([
  'SubagentStart',
  'SubagentStop',
  'FileChanged',
  'Elicitation',
  'ElicitationResult',
])
const PASCAL_EVENT_RE = /^[A-Z][a-zA-Z0-9]+$/
const EXIT_CODE_PATTERNS: readonly RegExp[] = [
  /\bexit(?:\s+code|_code)\s*[:=]\s*(-?\d+)\b/i,
  /\bexited\s+with\s+code\s+(-?\d+)\b/i,
  /\(\s*exit\s+(-?\d+)\s*\)/i,
]
const OCCURRENCES_RE = /^Occurrences:\s*(\d+)\b/im
const HOOK_META_RE = /^Hook:\s*([^\r\n]+)$/im
const COMMAND_META_RE = /^Command:[ \t]*(\S[^\r\n]*)$/im
const EVENT_WITH_MATCHER_RE = /^([A-Za-z][A-Za-z0-9_.-]*)(?:\s+\((.+)\)|:\s*(.+))$/

const POWERSHELL_EXE_RE = /^(?:pwsh(?:-preview)?|powershell)(?:\.exe)?$/i
const CMD_EXE_RE = /^cmd(?:\.exe)?$/i
const POSIX_SHELL_EXE_RE = /^(?:bash|sh|zsh|dash|fish)(?:\.exe)?$/i
const SCRIPT_EXT_RE = /\.(?:ps1|psm1|psd1|mjs|cjs|js|ts|mts|cts|py|cmd|bat|sh|zsh|bash|rb|pl)$/i
const QUOTED_SCRIPT_PATH_RE = /['"]([^'"]+?\.(?:ps1|psm1|mjs|cjs|js|ts|py|cmd|bat|sh))['"]/i
const SCRIPT_PATH_IN_EXPR_RE =
  /(?:^|[\s&'"(])((?:[A-Za-z]:[\\/]|\\\\|\/|\.\.?[\\/])?[^\s'"()|;&<>]+?\.(?:ps1|psm1|mjs|cjs|js|ts|py|cmd|bat|sh))(?:$|[\s'")|;&])/i

const PS_STANDALONE_FLAGS = new Set([
  '-nologo',
  '-nol',
  '-noprofile',
  '-nop',
  '-noninteractive',
  '-noni',
  '-noexit',
  '-noe',
  '-sta',
  '-mta',
  '-noprofileloadtime',
])

const PS_VALUE_FLAGS = new Set([
  '-executionpolicy',
  '-ep',
  '-ex',
  '-windowstyle',
  '-w',
  '-inputformat',
  '-if',
  '-outputformat',
  '-of',
  '-version',
  '-v',
  '-configurationname',
  '-workingdirectory',
  '-wd',
])

const CMD_SKIP_FLAGS = new Set(['/d', '/s', '/q', '/u', '/a', '/v:on', '/v:off', '/e:on', '/e:off'])
const POSIX_SKIP_FLAGS = new Set(['-l', '-i', '-e', '-u', '-x', '--noprofile', '--norc', '--login'])

const METADATA_LINE_RE =
  /^(?:Hook|Source|Exit code|Outcome|Occurrences|Command|Error|stderr|stdout|Output)\s*:/i

/** What ran a hook, each part null when the agent did not say it. */
export interface HookIdentity {
  hookEvent: string | null
  /** What the event matched, such as `startup` for SessionStart or a tool's name for PreToolUse. */
  hookMatcher: string | null
  command: string | null
}

export interface HookFailurePayload {
  hookEvent?: string | null
  hookMatcher?: string | null
  hookName?: string | null
  command?: string | null
  source?: string | null
  exitCode?: number | null
  stderr?: string | null
  stdout?: string | null
  output?: string | null
  error?: string | null
  outcome?: string | null
  repeatCount?: number | null
  /** Include the command inside the formatted Markdown body (useful when rawInput is unavailable). */
  includeCommand?: boolean
}

export interface ParsedHookFailureTitle {
  hookEvent: string | null
  hookMatcher?: string
  command: string | null
  repeatCount: number | null
}

export interface ParsedHookFailure {
  hookEvent: string | null
  hookMatcher: string | null
  /** Full untruncated hook command or target text, when known. */
  command: string | null
  /** Concise single-line command label for the timeline row header. */
  commandSummary: string | null
  exitCode: number | null
  repeatCount: number | null
  errorPreview: string | null
  hasExpandableDetail: boolean
}

export interface FailedToolFallbackDetails {
  /** Full hook command to render in a copyable Command section. */
  command: string | null
  /** Full tool title to render when a non-hook failed tool has a long title and no content. */
  titleDetail: string | null
  /** Extra rawInput text to render when not already shown in command or content. */
  rawInputDetail: string | null
}

function toLf(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether text after an event reads as a command line, not as the matcher agents put there. */
function looksLikeHookCommand(hookEvent: string, text: string): boolean {
  return !NAMED_MATCHER_EVENTS.has(hookEvent) && /[\s\\/]/.test(text)
}

/**
 * Tells a hook's event, matcher and command apart. Claude Code names a hook `Event:matcher`, or
 * only `Event` without a matcher, and sends no command; other agents may put the command there.
 */
export function describeHook(input: {
  hookEvent?: string | null
  hookName?: string | null
  hookMatcher?: string | null
  command?: string | null
}): HookIdentity {
  let hookEvent = nonEmptyString(input.hookEvent)
  let hookMatcher = nonEmptyString(input.hookMatcher)
  let command = nonEmptyString(input.command)
  const hookName = nonEmptyString(input.hookName)
  if (hookName) {
    const colon = hookName.indexOf(':')
    const prefix = colon === -1 ? hookName : hookName.slice(0, colon)
    if (!hookEvent && KNOWN_HOOK_EVENTS.has(prefix)) hookEvent = prefix
    if (hookEvent && prefix === hookEvent) {
      const detail = colon === -1 ? null : nonEmptyString(hookName.slice(colon + 1))
      if (detail && looksLikeHookCommand(hookEvent, detail)) command ??= detail
      else if (detail !== command) hookMatcher ??= detail
    } else if (/[\s\\/]/.test(hookName)) {
      command ??= hookName
    }
  }
  return { hookEvent, hookMatcher: hookEvent ? hookMatcher : null, command }
}

function splitEventMatcher(text: string): { hookEvent: string; hookMatcher: string | null } {
  const match = EVENT_WITH_MATCHER_RE.exec(text)
  if (!match) return { hookEvent: text, hookMatcher: null }
  return { hookEvent: match[1]!, hookMatcher: nonEmptyString(match[2] ?? match[3]) }
}

function pathBaseName(filePath: string): string {
  const cleaned = filePath.replace(/[\\/]+$/, '')
  if (!cleaned) return filePath
  const sep = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  return sep >= 0 ? cleaned.slice(sep + 1) : cleaned
}

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

function looksTruncated(value: string): boolean {
  const trimmed = value.trimEnd()
  return trimmed.endsWith('…') || trimmed.endsWith('...')
}

/**
 * Splits a single command line into tokens while preserving quoted spans and Windows backslashes.
 * Keeps starting character offsets so callers can slice the exact remainder after `-Command` / `/c`.
 */
function tokenizeWithOffsets(command: string): { text: string; raw: string; start: number }[] {
  const tokens: { text: string; raw: string; start: number }[] = []
  let i = 0
  const len = command.length
  while (i < len) {
    while (i < len && /\s/.test(command[i]!)) i++
    if (i >= len) break
    const start = i
    let text = ''
    let quote: '"' | "'" | null = null
    while (i < len) {
      const ch = command[i]!
      if (quote === null) {
        if (/\s/.test(ch)) break
        if (ch === '"' || ch === "'") {
          quote = ch
          i++
          continue
        }
        text += ch
        i++
        continue
      }
      if (quote === "'") {
        if (ch === "'") {
          if (command[i + 1] === "'") {
            text += "'"
            i += 2
            continue
          }
          quote = null
          i++
          continue
        }
        text += ch
        i++
        continue
      }
      // Inside double quotes: preserve Windows path backslashes unless escaping a quote mid-string.
      if (ch === '`' && command[i + 1] === '"') {
        text += '"'
        i += 2
        continue
      }
      if (ch === '\\' && command[i + 1] === '"') {
        const after = command[i + 2]
        if (after !== undefined && !/\s/.test(after)) {
          text += '"'
          i += 2
          continue
        }
      }
      if (ch === '"') {
        if (command[i + 1] === '"') {
          text += '"'
          i += 2
          continue
        }
        quote = null
        i++
        continue
      }
      text += ch
      i++
    }
    tokens.push({ text, raw: command.slice(start, i), start })
  }
  return tokens
}

function extractInlineScriptBasename(expr: string): string | null {
  const quoted = QUOTED_SCRIPT_PATH_RE.exec(expr)
  if (quoted) {
    const base = pathBaseName(quoted[1]!)
    if (base !== '') return base
  }
  const match = SCRIPT_PATH_IN_EXPR_RE.exec(expr)
  if (!match) return null
  const base = pathBaseName(match[1]!)
  return base !== '' ? base : null
}

/**
 * Produces a concise one-line summary for a hook command, skipping noisy Windows PowerShell /
 * shell bootstrap flags (`-NoProfile -NonInteractive -ExecutionPolicy Bypass ...`) so the actual
 * script or command remains visible in the timeline header.
 */
export function summarizeHookCommand(command: string): string {
  const line = command.replace(/\s+/g, ' ').trim()
  if (!line) return ''
  const tokens = tokenizeWithOffsets(line)
  if (tokens.length === 0) return line
  const exe = pathBaseName(tokens[0]!.text)

  if (POWERSHELL_EXE_RE.test(exe)) {
    let i = 1
    while (i < tokens.length) {
      const token = tokens[i]!.text
      const lower = token.toLowerCase()
      if (looksTruncated(token) && token.startsWith('-')) {
        // Upstream already truncated inside wrapper flags (e.g. `-NonInterac…`): keep the raw text.
        return line
      }
      if (PS_STANDALONE_FLAGS.has(lower)) {
        i++
        continue
      }
      if (PS_VALUE_FLAGS.has(lower)) {
        i += 2
        continue
      }
      if (lower === '-file' || lower === '-f') {
        const target = tokens[i + 1]?.text
        if (target) return `${exe} · ${pathBaseName(target)}`
        break
      }
      if (lower === '-encodedcommand' || lower === '-enc' || lower === '-ec' || lower === '-e') {
        return `${exe} -EncodedCommand`
      }
      if (lower === '-command' || lower === '-c') {
        const next = tokens[i + 1]
        if (!next) break
        const rest = stripOuterQuotes(line.slice(next.start))
        if (!rest) break
        const script = extractInlineScriptBasename(rest)
        return script ? `${exe} · ${script}` : `${exe} · ${rest}`
      }
      if (lower.startsWith('-')) {
        // Unknown flag: skip if followed by more tokens, else stop and show raw.
        i++
        continue
      }
      const rest = stripOuterQuotes(line.slice(tokens[i]!.start))
      if (!rest) break
      const script = SCRIPT_EXT_RE.test(token)
        ? pathBaseName(token)
        : extractInlineScriptBasename(rest)
      return script ? `${exe} · ${script}` : `${exe} · ${rest}`
    }
    return line
  }

  if (CMD_EXE_RE.test(exe)) {
    let i = 1
    while (i < tokens.length) {
      const lower = tokens[i]!.text.toLowerCase()
      if (CMD_SKIP_FLAGS.has(lower)) {
        i++
        continue
      }
      if (lower === '/c' || lower === '/k') {
        const next = tokens[i + 1]
        if (!next) break
        const rest = stripOuterQuotes(line.slice(next.start))
        if (!rest) break
        const script = extractInlineScriptBasename(rest)
        return script ? `${exe} · ${script}` : `${exe} · ${rest}`
      }
      break
    }
    return line
  }

  if (POSIX_SHELL_EXE_RE.test(exe)) {
    let i = 1
    while (i < tokens.length) {
      const lower = tokens[i]!.text.toLowerCase()
      if (POSIX_SKIP_FLAGS.has(lower)) {
        i++
        continue
      }
      if (lower === '-c' || lower === '-lc' || lower === '-cl') {
        const next = tokens[i + 1]
        if (!next) break
        const rest = stripOuterQuotes(line.slice(next.start))
        if (!rest) break
        const script = extractInlineScriptBasename(rest)
        return script ? `${exe} · ${script}` : `${exe} · ${rest}`
      }
      break
    }
    return line
  }

  // Direct interpreter + script invocation (e.g. `node "C:\Users\...\hooks\guard.mjs"`).
  if (tokens.length >= 2) {
    const second = tokens[1]!.text
    if (SCRIPT_EXT_RE.test(second) && (second.includes('/') || second.includes('\\'))) {
      return `${exe} · ${pathBaseName(second)}`
    }
  }

  return line
}

/**
 * Parses a hook failure title such as `Hook failed: powershell.exe ...`,
 * `Hook failed (PreToolUse: Bash): ...`, or `PreToolUse hook failed: ...`.
 */
export function parseHookFailureTitle(title: string): ParsedHookFailureTitle | null {
  const trimmed = title.trim()
  if (!trimmed) return null

  let repeatCount: number | null = null
  let withoutRepeat = trimmed
  const repeatMatch = REPEAT_SUFFIX_RE.exec(trimmed)
  if (repeatMatch) {
    const parsed = Number(repeatMatch[1])
    if (Number.isInteger(parsed) && parsed > 1) {
      repeatCount = parsed
      withoutRepeat = trimmed.slice(0, repeatMatch.index).trimEnd()
    }
  }

  let hookEvent: string | null
  let hookMatcher: string | null = null
  let remainder: string | null

  const direct = HOOK_FAILED_PREFIX_RE.exec(withoutRepeat)
  if (direct) {
    const named = nonEmptyString(direct[1])
    const split = named ? splitEventMatcher(named) : null
    hookEvent = split?.hookEvent ?? null
    hookMatcher = split?.hookMatcher ?? null
    remainder = nonEmptyString(direct[2])
  } else {
    const prefixed = EVENT_HOOK_FAILED_RE.exec(withoutRepeat)
    if (!prefixed) return null
    hookEvent = nonEmptyString(prefixed[1])
    remainder = nonEmptyString(prefixed[2])
  }

  if (!hookEvent && remainder) {
    const inline = INLINE_EVENT_PREFIX_RE.exec(remainder)
    if (inline) {
      const candidateEvent = inline[1]!
      const rawAfterColon = inline[2]!
      const isKnown = KNOWN_HOOK_EVENTS.has(candidateEvent)
      const isTightPascal = PASCAL_EVENT_RE.test(candidateEvent) && /^\S/.test(rawAfterColon)
      const candidateRest = rawAfterColon.trim()
      if ((isKnown || isTightPascal) && candidateRest) {
        hookEvent = candidateEvent
        if (isKnown && !looksLikeHookCommand(candidateEvent, candidateRest)) {
          hookMatcher = candidateRest
          remainder = null
        } else {
          remainder = candidateRest
        }
      }
    }
  }

  return {
    hookEvent,
    ...(hookMatcher ? { hookMatcher } : {}),
    command: remainder,
    repeatCount,
  }
}

function matcherField(raw: Record<string, unknown>): string | null {
  return (
    nonEmptyString(raw.hookMatcher) ??
    nonEmptyString(raw.hook_matcher) ??
    nonEmptyString(raw.matcher)
  )
}

/** Extracts structured fields from a tool entry's `rawInput` string (plain command or JSON). */
function parseHookRawInput(
  rawInput: string | undefined,
): HookIdentity & { /** The input names its command as one. */ explicit: boolean } {
  const none = { command: null, hookEvent: null, hookMatcher: null, explicit: false }
  if (!rawInput) return none
  const trimmed = rawInput.trim()
  if (!trimmed) return none
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (isRecord(parsed)) {
        const command =
          nonEmptyString(parsed.command) ??
          (Array.isArray(parsed.command) &&
          parsed.command.every((part): part is string => typeof part === 'string')
            ? nonEmptyString(parsed.command.join(' '))
            : null) ??
          nonEmptyString(parsed.hook_command) ??
          nonEmptyString(parsed.hookCommand)
        const hookEvent =
          nonEmptyString(parsed.hook_event) ??
          nonEmptyString(parsed.hookEvent) ??
          nonEmptyString(parsed.hook_event_name) ??
          nonEmptyString(parsed.hookEventName) ??
          nonEmptyString(parsed.event)
        const hook = describeHook({
          hookEvent,
          hookName: nonEmptyString(parsed.hook_name) ?? nonEmptyString(parsed.hookName),
          hookMatcher: matcherField(parsed),
          command,
        })
        return { ...hook, explicit: hook.command !== null }
      }
    } catch {
      // Treat non-JSON rawInput as a plain command string.
    }
  }
  return { ...none, command: trimmed }
}

/** Extracts an exit code from a title or tool content items, when present. */
export function extractHookExitCode(
  title: string | null | undefined,
  content?: readonly AnyToolContent[],
): number | null {
  const sources: string[] = []
  if (content) {
    for (const item of content) {
      if (item.type === 'markdown' && item.markdown) sources.push(item.markdown)
    }
  }
  if (title) sources.push(title)
  for (const text of sources) {
    for (const pattern of EXIT_CODE_PATTERNS) {
      const match = pattern.exec(text)
      if (!match) continue
      const parsed = Number(match[1])
      if (Number.isInteger(parsed)) return parsed
    }
  }
  return null
}

/** Extracts the first meaningful diagnostic error line from tool content (preferring `stderr:` / `Error:`). */
export function extractHookErrorPreview(content: readonly AnyToolContent[]): string | null {
  const markdowns = content
    .filter(
      (item): item is Extract<AnyToolContent, { type: 'markdown' }> =>
        item.type === 'markdown' && item.markdown.trim() !== '',
    )
    .map((item) => toLf(item.markdown))
  if (markdowns.length === 0) return null

  const firstMeaningfulInLines = (lines: readonly string[]): string | null => {
    for (const raw of lines) {
      const line = raw.replace(/\s+/g, ' ').trim()
      if (!line) continue
      if (line.startsWith('```')) continue
      if (METADATA_LINE_RE.test(line)) continue
      return line
    }
    return null
  }

  // First pass: prefer explicit `stderr:` or `Error:` sections.
  for (const md of markdowns) {
    const lines = md.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim()
      const inlineErr = /^(?:\*\*)?(?:stderr|Error)(?:\*\*)?\s*:\s*(.+)$/i.exec(trimmed)
      if (inlineErr) {
        const inlineValue = inlineErr[1]!.replace(/\s+/g, ' ').trim()
        if (inlineValue && !inlineValue.startsWith('```')) return inlineValue
      }
      if (/^(?:\*\*)?(?:stderr|Error)(?:\*\*)?\s*:\s*$/i.test(trimmed)) {
        const found = firstMeaningfulInLines(lines.slice(i + 1))
        if (found) return found
      }
    }
  }

  // Second pass: first non-metadata content line outside a `Command:` block.
  for (const md of markdowns) {
    const lines = md.split('\n')
    let skipCommandBlock = false
    let inSkippedFence = false
    for (const raw of lines) {
      const line = raw.replace(/\s+/g, ' ').trim()
      if (inSkippedFence) {
        if (line.startsWith('```')) {
          inSkippedFence = false
          skipCommandBlock = false
        }
        continue
      }
      if (/^(?:\*\*)?Command(?:\*\*)?\s*:\s*$/i.test(line)) {
        skipCommandBlock = true
        continue
      }
      if (skipCommandBlock) {
        if (!line) continue
        if (line.startsWith('```')) {
          inSkippedFence = true
          continue
        }
        skipCommandBlock = false
      }
      if (!line || line.startsWith('```') || METADATA_LINE_RE.test(line)) continue
      return line
    }
  }
  return null
}

function extractContentHookMeta(content: readonly AnyToolContent[]): {
  hookEvent: string | null
  hookMatcher: string | null
  /** A command `formatHookFailureMarkdown` wrote out because it could pass for a matcher. */
  command: string | null
  repeatCount: number | null
} {
  let hookEvent: string | null = null
  let hookMatcher: string | null = null
  let command: string | null = null
  let repeatCount: number | null = null
  for (const item of content) {
    if (item.type !== 'markdown') continue
    if (!hookEvent) {
      const match = HOOK_META_RE.exec(item.markdown)
      if (match) {
        const split = splitEventMatcher(match[1]!.trim())
        hookEvent = split.hookEvent
        hookMatcher = split.hookMatcher
        const head = item.markdown.trimStart().split(/\r?\n\r?\n/, 1)[0]!
        command = nonEmptyString(COMMAND_META_RE.exec(head)?.[1])
      }
    }
    if (repeatCount === null) {
      const occ = OCCURRENCES_RE.exec(item.markdown)
      if (occ) {
        const parsed = Number(occ[1])
        if (Number.isInteger(parsed) && parsed > 1) repeatCount = parsed
      }
    }
  }
  return { hookEvent, hookMatcher, command, repeatCount }
}

/**
 * Inspects a tool entry and returns structured hook-failure presentation metadata when the entry
 * represents a hook failure; returns null for ordinary tool calls.
 */
export function parseHookFailureEntry(
  entry: Pick<ToolEntry, 'title' | 'rawInput'> &
    Partial<Pick<ToolEntry, 'status' | 'content' | 'toolKind'>>,
): ParsedHookFailure | null {
  const parsedTitle = parseHookFailureTitle(entry.title)
  if (!parsedTitle) return null

  const content = entry.content ? toolContentItems(entry as ToolEntry) : []
  const fromRaw = parseHookRawInput(entry.rawInput)
  const fromContent = extractContentHookMeta(content)

  const hookEvent = parsedTitle.hookEvent ?? fromRaw.hookEvent ?? fromContent.hookEvent
  let hookMatcher = parsedTitle.hookMatcher ?? fromRaw.hookMatcher ?? fromContent.hookMatcher
  const repeatCount = parsedTitle.repeatCount ?? fromContent.repeatCount

  // Prefer the untruncated command from rawInput whenever title was truncated or shorter.
  let command = parsedTitle.command
  if (fromRaw.command) {
    if (!command || looksTruncated(command) || fromRaw.command.length > command.length) {
      command = fromRaw.command
    }
  }
  // If rawInput itself carried `Event:command`, strip the redundant event prefix.
  if (command && hookEvent && command.startsWith(`${hookEvent}:`)) {
    const stripped = command.slice(hookEvent.length + 1).trim()
    if (stripped) command = stripped
  }

  // Threads saved before the matcher was kept apart hold it, or the event alone, as the command.
  const mayHoldMatcher =
    !parsedTitle.hookMatcher &&
    !fromRaw.explicit &&
    !fromContent.command &&
    (fromContent.hookEvent !== null || content.some(isToolContentDigest))
  if (command && hookEvent && mayHoldMatcher && !looksLikeHookCommand(hookEvent, command)) {
    if (command !== hookEvent) hookMatcher ??= command
    command = null
  }

  const commandSummary = command ? summarizeHookCommand(command) : null
  const exitCode = extractHookExitCode(entry.title, content)
  const errorPreview = extractHookErrorPreview(content)

  const hasExpandableDetail = Boolean(
    command ||
    (entry.rawInput && entry.rawInput.trim() !== '') ||
    content.length > 0 ||
    entry.title.trim() !== '',
  )

  return {
    hookEvent,
    hookMatcher,
    command,
    commandSummary,
    exitCode,
    repeatCount,
    errorPreview,
    hasExpandableDetail,
  }
}

/**
 * Concise single-line summary for the timeline header beside the "Hook failed" label, starting with
 * `name`: the event and matcher in the reader's language, or null when the agent named no event.
 */
export function hookFailureSummary(hook: ParsedHookFailure, name: string | null): string {
  const { command, commandSummary, exitCode, repeatCount, errorPreview } = hook
  const parts: string[] = []
  if (name) parts.push(name)
  if (commandSummary) parts.push(commandSummary)
  if (exitCode !== null) parts.push(`exit ${exitCode}`)
  if (repeatCount !== null && repeatCount > 1) parts.push(`×${repeatCount}`)
  if (errorPreview && errorPreview !== commandSummary && errorPreview !== command) {
    parts.push(errorPreview)
  }
  return parts.join(' · ')
}

/**
 * Whether a tool entry should be expandable even when `entry.content` is empty: true for hook
 * failures and for any failed tool call with a long/multiline title or rawInput.
 */
export function toolHasExpandableFailureDetail(
  entry: Pick<ToolEntry, 'title' | 'status' | 'rawInput' | 'content' | 'toolKind'>,
): boolean {
  const hook = parseHookFailureEntry(entry)
  if (hook?.hasExpandableDetail) return true
  if (entry.status !== 'failed') return false
  if (entry.title.length > FAILED_TITLE_EXPAND_CHARS || entry.title.includes('\n')) return true
  return typeof entry.rawInput === 'string' && entry.rawInput.trim() !== ''
}

/**
 * Computes fallback detail sections to render inside `ToolBody` for hook failures and failed
 * non-execute tools so the full untruncated command, title, or rawInput can always be read & copied.
 */
export function failedToolFallbackDetails(
  entry: Pick<ToolEntry, 'title' | 'status' | 'rawInput' | 'content' | 'toolKind'>,
): FailedToolFallbackDetails {
  const hook = parseHookFailureEntry(entry)
  const rawInput = typeof entry.rawInput === 'string' ? entry.rawInput.trim() : ''
  if (hook) {
    const { command } = hook
    // Plain input is the command, or in older threads the matcher the header already names.
    const shown = rawInput === command || (command === null && !rawInput.startsWith('{'))
    const rawInputDetail = rawInput && !shown && rawInput !== entry.title.trim() ? rawInput : null
    return { command, titleDetail: null, rawInputDetail }
  }
  if (entry.status !== 'failed') {
    return { command: null, titleDetail: null, rawInputDetail: null }
  }
  const hasContent = entry.content.length > 0
  const titleDetail =
    !hasContent && (entry.title.length > FAILED_TITLE_EXPAND_CHARS || entry.title.includes('\n'))
      ? entry.title
      : null
  const rawInputDetail =
    !hasContent && rawInput && rawInput !== entry.title.trim() ? rawInput : null
  return { command: null, titleDetail, rawInputDetail }
}

/**
 * Formats a hook failure's canonical `ToolEntry.title`, preserving the full hook command rather
 * than truncating after boilerplate PowerShell flags.
 */
export function formatHookFailureTitle(input: {
  hookEvent?: string | null
  hookMatcher?: string | null
  command?: string | null
  repeatCount?: number | null
}): string {
  const event = nonEmptyString(input.hookEvent)
  const matcher = nonEmptyString(input.hookMatcher)
  const detail = nonEmptyString(input.command)
  // A matcher the title's parentheses cannot hold stays in the body's `Hook:` line.
  const named = matcher && !/[()\r\n]/.test(matcher) ? `${event}: ${matcher}` : event
  const prefix = event ? `Hook failed (${named})` : 'Hook failed'
  const repeat =
    typeof input.repeatCount === 'number' &&
    Number.isInteger(input.repeatCount) &&
    input.repeatCount > 1
      ? ` (×${input.repeatCount})`
      : ''
  if (!detail) return `${prefix}${repeat}`
  const oneLine = detail.replace(/\s+/g, ' ').trim()
  const maxDetail = Math.max(64, MAX_HOOK_TITLE_CHARS - prefix.length - repeat.length - 2)
  const clipped = oneLine.length > maxDetail ? `${oneLine.slice(0, maxDetail - 1)}…` : oneLine
  return `${prefix}: ${clipped}${repeat}`
}

/**
 * Formats structured hook failure details into Markdown, keeping stderr first and preserving
 * exit code, hook event/source, stdout, and error messages without truncating away stderr.
 */
export function formatHookFailureMarkdown(payload: HookFailurePayload): string {
  const sections: string[] = []
  const meta: string[] = []

  const hookEvent = nonEmptyString(payload.hookEvent)
  const command = nonEmptyString(payload.command)
  const hookMatcher = nonEmptyString(payload.hookMatcher)
  let hookName = nonEmptyString(payload.hookName)
  if (hookName && hookEvent && `${hookName}:`.startsWith(`${hookEvent}:`)) hookName = null
  if (hookName && command && hookName === command) {
    hookName = null
  }

  if (hookEvent && hookMatcher) meta.push(`Hook: ${hookEvent} (${hookMatcher})`)
  else if (hookEvent && hookName) meta.push(`Hook: ${hookEvent} (${hookName})`)
  else if (hookEvent) meta.push(`Hook: ${hookEvent}`)
  else if (hookName) meta.push(`Hook: ${hookName}`)

  // A one-word command could pass for a matcher when the entry is read back, so name it as one.
  if (
    command &&
    hookEvent &&
    !payload.includeCommand &&
    !looksLikeHookCommand(hookEvent, command)
  ) {
    meta.push(`Command: ${command}`)
  }

  const source = nonEmptyString(payload.source)
  if (source) meta.push(`Source: ${source}`)

  if (typeof payload.exitCode === 'number' && Number.isFinite(payload.exitCode)) {
    meta.push(`Exit code: ${payload.exitCode}`)
  }

  const outcome = nonEmptyString(payload.outcome)
  if (outcome) meta.push(`Outcome: ${outcome}`)

  if (
    typeof payload.repeatCount === 'number' &&
    Number.isInteger(payload.repeatCount) &&
    payload.repeatCount > 1
  ) {
    meta.push(`Occurrences: ${payload.repeatCount} consecutive failures`)
  }

  if (meta.length > 0) sections.push(meta.join('\n'))

  if (payload.includeCommand && command) {
    sections.push(`Command:\n${fenceToolOutput(cutToolOutput(toLf(command)))}`)
  }

  const stderr = nonEmptyString(payload.stderr)
  const stdout = nonEmptyString(payload.stdout)
  const output = nonEmptyString(payload.output)
  const error = nonEmptyString(payload.error)

  if (error && error !== stderr) {
    const cleanError = cutToolOutput(toLf(error))
    sections.push(
      cleanError.includes('\n') ? `Error:\n${fenceToolOutput(cleanError)}` : `Error: ${cleanError}`,
    )
  }

  if (stderr) {
    sections.push(`stderr:\n${fenceToolOutput(cutToolOutput(toLf(stderr)))}`)
  }

  if (stdout && stdout !== stderr) {
    sections.push(`stdout:\n${fenceToolOutput(cutToolOutput(toLf(stdout)))}`)
  }

  if (output && output !== stderr && output !== stdout && output !== error) {
    sections.push(`Output:\n${fenceToolOutput(cutToolOutput(toLf(output)))}`)
  }

  return sections.join('\n\n')
}

function errorFieldText(value: unknown): string | null {
  const direct = nonEmptyString(value)
  if (direct) return direct
  if (isRecord(value)) {
    return (
      nonEmptyString(value.message) ??
      nonEmptyString(value.detail) ??
      nonEmptyString(value.error) ??
      nonEmptyString(value.reason)
    )
  }
  return null
}

function numericExitCode(raw: Record<string, unknown>): number | null {
  for (const key of ['exitCode', 'exit_code', 'statusCode', 'status_code'] as const) {
    const value = raw[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  if (typeof raw.code === 'number' && Number.isFinite(raw.code)) return raw.code
  return null
}

/** Extracts a command string from an ACP `rawOutput` object, when present. */
export function rawOutputHookCommand(rawOutput: unknown): string | null {
  if (!isRecord(rawOutput)) return null
  const direct = nonEmptyString(rawOutput.command)
  if (direct) return direct
  if (
    Array.isArray(rawOutput.command) &&
    rawOutput.command.every((part): part is string => typeof part === 'string')
  ) {
    return nonEmptyString(rawOutput.command.join(' '))
  }
  return null
}

/**
 * Extracts readable failure details from an ACP `rawOutput` payload when a failed tool call
 * omitted `content`, preserving exit codes, stderr, stdout, hook metadata, and error text.
 */
export function formatRawToolFailureOutput(
  rawOutput: unknown,
  options?: { includeCommand?: boolean },
): string | null {
  if (rawOutput === null || rawOutput === undefined) return null
  if (typeof rawOutput === 'string') {
    const trimmed = rawOutput.trim()
    return trimmed ? cutToolOutput(toLf(trimmed)) : null
  }
  if (!isRecord(rawOutput)) return null

  if (rawOutput.type === 'text' && typeof rawOutput.text === 'string') {
    const trimmed = rawOutput.text.trim()
    return trimmed ? cutToolOutput(toLf(trimmed)) : null
  }

  if (Array.isArray(rawOutput.content)) {
    const parts: string[] = []
    for (const item of rawOutput.content) {
      if (!isRecord(item)) continue
      if (item.type === 'text' && typeof item.text === 'string' && item.text.trim() !== '') {
        parts.push(item.text)
      } else if (item.type === 'content' && isRecord(item.content)) {
        if (
          item.content.type === 'text' &&
          typeof item.content.text === 'string' &&
          item.content.text.trim() !== ''
        ) {
          parts.push(item.content.text)
        }
      }
    }
    const joined = parts.join('\n').trim()
    if (joined) return cutToolOutput(toLf(joined))
  }

  const stderr = nonEmptyString(rawOutput.stderr)
  const stdout = nonEmptyString(rawOutput.stdout)
  const output =
    nonEmptyString(rawOutput.output) ??
    nonEmptyString(rawOutput.result) ??
    nonEmptyString(rawOutput.text)
  const error =
    errorFieldText(rawOutput.error) ??
    nonEmptyString(rawOutput.errorMessage) ??
    nonEmptyString(rawOutput.message) ??
    nonEmptyString(rawOutput.reason) ??
    nonEmptyString(rawOutput.detail) ??
    nonEmptyString(rawOutput.details)
  const exitCode = numericExitCode(rawOutput)
  const namedEvent =
    nonEmptyString(rawOutput.hookEvent) ??
    nonEmptyString(rawOutput.hook_event) ??
    nonEmptyString(rawOutput.hookEventName) ??
    nonEmptyString(rawOutput.hook_event_name) ??
    nonEmptyString(rawOutput.event)
  const hookName = nonEmptyString(rawOutput.hookName) ?? nonEmptyString(rawOutput.hook_name)
  const { hookEvent, hookMatcher, command } = describeHook({
    hookEvent: namedEvent,
    hookName,
    hookMatcher: matcherField(rawOutput),
    command: rawOutputHookCommand(rawOutput),
  })
  const source =
    nonEmptyString(rawOutput.source) ??
    nonEmptyString(rawOutput.hookSource) ??
    nonEmptyString(rawOutput.hook_source)
  const outcome = nonEmptyString(rawOutput.outcome)

  const hasStructured = Boolean(
    stderr ||
    stdout ||
    output ||
    error ||
    exitCode !== null ||
    hookEvent ||
    hookName ||
    command ||
    source ||
    outcome,
  )
  if (hasStructured) {
    // When only a plain error/output message exists with no process/hook metadata, return it directly.
    if (
      !stderr &&
      !stdout &&
      exitCode === null &&
      !hookEvent &&
      !hookName &&
      !command &&
      !source &&
      !outcome
    ) {
      const plain = error ?? output
      if (plain) return cutToolOutput(toLf(plain))
    }
    const formatted = formatHookFailureMarkdown({
      hookEvent,
      hookMatcher,
      hookName,
      command,
      source,
      exitCode,
      stderr,
      stdout,
      output,
      error,
      outcome,
      includeCommand: options?.includeCommand ?? Boolean(command),
    })
    if (formatted) return formatted
  }

  const keys = Object.keys(rawOutput)
  if (keys.length === 0) return null
  if (keys.length === 1 && keys[0] === 'metadata') return null
  try {
    const serialized = JSON.stringify(rawOutput, null, 2)
    if (!serialized || serialized === '{}') return null
    return fenceToolOutput(cutToolOutput(toLf(serialized)))
  } catch {
    return null
  }
}
