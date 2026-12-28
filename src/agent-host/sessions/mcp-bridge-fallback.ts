// Decides when an ACP agent should reach Kettu's HTTP MCP endpoints through the bundled
// `kettu-mcp-bridge` stdio helper instead of direct HTTP:
// 1. Static rule: Antigravity >= 1.6.4 on Windows, where `agy acp` advertises `mcpCapabilities.http`
//    but never connects to HTTP servers passed in `session/new`.
// 2. Runtime rule (in-memory only): on any platform, if an ACP agent completes a turn normally
//    after being given Kettu over HTTP without ever connecting (`hasConnected === false`) and
//    without the user disabling Kettu MCP in the agent's own config, remember `(agentId, version)`
//    so future opens and new sessions use the stdio bridge.

import os from 'node:os'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { harnessOf, type AgentId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { StopReason } from '@shared/thread'
import { readAgyMcpConfig } from '../acp/agy-context'
import { parseAgyRule } from '../acp/agy-auto-policy'
import type { AgentRuntime } from '../agent-manager/deps'
import type { McpServer } from '../connection'
import { SERVICE_NAME } from '../service-name'
import { compareVersions, normalizeVersion } from '../versions'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'

/** First Antigravity CLI version known to ignore ACP HTTP MCP servers on Windows. */
export const AGY_WIN_HTTP_BROKEN_SINCE = '1.6.4'

/** Whether this platform, agent and version are known to ignore ACP HTTP MCP servers. */
export function isKnownBrokenHttpMcp(
  platform: Platform,
  agentId: AgentId,
  version: string | null | undefined,
): boolean {
  if (platform !== 'win32') return false
  if (harnessOf(agentId) !== 'antigravity') return false
  const normalized = normalizeVersion(version)
  if (normalized === null) return false
  return compareVersions(normalized, AGY_WIN_HTTP_BROKEN_SINCE) >= 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readJsonObject(file: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function isServerDisabledInMap(container: Record<string, unknown> | null): boolean {
  if (!container || !isRecord(container.mcpServers)) return false
  const kettu = container.mcpServers[SERVICE_NAME]
  return isRecord(kettu) && kettu.disabled === true
}

function deniesAllKettuMcp(list: unknown): boolean {
  if (!Array.isArray(list)) return false
  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const parsed = parseAgyRule(raw)
    if (!parsed || parsed.action !== 'mcp') continue
    const target = parsed.target.trim().toLowerCase()
    if (
      target === '*' ||
      target === '*/*' ||
      target === SERVICE_NAME ||
      target === `${SERVICE_NAME}/*`
    ) {
      return true
    }
  }
  return false
}

/**
 * Checks whether the user explicitly disabled or denied Kettu's MCP server in Antigravity's own
 * configuration files under `geminiDir` (or `<home>/.gemini`). Never falls back to `os.homedir()`
 * when neither path is provided so isolated tests cannot touch host files.
 */
export async function isAgyKettuMcpUserDisabled(
  home: string | undefined,
  geminiDir?: string,
): Promise<boolean> {
  const base = geminiDir ?? (home ? path.join(home, '.gemini') : null)
  if (!base) return false
  const [sharedMcp, cliMcp, settings, sharedConfig] = await Promise.all([
    readJsonObject(path.join(base, 'config', 'mcp_config.json')),
    readJsonObject(path.join(base, 'antigravity-cli', 'mcp_config.json')),
    readJsonObject(path.join(base, 'antigravity-cli', 'settings.json')),
    readJsonObject(path.join(base, 'config', 'config.json')),
  ])
  if (isServerDisabledInMap(sharedMcp) || isServerDisabledInMap(cliMcp)) return true
  if (settings) {
    if (settings.mcpEnabled === false || isServerDisabledInMap(settings)) return true
    if (
      Array.isArray(settings.disabledMcpServers) &&
      settings.disabledMcpServers.some(
        (name) => typeof name === 'string' && name.toLowerCase() === SERVICE_NAME,
      )
    ) {
      return true
    }
    if (isRecord(settings.permissions) && deniesAllKettuMcp(settings.permissions.deny)) {
      return true
    }
  }
  if (sharedConfig) {
    const user = isRecord(sharedConfig.userSettings)
      ? sharedConfig.userSettings
      : isRecord(sharedConfig.user_settings)
        ? sharedConfig.user_settings
        : null
    const grants = user
      ? isRecord(user.globalPermissionGrants)
        ? user.globalPermissionGrants
        : isRecord(user.global_permission_grants)
          ? user.global_permission_grants
          : null
      : null
    if (grants && deniesAllKettuMcp(grants.deny)) return true
  }
  return false
}

export async function readAgyMcpState(
  hooks: { home?: string; agyGeminiDir?: string },
  target: Set<string>,
): Promise<boolean> {
  const home = hooks.home ?? os.homedir()
  const [servers, disabled] = await Promise.all([
    readAgyMcpConfig(home),
    isAgyKettuMcpUserDisabled(home, hooks.agyGeminiDir),
  ])
  for (const server of servers) target.add(server.name)
  return disabled
}

function versionKey(agentId: AgentId, version: string | null | undefined): string {
  const normalized = normalizeVersion(version) ?? version?.trim() ?? ''
  return `${agentId}\0${normalized}`
}

/** Tracks in-memory which `(agentId, version)` pairs need the stdio MCP bridge fallback. */
export class McpBridgeFallback {
  private readonly broken = new Set<string>()
  private readonly sessionTransport = new Map<string, 'http' | 'stdio'>()
  private readonly disconnectedHttpSessions = new Set<string>()

  canUseStdioBridge(
    agentId: AgentId,
    runtime: Pick<AgentRuntime, 'init'> | null | undefined,
  ): boolean {
    if (!runtime) return false
    const caps = runtime.init.capabilities
    if (!caps.mcpHttp || !caps.mcpStdio) return false
    return runtime.init.protocolVersion !== undefined || harnessOf(agentId) === 'antigravity'
  }

  shouldUseBridge(
    platform: Platform,
    agentId: AgentId,
    runtime: Pick<AgentRuntime, 'init'> | null | undefined,
    hasBridge = true,
  ): boolean {
    if (!hasBridge || !runtime || !this.canUseStdioBridge(agentId, runtime)) return false
    return (
      isKnownBrokenHttpMcp(platform, agentId, runtime.init.version) ||
      this.broken.has(versionKey(agentId, runtime.init.version))
    )
  }

  libraryTransports(
    platform: Platform,
    agentId: AgentId,
    runtime: Pick<AgentRuntime, 'init'>,
    hasBridge: boolean,
  ): AgentRuntime['init']['capabilities'] {
    return this.shouldUseBridge(platform, agentId, runtime, hasBridge)
      ? { ...runtime.init.capabilities, mcpHttp: false }
      : runtime.init.capabilities
  }

  useBridge(
    agentId: AgentId,
    runtime: Pick<AgentRuntime, 'init'> | null | undefined,
    deps: Pick<SessionManagerDeps, 'platform' | 'mcp'>,
  ): boolean {
    return this.shouldUseBridge(deps.platform, agentId, runtime, deps.mcp?.hasBridge?.() === true)
  }

  transports(
    agentId: AgentId,
    runtime: Pick<AgentRuntime, 'init'>,
    deps: Pick<SessionManagerDeps, 'platform' | 'mcp'>,
  ): AgentRuntime['init']['capabilities'] {
    return this.libraryTransports(deps.platform, agentId, runtime, deps.mcp?.hasBridge?.() === true)
  }

  noteHanded(sessionId: string, servers: readonly McpServer[]): void {
    this.disconnectedHttpSessions.delete(sessionId)
    const kettu = servers.find((server) => server.name === SERVICE_NAME)
    if (!kettu) this.sessionTransport.delete(sessionId)
    else this.sessionTransport.set(sessionId, kettu.type === 'stdio' ? 'stdio' : 'http')
  }

  forgetSession(sessionId: string): void {
    this.sessionTransport.delete(sessionId)
    this.disconnectedHttpSessions.delete(sessionId)
  }

  /** Whether `sessionId` completed a turn over HTTP MCP without connecting and fell back to stdio. */
  didSessionFallBack(sessionId: string): boolean {
    return this.disconnectedHttpSessions.has(sessionId)
  }

  /**
   * Records `(agentId, version)` for stdio bridge fallback after a turn finishes normally without
   * ever connecting to Kettu's HTTP MCP server. Returns `true` when newly recorded.
   */
  noteTurnEnded(params: {
    sessionId: string
    agentId: AgentId
    runtime: Pick<AgentRuntime, 'init' | 'connection'> | null | undefined
    stopReason: StopReason | null
    hasConnected: boolean | null | undefined
    hasBridge: boolean
    log: (level: 'info' | 'warn', message: string) => void
  }): boolean {
    const { sessionId, agentId, runtime, stopReason, hasConnected, hasBridge, log } = params
    if (stopReason !== 'end_turn' && stopReason !== 'max_tokens') return false
    if (hasConnected !== false || !hasBridge || !runtime) return false
    if (this.sessionTransport.get(sessionId) !== 'http') return false
    if (!this.canUseStdioBridge(agentId, runtime)) return false
    if (runtime.connection.kettuMcpDisabled === true) return false
    this.disconnectedHttpSessions.add(sessionId)
    const key = versionKey(agentId, runtime.init.version)
    if (this.broken.has(key)) return false
    this.broken.add(key)
    log(
      'warn',
      `Session ${sessionId} (${agentId}): switching future opens on version ` +
        `${runtime.init.version ?? 'unknown'} from HTTP MCP to stdio bridge after a turn ` +
        'completed without connecting',
    )
    if (runtime.connection.refreshKettuMcpDisabled) {
      void runtime.connection
        .refreshKettuMcpDisabled()
        .then((disabled) => {
          if (disabled) this.broken.delete(key)
        })
        .catch(() => {})
    }
    return true
  }

  noteTurnEndedForLive(
    live: Live,
    stopReason: StopReason | null,
    deps: Pick<SessionManagerDeps, 'mcp' | 'agents' | 'diagnostics'>,
  ): boolean {
    const { agentId } = live.record
    return this.noteTurnEnded({
      sessionId: live.id,
      agentId,
      runtime: deps.agents.runtime(agentId),
      stopReason,
      hasConnected: deps.mcp?.hasConnected?.(live.id),
      hasBridge: deps.mcp?.hasBridge?.() === true,
      log: (level, message) => deps.diagnostics.log(level, message),
    })
  }
}
