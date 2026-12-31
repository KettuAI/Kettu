// Shared types, thresholds and strict IPC validators for local-only performance diagnostics.
// Performance logs never leave the computer on their own; they are only included when the user
// reviews and manually submits or saves a problem report.

import { SCRIPT_FILE } from './app-scheme'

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
  /** Slow renderer session switch threshold for L0 capture. */
  slowSessionSwitchMs: 300,
  /** Slow renderer page/view switch threshold for L0 capture. */
  slowViewSwitchMs: 300,
  /** Slow single-frame streaming patch apply threshold for L0 capture. */
  slowPatchApplyMs: 32,
  /** Slow diff or code-highlight worker task threshold for L0 capture. */
  slowWorkerTaskMs: 200,
  /** Aggregation window for L1 periodic summaries. */
  windowMs: 5_000,
  /** Interval for L1 renderer DOM and heap snapshots while visible. */
  domSampleMs: 15_000,
  /** Interval for the always-on record of what a page holds. */
  memoryMs: 30 * 60_000,
  /** How long a window was hidden before that record is also written as it shows again. */
  memoryAfterHiddenMs: 60_000,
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

/** What some work was done for: the window coming to the front, a turn that ended, and so on. */
export type WorkCause = 'focus' | 'turn' | 'timer' | 'user' | 'start' | 'other'

const WORK_CAUSES: ReadonlySet<unknown> = new Set<WorkCause>([
  'focus',
  'turn',
  'timer',
  'user',
  'start',
  'other',
])

export function isWorkCause(value: unknown): value is WorkCause {
  return WORK_CAUSES.has(value)
}

/** One script of a long frame, named by our own bundle or by the browser. */
export interface LongFrameScript {
  ms: number
  /** Style and layout this script asked for while it ran. */
  forcedMs?: number
  /** The bundle's file, and the character in it where the called function starts. */
  file?: string
  pos?: number
  fn?: string
  /** What called it, such as `BUTTON.onclick` or `TimerHandler:setTimeout`. */
  by?: string
}

