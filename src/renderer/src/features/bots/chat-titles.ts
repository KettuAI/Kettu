// How a Bot's chats are called, and how each does, wherever they are listed.

import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { BotChat } from '@shared/bots'
import { EXTERNAL_MAIN } from '@shared/external-bots'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'

/** 单个对话的实时状态，用于对话条与全部对话菜单中的状态标与说明。 */
export interface ChatState {
  /** 对话解析后的真实展示标题，用于按文本宽度规划对话条容量。 */
  title: string
  running: boolean
  waiting: boolean
  /** 该对话存在未读回复（由其对应会话的 unread 注意力标记推导）。 */
  unread: boolean
  /** A request waiting for the user, its title. */
  waitingTitle: string | null
  working: number
  queued: number
  at: number
}

/** 按对话自身标题或对应会话标题解析展示名称（所有对话平权，不再硬编码「主对话」）。 */
export function chatTitleText(
  chat: BotChat,
  summary: { title?: string | null } | undefined,
  t: TFunction<'bots'>,
): string {
  if (chat.external?.id === EXTERNAL_MAIN) return t('chats.main')
  return (
    chat.title ||
    (summary ? sessionTitle(summary as Parameters<typeof sessionTitle>[0]) : t('chats.untitled'))
  )
}

/** 响应式读取单个对话的真实展示标题。 */
export function useChatTitle(chat: BotChat): string {
  const { t } = useTranslation('bots')
  const summary = useSessionsStore((s) => (chat.sessionId ? s.byId[chat.sessionId] : undefined))
  return chatTitleText(chat, summary, t)
}

/** 判断某对话当前是否空闲（无运行、无等待、无进行中或排队任务），可用于批量归档。 */
export function isIdleChat(state: ChatState | undefined): boolean {
  if (!state) return true
  return !state.running && !state.waiting && state.working === 0 && state.queued === 0
}
