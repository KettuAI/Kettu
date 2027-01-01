// Main-process local performance diagnostics: L0 always-on threshold capture, L1 debug/recording
// sampling, Electron multi-process CPU/memory rollups, environment baselines, and startup stages.
// Strictly local-only: nothing is uploaded automatically.

import { app, powerMonitor, screen } from 'electron'
import os from 'node:os'
import type { DebugStatus } from '@shared/debug'
import { PERF_THRESHOLDS, type PerfRecording, type RendererLaunchRecord } from '@shared/perf'
import type { DiagnosticsStatus, RecordedSpan } from '@shared/remote/host-admin'
import { RECORDING_MAX_MS } from '@shared/report'
import {
  PerfWindowAggregator,
  startNodePerfMonitor,
  type NodePerfMonitorHandle,
} from '@shared/log/perf-node'
import {
  logLevel,
  perfSampling,
  setPerfSampling,
  verboseRecords,
  writePerfRecord,
} from '@shared/log/process-log'
import { broadcast } from './events'
import type { AdminDiagnostics } from './host-admin'
import { hasVisibleAppWindow } from './window'

const MB = 1024 * 1024
const GB = 1024 * MB

let debugActive = false
let cliPerfActive = false
let recordingActive = false
let perfSession: { startedAt: number; endsAt: number; source: 'local' | 'remote' } | null = null
let perfSessionTimer: NodeJS.Timeout | null = null
let perfRecordingChange: ((recording: PerfRecording | null) => void) | null = null
let perfRecorded: ((span: RecordedSpan) => void) | null = null
let monitor: NodePerfMonitorHandle | null = null
let ipcAggregator: PerfWindowAggregator | null = null
let envEmitted = false
/** When each step of the start was over, and how long the measured ones took, in ms. */
const startupStages: Record<string, number> = {}
const startupTook: Record<string, number> = {}
const perfSubscribers = new Set<(on: boolean) => void>()

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function desiredSampling(): boolean {
  return debugActive || cliPerfActive || recordingActive || perfSession !== null
}

function syncSampling(): void {
  const next = desiredSampling()
  if (next === perfSampling()) return
  setPerfSampling(next)
  broadcast('perf:sampling-changed', next)
  for (const listener of perfSubscribers) {
    try {
      listener(next)
    } catch {
      // Never let a subscriber break perf state transitions.
    }
  }
}

/** Subscribes to main-process L1 perf sampling changes (e.g. to notify utility hosts). */
export function onMainPerfSamplingChanged(listener: (on: boolean) => void): () => void {
  perfSubscribers.add(listener)
  return () => {
    perfSubscribers.delete(listener)
  }
}

export function isMainPerfSampling(): boolean {
  return perfSampling()
}

/** Whether CLI `--perf-log` or debug mode enables L1 perf sampling from startup. */
export function shouldStartPerfSampling(debug: boolean): boolean {
  return debug || app.commandLine.hasSwitch('perf-log')
}

/** Collects an aggregated multi-process CPU/memory snapshot from Electron. */
function collectAppMetrics(): { role: string; count: number; cpuPct: number; memMb: number }[] {
  if (typeof app.getAppMetrics !== 'function') return []
  let metrics: Electron.ProcessMetric[]
  try {
    metrics = app.getAppMetrics()
  } catch {
    return []
  }
  const byRole = new Map<string, { count: number; cpu: number; memKb: number }>()
  for (const item of metrics) {
    const role =
      item.type === 'Utility' && item.serviceName ? `Utility:${item.serviceName}` : item.type
    let acc = byRole.get(role)
    if (!acc) {
      acc = { count: 0, cpu: 0, memKb: 0 }
      byRole.set(role, acc)
    }
    acc.count++
    acc.cpu += item.cpu?.percentCPUUsage ?? 0
    acc.memKb += item.memory?.workingSetSize ?? 0
  }
  return [...byRole.entries()].map(([role, acc]) => ({
    role,
    count: acc.count,
    cpuPct: round1(acc.cpu),
    memMb: round1(acc.memKb / 1024),
  }))
}

