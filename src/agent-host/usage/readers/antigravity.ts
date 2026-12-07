// Antigravity (Desktop / IDE / CLI) 本地用量日志读取器。
// 只读扫描各产品目录下的 `conversations/*.db`（SQLite + WAL）与 `conversation_summaries.db`，
// 当 `.db` 缺失或尚未就绪时安全回退读取 `brain/<id>/.system_generated/logs/transcript.jsonl`。
// 仅提取 token 数、模型、时间、会话 ID 与工作区路径，不读取对话正文。

import { existsSync, realpathSync, type Dirent } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import {
  decodeAgyGenMetadata,
  decodeAgyStepMetadata,
  isAgyPlaceholderModel,
  matchAgyStepGenMetadata,
  resolveAgyModelName,
  type AgyProtoGenMetadata,
} from '../../acp/agy-proto'
import {
  BACKGROUND_AGY_SQLITE_OPTIONS,
  isSqliteReadyForRead,
  sqliteWalStatSignature,
  statSqliteWithWal,
  withAgySqliteReadOnly,
  type SqliteWalStat,
} from '../../acp/agy-sqlite'
import {
  AGY_APP_DATA_DIRS,
  DEFAULT_AGY_APP_DATA_DIR,
  IDE_AGY_APP_DATA_DIR,
} from '../../acp/agy-store'
import { eachLine, openLog, resumeOffset, tailHash, unchanged } from '../lines'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ScanContext,
  type UsageRow,
} from '../model'

const AGENT_ID = 'antigravity'
/**
 * JSON-encoded array of isolated Antigravity agent home folders passed by the agent host so
 * usage scanning covers both `~/.gemini` and every added `antigravity~*` folder.
 */
export const AGY_EXTRA_HOMES_ENV = 'KETTU_ANTIGRAVITY_EXTRA_HOMES'
const SESSION_DB_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** 单个 transcript.jsonl 回退文件的最大读取上限（24 MiB），避免异常大文件拖慢扫描。 */
const MAX_TRANSCRIPT_BYTES = 24 * 1024 * 1024
/** 仅解析包含 token 统计字段的 JSONL 行。 */
const TOKEN_NEEDLE = '_tokens"'

interface PendingDb {
  kind: 'db'
  agentId: AgentId
  file: string
  sessionId: string
  stat: SqliteWalStat
  cursor: FileCursor | null
}

interface PendingTranscript {
  kind: 'transcript'
  agentId: AgentId
  file: string
  sessionId: string
  bytes: number
  cursor: FileCursor | null
}

interface GeminiBaseEntry {
  agentId: AgentId
  base: string
}

interface ProductRoot {
  agentId: AgentId
  root: string
}

type PendingItem = PendingDb | PendingTranscript

function pathModule(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function geminiBaseDir(env: ScanContext['env'], home: string, platform: Platform): string {
  const custom = env.ANTIGRAVITY_GEMINI_DIR?.trim()
  if (custom) return custom
  return pathModule(platform).join(home, '.gemini')
}

function extraGeminiBaseDirs(env: ScanContext['env'], platform: Platform): GeminiBaseEntry[] {
  const raw = env[AGY_EXTRA_HOMES_ENV]
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const p = pathModule(platform)
    const entries: GeminiBaseEntry[] = []
    for (const item of parsed) {
      // 兼容旧版纯路径字符串数组与新版 { agentId, home } 映射对象。
      if (typeof item === 'string') {
        const trimmed = item.trim()
        if (!trimmed) continue
        entries.push({ agentId: AGENT_ID, base: p.join(trimmed, '.gemini') })
        continue
      }
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const record = item as { agentId?: unknown; home?: unknown }
      const homeDir = typeof record.home === 'string' ? record.home.trim() : ''
      if (!homeDir) continue
      const agentId =
        typeof record.agentId === 'string' && record.agentId.trim().length > 0
          ? (record.agentId.trim() as AgentId)
          : AGENT_ID
      entries.push({ agentId, base: p.join(homeDir, '.gemini') })
    }
    return entries
  } catch {
    return []
  }
}

function dedupeKey(dir: string, platform: Platform): string {
  return platform === 'win32' ? dir.toLowerCase() : dir
}

function productRootsSync(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
): ProductRoot[] {
  const p = pathModule(platform)
  const bases: GeminiBaseEntry[] = [
    { agentId: AGENT_ID, base: geminiBaseDir(env, home, platform) },
    ...extraGeminiBaseDirs(env, platform),
  ]
  const seen = new Set<string>()
  const roots: ProductRoot[] = []
  for (const entry of bases) {
    let canonical: string
    try {
      canonical = realpathSync(entry.base)
    } catch {
      canonical = p.resolve(entry.base)
    }
    const key = dedupeKey(canonical, platform)
    if (seen.has(key)) continue
    seen.add(key)
    for (const dir of AGY_APP_DATA_DIRS) {
      roots.push({ agentId: entry.agentId, root: p.join(entry.base, dir) })
    }
  }
  return roots
}

