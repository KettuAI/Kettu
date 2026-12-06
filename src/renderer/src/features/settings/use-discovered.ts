import { useEffect } from 'react'
import type { DiscoveredHosts } from '@shared/remote/discovery'
import { useCloudOff } from '@renderer/lib/cloud'
import { useAccountStore } from '@renderer/stores/account'
import { loadDiscovered, useHostsStore } from '@renderer/stores/hosts'

const REREAD_MS = 30_000

const SIGNED_OUT: DiscoveredHosts = { state: 'signed_out' }

/**
 * Reads the account's hosts on mount, and again when the paired hosts or the account change.
 * Signed out, or with Kettu's cloud off, there is nothing to ask.
 */
export function useDiscoveredHosts(enabled = true): DiscoveredHosts | null {
  // Re-read when paired hosts are added, removed or renamed so account computers stay in sync.
  const hostKey = useHostsStore(
    (s) =>
      s.status?.hosts?.map((h) => `${h.id}\0${h.removed ? '1' : '0'}\0${h.name}`).join('\n') ?? '',
  )
  const account = useAccountStore((s) =>
    s.status?.state === 'signed-in' ? s.status.account.id : (s.status?.state ?? ''),
  )
  const cloudOff = useCloudOff()
  const signedOut = account === 'signed-out' || cloudOff
  useEffect(() => {
    if (enabled && !signedOut) void loadDiscovered()
  }, [enabled, hostKey, account, signedOut])
  const discovered = useHostsStore((s) => s.discovered)
  return signedOut ? SIGNED_OUT : discovered
}

/**
 * Reads the account's hosts again while the list is on screen: when the window comes back, and
 * every 30 s. A host that goes offline or stops letting devices find it says nothing.
 */
export function useRereadDiscovered(): void {
  const cloudOff = useCloudOff()
  const signedOut = useAccountStore((s) => s.status?.state === 'signed-out') || cloudOff
  useEffect(() => {
    if (signedOut) return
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
  }, [signedOut])
}
