// The card a Bot sends when it needs an SSH server it has no grant for, or to run commands on one
// it may only read: Deny, Just this once, or Add to grants at the level asked or read-only.

import { memo, useEffect, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  ServerStack01Icon,
  Tick02Icon,
  TickDouble02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { BotSshGrantLevel } from '@shared/bots'
import type { BotSshAccessDecision, BotSshAccessEntry as Entry } from '@shared/thread'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { PermissionRequest } from '@renderer/components/affect/permission-request'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { containsActiveElement } from '@renderer/lib/protected-surface'
import { emitAppEvent } from '@renderer/app/events'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { host } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { useEntry, useEntryAnimation } from '../use-thread'
import { revealWaiting } from './helpers'
import { useAnswering } from './use-answering'

export const BotSshAccessEntry = memo(function BotSshAccessEntry({
  sessionId,
  entryId,
}: {
  sessionId: string
  entryId: string
}) {
  const entry = useEntry(sessionId, entryId, 'bot_ssh_access')
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null
  return entry.outcome === null ? (
    <BotSshAccessCard sessionId={sessionId} entry={entry} className={animation} />
  ) : (
    <BotSshAccessLine entry={entry} className={animation} />
  )
})

function BotSshAccessCard({
  sessionId,
  entry,
  className,
}: {
  sessionId: string
  entry: Entry
  className?: string
}) {
  const { t } = useTranslation(['bots', 'session'])
  const { answering, error, away, send } = useAnswering(sessionId)
  const bot = useBotsStore((s) => s.byId[entry.botId])
  const card = useRef<HTMLDivElement>(null)
  // The user may allow read-only instead of exec, never more than asked.
  const levels: BotSshGrantLevel[] = entry.level === 'exec' ? ['read', 'exec'] : ['read']
  const [level, setLevel] = useState<BotSshGrantLevel>(entry.level)

  useEffect(() => {
    revealWaiting(card.current)
  }, [])

  const busy = answering !== null || away

  const submit = async (decision: BotSshAccessDecision) => {
    if (busy) return
    const focused = containsActiveElement(card.current)
    const sent = await send(decision, () =>
      host('sessions.answerBotSshAccess', {
        sessionId,
        entryId: entry.id,
        decision,
        ...(decision === 'decline' ? {} : { level }),
      }),
    )
    if (sent && focused) emitAppEvent({ kind: 'focus-composer' })
  }

  const levelWord = t(`bots:grants.sshLevels.${level}`)
  const now =
    entry.current === 'none'
      ? t('bots:sshAccess.nowNone')
      : t('bots:sshAccess.now', { level: t(`bots:grants.sshLevels.${entry.current}`) })
  const action =
    entry.level === 'exec' ? t('bots:sshAccess.wantsExec') : t('bots:sshAccess.wantsRead')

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
          action={action}
          target={`${entry.alias} · ${entry.endpoint}`}
          toolIcon={<Icon icon={ServerStack01Icon} size={12} />}
          risk="risky"
          reason={entry.reason || undefined}
          scopes={['once']}
          decision={null}
          onDecisionChange={(next) => {
            if (next) void submit(next.allow ? 'allow_once' : 'decline')
          }}
          revocable={false}
          disabled={busy}
          trailingActions={
            <button
              type="button"
              className="ui-prc__btn ks-permission__always"
              disabled={busy}
              onClick={() => void submit('allow_permanent')}
            >
              <Icon icon={TickDouble02Icon} size={14} />
              {t('bots:targetAccess.allowPermanent')}
            </button>
          }
          labels={{
            title: (name, what) => (
              <Trans
                t={t}
                i18nKey="session:permission.card.title"
                values={{ agent: name, action: what }}
                components={{ b: <b dir="auto" /> }}
              />
            ),
            risk: () => t('bots:targetAccess.needsGrant'),
            allow: () => (
              <>
                <Icon icon={Tick02Icon} size={14} />
                {t('bots:targetAccess.allowOnce')}
              </>
            ),
            deny: (
              <>
                <Icon icon={Cancel01Icon} size={14} />
                {t('bots:targetAccess.decline')}
              </>
            ),
          }}
        >
          <div className="ks-bot-access__body">
            <div className="ks-bot-access__level">
              {entry.production && (
                <span className="ks-bot-access__prod">{t('bots:grants.production')}</span>
              )}
              <span>{now}</span>
              <Icon icon={ArrowRight01Icon} size={12} />
              {levels.length > 1 ? (
                <Dropdown
                  align="start"
                  items={levels.map((option) => ({
                    label: t(`bots:grants.sshLevels.${option}`),
                    checked: option === level,
                    onSelect: () => setLevel(option),
                  }))}
                  trigger={({ open, toggle }) => (
                    <button
                      type="button"
                      className="ks-bot-access__levelbtn"
                      aria-haspopup="menu"
                      aria-expanded={open}
                      aria-label={t('bots:targetAccess.levelOf')}
                      disabled={busy}
                      onClick={toggle}
                    >
                      {levelWord}
                      <Icon icon={ArrowDown01Icon} size={12} />
                    </button>
                  )}
                />
              ) : (
                <b>{levelWord}</b>
              )}
            </div>
            {entry.production && (
              <p className="ks-bot-access__note">{t('bots:sshAccess.productionNote')}</p>
            )}
          </div>
        </PermissionRequest>
        {error && (
          <p role="alert" className="ks-card-error">
            {error}
          </p>
        )}
      </ProtectedSurface>
    </div>
  )
}

function BotSshAccessLine({ entry, className }: { entry: Entry; className?: string }) {
  const { t } = useTranslation('bots')
  const outcome = entry.outcome!

  if (outcome.decision === 'allow_once' || outcome.decision === 'allow_permanent') {
    return (
      <div data-entry-id={entry.id} className={cn('ks-settings-line', className)}>
        <HugeiconsIcon
          icon={Tick02Icon}
          strokeWidth={1.9}
          aria-hidden
          className={cn(
            'size-3.5 shrink-0',
            outcome.decision === 'allow_permanent' && 'ks-settings-line__done',
          )}
        />
        <span className="min-w-0 truncate">
          <Trans
            t={t}
            i18nKey={
              outcome.decision === 'allow_permanent'
                ? 'targetAccess.addedLine'
                : 'targetAccess.onceLine'
            }
            values={{ name: entry.alias, level: t(`grants.sshLevels.${outcome.level}`) }}
            components={{ b: <b /> }}
          />
        </span>
      </div>
    )
  }

  const text =
    outcome.decision === 'decline'
      ? t('targetAccess.notDoneDeclined', { host: entry.alias })
      : outcome.decision === 'expired'
        ? t('targetAccess.notDoneExpired', { host: entry.alias })
        : t('targetAccess.notDoneEnded', { host: entry.alias })
  return (
    <div data-entry-id={entry.id} className={cn('ks-settings-line', className)}>
      <HugeiconsIcon
        icon={CancelCircleIcon}
        strokeWidth={1.9}
        aria-hidden
        className="size-3.5 shrink-0"
      />
      <span className="min-w-0 truncate">{text}</span>
    </div>
  )
}
