// Pure parser, aggregator, and root-cause classifier for local `perf-*.log` JSONL files.
// Shared between problem-report bundling (`perf-summary.json`) and offline CLI analysis.

export type SuspectBucket =
  | 'renderer_js'
  | 'style_layout_ax'
  | 'gpu_compositor'
  | 'agent_host_event_loop'
  | 'main_process_blocking'
  | 'sqlite_contention'
  | 'memory_gc_pressure'

export type Severity = 'high' | 'medium' | 'low'

export interface PerfAlert {
  code: string
  severity: Severity
  message: string
}

export interface PerfSuspect {
  bucket: SuspectBucket
  severity: Severity
  score: number
  evidence: string[]
}

export interface ProcessRollup {
  process: string
  samples: number
  avgCpuPct: number | null
  maxCpuPct: number | null
  startRssMb: number | null
  endRssMb: number | null
  maxRssMb: number | null
  deltaRssMb: number | null
  maxHeapUsedMb: number | null
  maxElLagMs: number | null
  maxEluPct: number | null
  totalGcMs: number
  gcCount: number
}

export interface HotKeyRollup {
  key: string
  count: number
  errs: number
  p95Ms: number
  maxMs: number
  totalMs: number
  maxQueueMs: number
  totalBytes: number
}

export interface LoafGroupRollup {
  view: string
  script: string
  count: number
  maxMs: number
  totalMs: number
  totalBlockMs: number
  totalLayoutMs: number
  /** Style and layout the scripts asked for while they ran. */
  totalForcedMs: number
}

/** What a window held at one time, and the agent host with it. */
export interface MemoryPoint {
  time: string
  window: number | null
  reason: string
  /** Minutes since the page loaded. */
  upMin: number
  heapMb: number | null
  processMb: number | null
  hostHeapMb: number | null
  nodes: number
  entries: number
  keptSessions: number
}

export interface PerfIncident {
  time: string
  kind: 'window_unresponsive' | 'host_silent'
  process: string
  durationMs?: number
  detail?: Record<string, unknown>
}

export interface SessionSwitchSummary {
  count: number
  p50Ms: number
  p95Ms: number
  maxMs: number
  avgRpcMs: number
  avgApplyMs: number
  avgPaintMs: number
  byCacheHit: Record<string, { count: number; avgMs: number; maxMs: number }>
}

export interface ViewSwitchGroup {
  fromView: string
  toView: string
  count: number
  avgMs: number
  maxMs: number
}

export interface WorkerSummary {
  count: number
  cacheHits: number
  queueMaxMs: number
  execP95Ms: number
  execMaxMs: number
  totalExecMs: number
}

export interface PerfSummary {
  version: 1
  recordCount: number
  range: {
    from: string | null
    to: string | null
    durationSec: number
  }
  env: Record<string, unknown>
  alerts: PerfAlert[]
  suspects: PerfSuspect[]
  processes: ProcessRollup[]
  renderer: {
    frames: {
      totalFrames: number
      over20: number
      over50: number
      over100: number
      maxFrameMs: number
      totalHitchMs: number
      hitchMsPerSec: number
    }
    loaf: {
      count: number
      maxMs: number
      totalBlockMs: number
      totalLayoutMs: number
      topGroups: LoafGroupRollup[]
    }
    interactions: {
      count: number
      maxMs: number
      top: {
        kind: string
        view: string
        ms: number
        inputDelay: number
        processMs: number
        presentMs: number
      }[]
    }
    dom: {
      peakNodes: number
      peakHeapUsedMb: number
      peakEntries: number
      peakSessions: number
      peakImages: number
      peakCanvases: number
    }
    spans: {
      sessionSwitch: SessionSwitchSummary
      viewSwitch: {
        count: number
        maxMs: number
        slowest: ViewSwitchGroup[]
      }
      patchApply: {
        batches: number
        patches: number
        totalApplyMs: number
        maxApplyMs: number
        maxBatch: number
        refetchCount: number
      }
      workers: Record<string, WorkerSummary>
    }
  }
  hotPaths: {
    rpc: HotKeyRollup[]
    ipc: HotKeyRollup[]
    db: HotKeyRollup[]
    git: {
      totalSpawns: number
      maxConcurrent: number
      totalMs: number
      maxMs: number
      topCommands: HotKeyRollup[]
    }
    pacer: {
      batches: number
      rawPatches: number
      coalescedPatches: number
      totalBytes: number
      maxBatchBytes: number
    }
  }
  /** When each step of the last start was over, in ms after the launch. */
  startup: Record<string, number>
  /** How long each measured step of the last start took, by process. */
  startupTook: Record<string, Record<string, number>>
  memory: MemoryPoint[]
  /** The processes the host started, by kind and by what they were started for. */
  started: { minutes: number; byKind: Record<string, Record<string, number>> }
  incidents: PerfIncident[]
}

/** A day of half-hourly points. */
const MAX_MEMORY_POINTS = 48

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/** The numbers of a record's field, by name. */
function numbers(value: unknown): Record<string, number> {
  const found: Record<string, number> = {}
  for (const [key, raw] of Object.entries(isObject(value) ? value : {})) {
    const count = num(raw)
    if (count !== null) found[key] = Math.round(count)
  }
  return found
}

function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))
  return sorted[index]!
}

interface ProcAcc {
  samples: number
  cpuSum: number
  cpuSamples: number
  maxCpu: number | null
  startRss: number | null
  endRss: number | null
  maxRss: number | null
  maxHeap: number | null
  maxElLag: number | null
  maxElu: number | null
  totalGcMs: number
  gcCount: number
}

interface KeyAcc {
  count: number
  errs: number
  maxP95: number
  maxMs: number
  totalMs: number
  maxQueueMs: number
  totalBytes: number
}

function mergeKey(
  map: Map<string, KeyAcc>,
  key: string,
  delta: {
    n: number
    err?: number
    p95?: number
    max: number
    totalMs: number
    maxQ?: number
    bytes?: number
  },
): void {
  let acc = map.get(key)
  if (!acc) {
    acc = { count: 0, errs: 0, maxP95: 0, maxMs: 0, totalMs: 0, maxQueueMs: 0, totalBytes: 0 }
    map.set(key, acc)
  }
  acc.count += delta.n
  acc.errs += delta.err ?? 0
  acc.totalMs += delta.totalMs
  if (delta.max > acc.maxMs) acc.maxMs = delta.max
  if ((delta.p95 ?? delta.max) > acc.maxP95) acc.maxP95 = delta.p95 ?? delta.max
  if ((delta.maxQ ?? 0) > acc.maxQueueMs) acc.maxQueueMs = delta.maxQ ?? 0
  acc.totalBytes += delta.bytes ?? 0
}

