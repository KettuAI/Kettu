import { useEffect } from 'react'
import type { DiscoveredHosts } from '@shared/remote/discovery'
import { useCloudOff } from '@renderer/lib/cloud'
import { useAccountStore } from '@renderer/stores/account'
import { loadDiscovered, useHostsStore } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'

const REREAD_MS = 30_000

const SIGNED_OUT: DiscoveredHosts = { state: 'signed_out' }

/**
 * 挂载或在已配对电脑、账号状态、自建中继配置变化时拉取可发现电脑列表。
 * 开启自建中继时，即使未登录官方账号或处于本地模式也能直接发现同中继在线电脑。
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
  const ownRelayKey = useSettingsStore((s) =>
    s.settings.remote.ownRelayEnabled && s.settings.remote.ownRelay
      ? `${s.settings.remote.ownRelay.url}\0${s.settings.remote.ownRelay.pin ?? ''}`
      : '',
  )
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
    (s) => s.settings.remote.ownRelayEnabled && s.settings.remote.ownRelay !== null,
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