/** Emits a redacted, non-PII hardware & runtime environment baseline into `perf-main.log`. */
export function emitMainEnvBaseline(reason: 'startup' | 'sampling'): void {
  if (!app.isReady()) return
  const cpus = os.cpus()
  let displays: { w: number; h: number; scale: number; hz: number }[] = []
  try {
    displays = screen.getAllDisplays().map((d) => ({
      w: d.size.width,
      h: d.size.height,
      scale: d.scaleFactor,
      hz: d.displayFrequency,
    }))
  } catch {
    // Keep default empty display list if screen API is unavailable.
  }
  let axEnabled: boolean | null = null
  try {
    axEnabled =
      typeof app.isAccessibilitySupportEnabled === 'function'
        ? app.isAccessibilitySupportEnabled()
        : null
  } catch {
    // Keep null when accessibility probe throws.
  }
  let gpuStatus: Record<string, string> | null = null
  try {
    gpuStatus =
      typeof app.getGPUFeatureStatus === 'function'
        ? (app.getGPUFeatureStatus() as unknown as Record<string, string>)
        : null
  } catch {
    // Keep null when GPU status is unavailable.
  }
  let onBattery: boolean | null = null
  try {
    onBattery =
      typeof powerMonitor.isOnBatteryPower === 'function' ? powerMonitor.isOnBatteryPower() : null
  } catch {
    // Keep null when powerMonitor is unavailable.
  }

  writePerfRecord('main', 'env', {
    reason,
    appVersion: app.getVersion(),
    packaged: app.isPackaged,
    debug: debugActive,
    perfLog: cliPerfActive,
    logLevel: logLevel(),
    verbose: verboseRecords(),
    platform: process.platform,
    arch: process.arch,
    osVersion:
      typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : os.release(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    cpuModel: cpus[0]?.model?.trim() || 'unknown',
    cpuCores: cpus.length,
    totalMemGb: round1(os.totalmem() / GB),
    displays,
    axEnabled,
    gpuStatus,
    onBattery,
  })
  envEmitted = true
}

/** Initializes main-process perf diagnostics right after the process log opens. */
export function initMainPerf(options: { debug: boolean; perfLog: boolean }): void {
  debugActive = options.debug
  cliPerfActive = options.perfLog
  markStartupStage('appStart')

  ipcAggregator ??= new PerfWindowAggregator({ target: 'main', cat: 'ipc.win' })
  monitor ??= startNodePerfMonitor({
    name: 'main',
    isIdle: () => !recordingActive && perfSession === null && !hasVisibleAppWindow(),
    extra: () => ({
      visible: hasVisibleAppWindow(),
      appMetrics: collectAppMetrics(),
    }),
    onSamplingStart: () => {
      if (app.isReady()) emitMainEnvBaseline('sampling')
    },
  })

  if (desiredSampling()) setPerfSampling(true)

  void app.whenReady().then(() => {
    markStartupStage('appReady')
    if (desiredSampling() && !envEmitted) emitMainEnvBaseline('startup')
  })
}

/** Current independent performance recording window, or null when idle. */
export function perfRecordingState(): PerfRecording | null {
  if (!perfSession) return null
  return { startedAt: perfSession.startedAt, endsAt: perfSession.endsAt }
}

/** Registers callbacks fired when independent perf recording starts, stops, or finishes locally. */
export function setPerfRecordingCallbacks(callbacks: {
  onChange?: (recording: PerfRecording | null) => void
  onRecorded?: (span: RecordedSpan) => void
}): void {
  perfRecordingChange = callbacks.onChange ?? null
  perfRecorded = callbacks.onRecorded ?? null
}

function clearPerfSessionTimer(): void {
  if (perfSessionTimer) {
    clearTimeout(perfSessionTimer)
    perfSessionTimer = null
  }
}

/**
 * Starts independent local performance recording (max 30 min, no verbose records, no debug ports).
 * Returns null if reproduction recording is already active (L1 perf sampling is already on).
 */
export function startPerfRecordingSession(
  source: 'local' | 'remote' = 'local',
): PerfRecording | null {
  if (recordingActive) return null
  if (perfSession) return perfRecordingState()
  const startedAt = Date.now()
  const endsAt = startedAt + RECORDING_MAX_MS
  perfSession = { startedAt, endsAt, source }
  writePerfRecord('main', 'recording', { state: 'start', source })
  clearPerfSessionTimer()
  perfSessionTimer = setTimeout(() => {
    stopPerfRecordingSession('timeout')
  }, RECORDING_MAX_MS)
  perfSessionTimer.unref()
  syncSampling()
  const state = perfRecordingState()
  broadcast('perf:recording-changed', state)
  perfRecordingChange?.(state)
  return state
}

/**
 * Stops independent local performance recording, turns off L1 sampling when no other trigger holds
 * it on, and opens the local report dialog when stopped locally (or when a local run times out).
 */
export function stopPerfRecordingSession(
  source: 'local' | 'remote' | 'timeout' = 'local',
): RecordedSpan | null {
  const active = perfSession
  if (!active) return null
  clearPerfSessionTimer()
  perfSession = null
  const now = Date.now()
  writePerfRecord('main', 'recording', { state: 'stop', source })
  syncSampling()
  broadcast('perf:recording-changed', null)
  perfRecordingChange?.(null)
  const span: RecordedSpan = { from: active.startedAt, to: now }
  if (source === 'local' || (source === 'timeout' && active.source === 'local')) {
    perfRecorded?.(span)
  }
  return span
}

/** Toggles L1 sampling dynamically when the user starts or stops recording steps to reproduce. */
export function setPerfRecording(on: boolean): void {
  if (on && perfSession) {
    // Steps recording supersedes independent perf recording seamlessly without dropping L1 sampling.
    clearPerfSessionTimer()
    perfSession = null
    broadcast('perf:recording-changed', null)
    perfRecordingChange?.(null)
  }
  if (recordingActive === on) return
  recordingActive = on
  syncSampling()
}

/** Builds desktop diagnostics status and host-admin RPC handlers for `main/index.ts`. */
export function createMainDiagnostics(deps: {
  reports: {
    recordingState(): PerfRecording | null
    startRecording(source: 'local' | 'remote'): PerfRecording
    stopRecording(source: 'local' | 'remote' | 'timeout'): RecordedSpan | null
  }
  debugStatus(): DebugStatus
  clearVerbose(): Promise<void>
  restartNormally(): void
  onChanged(status: DiagnosticsStatus): void
  onPerfRecorded(span: RecordedSpan): void
}): { status: () => DiagnosticsStatus; admin: AdminDiagnostics } {
  const status = (): DiagnosticsStatus => ({
    recording: deps.reports.recordingState(),
    perfRecording: perfRecordingState(),
    debug: deps.debugStatus(),
    canRecord: true,
    canPerfRecord: true,
    canClearVerbose: true,
    canRestartNormally: true,
  })
  setPerfRecordingCallbacks({
    onChange: () => deps.onChanged(status()),
    onRecorded: deps.onPerfRecorded,
  })
  return {
    status,
    admin: {
      status,
      startRecording: () => {
        deps.reports.startRecording('remote')
        return status()
      },
      stopRecording: () => {
        const span = deps.reports.stopRecording('remote')
        return { status: status(), span }
      },
      startPerfRecording: () => {
        startPerfRecordingSession('remote')
        return status()
      },
      stopPerfRecording: () => {
        const span = stopPerfRecordingSession('remote')
        return { status: status(), span }
      },
      clearVerbose: deps.clearVerbose,
      restartNormally: deps.restartNormally,
    },
  }
}

function uptimeMs(): number {
  return process.uptime() * 1000
}

/** Writes all that is known of the start; a later record of the same start has all of it too. */
function writeStartup(): void {
  writePerfRecord('main', 'startup', {
    stages: { ...startupStages },
    took: { ...startupTook },
  })
}

/** Records a cold-start milestone once; emits `perf.startup` when `firstInteractive` arrives. */
export function markStartupStage(stage: string): void {
  if (stage in startupStages) return
  startupStages[stage] = Math.round(uptimeMs())
  if (stage !== 'firstInteractive') return
  writeStartup()
  if (!envEmitted && app.isReady()) emitMainEnvBaseline('startup')
}

/** Runs one step of the start and records when it was over and how long it took. */
export async function startupStep<T>(name: string, run: () => T | Promise<T>): Promise<T> {
  const since = uptimeMs()
  try {
    return await run()
  } finally {
    startupTook[name] ??= Math.round(uptimeMs() - since)
    markStartupStage(name)
  }
}

/**
 * Records when the first window showed its session, or New session took input. Only the page of the
 * start itself counts: one that loaded again, or another window, tells the same.
 */
export function markLaunchContent({ shown, ms, at }: RendererLaunchRecord): void {
  const stage = shown === 'session' ? 'sessionPainted' : 'newSessionReady'
  if (stage in startupStages) return
  const when = uptimeMs() - Math.max(0, Date.now() - at)
  const interactive = startupStages['firstInteractive']
  if (interactive !== undefined && when - ms > interactive) return
  startupStages[stage] = Math.round(when)
  // Otherwise the record of `firstInteractive`, which is still to come, has it.
  if (interactive !== undefined) writeStartup()
}

/** Records a main-process IPC handler duration (L0 slow capture + L1 windowed aggregation). */
export function recordMainIpcTiming(channel: string, durationMs: number, ok: boolean): void {
  const ms = Math.max(0, Math.round(durationMs))
  if (ms >= PERF_THRESHOLDS.slowIpcMs) {
    writePerfRecord('main', 'ipc.slow', { channel, ms, ok })
  }
  if (perfSampling()) {
    ipcAggregator?.record(channel, durationMs, { error: !ok })
  }
}

/** Records a window unresponsive incident (L0 always-on). */
export function recordWindowUnresponsive(windowId: number, durationMs: number): void {
  writePerfRecord(
    'main',
    'unresponsive',
    { window: windowId, durationMs: Math.max(0, Math.round(durationMs)) },
    { urgent: true },
  )
}

/** Records a utility host becoming silent / unresponsive (L0 always-on). */
export function recordHostSilent(hostLabel: string, quietMs: number): void {
  writePerfRecord(
    'main',
    'host.silent',
    { host: hostLabel, quietMs: Math.max(0, Math.round(quietMs)) },
    { urgent: true },
  )
}
