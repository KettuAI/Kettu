// Antigravity (`agy`) 内部 `invoke_subagent`（及嵌套子代理）用量采集与幂等去重模块。
//
// Antigravity 主会话的 ACP `session/prompt` 响应仅汇报主会话自身的 token 累计，不包含
// `invoke_subagent` / `swarm` / `run_workflow` 启动的子代理消耗；在默认 `fromComputer = false`
// 或 `scope = 'kettu'` 模式下，若不主动采集子代理落盘记录写入 `source = 'kettu'`，
// `usage.db` 会完全缺失子代理消耗并导致用量面板严重低估真实开销。
//
// 本模块通过只读查询 `conversation_summaries.db` 发现直接及嵌套子代理树，复用
// `readAntigravitySessionUsage` 提取每步真实模型与 token 明细，并以确定性主键
// `ob-sub:<agentId>:<childSessionId>:<stepIndex>` 写入 `source = 'kettu'`：
// - 与父会话 `ob:<kettuSessionId>:<turnEntryId>:<model>` 和 `source = 'log'` 彻底隔离；
// - 借助 SQLite 主键去重与本地文件签名 LRU 缓存，确保多轮唤醒、并发事件、重启与重复扫描 100% 幂等。

import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId, TokenTotals } from '@shared/thread'
import {
  BACKGROUND_AGY_SQLITE_OPTIONS,
  sqliteWalStatSignature,
  statSqliteWithWal,
  withAgySqliteReadOnly,
} from '../acp/agy-sqlite'
import { AGY_APP_DATA_DIRS, isSafeAgyAppDataDir, isSafeAgySessionId } from '../acp/agy-store'
import type { LogFn } from '../storage'
import type { UsageRow } from './model'
import { buildTurnUsage } from './record'
import {
  agySubagentUsageKey,
  parseWorkspaceUris,
  probeAntigravitySessionUsageSource,
  readAntigravitySessionUsage,
} from './readers/antigravity'

/** 子代理树 BFS 发现的最大深度（覆盖多级嵌套子代理并防止异常数据深递归）。 */
const MAX_SUBAGENT_DEPTH = 8
/** `conversation_summaries.db` 父子索引缓存上限。 */
const SUMMARY_INDEX_CACHE_LIMIT = 16
/** 已提交子代理文件签名缓存上限（防止长驻进程内存无限增长）。 */
const SEEN_CACHE_LIMIT = 2048
/** 应对 agy 子代理结束瞬间 WAL / transcript 短暂落盘异步差的默认重试间隔（毫秒）。 */
const DEFAULT_RETRY_DELAY_MS = 150

export interface AntigravitySubagentUsageTarget {
  /** 归属账号（如 `'antigravity'` 或 `'antigravity~work'`）。 */
  agentId: AgentId
  /** 附加账号的隔离根目录（`record.configDir`）；省略或为 null 时使用宿主 `home`。 */
  configDir?: string | null
  /** 需要严格排除的父/祖先会话 `acpSessionId`（绝不把父会话自身重复写入子代理记录）。 */
  excludeSessionIds: readonly string[]
  /** 作为 BFS 起点在 `conversation_summaries.db` 中递归查找子代理的会话 ID 列表。 */
  parentSessionIds?: readonly string[]
  /** 明确指定要采集的子代理 `acpSessionId` 列表（例如刚结束的子代理或宿主已知子代理）。 */
  childSessionIds?: readonly string[]
  /** Kettu 已知的项目路径（优先使用）；为 null 时尝试从子代理工作区信息兜底。 */
  project: string | null
  /** 是否递归发现后代子代理（默认 `true`）。 */
  includeDescendants?: boolean
  /** 首次读取为空时是否允许短暂等待后重试一次（默认 `false`）。 */
  retryIfEmpty?: boolean
}

export interface DiscoveredAntigravityChild {
  /** 原始会话 ID（保留磁盘文件名大小写）。 */
  id: string
  /** 规范化后的小写会话 ID。 */
  normId: string
  /** 该子代理所在的 `app_data_dir`（若 summary 表中记录了合法目录）。 */
  appDataDir: string | null
  /** 该子代理在 summary 表中的工作区目录（作为 `project` 为 null 时的兜底）。 */
  project: string | null
}

