// Runtime-only L1 local performance sampling controller for the headless daemon (`kettu perf`).
// Never persists across restarts, never records prompts or code, and never uploads automatically.

import { readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { startNodePerfMonitor, type NodePerfMonitorHandle } from '@shared/log/perf-node'
import { setPerfSampling, VERBOSE_PREFIX } from '@shared/log/process-log'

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
      this.manualUntil = Date.now() + durationMs
      this.timer = setTimeout(() => {
        this.timer = null
        this.manualUntil = null
        this.sync()
      }, durationMs)
      this.timer.unref()
    } else {
      this.manualUntil = null
    }
    this.sync()
    return {
      on: this.effective(),
      until: this.manualUntil,
      keptByDebugOrVerbose: !on && (this.debugOn || this.verboseOn),
    }
  }

  stop(): void {
    this.clearTimer()
    this.manualUntil = null
    this.monitor.stop()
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