function topKeys(map: Map<string, KeyAcc>, limit = 10): HotKeyRollup[] {
  return [...map.entries()]
    .sort((a, b) => b[1].totalMs - a[1].totalMs || b[1].maxMs - a[1].maxMs)
    .slice(0, limit)
    .map(([key, acc]) => ({
      key,
      count: acc.count,
      errs: acc.errs,
      p95Ms: Math.round(acc.maxP95),
      maxMs: Math.round(acc.maxMs),
      totalMs: Math.round(acc.totalMs),
      maxQueueMs: Math.round(acc.maxQueueMs),
      totalBytes: Math.round(acc.totalBytes),
    }))
}

function mergeWindowItems(map: Map<string, KeyAcc>, items: unknown): void {
  if (!Array.isArray(items)) return
  for (const raw of items) {
    if (!isObject(raw)) continue
    const key = str(raw['k'])
    const n = num(raw['n'])
    const max = num(raw['max'])
    const totalMs = num(raw['totalMs'])
    if (!key || n === null || max === null || totalMs === null) continue
    mergeKey(map, key, {
      n,
      err: num(raw['err']) ?? 0,
      p95: num(raw['p95']) ?? max,
      max,
      totalMs,
      maxQ: num(raw['maxQ']) ?? 0,
      bytes: num(raw['bytes']) ?? 0,
    })
  }
}

function touchProc(map: Map<string, ProcAcc>, name: string): ProcAcc {
  let acc = map.get(name)
  if (!acc) {
    acc = {
      samples: 0,
      cpuSum: 0,
      cpuSamples: 0,
      maxCpu: null,
      startRss: null,
      endRss: null,
      maxRss: null,
      maxHeap: null,
      maxElLag: null,
      maxElu: null,
      totalGcMs: 0,
      gcCount: 0,
    }
    map.set(name, acc)
  }
  return acc
}

function updateRss(acc: ProcAcc, rss: number | null): void {
  if (rss === null) return
  if (acc.startRss === null) acc.startRss = rss
  acc.endRss = rss
  if (acc.maxRss === null || rss > acc.maxRss) acc.maxRss = rss
}

function updateCpu(acc: ProcAcc, cpu: number | null): void {
  if (cpu === null) return
  acc.cpuSum += cpu
  acc.cpuSamples++
  if (acc.maxCpu === null || cpu > acc.maxCpu) acc.maxCpu = cpu
}

function severityFor(score: number): Severity {
  if (score >= 70) return 'high'
  if (score >= 35) return 'medium'
  return 'low'
}

/**
 * Parses JSONL lines from `perf-*.log` files and builds an actionable summary with ranked
 * root-cause suspects. Returns null when no performance records were found.
 */
