// The proxy of the daemon's own requests, as the app's sessions follow Settings › Advanced: the
// custom proxy, else the proxy variables the daemon runs with, plus automatic NO_PROXY bypass
// for any active self-hosted relay (`ownRelay`).

import { setGlobalProxyFromEnv } from 'node:http'
import type { Platform } from '@shared/platform'
import type { ProxySettings, SettingsFile } from '@shared/settings'
import type { Env } from '../agent-host/find-command'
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

/**
 * Returns the active self-hosted relay URL from settings when `ownRelayEnabled` is on, or `null`
 * otherwise. Used to automatically add the relay's host/IP to `NO_PROXY`.
 */
export function ownRelayBypassUrl(
  settings:
    { remote?: Pick<SettingsFile['remote'], 'ownRelayEnabled' | 'ownRelay'> } | null | undefined,
): string | null {
  const remote = settings?.remote
  if (!remote?.ownRelayEnabled || !remote.ownRelay?.url) return null
  return remote.ownRelay.url
}

/**
 * Computes the effective proxy environment variables (including loopback and optional `ownRelay`
 * bypasses) and applies them to Node's process-global `fetch` when changed.
 */
export function applyDaemonProcessProxy(
  proxy: ProxySettings,
  env: NodeJS.ProcessEnv,
  ownRelayUrl?: string | null,
  platform: NodeJS.Platform = process.platform,
): Env {
  const variables = applyProxy(
    env,
    proxy,
    daemonPlatform(platform),
    ownRelayUrl ? { ownRelayUrl } : undefined,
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
 * so each request first sets it there when the setting changed since the last one.
 */
export function proxiedFetch(
  proxy: () => ProxySettings,
  env: NodeJS.ProcessEnv,
  ownRelayUrl?: () => string | null,
): (url: string, init: RequestInit) => Promise<Response> {
  return (url, init) => {
    applyDaemonProcessProxy(proxy(), env, ownRelayUrl?.() ?? null)
    return fetch(url, init)
  }
}