interface SummaryIndexCacheEntry {
  statSig: string
  childrenByParent: Map<string, DiscoveredAntigravityChild[]>
  metaById: Map<string, { appDataDir: string | null; project: string | null }>
}

interface SeenChildState {
  file: string
  statSig: string
  project: string | null
  totals: TokenTotals | null
}

export interface AntigravitySessionUsageSnapshot {
  totals: TokenTotals
  costUsd: number | null
}

export interface AntigravitySessionUsageTarget {
  agentId: AgentId
  configDir?: string | null
  acpSessionId: string
  project?: string | null
}

export interface AntigravitySubagentCollectorDeps {
  home: string
  platform: Platform
  /** 持久化写入 `usage.db`（必须等待事务完成后才标记签名缓存，确保失败可重试）。 */
  write(rows: UsageRow[]): Promise<unknown>
  log: LogFn
  /** 首次读取为空时的重试等待毫秒数（默认 150ms，单测可设为 0）。 */
  retryDelayMs?: number
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, limit: number): V {
  map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  return value
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(!signal.aborted)
    }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

const summaryIndexCache = new Map<string, SummaryIndexCacheEntry>()

/**
 * 读取单个 `conversation_summaries.db` 的父子关系与元数据索引（按文件+WAL 签名 LRU 缓存）。
 * 同时读取 `conversation_summaries.parent_conversation_id` 与可选的 `conversation_parents` 表。
 */
async function readSummaryChildIndex(
  dbFile: string,
  fallbackAppDataDir: string,
  platform: Platform,
  log: LogFn,
): Promise<SummaryIndexCacheEntry | null> {
  const cacheKey = `${platform}\0${dbFile}`
  let info
  try {
    info = await statSqliteWithWal(dbFile)
  } catch (error) {
    if (!isMissing(error)) {
      log('warn', `Could not stat ${dbFile}: ${(error as Error).message}`)
    }
    return null
  }
  if (!info) {
    summaryIndexCache.delete(cacheKey)
    return null
  }
  const statSig = sqliteWalStatSignature(info)
  const cached = summaryIndexCache.get(cacheKey)
  if (cached && cached.statSig === statSig) {
    return touchLru(summaryIndexCache, cacheKey, cached, SUMMARY_INDEX_CACHE_LIMIT)
  }

  try {
    const entry = await withAgySqliteReadOnly(
      dbFile,
      (db) => {
        const columns = new Set(
          (
            db.prepare('PRAGMA table_info(conversation_summaries)').all() as { name?: unknown }[]
          ).map((col) => (typeof col.name === 'string' ? col.name.toLowerCase() : '')),
        )
        const childrenByParent = new Map<string, DiscoveredAntigravityChild[]>()
        const metaById = new Map<string, { appDataDir: string | null; project: string | null }>()
        const seenPairs = new Set<string>()

        const pushChild = (
          parentIdRaw: string,
          childIdRaw: string,
          appDataDir: string | null,
          project: string | null,
        ): void => {
          const parentId = parentIdRaw.trim().toLowerCase()
          const childId = childIdRaw.trim()
          const normChild = childId.toLowerCase()
          if (!parentId || !childId || normChild === parentId || !isSafeAgySessionId(childId)) {
            return
          }
          const pairKey = `${parentId}\0${normChild}`
          if (seenPairs.has(pairKey)) return
          seenPairs.add(pairKey)
          let list = childrenByParent.get(parentId)
          if (!list) {
            list = []
            childrenByParent.set(parentId, list)
          }
          list.push({
            id: childId,
            normId: normChild,
            appDataDir: appDataDir ?? fallbackAppDataDir,
            project,
          })
        }

        if (columns.has('conversation_id')) {
          const selectCols = [
            'conversation_id',
            columns.has('parent_conversation_id')
              ? 'parent_conversation_id'
              : "'' AS parent_conversation_id",
            columns.has('app_data_dir') ? 'app_data_dir' : "'' AS app_data_dir",
            columns.has('workspace_uris') ? 'workspace_uris' : "'' AS workspace_uris",
          ].join(', ')
          const rows = db
            .prepare(`SELECT ${selectCols} FROM conversation_summaries`)
            .all() as Record<string, unknown>[]
          for (const row of rows) {
            const id = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : ''
            if (!id || !isSafeAgySessionId(id)) continue
            const normId = id.toLowerCase()
            const rawDir = typeof row.app_data_dir === 'string' ? row.app_data_dir.trim() : ''
            const appDataDir = isSafeAgyAppDataDir(rawDir) ? rawDir : fallbackAppDataDir
            const project = parseWorkspaceUris(row.workspace_uris, platform)
            if (!metaById.has(normId)) {
              metaById.set(normId, { appDataDir, project })
            }
            const parentId =
              typeof row.parent_conversation_id === 'string'
                ? row.parent_conversation_id.trim()
                : ''
            if (parentId) pushChild(parentId, id, appDataDir, project)
          }
        }

        // 补充查询 conversation_parents 表（部分子会话父子关系仅写入该表）。
        try {
          const linked = db
            .prepare('SELECT conversation_id, parent_id FROM conversation_parents')
            .all() as Record<string, unknown>[]
          for (const row of linked) {
            const id = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : ''
            const parentId = typeof row.parent_id === 'string' ? row.parent_id.trim() : ''
            if (!id || !parentId || !isSafeAgySessionId(id)) continue
            const meta = metaById.get(id.toLowerCase())
            pushChild(parentId, id, meta?.appDataDir ?? fallbackAppDataDir, meta?.project ?? null)
          }
        } catch {
          // 兼容不含 conversation_parents 表的旧库。
        }

        return { statSig, childrenByParent, metaById }
      },
      BACKGROUND_AGY_SQLITE_OPTIONS,
    )
    if (!entry) return null
    return touchLru(summaryIndexCache, cacheKey, entry, SUMMARY_INDEX_CACHE_LIMIT)
  } catch (error) {
    if (!isMissing(error)) {
      log('warn', `Could not read ${dbFile}: ${(error as Error).message}`)
    }
    return null
  }
}