export function summarizePerfLogs(
  lines: Iterable<string>,
  options?: { from?: number; to?: number },
): PerfSummary | null {
  let recordCount = 0
  let firstTime = Infinity
  let lastTime = -Infinity
  const env: Record<string, unknown> = {}
  const procs = new Map<string, ProcAcc>()
  const rpcMap = new Map<string, KeyAcc>()
  const ipcMap = new Map<string, KeyAcc>()
  const dbMap = new Map<string, KeyAcc>()
  const gitMap = new Map<string, KeyAcc>()
  let startup: Record<string, number> = {}
  const startupTook: PerfSummary['startupTook'] = {}
  const memory: MemoryPoint[] = []
  const started: PerfSummary['started'] = { minutes: 0, byKind: {} }
  const incidents: PerfIncident[] = []

  let totalFrames = 0
  let frameWinMs = 0
  let over20 = 0
  let over50 = 0
  let over100 = 0
  let maxFrameMs = 0
  let totalHitchMs = 0

  let loafCount = 0
  let loafMaxMs = 0
  let loafTotalBlockMs = 0
  let loafTotalLayoutMs = 0
  const loafGroups = new Map<string, LoafGroupRollup>()

  let interactionCount = 0
  let interactionMaxMs = 0
  const topInteractions: PerfSummary['renderer']['interactions']['top'] = []

  let peakNodes = 0
  let peakHeapUsedMb = 0
  let peakEntries = 0
  let peakSessions = 0
  let peakImages = 0
  let peakCanvases = 0

  let gitTotalSpawns = 0
  let gitMaxConc = 0
  let gitTotalMs = 0
  let gitMaxMs = 0

  let pacerBatches = 0
  let pacerRaw = 0
  let pacerCoalesced = 0
  let pacerBytes = 0
  let pacerMaxBatchBytes = 0

  const sessionSwitchTotals: number[] = []
  let sessionSwitchRpcSum = 0
  let sessionSwitchApplySum = 0
  let sessionSwitchPaintSum = 0
  let sessionSwitchMaxRpc = 0
  let sessionSwitchMaxPaint = 0
  const sessionSwitchByCache = new Map<string, { count: number; totalMs: number; maxMs: number }>()

  let viewSwitchCount = 0
  let viewSwitchMaxMs = 0
  const viewSwitchGroups = new Map<
    string,
    { fromView: string; toView: string; count: number; totalMs: number; maxMs: number }
  >()

  let patchBatches = 0
  let patchCount = 0
  let patchTotalApplyMs = 0
  let patchMaxApplyMs = 0
  let patchMaxBatch = 0
  let patchRefetches = 0

  const workerMap = new Map<string, WorkerSummary>()

  for (const rawLine of lines) {
    if (!rawLine || rawLine[0] !== '{') continue
    let rec: unknown
    try {
      rec = JSON.parse(rawLine)
    } catch {
      continue
    }
    if (!isObject(rec)) continue
    const cat = str(rec['cat'])
    const procName = str(rec['process']) ?? 'unknown'
    if (!cat) continue

    const timeStr = str(rec['time'])
    const ts = timeStr ? Date.parse(timeStr) : NaN
    if (Number.isFinite(ts)) {
      if (options?.from !== undefined && ts < options.from) continue
      if (options?.to !== undefined && ts > options.to) continue
      if (ts < firstTime) firstTime = ts
      if (ts > lastTime) lastTime = ts
    }

    recordCount++

    switch (cat) {
      case 'env':
      case 'scale': {
        for (const [k, v] of Object.entries(rec)) {
          if (k === 'time' || k === 'mono' || k === 'process' || k === 'cat' || k === 'op') continue
          env[k] = v
        }
        break
      }
      case 'startup': {
        // The last one counts: a second record of the same start has all of the first.
        if (isObject(rec['stages'])) startup = numbers(rec['stages'])
        if (isObject(rec['took'])) startupTook[procName] = numbers(rec['took'])
        break
      }
      case 'memory': {
        const point: MemoryPoint = {
          time: timeStr ?? '',
          window: num(rec['window']),
          reason: str(rec['reason']) ?? 'unknown',
          upMin: num(rec['upMin']) ?? 0,
          heapMb: num(rec['heapMb']),
          processMb: num(rec['processMb']),
          hostHeapMb: num(rec['hostHeapMb']),
          nodes: num(rec['nodes']) ?? 0,
          entries: num(rec['entries']) ?? 0,
          keptSessions: num(rec['keptSessions']) ?? 0,
        }
        memory.push(point)
        if (memory.length > MAX_MEMORY_POINTS) memory.shift()
        peakNodes = Math.max(peakNodes, point.nodes)
        peakHeapUsedMb = Math.max(peakHeapUsedMb, point.heapMb ?? 0)
        peakEntries = Math.max(peakEntries, point.entries)
        peakSessions = Math.max(peakSessions, num(rec['sessions']) ?? 0)
        break
      }
      case 'spawns': {
        started.minutes += num(rec['minutes']) ?? 0
        for (const [kind, causes] of Object.entries(rec)) {
          if (!isObject(causes)) continue
          const total = (started.byKind[kind] ??= {})
          for (const [cause, count] of Object.entries(numbers(causes))) {
            total[cause] = (total[cause] ?? 0) + count
          }
        }
        break
      }
      case 'proc': {
        const acc = touchProc(procs, procName)
        acc.samples++
        updateRss(acc, num(rec['rssMb']))
        const heap = num(rec['heapUsedMb'])
        if (heap !== null && (acc.maxHeap === null || heap > acc.maxHeap)) acc.maxHeap = heap
        const lag = num(rec['elLagMax'])
        if (lag !== null && (acc.maxElLag === null || lag > acc.maxElLag)) acc.maxElLag = lag
        const elu = num(rec['eluPct'])
        if (elu !== null && (acc.maxElu === null || elu > acc.maxElu)) acc.maxElu = elu
        acc.totalGcMs += num(rec['gcMs']) ?? 0
        acc.gcCount += num(rec['gcCount']) ?? 0

        // Main process attaches Electron's multi-process CPU/memory breakdown (`appMetrics`).
        const appMetrics = rec['appMetrics']
        if (Array.isArray(appMetrics)) {
          for (const entry of appMetrics) {
            if (!isObject(entry)) continue
            const role = str(entry['role'])
            if (!role) continue
            const target = touchProc(procs, `electron:${role}`)
            target.samples++
            updateCpu(target, num(entry['cpuPct']))
            updateRss(target, num(entry['memMb']))
          }
        }
        break
      }
      case 'frame': {
        totalFrames += num(rec['frames']) ?? 0
        frameWinMs += num(rec['winMs']) ?? 0
        over20 += num(rec['over20']) ?? 0
        over50 += num(rec['over50']) ?? 0
        over100 += num(rec['over100']) ?? 0
        const max = num(rec['max']) ?? 0
        if (max > maxFrameMs) maxFrameMs = max
        totalHitchMs += num(rec['hitchMs']) ?? 0
        break
      }
      case 'loaf': {
        const ms = num(rec['ms']) ?? 0
        const blockMs = num(rec['blockMs']) ?? Math.max(0, ms - 50)
        const layoutMs = num(rec['layoutMs']) ?? 0
        const forcedMs = num(rec['forcedMs']) ?? 0
        const view = str(rec['view']) ?? 'unknown'
        const script = str(rec['script']) ?? 'unknown'
        loafCount++
        if (ms > loafMaxMs) loafMaxMs = ms
        loafTotalBlockMs += blockMs
        loafTotalLayoutMs += layoutMs
        const gKey = `${view}\0${script}`
        let group = loafGroups.get(gKey)
        if (!group) {
          group = {
            view,
            script,
            count: 0,
            maxMs: 0,
            totalMs: 0,
            totalBlockMs: 0,
            totalLayoutMs: 0,
            totalForcedMs: 0,
          }
          loafGroups.set(gKey, group)
        }
        group.count++
        if (ms > group.maxMs) group.maxMs = ms
        group.totalMs += ms
        group.totalBlockMs += blockMs
        group.totalLayoutMs += layoutMs
        group.totalForcedMs += forcedMs
        break
      }
      case 'interaction': {
        const ms = num(rec['ms']) ?? 0
        interactionCount++
        if (ms > interactionMaxMs) interactionMaxMs = ms
        topInteractions.push({
          kind: str(rec['kind']) ?? 'event',
          view: str(rec['view']) ?? 'unknown',
          ms: Math.round(ms),
          inputDelay: Math.round(num(rec['inputDelay']) ?? 0),
          processMs: Math.round(num(rec['processMs']) ?? 0),
          presentMs: Math.round(num(rec['presentMs']) ?? 0),
        })
        if (topInteractions.length > 40) {
          topInteractions.sort((a, b) => b.ms - a.ms)
          topInteractions.length = 10
        }
        break
      }
      case 'dom': {
        const nodes = num(rec['nodes']) ?? 0
        const heap = num(rec['heapUsedMb']) ?? 0
        const entries = num(rec['entries']) ?? 0
        const sessions = num(rec['sessions']) ?? 0
        const images = num(rec['images']) ?? 0
        const canvases = num(rec['canvases']) ?? 0
        if (nodes > peakNodes) peakNodes = nodes
        if (heap > peakHeapUsedMb) peakHeapUsedMb = heap
        if (entries > peakEntries) peakEntries = entries
        if (sessions > peakSessions) peakSessions = sessions
        if (images > peakImages) peakImages = images
        if (canvases > peakCanvases) peakCanvases = canvases
        break
      }
      case 'span': {
        const name = str(rec['name'])
        const totalMs = num(rec['totalMs']) ?? 0
        if (name === 'session.switch') {
          sessionSwitchTotals.push(totalMs)
          const rpcMs = num(rec['rpcMs']) ?? 0
          const applyMs = num(rec['applyMs']) ?? 0
          const paintMs = num(rec['paintMs']) ?? 0
          sessionSwitchRpcSum += rpcMs
          sessionSwitchApplySum += applyMs
          sessionSwitchPaintSum += paintMs
          if (rpcMs > sessionSwitchMaxRpc) sessionSwitchMaxRpc = rpcMs
          if (paintMs > sessionSwitchMaxPaint) sessionSwitchMaxPaint = paintMs
          const hit = str(rec['cacheHit']) ?? 'unknown'
          const cur = sessionSwitchByCache.get(hit) ?? { count: 0, totalMs: 0, maxMs: 0 }
          cur.count++
          cur.totalMs += totalMs
          if (totalMs > cur.maxMs) cur.maxMs = totalMs
          sessionSwitchByCache.set(hit, cur)
        } else if (name === 'view.switch') {
          viewSwitchCount++
          if (totalMs > viewSwitchMaxMs) viewSwitchMaxMs = totalMs
          const fromView = str(rec['fromView']) ?? 'unknown'
          const toView = str(rec['view']) ?? 'unknown'
          const gKey = `${fromView}->${toView}`
          const cur = viewSwitchGroups.get(gKey) ?? {
            fromView,
            toView,
            count: 0,
            totalMs: 0,
            maxMs: 0,
          }
          cur.count++
          cur.totalMs += totalMs
          if (totalMs > cur.maxMs) cur.maxMs = totalMs
          viewSwitchGroups.set(gKey, cur)
        }
        break
      }
      case 'patch': {
        patchBatches += num(rec['batches']) ?? 0
        patchCount += num(rec['patches']) ?? 0
        patchTotalApplyMs += num(rec['totalApplyMs']) ?? 0
        const maxApply = num(rec['maxApplyMs']) ?? 0
        if (maxApply > patchMaxApplyMs) patchMaxApplyMs = maxApply
        const maxBatch = num(rec['maxBatch']) ?? 0
        if (maxBatch > patchMaxBatch) patchMaxBatch = maxBatch
        patchRefetches += num(rec['refetchCount']) ?? 0
        break
      }
      case 'worker': {
        const kind = str(rec['kind']) ?? 'worker'
        const acc = workerMap.get(kind) ?? {
          count: 0,
          cacheHits: 0,
          queueMaxMs: 0,
          execP95Ms: 0,
          execMaxMs: 0,
          totalExecMs: 0,
        }
        acc.count += num(rec['count']) ?? 0
        acc.cacheHits += num(rec['cacheHits']) ?? 0
        const qMax = num(rec['queueMaxMs']) ?? 0
        if (qMax > acc.queueMaxMs) acc.queueMaxMs = Math.round(qMax)
        const p95 = num(rec['execP95Ms']) ?? 0
        if (p95 > acc.execP95Ms) acc.execP95Ms = Math.round(p95)
        const max = num(rec['execMaxMs']) ?? 0
        if (max > acc.execMaxMs) acc.execMaxMs = Math.round(max)
        acc.totalExecMs += Math.round(num(rec['totalExecMs']) ?? 0)
        workerMap.set(kind, acc)
        break
      }
      case 'rpc.slow': {
        const method = str(rec['method']) ?? 'unknown'
        const ms = num(rec['ms']) ?? 0
        mergeKey(rpcMap, method, {
          n: 1,
          err: rec['error'] ? 1 : 0,
          max: ms,
          totalMs: ms,
          maxQ: num(rec['queueMs']) ?? 0,
          bytes: num(rec['bytes']) ?? 0,
        })
        break
      }
      case 'rpc.win':
        mergeWindowItems(rpcMap, rec['top'])
        break
      case 'ipc.slow': {
        const channel = str(rec['channel']) ?? 'unknown'
        const ms = num(rec['ms']) ?? 0
        mergeKey(ipcMap, channel, { n: 1, err: rec['ok'] === false ? 1 : 0, max: ms, totalMs: ms })
        break
      }
      case 'ipc.win':
        mergeWindowItems(ipcMap, rec['top'])
        break
      case 'db.slow': {
        const key = `${str(rec['db']) ?? 'db'}:${str(rec['op']) ?? 'op'}`
        const ms = num(rec['ms']) ?? 0
        mergeKey(dbMap, key, {
          n: 1,
          err: rec['ok'] === false ? 1 : 0,
          max: ms,
          totalMs: ms,
          maxQ: num(rec['queueMs']) ?? 0,
        })
        break
      }
      case 'db.win':
        mergeWindowItems(dbMap, rec['top'])
        break
      case 'git.slow': {
        const cmd = str(rec['cmd']) ?? 'git'
        const ms = num(rec['ms']) ?? 0
        gitTotalSpawns++
        gitTotalMs += ms
        if (ms > gitMaxMs) gitMaxMs = ms
        mergeKey(gitMap, cmd, {
          n: 1,
          err: rec['failure'] ? 1 : 0,
          max: ms,
          totalMs: ms,
          maxQ: num(rec['queueMs']) ?? 0,
        })
        break
      }
      case 'git.win': {
        gitTotalSpawns += num(rec['total']) ?? 0
        const conc = num(rec['maxConc']) ?? 0
        if (conc > gitMaxConc) gitMaxConc = conc
        if (Array.isArray(rec['top'])) {
          for (const item of rec['top']) {
            if (!isObject(item)) continue
            gitTotalMs += num(item['totalMs']) ?? 0
            const max = num(item['max']) ?? 0
            if (max > gitMaxMs) gitMaxMs = max
          }
        }
        mergeWindowItems(gitMap, rec['top'])
        break
      }
      case 'pacer.win': {
        pacerBatches += num(rec['batches']) ?? 0
        pacerRaw += num(rec['rawPatches']) ?? 0
        pacerCoalesced += num(rec['coalescedPatches']) ?? 0
        pacerBytes += num(rec['bytes']) ?? 0
        const maxB = num(rec['maxBatchBytes']) ?? 0
        if (maxB > pacerMaxBatchBytes) pacerMaxBatchBytes = maxB
        break
      }
      case 'unresponsive': {
        incidents.push({
          time: timeStr ?? new Date().toISOString(),
          kind: 'window_unresponsive',
          process: procName,
          durationMs: Math.round(num(rec['durationMs']) ?? 0),
          ...(num(rec['window']) !== null ? { detail: { window: num(rec['window']) } } : {}),
        })
        break
      }
      case 'host.silent': {
        incidents.push({
          time: timeStr ?? new Date().toISOString(),
          kind: 'host_silent',
          process: procName,
          ...(isObject(rec['snapshot']) ? { detail: rec['snapshot'] } : {}),
        })
        break
      }
    }
  }

  if (recordCount === 0) return null

  const processes: ProcessRollup[] = [...procs.entries()]
    .sort((a, b) => (b[1].maxRss ?? 0) - (a[1].maxRss ?? 0))
    .map(([name, acc]) => ({
      process: name,
      samples: acc.samples,
      avgCpuPct: acc.cpuSamples > 0 ? round1(acc.cpuSum / acc.cpuSamples) : null,
      maxCpuPct: acc.maxCpu !== null ? round1(acc.maxCpu) : null,
      startRssMb: acc.startRss !== null ? round1(acc.startRss) : null,
      endRssMb: acc.endRss !== null ? round1(acc.endRss) : null,
      maxRssMb: acc.maxRss !== null ? round1(acc.maxRss) : null,
      deltaRssMb:
        acc.startRss !== null && acc.endRss !== null ? round1(acc.endRss - acc.startRss) : null,
      maxHeapUsedMb: acc.maxHeap !== null ? round1(acc.maxHeap) : null,
      maxElLagMs: acc.maxElLag !== null ? round1(acc.maxElLag) : null,
      maxEluPct: acc.maxElu !== null ? round1(acc.maxElu) : null,
      totalGcMs: round1(acc.totalGcMs),
      gcCount: acc.gcCount,
    }))

  const rpcTop = topKeys(rpcMap)
  const ipcTop = topKeys(ipcMap)
  const dbTop = topKeys(dbMap)
  const gitTop = topKeys(gitMap)
  const loafTop = [...loafGroups.values()]
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, 10)
    .map((g) => ({
      ...g,
      maxMs: Math.round(g.maxMs),
      totalMs: Math.round(g.totalMs),
      totalBlockMs: Math.round(g.totalBlockMs),
      totalLayoutMs: Math.round(g.totalLayoutMs),
      totalForcedMs: Math.round(g.totalForcedMs),
    }))
  topInteractions.sort((a, b) => b.ms - a.ms)
  topInteractions.length = Math.min(topInteractions.length, 10)

  const hitchMsPerSec = frameWinMs > 0 ? round1((totalHitchMs * 1000) / frameWinMs) : 0
  const durationSec =
    Number.isFinite(firstTime) && Number.isFinite(lastTime) && lastTime >= firstTime
      ? Math.round((lastTime - firstTime) / 1000)
      : 0

  const alerts: PerfAlert[] = []
  const suspects: PerfSuspect[] = []

  const addSuspect = (bucket: SuspectBucket, score: number, evidence: string[]): void => {
    if (score <= 0 || evidence.length === 0) return
    suspects.push({ bucket, severity: severityFor(score), score: Math.min(100, score), evidence })
  }

  // Environment alerts
  if (env['axEnabled'] === true) {
    alerts.push({
      code: 'accessibility_enabled',
      severity: 'high',
      message: 'OS accessibility support is active, which adds DOM/AX tree work during streaming.',
    })
  }
  const gpuStatus = isObject(env['gpuStatus']) ? env['gpuStatus'] : null
  if (
    gpuStatus &&
    (gpuStatus['2d_canvas'] === 'unavailable_software' ||
      gpuStatus['gpu_compositing'] === 'disabled_software')
  ) {
    alerts.push({
      code: 'software_rendering',
      severity: 'high',
      message: 'Chromium is running with software compositing or 2D canvas.',
    })
  }
  if (peakNodes >= 10_000) {
    alerts.push({
      code: 'high_dom_nodes',
      severity: 'medium',
      message: `Renderer DOM peaked at ${peakNodes} nodes.`,
    })
  }

  // 1. Renderer JS/React blocking
  {
    let score = 0
    const ev: string[] = []
    if (loafCount > 0 && loafMaxMs >= 200) {
      score += Math.min(50, Math.round(loafMaxMs / 10))
      ev.push(`${loafCount} long frame(s), max ${Math.round(loafMaxMs)} ms`)
    }
    if (hitchMsPerSec >= 50) {
      score += Math.min(40, Math.round(hitchMsPerSec / 3))
      ev.push(`frame hitches ${hitchMsPerSec} ms/s (${over50} frames > 50 ms)`)
    }
    if (interactionMaxMs >= 150) {
      score += 20
      ev.push(`slowest interaction ${Math.round(interactionMaxMs)} ms`)
    }
    if (loafTop[0]) {
      ev.push(`top LoAF group: ${loafTop[0].view} / ${loafTop[0].script} (${loafTop[0].count}x)`)
    }
    const tabProc = processes.find((p) => p.process === 'electron:Tab')
    if (tabProc?.maxCpuPct && tabProc.maxCpuPct >= 75) {
      score += 20
      ev.push(`renderer CPU peaked at ${tabProc.maxCpuPct}%`)
    }
    if (sessionSwitchMaxPaint >= 250) {
      score += 25
      ev.push(`session switch paint peaked at ${Math.round(sessionSwitchMaxPaint)} ms`)
    }
    if (viewSwitchMaxMs >= 300) {
      score += 15
      ev.push(`view switch peaked at ${Math.round(viewSwitchMaxMs)} ms`)
    }
    if (patchMaxApplyMs >= 32) {
      score += 20
      ev.push(`streaming patch apply peaked at ${Math.round(patchMaxApplyMs)} ms/frame`)
    }
    for (const [kind, stat] of workerMap) {
      if (stat.execMaxMs >= 250 || stat.queueMaxMs >= 200) {
        score += 15
        ev.push(`${kind} worker peaked at exec=${stat.execMaxMs} ms, queue=${stat.queueMaxMs} ms`)
      }
    }
    addSuspect('renderer_js', score, ev)
  }

  // 2. Style / layout / accessibility
  {
    let score = 0
    const ev: string[] = []
    const layoutShare =
      loafTotalBlockMs > 0 ? loafTotalLayoutMs / Math.max(loafTotalBlockMs, loafTotalLayoutMs) : 0
    if (env['axEnabled'] === true && (loafCount > 0 || hitchMsPerSec >= 30)) {
      score += 45
      ev.push('accessibility tree enabled while renderer experienced hitches/long frames')
    }
    if (loafTotalLayoutMs >= 250 && layoutShare >= 0.35) {
      score += 40
      ev.push(
        `style & layout accounted for ${Math.round(loafTotalLayoutMs)} ms (${Math.round(layoutShare * 100)}% of blocking time)`,
      )
    }
    if (peakNodes >= 10_000) {
      score += 20
      ev.push(`DOM node count peaked at ${peakNodes}`)
    }
    addSuspect('style_layout_ax', score, ev)
  }

  // 3. GPU / compositor
  {
    let score = 0
    const ev: string[] = []
    const gpuProc = processes.find((p) => p.process === 'electron:GPU')
    if (gpuProc?.maxCpuPct && gpuProc.maxCpuPct >= 50) {
      score += 45
      ev.push(`GPU process CPU peaked at ${gpuProc.maxCpuPct}% (avg ${gpuProc.avgCpuPct}%)`)
    }
    if (gpuProc?.maxRssMb && gpuProc.maxRssMb >= 400) {
      score += 35
      ev.push(`GPU process memory peaked at ${gpuProc.maxRssMb} MB`)
    }
    if (alerts.some((a) => a.code === 'software_rendering')) {
      score += 40
      ev.push('software rendering active')
    }
    addSuspect('gpu_compositor', score, ev)
  }

  // 4. Agent-host event loop
  {
    let score = 0
    const ev: string[] = []
    const hostProc = processes.find((p) => p.process === 'agent-host')
    if (hostProc?.maxElLagMs && hostProc.maxElLagMs >= 150) {
      score += Math.min(55, Math.round(hostProc.maxElLagMs / 8))
      ev.push(`agent-host event loop max lag ${hostProc.maxElLagMs} ms`)
    }
    if (hostProc?.maxEluPct && hostProc.maxEluPct >= 75) {
      score += 30
      ev.push(`agent-host ELU peaked at ${hostProc.maxEluPct}%`)
    }
    const silentIncidents = incidents.filter((i) => i.kind === 'host_silent')
    if (silentIncidents.length > 0) {
      score += 60
      ev.push(`${silentIncidents.length} host-silent incident(s)`)
    }
    if (rpcTop[0] && rpcTop[0].maxMs >= 500) {
      score += 20
      ev.push(`slowest RPC ${rpcTop[0].key} (${rpcTop[0].maxMs} ms max, ${rpcTop[0].count} calls)`)
    }
    if (sessionSwitchMaxRpc >= 300) {
      score += 20
      ev.push(`session switch waited up to ${Math.round(sessionSwitchMaxRpc)} ms for host snapshot`)
    }
    if (gitTotalSpawns >= 30 || gitMaxMs >= 1_500) {
      score += 20
      ev.push(`${gitTotalSpawns} git spawn(s), max ${Math.round(gitMaxMs)} ms`)
    }
    addSuspect('agent_host_event_loop', score, ev)
  }

  // 5. Main process blocking
  {
    let score = 0
    const ev: string[] = []
    const mainProc = processes.find((p) => p.process === 'main')
    if (mainProc?.maxElLagMs && mainProc.maxElLagMs >= 150) {
      score += Math.min(55, Math.round(mainProc.maxElLagMs / 8))
      ev.push(`main event loop max lag ${mainProc.maxElLagMs} ms`)
    }
    if (ipcTop[0] && ipcTop[0].maxMs >= 300) {
      score += 30
      ev.push(`slowest IPC ${ipcTop[0].key} (${ipcTop[0].maxMs} ms max)`)
    }
    const unresponsive = incidents.filter((i) => i.kind === 'window_unresponsive')
    if (unresponsive.length > 0) {
      score += 50
      ev.push(`${unresponsive.length} window unresponsive incident(s)`)
    }
    addSuspect('main_process_blocking', score, ev)
  }

  // 6. SQLite contention
  {
    let score = 0
    const ev: string[] = []
    if (dbTop[0] && (dbTop[0].maxMs >= 150 || dbTop[0].maxQueueMs >= 100)) {
      score += Math.min(60, Math.round(dbTop[0].maxMs / 8))
      ev.push(
        `slowest DB op ${dbTop[0].key} (${dbTop[0].maxMs} ms max, ${dbTop[0].maxQueueMs} ms queue wait)`,
      )
    }
    addSuspect('sqlite_contention', score, ev)
  }

  // 7. Memory / GC pressure
  {
    let score = 0
    const ev: string[] = []
    for (const p of processes) {
      if (p.deltaRssMb !== null && p.deltaRssMb >= 150) {
        score += 35
        ev.push(`${p.process} RSS grew +${p.deltaRssMb} MB (${p.startRssMb} -> ${p.endRssMb} MB)`)
      }
      if (p.totalGcMs >= 500) {
        score += 25
        ev.push(`${p.process} spent ${p.totalGcMs} ms in ${p.gcCount} GC pauses`)
      }
    }
    if (peakHeapUsedMb >= 400) {
      score += 30
      ev.push(`renderer JS heap peaked at ${peakHeapUsedMb} MB`)
    }
    addSuspect('memory_gc_pressure', score, ev)
  }

  suspects.sort((a, b) => b.score - a.score)

  const sessionSwitchCount = sessionSwitchTotals.length
  const sessionSwitchByCacheHit: SessionSwitchSummary['byCacheHit'] = {}
  for (const [hit, acc] of sessionSwitchByCache) {
    sessionSwitchByCacheHit[hit] = {
      count: acc.count,
      avgMs: Math.round(acc.totalMs / acc.count),
      maxMs: Math.round(acc.maxMs),
    }
  }
  const sessionSwitchSummary: SessionSwitchSummary = {
    count: sessionSwitchCount,
    p50Ms: Math.round(percentile(sessionSwitchTotals, 0.5)),
    p95Ms: Math.round(percentile(sessionSwitchTotals, 0.95)),
    maxMs: sessionSwitchCount > 0 ? Math.round(Math.max(...sessionSwitchTotals)) : 0,
    avgRpcMs: sessionSwitchCount > 0 ? Math.round(sessionSwitchRpcSum / sessionSwitchCount) : 0,
    avgApplyMs: sessionSwitchCount > 0 ? Math.round(sessionSwitchApplySum / sessionSwitchCount) : 0,
    avgPaintMs: sessionSwitchCount > 0 ? Math.round(sessionSwitchPaintSum / sessionSwitchCount) : 0,
    byCacheHit: sessionSwitchByCacheHit,
  }
  const slowestViewSwitches: ViewSwitchGroup[] = [...viewSwitchGroups.values()]
    .sort((a, b) => b.maxMs - a.maxMs || b.totalMs - a.totalMs)
    .slice(0, 5)
    .map((g) => ({
      fromView: g.fromView,
      toView: g.toView,
      count: g.count,
      avgMs: Math.round(g.totalMs / g.count),
      maxMs: Math.round(g.maxMs),
    }))
  const workersObj: Record<string, WorkerSummary> = Object.fromEntries(workerMap)

  return {
    version: 1,
    recordCount,
    range: {
      from: Number.isFinite(firstTime) ? new Date(firstTime).toISOString() : null,
      to: Number.isFinite(lastTime) ? new Date(lastTime).toISOString() : null,
      durationSec,
    },
    env,
    alerts,
    suspects,
    processes,
    renderer: {
      frames: {
        totalFrames,
        over20,
        over50,
        over100,
        maxFrameMs: Math.round(maxFrameMs),
        totalHitchMs: Math.round(totalHitchMs),
        hitchMsPerSec,
      },
      loaf: {
        count: loafCount,
        maxMs: Math.round(loafMaxMs),
        totalBlockMs: Math.round(loafTotalBlockMs),
        totalLayoutMs: Math.round(loafTotalLayoutMs),
        topGroups: loafTop,
      },
      interactions: {
        count: interactionCount,
        maxMs: Math.round(interactionMaxMs),
        top: topInteractions,
      },
      dom: {
        peakNodes,
        peakHeapUsedMb,
        peakEntries,
        peakSessions,
        peakImages,
        peakCanvases,
      },
      spans: {
        sessionSwitch: sessionSwitchSummary,
        viewSwitch: {
          count: viewSwitchCount,
          maxMs: Math.round(viewSwitchMaxMs),
          slowest: slowestViewSwitches,
        },
        patchApply: {
          batches: patchBatches,
          patches: patchCount,
          totalApplyMs: Math.round(patchTotalApplyMs),
          maxApplyMs: Math.round(patchMaxApplyMs),
          maxBatch: patchMaxBatch,
          refetchCount: patchRefetches,
        },
        workers: workersObj,
      },
    },
    hotPaths: {
      rpc: rpcTop,
      ipc: ipcTop,
      db: dbTop,
      git: {
        totalSpawns: gitTotalSpawns,
        maxConcurrent: gitMaxConc,
        totalMs: Math.round(gitTotalMs),
        maxMs: Math.round(gitMaxMs),
        topCommands: gitTop,
      },
      pacer: {
        batches: pacerBatches,
        rawPatches: pacerRaw,
        coalescedPatches: pacerCoalesced,
        totalBytes: pacerBytes,
        maxBatchBytes: pacerMaxBatchBytes,
      },
    },
    startup,
    startupTook,
    memory,
    started,
    incidents,
  }
}

