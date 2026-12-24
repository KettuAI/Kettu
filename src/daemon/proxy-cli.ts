// `kettu proxy` CLI execution and formatting: talks to the running daemon over the control socket
// so changes apply live, and falls back cleanly to settings.json when the daemon is stopped.

import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { ProxySettings } from '@shared/settings'
import { redactProxyCredentials } from '@shared/proxy-text'
import { applyProxy, extractNoProxyHost } from '../agent-host/shell-env'
import { readJsonFile } from '../main/json-file'
import { SettingsStore } from '../main/settings'
import { parseSettingsFile } from '../main/settings-schema'
import type { Command } from './args'
import { callControl, NotRunning, type ProxyReport } from './control'
import { prepareDataFolder } from './key'
import { ownRelayBypassUrls, type OwnRelayBypassInput } from './proxy'

export type ProxyCliCommand = Extract<
  Command,
  { kind: 'proxy-status' | 'proxy-set' | 'proxy-clear' | 'proxy-off' }
>

function toPlatform(platform: NodeJS.Platform): Platform {
  if (platform === 'darwin' || platform === 'win32') return platform
  return 'linux'
}

/**
 * Builds a credential-safe status snapshot for the daemon's proxy configuration, including the
 * effective `NO_PROXY` list with loopback and any active `ownRelay` host merged in.
 */
export function buildProxyReport(
  proxy: ProxySettings,
  env: NodeJS.ProcessEnv,
  ownRelayUrl: OwnRelayBypassInput,
  live: boolean,
  platform: NodeJS.Platform = process.platform,
): ProxyReport {
  const urls =
    typeof ownRelayUrl === 'string'
      ? ownRelayUrl.trim()
        ? [ownRelayUrl.trim()]
        : []
      : Array.isArray(ownRelayUrl)
        ? ownRelayUrl.map((u) => u.trim()).filter(Boolean)
        : []
  const effectiveEnv = applyProxy(
    env,
    proxy,
    toPlatform(platform),
    urls.length > 0 ? { ownRelayUrl: urls[0], ownRelayUrls: urls } : undefined,
  )
  const rawEffectiveUrl =
    effectiveEnv.HTTPS_PROXY?.trim() ||
    effectiveEnv.https_proxy?.trim() ||
    effectiveEnv.HTTP_PROXY?.trim() ||
    effectiveEnv.http_proxy?.trim() ||
    effectiveEnv.ALL_PROXY?.trim() ||
    effectiveEnv.all_proxy?.trim() ||
    null
  const effectiveNoProxy = effectiveEnv.NO_PROXY?.trim() || effectiveEnv.no_proxy?.trim() || null
  const ownRelayHosts = [
    ...new Set(urls.map((u) => extractNoProxyHost(u)).filter((h): h is string => h !== null)),
  ]

  return {
    mode: proxy.mode,
    url: proxy.mode === 'custom' ? redactProxyCredentials(proxy.url) : null,
    noProxy: proxy.mode === 'custom' ? proxy.noProxy : '',
    effectiveUrl: rawEffectiveUrl ? redactProxyCredentials(rawEffectiveUrl) : null,
    effectiveNoProxy,
    ownRelayHost: ownRelayHosts[0] ?? null,
    ...(ownRelayHosts.length > 0 ? { ownRelayHosts } : {}),
    live,
  }
}

/** Formats a `ProxyReport` for terminal output, never printing raw proxy credentials. */
export function formatProxyReport(
  report: ProxyReport,
  action: 'status' | 'set' | 'clear' | 'off' = 'status',
): string {
  const lines: string[] = []
  if (action !== 'status') {
    const suffix = report.live
      ? 'applied live to the running daemon'
      : 'daemon is not running; changes will take effect on next start'
    if (action === 'clear') {
      lines.push(`Cleared custom proxy settings (${suffix}).`)
    } else if (action === 'off') {
      lines.push(`Disabled proxy (${suffix}).`)
    } else {
      lines.push(`Updated proxy settings (${suffix}).`)
    }
  }
  lines.push(`Proxy mode: ${report.mode}`)
  if (report.mode === 'custom') {
    lines.push(`Proxy URL: ${report.url ?? '(none)'}`)
  } else if (report.mode === 'off') {
    lines.push('Effective proxy: direct (proxy disabled)')
  } else {
    lines.push(
      `Effective proxy: ${report.effectiveUrl ?? 'direct (no environment proxy configured)'}`,
    )
  }
  if (report.noProxy) {
    lines.push(`Configured NO_PROXY: ${report.noProxy}`)
  }
  if (report.effectiveNoProxy) {
    lines.push(`Effective NO_PROXY: ${report.effectiveNoProxy}`)
  } else {
    lines.push('Effective NO_PROXY: (none)')
  }
  const bypassHosts =
    report.ownRelayHosts && report.ownRelayHosts.length > 0
      ? report.ownRelayHosts
      : report.ownRelayHost
        ? [report.ownRelayHost]
        : []
  if (bypassHosts.length > 0) {
    const joined = bypassHosts.join(', ')
    lines.push(
      report.effectiveUrl
        ? `Own relay bypass: ${joined} (auto-added to NO_PROXY)`
        : `Own relay bypass: ${joined} (auto-bypassed when proxy is active)`,
    )
  }
  return `${lines.join('\n')}\n`
}

export interface RunProxyCommandOptions {
  socketPath: string
  dataPath: string
  command: ProxyCliCommand
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

export interface RunProxyCommandResult {
  report: ProxyReport
  text: string
}

/**
 * Executes `kettu proxy status|set|clear|off`.
 * Uses the running daemon's control socket when available; when the daemon is stopped, reads or
 * writes `settings.json` directly so users can configure the proxy before starting the daemon.
 */
export async function runProxyCommand(
  options: RunProxyCommandOptions,
): Promise<RunProxyCommandResult> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const { command, socketPath, dataPath } = options

  if (command.kind === 'proxy-status') {
    try {
      const report = await callControl(socketPath, 'proxy.get', undefined)
      return { report, text: formatProxyReport(report, 'status') }
    } catch (error) {
      if (!(error instanceof NotRunning)) throw error
      const read = await readJsonFile(path.join(dataPath, 'settings.json'))
      const settings = parseSettingsFile(read.kind === 'ok' ? read.value : { version: 1 }).settings
      const report = buildProxyReport(
        settings.proxy,
        env,
        ownRelayBypassUrls(settings),
        false,
        platform,
      )
      return { report, text: formatProxyReport(report, 'status') }
    }
  }

  const nextProxy: ProxySettings =
    command.kind === 'proxy-clear'
      ? { mode: 'environment' }
      : command.kind === 'proxy-off'
        ? { mode: 'off' }
        : command.proxy
  const action =
    command.kind === 'proxy-clear' ? 'clear' : command.kind === 'proxy-off' ? 'off' : 'set'

  try {
    const report = await callControl(socketPath, 'proxy.set', { proxy: nextProxy })
    return { report, text: formatProxyReport(report, action) }
  } catch (error) {
    if (!(error instanceof NotRunning)) throw error
    await prepareDataFolder(dataPath)
    const store = await SettingsStore.load(dataPath)
    if (store.unread) {
      throw new Error('Could not read settings.json, so nothing was changed.', { cause: error })
    }
    store.update({ proxy: nextProxy })
    await store.flush()
    const current = store.get()
    const report = buildProxyReport(
      current.proxy,
      env,
      ownRelayBypassUrls(current),
      false,
      platform,
    )
    return { report, text: formatProxyReport(report, action) }
  }
}
