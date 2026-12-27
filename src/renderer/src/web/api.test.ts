import { afterEach, describe, expect, it, vi } from 'vitest'
import { DATA_LANE_FEATURE } from '@shared/remote/data-lane'
import type { HostLink, LinkState } from '@shared/remote/link'
import type { Welcome } from '@shared/remote/protocol'
import type { WebDataLane } from '@shared/remote/web-data-lane'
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
  let currentState: LinkState = { kind: 'connecting' }
  const link = {
    get state(): LinkState {
      return currentState
    },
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
    onRemoteDesktopEvent: () => () => {},
  } as unknown as HostLink

  return {
    link,
    request,
    setState: (next: LinkState) => {
      currentState = next
      for (const listener of stateListeners) listener(next)
    },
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

  it('bridges remote pairing and own-relay RPCs and pairing events over HostAdmin', async () => {
    stubBrowserGlobals()
    const { webApi } = await import('./api')
    const adminListeners = new Set<(event: unknown) => void>()
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === 'remote.pair') return 77
      if (method === 'remote.useOwnRelay') {
        expect(params).toEqual({
          url: 'https://relay.example.com',
          key: 'krk_0123456789abcdef',
          pin: null,
        })
        return { ok: true, url: 'https://relay.example.com', pin: null, version: '0.1.6' }
      }
      return null
    })
    const link = {
      state: { kind: 'connecting' } as LinkState,
      request,
      send: vi.fn(),
      wake: vi.fn(),
      onState: () => () => {},
      onMessage: () => () => {},
      onAdminEvent: (listener: (event: unknown) => void) => {
        adminListeners.add(listener)
        return () => adminListeners.delete(listener)
      },
      onHostEvent: () => () => {},
      onTerminalEvent: () => () => {},
      onDeviceEvent: () => () => {},
      onRemoteDesktopEvent: () => () => {},
    } as unknown as HostLink

    const api = webApi(link, fakeSettings, {
      id: 'host-daemon',
      address: null,
      known: { name: 'Synology NAS', deviceName: 'Chrome' },
      forget: async () => {},
      storage: null,
    })

    const received: unknown[] = []
    const off = api.remote.onPairing((event) => received.push(event))
    await expect(api.remote.pair()).resolves.toBe(77)
    for (const listener of adminListeners) {
      listener({
        type: 'remote.pairing',
        event: {
          codeId: 77,
          pairing: { state: 'waiting', link: 'https://kettu.sh/pair#77', expiresAt: 10_000 },
        },
      })
    }
    expect(received).toEqual([
      {
        codeId: 77,
        pairing: { state: 'waiting', link: 'https://kettu.sh/pair#77', expiresAt: 10_000 },
      },
    ])
    off()

    await api.remote.answerPairing(77, true, 'iPhone', 'attempt-77')
    expect(request).toHaveBeenCalledWith('remote.answerPairing', {
      codeId: 77,
      add: true,
      name: 'iPhone',
      attempt: 'attempt-77',
    })
    await api.remote.closePairing(77)
    expect(request).toHaveBeenCalledWith('remote.closePairing', { codeId: 77 })

    await expect(
      api.remote.useOwnRelay({
        url: 'https://relay.example.com',
        key: 'krk_0123456789abcdef',
        pin: null,
      }),
    ).resolves.toEqual({ ok: true, url: 'https://relay.example.com', pin: null, version: '0.1.6' })
  })

  it('upgrades bots.workspaceRead mediaFile descriptors in web mediaRequest via media.read', async () => {
    stubBrowserGlobals()
    const createdUrls: string[] = []
    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation((obj: Blob | MediaSource) => {
        const size = obj instanceof Blob ? obj.size : 0
        const url = `blob:https://app.kettu.sh/${createdUrls.length}-${size}`
        createdUrls.push(url)
        return url
      })
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    try {
      const { mediaRequest } = await import('./media')
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer
      const { link, request } = createFakeLink(async (method, params) => {
        if (method === 'bots.workspaceRead') {
          const { path } = params as { path: string }
          if (path === 'inbox/shot.png') {
            return {
              path,
              content: '',
              truncated: false,
              size: pngBytes.byteLength,
              binary: true,
              workspacePath: '/Users/alice/bots/bot-123456/workspace',
              mediaFile: {
                name: 'shot.png',
                kind: 'image',
                mimeType: 'image/png',
                size: pngBytes.byteLength,
                width: 100,
                height: 80,
              },
            }
          }
          return {
            path,
            content: '',
            truncated: false,
            size: 16,
            binary: true,
            workspacePath: '/Users/alice/bots/bot-123456/workspace',
            mediaFile: {
              name: 'missing.png',
              kind: 'image',
              mimeType: 'image/png',
              size: 16,
            },
          }
        }
        if (method === 'media.read') {
          const { path, length } = params as { path: string; length?: number }
          if (path === 'inbox/missing.png') return { kind: 'not_found' }
          return {
            kind: 'granted',
            media: {
              name: 'shot.png',
              kind: 'image',
              mimeType: 'image/png',
              size: pngBytes.byteLength,
              width: 100,
              height: 80,
            },
            offset: 0,
            length: length === 0 ? 0 : pngBytes.byteLength,
            bytes: length === 0 ? new ArrayBuffer(0) : pngBytes,
          }
        }
        throw new Error(`unexpected ${method}`)
      })

      const upgraded = await mediaRequest(link, 'bots.workspaceRead', {
        botId: 'bot-123456',
        path: 'inbox/shot.png',
      })
      expect(upgraded).toMatchObject({
        path: 'inbox/shot.png',
        binary: true,
        workspacePath: '/Users/alice/bots/bot-123456/workspace',
        media: {
          kind: 'image',
          mimeType: 'image/png',
          size: pngBytes.byteLength,
          width: 100,
          height: 80,
          url: createdUrls[0],
        },
      })
      expect(request).toHaveBeenCalledWith('media.read', {
        projectPath: '/Users/alice/bots/bot-123456/workspace',
        path: 'inbox/shot.png',
        length: 0,
      })

      const degraded = await mediaRequest(link, 'bots.workspaceRead', {
        botId: 'bot-123456',
        path: 'inbox/missing.png',
      })
      expect(degraded).toEqual({
        path: 'inbox/missing.png',
        content: '',
        truncated: false,
        size: 16,
        binary: true,
        workspacePath: '/Users/alice/bots/bot-123456/workspace',
      })
    } finally {
      createUrlSpy.mockRestore()
      revokeUrlSpy.mockRestore()
    }
  })

  it('caps concurrent web media.read calls below MAX_MEDIA_STREAMS (#7913)', async () => {
    stubBrowserGlobals()
    const { MAX_CONCURRENT_MEDIA_READS, mediaRequest } = await import('./media')
    let inFlight = 0
    let maxInFlight = 0
    const waiters: Array<() => void> = []
    const { link } = createFakeLink((method) => {
      if (method !== 'media.read') throw new Error(`unexpected ${method}`)
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      return new Promise((resolve) => {
        waiters.push(() => {
          inFlight--
          resolve({ kind: 'not_found' })
        })
      })
    })

    const total = MAX_CONCURRENT_MEDIA_READS + 6
    const requests = Array.from({ length: total }, (_, i) =>
      mediaRequest(link, 'media.open', {
        projectPath: '/proj',
        path: `img-${i}.png`,
        sessionId: 's-web',
      }),
    )

    expect(inFlight).toBe(MAX_CONCURRENT_MEDIA_READS)
    expect(maxInFlight).toBe(MAX_CONCURRENT_MEDIA_READS)

    while (waiters.length > 0) {
      waiters.shift()!()
      await Promise.resolve()
      await Promise.resolve()
    }

    const results = await Promise.all(requests)
    expect(results).toHaveLength(total)
    expect(results.every((result) => (result as { kind?: string }).kind === 'not_found')).toBe(true)
    expect(maxInFlight).toBe(MAX_CONCURRENT_MEDIA_READS)
  })

  it('updates remote status immediately after renameDevice and prevents stale status overwrites (#4978)', async () => {
    stubBrowserGlobals()
    const { webApi } = await import('./api')
    const adminListeners = new Set<(event: unknown) => void>()
    const deviceId = '0123456789abcdef0123456789abcdef'
    const baseStatus = (name: string) => ({
      state: 'on' as const,
      hostName: 'Daemon',
      systemName: 'daemon-box',
      devices: [
        {
          id: deviceId,
          publicKey: 'A'.repeat(43) + '=',
          name,
          kind: 'desktop',
          platform: 'macOS 26.1',
          model: 'MacBook Pro',
          addedAt: 1,
          lastConnectedAt: 2,
          account: 'acc_1',
        },
      ],
      online: [deviceId],
      plainTextKey: true,
      direct: { state: 'off' as const },
      relay: { state: 'off' as const },
    })

    let resolveStatus: ((value: ReturnType<typeof baseStatus>) => void) | null = null
    let statusCalls = 0
    const request = vi.fn(async (method: string) => {
      if (method === 'remote.status') {
        statusCalls += 1
        if (statusCalls === 1) return baseStatus('Old Name')
        return await new Promise<ReturnType<typeof baseStatus>>((resolve) => {
          resolveStatus = resolve
        })
      }
      if (method === 'remote.renameDevice') return null
      return null
    })
    const link = {
      state: { kind: 'connecting' } as LinkState,
      request,
      send: vi.fn(),
      wake: vi.fn(),
      onState: () => () => {},
      onMessage: () => () => {},
      onAdminEvent: (listener: (event: unknown) => void) => {
        adminListeners.add(listener)
        return () => adminListeners.delete(listener)
      },
      onHostEvent: () => () => {},
      onTerminalEvent: () => () => {},
      onDeviceEvent: () => () => {},
      onRemoteDesktopEvent: () => () => {},
    } as unknown as HostLink

    const api = webApi(link, fakeSettings, {
      id: 'host-daemon',
      address: null,
      known: { name: 'Daemon', deviceName: 'Old Name' },
      forget: async () => {},
      storage: null,
    })

    const observed: string[] = []
    api.remote.onChanged((status) => {
      observed.push(status.devices[0]?.name ?? '')
    })

    await api.remote.status()
    await expect(api.remote.renameDevice(deviceId, '  New Name  ')).resolves.toBeNull()
    // Immediate optimistic update before remote.status or remote.changed arrives.
    expect(observed).toEqual(['New Name'])

    // Even if an older daemon's remote.status still returns the pre-flush name, keep 'New Name'.
    resolveStatus!(baseStatus('Old Name'))
    await Promise.resolve()
    await Promise.resolve()
    expect(observed.at(-1)).toBe('New Name')

    // A later rename's remote.changed event must not be overwritten by an earlier in-flight status read.
    await expect(api.remote.renameDevice(deviceId, 'Third Name')).resolves.toBeNull()
    for (const listener of adminListeners) {
      listener({ type: 'remote.changed', status: baseStatus('Fourth Name') })
    }
    resolveStatus!(baseStatus('Third Name'))
    await Promise.resolve()
    await Promise.resolve()
    expect(observed.at(-1)).toBe('Fourth Name')
  })

  it('routes Web remote.downloadFile to file.archive ZIP when the target is a directory (#6961)', async () => {
    const clicked: { download: string; href: string }[] = []
    stubBrowserGlobals()
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      title: 'Kettu',
      hasFocus: () => true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      createElement: () => {
        const el = {
          href: '',
          download: '',
          rel: '',
          click: () => clicked.push({ download: el.download, href: el.href }),
          remove: vi.fn(),
        }
        return el
      },
      body: { append: vi.fn() },
    })
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-zip')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const zipPayload = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]).buffer
    const fake = createFakeLink(async (method, params) => {
      if (method === 'file.read') {
        expect(params).toEqual({
          path: 'docs',
          projectPath: '/workspace/proj',
          offset: 0,
          length: 0,
        })
        return { kind: 'is_directory' }
      }
      if (method === 'file.archive') {
        expect(params).toEqual({
          paths: ['docs'],
          projectPath: '/workspace/proj',
          archiveName: 'docs.zip',
        })
        return { kind: 'granted', archiveName: 'docs.zip', entryCount: 2, bytes: zipPayload }
      }
      return null
    })

    const { webApi } = await import('./api')
    const api = webApi(fake.link, fakeSettings, {
      id: 'host-1',
      address: null,
      known: { name: 'Remote Mac', deviceName: 'Chrome' },
      forget: async () => {},
      storage: null,
    })

    const events: { kind: string; name: string; state: string }[] = []
    api.remote.onTransferEvent((item) => {
      events.push({ kind: item.kind, name: item.name, state: item.state })
    })

    const result = await api.remote.downloadFile({
      hostId: 'host-1',
      path: 'docs',
      projectPath: '/workspace/proj',
      suggestedName: 'docs',
    })
    expect(result?.transferId).toMatch(/^web-zip-/)

    await vi.waitFor(() => {
      expect(events.at(-1)).toEqual({ kind: 'archive', name: 'docs.zip', state: 'done' })
    })
    expect(clicked).toEqual([{ download: 'docs.zip', href: 'blob:mock-zip' }])
    expect(fake.request).toHaveBeenCalledWith(
      'file.archive',
      { paths: ['docs'], projectPath: '/workspace/proj', archiveName: 'docs.zip' },
      expect.any(AbortSignal),
    )

    createObjectURL.mockRestore()
    revokeObjectURL.mockRestore()
  })

  it('copies SVG via image/svg+xml + text/plain when supported and falls back to writeText otherwise', async () => {
    const write = vi.fn(async () => {})
    const writeText = vi.fn(async () => {})
    stubBrowserGlobals()
    vi.stubGlobal('navigator', {
      platform: 'MacIntel',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0',
      languages: ['en-US'],
      clipboard: { write, writeText },
    })

    class FakeClipboardItem {
      static supports = vi.fn((type: string) => type === 'image/svg+xml')
      constructor(public readonly items: Record<string, Blob>) {}
    }
    vi.stubGlobal('ClipboardItem', FakeClipboardItem)

    const { webApi } = await import('./api')
    const { link } = createFakeLink(async () => null)
    const api = webApi(link, fakeSettings, {
      id: 'host-1',
      address: null,
      known: { name: 'Mac', deviceName: 'Chrome' },
      forget: async () => {},
      storage: null,
    })

    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>Hi</div></foreignObject></svg>'
    const svgBytes = new TextEncoder().encode(svg)

    // Supported browser writes both image/svg+xml and text/plain.
    await api.media.copyImage({ bytes: svgBytes, mimeType: 'image/svg+xml', name: 'diagram.svg' })
    expect(write).toHaveBeenCalledTimes(1)
    const [firstBatch] = write.mock.calls[0]! as unknown as [FakeClipboardItem[]]
    expect(Object.keys(firstBatch[0]!.items).sort()).toEqual(['image/svg+xml', 'text/plain'])
    expect(await firstBatch[0]!.items['image/svg+xml']!.text()).toBe(svg)
    expect(await firstBatch[0]!.items['text/plain']!.text()).toBe(svg)
    expect(writeText).not.toHaveBeenCalled()

    // If clipboard.write rejects an SVG ClipboardItem, fall back to plain SVG text.
    write.mockRejectedValueOnce(new DOMException('Rejected SVG', 'DataError'))
    await api.media.copyImage({ bytes: svgBytes, mimeType: 'image/svg+xml', name: 'diagram.svg' })
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenLastCalledWith(svg)

    // Browsers without image/svg+xml ClipboardItem support write SVG text directly.
    FakeClipboardItem.supports.mockReturnValue(false)
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(svg, { headers: { 'Content-Type': 'image/svg+xml; charset=utf-8' } }),
      ),
    )
    await api.media.copyImage('/media/token/diagram.svg')
    expect(writeText).toHaveBeenCalledTimes(2)
    expect(writeText).toHaveBeenLastCalledWith(svg)

    // PNG still writes an image/png ClipboardItem directly.
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    await api.media.copyImage({ bytes: pngBytes, mimeType: 'image/png', name: 'shot.png' })
    const [pngBatch] = write.mock.calls.at(-1)! as unknown as [FakeClipboardItem[]]
    expect(Object.keys(pngBatch[0]!.items)).toEqual(['image/png'])
  })

  it('converts non-PNG raster images (JPEG/WebP) to image/png before writing to the clipboard', async () => {
    const write = vi.fn(async () => {})
    stubBrowserGlobals()
    vi.stubGlobal('navigator', {
      platform: 'MacIntel',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0',
      languages: ['en-US'],
      clipboard: { write, writeText: vi.fn(async () => {}) },
    })

    class FakeClipboardItem {
      constructor(public readonly items: Record<string, Blob>) {}
    }
    vi.stubGlobal('ClipboardItem', FakeClipboardItem)

    const encodedPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const bitmapClose = vi.fn()
    const createBitmap = vi.fn(async () => ({ width: 320, height: 240, close: bitmapClose }))
    const drawImage = vi.fn()
    const convertToBlob = vi.fn(async () => new Blob([encodedPng], { type: 'image/png' }))
    class FakeOffscreenCanvas {
      constructor(
        public readonly width: number,
        public readonly height: number,
      ) {}
      getContext(kind: string) {
        return kind === '2d' ? { drawImage } : null
      }
      convertToBlob = convertToBlob
    }
    vi.stubGlobal('createImageBitmap', createBitmap)
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)

    const { webApi } = await import('./api')
    const { link } = createFakeLink(async () => null)
    const api = webApi(link, fakeSettings, {
      id: 'host-1',
      address: null,
      known: { name: 'Mac', deviceName: 'Chrome' },
      forget: async () => {},
      storage: null,
    })

    // Carried JPEG bytes convert to PNG before writing ClipboardItem.
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
    await api.media.copyImage({ bytes: jpegBytes, mimeType: 'image/jpeg', name: 'photo.jpg' })
    expect(createBitmap).toHaveBeenCalledTimes(1)
    expect(drawImage).toHaveBeenCalledTimes(1)
    expect(convertToBlob).toHaveBeenCalledWith({ type: 'image/png' })
    expect(bitmapClose).toHaveBeenCalledTimes(1)
    const [jpegBatch] = write.mock.calls[0]! as unknown as [FakeClipboardItem[]]
    expect(Object.keys(jpegBatch[0]!.items)).toEqual(['image/png'])
    expect(jpegBatch[0]!.items['image/png']!.type).toBe('image/png')
    expect(new Uint8Array(await jpegBatch[0]!.items['image/png']!.arrayBuffer())).toEqual(
      encodedPng,
    )

    // Fetched JPEG URLs also convert to PNG before writing ClipboardItem.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(jpegBytes, { headers: { 'Content-Type': 'image/jpeg' } })),
    )
    await api.media.copyImage('/media/token/photo.jpg')
    expect(createBitmap).toHaveBeenCalledTimes(2)
    expect(bitmapClose).toHaveBeenCalledTimes(2)
    const [fetchedBatch] = write.mock.calls[1]! as unknown as [FakeClipboardItem[]]
    expect(Object.keys(fetchedBatch[0]!.items)).toEqual(['image/png'])

    // PNG writes directly without canvas re-encoding.
    const rawPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    await api.media.copyImage({ bytes: rawPng, mimeType: 'image/png', name: 'shot.png' })
    expect(createBitmap).toHaveBeenCalledTimes(2)

    // Fallback path when createImageBitmap and OffscreenCanvas are unavailable (Image + <canvas>).
    vi.stubGlobal('createImageBitmap', undefined)
    vi.stubGlobal('OffscreenCanvas', undefined)
    const htmlDraw = vi.fn()
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-webp')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    class FakeImage {
      crossOrigin = ''
      src = ''
      naturalWidth = 100
      naturalHeight = 50
      decode = vi.fn(async () => {})
    }
    vi.stubGlobal('Image', FakeImage)
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      title: 'Kettu',
      hasFocus: () => true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`Unexpected tag ${tag}`)
        return {
          width: 0,
          height: 0,
          getContext: (kind: string) => (kind === '2d' ? { drawImage: htmlDraw } : null),
          toBlob: (cb: (blob: Blob | null) => void) =>
            cb(new Blob([encodedPng], { type: 'image/png' })),
        }
      },
    })

    try {
      await api.media.copyImage({
        bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
        mimeType: 'image/webp',
        name: 'pic.webp',
      })
      expect(htmlDraw).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-webp')
      const [webpBatch] = write.mock.calls.at(-1)! as unknown as [FakeClipboardItem[]]
      expect(Object.keys(webpBatch[0]!.items)).toEqual(['image/png'])
    } finally {
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })

  it('guards Remote Desktop Data Lane unavailable fallback by DATA_LANE_FEATURE and reports accurate routes', async () => {
    stubBrowserGlobals()
    const { PortRequestError } = await import('@shared/port-rpc')
    const { webApi } = await import('./api')

    const makeWelcome = (features: string[]): Welcome => ({
      type: 'welcome',
      protocol: 3,
      host: { name: 'Mac', platform: 'darwin', version: '0.1.85' },
      features,
      role: 'owner',
      device: { id: 'dev-1', name: 'Browser' },
      terminal: false,
      addresses: [],
    })

    // 1. Modern host with DATA_LANE_FEATURE returning unavailable must emit error, not fallback-rpc.
    const modernFake = createFakeLink(async () => null)
    modernFake.setState({ kind: 'connected', welcome: makeWelcome([DATA_LANE_FEATURE]) })
    const modernLane = {
      routeKind: null,
      directRouteKind: 'lan-direct',
      openStream: vi.fn(async () => {
        throw new PortRequestError({ code: 'unavailable', message: 'Host data lane closed' })
      }),
    } as unknown as WebDataLane
    const modernApi = webApi(modernFake.link, fakeSettings, {
      id: 'host-1',
      address: null,
      known: { name: 'Mac', deviceName: 'Chrome' },
      forget: async () => {},
      storage: null,
      dataLane: modernLane,
    })
    const modernMessages: unknown[] = []
    modernApi.remoteDesktop.openBinaryViewer!(null).onMessage((msg) => modernMessages.push(msg))
    await vi.waitFor(() => {
      expect(modernMessages).toEqual([
        { type: 'phase', phase: 'connecting' },
        { type: 'error', error: { code: 'unavailable', message: 'Host data lane closed' } },
      ])
    })

    // 2. Disconnected link returning unavailable must emit error, not fallback-rpc.
    const offlineFake = createFakeLink(async () => null)
    offlineFake.setState({ kind: 'reconnecting', reason: null, kept: false })
    const offlineLane = {
      routeKind: null,
      directRouteKind: 'own-relay',
      openStream: vi.fn(async () => {
        throw new PortRequestError({ code: 'unavailable', message: 'Web data lane closed' })
      }),
    } as unknown as WebDataLane
    const offlineApi = webApi(offlineFake.link, fakeSettings, {
      id: 'host-1',
      address: null,
      known: { name: 'Mac', deviceName: 'Chrome' },
      forget: async () => {},
      storage: null,
      dataLane: offlineLane,
    })
    const offlineMessages: unknown[] = []
    offlineApi.remoteDesktop.openBinaryViewer!(null).onMessage((msg) => offlineMessages.push(msg))
    await vi.waitFor(() => {
      expect(offlineMessages).toEqual([
        { type: 'phase', phase: 'connecting' },
        { type: 'error', error: { code: 'unavailable', message: 'Web data lane closed' } },
      ])
    })

    // 3. Connected legacy host without DATA_LANE_FEATURE falls back with configured directRouteKind.
    for (const directRouteKind of ['lan-direct', 'own-relay', 'direct'] as const) {
      const legacyFake = createFakeLink(async () => null)
      legacyFake.setState({ kind: 'connected', welcome: makeWelcome([]) })
      const legacyLane = {
        routeKind: null,
        directRouteKind,
        openStream: vi.fn(),
      } as unknown as WebDataLane
      const legacyApi = webApi(legacyFake.link, fakeSettings, {
        id: 'host-legacy',
        address: null,
        known: { name: 'Old Mac', deviceName: 'Chrome' },
        forget: async () => {},
        storage: null,
        dataLane: legacyLane,
      })
      const legacyMessages: unknown[] = []
      legacyApi.remoteDesktop.openBinaryViewer!(null).onMessage((msg) => legacyMessages.push(msg))
      await vi.waitFor(() => {
        expect(legacyMessages).toEqual([{ type: 'fallback-rpc', routeKind: directRouteKind }])
      })
      expect(legacyLane.openStream).not.toHaveBeenCalled()
    }

    // 4. Late-connected legacy host on unavailable catch falls back with accurate directRouteKind.
    const lateFake = createFakeLink(async () => null)
    lateFake.setState({ kind: 'connecting' })
    const lateLane = {
      routeKind: null,
      directRouteKind: 'own-relay',
      openStream: vi.fn(async () => {
        lateFake.setState({ kind: 'connected', welcome: makeWelcome([]) })
        throw new PortRequestError({
          code: 'unavailable',
          message: 'Host does not support binary data lanes',
        })
      }),
    } as unknown as WebDataLane
    const lateApi = webApi(lateFake.link, fakeSettings, {
      id: 'host-legacy',
      address: null,
      known: { name: 'Old Mac', deviceName: 'Chrome' },
      forget: async () => {},
      storage: null,
      dataLane: lateLane,
    })
    const lateMessages: unknown[] = []
    lateApi.remoteDesktop.openBinaryViewer!(null).onMessage((msg) => lateMessages.push(msg))
    await vi.waitFor(() => {
      expect(lateMessages).toEqual([
        { type: 'phase', phase: 'connecting' },
        { type: 'fallback-rpc', routeKind: 'own-relay' },
      ])
    })

    // 5. Hosted official-relay-only page never falls back to RPC.
    const hostedFake = createFakeLink(async () => null)
    hostedFake.setState({ kind: 'connected', welcome: makeWelcome([]) })
    const hostedLane = {
      routeKind: null,
      directRouteKind: null,
      openStream: vi.fn(async () => {
        throw new PortRequestError({ code: 'unavailable', message: 'P2P unavailable' })
      }),
    } as unknown as WebDataLane
    const hostedApi = webApi(hostedFake.link, fakeSettings, {
      id: 'host-legacy',
      address: null,
      known: { name: 'Old Mac', deviceName: 'Chrome' },
      forget: async () => {},
      storage: null,
      dataLane: hostedLane,
      officialRelayOnly: true,
    })
    const hostedMessages: unknown[] = []
    hostedApi.remoteDesktop.openBinaryViewer!(null).onMessage((msg) => hostedMessages.push(msg))
    await vi.waitFor(() => {
      expect(hostedMessages).toEqual([
        { type: 'phase', phase: 'p2p' },
        { type: 'error', error: { code: 'unavailable', message: 'P2P unavailable' } },
      ])
    })
  })

  it('confirms host update restart timing ("now" and "whenIdle") over HostAdmin RPC (#7105)', async () => {
    stubBrowserGlobals()
    const { isUpdateRestartError } = await import('@shared/updates')
    const { useWebHostStore } = await import('@renderer/stores/web-host')
    useWebHostStore.setState({ info: null, host: null })
    const { webApi } = await import('./api')

    const deviceId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const adminListeners = new Set<(event: unknown) => void>()
    const stateListeners = new Set<(state: LinkState) => void>()
    let currentState: LinkState = { kind: 'connecting' }
    let seq = 0
    const emitUpdate = (status: Record<string, unknown>) => {
      for (const listener of adminListeners) {
        listener({ type: 'updates.changed', status })
      }
    }

    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === 'host.info') {
        return {
          name: 'Kettu',
          version: '0.1.88',
          system: 'Linux',
          userDataPath: '/var/lib/kettu',
          isPackaged: true,
          sharing: false,
          updates: true,
          remoteUpdateFlow: true,
          remoteSwitch: false,
          remoteReset: true,
          thumbnails: false,
        }
      }
      if (method === 'updates.restart') {
        const requestId = `req-${++seq}`
        queueMicrotask(() =>
          emitUpdate({
            current: '0.1.88',
            mode: 'install',
            readOnly: false,
            updatedFrom: null,
            dismissed: null,
            restartWhenIdle: null,
            state: { kind: 'ready', version: '0.1.89' },
            phase: 'awaiting_confirmation',
            requestId,
            initiator: { kind: 'remote', deviceId, deviceName: 'Chrome' },
            confirmation: {
              requestId,
              version: '0.1.89',
              initiator: { kind: 'remote', deviceId, deviceName: 'Chrome' },
              busy: { sessions: 1, waitableSessions: 1, terminals: 0, unsavedFiles: 0 },
              choices: ['now', 'whenIdle', 'cancel'],
              requestedAt: 1_700_000_000_000,
            },
          }),
        )
        return {
          current: '0.1.88',
          mode: 'install',
          readOnly: false,
          updatedFrom: null,
          dismissed: null,
          restartWhenIdle: null,
          state: { kind: 'ready', version: '0.1.89' },
          phase: 'accepted',
          requestId,
          initiator: { kind: 'remote', deviceId, deviceName: 'Chrome' },
          confirmation: null,
        }
      }
      if (method === 'updates.confirm') {
        const { requestId, action } = params as { requestId: string; action: string }
        if (action === 'whenIdle') {
          return {
            current: '0.1.88',
            mode: 'install',
            readOnly: false,
            updatedFrom: null,
            dismissed: null,
            restartWhenIdle: { sessions: 1 },
            state: { kind: 'ready', version: '0.1.89' },
            phase: 'waiting_for_idle',
            requestId,
            initiator: { kind: 'remote', deviceId, deviceName: 'Chrome' },
            confirmation: null,
          }
        }
        return {
          current: '0.1.88',
          mode: 'install',
          readOnly: false,
          updatedFrom: null,
          dismissed: null,
          restartWhenIdle: null,
          state: { kind: 'ready', version: '0.1.89' },
          phase: 'restarting',
          requestId,
          initiator: { kind: 'remote', deviceId, deviceName: 'Chrome' },
          confirmation: null,
        }
      }
      if (method === 'updates.cancel') {
        return {
          current: '0.1.88',
          mode: 'install',
          readOnly: false,
          updatedFrom: null,
          dismissed: null,
          restartWhenIdle: null,
          state: { kind: 'ready', version: '0.1.89' },
          phase: 'cancelled',
          confirmation: null,
        }
      }
      return null
    })

    const link = {
      get state(): LinkState {
        return currentState
      },
      request,
      send: vi.fn(),
      wake: vi.fn(),
      onState: (listener: (state: LinkState) => void) => {
        stateListeners.add(listener)
        return () => stateListeners.delete(listener)
      },
      onMessage: () => () => {},
      onAdminEvent: (listener: (event: unknown) => void) => {
        adminListeners.add(listener)
        return () => adminListeners.delete(listener)
      },
      onHostEvent: () => () => {},
      onTerminalEvent: () => () => {},
      onDeviceEvent: () => () => {},
      onRemoteDesktopEvent: () => () => {},
    } as unknown as HostLink

    const api = webApi(link, fakeSettings, {
      id: 'host-daemon',
      address: null,
      known: { name: 'Linux Daemon', deviceName: 'Chrome' },
      forget: async () => {},
      storage: null,
    })

    currentState = {
      kind: 'connected',
      welcome: {
        type: 'welcome',
        protocol: 3,
        host: { name: 'Linux Daemon', platform: 'linux', version: '0.1.88' },
        features: [],
        role: 'owner',
        device: { id: deviceId, name: 'Chrome' },
        terminal: true,
        addresses: [],
      },
    }
    for (const listener of stateListeners) listener(currentState)
    await vi.waitFor(() => {
      expect(useWebHostStore.getState().info?.remoteUpdateFlow).toBe(true)
    })

    const observedPhases: Array<string | undefined> = []
    api.updates.onChanged((status) => observedPhases.push(status.phase))

    // 1. "Restart when finished" relays updates.restart -> awaiting_confirmation -> updates.confirm('whenIdle').
    await expect(api.updates.restartWhenIdle()).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledWith('updates.restart', undefined)
    expect(request).toHaveBeenCalledWith('updates.confirm', {
      requestId: 'req-1',
      action: 'whenIdle',
    })
    expect(observedPhases.at(-1)).toBe('waiting_for_idle')

    // 2. "Don't wait" cancels waiting_for_idle via updates.cancel.
    await expect(api.updates.cancelRestartWhenIdle()).resolves.toBeUndefined()
    expect(observedPhases.at(-1)).toBe('cancelled')

    // 3. "Restart now" relays updates.restart -> awaiting_confirmation -> updates.confirm('now').
    await expect(api.updates.restartConfirmed()).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledWith('updates.confirm', {
      requestId: 'req-2',
      action: 'now',
    })
    expect(observedPhases.at(-1)).toBe('restarting')

    // 4. Older host without remoteUpdateFlow rejects restartWhenIdle cleanly before calling updates.restart.
    useWebHostStore.setState({ info: null, host: null })
    const legacyFake = createFakeLink(async (method) => {
      if (method === 'host.info') {
        return {
          name: 'Kettu',
          version: '0.1.70',
          system: 'Linux',
          userDataPath: '/var/lib/kettu',
          isPackaged: true,
          sharing: false,
          updates: true,
          remoteSwitch: false,
          remoteReset: true,
          thumbnails: false,
        }
      }
      throw new Error(`unexpected ${method}`)
    })
    const legacyApi = webApi(legacyFake.link, fakeSettings, {
      id: 'host-legacy',
      address: null,
      known: { name: 'Old Daemon', deviceName: 'Chrome' },
      forget: async () => {},
      storage: null,
    })
    const err = await legacyApi.updates.restartWhenIdle().catch((e: unknown) => e)
    expect(isUpdateRestartError(err, 'when_idle_unsupported')).toBe(true)
    expect(legacyFake.request).toHaveBeenCalledWith('host.info', undefined)
    expect(legacyFake.request).not.toHaveBeenCalledWith('updates.restart', undefined)
  })

  it('still plays sound when browser Notification constructor throws on attention events', async () => {
    const playWebNotificationSound = vi.fn(async () => true)
    vi.doMock('@renderer/lib/notification-sound', () => ({
      playWebAudioBytes: vi.fn(async () => false),
      playWebNotificationSound,
    }))
    stubBrowserGlobals()
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      title: 'Kettu',
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
    const ThrowingNotification = function () {
      throw new TypeError('Notification constructor cannot be used in this context')
    }
    Object.defineProperty(ThrowingNotification, 'permission', { value: 'granted' })
    vi.stubGlobal('Notification', ThrowingNotification)
    vi.stubGlobal('window', {
      isSecureContext: true,
      Notification: ThrowingNotification,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      location: { href: 'https://app.kettu.sh/', protocol: 'https:' },
    })

    const { webApi } = await import('./api')
    const adminListeners = new Set<(event: unknown) => void>()
    const link = {
      state: { kind: 'connecting' } as LinkState,
      request: vi.fn(async () => null),
      send: vi.fn(),
      wake: vi.fn(),
      onState: () => () => {},
      onMessage: () => () => {},
      onAdminEvent: (listener: (event: unknown) => void) => {
        adminListeners.add(listener)
        return () => adminListeners.delete(listener)
      },
      onHostEvent: () => () => {},
      onTerminalEvent: () => () => {},
      onDeviceEvent: () => () => {},
      onRemoteDesktopEvent: () => () => {},
    } as unknown as HostLink

    const soundSettings = {
      ...fakeSettings,
      current: vi.fn(() => ({
        ...DEFAULT_SETTINGS,
        notifications: {
          ...DEFAULT_SETTINGS.notifications,
          sound: true,
          soundTiming: 'unfocused' as const,
        },
      })),
    } as unknown as WebSettings

    webApi(link, soundSettings, {
      id: 'host-1',
      address: null,
      known: { name: 'Mac', deviceName: 'iPad' },
      forget: async () => {},
      storage: null,
    })

    expect(() => {
      for (const listener of adminListeners) {
        listener({
          type: 'attention',
          attention: {
            kind: 'permission',
            sessionId: 'sess-ios',
            title: 'Needs approval',
            body: 'Allow command',
          },
        })
      }
    }).not.toThrow()

    await vi.waitFor(() => {
      expect(playWebNotificationSound).toHaveBeenCalledTimes(1)
    })
  })

  it('includes the relay host id in service-worker attention notification click data for own and pooled hosts', async () => {
    stubBrowserGlobals()
    const showNotification = vi.fn<(title: string, options?: NotificationOptions) => Promise<void>>(
      async () => undefined,
    )
    vi.stubGlobal('navigator', {
      platform: 'MacIntel',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0',
      languages: ['en-US'],
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ showNotification })),
      },
    })
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      title: 'Kettu',
      hasFocus: () => false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
    const FakeNotification = vi.fn()
    Object.defineProperty(FakeNotification, 'permission', { value: 'granted' })
    vi.stubGlobal('Notification', FakeNotification)
    vi.stubGlobal('window', {
      isSecureContext: true,
      Notification: FakeNotification,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      focus: vi.fn(),
      location: { href: 'https://app.kettu.sh/', protocol: 'https:' },
    })

    const { webApi } = await import('./api')
    const adminListeners = new Set<(event: unknown) => void>()
    const poolAttentionListeners = new Set<(hostId: string, attention: unknown) => void>()
    const link = {
      state: { kind: 'connecting' } as LinkState,
      request: vi.fn(async () => null),
      send: vi.fn(),
      wake: vi.fn(),
      onState: () => () => {},
      onMessage: () => () => {},
      onAdminEvent: (listener: (event: unknown) => void) => {
        adminListeners.add(listener)
        return () => adminListeners.delete(listener)
      },
      onHostEvent: () => () => {},
      onTerminalEvent: () => () => {},
      onDeviceEvent: () => () => {},
      onRemoteDesktopEvent: () => () => {},
    } as unknown as HostLink

    const pool = {
      onAttention: (listener: (hostId: string, attention: unknown) => void) => {
        poolAttentionListeners.add(listener)
        return () => poolAttentionListeners.delete(listener)
      },
      nameOf: () => 'Studio',
      relayIdOf: (hostId: string) => (hostId === 'peer-host-id' ? 'relay-peer' : null),
    }

    webApi(link, fakeSettings, {
      id: 'host-1',
      address: null,
      known: { name: 'Mac', deviceName: 'Safari' },
      forget: async () => {},
      storage: null,
      push: { active: false, host: 'relay-own', onOpen: () => () => {} } as never,
      pool: pool as never,
    })

    for (const listener of adminListeners) {
      listener({
        type: 'attention',
        attention: {
          kind: 'permission',
          sessionId: 'sess-own',
          title: 'Own notice',
          body: 'Approve own',
        },
      })
    }
    await vi.waitFor(() => expect(showNotification).toHaveBeenCalledTimes(1))
    expect(showNotification.mock.calls[0]?.[1]).toMatchObject({
      tag: 'sess-own',
      data: {
        type: 'kettu-notification-click',
        host: 'relay-own',
        command: { kind: 'open-session', sessionId: 'sess-own' },
      },
    })

    for (const listener of poolAttentionListeners) {
      listener('peer-host-id', {
        kind: 'permission',
        sessionId: 'sess-peer',
        title: 'Peer notice',
        body: 'Approve peer',
      })
    }
    await vi.waitFor(() => expect(showNotification).toHaveBeenCalledTimes(2))
    expect(showNotification.mock.calls[1]?.[1]).toMatchObject({
      tag: 'peer-host-id:sess-peer',
      data: {
        type: 'kettu-notification-click',
        host: 'relay-peer',
        command: { kind: 'open-session', sessionId: 'sess-peer' },
      },
    })
  })
})
