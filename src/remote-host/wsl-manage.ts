// Management actions for a local WSL 2 host: update, uninstall, wake, disconnect, and startup
// policy changes.

import { compareVersions } from '@shared/market-publish'
import type {
  KnownHost,
  WslAddFailure,
  WslManageAction,
  WslManageFailure,
  WslManageResult,
  WslRoute,
  WslStartupMode,
} from '@shared/remote/hosts'
import type { HostStore } from './hosts'
import {
  INSTALL_TIMEOUT_MS,
  lastLines,
  parseUninstallReport,
  SETUP_TIMEOUT_MS,
  uninstallRun,
  unsupportedSystem,
  type SshDevice,
  type SshSetupReport,
} from './ssh'
import {
  isWslDownloadFailure,
  isWslUnsupportedInstallOutput,
  runWsl,
  type WslProblem,
  type WslProgram,
  type WslRun,
  type WslSetupReport,
} from './wsl'

export const WSL_FAILURES: Record<WslProblem, WslAddFailure> = {
  missing: 'wsl_missing',
  not_found: 'wsl_failed',
  uninitialized: 'wsl_uninitialized',
  unsupported_version: 'wsl_unsupported_version',
  refused: 'wsl_not_running',
}

export const wslManageFailure = (reason: WslManageFailure, detail?: string): WslManageResult => ({
  ok: false,
  reason,
  ...(detail ? { detail } : {}),
})

const WSL_STOPPED = wslManageFailure('wsl_failed')

export function wslRunFailure(run: WslRun): WslManageResult | null {
  if (run.problem) {
    return wslManageFailure(WSL_FAILURES[run.problem], lastLines(`${run.stdout}\n${run.stderr}`))
  }
  if (run.code === null) return wslManageFailure('wsl_failed', lastLines(run.stderr))
  return null
}

/** Narrow HostClient surface used by `WslManaging`. */
export interface WslManageClient {
  readonly wsl: WslProgram
  readonly options: {
    readonly client: { readonly version: string }
    readonly hosts: HostStore
  }
  installPlan(
    version: string,
    signal: AbortSignal,
    options?: { noService?: boolean },
  ): Promise<{ script: string; checksums?: string }>
  relayWslInstall(params: {
    distro: string
    version: string
    system: SshSetupReport['system']
    noService?: boolean
    checksums?: string
    signal: AbortSignal
  }): Promise<WslRun | null>
  wslSetup(
    distro: string,
    device: SshDevice | null,
    signal: AbortSignal,
  ): Promise<{ run: WslRun; report: WslSetupReport } | null>
  beginWslMaintenance(id: string): symbol | null
  endWslMaintenance(id: string, token: symbol | null, options?: { resume?: boolean }): void
  stopWslKeepalive(id: string, timeoutMs?: number): Promise<void>
  wakeWsl(id: string, options?: { forceRestartKeepalive?: boolean }): Promise<void>
  disconnectWsl(id: string): void
  setWslStartup(id: string, startup: WslStartupMode): void
  online(id: string): boolean
  remove(id: string): Promise<boolean>
}

/**
 * Management actions for a local WSL 2 host: update, uninstall, wake, disconnect, and startup
 * policy changes.
 */
export class WslManaging {
  constructor(
    private readonly client: WslManageClient,
    private readonly host: KnownHost,
    private readonly route: WslRoute,
    private readonly signal: AbortSignal,
  ) {}

  run(action: WslManageAction): Promise<WslManageResult> {
    switch (action.kind) {
      case 'update':
        return this.update()
      case 'uninstall':
        return this.uninstall(action.data)
      case 'wake':
        return this.client.wakeWsl(this.host.id).then(() => ({ ok: true }))
      case 'disconnect':
        this.client.disconnectWsl(this.host.id)
        return Promise.resolve({ ok: true })
      case 'startup':
        this.client.setWslStartup(this.host.id, action.startup)
        return Promise.resolve({ ok: true })
    }
  }

