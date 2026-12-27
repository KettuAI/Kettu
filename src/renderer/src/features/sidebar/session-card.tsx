import {
  Alert02Icon,
  AlertCircleIcon,
  BubbleChatQuestionIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  GitBranchIcon,
  RoboticIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  isScheduledOnlyBackground,
  type SessionOutputs,
  type SessionSummary,
} from '@shared/agent-host'
import type { KnownExpiry } from '@shared/prompt-cache'
import { modelWaitKind } from '@shared/turn-phase'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { useThisComputerName } from '@renderer/features/account/use-account'
import { useCacheLeft } from '@renderer/features/prompt-cache/cache-phase'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { BackgroundDots, TurnDots } from '@renderer/features/session/turn-dots'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { systemLogoOf } from '@renderer/features/settings/remote-text'
import { Glyph } from '@renderer/features/shell/glyph'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { countdown, duration, longAgo, resetTime, scheduledTime } from '@renderer/lib/format'
import { hostPlatform, isWeb, platform as clientPlatform } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useOtherHost } from '@renderer/stores/hosts'
import { isProjectRepository } from '@renderer/stores/project-repos'
import { findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import { hostOfSession, sessionTitle } from '@renderer/stores/sessions'
import { useWebHostStore } from '@renderer/stores/web-host'
import { CardOutputs } from './card-outputs'
import { resolveSessionCardAttribution } from './host-pill-model'
import { backgroundText, hasNamedBackground, sideStatusLabel, type RowStatus } from './row-status'
import type { SessionCache } from './session-cache'
import { useModelName } from './use-model-name'
import { useOutputs } from './use-outputs'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/**
 * What a row's hover card says about its session: its whole title, which the row may cut short,
 * the agent and model, what the session made, and where it stands. `onOpen` runs when something
 * it made is opened from it.
 */
export function SessionCard({
  summary,
  cache,
  status,
  onOpen,
}: {
  summary: SessionSummary
  cache: SessionCache
  status: RowStatus
  onOpen?: () => void
}) {
  const { t } = useTranslation('sidebar')
  const model = useModelName(summary)
  const outputs = useOutputs(summary)
  const hostId = hostOfSession(summary)
  const remoteHost = useOtherHost(hostId)
  const localHostName = useThisComputerName()
  const webPlatform = useWebHostStore((s) => s.host?.platform ?? '')
  const ownerProject = useProjectsStore((s) =>
    summary.scratch ? undefined : findProjectForSession(s.projects, summary),
  )
  const botOwner = useBotsStore((s) =>
    summary.origin === 'bot_work' && summary.bot ? s.byId[summary.bot.botId] : undefined,
  )
  const botLabel =
    summary.origin === 'bot_work'
      ? botOwner?.name?.trim() || summary.bot?.botName?.trim() || t('row.botBadgeFallback')
      : null
  const localPlatform = isWeb ? webPlatform || hostPlatform() : clientPlatform
  const attribution = resolveSessionCardAttribution({
    hostId,
    localHostName,
    localPlatform,
    remoteHost,
    unknownHostLabel: t('hosts.unknown'),
    projectName: ownerProject?.name,
    scratch: Boolean(summary.scratch),
    noProjectLabel: t('project.noProject'),
  })
  const hostLogo = systemLogoOf(attribution.platform)
  return (
    <LinkSessionContext value={summary.id}>
      <div className="flex flex-col">
        <div className="flex flex-col gap-1 px-3.5 pt-3 pb-3">
          {/* Which computer first, as the sidebar's other hover cards say it. */}
          <div
            data-session-card-host=""
            className="flex min-w-0 items-center gap-1.5 text-hint text-tertiary"
          >
            <span
              className="kettu-host-pill__icon"
              data-logo={hostLogo ?? undefined}
              aria-hidden="true"
            >
              <HostIcon platform={attribution.platform} className="size-[11px]" />
            </span>
            <span className="truncate font-medium text-secondary">{attribution.hostName}</span>
            {attribution.projectName && (
              <>
                <span aria-hidden className="opacity-45">
                  ·
                </span>
                <span
                  data-session-card-project=""
                  className="inline-flex min-w-0 items-center gap-1"
                >
                  {ownerProject && (
                    <ProjectMark
                      icon={ownerProject.icon}
                      repo={isProjectRepository(ownerProject)}
                      size={12}
                    />
                  )}
                  <span className="min-w-0 truncate">{attribution.projectName}</span>
                </span>
              </>
            )}
            {botLabel && (
              <>
                <span aria-hidden className="opacity-45">
                  ·
                </span>
                <span
                  data-session-card-bot=""
                  title={t('row.botWorkTooltip', { bot: botLabel })}
                  className="inline-flex min-w-0 items-center gap-1"
                >
                  <Glyph icon={RoboticIcon} size={11} className="shrink-0 text-icon" />
                  <span className="truncate">{botLabel}</span>
                </span>
              </>
            )}
          </div>
          <p className="text-label font-semibold text-pretty wrap-anywhere text-primary">
            {sessionTitle(summary)}
          </p>
          <div className="flex min-w-0 items-center gap-1.5 text-hint text-tertiary">
            <AgentMark agent={summary.agentId} size={14} hostId={hostId} />
            <span className="min-w-0 truncate">
              {agentName(summary.agentId, hostId)}
              {model && <> · {model}</>}
            </span>
            {summary.branch && (
              <span className="flex min-w-0 items-center gap-1">
                <Glyph icon={GitBranchIcon} size={12} className="shrink-0 text-icon" />
                <span className="truncate font-mono text-code">{summary.branch}</span>
              </span>
            )}
          </div>
        </div>
        <CardOutputs summary={summary} outputs={outputs} onOpen={onOpen} />
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-subtle px-3.5 py-2 text-hint text-tertiary">
          <State summary={summary} status={status} outputs={outputs} />
          {cache && <Cache cache={cache} />}
        </div>
      </div>
    </LinkSessionContext>
  )
}

/** Where the session stands, with the mark its row shows for it. */
function State({
  summary,
  status,
  outputs,
}: {
  summary: SessionSummary
  status: RowStatus
  outputs: SessionOutputs | null
}) {
  const { t } = useTranslation('sidebar')
  const now = useNow()
  if (status.waiting > 0) {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="mx-0.5 size-2 shrink-0 rounded-full bg-attention-dot shadow-[0_0_0_3px_var(--attention-halo)]" />
        {status.sideOrigin === 'waiting' && (
          <Glyph icon={BubbleChatQuestionIcon} size={12} className="shrink-0 text-tertiary" />
        )}
        <span className="truncate font-medium text-secondary">
          {status.sideOrigin === 'waiting'
            ? sideStatusLabel(t, 'waiting', status.waiting)
            : t('indicator.waiting', { count: status.waiting })}
        </span>
      </span>
    )
  }
  if (status.background && !status.running) {
    if (isScheduledOnlyBackground(status.background)) {
      const nextAt = status.background.nextScheduledAt
      return (
        <span className="flex min-w-0 items-center gap-1.5">
          <Glyph icon={Clock01Icon} size={13} className="shrink-0 text-secondary" />
          <span className="truncate">
            <span className="font-medium text-secondary">{t('card.scheduled')}</span>{' '}
            {backgroundText(t, status.background)}
            {nextAt !== undefined && (
              <> · {t('card.nextAt', { time: scheduledTime(nextAt, now) })}</>
            )}
          </span>
        </span>
      )
    }
    const named = hasNamedBackground(status.background)
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <BackgroundDots />
        <span className="truncate">
          {named ? (
            <>
              <span className="font-medium text-secondary">{t('card.background')}</span>{' '}
              {backgroundText(t, status.background)}
            </>
          ) : (
            <span className="font-medium text-secondary">{t('card.backgroundUnnamed')}</span>
          )}
        </span>
      </span>
    )
  }
  if (status.running || status.starting) {
    const fromSide = status.sideOrigin === 'running' || status.sideOrigin === 'starting'
    const waitingModel = !fromSide && status.running && summary.phase === 'waiting_model'
    const attempt = summary.modelWait?.attempt
    const label = fromSide
      ? sideStatusLabel(t, status.sideOrigin!, status.waiting)
      : waitingModel
        ? attempt !== undefined
          ? t('indicator.retryingModel', { attempt })
          : t(
              modelWaitKind(summary.modelWait) === 'preparing'
                ? 'indicator.preparingNext'
                : 'indicator.waitingModel',
            )
        : t(status.running ? 'indicator.running' : 'indicator.starting')
    return (
      <span
        className="flex min-w-0 items-center gap-1.5"
        title={waitingModel ? summary.modelWait?.error : undefined}
      >
        <TurnDots
          phase={waitingModel ? 'waiting_model' : status.running ? 'working' : 'thinking'}
        />
        {fromSide && (
          <Glyph icon={BubbleChatQuestionIcon} size={12} className="shrink-0 text-tertiary" />
        )}
        <span className="truncate font-medium text-secondary">{label}</span>
      </span>
    )
  }
  if (status.interrupted && !status.failed) {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <Glyph icon={AlertCircleIcon} size={13} className="shrink-0 text-warning" />
        <span className="truncate tabular-nums">
          <span className="font-medium text-secondary">{t('indicator.interrupted')}</span>{' '}
          {longAgo(summary.interrupted?.at ?? summary.updatedAt, now)}
        </span>
      </span>
    )
  }
  if (status.limitWait && !status.failed) {
    const { continuesAt, continuesBy, agentId, hostId } = status.limitWait
    const time = continuesAt !== null ? resetTime(continuesAt, now) : null
    const who = continuesBy && continuesBy !== agentId ? agentName(continuesBy, hostId) : null
    const label = time
      ? who
        ? t('indicator.limitWaitBy', { time, agent: who })
        : t('indicator.limitWait', { time })
      : t('indicator.limitStopped')
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <Glyph icon={Clock01Icon} size={13} className="shrink-0 text-warning" />
        <span className="truncate font-medium text-secondary tabular-nums">{label}</span>
      </span>
    )
  }
  if (status.sideOrigin === 'unread' && status.unread && !status.failed) {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="mx-0.5 size-1.5 shrink-0 rounded-full bg-(--status-dot-unread)" />
        <Glyph icon={BubbleChatQuestionIcon} size={12} className="shrink-0 text-tertiary" />
        <span className="truncate font-medium text-secondary">
          {sideStatusLabel(t, 'unread', 0)}
        </span>
      </span>
    )
  }
  const failed = status.failed
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Glyph
        icon={failed ? Alert02Icon : CheckmarkCircle02Icon}
        size={13}
        className={failed ? 'shrink-0 text-danger' : 'shrink-0 text-success'}
      />
      <span className="truncate tabular-nums">
        <span className="font-medium text-secondary">
          {t(failed ? 'indicator.error' : 'card.done')}
        </span>{' '}
        {longAgo(summary.updatedAt, now)}
        {!failed && outputs?.turnMs != null && (
          <> · {t('card.took', { time: duration(outputs.turnMs) })}</>
        )}
      </span>
    </span>
  )
}

