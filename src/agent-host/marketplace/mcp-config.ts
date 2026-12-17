import { parse as parseToml } from '@decimalturn/toml-patch'
import { parse as parseJsonc, type ParseError } from 'jsonc-parser'
import { parseDocument } from 'yaml'
import { createRedactor } from '@shared/log/redact'
import type { MarketServer, McpSpec, McpValue } from '@shared/marketplace'
import type { McpConfigSource, McpDiscoveryFileError } from '@shared/mcp-discovery'
import { redactMcpPreviewUrlsInText } from '@shared/mcp-terminal'

type Dictionary = Record<string, unknown>
export type ConfigLayout = 'standard' | 'claude' | 'codex' | 'opencode' | 'vscode' | 'zed' | 'yaml'
export interface McpConfigFile extends McpConfigSource {
  layout: ConfigLayout
  projects?: readonly string[]
  /** Skip servers named in a listed project's `disabledMcpServers` (for a single session). */
  respectProjectDisabled?: boolean
  firstOf?: string
}

export interface ConfiguredMcp {
  name: string
  spec: McpSpec
  secrets: Record<string, string>
  source: McpConfigSource
}

const SHELL_REFERENCE = /^(?:(?:Bearer|Basic) )?\$\{[a-zA-Z_][a-zA-Z_0-9]*\}$/

export function object(value: unknown): Dictionary | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Dictionary)
    : null
}

const CONFIG_ERROR_LABELS: Record<McpDiscoveryFileError['reason'], string> = {
  permission: 'Permission denied while reading the MCP configuration file',
  'not-file': 'MCP configuration path is not a regular file',
  'too-large': 'MCP configuration file is too large',
  'invalid-json': 'Invalid JSON',
  'invalid-toml': 'Invalid TOML',
  'invalid-yaml': 'Invalid YAML',
  'invalid-server': 'Invalid MCP server configuration',
  unreadable: 'Could not read the MCP configuration file',
}

const MAX_CONFIG_ERROR_DETAIL_CHARS = 200
const TOML_HEADER_RE = /^Error parsing TOML \((\d+),\s*(\d+)\):$/
const TOML_CARET_RE = /^ *\^$/
const redactConfigErrorSecrets = createRedactor()

function formatMcpConfigErrorMessage(
  reason: McpDiscoveryFileError['reason'],
  line?: number,
  column?: number,
  detail?: string,
  prefix?: string,
): string {
  const base = prefix ?? CONFIG_ERROR_LABELS[reason]
  const cleanDetail = detail?.trim()
  const hasLine = typeof line === 'number' && Number.isInteger(line) && line > 0
  const hasColumn = typeof column === 'number' && Number.isInteger(column) && column > 0
  const location = hasLine
    ? hasColumn
      ? ` at line ${line}, column ${column}`
      : ` at line ${line}`
    : ''
  if (reason === 'invalid-server' && cleanDetail && !prefix) {
    return `${cleanDetail}${location}`
  }
  return cleanDetail ? `${base}${location}: ${cleanDetail}` : `${base}${location}`
}

/** 1-based line and column corresponding to a character offset in `text`. */
export function jsonLineColumn(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, Math.max(0, offset)).split('\n')
  return {
    line: before.length,
    column: (before[before.length - 1]?.length ?? 0) + 1,
  }
}

/**
 * Strips raw echoed config tokens/values and redacts secret patterns from a `@decimalturn/toml-patch`
 * diagnostic reason so config parse/patch errors stay actionable without leaking secrets.
 */
