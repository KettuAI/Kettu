import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ReleaseNotesCache } from './release-notes-cache'

describe('ReleaseNotesCache.listInRange', () => {
  let dir = ''

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-rn-cache-'))
  })

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('persists entries and returns releases in (fromVersion, toVersion] in descending order', async () => {
    const filePath = join(dir, 'release-notes-cache.json')
    const cache = new ReleaseNotesCache(filePath, { now: () => 1_700_000_000_000 })

    await cache.set({
      version: '0.1.55',
      publishedAt: '2026-12-06T00:00:00Z',
      body: 'v0.1.55 notes',
      htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.55',
      etag: null,
      source: 'github',
    })
    await cache.set({
      version: '0.1.57',
      publishedAt: '2026-12-07T00:00:00Z',
      body: 'v0.1.57 notes',
      htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.57',
      etag: null,
      source: 'github',
    })
    await cache.set({
      version: '0.1.58-rc.1',
      publishedAt: '2026-12-08T00:00:00Z',
      body: 'prerelease notes',
      htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.58-rc.1',
      etag: null,
      source: 'github',
    })
    await cache.set({
      version: '0.1.59',
      publishedAt: '2026-12-08T12:00:00Z',
      body: 'v0.1.59 notes',
      htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.59',
      etag: null,
      source: 'github',
    })
    await cache.set({
      version: '0.1.60',
      publishedAt: '2026-12-09T00:00:00Z',
      body: 'v0.1.60 notes',
      htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.60',
      etag: null,
      source: 'github',
    })
    await cache.flush()

    // 从新的缓存实例读取磁盘数据，验证持久化与区间筛选（排除 0.1.55、0.1.58-rc.1 与 0.1.60）。
    const reloaded = new ReleaseNotesCache(filePath, { now: () => 1_700_000_000_000 })
    const range = await reloaded.listInRange('0.1.55', '0.1.59')
    expect(range.map((entry) => entry.version)).toEqual(['0.1.59', '0.1.57'])
  })
})
