// Validation and normalization helpers for global, built-in browser, and per-agent proxy settings.

import {
  checkCustomProxyUrl,
  hasInvalidCustomProxyPort,
  normalizeCustomProxyUrl,
  type AgentProxySettings,
  type BrowserProxySettings,
  type ProxySettings,
} from '@shared/settings'
import { isAgentId } from '@shared/thread'

const MAX_URL_LENGTH = 2048
const MAX_NO_PROXY_LENGTH = 4096

export interface ProxyCheckOptions {
  rejectSocksCredentials?: boolean
  rejectPathQueryFragment?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function checkProxyUrlField(
  rawUrl: unknown,
  path: string,
  socksHint: string,
  options: ProxyCheckOptions = {},
): string | null {
  const { rejectSocksCredentials = true, rejectPathQueryFragment = true } = options
  if (typeof rawUrl !== 'string' || rawUrl.length > MAX_URL_LENGTH) {
    return `"${path}.url" must be a string of at most ${MAX_URL_LENGTH} characters`
  }
  const issue = checkCustomProxyUrl(rawUrl)
  if (issue === 'socks-credentials') {
    return rejectSocksCredentials ? `"${path}.url" ${socksHint}` : null
  }
  if (issue === 'path-query-fragment') {
    return rejectPathQueryFragment
      ? `"${path}.url" cannot include a path, query, or fragment; use only scheme://host:port`
      : null
  }
  if (issue === 'invalid') {
    return hasInvalidCustomProxyPort(rawUrl)
      ? `"${path}.url" port must be a number from 1 to 65535`
      : `"${path}.url" must be a proxy URL such as http://proxy.example.com:8080`
  }
  return null
}

/** Validates global proxy settings (environment / custom / off). */
export function checkProxy(
  value: unknown,
  path: string,
  options: ProxyCheckOptions = {},
): string | null {
  if (!isRecord(value)) return `"${path}" must be an object`
  if (value.mode === 'environment' || value.mode === 'off') {
    const extra = Object.keys(value).find((key) => key !== 'mode')
    return extra ? `Unknown setting "${path}.${extra}"` : null
  }
  if (value.mode !== 'custom') return `"${path}.mode" must be one of "environment", "custom", "off"`
  const extra = Object.keys(value).find(
    (key) => !['mode', 'url', 'noProxy', 'applyToBrowser'].includes(key),
  )
  if (extra) return `Unknown setting "${path}.${extra}"`
  const urlProblem = checkProxyUrlField(
    value.url,
    path,
    'cannot include SOCKS credentials; Chromium/Electron does not support authenticated SOCKS proxies. Use an HTTP/HTTPS proxy, environment/system proxy, or a local unauthenticated SOCKS bridge.',
    options,
  )
  if (urlProblem) return urlProblem
  if (typeof value.noProxy !== 'string' || value.noProxy.length > MAX_NO_PROXY_LENGTH) {
    return `"${path}.noProxy" must be a string of at most ${MAX_NO_PROXY_LENGTH} characters`
  }
  if (value.applyToBrowser !== undefined && typeof value.applyToBrowser !== 'boolean') {
    return `"${path}.applyToBrowser" must be a boolean`
  }
  return null
}

/** Validates three-state built-in browser proxy settings (follow / direct / custom). */
export function checkBrowserProxy(
  value: unknown,
  path: string,
  options: ProxyCheckOptions = {},
): string | null {
  if (!isRecord(value)) return `"${path}" must be an object`
  if (value.mode === 'follow' || value.mode === 'direct') {
    const extra = Object.keys(value).find((key) => key !== 'mode')
    return extra ? `Unknown setting "${path}.${extra}"` : null
  }
  if (value.mode !== 'custom') return `"${path}.mode" must be one of "follow", "direct", "custom"`
  const extra = Object.keys(value).find((key) => !['mode', 'url', 'noProxy'].includes(key))
  if (extra) return `Unknown setting "${path}.${extra}"`
  const urlProblem = checkProxyUrlField(
    value.url,
    path,
    'cannot include SOCKS credentials; Chromium/Electron does not support authenticated SOCKS proxies. Use an HTTP/HTTPS proxy, follow global / no proxy, or a local unauthenticated SOCKS bridge.',
    options,
  )
  if (urlProblem) return urlProblem
  if (typeof value.noProxy !== 'string' || value.noProxy.length > MAX_NO_PROXY_LENGTH) {
    return `"${path}.noProxy" must be a string of at most ${MAX_NO_PROXY_LENGTH} characters`
  }
  return null
}

/** Validates a three-state per-agent proxy override (follow / direct / custom). */
export function checkAgentProxy(
  value: unknown,
  path: string,
  options: ProxyCheckOptions = {},
): string | null {
  return checkBrowserProxy(value, path, options)
}

/** Validates a per-agent proxy patch map: each agent id maps to a proxy setting or null to clear. */
export function checkAgentProxies(value: unknown, path: string): string | null {
  if (!isRecord(value)) return `"${path}" must be an object`
  for (const [id, entry] of Object.entries(value)) {
    if (!isAgentId(id)) return `"${path}.${id}" is not an agent id`
    if (entry === null) continue
    const problem = checkAgentProxy(entry, `${path}.${id}`)
    if (problem) return problem
  }
  return null
}

/** Normalizes global proxy settings, trimming whitespace and stripping a single trailing slash. */
export function normalizeProxy(proxy: ProxySettings): ProxySettings {
  if (proxy.mode === 'environment') return { mode: 'environment' }
  if (proxy.mode === 'off') return { mode: 'off' }
  return {
    mode: 'custom',
    url: normalizeCustomProxyUrl(proxy.url),
    noProxy: proxy.noProxy.trim(),
    ...(proxy.applyToBrowser ? { applyToBrowser: true } : {}),
  }
}

/** Normalizes browser proxy settings, trimming whitespace and stripping a single trailing slash. */
export function normalizeBrowserProxy(proxy: BrowserProxySettings): BrowserProxySettings {
  if (proxy.mode === 'follow') return { mode: 'follow' }
  if (proxy.mode === 'direct') return { mode: 'direct' }
  return {
    mode: 'custom',
    url: normalizeCustomProxyUrl(proxy.url),
    noProxy: proxy.noProxy.trim(),
  }
}

/** Normalizes a per-agent proxy override, trimming custom URL and bypass list whitespace. */
export function normalizeAgentProxy(proxy: AgentProxySettings): AgentProxySettings {
  return normalizeBrowserProxy(proxy)
}
