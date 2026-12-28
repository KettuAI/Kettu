// Management actions for a host added over SSH: updating Kettu to this computer's version,
// changing the SSH address (preserving its startup policy), uninstalling Kettu, reconnecting,
// and updating its startup policy.

import { compareVersions } from '@shared/market-publish'
import {
  sameSshAddress,
  type HostStartupMode,
  type KnownHost,
  type SshAddFailure,
  type SshAddress,
  type SshConnectionFailure,
  type SshManageAction,
  type SshManageFailure,
  type SshManageResult,
  type SshRoute,
} from '@shared/remote/hosts'
import type { HostStore } from './hosts'
import {
  INSTALL_TIMEOUT_MS,
  isRemoteDownloadFailure,
  lastLines,
  parseUninstallReport,
  runSsh,
  SETUP_TIMEOUT_MS,
  uninstallRun,
  unsupportedSystem,
  type SshDevice,
  type SshHostInfo,
  type SshProblem,
  type SshProgram,
  type SshRun,
  type SshSetupReport,
} from './ssh'

const NOT_RUNNING = 3

/** What a failed ssh means for adding or managing a machine. */
export const SSH_FAILURES: Record<SshProblem, SshAddFailure> = {
  missing: 'ssh_missing',
  unreachable: 'ssh_unreachable',
  auth: 'ssh_auth',
  host_unknown: 'ssh_host_unknown',
  host_changed: 'ssh_host_changed',
  forwarding: 'ssh_forwarding',
  // The forward reached nothing, after the daemon said where it listens.
  refused: 'ssh_not_running',
}

export const sshManageFailure = (reason: SshManageFailure, detail?: string): SshManageResult => ({
  ok: false,
  reason,
  ...(detail ? { detail } : {}),
})

/** Normalizes an SSH forward/command problem and stderr detail into a `SshConnectionFailure`. */
export function sshConnectionFailure(
  problem: SshProblem | null,
  detail?: string,
): SshConnectionFailure {
  const trimmed = detail?.trim() ?? ''
  return { problem: problem ?? 'failed', ...(trimmed ? { detail: trimmed } : {}) }
}

/** Extracts an `SshConnectionFailure` from a `kettu ssh-setup` probe result when it failed. */
export function sshSetupConnectionFailure(
  setup: { run: SshRun; report: SshSetupReport } | null | undefined,
): SshConnectionFailure | undefined {
  if (!setup) return undefined
  if (setup.run.problem) return sshConnectionFailure(setup.run.problem, lastLines(setup.run.stderr))
  if (setup.report.failed === NOT_RUNNING) {
    return sshConnectionFailure('refused', lastLines(setup.run.stderr))
  }
  if (setup.run.code !== 0) return sshConnectionFailure(null, lastLines(setup.run.stderr))
  return undefined
}

/** Formats a concise warning line for `remote-host.log` describing a failed SSH dial/probe. */
export function formatSshFailureLog(
  name: string,
  target: string,
  failure: SshConnectionFailure,
): string {
  const summary = failure.detail ? `${failure.problem}: ${failure.detail}` : failure.problem
  return `SSH connection to ${name} (${target}) failed (${summary})`
}

/** What an action ends with once the client stopped under it. */
const STOPPED = sshManageFailure('ssh_failed')

/** Why a script's run failed for ssh itself, or null when ssh got through. */
function sshFailure(run: SshRun): SshManageResult | null {
  if (run.problem) return sshManageFailure(SSH_FAILURES[run.problem], lastLines(run.stderr))
  if (run.code === 255 || run.code === null) {
    return sshManageFailure('ssh_failed', lastLines(run.stderr))
  }
  return null
}

