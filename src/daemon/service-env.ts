// Environment preservation, backup, and shell-variable notice helpers for `kettu service install`.

import { chmod, writeFile } from 'node:fs/promises'
import { DATA_ENV } from './paths'
import type { ServiceCommand } from './service'

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const PROXY_ENV_UPPER = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'])
const MANAGED_SERVICE_ENV_KEYS = new Set(['KETTU_DAEMON_SERVICE', DATA_ENV])
const UNSUPPORTED_SYSTEMD_ENV_DIRECTIVES = new Set([
  'EnvironmentFile',
  'PassEnvironment',
  'UnsetEnvironment',
])

export type ParsedServiceEnv =
  { ok: true; env: Record<string, string> } | { ok: false; reason: string }

/** Formats a `NAME=VALUE` entry for systemd `Environment=` (`%` is a specifier; `$` is literal). */
export function systemdEnvWord(value: string): string {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('%', '%%')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t')
  return `"${escaped}"`
}

function decodeStrictUtf8(raw: Buffer): string | null {
  if (raw.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw)
  } catch {
    return null
  }
}

function tokenizeSystemdEnvRhs(
  rhs: string,
): { ok: true; tokens: string[] } | { ok: false; reason: string } {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let inToken = false

  for (let i = 0; i < rhs.length; i++) {
    const ch = rhs[i]!
    if (quote) {
      if (ch === '\\') {
        if (i + 1 >= rhs.length) {
          return { ok: false, reason: 'dangling escape in Environment=' }
        }
        const next = rhs[++i]!
        if (quote === '"') {
          switch (next) {
            case '\\':
            case '"':
            case "'":
              current += next
              break
            case 'n':
              current += '\n'
              break
            case 'r':
              current += '\r'
              break
            case 't':
              current += '\t'
              break
            default:
              return { ok: false, reason: `unsupported escape \\${next} in Environment=` }
          }
        } else {
          if (next === '\\' || next === "'") current += next
          else return { ok: false, reason: `unsupported escape \\${next} in Environment=` }
        }
        continue
      }
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }
    if (ch === '\\') {
      if (i + 1 >= rhs.length) return { ok: false, reason: 'dangling escape in Environment=' }
      current += rhs[++i]!
      inToken = true
      continue
    }
    current += ch
    inToken = true
  }

  if (quote !== null) return { ok: false, reason: 'unterminated quote in Environment=' }
  if (inToken) tokens.push(current)
  return { ok: true, tokens }
}

function unescapeSystemdSpecifiers(
  value: string,
): { ok: true; value: string } | { ok: false; reason: string } {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!
    if (ch !== '%') {
      out += ch
      continue
    }
    if (i + 1 < value.length && value[i + 1] === '%') {
      out += '%'
      i++
      continue
    }
    return { ok: false, reason: 'unescaped systemd specifier in Environment=' }
  }
  return { ok: true, value: out }
}

/**
 * Parses `Environment=` declarations from the `[Service]` section of an existing systemd unit file.
 * Returns `{ ok: false }` instead of guessing on malformed syntax, binary content, specifiers, or
 * directives like `EnvironmentFile=` that cannot be represented in `Environment=`.
 */
