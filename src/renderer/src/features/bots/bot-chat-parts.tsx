// What a Bot's chats look like wherever they are listed: their title, state and mark.

import type { ReactNode } from 'react'
import { Home01Icon } from '@hugeicons/core-free-icons'
import type { BotChat } from '@shared/bots'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { ChannelMark } from './channel-mark'
import { useChannelView } from './channel-view'
import { useChatTitle, type ChatState } from './chat-titles'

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
