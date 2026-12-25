import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InstalledAvatarPack, MarketAvatarPackAsset } from '@shared/avatar-packs'
import {
  MAX_AVATAR_PACK_ASSETS,
  MAX_AVATAR_PACK_PREVIEW_ASSETS,
  retainAvatarPackAssets,
  retainAvatarPackPreviewAssets,
  useAvatarPacksStore,
} from '@renderer/stores/avatar-packs'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function fakePack(id: string): InstalledAvatarPack {
  return {
    id,
    name: id,
    version: '1.0.0',
    avatars: [],
    previews: {},
  } as unknown as InstalledAvatarPack
}

describe('avatar-packs asset cache invalidation and bounds (#11949)', () => {
  const originalAgents = window.kettu.agents
  const originalHosts = window.kettu.hosts
  const localReq = vi.fn<(method: string, params: unknown) => Promise<unknown>>()
  const remoteReq = vi.fn<(hostId: string, method: string, params: unknown) => Promise<unknown>>()

  beforeEach(() => {
    localReq.mockReset()
    remoteReq.mockReset()
    Object.assign(window.kettu, {
      agents: { request: (method: string, params: unknown) => localReq(method, params) },
      hosts: {
        request: (hostId: string, method: string, params: unknown) =>
          remoteReq(hostId, method, params),
      },
    })
    useAvatarPacksStore.setState({
      packsByHost: {},
      loadingByHost: {},
      assets: {},
      previewAssets: {},
    })
  })

  afterEach(() => {
    Object.assign(window.kettu, { agents: originalAgents, hosts: originalHosts })
  })

  it('invalidates cached assets on remove and reinstall without affecting other packs or hosts', async () => {
    let localVersion = 'V1'
    localReq.mockImplementation(async (method, params) => {
      if (method === 'avatarPacks.asset') {
        const p = params as { packId: string; path: string }
        return { dataUrl: `data:image/png;base64,${p.packId}-${localVersion}` }
      }
      if (method === 'avatarPacks.remove') return {}
      if (method === 'avatarPacks.installMarketplace') return { pack: fakePack('pack-a') }
      if (method === 'avatarPacks.installFolder') return { ok: true, pack: fakePack('pack-a') }
      if (method === 'avatarPacks.list') return { packs: [fakePack('pack-a'), fakePack('pack-b')] }
      return {}
    })
    remoteReq.mockImplementation(async (hostId, method, params) => {
      if (method === 'avatarPacks.asset') {
        const p = params as { packId: string }
        return { dataUrl: `data:image/png;base64,${hostId}-${p.packId}-REMOTE` }
      }
      if (method === 'avatarPacks.list') return { packs: [fakePack('pack-a')] }
      return {}
    })

    const store = useAvatarPacksStore.getState()
    expect(await store.ensureAsset('pack-a', 'idle.png')).toBe('data:image/png;base64,pack-a-V1')
    expect(await store.ensureAsset('pack-b', 'idle.png')).toBe('data:image/png;base64,pack-b-V1')
    expect(await store.ensureAsset('pack-a', 'idle.png', 'host-2')).toBe(
      'data:image/png;base64,host-2-pack-a-REMOTE',
    )

    // Remove and reinstall pack-a locally with V2.
    localVersion = 'V2'
    await store.remove('pack-a')
    expect(useAvatarPacksStore.getState().assets['local:pack-a:idle.png']).toBeUndefined()
    // Other pack on local and same pack on host-2 stay intact.
    expect(useAvatarPacksStore.getState().assets['local:pack-b:idle.png']).toBe(
      'data:image/png;base64,pack-b-V1',
    )
    expect(useAvatarPacksStore.getState().assets['host-2:pack-a:idle.png']).toBe(
      'data:image/png;base64,host-2-pack-a-REMOTE',
    )

    await store.installMarketplace('pack-a')
    expect(await store.ensureAsset('pack-a', 'idle.png')).toBe('data:image/png;base64,pack-a-V2')

    // Reinstall from folder with V3 also invalidates V2.
    localVersion = 'V3'
    await store.installFolder('/fake/pack-a')
    expect(await store.ensureAsset('pack-a', 'idle.png')).toBe('data:image/png;base64,pack-a-V3')

    // Unchanged pack-b still hits cache without an extra RPC.
    const callsBefore = localReq.mock.calls.filter(([m]) => m === 'avatarPacks.asset').length
    expect(await store.ensureAsset('pack-b', 'idle.png')).toBe('data:image/png;base64,pack-b-V1')
    expect(localReq.mock.calls.filter(([m]) => m === 'avatarPacks.asset').length).toBe(callsBefore)
  })

  it('drops in-flight asset responses that finish after remove or reinstall', async () => {
    const staleFetch = deferred<{ dataUrl: string }>()
    let assetCall = 0
    localReq.mockImplementation(async (method) => {
      if (method === 'avatarPacks.asset') {
        assetCall++
        if (assetCall === 1) return staleFetch.promise
        return { dataUrl: 'data:image/png;base64,FRESH-V2' }
      }
      if (method === 'avatarPacks.remove') return {}
      if (method === 'avatarPacks.list') return { packs: [] }
      return {}
    })

    const store = useAvatarPacksStore.getState()
    const inFlight = store.ensureAsset('pack-a', 'idle.png')
    await store.remove('pack-a')

    // Stale V1 arrives after remove: must NOT be written back into cache.
    staleFetch.resolve({ dataUrl: 'data:image/png;base64,STALE-V1' })
    await inFlight
    expect(useAvatarPacksStore.getState().assets['local:pack-a:idle.png']).toBeUndefined()

    // Subsequent fetch gets V2.
    expect(await store.ensureAsset('pack-a', 'idle.png')).toBe('data:image/png;base64,FRESH-V2')
  })

  it('bounds both assets and previewAssets caches', async () => {
    localReq.mockImplementation(async (method, params) => {
      if (method === 'avatarPacks.asset') {
        const p = params as { packId: string; path: string }
        return { dataUrl: `data:image/png;base64,${p.packId}-${p.path}` }
      }
      if (method === 'avatarPacks.previewAsset') {
        const p = params as { asset: MarketAvatarPackAsset }
        return { dataUrl: `data:image/png;base64,${p.asset.sha256}` }
      }
      return {}
    })

    const store = useAvatarPacksStore.getState()
    for (let i = 0; i < 240; i++) {
      await store.ensureAsset('pack-many', `img-${i}.png`)
      await store.ensurePreviewAsset({
        url: `https://example.invalid/${i}.png`,
        sha256: i.toString(16).padStart(64, '0'),
        mime: 'image/png',
      } as unknown as MarketAvatarPackAsset)
    }

    expect(Object.keys(useAvatarPacksStore.getState().assets).length).toBeLessThanOrEqual(
      MAX_AVATAR_PACK_ASSETS,
    )
    expect(Object.keys(useAvatarPacksStore.getState().previewAssets).length).toBeLessThanOrEqual(
      MAX_AVATAR_PACK_PREVIEW_ASSETS,
    )
  })

  it('does not evict retained currently displayed assets while browsing past the cache cap', async () => {
    localReq.mockImplementation(async (method, params) => {
      if (method === 'avatarPacks.asset') {
        const p = params as { packId: string; path: string }
        return { dataUrl: `data:image/png;base64,${p.packId}-${p.path}` }
      }
      if (method === 'avatarPacks.previewAsset') {
        const p = params as { asset: MarketAvatarPackAsset }
        return { dataUrl: `data:image/png;base64,${p.asset.sha256}` }
      }
      return {}
    })

    const store = useAvatarPacksStore.getState()
    const pinnedAssetKey = 'local:pack-shown:idle.png'
    const pinnedPreviewSha = 'a'.repeat(64)
    const pinnedPreviewKey = `local:${pinnedPreviewSha}`

    await store.ensureAsset('pack-shown', 'idle.png')
    await store.ensurePreviewAsset({
      url: 'https://example.invalid/pinned.png',
      sha256: pinnedPreviewSha,
      mime: 'image/png',
    } as unknown as MarketAvatarPackAsset)

    const releaseAsset = retainAvatarPackAssets([pinnedAssetKey])
    const releasePreview = retainAvatarPackPreviewAssets([pinnedPreviewKey])

    for (let i = 0; i < MAX_AVATAR_PACK_ASSETS + 25; i++) {
      await store.ensureAsset('pack-browse', `tile-${i}.png`)
      await store.ensurePreviewAsset({
        url: `https://example.invalid/browse-${i}.png`,
        sha256: i.toString(16).padStart(64, '0'),
        mime: 'image/png',
      } as unknown as MarketAvatarPackAsset)
    }

    // Retained displayed assets remain cached without flickering or needing a refetch.
    expect(useAvatarPacksStore.getState().assets[pinnedAssetKey]).toBe(
      'data:image/png;base64,pack-shown-idle.png',
    )
    expect(useAvatarPacksStore.getState().previewAssets[pinnedPreviewKey]).toBe(
      `data:image/png;base64,${pinnedPreviewSha}`,
    )
    expect(Object.keys(useAvatarPacksStore.getState().assets).length).toBeLessThanOrEqual(
      MAX_AVATAR_PACK_ASSETS,
    )
    expect(Object.keys(useAvatarPacksStore.getState().previewAssets).length).toBeLessThanOrEqual(
      MAX_AVATAR_PACK_PREVIEW_ASSETS,
    )

    releaseAsset()
    releasePreview()
  })
})
