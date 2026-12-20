// Pure SQLite + protobuf read queries for Antigravity (agy) conversation databases.
// Shared between the dedicated agy worker thread and direct in-process fallbacks in tests.

import type { DatabaseSync } from 'node:sqlite'
import type { ContextBreakdown, ContextList } from '@shared/context'
import {
  decodeAgyGenMetadata,
  decodeAgyStepMetadata,
  isAgyPlaceholderModel,
  matchAgyStepGenMetadata,
  resolveAgyModelName,
  resolveAgyResponseModel,
  type AgyContextTokenGroup,
  type AgyProtoGenMetadata,
} from './agy-proto'
import { withAgySqliteReadOnly } from './agy-sqlite'

export interface AgyContextSnapshot {
  breakdown: ContextBreakdown | null
  maxGenIdx: number | null
}

export interface AgyDbStepSupplement {
  thinking: number | null
  ttftMs: number | null
  streamingMs: number | null
  model: string | null
  /** Authoritative server responseModel from gen_metadata when concrete (non-placeholder). */
  responseModel: string | null
}

const AGY_PLANNER_STEP_TYPE = 15
const AGY_CHECKPOINT_STEP_TYPE = 23

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}k tokens`
  return `${tokens} tokens`
}

function shareOf(tokens: number, size: number): number | null {
  if (size <= 0) return null
  return Math.round((tokens / size) * 1000) / 10
}

function apiInputTokens(usage: AgyProtoGenMetadata['usage']): number {
  if (!usage) return 0
  const input = Number.isFinite(usage.inputTokens) ? Math.max(0, Math.round(usage.inputTokens)) : 0
  const cacheRead = Number.isFinite(usage.cacheReadTokens)
    ? Math.max(0, Math.round(usage.cacheReadTokens))
    : 0
  return input + cacheRead
}

/**
 * Calibrates local estimated context buckets so their sum matches the real API prompt token count
 * (`inputTokens + cacheReadTokens`) from the same `gen_metadata` record.
 */
function calibrateBucketTokens(
  buckets: ReadonlyMap<string, number>,
  summedUsed: number,
  targetTotal: number,
): Map<string, number> {
  if (summedUsed <= 0 || summedUsed === targetTotal) return new Map(buckets)

  const messageTokens = buckets.get('Messages')
  if (messageTokens !== undefined) {
    const nonMessageSum = summedUsed - messageTokens
    if (nonMessageSum < targetTotal) {
      const calibrated = new Map(buckets)
      calibrated.set('Messages', targetTotal - nonMessageSum)
      return calibrated
    }
  }

  const entries = [...buckets.entries()].map(([name, tokens], index) => {
    const exact = (tokens * targetTotal) / summedUsed
    const floor = Math.floor(exact)
    return { name, tokens, index, floor, remainder: exact - floor }
  })

  const remaining = targetTotal - entries.reduce((sum, entry) => sum + entry.floor, 0)
  const byRemainder = [...entries].sort(
    (a, b) => b.remainder - a.remainder || b.tokens - a.tokens || a.index - b.index,
  )
  for (let i = 0; i < remaining && i < byRemainder.length; i++) {
    byRemainder[i]!.floor += 1
  }

  const calibrated = new Map<string, number>()
  for (const entry of entries) {
    if (entry.floor > 0) calibrated.set(entry.name, entry.floor)
  }
  return calibrated
}

/** Maps an Antigravity `gen_metadata` context breakdown into Kettu's `ContextBreakdown`. */
export function mapAgyContextBreakdown(
  gen: AgyProtoGenMetadata,
  now: number,
): ContextBreakdown | null {
  const cw = gen.contextWindow
  if (!cw || cw.groups.length === 0) return null

  const bucketTokens = new Map<string, number>()
  const addBucket = (name: string, tokens: number): void => {
    if (tokens <= 0) return
    bucketTokens.set(name, (bucketTokens.get(name) ?? 0) + tokens)
  }

  const mcpServerTokens = new Map<string, number>()
  const systemToolItems: { name: string; detail: string | null; tokens: string; raw: number }[] = []
  const skillItems: { name: string; detail: string | null; tokens: string; raw: number }[] = []
  const ruleItems: { name: string; detail: string | null; tokens: string; raw: number }[] = []

  const classifyGroup = (group: AgyContextTokenGroup): void => {
    const lower = group.name.trim().toLowerCase()
    if (lower === 'chat messages' || group.type === 7) {
      addBucket('Messages', group.tokens)
      return
    }
    if (lower === 'rules' || group.type === 3) {
      addBucket('Memory files', group.tokens)
      for (const child of group.children) {
        if (child.name && child.tokens > 0) {
          ruleItems.push({
            name: child.name,
            detail: null,
            tokens: formatCompactTokens(child.tokens),
            raw: child.tokens,
          })
        }
      }
      return
    }
    if (lower === 'mcp tools' || group.type === 4) {
      addBucket('MCP tools', group.tokens)
      for (const child of group.children) {
        if (child.name && child.tokens > 0) {
          mcpServerTokens.set(child.name, (mcpServerTokens.get(child.name) ?? 0) + child.tokens)
        }
      }
      return
    }
    if (lower === 'tools' || group.type === 2) {
      if (group.children.length === 0) {
        addBucket('System tools', group.tokens)
        return
      }
      let mcpSum = 0
      let sysSum = 0
      for (const child of group.children) {
        if (child.tokens <= 0) continue
        const mcpMatch = /^mcp_([^_]+)_/.exec(child.name)
        if (mcpMatch?.[1]) {
          mcpSum += child.tokens
          const server = mcpMatch[1]
          mcpServerTokens.set(server, (mcpServerTokens.get(server) ?? 0) + child.tokens)
        } else {
          sysSum += child.tokens
          systemToolItems.push({
            name: child.name,
            detail: null,
            tokens: formatCompactTokens(child.tokens),
            raw: child.tokens,
          })
        }
      }
      const unaccounted = Math.max(0, group.tokens - mcpSum - sysSum)
      addBucket('MCP tools', mcpSum)
      addBucket('System tools', sysSum + unaccounted)
      return
    }
    if (lower === 'skills' || group.type === 5) {
      addBucket('Skills', group.tokens)
      for (const child of group.children) {
        if (child.name && child.tokens > 0) {
          skillItems.push({
            name: child.name,
            detail: null,
            tokens: formatCompactTokens(child.tokens),
            raw: child.tokens,
          })
        }
      }
      return
    }
    if (lower === 'system prompt' || lower === 'unspecified' || group.type === 1) {
      addBucket('System prompt', group.tokens)
      return
    }
    if (lower === 'subagents' || group.type === 6) {
      addBucket('Subagents', group.tokens)
      return
    }
    addBucket(group.name.trim() || 'Other', group.tokens)
  }

  for (const group of cw.groups) classifyGroup(group)
  if (bucketTokens.size === 0) return null

  const summedUsed = [...bucketTokens.values()].reduce((sum, val) => sum + val, 0)
  const apiUsed = apiInputTokens(gen.usage)
  const calibratedBuckets =
    apiUsed > 0 ? calibrateBucketTokens(bucketTokens, summedUsed, apiUsed) : bucketTokens
  const used =
    apiUsed > 0 ? apiUsed : cw.totalTokens > 0 ? Math.max(summedUsed, cw.totalTokens) : summedUsed
  const size = cw.maxContextTokens > 0 ? cw.maxContextTokens : 0

  const categories: ContextBreakdown['categories'] = [...calibratedBuckets.entries()].map(
    ([name, tokens]) => ({
      name,
      tokens,
      share: shareOf(tokens, size),
    }),
  )
  if (size > used) {
    const free = size - used
    categories.push({ name: 'Free space', tokens: free, share: shareOf(free, size) })
  }

  const lists: ContextList[] = []
  if (mcpServerTokens.size > 0) {
    const items = [...mcpServerTokens.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, tokens]) => ({ name, detail: null, tokens: formatCompactTokens(tokens) }))
    lists.push({ name: 'MCP tools', items })
  }
  if (skillItems.length > 0) {
    lists.push({
      name: 'Skills',
      items: skillItems
        .sort((a, b) => b.raw - a.raw || a.name.localeCompare(b.name))
        .map(({ name, detail, tokens }) => ({ name, detail, tokens })),
    })
  }
  if (ruleItems.length > 0) {
    lists.push({
      name: 'Memory files',
      items: ruleItems
        .sort((a, b) => b.raw - a.raw || a.name.localeCompare(b.name))
        .map(({ name, detail, tokens }) => ({ name, detail, tokens })),
    })
  }
  if (systemToolItems.length > 0) {
    lists.push({
      name: 'System tools',
      items: systemToolItems
        .sort((a, b) => b.raw - a.raw || a.name.localeCompare(b.name))
        .slice(0, 20)
        .map(({ name, detail, tokens }) => ({ name, detail, tokens })),
    })
  }

  const model =
    gen.modelDisplayName ??
    resolveAgyModelName({
      responseModel: gen.responseModel,
      model: gen.model,
      extraModelEnum: gen.extraMeta.model_enum,
    })

  return {
    model,
    used,
    size,
    categories,
    lists,
    observedAt: now,
  }
}

function maxOptionalInt(a: number | null, b: number | null): number | null {
  if (a === null) return b
  if (b === null) return a
  return Math.max(a, b)
}

function readMaxGenMetadataIdx(db: DatabaseSync): number | null {
  try {
    const row = db.prepare('SELECT MAX(idx) AS maxIdx FROM gen_metadata').get() as
      { maxIdx?: unknown } | undefined
    return typeof row?.maxIdx === 'number' && Number.isFinite(row.maxIdx) ? row.maxIdx : null
  } catch {
    return null
  }
}

interface AgyStepsGuard {
  compactedWithoutReply: boolean
  floorGenIdx: number | null
  laggingGenIdx: number | null
}

function inspectAgyStepsGuard(db: DatabaseSync): AgyStepsGuard {
  const empty: AgyStepsGuard = {
    compactedWithoutReply: false,
    floorGenIdx: null,
    laggingGenIdx: null,
  }
  try {
    const table = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps' LIMIT 1")
      .get()
    if (!table) return empty
  } catch {
    return empty
  }

  const stepRows = db
    .prepare(
      `SELECT idx, step_type, metadata FROM steps WHERE step_type IN (${AGY_PLANNER_STEP_TYPE}, ${AGY_CHECKPOINT_STEP_TYPE}) ORDER BY idx DESC LIMIT 16`,
    )
    .all() as { idx?: unknown; step_type?: unknown; metadata?: unknown }[]
  if (stepRows.length === 0) return empty

  const parsed = stepRows
    .filter(
      (r): r is { idx: number; step_type: number; metadata?: unknown } =>
        typeof r.idx === 'number' && typeof r.step_type === 'number',
    )
    .map((r) => ({
      idx: r.idx,
      stepType: r.step_type,
      meta: r.metadata ? decodeAgyStepMetadata(r.metadata, r.idx) : null,
    }))
  if (parsed.length === 0) return empty

  const latestCheckpoint = parsed.find((r) => r.stepType === AGY_CHECKPOINT_STEP_TYPE) ?? null
  let floorGenIdx: number | null = null
  if (latestCheckpoint) {
    const postPlanners = parsed.filter(
      (r) => r.stepType === AGY_PLANNER_STEP_TYPE && r.idx > latestCheckpoint.idx,
    )
    if (postPlanners.length === 0) {
      return { compactedWithoutReply: true, floorGenIdx: null, laggingGenIdx: null }
    }
    const oldestPostWithIdx = [...postPlanners]
      .reverse()
      .find((r) => r.meta?.genMetadataIdx !== null && r.meta?.genMetadataIdx !== undefined)
    const checkpointGenIdx =
      latestCheckpoint.meta?.genMetadataIdx !== null &&
      latestCheckpoint.meta?.genMetadataIdx !== undefined
        ? latestCheckpoint.meta.genMetadataIdx
        : null
    const postGenIdx =
      oldestPostWithIdx?.meta?.genMetadataIdx !== null &&
      oldestPostWithIdx?.meta?.genMetadataIdx !== undefined
        ? oldestPostWithIdx.meta.genMetadataIdx
        : null
    if (checkpointGenIdx !== null || postGenIdx !== null) {
      floorGenIdx =
        checkpointGenIdx !== null && postGenIdx !== null
          ? Math.max(checkpointGenIdx, postGenIdx)
          : (postGenIdx ?? checkpointGenIdx)
    } else {
      const prePlanner = parsed.find(
        (r) => r.stepType === AGY_PLANNER_STEP_TYPE && r.idx < latestCheckpoint.idx,
      )
      if (
        prePlanner?.meta?.genMetadataIdx !== null &&
        prePlanner?.meta?.genMetadataIdx !== undefined
      ) {
        floorGenIdx = prePlanner.meta.genMetadataIdx + 1
      } else {
        const anyPostGen = postPlanners.some((r) => r.meta?.genMetadataIdx != null)
        if (!anyPostGen && latestCheckpoint.meta?.genMetadataIdx == null) {
          return { compactedWithoutReply: true, floorGenIdx: null, laggingGenIdx: null }
        }
      }
    }
  }

  const latestPlanner = parsed.find((r) => r.stepType === AGY_PLANNER_STEP_TYPE) ?? null
  const laggingGenIdx =
    latestPlanner?.meta?.genMetadataIdx !== null &&
    latestPlanner?.meta?.genMetadataIdx !== undefined
      ? latestPlanner.meta.genMetadataIdx
      : null
  return { compactedWithoutReply: false, floorGenIdx, laggingGenIdx }
}

export async function readAgyMaxGenIdxFromDb(dbFile: string): Promise<number | null> {
  return withAgySqliteReadOnly(dbFile, (db) => readMaxGenMetadataIdx(db))
}

export async function readAgyContextSnapshotFromDb(
  dbFile: string,
  now: number,
  minGenIdx: number | null,
): Promise<AgyContextSnapshot> {
  return (
    (await withAgySqliteReadOnly(dbFile, (db) => {
      const maxGenIdx = readMaxGenMetadataIdx(db)
      const guard = inspectAgyStepsGuard(db)
      if (guard.compactedWithoutReply) return { breakdown: null, maxGenIdx }
      if (guard.laggingGenIdx !== null && (maxGenIdx === null || maxGenIdx < guard.laggingGenIdx)) {
        return { breakdown: null, maxGenIdx }
      }
      const floor = maxOptionalInt(guard.floorGenIdx, minGenIdx)
      if (floor !== null && (maxGenIdx === null || maxGenIdx < floor)) {
        return { breakdown: null, maxGenIdx }
      }
      const rows = db
        .prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 8')
        .all() as {
        idx?: unknown
        data?: unknown
      }[]
      for (const row of rows) {
        if (floor !== null && typeof row.idx === 'number' && row.idx < floor) break
        if (!row.data) continue
        const gen = decodeAgyGenMetadata(row.data, { includeContext: true })
        if (!gen) continue
        const breakdown = mapAgyContextBreakdown(gen, now)
        if (breakdown) return { breakdown, maxGenIdx }
      }
      return { breakdown: null, maxGenIdx }
    })) ?? { breakdown: null, maxGenIdx: null }
  )
}

interface GenPlaceholderCacheEntry {
  statSig: string
  lastGenIdx: number
  rowCount: number
  placeholderMap: Map<string, string>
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
  const hasResponseModel = resolveAgyResponseModel(gen.responseModel) !== null
  for (const raw of [gen.extraMeta.model_enum, gen.model, gen.usage?.model]) {
    if (!isAgyPlaceholderModel(raw)) continue
    const key = raw!.trim().toUpperCase()
    if (!placeholderMap.has(key) || (hasResponseModel && !authoritative.has(key))) {
      placeholderMap.set(key, resolved)
      if (hasResponseModel) authoritative.add(key)
    }
  }
}

/** Incrementally reads and caches placeholder model mappings from `gen_metadata` per `dbFile`. */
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
      // Fall back to a full scan if incremental reading fails.
    }
  }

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

export async function readAgyDbStepSupplementFromDb(
  dbFile: string,
  stepIndex: number,
  statSig: string | null,
): Promise<AgyDbStepSupplement | null> {
  return withAgySqliteReadOnly(dbFile, (db) => {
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
    const responseModel = resolveAgyResponseModel(gen?.responseModel)
    let model =
      responseModel ??
      resolveAgyModelName({
        responseModel: gen?.responseModel,
        model: meta.modelUsage?.model ?? meta.generatorModel ?? gen?.model,
        extraModelEnum: gen?.extraMeta.model_enum,
        displayName: gen?.modelDisplayName,
      })
    if (!model || isAgyPlaceholderModel(model)) {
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
    return { thinking, ttftMs, streamingMs, model, responseModel }
  })
}
