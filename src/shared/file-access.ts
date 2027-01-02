// macOS file access permission request protocol, protected-location classifier, EPERM detector,
// and reopen-recovery manifest shared across main, agent-host, and renderer.

import type { ThreadEntry, ToolEntry } from './thread'

export const FILE_ACCESS_TOOL = 'request_file_access'
export const FILE_ACCESS_TOOL_NAMES = [FILE_ACCESS_TOOL] as const

export function isFileAccessToolName(name: string): boolean {
  return name === FILE_ACCESS_TOOL
}

/** How long `request_file_access` waits for the user before returning `declined`. */
export const FILE_ACCESS_WAIT_MS = 5 * 60_000

/** How often Kettu probes Full Disk Access from a fresh child process while waiting. */
export const FILE_ACCESS_POLL_MS = 1_500

/** Maximum paths accepted in one `request_file_access` call. */
export const FILE_ACCESS_MAX_PATHS = 20

/** One-shot file written before quitting/reopening while waiting for Full Disk Access. */
export const FILE_ACCESS_REOPEN_FILE = 'file-access-reopen.json'

/** Ignore stale reopen records older than 30 minutes. */
export const FILE_ACCESS_REOPEN_MAX_AGE_MS = 30 * 60_000

/** Tolerate minor wall-clock skew on reopen records. */
export const FILE_ACCESS_REOPEN_FUTURE_SKEW_MS = 60_000

export type FileAccessMode = 'read' | 'write'

export function isFileAccessMode(value: unknown): value is FileAccessMode {
  return value === 'read' || value === 'write'
}

export type FileAccessOutcome = 'granted' | 'copied' | 'declined' | 'not_applicable'

export function isFileAccessOutcome(value: unknown): value is FileAccessOutcome {
  return (
    value === 'granted' || value === 'copied' || value === 'declined' || value === 'not_applicable'
  )
}

export type FileAccessStatus = 'granted' | 'denied' | 'unknown'

/** What fixes an agent start macOS blocked: restarting Kettu, or granting it access. */
export type StartAccessRecovery = 'restart' | 'settings'

export type SystemPermissionKind = 'full-disk-access' | 'accessibility' | 'screen-recording'

export function isSystemPermissionKind(value: unknown): value is SystemPermissionKind {
  return value === 'full-disk-access' || value === 'accessibility' || value === 'screen-recording'
}

export type FileAccessCategory =
  | 'other_app'
  | 'desktop'
  | 'documents'
  | 'downloads'
  | 'icloud'
  | 'volumes'
  | 'mail'
  | 'messages'
  | 'safari'
  | 'protected'

export interface FileAccessCopiedFile {
  originalPath: string
  copiedPath: string
  name: string
}

export function isFileAccessCopiedFile(value: unknown): value is FileAccessCopiedFile {
  if (typeof value !== 'object' || value === null) return false
  const o = value as Record<string, unknown>
  return (
    typeof o.originalPath === 'string' &&
    o.originalPath.length > 0 &&
    o.originalPath.length <= 4_096 &&
    typeof o.copiedPath === 'string' &&
    o.copiedPath.length > 0 &&
    o.copiedPath.length <= 4_096 &&
    typeof o.name === 'string' &&
    o.name.length > 0 &&
    o.name.length <= 512
  )
}

export interface ProtectedPathInfo {
  /** Expanded absolute path. */
  path: string
  /** File or folder basename. */
  name: string
  category: FileAccessCategory
  /** Recognized app name when inside another app's container (for example "WeChat"). */
  appName: string | null
  /** Short readable parent segments shown after the location label. */
  crumbs: string[]
  isDirectory: boolean
}

export interface FileAccessReopenItem {
  sessionId: string
  entryId: string
  paths: string[]
  access: FileAccessMode
  source: 'tool' | 'fallback'
}

export interface FileAccessReopenFile {
  version: 1
  createdAt: number
  items: FileAccessReopenItem[]
}

