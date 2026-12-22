// The first line of a Bot's chat with a group on a channel: which group it is, who may call it
// there, how far each goes and how answers go back.

import type { ReactNode } from 'react'
import { UserMultiple02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { botChannelCeiling, botChannelConnection } from '@shared/bots'
import { Glyph } from '@renderer/features/shell/glyph'
import { useBotChatOfSession } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { entryRolesOf, useRoleWords } from './channel-roles'
import { useChannelView } from './channel-view'

export function GroupChatIntro({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('bots')
  const { summary } = useRoleWords()
  const botId = useSessionsStore((s) => s.byId[sessionId]?.bot?.botId)
  const bot = useBotsStore((s) => (botId ? s.byId[botId] : undefined))
  const chat = useBotChatOfSession(bot, sessionId)
  const channelKey = chat?.kind === 'channel' ? chat.channel?.channelKey : undefined
  const channel = useChannelView(botId, channelKey)
  if (!bot || !chat?.channel || chat.kind !== 'channel' || chat.channel.direct) return null
  const label = (channel && botChannelConnection(channel, bot.id)?.identity?.label) || bot.name
  const { chatId, chatTitle, keyTitle } = chat.channel
  const binding = bot.channels?.[chat.channel.channelKey]
  const entry = channel && entryRolesOf(bot, channel)
  if (entry) {
    const reply = binding?.replyMode ?? (channel.replyReview === false ? 'auto' : 'review_first')
    // Only what someone who asks first is told depends on it.
    const asked = entry.roles.some((role) => entry.accessOf(role.id, chatId) === 'ask')
    return (
      <IntroLine>
        <Trans
          t={t}
          i18nKey="chats.channelIntro"
          values={{ chat: keyTitle || chatTitle || chat.title }}
          components={{ b: <b className="font-medium text-foreground" dir="auto" /> }}
        />
        {[
          summary(entry, chatId),
          ...(asked || reply === 'kettu_only' ? [t(`chats.channelAnswers.${reply}`)] : []),
        ].map((part) => ` · ${part}`)}
      </IntroLine>
    )
  }
  const ceiling = botChannelCeiling(bot, chat.channel.channelKey)
  const reply = binding?.replyMode ?? 'review_first'
  return (
    <IntroLine>
      <Trans
        t={t}
        i18nKey="chats.groupIntro"
        values={{
          group: chatTitle || chat.title,
          mention: label.startsWith('@') ? label : `@${label}`,
          level: ceiling === 'full' ? t('grants.levels.full') : t(`manage.channelMax.${ceiling}`),
          reply: t(`chats.groupReply.${reply}`),
        }}
        components={{ b: <b className="font-medium text-foreground" dir="auto" /> }}
      />
    </IntroLine>
  )
}

function IntroLine({ children }: { children: ReactNode }) {
  return (
    <div className="mb-4 flex min-h-6 min-w-0 items-center gap-2 text-ui text-muted-foreground">
      <Glyph icon={UserMultiple02Icon} size={14} className="shrink-0" />
      <span className="min-w-0">{children}</span>
    </div>
  )
}
