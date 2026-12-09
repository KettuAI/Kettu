import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import type { AppStateStore } from './app-state'

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  const app = Object.assign(new Emitter(), {
    name: 'Kettu',
    isPackaged: true,
    getVersion: () => '0.1.55',
    getPath: () => '/tmp/kettu-release-notes-test',
    quit: vi.fn(),
    relaunch: vi.fn(),
    isInApplicationsFolder: () => true,
    moveToApplicationsFolder: () => false,
    commandLine: {
      hasSwitch: () => false,
      getSwitchValue: () => '',
    },
  })
  return {
    app,
    autoUpdater: new Emitter(),
    shell: {
      openPath: vi.fn(async () => ''),
    },
  }
})

vi.mock('./events', () => ({
  broadcast: vi.fn(),
}))

const { Updater } = await import('./updater')

function createAppState(): AppStateStore {
  const state = {
    lastRunVersion: '0.1.55',
    dismissedUpdate: null,
    updateAfterMove: null,
    updateSources: null,
  }
  return {
    get: () => state,
    update: (patch: Partial<typeof state>) => {
      Object.assign(state, patch)
    },
  } as unknown as AppStateStore
}

function githubSettings(): SettingsFile {
  return {
    ...DEFAULT_SETTINGS,
    updates: {
      ...DEFAULT_SETTINGS.updates,
      source: 'github',
    },
  }
}

function jsonResponse(payload: unknown, init?: { status?: number; etag?: string }): Response {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (init?.etag) headers.set('etag', init.etag)
  return new Response(JSON.stringify(payload), {
    status: init?.status ?? 200,
    headers,
  })
}

