import { useHostHas } from '@renderer/lib/host-features'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'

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
