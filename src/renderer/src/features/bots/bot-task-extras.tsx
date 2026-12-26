import { useMemo, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import { aggregateBotNeedsYou } from '@shared/bot-needs-you'
import { collectBotWorkflowTasks } from '@shared/bot-sidebar-state'
import { botChats, botRequestChatSession, type BotRequest, type BotView } from '@shared/bots'
import { useNow } from '@renderer/lib/use-now'
import { botIdOfSession } from '@renderer/stores/bot-pages'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { handoffTaskRows } from './bot-handoff-tasks'
import { useBotChannels } from './bot-page-model'
import { GrantAskRow, PausedCallRow, WorkflowRow } from './bot-task-rows'
import { botTaskLists } from './bot-tasks'
import { useChannelWaits } from './channel-view'
import { GroupRow, ReplyRow } from './channel-waits'

/**
 * A group of the Tasks view another feature can add rows to: `done` rows join the finished jobs,
 * by when they ended, and `paused` lists what came while the Bot was paused.
 */
export type BotTaskExtraGroup = 'you' | 'running' | 'queued' | 'host' | 'paused' | 'done'

/**
 * A row another feature adds to a Bot's Tasks view, beside the rows of its work requests, such as
 * a card in one of its chats that waits for the user.
 */
export interface BotTaskExtra {
  key: string
  group: BotTaskExtraGroup
  /** When it came in; rows of a group are sorted by it with the requests'. */
  at: number
  /** The chat it belongs to, for the chat filter; null when it belongs to none. */
  chatSessionId: string | null
  node: ReactNode
}

/** 收集由该 Bot 的对话或工作会话发起、当前仍在运行的工作流任务。 */
export function useBotRunningWorkflowTasks(bot: BotView, requests: readonly BotRequest[]) {
  return useTasksStore(
    useShallow((s) => collectBotWorkflowTasks(bot, requests, s.summaries, botIdOfSession)),
  )
}

/** Subscribes to waiting SessionSummary entries for open non-archived chats of `bot`. */
export function useBotOpenChatSummaries(bot: BotView): Record<string, SessionSummary | undefined> {
  const openChatSessionIds = useMemo(() => {
    const ids: string[] = []
    for (const chat of botChats(bot)) {
      if (!chat.archived && chat.sessionId) ids.push(chat.sessionId)
    }
    return ids
  }, [bot])
  return useSessionsStore(
    useShallow((s) => {
      const map: Record<string, SessionSummary | undefined> = {}
      for (const sessionId of openChatSessionIds) {
        const summary = s.byId[sessionId]
        if (
          summary &&
          summary.archivedAt === null &&
          (summary.status === 'awaiting_permission' || (summary.permissionCount ?? 0) > 0)
        ) {
          map[sessionId] = summary
        }
      }
      return map
    }),
  )
}

/**
 * Every row other features add to `bot`'s Tasks view. A feature with rows of its own calls its
 * hook here, once per render, and appends what it returns.
 */
export function useBotTaskExtras(bot: BotView): BotTaskExtra[] {
  const waits = useChannelWaits(bot)
  const now = useNow()
  const requests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, bot.id)))
  const tasks = useBotRunningWorkflowTasks(bot, requests)
  return useMemo(() => {
    const handoffs = handoffTaskRows(bot)
    const chats = botChats(bot)
    const chatOf = (sessionId: string): string | null => {
      if (chats.some((chat) => chat.sessionId === sessionId)) return sessionId
      const request = requests.find((item) => item.sessionId === sessionId)
      return request ? botRequestChatSession(bot, request) : null
    }
    return [
      ...handoffs,
      ...tasks.map((task) => ({
        key: `workflow:${task.id}`,
        group: task.needsYou ? ('you' as const) : ('running' as const),
        at: task.createdAt,
        chatSessionId: task.from ? chatOf(task.from.sessionId) : null,
        node: <WorkflowRow key={task.id} bot={bot} task={task} />,
      })),
      ...(bot.grantAsks ?? []).map((ask) => {
        const request = requests.find((item) => item.sessionId === ask.sessionId)
        return {
          key: `grant:${ask.entryId}`,
          group: 'you' as const,
          at: ask.expiresAt,
          chatSessionId: chatOf(ask.sessionId),
          node: <GrantAskRow key={ask.entryId} bot={bot} ask={ask} request={request} />,
        }
      }),
      ...(bot.pausedCalls ?? []).map((call) => ({
        key: `paused:${call.id}`,
        group: 'paused' as const,
        at: call.at,
        chatSessionId: null,
        node: <PausedCallRow key={call.id} bot={bot} call={call} now={now} />,
      })),
      ...waits.replies.map(({ reply, channel }) => ({
        key: `channel-reply:${reply.id}`,
        group: 'you' as const,
        at: reply.createdAt,
        chatSessionId: chats.find((chat) => chat.id === reply.chatId)?.sessionId ?? reply.sessionId,
        node: <ReplyRow key={reply.id} bot={bot} reply={reply} channel={channel} />,
      })),
      ...waits.asking.map(({ channel, group }) => ({
        key: `channel-ask:${channel.channelKey}:${group.chatId}`,
        group: 'you' as const,
        at: group.ask?.at ?? group.at,
        chatSessionId: null,
        node: (
          <GroupRow
            key={`${channel.channelKey}:${group.chatId}`}
            bot={bot}
            channel={channel}
            group={group}
          />
        ),
      })),
    ]
  }, [bot, now, requests, tasks, waits])
}

export interface BotColumnCounts {
  waitingTasks: number
  waitingMemory: number
  totalWaiting: number
  working: number
  scheduled: number
}

/** Shared waiting/working counts for the Bot's column header, switcher, and collapsed top bar. */
export function useBotColumnCounts(bot: BotView): BotColumnCounts {
  const requests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, bot.id)))
  const proposals = useBotsStore((s) => s.memoryProposals[bot.id]?.length ?? 0)
  const channels = useBotChannels(bot.id)
  const chatSummaries = useBotOpenChatSummaries(bot)
  const tasks = useBotRunningWorkflowTasks(bot, requests)
  const scheduled = useSessionsStore((s) => {
    let total = 0
    const seen = new Set<string>()
    for (const chat of botChats(bot)) {
      if (chat.archived || !chat.sessionId || seen.has(chat.sessionId)) continue
      seen.add(chat.sessionId)
      const summary = s.byId[chat.sessionId]
      if (summary && summary.archivedAt === null) total += summary.stillRunning?.scheduled ?? 0
    }
    if (bot.mainSessionId && !seen.has(bot.mainSessionId)) {
      const summary = s.byId[bot.mainSessionId]
      if (summary && summary.archivedAt === null) total += summary.stillRunning?.scheduled ?? 0
    }
    return total
  })
  const now = useNow()
  return useMemo(() => {
    const lists = botTaskLists(requests, now)
    const needsYou = aggregateBotNeedsYou({
      bot,
      requests,
      channels,
      sessionsById: chatSummaries,
      workflowTasks: tasks,
    })
    let runningExtras = (bot.handoffs ?? []).filter(
      (handoff) => handoff.toBotId !== bot.id && handoff.status === 'running',
    ).length
    for (const task of tasks) {
      if (!task.needsYou) runningExtras++
    }
    const waitingTasks = needsYou.total
    const working = lists.running.length + runningExtras
    return {
      waitingTasks,
      waitingMemory: proposals,
      totalWaiting: waitingTasks + proposals,
      working,
      scheduled,
    }
  }, [bot, channels, chatSummaries, now, proposals, requests, scheduled, tasks])
}