function Cache({ cache }: { cache: NonNullable<SessionCache> }) {
  const { t } = useTranslation('sidebar')
  return (
    <span className="flex min-w-0 items-center gap-1.5 tabular-nums">
      <span>{t('card.cache')}</span>
      <span className="text-secondary">
        {cache.state === 'none' ? (
          t('card.cacheNone')
        ) : cache.state === 'expired' ? (
          t(cache.cache.estimate ? 'card.cacheLikelyExpired' : 'card.cacheExpired')
        ) : (
          <CacheLeft cache={cache.cache} ending={cache.state === 'ending'} />
        )}
      </span>
    </span>
  )
}

function CacheLeft({ cache, ending }: { cache: KnownExpiry; ending: boolean }) {
  const { t } = useTranslation('sidebar')
  const left = useCacheLeft(cache.expiresAt, (ms) =>
    ms < HOUR ? Math.max(1, Math.ceil(ms / MINUTE)) * MINUTE : Math.floor(ms / MINUTE) * MINUTE,
  )
  if (left === null) return null
  const text =
    left < HOUR
      ? t(cache.estimate ? 'card.minutesLeftAbout' : 'card.minutesLeft', { count: left / MINUTE })
      : t(cache.estimate ? 'card.timeLeftAbout' : 'card.timeLeft', { time: countdown(left) })
  return (
    <span className="inline-flex items-center gap-1.5">
      {ending && <span aria-hidden className="size-2 rounded-full border-[1.5px] border-warning" />}
      {text}
    </span>
  )
}
