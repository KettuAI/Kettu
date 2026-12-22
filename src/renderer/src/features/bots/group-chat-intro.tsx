// The first line of a Bot's chat with a group on a channel: which group it is, whose words it takes,
// the highest level it runs at and how its replies go back, the rules outside work follows.

import { UserMultiple02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { botChannelConnection, botChatCeiling } from '@shared/bots'
import { Glyph } from '@renderer/features/shell/glyph'
import { useBotChatOfSession } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useChannelView } from './channel-view'

export function GroupChatIntro({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('bots')
  const botId = useSessionsStore((s) => s.byId[sessionId]?.bot?.botId)
  const bot = useBotsStore((s) => (botId ? s.byId[botId] : undefined))
  const chat = useBotChatOfSession(bot, sessionId)
  const channelKey = chat?.kind === 'channel' ? chat.channel?.channelKey : undefined
  const channel = useChannelView(botId, channelKey)
  if (!bot || !chat?.channel || chat.kind !== 'channel' || chat.channel.direct) return null
  const label = (channel && botChannelConnection(channel, bot.id)?.identity?.label) || bot.name
  const ceiling = botChatCeiling(bot, chat)
  const reply = bot.channels?.[chat.channel.channelKey]?.replyMode ?? 'review_first'
  return (
    <div className="mb-4 flex min-h-6 min-w-0 items-center gap-2 text-ui text-muted-foreground">
      <Glyph icon={UserMultiple02Icon} size={14} className="shrink-0" />
      <span className="min-w-0">
        <Trans
          t={t}
          i18nKey="chats.groupIntro"
          values={{
            group: chat.channel.chatTitle || chat.title,
            mention: label.startsWith('@') ? label : `@${label}`,
            level: ceiling === 'full' ? t('grants.levels.full') : t(`manage.channelMax.${ceiling}`),
            reply: t(`chats.groupReply.${reply}`),
          }}
          components={{ b: <b className="font-medium text-foreground" dir="auto" /> }}
        />
      </span>
    </div>
  )
}
