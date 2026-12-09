// Remote self-updater for a service-managed Kettu daemon installed via install.sh.
// Implements HostAdmin's AdminUpdates contract so paired desktop and mobile clients can check,
// verify, schedule around busy turns, and trigger signed daemon upgrades remotely.

import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { BusySession, BusyTerminal } from '@shared/host-control'
import {
  restartWaitsFor,
  summarizeBusyTerminalDetails,
  updateConfirmationChoices,
  type UpdateBusySummary,
  type UpdateConfirmationAction,
  type UpdateInitiator,
  type UpdateOutcome,
  type UpdateOutcomeCode,
  type UpdatePhase,
  type UpdateStatus,
} from '@shared/updates'
import type { RunningWork } from '@shared/ipc'
import type { AdminUpdates } from '../main/host-admin'
import { createLogger } from '../main/log'
import type { SignedRelease } from './signed-release'
import {
  CHECKSUMS_ENV,
  daemonUserAgent,
  installedVersions,
  isNewer,
  latestRelease,
  latestVersion,
  RELEASES,
  RELEASES_ENV,
  releaseSources,
} from './update'

const log = createLogger('daemon-updater')

const BUSY_TIMEOUT_MS = 2_000
const IDLE_POLL_MS = 2_000
const INSTALL_FLUSH_MS = 150

export interface DaemonBusyWork {
  sessions: BusySession[]
  terminals: BusyTerminal[]
  /** Linux systemd 服务以 KillMode=mixed 运行时为 true，重启会终止 cgroup 内全部残留进程。 */
  systemdCgroupKill?: boolean
}

export interface DaemonUpdaterDeps {
  version: string
  bundleDir: string
  /** True when the daemon runs under launchd/systemd so install.sh restarts the service cleanly. */
  service: boolean
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: string
  /** Returns whether cloud/download mirror services are enabled and whether GitHub-only is chosen. */
  releaseOptions: () => { cloudEnabled: boolean; source: 'auto' | 'github' }
  fetch: typeof fetch
  keys?: readonly string[]
  busyWork: (timeoutMs: number) => Promise<DaemonBusyWork>
  /**
   * Launches the verified install script detached from the daemon process so the service restart
   * triggered by install.sh never terminates the installer mid-flight.
   */
  runInstall?: (script: string, args: string[], env: Record<string, string>) => Promise<void>
  onChanged: (status: UpdateStatus) => void
  now?: () => number
  idlePollMs?: number
  installFlushMs?: number
}

/**
 * Spawns the verified install script in its own detached session and cleans up its temporary
 * folder once the script exits.
 */
export async function spawnDetachedInstallScript(
  script: string,
  args: string[],
  env: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-daemon-update-'))
  const file = path.join(dir, 'install.sh')
  await writeFile(file, script, { mode: 0o700 })
  const child = spawn(
    '/bin/sh',
    [
      '-c',
      'dir="$1"; shift; trap \'rm -rf "$dir"\' EXIT; /bin/sh "$dir/install.sh" "$@"',
      '_',
      dir,
      ...args,
    ],
    {
      detached: true,
      stdio: 'ignore',
      env: { ...baseEnv, ...env },
    },
  )
  child.unref()
}

function summarizeBusy(work: DaemonBusyWork): UpdateBusySummary {
  const waitableSessions = work.sessions.filter(restartWaitsFor).length
  const backgroundTerminals = work.terminals.filter((terminal) => terminal.background).length
  const terminalDetails = summarizeBusyTerminalDetails(work.terminals)
  return {
    sessions: work.sessions.length,
    waitableSessions,
    terminals: work.terminals.length,
    ...(backgroundTerminals > 0 ? { backgroundTerminals } : {}),
    ...(terminalDetails.length > 0 ? { terminalDetails } : {}),
    ...(work.systemdCgroupKill ? { systemdCgroupKill: true } : {}),
    unsavedFiles: 0,
  }
}

function hasBusyWork(summary: UpdateBusySummary): boolean {
  return summary.sessions > 0 || summary.terminals > 0
}

function hasWaitableWork(summary: UpdateBusySummary): boolean {
  const foregroundTerminals = Math.max(0, summary.terminals - (summary.backgroundTerminals ?? 0))
  return summary.waitableSessions > 0 || foregroundTerminals > 0
}

export class DaemonUpdater implements AdminUpdates {
  readonly supported: boolean

