// Pure view-model helpers for the unified sidebar computer switcher, its orange waiting badge,
// the single-computer/workspace scope header, and the panel's Remote access status row.

import type { Platform } from './platform'
import type { RemoteStatus } from './remote/status'

export interface ComputerActivityCount {
  waiting: number
  running: number
}

export interface ReachableHostRef {
  id: string
  away: boolean
}

/**
 * Counts waiting items on reachable computers not currently shown in the sidebar. Works for
 * single-computer filters, workspaces, online-only filters, and all-computers views alike;
 * offline computers never count.
 */
export function waitingElsewhereCount(
  waitingOf: (hostId: string | null) => number,
  hosts: readonly ReachableHostRef[],
  shownIds: readonly (string | null)[],
  homeHostAway = false,
): number {
  const shown = new Set<string | null>(shownIds)
  let total = 0
  if (!homeHostAway && !shown.has(null)) {
    total += Math.max(0, waitingOf(null))
  }
  for (const host of hosts) {
    if (host.away || shown.has(host.id)) continue
    total += Math.max(0, waitingOf(host.id))
  }
  return total
}

export type HostScopeBarModel =
  | {
      kind: 'host'
      hostId: string | null
      name: string
      platform: Platform
      away: boolean
    }
  | {
      kind: 'workspace'
      id: string
      name: string
      memberCount: number
    }
  | {
      kind: 'online'
      name: string
    }

/**
 * Resolves the sticky scope bar shown above the session list when multiple computers exist and
 * the sidebar is narrowed to one computer, a workspace, or the online-only subset. Returns null
 * with only one computer or while showing all computers.
 */
export function resolveHostScopeBar({
  isMultiHost,
  isAllSelected,
  isOnlineSelected,
  selectedWorkspace,
  workspaceMemberCount,
  selectedRemote,
  selfName,
  localPlatform,
  homeHostAway = false,
  onlineLabel,
}: {
  isMultiHost: boolean
  isAllSelected: boolean
  isOnlineSelected: boolean
  selectedWorkspace: { id: string; name: string } | null
  workspaceMemberCount: number
  selectedRemote: { id: string; name: string; platform: Platform; away: boolean } | null
  selfName: string
  localPlatform: Platform
  homeHostAway?: boolean
  onlineLabel: string
}): HostScopeBarModel | null {
  if (!isMultiHost || isAllSelected) return null
  if (selectedWorkspace) {
    return {
      kind: 'workspace',
      id: selectedWorkspace.id,
      name: selectedWorkspace.name,
      memberCount: workspaceMemberCount,
    }
  }
  if (isOnlineSelected) {
    return {
      kind: 'online',
      name: onlineLabel,
    }
  }
  if (selectedRemote) {
    return {
      kind: 'host',
      hostId: selectedRemote.id,
      name: selectedRemote.name,
      platform: selectedRemote.platform,
      away: selectedRemote.away,
    }
  }
  return {
    kind: 'host',
    hostId: null,
    name: selfName,
    platform: localPlatform,
    away: homeHostAway,
  }
}

export type RemoteAccessSummary =
  | { kind: 'unknown' }
  | { kind: 'off' }
  | { kind: 'starting' }
  | { kind: 'failed' }
  | { kind: 'on' }
  | { kind: 'device-online'; name: string }
  | { kind: 'count-online'; count: number }

/** Summarizes the Remote access row's trailing status in the computer switcher panel. */
export function resolveRemoteAccessSummary(
  status: Pick<RemoteStatus, 'state' | 'devices' | 'online'> | null,
): RemoteAccessSummary {
  if (!status) return { kind: 'unknown' }
  if (status.state === 'off') return { kind: 'off' }
  if (status.state === 'starting') return { kind: 'starting' }
  if (status.state === 'failed') return { kind: 'failed' }
  const onlineCount = status.online.length
  if (onlineCount === 1) {
    const id = status.online[0]
    const device = status.devices.find((d) => d.id === id)
    const name = device?.name.trim()
    if (name) return { kind: 'device-online', name }
    return { kind: 'count-online', count: 1 }
  }
  if (onlineCount > 1) {
    return { kind: 'count-online', count: onlineCount }
  }
  return { kind: 'on' }
}
