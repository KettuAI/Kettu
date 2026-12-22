// Conditional availability & live signal summary for the sidebar Remote Desktop entry.
// Rule: shown when the local host OR any paired remote host has installed `sh.kettu.remote-desktop`
// (or when a viewer session is currently live/suspended). Completely hidden otherwise so single-host
// local coding and headless-daemon-only setups stay zero-noise.

import { useEffect, useMemo, useState } from 'react'
import { REMOTE_DESKTOP_PLUGIN_ID, type NativePluginRecord } from '@shared/native-plugins'
import type { RemoteDesktopHostStatus } from '@shared/remote-desktop'
import { isWeb } from '@renderer/lib/platform'
import { isHostOnline, useOtherHosts } from '@renderer/stores/hosts'
import {
  isRemoteDesktopSessionAlive,
  useRemoteDesktopSessionsStore,
  type RemoteDesktopSessionSnapshot,
} from '@renderer/stores/remote-desktop-sessions'
import { useWebHostStore } from '@renderer/stores/web-host'
import {
  prefetchRemoteDesktopHostStatus,
  pruneRemoteDesktopHostStatuses,
  useCachedRemoteDesktopStatuses,
  useRemoteDesktopHostStatus,
} from './remote-desktop-client'

export interface RemoteDesktopAvailability {
  /** True when the sidebar entry and Command Palette action should be available. */
  available: boolean
  /** True when the local desktop app has installed `sh.kettu.remote-desktop`. */
  localInstalled: boolean
  /** True when any paired remote host has installed `sh.kettu.remote-desktop`. */
  anyRemoteInstalled: boolean
  /** Count of live (attached/streaming/connecting) viewer sessions. */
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
}): RemoteDesktopAvailability {
  let anyRemoteInstalled = Boolean(input.webHostInstalled)
  let agentCount = 0
  for (const [key, status] of Object.entries(input.cachedStatuses)) {
    if (key !== 'self' && status.installed) anyRemoteInstalled = true
    if (key !== 'self' && status.agentOperator) agentCount += 1
  }

  let liveCount = 0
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

/** Tracks whether the local desktop app currently has `sh.kettu.remote-desktop` installed. */
export function useLocalRemoteDesktopPluginInstalled(): boolean {
  const [installed, setInstalled] = useState(false)

  useEffect(() => {
    if (isWeb) return
    const api = window.kettu.nativePlugins
    if (!api) return
    let live = true
    const hasInstalled = (list: NativePluginRecord[]): boolean =>
      list.some((item) => item.id === REMOTE_DESKTOP_PLUGIN_ID && item.installState === 'installed')
    const stop = api.onChanged((snapshot) => {
      if (live) setInstalled(hasInstalled(snapshot.plugins))
    })
    void api
      .list()
      .then((list) => {
        if (live) setInstalled(hasInstalled(list))
      })
      .catch(() => {})
    return () => {
      live = false
      stop()
    }
  }, [])

  return installed
}

/**
 * Discovers paired remote hosts' Remote Desktop availability once per online host and computes
 * whether the sidebar entry & Command Palette action should appear.
 */
export function useRemoteDesktopAvailability(): RemoteDesktopAvailability {
  const localInstalled = useLocalRemoteDesktopPluginInstalled()
  const otherHosts = useOtherHosts()
  const webHost = useWebHostStore((s) => (isWeb ? s.host : null))
  const webOnline = isWeb && webHost?.connection.state === 'online'
  const { status: webStatus } = useRemoteDesktopHostStatus(null, webOnline)
  const cachedStatuses = useCachedRemoteDesktopStatuses()
  const sessions = useRemoteDesktopSessionsStore((s) => s.byKey)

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
      }),
    [localInstalled, cachedStatuses, sessions, webStatus?.installed],
  )
}
