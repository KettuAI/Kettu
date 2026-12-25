// `kettu proxy` CLI execution and formatting: talks to the running daemon over the control socket
// so changes apply live, and falls back cleanly to settings.json when the daemon is stopped.

import type { Platform } from '@shared/platform'
import type { ProxySettings } from '@shared/settings'
import { redactProxyCredentials } from '@shared/proxy-text'
import { applyProxy, extractNoProxyHost } from '../agent-host/shell-env'
import { inspectSettingsFile, SettingsStore } from '../main/settings'
import type { Command } from './args'
import { callControl, ControlError, NotRunning, type ProxyReport } from './control'
import { prepareDataFolder } from './key'
import {
  daemonProcessProxyFallback,
  formatInvalidEnvProxyReason,
  inspectEnvironmentProxyVars,
  ownRelayBypassUrls,
  savedDaemonProxyWarning,
  validateDaemonCustomProxy,
  type OwnRelayBypassInput,
} from './proxy'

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
  const ownRelayHosts = [
    ...new Set(urls.map((u) => extractNoProxyHost(u)).filter((h): h is string => h !== null)),
  ]
  const customProblem = validateDaemonCustomProxy(proxy)
  if (proxy.mode === 'custom' && customProblem !== null) {
    const savedWarning = savedDaemonProxyWarning(proxy)
    return {
      mode: proxy.mode,
      url: redactProxyCredentials(proxy.url),
      noProxy: proxy.noProxy,
      effectiveUrl: null,
      effectiveNoProxy: null,
      ownRelayHost: ownRelayHosts[0] ?? null,
      ...(ownRelayHosts.length > 0 ? { ownRelayHosts } : {}),
      live,
      inactiveDirect: true,
      inactiveReason: customProblem,
      warning:
        savedWarning ??
        (live
          ? `Configured proxy is not active (${customProblem}); daemon is connecting directly; run "kettu proxy clear" to remove it.`
          : `Configured proxy is not supported by the daemon (${customProblem}); daemon will connect directly on start; run "kettu proxy clear" to remove it.`),
    }
  }

  const envCheck = proxy.mode === 'environment' ? inspectEnvironmentProxyVars(env) : null
  const effectiveEnv = applyProxy(
    envCheck ? envCheck.sanitized : env,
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

  if (envCheck && envCheck.invalid.length > 0) {
    const reason = formatInvalidEnvProxyReason(envCheck.invalid)
    const inactiveDirect = !envCheck.hasValidProxy
    const warning = envCheck.invalid
      .map((entry) =>
        inactiveDirect
          ? live
            ? `${entry.warning}. Connecting directly.`
            : `${entry.warning}. Daemon will connect directly on start.`
          : `${entry.warning}.`,
      )
      .join(' ')
    return {
      mode: proxy.mode,
      url: null,
      noProxy: '',
      effectiveUrl: rawEffectiveUrl ? redactProxyCredentials(rawEffectiveUrl) : null,
      effectiveNoProxy,
      ownRelayHost: ownRelayHosts[0] ?? null,
      ...(ownRelayHosts.length > 0 ? { ownRelayHosts } : {}),
      live,
      ...(inactiveDirect ? { inactiveDirect: true, inactiveReason: reason } : {}),
      warning,
    }
  }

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

/** Optional `proxyWarning` field for `kettu status` when the daemon connects directly instead. */
export function daemonProxyStatusField(
  proxy: ProxySettings | undefined,
  env?: NodeJS.ProcessEnv,
): { proxyWarning: string } | undefined {
  const savedProblem = proxy ? validateDaemonCustomProxy(proxy) : null
  if (savedProblem !== null) {
    return {
      proxyWarning: `direct (configured proxy is not active: ${savedProblem}; run "kettu proxy clear")`,
    }
  }
  if (proxy?.mode === 'environment' && env) {
    const { invalid, hasValidProxy } = inspectEnvironmentProxyVars(env)
    if (invalid.length > 0) {
      const reason = formatInvalidEnvProxyReason(invalid)
      return {
        proxyWarning: hasValidProxy
          ? `ignoring invalid environment proxy (${reason})`
          : `direct (environment proxy is not active: ${reason})`,
      }
    }
  }
  const fallback = daemonProcessProxyFallback()
  if (fallback.direct) {
    return {
      proxyWarning: `direct (configured proxy is not active${fallback.reason ? `: ${fallback.reason}` : ''})`,
    }
  }
  return undefined
}

/** Builds a live daemon `ProxyReport`, attaching a settings warning when unreadable or newer. */
export function buildLiveProxyReport(
  settings: Pick<SettingsStore, 'get' | 'unread' | 'readOnly'> & {
    cannotSaveReason?: string | null
  },
  env: NodeJS.ProcessEnv,
): ProxyReport {
  const current = settings.get()
  let report = buildProxyReport(current.proxy, env, ownRelayBypassUrls(current), true)
  const runtimeFallback = daemonProcessProxyFallback()
  if (runtimeFallback.direct && !report.inactiveDirect) {
    const reason = runtimeFallback.reason
    report = {
      ...report,
      effectiveUrl: null,
      effectiveNoProxy: null,
      inactiveDirect: true,
      ...(reason ? { inactiveReason: reason } : {}),
      warning: reason
        ? `Configured proxy is not active (${reason}); daemon is connecting directly.`
        : 'Configured proxy is not active; daemon is connecting directly.',
    }
  }
  if (settings.unread) {
    return {
      ...report,
      warning: 'Could not read settings.json; showing fallback proxy settings.',
      fallback: true,
    }
  }
  if (settings.readOnly) {
    return {
      ...report,
      warning: 'settings.json comes from a newer version of Kettu; changes are not saved.',
    }
  }
  if (settings.cannotSaveReason) {
    return {
      ...report,
      warning: settings.cannotSaveReason,
      fallback: true,
    }
  }
  const proxyWarning = savedDaemonProxyWarning(current.proxy)
  if (proxyWarning && !report.warning) {
    return {
      ...report,
      warning: proxyWarning,
    }
  }
  return report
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
    if (report.inactiveDirect) {
      const reason = report.inactiveReason ? `: ${report.inactiveReason}` : ''
      lines.push(
        report.live
          ? `Effective proxy: direct (configured proxy is not active${reason}; run "kettu proxy clear" or set a supported URL)`
          : `Effective proxy: direct (configured proxy will not be applied on start${reason}; run "kettu proxy clear" or set a supported URL)`,
      )
    } else if (report.effectiveUrl === null) {
      lines.push('Effective proxy: direct (saved proxy URL is invalid and ignored)')
    }
  } else if (report.mode === 'off') {
    lines.push('Effective proxy: direct (proxy disabled)')
  } else if (report.inactiveDirect) {
    const reason = report.inactiveReason ? `: ${report.inactiveReason}` : ''
    lines.push(`Effective proxy: direct (environment proxy is not active${reason})`)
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
  /** Warning to print on stderr when settings.json is corrupt, invalid, unreadable, or newer. */
  warning?: string
  /** Exit code for the CLI command (defaults to 0; 1 when settings.json could not be trusted). */
  exitCode?: number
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
      return {
        report,
        text: formatProxyReport(report, 'status'),
        ...(report.warning ? { warning: report.warning } : {}),
        ...(report.fallback ? { exitCode: 1 } : {}),
      }
    } catch (error) {
      if (!(error instanceof NotRunning)) throw error
      const inspected = await inspectSettingsFile(dataPath)
      const report = buildProxyReport(
        inspected.settings.proxy,
        env,
        ownRelayBypassUrls(inspected.settings),
        false,
        platform,
      )
      const text = formatProxyReport(report, 'status')
      if (inspected.kind === 'corrupt') {
        return {
          report,
          text,
          warning: `settings.json is corrupt (${inspected.reason}); showing fallback proxy settings instead of saved settings.`,
          exitCode: 1,
        }
      }
      if (inspected.kind === 'failed') {
        return {
          report,
          text,
          warning: `Could not read settings.json (${inspected.reason}); showing fallback proxy settings instead of saved settings.`,
          exitCode: 1,
        }
      }
      if (inspected.kind === 'invalid') {
        return {
          report,
          text,
          warning: `settings.json is invalid (${inspected.problems.join('; ')}); showing fallback proxy settings where invalid.`,
          exitCode: 1,
        }
      }
      if (inspected.kind === 'newer-version') {
        if (inspected.problems.length > 0) {
          return {
            report,
            text,
            warning: `settings.json comes from a newer version of Kettu (${inspected.problems.join('; ')}); showing fallback proxy settings where unrecognized.`,
            exitCode: 1,
          }
        }
        return {
          report,
          text,
          warning:
            'settings.json comes from a newer version of Kettu; some settings may not be recognized.',
        }
      }
      return { report, text, ...(report.warning ? { warning: report.warning } : {}) }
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
    const problem = validateDaemonCustomProxy(nextProxy)
    if (problem) throw new ControlError('invalid_params', problem)
    await prepareDataFolder(dataPath)
    const current = await SettingsStore.updateOnDisk(dataPath, { proxy: nextProxy })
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