/**
 * 发现指定 Antigravity 会话树下需要采集的全部直接及嵌套子代理。
 * 严格排除 `excludeSessionIds` 中的父/祖先会话，避免重复统计已由主回合记账的父会话 token。
 */
export async function discoverAntigravityDescendants(options: {
  home: string
  platform: Platform
  excludeSessionIds: readonly string[]
  parentSessionIds?: readonly string[]
  childSessionIds?: readonly string[]
  includeDescendants?: boolean
  log: LogFn
}): Promise<DiscoveredAntigravityChild[]> {
  const excluded = new Set<string>()
  for (const id of options.excludeSessionIds) {
    const norm = id.trim().toLowerCase()
    if (norm) excluded.add(norm)
  }

  const targets = new Map<string, DiscoveredAntigravityChild>()
  const addTarget = (child: DiscoveredAntigravityChild): void => {
    if (excluded.has(child.normId) || !isSafeAgySessionId(child.id)) return
    const existing = targets.get(child.normId)
    if (!existing) {
      targets.set(child.normId, { ...child })
      return
    }
    if (!existing.appDataDir && child.appDataDir) existing.appDataDir = child.appDataDir
    if (!existing.project && child.project) existing.project = child.project
  }

  const includeDescendants = options.includeDescendants !== false
  const seeds = new Set<string>()
  for (const id of options.parentSessionIds ?? []) {
    const norm = id.trim().toLowerCase()
    if (norm) seeds.add(norm)
  }
  for (const raw of options.childSessionIds ?? []) {
    const id = raw.trim()
    if (!id || !isSafeAgySessionId(id)) continue
    const normId = id.toLowerCase()
    addTarget({ id, normId, appDataDir: null, project: null })
    if (includeDescendants) seeds.add(normId)
  }

  if (!includeDescendants && targets.size === 0) return []
  if (seeds.size === 0 && targets.size === 0) return []

  const geminiDir = path.join(options.home, '.gemini')
  const indices: SummaryIndexCacheEntry[] = []
  for (const dir of AGY_APP_DATA_DIRS) {
    const dbFile = path.join(geminiDir, dir, 'conversation_summaries.db')
    const index = await readSummaryChildIndex(dbFile, dir, options.platform, options.log)
    if (index) indices.push(index)
  }

  // 先用 summary 元数据补齐显式传入子代理的 appDataDir 与 project。
  for (const child of targets.values()) {
    for (const index of indices) {
      const meta = index.metaById.get(child.normId)
      if (!meta) continue
      if (!child.appDataDir && meta.appDataDir) child.appDataDir = meta.appDataDir
      if (!child.project && meta.project) child.project = meta.project
    }
  }

  if (includeDescendants && seeds.size > 0 && indices.length > 0) {
    const visited = new Set<string>(seeds)
    let frontier = [...seeds]
    for (let depth = 0; depth < MAX_SUBAGENT_DEPTH && frontier.length > 0; depth++) {
      const nextFrontier: string[] = []
      for (const parentId of frontier) {
        for (const index of indices) {
          const children = index.childrenByParent.get(parentId)
          if (!children) continue
          for (const child of children) {
            if (excluded.has(child.normId)) continue
            addTarget(child)
            if (!visited.has(child.normId)) {
              visited.add(child.normId)
              nextFrontier.push(child.normId)
            }
          }
        }
      }
      frontier = nextFrontier
    }
  }

  return [...targets.values()]
}

