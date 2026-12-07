import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { ConnectStart, MarketServer } from '@shared/marketplace'
import { DEFAULT_SETTINGS } from '@shared/settings'
import {
  connectServer,
  opensBrowserOnHost,
  reopenConnect,
} from '@renderer/features/marketplace/actions'
import type { HostScope } from '@renderer/stores/host-scope'
import { createMarketplaceStore, marketConnectionChanged } from './marketplace'

const BROWSER_SERVER: MarketServer = {
  id: 'com.notion/mcp',
  name: 'notion',
  title: 'Notion',
  source: 'registry',
  version: '1.0.0',
  spec: {
    type: 'http',
    transport: 'streamable-http',
    url: 'https://mcp.notion.com/mcp',
    headers: [],
    oauth: { flow: 'browser' },
  },
  agents: 'all',
  on: true,
}

const DEVICE_SERVER: MarketServer = {
  id: 'io.github.github/github-mcp-server',
  name: 'github',
  title: 'GitHub',
  source: 'registry',
  version: '1.0.0',
  spec: {
    type: 'http',
    transport: 'streamable-http',
    url: 'https://api.githubcopilot.com/mcp/',
    headers: [],
    oauth: { flow: 'device' },
  },
  agents: 'all',
  on: true,
}

function makeScope(
  hostId: string | null,
  requestImpl: (method: string, params: unknown) => Promise<unknown>,
) {
  const request = vi.fn(requestImpl)
  const useMarketplaceStore = createMarketplaceStore(
    request as unknown as Parameters<typeof createMarketplaceStore>[0],
    vi.fn() as unknown as Parameters<typeof createMarketplaceStore>[1],
  )
  const useSettingsStore = create(() => ({
    settings: {
      ...DEFAULT_SETTINGS,
      marketplace: {
        ...DEFAULT_SETTINGS.marketplace,
        mcp: [BROWSER_SERVER, DEVICE_SERVER],
      },
    },
    update: vi.fn(async () => {}),
  }))
  const scope = {
    hostId,
    request,
    useMarketplaceStore,
    useSettingsStore,
  } as unknown as HostScope
  return { scope, request, useMarketplaceStore }
}

function stubWindow(client: 'desktop' | 'web') {
  const open = vi.fn()
  vi.stubGlobal('window', {
    kettu: {
      client,
      platform: 'darwin',
      hostPlatform: () => 'darwin',
    },
    open,
  })
  return { open }
}

