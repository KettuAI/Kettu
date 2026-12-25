import { useMemo } from 'react'
import { resolveBotLiveSidebarState } from '@shared/bot-sidebar-state'
import { botChats, type BotStatus, type BotView } from '@shared/bots'
import type { TaskSummary } from '@shared/workflow'
import { botSendPending, useBotsStore } from '@renderer/stores/bots'
import { botWorkTrees, useSessionsStore } from '@renderer/stores/sessions'
/** The live status the sidebar's avatar of `bot` shows, so the profile's avatars match it. */
export function useBotAvatarStatus(
  bot: BotView,
  workflowTasks: readonly TaskSummary[],
  away: boolean,
): BotStatus {
  const openChats = useMemo(() => botChats(bot).filter((chat) => !chat.archived), [bot])
  const hasPendingSend = useBotsStore((s) => botSendPending(s, bot, openChats))
  return useSessionsStore(
    (s) =>
      resolveBotLiveSidebarState({
        bot,
        openChats,
        chatSummaries: s.byId,
        workSummaries: (botWorkTrees(s.byId).get(bot.id) ?? []).map((node) => node.summary),
        workflowTasks,
        hasPendingSend,
        away,
      }).effectiveStatus,
  )
}
