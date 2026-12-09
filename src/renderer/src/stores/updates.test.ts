import { beforeEach, describe, expect, it } from 'vitest'
import type { ReleaseNotesRange } from '@shared/updates'
import {
  clearReleaseNotesCache,
  deleteCachedReleaseNotesRange,
  getCachedReleaseNotes,
  getCachedReleaseNotesRange,
  releaseNotesRangeCacheKey,
  setCachedReleaseNotesRange,
} from './updates'

describe('updates store release notes range cache', () => {
  beforeEach(() => {
    clearReleaseNotesCache()
  })

  it('normalizes range keys and treats invalid or newer fromVersion as single-version lookups', () => {
    expect(releaseNotesRangeCacheKey('v0.1.59', 'v0.1.54')).toBe('0.1.54->0.1.59')
    expect(releaseNotesRangeCacheKey('0.1.59', '0.1.59')).toBe('0.1.59')
    expect(releaseNotesRangeCacheKey('0.1.59', '0.1.60')).toBe('0.1.59')
    expect(releaseNotesRangeCacheKey('0.1.59', null)).toBe('0.1.59')
  })

  it('caches ranges and hydrates per-version cache entries for instant cross-modal reuse', () => {
    const range: ReleaseNotesRange = {
      fromVersion: '0.1.56',
      toVersion: '0.1.59',
      releases: [
        {
          version: '0.1.59',
          publishedAt: '2026-12-08T20:00:00Z',
          body: '## 中文\n- **新特性**：支持区间聚合',
          htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.59',
        },
        {
          version: '0.1.58',
          publishedAt: '2026-12-08T10:00:00Z',
          body: '## 中文\n- **修复**：修复缓存问题',
          htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.58',
        },
      ],
    }

    setCachedReleaseNotesRange(range, '0.1.56')
    expect(getCachedReleaseNotesRange('0.1.59', '0.1.56')).toEqual(range)
    expect(getCachedReleaseNotes('0.1.59')?.version).toBe('0.1.59')
    expect(getCachedReleaseNotes('0.1.58')?.version).toBe('0.1.58')

    deleteCachedReleaseNotesRange('0.1.59', '0.1.56')
    expect(getCachedReleaseNotesRange('0.1.59', '0.1.56')).toBeUndefined()
    expect(getCachedReleaseNotes('0.1.59')).toBeUndefined()
  })
})