/**
 * Antigravity 子代理用量采集器：
 * - 按 `(agentId, home, childId)` 串行化并发采集并按 `(file, statSig, project)` 跳过未变文件；
 * - 写入 `usage.db` 的 `source = 'kettu'` 时使用确定性主键 `ob-sub:<agentId>:<childId>:<stepIndex>`；
 * - 仅在数据库持久化成功后才推进签名缓存，确保异常与重启均可安全重试且绝不重复计费。
 */
export class AntigravitySubagentUsageCollector {
  private readonly seen = new Map<string, SeenChildState>()
  /** 按子代理键串行化在途采集，避免 childEnded 与父会话 endTurn 同时触发重复读盘。 */
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly retryDelayMs: number
  private abort = new AbortController()
  private stopped = false

  constructor(private readonly deps: AntigravitySubagentCollectorDeps) {
    this.retryDelayMs = deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
  }

  /** 清空已采集签名缓存（如用户主动清空 Kettu 用量记录时调用）。 */
  clear(): void {
    this.seen.clear()
  }

  /** 停止采集器并中止在途重试等待，避免退出或测试结束时残留定时器。 */
  stop(): void {
    this.stopped = true
    this.abort.abort()
    this.seen.clear()
    this.chains.clear()
  }

  /**
   * 采集目标 Antigravity 会话树下所有子代理的用量并写入 `usage.db` (`source = 'kettu'`)。
   * 返回按小写 `acpSessionId` 索引的各子代理精确累计 `TokenTotals`。
   */
  async collect(target: AntigravitySubagentUsageTarget): Promise<Record<string, TokenTotals>> {
    if (this.stopped) return {}
    const home = target.configDir?.trim() ? target.configDir.trim() : this.deps.home
    const children = await discoverAntigravityDescendants({
      home,
      platform: this.deps.platform,
      excludeSessionIds: target.excludeSessionIds,
      parentSessionIds: target.parentSessionIds,
      childSessionIds: target.childSessionIds,
      includeDescendants: target.includeDescendants,
      log: this.deps.log,
    })
    if (children.length === 0 || this.stopped) return {}

    const totalsByChild: Record<string, TokenTotals> = {}
    for (const child of children) {
      if (this.stopped) break
      try {
        const totals = await this.collectChildSerialized(
          target.agentId,
          home,
          child,
          target.project ?? child.project,
          target.retryIfEmpty === true,
        )
        if (totals) totalsByChild[child.normId] = totals
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not collect Antigravity subagent usage for ${child.id}: ${(error as Error).message}`,
        )
      }
    }
    return totalsByChild
  }

  /**
   * Reads one Antigravity session's cumulative on-disk tokens and list-price USD estimate
   * without writing to `usage.db`, so `endTurn()` never double-counts.
   */
  async readSessionSnapshot(
    target: AntigravitySessionUsageTarget,
  ): Promise<AntigravitySessionUsageSnapshot | null> {
    if (this.stopped || !target.acpSessionId.trim()) return null
    const home = target.configDir?.trim() ? target.configDir.trim() : this.deps.home
    const result = await readAntigravitySessionUsage({
      agentId: target.agentId,
      sessionId: target.acpSessionId,
      project: target.project ?? null,
      home,
      platform: this.deps.platform,
      source: 'kettu',
      keyOf: (normCid, stepIndex) => agySubagentUsageKey(target.agentId, normCid, stepIndex),
      signal: this.abort.signal,
    })
    if (!result || result.rows.length === 0 || !result.totals) return null
    const built = buildTurnUsage(result.rows)
    return {
      totals: result.totals,
      costUsd: built?.costUsd ?? null,
    }
  }

  private collectChildSerialized(
    agentId: AgentId,
    home: string,
    child: DiscoveredAntigravityChild,
    project: string | null,
    retryIfEmpty: boolean,
  ): Promise<TokenTotals | null> {
    const cacheKey = `${agentId}\0${home}\0${child.normId}`
    const prev = this.chains.get(cacheKey) ?? Promise.resolve()
    const run = prev
      .catch(() => {})
      .then(() => this.collectOne(cacheKey, agentId, home, child, project, retryIfEmpty))
    const tracked = run.finally(() => {
      if (this.chains.get(cacheKey) === tracked) this.chains.delete(cacheKey)
    })
    this.chains.set(cacheKey, tracked)
    return tracked
  }

  private async collectOne(
    cacheKey: string,
    agentId: AgentId,
    home: string,
    child: DiscoveredAntigravityChild,
    project: string | null,
    retryIfEmpty: boolean,
  ): Promise<TokenTotals | null> {
    if (this.stopped) return null
    const signal = this.abort.signal

    // 无锁探测当前活跃文件签名：与上次成功写入完全一致时直接零 SQLite 读取跳过。
    const probed = await probeAntigravitySessionUsageSource({
      sessionId: child.id,
      home,
      appDataDir: child.appDataDir,
    })
    const cached = this.seen.get(cacheKey)
    if (
      probed &&
      cached &&
      cached.file === probed.file &&
      cached.statSig === probed.statSig &&
      cached.project === project
    ) {
      touchLru(this.seen, cacheKey, cached, SEEN_CACHE_LIMIT)
      return cached.totals
    }

    const readOnce = () =>
      readAntigravitySessionUsage({
        agentId,
        sessionId: child.id,
        project,
        home,
        appDataDir: child.appDataDir,
        platform: this.deps.platform,
        source: 'kettu',
        keyOf: (normCid, stepIndex) => agySubagentUsageKey(agentId, normCid, stepIndex),
        signal,
      })

    let result = await readOnce()
    if ((!result || result.rows.length === 0) && retryIfEmpty && !this.stopped) {
      const ok = await sleepAbortable(this.retryDelayMs, signal)
      if (!ok || this.stopped) return cached?.totals ?? null
      result = await readOnce()
    }
    if (!result || result.rows.length === 0 || this.stopped) {
      return cached?.totals ?? null
    }

    // 必须等待 usage.db 写入成功后再推进签名缓存，避免写盘失败后被误判为已采集。
    await this.deps.write(result.rows)
    if (this.stopped) return result.totals

    touchLru(
      this.seen,
      cacheKey,
      {
        file: result.file,
        statSig: result.statSig,
        project,
        totals: result.totals,
      },
      SEEN_CACHE_LIMIT,
    )
    return result.totals
  }
}
