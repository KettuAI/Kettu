// A job handed to a Bot, in the session that handed it. Rows with a job title are drawn as the
// ticket card; older rows keep their inline row (in a Bot's chat) or their card.

import { memo } from 'react'
import { ArrowRight01Icon, ArrowRight02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { botChatOfSession, type BotRequestStatus } from '@shared/bots'
import { Button } from '@renderer/components/ui/button'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { Glyph } from '@renderer/features/shell/glyph'
import { onHost } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { openBot, openSession } from '@renderer/stores/view'
import { useEntry, useEntryAnimation } from '../use-thread'
import { HandoffSentCard } from './handoff-cards'

function dispatchBadgeTone(status: BotRequestStatus): string {
  switch (status) {
    case 'waiting_user':
      return 'bg-(--attention-dot)/15 text-(--attention)'
    case 'running':
      return 'bg-(--info-tint) text-(--info)'
    case 'waiting_host':
    case 'approval_timeout':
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
  const isBotMainSession = useBotsStore((s) =>
    Object.values(s.byId).some((item) => botChatOfSession(item, sessionId) !== null),
  )

  if (!entry) return null
  if (entry.title) {
    return <HandoffSentCard entry={{ ...entry, title: entry.title }} className={animation} />
  }

  const avatar = bot?.avatar ?? {
    kind: 'monogram' as const,
    text: entry.botName.slice(0, 2),
    palette: 'fox' as const,
  }

  // Bot-to-Bot peer handoffs in a Bot's main chat stay a quiet single-line event row.
  if (entry.fromBot || isBotMainSession) {
    return (
      <div
        data-entry-id={entry.id}
        data-bot-handoff-inline=""
        className={cn(
          'flex min-h-6 min-w-0 items-center gap-2 text-ui text-muted-foreground',
          animation,
        )}
      >
        <Glyph icon={ArrowRight02Icon} size={14} className="shrink-0" />
        <span className="shrink-0">{t('handoff.handedTo')}</span>
        <button
          type="button"
          onClick={() => openBot(entry.botId)}
          className="kbh-gr focus-ring shrink-0 rounded-sm font-medium text-foreground outline-none hover:underline"
        >
          <BotAvatar avatar={avatar} name={entry.botName} botId={entry.botId} size={14} />
          {entry.botName}
        </button>
        <span className="min-w-0 truncate" title={entry.prompt}>
          · {entry.prompt}
        </span>
      </div>
    )
  }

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
          avatar={avatar}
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
        <p className="line-clamp-4 whitespace-pre-wrap rounded-lg border border-(--border-subtle) bg-(--bg-surface) p-2 text-caption leading-relaxed text-secondary">
          {entry.summary}
        </p>
      )}
      {entry.status === 'failed' && entry.summary && (
        <p className="line-clamp-4 whitespace-pre-wrap rounded-lg bg-(--danger-tint) px-2.5 py-1.5 text-caption leading-relaxed text-danger">
          {entry.summary}
        </p>
      )}
    </div>
  )
})
