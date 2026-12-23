import { useEffect, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { supportsModelProviders } from '@shared/agent-providers'
import {
  reconcileExternalQuotas,
  selectComposerQuotaCandidate,
  type ComposerQuotaCandidate,
  type NativeDedupCardInput,
} from '@shared/external-quotas'
import { planAccountKeys } from '@shared/plan-accounts'
import { harnessOf, type AgentId, type ConfigOption } from '@shared/thread'
import { readAtOf, type PlanReading } from '@renderer/lib/plan-readings'
import {
  isAgentOfficialDisabled,
  useAgentProvidersStore,
  type HostProviderState,
} from '@renderer/stores/agent-providers'
import { agentsOn, planReadingsOf, useAgentsStore, type AgentsStore } from '@renderer/stores/agents'
import {
  EMPTY_EXTERNAL_QUOTA_SLICE,
  ensureExternalQuotas,
  externalQuotaHostKey,
  useExternalQuotasStore,
} from '@renderer/stores/external-quotas'

const EMPTY_PLAN_READINGS: ReadonlyMap<string, PlanReading> = new Map()

/**
 * Selects only the winning `PlanLimit[]` reference for `agentId`'s account across local and
 * remote hosts, matching `planReadingsOf` + `newestLimits` tie-breaking without subscribing
 * callers to unrelated agent or host updates.
 */
function selectAgentNewestLimits(
  state: Pick<AgentsStore, 'byId' | 'order' | 'hosts'>,
  providersByHost: Record<string, HostProviderState>,
  hostId: string | null,
  agentId: AgentId | null,
): PlanLimit[] | undefined {
  if (!agentId) return undefined
  const target = agentsOn(state, hostId).byId[agentId]
  if (!target || isAgentOfficialDisabled(providersByHost, hostId, target)) return undefined
  const keys = planAccountKeys(
    [state.byId, ...Object.values(state.hosts).map((host) => host.byId)].flatMap((byId) =>
      Object.values(byId).filter(
        (agent): agent is AgentStatus => agent?.harnessId === target.harnessId,
      ),
    ),
  )
  const key = keys.of(target)
  if (key === null) return target.limits

  let bestLimits: PlanLimit[] | undefined
  let bestReadAt = -Infinity

  const scan = (agents: Partial<Record<AgentId, AgentStatus>>, candidateHostId: string | null) => {
    for (const candidate of Object.values(agents)) {
      if (
        !candidate ||
        candidate.limits.length === 0 ||
        isAgentOfficialDisabled(providersByHost, candidateHostId, candidate)
      ) {
        continue
      }
      if (keys.of(candidate) !== key) continue
      const readAt = readAtOf(candidate.limits)
      if (readAt === null) continue
      // Strictly greater keeps the exact first-seen tie-breaking order of newestReadings.
      if (bestLimits !== undefined && bestReadAt >= readAt) continue
      bestLimits = candidate.limits
      bestReadAt = readAt
    }
  }

  scan(state.byId, null)
  for (const [remoteHostId, hostAgents] of Object.entries(state.hosts)) {
    scan(hostAgents.byId, remoteHostId)
  }

  return bestLimits ?? target.limits
}

/** Subscribes only to the active agent's newest account plan limits. */
export function useAgentNewestLimits(
  hostId: string | null,
  agentId: AgentId | null,
): PlanLimit[] | undefined {
  const providerOfficialDisabled = useAgentProvidersStore((s) =>
    agentId
      ? supportsModelProviders(harnessOf(agentId)) &&
        s.byHost[hostId ?? '__local__']?.configs[agentId]?.officialDisabled === true
      : false,
  )
  const providersByHost = useAgentProvidersStore((s) => s.byHost)
  return useAgentsStore((s) =>
    providerOfficialDisabled
      ? undefined
      : selectAgentNewestLimits(s, providersByHost, hostId, agentId),
  )
}

/**
 * Reads all account plan readings only while `enabled` is true; while disabled, returns a stable
 * empty map without re-rendering on agent or host store changes.
 */
export function usePlanReadingsWhen(enabled: boolean): ReadonlyMap<string, PlanReading> {
  const { byId, hosts } = useAgentsStore(
    useShallow((s) => (enabled ? { byId: s.byId, hosts: s.hosts } : { byId: null, hosts: null })),
  )
  const providersByHost = useAgentProvidersStore((s) => (enabled ? s.byHost : null))
  return useMemo(
    () =>
      byId && hosts
        ? planReadingsOf({ byId, hosts }, providersByHost ?? undefined)
        : EMPTY_PLAN_READINGS,
    [byId, hosts, providersByHost],
  )
}

export interface ComposerProviderLimitMatch {
  limits: PlanLimit[]
  sourceTitle: string
  sourceKey: string | null
  tier: string | null
}

/**
 * Deterministically resolves external quota limits for a session routed through a Kettu Model
 * Provider (`providerId`). Returns `null` when no external source binds to `providerId` or when
 * multiple active/unmarked accounts make the route ambiguous (never guesses).
 */
export function useComposerProviderLimits(
  hostId: string | null,
  providerId: string | null,
  model: ConfigOption | undefined,
): ComposerProviderLimitMatch | null {
  const key = externalQuotaHostKey(hostId)
  const snapshot = useExternalQuotasStore((s) =>
    providerId ? (s.byHost[key] ?? EMPTY_EXTERNAL_QUOTA_SLICE).snapshot : null,
  )
  const hostAgents = useAgentsStore((s) => (providerId ? agentsOn(s, hostId).byId : null))
  const providersByHost = useAgentProvidersStore((s) => (providerId ? s.byHost : null))

  useEffect(() => {
    if (providerId) ensureExternalQuotas(hostId)
  }, [hostId, providerId])

  return useMemo(() => {
    if (!providerId || !snapshot || snapshot.cards.length === 0) return null

    const nativeCards: NativeDedupCardInput[] = []
    if (hostAgents && providersByHost) {
      for (const agent of Object.values(hostAgents)) {
        if (!agent || agent.disabled || isAgentOfficialDisabled(providersByHost, hostId, agent)) {
          continue
        }
        const email = agent.account?.email ?? null
        if (!email) continue
        nativeCards.push({
          key: agent.id,
          harnessId: agent.harnessId,
          name: agent.name,
          email,
          accountId: agent.account?.id,
          hostId,
          limits: agent.limits,
          balances: agent.balances,
          readAt: readAtOf(agent.limits),
        })
      }
    }

    const reconciled = reconcileExternalQuotas({
      nativeCards,
      externalSources: snapshot.sources.map((source) => ({ hostId, source })),
      externalCards: snapshot.cards.map((card) => ({ hostId, card })),
    })

    const candidates: ComposerQuotaCandidate[] = []
    const metaByKey = new Map<
      string,
      { limits: PlanLimit[]; sourceKey: string | null; tier: string | null }
    >()

    for (const native of nativeCards) {
      const overlay = reconciled.nativeOverlays.get(native.key)
      if (!overlay || overlay.inheritedRoutes.length === 0) continue
      const winnerTitle =
        overlay.provenance.find((p) => p.winner)?.title ??
        overlay.provenance[overlay.provenance.length - 1]?.title ??
        native.name
      const externalSourceKey =
        overlay.provenance.find((p) => p.kind !== 'native')?.sourceKey ?? null
      const nativeAgent = hostAgents?.[native.key as AgentId]
      candidates.push({
        key: native.key,
        sourceTitle: winnerTitle,
        pooled: false,
        limits: overlay.limits,
        routes: overlay.inheritedRoutes,
      })
      metaByKey.set(native.key, {
        limits: overlay.limits,
        sourceKey: externalSourceKey,
        tier: nativeAgent?.account?.tier ?? null,
      })
    }

    for (const group of reconciled.groups) {
      if (group.source.state === 'disabled') continue
      for (const entry of group.cards) {
        if (entry.inheritedRoutes.length === 0 || entry.card.state === 'error') continue
        candidates.push({
          key: entry.card.key,
          sourceTitle: entry.card.sourceTitle,
          pooled: entry.card.pooled !== null,
          limits: entry.card.limits,
          routes: entry.inheritedRoutes,
        })
        metaByKey.set(entry.card.key, {
          limits: entry.card.limits,
          sourceKey: entry.card.sourceKey,
          tier: entry.card.tier,
        })
      }
    }

    const match = selectComposerQuotaCandidate({
      providerId,
      model,
      candidates,
    })
    if (!match) return null
    const matched = metaByKey.get(match.cardKey)
    if (!matched || matched.limits.length === 0) return null
    return {
      limits: matched.limits,
      sourceTitle: match.sourceTitle,
      sourceKey: matched.sourceKey,
      tier: matched.tier,
    }
  }, [providerId, snapshot, hostAgents, providersByHost, hostId, model])
}