describe('Marketplace 远程主机浏览器 OAuth 连接与重开行为', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('本机桌面直连保持旧行为：不传 openOnHost 且由当前窗口打开授权页', async () => {
    const { open } = stubWindow('desktop')
    const loginId = '11111111-1111-4111-8111-111111111111'
    const url = 'https://auth.example.com/authorize?state=local'
    const { scope, request, useMarketplaceStore } = makeScope(null, async (method) => {
      if (method === 'market.connect') {
        return { loginId, kind: 'browser', url } satisfies ConnectStart
      }
      return {}
    })

    expect(opensBrowserOnHost(scope, BROWSER_SERVER.spec)).toBe(false)

    const running = connectServer(scope, BROWSER_SERVER, 'all')
    await vi.waitFor(() =>
      expect(useMarketplaceStore.getState().connecting[BROWSER_SERVER.id]?.phase).toBe('waiting'),
    )

    expect(request).toHaveBeenCalledWith('market.connect', { serverId: BROWSER_SERVER.id })
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith(url, '_blank', 'noreferrer')

    // 本机桌面点击重新打开直接调 window.open，不请求 market.openConnect
    expect(await reopenConnect(scope, BROWSER_SERVER.id)).toBe(true)
    expect(open).toHaveBeenCalledTimes(2)
    expect(request).not.toHaveBeenCalledWith('market.openConnect', expect.anything())

    marketConnectionChanged(
      {
        type: 'market.connectionChanged',
        serverId: BROWSER_SERVER.id,
        loginId,
        connection: { state: 'connected', account: 'alice@example.com' },
      },
      useMarketplaceStore,
    )
    await running
  })

  it('远端主机连接传入 openOnHost: true、不在本地打开 URL，并支持 market.openConnect 重开与失败降级', async () => {
    const { open } = stubWindow('desktop')
    const loginId = '22222222-2222-4222-8222-222222222222'
    const url = 'https://auth.example.com/authorize?state=remote'
    let reopenCount = 0
    const { scope, request, useMarketplaceStore } = makeScope('remote-host-1', async (method) => {
      if (method === 'market.connect') {
        return { loginId, kind: 'browser', url, openedOnHost: true } satisfies ConnectStart
      }
      if (method === 'market.openConnect') {
        reopenCount++
        if (reopenCount === 1) return { opened: true }
        return { opened: false }
      }
      return {}
    })

    expect(opensBrowserOnHost(scope, BROWSER_SERVER.spec)).toBe(true)
    expect(opensBrowserOnHost(scope, DEVICE_SERVER.spec)).toBe(false)

    const running = connectServer(scope, BROWSER_SERVER, 'all')
    await vi.waitFor(() =>
      expect(useMarketplaceStore.getState().connecting[BROWSER_SERVER.id]?.phase).toBe('waiting'),
    )

    // 1. 远端主机必须传 openOnHost: true 且绝不在本地浏览器打开远端回环链接
    expect(request).toHaveBeenCalledWith('market.connect', {
      serverId: BROWSER_SERVER.id,
      openOnHost: true,
    })
    expect(open).not.toHaveBeenCalled()

    // 2. 首次重新打开走 market.openConnect 成功
    expect(await reopenConnect(scope, BROWSER_SERVER.id)).toBe(true)
    expect(request).toHaveBeenCalledWith('market.openConnect', { loginId })
    expect(open).not.toHaveBeenCalled()
    expect(useMarketplaceStore.getState().connecting[BROWSER_SERVER.id]?.start).toEqual({
      loginId,
      kind: 'browser',
      url,
      openedOnHost: true,
    })

    // 3. 当宿主机返回 opened: false 时，降级将 openedOnHost 置为 false 以引导复制链接
    expect(await reopenConnect(scope, BROWSER_SERVER.id)).toBe(false)
    expect(useMarketplaceStore.getState().connecting[BROWSER_SERVER.id]?.start).toEqual({
      loginId,
      kind: 'browser',
      url,
      openedOnHost: false,
    })

    marketConnectionChanged(
      {
        type: 'market.connectionChanged',
        serverId: BROWSER_SERVER.id,
        loginId,
        connection: { state: 'connected', account: null },
      },
      useMarketplaceStore,
    )
    await running
  })

  it('旧版远端主机抛出 unknown_method 时，reopenConnect 静默降级到复制链接回退', async () => {
    const { open } = stubWindow('desktop')
    const loginId = '33333333-3333-4333-8333-333333333333'
    const url = 'https://auth.example.com/authorize?state=legacy'
    const { scope, useMarketplaceStore } = makeScope('remote-host-old', async (method) => {
      if (method === 'market.connect') {
        return { loginId, kind: 'browser', url, openedOnHost: true } satisfies ConnectStart
      }
      if (method === 'market.openConnect') {
        throw new Error('Unknown method "market.openConnect"')
      }
      return {}
    })

    const running = connectServer(scope, BROWSER_SERVER, 'all')
    await vi.waitFor(() =>
      expect(useMarketplaceStore.getState().connecting[BROWSER_SERVER.id]?.phase).toBe('waiting'),
    )

    expect(await reopenConnect(scope, BROWSER_SERVER.id)).toBe(false)
    expect(open).not.toHaveBeenCalled()
    expect(useMarketplaceStore.getState().connecting[BROWSER_SERVER.id]?.start).toEqual({
      loginId,
      kind: 'browser',
      url,
      openedOnHost: false,
    })

    marketConnectionChanged(
      {
        type: 'market.connectionChanged',
        serverId: BROWSER_SERVER.id,
        loginId,
        connection: { state: 'disconnected' },
      },
      useMarketplaceStore,
    )
    await running
  })

  it('Web 客户端连接主机时同样传 openOnHost: true 且不在本地打开远端回调链接', async () => {
    const { open } = stubWindow('web')
    const loginId = '44444444-4444-4444-8444-444444444444'
    const url = 'https://auth.example.com/authorize?state=web'
    const { scope, request, useMarketplaceStore } = makeScope(null, async (method) => {
      if (method === 'market.connect') {
        return { loginId, kind: 'browser', url, openedOnHost: false } satisfies ConnectStart
      }
      return {}
    })

    expect(opensBrowserOnHost(scope, BROWSER_SERVER.spec)).toBe(true)

    const running = connectServer(scope, BROWSER_SERVER, 'all')
    await vi.waitFor(() =>
      expect(useMarketplaceStore.getState().connecting[BROWSER_SERVER.id]?.phase).toBe('waiting'),
    )

    expect(request).toHaveBeenCalledWith('market.connect', {
      serverId: BROWSER_SERVER.id,
      openOnHost: true,
    })
    expect(open).not.toHaveBeenCalled()
    expect(useMarketplaceStore.getState().connecting[BROWSER_SERVER.id]?.start).toEqual({
      loginId,
      kind: 'browser',
      url,
      openedOnHost: false,
    })

    marketConnectionChanged(
      {
        type: 'market.connectionChanged',
        serverId: BROWSER_SERVER.id,
        loginId,
        connection: { state: 'connected', account: null },
      },
      useMarketplaceStore,
    )
    await running
  })
})