  private async update(): Promise<WslManageResult> {
    const wanted = this.client.options.client.version
    const setup = await this.setup(this.route.distro)
    if ('failed' in setup) return setup.failed
    const { report } = setup
    const unsupported = unsupportedSystem(report.system)
    if (unsupported) return wslManageFailure('wsl_unsupported', unsupported)
    if (report.host && report.host.publicKey !== this.host.publicKey) {
      return wslManageFailure('other_host')
    }
    const systemd = report.systemd !== false
    const managedRun = !systemd
    const installed = report.version
    const running = report.host?.version ?? null
    const needsInstall =
      installed === null ||
      compareVersions(installed, wanted) < 0 ||
      (running !== null && compareVersions(running, wanted) < 0)

    if (needsInstall) {
      if (report.service === false && !this.route.managedRun && !managedRun) {
        return wslManageFailure('update_foreground')
      }
      const maintenance = this.client.beginWslMaintenance(this.host.id)
      let installedOk = false
      try {
        if (this.route.managedRun || managedRun) {
          await this.client.stopWslKeepalive(this.host.id)
          if (this.signal.aborted) return WSL_STOPPED
        }
        let plan: { script: string; checksums?: string }
        try {
          plan = await this.client.installPlan(wanted, this.signal, { noService: managedRun })
        } catch (error) {
          return this.signal.aborted
            ? WSL_STOPPED
            : wslManageFailure('wsl_install', lastLines((error as Error).message))
        }
        let install = await runWsl(this.client.wsl, this.route.distro, plan.script, {
          timeoutMs: INSTALL_TIMEOUT_MS,
          signal: this.signal,
        })
        if (!install) return WSL_STOPPED
        const failed = wslRunFailure(install)
        if (failed) return failed
        if (install.code !== 0 && isWslDownloadFailure(install)) {
          const relayed = await this.client.relayWslInstall({
            distro: this.route.distro,
            version: wanted,
            system: report.system,
            noService: managedRun,
            checksums: plan.checksums,
            signal: this.signal,
          })
          if (!relayed) return WSL_STOPPED
          const relayFailed = wslRunFailure(relayed)
          if (relayFailed) return relayFailed
          install = relayed
        }
        if (install.code !== 0) {
          const output = `${install.stdout}\n${install.stderr}`
          return wslManageFailure(
            isWslUnsupportedInstallOutput(output) ? 'wsl_unsupported' : 'wsl_install',
            lastLines(output),
          )
        }
        const currentRoute = this.client.options.hosts.get(this.host.id)?.wsl ?? this.route
        this.client.options.hosts.update(this.host.id, {
          wsl: {
            ...currentRoute,
            ...(managedRun ? { managedRun: true } : { managedRun: undefined }),
          },
        })
        installedOk = true
      } finally {
        this.client.endWslMaintenance(this.host.id, maintenance, { resume: !installedOk })
      }
    } else if ((this.route.managedRun === true) !== managedRun) {
      const currentRoute = this.client.options.hosts.get(this.host.id)?.wsl ?? this.route
      this.client.options.hosts.update(this.host.id, {
        wsl: {
          ...currentRoute,
          ...(managedRun ? { managedRun: true } : { managedRun: undefined }),
        },
      })
    }

    if (this.signal.aborted) return WSL_STOPPED
    await this.client.wakeWsl(this.host.id, {
      forceRestartKeepalive: needsInstall && (this.route.managedRun === true || managedRun),
    })
    return { ok: true }
  }

  private async uninstall(data: boolean): Promise<WslManageResult> {
    if (!this.client.online(this.host.id)) {
      const setup = await this.setup(this.route.distro)
      if ('failed' in setup) return setup.failed
      const { host } = setup.report
      if (host && host.publicKey !== this.host.publicKey) {
        return wslManageFailure('other_host')
      }
    }
    const maintenance = this.client.beginWslMaintenance(this.host.id)
    let removed = false
    try {
      await this.client.stopWslKeepalive(this.host.id)
      if (this.signal.aborted) return WSL_STOPPED
      const run = await runWsl(this.client.wsl, this.route.distro, uninstallRun(data), {
        timeoutMs: SETUP_TIMEOUT_MS,
        signal: this.signal,
      })
      if (!run) return WSL_STOPPED
      const failed = wslRunFailure(run)
      if (failed) return failed
      const report = parseUninstallReport(run.stdout)
      if (report.foreign) return wslManageFailure('uninstall_foreign', report.foreign)
      if (report.running) return wslManageFailure('uninstall_running')
      if (report.done && run.code === 0) {
        await this.client.remove(this.host.id)
        removed = true
        return { ok: true }
      }
      return wslManageFailure('uninstall_failed', lastLines(`${run.stdout}\n${run.stderr}`))
    } finally {
      this.client.endWslMaintenance(this.host.id, maintenance, { resume: !removed })
    }
  }

  private async setup(
    distro: string,
  ): Promise<{ failed: WslManageResult } | { run: WslRun; report: WslSetupReport }> {
    const setup = await this.client.wslSetup(distro, null, this.signal)
    if (!setup) return { failed: WSL_STOPPED }
    const failed = wslRunFailure(setup.run)
    if (failed) return { failed }
    if (!setup.report.system) return { failed: wslManageFailure('wsl_unsupported') }
    return setup
  }
}
