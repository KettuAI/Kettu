import { create } from 'zustand'
import type { Platform } from '@shared/platform'

interface HostPlatformsStore {
  byId: Readonly<Record<string, Platform>>
  /** Local WSL 2 distribution names by host id, mirrored from `useHostsStore`. */
  wslDistros: Readonly<Record<string, string>>
}

/**
 * Known remote host platforms and local WSL 2 distros, mirrored from `useHostsStore` without
 * importing `@renderer/lib/platform` so callers remain safe to import in Node unit tests.
 */
export const useHostPlatformsStore = create<HostPlatformsStore>()(() => ({
  byId: {},
  wslDistros: {},
}))

export function hostPlatformById(
  state: HostPlatformsStore,
  hostId: string | null,
): Platform | undefined {
  return hostId === null ? undefined : state.byId[hostId]
}

export function hostWslDistroById(
  state: HostPlatformsStore,
  hostId: string | null | undefined,
): string | null {
  return hostId ? (state.wslDistros[hostId] ?? null) : null
}

function sameRecord<T>(a: Readonly<Record<string, T>>, b: Readonly<Record<string, T>>): boolean {
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  return aKeys.length === bKeys.length && bKeys.every((key) => a[key] === b[key])
}

export function syncHostPlatforms(
  next: Readonly<Record<string, Platform>>,
  nextWslDistros?: Readonly<Record<string, string>>,
): void {
  const prev = useHostPlatformsStore.getState()
  const platformsSame = sameRecord(prev.byId, next)
  const wslSame = nextWslDistros === undefined || sameRecord(prev.wslDistros, nextWslDistros)
  if (platformsSame && wslSame) return
  useHostPlatformsStore.setState({
    ...(!platformsSame && { byId: next }),
    ...(nextWslDistros !== undefined && !wslSame && { wslDistros: nextWslDistros }),
  })
}
