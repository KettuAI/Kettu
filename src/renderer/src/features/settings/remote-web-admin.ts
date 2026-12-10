import { useHostHas } from '@renderer/lib/host-features'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'

/**
 * Copies text to the clipboard, falling back to a temporary textarea when `navigator.clipboard`
 * is unavailable (for example over cleartext LAN HTTP on a headless NAS).
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to legacy selection copy in insecure or restricted browser contexts.
  }
  if (typeof document === 'undefined' || !document.body) return false
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  area.style.pointerEvents = 'none'
  document.body.appendChild(area)
  area.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    document.body.removeChild(area)
  }
}

/**
 * Whether this web client is connected to a headless daemon that explicitly authorized
 * `webRemoteAdmin`, unlocking relay configuration, discoverability, and device pairing.
 */
export function useWebRemoteAdmin(): boolean {
  const { hostId, useSettingsStore } = useHostScope()
  const isDaemon = useHostHas('remoteSwitch') === false
  const enabled = useSettingsStore((s) => s.settings.remote.webRemoteAdmin)
  return isWeb && hostId === null && isDaemon && enabled
}
