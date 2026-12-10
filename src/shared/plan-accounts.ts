// Pure subscription-account merge helpers and associated-profile summaries for Plan limits.

import type { AgentStatus } from './agent-host'
import type { AgentId } from './thread'

/** A configured agent profile on a host (null being this computer) associated with a plan card. */
export interface PlanAccountPlace {
  hostId: string | null
  agentId: AgentId
  agentName: string
}

/** Fields inspected when grouping configured agents by subscription account. */
export type PlanAccountAgent = Pick<
  AgentStatus,
  'id' | 'name' | 'harnessId' | 'account' | 'disabled' | 'registered' | 'providers'
>

/** One host's configured agents, null being this computer. */
export interface PlanAccountHostList {
  hostId: string | null
  agents: readonly PlanAccountAgent[]
}

/** One deduplicated entry shown on a merged plan-limit card's associated-profiles sub-row. */
export interface AssociatedProfileEntry {
  /** Trimmed display name of the agent profile, falling back to `agentId` when blank. */
  name: string
  /** Host display label when the card spans multiple hosts; null when all profiles share one host. */
  hostName: string | null
}

/** Associated-profile summary for a plan-limit card shared by 2 or more agent profiles. */
export interface AssociatedProfilesSummary {
  /** Distinct `(hostId, agentId)` profile count sharing this account card (always >= 2). */
  count: number
  /** True when the associated profiles span 2 or more distinct hosts. */
  crossHost: boolean
  /** Deduplicated, deterministically sorted entries ready for display. */
  entries: AssociatedProfileEntry[]
}

const PROFILE_COLLATOR = new Intl.Collator('en', { sensitivity: 'base', numeric: true })

function compareText(a: string, b: string): number {
  return PROFILE_COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0)
}

function hostSlotKey(hostId: string | null): string {
  return hostId === null ? '\0local' : `remote:${hostId}`
}

function hasOpenCodeProviderCard(agent: Pick<AgentStatus, 'harnessId' | 'providers'>): boolean {
  if (agent.harnessId !== 'opencode') return false
  return (agent.providers ?? []).some(
    (provider) => (provider.usage?.limits.length ?? 0) > 0 || provider.usage?.state === 'error',
  )
}

/**
 * What tells one subscription account on any computer: the harness, lowercased email, trimmed
 * plan label and trimmed tier. Null when the agent signs in some other way or reports no email,
 * so its account cannot be merged.
 */
export function planAccountKey(agent: Pick<AgentStatus, 'harnessId' | 'account'>): string | null {
  const account = agent.account
  if (account?.kind !== 'account') return null
  const email = account.email?.trim().toLowerCase()
  if (!email) return null
  return [agent.harnessId, email, account.label.trim(), account.tier?.trim() ?? ''].join('\n')
}

/**
 * Collects every active (registered, enabled, non-OpenCode-provider) agent profile per
 * subscription account key across `hosts`, preserving host and agent order while deduplicating
 * identical `(hostId, agentId)` instances.
 */
export function collectAccountPlaces(
  hosts: readonly PlanAccountHostList[],
): Map<string, PlanAccountPlace[]> {
  const byKey = new Map<string, PlanAccountPlace[]>()
  const seen = new Map<string, Set<string>>()
  for (const { hostId, agents } of hosts) {
    for (const agent of agents) {
      if (agent.disabled || agent.registered === false) continue
      if (hasOpenCodeProviderCard(agent)) continue
      const key = planAccountKey(agent)
      if (key === null) continue
      let list = byKey.get(key)
      let seenSet = seen.get(key)
      if (!list || !seenSet) {
        list = []
        seenSet = new Set()
        byKey.set(key, list)
        seen.set(key, seenSet)
      }
      const instanceKey = `${hostSlotKey(hostId)}\0${agent.id}`
      if (seenSet.has(instanceKey)) continue
      seenSet.add(instanceKey)
      list.push({ hostId, agentId: agent.id, agentName: agent.name })
    }
  }
  return byKey
}

/**
 * Picks the card heading for an account: its email when the account's associated profiles go by
 * more than one distinct display name, otherwise `defaultName`.
 */
export function mergedAccountTitle(
  defaultName: string,
  email: string | null,
  places: readonly PlanAccountPlace[],
): string {
  const trimmedEmail = email?.trim()
  if (!trimmedEmail) return defaultName
  const names = new Set(places.map((place) => place.agentName.trim().toLowerCase()).filter(Boolean))
  return names.size > 1 ? trimmedEmail : defaultName
}

/**
 * Builds the associated-profiles summary for a plan-limit card. Returns null when fewer than 2
 * distinct `(hostId, agentId)` profiles share the card so single-profile cards stay uncluttered.
 * When 2 or more profiles share the card, entries are deduplicated and sorted deterministically,
 * with concise host labels included only when the profiles span multiple hosts.
 */
export function associatedProfilesSummary(
  places: readonly PlanAccountPlace[],
  resolveHostName?: (hostId: string | null) => string,
): AssociatedProfilesSummary | null {
  const uniquePlaces: PlanAccountPlace[] = []
  const seenInstances = new Set<string>()
  for (const place of places) {
    const instanceKey = `${hostSlotKey(place.hostId)}\0${place.agentId}`
    if (seenInstances.has(instanceKey)) continue
    seenInstances.add(instanceKey)
    uniquePlaces.push(place)
  }
  if (uniquePlaces.length < 2) return null

  const distinctHosts = new Set(uniquePlaces.map((place) => hostSlotKey(place.hostId)))
  const crossHost = distinctHosts.size > 1

  const entries: AssociatedProfileEntry[] = []
  const seenEntries = new Set<string>()
  for (const place of uniquePlaces) {
    const name = place.agentName.trim() || place.agentId
    const hostName = crossHost ? resolveHostName?.(place.hostId).trim() || null : null
    const dedupKey = `${name.toLowerCase()}\0${hostName?.toLowerCase() ?? ''}`
    if (seenEntries.has(dedupKey)) continue
    seenEntries.add(dedupKey)
    entries.push({ name, hostName })
  }

  entries.sort(
    (a, b) => compareText(a.name, b.name) || compareText(a.hostName ?? '', b.hostName ?? ''),
  )

  return {
    count: uniquePlaces.length,
    crossHost,
    entries,
  }
}
