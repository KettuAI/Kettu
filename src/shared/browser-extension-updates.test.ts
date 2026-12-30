import { describe, expect, it } from 'vitest'
import type { ExternalExtensionInstance } from './browser'
import { DEV_BROWSER_EXTENSION_ID } from './browser-host'
import {
  browserExtensionDismissId,
  browserExtensionManageUrl,
  compareExtensionVersions,
  computeOutdatedExtensionInstances,
  deriveBrowserExtensionUpdateOffer,
  emptyBrowserExtensionDownloadState,
  inferExtensionDownloadTarget,
  getExtensionDialogCompletedVersion,
  isOfflineUnpackedExtension,
  type BrowserExtensionUpdateDialogState,
  normalizeExtensionVersion,
  parseBrowserExtensionReleaseNotes,
  parseGitHubExtensionRelease,
  parseMirrorExtensionManifest,
  type BrowserExtensionUpdateStatus,
} from './browser-extension-updates'

const SHA_CHROME = 'a'.repeat(64)
const SHA_EDGE = 'b'.repeat(64)

function makeInstance(
  overrides: Partial<ExternalExtensionInstance> = {},
): ExternalExtensionInstance {
  return {
    instanceId: 'inst-1',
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

describe('browser extension version helpers', () => {
  it('normalizes and compares strict three-segment semver versions (stripping leading v)', () => {
    expect(normalizeExtensionVersion('v0.1.3')).toBe('0.1.3')
    expect(normalizeExtensionVersion('V1.2.10')).toBe('1.2.10')
    expect(normalizeExtensionVersion('0.1.1')).toBe('0.1.1')
    expect(normalizeExtensionVersion('0.1')).toBeNull()
    expect(normalizeExtensionVersion('0.1.3-beta.1')).toBeNull()
    expect(normalizeExtensionVersion('0.1.3\n')).toBeNull()
    expect(normalizeExtensionVersion('')).toBeNull()

    expect(compareExtensionVersions('v0.1.3', '0.1.1')).toBeGreaterThan(0)
    expect(compareExtensionVersions('0.1.3', 'v0.1.3')).toBe(0)
    expect(compareExtensionVersions('0.1.1', '0.1.3')).toBeLessThan(0)
    expect(compareExtensionVersions('0.2.0', '0.1.99')).toBeGreaterThan(0)
    expect(compareExtensionVersions('1.0.0', '0.99.99')).toBeGreaterThan(0)
    expect(Number.isNaN(compareExtensionVersions('bad', '0.1.3'))).toBe(true)
  })

  it('distinguishes unpacked offline builds from future store builds', () => {
    expect(isOfflineUnpackedExtension(DEV_BROWSER_EXTENSION_ID)).toBe(true)
    expect(isOfflineUnpackedExtension('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(false)
    expect(isOfflineUnpackedExtension(null)).toBe(false)
    expect(isOfflineUnpackedExtension(undefined)).toBe(false)
  })

  it('routes browser targets, management URLs, and stable dismiss IDs', () => {
    expect(inferExtensionDownloadTarget('edge', 'Microsoft Edge')).toBe('edge')
    expect(inferExtensionDownloadTarget(null, 'Microsoft Edge Beta')).toBe('edge')
    expect(inferExtensionDownloadTarget('chrome', 'Google Chrome')).toBe('chrome')
    expect(inferExtensionDownloadTarget('brave', 'Brave')).toBe('chrome')
    expect(inferExtensionDownloadTarget('arc', 'Arc')).toBe('chrome')
    expect(inferExtensionDownloadTarget('vivaldi', 'Vivaldi')).toBe('chrome')
    expect(inferExtensionDownloadTarget('unknown', 'Chromium')).toBe('chrome')

    expect(browserExtensionManageUrl('edge')).toBe('edge://extensions')
    expect(browserExtensionManageUrl('chrome')).toBe('chrome://extensions')

    expect(browserExtensionDismissId('v0.1.3')).toBe('browser-extension:0.1.3')
    expect(browserExtensionDismissId('0.1.3')).toBe('browser-extension:0.1.3')
  })
})

describe('manifest and GitHub release parsing', () => {
  it('parses valid mirror manifests and rejects insecure or malformed payloads', () => {
    const valid = parseMirrorExtensionManifest({
      version: '0.1.3',
      tag: 'v0.1.3',
      publishedAt: '2026-12-16T00:00:00Z',
      notes: '## What changed\n- Added update banner',
      releaseUrl: 'https://github.com/KettuAI/browser-extension/releases/tag/v0.1.3',
      assets: {
        chrome: {
          name: 'kettu-browser-connector-0.1.3-chrome.zip',
          url: 'https://download.kettu.sh/browser-extension/v0.1.3/kettu-browser-connector-0.1.3-chrome.zip',
          githubUrl:
            'https://github.com/KettuAI/browser-extension/releases/download/v0.1.3/kettu-browser-connector-0.1.3-chrome.zip',
          size: 51200,
          sha256: `sha256:${SHA_CHROME.toUpperCase()}`,
        },
        edge: {
          name: 'kettu-browser-connector-0.1.3-edge.zip',
          url: 'https://download.kettu.sh/browser-extension/v0.1.3/kettu-browser-connector-0.1.3-edge.zip',
          size: 51400,
          sha256: SHA_EDGE,
        },
      },
    })
    expect(valid).not.toBeNull()
    expect(valid?.version).toBe('0.1.3')
    expect(valid?.assets.chrome?.sha256).toBe(SHA_CHROME)
    expect(valid?.assets.edge?.githubUrl).toBe(
      'https://github.com/KettuAI/browser-extension/releases/download/v0.1.3/kettu-browser-connector-0.1.3-edge.zip',
    )

    // Non-HTTPS URL must be rejected.
    expect(
      parseMirrorExtensionManifest({
        version: '0.1.3',
        assets: {
          chrome: {
            name: 'kettu-browser-connector-0.1.3-chrome.zip',
            url: 'http://download.kettu.sh/insecure.zip',
          },
        },
      }),
    ).toBeNull()

    // Path traversal filename must be rejected.
    expect(
      parseMirrorExtensionManifest({
        version: '0.1.3',
        assets: {
          chrome: {
            name: '../evil.zip',
            url: 'https://download.kettu.sh/evil.zip',
          },
        },
      }),
    ).toBeNull()

    // Non-GitHub githubUrl must be rejected.
    expect(
      parseMirrorExtensionManifest({
        version: '0.1.3',
        assets: {
          chrome: {
            name: 'kettu-browser-connector-0.1.3-chrome.zip',
            url: 'https://download.kettu.sh/ok.zip',
            githubUrl: 'https://evil.example/payload.zip',
          },
        },
      }),
    ).toBeNull()

    // Invalid SHA-256 must be rejected.
    expect(
      parseMirrorExtensionManifest({
        version: '0.1.3',
        assets: {
          chrome: {
            name: 'kettu-browser-connector-0.1.3-chrome.zip',
            url: 'https://download.kettu.sh/ok.zip',
            sha256: 'not-a-hash',
          },
        },
      }),
    ).toBeNull()
  })

  it('parses GitHub Releases API payloads including sha256 digests and skips drafts', () => {
    const parsed = parseGitHubExtensionRelease({
      tag_name: 'v0.1.3',
      html_url: 'https://github.com/KettuAI/browser-extension/releases/tag/v0.1.3',
      published_at: '2026-12-16T10:00:00Z',
      body: '## What changed\n- Fixed popup state sync',
      draft: false,
      prerelease: false,
      assets: [
        {
          name: 'kettu-browser-connector-0.1.3-chrome.zip',
          browser_download_url:
            'https://github.com/KettuAI/browser-extension/releases/download/v0.1.3/kettu-browser-connector-0.1.3-chrome.zip',
          size: 40000,
          digest: `sha256:${SHA_CHROME}`,
        },
        {
          name: 'kettu-browser-connector-0.1.3-edge.zip',
          browser_download_url:
            'https://github.com/KettuAI/browser-extension/releases/download/v0.1.3/kettu-browser-connector-0.1.3-edge.zip',
          size: 40100,
          digest: `sha256:${SHA_EDGE}`,
        },
      ],
    })
    expect(parsed).not.toBeNull()
    expect(parsed?.version).toBe('0.1.3')
    expect(parsed?.assets.chrome?.sha256).toBe(SHA_CHROME)
    expect(parsed?.assets.edge?.sha256).toBe(SHA_EDGE)
    expect(parsed?.assets.edge?.url).toBe(parsed?.assets.edge?.githubUrl)

    expect(
      parseGitHubExtensionRelease({
        tag_name: 'v0.1.4',
        draft: true,
        assets: [],
      }),
    ).toBeNull()
  })
})

describe('outdated instance filtering and offer derivation', () => {
  it('filters strictly to outdated unpacked offline instances and skips store or up-to-date builds', () => {
    const instances: ExternalExtensionInstance[] = [
      makeInstance({
        instanceId: 'edge-old',
        browserId: 'edge',
        browserName: 'Microsoft Edge',
        extensionVersion: '0.1.1',
      }),
      makeInstance({
        instanceId: 'chrome-latest',
        browserId: 'chrome',
        browserName: 'Google Chrome',
        extensionVersion: '0.1.3',
      }),
      makeInstance({
        instanceId: 'store-old',
        browserId: 'chrome',
        browserName: 'Google Chrome',
        extensionVersion: '0.1.0',
        extensionId: 'storebuildid12345678901234567890',
      }),
      makeInstance({
        instanceId: 'brave-older',
        browserId: 'brave',
        browserName: 'Brave',
        extensionVersion: '0.1.0',
      }),
    ]

    const outdated = computeOutdatedExtensionInstances(instances, '0.1.3')
    expect(outdated.map((i) => ({ id: i.instanceId, target: i.target }))).toEqual([
      { id: 'edge-old', target: 'edge' },
      { id: 'brave-older', target: 'chrome' },
    ])

    const status: BrowserExtensionUpdateStatus = {
      checking: false,
      checkedAt: 1_700_000_000_000,
      hasOfflineExtension: true,
      currentInstances: [],
      latest: {
        version: '0.1.3',
        tag: 'v0.1.3',
        publishedAt: 1_700_000_000_000,
        notes: null,
        releaseUrl: 'https://github.com/KettuAI/browser-extension/releases/tag/v0.1.3',
        assets: {},
      },
      outdatedInstances: outdated,
      dismissedVersion: null,
      download: emptyBrowserExtensionDownloadState(),
      error: null,
    }

    const offer = deriveBrowserExtensionUpdateOffer(status)
    expect(offer).not.toBeNull()
    expect(offer?.fromVersion).toBe('0.1.0')
    expect(offer?.versionsText).toBe('0.1.0 → 0.1.3')
    expect(offer?.skipped).toBe(false)
    expect(offer?.dismissId).toBe('browser-extension:0.1.3')
    expect(offer?.targets).toEqual(['edge', 'chrome'])
    expect(offer?.primaryTarget).toBe('edge')

    const dismissedOffer = deriveBrowserExtensionUpdateOffer({
      ...status,
      dismissedVersion: '0.1.3',
    })
    expect(dismissedOffer?.skipped).toBe(true)

    const clearedOffer = deriveBrowserExtensionUpdateOffer({
      ...status,
      outdatedInstances: [],
    })
    expect(clearedOffer).toBeNull()
  })
})

describe('parseBrowserExtensionReleaseNotes', () => {
  const bilingualBody = [
    '## What changed',
    '',
    '- **Multi-browser detection** — Report structured `browserId` across Chrome, Edge, and Brave.',
    '- Fixed tab group sync when switching profiles.',
    '',
    '## 中文',
    '',
    '本次更新带来以下改进：',
    '',
    '> 离线版用户请在扩展管理页点击刷新即可生效。',
    '',
    '- **多浏览器识别** — 新增结构化 `browserId` 上报，精准区分 Chrome、Edge 与 Brave。',
    '- 修复切换配置文件时标签组状态不同步的问题。',
    '',
    '## Install',
    '',
    '- Download the zip for your browser and load unpacked.',
  ].join('\n')

  it('extracts Chinese bullets for zh-CN while skipping blockquotes and install instructions', () => {
    const items = parseBrowserExtensionReleaseNotes(bilingualBody, 'zh-CN')
    expect(items).toHaveLength(2)
    expect(items[0]?.title).toBe('多浏览器识别')
    expect(items[0]?.text).toContain('`browserId`')
    expect(items[0]?.tag).toBe('added')
    expect(items[1]?.tag).toBe('fixed')
    expect(items[1]?.text).toContain('修复切换配置文件')
  })

  it('extracts English bullets for en and falls back gracefully when only one language is present', () => {
    const enItems = parseBrowserExtensionReleaseNotes(bilingualBody, 'en')
    expect(enItems).toHaveLength(2)
    expect(enItems[0]?.title).toBe('Multi-browser detection')
    expect(enItems[1]?.tag).toBe('fixed')

    const englishOnly = '## What changed\n- Added automatic reconnect retry.'
    const zhFallback = parseBrowserExtensionReleaseNotes(englishOnly, 'zh-CN')
    expect(zhFallback).toHaveLength(1)
    expect(zhFallback[0]?.text).toContain('automatic reconnect retry')
  })
})

it('keeps the completed version across releases and recomputes it on target switch', () => {
  const dialogInitialInstances = computeOutdatedExtensionInstances(
    [
      makeInstance({ instanceId: 'chrome', browserId: 'chrome', browserName: 'Chrome' }),
      makeInstance({ instanceId: 'edge' }),
    ],
    '0.1.3',
  )
  const state = {
    dialogOpen: true,
    dialogTarget: 'chrome',
    dialogInitialVersion: '0.1.3',
    dialogInitialInstances,
    dialogCompletedVersion: null,
    status: {
      checking: false,
      checkedAt: null,
      hasOfflineExtension: true,
      latest: {
        version: '0.1.3',
        tag: 'v0.1.3',
        publishedAt: null,
        notes: null,
        releaseUrl: '',
        assets: {},
      },
      currentInstances: [{ instanceId: 'edge', target: 'edge' }],
      outdatedInstances: dialogInitialInstances.filter((inst) => inst.target === 'chrome'),
      dismissedVersion: null,
      download: emptyBrowserExtensionDownloadState(),
      error: null,
    },
  } satisfies BrowserExtensionUpdateDialogState
  expect(getExtensionDialogCompletedVersion(state)).toBeNull()
  const legacyStatus = { ...state.status }
  Reflect.deleteProperty(legacyStatus, 'currentInstances')
  expect(getExtensionDialogCompletedVersion({ ...state, status: legacyStatus }, 'edge')).toBeNull()
  const newer = { ...state.status.latest, version: '0.1.4', tag: 'v0.1.4' }
  expect(
    getExtensionDialogCompletedVersion(
      { ...state, status: { ...state.status, latest: newer } },
      'edge',
    ),
  ).toBe('0.1.4')
  const dialogCompletedVersion = getExtensionDialogCompletedVersion(state, 'edge')
  expect(dialogCompletedVersion).toBe('0.1.3')
  const edge = { ...state, dialogTarget: 'edge' as const, dialogCompletedVersion }
  const nextStatus = {
    ...state.status,
    latest: newer,
    currentInstances: [],
    outdatedInstances: dialogInitialInstances,
  }
  expect(getExtensionDialogCompletedVersion({ ...edge, status: nextStatus })).toBe('0.1.3')
  expect(getExtensionDialogCompletedVersion(edge, 'chrome')).toBeNull()
  expect(getExtensionDialogCompletedVersion({ ...edge, status: null })).toBe('0.1.3')
})
