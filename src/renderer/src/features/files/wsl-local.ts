// Same-machine WSL 2 detection and Windows path mapping helpers for the renderer.
// Kept free of top-level `window.kettu` reads so pure Node tests importing Bot routing or
// file-open helpers never fail on missing DOM globals.

import { mapWslPathToWindows } from '@shared/wsl-path'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { hostWslDistroById, useHostPlatformsStore } from '@renderer/stores/host-platforms'

function isWebClient(): boolean {
  return typeof window !== 'undefined' && window.kettu?.client === 'web'
}

function isWindowsDesktop(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.kettu?.client !== 'web' &&
    window.kettu?.platform === 'win32'
  )
}

/** Non-reactive lookup: local WSL 2 distribution name for `hostId` on Windows desktop, else null. */
export function localWslDistroForHost(hostId: string | null | undefined): string | null {
  if (!hostId || !isWindowsDesktop()) return null
  return hostWslDistroById(useHostPlatformsStore.getState(), hostId)
}

/** Non-reactive lookup: local WSL 2 distribution name for a `kettu-host:` qualified path on Windows. */
export function localWslDistroForPath(qualifiedPath: string | null | undefined): string | null {
  if (!qualifiedPath) return null
  return localWslDistroForHost(hostOfPath(qualifiedPath))
}

/** Reactive hook: local WSL 2 distribution name for `hostId` on Windows desktop, else null. */
export function useLocalWslDistroForHost(hostId: string | null | undefined): string | null {
  const winDesktop = isWindowsDesktop()
  return useHostPlatformsStore((s) => (hostId && winDesktop ? hostWslDistroById(s, hostId) : null))
}

/** Reactive hook: local WSL 2 distribution name for a `kettu-host:` qualified path on Windows. */
export function useLocalWslDistroForPath(qualifiedPath: string | null | undefined): string | null {
  const hostId = qualifiedPath ? hostOfPath(qualifiedPath) : null
  return useLocalWslDistroForHost(hostId)
}

/**
 * Maps a local or same-machine WSL 2 path to a native local desktop path, else null.
 * Pass `qualifiedContext` (such as a `kettu-host:` project path) when `rawPath` is already stripped.
 */
export function toLocalDesktopPath(
  rawPath: string,
  qualifiedContext?: string | null,
): string | null {
  if (isWebClient()) return null
  const hostId = hostOfPath(rawPath) ?? (qualifiedContext ? hostOfPath(qualifiedContext) : null)
  const bare = hostPath(rawPath)
  if (hostId === null) return bare
  const distro = localWslDistroForHost(hostId)
  return distro ? mapWslPathToWindows(bare, distro) : null
}

/** Whether `qualifiedPath` can be opened or revealed locally (this computer or local WSL 2 on Windows). */
export function isLocallyOpenablePath(qualifiedPath: string | null | undefined): boolean {
  if (!qualifiedPath || isWebClient()) return false
  const hostId = hostOfPath(qualifiedPath)
  return hostId === null || localWslDistroForHost(hostId) !== null
}

/** Reactive hook: whether `qualifiedPath` can be opened or revealed locally on this desktop. */
export function useIsLocallyOpenablePath(qualifiedPath: string | null | undefined): boolean {
  const distro = useLocalWslDistroForPath(qualifiedPath)
  if (!qualifiedPath || isWebClient()) return false
  return hostOfPath(qualifiedPath) === null || distro !== null
}
