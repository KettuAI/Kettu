// Antigravity (Desktop / IDE / CLI) 本地用量日志读取器。
// 只读扫描各产品目录下的 `conversations/*.db`（SQLite + WAL）与 `conversation_summaries.db`，
// 当 `.db` 缺失或尚未就绪时安全回退读取 `brain/<id>/.system_generated/logs/transcript.jsonl`。
// 仅提取 token 数、模型、时间、会话 ID 与工作区路径，不读取对话正文。

import { existsSync, readdirSync, realpathSync, type Dirent } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId, TokenTotals } from '@shared/thread'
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
  isSafeAgyAppDataDir,
  isSafeAgySessionId,
} from '../../acp/agy-store'
import { normalizeLocalPath, pathKey } from '../../paths'
import { FailedReads } from '../failed-reads'
import { eachLine, openLog, resumeOffset, tailHash, unchanged, type OpenedLog } from '../lines'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ScanContext,
  type UsageRow,
  type UsageSource,
} from '../model'
import { keepsNewer } from '../rows'
import { StepProgress, stepTime } from './antigravity-progress'

const AGENT_ID = 'antigravity'
/**
 * JSON-encoded array of isolated Antigravity agent home folders passed by the agent host so
 * usage scanning covers both `~/.gemini` and every added `antigravity~*` folder.
 */
export const AGY_EXTRA_HOMES_ENV = 'KETTU_ANTIGRAVITY_EXTRA_HOMES'
const SESSION_DB_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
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

function canResolveOnCurrentOs(platform: Platform): boolean {
  return (platform === 'win32') === (process.platform === 'win32')
}

/**
 * Normalizes a canonical path into a deduplication key: strips Windows extended-length prefixes,
 * normalizes separators, trims trailing slashes, and folds case on `win32` and `darwin`.
 */
function canonicalPathKey(target: string, platform: Platform): string {
  const key = pathKey(target, platform)
  return platform === 'win32' || platform === 'darwin' ? key.toLowerCase() : key
}

/**
 * Resolves symlinks on the deepest existing ancestor of `rawPath` synchronously, then rejoins any
 * missing trailing segments so aliased folders deduplicate even before creation.
 */
function resolveCanonicalSync(rawPath: string, platform: Platform): string {
  const p = pathModule(platform)
  const resolved = p.resolve(rawPath)
  if (!canResolveOnCurrentOs(platform)) return resolved
  const realpathFn = realpathSync.native ?? realpathSync
  const tail: string[] = []
  let current = resolved
  for (;;) {
    try {
      const real = realpathFn(current)
      return tail.length === 0 ? real : p.join(real, ...tail.reverse())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return resolved
      const parent = p.dirname(current)
      if (parent === current) return resolved
      tail.push(p.basename(current))
      current = parent
    }
  }
}

/** Async counterpart of `resolveCanonicalSync` for usage scanning. */
async function resolveCanonical(rawPath: string, platform: Platform): Promise<string> {
  const p = pathModule(platform)
  const resolved = p.resolve(rawPath)
  if (!canResolveOnCurrentOs(platform)) return resolved
  const tail: string[] = []
  let current = resolved
  for (;;) {
    try {
      const real = await realpath(current)
      return tail.length === 0 ? real : p.join(real, ...tail.reverse())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return resolved
      const parent = p.dirname(current)
      if (parent === current) return resolved
      tail.push(p.basename(current))
      current = parent
    }
  }
}

function dedupePathsSync(paths: readonly string[], platform: Platform): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const target of paths) {
    const key = canonicalPathKey(resolveCanonicalSync(target, platform), platform)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(target)
  }
  return out
}