async function productRoots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
): Promise<ProductRoot[]> {
  const p = pathModule(platform)
  const bases: GeminiBaseEntry[] = [
    { agentId: AGENT_ID, base: geminiBaseDir(env, home, platform) },
    ...extraGeminiBaseDirs(env, platform),
  ]
  const seen = new Set<string>()
  const roots: ProductRoot[] = []
  for (const entry of bases) {
    const canonical = await realpath(entry.base).catch(() => p.resolve(entry.base))
    const key = dedupeKey(canonical, platform)
    if (seen.has(key)) continue
    seen.add(key)
    for (const dir of AGY_APP_DATA_DIRS) {
      roots.push({ agentId: entry.agentId, root: p.join(entry.base, dir) })
    }
  }
  return roots
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** 将 `file://` 工作区 URI 解码为对应平台的本地绝对路径。 */
export function decodeWorkspaceUri(uri: string, platform: Platform): string | null {
  const trimmed = uri.trim()
  if (!trimmed) return null
  if (!/^file:\/\//i.test(trimmed)) return trimmed
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'file:') return null
    let pathname = decodeURIComponent(parsed.pathname)
    if (platform === 'win32') {
      if (parsed.host && parsed.host !== 'localhost') {
        return `\\\\${parsed.host}${pathname.replace(/\//g, '\\')}`
      }
      if (/^\/[a-zA-Z]:/.test(pathname)) pathname = pathname.slice(1)
      return pathname.replace(/\//g, '\\')
    }
    return pathname || null
  } catch {
    return null
  }
}

/** 解析 `conversation_summaries.workspace_uris` 列中的首个工作区目录。 */
export function parseWorkspaceUris(raw: unknown, platform: Platform): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  const text = raw.trim()
  try {
    const parsed = JSON.parse(text) as unknown
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item !== 'string') continue
        const decoded = decodeWorkspaceUri(item, platform)
        if (decoded) return decoded
      }
      return null
    }
    if (typeof parsed === 'string') return decodeWorkspaceUri(parsed, platform)
  } catch {
    // 兼容非 JSON 的单条 URI 字符串。
  }
  return decodeWorkspaceUri(text, platform)
}

interface WorkspaceMapCacheEntry {
  statSig: string
  entries: Map<string, string>
}

const WORKSPACE_MAP_CACHE_LIMIT = 16
const workspaceMapCache = new Map<string, WorkspaceMapCacheEntry>()

function touchWorkspaceMapCache(key: string, entry: WorkspaceMapCacheEntry): void {
  workspaceMapCache.delete(key)
  workspaceMapCache.set(key, entry)
  while (workspaceMapCache.size > WORKSPACE_MAP_CACHE_LIMIT) {
    const oldest = workspaceMapCache.keys().next().value
    if (oldest === undefined) break
    workspaceMapCache.delete(oldest)
  }
}

/** 扫描各产品目录的 `conversation_summaries.db`，建立会话 ID 到工作区目录的索引（按文件+WAL 签名缓存）。 */
async function readWorkspaceMap(
  roots: readonly string[],
  platform: Platform,
  log: ScanContext['log'],
): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  for (const root of roots) {
    const dbFile = path.join(root, 'conversation_summaries.db')
    const cacheKey = `${platform}\0${dbFile}`
    let info: SqliteWalStat | null
    try {
      info = await statSqliteWithWal(dbFile)
    } catch (error) {
      if (!isMissing(error)) {
        log('warn', `Could not read ${dbFile}: ${(error as Error).message}`)
      }
      continue
    }
    if (!info) {
      workspaceMapCache.delete(cacheKey)
      continue
    }
    const statSig = sqliteWalStatSignature(info)
    const cached = workspaceMapCache.get(cacheKey)
    if (cached && cached.statSig === statSig) {
      touchWorkspaceMapCache(cacheKey, cached)
      for (const [id, project] of cached.entries) {
        if (!map.has(id)) map.set(id, project)
      }
      continue
    }

    try {
      const fileEntries = await withAgySqliteReadOnly(
        dbFile,
        (db) => {
          const next = new Map<string, string>()
          const rows = db
            .prepare(
              `SELECT conversation_id, workspace_uris
               FROM conversation_summaries
               WHERE workspace_uris IS NOT NULL AND workspace_uris != ''`,
            )
            .all()
          for (const row of rows) {
            const id =
              typeof row.conversation_id === 'string'
                ? row.conversation_id.trim().toLowerCase()
                : ''
            if (!id || next.has(id)) continue
            const project = parseWorkspaceUris(row.workspace_uris, platform)
            if (project) next.set(id, project)
          }
          return next
        },
        BACKGROUND_AGY_SQLITE_OPTIONS,
      )
      if (fileEntries !== null) {
        touchWorkspaceMapCache(cacheKey, { statSig, entries: fileEntries })
        for (const [id, project] of fileEntries) {
          if (!map.has(id)) map.set(id, project)
        }
      }
    } catch (error) {
      if (!isMissing(error)) {
        log('warn', `Could not read ${dbFile}: ${(error as Error).message}`)
      }
    }
  }
  return map
}

