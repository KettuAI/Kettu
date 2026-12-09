import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostLink, LinkState } from '@shared/remote/link'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { WebSettings } from './settings'

const rewatchAll = vi.fn()
const rewatchGit = vi.fn()

vi.mock('@renderer/stores/threads', () => ({ rewatchAll }))
vi.mock('@renderer/stores/git', () => ({ rewatchGit }))

function stubBrowserGlobals() {
  vi.stubGlobal('__KETTU_HOSTED__', false)
  vi.stubGlobal('__KETTU_ACCOUNT_URL__', '')
  vi.stubGlobal('__KETTU_RELAY_URL__', '')
  vi.stubGlobal('__KETTU_REGION_KEYS__', '')
  vi.stubGlobal('navigator', {
    platform: 'MacIntel',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0',
    languages: ['en-US'],
  })
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    title: 'Kettu',
    hasFocus: () => true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    focus: vi.fn(),
    location: { href: 'https://app.kettu.sh/', protocol: 'https:' },
  })
}

function createFakeLink(requestImpl: (method: string, params?: unknown) => Promise<unknown>) {
  const messageListeners = new Set<(message: Record<string, unknown>) => void>()
  const stateListeners = new Set<(state: LinkState) => void>()
  const request = vi.fn(requestImpl)
  const link = {
    state: { kind: 'connecting' } as LinkState,
    request,
    send: vi.fn(),
    wake: vi.fn(),
    onState: (listener: (state: LinkState) => void) => {
      stateListeners.add(listener)
      return () => stateListeners.delete(listener)
    },
    onMessage: (listener: (message: Record<string, unknown>) => void) => {
      messageListeners.add(listener)
      return () => messageListeners.delete(listener)
    },
    onAdminEvent: () => () => {},
    onHostEvent: () => () => {},
    onTerminalEvent: () => () => {},
    onDeviceEvent: () => () => {},
  } as unknown as HostLink

  return {
    link,
    request,
    emitMessage: (message: Record<string, unknown>) => {
      for (const listener of messageListeners) listener(message)
    },
  }
}

const fakeSettings = {
  get: vi.fn(async () => DEFAULT_SETTINGS),
  current: vi.fn(() => DEFAULT_SETTINGS),
  update: vi.fn(async () => DEFAULT_SETTINGS),
  onChanged: () => () => {},
  takeHost: vi.fn(),
} as unknown as WebSettings

describe('webApi avatars and resync recovery', () => {
  afterEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('loads GitHub/Gravatar avatars through host admin when supported and degrades cleanly on older hosts', async () => {
    stubBrowserGlobals()
    const { useWebHostStore } = await import('@renderer/stores/web-host')
    useWebHostStore.setState({ info: null, host: null })
    const { webApi } = await import('./api')

    const avatarUrl = 'https://avatars.githubusercontent.com/u/1?v=4'
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo='
    const supported = createFakeLink(async (method, params) => {
      if (method === 'host.info') return { avatars: true, diagnostics: false }
      if (method === 'avatars.load') {
        expect(params).toEqual({ url: avatarUrl })
        return dataUrl
      }
      return null
    })

    const api = webApi(supported.link, fakeSettings, {
      id: 'host-1',
      address: null,
      known: { name: 'Mac', deviceName: 'Chrome' },
      forget: async () => {},
      storage: null,
    })

    await expect(api.avatars.load(avatarUrl)).resolves.toBe(dataUrl)
    expect(supported.request).toHaveBeenCalledWith('host.info', undefined)
    expect(supported.request).toHaveBeenCalledWith('avatars.load', { url: avatarUrl })

    // Older hosts without info.avatars skip the avatars.load RPC and return null.
    useWebHostStore.setState({ info: null, host: null })
    const legacy = createFakeLink(async (method) => {
      if (method === 'host.info') return { diagnostics: false }
      throw new Error(`unexpected ${method}`)
    })
    const legacyApi = webApi(legacy.link, fakeSettings, {
      id: 'host-legacy',
      address: null,
      known: { name: 'Old Mac', deviceName: 'Chrome' },
      forget: async () => {},
      storage: null,
    })

    await expect(legacyApi.avatars.load(avatarUrl)).resolves.toBeNull()
    expect(legacy.request).toHaveBeenCalledTimes(1)
    expect(legacy.request).toHaveBeenCalledWith('host.info', undefined)
  })

  it('rewatches both threads and git state when the host sends resync', async () => {
    stubBrowserGlobals()
    const { webApi } = await import('./api')
    const fake = createFakeLink(async () => null)

    webApi(fake.link, fakeSettings, {
      id: 'host-1',
      address: null,
      known: { name: 'Mac', deviceName: 'Chrome' },
      forget: async () => {},
      storage: null,
    })

    fake.emitMessage({ type: 'resync' })
    await vi.waitFor(() => {
      expect(rewatchAll).toHaveBeenCalledTimes(1)
      expect(rewatchGit).toHaveBeenCalledWith(null)
    })
  })
})
