import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { normalizeReleaseVersion, releaseUrl } from '@shared/updates'
import type { AppStateStore } from './app-state'

class FakeAutoUpdater extends EventEmitter {
  logger: unknown = null
  allowPrerelease = false
  allowDowngrade = false
  autoDownload = true
  autoInstallOnAppQuit = true
  disableDifferentialDownload = false
  disableWebInstaller = false
  netSession = { setProxy: vi.fn(async () => {}) }
  setFeedURL = vi.fn()
  checkForUpdates = vi.fn(async () => ({
    isUpdateAvailable: false,
    updateInfo: { version: '0.1.34', files: [] },
  }))
  downloadUpdate = vi.fn(async () => [])
  quitAndInstall = vi.fn()
}

const mockState = vi.hoisted(() => ({
  autoUpdater: null as FakeAutoUpdater | null,
}))

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  return {
    app: {
      isPackaged: true,
      getVersion: () => '0.1.34',
      getPath: () => '/tmp/kettu-test',
      quit: vi.fn(),
      commandLine: {
        hasSwitch: () => false,
        getSwitchValue: () => '',
      },
    },
    autoUpdater: new Emitter(),
    shell: {
      openPath: vi.fn(async () => ''),
    },
  }
})

vi.mock('./auto-updater', () => ({
  loadAutoUpdater: async () => ({
    autoUpdater: mockState.autoUpdater!,
    CancellationToken: class {},
    Provider: class {},
  }),
}))

vi.mock('./update-provider', () => ({
  sourcesProvider: () => class {},
}))

vi.mock('./update-http', () => ({
  guardUpdaterHttpExecutor: vi.fn(),
}))

vi.mock('./events', () => ({
  broadcast: vi.fn(),
}))

vi.stubEnv('MAIN_VITE_UPDATE_MODE', 'install')
vi.stubEnv('APPIMAGE', '/tmp/Kettu.AppImage')

const { Updater } = await import('./updater')
const { HostAdmin } = await import('./host-admin')