async function safeReaddir(dir: string, log: ScanContext['log']): Promise<Dirent[] | null> {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return null
    log('warn', `Could not list ${dir}: ${(error as Error).message}`)
    return []
  }
}

interface ExtractedStep {
  stepIndex: number
  at: number
  model: string | null
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** 持久化在 `FileCursor.state` 中的 Antigravity 会话库增量游标状态。 */
interface ConversationCursorState {
  v: 1
  lastStepIdx: number
  stepCount: number
  lastGenIdx: number
  genCount: number
  lastResolvedModel: string | null
  /** 已知动态占位符映射：PLACEHOLDER -> [resolvedModel, authoritative]。 */
  placeholders: Record<string, [string, boolean]>
  /** 存在尚未解析模型的步骤或指向未落盘 gen_metadata 的步骤，下次变更时回退全量补齐。 */
  hasUnresolved: boolean
  /** 曾通过邻居推断模型，若后续新 gen_metadata 揭示出新占位符映射则回退全量校准。 */
  hasInferredSteps: boolean
  /** 上次扫描时的工作区路径，变化时回退全量以刷新历史行的 project。 */
  project: string | null
}

function parseConversationCursorState(
  raw: string | null | undefined,
): ConversationCursorState | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>
    if (obj.v !== 1) return null
    if (
      typeof obj.lastStepIdx !== 'number' ||
      !Number.isInteger(obj.lastStepIdx) ||
      typeof obj.stepCount !== 'number' ||
      !Number.isInteger(obj.stepCount) ||
      obj.stepCount < 0 ||
      typeof obj.lastGenIdx !== 'number' ||
      !Number.isInteger(obj.lastGenIdx) ||
      typeof obj.genCount !== 'number' ||
      !Number.isInteger(obj.genCount) ||
      obj.genCount < 0
    ) {
      return null
    }
    const lastResolvedModel =
      obj.lastResolvedModel === null || typeof obj.lastResolvedModel === 'string'
        ? obj.lastResolvedModel
        : null
    const project = obj.project === null || typeof obj.project === 'string' ? obj.project : null
    const placeholders: Record<string, [string, boolean]> = {}
    if (
      obj.placeholders &&
      typeof obj.placeholders === 'object' &&
      !Array.isArray(obj.placeholders)
    ) {
      for (const [k, v] of Object.entries(obj.placeholders as Record<string, unknown>)) {
        if (
          Array.isArray(v) &&
          v.length === 2 &&
          typeof v[0] === 'string' &&
          typeof v[1] === 'boolean'
        ) {
          placeholders[k] = [v[0], v[1]]
        }
      }
    }
    return {
      v: 1,
      lastStepIdx: obj.lastStepIdx,
      stepCount: obj.stepCount,
      lastGenIdx: obj.lastGenIdx,
      genCount: obj.genCount,
      lastResolvedModel,
      placeholders,
      hasUnresolved: obj.hasUnresolved === true,
      hasInferredSteps: obj.hasInferredSteps === true,
      project,
    }
  } catch {
    return null
  }
}

function mergeGenPlaceholder(
  gen: AgyProtoGenMetadata,
  placeholderMap: Map<string, string>,
  authoritative: Set<string>,
): boolean {
  const resolved = resolveAgyModelName({
    responseModel: gen.responseModel,
    model: gen.usage?.model ?? gen.model,
    extraModelEnum: gen.extraMeta.model_enum,
    displayName: gen.modelDisplayName,
  })
  if (!resolved || isAgyPlaceholderModel(resolved)) return false
  const hasResponseModel = Boolean(
    gen.responseModel?.trim() && !isAgyPlaceholderModel(gen.responseModel),
  )
  let updated = false
  for (const raw of [gen.extraMeta.model_enum, gen.model, gen.usage?.model]) {
    if (!isAgyPlaceholderModel(raw)) continue
    const key = raw!.trim().toUpperCase()
    if (!placeholderMap.has(key) || (hasResponseModel && !authoritative.has(key))) {
      if (placeholderMap.get(key) !== resolved) updated = true
      placeholderMap.set(key, resolved)
      if (hasResponseModel) authoritative.add(key)
    }
  }
  return updated
}

