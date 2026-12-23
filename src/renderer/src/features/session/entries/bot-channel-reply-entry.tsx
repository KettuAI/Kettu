// A Bot chat's reply to its channel: a line once it went back, or, in a group that shows the owner
// replies first, the card with the reply waiting to be sent, kept in Kettu or changed first. Like
// the other cards that wait, it takes Esc (keep, or stop changing it) and Mod+Enter (send).

import { memo, useEffect, useRef, useState } from 'react'
import { AlertCircleIcon, ArrowTurnBackwardIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { BOT_CHANNEL_REPLY_CHARS } from '@shared/bots'
import type { BotReplyFile } from '@shared/bot-reply-files'
import type { BotChannelReplyEntry as Entry } from '@shared/thread'
import { ApprovalCard } from '@renderer/components/affect/approval-card'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { emitAppEvent } from '@renderer/app/events'
import { ChannelMark } from '@renderer/features/bots/channel-mark'
import { useChannelName, useChannelView } from '@renderer/features/bots/channel-view'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { bytes, clockTime, shortDuration } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { containsActiveElement } from '@renderer/lib/protected-surface'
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

/** The files a reply carries, each with why it does not go when it does not. */
function ReplyFiles({ files }: { files: readonly BotReplyFile[] }) {
  const { t } = useTranslation('session')
  return (
    <ul className="ks-bot-reply__files">
      {files.map((file, index) => (
        <li key={`${index}:${file.name}`} className="ks-bot-reply__file">
          <FileTypeIcon path={file.name} className="size-4 shrink-0" />
          <span className="min-w-0 truncate" dir="auto" title={file.name}>
            {file.name}
          </span>
          <span className="ks-bot-reply__size">{bytes(file.size)}</span>
          {file.problem && (
            <span className="ks-bot-reply__problem">
              {t(`channelReply.fileProblem.${file.problem}`)}
            </span>
          )}
        </li>
      ))}
    </ul>
  )
}

/** What became of a reply's files, said after its line. */
function useFilesText(entry: Entry): string {
  const { t } = useTranslation('session')
  if (entry.state !== 'sent' || !entry.files) return ''
  const unsent = entry.files.filter((file) => file.problem).length
  const sent = entry.files.length - unsent
  return [
    ...(sent > 0 ? [t('channelReply.files', { count: sent })] : []),
    ...(unsent > 0 ? [t('channelReply.filesNotSent', { count: unsent })] : []),
  ].join(' \u00b7 ')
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
  const sent = entry.state === 'sent'
  const failed = entry.state === 'failed'
  const files = useFilesText(entry)
  const key =
    entry.state === 'kept'
      ? entry.empty
        ? 'channelReply.keptEmpty'
        : 'channelReply.kept'
      : failed
        ? 'channelReply.failed'
        : entry.report
          ? 'channelReply.sentReport'
          : entry.routine
            ? 'channelReply.sentRoutine'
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
      title={entry.error ?? entry.files?.map((file) => file.name).join('\n')}
      className={cn('ks-settings-line', failed && 'ks-settings-line--fail', className)}
    >
      <HugeiconsIcon
        icon={failed ? AlertCircleIcon : ArrowTurnBackwardIcon}
        strokeWidth={1.9}
        aria-hidden
        className={cn('size-3.5 shrink-0', sent && 'ks-settings-line__done')}
      />
      <span className="min-w-0 truncate">
        <Trans
          t={t}
          i18nKey={key}
          values={{ place, time, routine: entry.routine ?? '' }}
          components={{ b: <b dir="auto" /> }}
        />
      </span>
      {files && <span className="shrink-0">· {files}</span>}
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

  const place = placeOf(entry, channelName)
  const title = t('channelReply.title', { place })
  const descParts: string[] = []
  if (entry.chatTitle && channelName) descParts.push(channelName)
  if (entry.sendAs) descParts.push(t('channelReply.sendAs', { name: entry.sendAs }))
  if (entry.tookMs !== undefined) descParts.push(shortDuration(entry.tookMs))
  const description =
    descParts.length > 0 ? descParts.join(' · ') : t('channelReply.audienceNoName')

  const run = async (action: 'send' | 'keep') => {
    if (busy) return
    const focused = containsActiveElement(card.current)
    setBusy(action)
    try {
      await answer(entry.botId, entry.replyId, action, editing ? draft : undefined)
      if (focused) emitAppEvent({ kind: 'focus-composer' })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
      throw error
    } finally {
      setBusy(null)
    }
  }

  return (
    <div ref={card} data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <ProtectedSurface surface="permission" scope="thread" elevated>
        <ApprovalCard
          className="ks-bot-reply"
          title={title}
          description={description}
          icon={<ChannelMark channel={channel} size={16} />}
          approveLabel={t('channelReply.send')}
          denyLabel={t('channelReply.keep')}
          editLabel={editing ? t('channelReply.cancel') : t('channelReply.edit')}
          onEdit={() => {
            if (editing) {
              setEditing(false)
              setDraft(entry.body)
            } else {
              setDraft(entry.body)
              setEditing(true)
            }
          }}
          allowAlways={false}
          shortcuts
          status="pending"
          approveDisabled={busy !== null || (editing && draft.trim() === '')}
          onApprove={() => run('send')}
          onDeny={() => void run('keep').catch(() => undefined)}
          preview={
            <div className="ks-bot-reply__preview">
              {entry.ask && (
                <div className="ks-bot-reply__ask">
                  {entry.ask.senderLabel
                    ? t('channelReply.ask', { sender: entry.ask.senderLabel, text: entry.ask.text })
                    : entry.ask.text}
                </div>
              )}
              {editing ? (
                <>
                  <Textarea
                    autoFocus
                    value={draft}
                    maxLength={BOT_CHANNEL_REPLY_CHARS}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) {
                        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                          event.stopPropagation()
                        }
                        return
                      }
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        event.stopPropagation()
                        setEditing(false)
                        setDraft(entry.body)
                      }
                    }}
                    className="max-h-80 text-ui"
                  />
                  <span className="ks-bot-reply__note">
                    {t('channelReply.editNote', { name: botName })}
                  </span>
                </>
              ) : (
                <Markdown
                  markdown={entry.body}
                  className="text-ui [&>:first-child]:mt-0 [&>:last-child]:mb-0"
                />
              )}
              {entry.files && <ReplyFiles files={entry.files} />}
              {entry.error && (
                <p role="alert" className="ks-card-error">
                  {entry.error}
                </p>
              )}
            </div>
          }
        />
      </ProtectedSurface>
    </div>
  )
}
