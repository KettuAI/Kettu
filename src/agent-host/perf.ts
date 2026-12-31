// Agent-host local-only performance probes: L0 slow thresholds + L1 5-second windowed
// aggregators for RPCs, SQLite workers, Git subprocesses, patch pacer throughput, and scale.

import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { HostMemory } from '@shared/host-control'
import { PERF_THRESHOLDS } from '@shared/perf'
import {
  PerfOpRing,
  PerfWindowAggregator,
  startNodePerfMonitor,
  type NodePerfMonitorHandle,
} from '@shared/log/perf-node'
import { onPerfSamplingChanged, perfSampling, writePerfRecord } from '@shared/log/process-log'
import { countSpawn, flushSpawnCounts, startSpawnCounts } from './spawn-counts'

const MB = 1024 * 1024
const STUCK_RPC_WARN_MS = 10_000
const STUCK_RPC_COOLDOWN_MS = 30_000

const rpcAggregator = new PerfWindowAggregator({ target: 'agent-host', cat: 'rpc.win' })
const dbAggregator = new PerfWindowAggregator({ target: 'agent-host', cat: 'db.win' })
const gitAggregator = new PerfWindowAggregator({ target: 'agent-host', cat: 'git.win' })
export const rpcOpRing = new PerfOpRing(20)

let pacerTimer: NodeJS.Timeout | null = null
let pacerWindowStart = 0
let pacerBatches = 0
let pacerRaw = 0
let pacerCoalesced = 0
let pacerBytes = 0
let pacerMaxBatchBytes = 0
let monitorHandle: NodePerfMonitorHandle | null = null
let lastStuckSnapshotAt = 0

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function flushPacerWindow(): void {
  if (pacerTimer) {
    clearTimeout(pacerTimer)
    pacerTimer = null
  }
  if (pacerBatches === 0) return
  const winMs = Math.max(1, Math.round(performance.now() - pacerWindowStart))
  writePerfRecord('agent-host', 'pacer.win', {
    winMs,
    batches: pacerBatches,
    rawPatches: pacerRaw,
    coalescedPatches: pacerCoalesced,
    bytes: pacerBytes,
    maxBatchBytes: pacerMaxBatchBytes,
  })
  pacerBatches = 0
  pacerRaw = 0
  pacerCoalesced = 0
  pacerBytes = 0
  pacerMaxBatchBytes = 0
}

onPerfSamplingChanged((on) => {
  if (!on) flushPacerWindow()
})

/** Flushes all pending L1 perf windows (e.g. right before building a problem report). */
export function flushAgentHostPerf(): void {
  rpcAggregator.flush()
  dbAggregator.flush()
  gitAggregator.flush()
  flushPacerWindow()
  flushSpawnCounts()
  monitorHandle?.sampleNow()
}

export interface RpcTimingInput {
  method: string
  client: string
  totalMs: number
  queueMs: number
  bytes: number
  error?: string
}

/** Records a completed local or remote RPC call (L0 slow/large capture + L1 windowed rollup). */
export function recordHostRpcTiming(input: RpcTimingInput): void {
  const ms = Math.max(0, Math.round(input.totalMs))
  const queueMs = Math.max(0, Math.round(input.queueMs))
  const bytes = Math.max(0, Math.round(input.bytes))
  if (
    ms >= PERF_THRESHOLDS.slowRpcMs ||
    queueMs >= PERF_THRESHOLDS.slowRpcQueueMs ||
    bytes >= PERF_THRESHOLDS.largeRpcBytes
  ) {
    writePerfRecord('agent-host', 'rpc.slow', {
      method: input.method,
      client: input.client,
      ms,
      ...(queueMs > 0 ? { queueMs } : {}),
      ...(bytes > 0 ? { bytes } : {}),
      ...(input.error ? { error: input.error } : {}),
    })
  }
  if (perfSampling()) {
    rpcAggregator.record(input.method, input.totalMs, {
      queueMs: input.queueMs,
      bytes,
      error: Boolean(input.error),
      concurrency: rpcOpRing.activeCount,
    })
  }
}

/** Records a completed SQLite worker request (L0 slow capture + L1 windowed rollup). */
export function recordHostDbTiming(
  db: 'threads' | 'usage',
  op: string,
  totalMs: number,
  queueMs: number,
  ok: boolean,
): void {
  const ms = Math.max(0, Math.round(totalMs))
  const q = Math.max(0, Math.round(queueMs))
  if (ms >= PERF_THRESHOLDS.slowDbMs || q >= PERF_THRESHOLDS.slowDbMs) {
    writePerfRecord('agent-host', 'db.slow', {
      db,
      op,
      ms,
      ...(q > 0 ? { queueMs: q } : {}),
      ok,
    })
  }
  if (perfSampling()) {
    dbAggregator.record(`${db}:${op}`, totalMs, { queueMs, error: !ok })
  }
}

