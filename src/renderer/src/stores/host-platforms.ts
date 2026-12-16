import { create } from 'zustand'
import type { Platform } from '@shared/platform'

interface HostPlatformsStore {
  byId: Readonly<Record<string, Platform>>
}

/**
 * Known remote host platforms, mirrored from `useHostsStore` without importing
 * `@renderer/lib/platform` so callers remain safe to import in Node unit tests.
 */
export const useHostPlatformsStore = create<HostPlatformsStore>()(() => ({ byId: {} }))

export function hostPlatformById(
  state: HostPlatformsStore,
  hostId: string | null,
): Platform | undefined {
  return hostId === null ? undefined : state.byId[hostId]
}

export function syncHostPlatforms(next: Readonly<Record<string, Platform>>): void {
  const prev = useHostPlatformsStore.getState().byId
  const prevKeys = Object.keys(prev)
  const nextKeys = Object.keys(next)
  if (prevKeys.length === nextKeys.length && nextKeys.every((key) => prev[key] === next[key])) {
    return
  }
  useHostPlatformsStore.setState({ byId: next })
}