const KNOWN_APP_CONTAINERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^com\.tencent\.xinWeChat$/i, 'WeChat'],
  [/xinWeChat/i, 'WeChat'],
  [/^com\.tencent\.qq$/i, 'QQ'],
  [/\.tencent\.qq\b/i, 'QQ'],
  [/^com\.tencent\.WeWorkMac$/i, 'WeCom'],
  [/WeWorkMac/i, 'WeCom'],
  [/^com\.alibaba\.DingTalkMac$/i, 'DingTalk'],
  [/DingTalk/i, 'DingTalk'],
  [/^(?:com\.electron\.lark|com\.bytedance\.feishu)$/i, 'Feishu'],
  [/^ru\.keepcoder\.Telegram$/i, 'Telegram'],
  [/Telegram/i, 'Telegram'],
  [/WhatsApp/i, 'WhatsApp'],
  [/^com\.tinyspeck\.slackmacgap$/i, 'Slack'],
  [/^com\.apple\.Notes$/i, 'Notes'],
  [/^com\.apple\.mail$/i, 'Mail'],
  [/^com\.apple\.MobileSMS$/i, 'Messages'],
  [/^com\.apple\.Safari$/i, 'Safari'],
  [/^com\.apple\.Photos$/i, 'Photos'],
  [/^com\.apple\.Preview$/i, 'Preview'],
  [/^com\.microsoft\.Word$/i, 'Microsoft Word'],
  [/^com\.microsoft\.Excel$/i, 'Microsoft Excel'],
  [/^com\.microsoft\.Powerpoint$/i, 'Microsoft PowerPoint'],
  [/^com\.microsoft\.Outlook$/i, 'Microsoft Outlook'],
]

const SELF_BUNDLE_RE = /(?:^|\.)sh\.kettu\./i

/**
 * Container subpath segments that carry no useful context for the user (macOS sandbox scaffolding
 * and opaque hashed account/container folders).
 */
const CONTAINER_SCAFFOLD = new Set([
  'Data',
  'Library',
  'Application Support',
  'Caches',
  'Documents',
  'xwechat_files',
])

const OPAQUE_SEGMENT_RE = /^(?:[0-9a-f]{16,}|[0-9a-f-]{24,}|wxid_[a-z0-9_-]+|v\d+_[a-z0-9]+)$/i

function normalizeSlashes(input: string): string {
  const collapsed = input.replace(/\/+/g, '/')
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed
}

/** Expands a leading `~` against `homeDir` and normalizes redundant slashes. */
export function expandHomePath(rawPath: string, homeDir: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  const home = normalizeSlashes(homeDir)
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/')) return normalizeSlashes(`${home}/${trimmed.slice(2)}`)
  return normalizeSlashes(trimmed)
}

/** Resolves `.` and `..` segments cleanly on a POSIX path without touching the filesystem. */
export function normalizeFileAccessPath(rawPath: string, homeDir: string): string {
  const expanded = expandHomePath(rawPath, homeDir)
  if (!expanded) return ''
  const absolute = expanded.startsWith('/')
  const parts = expanded.split('/').filter((segment) => segment.length > 0 && segment !== '.')
  const stack: string[] = []
  for (const segment of parts) {
    if (segment === '..') {
      if (stack.length > 0) stack.pop()
    } else {
      stack.push(segment)
    }
  }
  return `${absolute ? '/' : ''}${stack.join('/')}` || (absolute ? '/' : '')
}

function appNameForContainer(id: string): string | null {
  for (const [pattern, name] of KNOWN_APP_CONTAINERS) {
    if (pattern.test(id)) return name
  }
  return null
}

function splitPathParts(normalized: string): { parent: string[]; name: string } {
  const parts = normalized.split('/').filter(Boolean)
  const name = parts.at(-1) ?? normalized
  return { parent: parts.slice(0, -1), name }
}

/** Keeps up to 3 readable trailing directory segments, dropping sandbox boilerplate and hashes. */
function readableCrumbs(segments: readonly string[], filterContainer = false): string[] {
  const filtered = filterContainer
    ? segments.filter((seg, index) => {
        if (CONTAINER_SCAFFOLD.has(seg)) return false
        if (index < segments.length - 1 && OPAQUE_SEGMENT_RE.test(seg)) return false
        return true
      })
    : [...segments]
  const usable = filtered.length > 0 ? filtered : segments.slice(-3)
  return usable.slice(-3)
}

function relativeUnder(normalized: string, prefix: string): string[] | null {
  if (normalized === prefix) return []
  if (normalized.startsWith(`${prefix}/`)) {
    return normalized
      .slice(prefix.length + 1)
      .split('/')
      .filter(Boolean)
  }
  return null
}