export function sanitizeTomlErrorReason(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  let reason = raw.replace(/\s+/g, ' ').trim()
  if (!reason) return undefined

  // Strip raw unquoted/quoted values echoed by toml-patch parser diagnostics.
  reason = reason
    .replace(/^(Invalid (?:float|integer))\s+"[^"]*"(.*)$/i, '$1$2')
    .replace(/^Float\s+"[^"]*":\s*(.+)$/i, 'Invalid float: $1')
    .replace(/^Offset\s+"[^"]*":\s*(.+)$/i, 'Invalid offset: $1')
    .replace(/^"[^"]*":\s*(.+)$/, '$1')
    .replace(/^(Unexpected token)\s+".*"$/i, '$1')
    .replace(/^(Float: fraction must start with digit),\s*found\s+"[^"]*"$/i, '$1')
    .replace(
      /^(Expected (?:table closing "\]"|table opening "\["|"\[\[")),\s*found\s+(?!end of (?:file|input)$).+$/i,
      '$1',
    )
    .replace(/^(Existing raw string value is not valid):.*$/i, '$1')
    .replace(/^Mismatch between location and raw string.*$/i, 'TOML patch mismatch')
    .replace(/^(Invalid (?:escape sequence|Unicode escape|hex escape|\\u|\\U))[: ].*$/i, '$1')
    .replace(/^(ZonedDateTime with IANA timezone)\s+"[^"]*"(.*)$/i, '$1$2')
    .replace(/^(Temporal value contains unsupported annotation):\s*"[^"]*"(.*)$/i, '$1$2')

  reason = redactConfigErrorSecrets(redactMcpPreviewUrlsInText(reason)).replace(/\s+/g, ' ').trim()
  if (!reason || /^\[object [^\]]+\]$/i.test(reason)) return undefined
  if (reason.length > MAX_CONFIG_ERROR_DETAIL_CHARS) {
    return `${reason.slice(0, MAX_CONFIG_ERROR_DETAIL_CHARS)}…`
  }
  return reason
}

/**
 * Converts a `@decimalturn/toml-patch` parse or patch failure into a clean `McpConfigError`
 * carrying line/column and a sanitized parser reason without ever leaking the raw offending line.
 */
export function tomlConfigError(
  error: unknown,
  phase: 'parse' | 'patch' = 'parse',
): McpConfigError {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof record?.message === 'string'
        ? record.message
        : typeof error === 'string'
          ? error
          : ''

  let line: number | undefined
  let column: number | undefined
  let parsedHeader = false
  let rawReason: string | undefined

  if (typeof record?.line === 'number' && Number.isInteger(record.line) && record.line > 0) {
    line = record.line
  }

  const lines = rawMessage.split(/\r?\n/)
  const header = TOML_HEADER_RE.exec(lines[0] ?? '')
  if (header) {
    parsedHeader = true
    const headerLine = Number(header[1])
    const headerCol = Number(header[2])
    if (line === undefined && Number.isInteger(headerLine) && headerLine > 0) line = headerLine
    if (Number.isInteger(headerCol) && headerCol > 0) column = headerCol

    // `Error parsing TOML (line, col):\n<raw line>\n   ^\n<reason>`: always drop the raw line and caret.
    if (lines.length >= 4 && TOML_CARET_RE.test(lines[2] ?? '')) {
      rawReason = lines.slice(3).join(' ').trim()
    } else if (lines.length === 2) {
      rawReason = lines[1]?.trim()
    } else {
      const caretIndex = lines.findIndex((entry, idx) => idx >= 2 && TOML_CARET_RE.test(entry))
      if (caretIndex >= 2 && caretIndex + 1 < lines.length) {
        rawReason = lines
          .slice(caretIndex + 1)
          .join(' ')
          .trim()
      }
    }
  } else {
    if (
      typeof record?.column === 'number' &&
      Number.isInteger(record.column) &&
      record.column >= 0
    ) {
      column = record.column + 1
    }
    rawReason = rawMessage.trim()
  }

  const detail = sanitizeTomlErrorReason(rawReason)
  const prefix =
    phase === 'patch' && !parsedHeader ? 'Could not update TOML configuration' : undefined
  return new McpConfigError('invalid-toml', line, column, detail, prefix)
}