export interface RendererLoafRecord {
  cat: 'loaf'
  at: number
  ms: number
  blockMs: number
  layoutMs?: number
  /** Style and layout that all scripts of the frame asked for while they ran. */
  forcedMs?: number
  view: string
  lastAction?: string
  /** From that action to the start of the frame; 0 when it came during the frame. */
  lastActionAgoMs?: number
  /** The slowest script, as `file:function`. */
  script?: string
  /** The slowest scripts, slowest first. */
  scripts?: LongFrameScript[]
  heapMb?: number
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

export interface RendererSpanRecord {
  cat: 'span'
  at: number
  name: string
  totalMs: number
  rpcMs?: number
  applyMs?: number
  paintMs?: number
  cacheHit?: string
  count?: number
  streaming?: boolean
  fromView?: string
  view: string
}

export interface RendererPatchRecord {
  cat: 'patch'
  at: number
  winMs: number
  batches: number
  patches: number
  totalApplyMs: number
  maxApplyMs: number
  maxBatch: number
  refetchCount: number
  view: string
}

export interface RendererWorkerRecord {
  cat: 'worker'
  at: number
  winMs: number
  kind: string
  count: number
  queueMaxMs: number
  execP95Ms: number
  execMaxMs: number
  totalExecMs: number
  cacheHits?: number
  view: string
}

/** The first content a page drew after it loaded: a session, or New session ready for input. */
export interface RendererLaunchRecord {
  cat: 'launch'
  at: number
  shown: LaunchContent
  /** Since the page began to load. */
  ms: number
  view: string
}

export type LaunchContent = 'session' | 'new'

/** What a page holds, every half hour and when its window shows again after a while. */
export interface RendererMemoryRecord {
  cat: 'memory'
  at: number
  reason: 'timer' | 'shown'
  /** Minutes since the page loaded. */
  upMin: number
  /** Minutes the window has been hidden for, or was until it showed again just now. */
  hiddenMin?: number
  heapMb?: number
  nodes: number
  /** Sessions whose entries the page has in memory, those entries, and the most of one session. */
  sessions: number
  entries: number
  longestSession: number
  /** Sessions still drawn behind the shown ones. */
  keptSessions: number
  /** How many things each of the larger caches holds, by the cache's name. */
  caches: Record<string, number>
  view: string
}

export type RendererPerfRecord =
  | RendererFrameRecord
  | RendererLoafRecord
  | RendererInteractionRecord
  | RendererDomRecord
  | RendererSpanRecord
  | RendererPatchRecord
  | RendererWorkerRecord
  | RendererLaunchRecord
  | RendererMemoryRecord

/** An active independent local performance recording session (no verbose or debug ports). */
export interface PerfRecording {
  startedAt: number
  endsAt: number
}

export interface PerfInvokes {
  /** Whether L1 performance sampling is active in this run. */
  'perf:get-sampling': { args: []; result: boolean }
  /** Active independent local performance recording, or null when idle. */
  'perf:recording': { args: []; result: PerfRecording | null }
  /** Starts or stops independent local performance recording (max 30 min, no verbose/debug). */
  'perf:record': { args: [on: boolean]; result: PerfRecording | null }
}

export interface PerfSends {
  /** Batched performance records from a renderer window, numbers and short labels only. */
  'perf:records': [records: RendererPerfRecord[]]
}

export interface PerfEvents {
  /** Notifies windows when L1 performance sampling turns on or off. */
  'perf:sampling-changed': boolean
  /** Notifies windows when independent local performance recording starts or stops. */
  'perf:recording-changed': PerfRecording | null
}

const MAX_BATCH = 64
const MAX_LABEL_CHARS = 80
const MAX_PAST_MS = 5 * 60_000
const MAX_FUTURE_MS = 60_000
const SAFE_LABEL = /^[A-Za-z0-9._:@/-]+$/
const MAX_METRIC = 86_400_000
/** The most scripts a long frame's record names. */
export const MAX_FRAME_SCRIPTS = 3
const FUNCTION_NAME = /^[\w$#.<>]{1,80}$/
// A kind of call, or an event with its target's tag: never the id or address of an element.
const CALLER = /^[A-Za-z][\w-]{0,40}(?:[.:][A-Za-z][\w-]{0,40}){0,3}$/
const MAX_CACHES = 16
const CACHE_NAME = /^[A-Za-z]{1,32}$/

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

/** A script of a long frame with nothing that is not a name of ours, or null when it is not one. */
export function longFrameScript(raw: unknown): LongFrameScript | null {
  if (typeof raw !== 'object' || raw === null) return null
  const { ms, forcedMs, file, pos, fn, by } = raw as Record<string, unknown>
  const duration = safeNonNegInt(ms)
  if (duration === null) return null
  const own = typeof file === 'string' && SCRIPT_FILE.test(file)
  return {
    ms: duration,
    ...optionalInt('forcedMs', forcedMs),
    // A function that is not in our bundle can have any name.
    ...(own && {
      file,
      ...optionalInt('pos', pos),
      ...(typeof fn === 'string' && FUNCTION_NAME.test(fn) && { fn }),
    }),
    ...(typeof by === 'string' && CALLER.test(by) && { by }),
  }
}

function optionalInt<K extends string>(key: K, value: unknown): { [P in K]?: number } {
  const count = safeNonNegInt(value)
  return count === null ? {} : ({ [key]: count } as { [P in K]?: number })
}

function safeCaches(value: unknown): Record<string, number> {
  if (typeof value !== 'object' || value === null) return {}
  const caches: Record<string, number> = {}
  for (const [name, size] of Object.entries(value).slice(0, MAX_CACHES)) {
    const count = safeNonNegInt(size)
    if (count !== null && CACHE_NAME.test(name)) caches[name] = count
  }
  return caches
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
      const scripts = Array.isArray(item['scripts'])
        ? item['scripts'].slice(0, MAX_FRAME_SCRIPTS).flatMap((raw) => longFrameScript(raw) ?? [])
        : []
      return {
        cat: 'loaf',
        at,
        ms,
        blockMs,
        ...(layoutMs !== undefined ? { layoutMs } : {}),
        ...optionalInt('forcedMs', item['forcedMs']),
        view,
        ...(lastAction
          ? { lastAction, ...optionalInt('lastActionAgoMs', item['lastActionAgoMs']) }
          : {}),
        ...(script ? { script } : {}),
        ...(scripts.length > 0 ? { scripts } : {}),
        ...optionalInt('heapMb', item['heapMb']),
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
    case 'span': {
      const name = safeLabel(item['name'])
      const totalMs = safeNonNegInt(item['totalMs'])
      const rpcMs = safeOptionalNonNegInt(item['rpcMs'])
      const applyMs = safeOptionalNonNegInt(item['applyMs'])
      const paintMs = safeOptionalNonNegInt(item['paintMs'])
      const count = safeOptionalNonNegInt(item['count'])
      if (
        !name ||
        totalMs === null ||
        rpcMs === null ||
        applyMs === null ||
        paintMs === null ||
        count === null
      ) {
        return null
      }
      const cacheHit = safeLabel(item['cacheHit'])
      const fromView = safeLabel(item['fromView'])
      const streaming = typeof item['streaming'] === 'boolean' ? item['streaming'] : undefined
      return {
        cat: 'span',
        at,
        name,
        totalMs,
        ...(rpcMs !== undefined ? { rpcMs } : {}),
        ...(applyMs !== undefined ? { applyMs } : {}),
        ...(paintMs !== undefined ? { paintMs } : {}),
        ...(cacheHit ? { cacheHit } : {}),
        ...(count !== undefined ? { count } : {}),
        ...(streaming !== undefined ? { streaming } : {}),
        ...(fromView ? { fromView } : {}),
        view,
      }
    }
    case 'patch': {
      const winMs = safeNonNegInt(item['winMs'])
      const batches = safeNonNegInt(item['batches'])
      const patches = safeNonNegInt(item['patches'])
      const totalApplyMs = safeNonNegInt(item['totalApplyMs'])
      const maxApplyMs = safeNonNegInt(item['maxApplyMs'])
      const maxBatch = safeNonNegInt(item['maxBatch'])
      const refetchCount = safeNonNegInt(item['refetchCount'])
      if (
        winMs === null ||
        batches === null ||
        patches === null ||
        totalApplyMs === null ||
        maxApplyMs === null ||
        maxBatch === null ||
        refetchCount === null
      ) {
        return null
      }
      return {
        cat: 'patch',
        at,
        winMs,
        batches,
        patches,
        totalApplyMs,
        maxApplyMs,
        maxBatch,
        refetchCount,
        view,
      }
    }
    case 'worker': {
      const winMs = safeNonNegInt(item['winMs'])
      const kind = safeLabel(item['kind'])
      const count = safeNonNegInt(item['count'])
      const queueMaxMs = safeNonNegInt(item['queueMaxMs'])
      const execP95Ms = safeNonNegInt(item['execP95Ms'])
      const execMaxMs = safeNonNegInt(item['execMaxMs'])
      const totalExecMs = safeNonNegInt(item['totalExecMs'])
      const cacheHits = safeOptionalNonNegInt(item['cacheHits'])
      if (
        winMs === null ||
        !kind ||
        count === null ||
        queueMaxMs === null ||
        execP95Ms === null ||
        execMaxMs === null ||
        totalExecMs === null ||
        cacheHits === null
      ) {
        return null
      }
      return {
        cat: 'worker',
        at,
        winMs,
        kind,
        count,
        queueMaxMs,
        execP95Ms,
        execMaxMs,
        totalExecMs,
        ...(cacheHits !== undefined ? { cacheHits } : {}),
        view,
      }
    }
    case 'launch': {
      const { shown } = item
      const ms = safeNonNegInt(item['ms'])
      if ((shown !== 'session' && shown !== 'new') || ms === null) return null
      return { cat: 'launch', at, shown, ms, view }
    }
    case 'memory': {
      const { reason } = item
      const upMin = safeNonNegInt(item['upMin'])
      const nodes = safeNonNegInt(item['nodes'])
      const sessions = safeNonNegInt(item['sessions'])
      const entries = safeNonNegInt(item['entries'])
      const longestSession = safeNonNegInt(item['longestSession'])
      const keptSessions = safeNonNegInt(item['keptSessions'])
      if (
        (reason !== 'timer' && reason !== 'shown') ||
        upMin === null ||
        nodes === null ||
        sessions === null ||
        entries === null ||
        longestSession === null ||
        keptSessions === null
      ) {
        return null
      }
      return {
        cat: 'memory',
        at,
        reason,
        upMin,
        ...optionalInt('hiddenMin', item['hiddenMin']),
        ...optionalInt('heapMb', item['heapMb']),
        nodes,
        sessions,
        entries,
        longestSession,
        keptSessions,
        caches: safeCaches(item['caches']),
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
