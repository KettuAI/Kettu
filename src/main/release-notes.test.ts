import { generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import { normalizeReleaseVersion, releaseUrl } from '@shared/updates'
import type { AppStateStore } from './app-state'
import { ReleaseNotesCache, RELEASE_NOTES_CACHE_FILE } from './release-notes-cache'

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
  releaseKeys: [] as string[],
  userDataDir: '/tmp/kettu-test',
}))

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  return {
    app: {
      isPackaged: true,
      getVersion: () => '0.1.34',
      getPath: () => mockState.userDataDir,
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

vi.mock('./update-sources', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./update-sources')>()
  return {
    ...actual,
    verifyUpdateFile: (name: string, file: Uint8Array, signature: Uint8Array) =>
      actual.verifyUpdateFile(name, file, signature, mockState.releaseKeys),
  }
})

vi.stubEnv('MAIN_VITE_UPDATE_MODE', 'install')
vi.stubEnv('APPIMAGE', '/tmp/Kettu.AppImage')

const releaseKeyPair = generateKeyPairSync('ed25519')
mockState.releaseKeys.push(
  Buffer.from(releaseKeyPair.publicKey.export({ format: 'jwk' }).x!, 'base64url').toString(
    'base64',
  ),
)

const { Updater } = await import('./updater')
const { HostAdmin } = await import('./host-admin')

const GITHUB_ONLY_SETTINGS: SettingsFile = {
  ...DEFAULT_SETTINGS,
  updates: { ...DEFAULT_SETTINGS.updates, source: 'github' },
}

const CLOUD_OFF_SETTINGS: SettingsFile = {
  ...DEFAULT_SETTINGS,
  cloud: { enabled: false },
  updates: { ...DEFAULT_SETTINGS.updates, source: 'auto' },
}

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

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  })
}

function textResponse(body: string | Uint8Array, status = 200): Response {
  const payload = typeof body === 'string' ? body : new Uint8Array(body)
  return new Response(payload, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}

function buildSignedManifest(params: {
  name: string
  version: string
  releaseNotes?: string
  releaseDate?: string
  tamperSignature?: boolean
}): { manifest: Buffer; signature: Buffer } {
  const lines = [`version: ${params.version}`, 'files:', '  - url: Kettu.zip', '    sha512: c2hh']
  if (params.releaseDate) {
    lines.push(`releaseDate: '${params.releaseDate}'`)
  }
  if (params.releaseNotes !== undefined) {
    lines.push('releaseNotes: |')
    for (const line of params.releaseNotes.split('\n')) {
      lines.push(`  ${line}`)
    }
  }
  const manifest = Buffer.from(`${lines.join('\n')}\n`, 'utf8')
  const message = Buffer.concat([Buffer.from(`${params.name}\n`, 'utf8'), manifest])
  const sigBytes = sign(null, message, releaseKeyPair.privateKey)
  if (params.tamperSignature) sigBytes[0] ^= 0xff
  const signature = Buffer.from(`${sigBytes.toString('base64')}\n`, 'utf8')
  return { manifest, signature }
}

let tempDirs: string[] = []
let updatersToFlush: InstanceType<typeof Updater>[] = []

async function makeTempCachePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-release-notes-'))
  tempDirs.push(dir)
  mockState.userDataDir = dir
  return join(dir, RELEASE_NOTES_CACHE_FILE)
}

function createUpdater(options: {
  fetchReleaseNotes?: (url: string, init: RequestInit) => Promise<Response>
  cachePath: string
  settings?: SettingsFile
  platform?: 'darwin' | 'win32' | 'linux'
  arch?: string
  now?: () => number
}) {
  const updater = new Updater({
    appState: makeAppState(),
    settings: () => options.settings ?? DEFAULT_SETTINGS,
    requestRestart: () => true,
    waitableSessions: async () => 0,
    requestMove: vi.fn(),
    fetchReleaseNotes: options.fetchReleaseNotes,
    releaseNotesCachePath: options.cachePath,
    platform: options.platform ?? 'darwin',
    arch: options.arch ?? 'arm64',
    now: options.now,
  })
  updatersToFlush.push(updater)
  return updater
}

