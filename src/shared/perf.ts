// Shared types, thresholds and strict IPC validators for local-only performance diagnostics.
// Performance logs never leave the computer on their own; they are only included when the user
// reviews and manually submits or saves a problem report.

/** Prefix of per-process performance log files in the logs folder (`perf-<process>.log`). */
export const PERF_PREFIX = 'perf-'

/** Thresholds governing always-on L0 anomaly capture and L1 sampling windows. */
export const PERF_THRESHOLDS = {
  /** Renderer Long Task / LoAF threshold when always-on L0 capture is active alone. */
  longTaskL0Ms: 200,
  /** Renderer Long Task / LoAF threshold when L1 performance sampling is active. */
  longTaskL1Ms: 50,
  /** Slow user interaction threshold (INP-style event timing) during L1 sampling. */
  slowInteractionMs: 100,
  /** Slow local or remote RPC duration threshold for L0 capture. */
  slowRpcMs: 300,
  /** Slow RPC queue wait threshold for L0 capture. */
  slowRpcQueueMs: 100,
  /** Large RPC response payload threshold (bytes) for L0 capture. */
  largeRpcBytes: 256 * 1024,
  /** Slow main-process IPC handler duration threshold for L0 capture. */
  slowIpcMs: 200,
  /** Slow SQLite worker operation duration threshold for L0 capture. */
  slowDbMs: 100,
  /** Slow Git subprocess execution threshold for L0 capture. */
  slowGitMs: 500,
  /** Aggregation window for L1 periodic summaries. */
  windowMs: 5_000,
  /** Interval for L1 renderer DOM and heap snapshots while visible. */
  domSampleMs: 15_000,
} as const

export interface RendererFrameRecord {
  cat: 'frame'
  at: number
  winMs: number
  frames: number
  over20: number
  over50: number
  over100: number
  p50: number
  p95: number
  max: number
  hitchMs: number
  view: string
}

export interface RendererLoafRecord {
  cat: 'loaf'
  at: number
  ms: number
  blockMs: number
  layoutMs?: number
  view: string
  lastAction?: string
  script?: string
}

export interface RendererInteractionRecord {
  cat: 'interaction'
  at: number
  kind: string
  ms: number
  inputDelay: number
  processMs: number
  presentMs: number
  view: string
}

export interface RendererDomRecord {
  cat: 'dom'
  at: number
  nodes: number
  heapUsedMb?: number
  heapLimitMb?: number
  sessions: number
  entries: number
  longestSession: number
  images: number
  canvases: number
  view: string
}

export type RendererPerfRecord =
  RendererFrameRecord | RendererLoafRecord | RendererInteractionRecord | RendererDomRecord

export interface PerfInvokes {
  /** Whether L1 performance sampling is active in this run. */
  'perf:get-sampling': { args: []; result: boolean }
}

export interface PerfSends {
  /** Batched performance records from a renderer window, numbers and short labels only. */
  'perf:records': [records: RendererPerfRecord[]]
}

export interface PerfEvents {
  /** Notifies windows when L1 performance sampling turns on or off. */
  'perf:sampling-changed': boolean
}

const MAX_BATCH = 64
const MAX_LABEL_CHARS = 80
const MAX_PAST_MS = 5 * 60_000
const MAX_FUTURE_MS = 60_000
const SAFE_LABEL = /^[A-Za-z0-9._:@/-]+$/
const MAX_METRIC = 86_400_000

function safeLabel(value: unknown, fallback?: string): string | undefined {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_LABEL_CHARS) return fallback
  if (!SAFE_LABEL.test(trimmed)) return fallback
  return trimmed
}

function safeNonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_METRIC) {
    return null
  }
  return Math.round(value)
}

function safeOptionalNonNegInt(value: unknown): number | undefined | null {
  if (value === undefined) return undefined
  return safeNonNegInt(value)
}

function clampAt(value: unknown, now: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const rounded = Math.round(value)
  if (rounded < now - MAX_PAST_MS || rounded > now + MAX_FUTURE_MS) return now
  return rounded
}