/** Narrow HostClient surface used by `SshManaging`. */
export interface SshManageClient {
  readonly ssh: SshProgram
  readonly options: {
    readonly client: { readonly version: string }
    readonly hosts: HostStore
    changed(): void
    log(level: 'info' | 'warn', message: string): void
  }
  installPlan(version: string, signal: AbortSignal): Promise<{ script: string; checksums?: string }>
  relayInstall(options: {
    address: SshAddress
    version: string
    system: SshSetupReport['system']
    checksums?: string
    signal: AbortSignal
  }): Promise<SshRun | null>
  sshSetup(
    address: SshAddress,
    device: SshDevice | null,
    signal: AbortSignal,
  ): Promise<{ run: SshRun; report: SshSetupReport } | null>
  reconnect(id: string): Promise<void>
  sshFailureOf?(id: string): SshConnectionFailure | null
  retryOfflineHost(id: string): Promise<void>
  setSshStartup(id: string, startup: HostStartupMode): void
  setSshIdleTimeout(id: string, minutes: number): void
  onlineOverSsh(id: string, address: SshAddress): boolean
  remove(id: string): Promise<boolean>
}

/**
 * What the page of a host added over SSH does to it there: updating it to this computer's version
 * as adding does, moving it to another address of the same machine, uninstalling it, trying it
 * now, or changing its startup policy. Before modifying the machine at the address, the running
 * daemon there must prove this host's key, so another machine at the address is never changed.
 */
export class SshManaging {
  constructor(
    private readonly client: SshManageClient,
    private readonly host: KnownHost,
    private readonly route: SshRoute,
    private readonly signal: AbortSignal,
  ) {}

  run(action: SshManageAction): Promise<SshManageResult> {
    switch (action.kind) {
      case 'update':
        return this.update()
      case 'address':
        return this.move(action.address)
      case 'uninstall':
        return this.uninstall(action.data)
      case 'reconnect':
        return this.client.reconnect(this.host.id).then(() => {
          const failure = this.client.sshFailureOf?.(this.host.id)
          if (!failure) return { ok: true }
          const reason = failure.problem === 'failed' ? 'ssh_failed' : SSH_FAILURES[failure.problem]
          return sshManageFailure(reason, failure.detail)
        })
      case 'startup':
        this.client.setSshStartup(this.host.id, action.startup)
        return Promise.resolve({ ok: true })
      case 'idle_timeout':
        this.client.setSshIdleTimeout(this.host.id, action.minutes)
        return Promise.resolve({ ok: true })
    }
  }

  private async update(): Promise<SshManageResult> {
    const wanted = this.client.options.client.version
    const setup = await this.setup(this.route)
    if ('failed' in setup) return setup.failed
    const { report, run } = setup
    const unsupported = unsupportedSystem(report.system)
    if (unsupported) return sshManageFailure('ssh_unsupported', unsupported)
    const verified = this.verifyHost(report, run)
    if ('failed' in verified) return verified.failed
    const installed = report.version
    const running = verified.host.version
    const needsInstall =
      installed === null ||
      compareVersions(installed, wanted) < 0 ||
      compareVersions(running, wanted) < 0
    if (needsInstall) {
      // Aligned with DaemonUpdater: a foreground daemon without a service cannot be restarted over SSH.
      if (report.service === false) return sshManageFailure('update_foreground')
      let plan: { script: string; checksums?: string }
      try {
        plan = await this.client.installPlan(wanted, this.signal)
      } catch (error) {
        return this.signal.aborted
          ? STOPPED
          : sshManageFailure('ssh_install', lastLines((error as Error).message))
      }
      let install = await runSsh(this.client.ssh, this.route, plan.script, {
        timeoutMs: INSTALL_TIMEOUT_MS,
        signal: this.signal,
      })
      if (!install) return STOPPED
      const failed = sshFailure(install)
      if (failed) return failed
      if (install.code !== 0 && isRemoteDownloadFailure(install)) {
        this.client.options.log(
          'info',
          `Remote daemon download failed on ${this.route.target}; retrying via local download and SSH pipe transfer`,
        )
        const relayed = await this.client.relayInstall({
          address: this.route,
          version: wanted,
          system: report.system,
          checksums: plan.checksums,
          signal: this.signal,
        })
        if (!relayed) return STOPPED
        const relayFailed = sshFailure(relayed)
        if (relayFailed) return relayFailed
        install = relayed
      }
      if (install.code !== 0) {
        return sshManageFailure('ssh_install', lastLines(`${install.stdout}\n${install.stderr}`))
      }
    }
    // The install restarted the daemon, whose session ends; a try failing meanwhile waits no more.
    void this.client.reconnect(this.host.id)
    return { ok: true }
  }