describe('Updater.releaseNotesRange', () => {
  let dir = ''
  const createdUpdaters: InstanceType<typeof Updater>[] = []

  const track = (updater: InstanceType<typeof Updater>) => {
    createdUpdaters.push(updater)
    return updater
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-updater-rn-'))
  })

  afterEach(async () => {
    await Promise.all(createdUpdaters.splice(0).map((item) => item.flush()))
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('uses single-release fetch without listing releases for adjacent patch upgrades', async () => {
    const requestedUrls: string[] = []
    const updater = track(
      new Updater({
        appState: createAppState(),
        settings: githubSettings,
        requestRestart: () => false,
        waitableSessions: async () => 0,
        requestMove: () => {},
        releaseNotesCachePath: join(dir, 'cache.json'),
        fetchReleaseNotes: async (url) => {
          requestedUrls.push(url)
          return jsonResponse({
            tag_name: 'v0.1.59',
            published_at: '2026-12-08T20:00:00Z',
            body: '## 中文\n- **新增功能**：相邻版本更新',
            html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.59',
          })
        },
      }),
    )

    const range = await updater.releaseNotesRange('0.1.59', { fromVersion: '0.1.58' })
    expect(range.fromVersion).toBe('0.1.58')
    expect(range.toVersion).toBe('0.1.59')
    expect(range.releases.map((item) => item.version)).toEqual(['0.1.59'])
    expect(requestedUrls).toEqual([
      'https://api.github.com/repos/KettuAI/Kettu/releases/tags/v0.1.59',
    ])
  })

  it('aggregates intermediate releases in descending order with one list request and caches subsequent reads', async () => {
    const requestedUrls: string[] = []
    const updater = track(
      new Updater({
        appState: createAppState(),
        settings: githubSettings,
        requestRestart: () => false,
        waitableSessions: async () => 0,
        requestMove: () => {},
        releaseNotesCachePath: join(dir, 'cache.json'),
        fetchReleaseNotes: async (url) => {
          requestedUrls.push(url)
          return jsonResponse(
            [
              {
                tag_name: 'v0.1.60',
                published_at: '2026-12-09T01:00:00Z',
                body: 'future version',
                html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.60',
              },
              {
                tag_name: 'v0.1.59',
                published_at: '2026-12-08T20:00:00Z',
                body: '## 中文\n- **模型服务商**：新增直连服务商',
                html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.59',
              },
              {
                tag_name: 'v0.1.58-beta.1',
                prerelease: true,
                published_at: '2026-12-08T12:00:00Z',
                body: 'beta build',
                html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.58-beta.1',
              },
              {
                tag_name: 'v0.1.58',
                published_at: '2026-12-08T10:00:00Z',
                body: '## 中文\n- **市场重设计**：优化安装流程',
                html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.58',
              },
              {
                tag_name: 'v0.1.57',
                draft: true,
                published_at: '2026-12-07T20:00:00Z',
                body: 'draft release',
                html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.57',
              },
              {
                tag_name: 'v0.1.56',
                published_at: '2026-12-07T10:00:00Z',
                body: '## 中文\n- **死锁修复**：修复工作流重入死锁',
                html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.56',
              },
              {
                tag_name: 'v0.1.55',
                published_at: '2026-12-07T08:00:00Z',
                body: 'current version',
                html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.55',
              },
            ],
            { etag: '"releases-etag-1"' },
          )
        },
      }),
    )

    const range = await updater.releaseNotesRange('0.1.59', { fromVersion: '0.1.55' })
    expect(range.fromVersion).toBe('0.1.55')
    expect(range.toVersion).toBe('0.1.59')
    expect(range.partial).toBeUndefined()
    expect(range.releases.map((item) => item.version)).toEqual(['0.1.59', '0.1.58', '0.1.56'])
    expect(requestedUrls).toEqual([
      'https://api.github.com/repos/KettuAI/Kettu/releases?per_page=30&page=1',
    ])

    // 二次查询直接命中区间内存缓存，单版本查询直接命中已落盘的缓存条目，不触发额外网络请求。
    const again = await updater.releaseNotesRange('0.1.59', { fromVersion: '0.1.55' })
    expect(again.releases.map((item) => item.version)).toEqual(['0.1.59', '0.1.58', '0.1.56'])
    const single = await updater.releaseNotes('0.1.56')
    expect(single.version).toBe('0.1.56')
    expect(requestedUrls).toHaveLength(1)
  })

  it('falls back gracefully to persisted cache and marks partial when offline or rate-limited', async () => {
    const cachePath = join(dir, 'cache.json')
    let now = 1_700_000_000_000

    // 先在线拉取目标单版本使其写入持久化缓存。
    const onlineUpdater = track(
      new Updater({
        appState: createAppState(),
        settings: githubSettings,
        requestRestart: () => false,
        waitableSessions: async () => 0,
        requestMove: () => {},
        releaseNotesCachePath: cachePath,
        now: () => now,
        fetchReleaseNotes: async () =>
          jsonResponse({
            tag_name: 'v0.1.59',
            published_at: '2026-12-08T20:00:00Z',
            body: '## 中文\n- **缓存版本**：离线仍可查看',
            html_url: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.59',
          }),
      }),
    )
    await onlineUpdater.releaseNotes('0.1.59')
    await onlineUpdater.flush()

    // 模拟重启后完全离线（或 GitHub API 403 限流），跨版本查询优雅降级返回本地已缓存版本。
    now += 60_000
    const offlineUpdater = track(
      new Updater({
        appState: createAppState(),
        settings: githubSettings,
        requestRestart: () => false,
        waitableSessions: async () => 0,
        requestMove: () => {},
        releaseNotesCachePath: cachePath,
        now: () => now,
        fetchReleaseNotes: async () => new Response('rate limited', { status: 403 }),
      }),
    )

    const range = await offlineUpdater.releaseNotesRange('0.1.59', { fromVersion: '0.1.55' })
    expect(range.partial).toBe(true)
    expect(range.releases.map((item) => item.version)).toEqual(['0.1.59'])
  })

  it('revalidates page 1 via If-None-Match 304 after TTL expires', async () => {
    let now = 1_700_000_000_000
    const headersSeen: Array<Record<string, string>> = []
    const updater = track(
      new Updater({
        appState: createAppState(),
        settings: githubSettings,
        requestRestart: () => false,
        waitableSessions: async () => 0,
        requestMove: () => {},
        releaseNotesCachePath: join(dir, 'cache.json'),
        now: () => now,
        fetchReleaseNotes: async (_url, init) => {
          const record = (init.headers ?? {}) as Record<string, string>
          headersSeen.push(record)
          if (record['If-None-Match'] === '"etag-page1"') {
            return new Response(null, { status: 304, headers: { etag: '"etag-page1"' } })
          }
          return jsonResponse(
            [
              { tag_name: 'v0.1.59', published_at: null, body: 'v59', html_url: '' },
              { tag_name: 'v0.1.58', published_at: null, body: 'v58', html_url: '' },
              { tag_name: 'v0.1.57', published_at: null, body: 'v57', html_url: '' },
              { tag_name: 'v0.1.56', published_at: null, body: 'v56', html_url: '' },
            ],
            { etag: '"etag-page1"' },
          )
        },
      }),
    )

    const first = await updater.releaseNotesRange('0.1.59', { fromVersion: '0.1.56' })
    expect(first.releases.map((item) => item.version)).toEqual(['0.1.59', '0.1.58', '0.1.57'])

    // 超过 10 分钟列表缓存 TTL 后查询不同区间，复用第 1 页 ETag 发起条件请求并收到 304。
    now += 15 * 60 * 1000
    const second = await updater.releaseNotesRange('0.1.58', { fromVersion: '0.1.56' })
    expect(second.releases.map((item) => item.version)).toEqual(['0.1.58', '0.1.57'])
    expect(headersSeen).toHaveLength(2)
    expect(headersSeen[1]!['If-None-Match']).toBe('"etag-page1"')
  })

  it('truncates ranges exceeding the requested limit and marks truncated', async () => {
    const updater = track(
      new Updater({
        appState: createAppState(),
        settings: githubSettings,
        requestRestart: () => false,
        waitableSessions: async () => 0,
        requestMove: () => {},
        releaseNotesCachePath: join(dir, 'cache.json'),
        fetchReleaseNotes: async () =>
          jsonResponse([
            { tag_name: 'v0.1.59', published_at: null, body: 'v59', html_url: '' },
            { tag_name: 'v0.1.58', published_at: null, body: 'v58', html_url: '' },
            { tag_name: 'v0.1.57', published_at: null, body: 'v57', html_url: '' },
            { tag_name: 'v0.1.56', published_at: null, body: 'v56', html_url: '' },
            { tag_name: 'v0.1.55', published_at: null, body: 'v55', html_url: '' },
          ]),
      }),
    )

    const range = await updater.releaseNotesRange('0.1.59', {
      fromVersion: '0.1.55',
      limit: 2,
    })
    expect(range.releases.map((item) => item.version)).toEqual(['0.1.59', '0.1.58'])
    expect(range.truncated).toBe(true)
  })
})
