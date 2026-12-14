// An agent's CLI in a terminal, or an app, using Kettu's MCP servers: Kettu writes one bridge
// entry per server into its own file, after a backup, and keeps a record of what it wrote.

import { isAgentId, type AgentId } from './agents'
import type { McpDiscoveryFileError } from './mcp-discovery'

/** The apps whose MCP file Kettu can take over, by the name discovery lists them under. */
export const MCP_TERMINAL_APPS = {
  'claude-desktop': 'Claude Desktop',
  cursor: 'Cursor',
  vscode: 'VS Code',
  windsurf: 'Windsurf',
  devin: 'Devin Desktop',
  zed: 'Zed',
} as const

export type McpTerminalApp = keyof typeof MCP_TERMINAL_APPS

/** Whose file a takeover changes: an agent's, or an app's as `app:<id>`. */
export type McpTerminalTarget = AgentId | `app:${McpTerminalApp}`

/** The app a target is, or null for an agent. */
export function terminalApp(target: string): McpTerminalApp | null {
  if (!target.startsWith('app:')) return null
  const app = target.slice(4)
  return Object.hasOwn(MCP_TERMINAL_APPS, app) ? (app as McpTerminalApp) : null
}

export function isTerminalTarget(value: unknown): value is McpTerminalTarget {
  return typeof value === 'string' && (isAgentId(value) || terminalApp(value) !== null)
}

/** Why Kettu cannot take over a file. */
export type McpTerminalUnsupported = 'format' | 'no-bridge'

/** One agent's or app's row in Marketplace › MCP › Terminal and apps; an agent's is on its page too. */
export interface McpTerminalRow {
  target: McpTerminalTarget
  /** The file Kettu changes, where the agent's CLI reads its servers. */
  file: string
  on: boolean
  /** Set when Kettu cannot write this agent's file, so its switch is off and disabled. */
  unsupported?: McpTerminalUnsupported
  /** The servers its file sets up that are not Kettu's entries. */
  own: number
  /** When Kettu last backed the file up, before a change. */
  backedUpAt: number | null
  /** Entries Kettu wrote that were changed or removed outside Kettu since. */
  changed: number
  /** The file cannot be read now, so Kettu writes nothing to it. */
  error?: McpDiscoveryFileError['reason']
  /** Apps that read this same file, which this row's switch covers too. */
  shared?: McpTerminalApp[]
}

/** One file of a takeover's change, its changed key shown before and after, keys masked. */
export interface McpTerminalFileChange {
  path: string
  /** The keys Kettu changes in it, such as `mcpServers` or `permissions.deny`. */
  keys: string[]
  /** What the change is for: the servers, or the tools turned off in Kettu. */
  kind: 'servers' | 'tools'
  /** How many tools go into the agent's own setting, for `tools`. */
  tools?: number
  before: string
  after: string
}

/** What turning a takeover on will do, shown before anything is written. */
export interface McpTerminalPlan {
  target: McpTerminalTarget
  /** Confirms the plan: turning on refuses when the file changed since. */
  id: string
  files: McpTerminalFileChange[]
  /** The agent's own servers that are imported first; `keys` when values move to the keychain. */
  imports: { name: string; command: string; keys: boolean }[]
  /** What the agent gets through Kettu afterwards. */
  entries: { name: string; replaces: boolean }[]
}

/** What turning a takeover off puts back and removes. */
export interface McpTerminalOffPlan {
  target: McpTerminalTarget
  /** The agent's own entries that come back, as they were. */
  back: { name: string; command: string; keys: boolean }[]
  /** Kettu's entries the terminal goes without. */
  removed: string[]
  /** Tools Kettu wrote into the agent's own setting, which come out again. */
  tools: number
}

/** A copy of the file as it was before one of Kettu's writes. */
export interface McpTerminalBackup {
  id: string
  at: number
  /** What the write after it did. */
  reason: 'takeover' | 'update' | 'apply' | 'restore' | 'off'
  /** The servers Kettu had written in the file then; 0 for the one before the takeover. */
  servers: number
  /** Restoring it turns the takeover off. */
  first: boolean
}

/** An entry Kettu wrote that changed outside Kettu, for the user to decide on. */
export interface McpTerminalDrift {
  name: string
  kind: 'changed' | 'removed'
  /** What the file's entry runs or connects to now, for `changed`. */
  command?: string
  /** The file's entry holds values written in it. */
  keys?: boolean
}

/** For each drifted entry: keep the file's version, or put Kettu's back. */
export type McpTerminalChoice = 'file' | 'kettu'

/** Placeholder substituted for sensitive URL credentials and query values in previews. */
export const MCP_PREVIEW_SECRET_PLACEHOLDER = '***'

