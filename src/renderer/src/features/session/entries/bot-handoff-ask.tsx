// The card a Bot sends before it hands on work from outside that may only read: the job another
// Bot would be given, and yes or no.

import { useEffect, useRef } from 'react'
import {
  ArrowRight02Icon,
  Cancel01Icon,
  CancelCircleIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { BotHandoffAsk } from '@shared/bot-handoff-ask'
import type { BotTargetAccessEntry } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { Icon } from '@renderer/components/affect/app-shell'
import { PermissionRequest } from '@renderer/components/affect/permission-request'
import { Trans } from '@renderer/components/trans'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { host } from '@renderer/lib/host'
import { containsActiveElement } from '@renderer/lib/protected-surface'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { revealWaiting } from './helpers'
import { useAnswering } from './use-answering'

export function BotHandoffAskCard({
  sessionId,
  entry,
  handoff,
  className,
}: {
  sessionId: string
  entry: BotTargetAccessEntry
  handoff: BotHandoffAsk
  className?: string
}) {
  const { t } = useTranslation('bots')
  const { answering, error, away, send } = useAnswering(sessionId)
  const bot = useBotsStore((s) => s.byId[entry.botId])
  const card = useRef<HTMLDivElement>(null)
  const title = t('targetAccess.handoffTitle', { handle: handoff.handle })

  useEffect(() => {
    revealWaiting(card.current)
  }, [])

  const answer = async (allow: boolean) => {
    const focused = containsActiveElement(card.current)
    const decision = allow ? 'allow_once' : 'decline'
    const sent = await send(decision, () =>
      host('sessions.answerBotTargetAccess', {
        sessionId,
        entryId: entry.id,
        decision,
        ...(allow ? { projectMode: 'all_projects' as const, projectPaths: [] } : {}),
      }),
    )
    if (sent && focused) emitAppEvent({ kind: 'focus-composer' })
  }

  return (
    <div ref={card} data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <ProtectedSurface surface="permission" scope="thread" elevated>
        <PermissionRequest
          className="ks-permission ks-bot-access"
          agent={{
            name: entry.botName,
            avatar: bot ? (
              <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={20} />
            ) : undefined,
          }}
          action={title}
          target={handoff.name}
          toolIcon={<Icon icon={ArrowRight02Icon} size={12} />}
          risk="risky"
          reason={<div className="ks-bot-access__job">{handoff.text}</div>}
          scopes={['once']}
          decision={null}
          onDecisionChange={(next) => {
            if (next) void answer(next.allow)
          }}
          revocable={false}
          disabled={answering !== null || away}
          labels={{
            title: () => title,
            risk: () => t('targetAccess.needsConfirm'),
            allow: () => (
              <>
                <Icon icon={Tick02Icon} size={14} />
                {t('targetAccess.handoffAllow')}
              </>
            ),
            deny: (
              <>
                <Icon icon={Cancel01Icon} size={14} />
                {t('targetAccess.handoffDecline')}
              </>
            ),
          }}
        />
        {error && (
          <p role="alert" className="ks-card-error">
            {error}
          </p>
        )}
      </ProtectedSurface>
    </div>
  )
}

/** What the owner answered, as one quiet line. */
export function BotHandoffAskLine({
  entry,
  handoff,
  className,
}: {
  entry: BotTargetAccessEntry
  handoff: BotHandoffAsk
  className?: string
}) {
  const { t } = useTranslation('bots')
  const decision = entry.outcome?.decision
  const allowed = decision === 'allow_once'
  return (
    <div data-entry-id={entry.id} className={cn('ks-settings-line', className)}>
      <HugeiconsIcon
        icon={allowed ? Tick02Icon : CancelCircleIcon}
        strokeWidth={1.9}
        aria-hidden
        className="size-3.5 shrink-0"
      />
      <span className="min-w-0 truncate">
        {allowed ? (
          <Trans
            t={t}
            i18nKey="targetAccess.handoffAllowedLine"
            values={{ handle: handoff.handle }}
            components={{ b: <b /> }}
          />
        ) : (
          t(
            decision === 'expired'
              ? 'targetAccess.handoffExpiredLine'
              : 'targetAccess.handoffDeclinedLine',
            { handle: handoff.handle },
          )
        )}
      </span>
    </div>
  )
}
