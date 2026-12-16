// Pure multi-host target resolution, status aggregation, and batch install outcome helpers
// for the Marketplace's unified global host scope.

import type { Platform } from './platform'
import type { HostConnection } from './remote/hosts'

export interface MarketplaceRemoteHostInput {
  id: string
  name: string
  platform: Platform
  connection: HostConnection
  lastOnlineAt: number | null
}

export interface MarketplaceTargetHost {
  /** Remote host id, or null for this computer. */
  id: string | null
  name: string
  platform: Platform
  remote: boolean
  online: boolean
  connecting: boolean
  away: boolean
  lastOnlineAt: number | null
}

export type MultiHostInstallState = 'none' | 'partial' | 'all'

export interface MultiHostInstallSummary {
  state: MultiHostInstallState
  /** Number of visible hosts that are currently online. */
  onlineCount: number
  /** Number of visible online hosts that already have the item installed. */
  installedOnlineCount: number
  /** Visible online hosts that do not have the item installed yet, in display order. */
  remainingOnlineHostIds: (string | null)[]
  /** All visible hosts (online or offline) where the item is installed. */
  installedHostIds: (string | null)[]
  /** True when more than one online host still needs the item. */
  canInstallAllOnline: boolean
}

export interface BatchInstallHostResult {
  hostId: string | null
  hostName: string
  ok: boolean
  error?: string
}

export interface BatchInstallSummary {
  succeeded: BatchInstallHostResult[]
  failed: BatchInstallHostResult[]
  allSucceeded: boolean
  allFailed: boolean
}

export interface HostAttentionCounts {
  needsAttention: number
  updatesCount: number
}

/**
 * Whether Marketplace is in multi-host mode: not explicitly deep-linked to one host, and the
 * global host switcher currently covers more than one computer.
 */
export function isMultiHostMarketplace(
  pinnedHostId: string | null | undefined,
  visibleHostIds: readonly (string | null)[],
): boolean {
  return pinnedHostId === undefined && visibleHostIds.length > 1
}

/**
 * Resolves the visible target hosts in display order: this computer (`null`) first whenever
 * included, followed by each visible paired host with its live connection state.
 */
export function resolveMarketplaceTargetHosts(input: {
  visibleHostIds: readonly (string | null)[]
  localHost: { name: string; platform: Platform }
  otherHosts: readonly MarketplaceRemoteHostInput[]
}): MarketplaceTargetHost[] {
  const byId = new Map(input.otherHosts.map((host) => [host.id, host]))
  const seen = new Set<string | null>()
  const result: MarketplaceTargetHost[] = []

  // Place this computer first if present in visibleHostIds.
  if (input.visibleHostIds.includes(null)) {
    seen.add(null)
    result.push({
      id: null,
      name: input.localHost.name,
      platform: input.localHost.platform,
      remote: false,
      online: true,
      connecting: false,
      away: false,
      lastOnlineAt: null,
    })
  }

  for (const hostId of input.visibleHostIds) {
    if (hostId === null || seen.has(hostId)) continue
    const remote = byId.get(hostId)
    if (!remote) continue
    seen.add(hostId)
    const online = remote.connection.state === 'online'
    const connecting = remote.connection.state === 'connecting'
    result.push({
      id: remote.id,
      name: remote.name,
      platform: remote.platform,
      remote: true,
      online,
      connecting,
      away: !online && !connecting,
      lastOnlineAt: remote.lastOnlineAt,
    })
  }

  return result
}

/**
 * Aggregates installed state across visible hosts for Discover cards and item detail headers.
 * Only online hosts count toward `onlineCount`, `installedOnlineCount`, and `remainingOnlineHostIds`;
 * offline hosts are still tracked in `installedHostIds` for inspection.
 */
export function aggregateMarketplaceHostStatus(
  hosts: readonly MarketplaceTargetHost[],
  isInstalledOnHost: (hostId: string | null) => boolean,
  isInstallableOnHost?: (hostId: string | null) => boolean,
): MultiHostInstallSummary {
  let onlineCount = 0
  let installedOnlineCount = 0
  const remainingOnlineHostIds: (string | null)[] = []
  const installedHostIds: (string | null)[] = []

  for (const host of hosts) {
    const installed = isInstalledOnHost(host.id)
    if (installed) installedHostIds.push(host.id)
    if (!host.online) continue
    onlineCount += 1
    if (installed) {
      installedOnlineCount += 1
    } else if (!isInstallableOnHost || isInstallableOnHost(host.id)) {
      remainingOnlineHostIds.push(host.id)
    }
  }

  const state: MultiHostInstallState =
    onlineCount > 0 && installedOnlineCount === onlineCount
      ? 'all'
      : installedOnlineCount > 0
        ? 'partial'
        : 'none'

  return {
    state,
    onlineCount,
    installedOnlineCount,
    remainingOnlineHostIds,
    installedHostIds,
    canInstallAllOnline: remainingOnlineHostIds.length > 1,
  }
}

/** Classifies parallel multi-host batch install outcomes for consolidated toast reporting. */
export function summarizeBatchInstallResults(
  results: readonly BatchInstallHostResult[],
): BatchInstallSummary {
  const succeeded: BatchInstallHostResult[] = []
  const failed: BatchInstallHostResult[] = []
  for (const result of results) {
    if (result.ok) succeeded.push(result)
    else failed.push(result)
  }
  return {
    succeeded,
    failed,
    allSucceeded: results.length > 0 && failed.length === 0,
    allFailed: results.length > 0 && succeeded.length === 0,
  }
}

/** Sums Installed badge counts (attention + routine updates) across visible hosts. */
export function aggregateMultiHostAttention(
  summaries: readonly HostAttentionCounts[],
): HostAttentionCounts {
  let needsAttention = 0
  let updatesCount = 0
  for (const summary of summaries) {
    needsAttention += summary.needsAttention
    updatesCount += summary.updatesCount
  }
  return { needsAttention, updatesCount }
}
