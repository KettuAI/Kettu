import { useEffect } from 'react'
import type { DiscoveredHosts } from '@shared/remote/discovery'
import { useCloudOff } from '@renderer/lib/cloud'
import { useAccountStore } from '@renderer/stores/account'
import { loadDiscovered, useHostsStore } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'

const REREAD_MS = 30_000

const SIGNED_OUT: DiscoveredHosts = { state: 'signed_out' }

function enabledOwnRelayDiscoveryKey(remote: {
  ownRelays?: readonly { id: string; url: string; pin: string | null; enabled: boolean }[]
  ownRelayEnabled: boolean
  ownRelay: { url: string; pin: string | null } | null
}): string {
  if (remote.ownRelays && remote.ownRelays.length > 0) {
    return remote.ownRelays
      .filter((entry) => entry.enabled)
      .map((entry) => `${entry.id}\0${entry.url}\0${entry.pin ?? ''}`)
      .sort()
      .join('\n')
  }
  return remote.ownRelayEnabled && remote.ownRelay
    ? `${remote.ownRelay.url}\0${remote.ownRelay.pin ?? ''}`
    : ''
}

/**
 * Fetches discoverable computers on mount and whenever paired hosts, account state, or enabled
 * self-hosted relays change. Self-hosted relay discovery works even when signed out or in Local mode.
 */
export function useDiscoveredHosts(enabled = true): DiscoveredHosts | null {
  // Re-read when paired hosts are added, removed, renamed, or flip online/offline so account
  // computers and topology stay in sync.
  const hostKey = useHostsStore(
    (s) =>
      s.status?.hosts
        ?.map(
          (h) =>
            `${h.id}\0${h.removed ? '1' : '0'}\0${h.name}\0${h.connection.state === 'online' ? '1' : '0'}`,
        )
        .join('\n') ?? '',
  )
  const account = useAccountStore((s) =>
    s.status?.state === 'signed-in' ? s.status.account.id : (s.status?.state ?? ''),
  )
  const cloudOff = useCloudOff()
  const ownRelayKey = useSettingsStore((s) => enabledOwnRelayDiscoveryKey(s.settings.remote))
  const noSource = (account === 'signed-out' || cloudOff) && ownRelayKey === ''
  useEffect(() => {
    if (enabled && !noSource) void loadDiscovered()
  }, [enabled, hostKey, account, ownRelayKey, noSource])
  const discovered = useHostsStore((s) => s.discovered)
  return noSource ? SIGNED_OUT : discovered
}

/**
 * Reads the account's or own relay's hosts again while the list is on screen: when the window
 * comes back, and every 30 s.
 */
export function useRereadDiscovered(): void {
  const cloudOff = useCloudOff()
  const ownRelayActive = useSettingsStore(
    (s) => enabledOwnRelayDiscoveryKey(s.settings.remote) !== '',
  )
  const noSource =
    (useAccountStore((s) => s.status?.state === 'signed-out') || cloudOff) && !ownRelayActive
  useEffect(() => {
    if (noSource) return
    let timer: ReturnType<typeof setInterval> | undefined
    const stop = (): void => {
      clearInterval(timer)
      timer = undefined
    }
    const follow = (): void => {
      if (document.visibilityState !== 'visible') return stop()
      if (timer === undefined) timer = setInterval(() => void loadDiscovered(), REREAD_MS)
    }
    const back = (): void => {
      if (document.visibilityState === 'visible') void loadDiscovered()
      follow()
    }
    follow()
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', back)
    return () => {
      stop()
      window.removeEventListener('focus', back)
      document.removeEventListener('visibilitychange', back)
    }
  }, [noSource])
}
