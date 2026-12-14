import { memo, useEffect, useMemo, useState } from 'react'
import {
  ArrowDataTransferHorizontalIcon,
  PieChartIcon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import {
  decodeProviderModelChoice,
  resolveProviderRoute,
  routeUpstreamProtocol,
  supportsModelProviders,
} from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import { isWorktreeUnreadable } from '@shared/git'
import { selectLimitBackupAccount } from '@shared/limit-account-fallback'
import {
  evaluateSwitchAgentAvailability,
  formatLimitResetTime,
  resolveLimitReachedNotice,
} from '@shared/limit-reached-notice'
import {
  hasTrailingRetryableNotice,
  retryableTurn,
  type AgentId,
  type ConfigOption,
  type SessionProviderView,
} from '@shared/thread'
import { retrySession } from '@renderer/app/actions'
import { emitAppEvent } from '@renderer/app/events'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { limitPhrase } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import { newestLimits } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { setPendingSwitch, useAgentSwitchStore } from '@renderer/stores/agent-switch'
import {
  agentsOn,
  isAgentRemoved,
  usableAgents,
  useAgentsStore,
  usePlanReadings,
} from '@renderer/stores/agents'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import {
  findProjectForSession,
  isProjectArchived,
  useProjectsStore,
} from '@renderer/stores/projects'
import { hostOfSession, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { setUsageHostFilter, useUsageStore } from '@renderer/stores/usage'
import { openUsage, THIS_COMPUTER } from '@renderer/stores/view'
import { setDraftDelegateTarget } from './composer/delegation'
import { AgentMenu } from './new-session/agent-menu'
import { canStart } from './new-session/start-options'
import { useSessionView } from './use-thread'

const valuesOf = (config: readonly ConfigOption[]): Record<string, string | boolean> =>
  Object.fromEntries(config.map((o) => [o.id, o.value]))

/**
 * Thread-end card shown when the session's active agent has hit a plan limit window:
 * shows a full red ring, the window title, reset time, account label, one-click retry with a
 * same-harness same-model ready backup account when available, and Switch agent / View usage.
 */
export const LimitReachedNotice = memo(function LimitReachedNotice({
  sessionId,
  agentName,
  locked = false,
}: {
  sessionId: string
  agentName: string
  /** True when the enclosing surface locks messaging (for example a paused Bot). */
  locked?: boolean
}) {
  const { t } = useTranslation('session')
  const summary = useSessionsStore((s) => s.byId[sessionId])
  const session = useSessionView(sessionId)
  const hostId = summary ? hostOfSession(summary) : null
  const otherHost = useOtherHost(hostId)
  const away = Boolean(otherHost && isAway(otherHost.connection))
  const sessionIsArchived = useSessionsStore((s) => sessionArchived(s.byId, sessionId))
  const projectArchived = useProjectsStore((s) => {
    if (!summary || summary.scratch) return false
    const owner = findProjectForSession(s.projects, summary)
    return Boolean(owner && isProjectArchived(owner))
  })
  const archived = sessionIsArchived || projectArchived
  const agentId = session?.agentId ?? summary?.agentId ?? null
  const agent = useAgentsStore((s) => (agentId ? agentsOn(s, hostId).byId[agentId] : undefined))
  const agentRemoved = useAgentsStore((s) => (agentId ? isAgentRemoved(s, agentId, hostId) : false))
  const agentOff = agent?.disabled === true
  const hasPendingSwitch = useAgentSwitchStore((s) => Boolean(s.pending[sessionId]))
  const agentsLoaded = useAgentsStore((s) => hostId !== null || s.loaded)
  const agentStatuses = useAgentsStore(
    useShallow((s) => {
      const { order, byId } = agentsOn(s, hostId)
      return usableAgents(order, byId)
    }),
  )
  const hostOptions = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const { providers: hostProviders, configs: hostProviderConfigs } = useHostModelProviders(hostId)
  const hasRetryableTurn = useThreadsStore((s) => {
    const replica = s.replicas[sessionId]
    if (!replica?.state) return false
    return (
      retryableTurn(replica.state) !== null ||
      (replica.older !== null && hasTrailingRetryableNotice(replica.state))
    )
  })
  const readings = usePlanReadings()
  const limits = useMemo(() => (agent ? newestLimits(readings, agent) : []), [readings, agent])
  const now = useNow()
  const [retryingBackup, setRetryingBackup] = useState(false)

  useEffect(() => {
    setRetryingBackup(false)
  }, [sessionId, agentId])

  const candidates = useMemo(
    () =>
      agentStatuses.map((status) => ({
        id: status.id,
        registered: status.registered,
        disabled: status.disabled,
        hidden: status.hidden,
        startable: canStart(status),
      })),
    [agentStatuses],
  )

  const backup = useMemo(() => {
    if (!agentId || !session || !summary) return null
    return selectLimitBackupAccount({
      currentAgentId: agentId,
      sourceConfig: session.config,
      summaryModel: summary.model,
      now,
      candidates: agentStatuses
        .filter(
          (status) =>
            !(
              supportsModelProviders(status.harnessId) &&
              hostProviderConfigs[status.id]?.officialDisabled === true
            ),
        )
        .map((status) => ({
          id: status.id,
          name: status.name,
          state: status.state,
          registered: status.registered,
          disabled: status.disabled,
          hidden: status.hidden,
          uninstalled: status.uninstalled,
          signIn: status.signIn,
          credentialExpired: status.credentialExpired,
          startable: canStart(status),
          config: hostOptions[status.id]?.config,
          levels: hostOptions[status.id]?.levels,
          limits: newestLimits(readings, status),
        })),
    })
  }, [agentId, session, summary, now, agentStatuses, hostOptions, readings, hostProviderConfigs])

  if (!summary || !session || !agentId) return null

  const status = session.status
  const waitingBackground =
    status === 'running' &&
    (session.waitingBackground === true || summary.phase === 'waiting_background')
  const unreadableWorktree =
    summary.worktree?.state === 'gone' && isWorktreeUnreadable(summary.worktree)

  const notice = resolveLimitReachedNotice({
    status,
    waitingBackground,
    origin: summary.origin,
    config: session.config,
    summaryModel: summary.model,
    limits,
    lastTurn: summary.lastTurn,
    provider: session.provider,
    pendingProvider: session.pendingProvider,
    accountLabel: agent?.account?.label,
    agentName,
    hasPendingSwitch,
    mustSwitch: agentRemoved || agentOff,
    archived,
    away,
    unreadableWorktree,
    locked,
    now,
  })
  if (!notice) return null

  const switchAvailability = evaluateSwitchAgentAvailability({
    status,
    waitingBackground,
    origin: summary.origin,
    currentAgentId: agentId,
    candidates,
    agentsLoaded,
    heldOutside: session.heldOutside === true,
    archived,
    away,
    unreadableWorktree,
    locked,
  })

  const canRetryWithBackup =
    backup !== null &&
    switchAvailability.available &&
    (hasRetryableTurn || summary.lastTurn?.reason === 'limit')

  const windowTitle = t('limitReached.title', { limit: limitPhrase(notice) })
  const resetText = formatLimitResetTime(notice.resetsAt, now, currentLocale())
  const resetBadge = resetText ? t('limitReached.resets', { time: resetText }) : null
  const noteText = canRetryWithBackup
    ? backup.remainingPercent !== null
      ? t('limitReached.backupAvailable', {
          agent: backup.name,
          percent: backup.remainingPercent,
        })
      : t('limitReached.backupAvailableNoPercent', { agent: backup.name })
    : t(switchAvailability.available ? 'limitReached.note' : 'limitReached.noteNoSwitch')
  const disabledHint = !switchAvailability.available
    ? switchAvailability.reason === 'held_outside'
      ? t('limitReached.heldOutside')
      : t('limitReached.noOtherAgent')
    : null

  const handleSetOption = (optionId: string, value: string | boolean) => {
    void host('sessions.setConfigOption', { sessionId, optionId, value }).catch((e: unknown) =>
      toast(errorMessage(e)),
    )
  }

  const handleChooseAgent = (chosenAgentId: AgentId, modelValue: string | null) => {
    setDraftDelegateTarget(sessionId, null)
    const decoded = modelValue ? decodeProviderModelChoice(modelValue) : null
    if (decoded) {
      const provider = hostProviders.find((p) => p.id === decoded.providerId)
      const binding = hostProviderConfigs[chosenAgentId]?.bindings.find(
        (b) => b.providerId === decoded.providerId,
      )
      const protocol = provider
        ? routeUpstreamProtocol(resolveProviderRoute(harnessOf(chosenAgentId), provider, binding))
        : null
      const nextProvider: SessionProviderView = {
        providerId: decoded.providerId,
        model: decoded.modelId,
        ...(protocol ? { protocol } : {}),
      }
      if (chosenAgentId === session.agentId) {
        setPendingSwitch(sessionId, null)
        void host('sessions.setProvider', {
          sessionId,
          provider: nextProvider,
          sameProtocol: true,
        }).catch((e: unknown) => toast(errorMessage(e)))
        emitAppEvent({ kind: 'focus-composer', sessionId })
        return
      }
      setPendingSwitch(sessionId, {
        agentId: chosenAgentId,
        values: {},
        provider: nextProvider,
        summarize: false,
      })
      emitAppEvent({ kind: 'focus-composer', sessionId })
      return
    }
    if (chosenAgentId === session.agentId) {
      setPendingSwitch(sessionId, null)
      const own = session.config.find((o) => o.category === 'model')
      if (own && modelValue !== null && modelValue !== own.value) {
        handleSetOption(own.id, modelValue)
      }
      emitAppEvent({ kind: 'focus-composer', sessionId })
      return
    }
    const entry = optionsOn(useAgentOptionsStore.getState(), hostId)[chosenAgentId]
    const modelId = entry?.config.find((o) => o.category === 'model')?.id ?? 'model'
    setPendingSwitch(sessionId, {
      agentId: chosenAgentId,
      values: modelValue !== null ? { [modelId]: modelValue } : {},
      summarize: false,
    })
    emitAppEvent({ kind: 'focus-composer', sessionId })
  }

  const handleRetryWithBackup = () => {
    if (!backup || retryingBackup) return
    setRetryingBackup(true)
    setDraftDelegateTarget(sessionId, null)
    const language = i18n.language || undefined
    retrySession(sessionId, {
      switchAgent: {
        agentId: backup.agentId,
        options: backup.options,
        provider: null,
        ...(language ? { language } : {}),
      },
    }).catch((e: unknown) => {
      toast(errorMessage(e))
      setRetryingBackup(false)
    })
  }

  const handleViewUsage = () => {
    const currentFilter = useUsageStore.getState().hostFilter
    if (currentFilter !== null) {
      const target = hostId ?? THIS_COMPUTER
      if (currentFilter !== target) setUsageHostFilter(target)
    }
    openUsage()
  }

  return (
    <section
      className="ks-limit-notice"
      role="status"
      aria-label={windowTitle}
      data-limit-reached-notice=""
      data-limit-window={notice.window}
    >
      <span className="ks-limit-notice__ring" aria-hidden="true" />
      <div className="ks-limit-notice__body">
        <div className="ks-limit-notice__head">
          <h3 className="ks-limit-notice__title">{windowTitle}</h3>
          {resetBadge && <span className="ks-limit-notice__reset tabular">{resetBadge}</span>}
        </div>
        {notice.account && <p className="ks-limit-notice__account">{notice.account}</p>}
        <p className="ks-limit-notice__note">{noteText}</p>
        <div className="ks-limit-notice__actions">
          {canRetryWithBackup && (
            <Button
              variant="default"
              size="sm"
              disabled={retryingBackup}
              onClick={handleRetryWithBackup}
              data-limit-retry-backup=""
            >
              {retryingBackup ? (
                <Spinner className="size-3.5" />
              ) : (
                <Glyph icon={RefreshIcon} size={14} data-icon="inline-start" />
              )}
              {t('limitReached.retryWithBackup', { agent: backup.name })}
            </Button>
          )}
          {switchAvailability.available ? (
            <AgentMenu
              agentId={session.agentId}
              values={valuesOf(session.config)}
              liveConfig={session.config.length > 0 ? session.config : undefined}
              onValues={handleSetOption}
              onChoose={handleChooseAgent}
              hostId={hostId}
              align="start"
              trigger={
                <Button
                  variant={canRetryWithBackup ? 'outline' : 'default'}
                  size="sm"
                  data-limit-switch-agent=""
                >
                  <Glyph
                    icon={ArrowDataTransferHorizontalIcon}
                    size={14}
                    data-icon="inline-start"
                  />
                  {t('limitReached.switchAgent')}
                </Button>
              }
            />
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="inline-flex">
                    <Button variant="default" size="sm" disabled data-limit-switch-agent="">
                      <Glyph
                        icon={ArrowDataTransferHorizontalIcon}
                        size={14}
                        data-icon="inline-start"
                      />
                      {t('limitReached.switchAgent')}
                    </Button>
                  </span>
                }
              />
              {disabledHint && <TooltipContent side="top">{disabledHint}</TooltipContent>}
            </Tooltip>
          )}
          <Button variant="outline" size="sm" onClick={handleViewUsage} data-limit-view-usage="">
            <Glyph icon={PieChartIcon} size={14} data-icon="inline-start" />
            {t('limitReached.viewUsage')}
          </Button>
        </div>
      </div>
    </section>
  )
})