export class McpConfigError extends Error {
  constructor(
    readonly reason: McpDiscoveryFileError['reason'],
    readonly line?: number,
    readonly column?: number,
    detail?: string,
    prefix?: string,
  ) {
    super(formatMcpConfigErrorMessage(reason, line, column, detail, prefix))
    this.name = 'McpConfigError'
  }
}

function invalid(): never {
  throw new McpConfigError('invalid-server')
}

function stringMap(value: unknown): [string, string][] {
  if (value === undefined) return []
  const map = object(value)
  if (!map) return invalid()
  return Object.entries(map).map(([name, text]) => {
    if (typeof text !== 'string') return invalid()
    return [name, text]
  })
}

function inputs(
  values: [string, string][],
  secrets: Record<string, string>,
  caseInsensitive = false,
  emptyAsLiteral = true,
): McpValue[] {
  const unique = new Map<string, [string, string]>()
  for (const [name, value] of values) {
    unique.set(caseInsensitive ? name.toLowerCase() : name, [name, value])
  }
  return [...unique.values()].map(([name, value]) => {
    if (SHELL_REFERENCE.test(value)) return { name, value }
    if (value === '') {
      // Discovered agent configs can intentionally set empty env/header literals; pasted drafts use
      // "" as an unset secret placeholder without writing an empty entry into the key store.
      return emptyAsLiteral ? { name, value } : { name, input: true, secret: true, required: true }
    }
    secrets[name] = value
    return { name, input: true, secret: true, required: true }
  })
}

export function configuredMcp(
  name: string,
  raw: unknown,
  source: McpConfigSource,
  options?: { emptyAsLiteral?: boolean },
): ConfiguredMcp | null {
  const emptyAsLiteral = options?.emptyAsLiteral ?? true
  source = { ...source, entryName: name }
  const server = object(raw)
  if (!server) return invalid()
  if (server.enabled === false || server.disabled === true) return null
  const secrets = Object.create(null) as Record<string, string>
  const url = server.url ?? server.httpUrl ?? server.serverUrl
  if (typeof url === 'string') {
    let endpoint: URL
    try {
      endpoint = new URL(url)
    } catch {
      return invalid()
    }
    if (
      !['http:', 'https:'].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password
    ) {
      return invalid()
    }
    const references = stringMap(server.env_http_headers).map(
      ([header, variable]): [string, string] => {
        if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(variable)) return invalid()
        return [header, '${' + variable + '}']
      },
    )
    if (server.bearer_token_env_var !== undefined) {
      if (
        typeof server.bearer_token_env_var !== 'string' ||
        !/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(server.bearer_token_env_var)
      ) {
        return invalid()
      }
      references.push(['Authorization', 'Bearer ${' + server.bearer_token_env_var + '}'])
    }
    // Codex writes literal headers in `http_headers`; merge over `headers` so neither drops keys.
    const headers = inputs(
      [...stringMap(server.headers), ...stringMap(server.http_headers), ...references],
      secrets,
      true,
      emptyAsLiteral,
    )
    return {
      name,
      source,
      secrets,
      spec: {
        type: 'http',
        url,
        transport: server.type === 'sse' || server.transport === 'sse' ? 'sse' : 'streamable-http',
        headers,
      },
    }
  }

  const commandObject = object(server.command)
  const commandWords = Array.isArray(server.command) ? server.command : null
  const command = commandObject?.path ?? commandWords?.[0] ?? server.command
  const args = commandWords?.slice(1) ?? commandObject?.args ?? server.args ?? []
  if (
    typeof command !== 'string' ||
    !command.trim() ||
    !Array.isArray(args) ||
    !args.every((arg: unknown): arg is string => typeof arg === 'string')
  )
    return invalid()
  const env = inputs(
    stringMap(commandObject?.env ?? server.env ?? server.environment),
    secrets,
    false,
    emptyAsLiteral,
  )
  return { name, source, secrets, spec: { type: 'stdio', command, args, env } }
}

