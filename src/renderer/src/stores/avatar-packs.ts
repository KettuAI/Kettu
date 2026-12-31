// Host-scoped store for installed Bot avatar packs (`avatarPacks.*` RPCs) and lazy asset data URLs.

import { create } from 'zustand'
import type { AvatarPackProblem, InstalledAvatarPack } from '@shared/avatar-packs'
import { DisplayAwareCache } from '@renderer/lib/display-aware-cache'
import { hostAt } from '@renderer/lib/host'

export const MAX_AVATAR_PACK_ASSETS = 200

interface AvatarPacksState {
  packsByHost: Record<string, InstalledAvatarPack[]>
  loadingByHost: Record<string, boolean>
  assets: Record<string, string>
  refresh: (hostId?: string | null) => Promise<InstalledAvatarPack[]>
  installFolder: (
    folderPath: string,
    hostId?: string | null,
  ) => Promise<
    { ok: true; pack: InstalledAvatarPack } | { ok: false; problems: AvatarPackProblem[] }
  >
  installMarketplace: (listingId: string, hostId?: string | null) => Promise<InstalledAvatarPack>
  remove: (packId: string, hostId?: string | null) => Promise<void>
  ensureAsset: (packId: string, assetPath: string, hostId?: string | null) => Promise<string | null>
}

export const EMPTY_AVATAR_PACKS: InstalledAvatarPack[] = []

const hostKey = (hostId?: string | null) => hostId ?? 'local'
const assetInFlight = new Map<string, Promise<string | null>>()
const packGenerations = new Map<string, number>()
const assetCache = new DisplayAwareCache(MAX_AVATAR_PACK_ASSETS)

function packPrefix(hostId: string | null | undefined, packId: string): string {
  return `${hostKey(hostId)}:${packId}:`
}

function packGenKey(hostId: string | null | undefined, packId: string): string {
  return `${hostKey(hostId)}:${packId}`
}

function invalidatePackAssets(
  hostId: string | null | undefined,
  packId: string,
  set: (fn: (s: AvatarPacksState) => Partial<AvatarPacksState>) => void,
): void {
  const genKey = packGenKey(hostId, packId)
  packGenerations.set(genKey, (packGenerations.get(genKey) ?? 0) + 1)
  const prefix = packPrefix(hostId, packId)
  for (const key of Array.from(assetInFlight.keys())) {
    if (key.startsWith(prefix)) assetInFlight.delete(key)
  }
  set((s) => {
    const assets = assetCache.deletePrefix(s.assets, prefix)
    return assets === s.assets ? {} : { assets }
  })
}

export const useAvatarPacksStore = create<AvatarPacksState>((set, get) => ({
  packsByHost: {},
  loadingByHost: {},
  assets: {},

  async refresh(hostId = null) {
    const key = hostKey(hostId)
    set((s) => ({ loadingByHost: { ...s.loadingByHost, [key]: true } }))
    try {
      const { packs } = await hostAt(hostId ?? null, 'avatarPacks.list', undefined)
      set((s) => ({
        packsByHost: { ...s.packsByHost, [key]: packs },
        loadingByHost: { ...s.loadingByHost, [key]: false },
      }))
      return packs
    } catch {
      set((s) => ({ loadingByHost: { ...s.loadingByHost, [key]: false } }))
      return get().packsByHost[key] ?? []
    }
  },

  async installFolder(folderPath, hostId = null) {
    const res = await hostAt(hostId ?? null, 'avatarPacks.installFolder', { path: folderPath })
    if (res.ok) {
      invalidatePackAssets(hostId, res.pack.id, set)
      await get().refresh(hostId)
    }
    return res
  },

  async installMarketplace(listingId, hostId = null) {
    const { pack } = await hostAt(hostId ?? null, 'avatarPacks.installMarketplace', {
      id: listingId,
    })
    invalidatePackAssets(hostId, pack.id, set)
    await get().refresh(hostId)
    return pack
  },

  async remove(packId, hostId = null) {
    await hostAt(hostId ?? null, 'avatarPacks.remove', { id: packId })
    invalidatePackAssets(hostId, packId, set)
    await get().refresh(hostId)
  },

  async ensureAsset(packId, assetPath, hostId = null) {
    const cacheKey = `${hostKey(hostId)}:${packId}:${assetPath}`
    const cached = get().assets[cacheKey]
    if (cached) {
      assetCache.touch(cacheKey)
      return cached
    }
    const pending = assetInFlight.get(cacheKey)
    if (pending) return pending
    const genKey = packGenKey(hostId, packId)
    const generation = packGenerations.get(genKey) ?? 0
    const task = hostAt(hostId ?? null, 'avatarPacks.asset', { packId, path: assetPath })
      .then((res) => {
        if ((packGenerations.get(genKey) ?? 0) !== generation) return null
        if (res?.dataUrl) {
          set((s) => ({ assets: assetCache.put(s.assets, cacheKey, res.dataUrl) }))
          return res.dataUrl
        }
        return null
      })
      .catch(() => null)
      .finally(() => {
        if (assetInFlight.get(cacheKey) === task) assetInFlight.delete(cacheKey)
      })
    assetInFlight.set(cacheKey, task)
    return task
  },
}))

/** Retains cached pack assets while a component displays them so LRU eviction skips them. */
export function retainAvatarPackAssets(keys: readonly string[]): () => void {
  return assetCache.retain(keys, (dropped) => {
    useAvatarPacksStore.setState((s) => {
      const next = { ...s.assets }
      let changed = false
      for (const key of dropped) {
        if (key in next) {
          delete next[key]
          changed = true
        }
      }
      return changed ? { assets: next } : {}
    })
  })
}

export function avatarPackHostKey(hostId?: string | null): string {
  return hostKey(hostId)
}