  private status: UpdateStatus
  private verified: { version: string; release: SignedRelease } | null = null
  private checkInFlight: Promise<UpdateStatus> | null = null
  private downloadToken = 0
  private idleTimer: ReturnType<typeof setInterval> | null = null
  private idleConfirmStreak = 0
  private idleChecking = false
  private stopped = false

  constructor(private readonly deps: DaemonUpdaterDeps) {
    const installed = installedVersions(deps.bundleDir) !== null
    this.supported = installed && deps.service
    this.status = this.supported
      ? {
          state: { kind: 'idle', checkedAt: null },
          mode: 'install',
          readOnly: false,
          current: deps.version,
          updatedFrom: null,
          dismissed: null,
          restartWhenIdle: null,
          phase: 'idle',
          requestId: null,
          initiator: null,
          confirmation: null,
          hostConfirmation: null,
          outcome: null,
          progress: null,
        }
      : {
          state: { kind: 'off', reason: installed ? 'unsupported' : 'development' },
          mode: 'install',
          readOnly: false,
          current: deps.version,
          updatedFrom: null,
          dismissed: null,
          restartWhenIdle: null,
          phase: 'off',
          requestId: null,
          initiator: null,
          confirmation: null,
          hostConfirmation: null,
          outcome: null,
          progress: null,
        }
  }

  getStatus(): UpdateStatus {
    return structuredClone(this.status)
  }

  /** 读取当前守护进程上受重启/更新影响的活跃会话、终端与 cgroup 后台进程摘要。 */
  async runningWork(): Promise<RunningWork> {
    try {
      const work = await this.deps.busyWork(BUSY_TIMEOUT_MS)
      return {
        sessions: work.sessions,
        terminals: work.terminals,
        ...(work.systemdCgroupKill ? { systemdCgroupKill: true } : {}),
      }
    } catch {
      return { sessions: [], terminals: [] }
    }
  }

  async check(): Promise<UpdateStatus> {
    if (!this.supported) return this.getStatus()
    if (this.checkInFlight) return this.checkInFlight
    if (this.isBusyPhase(this.status.phase)) return this.getStatus()

    const prevState = this.status.state
    this.setStatus({
      ...this.status,
      state: { kind: 'checking', manual: true },
      phase: 'checking',
      outcome: null,
      progress: null,
    })

    const run = this.performCheck(prevState).finally(() => {
      if (this.checkInFlight === run) this.checkInFlight = null
    })
    this.checkInFlight = run
    return run
  }

  startRemoteDownload(initiator: UpdateInitiator): UpdateStatus {
    if (!this.supported) return this.getStatus()
    if (
      this.status.phase === 'downloading' ||
      this.status.phase === 'accepted' ||
      this.status.phase === 'restarting' ||
      this.status.phase === 'awaiting_confirmation' ||
      this.status.phase === 'waiting_for_idle'
    ) {
      return this.getStatus()
    }
    const targetVersion =
      this.status.state.kind === 'available' || this.status.state.kind === 'ready'
        ? this.status.state.version
        : (this.verified?.version ?? null)

    const requestId = randomUUID()
    const token = ++this.downloadToken
    this.clearIdleWatch()

    this.setStatus({
      ...this.status,
      state: targetVersion
        ? { kind: 'downloading', version: targetVersion, percent: 0, manual: true }
        : { kind: 'checking', manual: true },
      phase: 'accepted',
      requestId,
      initiator,
      confirmation: null,
      hostConfirmation: null,
      outcome: null,
      restartWhenIdle: null,
      progress: targetVersion ? 0 : null,
    })

    void this.runDownloadAndProceed(token, requestId, initiator)
    return this.getStatus()
  }

  async download(initiator?: UpdateInitiator): Promise<void> {
    if (!this.supported) return
    const who: UpdateInitiator = initiator ?? { kind: 'local', deviceId: null, deviceName: null }
    this.startRemoteDownload(who)
  }

  restart(initiator?: UpdateInitiator): UpdateStatus {
    if (!this.supported) return this.getStatus()
    if (this.status.phase === 'restarting') return this.getStatus()
    const who: UpdateInitiator = initiator ?? { kind: 'local', deviceId: null, deviceName: null }

    if (!this.verified) {
      return this.startRemoteDownload(who)
    }

    const requestId = randomUUID()
    const token = ++this.downloadToken
    this.clearIdleWatch()
    this.setStatus({
      ...this.status,
      state: { kind: 'ready', version: this.verified.version },
      phase: 'accepted',
      requestId,
      initiator: who,
      confirmation: null,
      restartWhenIdle: null,
      outcome: null,
      progress: null,
    })
    void this.evaluateBusyAndInstall(token, requestId, who, this.verified)
    return this.getStatus()
  }

