// A job handed to a Bot, in the session that handed it. Rows with a job title are drawn as the
// ticket card; older rows keep their inline row (in a Bot's chat) or their card.

import { memo } from 'react'
import { ArrowRight01Icon, ArrowRight02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { Glyph } from '@renderer/features/shell/glyph'
import { botHost, resolveRecordTargetHost, sessionKeyForHost } from '@renderer/lib/host'
import { hostPath, onHost } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { useBotOfChatSession } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { openBot, openSession } from '@renderer/stores/view'
import { useEntry, useEntryAnimation } from '../use-thread'
import { RequestStatusBadge } from './bot-job'
import { glideJobs } from './bot-row-glide'
import { HandoffSentCard } from './handoff-cards'
import './bot-cards.css'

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
  const botHome =
    useBotsStore((s) => (entry ? (s.homes[entry.botId] ?? null) : null)) ??
    (entry ? botHost(entry.botId) : null)
  const isBotMainSession = useBotOfChatSession(sessionId) !== undefined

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
        className={cn('ks-settings-line', animation)}
      >
        <HugeiconsIcon
          icon={ArrowRight02Icon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3.5 shrink-0"
        />
        <span className="shrink-0">{t('handoff.handedTo')}</span>
        <button
          type="button"
          onClick={() => openBot(entry.botId)}
          className="kbh-gr focus-ring shrink-0 rounded-sm outline-none hover:underline"
        >
          <BotAvatar avatar={avatar} name={entry.botName} botId={entry.botId} size={14} />
          <b>{entry.botName}</b>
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

  const hasBody =
    Boolean(entry.prompt) ||
    ((entry.status === 'completed' || entry.status === 'failed') && Boolean(entry.summary))

  return (
    <div ref={glideJobs} data-entry-id={entry.id} className={cn('ks-botcard', animation)}>
      <div className="ks-botrow">
        <BotAvatar
          avatar={avatar}
          name={entry.botName}
          botId={entry.botId}
          size={22}
          status={bot?.status}
        />
        <div className="ks-botrow__main">
          <span className="ks-botrow__title">{label}</span>
        </div>
        <span className="ks-botrow__end">
          <Button type="button" variant="ghost" size="xs" onClick={() => openBot(entry.botId)}>
            {t('handoff.openBot')}
            <Glyph icon={ArrowRight01Icon} size={12} />
          </Button>
        </span>
      </div>

      {hasBody && (
        <div className="ks-botcard__body">
          {entry.prompt && <p className="ks-botcard__prompt">{entry.prompt}</p>}
          {entry.status === 'completed' && entry.summary && (
            <p className="ks-botcard__summary">{entry.summary}</p>
          )}
          {entry.status === 'failed' && entry.summary && (
            <p className="ks-botcard__alert" data-tone="danger">
              {entry.summary}
            </p>
          )}
        </div>
      )}

      {dispatches.map((item) => {
        const itemHostId = resolveRecordTargetHost(botHome, item.targetHostId)
        const itemSessionId = sessionKeyForHost(item.sessionId, itemHostId)
        return itemSessionId ? (
          <button
            key={item.requestId}
            type="button"
            className="ks-botrow"
            onClick={() =>
              openSession(itemSessionId, onHost(itemHostId, hostPath(item.projectPath)))
            }
          >
            <RequestStatusBadge status={item.status} />
            <span className="ks-botrow__main">
              <span className="ks-botrow__title">{item.title}</span>
            </span>
            <span className="ks-botrow__end">
              <span>{t('work.openSession')}</span>
              <Glyph icon={ArrowRight01Icon} size={12} />
            </span>
          </button>
        ) : (
          <div key={item.requestId} className="ks-botrow">
            <RequestStatusBadge status={item.status} />
            <span className="ks-botrow__main">
              <span className="ks-botrow__title">{item.title}</span>
            </span>
          </div>
        )
      })}
    </div>
  )
})