function serializePlaceholders(
  placeholderMap: ReadonlyMap<string, string>,
  authoritative: ReadonlySet<string>,
): Record<string, [string, boolean]> {
  const out: Record<string, [string, boolean]> = {}
  for (const [key, val] of placeholderMap) {
    out[key] = [val, authoritative.has(key)]
  }
  return out
}

interface ConversationDbReadResult {
  rows: UsageRow[]
  state: string
}

/**
 * 从单个 Antigravity 会话 `.db` 中提取归属本会话的模型请求用量行。
 * 支持基于 `cursor.state` 的 `steps.idx` / `gen_metadata.idx` 增量读取，
 * 遇到 idx 重置、表截断、非尾部插入、工作区补齐或待决步骤时自动回退全量，确保与全量结果完全一致。
 */
async function readConversationDb(
  file: string,
  agentId: AgentId,
  sessionId: string,
  project: string | null,
  fallbackAt: number,
  prevStateRaw: string | null,
): Promise<ConversationDbReadResult | null> {
  const normCid = sessionId.toLowerCase()
  const prevState = parseConversationCursorState(prevStateRaw)
  return withAgySqliteReadOnly(
    file,
    (db) => {
      let hasGenTable = true

      if (prevState !== null && prevState.project === project && !prevState.hasUnresolved) {
        const stepSummary = db
          .prepare(
            'SELECT COUNT(*) AS cnt, MAX(idx) AS maxIdx FROM steps WHERE metadata IS NOT NULL',
          )
          .get() as { cnt?: unknown; maxIdx?: unknown } | undefined
        const stepCount = Number.isFinite(Number(stepSummary?.cnt))
          ? Math.max(0, Math.trunc(Number(stepSummary?.cnt)))
          : 0
        const stepMaxIdx =
          stepSummary?.maxIdx === null || stepSummary?.maxIdx === undefined
            ? -1
            : Number.isFinite(Number(stepSummary.maxIdx))
              ? Math.trunc(Number(stepSummary.maxIdx))
              : -1

        let genCount = 0
        let genMaxIdx = -1
        try {
          const genSummary = db
            .prepare('SELECT COUNT(*) AS cnt, MAX(idx) AS maxIdx FROM gen_metadata')
            .get() as { cnt?: unknown; maxIdx?: unknown } | undefined
          genCount = Number.isFinite(Number(genSummary?.cnt))
            ? Math.max(0, Math.trunc(Number(genSummary?.cnt)))
            : 0
          genMaxIdx =
            genSummary?.maxIdx === null || genSummary?.maxIdx === undefined
              ? -1
              : Number.isFinite(Number(genSummary.maxIdx))
                ? Math.trunc(Number(genSummary.maxIdx))
                : -1
        } catch {
          // 兼容缺少 gen_metadata 表的旧库。
          hasGenTable = false
        }

        const canTryIncremental =
          stepCount >= prevState.stepCount &&
          stepMaxIdx >= prevState.lastStepIdx &&
          genCount >= prevState.genCount &&
          genMaxIdx >= prevState.lastGenIdx

        if (canTryIncremental) {
          // 库内未新增任何 step 或 gen_metadata（如仅触发 WAL checkpoint），直接零解码返回。
          if (
            stepCount === prevState.stepCount &&
            stepMaxIdx === prevState.lastStepIdx &&
            genCount === prevState.genCount &&
            genMaxIdx === prevState.lastGenIdx
          ) {
            return { rows: [], state: JSON.stringify(prevState) }
          }

          const placeholderMap = new Map<string, string>()
          const authoritative = new Set<string>()
          for (const [k, [val, auth]] of Object.entries(prevState.placeholders)) {
            placeholderMap.set(k, val)
            if (auth) authoritative.add(k)
          }

          const genMap = new Map<number, AgyProtoGenMetadata>()
          let fallbackToFull = false
          let discoveredNewPlaceholder = false

          if (hasGenTable && genCount > prevState.genCount) {
            let deltaGenCount = 0
            const genStmt = db.prepare(
              'SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC',
            )
            // 使用游标流式解码增量 protobuf，避免将所有大 blob 一次性载入内存数组。
            for (const row of genStmt.iterate(prevState.lastGenIdx)) {
              deltaGenCount++
              const idx = typeof row.idx === 'number' ? row.idx : Number(row.idx)
              if (!Number.isFinite(idx) || !row.data) continue
              const decoded = decodeAgyGenMetadata(row.data, { includeContext: false })
              if (!decoded) continue
              genMap.set(idx, decoded)
              if (mergeGenPlaceholder(decoded, placeholderMap, authoritative)) {
                discoveredNewPlaceholder = true
              }
            }
            if (deltaGenCount !== genCount - prevState.genCount) {
              fallbackToFull = true
            }
          } else if (genMaxIdx !== prevState.lastGenIdx) {
            fallbackToFull = true
          }

          // 若历史曾靠邻居推断模型而新 gen_metadata 揭示了新的占位符映射，则回退全量校准。
          if (!fallbackToFull && discoveredNewPlaceholder && prevState.hasInferredSteps) {
            fallbackToFull = true
          }

          if (!fallbackToFull) {
            const decodedSteps: ReturnType<typeof decodeAgyStepMetadata>[] = []
            const missingGenIds = new Set<number>()
            let hasMissingGen = false
            let deltaStepCount = 0

            if (stepCount > prevState.stepCount) {
              const stepStmt = db.prepare(
                'SELECT idx, step_type, metadata FROM steps WHERE idx > ? AND metadata IS NOT NULL ORDER BY idx ASC',
              )
              for (const row of stepStmt.iterate(prevState.lastStepIdx)) {
                deltaStepCount++
                const idx = typeof row.idx === 'number' ? row.idx : Number(row.idx)
                if (!Number.isFinite(idx) || !row.metadata) continue
                const meta = decodeAgyStepMetadata(row.metadata, idx)
                if (meta.originCascadeId && meta.originCascadeId !== normCid) continue
                const usage = meta.modelUsage
                if (!usage) continue
                const input = Math.max(0, usage.inputTokens)
                const output = Math.max(0, usage.outputTokens)
                const cacheRead = Math.max(0, usage.cacheReadTokens)
                if (input === 0 && output === 0 && cacheRead === 0) continue
                decodedSteps.push(meta)
                const candidateIdx = meta.genMetadataIdx ?? 0
                if (!genMap.has(candidateIdx)) {
                  if (meta.genMetadataIdx !== null && meta.genMetadataIdx > genMaxIdx) {
                    hasMissingGen = true
                  } else {
                    missingGenIds.add(candidateIdx)
                  }
                }
              }
            }

            const canUseDelta =
              deltaStepCount === stepCount - prevState.stepCount &&
              (deltaStepCount > 0 || stepMaxIdx === prevState.lastStepIdx)
            if (canUseDelta) {
              if (hasGenTable && missingGenIds.size > 0) {
                const ids = [...missingGenIds]
                const extraStmt = db.prepare(
                  `SELECT idx, data FROM gen_metadata WHERE idx IN (${ids.map(() => '?').join(', ')})`,
                )
                for (const row of extraStmt.iterate(...ids)) {
                  const idx = typeof row.idx === 'number' ? row.idx : Number(row.idx)
                  if (!Number.isFinite(idx) || !row.data) continue
                  const decoded = decodeAgyGenMetadata(row.data, { includeContext: false })
                  if (decoded) genMap.set(idx, decoded)
                }
              }

              const extracted: ExtractedStep[] = decodedSteps.map((meta) => {
                const usage = meta.modelUsage!
                const gen = matchAgyStepGenMetadata(meta, (genIdx) => genMap.get(genIdx))
                const rawModel = resolveAgyModelName({
                  responseModel: gen?.responseModel,
                  model: usage.model ?? meta.generatorModel ?? gen?.model,
                  extraModelEnum: gen?.extraMeta.model_enum,
                  displayName: gen?.modelDisplayName,
                  placeholderMap,
                })
                const at =
                  meta.finishedGeneratingAtMs ??
                  meta.completedAtMs ??
                  meta.createdAtMs ??
                  fallbackAt
                return {
                  stepIndex: meta.stepIndex,
                  at,
                  model: rawModel ? normalizeModel(rawModel) : null,
                  input: Math.max(0, usage.inputTokens),
                  output: Math.max(0, usage.outputTokens),
                  cacheRead: Math.max(0, usage.cacheReadTokens),
                  cacheWrite: 0,
                }
              })

              const built = toUsageRowsWithStats(
                extracted,
                agentId,
                normCid,
                project,
                prevState.lastResolvedModel,
              )
              const nextState: ConversationCursorState = {
                v: 1,
                lastStepIdx: stepMaxIdx,
                stepCount,
                lastGenIdx: genMaxIdx,
                genCount,
                lastResolvedModel: built.lastResolvedModel ?? prevState.lastResolvedModel,
                placeholders: serializePlaceholders(placeholderMap, authoritative),
                hasUnresolved: hasMissingGen || built.hasUnresolved,
                hasInferredSteps: prevState.hasInferredSteps || built.hasInferredSteps,
                project,
              }
              return { rows: built.rows, state: JSON.stringify(nextState) }
            }
          }
        }
      }

      // 全量扫描路径（首次导入，或发生 idx 重置/表截断/待决补齐/工作区变更），使用游标流式迭代避免全表 blob 堆积内存。
      const genMap = new Map<number, AgyProtoGenMetadata>()
      const placeholderMap = new Map<string, string>()
      const authoritative = new Set<string>()
      let fullGenCount = 0
      let fullGenMaxIdx = -1
      if (hasGenTable) {
        try {
          const genStmt = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC')
          for (const row of genStmt.iterate()) {
            fullGenCount++
            const idx = typeof row.idx === 'number' ? row.idx : Number(row.idx)
            if (Number.isFinite(idx) && idx > fullGenMaxIdx) fullGenMaxIdx = Math.trunc(idx)
            if (!Number.isFinite(idx) || !row.data) continue
            const decoded = decodeAgyGenMetadata(row.data, { includeContext: false })
            if (!decoded) continue
            genMap.set(idx, decoded)
            mergeGenPlaceholder(decoded, placeholderMap, authoritative)
          }
        } catch {
          // 兼容缺少 gen_metadata 表的旧库。
        }
      }

      const stepStmt = db.prepare(
        'SELECT idx, step_type, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC',
      )
      let fullStepCount = 0
      let fullStepMaxIdx = -1
      const extracted: ExtractedStep[] = []
      let hasMissingGen = false

      for (const row of stepStmt.iterate()) {
        fullStepCount++
        const idx = typeof row.idx === 'number' ? row.idx : Number(row.idx)
        if (Number.isFinite(idx) && idx > fullStepMaxIdx) fullStepMaxIdx = Math.trunc(idx)
        if (!Number.isFinite(idx) || !row.metadata) continue
        const meta = decodeAgyStepMetadata(row.metadata, idx)
        // Skip steps cloned from a parent or side conversation to avoid double counting.
        if (meta.originCascadeId && meta.originCascadeId !== normCid) continue

        const usage = meta.modelUsage
        if (!usage) continue
        const input = Math.max(0, usage.inputTokens)
        const output = Math.max(0, usage.outputTokens)
        const cacheRead = Math.max(0, usage.cacheReadTokens)
        if (input === 0 && output === 0 && cacheRead === 0) continue

        if (meta.genMetadataIdx !== null && meta.genMetadataIdx > fullGenMaxIdx) {
          hasMissingGen = true
        }

        const gen = matchAgyStepGenMetadata(meta, (genIdx) => genMap.get(genIdx))

        const rawModel = resolveAgyModelName({
          responseModel: gen?.responseModel,
          model: usage.model ?? meta.generatorModel ?? gen?.model,
          extraModelEnum: gen?.extraMeta.model_enum,
          displayName: gen?.modelDisplayName,
          placeholderMap,
        })

        const at =
          meta.finishedGeneratingAtMs ?? meta.completedAtMs ?? meta.createdAtMs ?? fallbackAt

        extracted.push({
          stepIndex: meta.stepIndex,
          at,
          model: rawModel ? normalizeModel(rawModel) : null,
          input,
          output,
          cacheRead,
          cacheWrite: 0,
        })
      }

      const built = toUsageRowsWithStats(extracted, agentId, normCid, project, null)
      const nextState: ConversationCursorState = {
        v: 1,
        lastStepIdx: fullStepMaxIdx,
        stepCount: fullStepCount,
        lastGenIdx: fullGenMaxIdx,
        genCount: fullGenCount,
        lastResolvedModel: built.lastResolvedModel,
        placeholders: serializePlaceholders(placeholderMap, authoritative),
        hasUnresolved: hasMissingGen || built.hasUnresolved,
        hasInferredSteps: built.hasInferredSteps,
        project,
      }
      return { rows: built.rows, state: JSON.stringify(nextState) }
    },
    BACKGROUND_AGY_SQLITE_OPTIONS,
  )
}