  confirm(
    requestId: string,
    action: UpdateConfirmationAction,
    initiator: UpdateInitiator,
  ): UpdateStatus {
    const confirmation = this.status.confirmation
    if (!confirmation || confirmation.requestId !== requestId) {
      return this.getStatus()
    }
    const verified = this.verified
    if (!verified) {
      return this.fail(
        'install_failed',
        'Verified release is no longer available',
        requestId,
        'system',
      )
    }

    if (action === 'cancel') {
      this.downloadToken++
      this.clearIdleWatch()
      return this.cancelWithOutcome(
        'user_cancelled',
        requestId,
        initiator.kind === 'remote' ? 'remote' : 'local',
      )
    }

    if (action === 'now') {
      const token = ++this.downloadToken
      this.clearIdleWatch()
      this.launchInstall(token, requestId, initiator, verified)
      return this.getStatus()
    }

    // Wait for running sessions and busy terminals to settle before restarting the daemon service.
    const token = ++this.downloadToken
    this.clearIdleWatch()
    this.idleConfirmStreak = 0
    this.setStatus({
      ...this.status,
      state: { kind: 'ready', version: verified.version },
      phase: 'waiting_for_idle',
      requestId,
      initiator,
      confirmation: null,
      restartWhenIdle: {
        sessions: confirmation.busy.waitableSessions,
        ...(confirmation.busy.terminals > 0 ? { terminals: confirmation.busy.terminals } : {}),
      },
      outcome: null,
      progress: null,
    })
    this.startIdleWatch(token, requestId, initiator, verified)
    return this.getStatus()
  }

  cancel(by: 'local' | 'remote' = 'remote'): UpdateStatus {
    if (!this.supported) return this.getStatus()
    if (this.status.phase === 'restarting') return this.getStatus()
    this.downloadToken++
    this.clearIdleWatch()
    return this.cancelWithOutcome('user_cancelled', this.status.requestId ?? null, by)
  }

  revokeRemoteDevice(deviceId: string): void {
    const owner = this.status.confirmation?.initiator ?? this.status.initiator
    if (owner?.kind !== 'remote' || owner.deviceId !== deviceId) return
    if (
      this.status.phase === 'awaiting_confirmation' ||
      this.status.phase === 'waiting_for_idle' ||
      this.status.phase === 'downloading' ||
      this.status.phase === 'accepted'
    ) {
      this.downloadToken++
      this.clearIdleWatch()
      this.cancelWithOutcome('permission_revoked', this.status.requestId ?? null, 'system')
    }
  }

  dismiss(): void {
    const version =
      this.status.state.kind === 'available' || this.status.state.kind === 'ready'
        ? this.status.state.version
        : null
    if (!version) return
    this.setStatus({ ...this.status, dismissed: version })
  }