/**
 * Classifies a macOS path into a TCC-protected location, or returns null when the path is outside
 * macOS's privacy-protected areas (such as project folders or `/tmp`).
 */
export function classifyProtectedPath(
  rawPath: string,
  homeDir: string,
  isDirectoryHint?: boolean,
): ProtectedPathInfo | null {
  const trimmed = rawPath.trim()
  if (!trimmed) return null
  const isDirectory = isDirectoryHint ?? (trimmed.length > 1 && trimmed.endsWith('/'))
  const normalized = normalizeFileAccessPath(trimmed, homeDir)
  const home = normalizeFileAccessPath(homeDir, homeDir)
  if (!normalized || !home) return null

  const { name } = splitPathParts(normalized)

  // ~/Library/Containers/<bundleId>/...
  const containers = relativeUnder(normalized, `${home}/Library/Containers`)
  if (containers && containers.length >= 1) {
    const bundleId = containers[0]!
    if (SELF_BUNDLE_RE.test(bundleId)) return null
    const appName = appNameForContainer(bundleId)
    const rest = containers.slice(1)
    const parentSegs = isDirectory ? rest : rest.slice(0, -1)
    return {
      path: normalized,
      name: rest.length > 0 ? name : bundleId,
      category: 'other_app',
      appName,
      crumbs: readableCrumbs(parentSegs, true),
      isDirectory: isDirectory || rest.length === 0,
    }
  }

  // ~/Library/Group Containers/<groupId>/...
  const groupContainers = relativeUnder(normalized, `${home}/Library/Group Containers`)
  if (groupContainers && groupContainers.length >= 1) {
    const groupId = groupContainers[0]!
    if (SELF_BUNDLE_RE.test(groupId)) return null
    const appName = appNameForContainer(groupId)
    const rest = groupContainers.slice(1)
    const parentSegs = isDirectory ? rest : rest.slice(0, -1)
    return {
      path: normalized,
      name: rest.length > 0 ? name : groupId,
      category: 'other_app',
      appName,
      crumbs: readableCrumbs(parentSegs, true),
      isDirectory: isDirectory || rest.length === 0,
    }
  }

  // Mail, Messages, Safari, and other TCC-only Library locations
  const mail = relativeUnder(normalized, `${home}/Library/Mail`)
  if (mail !== null) {
    return {
      path: normalized,
      name: mail.length > 0 ? name : 'Mail',
      category: 'mail',
      appName: null,
      crumbs: readableCrumbs(isDirectory ? mail : mail.slice(0, -1)),
      isDirectory: isDirectory || mail.length === 0,
    }
  }
  const messages = relativeUnder(normalized, `${home}/Library/Messages`)
  if (messages !== null) {
    return {
      path: normalized,
      name: messages.length > 0 ? name : 'Messages',
      category: 'messages',
      appName: null,
      crumbs: readableCrumbs(isDirectory ? messages : messages.slice(0, -1)),
      isDirectory: isDirectory || messages.length === 0,
    }
  }
  const safari = relativeUnder(normalized, `${home}/Library/Safari`)
  if (safari !== null) {
    return {
      path: normalized,
      name: safari.length > 0 ? name : 'Safari',
      category: 'safari',
      appName: null,
      crumbs: readableCrumbs(isDirectory ? safari : safari.slice(0, -1)),
      isDirectory: isDirectory || safari.length === 0,
    }
  }

  const protectedLibraryRoots: readonly string[] = [
    `${home}/Library/Calendars`,
    `${home}/Library/Contacts`,
    `${home}/Library/Cookies`,
    `${home}/Library/HomeKit`,
    `${home}/Library/Suggestions`,
    `${home}/Library/Application Support/AddressBook`,
    `${home}/Library/Application Support/CallHistoryDB`,
    `${home}/Library/Application Support/com.apple.TCC`,
    '/Library/Application Support/com.apple.TCC',
  ]
  for (const root of protectedLibraryRoots) {
    const rel = relativeUnder(normalized, root)
    if (rel !== null) {
      return {
        path: normalized,
        name,
        category: 'protected',
        appName: null,
        crumbs: readableCrumbs(isDirectory ? rel : rel.slice(0, -1)),
        isDirectory: isDirectory || rel.length === 0,
      }
    }
  }

  // Desktop, Documents, Downloads
  const desktop = relativeUnder(normalized, `${home}/Desktop`)
  if (desktop !== null) {
    return {
      path: normalized,
      name: desktop.length > 0 ? name : 'Desktop',
      category: 'desktop',
      appName: null,
      crumbs: readableCrumbs(isDirectory ? desktop : desktop.slice(0, -1)),
      isDirectory: isDirectory || desktop.length === 0,
    }
  }
  const documents = relativeUnder(normalized, `${home}/Documents`)
  if (documents !== null) {
    return {
      path: normalized,
      name: documents.length > 0 ? name : 'Documents',
      category: 'documents',
      appName: null,
      crumbs: readableCrumbs(isDirectory ? documents : documents.slice(0, -1)),
      isDirectory: isDirectory || documents.length === 0,
    }
  }
  const downloads = relativeUnder(normalized, `${home}/Downloads`)
  if (downloads !== null) {
    return {
      path: normalized,
      name: downloads.length > 0 ? name : 'Downloads',
      category: 'downloads',
      appName: null,
      crumbs: readableCrumbs(isDirectory ? downloads : downloads.slice(0, -1)),
      isDirectory: isDirectory || downloads.length === 0,
    }
  }

  // iCloud Drive (~/Library/Mobile Documents)
  const icloud = relativeUnder(normalized, `${home}/Library/Mobile Documents`)
  if (icloud !== null) {
    // Strip the standard `com~apple~CloudDocs` prefix when present for cleaner breadcrumbs.
    const cleaned = icloud[0] === 'com~apple~CloudDocs' ? icloud.slice(1) : icloud
    return {
      path: normalized,
      name: cleaned.length > 0 ? name : 'iCloud Drive',
      category: 'icloud',
      appName: null,
      crumbs: readableCrumbs(isDirectory ? cleaned : cleaned.slice(0, -1)),
      isDirectory: isDirectory || cleaned.length === 0,
    }
  }

  // Removable and network volumes (/Volumes/<volume>/...)
  const volumes = relativeUnder(normalized, '/Volumes')
  if (volumes && volumes.length >= 1) {
    const rest = volumes.slice(1)
    const volumeName = volumes[0]!
    const parentSegs =
      rest.length > 0 ? [volumeName, ...(isDirectory ? rest : rest.slice(0, -1))] : []
    return {
      path: normalized,
      name: rest.length > 0 ? name : volumeName,
      category: 'volumes',
      appName: null,
      crumbs: readableCrumbs(parentSegs),
      isDirectory: isDirectory || rest.length === 0,
    }
  }

  return null
}