export function parseSystemdUnitFileEnvironment(raw: Buffer): ParsedServiceEnv {
  const text = decodeStrictUtf8(raw)
  if (text === null) return { ok: false, reason: 'unit file is not valid UTF-8 text' }

  const rawLines = text.split(/\r?\n/)
  const logicalLines: string[] = []
  let continued: string | null = null
  for (const rawLine of rawLines) {
    const trimmedStart = rawLine.trimStart()
    if (trimmedStart.startsWith('#') || trimmedStart.startsWith(';')) continue
    if (continued !== null) {
      const joined: string = `${continued} ${rawLine}`
      if (joined.endsWith('\\')) {
        continued = joined.slice(0, -1)
      } else {
        logicalLines.push(joined)
        continued = null
      }
      continue
    }
    if (rawLine.trim() === '') continue
    if (rawLine.endsWith('\\')) {
      continued = rawLine.slice(0, -1)
    } else {
      logicalLines.push(rawLine)
    }
  }
  if (continued !== null) {
    return { ok: false, reason: 'dangling line continuation in unit file' }
  }

  let section: string | null = null
  const env: Record<string, string> = {}

  for (const line of logicalLines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('[')) {
      const match = /^\[([^\]]+)\]$/.exec(trimmed)
      if (!match) return { ok: false, reason: 'malformed section header in unit file' }
      section = match[1]!.trim()
      continue
    }
    if (section === null) {
      return { ok: false, reason: 'entry outside any section in unit file' }
    }
    const eq = line.indexOf('=')
    if (eq <= 0) return { ok: false, reason: 'malformed directive line in unit file' }
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z0-9_-]+$/.test(key)) {
      return { ok: false, reason: 'invalid directive name in unit file' }
    }
    if (section !== 'Service') continue
    if (UNSUPPORTED_SYSTEMD_ENV_DIRECTIVES.has(key)) {
      return { ok: false, reason: `unit file contains ${key}=` }
    }
    if (key !== 'Environment') continue

    const rhs = line.slice(eq + 1).trim()
    if (rhs === '') {
      for (const existing of Object.keys(env)) delete env[existing]
      continue
    }
    const tokenized = tokenizeSystemdEnvRhs(rhs)
    if (!tokenized.ok) return tokenized
    for (const token of tokenized.tokens) {
      const unescaped = unescapeSystemdSpecifiers(token)
      if (!unescaped.ok) return unescaped
      const assign = unescaped.value.indexOf('=')
      if (assign <= 0) return { ok: false, reason: 'malformed Environment= assignment' }
      const envKey = unescaped.value.slice(0, assign)
      if (!ENV_KEY_RE.test(envKey)) {
        return { ok: false, reason: 'invalid environment variable name in Environment=' }
      }
      env[envKey] = unescaped.value.slice(assign + 1)
    }
  }

  return { ok: true, env }
}

function decodeXmlEntities(text: string): string | null {
  if (text.includes('<')) return null
  let ok = true
  const decoded = text.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g,
    (_match, entity: string) => {
      switch (entity) {
        case 'amp':
          return '&'
        case 'lt':
          return '<'
        case 'gt':
          return '>'
        case 'quot':
          return '"'
        case 'apos':
          return "'"
        default:
          if (entity.startsWith('#x')) {
            const code = Number.parseInt(entity.slice(2), 16)
            if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
              return String.fromCodePoint(code)
            }
          } else if (entity.startsWith('#')) {
            const code = Number.parseInt(entity.slice(1), 10)
            if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
              return String.fromCodePoint(code)
            }
          }
          ok = false
          return ''
      }
    },
  )
  if (!ok) return null
  // Reject bare unescaped ampersands left behind.
  const withoutValid = text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, '')
  if (withoutValid.includes('&')) return null
  return decoded
}

type PlistValue =
  | { kind: 'string'; value: string }
  | { kind: 'dict'; entries: Array<[string, PlistValue]> }
  | { kind: 'other' }

class XmlPlistReader {
  private pos = 0

  constructor(private readonly text: string) {}

  skipProlog(): boolean {
    for (;;) {
      this.skipSpaceAndComments()
      if (this.text.startsWith('<?', this.pos)) {
        const end = this.text.indexOf('?>', this.pos + 2)
        if (end < 0) return false
        this.pos = end + 2
        continue
      }
      if (this.text.startsWith('<!DOCTYPE', this.pos)) {
        const end = this.text.indexOf('>', this.pos + 9)
        if (end < 0) return false
        this.pos = end + 1
        continue
      }
      return true
    }
  }

  skipSpaceAndComments(): void {
    for (;;) {
      while (this.pos < this.text.length && /\s/.test(this.text[this.pos]!)) this.pos++
      if (this.text.startsWith('<!--', this.pos)) {
        const end = this.text.indexOf('-->', this.pos + 4)
        if (end < 0) {
          this.pos = this.text.length
          return
        }
        this.pos = end + 3
        continue
      }
      return
    }
  }

