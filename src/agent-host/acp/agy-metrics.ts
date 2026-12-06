// 跟踪 Antigravity (agy) 每次模型请求的耗时与单步 token 用量。
// agy 通过 ACP 的 `usage_update` 仅上报当前上下文总量 (`used`/`size`)，而 `session/prompt`
// 返回的 `usage` 是整轮多步累计值；单次模型调用的 `input_tokens`、`cache_read_tokens` 和
// `output_tokens` 会实时写入 `~/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript.jsonl`。
// 本模块将 ACP 流式事件的毫秒级时间戳与 transcript.jsonl 尾部的 `PLANNER_RESPONSE` 结合，
// 为会话补齐精确的 `speed` (tok/s) 与 `lastRequest`。

import os from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import type { LastRequest } from '@shared/model-requests'
import { addSpeedSample, buildSpeedSample, latestTime, timeRequest } from '@shared/output-speed'
import { addTurnCacheSample } from '@shared/prompt-cache'
import type { SessionTarget } from '../connection'
import { scanBackwards } from '../prompt-cache'
import {
  decodeAgyGenMetadata,
  decodeAgyStepMetadata,
  isAgyPlaceholderModel,
  matchAgyStepGenMetadata,
  resolveAgyModelName,
  type AgyProtoGenMetadata,
} from './agy-proto'
import { sqliteWalStatSignature, statSqliteWithWal, withAgySqliteReadOnly } from './agy-sqlite'
import { agyConversationDbFile, DEFAULT_AGY_APP_DATA_DIR, isSafeAgyAppDataDir } from './agy-store'
import { fromAgy } from './agy-tools'

/** 仅允许合法的会话 ID 字符，避免构造 transcript 路径时发生路径穿越。 */
const SESSION_ID = /^[A-Za-z0-9_-]+$/
/** 快速过滤标记：匹配模型响应与自动压缩步骤。 */
const PLANNER_NEEDLE = '"PLANNER_RESPONSE"'
const CHECKPOINT_NEEDLE = '"CHECKPOINT"'
/** 倒序扫描 transcript.jsonl 尾部的最大字节数（1 MiB，足以覆盖单步大工具输出后的响应）。 */
const TAIL_BYTES = 1 << 20
/** agy 写盘与发 ACP usage_update 可能存在极短异步差，按此间隔最多重试读取两次。 */
const DEFAULT_RETRIES_MS = [80, 160] as const

/** transcript.jsonl 与本地轨迹库单步解析出的用量及耗时数据。 */
export interface AgyStepUsage {
  stepIndex: number
  model: string | null
  createdAt: number | null
  /** 未命中缓存的新增输入 token（实测 agy 的 input_tokens 已扣除 cache_read_tokens）。 */
  input: number
  cacheRead: number
  cacheWrite: number | null
  output: number
  /** 思考/推理输出 token（已计入 output，来自本地轨迹库或 transcript 字段）。 */
  thinking?: number | null
  /** 是否为自动上下文压缩步骤（CHECKPOINT），不计入正常对话生成速度。 */
  isCompaction?: boolean
  /** 宿主原生测得的首字延迟（毫秒）。 */
  ttftMs?: number | null
  /** 宿主原生测得的流式生成耗时（毫秒）。 */
  streamingMs?: number | null
}

/** 读取某个 agy 会话最新一条模型响应步骤的函数签名，便于单测注入。 */
export type AgyStepReader = (sessionId: string) => Promise<AgyStepUsage | null>

/** 宿主页签回调，用于获取当前会话状态并应用 patch。 */
export interface AgyMetricsHost {
  target(sessionId: string): SessionTarget | undefined
  now?: () => number
}

interface StepSnapshot {
  sentAt: number | null
  firstOutputAt: number | null
  endedAt: number
  /** 在同步阶段捕获的本步所属回合起点，避免异步落盘晚于 endTurn() 清空 turnStartedAt 时丢失。 */
  turnStartedAt: number | null
}

