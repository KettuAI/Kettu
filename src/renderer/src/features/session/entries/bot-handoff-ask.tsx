// The card a Bot sends before it hands on work from outside that may only read, or any work to an
// account at another service: the job the other Bot would be given, and yes or no.

import { useEffect, useRef } from 'react'
import {
  ArrowRight02Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  Tick02Icon,
  TickDouble02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { BotHandoffAsk } from '@shared/bot-handoff-ask'
import { EXTERNAL_NAMES } from '@shared/external-bots'
import type { BotTargetAccessEntry } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { Icon } from '@renderer/components/affect/app-shell'
import { PermissionRequest } from '@renderer/components/affect/permission-request'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Trans } from '@renderer/components/trans'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { host } from '@renderer/lib/host'
import { containsActiveElement } from '@renderer/lib/protected-surface'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { revealWaiting } from './helpers'
import { useAnswering } from './use-answering'

/** Up to this long, a job is shown on the line that names what is asked. */
const SHORT_JOB = 40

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
  const { t } = useTranslation(['bots', 'session'])
  const { answering, error, away, send } = useAnswering(sessionId)
  const bot = useBotsStore((s) => s.byId[entry.botId])
  // One of the user's own sessions hands it over, rather than a Bot.
  const agentId = useSessionsStore((s) => (entry.botId ? undefined : s.byId[sessionId]?.agentId))
  const card = useRef<HTMLDivElement>(null)
  const { external } = handoff
  const title = t('targetAccess.handoffTitle', { handle: handoff.handle })
  const action = t('targetAccess.handoffExternal', { name: handoff.name })
  const short = handoff.text.length <= SHORT_JOB && !handoff.text.includes('\n')

  useEffect(() => {
    revealWaiting(card.current)
  }, [])

  const answer = async (allow: boolean, always = false) => {
    const focused = containsActiveElement(card.current)
    const decision = !allow ? 'decline' : always ? 'allow_permanent' : 'allow_once'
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
            ) : agentId ? (
              <AgentMark agent={agentId} size={20} />
            ) : undefined,
          }}
          action={external ? action : title}
          target={external && short ? handoff.text : handoff.name}
          toolIcon={<Icon icon={external ? ArrowUpRight01Icon : ArrowRight02Icon} size={12} />}
          risk="risky"
          reason={
            <>
              {!(external && short) && (
                <div className="ks-bot-access__job whitespace-pre-wrap">{handoff.text}</div>
              )}
              {external && (
                <p className="text-tertiary">
                  {t('targetAccess.handoffLeaves', { name: EXTERNAL_NAMES[external.provider] })}
                </p>
              )}
            </>
          }
          scopes={['once']}
          decision={null}
          onDecisionChange={(next) => {
            if (next) void answer(next.allow)
          }}
          revocable={false}
          disabled={answering !== null || away}
          trailingActions={
            external?.always && (
              <button
                type="button"
                className="ui-prc__btn ks-permission__always"
                disabled={answering !== null || away}
                onClick={() => void answer(true, true)}
              >
                <Icon icon={TickDouble02Icon} size={14} />
                {t('targetAccess.handoffAlways')}
              </button>
            )
          }
          labels={{
            title: () =>
              external ? (
                <Trans
                  t={t}
                  i18nKey="session:permission.card.title"
                  values={{ agent: entry.botName, action }}
                  components={{ b: <b dir="auto" /> }}
                />
              ) : (
                title
              ),
            risk: () => t('targetAccess.needsConfirm'),
            allow: () => (
              <>
                <Icon icon={Tick02Icon} size={14} />
                {external ? t('targetAccess.handoffOnce') : t('targetAccess.handoffAllow')}
              </>
            ),
            deny: (
              <>
                <Icon icon={Cancel01Icon} size={14} />
                {external ? t('targetAccess.decline') : t('targetAccess.handoffDecline')}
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
  const always = decision === 'allow_permanent'
  const allowed = decision === 'allow_once' || always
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
            i18nKey={always ? 'targetAccess.handoffAlwaysLine' : 'targetAccess.handoffAllowedLine'}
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