  readOpenTag(): { name: string; selfClosing: boolean } | null {
    this.skipSpaceAndComments()
    if (this.text[this.pos] !== '<' || this.text[this.pos + 1] === '/') return null
    const end = this.text.indexOf('>', this.pos + 1)
    if (end < 0) return null
    const inside = this.text.slice(this.pos + 1, end).trim()
    this.pos = end + 1
    const selfClosing = inside.endsWith('/')
    const body = selfClosing ? inside.slice(0, -1).trim() : inside
    const nameMatch = /^([A-Za-z][A-Za-z0-9_-]*)(?:\s[\s\S]*)?$/.exec(body)
    if (!nameMatch) return null
    return { name: nameMatch[1]!, selfClosing }
  }

  readCloseTag(expected: string): boolean {
    this.skipSpaceAndComments()
    const token = `</${expected}>`
    if (!this.text.startsWith(token, this.pos)) return false
    this.pos += token.length
    return true
  }

  peekCloseTag(name: string): boolean {
    this.skipSpaceAndComments()
    return this.text.startsWith(`</${name}>`, this.pos)
  }

  readTextElement(name: string, selfClosing: boolean): string | null {
    if (selfClosing) return ''
    const close = `</${name}>`
    const end = this.text.indexOf(close, this.pos)
    if (end < 0) return null
    const raw = this.text.slice(this.pos, end)
    this.pos = end + close.length
    return decodeXmlEntities(raw)
  }

  readValue(): PlistValue | null {
    const tag = this.readOpenTag()
    if (!tag) return null
    switch (tag.name) {
      case 'string': {
        const value = this.readTextElement('string', tag.selfClosing)
        return value === null ? null : { kind: 'string', value }
      }
      case 'integer':
      case 'real':
      case 'date':
      case 'data': {
        const value = this.readTextElement(tag.name, tag.selfClosing)
        return value === null ? null : { kind: 'other' }
      }
      case 'true':
      case 'false':
        if (!tag.selfClosing && !this.readCloseTag(tag.name)) return null
        return { kind: 'other' }
      case 'array': {
        if (tag.selfClosing) return { kind: 'other' }
        while (!this.peekCloseTag('array')) {
          if (!this.readValue()) return null
        }
        return this.readCloseTag('array') ? { kind: 'other' } : null
      }
      case 'dict': {
        const entries: Array<[string, PlistValue]> = []
        if (tag.selfClosing) return { kind: 'dict', entries }
        while (!this.peekCloseTag('dict')) {
          const keyTag = this.readOpenTag()
          if (!keyTag || keyTag.name !== 'key') return null
          const key = this.readTextElement('key', keyTag.selfClosing)
          if (key === null) return null
          const value = this.readValue()
          if (!value) return null
          entries.push([key, value])
        }
        return this.readCloseTag('dict') ? { kind: 'dict', entries } : null
      }
      default:
        return null
    }
  }

  atEnd(): boolean {
    this.skipSpaceAndComments()
    return this.pos === this.text.length
  }
}

/**
 * Parses top-level `EnvironmentVariables` from an existing XML LaunchAgent plist. Returns
 * `{ ok: false }` on binary plists, malformed XML, or non-string environment entries.
 */
