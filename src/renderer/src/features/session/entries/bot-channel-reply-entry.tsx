// A Bot chat's reply to its channel: a line once it went back, or, in a group that shows the owner
// replies first, the card with the reply waiting to be sent, kept in Kettu or changed first. Like
// the other cards that wait, it takes Esc (keep, or stop changing it) and Enter (send).

import { memo, useEffect, useRef, useState } from 'react'
import {
  AlertCircleIcon,
  ArrowTurnBackwardIcon,
  Edit02Icon,
  SentIcon,
  UserMultiple02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { BOT_CHANNEL_REPLY_CHARS } from '@shared/bots'
import type { BotChannelReplyEntry as Entry } from '@shared/thread'
import { Button } from '@renderer/components/ui/button'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { ChannelMark } from '@renderer/features/bots/channel-mark'
import { useChannelName, useChannelView } from '@renderer/features/bots/channel-view'
import { Glyph } from '@renderer/features/shell/glyph'
import { clockTime, shortDuration } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { Markdown } from '../markdown'
import { useEntry, useEntryAnimation } from '../use-thread'
import { revealWaiting } from './helpers'
import type { EntryProps } from './basic'

export const BotChannelReplyEntry = memo(function BotChannelReplyEntry({
  sessionId,
  entryId,
}: EntryProps) {
  const entry = useEntry(sessionId, entryId, 'bot_channel_reply')
  const animation = useEntryAnimation(sessionId, entryId)
  const channel = useChannelView(entry?.botId, entry?.channelKey)
  const channelName = useChannelName(channel, entry?.channelTitle ?? '')
  if (!entry) return null
  return entry.state === 'waiting' ? (
    <ReplyCard entry={entry} channelName={channelName} className={animation} />
  ) : (
    <ReplyLine entry={entry} channelName={channelName} className={animation} />
  )
})

/** Where the reply goes, as the thread names it: the group, else the channel. */
function placeOf(entry: Entry, channelName: string): string {
  return entry.chatTitle ?? channelName
}

function ReplyLine({
  entry,
  channelName,
  className,
}: {
  entry: Entry
  channelName: string
  className?: string
}) {
  const { t } = useTranslation('session')
  const place = placeOf(entry, channelName)
  const time = entry.at ? clockTime(entry.at) : ''
  const key =
    entry.state === 'kept'
      ? 'channelReply.kept'
      : entry.state === 'failed'
        ? 'channelReply.failed'
        : entry.report
          ? 'channelReply.sentReport'
          : entry.by === 'owner'
            ? entry.edited
              ? 'channelReply.sentEdited'
              : 'channelReply.sentOwner'
            : entry.chatTitle
              ? 'channelReply.sentGroup'
              : 'channelReply.sentAuto'
  return (
    <div
      data-entry-id={entry.id}
      title={entry.error}
      className={cn(
        'flex min-h-6 min-w-0 items-center gap-2 text-ui text-muted-foreground',
        entry.state === 'failed' && 'text-danger',
        className,
      )}
    >
      <Glyph
        icon={entry.state === 'failed' ? AlertCircleIcon : ArrowTurnBackwardIcon}
        size={14}
        className="shrink-0"
      />
      <span className="min-w-0 truncate">
        <Trans
          t={t}
          i18nKey={key}
          values={{ place, time }}
          components={{ b: <b className="font-medium text-foreground" dir="auto" /> }}
        />
      </span>
    </div>
  )
}

function ReplyCard({
  entry,
  channelName,
  className,
}: {
  entry: Entry
  channelName: string
  className?: string
}) {
  const { t } = useTranslation('session')
  const answer = useBotsStore((s) => s.answerChannelReply)
  const botName = useBotsStore((s) => s.byId[entry.botId]?.name ?? '')
  const channel = useChannelView(entry.botId, entry.channelKey)
  const card = useRef<HTMLDivElement>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(entry.body)
  const [busy, setBusy] = useState<'send' | 'keep' | null>(null)

  useEffect(() => {
    revealWaiting(card.current)
  }, [])

  const place = entry.chatTitle ? `${channelName} · ${entry.chatTitle}` : channelName
  const run = async (action: 'send' | 'keep') => {
    if (busy) return
    setBusy(action)
    try {
      await answer(entry.botId, entry.replyId, action, editing ? draft : undefined)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div
      ref={card}
      data-entry-id={entry.id}
      className={cn(
        'my-1 flex min-w-0 flex-col gap-2 rounded-xl border border-(--border-subtle) bg-card px-3 py-2.5 shadow-outline',
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2 text-small text-secondary">
        <ChannelMark channel={channel} size={16} />
        <span className="min-w-0 truncate">
          <Trans
            t={t}
            i18nKey="channelReply.waiting"
            values={{ place }}
            components={{ b: <b className="font-medium text-foreground" dir="auto" /> }}
          />
        </span>
        {entry.tookMs !== undefined && (
          <span className="ml-auto shrink-0 text-caption text-tertiary">
            {t('channelReply.took', { time: shortDuration(entry.tookMs) })}
          </span>
        )}
      </div>
      {entry.ask && (
        <div className="truncate border-l-2 border-(--border-subtle) pl-2 text-caption text-tertiary">
          {entry.ask.senderLabel
            ? t('channelReply.ask', { sender: entry.ask.senderLabel, text: entry.ask.text })
            : entry.ask.text}
        </div>
      )}
      {editing ? (
        <Textarea
          autoFocus
          value={draft}
          maxLength={BOT_CHANNEL_REPLY_CHARS}
          onChange={(event) => setDraft(event.target.value)}
          className="max-h-80 text-ui"
        />
      ) : (
        <Markdown
          markdown={entry.body}
          className="text-ui [&>:first-child]:mt-0 [&>:last-child]:mb-0"
        />
      )}
      {entry.error && <div className="text-caption text-danger">{entry.error}</div>}
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="mr-auto flex min-w-0 items-center gap-1 text-caption text-tertiary">
          <Glyph icon={editing ? Edit02Icon : UserMultiple02Icon} size={12} />
          <span className="truncate">
            {editing
              ? t('channelReply.editNote', { name: botName })
              : entry.sendAs
                ? t('channelReply.audience', { name: entry.sendAs })
                : t('channelReply.audienceNoName')}
          </span>
        </span>
        {editing ? (
          <Button
            variant="ghost"
            size="dialog"
            disabled={busy !== null}
            className="ui-prc__btn--deny"
            onClick={() => {
              setEditing(false)
              setDraft(entry.body)
            }}
          >
            {t('channelReply.cancel')}
          </Button>
        ) : (
          <>
            <Button
              variant="ghost"
              size="dialog"
              disabled={busy !== null}
              className="ui-prc__btn--deny"
              onClick={() => void run('keep')}
            >
              {t('channelReply.keep')}
            </Button>
            <Button
              variant="outline"
              size="dialog"
              disabled={busy !== null}
              onClick={() => setEditing(true)}
            >
              <Glyph icon={Edit02Icon} size={13} />
              {t('channelReply.edit')}
            </Button>
          </>
        )}
        <Button
          size="dialog"
          disabled={busy !== null || (editing && draft.trim() === '')}
          data-answer-enter=""
          onClick={() => void run('send')}
        >
          <Glyph icon={SentIcon} size={13} />
          {t('channelReply.send')}
        </Button>
      </div>
    </div>
  )
}
