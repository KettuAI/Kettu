// What a session does once its quota runs out: the rule of the agent the user chose for it, and
// who would take over now. The usage popover and the limit card both show it.

import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { supportsModelProviders } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import {
  canTakeOverNow,
  chooseAtLimitTakeover,
  resolveAtLimitRule,
  type AtLimitCandidate,
  type AtLimitTakeoverChoice,
  type ResolvedAtLimitRule,
  type SessionHome,
} from '@shared/at-limit'
import type { AgentId, ConfigOption } from '@shared/thread'
import { newestLimits } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentsOn, usableAgents, useAgentsStore, usePlanReadings } from '@renderer/stores/agents'
import { scopeOfHost } from '@renderer/stores/host-scope'
import { useSessionsStore } from '@renderer/stores/sessions'
import { canStart } from './new-session/start-options'

function selected(config: readonly ConfigOption[] | undefined, category: string): string | null {
  const option = config?.find((o) => o.category === category && o.type === 'select')
  return typeof option?.value === 'string' ? option.value : null
}

export interface AtLimitNext {
  homeAgentId: AgentId
  rule: ResolvedAtLimitRule
  target: AtLimitTakeoverChoice | null
}

/** The host's agents with what decides whether each can take a session over. */
function useAtLimitCandidates(hostId: string | null): AtLimitCandidate[] {
  const statuses = useAgentsStore(
    useShallow((s) => {
      const { order, byId } = agentsOn(s, hostId)
      return usableAgents(order, byId).filter((a) => a.id !== 'fake-agent')
    }),
  )
  const options = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const { configs: providerConfigs } = useHostModelProviders(hostId)
  const readings = usePlanReadings()
  return useMemo(
    () =>
      statuses.map((status) => ({
        id: status.id,
        name: status.name,
        state: status.state,
        registered: status.registered,
        disabled: status.disabled,
        officialDisabled:
          status.officialDisabled === true ||
          (supportsModelProviders(status.harnessId) &&
            providerConfigs[status.id]?.officialDisabled === true),
        hidden: status.hidden,
        uninstalled: status.uninstalled,
        signIn: status.signIn,
        credentialExpired: status.credentialExpired,
        startable: canStart(status),
        config: options[status.id]?.config,
        levels: options[status.id]?.levels,
        limits: newestLimits(readings, status),
      })),
    [statuses, options, providerConfigs, readings],
  )
}

/**
 * The agents that could take the session over from `agentId` now, one per harness, since the agents
 * of one harness share its mark. The other accounts of the session's own harness come last.
 */
export function useReadyAgents(hostId: string | null, agentId: AgentId): AgentId[] {
  const candidates = useAtLimitCandidates(hostId)
  const now = useNow()
  return useMemo(() => {
    const byHarness = new Map<string, AgentId>()
    for (const candidate of candidates) {
      const harness = harnessOf(candidate.id)
      if (candidate.id === agentId || byHarness.has(harness)) continue
      if (canTakeOverNow(candidate, now)) byHarness.set(harness, candidate.id)
    }
    const own = harnessOf(agentId)
    const ready = [...byHarness.values()]
    return [
      ...ready.filter((id) => harnessOf(id) !== own),
      ...ready.filter((id) => harnessOf(id) === own),
    ]
  }, [candidates, agentId, now])
}

export function useAtLimitNext(
  sessionId: string,
  hostId: string | null,
  agentId: AgentId | null,
  config: readonly ConfigOption[] | undefined,
): AtLimitNext | null {
  const relayedFrom = useSessionsStore(useShallow((s) => s.byId[sessionId]?.home ?? null))
  const summaryModel = useSessionsStore((s) => s.byId[sessionId]?.model ?? null)
  const useScopedSettingsStore = scopeOfHost(hostId).useSettingsStore
  const atLimit = useScopedSettingsStore((s) => s.settings.atLimit)
  const continueAfterLimit = useScopedSettingsStore((s) => s.settings.general.continueAfterLimit)
  const autoSwitchAccountOnLimit = useScopedSettingsStore(
    (s) => s.settings.general.autoSwitchAccountOnLimit,
  )
  const candidates = useAtLimitCandidates(hostId)
  const options = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const now = useNow()

  return useMemo(() => {
    if (!agentId) return null
    // The config is the agent's that has the session now, so it says nothing of home's own choice.
    const home: SessionHome = relayedFrom ?? {
      agentId,
      model: selected(config, 'model') ?? summaryModel,
      effort: selected(config, 'thought_level'),
      mode: selected(config, 'mode'),
    }
    const rule = resolveAtLimitRule({
      agentId: home.agentId,
      atLimit,
      continueAfterLimit,
      autoSwitchAccountOnLimit,
      agentOrder: candidates.filter((c) => !c.disabled).map((c) => c.id),
    })
    if (rule.mode !== 'swap') return { homeAgentId: home.agentId, rule, target: null }
    const { target } = chooseAtLimitTakeover({
      home,
      homeConfig: home.agentId === agentId ? config : options[home.agentId]?.config,
      currentAgentId: agentId,
      currentConfig: config,
      rule,
      candidates,
      now,
    })
    return { homeAgentId: home.agentId, rule, target }
  }, [
    agentId,
    relayedFrom,
    config,
    summaryModel,
    atLimit,
    continueAfterLimit,
    autoSwitchAccountOnLimit,
    candidates,
    options,
    now,
  ])
}
