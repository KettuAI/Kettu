// Conditional availability & live signal summary for the sidebar Remote Desktop entry.
// Rule: shown when the local host OR any paired remote host has a native plugin that shares its screen
// (or when a viewer session is currently live/suspended). Completely hidden otherwise so single-host
// local coding and headless-daemon-only setups stay zero-noise.

import { useEffect, useMemo } from 'react'
import type { RemoteDesktopHostStatus } from '@shared/remote-desktop'
import { isWeb } from '@renderer/lib/platform'
import { isHostOnline, useOtherHosts } from '@renderer/stores/hosts'
import {
  isRemoteDesktopSessionAlive,
  useRemoteDesktopSessionsStore,
  type RemoteDesktopSessionSnapshot,
} from '@renderer/stores/remote-desktop-sessions'
import { useScreenWindowCount } from '@renderer/stores/screen-window-list'
import { useWebHostStore } from '@renderer/stores/web-host'
import {
  prefetchRemoteDesktopHostStatus,
  pruneRemoteDesktopHostStatuses,
  useCachedRemoteDesktopStatuses,
  useRemoteDesktopHostStatus,
} from './remote-desktop-client'
import { useScreenPlugin } from './screen-plugin'

export interface RemoteDesktopAvailability {
  /** True when the sidebar entry and Command Palette action should be available. */
  available: boolean
  /** True when the local desktop app has a native plugin that shares its screen installed. */
  localInstalled: boolean
  /** True when any paired remote host shares its screen. */
  anyRemoteInstalled: boolean
  /** Count of live (attached/streaming/connecting) viewer sessions, in windows of their own too. */
  liveCount: number
  /** Count of background keep-alive suspended viewer sessions. */
  pausedCount: number
  /** Count of remote hosts currently showing an active Agent operator. */
  agentCount: number
}

/** Pure availability calculation shared by hooks and unit tests. */
export function computeRemoteDesktopAvailability(input: {
  localInstalled: boolean
  cachedStatuses: Readonly<Record<string, RemoteDesktopHostStatus>>
  sessions: Readonly<Record<string, RemoteDesktopSessionSnapshot>>
  webHostInstalled?: boolean
  /** How many windows of their own show a screen. */
  ownWindows?: number
}): RemoteDesktopAvailability {
  let anyRemoteInstalled = Boolean(input.webHostInstalled)
  let agentCount = 0
  for (const [key, status] of Object.entries(input.cachedStatuses)) {
    if (key !== 'self' && status.installed) anyRemoteInstalled = true
    if (key !== 'self' && status.agentOperator) agentCount += 1
  }

  let liveCount = input.ownWindows ?? 0
  let pausedCount = 0
  const agentKeys = new Set<string>()
  for (const [key, status] of Object.entries(input.cachedStatuses)) {
    if (key !== 'self' && status.agentOperator) agentKeys.add(key)
  }
  for (const session of Object.values(input.sessions)) {
    if (session.phase === 'paused') pausedCount += 1
    else if (isRemoteDesktopSessionAlive(session.phase)) liveCount += 1
    if (session.agentOperator && isRemoteDesktopSessionAlive(session.phase)) {
      agentKeys.add(session.key)
    }
  }
  agentCount = agentKeys.size

  const available = input.localInstalled || anyRemoteInstalled || liveCount > 0 || pausedCount > 0

  return {
    available,
    localInstalled: input.localInstalled,
    anyRemoteInstalled,
    liveCount,
    pausedCount,
    agentCount,
  }
}

/**
 * Discovers paired remote hosts' Remote Desktop availability once per online host and computes
 * whether the sidebar entry & Command Palette action should appear.
 */
export function useRemoteDesktopAvailability(): RemoteDesktopAvailability {
  const localInstalled = useScreenPlugin().plugin?.installState === 'installed'
  const otherHosts = useOtherHosts()
  const webHost = useWebHostStore((s) => (isWeb ? s.host : null))
  const webOnline = isWeb && webHost?.connection.state === 'online'
  const { status: webStatus } = useRemoteDesktopHostStatus(null, webOnline)
  const cachedStatuses = useCachedRemoteDesktopStatuses()
  const sessions = useRemoteDesktopSessionsStore((s) => s.byKey)
  const ownWindows = useScreenWindowCount()

  useEffect(() => {
    if (!isWeb) pruneRemoteDesktopHostStatuses(otherHosts)
  }, [otherHosts])

  // Prefetch Remote Desktop status each time a paired host comes online (deduplicated & cached),
  // so one that failed while the host was still connecting is read again.
  const onlineHostKey = otherHosts
    .filter((host) => isHostOnline(host.connection))
    .map((host) => host.id)
    .sort()
    .join(',')

  useEffect(() => {
    if (isWeb || !onlineHostKey) return
    for (const hostId of onlineHostKey.split(',')) {
      if (hostId) prefetchRemoteDesktopHostStatus(hostId)
    }
  }, [onlineHostKey])

  return useMemo(
    () =>
      computeRemoteDesktopAvailability({
        localInstalled,
        cachedStatuses,
        sessions,
        webHostInstalled: isWeb ? Boolean(webStatus?.installed) : false,
        ownWindows,
      }),
    [localInstalled, cachedStatuses, sessions, webStatus?.installed, ownWindows],
  )
}
