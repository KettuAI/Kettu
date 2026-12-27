// Shared local host status polling and settings update helpers for Settings › Remote access and
// the Remote Desktop hub's This Computer popover.

import { useEffect, useState } from 'react'
import type {
  RemoteDesktopHostStatus,
  RemoteDesktopPermissionKind,
  RemoteDesktopSettings,
} from '@shared/remote-desktop'
import { isMac } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'

/** How often macOS is asked again while the user is in System Settings. */
const PERMISSION_POLL_MS = 1_500

/**
 * Tracks this computer's own Remote Desktop status while `active` is true, polling macOS system
 * permissions while Remote Desktop is on and still waiting for Screen Recording or Accessibility.
 */
export function useOwnRemoteDesktopStatus(
  active: boolean,
): [RemoteDesktopHostStatus | null, (status: RemoteDesktopHostStatus | null) => void] {
  const on = useSettingsStore((s) => s.settings.remoteDesktop.enabled)
  const [status, setStatus] = useState<RemoteDesktopHostStatus | null>(null)
  const waiting = on && isMac && status !== null && status.installed && !status.permissionsReady

  useEffect(() => {
    if (!active) return
    let live = true
    const read = (): void => {
      window.kettu.remoteDesktop.request('remoteDesktop.probePermissions', {}).then(
        (next) => {
          if (live) setStatus(next)
        },
        () => {
          // Its program may be starting; the next state comes as an event.
        },
      )
    }
    read()
    const timer = waiting ? setInterval(read, PERMISSION_POLL_MS) : null
    const off = window.kettu.remoteDesktop.onEvent((event) => {
      if (event.type === 'remoteDesktop.status' && live) setStatus(event.status)
    })
    return () => {
      live = false
      if (timer) clearInterval(timer)
      off()
    }
  }, [active, on, waiting])

  return [status, setStatus]
}

/** Updates one or more `remoteDesktop` settings keys on this computer. */
export function saveOwnRemoteDesktopSettings(patch: Partial<RemoteDesktopSettings>): Promise<void> {
  return window.kettu.settings.update({ remoteDesktop: patch }).then(() => undefined)
}

/** Requests a macOS permission for this computer's Remote Desktop host. */
export function requestOwnRemoteDesktopPermission(
  kind: RemoteDesktopPermissionKind,
): Promise<RemoteDesktopHostStatus> {
  return window.kettu.remoteDesktop.request('remoteDesktop.requestPermission', { permission: kind })
}