  private async move(address: SshAddress): Promise<SshManageResult> {
    if (sameSshAddress(address, this.route) && address.identityFile === this.route.identityFile) {
      return { ok: true }
    }
    const setup = await this.setup(address)
    if ('failed' in setup) return setup.failed
    const verified = this.verifyHost(setup.report, setup.run)
    if ('failed' in verified) return verified.failed
    const info = verified.host
    const { hosts, changed } = this.client.options
    const latest = hosts.get(this.host.id)
    if (!latest) return sshManageFailure('unknown_host')
    const latestStartup = latest.ssh?.startup
    const latestIdleTimeout = latest.ssh?.idleTimeoutMinutes
    const nextRoute: SshRoute = {
      ...address,
      port: info.port,
      ...(latestStartup ? { startup: latestStartup } : {}),
      ...(latestIdleTimeout !== undefined ? { idleTimeoutMinutes: latestIdleTimeout } : {}),
    }
    if (!hosts.update(this.host.id, { ssh: nextRoute })) {
      return sshManageFailure('unknown_host')
    }
    changed()
    // A session open on the old address reaches the same daemon and stays; paused hosts stay idle.
    void this.client.retryOfflineHost(this.host.id)
    return { ok: true }
  }

  private async uninstall(data: boolean): Promise<SshManageResult> {
    // An open session over this SSH address proves the daemon there has the host's key.
    if (!this.client.onlineOverSsh(this.host.id, this.route)) {
      const setup = await this.setup(this.route)
      if ('failed' in setup) return setup.failed
      const verified = this.verifyHost(setup.report, setup.run)
      if ('failed' in verified) return verified.failed
    }
    const run = await runSsh(this.client.ssh, this.route, uninstallRun(data), {
      timeoutMs: SETUP_TIMEOUT_MS,
      signal: this.signal,
    })
    if (!run) return STOPPED
    const failed = sshFailure(run)
    if (failed) return failed
    const report = parseUninstallReport(run.stdout)
    if (run.code === 0 && report.done) {
      await this.client.remove(this.host.id)
      return { ok: true }
    }
    if (report.foreign) return sshManageFailure('uninstall_foreign', report.foreign)
    if (report.running) return sshManageFailure('uninstall_running')
    return sshManageFailure('uninstall_failed', lastLines(`${run.stdout}\n${run.stderr}`))
  }

  /** Checks that `report` came from this host's running daemon, or returns the failure. */
  private verifyHost(
    report: SshSetupReport,
    run: SshRun,
  ): { host: SshHostInfo } | { failed: SshManageResult } {
    const info = report.host
    if (!info) {
      // No Kettu at all there, so not this host's daemon.
      if (report.version === null) return { failed: sshManageFailure('other_host') }
      if (report.failed === NOT_RUNNING) return { failed: sshManageFailure('ssh_not_running') }
      return { failed: sshManageFailure('ssh_failed', lastLines(run.stderr)) }
    }
    if (info.publicKey !== this.host.publicKey) {
      return { failed: sshManageFailure('other_host') }
    }
    return { host: info }
  }

  /** The setup script's run at `address` without recording a device, once ssh got through. */
  private async setup(
    address: SshAddress,
  ): Promise<{ failed: SshManageResult } | { run: SshRun; report: SshSetupReport }> {
    const setup = await this.client.sshSetup(address, null, this.signal)
    if (!setup) return { failed: STOPPED }
    const failed = sshFailure(setup.run)
    if (failed) return { failed }
    // No POSIX shell answered, as on Windows.
    if (!setup.report.system) return { failed: sshManageFailure('ssh_unsupported') }
    return setup
  }
}
