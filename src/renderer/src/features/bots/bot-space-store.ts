import { useEffect } from 'react'
import { create } from 'zustand'
import type { BotSpaceList } from '@shared/bots'
import { useBotsStore } from '@renderer/stores/bots'

/** The last listing of each Bot's space, shared by the panel's head and its Space view. */
export const useSpaceStore = create<{ lists: Record<string, BotSpaceList> }>(() => ({ lists: {} }))

const inFlight = new Map<string, Promise<BotSpaceList>>()
const latestSeq = new Map<string, number>()

export interface RefreshSpaceOptions {
  /** 忽略在途去重强制发起新一轮拉取（如刚拖入新文件后）。 */
  force?: boolean
  /** 可注入请求实现，便于纯状态单元测试。 */
  fetchList?: (botId: string) => Promise<BotSpaceList>
}

/** 按 Bot 拉取并缓存工作区文件清单；普通刷新按 botId 合并在途请求，并用递增序号防止旧响应覆写新结果。 */
export function refreshSpace(botId: string, options?: RefreshSpaceOptions): Promise<BotSpaceList> {
  if (!options?.force) {
    const existing = inFlight.get(botId)
    if (existing) return existing
  }
  const fetchList = options?.fetchList ?? ((id: string) => useBotsStore.getState().listSpace(id))
  const seq = (latestSeq.get(botId) ?? 0) + 1
  latestSeq.set(botId, seq)
  const promise = fetchList(botId)
    .then((list) => {
      if (latestSeq.get(botId) === seq) {
        useSpaceStore.setState((s) => ({ lists: { ...s.lists, [botId]: list } }))
      }
      return list
    })
    .finally(() => {
      if (inFlight.get(botId) === promise) inFlight.delete(botId)
    })
  inFlight.set(botId, promise)
  return promise
}

/** How many entries the Bot's space holds at its top level, read while `active`. */
export function useSpaceFileCount(botId: string, active: boolean): number | null {
  const list = useSpaceStore((s) => s.lists[botId])
  useEffect(() => {
    if (active) void refreshSpace(botId).catch(() => {})
  }, [botId, active])
  return list ? list.notes.length + list.inbox.length + list.temp.length : null
}
