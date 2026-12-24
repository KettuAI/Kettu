// What a Bot's chats look like wherever they are listed: their title, state and mark.

import type { ReactNode } from 'react'
import { Home01Icon } from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { BotChat } from '@shared/bots'
import { EXTERNAL_MAIN } from '@shared/external-bots'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { ChannelMark } from './channel-mark'
import { useChannelView } from './channel-view'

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

/** The mark of the channel a chat holds a conversation of. */
export function ChannelChatMark({ botId, channelKey }: { botId: string; channelKey: string }) {
  return <ChannelMark channel={useChannelView(botId, channelKey)} size={13} />
}

/** 对话前导标记：默认对话展示低调 Home01Icon，外部渠道展示渠道标，同时保留运行九点阵、等待橙点与未读蓝点。 */
export function ChatLead({
  isDefault = false,
  selected = false,
  state,
  mark,
}: {
  chat: BotChat
  isDefault?: boolean
  selected?: boolean
  state: ChatState | undefined
  mark?: ReactNode
}) {
  return (
    <>
      {isDefault ? <Glyph icon={Home01Icon} size={13} /> : mark}
      {state?.waiting ? (
        <span aria-hidden className="kbw-chat__dot" />
      ) : state?.running || (state?.working ?? 0) > 0 ? (
        <TurnDots phase="working" />
      ) : !selected && state?.unread ? (
        <span aria-hidden className="kbw-chat__unread" />
      ) : null}
    </>
  )
}

export function ChatMenuTitle({ chat }: { chat: BotChat }) {
  const title = useChatTitle(chat)
  return <span className="truncate text-primary">{title}</span>
}