function isResolvedUsageModel(model: string | null): model is string {
  return Boolean(model && !isAgyPlaceholderModel(model))
}

function toUsageRowsWithStats(
  steps: readonly ExtractedStep[],
  agentId: AgentId,
  normCid: string,
  project: string | null,
  seedPrevModel: string | null,
): {
  rows: UsageRow[]
  lastResolvedModel: string | null
  hasUnresolved: boolean
  hasInferredSteps: boolean
} {
  // 对缺失或未解析的占位符模型（如 CHECKPOINT），优先向左继承（含增量前缀的最后一个已解析模型），再向右推断。
  const models = steps.map((s) => s.model)
  let hasUnresolved = false
  let hasInferredSteps = false
  let lastResolvedModel: string | null = null

  for (let i = 0; i < models.length; i++) {
    if (isResolvedUsageModel(models[i]!)) {
      lastResolvedModel = models[i]!
      continue
    }
    let inferred: string | null = null
    for (let prev = i - 1; prev >= 0; prev--) {
      if (isResolvedUsageModel(models[prev]!)) {
        inferred = models[prev]!
        break
      }
    }
    if (!inferred && isResolvedUsageModel(seedPrevModel)) {
      inferred = seedPrevModel
    }
    if (!inferred) {
      for (let next = i + 1; next < models.length; next++) {
        if (isResolvedUsageModel(models[next]!)) {
          inferred = models[next]!
          break
        }
      }
    }
    if (inferred) {
      models[i] = inferred
      hasInferredSteps = true
      lastResolvedModel = inferred
    } else {
      hasUnresolved = true
    }
  }

  const rows = steps.map((step, i): UsageRow => ({
    key: `antigravity:${normCid}:${step.stepIndex}`,
    source: 'log',
    agentId,
    sessionId: normCid,
    project,
    model: models[i] ?? '',
    at: step.at,
    input: step.input,
    // Antigravity 的 outputTokens 已包含思考 token，reasoning 保持 null 以避免 rowTotal 重复计算。
    output: step.output,
    reasoning: null,
    cacheRead: step.cacheRead,
    cacheWrite: step.cacheWrite,
    cacheWrite1h: 0,
    turn: 0,
  }))
  return { rows, lastResolvedModel, hasUnresolved, hasInferredSteps }
}

