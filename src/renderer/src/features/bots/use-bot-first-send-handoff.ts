import { useEffect, useState } from 'react'
import type { UserContent } from '@shared/thread'
import { toast } from '@renderer/components/ui/toast'
import { preloadRenderers, useRenderersReady } from '@renderer/features/session/markdown/preload'
import { errorMessage } from '@renderer/lib/host'
import { closeBotMemoryDoc, setBotRecord } from '@renderer/stores/bot-panel'
import { botEmptyStartKey, useBotsStore } from '@renderer/stores/bots'
import { focusSession, useThreadsStore } from '@renderer/stores/threads'
import { guardMainNavigation } from '@renderer/stores/unsaved-guard'
import { closeBotManage } from '@renderer/stores/view'

export interface BotFirstPendingPrompt {
  content: UserContent[]
  startedAt: number
}

/**
 * Keeps the first-send `FirstMessage` + `StartingComposer` view mounted across the gap between
 * `bots.sendChat` creating a session and `SessionView` having its summary, thread replica, and
 * Markdown renderer ready, preventing transient `<ThreadSkeleton />` (without composer) or bounce-
 * back flashes into `BotEmptyComposer`.
 */
export function useBotFirstSendHandoff({
  botId,
  chatId,
  isDefaultMain,
  chatSessionId,
  hasChatSummary,
  waitingSummary,
  external,
}: {
  botId: string
  chatId: string | null
  isDefaultMain: boolean
  chatSessionId: string | null
  hasChatSummary: boolean
  /** True while initial local sessions or `needsChatSync` are still hydrating `chatSessionId`. */
  waitingSummary: boolean
  external: boolean
}): BotFirstPendingPrompt | null {
  const pendingKey = chatId ? botEmptyStartKey(botId, chatId) : null
  const storePending = useBotsStore((s) => {
    if (external || !pendingKey) return null
    return isDefaultMain
      ? (s.pendingMain?.[botId] ?? s.pendingChat?.[pendingKey] ?? null)
      : (s.pendingChat?.[pendingKey] ?? null)
  })
  const hasReplica = useThreadsStore((s) =>
    chatSessionId ? Boolean(s.replicas[chatSessionId]?.state) : false,
  )
  const replicaError = useThreadsStore((s) =>
    chatSessionId ? s.replicas[chatSessionId]?.status === 'error' : false,
  )
  const renderersReady = useRenderersReady()

  const handoffKey = chatId ? `${botId}:${chatId}` : null
  const [latched, setLatched] = useState<{
    key: string
    prompt: BotFirstPendingPrompt
  } | null>(null)

  const latchedForChat = latched !== null && latched.key === handoffKey ? latched.prompt : null

  const sessionReady =
    chatSessionId !== null && hasChatSummary && (hasReplica || replicaError) && renderersReady
  const summarySettledMissing = chatSessionId !== null && !hasChatSummary && !waitingSummary

  let active: BotFirstPendingPrompt | null = null
  if (!external && handoffKey !== null) {
    if (storePending !== null) {
      active = storePending
      if (latched?.key !== handoffKey || latched.prompt !== storePending) {
        setLatched({ key: handoffKey, prompt: storePending })
      }
    } else if (latchedForChat !== null) {
      if (chatSessionId === null || sessionReady || summarySettledMissing) {
        setLatched(null)
      } else {
        active = latchedForChat
      }
    }
  } else if (latched !== null) {
    setLatched(null)
  }

  useEffect(() => {
    if (!active || !chatSessionId) return
    preloadRenderers()
    if (hasChatSummary) void focusSession(chatSessionId)
  }, [active, chatSessionId, hasChatSummary])

  return active
}

/** Starts a new Bot chat and closes Bot settings, memory doc, and work record views. */
export function useNewBotChat(botId: string): { busy: boolean; open: () => void } {
  const newChat = useBotsStore((s) => s.newChat)
  const [busy, setBusy] = useState(false)
  const open = () => {
    if (busy) return
    guardMainNavigation(() => {
      setBusy(true)
      closeBotManage()
      closeBotMemoryDoc()
      setBotRecord(botId, false)
      newChat(botId)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
        .finally(() => setBusy(false))
    })
  }
  return { busy, open }
}
