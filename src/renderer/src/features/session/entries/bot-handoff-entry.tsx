// Lightweight inline row inside a regular session for @Bot handoffs and Bot reply summaries.

import { memo, useState } from 'react'
import { ArrowRight01Icon, MailSend01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotRequestStatus } from '@shared/bots'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage, host } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { openBot, openSession } from '@renderer/stores/view'
import { useEntry, useEntryAnimation } from '../use-thread'

function dispatchBadgeTone(status: BotRequestStatus): string {
  switch (status) {
    case 'waiting_user':
      return 'bg-(--attention-dot)/15 text-(--attention)'
    case 'running':
      return 'bg-(--info-tint) text-(--info)'
    case 'waiting_host':
      return 'bg-(--warning-tint) text-(--warning)'
    case 'delivered':
      return 'bg-(--success-tint) text-(--success)'
    case 'failed':
      return 'bg-(--danger-tint) text-(--danger)'
    default:
      return 'bg-(--bg-subtle) text-tertiary'
  }
}

export const BotHandoffEntry = memo(function BotHandoffEntry({
  sessionId,
  entryId,
}: {
  sessionId: string
  entryId: string
}) {
  const { t } = useTranslation('bots')
  const entry = useEntry(sessionId, entryId, 'bot_handoff')
  const animation = useEntryAnimation(sessionId, entryId)
  const bot = useBotsStore((s) => (entry ? s.byId[entry.botId] : undefined))
  const [sending, setSending] = useState(false)

  if (!entry) return null

  const dispatches = entry.dispatches ?? []
  const label =
    entry.status === 'completed'
      ? t('handoff.completed', { name: entry.botName })
      : entry.status === 'failed'
        ? t('handoff.failed', { name: entry.botName })
        : dispatches.length > 1
          ? t('handoff.dispatchedMultiple', { name: entry.botName, count: dispatches.length })
          : dispatches.length === 1
            ? t('handoff.dispatched', { name: entry.botName })
            : t('handoff.sent', { name: entry.botName, handle: entry.botHandle })

  const forwardSummary = async () => {
    if (entry.status !== 'completed' || !entry.summary || sending) return
    setSending(true)
    try {
      await host('sessions.queue', {
        sessionId,
        content: [
          {
            type: 'text',
            text: `[Report from Bot ${entry.botName} (@${entry.botHandle})]\n${entry.summary}`,
          },
        ],
      })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setSending(false)
    }
  }

  return (
    <div
      data-entry-id={entry.id}
      className={cn(
        'my-1 flex flex-col gap-1.5 rounded-xl border border-(--border-subtle) bg-(--bg-subtle)/60 px-3 py-2 text-small',
        animation,
      )}
    >
      <div className="flex items-center gap-2">
        <BotAvatar
          avatar={
            bot?.avatar ?? { kind: 'monogram', text: entry.botName.slice(0, 2), palette: 'fox' }
          }
          name={entry.botName}
          botId={entry.botId}
          size={20}
          status={bot?.status}
        />
        <span className="min-w-0 flex-1 truncate font-medium text-primary">{label}</span>
        <Button type="button" variant="ghost" size="xs" onClick={() => openBot(entry.botId)}>
          {t('handoff.openBot')}
          <Glyph icon={ArrowRight01Icon} size={12} />
        </Button>
      </div>
      <p className="line-clamp-2 text-caption text-tertiary">{entry.prompt}</p>
      {dispatches.length > 0 && (
        <div className="flex flex-col gap-1">
          {dispatches.map((item) => (
            <div
              key={item.requestId}
              className="flex items-center gap-2 rounded-lg border border-(--border-subtle) bg-(--bg-surface)/80 px-2 py-1 text-caption"
            >
              <span
                className={cn(
                  'shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium',
                  dispatchBadgeTone(item.status),
                )}
              >
                {t(`requestStatus.${item.status}`)}
              </span>
              <span className="min-w-0 flex-1 truncate text-secondary">{item.title}</span>
              {item.sessionId && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    openSession(item.sessionId!, onHost(item.targetHostId, item.projectPath))
                  }
                >
                  {t('work.openSession')}
                  <Glyph icon={ArrowRight01Icon} size={12} />
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
      {entry.status === 'completed' && entry.summary && (
        <div className="flex flex-col gap-1.5 rounded-lg border border-(--border-subtle) bg-(--bg-surface) p-2">
          <p className="line-clamp-4 whitespace-pre-wrap text-caption leading-relaxed text-secondary">
            {entry.summary}
          </p>
          <div>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={sending}
              onClick={() => void forwardSummary()}
            >
              <Glyph icon={MailSend01Icon} size={12} />
              {t('handoff.sendToAgent')}
            </Button>
          </div>
        </div>
      )}
      {entry.status === 'failed' && entry.summary && (
        <p className="line-clamp-4 whitespace-pre-wrap rounded-lg bg-(--danger-tint) px-2.5 py-1.5 text-caption leading-relaxed text-danger">
          {entry.summary}
        </p>
      )}
    </div>
  )
})
