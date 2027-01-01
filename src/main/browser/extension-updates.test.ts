import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExternalExtensionInstance } from '@shared/browser'
import type { BrowserExtensionUpdateStatus } from '@shared/browser-extension-updates'
import { DEV_BROWSER_EXTENSION_ID } from '@shared/browser-host'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import type { AppState } from '../app-state'
import { BrowserExtensionUpdater } from './extension-updates'

const fsHooks = vi.hoisted(() => ({
  mkdirOverride: null as ((...args: unknown[]) => Promise<string | undefined>) | null,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    mkdir: (async (...args: Parameters<typeof actual.mkdir>) => {
      if (fsHooks.mkdirOverride) return fsHooks.mkdirOverride(...args)
      return actual.mkdir(...args)
    }) as typeof actual.mkdir,
  }
})

const tempDirs: string[] = []

afterEach(async () => {
  fsHooks.mkdirOverride = null
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeZipBytes(tag: string): Buffer {
  // Valid PK\x03\x04 local file header signature followed by deterministic payload bytes.
  return Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    Buffer.from(`kettu-ext-${tag}`, 'utf8'),
  ])
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeInstance(
  overrides: Partial<ExternalExtensionInstance> = {},
): ExternalExtensionInstance {
  return {
    instanceId: 'edge-default',
    profileName: 'Default',
    browserId: 'edge',
    browserName: 'Microsoft Edge',
    browserVersion: '144.0.0.0',
    extensionVersion: '0.1.1',
    extensionId: DEV_BROWSER_EXTENSION_ID,
    activeTabs: 1,
    isDefault: true,
    ...overrides,
  }
}

function makeHarness(options?: {
  instances?: ExternalExtensionInstance[]
  source?: SettingsFile['updates']['source']
  cloudEnabled?: boolean
  dismissed?: string | null
  downloadsDir?: string | (() => string)
  now?: () => number
  fetch: (url: string, init?: RequestInit) => Promise<Response>
}) {
  let instances = options?.instances ?? [makeInstance()]
  let source: SettingsFile['updates']['source'] = options?.source ?? 'auto'
  let cloudEnabled = options?.cloudEnabled ?? true
  let appState: AppState = {
    lastRunVersion: '0.1.0',
    dismissedUpdate: null,
    skippedUpdate: null,
    updateAfterMove: null,
    notifiedUpdate: null,
    updateSources: null,
    askedClients: [],
    windowsPinnedAppId: null,
    dismissedBrowserExtensionUpdate: options?.dismissed ?? null,
    rolloutSeed: '0'.repeat(32),
    stableCheck: null,
    versionActiveMinutes: null,
    dismissedBetaPromptVersion: null,
    betaPromptSnooze: null,
    lastSignedOut: null,
    localStateMoved: false,
  }
  const emitted: BrowserExtensionUpdateStatus[] = []
  const revealed: string[] = []
  const logs: { level: string; message: string }[] = []

  const updater = new BrowserExtensionUpdater({
    appVersion: '0.1.80',
    platform: 'darwin',
    arch: 'arm64',
    fetch: options!.fetch,
    settings: () => ({
      updates: { ...DEFAULT_SETTINGS.updates, source },
      cloud: { ...DEFAULT_SETTINGS.cloud, enabled: cloudEnabled },
    }),
    appState: {
      get: () => appState,
      update: (patch) => {
        appState = { ...appState, ...patch }
        return appState
      },
    },
    listInstances: () => instances,
    downloadsDir: () =>
      typeof options?.downloadsDir === 'function'
        ? options.downloadsDir()
        : (options?.downloadsDir ?? '/tmp/unused'),
    revealPath: (filePath) => revealed.push(filePath),
    onChanged: (status) => emitted.push(status),
    log: (level, message) => logs.push({ level, message }),
    now: options?.now,
    firstCheckMs: 60_000,
    checkIntervalMs: 3_600_000,
    connectStaleMs: 15 * 60 * 1000,
  })

  return {
    updater,
    emitted,
    revealed,
    logs,
    setInstances: (next: ExternalExtensionInstance[]) => {
      instances = next
    },
    setSource: (next: SettingsFile['updates']['source']) => {
      source = next
    },
    setCloudEnabled: (next: boolean) => {
      cloudEnabled = next
    },
    getAppState: () => appState,
  }
}

describe('BrowserExtensionUpdater', () => {
  it('makes zero network requests when no offline extension is connected', async () => {
    const requested: string[] = []
    const { updater } = makeHarness({
      instances: [
        makeInstance({
          extensionId: 'storebuildid12345678901234567890',
          extensionVersion: '0.1.0',
        }),
      ],
      fetch: async (url) => {
        requested.push(url)
        return new Response('unexpected', { status: 500 })
      },
    })

    const status = await updater.check({ manual: false })
    expect(status.hasOfflineExtension).toBe(false)
    expect(status.outdatedInstances).toEqual([])
    expect(requested).toEqual([])

    updater.handleConnectionsChanged('connect')
    expect(requested).toEqual([])
  })

  it('prefers download.kettu.sh in auto+cloud mode and falls back to GitHub with ETag caching on 404', async () => {
    const edgeZip = makeZipBytes('edge-0.1.3')
    const edgeHash = sha256(edgeZip)
    const requests: { url: string; etag: string | null }[] = []
    let mirrorStatus = 200

    const { updater } = makeHarness({
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers)
        requests.push({ url, etag: headers.get('If-None-Match') })
        if (url.startsWith('https://download.kettu.sh/browser-extension/latest.json')) {
          if (mirrorStatus !== 200) {
            return new Response('Not Found', { status: mirrorStatus })
          }
          return Response.json({
            version: '0.1.3',
            tag: 'v0.1.3',
            publishedAt: '2026-12-16T00:00:00Z',
            notes: '## 中文\n- 修复扩展同步',
            assets: {
              edge: {
                name: 'kettu-browser-connector-0.1.3-edge.zip',
                url: 'https://download.kettu.sh/browser-extension/v0.1.3/kettu-browser-connector-0.1.3-edge.zip',
                sha256: edgeHash,
              },
            },
          })
        }
        if (url === 'https://api.github.com/repos/KettuAI/browser-extension/releases/latest') {
          if (headers.get('If-None-Match') === '"etag-v013"') {
            return new Response(null, { status: 304 })
          }
          return Response.json(
            {
              tag_name: 'v0.1.3',
              html_url: 'https://github.com/KettuAI/browser-extension/releases/tag/v0.1.3',
              published_at: '2026-12-16T00:00:00Z',
              body: '## What changed\n- Fixed sync',
              assets: [
                {
                  name: 'kettu-browser-connector-0.1.3-edge.zip',
                  browser_download_url:
                    'https://github.com/KettuAI/browser-extension/releases/download/v0.1.3/kettu-browser-connector-0.1.3-edge.zip',
                  size: edgeZip.length,
                  digest: `sha256:${edgeHash}`,
                },
              ],
            },
            { headers: { ETag: '"etag-v013"' } },
          )
        }
        return new Response('unexpected', { status: 404 })
      },
    })

    // First check succeeds directly via mirror without calling GitHub.
    const first = await updater.check({ manual: true })
    expect(first.latest?.version).toBe('0.1.3')
    expect(first.outdatedInstances).toHaveLength(1)
    expect(requests.map((r) => r.url)).toEqual([
      'https://download.kettu.sh/browser-extension/latest.json',
    ])

    // When mirror returns 404, automatically falls back to GitHub Releases API.
    mirrorStatus = 404
    const second = await updater.check({ manual: true })
    expect(second.latest?.version).toBe('0.1.3')
    expect(requests.slice(1).map((r) => r.url)).toEqual([
      'https://download.kettu.sh/browser-extension/latest.json',
      'https://api.github.com/repos/KettuAI/browser-extension/releases/latest',
    ])

    // Subsequent fallback sends If-None-Match ETag and handles 304 seamlessly.
    const third = await updater.check({ manual: true })
    expect(third.latest?.version).toBe('0.1.3')
    expect(requests.at(-1)?.etag).toBe('"etag-v013"')
  })

  it('never contacts download.kettu.sh when updates.source is github or Local Mode is active', async () => {
    const requested: string[] = []
    const ghPayload = {
      tag_name: 'v0.1.3',
      html_url: 'https://github.com/KettuAI/browser-extension/releases/tag/v0.1.3',
      assets: [
        {
          name: 'kettu-browser-connector-0.1.3-edge.zip',
          browser_download_url:
            'https://github.com/KettuAI/browser-extension/releases/download/v0.1.3/kettu-browser-connector-0.1.3-edge.zip',
          size: 128,
        },
      ],
    }

    const { updater, setSource, setCloudEnabled } = makeHarness({
      source: 'github',
      cloudEnabled: true,
      fetch: async (url) => {
        requested.push(url)
        return Response.json(ghPayload)
      },
    })

    await updater.check({ manual: true })
    expect(requested).toEqual([
      'https://api.github.com/repos/KettuAI/browser-extension/releases/latest',
    ])

    // Local Mode (cloud.enabled = false) even with source = 'auto' must also never touch download.kettu.sh.
    requested.length = 0
    setSource('auto')
    setCloudEnabled(false)
    await updater.check({ manual: true })
    expect(requested).toEqual([
      'https://api.github.com/repos/KettuAI/browser-extension/releases/latest',
    ])
  })

  it('verifies SHA-256 on download, falls back from corrupted mirror to GitHub, and reveals main-owned path', async () => {
    const downloadsDir = await mkdtemp(join(tmpdir(), 'kettu-ext-dl-'))
    tempDirs.push(downloadsDir)

    const goodZip = makeZipBytes('good-0.1.3')
    const goodHash = sha256(goodZip)
    const badZip = makeZipBytes('tampered-mirror')
    const requested: string[] = []

    const mirrorZipUrl =
      'https://download.kettu.sh/browser-extension/v0.1.3/kettu-browser-connector-0.1.3-edge.zip'
    const githubZipUrl =
      'https://github.com/KettuAI/browser-extension/releases/download/v0.1.3/kettu-browser-connector-0.1.3-edge.zip'

    const { updater, revealed } = makeHarness({
      downloadsDir,
      fetch: async (url) => {
        requested.push(url)
        if (url === 'https://download.kettu.sh/browser-extension/latest.json') {
          return Response.json({
            version: '0.1.3',
            tag: 'v0.1.3',
            assets: {
              edge: {
                name: 'kettu-browser-connector-0.1.3-edge.zip',
                url: mirrorZipUrl,
                githubUrl: githubZipUrl,
                sha256: goodHash,
              },
            },
          })
        }
        if (url === mirrorZipUrl) {
          return new Response(new Uint8Array(badZip), { status: 200 })
        }
        if (url === githubZipUrl) {
          return new Response(new Uint8Array(goodZip), { status: 200 })
        }
        return new Response('Not Found', { status: 404 })
      },
    })

    await updater.check({ manual: true })
    expect(updater.revealDownload()).toBe(false)

    const after = await updater.downloadUpdate('edge')
    expect(requested).toEqual([
      'https://download.kettu.sh/browser-extension/latest.json',
      mirrorZipUrl,
      githubZipUrl,
    ])
    expect(after.download.state).toBe('downloaded')
    expect(after.download.source).toBe('github')
    expect(after.download.sha256Verified).toBe(true)
    expect(after.download.fileName).toBe('kettu-browser-connector-0.1.3-edge.zip')
    expect(after.download.filePath).toBe(
      join(downloadsDir, 'kettu-browser-connector-0.1.3-edge.zip'),
    )

    // Verify only the verified final zip exists (temporary files were cleaned up).
    const files = await readdir(downloadsDir)
    expect(files).toEqual(['kettu-browser-connector-0.1.3-edge.zip'])
    expect(await readFile(after.download.filePath!)).toEqual(goodZip)

    expect(updater.revealDownload()).toBe(true)
    expect(revealed).toEqual([after.download.filePath])
  })

  it('tracks unpacked Chromium profiles at or above the cached release independently', async () => {
    const chrome = makeInstance({ browserId: 'chrome', browserName: 'Chrome', instanceId: 'home' })
    const { updater, setInstances } = makeHarness({
      instances: [chrome],
      fetch: async () =>
        Response.json({
          version: '0.1.6',
          tag: 'v0.1.6',
          assets: {
            chrome: {
              name: 'kettu-browser-connector-0.1.6-chrome.zip',
              url: 'https://download.kettu.sh/browser-extension/v0.1.6/kettu-browser-connector-0.1.6-chrome.zip',
            },
          },
        }),
    })
    expect(updater.getStatus()).toMatchObject({ latest: null, currentInstances: [] })
    await updater.check({ manual: true })

    // A profile can reconnect with a newer build before the release cache refreshes.
    setInstances([
      chrome,
      { ...chrome, instanceId: 'work', profileName: 'Work', extensionVersion: '0.1.7' },
      { ...chrome, instanceId: 'test', profileName: 'Test', extensionVersion: '0.1.6' },
      { ...chrome, instanceId: 'invalid', extensionVersion: 'invalid' },
      {
        ...chrome,
        instanceId: 'store',
        extensionId: 'storebuildid12345678901234567890',
        extensionVersion: '0.1.6',
      },
    ])
    const status = updater.getStatus()
    expect(status.latest?.version).toBe('0.1.6')
    expect(status.currentInstances).toEqual([
      { instanceId: 'work', target: 'chrome' },
      { instanceId: 'test', target: 'chrome' },
    ])
    expect(status.outdatedInstances.map((instance) => instance.instanceId)).toEqual(['home'])
  })

  it('persists dismissal, auto-clears when upgraded or newer release arrives, and filters extensionUpdateFor', async () => {
    let releaseVersion = '0.1.3'
    const { updater, setInstances, getAppState } = makeHarness({
      fetch: async () =>
        Response.json({
          version: releaseVersion,
          tag: `v${releaseVersion}`,
          releaseUrl: `https://github.com/KettuAI/browser-extension/releases/tag/v${releaseVersion}`,
          assets: {
            edge: {
              name: `kettu-browser-connector-${releaseVersion}-edge.zip`,
              url: `https://download.kettu.sh/browser-extension/v${releaseVersion}/kettu-browser-connector-${releaseVersion}-edge.zip`,
            },
          },
        }),
    })

    await updater.check({ manual: true })

    // extensionUpdateFor only returns data for outdated unpacked offline connections.
    expect(
      updater.extensionUpdateFor({
        extensionId: DEV_BROWSER_EXTENSION_ID,
        extensionVersion: '0.1.1',
      }),
    ).toEqual({
      latestVersion: '0.1.3',
      releaseUrl: 'https://github.com/KettuAI/browser-extension/releases/tag/v0.1.3',
    })
    expect(
      updater.extensionUpdateFor({
        extensionId: DEV_BROWSER_EXTENSION_ID,
        extensionVersion: '0.1.3',
      }),
    ).toBeNull()
    expect(
      updater.extensionUpdateFor({
        extensionId: 'storebuildid12345678901234567890',
        extensionVersion: '0.1.0',
      }),
    ).toBeNull()

    // Dismiss persists to appState.
    updater.dismiss('v0.1.3')
    expect(getAppState().dismissedBrowserExtensionUpdate).toBe('0.1.3')

    // A newer release automatically clears the stale dismissal.
    releaseVersion = '0.1.4'
    await updater.check({ manual: true })
    expect(getAppState().dismissedBrowserExtensionUpdate).toBeNull()

    // Dismissing 0.1.4 and then reconnecting an upgraded 0.1.4 extension clears dismissal automatically.
    updater.dismiss('0.1.4')
    expect(getAppState().dismissedBrowserExtensionUpdate).toBe('0.1.4')
    const chrome = makeInstance({
      instanceId: 'chrome',
      browserId: 'chrome',
      browserName: 'Chrome',
    })
    setInstances([makeInstance(), chrome])
    updater.handleConnectionsChanged('connect')
    setInstances([chrome])
    updater.handleConnectionsChanged('disconnect')
    expect(updater.getStatus().currentInstances).toEqual([])
    const edge = makeInstance({ extensionVersion: '0.1.4' })
    setInstances([chrome, edge])
    updater.handleConnectionsChanged('connect')
    expect(updater.getStatus().currentInstances).toEqual([
      { instanceId: 'edge-default', target: 'edge' },
    ])
    expect(updater.getStatus().outdatedInstances.map((i) => i.instanceId)).toEqual(['chrome'])
    expect(getAppState().dismissedBrowserExtensionUpdate).toBe('0.1.4')
    setInstances([edge, { ...chrome, extensionVersion: '0.1.4' }])
    updater.handleConnectionsChanged('connect')
    expect(getAppState().dismissedBrowserExtensionUpdate).toBeNull()
    expect(updater.getStatus().outdatedInstances).toEqual([])
  })

  it('rejects download strictly when the selected browser target asset is missing instead of falling back (#6992)', async () => {
    const downloadsDir = await mkdtemp(join(tmpdir(), 'kettu-ext-strict-'))
    tempDirs.push(downloadsDir)

    const chromeZip = makeZipBytes('chrome-0.1.3')
    const edgeZip = makeZipBytes('edge-0.1.3')
    const chromeUrl =
      'https://download.kettu.sh/browser-extension/v0.1.3/kettu-browser-connector-0.1.3-chrome.zip'
    const edgeUrl =
      'https://download.kettu.sh/browser-extension/v0.1.3/kettu-browser-connector-0.1.3-edge.zip'

    // Case 1: Edge extension connected, manifest only publishes Chrome package.
    const edgeRequested: string[] = []
    const edgeHarness = makeHarness({
      downloadsDir,
      instances: [makeInstance({ browserId: 'edge', browserName: 'Microsoft Edge' })],
      fetch: async (url) => {
        edgeRequested.push(url)
        if (url === 'https://download.kettu.sh/browser-extension/latest.json') {
          return Response.json({
            version: '0.1.3',
            tag: 'v0.1.3',
            assets: {
              chrome: {
                name: 'kettu-browser-connector-0.1.3-chrome.zip',
                url: chromeUrl,
                sha256: sha256(chromeZip),
              },
            },
          })
        }
        return new Response(new Uint8Array(chromeZip), { status: 200 })
      },
    })

    await edgeHarness.updater.check({ manual: true })
    const edgeStatus = await edgeHarness.updater.downloadUpdate('edge')
    expect(edgeRequested).toEqual(['https://download.kettu.sh/browser-extension/latest.json'])
    expect(edgeStatus.download).toEqual({
      state: 'error',
      version: '0.1.3',
      target: 'edge',
      fileName: null,
      filePath: null,
      sha256Verified: false,
      source: null,
      error: 'No compatible Microsoft Edge extension package found for this release',
    })
    expect(edgeHarness.updater.revealDownload()).toBe(false)
    expect(await readdir(downloadsDir)).toEqual([])

    // Case 2: Chrome extension connected, manifest only publishes Edge package.
    const chromeRequested: string[] = []
    const chromeHarness = makeHarness({
      downloadsDir,
      instances: [
        makeInstance({
          instanceId: 'chrome-default',
          browserId: 'chrome',
          browserName: 'Google Chrome',
        }),
      ],
      fetch: async (url) => {
        chromeRequested.push(url)
        if (url === 'https://download.kettu.sh/browser-extension/latest.json') {
          return Response.json({
            version: '0.1.3',
            tag: 'v0.1.3',
            assets: {
              edge: {
                name: 'kettu-browser-connector-0.1.3-edge.zip',
                url: edgeUrl,
                sha256: sha256(edgeZip),
              },
            },
          })
        }
        return new Response(new Uint8Array(edgeZip), { status: 200 })
      },
    })

    await chromeHarness.updater.check({ manual: true })
    const chromeStatus = await chromeHarness.updater.downloadUpdate('chrome')
    expect(chromeRequested).toEqual(['https://download.kettu.sh/browser-extension/latest.json'])
    expect(chromeStatus.download).toEqual({
      state: 'error',
      version: '0.1.3',
      target: 'chrome',
      fileName: null,
      filePath: null,
      sha256Verified: false,
      source: null,
      error: 'No compatible Chrome extension package found for this release',
    })
    expect(chromeHarness.updater.revealDownload()).toBe(false)
    expect(await readdir(downloadsDir)).toEqual([])
  })

  it('transitions to error on real-fs EEXIST from mkdir, unblocks performCheck, and recovers on retry (#7692)', async () => {
    const parentDir = await mkdtemp(join(tmpdir(), 'kettu-ext-eexist-'))
    tempDirs.push(parentDir)
    const blockedDownloadsDir = join(parentDir, 'downloads')
    await writeFile(blockedDownloadsDir, 'not-a-directory', 'utf8')

    let releaseVersion = '0.1.3'
    const zipV3 = makeZipBytes('edge-0.1.3')
    const zipV4 = makeZipBytes('edge-0.1.4')
    const requested: string[] = []

    const { updater, emitted, revealed, logs } = makeHarness({
      downloadsDir: blockedDownloadsDir,
      fetch: async (url) => {
        requested.push(url)
        if (url === 'https://download.kettu.sh/browser-extension/latest.json') {
          const zip = releaseVersion === '0.1.3' ? zipV3 : zipV4
          return Response.json({
            version: releaseVersion,
            tag: `v${releaseVersion}`,
            assets: {
              edge: {
                name: `kettu-browser-connector-${releaseVersion}-edge.zip`,
                url: `https://download.kettu.sh/browser-extension/v${releaseVersion}/kettu-browser-connector-${releaseVersion}-edge.zip`,
                sha256: sha256(zip),
              },
            },
          })
        }
        if (url.endsWith('0.1.4-edge.zip')) {
          return new Response(new Uint8Array(zipV4), { status: 200 })
        }
        return new Response(new Uint8Array(zipV3), { status: 200 })
      },
    })

    await updater.check({ manual: true })
    emitted.length = 0
    requested.length = 0

    const failed = await updater.downloadUpdate('edge')
    expect(requested).toEqual([])
    expect(failed.download).toMatchObject({
      state: 'error',
      version: '0.1.3',
      target: 'edge',
      fileName: 'kettu-browser-connector-0.1.3-edge.zip',
      filePath: null,
      sha256Verified: false,
      source: null,
    })
    expect(failed.download.error).toMatch(/EEXIST|already exists/i)
    expect(updater.getStatus().download).toEqual(failed.download)
    expect(emitted.map((s) => s.download.state)).toEqual(['downloading', 'error'])
    expect(emitted.at(-1)?.download.error).toBe(failed.download.error)
    expect(logs.some((entry) => entry.level === 'warn')).toBe(true)

    // Subsequent performCheck() with a newer release must reset download state instead of skipping it.
    releaseVersion = '0.1.4'
    const checked = await updater.check({ manual: true })
    expect(checked.latest?.version).toBe('0.1.4')
    expect(checked.download.state).toBe('idle')
    expect(checked.download.error).toBeNull()

    // Removing the conflicting file allows a fresh download attempt to succeed.
    await rm(blockedDownloadsDir)
    const recovered = await updater.downloadUpdate('edge')
    expect(recovered.download).toEqual({
      state: 'downloaded',
      version: '0.1.4',
      target: 'edge',
      fileName: 'kettu-browser-connector-0.1.4-edge.zip',
      filePath: join(blockedDownloadsDir, 'kettu-browser-connector-0.1.4-edge.zip'),
      sha256Verified: true,
      source: 'mirror',
      error: null,
    })
    expect(await readFile(recovered.download.filePath!)).toEqual(zipV4)
    expect(updater.revealDownload()).toBe(true)
    expect(revealed).toEqual([recovered.download.filePath])
  })

  it('transitions to error on EACCES from mkdir and recovers on immediate retry (#7692)', async () => {
    const downloadsDir = await mkdtemp(join(tmpdir(), 'kettu-ext-eacces-'))
    tempDirs.push(downloadsDir)

    const edgeZip = makeZipBytes('edge-0.1.3')
    const edgeUrl =
      'https://download.kettu.sh/browser-extension/v0.1.3/kettu-browser-connector-0.1.3-edge.zip'
    const requested: string[] = []

    const { updater, emitted, logs } = makeHarness({
      downloadsDir,
      fetch: async (url) => {
        requested.push(url)
        if (url === 'https://download.kettu.sh/browser-extension/latest.json') {
          return Response.json({
            version: '0.1.3',
            tag: 'v0.1.3',
            assets: {
              edge: {
                name: 'kettu-browser-connector-0.1.3-edge.zip',
                url: edgeUrl,
                sha256: sha256(edgeZip),
              },
            },
          })
        }
        if (url === edgeUrl) {
          return new Response(new Uint8Array(edgeZip), { status: 200 })
        }
        return new Response('Not Found', { status: 404 })
      },
    })

    await updater.check({ manual: true })
    emitted.length = 0
    requested.length = 0

    fsHooks.mkdirOverride = async () => {
      const err = new Error(
        `EACCES: permission denied, mkdir '${downloadsDir}'`,
      ) as NodeJS.ErrnoException
      err.code = 'EACCES'
      throw err
    }

    const failed = await updater.downloadUpdate('edge')
    expect(requested).toEqual([])
    expect(failed.download).toEqual({
      state: 'error',
      version: '0.1.3',
      target: 'edge',
      fileName: 'kettu-browser-connector-0.1.3-edge.zip',
      filePath: null,
      sha256Verified: false,
      source: null,
      error: `EACCES: permission denied, mkdir '${downloadsDir}'`,
    })
    expect(emitted.map((s) => s.download.state)).toEqual(['downloading', 'error'])
    expect(logs.some((entry) => entry.level === 'warn' && entry.message.includes('EACCES'))).toBe(
      true,
    )

    // Empty-message ErrnoException falls back to its error code (e.g. EPERM) instead of blank text.
    fsHooks.mkdirOverride = async () => {
      const err = new Error('') as NodeJS.ErrnoException
      err.code = 'EPERM'
      throw err
    }
    emitted.length = 0
    const epermFailed = await updater.downloadUpdate('edge')
    expect(requested).toEqual([])
    expect(epermFailed.download.state).toBe('error')
    expect(epermFailed.download.error).toBe('EPERM')
    expect(emitted.map((s) => s.download.state)).toEqual(['downloading', 'error'])

    // Once directory permissions are fixed, clicking retry on the same release succeeds.
    fsHooks.mkdirOverride = null
    emitted.length = 0

    const retried = await updater.downloadUpdate('edge')
    expect(requested).toEqual([edgeUrl])
    expect(retried.download).toEqual({
      state: 'downloaded',
      version: '0.1.3',
      target: 'edge',
      fileName: 'kettu-browser-connector-0.1.3-edge.zip',
      filePath: join(downloadsDir, 'kettu-browser-connector-0.1.3-edge.zip'),
      sha256Verified: true,
      source: 'mirror',
      error: null,
    })
    expect(emitted.map((s) => s.download.state)).toEqual(['downloading', 'downloaded'])
    expect(await readFile(retried.download.filePath!)).toEqual(edgeZip)
  })

  it('catches downloadsDir resolution failures and allows subsequent download retry (#7692)', async () => {
    const validDownloadsDir = await mkdtemp(join(tmpdir(), 'kettu-ext-dir-'))
    tempDirs.push(validDownloadsDir)

    const edgeZip = makeZipBytes('edge-0.1.3')
    const edgeUrl =
      'https://download.kettu.sh/browser-extension/v0.1.3/kettu-browser-connector-0.1.3-edge.zip'
    const requested: string[] = []
    let mode: 'throw' | 'empty' | 'ok' = 'throw'

    const { updater, emitted } = makeHarness({
      downloadsDir: () => {
        if (mode === 'throw') throw new Error("Failed to get 'downloads' path")
        if (mode === 'empty') return '   '
        return validDownloadsDir
      },
      fetch: async (url) => {
        requested.push(url)
        if (url === 'https://download.kettu.sh/browser-extension/latest.json') {
          return Response.json({
            version: '0.1.3',
            tag: 'v0.1.3',
            assets: {
              edge: {
                name: 'kettu-browser-connector-0.1.3-edge.zip',
                url: edgeUrl,
                sha256: sha256(edgeZip),
              },
            },
          })
        }
        return new Response(new Uint8Array(edgeZip), { status: 200 })
      },
    })

    await updater.check({ manual: true })
    emitted.length = 0
    requested.length = 0

    const throwStatus = await updater.downloadUpdate('edge')
    expect(requested).toEqual([])
    expect(throwStatus.download.state).toBe('error')
    expect(throwStatus.download.error).toBe("Failed to get 'downloads' path")
    expect(emitted.map((s) => s.download.state)).toEqual(['downloading', 'error'])

    mode = 'empty'
    emitted.length = 0
    const emptyStatus = await updater.downloadUpdate('edge')
    expect(requested).toEqual([])
    expect(emptyStatus.download.state).toBe('error')
    expect(emptyStatus.download.error).toBe('Downloads directory path is unavailable')
    expect(emitted.map((s) => s.download.state)).toEqual(['downloading', 'error'])

    mode = 'ok'
    emitted.length = 0
    const okStatus = await updater.downloadUpdate('edge')
    expect(requested).toEqual([edgeUrl])
    expect(okStatus.download.state).toBe('downloaded')
    expect(okStatus.download.filePath).toBe(
      join(validDownloadsDir, 'kettu-browser-connector-0.1.3-edge.zip'),
    )
    expect(emitted.map((s) => s.download.state)).toEqual(['downloading', 'downloaded'])
  })
})
