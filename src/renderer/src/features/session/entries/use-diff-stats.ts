import { useEffect, useState } from 'react'
import { diffHunkStats, hunksOfDiff } from '@shared/diff-hunks'
import {
  isDiffContentItem,
  type AnyToolContent,
  type DiffContent,
  type DiffContentItem,
  type DiffHunk,
} from '@shared/thread'
import type { DiffStats, DiffStatsInput } from '../markdown/diff-stats'
import DiffStatsWorker from '../markdown/diff-stats-worker?worker'

/** 结构化 Diff 缓存项：同时记录结构字段快照，确保任何字段或 hunk 变动都能精确失效。 */
interface CachedStructuredStats {
  oldText: string | null
  newText: string
  oldStart: number | undefined
  newStart: number | undefined
  atStart: boolean | undefined
  atEnd: boolean | undefined
  oldLineCount: number | undefined
  newLineCount: number | undefined
  hunks: readonly DiffHunk[] | undefined
  stats: DiffStats
}

const statsCache = new WeakMap<object, DiffStats>()
const structuredStatsCache = new WeakMap<object, CachedStructuredStats>()
// Diffs whose count failed: they show no count, but no card waits for them.
const uncountable = new WeakSet<object>()

function sameStructuredDiff(cached: CachedStructuredStats, diff: DiffContent): boolean {
  if (
    cached.oldText !== diff.oldText ||
    cached.newText !== diff.newText ||
    cached.oldStart !== diff.oldStart ||
    cached.newStart !== diff.newStart ||
    cached.atStart !== diff.atStart ||
    cached.atEnd !== diff.atEnd ||
    cached.oldLineCount !== diff.oldLineCount ||
    cached.newLineCount !== diff.newLineCount
  ) {
    return false
  }
  const prevHunks = cached.hunks
  const nextHunks = diff.hunks
  if (prevHunks === undefined && nextHunks === undefined) return true
  if (!prevHunks || !nextHunks || prevHunks.length !== nextHunks.length) return false
  for (let i = 0; i < prevHunks.length; i++) {
    const a = prevHunks[i]!
    const b = nextHunks[i]!
    if (
      a.oldStart !== b.oldStart ||
      a.newStart !== b.newStart ||
      a.oldText !== b.oldText ||
      a.newText !== b.newText ||
      a.atStart !== b.atStart ||
      a.atEnd !== b.atEnd
    ) {
      return false
    }
  }
  return true
}

/** 结构化 Diff 同步 O(H) 统计（含字段级快照缓存），免去 Worker 往返。 */
function structuredStatsOf(diff: DiffContent): DiffStats | undefined {
  if (hunksOfDiff(diff) === null) return undefined
  const cached = structuredStatsCache.get(diff)
  if (cached && sameStructuredDiff(cached, diff)) {
    return cached.stats
  }
  const counted = diffHunkStats(diff)
  if (!counted) return undefined
  const stats: DiffStats = { insertions: counted.additions, deletions: counted.deletions }
  structuredStatsCache.set(diff, {
    oldText: diff.oldText,
    newText: diff.newText,
    oldStart: diff.oldStart,
    newStart: diff.newStart,
    atStart: diff.atStart,
    atEnd: diff.atEnd,
    oldLineCount: diff.oldLineCount,
    newLineCount: diff.newLineCount,
    // 复制每个 hunk 的值快照，防止外部原地修改 hunk 属性导致缓存失真。
    hunks: diff.hunks?.map((h) => ({ ...h })),
    stats,
  })
  return stats
}

function digestStats(diff: DiffContentItem): DiffStats | null | undefined {
  if (diff.type !== 'digest') return undefined
  if (diff.added === null || diff.removed === null) return null
  return { insertions: diff.added, deletions: diff.removed }
}

const settled = (diff: DiffContentItem): boolean =>
  diff.type === 'digest' ||
  hunksOfDiff(diff) !== null ||
  statsCache.has(diff) ||
  uncountable.has(diff)

function statsOf(diff: DiffContentItem): DiffStats | null {
  const digested = digestStats(diff)
  if (digested !== undefined) return digested
  if (diff.type === 'diff') {
    const structured = structuredStatsOf(diff)
    if (structured !== undefined) return structured
  }
  return statsCache.get(diff) ?? null
}

/** Diffs a worker counts, sent in one message. */
export interface DiffJob {
  id: number
  diffs: DiffStatsInput[]
}

export interface DiffJobResult {
  id: number
  stats: (DiffStats | { error: string })[]
}

// Diffs are counted in a worker, a batch at a time, since diffing a large file takes long enough
// to drop frames; opening a thread full of edits spends no frame on them.
const waiting = new Set<DiffContent>()
const listeners = new Set<() => void>()
const jobs = new Map<number, DiffContent[]>()
let batch: DiffContent[] = []
let worker: Worker | null = null
// Set once the worker failed to start: the rest are counted here.
let workerFailed = false
let nextJob = 1

