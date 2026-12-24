// What Codex's own configuration brings to a thread: its MCP servers and plugins, by layer.

import type { ConfigReadResponse } from './protocol'

/** Codex bundled computer-use plugins disabled whenever Kettu disables native computer use. */
export const CODEX_BUNDLED_COMPUTER_USE_PLUGINS = [
  'unified-computer-use@openai-bundled',
  'computer-use@openai-bundled',
] as const

const CODEX_COMPUTER_USE_PLUGIN_RE = /(?:^|[-_/@])computer[-_]?use(?:$|[-_/@])|cua_repl/i
export const CODEX_COMPUTER_USE_MCP_SERVERS = ['cua_repl', 'cua'] as const

type McpServerTransport = { command: string } | { url: string }

export interface ConfiguredMcpServers {
  /** Every `mcp_servers` key present in the layers Codex will load for this thread. */
  names: ReadonlySet<string>
  /** Subset of `names` that are enabled (not explicitly `enabled: false`) in those layers. */
  enabled: ReadonlySet<string>
  /** Minimal transport (`command` or `url`) from active layers, preserved on disabled overrides. */
  transports: ReadonlyMap<string, McpServerTransport>
  /** Configured plugin ids in active layers matching Codex's computer-use / CUA plugins. */
  computerUsePlugins: ReadonlySet<string>
  /** Enabled servers that no trusted project configures: what the user installed in Codex. */
  own: ReadonlySet<string>
  /** Plugins outside the project's configuration, which bring skills and servers of their own. */
  ownPlugins: ReadonlySet<string>
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mcpServerTable(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value.mcp_servers)) return {}
  return value.mcp_servers
}

function pluginTable(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value.plugins)) return {}
  return value.plugins
}

function mcpServerTransport(value: unknown): McpServerTransport | null {
  if (!isRecord(value)) return null
  const command =
    typeof value.command === 'string' && value.command.trim() !== '' ? value.command : null
  const url = typeof value.url === 'string' && value.url.trim() !== '' ? value.url : null
  if (command && url) return null
  if (command) return { command }
  if (url) return { url }
  return null
}

/**
 * Extracts the `mcp_servers` keys Codex will load for a thread from `config/read`: all non-project
 * layers (user, system, MDM, CLI) always apply, while `project` layers apply only when the thread
 * trusts the folder. Includes disabled entries because Codex still deep-merges overrides into them.
 */
export function extractConfiguredMcp(
  response: ConfigReadResponse,
  projectTrusted: boolean,
): ConfiguredMcpServers {
  const names = new Set<string>()
  const enabledState = new Map<string, boolean>()
  const transports = new Map<string, McpServerTransport>()
  const computerUsePlugins = new Set<string>()
  const effective = mcpServerTable(response.config)
  const effectivePlugins = pluginTable(response.config)
  if (Array.isArray(response.layers) && response.layers.length > 0) {
    const allLayerNames = new Set<string>()
    const allLayerPlugins = new Set<string>()
    // Layers are returned highest precedence first; walk lowest-to-highest so overrides win.
    for (const layer of [...response.layers].reverse()) {
      const table = mcpServerTable(layer.config)
      const plugins = pluginTable(layer.config)
      const active = projectTrusted || layer.name?.type !== 'project'
      for (const [name, raw] of Object.entries(table)) {
        allLayerNames.add(name)
        if (!active) continue
        names.add(name)
        if (isRecord(raw) && typeof raw.enabled === 'boolean') {
          enabledState.set(name, raw.enabled)
        } else if (!enabledState.has(name)) {
          enabledState.set(name, true)
        }
        const transport = mcpServerTransport(raw)
        if (transport) transports.set(name, transport)
      }
      for (const pluginId of Object.keys(plugins)) {
        allLayerPlugins.add(pluginId)
        if (!active) continue
        if (CODEX_COMPUTER_USE_PLUGIN_RE.test(pluginId)) computerUsePlugins.add(pluginId)
      }
    }
    // Include keys from `config.mcp_servers` that did not originate from any reported layer.
    for (const [name, raw] of Object.entries(effective)) {
      if (allLayerNames.has(name)) continue
      names.add(name)
      enabledState.set(name, !(isRecord(raw) && raw.enabled === false))
      const transport = mcpServerTransport(raw)
      if (transport) transports.set(name, transport)
    }
    for (const pluginId of Object.keys(effectivePlugins)) {
      if (allLayerPlugins.has(pluginId)) continue
      if (CODEX_COMPUTER_USE_PLUGIN_RE.test(pluginId)) computerUsePlugins.add(pluginId)
    }
  } else {
    for (const [name, raw] of Object.entries(effective)) {
      names.add(name)
      enabledState.set(name, !(isRecord(raw) && raw.enabled === false))
      const transport = mcpServerTransport(raw)
      if (transport) transports.set(name, transport)
    }
    for (const pluginId of Object.keys(effectivePlugins)) {
      if (CODEX_COMPUTER_USE_PLUGIN_RE.test(pluginId)) computerUsePlugins.add(pluginId)
    }
  }
  const project = (Array.isArray(response.layers) && projectTrusted ? response.layers : []).filter(
    (layer) => layer.name?.type === 'project',
  )
  const projectNames = new Set(
    project.flatMap((layer) => Object.keys(mcpServerTable(layer.config))),
  )
  const projectPlugins = new Set(project.flatMap((layer) => Object.keys(pluginTable(layer.config))))
  const enabled = new Set([...names].filter((name) => enabledState.get(name) !== false))
  return {
    names,
    enabled,
    transports,
    computerUsePlugins,
    own: new Set([...enabled].filter((name) => !projectNames.has(name))),
    ownPlugins: new Set(
      Object.keys(effectivePlugins).filter((pluginId) => !projectPlugins.has(pluginId)),
    ),
  }
}
