// Kettu's card in a Bot's main chat when work from outside, a comment or a webhook, or one of its
// Routines starts a session: where it came from, who asked what, the level it runs at. Only the
// user sees it; it is never part of the chat agent's context.

import { memo } from 'react'
import { Clock01Icon, LockIcon, Shield01Icon, WebhookIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotNoticeEntry as Notice } from '@shared/thread'
import { ChannelMark } from '@renderer/features/bots/channel-mark'
import { useChannelName, useChannelView } from '@renderer/features/bots/channel-view'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { useEntry, useEntryAnimation } from '../use-thread'
import type { EntryProps } from './basic'
import { JobRow } from './bot-job'
import { useLiveJob } from './use-live-job'

export const BotNoticeEntry = memo(function BotNoticeEntry({ sessionId, entryId }: EntryProps) {
  const entry = useEntry(sessionId, entryId, 'bot_notice')
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null
  return <NoticeCard entry={entry} className={animation} />
})

function NoticeCard({ entry, className }: { entry: Notice; className?: string }) {
  const { t } = useTranslation('bots')
  const botName = useBotsStore((s) => s.byId[entry.botId]?.name ?? '')
  const channel = useChannelView(entry.botId, entry.channelKey)
  const channelName = useChannelName(channel, entry.sourceLabel)
  const { job } = useLiveJob(entry.botId, entry.job)
  const outside = entry.sourceKind === 'channel' || entry.sourceKind === 'webhook'
  const title =
    entry.sourceKind === 'webhook'
      ? t('notice.fromWebhook', { name: entry.sourceLabel })
      : entry.sourceKind === 'routine'
        ? t('notice.fromRoutine', { name: entry.sourceLabel })
        : t('notice.fromChannel', { channel: channelName })
  const mark =
    entry.sourceKind === 'webhook' ? (
      <Glyph icon={WebhookIcon} size={15} />
    ) : entry.sourceKind === 'routine' ? (
      <Glyph icon={Clock01Icon} size={15} />
    ) : (
      <ChannelMark channel={channel} size={16} />
    )
  const who = entry.sourceKind === 'channel' && entry.senderLabel ? entry.senderLabel : null
  const level = job.level ? t(`grants.levels.${job.level}`) : null
  return (
    <div data-entry-id={entry.id} className={cn('ks-botcard', className)}>
      <div className="ks-botnotice">
        <span className="ks-botnotice__mark">{mark}</span>
        <div className="ks-botnotice__main">
          <span className="ks-botnotice__title">{title}</span>
          {entry.asked && (
            <span className="ks-botnotice__asked" dir="auto">
              <b>{who ? t('notice.asked', { who }) : t('notice.askedNoOne')}</b> {entry.asked}
            </span>
          )}
          {(level || outside) && (
            <span className="ks-botnotice__facts">
              {level && (
                <>
                  <Glyph icon={Shield01Icon} size={12} />
                  <span>{t('notice.level', { level })}</span>
                </>
              )}
              {level && outside && <span className="ks-botsep">·</span>}
              {outside && <span>{t('notice.outside')}</span>}
            </span>
          )}
        </div>
      </div>
      <JobRow botId={entry.botId} job={entry.job} />
      <div className="ks-botnotice__foot">
        <Glyph icon={LockIcon} size={12} />
        <span>{t('notice.onlyYou', { name: botName })}</span>
      </div>
    </div>
  )
}