afterEach(async () => {
  await Promise.all(updatersToFlush.map((u) => u.flush().catch(() => undefined)))
  updatersToFlush = []
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
  tempDirs = []
})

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

describe('ReleaseNotesCache', () => {
  it('bounds persisted entries to the configured LRU limit and survives reload', async () => {
    const cachePath = await makeTempCachePath()
    let clock = 1_700_000_000_000
    const writer = new ReleaseNotesCache(cachePath, { limit: 20, now: () => clock++ })

    for (let i = 1; i <= 25; i++) {
      await writer.set({
        version: `0.1.${i}`,
        publishedAt: `2026-11-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,
        body: `Release notes for 0.1.${i}`,
        htmlUrl: releaseUrl(`0.1.${i}`),
        etag: `"etag-${i}"`,
        source: 'github',
      })
    }
    await writer.flush()

    const reader = new ReleaseNotesCache(cachePath, { limit: 20 })
    expect(await reader.get('0.1.1')).toBeUndefined()
    expect(await reader.get('0.1.5')).toBeUndefined()
    expect(await reader.get('0.1.6')).toMatchObject({
      version: '0.1.6',
      body: 'Release notes for 0.1.6',
      etag: '"etag-6"',
    })
    expect(await reader.get('0.1.25')).toMatchObject({
      version: '0.1.25',
      body: 'Release notes for 0.1.25',
      etag: '"etag-25"',
    })

    const raw = JSON.parse(await readFile(cachePath, 'utf8')) as {
      version: number
      entries: { version: string }[]
    }
    expect(raw.version).toBe(1)
    expect(raw.entries).toHaveLength(20)
  })

  it('tolerates corrupt cache files and skips malformed entries while keeping valid ones', async () => {
    const cachePath = await makeTempCachePath()
    await writeFile(cachePath, '{not valid json', 'utf8')

    const broken = new ReleaseNotesCache(cachePath)
    expect(await broken.get('0.1.37')).toBeUndefined()

    await broken.set({
      version: '0.1.37',
      publishedAt: '2026-11-29T00:00:00Z',
      body: 'Recovered entry',
      htmlUrl: releaseUrl('0.1.37'),
      etag: null,
      source: 'manifest',
    })
    await broken.flush()

    const recovered = new ReleaseNotesCache(cachePath)
    expect(await recovered.get('0.1.37')).toMatchObject({
      version: '0.1.37',
      body: 'Recovered entry',
    })

    // Mixed valid and invalid entries in the JSON array.
    await writeFile(
      cachePath,
      JSON.stringify({
        version: 1,
        entries: [
          { version: '../bad', body: 'bad' },
          { version: '0.1.38', body: 123 },
          {
            version: '0.1.39',
            publishedAt: '2026-11-29T01:00:00Z',
            body: 'Valid body',
            htmlUrl: 'https://evil.example/releases/v0.1.39',
            etag: 'W/"ok"\r\nX-Injected: 1',
            source: 'github',
            updatedAt: 1000,
          },
        ],
      }),
      'utf8',
    )

    const partial = new ReleaseNotesCache(cachePath)
    const entry = await partial.get('0.1.39')
    expect(entry).toMatchObject({
      version: '0.1.39',
      body: 'Valid body',
      htmlUrl: releaseUrl('0.1.39'),
      etag: null,
    })
  })

  it('does not overwrite in-session writes when an initial disk load finishes afterwards', async () => {
    const cachePath = await makeTempCachePath()
    await writeFile(
      cachePath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            version: '0.1.36',
            publishedAt: '2026-11-28T00:00:00Z',
            body: 'Old 0.1.36 body',
            htmlUrl: releaseUrl('0.1.36'),
            etag: '"etag-36"',
            source: 'github',
            updatedAt: 100,
          },
          {
            version: '0.1.37',
            publishedAt: '2026-11-29T00:00:00Z',
            body: 'Disk 0.1.37 body',
            htmlUrl: releaseUrl('0.1.37'),
            etag: null,
            source: 'manifest',
            updatedAt: 200,
          },
        ],
      }),
      'utf8',
    )

    const cache = new ReleaseNotesCache(cachePath)
    // Write before calling load().
    await cache.set({
      version: '0.1.37',
      publishedAt: null,
      body: 'Newer 0.1.37 body',
      htmlUrl: releaseUrl('0.1.37'),
      etag: null,
      source: 'manifest',
    })
    await cache.flush()

    const reloaded = new ReleaseNotesCache(cachePath)
    expect(await reloaded.get('0.1.36')).toMatchObject({ body: 'Old 0.1.36 body' })
    expect(await reloaded.get('0.1.37')).toMatchObject({
      body: 'Newer 0.1.37 body',
      publishedAt: '2026-11-29T00:00:00Z',
    })
  })
})

describe('Updater.releaseNotes', () => {
  beforeEach(() => {
    mockState.autoUpdater = new FakeAutoUpdater()
  })

  it('rejects invalid versions before issuing any network request', async () => {
    const cachePath = await makeTempCachePath()
    const fetcher = vi.fn(async () => jsonResponse({}))
    const updater = createUpdater({ fetchReleaseNotes: fetcher, cachePath })

    await expect(updater.releaseNotes('../etc/passwd')).rejects.toThrow()
    await expect(updater.releaseNotes('0.1.35?token=abc')).rejects.toThrow()
    await expect(updater.releaseNotes('')).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('persists manifest releaseNotes from update-downloaded across a simulated restart without hitting GitHub API', async () => {
    const cachePath = await makeTempCachePath()
    const firstFetcher = vi.fn(async () => jsonResponse({ message: 'rate limit' }, 403))
    const beforeRestart = createUpdater({ fetchReleaseNotes: firstFetcher, cachePath })

    await beforeRestart.check()
    mockState.autoUpdater!.emit('update-downloaded', {
      version: '0.1.37',
      releaseDate: '2026-11-29T10:00:00Z',
      releaseNotes:
        '### Highlights\n\n- **In-app release notes**: Read updates inside Kettu (#3062)',
    })
    await beforeRestart.flush()

    // Simulate restarting into 0.1.37 with a fresh Updater instance while GitHub API is rate-limited.
    const afterRestartFetcher = vi.fn(async () =>
      jsonResponse({ message: 'API rate limit exceeded' }, 403),
    )
    const afterRestart = createUpdater({ fetchReleaseNotes: afterRestartFetcher, cachePath })

    const notes = await afterRestart.releaseNotes('v0.1.37')
    expect(firstFetcher).not.toHaveBeenCalled()
    expect(afterRestartFetcher).not.toHaveBeenCalled()
    expect(notes).toEqual({
      version: '0.1.37',
      publishedAt: '2026-11-29T10:00:00Z',
      body: '### Highlights\n\n- **In-app release notes**: Read updates inside Kettu (#3062)',
      htmlUrl: releaseUrl('0.1.37'),
    })
  })

  it('persists manifest releaseNotes captured from update-not-available as well', async () => {
    const cachePath = await makeTempCachePath()
    const fetcher = vi.fn(async () => jsonResponse({ message: 'rate limit' }, 403))
    const first = createUpdater({ fetchReleaseNotes: fetcher, cachePath })

    await first.check()
    mockState.autoUpdater!.emit('update-not-available', {
      version: '0.1.34',
      releaseDate: '2026-11-28T08:00:00Z',
      releaseNotes: '### Fixes\n\n- **Stability**: Current version notes',
    })
    await first.flush()

    const restarted = createUpdater({ fetchReleaseNotes: fetcher, cachePath })
    const notes = await restarted.releaseNotes('0.1.34')
    expect(fetcher).not.toHaveBeenCalled()
    expect(notes.body).toBe('### Fixes\n\n- **Stability**: Current version notes')
    expect(notes.publishedAt).toBe('2026-11-28T08:00:00Z')
  })

  it('fetches signed releaseNotes from download.kettu.sh before calling GitHub API in auto mode', async () => {
    const cachePath = await makeTempCachePath()
    const signed = buildSignedManifest({
      name: 'latest-mac.yml',
      version: '0.1.37',
      releaseDate: '2026-11-29T09:00:00Z',
      releaseNotes: '### Highlights\n\n- **Mirror notes**: Loaded from signed manifest',
    })
    const requestedUrls: string[] = []
    const fetcher = vi.fn(async (url: string) => {
      requestedUrls.push(url)
      if (url === 'https://download.kettu.sh/download/v0.1.37/latest-mac.yml') {
        return textResponse(signed.manifest)
      }
      if (url === 'https://download.kettu.sh/download/v0.1.37/latest-mac.yml.sig') {
        return textResponse(signed.signature)
      }
      return jsonResponse({ message: 'API rate limit exceeded' }, 403)
    })

    const updater = createUpdater({
      fetchReleaseNotes: fetcher,
      cachePath,
      platform: 'darwin',
      arch: 'arm64',
    })
    const notes = await updater.releaseNotes('0.1.37')
    expect(notes).toEqual({
      version: '0.1.37',
      publishedAt: '2026-11-29T09:00:00Z',
      body: '### Highlights\n\n- **Mirror notes**: Loaded from signed manifest',
      htmlUrl: releaseUrl('0.1.37'),
    })
    expect(requestedUrls).toEqual([
      'https://download.kettu.sh/download/v0.1.37/latest-mac.yml',
      'https://download.kettu.sh/download/v0.1.37/latest-mac.yml.sig',
    ])

    // Persisted from the mirror manifest so a restart does not hit the network again.
    const afterRestart = createUpdater({
      fetchReleaseNotes: vi.fn(async () => jsonResponse({ message: 'offline' }, 503)),
      cachePath,
    })
    const persisted = await afterRestart.releaseNotes('0.1.37')
    expect(persisted).toEqual(notes)
  })

  it('rejects tampered or version-mismatched mirror manifests and falls back to GitHub API', async () => {
    for (const mode of ['tampered', 'mismatch'] as const) {
      const cachePath = await makeTempCachePath()
      const badManifest = buildSignedManifest({
        name: 'latest-linux-arm64.yml',
        version: mode === 'mismatch' ? '0.1.36' : '0.1.37',
        releaseNotes: 'Untrusted notes',
        tamperSignature: mode === 'tampered',
      })
      const fetcher = vi.fn(async (url: string) => {
        if (url === 'https://download.kettu.sh/download/v0.1.37/latest-linux-arm64.yml') {
          return textResponse(badManifest.manifest)
        }
        if (url === 'https://download.kettu.sh/download/v0.1.37/latest-linux-arm64.yml.sig') {
          return textResponse(badManifest.signature)
        }
        if (url === 'https://api.github.com/repos/KettuAI/Kettu/releases/tags/v0.1.37') {
          return jsonResponse({
            published_at: '2026-11-29T10:00:00Z',
            html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.37',
            body: 'Verified from GitHub API',
          })
        }
        return textResponse('Not found', 404)
      })

      const updater = createUpdater({
        fetchReleaseNotes: fetcher,
        cachePath,
        platform: 'linux',
        arch: 'arm64',
      })
      const notes = await updater.releaseNotes('0.1.37')
      expect(notes.body).toBe('Verified from GitHub API')
    }
  })

  it('respects GitHub-only and cloud-disabled settings and falls back to signed GitHub release manifest on API 403/429', async () => {
    for (const settings of [GITHUB_ONLY_SETTINGS, CLOUD_OFF_SETTINGS]) {
      const cachePath = await makeTempCachePath()
      const signed = buildSignedManifest({
        name: 'latest.yml',
        version: '0.1.37',
        releaseDate: '2026-11-29T11:00:00Z',
        releaseNotes: '### Fixes\n\n- **Rate-limit fallback**: Served from GitHub release asset',
      })
      const requestedUrls: string[] = []
      const fetcher = vi.fn(async (url: string) => {
        requestedUrls.push(url)
        if (url === 'https://api.github.com/repos/KettuAI/Kettu/releases/tags/v0.1.37') {
          return jsonResponse({ message: 'API rate limit exceeded' }, 403)
        }
        if (url === 'https://github.com/KettuAI/Kettu/releases/download/v0.1.37/latest.yml') {
          return textResponse(signed.manifest)
        }
        if (url === 'https://github.com/KettuAI/Kettu/releases/download/v0.1.37/latest.yml.sig') {
          return textResponse(signed.signature)
        }
        return textResponse('Not found', 404)
      })

      const updater = createUpdater({
        fetchReleaseNotes: fetcher,
        cachePath,
        settings,
        platform: 'win32',
        arch: 'x64',
      })
      const notes = await updater.releaseNotes('0.1.37')
      expect(notes.body).toBe(
        '### Fixes\n\n- **Rate-limit fallback**: Served from GitHub release asset',
      )
      expect(requestedUrls.some((url) => url.includes('download.kettu.sh'))).toBe(false)
      expect(requestedUrls).toEqual([
        'https://api.github.com/repos/KettuAI/Kettu/releases/tags/v0.1.37',
        'https://github.com/KettuAI/Kettu/releases/download/v0.1.37/latest.yml',
        'https://github.com/KettuAI/Kettu/releases/download/v0.1.37/latest.yml.sig',
      ])
    }
  })

  it('sends If-None-Match ETag on revalidation, reuses cached notes on 304, and falls back to persisted cache on 403/429', async () => {
    const cachePath = await makeTempCachePath()
    let now = 1_700_000_000_000
    const initialFetcher = vi.fn(async (url: string) => {
      if (url === 'https://api.github.com/repos/KettuAI/Kettu/releases/tags/v0.1.36') {
        return jsonResponse(
          {
            published_at: '2026-11-28T12:00:00Z',
            html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.36',
            body: 'Initial GitHub API notes',
          },
          200,
          { ETag: 'W/"release-36-v1"' },
        )
      }
      return textResponse('Not found', 404)
    })

    const first = createUpdater({
      fetchReleaseNotes: initialFetcher,
      cachePath,
      settings: GITHUB_ONLY_SETTINGS,
      now: () => now,
    })
    const initial = await first.releaseNotes('0.1.36')
    expect(initial.body).toBe('Initial GitHub API notes')
    await first.flush()

    // Restart within the 24h window: served immediately from disk without hitting GitHub.
    const withinWindowFetcher = vi.fn(async () => jsonResponse({}, 500))
    const withinWindow = createUpdater({
      fetchReleaseNotes: withinWindowFetcher,
      cachePath,
      settings: GITHUB_ONLY_SETTINGS,
      now: () => now + 60_000,
    })
    expect(await withinWindow.releaseNotes('0.1.36')).toEqual(initial)
    expect(withinWindowFetcher).not.toHaveBeenCalled()

    // Advance past 24h: conditional request sends If-None-Match and reuses cached notes on 304.
    now += 25 * 60 * 60 * 1000
    const seenIfNoneMatch: (string | undefined)[] = []
    const revalidate304Fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      seenIfNoneMatch.push((init.headers as Record<string, string>)['If-None-Match'])
      return new Response(null, { status: 304, headers: { ETag: 'W/"release-36-v1"' } })
    })
    const afterTtl = createUpdater({
      fetchReleaseNotes: revalidate304Fetcher,
      cachePath,
      settings: GITHUB_ONLY_SETTINGS,
      now: () => now,
    })
    const revalidated = await afterTtl.releaseNotes('0.1.36')
    expect(revalidated).toEqual(initial)
    expect(revalidate304Fetcher).toHaveBeenCalledTimes(1)
    expect(seenIfNoneMatch).toEqual(['W/"release-36-v1"'])

    // Explicit revalidation hitting HTTP 403 or 429 degrades gracefully to persisted notes.
    for (const status of [403, 429]) {
      const rateLimitedFetcher = vi.fn(async (_url: string, init: RequestInit) => {
        expect((init.headers as Record<string, string>)['If-None-Match']).toBe('W/"release-36-v1"')
        return jsonResponse({ message: 'rate limit exceeded' }, status)
      })
      const rateLimited = createUpdater({
        fetchReleaseNotes: rateLimitedFetcher,
        cachePath,
        settings: GITHUB_ONLY_SETTINGS,
        now: () => now,
      })
      const degraded = await rateLimited.releaseNotes('0.1.36', { revalidate: true })
      expect(degraded).toEqual(initial)
      expect(degraded.htmlUrl).toBe(releaseUrl('0.1.36'))
      expect(rateLimitedFetcher).toHaveBeenCalledTimes(1)
    }

    // Explicit revalidation receiving HTTP 200 updates persisted body and ETag.
    const updatedFetcher = vi.fn(async (_url: string, init: RequestInit) => {
      expect((init.headers as Record<string, string>)['If-None-Match']).toBe('W/"release-36-v1"')
      return jsonResponse(
        {
          published_at: '2026-11-28T12:00:00Z',
          html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.36',
          body: 'Updated GitHub API notes',
        },
        200,
        { ETag: 'W/"release-36-v2"' },
      )
    })
    const refreshed = createUpdater({
      fetchReleaseNotes: updatedFetcher,
      cachePath,
      settings: GITHUB_ONLY_SETTINGS,
      now: () => now,
    })
    const nextNotes = await refreshed.releaseNotes('0.1.36', { revalidate: true })
    expect(nextNotes.body).toBe('Updated GitHub API notes')
    await refreshed.flush()

    const persistedAfterRefresh = new ReleaseNotesCache(cachePath)
    expect(await persistedAfterRefresh.get('0.1.36')).toMatchObject({
      body: 'Updated GitHub API notes',
      etag: 'W/"release-36-v2"',
    })
  })

  it('skips HTML-fragment updater releaseNotes and fetches clean Markdown from GitHub Releases API', async () => {
    const cachePath = await makeTempCachePath()
    const fetcher = vi.fn(async () =>
      jsonResponse({
        tag_name: 'v0.1.35',
        published_at: '2026-11-28T12:00:00Z',
        html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.35',
        body: '### Highlights\n\n- **Modal notes**: Clean Markdown (#3062)',
      }),
    )
    const updater = createUpdater({
      fetchReleaseNotes: fetcher,
      cachePath,
      settings: GITHUB_ONLY_SETTINGS,
    })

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
    const cachePath = await makeTempCachePath()
    let resolveFetch!: (response: Response) => void
    const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    )
    const updater = createUpdater({
      fetchReleaseNotes: fetcher,
      cachePath,
      settings: GITHUB_ONLY_SETTINGS,
    })

    const p1 = updater.releaseNotes('0.1.35')
    const p2 = updater.releaseNotes('v0.1.35')
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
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
    const cachePath = await makeTempCachePath()
    let apiAttempt = 0
    const fetcher = vi.fn(async (url: string) => {
      if (url !== 'https://api.github.com/repos/KettuAI/Kettu/releases/tags/v0.1.36') {
        return textResponse('Not found', 404)
      }
      apiAttempt++
      if (apiAttempt === 1) return jsonResponse({ message: 'Not Found' }, 404)
      if (apiAttempt === 2) return jsonResponse({ message: 'API rate limit exceeded' }, 403)
      if (apiAttempt === 3) {
        throw Object.assign(new Error('timed out'), { name: 'TimeoutError' })
      }
      return jsonResponse({
        published_at: '2026-11-28T09:00:00Z',
        html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.36',
        body: 'Recovered body',
      })
    })

    const updater = createUpdater({
      fetchReleaseNotes: fetcher,
      cachePath,
      settings: GITHUB_ONLY_SETTINGS,
    })

    await expect(updater.releaseNotes('0.1.36')).rejects.toThrow(/0\.1\.36|404|not found|未找到/i)
    await expect(updater.releaseNotes('0.1.36')).rejects.toThrow(/403|rate limit|频率受限/i)
    await expect(updater.releaseNotes('0.1.36')).rejects.toThrow(/timed out|超时/i)

    // Retry succeeds because failed attempts are never cached.
    const recovered = await updater.releaseNotes('0.1.36')
    expect(recovered.body).toBe('Recovered body')
    expect(apiAttempt).toBe(4)
  })

  it('exposes updates.releaseNotes over HostAdmin with strict parameter validation', async () => {
    const cachePath = await makeTempCachePath()
    const updater = createUpdater({
      cachePath,
      settings: GITHUB_ONLY_SETTINGS,
      fetchReleaseNotes: async () =>
        jsonResponse({
          published_at: '2026-11-28T10:00:00Z',
          html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.35',
          body: 'Remote host notes',
        }),
    })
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

    const badRevalidate = await admin.answer(deviceId, 'updates.releaseNotes', {
      version: '0.1.35',
      revalidate: 'yes',
    })
    expect(badRevalidate).toMatchObject({ error: { code: 'invalid_params' } })
  })

  it('revalidates persisted manifest releaseNotes after 24h and sends no-cache headers on explicit revalidate', async () => {
    const cachePath = await makeTempCachePath()
    let now = 1_700_000_000_000
    const firstFetcher = vi.fn(async () => jsonResponse({ message: 'unused' }, 500))
    const first = createUpdater({ fetchReleaseNotes: firstFetcher, cachePath, now: () => now })

    await first.check()
    mockState.autoUpdater!.emit('update-downloaded', {
      version: '0.1.37',
      releaseDate: '2026-11-29T10:00:00Z',
      releaseNotes: 'Initial manifest notes',
    })
    await first.flush()

    now += 25 * 60 * 60 * 1000
    const seenHeaders: Record<string, string>[] = []
    const revalidateFetcher = vi.fn(async (url: string, init: RequestInit) => {
      seenHeaders.push((init.headers as Record<string, string>) ?? {})
      if (url === 'https://api.github.com/repos/KettuAI/Kettu/releases/tags/v0.1.37') {
        return jsonResponse(
          {
            published_at: '2026-11-29T10:00:00Z',
            html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.37',
            body: 'Edited full GitHub notes',
          },
          200,
          { ETag: 'W/"release-37-v2"' },
        )
      }
      return textResponse('Not found', 404)
    })
    const afterTtl = createUpdater({
      fetchReleaseNotes: revalidateFetcher,
      cachePath,
      now: () => now,
    })

    const refreshed = await afterTtl.releaseNotes('0.1.37')
    expect(refreshed.body).toBe('Edited full GitHub notes')
    expect(revalidateFetcher).toHaveBeenCalledTimes(1)

    const explicitFetcher = vi.fn(async (_url: string, init: RequestInit) => {
      seenHeaders.push((init.headers as Record<string, string>) ?? {})
      return jsonResponse(
        {
          published_at: '2026-11-29T10:00:00Z',
          html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.37',
          body: 'Force revalidated notes',
        },
        200,
        { ETag: 'W/"release-37-v3"' },
      )
    })
    const explicit = createUpdater({
      fetchReleaseNotes: explicitFetcher,
      cachePath,
      now: () => now,
    })
    const forced = await explicit.releaseNotes('0.1.37', { revalidate: true })
    expect(forced.body).toBe('Force revalidated notes')
    expect(seenHeaders.at(-1)?.['Cache-Control']).toBe('no-cache')
    expect(seenHeaders.at(-1)?.['Pragma']).toBe('no-cache')
  })
})
