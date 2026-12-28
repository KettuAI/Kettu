// Normalizes agent status, external quota snapshots, and provider balances for change detection by
// stripping pure check timestamps (`observedAt`, `updateCheckedAt`, `readAt`, `updatedAt`,
// `fetchedAt`) while preserving all semantic quota state (including pre-reset vs post-reset
// transitions).

import type { AgentProvider, AgentStatus, PlanLimit } from '@shared/agent-host'
import type { ExternalQuotaSnapshot, ExternalQuotaSourceRef } from '@shared/external-quotas'
import type { ProviderBalance } from '@shared/providers'

interface NormalizedPlanLimit extends Omit<PlanLimit, 'observedAt'> {
  /** Preserves whether the observation occurred after `resetsAt` so expired resets still notify. */
  afterReset: boolean
}

export function normalizePlanLimitsForDedup(limits: readonly PlanLimit[]): NormalizedPlanLimit[] {
  return limits.map(({ observedAt, ...rest }) => ({
    ...rest,
    afterReset: rest.resetsAt !== null && observedAt >= rest.resetsAt,
  }))
}

function normalizeProviderUsageForDedup(
  usage: AgentProvider['usage'],
): Record<string, unknown> | null {
  if (!usage) return null
  return {
    ...usage,
    observedAt: usage.observedAt > 0 ? 1 : 0,
    limits: normalizePlanLimitsForDedup(usage.limits),
  }
}

/**
 * Serializes `AgentStatus` without pure check timestamps so background quota/update polls whose
 * content did not change do not broadcast redundant `agent.status` events to windows.
 * Direct queries (`agents.list`, `agents.status`) still read live timestamps from memory.
 */
export function agentStatusBroadcastKey(status: AgentStatus): string {
  return JSON.stringify({
    ...status,
    limits: normalizePlanLimitsForDedup(status.limits),
    ...(status.resets ? { resets: { ...status.resets, observedAt: 0 } } : {}),
    ...(status.balance !== undefined
      ? { balance: normalizeProviderUsageForDedup(status.balance) }
      : {}),
    ...(status.providers !== undefined
      ? {
          providers: status.providers.map((provider) => ({
            ...provider,
            usage: normalizeProviderUsageForDedup(provider.usage),
          })),
        }
      : {}),
    // Keep whether updates have ever been checked (null vs non-null), ignoring repeat timestamps.
    updateCheckedAt: status.updateCheckedAt !== null ? 1 : 0,
  })
}

/**
 * Serializes an `ExternalQuotaSnapshot` without check timestamps (`updatedAt`, `readAt`,
 * `observedAt`) and normalizing transient `'reading'` state to its underlying settled state so
 * background polls that return unchanged quota cards do not broadcast `usage.externalQuotasChanged`.
 */
export function externalQuotaBroadcastKey(
  snapshot: ExternalQuotaSnapshot,
  settledStateBySource?: ReadonlyMap<string, ExternalQuotaSourceRef['state']>,
): string {
  return JSON.stringify({
    sources: snapshot.sources.map(({ readAt, state, ...source }) => ({
      ...source,
      state: state === 'reading' ? (settledStateBySource?.get(source.sourceKey) ?? 'ready') : state,
      hasReadAt: readAt !== null,
    })),
    cards: snapshot.cards.map(({ limits, ...card }) => ({
      ...card,
      observedAt: 0,
      limits: normalizePlanLimitsForDedup(limits),
    })),
  })
}

/** Compares two model-provider balance readings ignoring the `fetchedAt` check timestamp. */
export function sameProviderBalanceContent(
  a: ProviderBalance | null | undefined,
  b: ProviderBalance | null | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.total === b.total &&
    a.currency === b.currency &&
    a.unlimited === b.unlimited &&
    a.scope === b.scope &&
    (a.error ?? null) === (b.error ?? null) &&
    JSON.stringify(a.parts ?? null) === JSON.stringify(b.parts ?? null)
  )
}
