import type { Platform } from '@shared/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { useOtherHost } from '@renderer/stores/hosts'
import { useWebHostStore } from '@renderer/stores/web-host'
import { hostPlatform, isWeb } from './platform'

/**
 * Resolves the operating system of the host a scoped section targets: the selected remote host in
 * multi-host desktop settings, the connected host in the web client, or this computer otherwise.
 */
export function resolveHostPlatform(options: {
  hostId: string | null
  otherPlatform: Platform | null | undefined
  webPlatform: Platform | null | undefined
  isWeb: boolean
  localHostPlatform: Platform
}): Platform {
  if (options.hostId !== null) return options.otherPlatform ?? 'linux'
  if (options.isWeb) return options.webPlatform ?? options.localHostPlatform
  return options.localHostPlatform
}

/**
 * The operating system of the host the section shows: this computer in the desktop app, the
 * connected host in the web client, or another host chosen in Settings.
 */
export function useHostPlatform(): Platform {
  const { hostId } = useHostScope()
  const webPlatform = useWebHostStore((s) => s.host?.platform ?? null)
  const otherPlatform = useOtherHost(hostId)?.platform ?? null
  return resolveHostPlatform({
    hostId,
    otherPlatform,
    webPlatform,
    isWeb,
    localHostPlatform: hostId === null ? hostPlatform() : 'linux',
  })
}
