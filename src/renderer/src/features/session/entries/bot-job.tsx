// A job a Bot handed out, as a row of the cards in its chats: the agent's mark, the title, where it
// runs and where it stands, read from the Bot's live request when the host sent it.

import {
  ArrowRight01Icon,
  GitBranchIcon,
  GitMergeIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isBotRequestWaitingLimit, type BotRequest, type BotRequestStatus } from '@shared/bots'
import type { BotReceiptJob } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Badge } from '@renderer/components/ui/badge'
import { useNotCarried } from '@renderer/features/bots/bot-not-carried'
import { botDeliveryOutcome } from '@renderer/features/bots/bot-tasks'
import { Glyph } from '@renderer/features/shell/glyph'
import { botHost } from '@renderer/lib/host'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import { useBotsStore } from '@renderer/stores/bots'
import { openBotTask } from '@renderer/stores/bot-panel'
import { useResolvedHostLabel } from '@renderer/stores/hosts'
import { TurnDots } from '../turn-dots'
import { useLiveJob } from './use-live-job'
import './bot-cards.css'

function requestStatusBadgeVariant(
  status: BotRequestStatus,
): 'attention' | 'info' | 'warning' | 'success' | 'error' | 'neutral' {
  switch (status) {
    case 'waiting_user':
      return 'attention'
    case 'running':
      return 'info'
    case 'waiting_host':
    case 'approval_timeout':
      return 'warning'
    case 'delivered':
      return 'success'
    case 'failed':
      return 'error'
    default:
      return 'neutral'
  }
}

/** Semantic status pill for a Bot work request. */
export function RequestStatusBadge({
  status,
  continuesAt,
}: {
  status: BotRequestStatus
  continuesAt?: number
}) {
  const { t } = useTranslation('bots')
  if (isBotRequestWaitingLimit({ status, continuesAt })) {
    return <Badge variant="warning">{t('requestStatus.waiting_limit')}</Badge>
  }
  return <Badge variant={requestStatusBadgeVariant(status)}>{t(`requestStatus.${status}`)}</Badge>
}

/** Where a job stands, as the end of its row says it. */
export function JobState({
  status,
  request,
}: {
  status: BotRequestStatus
  request: BotRequest | undefined
}) {
  const { t } = useTranslation('bots')
  if (request && isBotRequestWaitingLimit(request)) {
    return (
      <span className="ks-botst" data-tone="wait">
        {t('receipt.status.limit')}
      </span>
    )
  }
  if (status === 'running' || status === 'received') {
    return (
      <span className="ks-botst" data-tone="run">
        <TurnDots phase="working" className="text-(--thread-fox)" />
        {t('receipt.status.running')}
      </span>
    )
  }
  if (status === 'queued') {
    return (
      <span className="ks-botst" data-tone="muted">
        {t('receipt.status.queued')}
      </span>
    )
  }
  if (status === 'paused') {
    return (
      <span className="ks-botst" data-tone="muted">
        {t('receipt.status.paused')}
      </span>
    )
  }
  if (status === 'waiting_host') {
    return (
      <span className="ks-botst" data-tone="wait">
        {t('receipt.status.host')}
      </span>
    )
  }
  if (status === 'waiting_user' || status === 'approval_timeout') {
    return (
      <span className="ks-botst" data-tone="needs">
        {t('receipt.status.needs')}
      </span>
    )
  }
  if (status === 'delivered') {
    const outcome = botDeliveryOutcome(request?.delivery)
    if (outcome?.kind === 'choose') {
      return (
        <span className="ks-botst" data-tone="needs">
          {t('receipt.status.needs')}
        </span>
      )
    }
    const pr = outcome && 'pr' in outcome ? outcome.pr : null
    return (
      <span className="ks-botst" data-tone="done">
        <Glyph icon={outcome?.kind === 'merged' ? GitMergeIcon : Tick02Icon} size={13} />
        {pr ? t('delivery.steps.prNumber', { number: pr }) : t('receipt.status.done')}
      </span>
    )
  }
  if (status === 'failed') {
    return (
      <span className="ks-botst" data-tone="fail">
        {t('receipt.status.failed')}
      </span>
    )
  }
  // Work called off before it started was cancelled, not stopped.
  const neverStarted = status === 'cancelled' && request !== undefined && request.startedAt === null
  return (
    <span className="ks-botst" data-tone="muted">
      {status === 'expired'
        ? t('receipt.status.expired')
        : neverStarted
          ? t('receipt.status.cancelled')
          : t('receipt.status.stopped')}
    </span>
  )
}

/** A row of a receipt or notice: opens the job in the Bot's Tasks. */
export function JobRow({ botId, job: stored }: { botId: string; job: BotReceiptJob }) {
  const { t } = useTranslation('bots')
  const { job, request } = useLiveJob(botId, stored)
  const bot = useBotsStore((s) => s.byId[botId])
  const botHome = useBotsStore((s) => s.homes[botId] ?? null) ?? botHost(botId)
  const targetHostName = useResolvedHostLabel(job.targetHostId, job.targetHostName, botHome)
  const notCarried = useNotCarried(request, targetHostName)
  const place = job.workspace ? t('tasks.space', { name: bot?.name ?? '' }) : job.projectName
  const level = job.level ? t(`grants.levels.${job.level}`) : null
  const waiting = job.status === 'queued' && Boolean(request ? request.waitsFor : job.waitsFor)
  return (
    <button
      type="button"
      className="ks-botrow"
      title={t('receipt.open')}
      onClick={() => openBotTask(botId, 'request', job.requestId)}
    >
      <span className="ks-botrow__mk">
        <AgentMark
          agent={job.agentId}
          size={16}
          hostId={hostOfPath(onHost(job.targetHostId, job.projectPath))}
        />
      </span>
      <span className="ks-botrow__main">
        <span className="ks-botrow__title">{job.title}</span>
        <span className="ks-botrow__meta">
          <span className="ks-botrow__shrink">{place}</span>
          <span className="ks-botsep">·</span>
          <span className="ks-botrow__shrink">{targetHostName}</span>
          {job.branch ? (
            <>
              <span className="ks-botsep">·</span>
              <span className="ks-botchip" title={job.branch}>
                <Glyph icon={GitBranchIcon} size={11} />
                <span className="truncate">{job.branch}</span>
              </span>
            </>
          ) : level ? (
            <>
              <span className="ks-botsep">·</span>
              <span>{level}</span>
            </>
          ) : null}
          {waiting && (
            <>
              <span className="ks-botsep">·</span>
              <span className="ks-botrow__shrink">{t('receipt.afterPrevious')}</span>
            </>
          )}
        </span>
        {notCarried && (
          <span className="ks-botrow__meta">
            <span className="ks-botrow__shrink" title={notCarried}>
              {notCarried}
            </span>
          </span>
        )}
      </span>
      <span className="ks-botrow__end">
        <JobState status={job.status} request={request} />
        <Glyph icon={ArrowRight01Icon} size={14} />
      </span>
    </button>
  )
}
