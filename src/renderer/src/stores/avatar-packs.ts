// Host-scoped store for installed Bot avatar packs (`avatarPacks.*` RPCs) and lazy asset data URLs.

import { create } from 'zustand'
import type {
  AvatarPackProblem,
  InstalledAvatarPack,
  MarketAvatarPackAsset,
} from '@shared/avatar-packs'
import { BoundedMap } from '@renderer/lib/bounded-map'
import { hostAt } from '@renderer/lib/host'

export const MAX_AVATAR_PACK_ASSETS = 200
export const MAX_AVATAR_PACK_PREVIEW_ASSETS = 200

interface AvatarPacksState {
  packsByHost: Record<string, InstalledAvatarPack[]>
  loadingByHost: Record<string, boolean>
  assets: Record<string, string>
  previewAssets: Record<string, string>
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
  ensurePreviewAsset: (
    asset: MarketAvatarPackAsset,
    hostId?: string | null,
  ) => Promise<string | null>
}

export const EMPTY_AVATAR_PACKS: InstalledAvatarPack[] = []

/**
 * Bounded LRU cache backed by `BoundedMap` that keeps currently displayed (retained) entries alive
 * so mounted avatar tiles never flicker or enter a refetch loop when browsing many other packs.
 */
class DisplayAwareAssetCache {
  private readonly lru: BoundedMap<string, string>
  private readonly pins = new Map<string, number>()
  private readonly pinnedOverflow = new Map<string, string>()

  constructor(private readonly limit: number) {
    this.lru = new BoundedMap<string, string>(limit)
  }

  touch(key: string): void {
    this.lru.get(key)
  }

  put(current: Record<string, string>, key: string, value: string): Record<string, string> {
    // Reconcile if state was cleared externally (e.g. between tests).
    if (Object.keys(current).length === 0 && (this.lru.size > 0 || this.pinnedOverflow.size > 0)) {
      this.lru.clear()
      this.pinnedOverflow.clear()
    }
    this.pinnedOverflow.delete(key)
    let evictedKey: string | undefined
    if (!this.lru.has(key) && this.lru.size >= this.limit) {
      for (const candidate of this.lru.keys()) {
        if (!this.pins.has(candidate)) {
          evictedKey = candidate
          break
        }
      }
      if (evictedKey !== undefined) {
        this.lru.delete(evictedKey)
      } else {
        // Every entry in LRU is currently displayed; park the oldest pinned one until unmounted.
        const oldest = this.lru.keys().next().value
        if (oldest !== undefined) {
          const held = this.lru.get(oldest)
          this.lru.delete(oldest)
          if (held !== undefined) this.pinnedOverflow.set(oldest, held)
        }
      }
    }
    this.lru.set(key, value)
    if (evictedKey === undefined) return { ...current, [key]: value }
    const next = { ...current }
    delete next[evictedKey]
    next[key] = value
    return next
  }

  deletePrefix(current: Record<string, string>, prefix: string): Record<string, string> {
    let changed = false
    for (const key of Array.from(this.lru.keys())) {
      if (key.startsWith(prefix)) {
        this.lru.delete(key)
        changed = true
      }
    }
    for (const key of Array.from(this.pinnedOverflow.keys())) {
      if (key.startsWith(prefix)) {
        this.pinnedOverflow.delete(key)
        changed = true
      }
    }
    for (const key of Object.keys(current)) {
      if (key.startsWith(prefix)) {
        changed = true
        break
      }
    }
    if (!changed) return current
    const next: Record<string, string> = {}
    for (const [key, value] of Object.entries(current)) {
      if (!key.startsWith(prefix)) next[key] = value
    }
    return next
  }

  retain(keys: readonly string[], onEvict: (evicted: readonly string[]) => void): () => void {
    const unique = Array.from(new Set(keys.filter(Boolean)))
    for (const key of unique) {
      this.pins.set(key, (this.pins.get(key) ?? 0) + 1)
      this.lru.get(key)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const dropped: string[] = []
      for (const key of unique) {
        const remaining = (this.pins.get(key) ?? 0) - 1
        if (remaining > 0) {
          this.pins.set(key, remaining)
        } else {
          this.pins.delete(key)
          if (this.pinnedOverflow.delete(key) && !this.lru.has(key)) {
            dropped.push(key)
          }
        }
      }
      if (dropped.length > 0) onEvict(dropped)
    }
  }
}

const hostKey = (hostId?: string | null) => hostId ?? 'local'
const assetInFlight = new Map<string, Promise<string | null>>()
const previewAssetInFlight = new Map<string, Promise<string | null>>()
const packGenerations = new Map<string, number>()
const assetCache = new DisplayAwareAssetCache(MAX_AVATAR_PACK_ASSETS)
const previewAssetCache = new DisplayAwareAssetCache(MAX_AVATAR_PACK_PREVIEW_ASSETS)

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
  previewAssets: {},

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

  async ensurePreviewAsset(asset, hostId = null) {
    const cacheKey = `${hostKey(hostId)}:${asset.sha256.toLowerCase()}`
    const cached = get().previewAssets[cacheKey]
    if (cached) {
      previewAssetCache.touch(cacheKey)
      return cached
    }
    const pending = previewAssetInFlight.get(cacheKey)
    if (pending) return pending
    const task = hostAt(hostId ?? null, 'avatarPacks.previewAsset', { asset })
      .then((res) => {
        if (res?.dataUrl) {
          set((s) => ({
            previewAssets: previewAssetCache.put(s.previewAssets, cacheKey, res.dataUrl),
          }))
          return res.dataUrl
        }
        return null
      })
      .catch(() => null)
      .finally(() => {
        if (previewAssetInFlight.get(cacheKey) === task) previewAssetInFlight.delete(cacheKey)
      })
    previewAssetInFlight.set(cacheKey, task)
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

/** Retains cached marketplace preview assets while a component displays them. */
export function retainAvatarPackPreviewAssets(keys: readonly string[]): () => void {
  return previewAssetCache.retain(keys, (dropped) => {
    useAvatarPacksStore.setState((s) => {
      const next = { ...s.previewAssets }
      let changed = false
      for (const key of dropped) {
        if (key in next) {
          delete next[key]
          changed = true
        }
      }
      return changed ? { previewAssets: next } : {}
    })
  })
}

export function avatarPackHostKey(hostId?: string | null): string {
  return hostKey(hostId)
}
