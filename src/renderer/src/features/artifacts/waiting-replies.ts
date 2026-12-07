// 统计产物中等待用户回复的评论串数量（未解决且最后一条由代理发出）：
// 仅针对视口内卡片或开启“待回复”筛选时按并发上限拉取，并按产物 ID 分桶订阅避免全局广播重渲染。

import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { CommentThread } from '@shared/artifact-comments'
import { host } from '@renderer/lib/host'
import { onArtifactEvent } from '@renderer/stores/artifacts'

const AT_ONCE = 3
const EMPTY_COUNTS: ReadonlyMap<string, number> = new Map()
const noopSubscribe = () => () => {}

const counts = new Map<string, number>()
const waiting: string[] = []
const listenersById = new Map<string, Set<() => void>>()
const allListeners = new Set<() => void>()
let reading = 0
let watching = false
let version = 0
let shot: ReadonlyMap<string, number> = new Map()
let shotVersion = 0

function subscribeAll(listener: () => void): () => void {
  allListeners.add(listener)
  return () => allListeners.delete(listener)
}

function subscribeId(id: string, listener: () => void): () => void {
  let set = listenersById.get(id)
  if (!set) {
    set = new Set()
    listenersById.set(id, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0) listenersById.delete(id)
  }
}

function notifyId(id: string): void {
  version++
  const set = listenersById.get(id)
  if (set) {
    for (const listener of [...set]) listener()
  }
  for (const listener of [...allListeners]) listener()
}

function notifyAll(): void {
  version++
  for (const set of [...listenersById.values()]) {
    for (const listener of [...set]) listener()
  }
  for (const listener of [...allListeners]) listener()
}

export function waitsForReply(thread: CommentThread): boolean {
  const last = thread.comments.at(-1)
  return thread.resolvedAt === null && thread.comments.length > 1 && last?.author.session != null
}

function watch(): void {
  if (watching) return
  watching = true
  onArtifactEvent((event) => {
    if (event.type !== 'artifacts.comments' || !counts.has(event.id)) return
    counts.delete(event.id)
    notifyId(event.id)
  })
}

function pump(): void {
  if (reading >= AT_ONCE) return
  const id = waiting.shift()
  if (!id) return
  reading++
  host('artifacts.comments', { id })
    .then((threads) => threads.filter(waitsForReply).length)
    .catch(() => 0)
    .then((count) => {
      const prev = counts.get(id)
      counts.set(id, count)
      if (prev !== count) notifyId(id)
    })
    .finally(() => {
      reading--
      pump()
    })
  pump()
}

/** 清理已缓存的待回复评论计数（例如切换账号后调用）。 */
export function clearWaitingRepliesCache(): void {
  counts.clear()
  waiting.length = 0
  notifyAll()
}

/** 将尚未读取的产物 ID 加入拉取队列；已在队列中的保持原顺序。 */
export function readWaitingReplies(ids: readonly string[]): void {
  watch()
  for (const id of ids) {
    if (!counts.has(id) && !waiting.includes(id)) waiting.push(id)
  }
  pump()
}

/** 订阅单个产物的待回复评论数，仅在该 ID 的计数变更时触发重渲染。 */
export function useWaitingReplies(id: string, enabled: boolean): number | undefined {
  const subscribe = useCallback((listener: () => void) => subscribeId(id, listener), [id])
  const count = useSyncExternalStore(subscribe, () => counts.get(id))
  useEffect(() => {
    if (enabled) readWaitingReplies([id])
  }, [id, enabled, count])
  return count
}

/** 订阅全量已读待回复计数映射（仅供页面启用“待回复”筛选时使用，`enabled=false` 时零订阅零重渲染）。 */
export function useWaitingCounts(enabled = true): ReadonlyMap<string, number> {
  return useSyncExternalStore(
    enabled ? subscribeAll : noopSubscribe,
    enabled ? snapshot : () => EMPTY_COUNTS,
  )
}

function snapshot(): ReadonlyMap<string, number> {
  if (shotVersion !== version) {
    shot = new Map(counts)
    shotVersion = version
  }
  return shot
}
