// Lightweight sender identity marks and row kind icons shared by Inbox list rows,
// message headers, toasts, and Request Cards without pulling heavy modules into startup.

import { Clock01Icon, InboxIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { inboxVisualIcon } from './inbox-icons'
import type { InboxSenderRow } from './senders-model'

/** Renders the left-slot mark for an Inbox list row: Bot avatar, Clock, Check, or kind icon. */
export function InboxRowMark({
  sender,
  inLater,
}: {
  sender: Pick<InboxSenderRow, 'bot' | 'visualKind' | 'isSettledTodo'>
  inLater: boolean
}) {
  if (sender.bot) {
    return (
      <BotAvatar
        avatar={sender.bot.avatar}
        name={sender.bot.name}
        botId={sender.bot.id}
        size={26}
      />
    )
  }
  if (inLater) {
    return <Icon icon={Clock01Icon} size={18} stroke={1.7} />
  }
  if (sender.isSettledTodo) {
    return <Icon icon={Tick02Icon} size={18} stroke={1.7} />
  }
  return <Icon icon={inboxVisualIcon(sender.visualKind)} size={18} stroke={1.7} />
}

/** Renders a sender's Bot avatar or borderless Agent mark (no extra tile box). */
export function InboxSenderMark({
  sender,
  size = 19,
  botSize = 32,
}: {
  sender: Pick<InboxSenderRow, 'bot' | 'botKeyId' | 'name' | 'agentId' | 'hostId'>
  size?: number
  botSize?: 22 | 26 | 32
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
  botSize?: 22 | 24 | 26 | 32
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
