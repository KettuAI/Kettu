// The proxy of the daemon's own requests, as the app's sessions follow Settings › Advanced: the
// custom proxy, else the proxy variables the daemon runs with, plus automatic NO_PROXY bypass
// for any active self-hosted relay (`ownRelay`).

import { lookup } from 'node:dns'
import { setGlobalProxyFromEnv } from 'node:http'
import type { LookupFunction } from 'node:net'
import type { Platform } from '@shared/platform'
import { hasBypassRange } from '@shared/proxy-bypass'
import { redactProxyCredentials } from '@shared/proxy-text'
import {
  checkCustomProxyUrl,
  hasInvalidCustomProxyPort,
  hasProxyUrlPathQueryOrFragment,
  isUnusableSavedCustomProxyUrl,
  normalizeCustomProxyUrl,
  orderedEnabledOwnRelays,
  type ProxySettings,
  type SettingsFile,
} from '@shared/settings'
import type { Env } from '../agent-host/find-command'
import { proxyFetch } from '../agent-host/proxy-fetch'
import { normalizeProxyUrl, resolveProxyFromEnv } from '../agent-host/proxy-resolve'
import { onRoute } from '../agent-host/request-route'
import { applyProxy, stripProxyEnv } from '../agent-host/shell-env'
import { createLogger } from '../main/log'

const log = createLogger('proxy')

const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap((name) => [
  name,
  name.toLowerCase(),
])

const PROXY_URL_UPPER = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'])
const PROXY_ENV_UPPER = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'])
const DAEMON_PROCESS_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks:', 'socks5:'])

/** The last proxy input applied to the process's fetch, as JSON. */
let applied: string | null = null
/** Whether the cached `applied` entry fell back to direct connections after a proxy failure. */
let appliedFallbackDirect = false
/** Credential-redacted reason why the cached `applied` entry fell back to direct connections. */
let appliedFallbackReason: string | null = null
/** Puts the process's fetch back as it started, before the last proxy was set. */
let restore: (() => void) | null = null

/** Reports whether the daemon's process proxy is currently falling back to direct connections. */
export function daemonProcessProxyFallback(): { direct: boolean; reason: string | null } {
  return { direct: appliedFallbackDirect, reason: appliedFallbackReason }
}

function daemonPlatform(platform: NodeJS.Platform = process.platform): Platform {
  if (platform === 'darwin' || platform === 'win32') return platform
  return 'linux'
}

/**
 * Calls `setGlobalProxyFromEnv(variables)` while temporarily hiding proxy variables on
 * `process.env`. Undici's `EnvHttpProxyAgent` falls back to `process.env` for whichever of
 * `httpProxy`/`httpsProxy` is omitted from `variables`, which would otherwise re-introduce an
 * invalid or stripped variable from `process.env`.
 */