/**
 * Formats any path for display in the file access card, falling back to generic `protected`
 * metadata when an agent calls `request_file_access` on a path outside the built-in location table.
 */
export function describeFileAccessPath(
  rawPath: string,
  homeDir: string,
  isDirectoryHint?: boolean,
): ProtectedPathInfo {
  const classified = classifyProtectedPath(rawPath, homeDir, isDirectoryHint)
  if (classified) return classified
  const trimmed = rawPath.trim()
  const isDirectory = isDirectoryHint ?? (trimmed.length > 1 && trimmed.endsWith('/'))
  const normalized = normalizeFileAccessPath(trimmed, homeDir) || trimmed
  const { parent, name } = splitPathParts(normalized)
  return {
    path: normalized,
    name,
    category: 'protected',
    appName: null,
    crumbs: readableCrumbs(parent),
    isDirectory,
  }
}

const EPERM_PHRASE_RE = /\bOperation not permitted\b|\(os error 1\)|\[Errno 1\]|\bErrno 1\b/i
// Match bare POSIX `EPERM` only in uppercase error-code contexts (e.g. `EPERM:`, `[EPERM]`,
// `(EPERM)`, `"EPERM"`, `=EPERM`) so hyphenated identifiers and prose never false-positive.
const EPERM_CODE_RE = /(?:^|[\s:([{"'=])EPERM(?::|\s*[,)\]"'}]|$)/m

/**
 * Returns true only for POSIX EPERM ("Operation not permitted"), never for EACCES ("Permission
 * denied"), which indicates ordinary file permissions that macOS privacy grants cannot fix.
 */
export function isEpermText(text: string): boolean {
  return EPERM_PHRASE_RE.test(text) || EPERM_CODE_RE.test(text)
}

const DIRECTORY_CMD_RE = /^\s*(?:ls|find|tree|du|fd|rg|grep)\b/i
const HEADER_EXIT_CODE_RE = /^(?:Command exited with code|Exit code:?)\s+(-?\d+)\.?$/i
const WRITE_OUTPUT_HINT_RE =
  /\b(?:mkdir|rmdir|unlink|rename|chmod|fchmod|chown|fchown|lchown|truncate|ftruncate|utime|utimes|futimes|symlink|link|copyfile|writefile|appendfile)\b|\b(?:cannot|failed to|unable to)\s+(?:write|create|remove|delete|modify|save|touch|append|mkdir|rename|move|copy|chmod|chown)\b/i

/** Commands that only inspect files or directories when invoked without output redirections. */
const PURE_READ_COMMANDS = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'nl',
  'tac',
  'rev',
  'od',
  'hexdump',
  'xxd',
  'strings',
  'wc',
  'cksum',
  'md5',
  'md5sum',
  'shasum',
  'sha1sum',
  'sha256sum',
  'sha512sum',
  'base64',
  'file',
  'stat',
  'readlink',
  'realpath',
  'diff',
  'cmp',
  'comm',
  'cut',
  'tr',
  'uniq',
  'paste',
  'fold',
  'fmt',
  'column',
  'jq',
  'ls',
  'dir',
  'tree',
  'du',
  'df',
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'ag',
  'ack',
  'fd',
  'fdfind',
  'mdls',
  'mdfind',
  'locate',
])

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'blame',
  'ls-files',
  'rev-parse',
  'grep',
  'cat-file',
])

const SHELL_WRAPPER_RE =
  /^\s*(?:(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh)\s+-(?:[a-z]*c[a-z]*)\s+(['"])([\s\S]*)\1\s*$/i

function unwrapShellWrapper(command: string): string {
  const match = SHELL_WRAPPER_RE.exec(command)
  if (!match?.[2]) return command
  const quote = match[1]!
  const inner = match[2]
  // Avoid mis-unwrapping if the same unescaped quote reappears mid-command (e.g. two args).
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && quote === '"') {
      i++
      continue
    }
    if (inner[i] === quote) return command
  }
  return inner
}

/**
 * Strips quoted text from a shell command (preserving separator spacing) and reports whether
 * dynamic shell expansion (command substitution) appears outside single quotes.
 */
function stripQuotesAndDetectSubshell(command: string): {
  unquoted: string
  hasSubstitution: boolean
  unbalancedQuote: boolean
} {
  let out = ''
  let quote: "'" | '"' | null = null
  let hasSubstitution = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") {
        quote = null
        out += '__Q__'
      }
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        i++
        continue
      }
      if (ch === '`') hasSubstitution = true
      else if (ch === '$' && command[i + 1] === '(') hasSubstitution = true
      else if (ch === '"') {
        quote = null
        out += '__Q__'
      }
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      i++
      out += 'x'
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '`') hasSubstitution = true
    else if (ch === '$' && command[i + 1] === '(') hasSubstitution = true
    out += ch
  }
  return { unquoted: out, hasSubstitution, unbalancedQuote: quote !== null }
}

