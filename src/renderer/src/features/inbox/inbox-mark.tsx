// Lightweight sender identity mark (Bot avatar or borderless Agent mark) shared by
// Inbox list rows, message headers, toasts, and Request Cards without pulling VirtualRows.

import { InboxIcon } from '@hugeicons/core-free-icons'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import type { InboxSenderRow } from './senders-model'

/** Renders a sender's Bot avatar or borderless Agent mark (no extra tile box). */
export function InboxSenderMark({
  sender,
  size = 19,
  botSize = 32,
}: {
  sender: Pick<InboxSenderRow, 'bot' | 'botKeyId' | 'name' | 'agentId' | 'hostId'>
  size?: number
  botSize?: 22 | 32
}) {
  if (sender.bot) {
    return (
      <BotAvatar
        avatar={sender.bot.avatar}
        name={sender.bot.name}
        botId={sender.bot.id}
        size={botSize}
      />
    )
  }
  if (sender.agentId) {
    return <AgentMark agent={sender.agentId} size={size} hostId={sender.hostId} />
  }
  return <Icon icon={InboxIcon} size={size} />
}

/** Standalone mark for toasts or request card headers. */
export function InboxIdentityMark({
  agentId,
  bot,
  size = 18,
  botSize = 22,
  hostId = null,
}: {
  agentId?: AgentId | null
  bot?: InboxSenderRow['bot']
  size?: number
  botSize?: 22 | 24 | 32
  hostId?: string | null
}) {
  if (bot) {
    return <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={botSize} />
  }
  if (agentId) {
    return <AgentMark agent={agentId} size={size} hostId={hostId} />
  }
  return <Icon icon={InboxIcon} size={size} />
}
