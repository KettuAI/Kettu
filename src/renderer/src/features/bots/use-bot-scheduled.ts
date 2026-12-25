import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { botChats, type BotView } from '@shared/bots'
import { isScheduledTask } from '@shared/scheduled-tasks'
import type { BackgroundTaskView } from '@shared/thread'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'

export type BotScheduledEntry =
  | {
      kind: 'task'
      key: string
      chatId: string | null
      chatTitle: string | null
      sessionId: string
      task: BackgroundTaskView
    }
  | {
      kind: 'summary'
      key: string
      chatId: string | null
      chatTitle: string | null
      sessionId: string
      count: number
      nextAt: number | null
    }

export interface BotScheduledSummary {
  count: number
  items: BotScheduledEntry[]
}

/** Collects active scheduled tasks across all open non-archived chats of `bot`. */
export function useBotScheduledTasks(bot: BotView): BotScheduledSummary {
  const chats = useMemo(() => {
    const out: { chatId: string | null; title: string | null; sessionId: string }[] = []
    const seen = new Set<string>()
    for (const chat of botChats(bot)) {
      if (chat.archived || !chat.sessionId || seen.has(chat.sessionId)) continue
      seen.add(chat.sessionId)
      out.push({ chatId: chat.id, title: chat.title || null, sessionId: chat.sessionId })
    }
    if (bot.mainSessionId && !seen.has(bot.mainSessionId)) {
      out.push({ chatId: null, title: null, sessionId: bot.mainSessionId })
    }
    return out
  }, [bot])

  const summaries = useSessionsStore(useShallow((s) => chats.map((chat) => s.byId[chat.sessionId])))
  const backgrounds = useThreadsStore(
    useShallow((s) => chats.map((chat) => s.replicas[chat.sessionId]?.state?.session.background)),
  )

  return useMemo(() => {
    const items: BotScheduledEntry[] = []
    let count = 0
    for (let i = 0; i < chats.length; i++) {
      const chat = chats[i]!
      const summary = summaries[i]
      if (summary && summary.archivedAt !== null) continue
      const bg = backgrounds[i]
      const listed = bg?.filter((task) => task.status === 'running' && isScheduledTask(task)) ?? []
      const metaCount = summary?.stillRunning?.scheduled ?? 0
      const chatCount = Math.max(listed.length, metaCount)
      if (chatCount <= 0) continue
      count += chatCount
      if (listed.length > 0) {
        for (const task of listed) {
          items.push({
            kind: 'task',
            key: `${chat.sessionId}:${task.id}`,
            chatId: chat.chatId,
            chatTitle: chat.title,
            sessionId: chat.sessionId,
            task,
          })
        }
      } else {
        items.push({
          kind: 'summary',
          key: `${chat.sessionId}:summary`,
          chatId: chat.chatId,
          chatTitle: chat.title,
          sessionId: chat.sessionId,
          count: chatCount,
          nextAt: summary?.stillRunning?.nextScheduledAt ?? null,
        })
      }
    }
    return { count, items }
  }, [backgrounds, chats, summaries])
}