function startWorker(): Worker {
  const started = new DiffStatsWorker()
  started.onmessage = (event: MessageEvent<DiffJobResult>) => settle(event.data)
  started.onerror = (event) => {
    console.warn(`The diff counting worker failed: ${event.message}`)
    workerFailed = true
    worker = null
    started.terminate()
    for (const id of [...jobs.keys()]) void countHere(id)
  }
  return started
}

function send(): void {
  const diffs = batch
  batch = []
  const id = nextJob++
  jobs.set(id, diffs)
  if (workerFailed) {
    void countHere(id)
    return
  }
  worker ??= startWorker()
  const job: DiffJob = {
    id,
    diffs: diffs.map((d) => ({
      path: d.path,
      oldText: d.oldText,
      newText: d.newText,
      ...(d.oldStart !== undefined ? { oldStart: d.oldStart } : {}),
      ...(d.newStart !== undefined ? { newStart: d.newStart } : {}),
      ...(d.atStart !== undefined ? { atStart: d.atStart } : {}),
      ...(d.atEnd !== undefined ? { atEnd: d.atEnd } : {}),
      ...(d.hunks !== undefined ? { hunks: d.hunks } : {}),
      ...(d.oldLineCount !== undefined ? { oldLineCount: d.oldLineCount } : {}),
      ...(d.newLineCount !== undefined ? { newLineCount: d.newLineCount } : {}),
    })),
  }
  worker.postMessage(job)
}

async function countHere(id: number): Promise<void> {
  const { diffStats } = await import('../markdown/diff-stats')
  const diffs = jobs.get(id) ?? []
  settle({
    id,
    stats: diffs.map((d) => {
      try {
        return diffStats(d)
      } catch (error) {
        return { error: String((error as Error)?.message ?? error) }
      }
    }),
  })
}

function settle({ id, stats }: DiffJobResult): void {
  const diffs = jobs.get(id)
  if (!diffs) return
  jobs.delete(id)
  diffs.forEach((diff, i) => {
    const counted = stats[i]
    waiting.delete(diff)
    if (!counted || 'error' in counted) {
      console.error(`Could not count the lines of a diff of ${diff.path}: ${counted?.error}`)
      uncountable.add(diff)
    } else statsCache.set(diff, counted)
  })
  for (const listener of [...listeners]) listener()
}

function count(diffs: DiffContent[]): void {
  const first = batch.length === 0
  for (const diff of diffs) {
    if (settled(diff) || waiting.has(diff)) continue
    waiting.add(diff)
    batch.push(diff)
  }
  // The diffs a render asks for go in one message.
  if (first && batch.length > 0) queueMicrotask(send)
}

/** Counts the diffs later and calls `done` once all of them are; returns a function to stop. */
function countLater(diffs: DiffContent[], done: () => void): () => void {
  const listener = () => {
    if (!diffs.every(settled)) return
    listeners.delete(listener)
    done()
  }
  listeners.add(listener)
  count(diffs)
  return () => listeners.delete(listener)
}

/** Insertions and deletions over the diffs, or null until all of them are counted. */
export function useDiffStats(content: readonly AnyToolContent[]): DiffStats | null {
  const diffs = content.filter(isDiffContentItem)
  const fullDiffs = diffs.filter((d): d is DiffContent => d.type === 'diff')
  const done = diffs.length > 0 && diffs.every(settled)
  const [, setVersion] = useState(0)
  useEffect(() => {
    if (done || fullDiffs.length === 0) return
    return countLater(fullDiffs, () => setVersion((v) => v + 1))
    // Re-subscribe only when the input list changes or its diffs are still waiting to be counted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content, done])
  if (!done) return null
  let insertions = 0
  let deletions = 0
  for (const d of diffs) {
    const s = statsOf(d)
    if (!s) return null
    insertions += s.insertions
    deletions += s.deletions
  }
  return { insertions, deletions }
}

/** Whether every diff `useDiffStats` was given is counted or failed to count. */
export function diffsSettled(content: readonly AnyToolContent[]): boolean {
  return content.every((c) => !isDiffContentItem(c) || settled(c))
}

/** The counts over diffs `useDiffStats` has loaded, or null while any is still to count. */
export function cachedStats(diffs: readonly AnyToolContent[]): DiffStats | null {
  let insertions = 0
  let deletions = 0
  for (const d of diffs) {
    if (!isDiffContentItem(d)) return null
    const s = statsOf(d)
    if (!s) return null
    insertions += s.insertions
    deletions += s.deletions
  }
  return { insertions, deletions }
}