function readDocument(text: string, layout: ConfigLayout): Dictionary {
  const content = text.startsWith('\uFEFF') ? text.slice(1) : text
  if (content.trim() === '') return {}
  if (layout === 'codex') {
    let result: unknown
    try {
      result = parseToml(content)
    } catch (error) {
      throw tomlConfigError(error, 'parse')
    }
    return object(result) ?? invalid()
  }
  if (layout === 'yaml') {
    let result: unknown
    try {
      const document = parseDocument(content, {
        customTags: [
          {
            tag: 'tag:yaml.org,2002:js',
            resolve: (value: string) => {
              const name = /^process\.env\.([a-zA-Z_][a-zA-Z_0-9]*)$/.exec(value)?.[1]
              return name ? '${' + name + '}' : null
            },
          },
        ],
      })
      const firstError = document.errors[0]
      if (firstError) {
        const pos = firstError.linePos?.[0]
        throw new McpConfigError('invalid-yaml', pos?.line, pos?.col)
      }
      if (document.contents === null) return {}
      result = document.toJS({ maxAliasCount: 0 })
      if (Array.isArray(result)) return { patches: result }
    } catch (error) {
      if (error instanceof McpConfigError) throw error
      throw new McpConfigError('invalid-yaml')
    }
    return object(result) ?? invalid()
  }
  const errors: ParseError[] = []
  const parsed: unknown = parseJsonc(content, errors, {
    allowTrailingComma: true,
    allowEmptyContent: true,
  })
  const error = errors[0]
  if (error) {
    const { line, column } = jsonLineColumn(content, error.offset)
    throw new McpConfigError('invalid-json', line, column)
  }
  if (parsed === undefined) return {}
  return object(parsed) ?? invalid()
}

function entries(value: unknown): [string, unknown][] {
  return value === undefined ? [] : Object.entries(object(value) ?? invalid())
}

function zedEntry(raw: unknown): unknown {
  const server = object(raw)
  if (server?.source === 'extension' && !server.command && !server.url) return { enabled: false }
  const settings = object(server?.settings)
  return server && settings ? { ...settings, ...server } : raw
}

export function parseMcpConfig(
  text: string,
  file: McpConfigFile,
): { servers: ConfiguredMcp[]; error?: McpDiscoveryFileError } {
  const { path, agentId, app, project } = file
  const source = { path, agentId, app, project }
  try {
    const config = readDocument(text, file.layout)
    const servers: ConfiguredMcp[] = []
    let malformed = false
    const add = (
      values: unknown,
      origin: McpConfigSource,
      map = (value: unknown) => value,
    ): void => {
      for (const [name, raw] of entries(values)) {
        try {
          const server = configuredMcp(name, map(raw), origin)
          if (server) servers.push(server)
        } catch {
          malformed = true
        }
      }
    }
    switch (file.layout) {
      case 'claude': {
        const projects = object(config.projects)
        const disabled = new Set<string>()
        if (file.respectProjectDisabled) {
          for (const projectPath of file.projects ?? []) {
            const list = object(projects?.[projectPath])?.disabledMcpServers
            if (Array.isArray(list)) {
              for (const item of list) if (typeof item === 'string') disabled.add(item)
            }
          }
        }
        add(config.mcpServers, source)
        for (const projectPath of file.projects ?? []) {
          add(object(projects?.[projectPath])?.mcpServers, { ...source, project: projectPath })
        }
        if (disabled.size > 0) {
          const active = servers.filter((server) => !disabled.has(server.name))
          return malformed
            ? { servers: active, error: { source, reason: 'invalid-server' } }
            : { servers: active }
        }
        break
      }
      case 'codex':
        if (Array.isArray(config.mcp_servers)) {
          for (const raw of config.mcp_servers) {
            const item = object(raw)
            if (!item || typeof item.name !== 'string') malformed = true
            else add({ [item.name]: item }, source)
          }
        } else add(config.mcp_servers, source)
        break
      case 'opencode':
        add(object(config.mcp)?.servers ?? config.mcp, source)
        break
      case 'vscode':
        add(config.servers ?? config.mcpServers, source)
        break
      case 'zed':
        add(config.context_servers, source, zedEntry)
        break
      case 'yaml':
        add(
          config.mcpServers ?? config.mcp_servers ?? object(config.mcp)?.servers ?? config.mcp,
          source,
        )
        for (const patch of Array.isArray(config.patches) ? config.patches : []) {
          const inserted = object(patch)?.insert
          for (const raw of Array.isArray(inserted) ? inserted : []) {
            const item = object(raw)
            if (item?.name !== '@deepseek-ai/dsh-mcp-client') continue
            const settings = object(item.config)
            if (typeof settings?.serverName === 'string')
              add({ [settings.serverName]: settings }, source)
            else malformed = true
          }
        }
        break
      case 'standard':
        add(config.mcpServers ?? config.servers, source)
        break
    }
    return malformed ? { servers, error: { source, reason: 'invalid-server' } } : { servers }
  } catch (error) {
    return {
      servers: [],
      error:
        error instanceof McpConfigError
          ? { source, reason: error.reason, line: error.line }
          : { source, reason: 'unreadable' },
    }
  }
}