/** Formats a `PerfSummary` into a compact plain-text diagnostic report for CLI inspection. */
export function formatPerfSummaryText(summary: PerfSummary): string {
  const lines: string[] = []
  lines.push(
    `Kettu Performance Summary (${summary.recordCount} records, ${summary.range.durationSec}s)`,
  )
  if (summary.range.from && summary.range.to) {
    lines.push(`Window: ${summary.range.from} .. ${summary.range.to}`)
  }

  if (Object.keys(summary.env).length > 0) {
    const e = summary.env
    const parts = [
      e['platform'] ? `${String(e['platform'])} ${String(e['arch'] ?? '')}`.trim() : null,
      e['cpuCores'] ? `${String(e['cpuCores'])} cores` : null,
      e['totalMemGb'] ? `${String(e['totalMemGb'])} GB RAM` : null,
      e['axEnabled'] !== undefined ? `AX=${String(e['axEnabled'])}` : null,
      e['activeSessions'] !== undefined
        ? `sessions=${String(e['activeSessions'])} active / ${String(e['archivedSessions'] ?? 0)} archived`
        : null,
      e['dbMb'] !== undefined ? `threads.db=${String(e['dbMb'])} MB` : null,
    ].filter(Boolean)
    if (parts.length > 0) lines.push(`Env: ${parts.join(' | ')}`)
  }

  if (summary.alerts.length > 0) {
    lines.push('', 'Alerts:')
    for (const alert of summary.alerts) {
      lines.push(`  [${alert.severity.toUpperCase()}] ${alert.code}: ${alert.message}`)
    }
  }

  lines.push('', 'Suspected Root Causes:')
  if (summary.suspects.length === 0) {
    lines.push('  None above threshold.')
  } else {
    for (const s of summary.suspects) {
      lines.push(`  [${s.severity.toUpperCase()} score=${s.score}] ${s.bucket}`)
      for (const item of s.evidence) lines.push(`    - ${item}`)
    }
  }

  if (summary.processes.length > 0) {
    lines.push('', 'Processes:')
    for (const p of summary.processes) {
      const cpu = p.maxCpuPct !== null ? `cpu avg=${p.avgCpuPct}% max=${p.maxCpuPct}%` : null
      const rss =
        p.maxRssMb !== null
          ? `rss max=${p.maxRssMb}MB${p.deltaRssMb !== null ? ` (delta ${p.deltaRssMb >= 0 ? '+' : ''}${p.deltaRssMb}MB)` : ''}`
          : null
      const lag = p.maxElLagMs !== null ? `elLagMax=${p.maxElLagMs}ms` : null
      const elu = p.maxEluPct !== null ? `eluMax=${p.maxEluPct}%` : null
      const gc = p.gcCount > 0 ? `gc=${p.totalGcMs}ms/${p.gcCount}` : null
      lines.push(`  ${p.process}: ${[cpu, rss, lag, elu, gc].filter(Boolean).join(', ')}`)
    }
  }

  const { frames, loaf, dom, spans } = summary.renderer
  const hasSpans =
    spans.sessionSwitch.count > 0 ||
    spans.viewSwitch.count > 0 ||
    spans.patchApply.batches > 0 ||
    Object.keys(spans.workers).length > 0
  if (frames.totalFrames > 0 || loaf.count > 0 || dom.peakNodes > 0 || hasSpans) {
    lines.push('', 'Renderer:')
    if (frames.totalFrames > 0) {
      lines.push(
        `  Frames: ${frames.totalFrames} total, >20ms=${frames.over20}, >50ms=${frames.over50}, >100ms=${frames.over100}, max=${frames.maxFrameMs}ms, hitch=${frames.hitchMsPerSec}ms/s`,
      )
    }
    if (loaf.count > 0) {
      lines.push(
        `  LoAF/LongTask: ${loaf.count} total, max=${loaf.maxMs}ms, block=${loaf.totalBlockMs}ms, layout=${loaf.totalLayoutMs}ms`,
      )
      for (const g of loaf.topGroups.slice(0, 5)) {
        lines.push(
          `    - ${g.view} / ${g.script}: ${g.count}x, max=${g.maxMs}ms, total=${g.totalMs}ms, layout=${g.totalLayoutMs}ms, forced=${g.totalForcedMs}ms`,
        )
      }
    }
    if (spans.sessionSwitch.count > 0) {
      const ss = spans.sessionSwitch
      lines.push(
        `  Session Switch: n=${ss.count}, p50=${ss.p50Ms}ms, p95=${ss.p95Ms}ms, max=${ss.maxMs}ms (avg rpc=${ss.avgRpcMs}ms, apply=${ss.avgApplyMs}ms, paint=${ss.avgPaintMs}ms)`,
      )
      for (const [hit, stat] of Object.entries(ss.byCacheHit)) {
        lines.push(`    - cache=${hit}: n=${stat.count}, avg=${stat.avgMs}ms, max=${stat.maxMs}ms`)
      }
    }
    if (spans.viewSwitch.count > 0) {
      lines.push(`  View Switch: n=${spans.viewSwitch.count}, max=${spans.viewSwitch.maxMs}ms`)
      for (const v of spans.viewSwitch.slowest) {
        lines.push(
          `    - ${v.fromView} -> ${v.toView}: n=${v.count}, avg=${v.avgMs}ms, max=${v.maxMs}ms`,
        )
      }
    }
    if (spans.patchApply.batches > 0) {
      const pa = spans.patchApply
      lines.push(
        `  Patch Apply: batches=${pa.batches}, patches=${pa.patches}, total=${pa.totalApplyMs}ms, max=${pa.maxApplyMs}ms, maxBatch=${pa.maxBatch}, refetches=${pa.refetchCount}`,
      )
    }
    for (const [kind, w] of Object.entries(spans.workers)) {
      lines.push(
        `  Worker (${kind}): n=${w.count}, cacheHits=${w.cacheHits}, queueMax=${w.queueMaxMs}ms, execP95=${w.execP95Ms}ms, execMax=${w.execMaxMs}ms, total=${w.totalExecMs}ms`,
      )
    }
    if (dom.peakNodes > 0) {
      lines.push(
        `  DOM/Heap Peak: nodes=${dom.peakNodes}, heap=${dom.peakHeapUsedMb}MB, entries=${dom.peakEntries}, sessions=${dom.peakSessions}`,
      )
    }
  }

  const printHot = (label: string, rows: HotKeyRollup[]): void => {
    if (rows.length === 0) return
    lines.push('', `Top ${label}:`)
    for (const r of rows.slice(0, 8)) {
      const q = r.maxQueueMs > 0 ? `, maxQ=${r.maxQueueMs}ms` : ''
      const b = r.totalBytes > 0 ? `, bytes=${Math.round(r.totalBytes / 1024)}KB` : ''
      lines.push(
        `  ${r.key}: n=${r.count}, p95=${r.p95Ms}ms, max=${r.maxMs}ms, total=${r.totalMs}ms${q}${b}`,
      )
    }
  }
  printHot('RPC', summary.hotPaths.rpc)
  printHot('Main IPC', summary.hotPaths.ipc)
  printHot('SQLite', summary.hotPaths.db)
  if (summary.hotPaths.git.totalSpawns > 0) {
    lines.push(
      '',
      `Git Subprocesses: ${summary.hotPaths.git.totalSpawns} spawns, maxConc=${summary.hotPaths.git.maxConcurrent}, max=${summary.hotPaths.git.maxMs}ms, total=${summary.hotPaths.git.totalMs}ms`,
    )
    printHot('Git Commands', summary.hotPaths.git.topCommands)
  }

  const listed = (counts: Record<string, number>): string =>
    Object.entries(counts)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ')
  if (Object.keys(summary.startup).length > 0) {
    lines.push('', `Startup Stages (ms): ${listed(summary.startup)}`)
  }
  for (const [name, took] of Object.entries(summary.startupTook)) {
    const slowest = Object.entries(took)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
    lines.push(`Slowest Startup Steps of ${name} (ms): ${listed(Object.fromEntries(slowest))}`)
  }

  if (summary.memory.length > 0) {
    lines.push('', 'Memory:')
    for (const m of summary.memory) {
      lines.push(
        `  ${m.time} (window ${m.window ?? '?'}, ${m.reason}, up ${m.upMin} min): heap=${m.heapMb ?? '?'}MB, process=${m.processMb ?? '?'}MB, host heap=${m.hostHeapMb ?? '?'}MB, nodes=${m.nodes}, entries=${m.entries}, kept=${m.keptSessions}`,
      )
    }
  }
  if (Object.keys(summary.started.byKind).length > 0) {
    lines.push('', `Processes Started (${summary.started.minutes} min):`)
    for (const [kind, causes] of Object.entries(summary.started.byKind)) {
      lines.push(`  ${kind}: ${listed(causes)}`)
    }
  }

  if (summary.incidents.length > 0) {
    lines.push('', 'Incidents:')
    for (const inc of summary.incidents) {
      lines.push(
        `  ${inc.time} ${inc.kind} (${inc.process})${inc.durationMs ? ` ${inc.durationMs}ms` : ''}`,
      )
    }
  }

  return `${lines.join('\n')}\n`
}
