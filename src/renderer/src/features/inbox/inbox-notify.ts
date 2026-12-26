// Pure helper that decides whether an incoming `agentInbox.changed` item should show
// the in-app new-message toast under the title bar.

import { agentInboxSenderKey, type AgentInboxItem } from '@shared/agent-inbox'
import { agentInboxHostKey } from '@shared/home-inbox'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useBotsStore } from '@renderer/stores/bots'
import { useRoutinesStore } from '@renderer/stores/routines'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { useViewStore } from '@renderer/stores/view'
import { useInboxUiStore } from './inbox-store'
import { resolveItemSender } from './senders-model'

/** Triggers the in-app new-message toast for a live incoming `agentInbox.changed` item. */
export function notifyInboxMessageArrived(item: AgentInboxItem, hostId: string | null): void {
  if (!item.unread || item.status !== 'open') return
  const sender = resolveItemSender(item)
  const hKey = agentInboxHostKey(hostId)
  const muted = useAgentInboxStore.getState().mutedByHost?.[hKey] ?? []
  if (muted.some((m) => m.kind === sender.kind && m.id === sender.id)) return

  const senderKey = agentInboxSenderKey(hostId, sender)
  const view = useViewStore.getState()
  const ui = useInboxUiStore.getState()
  // Quiet if the user is already reading this sender in Inbox.
  if (view.main.kind === 'overview' && !view.settings.open && ui.selectedSenderKey === senderKey) {
    return
  }

  const sessionsById = useSessionsStore.getState().byId
  const botsById = useBotsStore.getState().byId
  const routinesById = useRoutinesStore.getState().byId
  const tasksById = useTasksStore.getState().summaries

  const session = sessionsById[item.sessionId]
  const bot = item.botId ? botsById[item.botId] : undefined
  const routine = item.routineId ? routinesById[item.routineId] : undefined
  const task = item.taskId ? tasksById[item.taskId] : undefined

  const senderName =
    sender.kind === 'bot'
      ? (bot?.name ?? item.taskTitle ?? sender.id)
      : sender.kind === 'routine'
        ? (routine?.name ?? item.taskTitle ?? sender.id)
        : sender.kind === 'task'
          ? (task?.title ?? item.taskTitle ?? sender.id)
          : (session ? sessionTitle(session) : null) || item.taskTitle || sender.id

  useInboxUiStore.getState().showInboxToast({
    itemId: item.id,
    senderKey,
    hostId,
    senderName,
    title: item.title,
    agentId: item.agentId ?? session?.agentId ?? bot?.agentId,
    botId: bot?.id,
  })
}