function toUsageRows(
  steps: readonly ExtractedStep[],
  agentId: AgentId,
  normCid: string,
  project: string | null,
): UsageRow[] {
  return toUsageRowsWithStats(steps, agentId, normCid, project, null).rows
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

/** 回退读取 `transcript.jsonl`（用于加密 `.pb` 或尚未建库的会话）。 */
async function readTranscriptFallback(
  item: PendingTranscript,
  project: string | null,
  signal: AbortSignal,
): Promise<{ rows: UsageRow[]; cursor: FileCursor }> {
  const log = await openLog(item.file)
  const start = await resumeOffset(log.source, item.cursor)
  const fallbackAt = Number(log.mtimeNs / 1_000_000n)
  const extracted: ExtractedStep[] = []
  let lineIndex = 0

  const offset = await eachLine(
    log.source,
    start,
    (text) => {
      let record: Record<string, unknown>
      try {
        const parsed = JSON.parse(text) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
        record = parsed as Record<string, unknown>
      } catch {
        return
      }
      const input = nonNegInt(record.input_tokens)
      const output = nonNegInt(record.output_tokens)
      const cacheRead = nonNegInt(record.cache_read_tokens)
      const cacheWrite =
        nonNegInt(record.cache_write_tokens) || nonNegInt(record.cache_creation_tokens)
      if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return

      const stepIndex =
        typeof record.step_index === 'number' && Number.isFinite(record.step_index)
          ? Math.trunc(record.step_index)
          : lineIndex++
      const rawModel = resolveAgyModelName({
        responseModel: typeof record.response_model === 'string' ? record.response_model : null,
        model: typeof record.model === 'string' ? record.model : null,
        displayName:
          typeof record.model_display_name === 'string' ? record.model_display_name : null,
      })
      const atRaw =
        typeof record.created_at === 'string' ? Date.parse(record.created_at) : Number.NaN

      extracted.push({
        stepIndex,
        at: Number.isFinite(atRaw) ? atRaw : fallbackAt,
        model: rawModel ? normalizeModel(rawModel) : null,
        input,
        output,
        cacheRead,
        cacheWrite,
      })
    },
    { contains: TOKEN_NEEDLE, signal },
  )

  return {
    rows: toUsageRows(extracted, item.agentId, item.sessionId.toLowerCase(), project),
    cursor: {
      id: item.file,
      agentId: item.agentId,
      size: log.size,
      mtimeNs: log.mtimeNs,
      offset,
      tail: await tailHash(log.source, offset),
      state: null,
    },
  }
}

export const antigravityReader: LogReader = {
  agentId: AGENT_ID,

  locations(env, home) {
    const p = pathModule(process.platform)
    const roots = productRootsSync(env, home, process.platform)
    const existing = roots
      .map((entry) => p.join(entry.root, 'conversations'))
      .filter((dir) => existsSync(dir))
    if (existing.length > 0) return existing
    const base = geminiBaseDir(env, home, process.platform)
    return [
      p.join(base, DEFAULT_AGY_APP_DATA_DIR, 'conversations'),
      p.join(base, IDE_AGY_APP_DATA_DIR, 'conversations'),
    ]
  },

  async scan(context) {
    const roots = await productRoots(context.env, context.home, context.platform)
    let foundAnyRoot = false
    const pending: PendingItem[] = []
    const readyDbSessions = new Set<string>()

    // 1. 收集各产品目录下已就绪的 conversations/*.db 文件。
    for (const { agentId, root } of roots) {
      const convDir = path.join(root, 'conversations')
      const entries = await safeReaddir(convDir, context.log)
      if (entries !== null) foundAnyRoot = true
      if (!entries) continue

      for (const entry of entries) {
        if (entry.isDirectory()) continue
        const match = SESSION_DB_RE.exec(entry.name)
        if (!match?.[1]) continue
        const sessionId = match[1].toLowerCase()
        const file = path.join(convDir, entry.name)
        if (!isSqliteReadyForRead(file)) continue
        readyDbSessions.add(sessionId)

        const info = await statSqliteWithWal(file)
        if (!info) continue
        const cursor = context.cursor(file)
        // 若目录归属的 agentId 发生变化，忽略旧游标以重新归属历史行。
        const effectiveCursor = cursor && cursor.agentId === agentId ? cursor : null
        if (unchanged(effectiveCursor, info.size, info.mtimeNs)) continue
        pending.push({ kind: 'db', agentId, file, sessionId, stat: info, cursor: effectiveCursor })
      }
    }

    // 2. 对没有可用 `.db` 的会话，检查 brain/<id>/.system_generated/logs/transcript.jsonl 回退源。
    for (const { agentId, root } of roots) {
      const brainDir = path.join(root, 'brain')
      const entries = await safeReaddir(brainDir, context.log)
      if (entries !== null) foundAnyRoot = true
      if (!entries) continue

      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
        if (!SESSION_UUID_RE.test(entry.name)) continue
        const sessionId = entry.name.toLowerCase()
        if (readyDbSessions.has(sessionId)) continue

        const file = path.join(
          brainDir,
          entry.name,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        )
        let info
        try {
          info = await stat(file, { bigint: true })
        } catch {
          continue
        }
        if (!info.isFile()) continue
        const size = Number(info.size)
        if (size <= 0 || size > MAX_TRANSCRIPT_BYTES) continue
        const cursor = context.cursor(file)
        const effectiveCursor = cursor && cursor.agentId === agentId ? cursor : null
        if (unchanged(effectiveCursor, size, info.mtimeNs)) continue
        const bytes =
          effectiveCursor && effectiveCursor.offset <= size ? size - effectiveCursor.offset : size
        pending.push({
          kind: 'transcript',
          agentId,
          file,
          sessionId,
          bytes,
          cursor: effectiveCursor,
        })
      }
    }

    if (!foundAnyRoot) return false

    const totalBytes = pending.reduce(
      (sum, item) => sum + (item.kind === 'db' ? item.stat.bytes : item.bytes),
      0,
    )
    context.plan(pending.length, totalBytes)
    if (pending.length === 0) return true

    const workspaces = await readWorkspaceMap(
      roots.map((entry) => entry.root),
      context.platform,
      context.log,
    )

    for (const item of pending) {
      if (context.signal.aborted) break
      const project = workspaces.get(item.sessionId) ?? null
      const accountedBytes = item.kind === 'db' ? item.stat.bytes : item.bytes
      try {
        if (item.kind === 'db') {
          const fallbackAt = Number(item.stat.mtimeNs / 1_000_000n)
          const read = await readConversationDb(
            item.file,
            item.agentId,
            item.sessionId,
            project,
            fallbackAt,
            item.cursor?.state ?? null,
          )
          if (read !== null) {
            context.commit(read.rows, {
              id: item.file,
              agentId: item.agentId,
              size: item.stat.size,
              mtimeNs: item.stat.mtimeNs,
              offset: item.stat.size,
              tail: null,
              state: read.state,
            })
          }
        } else {
          const { rows, cursor } = await readTranscriptFallback(item, project, context.signal)
          if (!context.signal.aborted) context.commit(rows, cursor)
        }
      } catch (error) {
        if (!isMissing(error) && !context.signal.aborted) {
          context.log('warn', `Could not read ${item.file}: ${(error as Error).message}`)
        }
      }
      context.done(accountedBytes)
      // 每处理完一个会话库让出一次事件循环，防止多账号大库连续同步饿死 usage worker 的实时汇总查询。
      await new Promise<void>((resolve) => setImmediate(resolve))
    }

    return true
  },
}