/**
 * Every MCP server name declared in `text` for `file.layout`, including entries that are disabled
 * or fail `configuredMcp` validation. Agents that deep-merge `mcp_servers` by name (such as Codex)
 * still reject or merge into these keys when Kettu injects a server under the same name.
 */
export function parseConfiguredMcpNames(text: string, file: McpConfigFile): string[] {
  let config: Dictionary
  try {
    config = readDocument(text, file.layout)
  } catch {
    return []
  }
  const names = new Set<string>()
  const addKeys = (value: unknown): void => {
    const table = object(value)
    if (!table) return
    for (const name of Object.keys(table)) names.add(name)
  }
  switch (file.layout) {
    case 'claude': {
      const projects = object(config.projects)
      const disabled = new Set<string>()
      if (file.respectProjectDisabled) {
        for (const projectPath of file.projects ?? []) {
          const list = object(projects?.[projectPath])?.disabledMcpServers
          if (Array.isArray(list)) {
            for (const item of list) if (typeof item === 'string') disabled.add(item)
          }
        }
      }
      addKeys(config.mcpServers)
      for (const projectPath of file.projects ?? []) {
        addKeys(object(projects?.[projectPath])?.mcpServers)
      }
      for (const name of disabled) names.delete(name)
      break
    }
    case 'codex':
      if (Array.isArray(config.mcp_servers)) {
        for (const raw of config.mcp_servers) {
          const item = object(raw)
          if (typeof item?.name === 'string') names.add(item.name)
        }
      } else {
        addKeys(config.mcp_servers)
      }
      break
    case 'opencode':
      addKeys(object(config.mcp)?.servers ?? config.mcp)
      break
    case 'vscode':
      addKeys(config.servers ?? config.mcpServers)
      break
    case 'zed':
      addKeys(config.context_servers)
      break
    case 'yaml':
      addKeys(config.mcpServers ?? config.mcp_servers ?? object(config.mcp)?.servers ?? config.mcp)
      for (const patch of Array.isArray(config.patches) ? config.patches : []) {
        const inserted = object(patch)?.insert
        for (const raw of Array.isArray(inserted) ? inserted : []) {
          const item = object(raw)
          if (item?.name !== '@deepseek-ai/dsh-mcp-client') continue
          const settings = object(item.config)
          if (typeof settings?.serverName === 'string') names.add(settings.serverName)
        }
      }
      break
    case 'standard':
      addKeys(config.mcpServers ?? config.servers)
      break
  }
  return [...names]
}

export function importedServer(
  id: string,
  configured: ConfiguredMcp,
  name: string,
  agents: MarketServer['agents'],
  sources: McpConfigSource[],
): MarketServer {
  return {
    id,
    name,
    title: name,
    source: 'manual',
    version: null,
    spec: configured.spec,
    agents,
    on: true,
    importedFrom: sources,
  }
}