const SENSITIVE_PARAM_SEGMENTS = new Set([
  'key',
  'keys',
  'apikey',
  'apikeys',
  'accesskey',
  'secretkey',
  'privatekey',
  'authkey',
  'appkey',
  'clientkey',
  'signingkey',
  'sessionkey',
  'token',
  'tokens',
  'accesstoken',
  'authtoken',
  'idtoken',
  'refreshtoken',
  'sessiontoken',
  'bearertoken',
  'oauthtoken',
  'auth',
  'authorization',
  'authenticate',
  'bearer',
  'secret',
  'secrets',
  'clientsecret',
  'appsecret',
  'webhooksecret',
  'password',
  'passwords',
  'passwd',
  'passphrase',
  'pwd',
  'pass',
  'sig',
  'signature',
  'signatures',
  'hmac',
  'credential',
  'credentials',
  'cred',
  'creds',
  'jwt',
  'pat',
  'cookie',
  'cookies',
])

const SENSITIVE_COMPACT_PARAM_RE =
  /(?:apikey|accesstoken|authtoken|idtoken|refreshtoken|sessiontoken|bearertoken|oauthtoken|clientsecret|appsecret|webhooksecret|privatekey|secretkey|accesskey|signingkey|sessionkey|password|passwd|passphrase|credential|signature|authorization|bearer|token|secret)\d*$/

const SECRET_VALUE_RE =
  /^(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|(?:Bearer|Basic)\s+\S{8,})$/i

const EMBEDDED_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi
const FALLBACK_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^/?#@\s]+@/gi
const FALLBACK_PARAM_RE = /([?&#])([^=&#\s]+)=([^&#\s]*)/g

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '))
  } catch {
    return value
  }
}

/** Whether a URL query or fragment parameter name is likely to carry a credential or secret. */
export function isSensitiveUrlParam(name: string): boolean {
  const split = name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
  const segments = split.split(/[^a-z0-9]+/).filter(Boolean)
  if (segments.length === 0) return false
  if (
    segments.some((segment) => {
      if (SENSITIVE_PARAM_SEGMENTS.has(segment)) return true
      const base = segment.replace(/\d+$/, '')
      return base.length > 0 && SENSITIVE_PARAM_SEGMENTS.has(base)
    })
  ) {
    return true
  }
  return SENSITIVE_COMPACT_PARAM_RE.test(segments.join(''))
}

function isSensitiveUrlValue(value: string): boolean {
  return value.length > 0 && SECRET_VALUE_RE.test(value.trim())
}

function redactFragment(hash: string): { hash: string; changed: boolean } {
  const body = hash.startsWith('#') ? hash.slice(1) : hash
  if (!body || !body.includes('=')) return { hash, changed: false }
  let changed = false
  const parts = body.split('&').map((part) => {
    const eq = part.indexOf('=')
    if (eq <= 0) return part
    const rawName = part.slice(0, eq)
    const rawValue = part.slice(eq + 1)
    if (!rawValue) return part
    const name = safeDecode(rawName)
    const value = safeDecode(rawValue)
    if (isSensitiveUrlParam(name) || isSensitiveUrlValue(value)) {
      changed = true
      return `${rawName}=${MCP_PREVIEW_SECRET_PLACEHOLDER}`
    }
    return part
  })
  return { hash: changed ? `#${parts.join('&')}` : hash, changed }
}

/**
 * Redacts embedded userinfo (`user:pass@`) and sensitive query/fragment parameter values in a URL
 * before displaying it in previews or summaries. Clean URLs without secrets are returned unchanged.
 */
export function redactMcpPreviewUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return raw
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    let fallbackChanged = false
    const redacted = trimmed
      .replace(FALLBACK_USERINFO_RE, (_match, prefix: string) => {
        fallbackChanged = true
        return `${prefix}${MCP_PREVIEW_SECRET_PLACEHOLDER}@`
      })
      .replace(FALLBACK_PARAM_RE, (match, sep: string, rawName: string, rawValue: string) => {
        if (!rawValue) return match
        const name = safeDecode(rawName)
        const value = safeDecode(rawValue)
        if (isSensitiveUrlParam(name) || isSensitiveUrlValue(value)) {
          fallbackChanged = true
          return `${sep}${rawName}=${MCP_PREVIEW_SECRET_PLACEHOLDER}`
        }
        return match
      })
    return fallbackChanged ? redacted : raw
  }

  let changed = false
  if (parsed.username || parsed.password) {
    parsed.username = MCP_PREVIEW_SECRET_PLACEHOLDER
    parsed.password = ''
    changed = true
  }

  if (parsed.search) {
    const nextParams = new URLSearchParams()
    let searchChanged = false
    parsed.searchParams.forEach((value, key) => {
      if (value.length > 0 && (isSensitiveUrlParam(key) || isSensitiveUrlValue(value))) {
        searchChanged = true
        nextParams.append(key, MCP_PREVIEW_SECRET_PLACEHOLDER)
      } else {
        nextParams.append(key, value)
      }
    })
    if (searchChanged) {
      parsed.search = nextParams.toString()
      changed = true
    }
  }

  if (parsed.hash) {
    const redactedHash = redactFragment(parsed.hash)
    if (redactedHash.changed) {
      parsed.hash = redactedHash.hash
      changed = true
    }
  }

  return changed ? parsed.toString() : raw
}

