// Shared proxy health state, connection test contracts, URL sanitization, and sign-in suppression
// helpers used across the agent host and renderer.

import {
  DEFAULT_SETTINGS,
  resolveEffectiveAgentProxy,
  type AgentProxySettings,
  type CustomProxyUrlIssue,
  type ProxySettings,
} from './settings'
import type { AgentId } from './thread'

/** Where an active proxy configuration originated. */
export type ProxySource = 'custom' | 'agent-custom' | 'env' | 'system' | 'direct'

/** Non-direct proxy source for an active proxy endpoint. */
export type ActiveProxySource = Exclude<ProxySource, 'direct'>

/** Host-wide proxy reachability snapshot broadcast to clients. */
export interface ProxyHealthStatus {
  /** 'ok' when no active proxy is known unreachable; 'unreachable' when a proxy TCP probe failed. */
  state: 'ok' | 'unreachable'
  /** Sanitized proxy address without credentials, paths, or query strings (e.g. http://127.0.0.1:7890). */
  proxyUrl: string | null
  /** Source of the unreachable proxy, or null when state is 'ok'. */
  source: ActiveProxySource | null
  /** 'global' when the global proxy is down; 'agent' when only per-agent custom override(s) are down. */
  scope: 'global' | 'agent' | null
  /** Agent IDs affected by unreachable per-agent custom proxies (empty when state is 'ok'). */
  affectedAgents: AgentId[]
  /** Sanitized OS socket error code (e.g. ECONNREFUSED, ETIMEDOUT), or null. */
  errorCode: string | null
  /** Timestamp in milliseconds of the latest health check. */
  checkedAt: number
}

/** Parameters for the `proxy.test` host RPC. */
export interface ProxyTestParams {
  /** Optional agent ID whose effective proxy should be tested (Settings > Agents > Proxy). */
  agentId?: AgentId
  /** Optional explicit proxy URL to test (such as an unsaved draft in Settings). */
  url?: string
}

/** Outcome of testing proxy connectivity via `proxy.test`. */
export type ProxyTestResult =
  | {
      status: 'reachable'
      /** Sanitized proxy address without credentials. */
      proxyUrl: string
      source: ActiveProxySource
      latencyMs: number
    }
  | {
      status: 'unreachable'
      /** Sanitized proxy address without credentials. */
      proxyUrl: string
      source: ActiveProxySource
      errorCode: string | null
      latencyMs: number
    }
  | {
      status: 'direct'
      proxyUrl: null
      source: 'direct'
    }
  | {
      status: 'invalid'
      issue: CustomProxyUrlIssue
      proxyUrl: null
    }

const DISPLAY_PROXY_PROTOCOLS: Readonly<Record<string, string>> = {
  'http:': 'http:',
  'https:': 'https:',
  'socks:': 'socks5:',
  'socks4:': 'socks4:',
  'socks4a:': 'socks4:',
  'socks5:': 'socks5:',
  'socks5h:': 'socks5:',
}

/** Returns a default healthy proxy status snapshot. */
export function healthyProxyStatus(checkedAt = 0): ProxyHealthStatus {
  return {
    state: 'ok',
    proxyUrl: null,
    source: null,
    scope: null,
    affectedAgents: [],
    errorCode: null,
    checkedAt,
  }
}

/**
 * Formats a proxy URL for UI display and logs, strictly stripping embedded credentials,
 * paths, query strings, and fragments. Returns null for empty or invalid URLs.
 */
export function sanitizeProxyDisplayUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed)) return null
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  const parsed = URL.parse(candidate)
  if (!parsed || !parsed.hostname) return null
  const protocol = DISPLAY_PROXY_PROTOCOLS[parsed.protocol]
  if (!protocol) return null
  return `${protocol}//${parsed.host}`
}

/** Whether two `ProxyHealthStatus` snapshots carry the same user-visible health state. */
export function sameProxyHealthStatus(a: ProxyHealthStatus, b: ProxyHealthStatus): boolean {
  if (
    a.state !== b.state ||
    a.proxyUrl !== b.proxyUrl ||
    a.source !== b.source ||
    a.scope !== b.scope ||
    a.errorCode !== b.errorCode ||
    a.affectedAgents.length !== b.affectedAgents.length
  ) {
    return false
  }
  for (let i = 0; i < a.affectedAgents.length; i++) {
    if (a.affectedAgents[i] !== b.affectedAgents[i]) return false
  }
  return true
}

/**
 * Whether `agentId` is currently routed through an unreachable proxy according to `health` and
 * the host's proxy settings. Used to suppress false sign-in prompts while a proxy is down.
 */
export function isAgentAffectedByProxyOutage(
  agentId: AgentId,
  health: ProxyHealthStatus | null | undefined,
  settings?: {
    proxy?: ProxySettings
    agentProxies?: Partial<Record<AgentId, AgentProxySettings>>
  },
): boolean {
  if (!health || health.state !== 'unreachable') return false
  if (health.affectedAgents.includes(agentId)) return true
  if (health.scope !== 'global') return false
  const effective = resolveEffectiveAgentProxy(
    settings?.proxy ?? DEFAULT_SETTINGS.proxy,
    settings?.agentProxies?.[agentId],
  )
  if (effective.kind === 'direct') return false
  if (effective.kind === 'custom' && effective.source === 'agent') {
    const agentUrl = sanitizeProxyDisplayUrl(effective.url)
    return agentUrl !== null && agentUrl === health.proxyUrl
  }
  return true
}