/** Records a completed Git/gh subprocess execution (L0 slow/timeout + L1 windowed rollup). */
export function recordHostGitTiming(
  pool: string,
  cmd: string,
  queueMs: number,
  durationMs: number,
  concurrency: number,
  failure: string | null,
): void {
  const ms = Math.max(0, Math.round(durationMs))
  const q = Math.max(0, Math.round(queueMs))
  if (failure !== 'not-found' && failure !== 'cwd-missing' && failure !== 'spawn') {
    countSpawn(pool === 'gh' ? 'gh' : 'git', ms + q)
  }
  if (ms >= PERF_THRESHOLDS.slowGitMs || failure === 'timeout') {
    writePerfRecord('agent-host', 'git.slow', {
      pool,
      cmd,
      ms,
      ...(q > 0 ? { queueMs: q } : {}),
      ...(failure ? { failure } : {}),
    })
  }
  if (perfSampling()) {
    gitAggregator.record(`${pool}:${cmd}`, durationMs, {
      queueMs,
      error: Boolean(failure),
      concurrency,
    })
  }
}

/** Records a patch-pacer flush batch while L1 sampling is active (zero work when off). */
export function recordHostPacerFlush(
  rawPatches: number,
  coalescedPatches: number,
  bytes: number,
): void {
  if (!perfSampling()) return
  if (pacerBatches === 0) pacerWindowStart = performance.now()
  pacerBatches++
  pacerRaw += rawPatches
  pacerCoalesced += coalescedPatches
  pacerBytes += bytes
  if (bytes > pacerMaxBatchBytes) pacerMaxBatchBytes = bytes
  if (!pacerTimer) {
    pacerTimer = setTimeout(flushPacerWindow, PERF_THRESHOLDS.windowMs)
    pacerTimer.unref?.()
  }
}

/** Records an L0 snapshot when a heartbeat probe observes an RPC stuck for >= 10 seconds. */
export function noteHostAliveProbe(): void {
  const oldest = rpcOpRing.oldestActiveMs()
  if (oldest < STUCK_RPC_WARN_MS) return
  const now = Date.now()
  if (now - lastStuckSnapshotAt < STUCK_RPC_COOLDOWN_MS) return
  lastStuckSnapshotAt = now
  writePerfRecord(
    'agent-host',
    'host.silent',
    { oldestRpcMs: oldest, snapshot: rpcOpRing.snapshot() },
    { urgent: true },
  )
}

/** What this process holds, which goes along with each sign of life. */
export function hostMemory(): HostMemory {
  const { heapUsed, rss } = process.memoryUsage()
  return { heapMb: Math.round(heapUsed / MB), rssMb: Math.round(rss / MB) }
}

async function fileSizeMb(filePath: string): Promise<number | null> {
  const info = await stat(filePath).catch(() => null)
  return info ? round1(info.size / MB) : null
}

/** Emits a non-PII scale baseline (database sizes & session counts) into `perf-agent-host.log`. */
export async function emitHostScaleBaseline(
  userDataPath: string,
  counts?: { activeSessions?: number; archivedSessions?: number; projects?: number },
): Promise<void> {
  const [dbMb, searchDbMb, usageDbMb] = await Promise.all([
    fileSizeMb(join(userDataPath, 'state', 'threads.db')),
    fileSizeMb(join(userDataPath, 'state', 'search-3.db')),
    fileSizeMb(join(userDataPath, 'state', 'usage.db')),
  ])
  writePerfRecord('agent-host', 'scale', {
    ...(dbMb !== null ? { dbMb } : {}),
    ...(searchDbMb !== null ? { searchDbMb } : {}),
    ...(usageDbMb !== null ? { usageDbMb } : {}),
    ...(counts ?? {}),
  })
}

/** Summarizes active/archived sessions and unique projects without logging any path or title. */
export function computePerfScaleCounts(
  sessions: readonly { archivedAt: number | null; projectPath: string | null }[],
): { activeSessions: number; archivedSessions: number; projects: number } {
  let activeSessions = 0
  let archivedSessions = 0
  const projects = new Set<string>()
  for (const session of sessions) {
    if (session.archivedAt !== null) archivedSessions++
    else activeSessions++
    if (session.projectPath) projects.add(session.projectPath)
  }
  return { activeSessions, archivedSessions, projects: projects.size }
}

/**
 * Starts the `agent-host` Node event-loop/memory/GC perf monitor (idle-free when L1 is off) and the
 * hourly record of the processes the host started.
 */
export function startAgentHostPerf(options: {
  getUserDataPath: () => string | null
  getScale?: () => { activeSessions: number; archivedSessions: number; projects: number } | null
}): NodePerfMonitorHandle {
  monitorHandle?.stop()
  const emitScale = (): void => {
    const dir = options.getUserDataPath()
    if (!dir) return
    void emitHostScaleBaseline(dir, options.getScale?.() ?? undefined)
  }
  const monitor = startNodePerfMonitor({
    name: 'agent-host',
    extra: () => ({
      activeRpcs: rpcOpRing.activeCount,
      oldestRpcMs: rpcOpRing.oldestActiveMs(),
    }),
    onSamplingStart: emitScale,
  })
  const stopSpawnCounts = startSpawnCounts()
  monitorHandle = {
    sampleNow: () => monitor.sampleNow(),
    stop: () => {
      stopSpawnCounts()
      monitor.stop()
    },
  }
  return monitorHandle
}