/** Redacts userinfo and sensitive query/fragment values in any URL embedded within `text`. */
export function redactMcpPreviewUrlsInText(text: string): string {
  if (!text.includes('://')) return text
  return text.replace(EMBEDDED_URL_RE, (match) => redactMcpPreviewUrl(match))
}

const MAX_ERROR_DEPTH = 4
const ELECTRON_IPC_PREFIX_RE =
  /^Error invoking remote method ['"][^'"]+['"]:\s*(?:[A-Za-z]*Error:\s*)?/
const OBJECT_TAG_RE = /^\[object [^\]]+\]$/i
const OPAQUE_ERROR_MESSAGE_RE =
  /^(?:\[object [^\]]+\]|undefined|null|error|internal error|unknown error)\.?$/i
const ERROR_MESSAGE_FIELDS = ['message', 'detail', 'details', 'description', 'reason'] as const
const ERROR_NESTED_FIELDS = ['error', 'cause', 'data'] as const

const CONFIG_REASON_MESSAGES: Record<string, string> = {
  permission: 'Permission denied while reading the MCP configuration file',
  'not-file': 'MCP configuration path is not a regular file',
  'too-large': 'MCP configuration file is too large',
  'invalid-json': 'Invalid JSON',
  'invalid-toml': 'Invalid TOML',
  'invalid-yaml': 'Invalid YAML',
  'invalid-server': 'Invalid MCP server configuration',
  unreadable: 'Could not read the MCP configuration file',
}

function cleanErrorText(raw: string): string | null {
  const stripped = raw.replace(ELECTRON_IPC_PREFIX_RE, '').replace(/\s+/g, ' ').trim()
  if (
    !stripped ||
    OBJECT_TAG_RE.test(stripped) ||
    stripped === 'undefined' ||
    stripped === 'null'
  ) {
    return null
  }
  return stripped
}

function formatConfigReason(reason: string, line?: unknown, column?: unknown): string | null {
  const base = CONFIG_REASON_MESSAGES[reason]
  if (!base) return null
  if (
    typeof line === 'number' &&
    Number.isInteger(line) &&
    line > 0 &&
    (reason === 'invalid-json' || reason === 'invalid-toml' || reason === 'invalid-yaml')
  ) {
    if (typeof column === 'number' && Number.isInteger(column) && column > 0) {
      return `${base} at line ${line}, column ${column}`
    }
    return `${base} at line ${line}`
  }
  return base
}

function readCode(record: Record<string, unknown>): string | null {
  const code = record.code
  if (typeof code === 'string') return cleanErrorText(code)
  if (typeof code === 'number' && Number.isFinite(code)) return String(code)
  return null
}

function extractErrorMessage(value: unknown, depth: number, seen: Set<unknown>): string | null {
  if (value === null || value === undefined || depth > MAX_ERROR_DEPTH) return null

  if (typeof value === 'string') {
    const clean = cleanErrorText(value)
    if (!clean) return null
    return formatConfigReason(clean) ?? clean
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (typeof value !== 'object') return null
  if (seen.has(value)) return null
  seen.add(value)

  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const item of value) {
      const part = extractErrorMessage(item, depth + 1, seen)
      if (part && !parts.includes(part)) parts.push(part)
      if (parts.length >= 3) break
    }
    return parts.length > 0 ? parts.join('; ') : null
  }

  const record = value as Record<string, unknown>
  const line = record.line
  const column = record.column

  let primary: string | null = null
  for (const field of ERROR_MESSAGE_FIELDS) {
    if (!(field in record)) continue
    const candidate = record[field]
    if ((field === 'message' || field === 'reason') && typeof candidate === 'string') {
      const cleanCandidate = cleanErrorText(candidate)
      if (cleanCandidate) {
        const formattedReason = formatConfigReason(cleanCandidate, line, column)
        if (formattedReason) {
          primary = formattedReason
          break
        }
      }
    }
    const extracted = extractErrorMessage(candidate, depth + 1, seen)
    if (extracted) {
      primary = extracted
      break
    }
  }

  if (primary && !OPAQUE_ERROR_MESSAGE_RE.test(primary)) return primary

  for (const field of ERROR_NESTED_FIELDS) {
    if (!(field in record)) continue
    const nested = extractErrorMessage(record[field], depth + 1, seen)
    if (nested) return nested
  }

  const code = readCode(record)
  if (code) return formatConfigReason(code, line, column) ?? code

  return primary
}

/**
 * Formats an unknown error (including structured IPC/port rejection objects and nested error
 * payloads) into a clear, human-readable message and never returns `[object Object]`.
 */
export function formatMcpTerminalError(error: unknown, fallback = 'Unknown error'): string {
  const extracted = extractErrorMessage(error, 0, new Set())
  return extracted ? redactMcpPreviewUrlsInText(extracted) : fallback
}