/** Auto-discovers third-party isolated Antigravity ACP roots (e.g. T3 Code). */
function thirdPartyRootsSync(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
): ProductRoot[] {
  const p = pathModule(platform)
  const t3Home = env.T3CODE_HOME?.trim()
    ? p.resolve(home, env.T3CODE_HOME.trim())
    : p.join(home, '.t3')
  const t3AgyRoot = p.join(t3Home, 'userdata', 'providers', 'antigravity')
  const out: ProductRoot[] = []
  try {
    for (const entry of readdirSync(t3AgyRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const candidate = p.join(t3AgyRoot, entry.name, 'antigravity-acp')
      if (existsSync(candidate)) out.push({ agentId: AGENT_ID, root: candidate })
    }
  } catch {
    // Missing or unreadable third-party folder is ignored.
  }
  return out
}

async function thirdPartyRoots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
): Promise<ProductRoot[]> {
  const p = pathModule(platform)
  const t3Home = env.T3CODE_HOME?.trim()
    ? p.resolve(home, env.T3CODE_HOME.trim())
    : p.join(home, '.t3')
  const t3AgyRoot = p.join(t3Home, 'userdata', 'providers', 'antigravity')
  const out: ProductRoot[] = []
  let entries: Dirent[]
  try {
    entries = await readdir(t3AgyRoot, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const candidate = p.join(t3AgyRoot, entry.name, 'antigravity-acp')
    if (existsSync(candidate)) out.push({ agentId: AGENT_ID, root: candidate })
  }
  return out
}

/**
 * Expands user-configured custom Antigravity scan paths:
 * - direct `conversations/` or `brain/` directory -> its parent root;
 * - single isolated root containing `conversations/` or `brain/` -> itself;
 * - `.gemini`-like parent directory -> its `antigravity*` / `AGY_APP_DATA_DIRS` subdirectories.
 */
function expandExtraRootsSync(
  extraPaths: readonly string[] | undefined,
  home: string,
  platform: Platform,
): ProductRoot[] {
  const p = pathModule(platform)
  const out: ProductRoot[] = []
  for (const raw of extraPaths ?? []) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const resolved = p.resolve(home, trimmed)
    const base = p.basename(resolved).toLowerCase()
    if (base === 'conversations' || base === 'brain') {
      out.push({ agentId: AGENT_ID, root: p.dirname(resolved) })
      continue
    }
    if (existsSync(p.join(resolved, 'conversations')) || existsSync(p.join(resolved, 'brain'))) {
      out.push({ agentId: AGENT_ID, root: resolved })
      continue
    }
    let matchedChild = false
    try {
      for (const entry of readdirSync(resolved, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
        const child = p.join(resolved, entry.name)
        if (
          entry.name.toLowerCase().startsWith('antigravity') ||
          existsSync(p.join(child, 'conversations')) ||
          existsSync(p.join(child, 'brain'))
        ) {
          out.push({ agentId: AGENT_ID, root: child })
          matchedChild = true
        }
      }
    } catch {
      // Fall through to treat as a single root candidate.
    }
    if (!matchedChild) out.push({ agentId: AGENT_ID, root: resolved })
  }
  return out
}

function dedupeProductRootsSync(roots: readonly ProductRoot[], platform: Platform): ProductRoot[] {
  const seen = new Set<string>()
  const out: ProductRoot[] = []
  for (const item of roots) {
    const key = canonicalPathKey(resolveCanonicalSync(item.root, platform), platform)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

async function dedupeProductRoots(
  roots: readonly ProductRoot[],
  platform: Platform,
): Promise<ProductRoot[]> {
  const seen = new Set<string>()
  const out: ProductRoot[] = []
  for (const item of roots) {
    const key = canonicalPathKey(await resolveCanonical(item.root, platform), platform)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

function productRootsSync(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): ProductRoot[] {
  const p = pathModule(platform)
  const bases: GeminiBaseEntry[] = [
    { agentId: AGENT_ID, base: geminiBaseDir(env, home, platform) },
    ...extraGeminiBaseDirs(env, platform),
  ]
  const rawRoots: ProductRoot[] = []
  for (const entry of bases) {
    for (const dir of AGY_APP_DATA_DIRS) {
      rawRoots.push({ agentId: entry.agentId, root: p.join(entry.base, dir) })
    }
  }
  rawRoots.push(...thirdPartyRootsSync(env, home, platform))
  rawRoots.push(...expandExtraRootsSync(extraPaths, home, platform))
  return dedupeProductRootsSync(rawRoots, platform)
}

async function productRoots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): Promise<ProductRoot[]> {
  const p = pathModule(platform)
  const bases: GeminiBaseEntry[] = [
    { agentId: AGENT_ID, base: geminiBaseDir(env, home, platform) },
    ...extraGeminiBaseDirs(env, platform),
  ]
  const rawRoots: ProductRoot[] = []
  for (const entry of bases) {
    for (const dir of AGY_APP_DATA_DIRS) {
      rawRoots.push({ agentId: entry.agentId, root: p.join(entry.base, dir) })
    }
  }
  rawRoots.push(...(await thirdPartyRoots(env, home, platform)))
  rawRoots.push(...expandExtraRootsSync(extraPaths, home, platform))
  return dedupeProductRoots(rawRoots, platform)
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** 将 `file://` 工作区 URI 解码为对应平台的本地绝对路径。 */
export function decodeWorkspaceUri(uri: string, platform: Platform): string | null {
  const trimmed = uri.trim()
  if (!trimmed) return null
  const normalized = normalizeLocalPath(trimmed, platform)
  if (/^file:\/\//i.test(normalized)) return null
  return normalized || null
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

/**
 * 生成 Antigravity 子代理写入 `source = 'kettu'` 的确定性幂等主键。
 * - 不以 `ob:` 开头，避免干扰 `UsageDb.sessionTurnUsage` 的 `ob:<sessionId>:` 前缀扫描；
 * - 与 `source = 'log'` 的 `antigravity:<cid>:<stepIndex>` 隔离，避免双源主键互相覆盖；
 * - 按 `(agentId, sessionId, stepIndex)` 唯一确定，保证多轮唤醒、重复扫描与重启后 100% 幂等去重。
 */
export function agySubagentUsageKey(
  agentId: AgentId,
  sessionId: string,
  stepIndex: number,
): string {
  return `ob-sub:${agentId}:${sessionId.toLowerCase()}:${stepIndex}`
}

const defaultLogRowKey = (normCid: string, stepIndex: number): string =>
  `antigravity:${normCid}:${stepIndex}`

const MAX_WORKSPACE_INHERIT_DEPTH = 16

/** 扫描各产品目录的 `conversation_summaries.db`，建立会话 ID 到工作区目录的索引（按文件+WAL 签名缓存，子代理缺省工作区沿父链继承）。 */
export async function readWorkspaceMap(
  roots: readonly string[],
  platform: Platform,
  log: ScanContext['log'],
): Promise<Map<string, string>> {
  const p = pathModule(platform)
  const map = new Map<string, string>()
  const seenDbFiles = new Set<string>()
  for (const root of roots) {
    const dbFile = p.join(root, 'conversation_summaries.db')
    const dbKey = canonicalPathKey(await resolveCanonical(dbFile, platform), platform)
    if (seenDbFiles.has(dbKey)) continue
    seenDbFiles.add(dbKey)
    const cacheKey = `${platform}\0${dbKey}`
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
          const parents = new Map<string, string>()
          let rows: Record<string, unknown>[]
          try {
            rows = db
              .prepare(
                `SELECT conversation_id, workspace_uris, parent_conversation_id
                 FROM conversation_summaries`,
              )
              .all() as Record<string, unknown>[]
          } catch {
            // 兼容缺少 parent_conversation_id 列的最小 schema 或旧库。
            rows = db
              .prepare(
                `SELECT conversation_id, workspace_uris
                 FROM conversation_summaries
                 WHERE workspace_uris IS NOT NULL AND workspace_uris != ''`,
              )
              .all() as Record<string, unknown>[]
          }
          for (const row of rows) {
            const id =
              typeof row.conversation_id === 'string'
                ? row.conversation_id.trim().toLowerCase()
                : ''
            if (!id) continue
            if (!next.has(id)) {
              const project = parseWorkspaceUris(row.workspace_uris, platform)
              if (project) next.set(id, project)
            }
            const parentId =
              typeof row.parent_conversation_id === 'string'
                ? row.parent_conversation_id.trim().toLowerCase()
                : ''
            if (parentId && parentId !== id && !parents.has(id)) {
              parents.set(id, parentId)
            }
          }
          // 补充读取 conversation_parents 表，覆盖仅写入该表的父子关系。
          try {
            const linked = db
              .prepare('SELECT conversation_id, parent_id FROM conversation_parents')
              .all() as Record<string, unknown>[]
            for (const row of linked) {
              const id =
                typeof row.conversation_id === 'string'
                  ? row.conversation_id.trim().toLowerCase()
                  : ''
              const parentId =
                typeof row.parent_id === 'string' ? row.parent_id.trim().toLowerCase() : ''
              if (id && parentId && parentId !== id && !parents.has(id)) {
                parents.set(id, parentId)
              }
            }
          } catch {
            // 旧库不含 conversation_parents 表时静默忽略。
          }
          // 子代理自身缺少 workspace_uris 时沿父链向上继承工作区（带环路检测）。
          for (const id of parents.keys()) {
            if (next.has(id)) continue
            const visited = new Set<string>([id])
            let cur = parents.get(id)
            for (
              let depth = 0;
              cur && depth < MAX_WORKSPACE_INHERIT_DEPTH && !visited.has(cur);
              depth++
            ) {
              const inherited = next.get(cur)
              if (inherited) {
                next.set(id, inherited)
                break
              }
              visited.add(cur)
              cur = parents.get(cur)
            }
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
  /** 思考输出 token（已包含在 output 中，仅用于 TokenTotals.thought，不写入 UsageRow.reasoning）。 */
  thinking: number | null
  cacheRead: number
  cacheWrite: number
}

interface UsageRowBuildOptions {
  source?: UsageSource
  keyOf?: (normCid: string, stepIndex: number) => string
}

/** 持久化在 `FileCursor.state` 中的 Antigravity 会话库增量游标状态。 */
interface ConversationCursorState {
  /** Version 1 went past steps still waiting for their usage (#9935), so its files are read again. */
  v: 2
  /** The last step before the first one still waiting for its usage. */
  lastStepIdx: number
  /** Steps with metadata up to `lastStepIdx`. */
  stepCount: number
  /** All steps with metadata, those after `lastStepIdx` too. */
  totalSteps: number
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

/** Whether a cursor of any version found steps, so the session's usage comes from its database. */
function cursorHasSteps(raw: string | null | undefined): boolean {
  if (!raw) return false
  try {
    const state = JSON.parse(raw) as { stepCount?: unknown; totalSteps?: unknown } | null
    return Number(state?.totalSteps ?? state?.stepCount) > 0
  } catch {
    return false
  }
}

function parseConversationCursorState(
  raw: string | null | undefined,
): ConversationCursorState | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>
    if (obj.v !== 2) return null
    if (
      typeof obj.lastStepIdx !== 'number' ||
      !Number.isInteger(obj.lastStepIdx) ||
      typeof obj.stepCount !== 'number' ||
      !Number.isInteger(obj.stepCount) ||
      obj.stepCount < 0 ||
      typeof obj.totalSteps !== 'number' ||
      !Number.isInteger(obj.totalSteps) ||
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
      v: 2,
      lastStepIdx: obj.lastStepIdx,
      stepCount: obj.stepCount,
      totalSteps: obj.totalSteps,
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
  steps: ExtractedStep[]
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
  buildOptions?: UsageRowBuildOptions,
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
            return { rows: [], steps: [], state: JSON.stringify(prevState) }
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
            const progress = new StepProgress(
              normCid,
              { idx: prevState.lastStepIdx, count: prevState.stepCount },
              fallbackAt,
            )

            if (stepCount > prevState.stepCount) {
              const stepStmt = db.prepare(
                'SELECT idx, step_type, metadata FROM steps WHERE idx > ? AND metadata IS NOT NULL ORDER BY idx ASC',
              )
              for (const row of stepStmt.iterate(prevState.lastStepIdx)) {
                deltaStepCount++
                const idx = typeof row.idx === 'number' ? row.idx : Number(row.idx)
                if (!Number.isFinite(idx)) continue
                const meta = row.metadata ? decodeAgyStepMetadata(row.metadata, idx) : null
                if (!progress.pass(idx, row.step_type, meta) || !meta) continue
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
                const at = stepTime(meta, fallbackAt)
                const thinking =
                  usage.thinkingOutputTokens ?? gen?.usage?.thinkingOutputTokens ?? null
                return {
                  stepIndex: meta.stepIndex,
                  at,
                  model: rawModel ? normalizeModel(rawModel) : null,
                  input: Math.max(0, usage.inputTokens),
                  output: Math.max(0, usage.outputTokens),
                  thinking: thinking !== null && thinking > 0 ? Math.trunc(thinking) : null,
                  cacheRead: Math.max(0, usage.cacheReadTokens),
                  cacheWrite: 0,
                }
              })

              const resume = progress.resume
              const built = toUsageRowsWithStats(
                extracted,
                agentId,
                normCid,
                project,
                prevState.lastResolvedModel,
                buildOptions,
                resume.used,
              )
              const nextState: ConversationCursorState = {
                v: 2,
                lastStepIdx: resume.idx,
                stepCount: resume.count,
                totalSteps: stepCount,
                lastGenIdx: genMaxIdx,
                genCount,
                lastResolvedModel: built.lastResolvedModel ?? prevState.lastResolvedModel,
                placeholders: serializePlaceholders(placeholderMap, authoritative),
                hasUnresolved: hasMissingGen || built.hasUnresolved,
                hasInferredSteps: prevState.hasInferredSteps || built.hasInferredSteps,
                project,
              }
              return { rows: built.rows, steps: extracted, state: JSON.stringify(nextState) }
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
      const progress = new StepProgress(normCid, { idx: -1, count: 0 }, fallbackAt)
      const extracted: ExtractedStep[] = []
      let hasMissingGen = false

      for (const row of stepStmt.iterate()) {
        fullStepCount++
        const idx = typeof row.idx === 'number' ? row.idx : Number(row.idx)
        if (!Number.isFinite(idx)) continue
        const meta = row.metadata ? decodeAgyStepMetadata(row.metadata, idx) : null
        if (!progress.pass(idx, row.step_type, meta) || !meta) continue
        const usage = meta.modelUsage!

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

        const at = stepTime(meta, fallbackAt)

        const thinking = usage.thinkingOutputTokens ?? gen?.usage?.thinkingOutputTokens ?? null

        extracted.push({
          stepIndex: meta.stepIndex,
          at,
          model: rawModel ? normalizeModel(rawModel) : null,
          input: Math.max(0, usage.inputTokens),
          output: Math.max(0, usage.outputTokens),
          thinking: thinking !== null && thinking > 0 ? Math.trunc(thinking) : null,
          cacheRead: Math.max(0, usage.cacheReadTokens),
          cacheWrite: 0,
        })
      }

      const resume = progress.resume
      const built = toUsageRowsWithStats(
        extracted,
        agentId,
        normCid,
        project,
        null,
        buildOptions,
        resume.used,
      )
      const nextState: ConversationCursorState = {
        v: 2,
        lastStepIdx: resume.idx,
        stepCount: resume.count,
        totalSteps: fullStepCount,
        lastGenIdx: fullGenMaxIdx,
        genCount: fullGenCount,
        lastResolvedModel: built.lastResolvedModel,
        placeholders: serializePlaceholders(placeholderMap, authoritative),
        hasUnresolved: hasMissingGen || built.hasUnresolved,
        hasInferredSteps: built.hasInferredSteps,
        project,
      }
      return { rows: built.rows, steps: extracted, state: JSON.stringify(nextState) }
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
  options?: UsageRowBuildOptions,
  /** How many of `steps` the next scan does not read again; its models continue from there. */
  settled = steps.length,
): {
  rows: UsageRow[]
  lastResolvedModel: string | null
  hasUnresolved: boolean
  hasInferredSteps: boolean
} {
  const source = options?.source ?? 'log'
  const keyOf = options?.keyOf ?? defaultLogRowKey
  // 对缺失或未解析的占位符模型（如 CHECKPOINT），优先向左继承（含增量前缀的最后一个已解析模型），再向右推断。
  const models = steps.map((s) => s.model)
  let hasUnresolved = false
  let hasInferredSteps = false
  let lastResolvedModel: string | null = null

  for (let i = 0; i < models.length; i++) {
    if (isResolvedUsageModel(models[i]!)) {
      if (i < settled) lastResolvedModel = models[i]!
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
      if (i < settled) lastResolvedModel = inferred
    } else {
      hasUnresolved = true
    }
  }

  const rows = steps.map((step, i): UsageRow => ({
    key: keyOf(normCid, step.stepIndex),
    source,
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
  options?: UsageRowBuildOptions,
): UsageRow[] {
  return toUsageRowsWithStats(steps, agentId, normCid, project, null, options).rows
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

function nonNegIntOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null
}

/** 按主键用 `keepsNewer` 合并同一步骤的重复条目，并汇总出与入库行严格一致的 TokenTotals。 */
function dedupeRowsAndSummarize(
  rows: readonly UsageRow[],
  steps: readonly ExtractedStep[],
): { rows: UsageRow[]; totals: TokenTotals | null } {
  const best = new Map<string, { row: UsageRow; thinking: number | null }>()
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const thinking = steps[i]?.thinking ?? null
    const existing = best.get(row.key)
    if (!existing) {
      best.set(row.key, { row, thinking })
      continue
    }
    if (keepsNewer(existing.row, row)) {
      best.set(row.key, { row, thinking: thinking ?? existing.thinking })
    } else if (existing.thinking === null && thinking !== null) {
      existing.thinking = thinking
    }
  }
  const deduped: UsageRow[] = []
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let thought = 0
  let hasThought = false
  for (const item of best.values()) {
    deduped.push(item.row)
    input += item.row.input
    output += item.row.output
    cacheRead += item.row.cacheRead
    cacheWrite += item.row.cacheWrite
    if (item.thinking !== null && item.thinking > 0) {
      thought += item.thinking
      hasThought = true
    }
  }
  const total = input + output + cacheRead + cacheWrite
  return {
    rows: deduped,
    totals:
      total > 0
        ? {
            total,
            input,
            output,
            thought: hasThought ? thought : null,
            cacheRead: cacheRead > 0 ? cacheRead : null,
            cacheWrite: cacheWrite > 0 ? cacheWrite : null,
          }
        : null,
  }
}

/** 持久化在 `FileCursor.state` 中的 Antigravity `transcript.jsonl` 回退增量游标状态。 */
interface TranscriptCursorState {
  v: 1
  nextLineIndex: number
  lastResolvedModel: string | null
  /** 存在尚未解析模型的步骤；一旦后续增量行提供真实模型则回退全量补齐。 */
  hasUnresolved: boolean
}

function parseTranscriptCursorState(raw: string | null | undefined): TranscriptCursorState | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>
    if (obj.v !== 1) return null
    if (
      typeof obj.nextLineIndex !== 'number' ||
      !Number.isInteger(obj.nextLineIndex) ||
      obj.nextLineIndex < 0
    ) {
      return null
    }
    if (obj.lastResolvedModel !== null && typeof obj.lastResolvedModel !== 'string') {
      return null
    }
    const lastResolvedModel =
      typeof obj.lastResolvedModel === 'string' && isResolvedUsageModel(obj.lastResolvedModel)
        ? obj.lastResolvedModel
        : null
    return {
      v: 1,
      nextLineIndex: obj.nextLineIndex,
      lastResolvedModel,
      hasUnresolved: obj.hasUnresolved === true,
    }
  } catch {
    return null
  }
}

async function scanTranscriptLines(
  log: OpenedLog,
  start: number,
  initialLineIndex: number,
  normCid: string,
  signal?: AbortSignal,
): Promise<{
  steps: ExtractedStep[]
  nextLineIndex: number
  offset: number
}> {
  const fallbackAt = Number(log.mtimeNs / 1_000_000n)
  const extracted: ExtractedStep[] = []
  let lineIndex = initialLineIndex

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
      // 跳过明确归属于其他会话（如父会话分叉）的克隆步骤，防止重复计费。
      const originCid =
        typeof record.origin_cascade_id === 'string'
          ? record.origin_cascade_id.trim().toLowerCase()
          : ''
      if (originCid && originCid !== normCid) return

      const input = nonNegInt(record.input_tokens)
      const output = nonNegInt(record.output_tokens)
      const cacheRead = nonNegInt(record.cache_read_tokens)
      const cacheWrite =
        nonNegInt(record.cache_write_tokens) || nonNegInt(record.cache_creation_tokens)
      if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return

      let stepIndex: number
      if (typeof record.step_index === 'number' && Number.isFinite(record.step_index)) {
        stepIndex = Math.trunc(record.step_index)
        if (stepIndex >= 0 && stepIndex < Number.MAX_SAFE_INTEGER) {
          lineIndex = Math.max(lineIndex, stepIndex + 1)
        }
      } else {
        stepIndex = lineIndex++
      }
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
        thinking: nonNegIntOrNull(record.thinking_tokens),
        cacheRead,
        cacheWrite,
      })
    },
    { contains: TOKEN_NEEDLE, ...(signal ? { signal } : {}) },
  )

  return { steps: extracted, nextLineIndex: lineIndex, offset }
}

/** 读取单个 `transcript.jsonl` 文件并提取归属本会话的用量步骤。 */
async function readTranscriptSteps(
  file: string,
  normCid: string,
  cursor: FileCursor | null,
  signal?: AbortSignal,
): Promise<{
  log: OpenedLog
  steps: ExtractedStep[]
  nextLineIndex: number
  seedPrevModel: string | null
  prevHasUnresolved: boolean
  resumed: boolean
  logSize: number
  mtimeNs: bigint
  offset: number
}> {
  const log = await openLog(file)
  const resumedOffset = await resumeOffset(log.source, cursor)
  const prevState = resumedOffset > 0 ? parseTranscriptCursorState(cursor?.state) : null
  // 若游标无有效状态（如旧版遗留 state: null）或文件被截断/重写，则回退从头读取以保证行号与模型上下文完整。
  const resumed = resumedOffset > 0 && prevState !== null
  const start = resumed ? resumedOffset : 0
  const initialLineIndex = resumed ? prevState.nextLineIndex : 0
  const seedPrevModel = resumed ? prevState.lastResolvedModel : null

  const scanned = await scanTranscriptLines(log, start, initialLineIndex, normCid, signal)

  return {
    log,
    steps: scanned.steps,
    nextLineIndex: scanned.nextLineIndex,
    seedPrevModel,
    prevHasUnresolved: resumed ? prevState.hasUnresolved : false,
    resumed,
    logSize: log.size,
    mtimeNs: log.mtimeNs,
    offset: scanned.offset,
  }
}

/** 回退读取 `transcript.jsonl`（用于加密 `.pb` 或尚未建库的会话）。 */
async function readTranscriptFallback(
  item: PendingTranscript,
  project: string | null,
  signal: AbortSignal,
): Promise<{ rows: UsageRow[]; cursor: FileCursor }> {
  const normCid = item.sessionId.toLowerCase()
  const read = await readTranscriptSteps(item.file, normCid, item.cursor, signal)
  let built = toUsageRowsWithStats(read.steps, item.agentId, normCid, project, read.seedPrevModel)
  let nextLineIndex = read.nextLineIndex
  let offset = read.offset
  let lastResolvedModel = built.lastResolvedModel ?? read.seedPrevModel
  let hasUnresolved = read.prevHasUnresolved || built.hasUnresolved

  // 若早期增量块存在未解析模型的步骤且本次增量块解析出了真实模型，回退全量重扫以补齐早期行的模型名。
  if (read.resumed && read.prevHasUnresolved && built.lastResolvedModel !== null) {
    const full = await scanTranscriptLines(read.log, 0, 0, normCid, signal)
    built = toUsageRowsWithStats(full.steps, item.agentId, normCid, project, null)
    nextLineIndex = full.nextLineIndex
    offset = full.offset
    lastResolvedModel = built.lastResolvedModel
    hasUnresolved = built.hasUnresolved
  }

  const nextState: TranscriptCursorState = {
    v: 1,
    nextLineIndex,
    lastResolvedModel,
    hasUnresolved,
  }

  return {
    rows: built.rows,
    cursor: {
      id: item.file,
      agentId: item.agentId,
      size: read.logSize,
      mtimeNs: read.mtimeNs,
      offset,
      tail: await tailHash(read.log.source, offset),
      state: JSON.stringify(nextState),
    },
  }
}

export interface AntigravitySessionUsageSource {
  kind: 'db' | 'transcript'
  appDataDir: string
  file: string
  statSig: string
}

export interface ReadAntigravitySessionUsageOptions {
  agentId: AgentId
  sessionId: string
  /** Kettu 已知的项目目录；为 null 时尝试从对应目录的 conversation_summaries.db 兜底。 */
  project: string | null
  /** 对应账号的根目录（附加账号为 configDir，主账号为系统/宿主 home）。 */
  home: string
  /** 优先探测的 app_data_dir（省略时按 AGY_APP_DATA_DIRS 顺序探测）。 */
  appDataDir?: string | null
  platform?: Platform
  /** 产出行的 source，默认 `'kettu'`。 */
  source?: UsageSource
  /** 自定义行主键生成器，默认使用 `agySubagentUsageKey`。 */
  keyOf?: (normCid: string, stepIndex: number) => string
  signal?: AbortSignal
}

export interface AntigravitySessionUsageResult {
  kind: 'db' | 'transcript'
  appDataDir: string
  file: string
  statSig: string
  rows: UsageRow[]
  totals: TokenTotals | null
}

function candidateAppDataDirs(preferred?: string | null): string[] {
  const dirs: string[] = []
  if (preferred && isSafeAgyAppDataDir(preferred)) dirs.push(preferred)
  for (const dir of AGY_APP_DATA_DIRS) {
    if (!dirs.includes(dir)) dirs.push(dir)
  }
  return dirs
}

const noopLog: ScanContext['log'] = () => {}

/**
 * 无锁探测单个 Antigravity 会话当前可用的底层用量源文件及其复合签名，
 * 供上层按 `(file, statSig)` 跳过未变更子代理的重复 SQLite 读取。
 */
export async function probeAntigravitySessionUsageSource(options: {
  sessionId: string
  home: string
  appDataDir?: string | null
}): Promise<AntigravitySessionUsageSource | null> {
  if (!isSafeAgySessionId(options.sessionId)) return null
  const geminiDir = path.join(options.home, '.gemini')
  for (const appDataDir of candidateAppDataDirs(options.appDataDir)) {
    const root = path.join(geminiDir, appDataDir)
    const dbFile = path.join(root, 'conversations', `${options.sessionId}.db`)
    if (isSqliteReadyForRead(dbFile)) {
      const info = await statSqliteWithWal(dbFile).catch(() => null)
      if (info) {
        return {
          kind: 'db',
          appDataDir,
          file: dbFile,
          statSig: sqliteWalStatSignature(info),
        }
      }
    }
    const transcriptFile = path.join(
      root,
      'brain',
      options.sessionId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    const trStat = await stat(transcriptFile, { bigint: true }).catch(() => null)
    if (trStat?.isFile()) {
      const size = Number(trStat.size)
      if (size > 0) {
        return {
          kind: 'transcript',
          appDataDir,
          file: transcriptFile,
          statSig: `${size}:${trStat.mtimeNs.toString()}`,
        }
      }
    }
  }
  return null
}

/**
 * 读取单个 Antigravity 会话（如 `invoke_subagent` 子代理）归属自身的所有模型请求用量行。
 * 优先只读解析 `conversations/<id>.db`（含 gen_metadata 权威模型名与 originCascadeId 去重），
 * 当 `.db` 缺失、未就绪、损坏或无有效用量时自动回退到 `brain/<id>/.system_generated/logs/transcript.jsonl`。
 */
export async function readAntigravitySessionUsage(
  options: ReadAntigravitySessionUsageOptions,
): Promise<AntigravitySessionUsageResult | null> {
  if (!isSafeAgySessionId(options.sessionId)) return null
  if (options.signal?.aborted) return null
  const platform = options.platform ?? process.platform
  const source = options.source ?? 'kettu'
  const keyOf =
    options.keyOf ??
    ((normCid: string, stepIndex: number) =>
      agySubagentUsageKey(options.agentId, normCid, stepIndex))
  const normCid = options.sessionId.toLowerCase()
  const geminiDir = path.join(options.home, '.gemini')
  const buildOptions: UsageRowBuildOptions = { source, keyOf }

  const resolveProject = async (root: string): Promise<string | null> => {
    if (options.project !== null) return options.project
    const map = await readWorkspaceMap([root], platform, noopLog).catch(
      () => new Map<string, string>(),
    )
    return map.get(normCid) ?? null
  }

  for (const appDataDir of candidateAppDataDirs(options.appDataDir)) {
    if (options.signal?.aborted) return null
    const root = path.join(geminiDir, appDataDir)

    const dbFile = path.join(root, 'conversations', `${options.sessionId}.db`)
    if (isSqliteReadyForRead(dbFile)) {
      const info = await statSqliteWithWal(dbFile).catch(() => null)
      if (info) {
        try {
          const project = await resolveProject(root)
          const fallbackAt = Number(info.mtimeNs / 1_000_000n)
          const read = await readConversationDb(
            dbFile,
            options.agentId,
            options.sessionId,
            project,
            fallbackAt,
            null,
            buildOptions,
          )
          if (read && read.rows.length > 0) {
            const { rows, totals } = dedupeRowsAndSummarize(read.rows, read.steps)
            if (rows.length > 0) {
              return {
                kind: 'db',
                appDataDir,
                file: dbFile,
                statSig: sqliteWalStatSignature(info),
                rows,
                totals,
              }
            }
          }
        } catch {
          // 单个 .db 损坏、缺表或遇锁时降级尝试 transcript.jsonl。
        }
      }
    }

    const transcriptFile = path.join(
      root,
      'brain',
      options.sessionId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    const trStat = await stat(transcriptFile, { bigint: true }).catch(() => null)
    if (trStat?.isFile()) {
      const size = Number(trStat.size)
      if (size > 0) {
        try {
          const project = await resolveProject(root)
          const read = await readTranscriptSteps(transcriptFile, normCid, null, options.signal)
          if (options.signal?.aborted) return null
          if (read.steps.length > 0) {
            const builtRows = toUsageRows(
              read.steps,
              options.agentId,
              normCid,
              project,
              buildOptions,
            )
            const { rows, totals } = dedupeRowsAndSummarize(builtRows, read.steps)
            if (rows.length > 0) {
              return {
                kind: 'transcript',
                appDataDir,
                file: transcriptFile,
                statSig: `${size}:${trStat.mtimeNs.toString()}`,
                rows,
                totals,
              }
            }
          }
        } catch {
          // transcript 不可读或读取中断时继续尝试下一个目录。
        }
      }
    }
  }

  return null
}

const failed = new FailedReads()

export const antigravityReader: LogReader = {
  agentId: AGENT_ID,

  locations(env, home, platform = process.platform, extraPaths) {
    const p = pathModule(platform)
    const roots = productRootsSync(env, home, platform, extraPaths)
    const existing = dedupePathsSync(
      roots.map((entry) => p.join(entry.root, 'conversations')).filter((dir) => existsSync(dir)),
      platform,
    )
    if (existing.length > 0) return existing
    const base = geminiBaseDir(env, home, platform)
    return dedupePathsSync(
      [
        p.join(base, DEFAULT_AGY_APP_DATA_DIR, 'conversations'),
        p.join(base, IDE_AGY_APP_DATA_DIR, 'conversations'),
      ],
      platform,
    )
  },

  async scan(context) {
    const p = pathModule(context.platform)
    const roots = await productRoots(
      context.env,
      context.home,
      context.platform,
      context.extraPaths,
    )
    let foundAnyRoot = false
    const pendingDbs: PendingDb[] = []
    const dbSessionsWithUsage = new Set<string>()
    const seenConvDirs = new Set<string>()
    const seenDbFiles = new Set<string>()

    // 1. Collect ready conversations/*.db files across deduplicated directories and files.
    for (const { agentId, root } of roots) {
      const convDir = p.join(root, 'conversations')
      const canonicalConvDir = await resolveCanonical(convDir, context.platform)
      const convKey = canonicalPathKey(canonicalConvDir, context.platform)
      if (seenConvDirs.has(convKey)) continue
      seenConvDirs.add(convKey)
      const entries = await safeReaddir(convDir, context.log)
      if (entries !== null) foundAnyRoot = true
      if (!entries) continue

      for (const entry of entries) {
        if (entry.isDirectory()) continue
        const match = SESSION_DB_RE.exec(entry.name)
        if (!match?.[1]) continue
        const sessionId = match[1].toLowerCase()
        const file = p.join(convDir, entry.name)
        const canonicalFile =
          entry.isFile() && !entry.isSymbolicLink()
            ? p.join(canonicalConvDir, entry.name)
            : await resolveCanonical(file, context.platform)
        const fileKey = canonicalPathKey(canonicalFile, context.platform)
        if (seenDbFiles.has(fileKey)) continue
        seenDbFiles.add(fileKey)
        const cursor = context.cursor(file)
        // 若目录归属的 agentId 发生变化，忽略旧游标以重新归属历史行。
        const effectiveCursor = cursor && cursor.agentId === agentId ? cursor : null
        const info = isSqliteReadyForRead(file) ? await statSqliteWithWal(file) : null
        if (!info) {
          // Antigravity is writing it; as below, its transcript never stands in for it then.
          if (cursorHasSteps(effectiveCursor?.state)) dbSessionsWithUsage.add(sessionId)
          continue
        }
        if (unchanged(effectiveCursor, info.size, info.mtimeNs)) {
          const prevState = parseConversationCursorState(effectiveCursor?.state)
          if (prevState) {
            if (prevState.totalSteps > 0) dbSessionsWithUsage.add(sessionId)
            continue
          }
        }
        if (failed.waits(file, info)) {
          if (cursorHasSteps(effectiveCursor?.state)) dbSessionsWithUsage.add(sessionId)
          continue
        }
        pendingDbs.push({
          kind: 'db',
          agentId,
          file,
          sessionId,
          stat: info,
          cursor: effectiveCursor,
        })
      }
    }

    const workspaces =
      pendingDbs.length > 0
        ? await readWorkspaceMap(
            roots.map((entry) => entry.root),
            context.platform,
            context.log,
          )
        : null

    if (pendingDbs.length > 0) {
      context.plan(
        pendingDbs.length,
        pendingDbs.reduce((sum, item) => sum + item.stat.bytes, 0),
      )
      for (const item of pendingDbs) {
        if (context.signal.aborted) break
        const project = workspaces?.get(item.sessionId) ?? null
        let read: ConversationDbReadResult | null = null
        try {
          const fallbackAt = Number(item.stat.mtimeNs / 1_000_000n)
          read = await readConversationDb(
            item.file,
            item.agentId,
            item.sessionId,
            project,
            fallbackAt,
            item.cursor?.state ?? null,
          )
          if (read !== null) {
            const nextState = parseConversationCursorState(read.state)
            if (read.rows.length > 0 || (nextState !== null && nextState.totalSteps > 0)) {
              dbSessionsWithUsage.add(item.sessionId)
            }
            context.commit(read.rows, {
              id: item.file,
              agentId: item.agentId,
              size: item.stat.size,
              mtimeNs: item.stat.mtimeNs,
              offset: item.stat.size,
              tail: null,
              state: read.state,
            })
          } else await failed.add(item.file, new Error('not readable'), item.stat)
        } catch (error) {
          if (!context.signal.aborted) await failed.add(item.file, error, item.stat)
          if (!isMissing(error) && !context.signal.aborted) {
            context.log('warn', `Could not read ${item.file}: ${(error as Error).message}`)
          }
        }
        // The transcript may number the same steps differently, so it never stands in for a database
        // that was counted before and only cannot be read right now.
        if (read === null && cursorHasSteps(item.cursor?.state)) {
          dbSessionsWithUsage.add(item.sessionId)
        }
        context.done(item.stat.bytes)
        // 每处理完一个会话库让出一次事件循环，防止多账号大库连续同步饿死 usage worker 的实时汇总查询。
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    }

    // 2. Fall back to brain/<id>/.system_generated/logs/transcript.jsonl when no .db usage exists.
    const seenBrainDirs = new Set<string>()
    const seenTranscriptFiles = new Set<string>()
    const pendingTranscripts: PendingTranscript[] = []
    for (const { agentId, root } of roots) {
      if (context.signal.aborted) break
      const brainDir = p.join(root, 'brain')
      const canonicalBrainDir = await resolveCanonical(brainDir, context.platform)
      const brainKey = canonicalPathKey(canonicalBrainDir, context.platform)
      if (seenBrainDirs.has(brainKey)) continue
      seenBrainDirs.add(brainKey)
      const entries = await safeReaddir(brainDir, context.log)
      if (entries !== null) foundAnyRoot = true
      if (!entries) continue

      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
        if (!SESSION_UUID_RE.test(entry.name)) continue
        const sessionId = entry.name.toLowerCase()
        if (dbSessionsWithUsage.has(sessionId)) continue

        const file = p.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl')
        let info
        try {
          info = await stat(file, { bigint: true })
        } catch {
          continue
        }
        if (!info.isFile()) continue
        const size = Number(info.size)
        if (size <= 0) continue
        const fileKey = canonicalPathKey(
          await resolveCanonical(file, context.platform),
          context.platform,
        )
        if (seenTranscriptFiles.has(fileKey)) continue
        seenTranscriptFiles.add(fileKey)
        const cursor = context.cursor(file)
        const effectiveCursor = cursor && cursor.agentId === agentId ? cursor : null
        const prevState = parseTranscriptCursorState(effectiveCursor?.state)
        if (unchanged(effectiveCursor, size, info.mtimeNs) && prevState !== null) continue
        if (failed.waits(file, info)) continue
        const bytes =
          effectiveCursor && effectiveCursor.offset <= size && prevState !== null
            ? size - effectiveCursor.offset
            : size
        pendingTranscripts.push({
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
    if (pendingTranscripts.length === 0) return true

    const transcriptWorkspaces =
      workspaces ??
      (await readWorkspaceMap(
        roots.map((entry) => entry.root),
        context.platform,
        context.log,
      ))

    context.plan(
      pendingTranscripts.length,
      pendingTranscripts.reduce((sum, item) => sum + item.bytes, 0),
    )
    for (const item of pendingTranscripts) {
      if (context.signal.aborted) break
      const project = transcriptWorkspaces.get(item.sessionId) ?? null
      try {
        const { rows, cursor } = await readTranscriptFallback(item, project, context.signal)
        if (!context.signal.aborted) context.commit(rows, cursor)
      } catch (error) {
        if (!context.signal.aborted) await failed.add(item.file, error)
        if (!isMissing(error) && !context.signal.aborted) {
          context.log('warn', `Could not read ${item.file}: ${(error as Error).message}`)
        }
      }
      context.done(item.bytes)
      await new Promise<void>((resolve) => setImmediate(resolve))
    }

    return true
  },
}
