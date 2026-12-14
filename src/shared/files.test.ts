import { describe, expect, it } from 'vitest'
import {
  collectVisibleExternalSymlinks,
  filePreviewHeaderNoteState,
  folderEntryCount,
  formatExternalSymlinkPreview,
  initialFilesNarrowDrawerOpen,
  isMarkdownPath,
  isMarkdownRendered,
  nextFilesDrawerOpenOnWidthChange,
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

describe('isMarkdownPath & isMarkdownRendered', () => {
  it('recognizes Markdown extensions case-insensitively', () => {
    expect(isMarkdownPath('README.md')).toBe(true)
    expect(isMarkdownPath('docs/guide.MARKDOWN')).toBe(true)
    expect(isMarkdownPath('pages/intro.mdx')).toBe(true)
    expect(isMarkdownPath('src/app.ts')).toBe(false)
    expect(isMarkdownPath('src/readme.md.bak')).toBe(false)
  })

  it('renders Markdown unless source view is active or a target line is requested', () => {
    expect(isMarkdownRendered('README.md', false, null)).toBe(true)
    expect(isMarkdownRendered('README.md', true, null)).toBe(false)
    expect(isMarkdownRendered('README.md', false, 12)).toBe(false)
    expect(isMarkdownRendered('src/index.ts', false, null)).toBe(false)
  })
})

describe('filePreviewHeaderNoteState', () => {
  it('omits the header note button in rendered Markdown preview regardless of selection', () => {
    const rendered = isMarkdownRendered('README.md', false, null)
    expect(
      filePreviewHeaderNoteState({
        rendered,
        isAgentFile: false,
        contentKind: 'text',
        selected: null,
      }),
    ).toEqual({ mounted: false, unavailable: true })

    expect(
      filePreviewHeaderNoteState({
        rendered,
        isAgentFile: false,
        contentKind: 'text',
        selected: 'text',
      }),
    ).toEqual({ mounted: false, unavailable: true })

    expect(
      filePreviewHeaderNoteState({
        rendered,
        isAgentFile: false,
        contentKind: 'text',
        selected: [2, 5],
      }),
    ).toEqual({ mounted: false, unavailable: true })
  })

  it('keeps the button stably mounted in code and Markdown source modes and toggles unavailable by selection', () => {
    for (const rendered of [
      isMarkdownRendered('src/index.ts', false, null),
      isMarkdownRendered('README.md', true, null),
      isMarkdownRendered('README.md', false, 42),
    ]) {
      expect(
        filePreviewHeaderNoteState({
          rendered,
          isAgentFile: false,
          contentKind: 'text',
          selected: null,
        }),
      ).toEqual({ mounted: true, unavailable: true })

      expect(
        filePreviewHeaderNoteState({
          rendered,
          isAgentFile: false,
          contentKind: 'text',
          selected: [10, 14],
        }),
      ).toEqual({ mounted: true, unavailable: false })
    }
  })

  it('treats non-line text selections as unavailable in source mode', () => {
    expect(
      filePreviewHeaderNoteState({
        rendered: false,
        isAgentFile: false,
        contentKind: 'text',
        selected: 'text',
      }),
    ).toEqual({ mounted: true, unavailable: true })
  })

  it('omits the button for agent files and non-text or unloaded content', () => {
    expect(
      filePreviewHeaderNoteState({
        rendered: false,
        isAgentFile: true,
        contentKind: 'text',
        selected: [1, 2],
      }),
    ).toEqual({ mounted: false, unavailable: true })

    for (const contentKind of ['media', 'binary', 'too-large', null, undefined] as const) {
      expect(
        filePreviewHeaderNoteState({
          rendered: false,
          isAgentFile: false,
          contentKind,
          selected: [1, 2],
        }),
      ).toEqual({ mounted: false, unavailable: true })
    }
  })
})

describe('initialFilesNarrowDrawerOpen & nextFilesDrawerOpenOnWidthChange', () => {
  it('opens the narrow drawer by default only when no files are open', () => {
    expect(initialFilesNarrowDrawerOpen(false)).toBe(true)
    expect(initialFilesNarrowDrawerOpen(true)).toBe(false)
  })

  it('handles initial width measurements without disturbing narrow empty-state or reveal drawers', () => {
    // Initial narrow measurement keeps empty-state default open and folder reveal open.
    expect(
      nextFilesDrawerOpenOnWidthChange({
        prevWide: null,
        nextWide: false,
        drawerOpen: true,
        railOpen: true,
        hasOpenFiles: false,
      }),
    ).toBe(true)
    expect(
      nextFilesDrawerOpenOnWidthChange({
        prevWide: null,
        nextWide: false,
        drawerOpen: false,
        railOpen: false,
        hasOpenFiles: true,
      }),
    ).toBe(false)

    // Initial wide measurement clears the narrow drawer flag.
    expect(
      nextFilesDrawerOpenOnWidthChange({
        prevWide: null,
        nextWide: true,
        drawerOpen: true,
        railOpen: true,
        hasOpenFiles: false,
      }),
    ).toBe(false)
  })

  it('handles wide/narrow resize transitions cleanly', () => {
    // Narrow -> wide always clears drawerOpen (caller transfers open state to docked rail).
    expect(
      nextFilesDrawerOpenOnWidthChange({
        prevWide: false,
        nextWide: true,
        drawerOpen: true,
        railOpen: true,
        hasOpenFiles: false,
      }),
    ).toBe(false)

    // Wide -> narrow collapses when files are open to keep reading space.
    expect(
      nextFilesDrawerOpenOnWidthChange({
        prevWide: true,
        nextWide: false,
        drawerOpen: false,
        railOpen: true,
        hasOpenFiles: true,
      }),
    ).toBe(false)

    // Wide -> narrow with no open files preserves visible tree and respects an explicitly hidden rail.
    expect(
      nextFilesDrawerOpenOnWidthChange({
        prevWide: true,
        nextWide: false,
        drawerOpen: false,
        railOpen: true,
        hasOpenFiles: false,
      }),
    ).toBe(true)
    expect(
      nextFilesDrawerOpenOnWidthChange({
        prevWide: true,
        nextWide: false,
        drawerOpen: false,
        railOpen: false,
        hasOpenFiles: false,
      }),
    ).toBe(false)

    // Unchanged width preserves current drawer state.
    expect(
      nextFilesDrawerOpenOnWidthChange({
        prevWide: false,
        nextWide: false,
        drawerOpen: false,
        railOpen: false,
        hasOpenFiles: false,
      }),
    ).toBe(false)
  })
})