function hasWriteRedirection(unquoted: string): boolean {
  // Strip harmless fd duplications (`2>&1`, `1>&2`) and `/dev/null` sinks (`>/dev/null`, `2>/dev/null`).
  const sanitized = unquoted
    .replace(/(^|\s)\d*>&\d+(?=\s|$|;|&|\|)/g, '$1')
    .replace(/(^|\s)(?:\d+|&)?>>?\|?\s*\/dev\/null(?=\s|$|;|&|\|)/g, '$1')
  return /(?:>>|>\||&>|<>|>)/.test(sanitized)
}

function isConfirmedReadOnlySegment(segment: string): boolean {
  const tokens = segment.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return false
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx++
      continue
    }
    if (tok === 'command' || tok === 'builtin' || tok === 'env') {
      idx++
      continue
    }
    break
  }
  const rawBin = tokens[idx]
  if (!rawBin) return false
  const bin = rawBin.replace(/^.*\//, '').toLowerCase()
  const args = tokens.slice(idx + 1)

  if (PURE_READ_COMMANDS.has(bin)) return true
  if (bin === 'find') {
    return !args.some((arg) =>
      /^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/i.test(arg),
    )
  }
  if (bin === 'sed') {
    return !args.some((arg) => arg === '-i' || arg.startsWith('-i') || arg.startsWith('--in-place'))
  }
  if (bin === 'sort') {
    return !args.some(
      (arg) =>
        arg === '-o' || arg.startsWith('-o') || arg === '--output' || arg.startsWith('--output='),
    )
  }
  if (bin === 'yq') {
    return !args.some((arg) => arg === '-i' || arg === '--inplace')
  }
  if (bin === 'plutil') {
    return (
      args.some((arg) => arg === '-p' || arg === '-lint') &&
      !args.some((arg) => arg === '-o' || arg.startsWith('-o'))
    )
  }
  if (bin === 'defaults') {
    return (
      args[0] === 'read' || args[0] === 'read-type' || args[0] === 'domains' || args[0] === 'find'
    )
  }
  if (bin === 'git') {
    let i = 0
    while (i < args.length && args[i]!.startsWith('-')) {
      const flag = args[i]!
      i++
      if (flag === '-C' || flag === '-c' || flag === '--git-dir' || flag === '--work-tree') i++
    }
    const sub = args[i]?.toLowerCase()
    if (!sub) return false
    if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return true
    if (sub === 'worktree' && args[i + 1]?.toLowerCase() === 'list') return true
    return false
  }
  return false
}

