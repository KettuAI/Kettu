// Helpers for detecting and clearing dangling deleted-provider bindings on sessions across all
// harnesses so config changes, provider switches, and agent handoffs are never deadlocked by a
// removed custom model provider.

import { harnessOf, type AgentId } from '@shared/agents'
import type { SessionView } from '@shared/thread'
import { managedProviderKey } from '../providers/backup'
import type { AgentProviderManager } from '../providers/manager'
import type { SessionRecord } from '../storage'
import { RECOVERED_CARRY_ID } from './fork'
import type { Live } from './live'

export interface DanglingProviderHost {
  agentProviders: Pick<AgentProviderManager, 'getConfig' | 'getProvider'> | undefined
  isCurrent(live: Live): boolean
  letGo(live: Live): Promise<void>
  isCodexExplicitOfficialAllowed(agentId: AgentId): boolean
  shouldIsolateOfficial(agentId: AgentId): boolean
  clearPromptPrefix(record: SessionRecord): void
  update(live: Live, changes: Partial<SessionView>): void
  save(live: Live): void
}

/**
 * Returns `true` when `record.provider` references a custom provider that no longer exists in the
 * provider store. Returns `false` when no provider is bound or when lookup is unavailable.
 */
export async function isDanglingProvider(
  agentProviders: Pick<AgentProviderManager, 'getProvider'> | undefined,
  record: Pick<SessionRecord, 'provider'>,
): Promise<boolean> {
  const providerId = record.provider?.providerId
  const getProvider = agentProviders?.getProvider
  if (!providerId || typeof getProvider !== 'function') return false
  return (await getProvider.call(agentProviders, providerId)) === null
}

/**
 * Clears a dangling deleted-provider binding on `live`, detaching any stale connection, clearing
 * provider-scoped model defaults/cache, resetting Codex's immutable-provider thread id with
 * carried history when turns exist, and returning the session to a clean `closed` state.
 */
export async function clearDanglingProviderBinding(
  host: DanglingProviderHost,
  live: Live,
): Promise<boolean> {
  const prev = live.record.provider
  if (!prev) return false
  const hasTurns =
    live.partial || live.thread.order.some((id) => live.thread.byId[id]?.kind === 'user')
  await host.letGo(live)
  if (!host.isCurrent(live)) return false
  delete live.record.provider
  delete live.record.cache
  live.lastCacheSample = null
  const prefix = `${managedProviderKey(prev.providerId)}/`
  const matchesDeletedModel = (raw: unknown): boolean =>
    typeof raw === 'string' && (raw === prev.model || raw.startsWith(prefix))
  if (matchesDeletedModel(live.record.model)) delete live.record.model
  if (live.record.config) {
    for (const [key, val] of Object.entries(live.record.config)) {
      if (matchesDeletedModel(val)) delete live.record.config[key]
    }
  }
  const harness = harnessOf(live.record.agentId)
  const officialDisabled =
    host.agentProviders?.getConfig(live.record.agentId)?.officialDisabled === true
  const explicitOfficial =
    harness === 'codex'
      ? host.isCodexExplicitOfficialAllowed(live.record.agentId)
      : !officialDisabled && host.shouldIsolateOfficial(live.record.agentId)
  if (explicitOfficial) live.record.explicitOfficial = true
  else delete live.record.explicitOfficial
  if (harness === 'codex' && (!live.record.imported || hasTurns)) {
    live.record.acpSessionId = ''
    delete live.record.codexStuckCompactionModel
    live.codexLastCompletedModel = null
    host.clearPromptPrefix(live.record)
    if (hasTurns) {
      live.record.carry = live.record.carry
        ? { ...live.record.carry, fromTurn: 1 }
        : { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
    }
  }
  live.failure = null
  host.update(live, {
    provider: null,
    acpSessionId: live.record.acpSessionId,
    cacheDrop: null,
    status: 'closed',
    error: null,
  })
  host.save(live)
  return true
}