export function parseLaunchAgentPlistEnvironment(raw: Buffer): ParsedServiceEnv {
  if (raw.subarray(0, 8).toString('ascii') === 'bplist00') {
    return { ok: false, reason: 'binary plist is not supported' }
  }
  const decoded = decodeStrictUtf8(raw)
  if (decoded === null) return { ok: false, reason: 'plist is not valid UTF-8 XML' }
  const text = decoded.startsWith('\uFEFF') ? decoded.slice(1) : decoded

  const reader = new XmlPlistReader(text)
  if (!reader.skipProlog()) return { ok: false, reason: 'malformed XML prolog' }
  const root = reader.readOpenTag()
  if (!root || root.name !== 'plist' || root.selfClosing) {
    return { ok: false, reason: 'missing <plist> root element' }
  }
  const top = reader.readValue()
  if (!top || top.kind !== 'dict') {
    return { ok: false, reason: 'plist root does not contain a <dict>' }
  }
  if (!reader.readCloseTag('plist') || !reader.atEnd()) {
    return { ok: false, reason: 'unexpected trailing content in plist' }
  }

  const env: Record<string, string> = {}
  for (const [key, value] of top.entries) {
    if (key !== 'EnvironmentVariables') continue
    if (value.kind !== 'dict') {
      return { ok: false, reason: 'EnvironmentVariables is not a <dict>' }
    }
    for (const [envKey, envValue] of value.entries) {
      if (!ENV_KEY_RE.test(envKey) || envValue.kind !== 'string') {
        return { ok: false, reason: 'unsupported EnvironmentVariables entry in plist' }
      }
      env[envKey] = envValue.value
    }
  }
  return { ok: true, env }
}

/**
 * Merges Kettu-managed environment variables from `command.env` with user-added entries read from
 * an existing service file. Managed keys always take their new values (or are removed if absent).
 */
export function mergeServiceCommandEnv(
  command: ServiceCommand,
  previousEnv: Record<string, string>,
): ServiceCommand {
  const merged: Record<string, string> = { ...command.env }
  for (const [key, value] of Object.entries(previousEnv)) {
    if (MANAGED_SERVICE_ENV_KEYS.has(key) || Object.hasOwn(command.env, key)) continue
    merged[key] = value
  }
  return { ...command, env: merged }
}

/**
 * Returns sorted names (never values) of `KETTU_*` and proxy variables set in `shellEnv` that are
 * not present in the service's effective `serviceEnv`.
 */
export function findUnforwardedServiceEnvNames(
  shellEnv: NodeJS.ProcessEnv,
  serviceEnv: Record<string, string>,
): string[] {
  const serviceProxyUpper = new Set(
    Object.keys(serviceEnv)
      .map((key) => key.toUpperCase())
      .filter((key) => PROXY_ENV_UPPER.has(key)),
  )
  const missing = new Set<string>()
  for (const [key, rawValue] of Object.entries(shellEnv)) {
    if (typeof rawValue !== 'string' || rawValue.trim() === '') continue
    if (Object.hasOwn(serviceEnv, key)) continue
    const upper = key.toUpperCase()
    if (PROXY_ENV_UPPER.has(upper)) {
      if (!serviceProxyUpper.has(upper)) missing.add(key)
    } else if (key.startsWith('KETTU_')) {
      missing.add(key)
    }
  }
  return [...missing].sort()
}

/** Builds a notice naming shell env variables not written to the service file (never prints values). */
export function formatUnforwardedEnvNotice(
  file: string,
  names: readonly string[],
  platform: NodeJS.Platform,
): string {
  const where =
    platform === 'darwin'
      ? 'EnvironmentVariables in the LaunchAgent plist'
      : 'the unit file or a systemd drop-in override'
  return (
    `Note: these shell environment variables were not written to ${file}: ${names.join(', ')}. ` +
    `To apply them to the service, configure them in ${where} (avoid storing credentials in world-readable files).`
  )
}

/** Builds a notice informing the user where an unreadable previous service file was backed up. */
export function formatBackupNotice(backupFile: string): string {
  return (
    `Saved a backup of the previous service file to ${backupFile} because its existing ` +
    'environment settings could not be parsed.'
  )
}

/** Writes an owner-only (0600) backup copy alongside `file` without clobbering prior backups. */
export async function writeServiceBackup(file: string, content: Buffer): Promise<string> {
  for (let index = 0; index < 1000; index++) {
    const candidate = index === 0 ? `${file}.bak` : `${file}.bak.${index}`
    try {
      await writeFile(candidate, content, { flag: 'wx', mode: 0o600 })
      await chmod(candidate, 0o600)
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error(`Could not allocate backup path for ${file}`)
}