  stop(): void {
    this.stopped = true
    this.downloadToken++
    this.clearIdleWatch()
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private sources(): string[] {
    const pinned = this.deps.env[RELEASES_ENV]?.trim()
    if (pinned) return releaseSources(pinned)
    const { cloudEnabled, source } = this.deps.releaseOptions()
    if (!cloudEnabled || source === 'github') return [RELEASES]
    return releaseSources(undefined)
  }

  private userAgent(): string {
    return daemonUserAgent(
      this.deps.version,
      this.deps.platform ?? process.platform,
      this.deps.arch ?? process.arch,
    )
  }

  private isBusyPhase(phase: UpdatePhase | undefined): boolean {
    return (
      phase === 'accepted' ||
      phase === 'downloading' ||
      phase === 'awaiting_confirmation' ||
      phase === 'waiting_for_idle' ||
      phase === 'restarting'
    )
  }

  private setStatus(next: UpdateStatus): void {
    this.status = next
    if (!this.stopped) this.deps.onChanged(structuredClone(next))
  }

  private async performCheck(prevState: UpdateStatus['state']): Promise<UpdateStatus> {
    const releases = this.sources()
    const ua = this.userAgent()
    let lastError: unknown = null
    let foundVersion: string | null = null

    for (const source of releases) {
      try {
        const version = await latestVersion({
          releases: source,
          userAgent: ua,
          fetch: this.deps.fetch,
        })
        if (isNewer(this.deps.version, version)) continue
        foundVersion = version
        break
      } catch (error) {
        lastError = error
      }
    }

    if (this.stopped) return this.getStatus()

    if (foundVersion === null) {
      const message = lastError instanceof Error ? lastError.message : 'Could not check for updates'
      const githubUnreachable = releases.length === 1 && releases[0] === RELEASES
      this.setStatus({
        ...this.status,
        state: {
          kind: 'error',
          message,
          manual: true,
          ...(githubUnreachable ? { githubUnreachable: true } : {}),
        },
        phase: 'failed',
        outcome: this.outcome('failed', 'check_failed', message, null, 'system'),
        progress: null,
      })
      return this.getStatus()
    }

    if (isNewer(foundVersion, this.deps.version)) {
      if (this.verified && this.verified.version === foundVersion) {
        this.setStatus({
          ...this.status,
          state: { kind: 'ready', version: foundVersion },
          phase: 'ready',
          outcome: null,
          progress: null,
        })
      } else {
        if (this.verified && this.verified.version !== foundVersion) this.verified = null
        this.setStatus({
          ...this.status,
          state: { kind: 'available', version: foundVersion, mode: 'install' },
          phase: 'available',
          outcome: null,
          progress: null,
        })
      }
      return this.getStatus()
    }

    this.verified = null
    const checkedAt = this.now()
    this.setStatus({
      ...this.status,
      state:
        prevState.kind === 'ready' && isNewer(prevState.version, this.deps.version)
          ? prevState
          : { kind: 'idle', checkedAt },
      phase: 'idle',
      outcome: null,
      progress: null,
    })
    return this.getStatus()
  }

  private async runDownloadAndProceed(
    token: number,
    requestId: string,
    initiator: UpdateInitiator,
  ): Promise<void> {
    try {
      const result = await latestRelease({
        version: this.deps.version,
        releases: this.sources(),
        userAgent: this.userAgent(),
        fetch: this.deps.fetch,
        keys: this.deps.keys,
        write: (text) => log.info(text.trim()),
      })
      if (this.stopped || token !== this.downloadToken) return
      if (!result.release) {
        this.verified = null
        this.setStatus({
          ...this.status,
          state: { kind: 'idle', checkedAt: this.now() },
          phase: 'idle',
          requestId,
          initiator,
          confirmation: null,
          restartWhenIdle: null,
          outcome: null,
          progress: null,
        })
        return
      }
      const verified = { version: result.version, release: result.release }
      this.verified = verified
      this.setStatus({
        ...this.status,
        state: { kind: 'downloading', version: verified.version, percent: 60, manual: true },
        phase: 'downloading',
        requestId,
        initiator,
        progress: 60,
      })
      await this.evaluateBusyAndInstall(token, requestId, initiator, verified)
    } catch (error) {
      if (this.stopped || token !== this.downloadToken) return
      const message = error instanceof Error ? error.message : String(error)
      this.fail('download_failed', message, requestId, 'system')
    }
  }

  private async evaluateBusyAndInstall(
    token: number,
    requestId: string,
    initiator: UpdateInitiator,
    verified: { version: string; release: SignedRelease },
  ): Promise<void> {
    let work: DaemonBusyWork
    try {
      work = await this.deps.busyWork(BUSY_TIMEOUT_MS)
    } catch {
      work = { sessions: [], terminals: [] }
    }
    if (this.stopped || token !== this.downloadToken) return

    const busy = summarizeBusy(work)
    if (hasBusyWork(busy)) {
      const choices = updateConfirmationChoices(busy)
      this.setStatus({
        ...this.status,
        state: { kind: 'ready', version: verified.version },
        phase: 'awaiting_confirmation',
        requestId,
        initiator,
        confirmation: {
          requestId,
          version: verified.version,
          initiator,
          busy,
          choices,
          requestedAt: this.now(),
        },
        restartWhenIdle: null,
        outcome: null,
        progress: null,
      })
      return
    }

    this.launchInstall(token, requestId, initiator, verified)
  }

  private startIdleWatch(
    token: number,
    requestId: string,
    initiator: UpdateInitiator,
    verified: { version: string; release: SignedRelease },
  ): void {
    const pollMs = this.deps.idlePollMs ?? IDLE_POLL_MS
    const poll = async (): Promise<void> => {
      if (this.stopped || token !== this.downloadToken || this.idleChecking) return
      this.idleChecking = true
      try {
        const work = await this.deps.busyWork(BUSY_TIMEOUT_MS).catch(() => ({
          sessions: [],
          terminals: [],
        }))
        if (this.stopped || token !== this.downloadToken) return
        const busy = summarizeBusy(work)
        if (!hasWaitableWork(busy)) {
          this.idleConfirmStreak++
          if (this.idleConfirmStreak >= 2) {
            this.clearIdleWatch()
            this.launchInstall(token, requestId, initiator, verified)
            return
          }
        } else {
          this.idleConfirmStreak = 0
        }
        const nextWait = {
          sessions: busy.waitableSessions,
          ...(busy.terminals > 0 ? { terminals: busy.terminals } : {}),
        }
        const prev = this.status.restartWhenIdle
        if (prev?.sessions !== nextWait.sessions || prev?.terminals !== nextWait.terminals) {
          this.setStatus({
            ...this.status,
            restartWhenIdle: nextWait,
          })
        }
      } finally {
        this.idleChecking = false
      }
    }

    this.idleTimer = setInterval(() => void poll(), pollMs)
    this.idleTimer.unref?.()
  }

  private clearIdleWatch(): void {
    if (this.idleTimer) {
      clearInterval(this.idleTimer)
      this.idleTimer = null
    }
    this.idleConfirmStreak = 0
    this.idleChecking = false
  }

  private launchInstall(
    token: number,
    requestId: string,
    initiator: UpdateInitiator,
    verified: { version: string; release: SignedRelease },
  ): void {
    this.setStatus({
      ...this.status,
      state: { kind: 'ready', version: verified.version },
      phase: 'restarting',
      requestId,
      initiator,
      confirmation: null,
      restartWhenIdle: null,
      outcome: null,
      progress: null,
    })

    const flushMs = this.deps.installFlushMs ?? INSTALL_FLUSH_MS
    const run = async (): Promise<void> => {
      if (flushMs > 0) await new Promise((resolve) => setTimeout(resolve, flushMs))
      if (this.stopped || token !== this.downloadToken) return
      try {
        const runner =
          this.deps.runInstall ??
          ((script, args, env) => spawnDetachedInstallScript(script, args, env, this.deps.env))
        await runner(verified.release.script, ['--version', verified.version], {
          [CHECKSUMS_ENV]: verified.release.checksums,
        })
      } catch (error) {
        if (this.stopped || token !== this.downloadToken) return
        const message = error instanceof Error ? error.message : String(error)
        this.fail('install_failed', message, requestId, 'system')
      }
    }
    void run()
  }

  private cancelWithOutcome(
    code: UpdateOutcomeCode,
    requestId: string | null,
    by: 'local' | 'remote' | 'system',
  ): UpdateStatus {
    const baseState: UpdateStatus['state'] = this.verified
      ? { kind: 'ready', version: this.verified.version }
      : this.status.state.kind === 'downloading'
        ? { kind: 'available', version: this.status.state.version, mode: 'install' }
        : this.status.state.kind === 'checking'
          ? { kind: 'idle', checkedAt: null }
          : this.status.state
    this.setStatus({
      ...this.status,
      state: baseState,
      phase: 'cancelled',
      requestId,
      confirmation: null,
      restartWhenIdle: null,
      outcome: this.outcome('cancelled', code, undefined, requestId, by),
      progress: null,
    })
    return this.getStatus()
  }

  private fail(
    code: UpdateOutcomeCode,
    message: string,
    requestId: string | null,
    by: 'local' | 'remote' | 'system',
  ): UpdateStatus {
    this.setStatus({
      ...this.status,
      state: { kind: 'error', message, manual: true },
      phase: 'failed',
      requestId,
      confirmation: null,
      restartWhenIdle: null,
      outcome: this.outcome('failed', code, message, requestId, by),
      progress: null,
    })
    return this.getStatus()
  }

  private outcome(
    kind: UpdateOutcome['kind'],
    code: UpdateOutcomeCode,
    message: string | undefined,
    requestId: string | null,
    by: 'local' | 'remote' | 'host' | 'system',
  ): UpdateOutcome {
    return {
      kind,
      code,
      ...(message ? { message } : {}),
      requestId,
      by,
      at: this.now(),
    }
  }
}
