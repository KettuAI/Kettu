// Channel items waiting on the owner, rendered as attention cards in the Bot's Tasks section.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  type BotChannelGroupView,
  type BotChannelReplyWait,
  type BotChannelView,
  type BotView,
} from '@shared/bots'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { closeBotManage } from '@renderer/stores/view'
import { ChannelMark } from './channel-mark'

/** A group reply held for the owner to confirm before sending; opens its chat. */
export function ReplyRow({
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
  const open = () => {
    closeBotManage()
    showChat(bot.id, reply.chatId)
  }
  return (
    <div className="kbp-ask">
      <span className="kbp-it__tile">
        <ChannelMark channel={channel} size={15} />
      </span>
      <div className="kbp-it__main">
        <span className="kbp-it__t">{t('work.replyWaiting', { chat: reply.chatTitle })}</span>
        <span className="kbp-it__d">{t('work.replyWaitingMeta', { chat: reply.chatTitle })}</span>
        <div className="kbp-ask__acts">
          <button type="button" className="kbp-btn" data-variant="primary" onClick={open}>
            {t('tasks.handleInChat')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** A group asking to let the Bot in, answered in place inside the card. */
export function GroupRow({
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
    <div className="kbp-ask">
      <span className="kbp-it__tile">
        <ChannelMark channel={channel} size={15} />
      </span>
      <div className="kbp-it__main">
        <span className="kbp-it__t">
          {t('channel.groupWants', { group: group.title, name: bot.name })}
        </span>
        {group.ask && (
          <span className="kbp-it__d" title={group.ask.text}>
            {group.ask.text}
          </span>
        )}
        <div className="kbp-ask__acts">
          <button
            type="button"
            className="kbp-btn"
            data-variant="primary"
            disabled={busy}
            onClick={() => void reply(true)}
          >
            {t('channel.join')}
          </button>
          <button
            type="button"
            className="kbp-btn"
            data-variant="ghost"
            disabled={busy}
            onClick={() => void reply(false)}
          >
            {t('channel.decline')}
          </button>
        </div>
      </div>
    </div>
  )
}
