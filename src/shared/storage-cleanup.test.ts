import { describe, expect, it } from 'vitest'
import {
  formatCleanPartialFailureDetail,
  isCleanZeroSuccess,
  nextSelectionAfterClean,
  type CleanableStorageCategoryId,
  type StorageCleanItemResult,
} from './storage-cleanup'

function makeItem(
  id: CleanableStorageCategoryId,
  overrides: Partial<StorageCleanItemResult> = {},
): StorageCleanItemResult {
  return {
    id,
    beforeBytes: 1024,
    afterBytes: 0,
    freedBytes: 1024,
    removedFiles: 1,
    ok: true,
    ...overrides,
  }
}

describe('storage-cleanup shared helpers', () => {
  it('preserves failed categories in selection while clearing succeeded ones', () => {
    const previous = new Set<CleanableStorageCategoryId>([
      'rotatedLogs',
      'caches',
      'staleUpdates',
      'searchIndex',
    ])

    const next = nextSelectionAfterClean(previous, {
      items: [
        makeItem('rotatedLogs', { ok: true }),
        makeItem('caches', {
          ok: false,
          afterBytes: 512,
          freedBytes: 512,
          failedEntries: 1,
          error: '1 entry could not be removed (EBUSY)',
        }),
        makeItem('searchIndex', {
          ok: true,
          afterBytes: 256,
          freedBytes: 768,
        }),
      ],
    })

    // Succeeded categories (including rebuilt searchIndex) are unchecked;
    // failed categories and uncleaned selections stay checked.
    expect([...next]).toEqual(['caches', 'staleUpdates'])
  })

  it('keeps all categories selected when every cleaned category fails', () => {
    const previous = new Set<CleanableStorageCategoryId>(['rotatedLogs', 'caches'])
    const next = nextSelectionAfterClean(previous, {
      items: [
        makeItem('rotatedLogs', { ok: false, afterBytes: 1024, freedBytes: 0, removedFiles: 0 }),
        makeItem('caches', { ok: false, afterBytes: 1024, freedBytes: 0, removedFiles: 0 }),
      ],
    })

    expect([...next]).toEqual(['rotatedLogs', 'caches'])
  })

  it('formats partial-failure detail with localized category names and fallback counts', () => {
    const labels: Record<CleanableStorageCategoryId, string> = {
      rotatedLogs: 'Historical rotated logs',
      caches: 'Chromium & HTTP caches',
      staleUpdates: 'Stale update installers',
      searchIndex: 'Full-text search index (search.db)',
    }

    expect(
      formatCleanPartialFailureDetail(
        [makeItem('rotatedLogs', { ok: true }), makeItem('caches', { ok: true })],
        (id) => labels[id],
      ),
    ).toBeNull()

    const detail = formatCleanPartialFailureDetail(
      [
        makeItem('rotatedLogs', {
          ok: false,
          failedEntries: 1,
          error: '1 entry could not be removed (EACCES)',
        }),
        makeItem('caches', { ok: true }),
        makeItem('staleUpdates', {
          ok: false,
          failedEntries: 2,
        }),
        makeItem('searchIndex', {
          ok: false,
          error: 'Full-text search index (search.db): SQLITE_BUSY',
        }),
      ],
      (id) => labels[id],
    )

    expect(detail).toBe(
      'Historical rotated logs: 1 entry could not be removed (EACCES); ' +
        'Stale update installers: 2 entries could not be removed; ' +
        'Full-text search index (search.db): SQLITE_BUSY',
    )
  })

  it('distinguishes clean zero-byte completion from zero-byte failure', () => {
    expect(
      isCleanZeroSuccess({
        freedBytes: 0,
        items: [makeItem('searchIndex', { ok: true, freedBytes: 0, afterBytes: 1024 })],
      }),
    ).toBe(true)

    expect(
      isCleanZeroSuccess({
        freedBytes: 0,
        items: [makeItem('rotatedLogs', { ok: false, freedBytes: 0, afterBytes: 1024 })],
      }),
    ).toBe(false)

    expect(
      isCleanZeroSuccess({
        freedBytes: 512,
        items: [makeItem('rotatedLogs', { ok: true, freedBytes: 512, afterBytes: 0 })],
      }),
    ).toBe(false)
  })
})
