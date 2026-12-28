// Generating per-session `--patch` YAML overlays for DeepSeek Harness (`dsh --profile sdk` and
// `sdk-preset`): mounting Kettu's MCP servers, custom model providers, and selected agent presets
// while keeping all secrets in `SECRET`-named environment variables so dsh excludes them from tool
// subprocesses.

import type { McpServer } from '../connection'
import type { DshProviderLaunchPayload } from '../providers/adapters'
import { DEFAULT_LEVEL } from './options'

/**
 * How long dsh waits for one MCP server to start. dsh answers `initialize` only once every server
 * settled; it starts them side by side, so several slow ones still fit in `INITIALIZE_TIMEOUT_MS`.
 */
const MCP_STARTUP_TIMEOUT_MS = 20_000

const DSH_THINKING_LEVELS: readonly string[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

/** A name dsh takes for an MCP server: letters, digits, `_` and `-`, at most 32. */
export function serverName(name: string, taken: ReadonlySet<string>): string {
  const base = name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'mcp'
  let candidate = base
  for (let n = 2; taken.has(candidate); n++) {
    const suffix = `_${n}`
    candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`
  }
  return candidate
}

/**
 * The `--patch` rows that mount Kettu's MCP servers, and the variables that carry every header and
 * environment value: the file names only the variables, whose names hold `SECRET`, so dsh keeps
 * them from its tools.
 */
export function mcpPatch(servers: readonly McpServer[]): {
  yaml: string
  env: Record<string, string>
} {
  const env: Record<string, string> = {}
  const taken = new Set<string>()
  const lines = ['- insert:']
  let n = 0
  const secret = (value: string): string => {
    const name = `KETTU_MCP_SECRET_${n++}`
    env[name] = value
    return `!!js process.env.${name}`
  }
  const q = (value: string): string => JSON.stringify(value)
  servers.forEach((server, index) => {
    if (server.type === 'sse') return
    const name = serverName(server.name, taken)
    taken.add(name)
    lines.push(`    - id: ${q(`kettu-mcp-${index}`)}`)
    lines.push(`      name: '@deepseek-ai/dsh-mcp-client'`)
    lines.push('      config:')
    lines.push(`        serverName: ${q(name)}`)
    lines.push(`        startupTimeoutMs: ${MCP_STARTUP_TIMEOUT_MS}`)
    if (server.type === 'http') {
      lines.push(`        transport: streamable-http`)
      lines.push(`        url: ${q(server.url)}`)
      if (server.headers.length > 0) {
        lines.push('        headers:')
        for (const header of server.headers)
          lines.push(`          ${q(header.name)}: ${secret(header.value)}`)
      }
    } else if (server.type === 'stdio') {
      lines.push(`        transport: stdio`)
      lines.push(`        command: ${q(server.command)}`)
      lines.push(`        args: [${server.args.map(q).join(', ')}]`)
      if (server.env.length > 0) {
        lines.push('        env:')
        for (const variable of server.env)
          lines.push(`          ${q(variable.name)}: ${secret(variable.value)}`)
      }
    }
  })
  return { yaml: taken.size > 0 ? `${lines.join('\n')}\n` : '', env }
}

export function normalizeProviderEfforts(levels?: readonly string[] | null): string[] {
  if (!levels || levels.length === 0) return []
  const out: string[] = []
  for (const raw of levels) {
    const mapped = raw === 'none' ? 'off' : raw
    if (DSH_THINKING_LEVELS.includes(mapped) && !out.includes(mapped)) out.push(mapped)
  }
  // dsh-llm-pi-ai requires at least one thinking level beyond "off".
  return out.some((level) => level !== 'off') ? out : []
}

export function defaultProviderEffort(efforts: readonly string[]): string | null {
  if (efforts.length === 0) return null
  if (efforts.includes('medium')) return 'medium'
  return efforts.find((level) => level !== 'off') ?? efforts[0]!
}

/**
 * Compiles a per-session direct model provider specification into temporary `dsh --profile sdk
 * --patch` YAML rows and in-memory environment variables without touching `cordis.patch.yml` or
 * `.credentials.yaml`. Keys pass through `apiKeyEnv` and custom headers through `!!js process.env.*`
 * using `SECRET`-named variables so dsh withholds them from tool subprocesses.
 */
export function providerPatch(
  spec: DshProviderLaunchPayload,
  reasoningEffort?: string | null,
): {
  yaml: string
  env: Record<string, string>
} {
  const env: Record<string, string> = {}
  const q = (value: string): string => JSON.stringify(value)
  const lines: string[] = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    `      ${q(spec.providerKey)}:`,
    `        displayName: ${q(spec.displayName)}`,
    `        api: ${q(spec.api)}`,
    `        baseURL: ${q(spec.baseUrl)}`,
  ]
  if (spec.apiKey !== null) {
    const keyEnv = 'KETTU_PROVIDER_SECRET_KEY'
    env[keyEnv] = spec.apiKey
    lines.push(`        apiKeyEnv: ${q(keyEnv)}`)
  }
  const headerEntries = Object.entries(spec.headers ?? {})
  if (headerEntries.length > 0) {
    lines.push('        headers:')
    headerEntries.forEach(([name, value], index) => {
      const headerEnv = `KETTU_PROVIDER_SECRET_HEADER_${index}`
      env[headerEnv] = value
      lines.push(`          ${q(name)}: !!js process.env.${headerEnv}`)
    })
  }
  let activeEfforts: string[] = []
  lines.push('        models:')
  for (const model of spec.models) {
    lines.push(`          - id: ${q(model.id)}`)
    lines.push(`            name: ${q(model.name)}`)
    if (
      typeof model.contextWindow === 'number' &&
      Number.isInteger(model.contextWindow) &&
      model.contextWindow > 0
    ) {
      lines.push(`            contextWindow: ${model.contextWindow}`)
    }
    if (
      typeof model.maxTokens === 'number' &&
      Number.isInteger(model.maxTokens) &&
      model.maxTokens > 0
    ) {
      lines.push(`            maxTokens: ${model.maxTokens}`)
    }
    if (model.input && model.input.length > 0) {
      lines.push(`            input: [${model.input.map(q).join(', ')}]`)
    }
    const efforts = normalizeProviderEfforts(model.reasoningEfforts)
    if (model.id === spec.model) activeEfforts = efforts
    if (efforts.length > 0) {
      lines.push('            reasoningEfforts:')
      for (const level of efforts) {
        if (level === 'off') {
          lines.push('              off: null')
        } else {
          lines.push(`              ${level}: ${q(level)}`)
        }
      }
    }
  }
  const normalizedEffort =
    typeof reasoningEffort === 'string' &&
    reasoningEffort !== '' &&
    reasoningEffort !== DEFAULT_LEVEL
      ? reasoningEffort === 'none'
        ? 'off'
        : reasoningEffort
      : null
  lines.push('- id: agent-default-model')
  lines.push('  config:')
  lines.push(`    provider: ${q(spec.providerKey)}`)
  lines.push(`    model: ${q(spec.model)}`)
  if (normalizedEffort !== null && activeEfforts.includes(normalizedEffort)) {
    lines.push(`    reasoningEffort: ${q(normalizedEffort)}`)
  }
  return { yaml: `${lines.join('\n')}\n`, env }
}

/**
 * Emits a `--patch` overlay that selects `presetId` as `agent-preset-registry`'s default preset
 * for new sessions created by a `dsh --profile sdk-preset` process. Resumed sessions keep the
 * preset recorded in their own session log.
 */
export function presetPatch(presetId: string | null | undefined): string {
  const id = typeof presetId === 'string' ? presetId.trim() : ''
  if (!id) return ''
  return `- id: agent-preset-registry\n  config:\n    default: ${JSON.stringify(id)}\n`
}
