// Runtime-only L1 local performance sampling controller for the headless daemon (`kettu perf`).
// Never persists across restarts, never records prompts or code, and never uploads automatically.

import { readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import type { DebugStatus } from '@shared/debug'
import type { PerfRecording } from '@shared/perf'
import type { DiagnosticsStatus, RecordedSpan } from '@shared/remote/host-admin'
import { RECORDING_MAX_MS } from '@shared/report'
import { startNodePerfMonitor, type NodePerfMonitorHandle } from '@shared/log/perf-node'
import { setPerfSampling, VERBOSE_PREFIX, writePerfRecord } from '@shared/log/process-log'
import type { AdminDiagnostics } from '../main/host-admin'

export const DEFAULT_PERF_MINUTES = 30
export const MAX_PERF_MINUTES = 24 * 60
const MINUTE_MS = 60_000

export interface DaemonPerfResult {
  /** Whether L1 perf sampling is currently active. */
  on: boolean
  /** Timestamp when manual `kettu perf on` auto-expires, or null if off / controlled by debug/verbose. */
  until: number | null
  /** True when `--debug` or detailed records keep L1 perf sampling active independently. */
  keptByDebugOrVerbose: boolean
}

export class DaemonPerfController {
  private readonly monitor: NodePerfMonitorHandle
  private manualStartedAt: number | null = null
  private manualUntil: number | null = null
  private timer: NodeJS.Timeout | null = null
  private debugOn = false
  private verboseOn = false

  constructor(private readonly onSync: (perf: boolean) => void) {
    this.monitor = startNodePerfMonitor({ name: 'daemon' })
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private effective(): boolean {
    if (this.manualUntil !== null && this.manualUntil <= Date.now()) {
      this.manualStartedAt = null
      this.manualUntil = null
      this.clearTimer()
    }
    return this.debugOn || this.verboseOn || this.manualUntil !== null
  }

  private sync(): void {
    const perf = this.effective()
    setPerfSampling(perf)
    this.onSync(perf)
  }

  /** Active manual or remote performance recording window, or null when idle. */
  recordingState(): PerfRecording | null {
    if (this.manualStartedAt === null || this.manualUntil === null) return null
    if (this.manualUntil <= Date.now()) {
      this.manualStartedAt = null
      this.manualUntil = null
      this.clearTimer()
      return null
    }
    return { startedAt: this.manualStartedAt, endsAt: this.manualUntil }
  }

  /** Updates debug / verbose state that independently enables L1 perf sampling. */
  setContext(debugOn: boolean, verboseOn: boolean): boolean {
    this.debugOn = debugOn
    this.verboseOn = verboseOn
    const perf = this.effective()
    setPerfSampling(perf)
    return perf
  }

  /** Handles `kettu perf on [--minutes N]` or `kettu perf off`. */
  setManual(on: boolean, minutes = DEFAULT_PERF_MINUTES): DaemonPerfResult {
    this.clearTimer()
    if (on) {
      const clamped = Math.max(1, Math.min(MAX_PERF_MINUTES, Math.round(minutes)))
      const durationMs = clamped * MINUTE_MS
      const now = Date.now()
      this.manualStartedAt = now
      this.manualUntil = now + durationMs
      this.timer = setTimeout(() => {
        this.timer = null
        this.manualStartedAt = null
        this.manualUntil = null
        this.sync()
      }, durationMs)
      this.timer.unref()
    } else {
      this.manualStartedAt = null
      this.manualUntil = null
    }
    this.sync()
    return {
      on: this.effective(),
      until: this.manualUntil,
      keptByDebugOrVerbose: !on && (this.debugOn || this.verboseOn),
    }
  }

  /** Starts a remote-initiated local performance recording session (max 30 min, no verbose). */
  startRecording(maxMs = RECORDING_MAX_MS): PerfRecording {
    const existing = this.recordingState()
    if (existing) return existing
    const now = Date.now()
    const durationMs = Math.max(1_000, Math.min(MAX_PERF_MINUTES * MINUTE_MS, Math.round(maxMs)))
    this.clearTimer()
    this.manualStartedAt = now
    this.manualUntil = now + durationMs
    writePerfRecord('daemon', 'recording', { state: 'start', source: 'remote' })
    this.timer = setTimeout(() => {
      this.timer = null
      this.manualStartedAt = null
      this.manualUntil = null
      writePerfRecord('daemon', 'recording', { state: 'stop', source: 'timeout' })
      this.sync()
    }, durationMs)
    this.timer.unref()
    this.sync()
    return { startedAt: this.manualStartedAt, endsAt: this.manualUntil }
  }

  /** Stops an active manual/remote performance recording and returns its recorded span. */
  stopRecording(): RecordedSpan | null {
    const existing = this.recordingState()
    if (!existing) return null
    this.clearTimer()
    this.manualStartedAt = null
    this.manualUntil = null
    const now = Date.now()
    writePerfRecord('daemon', 'recording', { state: 'stop', source: 'remote' })
    this.sync()
    return { from: existing.startedAt, to: now }
  }

  stop(): void {
    this.clearTimer()
    this.manualStartedAt = null
    this.manualUntil = null
    this.monitor.stop()
  }
}

/** Builds daemon diagnostics status and host-admin RPC handlers for `daemon.ts`. */
export function createDaemonDiagnostics(deps: {
  perf(): DaemonPerfController | null
  debug(): DebugStatus
  canClearVerbose(): boolean
  clearVerbose(): Promise<void>
}): { status: (debug?: DebugStatus) => DiagnosticsStatus; admin: AdminDiagnostics } {
  const status = (debug: DebugStatus = deps.debug()): DiagnosticsStatus => ({
    recording: null,
    perfRecording: deps.perf()?.recordingState() ?? null,
    debug,
    canRecord: false,
    canPerfRecord: true,
    canClearVerbose: deps.canClearVerbose(),
    canRestartNormally: false,
  })
  return {
    status,
    admin: {
      status: () => status(),
      startPerfRecording: () => {
        deps.perf()?.startRecording()
        return status()
      },
      stopPerfRecording: () => {
        const span = deps.perf()?.stopRecording() ?? null
        return { status: status(), span }
      },
      clearVerbose: deps.clearVerbose,
    },
  }
}

/** Deletes verbose detailed-record log files inside `folder`. */
export async function clearDaemonVerboseFiles(
  folder: string,
  logInfo: (message: string) => void,
): Promise<void> {
  const names = await readdir(folder).catch(() => [] as string[])
  await Promise.all(
    names
      .filter((name) => name.startsWith(VERBOSE_PREFIX))
      .map((name) => rm(path.join(folder, name), { force: true }).catch(() => undefined)),
  )
  logInfo('Detailed records deleted')
}

/** Formats user-facing terminal output for `kettu perf on|off`. */
export function formatDaemonPerfOutput(res: DaemonPerfResult): string {
  if (res.until !== null) {
    return (
      `Local performance logs are on until ${new Date(res.until).toLocaleString()} ` +
      '(timings and resource metrics only; no prompts or code; never uploaded automatically).\n' +
      'Run `kettu perf off` to stop early.\n'
    )
  }
  if (res.keptByDebugOrVerbose) {
    return 'Manual performance logging stopped, but sampling stays on while debug mode or detailed records are active.\n'
  }
  return 'Local performance logs are off.\n'
}
