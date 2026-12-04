// What a Bot's chat channels wait on the owner for, listed under Waiting for you in its tasks: group
// replies kept to be sent first, and groups asking to let the Bot in.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  type BotChannelGroupView,
  type BotChannelReplyWait,
  type BotChannelView,
  type BotView,
} from '@shared/bots'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { closeBotManage } from '@renderer/stores/view'
import { ChannelMark } from './channel-mark'
import type { ChannelWaits } from './channel-view'

const DOT = 'size-2 rounded-full bg-attention-dot shadow-[0_0_0_3px_var(--attention-halo)]'

/** The rows of what a Bot's channels wait on the owner for. */
export function ChannelWaitRows({ bot, waits }: { bot: BotView; waits: ChannelWaits }) {
  return (
    <>
      {waits.replies.map(({ reply, channel }) => (
        <ReplyRow key={reply.id} bot={bot} reply={reply} channel={channel} />
      ))}
      {waits.asking.map(({ channel, group }) => (
        <GroupRow
          key={`${channel.channelKey}:${group.chatId}`}
          bot={bot}
          channel={channel}
          group={group}
        />
      ))}
    </>
  )
}

function ReplyRow({
  bot,
  reply,
  channel,
}: {
  bot: BotView
  reply: BotChannelReplyWait
  channel: BotChannelView | undefined
}) {
  const { t } = useTranslation('bots')
  const showChat = useBotsStore((s) => s.showChat)
  return (
    <div className="flex items-center rounded-[9px] transition-colors hover:bg-(--bg-hover)">
      <button
        type="button"
        onClick={() => {
          closeBotManage()
          showChat(bot.id, reply.chatId)
        }}
        className="flex min-h-12 min-w-0 flex-1 items-center gap-2.5 py-1.5 pl-2 text-left outline-none focus-ring"
      >
        <span className="grid w-4.5 shrink-0 place-items-center text-tertiary">
          <ChannelMark channel={channel} size={15} />
        </span>
        <span className="grid min-w-0 flex-1 gap-px">
          <span className="truncate text-ui text-primary">
            {t('work.replyWaiting', { chat: reply.chatTitle })}
          </span>
          <span className="truncate text-caption text-tertiary">
            {t('work.replyWaitingMeta', { chat: reply.chatTitle })}
          </span>
        </span>
        <span className="grid min-w-4 shrink-0 place-items-center pr-2">
          <span role="img" aria-label={t('requestStatus.waiting_user')} className={DOT} />
        </span>
      </button>
    </div>
  )
}

function GroupRow({
  bot,
  channel,
  group,
}: {
  bot: BotView
  channel: BotChannelView
  group: BotChannelGroupView
}) {
  const { t } = useTranslation('bots')
  const answer = useBotsStore((s) => s.answerChannelGroup)
  const [busy, setBusy] = useState(false)
  const reply = async (join: boolean) => {
    setBusy(true)
    try {
      await answer(bot.id, channel.channelKey, group.chatId, join)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex min-h-12 items-center gap-2.5 rounded-[9px] py-1.5 pr-1 pl-2 transition-colors hover:bg-(--bg-hover)">
      <span className="grid w-4.5 shrink-0 place-items-center text-tertiary">
        <ChannelMark channel={channel} size={15} />
      </span>
      <span className="grid min-w-0 flex-1 gap-px">
        <span className="truncate text-ui text-primary">
          {t('channel.groupWants', { group: group.title, name: bot.name })}
        </span>
        {group.ask && (
          <span className="truncate text-caption text-tertiary" title={group.ask.text}>
            {group.ask.text}
          </span>
        )}
      </span>
      <Button variant="ghost" size="xs" disabled={busy} onClick={() => void reply(false)}>
        {t('channel.decline')}
      </Button>
      <Button variant="outline" size="xs" disabled={busy} onClick={() => void reply(true)}>
        {t('channel.join')}
      </Button>
    </div>
  )
}
