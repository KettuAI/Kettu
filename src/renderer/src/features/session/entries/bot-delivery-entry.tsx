// A Bot's code change, delivered in the chat that handed out the job: what was done, where, the
// self-check, and the steps its ROLE.md asks for as they happen; or, with no rule for the project,
// the change kept in its worktree until the user picks what to do with it.

import { memo, useState, type ReactNode } from 'react'
import {
  AlertCircleIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Delete02Icon,
  File02Icon,
  GitBranchIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  InformationCircleIcon,
  PauseIcon,
  PlayIcon,
  Tick02Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { TFunction } from 'i18next'
import type { BotDelivery, BotDeliveryAction, BotDeliveryStep } from '@shared/bot-delivery'
import {
  botDeliveryCanAct,
  botDeliveryHasPr,
  botDeliveryMerged,
  botDeliveryStuck,
  botDeliveryWaits,
} from '@shared/bot-delivery'
import { BOT_TERMINAL_STATUSES } from '@shared/bots'
import type { BotDeliveryEntry as Delivery } from '@shared/thread'
import { Button } from '@renderer/components/ui/button'
import { deliveryBaseName } from '@renderer/features/bots/bot-tasks'
import { DeliveryMergeButton } from '@renderer/features/bots/delivery-merge-button'
import { openGitPane } from '@renderer/features/git/pane/open-pane'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { shortDuration } from '@renderer/lib/format'
import {
  botHost,
  errorMessage,
  resolveRecordTargetHost,
  sessionKeyForHost,
} from '@renderer/lib/host'
import { hostPath, onHost } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { useBotRequest } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { answerDelivery } from '@renderer/features/bots/discard-work'
import { openSession } from '@renderer/stores/view'
import { TurnDots } from '../turn-dots'
import { useEntry, useEntryAnimation } from '../use-thread'
import type { EntryProps } from './basic'
import './bot-cards.css'

export const BotDeliveryEntry = memo(function BotDeliveryEntry({ sessionId, entryId }: EntryProps) {
  const entry = useEntry(sessionId, entryId, 'bot_delivery')
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null
  return <DeliveryCard entry={entry} className={animation} />
})

function DeliveryCard({ entry, className }: { entry: Delivery; className?: string }) {
  const { t } = useTranslation('bots')
  const liveRequest = useBotRequest(entry.botId, entry.requestId)
  const live = liveRequest?.delivery
  const botName = useBotsStore((s) => s.byId[entry.botId]?.name ?? '')
  const botHome = useBotsStore((s) => s.homes[entry.botId] ?? null) ?? botHost(entry.botId)
  const [busy, setBusy] = useState(false)
  const delivery = live ?? entry.delivery
  const activeWork = liveRequest !== undefined && !BOT_TERMINAL_STATUSES.has(liveRequest.status)
  const empty = delivery.empty === true
  // Do not show waiting/stuck prompts while the work session is still actively running.
  const stuck = activeWork ? null : botDeliveryStuck(delivery)
  const waits = activeWork ? false : botDeliveryWaits(delivery)
  const canAct = activeWork ? false : botDeliveryCanAct(delivery)
  const discarded = delivery.choice === 'discard'
  const merged = botDeliveryMerged(delivery)
  const settled = discarded || delivery.cleanedAt !== undefined
  const passed = delivery.passedAt !== undefined && !settled && !merged
  const hasPr = botDeliveryHasPr(delivery)
  const mergeStep = delivery.steps.find((step) => step.kind === 'merge')
  const canHold =
    !settled &&
    !passed &&
    delivery.triaging !== true &&
    mergeStep !== undefined &&
    mergeStep.state !== 'done'
  const showNoRule = !empty && waits && !stuck && delivery.rule === null && !delivery.choice
  const showRoute =
    empty || delivery.rule !== null || showNoRule || delivery.steps.length > 0 || stuck !== null
  const workHostId = resolveRecordTargetHost(botHome, entry.targetHostId)
  const workSessionId = sessionKeyForHost(entry.sessionId, workHostId)
  const projectPath = onHost(workHostId, hostPath(entry.projectPath))

  const run = (action: BotDeliveryAction): void => {
    if (busy) return
    setBusy(true)
    void answerDelivery({ ...entry, id: entry.requestId }, action)
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      .finally(() => setBusy(false))
  }
  const openWork = (pane?: 'git'): void => {
    if (!workSessionId) return
    openSession(workSessionId, projectPath)
    // A delivered change is committed, so it shows on History rather than Changes.
    if (pane) openGitPane(projectPath, { tab: 'history', panel: workSessionId })
  }

  return (
    <div
      data-entry-id={entry.id}
      data-attn={waits ? '' : undefined}
      className={cn('ks-botcard', className)}
    >
      <div className="ks-botdl__top">
        <span
          className="ks-botdl__icon"
          data-quiet={discarded ? '' : undefined}
          data-stuck={stuck ? '' : undefined}
        >
          <Glyph
            icon={discarded ? Delete02Icon : stuck ? AlertCircleIcon : CheckmarkCircle02Icon}
            size={16}
          />
        </span>
        <div className="ks-botdl__main">
          <div className="ks-botdl__title" dir="auto">
            {t(empty ? 'delivery.titleEmpty' : stuck ? 'delivery.titleStuck' : 'delivery.title', {
              summary: delivery.summary,
            })}
          </div>
          <div className="ks-botdl__meta">
            <span className="truncate">{entry.projectName}</span>
            {entry.branch && (
              <>
                <span className="ks-botsep">·</span>
                <span className="ks-botchip" title={entry.branch}>
                  <Glyph icon={GitBranchIcon} size={11} />
                  <span className="truncate">{entry.branch}</span>
                </span>
              </>
            )}
            {(delivery.files ?? 0) > 0 && (
              <>
                <span className="ks-botsep">·</span>
                <span className="ks-botdl__diff">
                  <span className="a">+{delivery.added ?? 0}</span>{' '}
                  <span className="d">−{delivery.removed ?? 0}</span>
                </span>
                <span className="ks-botsep">·</span>
                <span>{t('delivery.files', { count: delivery.files })}</span>
              </>
            )}
          </div>
        </div>
      </div>
      {(delivery.checks.length > 0 || (delivery.checksMs ?? 0) > 0) && (
        <div className="ks-botdl__checks">
          {delivery.checks.map((check) => (
            <span key={check.name} className={check.ok ? undefined : 'text-danger'}>
              <Glyph
                icon={check.ok ? Tick02Icon : Cancel01Icon}
                size={13}
                className={check.ok ? undefined : 'text-danger'}
              />
              {check.count !== undefined
                ? t('delivery.checkCount', { name: check.name, count: check.count })
                : check.name}
            </span>
          ))}
          {(delivery.checksMs ?? 0) > 0 && (
            <span className="time">
              <Glyph icon={Clock01Icon} size={13} />
              {shortDuration(delivery.checksMs ?? 0)}
            </span>
          )}
        </div>
      )}
      {showRoute && (
        <div className="ks-botdl__route">
          {empty ? (
            <div className="ks-botdl__rule">
              <Glyph icon={InformationCircleIcon} size={13} />
              <span className="min-w-0">{t('delivery.nothing')}</span>
            </div>
          ) : delivery.rule !== null ? (
            <div className="ks-botdl__rule">
              <Glyph icon={File02Icon} size={13} />
              <span className="min-w-0" dir="auto">
                <Trans
                  t={t}
                  i18nKey="delivery.rule"
                  values={{ rule: delivery.rule }}
                  components={{ b: <b /> }}
                />
              </span>
            </div>
          ) : (
            showNoRule && (
              <div className="ks-botdl__rule">
                <Glyph icon={InformationCircleIcon} size={13} />
                <span className="min-w-0">
                  {t('delivery.noRule', { project: entry.projectName })}
                </span>
              </div>
            )
          )}
          {delivery.steps.length > 0 && <Steps delivery={delivery} />}
          {stuck && (
            <div className="ks-botdl__rule" data-tone="danger">
              <Glyph icon={AlertCircleIcon} size={13} />
              <span className="min-w-0">
                {t(stuck.failed ? 'delivery.stuckFailed' : 'delivery.stuckLeft', {
                  step: stepLabel(stuck.step, delivery, t),
                })}
              </span>
            </div>
          )}
        </div>
      )}
      <div className="ks-botdl__acts">
        {empty ? (
          <>
            {delivery.cleanedAt !== undefined && (
              <span className="ks-botdl__note">{t('delivery.cleaned')}</span>
            )}
            <span className="grow" />
            {entry.sessionId && (
              <Button variant="ghost" size="dialog" onClick={() => openWork()}>
                <Glyph icon={ViewIcon} size={14} />
                {t('delivery.openSession')}
              </Button>
            )}
          </>
        ) : settled ? (
          <>
            <span className="ks-botdl__note">
              {merged || discarded ? <Glyph icon={Tick02Icon} size={13} /> : null}
              {discarded
                ? delivery.cleanedAt !== undefined
                  ? t('delivery.discarded')
                  : t('delivery.discardedKept')
                : t('delivery.cleaned')}
            </span>
            <span className="grow" />
            {entry.sessionId && (
              <Button variant="ghost" size="dialog" onClick={() => openWork()}>
                <Glyph icon={ViewIcon} size={14} />
                {t('delivery.openSession')}
              </Button>
            )}
          </>
        ) : canAct ? (
          <>
            <ViewChanges onClick={() => openWork('git')} disabled={!entry.sessionId} />
            {(stuck || passed) && entry.sessionId && (
              <Button variant="ghost" size="dialog" onClick={() => openWork()}>
                <Glyph icon={ViewIcon} size={14} />
                {t('delivery.openSession')}
              </Button>
            )}
            <span className="grow" />
            <Button
              variant="destructive-outline"
              size="dialog"
              disabled={busy}
              onClick={() => run('discard')}
            >
              <Glyph icon={Delete02Icon} size={14} />
              {t('delivery.discard')}
            </Button>
            {!hasPr && (
              <Button
                variant="outline"
                size="dialog"
                disabled={busy}
                onClick={() => run('push_pr')}
              >
                <Glyph icon={GitPullRequestIcon} size={14} />
                {t('delivery.pushPr')}
              </Button>
            )}
            <DeliveryMergeButton
              size="dialog"
              disabled={busy}
              onClick={() => run('merge')}
              base={delivery.base}
              icon={<Glyph icon={GitMergeIcon} size={14} />}
              label={
                delivery.base
                  ? t('delivery.merge', { base: deliveryBaseName(delivery.base) })
                  : t('delivery.mergeAny')
              }
            />
          </>
        ) : passed ? (
          <>
            <span className="ks-botdl__note">{t('delivery.handledInChat')}</span>
            <span className="grow" />
            <ViewChanges onClick={() => openWork('git')} disabled={!entry.sessionId} />
            {entry.sessionId && (
              <Button variant="ghost" size="dialog" onClick={() => openWork()}>
                <Glyph icon={ViewIcon} size={14} />
                {t('delivery.openSession')}
              </Button>
            )}
          </>
        ) : (
          <>
            <ViewChanges onClick={() => openWork('git')} disabled={!entry.sessionId} />
            {entry.sessionId && (
              <Button variant="ghost" size="dialog" onClick={() => openWork()}>
                <Glyph icon={ViewIcon} size={14} />
                {t('delivery.openSession')}
              </Button>
            )}
            <span className="grow" />
            {canHold && delivery.held && (
              <span className="ks-botdl__note">{t('delivery.held')}</span>
            )}
            {canHold && (
              <Button
                variant="ghost"
                size="dialog"
                disabled={busy}
                onClick={() => run(delivery.held ? 'continue' : 'hold')}
              >
                <Glyph icon={delivery.held ? PlayIcon : PauseIcon} size={14} />
                {delivery.held ? t('delivery.continue') : t('delivery.hold')}
              </Button>
            )}
          </>
        )}
      </div>
      {waits && !stuck && (
        <div className="ks-botdl__hint">{t('delivery.hint', { name: botName })}</div>
      )}
    </div>
  )
}

function ViewChanges({ onClick, disabled }: { onClick: () => void; disabled: boolean }) {
  const { t } = useTranslation('bots')
  return (
    <Button variant="outline" size="dialog" disabled={disabled} onClick={onClick}>
      <Glyph icon={GitPullRequestIcon} size={14} />
      {t('delivery.viewChanges')}
    </Button>
  )
}

function stepLabel(step: BotDeliveryStep, delivery: BotDelivery, t: TFunction<'bots'>): string {
  switch (step.kind) {
    case 'push':
      return t('delivery.steps.push')
    case 'pr':
      return step.pr !== undefined
        ? t('delivery.steps.prNumber', { number: step.pr })
        : t('delivery.steps.pr')
    case 'ci':
      return step.state === 'running' && step.total !== undefined
        ? t('delivery.steps.ciRunning', { passed: step.passed ?? 0, total: step.total })
        : t('delivery.steps.ci')
    case 'merge': {
      const into = step.into ?? delivery.base
      return into
        ? t('delivery.steps.mergeInto', { base: deliveryBaseName(into) })
        : t('delivery.steps.merge')
    }
    case 'cleanup':
      return t('delivery.steps.cleanup')
  }
}

function Steps({ delivery }: { delivery: BotDelivery }) {
  const { t } = useTranslation('bots')
  const label = (step: BotDeliveryStep): string => stepLabel(step, delivery, t)
  const parts: ReactNode[] = []
  delivery.steps.forEach((step, index) => {
    if (index > 0) parts.push(<span key={`line-${step.kind}`} className="ks-botdl__line" />)
    parts.push(
      <span key={step.kind} className="ks-botdl__step" data-s={step.state}>
        {step.state === 'done' ? (
          <Glyph icon={Tick02Icon} size={13} />
        ) : step.state === 'running' ? (
          <TurnDots phase="working" className="text-(--thread-fox)" />
        ) : step.state === 'failed' ? (
          <Glyph icon={Cancel01Icon} size={13} />
        ) : (
          <span className="ks-botdl__ring" />
        )}
        <span
          className="min-w-0 truncate"
          title={step.kind === 'merge' ? (step.into ?? delivery.base ?? undefined) : undefined}
        >
          {label(step)}
        </span>
      </span>,
    )
  })
  return <div className="ks-botdl__steps">{parts}</div>
}