/**
 * Classifies an `execute`-tool EPERM failure as `'read'` ONLY when the command is unambiguously
 * read-only (no write hints in output, no output redirections, no subshell/unknown commands).
 * Write-intent and ambiguous shell commands return `'write'` so Kettu does not offer a read-only
 * single-file copy that cannot satisfy the command.
 */
function classifyExecuteAccess(commandText: string | null, output: string): FileAccessMode {
  if (WRITE_OUTPUT_HINT_RE.test(output)) return 'write'
  if (!commandText || !commandText.trim()) return 'write'
  const unwrapped = unwrapShellWrapper(commandText)
  const { unquoted, hasSubstitution, unbalancedQuote } = stripQuotesAndDetectSubshell(unwrapped)
  if (hasSubstitution || unbalancedQuote) return 'write'
  if (hasWriteRedirection(unquoted)) return 'write'
  // Reject subshells, process substitutions, or brace groups whose intent cannot be verified safely.
  if (/[()`{}]/.test(unquoted)) return 'write'
  const segments = unquoted
    .split(/&&|\|\||[;\r\n|]/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (segments.length === 0) return 'write'
  return segments.every((segment) => isConfirmedReadOnlySegment(segment)) ? 'read' : 'write'
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.trim()) out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out)
    return
  }
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>
    for (const key of [
      'path',
      'Path',
      'filePath',
      'file_path',
      'targetPath',
      'dir',
      'directory',
      'paths',
    ]) {
      if (key in rec) collectStrings(rec[key], out)
    }
  }
}

/** Extracts candidate absolute or `~/` paths from command lines and error messages. */
function extractPathCandidates(text: string): string[] {
  const out: string[] = []
  let remainder = text
  // Quoted paths (may contain spaces such as `Application Support` or `Group Containers`).
  const quoted = /["']((?:~\/|\/)[^"'\r\n]+)["']/g
  remainder = remainder.replace(quoted, (_full, captured: string) => {
    out.push(captured)
    return ' '
  })
  // Error lines of the form `<cmd>: <path>: Operation not permitted` (path may contain spaces).
  const errLine = /:\s*((?:~\/|\/)[^\r\n:]+?):\s*(?:Operation not permitted|EPERM)/gi
  remainder = remainder.replace(errLine, (_full, captured: string) => {
    out.push(captured.trim())
    return ' '
  })
  // Unquoted paths (with optional backslash-escaped spaces).
  const unquoted = /(?:^|[\s(=`])((?:~\/|\/)(?:\\ |[^\s"'`):;<>|])+)/g
  for (const match of remainder.matchAll(unquoted)) {
    if (match[1]) out.push(match[1].replace(/\\ /g, ' '))
  }
  return out
}

function extractEpermOutputPaths(output: string): string[] {
  const paths: string[] = []
  for (const line of output.split(/\r?\n/)) {
    if (!isEpermText(line)) continue
    paths.push(...extractPathCandidates(line))
  }
  return paths
}

// Go's `open <path>: operation not permitted`, whose unquoted path may contain spaces.
const EPERM_AFTER_PATH_RE = /((?:~\/|\/)[^"'\r\n:]+):\s*operation not permitted/i

/** The paths an error's EPERM lines name, at most `FILE_ACCESS_MAX_PATHS`. */
export function extractEpermPaths(error: string): string[] {
  const paths = new Set<string>()
  for (const line of error.split(/\r?\n/)) {
    if (!isEpermText(line)) continue
    const spaced = EPERM_AFTER_PATH_RE.exec(line)?.[1]
    if (spaced) paths.add(spaced)
    for (const found of extractPathCandidates(line)) paths.add(found)
  }
  return [...paths].slice(0, FILE_ACCESS_MAX_PATHS)
}

/**
 * Reads an explicit shell exit code from the leading metadata header of a tool's output (such as
 * ACP shell runners' `Command exited with code N.` preamble before `Command output:`).
 */
function commandHeaderExitCode(output: string): number | null {
  let checked = 0
  // Line by line, since the output after the header can be megabytes long.
  for (let start = 0; start <= output.length;) {
    const end = output.indexOf('\n', start)
    const line = output.slice(start, end < 0 ? undefined : end).trim()
    start = end < 0 ? output.length + 1 : end + 1
    if (!line || line.startsWith('```')) continue
    if (/^Command output:/i.test(line)) break
    const match = HEADER_EXIT_CODE_RE.exec(line)
    if (match) {
      const code = Number.parseInt(match[1]!, 10)
      return Number.isFinite(code) ? code : null
    }
    checked++
    if (checked >= 5) break
  }
  return null
}

/**
 * Only failed tool calls (or completed `execute` calls whose leading command header reports a
 * non-zero exit code) can represent an OS EPERM failure. Succeeded reads, searches, and zero-exit
 * commands may legitimately print source code or git refs containing `EPERM`.
 */
function isFailedToolEntry(entry: ToolEntry, output: string): boolean {
  if (entry.status === 'failed') return true
  if (entry.status !== 'completed') return false
  if (entry.toolKind !== 'execute') return false
  const exitCode = commandHeaderExitCode(output)
  return exitCode !== null && exitCode !== 0
}

function toolOutputText(entry: ToolEntry): string {
  const chunks: string[] = []
  for (const item of entry.content) {
    if (item.type === 'markdown') chunks.push(item.markdown)
  }
  if (entry.structured) {
    try {
      chunks.push(JSON.stringify(entry.structured))
    } catch {
      // Ignore non-serializable structured output.
    }
  }
  return chunks.join('\n')
}

function toolInputCandidates(entry: ToolEntry): {
  paths: string[]
  isDirCmd: boolean
  command: string | null
} {
  const paths: string[] = []
  let isDirCmd = false
  let command: string | null = null
  for (const loc of entry.locations) {
    if (loc.path) paths.push(loc.path)
  }
  if (entry.rawInput) {
    try {
      const parsed = JSON.parse(entry.rawInput) as unknown
      collectStrings(parsed, paths)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>
        const cmd =
          typeof rec.command === 'string'
            ? rec.command
            : typeof rec.cmd === 'string'
              ? rec.cmd
              : typeof rec.CommandLine === 'string'
                ? rec.CommandLine
                : null
        if (cmd) {
          command = cmd
          if (DIRECTORY_CMD_RE.test(cmd)) isDirCmd = true
          paths.push(...extractPathCandidates(cmd))
        }
      }
    } catch {
      command = entry.rawInput
      if (DIRECTORY_CMD_RE.test(entry.rawInput)) isDirCmd = true
      paths.push(...extractPathCandidates(entry.rawInput))
    }
  }
  if (entry.title) {
    const titleCmd = entry.title.replace(/^run\s+/i, '').trim()
    if (!command && titleCmd) command = titleCmd
    if (DIRECTORY_CMD_RE.test(titleCmd)) isDirCmd = true
    paths.push(...extractPathCandidates(entry.title))
  }
  return { paths, isDirCmd, command }
}

/**
 * Inspects the latest turn's entries after the agent finishes without calling `request_file_access`.
 * Returns the protected macOS paths that failed with EPERM, or null when no fallback card applies.
 */
export function extractProtectedEpermFromTurn(
  entries: readonly ThreadEntry[],
  homeDir: string,
): { paths: string[]; access: FileAccessMode; hasDirectory: boolean } | null {
  // Find the start of the latest turn (after the last user message).
  let start = 0
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (entry.kind === 'user') {
      start = i + 1
      break
    }
  }
  const turnEntries = entries.slice(start)
  // Do not show a fallback card if this turn already handled or requested file access.
  for (const entry of turnEntries) {
    if (entry.kind === 'file_access') return null
    if (entry.kind === 'tool' && entry.title.includes(FILE_ACCESS_TOOL)) return null
  }

  const found = new Map<string, ProtectedPathInfo>()
  let access: FileAccessMode = 'read'
  let hasDirectory = false

  for (const entry of turnEntries) {
    if (entry.kind !== 'tool') continue
    const output = toolOutputText(entry)
    if (!isFailedToolEntry(entry, output)) continue
    if (!isEpermText(output)) continue

    const { paths: inputPaths, isDirCmd, command } = toolInputCandidates(entry)
    const isWrite =
      entry.toolKind === 'edit' ||
      entry.toolKind === 'delete' ||
      entry.toolKind === 'move' ||
      (entry.toolKind === 'execute' && classifyExecuteAccess(command, output) === 'write')

    const outputPaths = extractEpermOutputPaths(output)
    // Prefer paths cited on actual EPERM error lines; only fall back to tool input paths when
    // the error message itself omitted the path (for example `failed to read file (os error 1)`).
    const candidates = outputPaths.length > 0 ? outputPaths : inputPaths
    for (const candidate of candidates) {
      const info = classifyProtectedPath(candidate, homeDir)
      if (!info) continue
      if (isWrite) access = 'write'
      if (isDirCmd) hasDirectory = true
      if (info.isDirectory) hasDirectory = true
      if (!found.has(info.path) && found.size < FILE_ACCESS_MAX_PATHS) {
        found.set(info.path, info)
      }
    }
  }

  if (found.size === 0) return null
  return {
    paths: [...found.keys()],
    access,
    hasDirectory,
  }
}

export function isFileAccessReopenItem(value: unknown): value is FileAccessReopenItem {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  return (
    typeof o.sessionId === 'string' &&
    o.sessionId.length > 0 &&
    o.sessionId.length <= 256 &&
    typeof o.entryId === 'string' &&
    o.entryId.length > 0 &&
    o.entryId.length <= 256 &&
    Array.isArray(o.paths) &&
    o.paths.length > 0 &&
    o.paths.length <= FILE_ACCESS_MAX_PATHS &&
    o.paths.every((p) => typeof p === 'string' && p.length > 0 && p.length <= 4_096) &&
    isFileAccessMode(o.access) &&
    (o.source === 'tool' || o.source === 'fallback')
  )
}

export function parseFileAccessReopenFile(raw: unknown): FileAccessReopenFile | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (
    o.version !== 1 ||
    typeof o.createdAt !== 'number' ||
    !Number.isFinite(o.createdAt) ||
    o.createdAt <= 0 ||
    !Array.isArray(o.items)
  ) {
    return null
  }
  const bySession = new Map<string, FileAccessReopenItem>()
  for (const item of o.items) {
    if (!isFileAccessReopenItem(item)) continue
    bySession.set(item.sessionId, item)
  }
  return {
    version: 1,
    createdAt: o.createdAt,
    items: [...bySession.values()],
  }
}

export function isFreshFileAccessReopen(
  file: Pick<FileAccessReopenFile, 'createdAt'>,
  now = Date.now(),
  maxAgeMs = FILE_ACCESS_REOPEN_MAX_AGE_MS,
): boolean {
  return (
    file.createdAt <= now + FILE_ACCESS_REOPEN_FUTURE_SKEW_MS && now - file.createdAt <= maxAgeMs
  )
}
