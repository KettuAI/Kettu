// The proxy of the daemon's own requests, as the app's sessions follow Settings › Advanced: the
// custom proxy, else the proxy variables the daemon runs with, plus automatic NO_PROXY bypass
// for any active self-hosted relay (`ownRelay`).

import { lookup } from 'node:dns'
import { setGlobalProxyFromEnv } from 'node:http'
import type { LookupFunction } from 'node:net'
import type { Platform } from '@shared/platform'
import { hasBypassRange } from '@shared/proxy-bypass'
import { orderedEnabledOwnRelays, type ProxySettings, type SettingsFile } from '@shared/settings'
import type { Env } from '../agent-host/find-command'
import { proxyFetch } from '../agent-host/proxy-fetch'
import { resolveProxyFromEnv } from '../agent-host/proxy-resolve'
import { onRoute } from '../agent-host/request-route'
import { applyProxy } from '../agent-host/shell-env'

const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap((name) => [
  name,
  name.toLowerCase(),
])

/** The proxy variables the process's fetch was last given, as JSON. */
let applied: string | null = null
/** Puts the process's fetch back as it started, before the last proxy was set. */
let restore: (() => void) | null = null

function daemonPlatform(platform: NodeJS.Platform = process.platform): Platform {
  if (platform === 'darwin' || platform === 'win32') return platform
  return 'linux'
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
 * Computes the effective proxy environment variables (including loopback and all active `ownRelays`
 * bypasses) and applies them to Node's process-global `fetch` when changed.
 */
export function applyDaemonProcessProxy(
  proxy: ProxySettings,
  env: NodeJS.ProcessEnv,
  ownRelayUrl?: OwnRelayBypassInput,
  platform: NodeJS.Platform = process.platform,
): Env {
  const urls = normalizeOwnRelayBypassUrls(ownRelayUrl)
  const variables = applyProxy(
    env,
    proxy,
    daemonPlatform(platform),
    urls.length > 0 ? { ownRelayUrl: urls[0], ownRelayUrls: urls } : undefined,
  )
  const chosen = JSON.stringify(PROXY_VARIABLES.map((name) => variables[name] ?? null))
  if (chosen !== applied) {
    // Setting variables that name no proxy changes nothing, so a change starts from no proxy.
    restore?.()
    restore = setGlobalProxyFromEnv(variables)
    applied = chosen
  }
  return variables
}

/** Resets cached process-global proxy state in unit tests. */
export function resetDaemonProcessProxyForTests(): void {
  restore?.()
  restore = null
  applied = null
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
): (url: string, init: RequestInit) => Promise<Response> {
  return (url, init) => {
    const variables = applyDaemonProcessProxy(proxy(), env, ownRelayUrl?.() ?? null)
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
