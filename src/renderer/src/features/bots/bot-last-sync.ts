// When this device last had a Bot's state from its home computer, while that computer is offline.

import { botHost } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, useOtherHost } from '@renderer/stores/hosts'

/** Whether a Bot's home computer is offline now, and when this device last synced with it. */
export function useBotLastSync(botId: string | undefined): {
  offline: boolean
  at: number | null
} {
  const homeId = useBotsStore((s) => (botId ? (s.homes[botId] ?? null) : null))
  const hostId = botId ? (homeId ?? botHost(botId)) : null
  const syncedAt = useBotsStore((s) => s.syncedAt[hostId ?? ''])
  const home = useOtherHost(hostId)
  if (!home || !isAway(home.connection)) return { offline: false, at: null }
  // The later of when the connection ended and the last state it sent: a quiet one sends none.
  const at = Math.max(home.lastOnlineAt ?? 0, syncedAt ?? 0)
  return { offline: true, at: at > 0 ? at : null }
}
