// Footer inside the composer usage popover showing what happens when the session's home agent runs out of quota.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { supportsModelProviders } from '@shared/agent-providers'
import { chooseAtLimitTakeover, resolveAtLimitRule, type AtLimitCandidate } from '@shared/at-limit'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { openHostSettingsRow } from '@renderer/features/settings/host-sections'
import { hostOfPath } from '@renderer/lib/host-paths'
import { newestLimits } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentsOn, usableAgents, useAgentsStore, usePlanReadings } from '@renderer/stores/agents'
import { scopeOfHost } from '@renderer/stores/host-scope'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { canStart } from '../new-session/start-options'
import { useLevelName } from './level-name'

function spaceAfterLatin(name: string, locale: string): string {
  return locale.startsWith('zh') && /[A-Za-z0-9]$/.test(name) ? `${name} ` : name
}

/**
 * Displays the session's home-agent quota exhaustion behavior inside the composer usage popover,
 * with a "Change" button that jumps straight to that agent's `#at-limit` settings row.
 */
export function UsageAtLimitFooter({
  sessionId,
  agentId,
  standalone = false,
  onLeave,
}: {
  sessionId: string
  agentId: AgentId
  standalone?: boolean
  onLeave: () => void
}) {
  const { t, i18n } = useTranslation('composer')
  const levelName = useLevelName()
  const now = useNow()
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en'

  const projectPath = useSessionsStore((s) => s.byId[sessionId]?.projectPath)
  const summaryHomeAgentId = useSessionsStore((s) => s.byId[sessionId]?.homeAgentId ?? null)
  const summaryModel = useSessionsStore((s) => s.byId[sessionId]?.model ?? null)
  const sessionView = useThreadsStore((s) => s.replicas[sessionId]?.state?.session)

  const hostId = projectPath !== undefined ? hostOfPath(projectPath) : null
  const useScopedSettingsStore = scopeOfHost(hostId).useSettingsStore
  const atLimit = useScopedSettingsStore((s) => s.settings.atLimit)
  const continueAfterLimit = useScopedSettingsStore((s) => s.settings.general.continueAfterLimit)
  const autoSwitchAccountOnLimit = useScopedSettingsStore(
    (s) => s.settings.general.autoSwitchAccountOnLimit,
  )

  const agentStatuses = useAgentsStore(
    useShallow((s) => {
      const { order, byId } = agentsOn(s, hostId)
      return usableAgents(order, byId).filter((a) => a.id !== 'fake-agent')
    }),
  )
  const hostOptions = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const { configs: hostProviderConfigs } = useHostModelProviders(hostId)
  const readings = usePlanReadings()

  const homeAgentId = summaryHomeAgentId ?? agentId

  const rule = useMemo(
    () =>
      resolveAtLimitRule({
        agentId: homeAgentId,
        atLimit,
        continueAfterLimit,
        autoSwitchAccountOnLimit,
        agentOrder: agentStatuses.filter((status) => !status.disabled).map((status) => status.id),
      }),
    [homeAgentId, atLimit, continueAfterLimit, autoSwitchAccountOnLimit, agentStatuses],
  )

  const nextTarget = useMemo(() => {
    if (rule.mode !== 'swap') return null
    const config = sessionView?.config ?? []
    const modelOpt = config.find((o) => o.category === 'model' && o.type === 'select')
    const effortOpt = config.find((o) => o.category === 'thought_level' && o.type === 'select')
    const modeOpt = config.find((o) => o.category === 'mode' && o.type === 'select')
    const candidates: AtLimitCandidate[] = agentStatuses.map((status) => ({
      id: status.id,
      name: status.name,
      state: status.state,
      registered: status.registered,
      disabled: status.disabled,
      officialDisabled:
        status.officialDisabled === true ||
        (supportsModelProviders(status.harnessId) &&
          hostProviderConfigs[status.id]?.officialDisabled === true),
      hidden: status.hidden,
      uninstalled: status.uninstalled,
      signIn: status.signIn,
      credentialExpired: status.credentialExpired,
      startable: canStart(status),
      config: hostOptions[status.id]?.config,
      levels: hostOptions[status.id]?.levels,
      limits: newestLimits(readings, status),
    }))
    const choice = chooseAtLimitTakeover({
      home: {
        agentId: homeAgentId,
        model: typeof modelOpt?.value === 'string' ? modelOpt.value : summaryModel,
        effort: typeof effortOpt?.value === 'string' ? effortOpt.value : null,
        mode: typeof modeOpt?.value === 'string' ? modeOpt.value : null,
      },
      currentAgentId: agentId,
      currentConfig: config,
      rule,
      candidates,
      now,
    })
    return choice.target
  }, [
    rule,
    sessionView?.config,
    agentStatuses,
    hostProviderConfigs,
    hostOptions,
    readings,
    homeAgentId,
    summaryModel,
    agentId,
    now,
  ])

  // Hide on older hosts without `atLimit` or when using a custom model provider.
  if (atLimit === undefined) return null
  if (sessionView?.provider || sessionView?.pendingProvider?.provider) return null

  const nextModelLabel = nextTarget?.modelName ?? nextTarget?.modelValue ?? null
  const nextEffortLabel = nextTarget?.effortValue ? levelName(nextTarget.effortValue) : null
  const nextSub = [nextModelLabel, nextEffortLabel].filter(Boolean).join(' · ')

  const fallbackText =
    rule.mode === 'wait'
      ? t('usage.atLimit.wait')
      : rule.mode === 'stop'
        ? t('usage.atLimit.stop')
        : t('usage.atLimit.allUsedUp')

  return (
    <div
      className={
        standalone ? 'kettu-ctx__at-limit kettu-ctx__at-limit--standalone' : 'kettu-ctx__at-limit'
      }
      data-usage-at-limit=""
    >
      {nextTarget ? (
        <>
          <AgentMark agent={nextTarget.agentId} size={16} hostId={hostId} className="shrink-0" />
          <span className="kettu-ctx__at-limit-copy">
            <span className="kettu-ctx__at-limit-title">
              {t('usage.atLimit.swapTo', {
                agent: spaceAfterLatin(nextTarget.name, locale),
              })}
            </span>
            {nextSub && <span className="kettu-ctx__at-limit-sub">{nextSub}</span>}
          </span>
        </>
      ) : (
        <span className="kettu-ctx__at-limit-copy">
          <span className="kettu-ctx__at-limit-title">{fallbackText}</span>
        </span>
      )}
      <button
        type="button"
        className="kettu-ctx__at-limit-btn"
        data-usage-at-limit-change=""
        onClick={() => {
          onLeave()
          openHostSettingsRow(hostId, 'agents', homeAgentId, 'at-limit')
        }}
      >
        {t('usage.atLimit.change')}
      </button>
    </div>
  )
}
