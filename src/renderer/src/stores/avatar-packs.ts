// Host-scoped store for installed Bot avatar packs (`avatarPacks.*` RPCs) and lazy asset data URLs.

import { create } from 'zustand'
import type {
  AvatarPackProblem,
  InstalledAvatarPack,
  MarketAvatarPackAsset,
} from '@shared/avatar-packs'
import { hostAt } from '@renderer/lib/host'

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

const hostKey = (hostId?: string | null) => hostId ?? 'local'
const assetInFlight = new Map<string, Promise<string | null>>()
const previewAssetInFlight = new Map<string, Promise<string | null>>()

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
      await get().refresh(hostId)
    }
    return res
  },

  async installMarketplace(listingId, hostId = null) {
    const { pack } = await hostAt(hostId ?? null, 'avatarPacks.installMarketplace', {
      id: listingId,
    })
    await get().refresh(hostId)
    return pack
  },

  async remove(packId, hostId = null) {
    await hostAt(hostId ?? null, 'avatarPacks.remove', { id: packId })
    await get().refresh(hostId)
  },

  async ensureAsset(packId, assetPath, hostId = null) {
    const cacheKey = `${hostKey(hostId)}:${packId}:${assetPath}`
    const cached = get().assets[cacheKey]
    if (cached) return cached
    const pending = assetInFlight.get(cacheKey)
    if (pending) return pending
    const task = hostAt(hostId ?? null, 'avatarPacks.asset', { packId, path: assetPath })
      .then((res) => {
        if (res?.dataUrl) {
          set((s) => ({ assets: { ...s.assets, [cacheKey]: res.dataUrl } }))
          return res.dataUrl
        }
        return null
      })
      .catch(() => null)
      .finally(() => {
        assetInFlight.delete(cacheKey)
      })
    assetInFlight.set(cacheKey, task)
    return task
  },

  async ensurePreviewAsset(asset, hostId = null) {
    const cacheKey = `${hostKey(hostId)}:${asset.sha256.toLowerCase()}`
    const cached = get().previewAssets[cacheKey]
    if (cached) return cached
    const pending = previewAssetInFlight.get(cacheKey)
    if (pending) return pending
    const task = hostAt(hostId ?? null, 'avatarPacks.previewAsset', { asset })
      .then((res) => {
        if (res?.dataUrl) {
          set((s) => ({ previewAssets: { ...s.previewAssets, [cacheKey]: res.dataUrl } }))
          return res.dataUrl
        }
        return null
      })
      .catch(() => null)
      .finally(() => {
        previewAssetInFlight.delete(cacheKey)
      })
    previewAssetInFlight.set(cacheKey, task)
    return task
  },
}))

export function avatarPackHostKey(hostId?: string | null): string {
  return hostKey(hostId)
}
