import { useEffect } from 'react'
import { create } from 'zustand'
import type { BotSpaceList } from '@shared/bots'
import { useBotsStore } from '@renderer/stores/bots'

/** The last listing of each Bot's space, shared by the panel's head and its Space view. */
export const useSpaceStore = create<{ lists: Record<string, BotSpaceList> }>(() => ({ lists: {} }))

export async function refreshSpace(botId: string): Promise<void> {
  const list = await useBotsStore.getState().listSpace(botId)
  useSpaceStore.setState((s) => ({ lists: { ...s.lists, [botId]: list } }))
}

/** How many entries the Bot's space holds at its top level, read while `active`. */
export function useSpaceFileCount(botId: string, active: boolean): number | null {
  const list = useSpaceStore((s) => s.lists[botId])
  useEffect(() => {
    if (active) void refreshSpace(botId).catch(() => {})
  }, [botId, active])
  return list ? list.notes.length + list.inbox.length + list.temp.length : null
}
