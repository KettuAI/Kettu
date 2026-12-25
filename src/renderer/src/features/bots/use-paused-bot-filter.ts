// Shared live-state filter hook applying the sidebar's "Hide paused Bots" preference across the
// sidebar Bot lists and Bot pickers, reusing existing BotView counts and resolveBotLiveSidebarState.

import { useMemo } from 'react'
import type { SessionSummary } from '@shared/agent-host'
import { resolveBotLiveSidebarState } from '@shared/bot-sidebar-state'
import { botChats, type BotRequest, type BotView } from '@shared/bots'
import {
  filterVisibleBots,
  type FilterVisibleBotsResult,
  type PausedBotVisibilityContext,
} from '@shared/sidebar-bots'
import type { TaskSummary } from '@shared/workflow'
import { collectBotWorkflowTasks } from '@shared/bot-sidebar-state'
import { botIdOfSession } from '@renderer/stores/bot-pages'
import { botSendPending, requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { botWorkTrees, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { useViewStore } from '@renderer/stores/view'

const EMPTY_REQUESTS: Readonly<Record<string, BotRequest>> = {}
const EMPTY_SESSIONS: Readonly<Record<string, SessionSummary>> = {}
const EMPTY_TASKS: Readonly<Record<string, TaskSummary>> = {}
const EMPTY_PENDING: Record<string, never> = {}

/**
 * Filters Bot entries according to the persisted `hidePausedBots` sidebar preference while keeping
 * paused Bots that are waiting on the user or still finishing work. Subscribes to live session,
 * request, and workflow stores only when `hidePausedBots` is enabled and a paused Bot is present.
 */
export function useFilteredBotEntries<T extends { readonly bot: BotView; readonly away?: boolean }>(
  entries: readonly T[],
  options?: { enabled?: boolean; alwaysKeepId?: string | null },
): FilterVisibleBotsResult<T> {
  const hidePausedPref = useViewStore((s) => s.hidePausedBots)
  const hidePaused = (options?.enabled ?? true) && hidePausedPref
  const alwaysKeepId = options?.alwaysKeepId ?? null
  const active = hidePaused && entries.some((entry) => entry.bot.paused)

  const requestsById = useBotsStore((s) => (active ? s.requestsById : EMPTY_REQUESTS))
  const pendingMain = useBotsStore((s) => (active ? s.pendingMain : EMPTY_PENDING))
  const pendingChat = useBotsStore((s) => (active ? s.pendingChat : EMPTY_PENDING))
  const sessionsById = useSessionsStore((s) => (active ? s.byId : EMPTY_SESSIONS))
  const taskSummaries = useTasksStore((s) => (active ? s.summaries : EMPTY_TASKS))

  return useMemo(() => {
    if (!active) return { visible: [...entries], hidden: [], hiddenCount: 0 }
    const workTrees = botWorkTrees(sessionsById)
    const contextOf = (entry: T): PausedBotVisibilityContext | undefined => {
      const { bot } = entry
      if (!bot.paused) return undefined
      const away = entry.away === true
      const requests = requestsOfBot(requestsById, bot.id)
      const openChats = botChats(bot).filter((chat) => !chat.archived)
      const workSummaries = (workTrees.get(bot.id) ?? []).map((node) => node.summary)
      const workflowTasks = collectBotWorkflowTasks(bot, requests, taskSummaries, botIdOfSession)
      const hasPendingSend = botSendPending({ pendingMain, pendingChat }, bot, openChats)
      const live = resolveBotLiveSidebarState({
        bot,
        openChats,
        chatSummaries: sessionsById,
        workSummaries,
        workflowTasks,
        hasPendingSend,
        away,
      })
      return { live, requests, workSummaries }
    }
    const base = filterVisibleBots(entries, { hidePaused: true, contextOf })
    if (!alwaysKeepId || !base.hidden.some((entry) => entry.bot.id === alwaysKeepId)) return base
    const hiddenSet = new Set(
      base.hidden.filter((entry) => entry.bot.id !== alwaysKeepId).map((entry) => entry.bot.id),
    )
    const visible = entries.filter((entry) => !hiddenSet.has(entry.bot.id))
    const hidden = entries.filter((entry) => hiddenSet.has(entry.bot.id))
    return { visible, hidden, hiddenCount: hidden.length }
  }, [
    active,
    entries,
    alwaysKeepId,
    requestsById,
    pendingMain,
    pendingChat,
    sessionsById,
    taskSummaries,
  ])
}
