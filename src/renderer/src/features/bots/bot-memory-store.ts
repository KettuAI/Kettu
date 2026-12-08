import { create } from 'zustand'
import type { MemoryEntry, MemoryScope } from '@shared/memory'
import { host } from '@renderer/lib/host'

/** 按 Bot 缓存已加载的记忆列表，避免在 Tasks / Memory / Files 间切换时重挂载闪白。 */
export const useBotMemoryStore = create<{
  entries: Record<string, MemoryEntry[]>
}>(() => ({ entries: {} }))

const inFlight = new Map<string, Promise<MemoryEntry[]>>()

/** 拉取并更新指定 Bot 的记忆列表缓存；并发请求按 botId 合并去重。 */
export function refreshBotMemory(
  botId: string,
  fetchList: (scope: MemoryScope) => Promise<MemoryEntry[]> = (scope) =>
    host('memory.list', { scope }),
): Promise<MemoryEntry[]> {
  const existing = inFlight.get(botId)
  if (existing) return existing
  const scope: MemoryScope = { layer: 'bot', botId }
  const promise = fetchList(scope)
    .then((list) => {
      useBotMemoryStore.setState((s) => ({
        entries: { ...s.entries, [botId]: list },
      }))
      return list
    })
    .finally(() => {
      if (inFlight.get(botId) === promise) inFlight.delete(botId)
    })
  inFlight.set(botId, promise)
  return promise
}
