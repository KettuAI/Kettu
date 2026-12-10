import { describe, expect, it } from 'vitest'
import {
  collectVisibleExternalSymlinks,
  folderEntryCount,
  formatExternalSymlinkPreview,
} from './files'

describe('folderEntryCount', () => {
  it('counts files, folders, and optional external symlink folders', () => {
    expect(folderEntryCount({ files: ['a.ts'], folders: ['sub'] })).toBe(2)
    expect(
      folderEntryCount({
        files: ['a.ts'],
        folders: ['sub'],
        externalSymlinks: ['datasets', 'models'],
      }),
    ).toBe(4)
  })
})

describe('collectVisibleExternalSymlinks', () => {
  it('keeps non-ignored external symlinks visible regardless of hideIgnored', () => {
    expect(
      collectVisibleExternalSymlinks({
        externalSymlinks: ['models', 'datasets'],
        ignoredFolders: [],
        hideIgnored: false,
      }),
    ).toEqual(['datasets', 'models'])

    expect(
      collectVisibleExternalSymlinks({
        externalSymlinks: ['models', 'datasets'],
        ignoredFolders: ['dist'],
        hideIgnored: true,
      }),
    ).toEqual(['datasets', 'models'])
  })

  it('includes ignored-folder reads when showing ignored files and hides them when hideIgnored is true', () => {
    const folderReads = {
      dist: { status: 'read', externalSymlinks: ['dist/away'] },
      'dist/sub': { status: 'read', externalSymlinks: ['dist/sub/nested-away'] },
      pending: { status: 'loading' },
      failed: { status: 'failed' },
      stale: { status: 'read', externalSymlinks: ['stale/old-link'] },
    }

    expect(
      collectVisibleExternalSymlinks({
        externalSymlinks: ['root-ext'],
        ignoredFolders: ['dist'],
        hideIgnored: false,
        folderReads,
      }),
    ).toEqual(['dist/away', 'dist/sub/nested-away', 'root-ext'])

    expect(
      collectVisibleExternalSymlinks({
        externalSymlinks: ['root-ext', 'dist/also-ignored'],
        ignoredFolders: ['dist'],
        hideIgnored: true,
        folderReads,
      }),
    ).toEqual(['root-ext'])
  })

  it('deduplicates and sorts external symlink paths', () => {
    expect(
      collectVisibleExternalSymlinks({
        externalSymlinks: ['b-ext', 'a-ext', 'a-ext', ''],
        ignoredFolders: ['dist'],
        hideIgnored: false,
        folderReads: {
          dist: { status: 'read', externalSymlinks: ['dist/z', 'a-ext', ''] },
        },
      }),
    ).toEqual(['a-ext', 'b-ext', 'dist/z'])
  })
})

describe('formatExternalSymlinkPreview', () => {
  it('caps preview items and reports overflow accurately', () => {
    expect(formatExternalSymlinkPreview(['a', 'b'], 5)).toEqual({
      visible: ['a', 'b'],
      overflow: 0,
    })
    expect(formatExternalSymlinkPreview(['a', 'b', 'c', 'd', 'e', 'f', 'g'], 5)).toEqual({
      visible: ['a', 'b', 'c', 'd', 'e'],
      overflow: 2,
    })
    expect(formatExternalSymlinkPreview(['a', 'b'], 0)).toEqual({
      visible: [],
      overflow: 2,
    })
  })
})