function applyGlobalProxyFromSanitizedEnv(variables: Env): () => void {
  const saved: Array<[string, string | undefined]> = []
  for (const key of Object.keys(process.env)) {
    if (PROXY_ENV_UPPER.has(key.toUpperCase())) {
      saved.push([key, process.env[key]])
      delete process.env[key]
    }
  }
  try {
    return setGlobalProxyFromEnv(variables)
  } finally {
    for (const [key, value] of saved) {
      if (value !== undefined) process.env[key] = value
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Strips any embedded `user:pass@` or `token@` credentials from proxy error text. */
function redactProxyErrorText(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]+@/gi, '$1•••@')
    .replace(/(^|[\s"'(=])[^/?#\s"'(=]+@/g, '$1•••@')
}

export type OwnRelayBypassInput = string | readonly string[] | null | undefined

function normalizeOwnRelayBypassUrls(input: OwnRelayBypassInput): string[] {
  if (!input) return []
  if (typeof input === 'string') return input.trim() ? [input.trim()] : []
  const out: string[] = []
  for (const url of input) {
    const trimmed = url.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

/**
 * Returns all enabled self-hosted relay URLs in priority order for automatic `NO_PROXY` bypass.
 */
export function ownRelayBypassUrls(
  settings:
    | {
        remote?: Partial<
          Pick<SettingsFile['remote'], 'ownRelayEnabled' | 'ownRelay' | 'ownRelays' | 'relayOrder'>
        >
      }
    | null
    | undefined,
): string[] {
  const remote = settings?.remote
  if (!remote) return []
  if (Array.isArray(remote.ownRelays) && remote.ownRelays.length > 0) {
    return orderedEnabledOwnRelays({
      ownRelays: remote.ownRelays,
      relayOrder: remote.relayOrder ?? [],
    }).map((entry) => entry.url)
  }
  if (!remote.ownRelayEnabled || !remote.ownRelay?.url) return []
  return [remote.ownRelay.url]
}

/**
 * Returns the primary active self-hosted relay URL from settings when enabled, or `null`
 * otherwise. Kept for legacy single-URL callers.
 */
export function ownRelayBypassUrl(
  settings:
    | {
        remote?: Partial<
          Pick<SettingsFile['remote'], 'ownRelayEnabled' | 'ownRelay' | 'ownRelays' | 'relayOrder'>
        >
      }
    | null
    | undefined,
): string | null {
  return ownRelayBypassUrls(settings)[0] ?? null
}

/**
 * Validates one daemon proxy URL with the same syntax, port, path/query/fragment, and protocol
 * rules for both saved `proxy.url` settings and environment proxy variables.
 */
function validateDaemonProxyUrl(
  raw: string,
  label: string,
  options: { allowBareHostPort?: boolean; allowSocksCredentials?: boolean } = {},
): { normalized: string; problem: null } | { normalized: null; problem: string } {
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed)) {
    return {
      normalized: null,
      problem: `${label} must use http, https, socks, or socks5 (such as http://proxy.example.com:8080)`,
    }
  }
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
  const candidate = hasScheme
    ? options.allowBareHostPort && /^socks5h:\/\//i.test(trimmed)
      ? `socks5://${trimmed.slice('socks5h://'.length)}`
      : trimmed
    : options.allowBareHostPort
      ? `http://${trimmed}`
      : trimmed
  const issue = checkCustomProxyUrl(candidate)
  if (issue === 'socks-credentials' && !options.allowSocksCredentials) {
    return {
      normalized: null,
      problem: `${label} cannot include SOCKS credentials; use an HTTP/HTTPS proxy or an unauthenticated local SOCKS bridge`,
    }
  }
  if (issue === 'path-query-fragment' || hasProxyUrlPathQueryOrFragment(candidate)) {
    return {
      normalized: null,
      problem: `${label} cannot include a path, query, or fragment; use only scheme://host:port`,
    }
  }
  if (issue === 'invalid') {
    return {
      normalized: null,
      problem: hasInvalidCustomProxyPort(candidate)
        ? `${label} port must be a number from 1 to 65535`
        : `${label} must use http, https, socks, or socks5 (such as http://proxy.example.com:8080)`,
    }
  }
  const normalized = options.allowBareHostPort
    ? normalizeProxyUrl(trimmed)
    : normalizeCustomProxyUrl(trimmed)
  const parsed = normalized ? URL.parse(normalized) : null
  if (!normalized || !parsed || !DAEMON_PROCESS_PROXY_PROTOCOLS.has(parsed.protocol)) {
    return {
      normalized: null,
      problem: `${label} protocol is not supported by the daemon; use an http, https, socks, or socks5 URL`,
    }
  }
  return { normalized, problem: null }
}

/**
 * Validates a custom proxy setting before the running daemon persists or applies it. Returns a
 * human-readable reason (without credentials) when rejected, or `null` when valid.
 */
export function validateDaemonCustomProxy(proxy: ProxySettings): string | null {
  if (proxy.mode !== 'custom') return null
  return validateDaemonProxyUrl(proxy.url, 'proxy.url').problem
}

/**
 * Returns a credential-redacted warning when a saved custom proxy setting is invalid or
 * unsupported by the daemon and will be ignored in favor of direct connections, or `null`
 * when usable.
 */
export function savedDaemonProxyWarning(proxy: ProxySettings): string | null {
  if (proxy.mode !== 'custom') return null
  const problem = validateDaemonCustomProxy(proxy)
  if (problem === null) return null
  const redacted = redactProxyCredentials(proxy.url)
  const kind = isUnusableSavedCustomProxyUrl(proxy.url) ? 'invalid' : 'unsupported'
  return `Ignoring ${kind} saved proxy.url (${redacted}): ${problem}. Connecting directly; run "kettu proxy clear" to remove it.`
}

export interface InvalidEnvProxyEntry {
  key: string
  /** Credential-redacted raw environment value. */
  redactedValue: string
  /** Credential-redacted reason why the variable is unusable. */
  reason: string
  /** Credential-redacted warning line for logs and stderr. */
  warning: string
}

export interface SanitizedEnvironmentProxy {
  /** Copy of input variables with valid proxy URLs normalized and invalid ones removed. */
  sanitized: Env
  /** Invalid or unsupported environment proxy variables that were dropped. */
  invalid: InvalidEnvProxyEntry[]
  /** Whether at least one valid proxy URL remains after sanitization. */
  hasValidProxy: boolean
}

/** Formats a credential-safe summary of one or more invalid environment proxy variables. */
export function formatInvalidEnvProxyReason(invalid: readonly InvalidEnvProxyEntry[]): string {
  return invalid.map((entry) => entry.reason).join('; ')
}

/**
 * Validates and normalizes environment proxy URLs using the daemon's proxy validation rules.
 * Bare `host:port` values default to `http://` and `socks5h://` normalizes to `socks5://`;
 * invalid or unsupported entries are dropped with credential-redacted warnings.
 */
export function inspectEnvironmentProxyVars(variables: Env): SanitizedEnvironmentProxy {
  const sanitized: Env = { ...variables }
  const invalid: InvalidEnvProxyEntry[] = []
  let hasValidProxy = false
  for (const [key, raw] of Object.entries(variables)) {
    if (!PROXY_URL_UPPER.has(key.toUpperCase())) continue
    if (typeof raw !== 'string' || raw.trim() === '') {
      delete sanitized[key]
      continue
    }
    const trimmed = raw.trim()
    const checked = validateDaemonProxyUrl(trimmed, key, {
      allowBareHostPort: true,
      allowSocksCredentials: true,
    })
    if (checked.problem !== null) {
      delete sanitized[key]
      const redactedValue = redactProxyCredentials(trimmed)
      invalid.push({
        key,
        redactedValue,
        reason: checked.problem,
        warning: `Ignoring invalid environment variable ${key} (${redactedValue}): ${checked.problem}`,
      })
      continue
    }
    sanitized[key] = checked.normalized
    hasValidProxy = true
  }
  return { sanitized, invalid, hasValidProxy }
}

/**
 * Computes the effective proxy environment variables (including loopback and all active `ownRelays`
 * bypasses) and applies them to Node's process-global `fetch` when changed.
 *
 * Invalid saved or environment proxy configurations never throw: they are ignored with a
 * credential-redacted warning so the daemon can always start and continue directly.
 */
export function applyDaemonProcessProxy(
  proxy: ProxySettings,
  env: NodeJS.ProcessEnv,
  ownRelayUrl?: OwnRelayBypassInput,
  platform: NodeJS.Platform = process.platform,
  warn: (message: string) => void = (message) => log.warn(message),
): Env {
  const resolvedPlatform = daemonPlatform(platform)
  const urls = normalizeOwnRelayBypassUrls(ownRelayUrl)
  const bypassOptions = urls.length > 0 ? { ownRelayUrl: urls[0], ownRelayUrls: urls } : undefined

  if (proxy.mode === 'custom') {
    const customProblem = validateDaemonCustomProxy(proxy)
    if (customProblem !== null) {
      const chosen = JSON.stringify(['invalid-custom', proxy.url])
      if (chosen !== applied) {
        restore?.()
        restore = null
        applied = chosen
        appliedFallbackDirect = true
        appliedFallbackReason = customProblem
        const savedWarning = savedDaemonProxyWarning(proxy)
        if (savedWarning !== null) warn(savedWarning)
      }
      return stripProxyEnv(env)
    }

    const normalizedProxy: ProxySettings = {
      ...proxy,
      url: normalizeCustomProxyUrl(proxy.url),
    }
    const variables = applyProxy(env, normalizedProxy, resolvedPlatform, bypassOptions)
    const chosen = JSON.stringify([
      'custom',
      ...PROXY_VARIABLES.map((name) => variables[name] ?? null),
    ])
    if (chosen !== applied) {
      restore?.()
      restore = null
      try {
        restore = applyGlobalProxyFromSanitizedEnv(variables)
        applied = chosen
        appliedFallbackDirect = false
        appliedFallbackReason = null
      } catch (error) {
        restore = null
        applied = chosen
        appliedFallbackDirect = true
        const detail = redactProxyErrorText(errorText(error))
        appliedFallbackReason = detail
        const redacted = redactProxyCredentials(proxy.url)
        warn(
          `Ignoring unsupported saved proxy.url (${redacted}): ${detail}. Connecting directly; run "kettu proxy clear" to remove it.`,
        )
        return stripProxyEnv(env)
      }
    } else if (appliedFallbackDirect) {
      return stripProxyEnv(env)
    }
    return variables
  }

  const envCheck =
    proxy.mode === 'environment'
      ? inspectEnvironmentProxyVars(env)
      : { sanitized: env, invalid: [], hasValidProxy: false }
  const variables = applyProxy(envCheck.sanitized, proxy, resolvedPlatform, bypassOptions)
  const chosen = JSON.stringify([
    proxy.mode,
    ...PROXY_VARIABLES.map((name) => env[name] ?? null),
    ...PROXY_VARIABLES.map((name) => variables[name] ?? null),
  ])
  if (chosen !== applied) {
    for (const entry of envCheck.invalid) {
      warn(envCheck.hasValidProxy ? `${entry.warning}.` : `${entry.warning}. Connecting directly.`)
    }
    // Setting variables that name no proxy changes nothing, so a change starts from no proxy.
    restore?.()
    restore = null
    if (proxy.mode === 'environment' && envCheck.invalid.length > 0 && !envCheck.hasValidProxy) {
      applied = chosen
      appliedFallbackDirect = true
      appliedFallbackReason = formatInvalidEnvProxyReason(envCheck.invalid)
      return variables
    }
    try {
      restore = applyGlobalProxyFromSanitizedEnv(variables)
      applied = chosen
      appliedFallbackDirect = false
      appliedFallbackReason = null
    } catch (error) {
      restore = null
      applied = chosen
      appliedFallbackDirect = true
      const detail = redactProxyErrorText(errorText(error))
      appliedFallbackReason = detail
      warn(`Ignoring invalid environment proxy configuration: ${detail}. Connecting directly.`)
      return stripProxyEnv(variables)
    }
  } else if (appliedFallbackDirect) {
    return envCheck.invalid.length > 0 && !envCheck.hasValidProxy
      ? variables
      : stripProxyEnv(variables)
  }
  return variables
}

/** Resets cached process-global proxy state in unit tests. */
export function resetDaemonProcessProxyForTests(): void {
  restore?.()
  restore = null
  applied = null
  appliedFallbackDirect = false
  appliedFallbackReason = null
}

/**
 * A fetch through the proxy `proxy()` sets. Node's fetch takes its proxy from the whole process,
 * so each request first sets it there when the setting changed since the last one. Node knows no
 * address ranges in NO_PROXY, so with one there each request is sent the way the agent host does.
 */
export function proxiedFetch(
  proxy: () => ProxySettings,
  env: NodeJS.ProcessEnv,
  ownRelayUrl?: () => OwnRelayBypassInput,
  warn?: (message: string) => void,
): (url: string, init: RequestInit) => Promise<Response> {
  return (url, init) => {
    const variables = applyDaemonProcessProxy(
      proxy(),
      env,
      ownRelayUrl?.() ?? null,
      process.platform,
      warn,
    )
    const noProxy = variables['NO_PROXY'] || variables['no_proxy'] || ''
    if (!hasBypassRange(noProxy)) {
      const at = URL.parse(url)
      if (!at) return fetch(url, init)
      const { resolved } = resolveProxyFromEnv(at, variables, daemonPlatform())
      return onRoute(fetch(url, init), at, resolved.url)
    }
    // A lookup of its own keeps a direct request off the process's fetch, which has the proxy.
    const send = proxyFetch(() => variables, daemonPlatform(), {
      lookup: lookup as LookupFunction,
    })
    return send(url, init)
  }
}