function makeAppState(): AppStateStore {
  return {
    get: () => ({
      lastRunVersion: '0.1.34',
      dismissedUpdate: null,
      updateAfterMove: null,
      updateSources: null,
      notifiedUpdate: null,
      askedClients: [],
    }),
    update: vi.fn(),
  } as unknown as AppStateStore
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function createUpdater(fetchReleaseNotes?: (url: string, init: RequestInit) => Promise<Response>) {
  return new Updater({
    appState: makeAppState(),
    settings: () => DEFAULT_SETTINGS,
    requestRestart: () => true,
    waitableSessions: async () => 0,
    requestMove: vi.fn(),
    fetchReleaseNotes,
  })
}

describe('normalizeReleaseVersion', () => {
  it('accepts clean semver versions with or without leading v', () => {
    expect(normalizeReleaseVersion('0.1.35')).toBe('0.1.35')
    expect(normalizeReleaseVersion('v0.1.35')).toBe('0.1.35')
    expect(normalizeReleaseVersion('  V1.2.3-beta.1  ')).toBe('1.2.3-beta.1')
  })

  it.each([
    '',
    '   ',
    null,
    undefined,
    123,
    '../0.1.35',
    '0.1.35/../../secret',
    '0.1.35?foo=1',
    '0.1.35#frag',
    '0.1.35..1',
    'latest',
    '0.1',
    '0.1.35\n',
    `0.1.${'1'.repeat(70)}`,
  ])('rejects invalid version input %j', (bad) => {
    expect(normalizeReleaseVersion(bad)).toBeNull()
  })
})

describe('Updater.releaseNotes', () => {
  beforeEach(() => {
    mockState.autoUpdater = new FakeAutoUpdater()
  })

  it('rejects invalid versions before issuing any network request', async () => {
    const fetcher = vi.fn(async () => jsonResponse({}))
    const updater = createUpdater(fetcher)

    await expect(updater.releaseNotes('../etc/passwd')).rejects.toThrow()
    await expect(updater.releaseNotes('0.1.35?token=abc')).rejects.toThrow()
    await expect(updater.releaseNotes('')).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('reuses Markdown releaseNotes captured from update-downloaded without fetching GitHub', async () => {
    const fetcher = vi.fn(async () => jsonResponse({}))
    const updater = createUpdater(fetcher)

    await updater.check()
    mockState.autoUpdater!.emit('update-downloaded', {
      version: '0.1.35',
      releaseDate: '2026-11-28T10:00:00Z',
      releaseNotes:
        '### Highlights\n\n- **In-app release notes**: Read updates inside Kettu (#3062)',
    })

    const notes = await updater.releaseNotes('v0.1.35')
    expect(fetcher).not.toHaveBeenCalled()
    expect(notes).toEqual({
      version: '0.1.35',
      publishedAt: '2026-11-28T10:00:00Z',
      body: '### Highlights\n\n- **In-app release notes**: Read updates inside Kettu (#3062)',
      htmlUrl: releaseUrl('0.1.35'),
    })
  })

  it('skips HTML-fragment updater releaseNotes and fetches clean Markdown from GitHub Releases API', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        tag_name: 'v0.1.35',
        published_at: '2026-11-28T12:00:00Z',
        html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.35',
        body: '### Highlights\n\n- **Modal notes**: Clean Markdown (#3062)',
      }),
    )
    const updater = createUpdater(fetcher)

    await updater.check()
    mockState.autoUpdater!.emit('update-downloaded', {
      version: '0.1.35',
      releaseNotes: '<h2>What changed</h2><ul><li>HTML snippet</li></ul>',
    })

    const notes = await updater.releaseNotes('0.1.35')
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(notes.body).toBe('### Highlights\n\n- **Modal notes**: Clean Markdown (#3062)')
    expect(notes.publishedAt).toBe('2026-11-28T12:00:00Z')
  })

  it('fetches from GitHub Releases API, validates html_url, caches per version, and deduplicates concurrent requests', async () => {
    let resolveFetch!: (response: Response) => void
    const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    )
    const updater = createUpdater(fetcher)

    const p1 = updater.releaseNotes('0.1.35')
    const p2 = updater.releaseNotes('v0.1.35')
    expect(fetcher).toHaveBeenCalledTimes(1)
    const [calledUrl, calledInit] = fetcher.mock.calls[0]!
    expect(calledUrl).toBe('https://api.github.com/repos/KettuAI/Kettu/releases/tags/v0.1.35')
    expect((calledInit.headers as Record<string, string>).Accept).toBe(
      'application/vnd.github+json',
    )

    resolveFetch(
      jsonResponse({
        published_at: '2026-11-28T08:30:00Z',
        // Untrusted URL must fall back to canonical Kettu release URL.
        html_url: 'https://evil.example/releases/v0.1.35',
        body: '### Fixes\n\n- **Fix crash**: Prevent null dereference (#3120)',
      }),
    )

    const [first, second] = await Promise.all([p1, p2])
    expect(first).toEqual({
      version: '0.1.35',
      publishedAt: '2026-11-28T08:30:00Z',
      body: '### Fixes\n\n- **Fix crash**: Prevent null dereference (#3120)',
      htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.35',
    })
    expect(second).toEqual(first)

    // Subsequent call serves directly from memory cache.
    const third = await updater.releaseNotes('0.1.35')
    expect(third).toEqual(first)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('reports clear errors on 404, rate limit, timeout, and network failures without caching failures', async () => {
    const fetcher = vi
      .fn<(_url: string, _init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(jsonResponse({ message: 'Not Found' }, 404))
      .mockResolvedValueOnce(jsonResponse({ message: 'API rate limit exceeded' }, 403))
      .mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))
      .mockResolvedValueOnce(
        jsonResponse({
          published_at: '2026-11-28T09:00:00Z',
          html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.36',
          body: 'Recovered body',
        }),
      )

    const updater = createUpdater(fetcher)

    await expect(updater.releaseNotes('0.1.36')).rejects.toThrow(/0\.1\.36|404|not found|未找到/i)
    await expect(updater.releaseNotes('0.1.36')).rejects.toThrow(/403|rate limit|频率受限/i)
    await expect(updater.releaseNotes('0.1.36')).rejects.toThrow(/timed out|超时/i)

    // Retry succeeds because failed attempts are never cached.
    const recovered = await updater.releaseNotes('0.1.36')
    expect(recovered.body).toBe('Recovered body')
    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it('exposes updates.releaseNotes over HostAdmin with strict parameter validation', async () => {
    const updater = createUpdater(async () =>
      jsonResponse({
        published_at: '2026-11-28T10:00:00Z',
        html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.35',
        body: 'Remote host notes',
      }),
    )
    const admin = new HostAdmin({
      settings: { get: () => DEFAULT_SETTINGS, update: vi.fn() } as never,
      agentFolders: {} as never,
      platform: 'darwin',
      remote: {} as never,
      remoteStatus: () => ({ state: 'off', devices: [], online: [] }) as never,
      info: async () => ({}) as never,
      restart: vi.fn(),
      sharing: null,
      updates: updater,
      themes: {} as never,
      marketKeys: {} as never,
      thumbnail: null,
      png: null,
      send: vi.fn(),
    })

    const deviceId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const bad = await admin.answer(deviceId, 'updates.releaseNotes', { version: '../bad' })
    expect(bad).toMatchObject({ error: { code: 'invalid_params' } })

    const ok = await admin.answer(deviceId, 'updates.releaseNotes', { version: '0.1.35' })
    expect(ok).toEqual({
      result: {
        version: '0.1.35',
        publishedAt: '2026-11-28T10:00:00Z',
        body: 'Remote host notes',
        htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.35',
      },
    })
  })
})