interface SessionState {
  /** 当前模型请求的发出时间（毫秒）。 */
  sentAt: number | null
  /** 当前回合开始时间（毫秒），在同步阶段记录供本回合各步捕获复用。 */
  turnStartedAt: number | null
  /** 当前模型请求首个流式输出到达时间（毫秒）。 */
  firstOutputAt: number | null
  /** 当前模型请求输出完结并开始发起首个工具调用的时间，用于剔除工具执行耗时。 */
  firstToolAt: number | null
  /** 本步尚未结束的工具调用 ID 集合。 */
  openTools: Set<string>
  /** 本步所有工具全部完成后记录的下一步模型请求发出时间。 */
  nextSentAt: number | null
  /** 已经消费过的最新 step_index，避免非模型调用触发的 usage_update 重复计数。 */
  lastStepIndex: number | null
  /** 会话开始一轮前的基线读取 Promise，避免把历史残留步骤误算作当前轮。 */
  baseline: Promise<void> | null
  /** Serializes SQLite and transcript reads per session in arrival order. */
  chain: Promise<void>
  /** Incremented when resetting, cancelling, or closing so in-flight retries bail out. */
  generation: number
  /** Monotonic per-step counter so delayed CHECKPOINT reads never overwrite a newer model step. */
  captureSeq: number
  /** Latest non-compaction stepIndex awaiting contextRefresh when a newer capture was queued mid-read. */
  pendingContextRefreshStep: number | null
}

/** Returns the path to an agy session's `transcript.jsonl`, or null for an unsafe session id. */
export function agyTranscriptFile(
  sessionId: string,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): string | null {
  if (!SESSION_ID.test(sessionId)) return null
  const dir = isSafeAgyAppDataDir(appDataDir) ? appDataDir : DEFAULT_AGY_APP_DATA_DIR
  return path.join(
    home,
    '.gemini',
    dir,
    'brain',
    sessionId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  )
}

/** Returns the path to an agy session's `transcript_full.jsonl`, or null for an unsafe session id. */
export function agyFullTranscriptFile(
  sessionId: string,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): string | null {
  if (!SESSION_ID.test(sessionId)) return null
  const dir = isSafeAgyAppDataDir(appDataDir) ? appDataDir : DEFAULT_AGY_APP_DATA_DIR
  return path.join(
    home,
    '.gemini',
    dir,
    'brain',
    sessionId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  )
}

function nonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function parseIsoTime(value: unknown): number | null {
  if (typeof value !== 'string' || value === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/** 从单行 JSON 中解析 PLANNER_RESPONSE 或 CHECKPOINT 的 token 用量；非目标行或格式不合法时返回 null。 */
export function parseAgyPlannerStep(json: string): AgyStepUsage | null {
  if (!json.includes(PLANNER_NEEDLE) && !json.includes(CHECKPOINT_NEEDLE)) return null
  let record: Record<string, unknown> | null
  try {
    const parsed = JSON.parse(json) as unknown
    record =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
  } catch {
    return null
  }
  if (!record || (record.type !== 'PLANNER_RESPONSE' && record.type !== 'CHECKPOINT')) return null
  const stepIndex = nonNegative(record.step_index)
  if (stepIndex === null) return null
  const input = nonNegative(record.input_tokens)
  const cacheRead = nonNegative(record.cache_read_tokens)
  const output = nonNegative(record.output_tokens)
  if (input === null && cacheRead === null && output === null) return null
  const cacheWrite =
    nonNegative(record.cache_write_tokens) ?? nonNegative(record.cache_creation_tokens)
  const thinking = nonNegative(record.thinking_tokens)
  const isCompaction = record.type === 'CHECKPOINT'
  const rawModel = resolveAgyModelName({
    responseModel: typeof record.response_model === 'string' ? record.response_model : null,
    model: typeof record.model === 'string' ? record.model : null,
    displayName: typeof record.model_display_name === 'string' ? record.model_display_name : null,
  })
  return {
    stepIndex,
    model: rawModel && !isAgyPlaceholderModel(rawModel) ? rawModel : null,
    createdAt: parseIsoTime(record.created_at),
    input: input ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite,
    output: output ?? 0,
    ...(thinking !== null ? { thinking } : {}),
    ...(isCompaction ? { isCompaction: true } : {}),
  }
}

/** 倒序扫描指定 transcript.jsonl 文件，读取最新一条模型调用（或压缩）步骤的用量。 */
export async function readLatestAgyStep(file: string): Promise<AgyStepUsage | null> {
  let found: AgyStepUsage | null = null
  try {
    await scanBackwards(
      file,
      (line) => {
        if (!line.includes(PLANNER_NEEDLE) && !line.includes(CHECKPOINT_NEEDLE)) return false
        found = parseAgyPlannerStep(line.toString('utf8'))
        return found !== null
      },
      { limit: TAIL_BYTES },
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  return found
}

interface AgyDbStepSupplement {
  thinking: number | null
  ttftMs: number | null
  streamingMs: number | null
  model: string | null
}

/** 单个会话数据库 `gen_metadata` 占位符映射的增量缓存项。 */
interface GenPlaceholderCacheEntry {
  statSig: string
  /** 已消费的最大 `gen_metadata.idx`（空表时为 -1）。 */
  lastGenIdx: number
  /** 已消费时的 `gen_metadata` 行数，用于辅助识别表重建、截断或低 idx 补插。 */
  rowCount: number
  placeholderMap: Map<string, string>
  /** 已通过权威 `responseModel` 确认的占位符集合，保证增量合并与全量扫描语义完全一致。 */
  authoritative: Set<string>
}

const GEN_PLACEHOLDER_CACHE_LIMIT = 64
const genPlaceholderCache = new Map<string, GenPlaceholderCacheEntry>()

function touchGenPlaceholderCache(
  dbFile: string,
  entry: GenPlaceholderCacheEntry,
): GenPlaceholderCacheEntry {
  genPlaceholderCache.delete(dbFile)
  genPlaceholderCache.set(dbFile, entry)
  while (genPlaceholderCache.size > GEN_PLACEHOLDER_CACHE_LIMIT) {
    const oldest = genPlaceholderCache.keys().next().value
    if (oldest === undefined) break
    genPlaceholderCache.delete(oldest)
  }
  return entry
}

function mergeGenIntoPlaceholderMap(
  gen: AgyProtoGenMetadata | null | undefined,
  placeholderMap: Map<string, string>,
  authoritative: Set<string>,
): void {
  if (!gen) return
  const resolved = resolveAgyModelName({
    responseModel: gen.responseModel,
    model: gen.usage?.model ?? gen.model,
    extraModelEnum: gen.extraMeta.model_enum,
    displayName: gen.modelDisplayName,
  })
  if (!resolved || isAgyPlaceholderModel(resolved)) return
  const hasResponseModel = Boolean(
    gen.responseModel?.trim() && !isAgyPlaceholderModel(gen.responseModel),
  )
  for (const raw of [gen.extraMeta.model_enum, gen.model, gen.usage?.model]) {
    if (!isAgyPlaceholderModel(raw)) continue
    const key = raw!.trim().toUpperCase()
    if (!placeholderMap.has(key) || (hasResponseModel && !authoritative.has(key))) {
      placeholderMap.set(key, resolved)
      if (hasResponseModel) authoritative.add(key)
    }
  }
}

/**
 * 按 `dbFile` 增量读取并缓存 `gen_metadata` 占位符模型映射（有界 LRU）。
 * - 文件+WAL 签名未变时直接命中内存缓存（0 次 SQL 查询）；
 * - 签名变化时仅按 `WHERE idx > ?` 追加新行；
 * - 检测到表重建、截断或非尾部插入时自动回退全量扫描，保证与全量结果完全一致。
 */
export function readAgyGenPlaceholderMap(
  db: DatabaseSync,
  dbFile: string,
  statSig: string | null,
): Map<string, string> {
  const cached = statSig !== null ? genPlaceholderCache.get(dbFile) : undefined
  if (cached && statSig !== null && cached.statSig === statSig) {
    touchGenPlaceholderCache(dbFile, cached)
    return cached.placeholderMap
  }

  let rowCount: number
  let maxIdx: number
  try {
    const summary = db
      .prepare('SELECT COUNT(*) AS cnt, MAX(idx) AS maxIdx FROM gen_metadata')
      .get() as { cnt?: unknown; maxIdx?: unknown } | undefined
    const cntNum = typeof summary?.cnt === 'number' ? summary.cnt : Number(summary?.cnt ?? 0)
    rowCount = Number.isFinite(cntNum) && cntNum > 0 ? Math.trunc(cntNum) : 0
    const maxNum =
      summary?.maxIdx === null || summary?.maxIdx === undefined
        ? -1
        : typeof summary.maxIdx === 'number'
          ? summary.maxIdx
          : Number(summary.maxIdx)
    maxIdx = Number.isFinite(maxNum) ? Math.trunc(maxNum) : -1
  } catch {
    // 兼容不含 gen_metadata 表的旧库。
    return new Map()
  }

  if (cached && statSig !== null && rowCount === cached.rowCount && maxIdx === cached.lastGenIdx) {
    cached.statSig = statSig
    touchGenPlaceholderCache(dbFile, cached)
    return cached.placeholderMap
  }

  if (cached && statSig !== null && rowCount > cached.rowCount && maxIdx >= cached.lastGenIdx) {
    try {
      const deltaRows = db
        .prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC')
        .all(cached.lastGenIdx) as { idx?: unknown; data?: unknown }[]
      if (cached.rowCount + deltaRows.length === rowCount) {
        for (const gRow of deltaRows) {
          if (!gRow.data) continue
          mergeGenIntoPlaceholderMap(
            decodeAgyGenMetadata(gRow.data, { includeContext: false }),
            cached.placeholderMap,
            cached.authoritative,
          )
        }
        cached.statSig = statSig
        cached.lastGenIdx = maxIdx
        cached.rowCount = rowCount
        touchGenPlaceholderCache(dbFile, cached)
        return cached.placeholderMap
      }
    } catch {
      // 增量查询异常时回退全量重建。
    }
  }

  // 全量扫描并重建缓存（首次访问、表截断/重建或出现低 idx 补插）。
  const placeholderMap = new Map<string, string>()
  const authoritative = new Set<string>()
  let scannedMaxIdx = -1
  let scannedCount: number
  try {
    const allGenRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all() as {
      idx?: unknown
      data?: unknown
    }[]
    scannedCount = allGenRows.length
    for (const gRow of allGenRows) {
      const idx = typeof gRow.idx === 'number' ? gRow.idx : Number(gRow.idx)
      if (Number.isFinite(idx) && idx > scannedMaxIdx) scannedMaxIdx = Math.trunc(idx)
      if (!gRow.data) continue
      mergeGenIntoPlaceholderMap(
        decodeAgyGenMetadata(gRow.data, { includeContext: false }),
        placeholderMap,
        authoritative,
      )
    }
  } catch {
    return new Map()
  }

  if (statSig !== null) {
    touchGenPlaceholderCache(dbFile, {
      statSig,
      lastGenIdx: scannedMaxIdx,
      rowCount: scannedCount,
      placeholderMap,
      authoritative,
    })
  }
  return placeholderMap
}

/** 从本地 `conversations/<sessionId>.db` 补读单步宿主原生耗时、思考 token 与真实模型名。 */
export async function readAgyDbStepSupplement(
  sessionId: string,
  stepIndex: number,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): Promise<AgyDbStepSupplement | null> {
  const dbFile = agyConversationDbFile(sessionId, home, appDataDir)
  if (!dbFile) return null
  try {
    const dbStat = await statSqliteWithWal(dbFile).catch(() => null)
    const statSig = dbStat ? sqliteWalStatSignature(dbStat) : null
    return await withAgySqliteReadOnly(dbFile, (db) => {
      const row = db.prepare('SELECT metadata FROM steps WHERE idx = ? LIMIT 1').get(stepIndex) as
        { metadata?: unknown } | undefined
      if (!row?.metadata) return null
      const meta = decodeAgyStepMetadata(row.metadata, stepIndex)
      const gen = matchAgyStepGenMetadata(meta, (genIdx) => {
        try {
          const gRow = db
            .prepare('SELECT data FROM gen_metadata WHERE idx = ? LIMIT 1')
            .get(genIdx) as { data?: unknown } | undefined
          return gRow?.data ? decodeAgyGenMetadata(gRow.data, { includeContext: false }) : null
        } catch {
          return null
        }
      })
      const thinking =
        meta.modelUsage?.thinkingOutputTokens ?? gen?.usage?.thinkingOutputTokens ?? null
      const ttftMs = gen?.ttftMs ?? null
      let streamingMs = gen?.streamingDurationMs ?? null
      if (
        streamingMs === null &&
        meta.viewableAtMs !== null &&
        meta.finishedGeneratingAtMs !== null &&
        meta.finishedGeneratingAtMs > meta.viewableAtMs
      ) {
        streamingMs = meta.finishedGeneratingAtMs - meta.viewableAtMs
      }
      let model = resolveAgyModelName({
        responseModel: gen?.responseModel,
        model: meta.modelUsage?.model ?? meta.generatorModel ?? gen?.model,
        extraModelEnum: gen?.extraMeta.model_enum,
        displayName: gen?.modelDisplayName,
      })
      if (!model || isAgyPlaceholderModel(model)) {
        // 借助按 dbFile 增量缓存的 gen_metadata 占位符映射解析未知枚举（如末尾 CHECKPOINT）。
        const placeholderMap = readAgyGenPlaceholderMap(db, dbFile, statSig)
        const resolved = resolveAgyModelName({
          responseModel: gen?.responseModel,
          model: meta.modelUsage?.model ?? meta.generatorModel ?? gen?.model,
          extraModelEnum: gen?.extraMeta.model_enum,
          displayName: gen?.modelDisplayName,
          placeholderMap,
        })
        model = resolved && !isAgyPlaceholderModel(resolved) ? resolved : null
      }
      return { thinking, ttftMs, streamingMs, model }
    })
  } catch {
    return null
  }
}

/** Default agy step reader pointing at `<home>/.gemini/<appDataDir>/brain/<sessionId>/...`. */
export function agyStepReader(
  home = os.homedir(),
  appDataDirOf?: (sessionId: string) => string | undefined,
): AgyStepReader {
  return async (sessionId) => {
    const appDataDir = appDataDirOf?.(sessionId) ?? DEFAULT_AGY_APP_DATA_DIR
    const file = agyTranscriptFile(sessionId, home, appDataDir)
    if (!file) return null
    const step = await readLatestAgyStep(file).catch(() => null)
    if (!step) return null
    const sup = await readAgyDbStepSupplement(sessionId, step.stepIndex, home, appDataDir).catch(
      () => null,
    )
    if (!sup) return step
    const stepModel = step.model && !isAgyPlaceholderModel(step.model) ? step.model : null
    const supModel = sup.model && !isAgyPlaceholderModel(sup.model) ? sup.model : null
    return {
      ...step,
      model: stepModel ?? supModel,
      ...(sup.thinking !== null ? { thinking: sup.thinking } : {}),
      ...(sup.ttftMs !== null ? { ttftMs: sup.ttftMs } : {}),
      ...(sup.streamingMs !== null ? { streamingMs: sup.streamingMs } : {}),
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * 跟踪同一 ACP 连接下所有 agy 会话的单步计时，并结合 transcript.jsonl 推送 `speed` 与 `lastRequest`。
 */
export class AgyMetrics {
  private readonly states = new Map<string, SessionState>()
  private readonly now: () => number
  private readonly retriesMs: readonly number[]

  constructor(
    private readonly reader: AgyStepReader,
    private readonly host: AgyMetricsHost,
    retriesMs: readonly number[] = DEFAULT_RETRIES_MS,
  ) {
    this.now = host.now ?? Date.now
    this.retriesMs = retriesMs
  }

  private stateOf(sessionId: string): SessionState {
    let state = this.states.get(sessionId)
    if (!state) {
      state = {
        sentAt: null,
        turnStartedAt: null,
        firstOutputAt: null,
        firstToolAt: null,
        openTools: new Set(),
        nextSentAt: null,
        lastStepIndex: null,
        baseline: null,
        chain: Promise.resolve(),
        generation: 0,
        captureSeq: 0,
        pendingContextRefreshStep: null,
      }
      this.states.set(sessionId, state)
    }
    return state
  }

  /** 标记新创建的空会话，无需扫描历史基线。 */
  onNewSession(sessionId: string): void {
    const state = this.stateOf(sessionId)
    state.lastStepIndex = -1
    state.baseline = null
    state.captureSeq = 0
    state.turnStartedAt = null
    state.pendingContextRefreshStep = null
  }

  /** 为已恢复/加载的既有会话预读历史最新 step_index，避免把历史步骤算作本轮新请求。 */
  onExistingSession(sessionId: string): void {
    const state = this.stateOf(sessionId)
    if (state.lastStepIndex !== null || state.baseline) return
    const generation = state.generation
    state.baseline = this.reader(sessionId)
      .then((step) => {
        if (state.generation !== generation) return
        if (state.lastStepIndex === null) state.lastStepIndex = step ? step.stepIndex : -1
      })
      .catch(() => {
        if (state.generation !== generation) return
        if (state.lastStepIndex === null) state.lastStepIndex = -1
      })
  }

  /** 开始一轮 prompt 前调用：先确保历史基线已就绪，再记录请求发出时刻，彻底避免读写竞态。 */
  async preparePrompt(sessionId: string): Promise<void> {
    const state = this.stateOf(sessionId)
    if (state.lastStepIndex === null && !state.baseline) {
      this.onExistingSession(sessionId)
    }
    if (state.baseline) await state.baseline
    const now = this.now()
    state.captureSeq++
    state.sentAt = now
    state.turnStartedAt =
      this.host.target(sessionId)?.context().thread.session.turnStartedAt ?? null
    state.firstOutputAt = null
    state.firstToolAt = null
    state.openTools.clear()
    state.nextSentAt = null
  }

  /** 处理一条 ACP session/update：维护本步时间戳并在收到 usage_update 时触发用量读取。 */
  onUpdate(sessionId: string, update: acp.SessionUpdate, replaying: boolean): void {
    if (replaying) return
    const state = this.stateOf(sessionId)
    const now = this.now()
    switch (update.sessionUpdate) {
      case 'agent_thought_chunk':
      case 'agent_message_chunk': {
        // 如果上一轮工具已全部完成并留下了 nextSentAt，说明新的模型请求输出刚刚开始。
        if (
          state.firstOutputAt === null &&
          state.firstToolAt === null &&
          state.nextSentAt !== null
        ) {
          state.sentAt = state.nextSentAt
          state.nextSentAt = null
        }
        state.firstOutputAt ??= now
        return
      }
      case 'tool_call':
      case 'tool_call_update': {
        const shaped = fromAgy(update)
        const status = shaped.status
        const done = status === 'completed' || status === 'failed'
        if (!done) {
          // 首个工具调用出现意味着模型本步的生成已经结束，后续时间属于工具执行。
          if (state.firstToolAt === null) state.firstToolAt = now
          state.openTools.add(update.toolCallId)
        } else {
          state.openTools.delete(update.toolCallId)
          // 所有并行工具全部结束时，记录下一步模型请求的起点。
          if (state.openTools.size === 0) {
            state.nextSentAt = now
          }
        }
        return
      }
      case 'usage_update': {
        const turnStartedAt =
          this.host.target(sessionId)?.context().thread.session.turnStartedAt ?? state.turnStartedAt
        if (turnStartedAt !== null) state.turnStartedAt = turnStartedAt
        const snapshot: StepSnapshot = {
          sentAt: state.sentAt,
          firstOutputAt: state.firstOutputAt,
          endedAt: state.firstToolAt ?? now,
          turnStartedAt,
        }
        // 本步已采样，准备进入下一步计时。
        state.captureSeq++
        const seq = state.captureSeq
        state.sentAt = state.nextSentAt ?? now
        state.firstOutputAt = null
        state.firstToolAt = null
        state.nextSentAt = null
        this.enqueueCapture(sessionId, state, snapshot, seq)
        return
      }
    }
  }

  /** 一轮 prompt 结束时调用：若正常结束则兜底检查是否还有未消费的最终步骤；取消则丢弃在途计时。 */
  onPromptEnd(sessionId: string, stopReason: string): void {
    const state = this.states.get(sessionId)
    if (!state) return
    if (stopReason === 'cancelled') {
      state.generation++
      state.captureSeq++
      state.pendingContextRefreshStep = null
      state.sentAt = null
      state.turnStartedAt = null
      state.firstOutputAt = null
      state.firstToolAt = null
      state.openTools.clear()
      state.nextSentAt = null
      return
    }
    if (stopReason === 'end_turn' && (state.firstOutputAt !== null || state.firstToolAt !== null)) {
      const now = this.now()
      const turnStartedAt =
        this.host.target(sessionId)?.context().thread.session.turnStartedAt ?? state.turnStartedAt
      const snapshot: StepSnapshot = {
        sentAt: state.sentAt,
        firstOutputAt: state.firstOutputAt,
        endedAt: state.firstToolAt ?? now,
        turnStartedAt,
      }
      state.captureSeq++
      const seq = state.captureSeq
      state.sentAt = now
      state.turnStartedAt = null
      state.firstOutputAt = null
      state.firstToolAt = null
      state.nextSentAt = null
      this.enqueueCapture(sessionId, state, snapshot, seq)
    } else if (stopReason === 'end_turn') {
      state.turnStartedAt = null
    }
  }

  /** 会话关闭或注销时清理状态并中止所有挂起重试。 */
  forget(sessionId: string): void {
    const state = this.states.get(sessionId)
    if (!state) return
    state.generation++
    this.states.delete(sessionId)
  }

  /** 停止并清理全部会话状态。 */
  stop(): void {
    for (const state of this.states.values()) state.generation++
    this.states.clear()
  }

  private enqueueCapture(
    sessionId: string,
    state: SessionState,
    snapshot: StepSnapshot,
    seq: number,
  ): void {
    const generation = state.generation
    state.chain = state.chain
      .then(() => this.capture(sessionId, state, snapshot, generation, seq))
      .catch(() => {})
  }

  private async capture(
    sessionId: string,
    state: SessionState,
    snapshot: StepSnapshot,
    generation: number,
    seq: number,
  ): Promise<void> {
    if (state.baseline) await state.baseline
    if (state.generation !== generation) return
    let step: AgyStepUsage | null = null
    for (let attempt = 0; attempt <= this.retriesMs.length; attempt++) {
      if (attempt > 0) await sleep(this.retriesMs[attempt - 1]!)
      if (state.generation !== generation) return
      const latest = await this.reader(sessionId).catch(() => null)
      if (latest && (state.lastStepIndex === null || latest.stepIndex > state.lastStepIndex)) {
        step = latest
        break
      }
    }
    if (!step || state.generation !== generation) {
      if (
        !step &&
        state.generation === generation &&
        state.captureSeq === seq &&
        state.pendingContextRefreshStep !== null
      ) {
        state.pendingContextRefreshStep = null
        const target = this.host.target(sessionId)
        const ctx = target?.context()
        if (target && ctx && !ctx.replaying && !ctx.cancelling) {
          target.apply({ patches: [], effects: [{ kind: 'contextRefresh' }] })
        }
      }
      return
    }
    state.lastStepIndex = step.stepIndex
    const target = this.host.target(sessionId)
    if (!target) return
    const ctx = target.context()
    if (ctx.replaying || ctx.cancelling) return
    const session = ctx.thread.session
    if (step.isCompaction) {
      state.pendingContextRefreshStep = null
      // Never record compaction summaries as cache hit rates or overwrite a newer post-compaction step.
      if (state.captureSeq !== seq) return
      const previous = session.usage
      target.apply({
        patches: [
          {
            op: 'session.update',
            changes: {
              context: { key: '', breakdown: null, loading: false, error: null },
              lastRequest: null,
              ...(previous
                ? {
                    usage: {
                      used: 0,
                      size: previous.size,
                      cost: previous.cost,
                      tokens: previous.tokens,
                      pending: true,
                    },
                  }
                : {}),
            },
          },
        ],
        effects: [],
      })
      return
    }
    // 优先使用同步阶段捕获的 turnStartedAt，避免 endTurn() 提前清空后把尾步归入 null 回合。
    const turnSince = snapshot.turnStartedAt ?? session.turnStartedAt
    const sentAt = latestTime(snapshot.sentAt, turnSince)
    const nativeStreamMs =
      typeof step.streamingMs === 'number' && step.streamingMs > 0 ? step.streamingMs : null
    const nativeTtftMs = typeof step.ttftMs === 'number' && step.ttftMs >= 0 ? step.ttftMs : null
    const nativeTotalMs = nativeStreamMs !== null ? (nativeTtftMs ?? 0) + nativeStreamMs : null
    const observedTotalMs =
      sentAt !== null && snapshot.endedAt >= sentAt ? snapshot.endedAt - sentAt : null
    const sample =
      nativeStreamMs !== null && step.output > 0
        ? buildSpeedSample({
            tokens: step.output,
            streamMs: nativeStreamMs,
            firstTokenMs: nativeTtftMs,
            totalMs: nativeTotalMs ?? observedTotalMs,
          })
        : timeRequest(step.output, sentAt, snapshot.firstOutputAt, snapshot.endedAt)
    const speed = sample && addSpeedSample(session.speed, sample, turnSince)
    const lastRequest: LastRequest = {
      at: sentAt ?? step.createdAt ?? snapshot.endedAt,
      input: step.input,
      cacheRead: step.cacheRead,
      cacheWrite: step.cacheWrite,
      output: step.output,
      ms:
        nativeTotalMs ??
        (sentAt !== null && snapshot.endedAt >= sentAt ? snapshot.endedAt - sentAt : null),
    }
    const turnCache = addTurnCacheSample(session.turnCache, lastRequest, turnSince)
    const latestSeq = state.captureSeq === seq
    state.pendingContextRefreshStep = latestSeq ? null : step.stepIndex
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            ...(speed ? { speed } : {}),
            lastRequest,
            ...(turnCache ? { turnCache } : {}),
          },
        },
      ],
      effects: latestSeq ? [{ kind: 'contextRefresh' }] : [],
    })
  }
}