function parseRecord(raw: unknown, now: number): RendererPerfRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const item = raw as Record<string, unknown>
  const at = clampAt(item['at'], now)
  const view = safeLabel(item['view'])
  if (at === null || !view) return null

  switch (item['cat']) {
    case 'frame': {
      const winMs = safeNonNegInt(item['winMs'])
      const frames = safeNonNegInt(item['frames'])
      const over20 = safeNonNegInt(item['over20'])
      const over50 = safeNonNegInt(item['over50'])
      const over100 = safeNonNegInt(item['over100'])
      const p50 = safeNonNegInt(item['p50'])
      const p95 = safeNonNegInt(item['p95'])
      const max = safeNonNegInt(item['max'])
      const hitchMs = safeNonNegInt(item['hitchMs'])
      if (
        winMs === null ||
        frames === null ||
        over20 === null ||
        over50 === null ||
        over100 === null ||
        p50 === null ||
        p95 === null ||
        max === null ||
        hitchMs === null
      ) {
        return null
      }
      return {
        cat: 'frame',
        at,
        winMs,
        frames,
        over20,
        over50,
        over100,
        p50,
        p95,
        max,
        hitchMs,
        view,
      }
    }
    case 'loaf': {
      const ms = safeNonNegInt(item['ms'])
      const blockMs = safeNonNegInt(item['blockMs'])
      const layoutMs = safeOptionalNonNegInt(item['layoutMs'])
      if (ms === null || blockMs === null || layoutMs === null) return null
      const lastAction = safeLabel(item['lastAction'])
      const script = safeLabel(item['script'])
      return {
        cat: 'loaf',
        at,
        ms,
        blockMs,
        ...(layoutMs !== undefined ? { layoutMs } : {}),
        view,
        ...(lastAction ? { lastAction } : {}),
        ...(script ? { script } : {}),
      }
    }
    case 'interaction': {
      const kind = safeLabel(item['kind'])
      const ms = safeNonNegInt(item['ms'])
      const inputDelay = safeNonNegInt(item['inputDelay'])
      const processMs = safeNonNegInt(item['processMs'])
      const presentMs = safeNonNegInt(item['presentMs'])
      if (!kind || ms === null || inputDelay === null || processMs === null || presentMs === null) {
        return null
      }
      return { cat: 'interaction', at, kind, ms, inputDelay, processMs, presentMs, view }
    }
    case 'dom': {
      const nodes = safeNonNegInt(item['nodes'])
      const heapUsedMb = safeOptionalNonNegInt(item['heapUsedMb'])
      const heapLimitMb = safeOptionalNonNegInt(item['heapLimitMb'])
      const sessions = safeNonNegInt(item['sessions'])
      const entries = safeNonNegInt(item['entries'])
      const longestSession = safeNonNegInt(item['longestSession'])
      const images = safeNonNegInt(item['images'])
      const canvases = safeNonNegInt(item['canvases'])
      if (
        nodes === null ||
        heapUsedMb === null ||
        heapLimitMb === null ||
        sessions === null ||
        entries === null ||
        longestSession === null ||
        images === null ||
        canvases === null
      ) {
        return null
      }
      return {
        cat: 'dom',
        at,
        nodes,
        ...(heapUsedMb !== undefined ? { heapUsedMb } : {}),
        ...(heapLimitMb !== undefined ? { heapLimitMb } : {}),
        sessions,
        entries,
        longestSession,
        images,
        canvases,
        view,
      }
    }
    default:
      return null
  }
}

/**
 * Validates and sanitizes an untrusted batch of renderer performance records. Only numbers and
 * short ASCII identifiers pass; paths, user text, and malformed entries are rejected.
 */
export function parseRendererPerfBatch(
  value: unknown,
  now: number,
): { records: RendererPerfRecord[]; rejected: number } {
  if (!Array.isArray(value)) return { records: [], rejected: 1 }
  const slice = value.slice(0, MAX_BATCH)
  let rejected = Math.max(0, value.length - slice.length)
  const records: RendererPerfRecord[] = []
  for (const item of slice) {
    const parsed = parseRecord(item, now)
    if (parsed) records.push(parsed)
    else rejected++
  }
  return { records, rejected }
}
