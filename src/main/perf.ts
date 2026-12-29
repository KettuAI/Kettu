// Main-process local performance diagnostics: L0 always-on threshold capture, L1 debug/recording
// sampling, Electron multi-process CPU/memory rollups, environment baselines, and startup stages.
// Strictly local-only: nothing is uploaded automatically.

import { app, powerMonitor, screen } from 'electron'
import os from 'node:os'
import { PERF_THRESHOLDS } from '@shared/perf'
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
import { hasVisibleAppWindow } from './window'

const MB = 1024 * 1024
const GB = 1024 * MB

let debugActive = false
let cliPerfActive = false
let recordingActive = false
let monitor: NodePerfMonitorHandle | null = null
let ipcAggregator: PerfWindowAggregator | null = null
let startupEmitted = false
let envEmitted = false
const startupStages: Record<string, number> = {}
const perfSubscribers = new Set<(on: boolean) => void>()

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function desiredSampling(): boolean {
  return debugActive || cliPerfActive || recordingActive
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
    isIdle: () => !recordingActive && !hasVisibleAppWindow(),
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

/** Toggles L1 sampling dynamically when the user starts or stops recording steps to reproduce. */
export function setPerfRecording(on: boolean): void {
  if (recordingActive === on) return
  recordingActive = on
  syncSampling()
}

/** Records a cold-start milestone once; emits `perf.startup` when `firstInteractive` arrives. */
export function markStartupStage(stage: string): void {
  if (stage in startupStages) return
  startupStages[stage] = Math.round(process.uptime() * 1000)
  if (stage === 'firstInteractive' && !startupEmitted) {
    startupEmitted = true
    writePerfRecord('main', 'startup', { stages: { ...startupStages } })
    if (!envEmitted && app.isReady()) emitMainEnvBaseline('startup')
  }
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
