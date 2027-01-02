import { describe, expect, it, vi } from 'vitest'
import enFiles from './locales/en/files.json'
import zhFiles from './locales/zh-CN/files.json'
import { createUnsavedGuardController } from './unsaved-guard'
import {
  FILE_LIST_LIMIT,
  FILE_MATCH_CHARS,
  FILE_SEARCH_LIMIT,
  MAX_FILE_NAME_LENGTH,
  collectVisibleExternalSymlinks,
  copyFileName,
  createHostBrowserDeleteRunner,
  createHostFileBrowserState,
  createHostFilePreviewState,
  executeHostBrowserDelete,
  filePreviewHeaderNoteState,
  filterFolderReadEntries,
  findDuplicateBatchMoveTarget,
  findSelfContainedBatchTarget,
  folderEntryCount,
  formatExternalSymlinkPreview,
  formatFileMatchPreview,
  getHostFileSaveTarget,
  hostFileBrowserReducer,
  hostFilePreviewReducer,
  initialFilesNarrowDrawerOpen,
  isCurrentTreeEditSession,
  isHostFilePreviewDirty,
  isHostPathWithin,
  isMarkdownPath,
  isMarkdownRendered,
  isNameTooLongError,
  isRelativePathWithin,
  mergeRootFileSearchResults,
  nextFilesDrawerOpenOnWidthChange,
  onlyLineCountsChanged,
  pruneClipboardPathsForRemoval,
  remapHostPath,
  remapMovedRelativePath,
  resolveCodeEditorLineAtClientY,
  resolveFileSearchTruncationNotice,
  resolveFileSearchView,
  resolveHostBrowserCloseAttempt,
  resolveHostInlineInputKeyDown,
  resolveHostPathDraftInput,
  resolveHostRenameName,
  resolveMovedPairs,
  resolveOpenFileTarget,
  resolveSettledFileSearch,
  resolveTreeEditTarget,
  retainLazyFolderReadKeys,
  shouldReadFolderOnDemand,
  shouldRefreshFilesForGitStatus,
  shouldReloadHostBrowserDir,
  shouldRestoreCutClipboard,
  syncClipboardPathsForMoves,
  type CodeEditorLineLookupView,
  type FileContent,
  type GitStatusWorkingTreeSnapshot,
  type HostBrowserDeleteTarget,
  type HostFsEntry,
  type RootFileSearchState,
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

  it('includes external symlinks read from expanded partialFolders even when hideIgnored is true', () => {
    const folderReads = {
      'data/sub': {
        status: 'read',
        externalSymlinks: ['data/sub/ext-dataset', 'data/sub/ignored-dir/secret'],
      },
      'dist/nested': {
        status: 'read',
        externalSymlinks: ['dist/nested/ignored-ext'],
      },
    }

    expect(
      collectVisibleExternalSymlinks({
        externalSymlinks: ['root-ext'],
        ignoredFolders: ['dist', 'data/sub/ignored-dir'],
        partialFolders: ['data'],
        hideIgnored: true,
        folderReads,
      }),
    ).toEqual(['data/sub/ext-dataset', 'root-ext'])

    expect(
      collectVisibleExternalSymlinks({
        externalSymlinks: ['root-ext'],
        ignoredFolders: ['dist', 'data/sub/ignored-dir'],
        partialFolders: ['data'],
        hideIgnored: false,
        folderReads,
      }),
    ).toEqual([
      'data/sub/ext-dataset',
      'data/sub/ignored-dir/secret',
      'dist/nested/ignored-ext',
      'root-ext',
    ])
  })
})

describe('partialFolders lazy expansion helpers (#6748)', () => {
  it('reads partialFolders on demand regardless of hideIgnored while gating ignoredFolders', () => {
    expect(
      shouldReadFolderOnDemand({
        folder: 'packages/app/data',
        ignoredFolders: ['dist'],
        partialFolders: ['packages/app'],
        hideIgnored: true,
      }),
    ).toBe(true)
    expect(
      shouldReadFolderOnDemand({
        folder: 'dist/assets',
        ignoredFolders: ['dist'],
        partialFolders: ['packages/app'],
        hideIgnored: true,
      }),
    ).toBe(false)
    expect(
      shouldReadFolderOnDemand({
        folder: 'dist/assets',
        ignoredFolders: ['dist'],
        partialFolders: ['packages/app'],
        hideIgnored: false,
      }),
    ).toBe(true)
    expect(
      shouldReadFolderOnDemand({
        folder: 'src/utils',
        ignoredFolders: ['dist'],
        partialFolders: ['packages/app'],
        hideIgnored: false,
      }),
    ).toBe(false)
    expect(
      shouldReadFolderOnDemand({
        folder: '',
        ignoredFolders: ['dist'],
        partialFolders: ['packages/app'],
        hideIgnored: false,
      }),
    ).toBe(false)
  })

  it('retains cached folderReads inside either ignoredFolders or partialFolders and prunes resolved ones', () => {
    expect(
      retainLazyFolderReadKeys(
        ['dist', 'dist/sub', 'data', 'data/sub', 'src', 'old-partial'],
        ['dist'],
        ['data'],
      ),
    ).toEqual(['dist', 'dist/sub', 'data', 'data/sub'])

    expect(retainLazyFolderReadKeys(['data', 'data/sub'], [], [])).toEqual([])
  })

  it('filters known gitignored entries from partialFolder reads only when hideIgnored is enabled', () => {
    const read = {
      files: ['data/index.ts', 'data/debug.log', 'data/dist/bundle.js'],
      folders: ['data/src', 'data/dist'],
      externalSymlinks: ['data/ext-ok', 'data/dist/ext-ignored'],
      truncated: false,
    }
    const ignored = new Set(['data/debug.log'])
    const ignoredFolders = new Set(['data/dist'])

    expect(filterFolderReadEntries(read, { hideIgnored: true, ignored, ignoredFolders })).toEqual({
      files: ['data/index.ts'],
      folders: ['data/src'],
      externalSymlinks: ['data/ext-ok'],
      truncated: false,
    })

    expect(filterFolderReadEntries(read, { hideIgnored: false, ignored, ignoredFolders })).toBe(
      read,
    )
  })

  it('keeps truncation notice locale strings synchronized between en and zh-CN', () => {
    expect(FILE_LIST_LIMIT).toBe(50_000)
    expect(enFiles.tree.truncatedTitle).toContain('{{limit, number}}')
    expect(zhFiles.tree.truncatedTitle).toContain('{{limit, number}}')
    expect(enFiles.tree.truncatedHint).toContain('.gitignore')
    expect(zhFiles.tree.truncatedHint).toContain('.gitignore')
    expect(enFiles.tree.truncatedRoots).toContain('{{roots}}')
    expect(zhFiles.tree.truncatedRoots).toContain('{{roots}}')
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

describe('hostFilePreviewReducer & save target coherence (#6161)', () => {
  const entryA: HostFsEntry = {
    name: 'preview-a.txt',
    path: '/tmp/preview-a.txt',
    kind: 'file',
    size: 9,
    mtimeMs: 1,
    hidden: false,
    readable: true,
    writable: true,
  }
  const entryB: HostFsEntry = {
    name: 'preview-b.txt',
    path: '/tmp/preview-b.txt',
    kind: 'file',
    size: 9,
    mtimeMs: 2,
    hidden: false,
    readable: true,
    writable: true,
  }
  const contentA: FileContent = {
    kind: 'text',
    path: entryA.path,
    size: 9,
    text: 'content A',
    version: 'ver-a',
    editable: true,
  }
  const contentB: FileContent = {
    kind: 'text',
    path: entryB.path,
    size: 9,
    text: 'content B',
    version: 'ver-b',
    editable: true,
  }

  it('discards a slow read for file A after switching to file B and preserves B as save target', () => {
    let state = createHostFilePreviewState('host-1')
    state = hostFilePreviewReducer(state, {
      type: 'startRead',
      seq: 1,
      hostId: 'host-1',
      entry: entryA,
    })
    state = hostFilePreviewReducer(state, {
      type: 'startRead',
      seq: 2,
      hostId: 'host-1',
      entry: entryB,
    })

    // File B resolves first.
    state = hostFilePreviewReducer(state, {
      type: 'finishRead',
      seq: 2,
      hostId: 'host-1',
      path: entryB.path,
      content: contentB,
    })
    expect(state.selected?.path).toBe(entryB.path)
    expect(state.preview).toEqual(contentB)
    expect(state.draftText).toBe('content B')
    expect(state.loading).toBe(false)

    // Slow read for file A resolves last: must not overwrite B's preview, draft, or version.
    state = hostFilePreviewReducer(state, {
      type: 'finishRead',
      seq: 1,
      hostId: 'host-1',
      path: entryA.path,
      content: contentA,
    })
    expect(state.selected?.path).toBe(entryB.path)
    expect(state.preview).toEqual(contentB)
    expect(state.draftText).toBe('content B')

    // Editing and resolving the save target must combine B's path, B's draft, and B's version.
    state = hostFilePreviewReducer(state, { type: 'editDraft', text: 'content B edited' })
    expect(isHostFilePreviewDirty(state)).toBe(true)
    expect(getHostFileSaveTarget(state, 'host-1')).toEqual({
      seq: 2,
      hostId: 'host-1',
      path: entryB.path,
      text: 'content B edited',
      version: 'ver-b',
    })
    // Host mismatch must never produce a save target for another host.
    expect(getHostFileSaveTarget(state, 'host-2')).toBeNull()
  })

  it('ignores stale read failures and stale responses after preview is cleared or closed', () => {
    let state = createHostFilePreviewState('host-1')
    state = hostFilePreviewReducer(state, {
      type: 'startRead',
      seq: 1,
      hostId: 'host-1',
      entry: entryA,
    })
    state = hostFilePreviewReducer(state, {
      type: 'startRead',
      seq: 2,
      hostId: 'host-1',
      entry: entryB,
    })

    // File A fails while B is still loading: must not clear loading or show A's error.
    state = hostFilePreviewReducer(state, {
      type: 'failRead',
      seq: 1,
      hostId: 'host-1',
      path: entryA.path,
      error: 'ENOENT',
    })
    expect(state.loading).toBe(true)
    expect(state.error).toBeNull()

    // Dialog closes or host switches -> clear with newer sequence.
    state = hostFilePreviewReducer(state, { type: 'clear', seq: 3, hostId: 'host-2' })
    expect(state.selected).toBeNull()
    expect(state.loading).toBe(false)

    // File B finishes after close/host-switch -> must be discarded.
    state = hostFilePreviewReducer(state, {
      type: 'finishRead',
      seq: 2,
      hostId: 'host-1',
      path: entryB.path,
      content: contentB,
    })
    expect(state.selected).toBeNull()
    expect(state.preview).toBeNull()
    expect(state.draftText).toBeNull()
  })

  it('guards in-flight save completion against switching files and preserves newer edits', () => {
    let state = createHostFilePreviewState(null)
    state = hostFilePreviewReducer(state, {
      type: 'startRead',
      seq: 1,
      hostId: null,
      entry: entryA,
    })
    state = hostFilePreviewReducer(state, {
      type: 'finishRead',
      seq: 1,
      hostId: null,
      path: entryA.path,
      content: contentA,
    })
    state = hostFilePreviewReducer(state, { type: 'editDraft', text: 'content A v2' })
    state = hostFilePreviewReducer(state, {
      type: 'startSave',
      seq: 1,
      hostId: null,
      path: entryA.path,
    })
    expect(state.saving).toBe(true)

    // User continues typing while save is in flight: save updates baseline version/text without
    // losing the newer draft edits.
    state = hostFilePreviewReducer(state, { type: 'editDraft', text: 'content A v3' })
    state = hostFilePreviewReducer(state, {
      type: 'finishSave',
      seq: 1,
      hostId: null,
      path: entryA.path,
      savedText: 'content A v2',
      version: 'ver-a-2',
    })
    expect(state.saving).toBe(false)
    expect(state.preview?.kind === 'text' ? state.preview.version : null).toBe('ver-a-2')
    expect(state.draftText).toBe('content A v3')
    expect(isHostFilePreviewDirty(state)).toBe(true)

    // Start another save, then switch to file B before save resolves: old finishSave is ignored.
    state = hostFilePreviewReducer(state, {
      type: 'startSave',
      seq: 1,
      hostId: null,
      path: entryA.path,
    })
    state = hostFilePreviewReducer(state, {
      type: 'startRead',
      seq: 2,
      hostId: null,
      entry: entryB,
    })
    state = hostFilePreviewReducer(state, {
      type: 'finishRead',
      seq: 2,
      hostId: null,
      path: entryB.path,
      content: contentB,
    })
    state = hostFilePreviewReducer(state, {
      type: 'finishSave',
      seq: 1,
      hostId: null,
      path: entryA.path,
      savedText: 'content A v3',
      version: 'ver-a-3',
    })
    expect(state.selected?.path).toBe(entryB.path)
    expect(state.preview).toEqual(contentB)
    expect(state.draftText).toBe('content B')
  })

  it('rejects mismatched response paths and only clears matching paths on delete/rename', () => {
    let state = createHostFilePreviewState('host-1')
    state = hostFilePreviewReducer(state, {
      type: 'startRead',
      seq: 1,
      hostId: 'host-1',
      entry: entryB,
    })
    // Response claims content for A even under B's seq: rejected.
    state = hostFilePreviewReducer(state, {
      type: 'finishRead',
      seq: 1,
      hostId: 'host-1',
      path: entryB.path,
      content: contentA,
    })
    expect(state.preview).toBeNull()
    expect(state.loading).toBe(true)

    // Deleting unrelated file A leaves B intact.
    state = hostFilePreviewReducer(state, {
      type: 'clearIfPath',
      seq: 2,
      hostId: 'host-1',
      path: entryA.path,
    })
    expect(state.selected?.path).toBe(entryB.path)
    expect(state.seq).toBe(1)

    // Deleting selected file B clears state and bumps seq so late read for B is discarded.
    state = hostFilePreviewReducer(state, {
      type: 'clearIfPath',
      seq: 2,
      hostId: 'host-1',
      path: entryB.path,
    })
    expect(state.selected).toBeNull()
    expect(state.seq).toBe(2)
    state = hostFilePreviewReducer(state, {
      type: 'finishRead',
      seq: 1,
      hostId: 'host-1',
      path: entryB.path,
      content: contentB,
    })
    expect(state.preview).toBeNull()
  })
})

describe('hostFileBrowserReducer & mutation reload guard (#6488)', () => {
  const sampleEntry: HostFsEntry = {
    name: 'readme.md',
    path: '/home/a/readme.md',
    kind: 'file',
    size: 42,
    mtimeMs: 1,
    hidden: false,
    readable: true,
    writable: true,
  }

  it('clears roots, entries, currentPath, pathDraft, and parentPath on host switch and ignores stale host updates', () => {
    let state = createHostFileBrowserState('host-a', true)
    state = hostFileBrowserReducer(state, {
      type: 'rootsLoaded',
      hostId: 'host-a',
      sep: '/',
      roots: [{ label: 'Home', path: '/home/a', kind: 'home' }],
    })
    state = hostFileBrowserReducer(state, {
      type: 'dirLoaded',
      hostId: 'host-a',
      path: '/home/a/docs',
      parent: '/home/a',
      entries: [sampleEntry],
      truncated: true,
    })
    expect(state.roots).toHaveLength(1)
    expect(state.entries).toHaveLength(1)
    expect(state.currentPath).toBe('/home/a/docs')
    expect(state.pathDraft).toBe('/home/a/docs')
    expect(state.parentPath).toBe('/home/a')

    // Switch to host-b: all host-a listing state clears immediately before fs.roots resolves.
    state = hostFileBrowserReducer(state, { type: 'reset', hostId: 'host-b', loading: true })
    expect(state).toEqual({
      hostId: 'host-b',
      sep: '/',
      roots: [],
      currentPath: '',
      pathDraft: '',
      parentPath: null,
      entries: [],
      truncated: false,
      loading: true,
      error: null,
    })

    // Late host-a response must be ignored.
    const afterStale = hostFileBrowserReducer(state, {
      type: 'dirLoaded',
      hostId: 'host-a',
      path: '/home/a/other',
      parent: '/home/a',
      entries: [sampleEntry],
      truncated: false,
    })
    expect(afterStale).toBe(state)

    // If host-b fails to load roots, error is shown with empty roots/entries (never host-a's).
    state = hostFileBrowserReducer(state, {
      type: 'fail',
      hostId: 'host-b',
      error: 'Host offline',
    })
    expect(state.loading).toBe(false)
    expect(state.error).toBe('Host offline')
    expect(state.roots).toEqual([])
    expect(state.entries).toEqual([])
    expect(state.currentPath).toBe('')
    expect(state.pathDraft).toBe('')
  })

  it('only reloads after an async mutation when still open on the same host and directory', () => {
    expect(
      shouldReloadHostBrowserDir(
        { open: true, hostId: 'host-a', currentPath: '/home/a/docs' },
        { hostId: 'host-a', dir: '/home/a/docs' },
      ),
    ).toBe(true)

    // User navigated to another folder before mutation completed: do not snap back.
    expect(
      shouldReloadHostBrowserDir(
        { open: true, hostId: 'host-a', currentPath: '/home/a/other' },
        { hostId: 'host-a', dir: '/home/a/docs' },
      ),
    ).toBe(false)

    // User switched hosts or closed dialog before mutation completed.
    expect(
      shouldReloadHostBrowserDir(
        { open: true, hostId: 'host-b', currentPath: '/home/a/docs' },
        { hostId: 'host-a', dir: '/home/a/docs' },
      ),
    ).toBe(false)
    expect(
      shouldReloadHostBrowserDir(
        { open: false, hostId: 'host-a', currentPath: '/home/a/docs' },
        { hostId: 'host-a', dir: '/home/a/docs' },
      ),
    ).toBe(false)
  })
})

describe('host file browser unsaved guard & normalized dirty state (#6202)', () => {
  const writableFile: HostFsEntry = {
    name: 'notes.md',
    path: '/home/user/notes.md',
    kind: 'file',
    size: 16,
    mtimeMs: 1,
    hidden: false,
    readable: true,
    writable: true,
  }
  const readOnlyFile: HostFsEntry = {
    ...writableFile,
    name: 'readonly.conf',
    path: '/home/user/readonly.conf',
    writable: false,
  }

  it('clears dirty when edits are reverted, including CRLF files normalized to LF by textarea', () => {
    let state = createHostFilePreviewState('host-win')
    state = hostFilePreviewReducer(state, {
      type: 'startRead',
      seq: 1,
      hostId: 'host-win',
      entry: writableFile,
    })
    state = hostFilePreviewReducer(state, {
      type: 'finishRead',
      seq: 1,
      hostId: 'host-win',
      path: writableFile.path,
      content: {
        kind: 'text',
        path: writableFile.path,
        size: 14,
        text: 'line 1\r\nline 2',
        version: 'v1',
        editable: true,
      },
    })
    expect(isHostFilePreviewDirty(state)).toBe(false)

    state = hostFilePreviewReducer(state, { type: 'editDraft', text: 'line 1\nline 2\nextra' })
    expect(isHostFilePreviewDirty(state)).toBe(true)

    // Reverting to LF-only textarea value clears dirty against the CRLF baseline.
    state = hostFilePreviewReducer(state, { type: 'editDraft', text: 'line 1\nline 2' })
    expect(isHostFilePreviewDirty(state)).toBe(false)
  })

  it('ignores draft edits and returns no save target for read-only files', () => {
    let state = createHostFilePreviewState('host-1')
    state = hostFilePreviewReducer(state, {
      type: 'startRead',
      seq: 1,
      hostId: 'host-1',
      entry: readOnlyFile,
    })
    state = hostFilePreviewReducer(state, {
      type: 'finishRead',
      seq: 1,
      hostId: 'host-1',
      path: readOnlyFile.path,
      content: {
        kind: 'text',
        path: readOnlyFile.path,
        size: 5,
        text: 'hello',
        version: 'v1',
        editable: true,
      },
    })

    const next = hostFilePreviewReducer(state, { type: 'editDraft', text: 'tampered' })
    expect(next).toBe(state)
    expect(isHostFilePreviewDirty(next)).toBe(false)
    expect(getHostFileSaveTarget(next, 'host-1')).toBeNull()
  })

  it('guards file switch, dialog close, and host switch with Save / Discard / Cancel using file name', async () => {
    const ctrl = createUnsavedGuardController()
    let open = true
    let state = createHostFilePreviewState('host-1')
    state = hostFilePreviewReducer(state, {
      type: 'startRead',
      seq: 1,
      hostId: 'host-1',
      entry: writableFile,
    })
    state = hostFilePreviewReducer(state, {
      type: 'finishRead',
      seq: 1,
      hostId: 'host-1',
      path: writableFile.path,
      content: {
        kind: 'text',
        path: writableFile.path,
        size: 5,
        text: 'hello',
        version: 'v1',
        editable: true,
      },
    })
    state = hostFilePreviewReducer(state, { type: 'editDraft', text: 'hello world' })

    const saveFile = vi.fn(async () => {
      const target = getHostFileSaveTarget(state, 'host-1')
      if (!target) return false
      state = hostFilePreviewReducer(state, {
        type: 'startSave',
        seq: target.seq,
        hostId: target.hostId,
        path: target.path,
      })
      state = hostFilePreviewReducer(state, {
        type: 'finishSave',
        seq: target.seq,
        hostId: target.hostId,
        path: target.path,
        savedText: target.text,
        version: 'v2',
      })
      return !isHostFilePreviewDirty(state)
    })

    ctrl.register({
      id: 'host-file-browser',
      scope: 'settings',
      isDirty: () => open && isHostFilePreviewDirty(state),
      getName: () => state.selected?.name ?? 'Remote Host',
      save: saveFile,
    })

    // 1. Clicking another file opens prompt with file name; Cancel keeps current edits.
    const openOtherFile = vi.fn()
    expect(ctrl.guard('settings', openOtherFile)).toBe(false)
    expect(ctrl.getSnapshot().pending).toMatchObject({
      name: 'notes.md',
      validationError: null,
    })
    await ctrl.answer('cancel')
    expect(openOtherFile).not.toHaveBeenCalled()
    expect(state.draftText).toBe('hello world')

    // 2. Switching host with Discard proceeds without saving.
    const switchHost = vi.fn()
    expect(ctrl.guard('settings', switchHost)).toBe(false)
    await ctrl.answer('discard')
    expect(saveFile).not.toHaveBeenCalled()
    expect(switchHost).toHaveBeenCalledTimes(1)

    // 3. Closing dialog with Save writes changes, clears dirty, then closes dialog.
    const closeDialog = vi.fn(() => {
      open = false
    })
    expect(ctrl.guard('settings', closeDialog)).toBe(false)
    await ctrl.answer('save')
    expect(saveFile).toHaveBeenCalledTimes(1)
    expect(isHostFilePreviewDirty(state)).toBe(false)
    expect(closeDialog).toHaveBeenCalledTimes(1)
    expect(ctrl.hasDirty('settings')).toBe(false)
  })
})

describe('resolveOpenFileTarget (#7326)', () => {
  const primaryWin = 'remote:win-host:C:\\workspace\\project-a'
  const attachedWin = 'remote:win-host:C:\\workspace\\folder-b'

  it('keeps the primary project root and relative path for primary-root files', () => {
    expect(resolveOpenFileTarget(primaryWin, { path: 'docs/large.docx' })).toEqual({
      root: primaryWin,
      path: 'docs/large.docx',
      isAgent: false,
    })
  })

  it('unwraps attached-folder root and relative path instead of primary root or NUL tab id', () => {
    const resolved = resolveOpenFileTarget(primaryWin, {
      path: `${attachedWin}\0docs/large.docx`,
      root: attachedWin,
      relativePath: 'docs/large.docx',
    })
    expect(resolved).toEqual({
      root: attachedWin,
      path: 'docs/large.docx',
      isAgent: false,
    })
    expect(resolved.path).not.toContain('\0')

    // Root-level file inside an attached folder.
    expect(
      resolveOpenFileTarget(primaryWin, {
        path: `${attachedWin}\0oversized.docx`,
        root: attachedWin,
        relativePath: 'oversized.docx',
      }),
    ).toEqual({
      root: attachedWin,
      path: 'oversized.docx',
      isAgent: false,
    })
  })

  it('falls back to parsing NUL-encoded tab ids when root or relativePath is omitted', () => {
    expect(
      resolveOpenFileTarget(primaryWin, {
        path: `${attachedWin}\0media/clip.mp4`,
      }),
    ).toEqual({
      root: attachedWin,
      path: 'media/clip.mp4',
      isAgent: false,
    })

    expect(
      resolveOpenFileTarget(primaryWin, {
        path: `${attachedWin}\0media/clip.mp4`,
        root: attachedWin,
      }),
    ).toEqual({
      root: attachedWin,
      path: 'media/clip.mp4',
      isAgent: false,
    })
  })

  it('preserves agent files with isAgent true and their absolute host path', () => {
    expect(
      resolveOpenFileTarget(primaryWin, {
        path: 'C:\\Users\\dev\\.claude\\plans\\plan.md',
        agent: { sessionId: 's1', agentId: 'claude' },
      }),
    ).toEqual({
      root: primaryWin,
      path: 'C:\\Users\\dev\\.claude\\plans\\plan.md',
      isAgent: true,
    })
  })
})

describe('batch copy/move target validation helpers (#7267)', () => {
  it('detects when a batch target folder is equal to or inside any source path', () => {
    expect(findSelfContainedBatchTarget(['left', 'z'], 'z/inside')).toBe('z')
    expect(findSelfContainedBatchTarget(['left', 'z'], 'z')).toBe('z')
    expect(findSelfContainedBatchTarget(['./left/', './z/'], './z/inside/')).toBe('./z/')
    expect(findSelfContainedBatchTarget(['left', 'z'], 'z2/inside')).toBeNull()
    expect(findSelfContainedBatchTarget(['left', 'z'], '')).toBeNull()
    expect(findSelfContainedBatchTarget(['left', 'z'], '.')).toBeNull()
    expect(findSelfContainedBatchTarget(['folder'], 'Folder/new', 'win32')).toBe('folder')
    expect(findSelfContainedBatchTarget(['folder'], 'Folder/new', 'darwin')).toBe('folder')
    expect(findSelfContainedBatchTarget(['folder'], 'Folder/new', 'linux')).toBeNull()
  })

  it('bounds copyFileName within 255 units per platform rules (#7269)', () => {
    expect(MAX_FILE_NAME_LENGTH).toBe(255)
    expect(copyFileName('note.md', 1, false, 'win32')).toBe('note copy.md')
    expect(copyFileName(`${'a'.repeat(247)}.txt`, 1, false, 'win32')).toBe(
      `${'a'.repeat(246)} copy.txt`,
    )
    expect(copyFileName(`${'a'.repeat(247)}.txt`, 2, false, 'win32')).toBe(
      `${'a'.repeat(244)} copy 2.txt`,
    )
    expect(copyFileName(`${'\u4f60'.repeat(83)}.txt`, 1, false, 'linux')).toBe(
      `${'\u4f60'.repeat(82)} copy.txt`,
    )
    expect(copyFileName(`a.${'x'.repeat(253)}`, 1, false, 'win32')).toBeNull()
  })

  it('detects colliding destination basenames in batch moves while ignoring identical duplicates', () => {
    expect(findDuplicateBatchMoveTarget(['a/same.txt', 'b/same.txt'], 'dest')).toBe('dest/same.txt')
    expect(findDuplicateBatchMoveTarget(['a/same.txt', 'b/same.txt'], 'a')).toBe('a/same.txt')
    expect(findDuplicateBatchMoveTarget(['a/same.txt', 'b/same.txt'], '')).toBe('same.txt')
    expect(findDuplicateBatchMoveTarget(['a/same.txt', 'a/same.txt'], 'dest')).toBeNull()
    expect(findDuplicateBatchMoveTarget(['left', 'z'], 'dest')).toBeNull()
  })

  it('applies host platform case and Unicode normalization rules for batch move targets (#8122)', () => {
    expect(findDuplicateBatchMoveTarget(['a/readme.txt', 'b/README.TXT'], 'dest', 'darwin')).toBe(
      'dest/README.TXT',
    )
    expect(findDuplicateBatchMoveTarget(['a/readme.txt', 'b/README.TXT'], 'dest', 'win32')).toBe(
      'dest/README.TXT',
    )
    expect(findDuplicateBatchMoveTarget(['a/readme.txt', 'b/README.TXT'], '', 'darwin')).toBe(
      'README.TXT',
    )
    expect(findDuplicateBatchMoveTarget(['a/readme.txt', 'b/README.TXT'], '', 'win32')).toBe(
      'README.TXT',
    )
    expect(findDuplicateBatchMoveTarget(['a/readme.txt', 'b/README.TXT'], 'a', 'darwin')).toBe(
      'a/README.TXT',
    )
    expect(findDuplicateBatchMoveTarget(['a/readme.txt', 'b/README.TXT'], 'a', 'win32')).toBe(
      'a/README.TXT',
    )
    expect(
      findDuplicateBatchMoveTarget(['a/readme.txt', 'b/README.TXT'], 'dest', 'linux'),
    ).toBeNull()
    expect(findDuplicateBatchMoveTarget(['a/readme.txt', 'b/README.TXT'], 'dest')).toBeNull()
    expect(findDuplicateBatchMoveTarget(['a/readme.txt', 'b/readme.txt'], 'dest', 'linux')).toBe(
      'dest/readme.txt',
    )

    // Single-entry moves and exact duplicate source entries are never flagged.
    expect(findDuplicateBatchMoveTarget(['a/readme.txt'], 'dest', 'darwin')).toBeNull()
    expect(findDuplicateBatchMoveTarget(['a/readme.txt'], 'a', 'win32')).toBeNull()
    expect(
      findDuplicateBatchMoveTarget(['a/readme.txt', './a/readme.txt'], 'dest', 'darwin'),
    ).toBeNull()

    // Non-ASCII case folding applies on darwin and win32; NFC/NFD canonical equivalence folds on darwin only.
    expect(
      findDuplicateBatchMoveTarget(['a/\u00dcber.txt', 'b/\u00fcber.txt'], 'dest', 'darwin'),
    ).toBe('dest/\u00fcber.txt')
    expect(
      findDuplicateBatchMoveTarget(['a/\u00dcber.txt', 'b/\u00fcber.txt'], 'dest', 'win32'),
    ).toBe('dest/\u00fcber.txt')
    expect(
      findDuplicateBatchMoveTarget(['a/\u00dcber.txt', 'b/\u00fcber.txt'], 'dest', 'linux'),
    ).toBeNull()
    expect(
      findDuplicateBatchMoveTarget(['a/caf\u00e9.txt', 'b/cafe\u0301.txt'], 'dest', 'darwin'),
    ).toBe('dest/cafe\u0301.txt')
    expect(
      findDuplicateBatchMoveTarget(['a/CAF\u00c9.txt', 'b/cafe\u0301.txt'], 'dest', 'darwin'),
    ).toBe('dest/cafe\u0301.txt')
    expect(
      findDuplicateBatchMoveTarget(['a/caf\u00e9.txt', 'b/cafe\u0301.txt'], 'dest', 'win32'),
    ).toBeNull()
    expect(
      findDuplicateBatchMoveTarget(['a/caf\u00e9.txt', 'b/cafe\u0301.txt'], 'dest', 'linux'),
    ).toBeNull()
  })

  it('pairs moved source paths with arrived destinations and omits no-ops', () => {
    expect(
      resolveMovedPairs(['dest/stay.txt', 'left', 'z'], 'dest', ['dest/left', 'dest/z']),
    ).toEqual([
      { from: 'left', to: 'dest/left' },
      { from: 'z', to: 'dest/z' },
    ])
    expect(resolveMovedPairs(['a/x.txt'], '', ['x.txt'])).toEqual([
      { from: 'a/x.txt', to: 'x.txt' },
    ])
    expect(resolveMovedPairs(['left'], 'dest', [])).toEqual([])
  })

  it('restores a cut clipboard only when a move failed with zero relocated paths', () => {
    expect(shouldRestoreCutClipboard({ moved: [], failed: true })).toBe(true)
    expect(shouldRestoreCutClipboard({ moved: ['dest/left'], failed: true })).toBe(false)
    expect(shouldRestoreCutClipboard({ moved: [], failed: false })).toBe(false)
    expect(shouldRestoreCutClipboard({ moved: ['dest/left'], failed: false })).toBe(false)
  })
})

describe('formatFileMatchPreview (#7251)', () => {
  it('keeps lines within maxChars unchanged while stripping a trailing CR', () => {
    const exactLimit = `${' '.repeat(294)}needle`
    expect(exactLimit).toHaveLength(FILE_MATCH_CHARS)
    expect(formatFileMatchPreview(exactLimit, 'needle')).toBe(exactLimit)
    expect(formatFileMatchPreview(`${exactLimit}\r`, 'needle')).toBe(exactLimit)
    expect(formatFileMatchPreview('  const value = needle', 'needle')).toBe(
      '  const value = needle',
    )
    expect(formatFileMatchPreview('abc', 'a', 0)).toBe('')
  })

  it('windows long-indented lines around the match without redundant leading whitespace', () => {
    const lost = `${' '.repeat(300)}needle`
    const preview = formatFileMatchPreview(lost, 'needle')
    expect(preview).toBe('…needle')
    expect(preview.length).toBeLessThanOrEqual(FILE_MATCH_CHARS)
    expect(preview.trim()).toBe('…needle')

    const withContext = `${'\t'.repeat(160)}${' '.repeat(160)}const target = needle + 1;`
    expect(formatFileMatchPreview(withContext, 'needle')).toBe('…const target = needle + 1;')

    // Whitespace that belongs to the query itself is preserved after the leading ellipsis.
    const leadingSpaceQuery = `${' '.repeat(310)}needle`
    expect(formatFileMatchPreview(leadingSpaceQuery, ' needle')).toBe('… needle')
  })

  it('windows long non-whitespace lines for matches near the start, middle, and end', () => {
    // Near the start: no leading ellipsis, trailing ellipsis at the 300-char limit.
    const nearStart = `  const needle = ${'b'.repeat(400)}`
    const startPreview = formatFileMatchPreview(nearStart, 'needle')
    expect(startPreview.startsWith('  const needle = ')).toBe(true)
    expect(startPreview.endsWith('…')).toBe(true)
    expect(startPreview).toHaveLength(FILE_MATCH_CHARS)

    // In the middle: both leading and trailing ellipses with the match visible near the front.
    const middle = `${'a'.repeat(300)}needle${'b'.repeat(300)}`
    const middlePreview = formatFileMatchPreview(middle, 'needle')
    expect(middlePreview).toBe(`…${'a'.repeat(24)}needle${'b'.repeat(268)}…`)
    expect(middlePreview).toHaveLength(FILE_MATCH_CHARS)

    // At the end: leading ellipsis only, no trailing ellipsis.
    const atEnd = `${'a'.repeat(300)}needle`
    const endPreview = formatFileMatchPreview(atEnd, 'needle')
    expect(endPreview).toBe(`…${'a'.repeat(24)}needle`)
    expect(endPreview.startsWith('…')).toBe(true)
    expect(endPreview.endsWith('needle')).toBe(true)
    expect(endPreview.length).toBeLessThanOrEqual(FILE_MATCH_CHARS)

    // Multiple occurrences window around the first match.
    const multiple = `${' '.repeat(300)}needleOne${'x'.repeat(20)}needleTwo`
    expect(formatFileMatchPreview(multiple, 'needle')).toBe(`…needleOne${'x'.repeat(20)}needleTwo`)
  })

  it('matches case-insensitively, treats regex metacharacters literally, and handles Unicode case expansion', () => {
    const mixedCase = `${'p'.repeat(320)}MyNeEdLeValue${'q'.repeat(20)}`
    expect(formatFileMatchPreview(mixedCase, 'myneedle')).toBe(
      `…${'p'.repeat(24)}MyNeEdLeValue${'q'.repeat(20)}`,
    )

    // Regex metacharacters in the query must be matched literally, not as a regex pattern.
    const regexChars = `${'x'.repeat(300)}fn(a.*b[0]+c)${'y'.repeat(10)}`
    expect(formatFileMatchPreview(regexChars, 'a.*b[0]+c')).toBe(
      `…${'x'.repeat(21)}fn(a.*b[0]+c)${'y'.repeat(10)}`,
    )

    // U+0130 ('İ') expands to two UTF-16 code units under toLowerCase(); match offsets stay exact.
    const expandingPrefix = `${'İ'.repeat(200)}${'a'.repeat(120)}Needle${'b'.repeat(10)}`
    expect(formatFileMatchPreview(expandingPrefix, 'needle')).toBe(
      `…${'a'.repeat(24)}Needle${'b'.repeat(10)}`,
    )
  })

  it('preserves multi-byte CJK text and never splits UTF-16 surrogate pairs at either boundary', () => {
    const cjk = `${'中文前缀'.repeat(80)}关键词${'后续内容'.repeat(80)}`
    const cjkPreview = formatFileMatchPreview(cjk, '关键词')
    expect(cjkPreview.startsWith('…')).toBe(true)
    expect(cjkPreview.endsWith('…')).toBe(true)
    expect(cjkPreview).toContain('关键词')
    expect(cjkPreview).toHaveLength(FILE_MATCH_CHARS)

    // Odd-offset emoji lines force both start and end cuts onto surrogate boundaries across limits.
    const emojis = `x${'😀'.repeat(160)}🚀needle🚀${'🎉'.repeat(160)}`
    for (const maxChars of [18, 19, 20, 21, 22, 23, 24, 299, 300]) {
      const preview = formatFileMatchPreview(emojis, '🚀needle🚀', maxChars)
      expect(preview.length).toBeLessThanOrEqual(maxChars)
      expect(preview.isWellFormed()).toBe(true)
      expect(preview).toContain('🚀needle🚀')
    }

    // Tiny limits and queries longer than maxChars never split surrogates or emit bare '……'.
    expect(formatFileMatchPreview('aaaaa😀b', '😀', 3)).toBe('…😀')
    expect(formatFileMatchPreview('aaaaa😀b', '😀', 3).isWellFormed()).toBe(true)
    expect(formatFileMatchPreview('prefix_' + 'a'.repeat(40) + '_suffix', 'a'.repeat(40), 20)).toBe(
      `…${'a'.repeat(18)}…`,
    )
    expect(formatFileMatchPreview('abcdef', 'absent', 1)).toBe('…')
    expect(formatFileMatchPreview(`x${'😀'.repeat(20)}`, 'absent', 4)).toBe('x😀…')
    expect(formatFileMatchPreview(`x${'😀'.repeat(20)}`, 'absent', 4).isWellFormed()).toBe(true)
  })
})

describe('multi-root content search partial failures (#7249)', () => {
  const left = { path: '/workspace/left', label: 'left' }
  const right = { path: '/workspace/right', label: 'right' }
  const extra = { path: '/workspace/extra', label: 'extra' }
  const formatError = (reason: unknown) =>
    reason instanceof Error ? reason.message : String(reason)

  it('preserves partialError on zero-hit multi-root searches when one or more roots fail', () => {
    const scopeKey = '/workspace/left\0/workspace/left\0/workspace/right'
    const settled: PromiseSettledResult<{
      root: typeof left
      result: { matches: { path: string; line: number; text: string }[]; truncated: boolean }
    }>[] = [
      { status: 'fulfilled', value: { root: left, result: { matches: [], truncated: false } } },
      { status: 'rejected', reason: new Error('not_found') },
    ]

    const state = resolveSettledFileSearch('unique', settled, formatError, scopeKey)
    expect(state).toEqual({
      status: 'done',
      query: 'unique',
      scopeKey,
      result: { matches: [], truncated: false },
      partialError: true,
    })
    expect(resolveFileSearchView('unique', state, scopeKey)).toEqual({
      kind: 'empty',
      truncated: false,
      partialError: true,
    })

    // Multiple failed roots with one surviving zero-hit root also keep partialError visible.
    const multiFailed = resolveSettledFileSearch(
      'unique',
      [
        { status: 'rejected', reason: new Error('not_found') },
        { status: 'fulfilled', value: { root: left, result: { matches: [], truncated: false } } },
        { status: 'rejected', reason: new Error('permission_denied') },
      ],
      formatError,
    )
    expect(resolveFileSearchView('unique', multiFailed)).toEqual({
      kind: 'empty',
      truncated: false,
      partialError: true,
    })

    // Nullish rejection reasons still count as a partial failure.
    const nullishRejected = resolveSettledFileSearch(
      'unique',
      [
        { status: 'fulfilled', value: { root: left, result: { matches: [], truncated: false } } },
        { status: 'rejected', reason: undefined },
      ],
      formatError,
    )
    expect(resolveFileSearchView('unique', nullishRejected)).toEqual({
      kind: 'empty',
      truncated: false,
      partialError: true,
    })
  })

  it('shows surviving matches together with partialError and truncation when a root fails with >=1 hits', () => {
    const match = { path: 'a.txt', line: 1, text: 'normal' }
    const state = resolveSettledFileSearch(
      'normal',
      [
        {
          status: 'fulfilled',
          value: { root: left, result: { matches: [match], truncated: true } },
        },
        { status: 'rejected', reason: new Error('not_found') },
      ],
      formatError,
    )
    expect(state).toEqual({
      status: 'done',
      query: 'normal',
      result: { matches: [{ ...match, root: left }], truncated: true },
      partialError: true,
    })
    expect(resolveFileSearchView('normal', state)).toEqual({
      kind: 'results',
      matches: [{ ...match, root: left }],
      truncated: true,
      partialError: true,
    })
  })

  it('returns a failed state with the first error when every root fails', () => {
    const state = resolveSettledFileSearch(
      'unique',
      [
        { status: 'rejected', reason: new Error('left not_found') },
        { status: 'rejected', reason: new Error('right not_found') },
      ],
      formatError,
    )
    expect(state).toEqual({
      status: 'failed',
      query: 'unique',
      error: 'left not_found',
    })
    expect(resolveFileSearchView('unique', state)).toEqual({
      kind: 'failed',
      error: 'left not_found',
    })
  })

  it('keeps zero-hit empty state free of partialError when all roots succeed', () => {
    const state = resolveSettledFileSearch(
      'absent',
      [
        { status: 'fulfilled', value: { root: left, result: { matches: [], truncated: false } } },
        { status: 'fulfilled', value: { root: right, result: { matches: [], truncated: false } } },
      ],
      formatError,
    )
    expect(state).toEqual({
      status: 'done',
      query: 'absent',
      result: { matches: [], truncated: false },
      partialError: false,
    })
    expect(resolveFileSearchView('absent', state)).toEqual({
      kind: 'empty',
      truncated: false,
      partialError: false,
    })
  })

  it('merges matches across all succeeding roots without partialError', () => {
    const leftMatch = { path: 'a.txt', line: 1, text: 'hit left' }
    const extraMatch = { path: 'c.txt', line: 4, text: 'hit extra' }
    expect(
      mergeRootFileSearchResults([
        { root: left, result: { matches: [leftMatch], truncated: false } },
        { root: right, result: { matches: [], truncated: false } },
        { root: extra, result: { matches: [extraMatch], truncated: true } },
      ]),
    ).toEqual({
      matches: [
        { ...leftMatch, root: left },
        { ...extraMatch, root: extra },
      ],
      truncated: true,
    })

    const state = resolveSettledFileSearch(
      'hit',
      [
        {
          status: 'fulfilled',
          value: { root: left, result: { matches: [leftMatch], truncated: false } },
        },
        {
          status: 'fulfilled',
          value: { root: extra, result: { matches: [extraMatch], truncated: false } },
        },
      ],
      formatError,
    )
    expect(resolveFileSearchView('hit', state)).toEqual({
      kind: 'results',
      matches: [
        { ...leftMatch, root: left },
        { ...extraMatch, root: extra },
      ],
      truncated: false,
      partialError: false,
    })
  })

  it('handles hint, searching, and stale query or root-scope transitions cleanly', () => {
    const scopeA = '/workspace/left\0/workspace/left\0/workspace/right'
    const scopeB = '/workspace/left\0/workspace/left'
    const idle: RootFileSearchState<typeof left> = { status: 'idle' }
    expect(resolveFileSearchView('', idle, scopeA)).toEqual({ kind: 'hint' })
    expect(resolveFileSearchView('unique', idle, scopeA)).toEqual({ kind: 'searching' })

    const partialEmpty = resolveSettledFileSearch(
      'unique',
      [
        { status: 'fulfilled', value: { root: left, result: { matches: [], truncated: false } } },
        { status: 'rejected', reason: new Error('not_found') },
      ],
      formatError,
      scopeA,
    )
    // Changing query or workspace roots shows searching until the fresh search settles.
    expect(resolveFileSearchView('normal', partialEmpty, scopeA)).toEqual({ kind: 'searching' })
    expect(resolveFileSearchView('unique', partialEmpty, scopeB)).toEqual({ kind: 'searching' })

    // A stale all-roots-failed state must not leak across a newer query or root scope.
    const failed = resolveSettledFileSearch(
      'unique',
      [{ status: 'rejected', reason: new Error('not_found') }],
      formatError,
      scopeA,
    )
    expect(resolveFileSearchView('unique', failed, scopeA)).toEqual({
      kind: 'failed',
      error: 'not_found',
    })
    expect(resolveFileSearchView('normal', failed, scopeA)).toEqual({ kind: 'searching' })
    expect(resolveFileSearchView('unique', failed, scopeB)).toEqual({ kind: 'searching' })
  })
})

describe('content search truncation and incomplete-scan view state (#7250)', () => {
  const root = { path: '/workspace/app', label: 'app' }
  const extra = { path: '/workspace/docs', label: 'docs' }
  const formatError = (reason: unknown) =>
    reason instanceof Error ? reason.message : String(reason)

  it('preserves truncated on zero-hit searches and classifies the notice as incomplete', () => {
    const singleState: RootFileSearchState<typeof root> = {
      status: 'done',
      query: 'marker',
      result: mergeRootFileSearchResults([{ root, result: { matches: [], truncated: true } }]),
      partialError: false,
    }
    const singleView = resolveFileSearchView('marker', singleState)
    expect(singleView).toEqual({
      kind: 'empty',
      truncated: true,
      partialError: false,
    })
    expect(resolveFileSearchTruncationNotice(singleView)).toBe('incomplete')

    const combined = resolveSettledFileSearch(
      'marker',
      [
        { status: 'fulfilled', value: { root, result: { matches: [], truncated: true } } },
        { status: 'rejected', reason: new Error('not_found') },
      ],
      formatError,
    )
    const combinedView = resolveFileSearchView('marker', combined)
    expect(combinedView).toEqual({
      kind: 'empty',
      truncated: true,
      partialError: true,
    })
    expect(resolveFileSearchTruncationNotice(combinedView)).toBe('incomplete')

    const completeEmptyView = resolveFileSearchView('marker', {
      status: 'done',
      query: 'marker',
      result: mergeRootFileSearchResults([{ root, result: { matches: [], truncated: false } }]),
      partialError: false,
    })
    expect(completeEmptyView).toEqual({
      kind: 'empty',
      truncated: false,
      partialError: false,
    })
    expect(resolveFileSearchTruncationNotice(completeEmptyView)).toBeNull()
  })

  it('distinguishes incomplete non-empty scans from match-limit truncation', () => {
    const partialHitsView = resolveFileSearchView('marker', {
      status: 'done',
      query: 'marker',
      result: mergeRootFileSearchResults([
        {
          root,
          result: {
            matches: [{ path: 'small.txt', line: 1, text: 'marker' }],
            truncated: true,
          },
        },
        { root: extra, result: { matches: [], truncated: false } },
      ]),
      partialError: false,
    })
    expect(partialHitsView.kind).toBe('results')
    expect(resolveFileSearchTruncationNotice(partialHitsView)).toBe('incomplete')

    const cappedMatches = Array.from({ length: FILE_SEARCH_LIMIT }, (_, index) => ({
      path: 'many.txt',
      line: index + 1,
      text: `marker ${index + 1}`,
    }))
    const cappedView = resolveFileSearchView('marker', {
      status: 'done',
      query: 'marker',
      result: mergeRootFileSearchResults([
        { root, result: { matches: cappedMatches, truncated: true } },
      ]),
      partialError: false,
    })
    expect(resolveFileSearchTruncationNotice(cappedView)).toBe('limit')

    const completeHitsView = resolveFileSearchView('marker', {
      status: 'done',
      query: 'marker',
      result: mergeRootFileSearchResults([
        {
          root,
          result: {
            matches: [{ path: 'site.html', line: 1, text: '<p>marker</p>' }],
            truncated: false,
          },
        },
      ]),
      partialError: false,
    })
    expect(resolveFileSearchTruncationNotice(completeHitsView)).toBeNull()
    expect(resolveFileSearchTruncationNotice({ kind: 'hint' })).toBeNull()
    expect(resolveFileSearchTruncationNotice({ kind: 'searching' })).toBeNull()
    expect(resolveFileSearchTruncationNotice({ kind: 'failed', error: 'boom' })).toBeNull()
  })
})

describe('host file browser delete flow (#8026)', () => {
  const sampleEntry: HostFsEntry = {
    name: 'notes.md',
    path: '/Users/demo/notes.md',
    kind: 'file',
    size: 42,
    mtimeMs: 1_700_000_000_000,
    hidden: false,
    readable: true,
    writable: true,
  }

  const target: HostBrowserDeleteTarget = {
    hostId: 'host-mac',
    hostName: 'Studio Mac',
    dir: '/Users/demo',
    entry: sampleEntry,
  }

  it('trashes immediately without prompting and notifies deletion', async () => {
    const deletePath = vi.fn(async () => {})
    const onDeleted = vi.fn()
    const onNeedPermanentConfirm = vi.fn()
    const onError = vi.fn()

    const runner = createHostBrowserDeleteRunner({
      deletePath,
      errorCodeOf: () => undefined,
      getContext: () => ({ open: true, hostId: 'host-mac', currentPath: '/Users/demo' }),
      onDeleted,
      onNeedPermanentConfirm,
      onError,
    })

    const outcome = await runner.trash(target)
    expect(outcome).toEqual({ kind: 'trashed' })
    expect(deletePath).toHaveBeenCalledWith('host-mac', '/Users/demo/notes.md', false)
    expect(onDeleted).toHaveBeenCalledWith(target, false)
    expect(onNeedPermanentConfirm).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('falls back to permanent-delete confirmation only when Trash is unavailable', async () => {
    const noTrashError = Object.assign(new Error('No Trash available'), { code: 'unavailable' })
    const deletePath = vi.fn(
      async (_hostId: string | null, _path: string, permanently: boolean) => {
        if (!permanently) throw noTrashError
      },
    )
    const onDeleted = vi.fn()
    const onNeedPermanentConfirm = vi.fn()
    const onError = vi.fn()

    const runner = createHostBrowserDeleteRunner({
      deletePath,
      errorCodeOf: (err) => (err as { code?: string } | null)?.code,
      getContext: () => ({ open: true, hostId: 'host-mac', currentPath: '/Users/demo' }),
      onDeleted,
      onNeedPermanentConfirm,
      onError,
    })

    const first = await runner.trash(target)
    expect(first).toEqual({ kind: 'needs-permanent-confirm' })
    expect(onNeedPermanentConfirm).toHaveBeenCalledWith(target)
    expect(onDeleted).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()

    const second = await runner.deletePermanently(target)
    expect(second).toEqual({ kind: 'deleted-permanently' })
    expect(deletePath).toHaveBeenLastCalledWith('host-mac', '/Users/demo/notes.md', true)
    expect(onDeleted).toHaveBeenCalledWith(target, true)
    expect(onError).not.toHaveBeenCalled()
  })

  it('toasts non-unavailable Trash errors and permanent-delete errors cleanly without re-prompting', async () => {
    const offlineError = Object.assign(new Error('Host offline'), { code: 'host_offline' })
    const unavailableError = Object.assign(new Error('No Trash'), { code: 'unavailable' })
    const onNeedPermanentConfirm = vi.fn()
    const onError = vi.fn()

    const runner = createHostBrowserDeleteRunner({
      deletePath: async (_hostId, _path, permanently) => {
        throw permanently ? unavailableError : offlineError
      },
      errorCodeOf: (err) => (err as { code?: string } | null)?.code,
      getContext: () => ({ open: true, hostId: 'host-mac', currentPath: '/Users/demo' }),
      onDeleted: vi.fn(),
      onNeedPermanentConfirm,
      onError,
    })

    const trashOutcome = await runner.trash(target)
    expect(trashOutcome).toEqual({ kind: 'error', error: offlineError })
    expect(onNeedPermanentConfirm).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(offlineError)

    const permOutcome = await runner.deletePermanently(target)
    expect(permOutcome).toEqual({ kind: 'error', error: unavailableError })
    expect(onNeedPermanentConfirm).not.toHaveBeenCalled()
    expect(onError).toHaveBeenLastCalledWith(unavailableError)
  })

  it('deduplicates concurrent deletes on the same path and suppresses stale permanent prompts', async () => {
    let rejectTrash!: (err: unknown) => void
    const deletePath = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectTrash = reject
        }),
    )
    let open = true
    const onNeedPermanentConfirm = vi.fn()
    const runner = createHostBrowserDeleteRunner({
      deletePath,
      errorCodeOf: (err) => (err as { code?: string } | null)?.code,
      getContext: () => ({ open, hostId: 'host-mac', currentPath: '/Users/demo' }),
      onDeleted: vi.fn(),
      onNeedPermanentConfirm,
      onError: vi.fn(),
    })

    const first = runner.trash(target)
    const duplicate = runner.trash(target)
    expect(await duplicate).toBe('skipped')
    expect(deletePath).toHaveBeenCalledTimes(1)

    // Dialog closes before the no-trash response arrives -> do not open a stale AlertDialog.
    open = false
    rejectTrash(Object.assign(new Error('No Trash'), { code: 'unavailable' }))
    expect(await first).toEqual({ kind: 'needs-permanent-confirm' })
    expect(onNeedPermanentConfirm).not.toHaveBeenCalled()
  })

  it('classifies direct executeHostBrowserDelete outcomes accurately', async () => {
    expect(
      await executeHostBrowserDelete({
        path: '/a',
        permanently: false,
        deletePath: async () => {},
        errorCodeOf: () => undefined,
      }),
    ).toEqual({ kind: 'trashed' })

    expect(
      await executeHostBrowserDelete({
        path: '/a',
        permanently: true,
        deletePath: async () => {},
        errorCodeOf: () => undefined,
      }),
    ).toEqual({ kind: 'deleted-permanently' })
  })

  it('defines Trash toast and destructive permanent-delete copy in both locales without confirmDelete', () => {
    expect(zhFiles.hostBrowser.movedToTrash).toBe('已把「{{name}}」移到 {{host}} 的废纸篓')
    expect(enFiles.hostBrowser.movedToTrash).toBe('Moved “{{name}}” to the Trash on {{host}}')
    expect(zhFiles.hostBrowser.deletePermanentTitle).toBe('删除「{{name}}」？')
    expect(enFiles.hostBrowser.deletePermanentTitle).toBe('Delete “{{name}}”?')
    expect(zhFiles.hostBrowser.deletePermanentDescription).toBe(
      '会从 {{host}} 上永久删除，不经过废纸篓。',
    )
    expect(enFiles.hostBrowser.deletePermanentDescription).toContain('{{host}}')
    expect(zhFiles.hostBrowser.deletePermanentAction).toBeTruthy()
    expect(enFiles.hostBrowser.deletePermanentAction).toBeTruthy()
    expect('confirmDelete' in zhFiles.hostBrowser).toBe(false)
    expect('confirmDelete' in enFiles.hostBrowser).toBe(false)
  })
})

describe('file tree path remapping and clipboard sync helpers (#7236, #7237)', () => {
  it('checks relative path containment with platform case and Unicode rules', () => {
    expect(isRelativePathWithin('src/note.txt', 'src', 'linux')).toBe(true)
    expect(isRelativePathWithin('src/note.txt', 'src/note.txt', 'linux')).toBe(true)
    expect(isRelativePathWithin('src2/note.txt', 'src', 'linux')).toBe(false)
    expect(isRelativePathWithin('src/note.txt', '', 'win32')).toBe(false)

    // Case-insensitive on Windows and macOS, case-sensitive on Linux.
    expect(isRelativePathWithin('Src/Note.txt', 'src', 'win32')).toBe(true)
    expect(isRelativePathWithin('Src/Note.txt', 'src', 'darwin')).toBe(true)
    expect(isRelativePathWithin('Src/Note.txt', 'src', 'linux')).toBe(false)

    // NFC/NFD equivalence folds on darwin only.
    expect(isRelativePathWithin('caf\u00e9/note.txt', 'cafe\u0301', 'darwin')).toBe(true)
    expect(isRelativePathWithin('caf\u00e9/note.txt', 'cafe\u0301', 'win32')).toBe(false)
    expect(isRelativePathWithin('caf\u00e9/note.txt', 'cafe\u0301', 'linux')).toBe(false)

    // Leading spaces in filenames are preserved rather than trimmed.
    expect(isRelativePathWithin('dir/ hello.txt', 'dir/ hello.txt', 'win32')).toBe(true)
    expect(isRelativePathWithin('dir/ hello.txt', 'dir/hello.txt', 'win32')).toBe(false)
  })

  it('remaps moved file and folder paths while keeping descendant segments intact', () => {
    expect(
      remapMovedRelativePath('src/note.txt', [{ from: 'src/note.txt', to: 'src/other.txt' }]),
    ).toBe('src/other.txt')
    expect(remapMovedRelativePath('src/deep/note.txt', [{ from: 'src', to: 'src2' }])).toBe(
      'src2/deep/note.txt',
    )
    expect(remapMovedRelativePath('src2/note.txt', [{ from: 'src', to: 'renamed' }])).toBe(
      'src2/note.txt',
    )

    // Platform case folding and darwin Unicode normalization do not slice UTF-16 lengths blindly.
    expect(remapMovedRelativePath('Src/Sub/Note.txt', [{ from: 'src', to: 'lib' }], 'win32')).toBe(
      'lib/Sub/Note.txt',
    )
    expect(remapMovedRelativePath('Src/Sub/Note.txt', [{ from: 'src', to: 'lib' }], 'linux')).toBe(
      'Src/Sub/Note.txt',
    )
    expect(
      remapMovedRelativePath('caf\u00e9/a.ts', [{ from: 'cafe\u0301', to: 'coffee' }], 'darwin'),
    ).toBe('coffee/a.ts')
    expect(remapMovedRelativePath('dir/ hello.txt', [{ from: 'dir', to: 'dir2' }], 'win32')).toBe(
      'dir2/ hello.txt',
    )
  })

  it('updates clipboard paths on rename/move and deduplicates newly nested entries', () => {
    expect(
      syncClipboardPathsForMoves(['src/note.txt'], [{ from: 'src/note.txt', to: 'src/other.txt' }]),
    ).toEqual(['src/other.txt'])
    expect(
      syncClipboardPathsForMoves(['src/note.txt', 'other/a.txt'], [{ from: 'src', to: 'src2' }]),
    ).toEqual(['src2/note.txt', 'other/a.txt'])
    expect(syncClipboardPathsForMoves(['a', 'b'], [{ from: 'a', to: 'b/a' }])).toEqual(['b'])
    expect(
      syncClipboardPathsForMoves(['Src/Note.txt'], [{ from: 'src', to: 'src2' }], 'win32'),
    ).toEqual(['src2/Note.txt'])
    expect(
      syncClipboardPathsForMoves(['Src/Note.txt'], [{ from: 'src', to: 'src2' }], 'linux'),
    ).toEqual(['Src/Note.txt'])
  })

  it('prunes clipboard entries deleted directly or under a deleted ancestor directory', () => {
    expect(pruneClipboardPathsForRemoval(['src/note.txt'], ['src'])).toEqual([])
    expect(pruneClipboardPathsForRemoval(['src/sub/deep/note.txt'], ['src'])).toEqual([])
    expect(pruneClipboardPathsForRemoval(['src/note.txt', 'keep/ok.txt'], ['src'])).toEqual([
      'keep/ok.txt',
    ])
    expect(pruneClipboardPathsForRemoval(['src2/note.txt'], ['src'])).toEqual(['src2/note.txt'])
    // Deleting a child inside a cut directory leaves the directory itself cut.
    expect(pruneClipboardPathsForRemoval(['src'], ['src/note.txt'])).toEqual(['src'])
    expect(pruneClipboardPathsForRemoval(['Src/Note.txt'], ['src'], 'win32')).toEqual([])
    expect(pruneClipboardPathsForRemoval(['Src/Note.txt'], ['src'], 'linux')).toEqual([
      'Src/Note.txt',
    ])
  })
})

describe('resolveTreeEditTarget (#7238)', () => {
  it('treats unchanged rename inputs with leading or trailing spaces as unchanged no-ops', () => {
    expect(resolveTreeEditTarget(' hello.txt', { kind: 'rename', path: ' hello.txt' })).toEqual({
      kind: 'unchanged',
    })
    expect(resolveTreeEditTarget(' plain.txt', { kind: 'rename', path: ' plain.txt' })).toEqual({
      kind: 'unchanged',
    })
    expect(resolveTreeEditTarget(' hello.txt', { kind: 'rename', path: 'src/ hello.txt' })).toEqual(
      {
        kind: 'unchanged',
      },
    )
    expect(
      resolveTreeEditTarget('trailing.txt ', { kind: 'rename', path: 'trailing.txt ' }),
    ).toEqual({
      kind: 'unchanged',
    })
    expect(resolveTreeEditTarget(' .env', { kind: 'rename', path: ' .env' })).toEqual({
      kind: 'unchanged',
    })
  })

  it('trims and validates genuinely edited rename inputs and new entry names safely', () => {
    // Removing the leading space renames the file as expected.
    expect(resolveTreeEditTarget('hello.txt', { kind: 'rename', path: ' hello.txt' })).toEqual({
      kind: 'path',
      path: 'hello.txt',
    })
    expect(resolveTreeEditTarget('hello.txt', { kind: 'rename', path: 'src/ hello.txt' })).toEqual({
      kind: 'path',
      path: 'src/hello.txt',
    })
    // Editing to a different name trims accidental edge whitespace.
    expect(resolveTreeEditTarget(' world.txt', { kind: 'rename', path: ' hello.txt' })).toEqual({
      kind: 'path',
      path: 'world.txt',
    })
    // Whitespace-only or empty input is rejected cleanly.
    expect(resolveTreeEditTarget('   ', { kind: 'rename', path: ' hello.txt' })).toEqual({
      kind: 'empty',
    })
    expect(resolveTreeEditTarget('', { kind: 'rename', path: ' hello.txt' })).toEqual({
      kind: 'empty',
    })
    expect(resolveTreeEditTarget('   ', { kind: 'new', folder: 'src' })).toEqual({
      kind: 'empty',
    })
    // Reserved/unsafe path segments remain invalid.
    expect(resolveTreeEditTarget('.', { kind: 'rename', path: ' hello.txt' })).toEqual({
      kind: 'invalid',
    })
    expect(resolveTreeEditTarget('..', { kind: 'rename', path: ' hello.txt' })).toEqual({
      kind: 'invalid',
    })
    expect(resolveTreeEditTarget('.git', { kind: 'new', folder: '' })).toEqual({
      kind: 'invalid',
    })
    expect(resolveTreeEditTarget('a/../b', { kind: 'rename', path: 'foo.txt' })).toEqual({
      kind: 'invalid',
    })
    // Normal filename with unchanged value or extra edge whitespace resolves to unchanged.
    expect(resolveTreeEditTarget('foo.txt', { kind: 'rename', path: 'src/foo.txt' })).toEqual({
      kind: 'unchanged',
    })
    expect(resolveTreeEditTarget(' foo.txt ', { kind: 'rename', path: 'src/foo.txt' })).toEqual({
      kind: 'unchanged',
    })
    // Case-only rename still resolves to a path so the host can rename it.
    expect(resolveTreeEditTarget('FOO.txt', { kind: 'rename', path: 'src/foo.txt' })).toEqual({
      kind: 'path',
      path: 'src/FOO.txt',
    })
    // New file creation trims edge whitespace.
    expect(resolveTreeEditTarget(' new.ts ', { kind: 'new', folder: 'src' })).toEqual({
      kind: 'path',
      path: 'src/new.ts',
    })
  })
})

describe('host file browser path remapping, whitespace safety, and line endings (#7219, #7218, #7215)', () => {
  it('matches and remaps POSIX and Windows host paths without sibling prefix leaks', () => {
    expect(isHostPathWithin('/tmp/sub/f.txt', '/tmp/sub', 'linux')).toBe(true)
    expect(isHostPathWithin('/tmp/sub/deep/f.txt', '/tmp/sub', 'linux')).toBe(true)
    expect(isHostPathWithin('/tmp/sub2/f.txt', '/tmp/sub', 'linux')).toBe(false)
    expect(isHostPathWithin('/tmp/Sub/f.txt', '/tmp/sub', 'linux')).toBe(false)
    expect(isHostPathWithin('/tmp/Sub/f.txt', '/tmp/sub', 'darwin')).toBe(true)
    expect(isHostPathWithin('/tmp/caf\u00e9/f.txt', '/tmp/cafe\u0301', 'darwin')).toBe(true)

    expect(isHostPathWithin('C:\\Temp\\Sub\\f.txt', 'c:\\temp\\sub', 'win32')).toBe(true)
    expect(isHostPathWithin('C:\\Temp\\Sub2\\f.txt', 'C:\\Temp\\Sub', 'win32')).toBe(false)
    expect(isHostPathWithin('D:\\Temp\\Sub\\f.txt', 'C:\\Temp\\Sub', 'win32')).toBe(false)
    expect(isHostPathWithin('\\\\SRV\\Share\\Sub\\f.txt', '\\\\srv\\share\\sub', 'win32')).toBe(
      true,
    )

    expect(remapHostPath('/tmp/sub/f.txt', '/tmp/sub', '/tmp/sub2', 'linux')).toBe(
      '/tmp/sub2/f.txt',
    )
    expect(remapHostPath('/tmp/sub/nested/f.txt', '/tmp/sub/', '/tmp/sub2/', 'linux')).toBe(
      '/tmp/sub2/nested/f.txt',
    )
    expect(remapHostPath('/tmp/sub2/f.txt', '/tmp/sub', '/tmp/other', 'linux')).toBeNull()
    expect(
      remapHostPath('C:\\Temp\\Sub\\Nested\\F.txt', 'c:\\temp\\sub', 'C:\\Temp\\sub2', 'win32'),
    ).toBe('C:\\Temp\\sub2\\Nested\\F.txt')
    expect(remapHostPath('C:/Temp/sub/f.txt', 'C:\\Temp\\sub', 'C:\\Temp\\sub2', 'win32')).toBe(
      'C:\\Temp\\sub2\\f.txt',
    )
    expect(
      remapHostPath(
        '\\\\SRV\\Share\\Sub\\f.txt',
        '\\\\srv\\share\\sub',
        '\\\\srv\\share\\sub2',
        'win32',
      ),
    ).toBe('\\\\srv\\share\\sub2\\f.txt')

    // Trailing Unicode whitespace in directory or file names is preserved verbatim.
    expect(
      remapHostPath('/tmp/sub\u3000/demo.txt\u00a0', '/tmp/sub\u3000', '/tmp/sub2', 'linux'),
    ).toBe('/tmp/sub2/demo.txt\u00a0')
    expect(remapHostPath('/tmp/sub/demo.txt', '/tmp/sub\u3000', '/tmp/sub2', 'linux')).toBeNull()
  })

  it('remaps open preview and preserves unsaved draft when renaming a parent directory on POSIX or Windows (#7219)', () => {
    for (const scenario of [
      {
        platform: 'linux' as const,
        from: '/tmp/sub',
        to: '/tmp/sub2',
        filePath: '/tmp/sub/f.txt',
        remappedPath: '/tmp/sub2/f.txt',
      },
      {
        platform: 'win32' as const,
        from: 'C:\\work\\sub',
        to: 'C:\\work\\sub2',
        filePath: 'C:\\work\\sub\\f.txt',
        remappedPath: 'C:\\work\\sub2\\f.txt',
      },
    ]) {
      const entry: HostFsEntry = {
        name: 'f.txt',
        path: scenario.filePath,
        kind: 'file',
        size: 6,
        mtimeMs: 1,
        hidden: false,
        readable: true,
        writable: true,
      }
      let state = createHostFilePreviewState('host-1')
      state = hostFilePreviewReducer(state, {
        type: 'startRead',
        seq: 1,
        hostId: 'host-1',
        entry,
      })
      state = hostFilePreviewReducer(state, {
        type: 'finishRead',
        seq: 1,
        hostId: 'host-1',
        path: entry.path,
        content: {
          kind: 'text',
          path: entry.path,
          size: 6,
          text: 'before',
          version: 'ver-1',
          editable: true,
        },
      })
      state = hostFilePreviewReducer(state, { type: 'editDraft', text: 'edited' })

      // Parent folder renamed: selected path and preview path remap seamlessly with draft intact.
      state = hostFilePreviewReducer(state, {
        type: 'remapPath',
        seq: 2,
        hostId: 'host-1',
        from: scenario.from,
        to: scenario.to,
        platform: scenario.platform,
      })
      expect(state.selected?.path).toBe(scenario.remappedPath)
      expect(state.selected?.name).toBe('f.txt')
      expect(state.preview?.path).toBe(scenario.remappedPath)
      expect(state.draftText).toBe('edited')
      expect(isHostFilePreviewDirty(state)).toBe(true)
      expect(getHostFileSaveTarget(state, 'host-1')).toEqual({
        seq: 2,
        hostId: 'host-1',
        path: scenario.remappedPath,
        text: 'edited',
        version: 'ver-1',
      })

      // Deleting the remapped ancestor clears preview so no stale save target remains.
      state = hostFilePreviewReducer(state, {
        type: 'clearIfPath',
        seq: 3,
        hostId: 'host-1',
        path: scenario.to,
        platform: scenario.platform,
      })
      expect(state.selected).toBeNull()
      expect(state.preview).toBeNull()
      expect(getHostFileSaveTarget(state, 'host-1')).toBeNull()
    }
  })

  it('updates selected name on direct file rename and ignores unrelated directory deletes (#7219)', () => {
    const entry: HostFsEntry = {
      name: 'f.txt',
      path: '/tmp/sub/f.txt',
      kind: 'file',
      size: 6,
      mtimeMs: 1,
      hidden: false,
      readable: true,
      writable: true,
    }
    let state = createHostFilePreviewState('host-1')
    state = hostFilePreviewReducer(state, { type: 'startRead', seq: 1, hostId: 'host-1', entry })
    state = hostFilePreviewReducer(state, {
      type: 'finishRead',
      seq: 1,
      hostId: 'host-1',
      path: entry.path,
      content: {
        kind: 'text',
        path: entry.path,
        size: 6,
        text: 'before',
        version: 'ver-1',
        editable: true,
      },
    })
    state = hostFilePreviewReducer(state, { type: 'editDraft', text: 'after' })
    state = hostFilePreviewReducer(state, {
      type: 'remapPath',
      seq: 2,
      hostId: 'host-1',
      from: '/tmp/sub/f.txt',
      to: '/tmp/sub/g.txt',
      platform: 'linux',
    })
    expect(state.selected?.path).toBe('/tmp/sub/g.txt')
    expect(state.selected?.name).toBe('g.txt')
    expect(getHostFileSaveTarget(state, 'host-1')?.path).toBe('/tmp/sub/g.txt')

    // Deleting a sibling directory does not clear the open file.
    const unchanged = hostFilePreviewReducer(state, {
      type: 'clearIfPath',
      seq: 3,
      hostId: 'host-1',
      path: '/tmp/sub2',
      platform: 'linux',
    })
    expect(unchanged).toBe(state)
  })

  it('guards inline rename drafts and address bar inputs against stripping Unicode whitespace (#7218)', () => {
    expect(resolveHostRenameName('demo.txt\u3000', 'demo.txt\u3000')).toBeNull()
    expect(resolveHostRenameName('demo.txt\u00a0', 'demo.txt\u00a0')).toBeNull()
    expect(resolveHostRenameName(' leading.txt', ' leading.txt')).toBeNull()
    expect(resolveHostRenameName('fresh.txt', 'demo.txt\u3000')).toBe('fresh.txt')
    expect(resolveHostRenameName('   ', 'demo.txt\u3000')).toBeNull()
    expect(resolveHostRenameName('.', 'demo.txt')).toBeNull()
    expect(resolveHostRenameName('..', 'demo.txt')).toBeNull()
    expect(resolveHostRenameName('nested/file.txt', 'demo.txt')).toBeNull()
    expect(resolveHostRenameName('nested\\file.txt', 'demo.txt')).toBeNull()

    expect(resolveHostPathDraftInput('/tmp/dir\u3000', '/tmp/dir\u3000')).toBe('/tmp/dir\u3000')
    expect(resolveHostPathDraftInput('/tmp/dir ', '/tmp/dir ')).toBe('/tmp/dir ')
    expect(resolveHostPathDraftInput('  /tmp/dir\u3000  ', '/tmp')).toBe('/tmp/dir\u3000')
    expect(resolveHostPathDraftInput('  /tmp/dir\u00a0\n', '/tmp')).toBe('/tmp/dir\u00a0')
    expect(resolveHostPathDraftInput('   ', '/tmp')).toBeNull()
    expect(resolveHostPathDraftInput('\u3000', '/tmp')).toBeNull()
  })

  it('preserves CRLF, CR, and LF line endings in getHostFileSaveTarget across textarea edits (#7215)', () => {
    const entry: HostFsEntry = {
      name: 'win.txt',
      path: 'C:\\temp\\win.txt',
      kind: 'file',
      size: 12,
      mtimeMs: 1,
      hidden: false,
      readable: true,
      writable: true,
    }

    for (const tc of [
      {
        initial: 'L1\r\nL2\r\nL3\r\n',
        editedTextarea: 'L1\nX2\nL3\n',
        expectedSaved: 'L1\r\nX2\r\nL3\r\n',
        expectedBytes: 12,
      },
      {
        initial: 'L1\nL2\nL3\n',
        editedTextarea: 'L1\nX2\nL3\n',
        expectedSaved: 'L1\nX2\nL3\n',
        expectedBytes: 9,
      },
      {
        initial: 'L1\rL2\rL3\r',
        editedTextarea: 'L1\nX2\nL3\n',
        expectedSaved: 'L1\rX2\rL3\r',
        expectedBytes: 9,
      },
    ]) {
      let state = createHostFilePreviewState('host-win')
      state = hostFilePreviewReducer(state, {
        type: 'startRead',
        seq: 1,
        hostId: 'host-win',
        entry,
      })
      state = hostFilePreviewReducer(state, {
        type: 'finishRead',
        seq: 1,
        hostId: 'host-win',
        path: entry.path,
        content: {
          kind: 'text',
          path: entry.path,
          size: tc.initial.length,
          text: tc.initial,
          version: 'v1',
          editable: true,
        },
      })
      state = hostFilePreviewReducer(state, { type: 'editDraft', text: tc.editedTextarea })
      expect(isHostFilePreviewDirty(state)).toBe(true)

      const target = getHostFileSaveTarget(state, 'host-win')
      expect(target).not.toBeNull()
      expect(target?.text).toBe(tc.expectedSaved)
      expect(Buffer.byteLength(target!.text, 'utf8')).toBe(tc.expectedBytes)

      state = hostFilePreviewReducer(state, {
        type: 'finishSave',
        seq: target!.seq,
        hostId: target!.hostId,
        path: target!.path,
        savedText: target!.text,
        version: 'v2',
      })
      expect(isHostFilePreviewDirty(state)).toBe(false)
      expect(state.preview?.kind === 'text' ? state.preview.text : null).toBe(tc.expectedSaved)
    }
  })
})

describe('resolveCodeEditorLineAtClientY (#7091)', () => {
  function createScrolledEditor(options: {
    lineHeights: readonly number[]
    scrollerTop: number
    paddingTop: number
    scrollTop: number
  }): CodeEditorLineLookupView & {
    clientYForLineCenter(lineNumber: number): number
  } {
    const { lineHeights, scrollerTop, paddingTop, scrollTop } = options
    const starts: number[] = []
    const tops: number[] = []
    let pos = 0
    let y = 0
    for (let i = 0; i < lineHeights.length; i++) {
      starts.push(pos)
      tops.push(y)
      pos += 10
      y += lineHeights[i]!
    }
    const contentTop = scrollerTop - scrollTop
    const documentTop = contentTop + paddingTop

    return {
      documentTop,
      state: {
        doc: {
          lines: lineHeights.length,
          lineAt(offset: number) {
            for (let i = starts.length - 1; i >= 0; i--) {
              if (offset >= starts[i]!) return { number: i + 1 }
            }
            return { number: 1 }
          },
        },
      },
      lineBlockAtHeight(height: number) {
        for (let i = 0; i < lineHeights.length; i++) {
          const bottom = tops[i]! + lineHeights[i]!
          if (height < bottom) return { from: starts[i]! }
        }
        return { from: starts[starts.length - 1] ?? 0 }
      },
      clientYForLineCenter(lineNumber: number) {
        const index = lineNumber - 1
        return documentTop + tops[index]! + lineHeights[index]! / 2
      },
    }
  }

  it('maps clicked gutter line coordinates accurately at 0px, 400px, and 2000px scroll without extra scroll offset', () => {
    const lineHeights = Array.from({ length: 200 }, () => 20)

    const atTop = createScrolledEditor({
      lineHeights,
      scrollerTop: 120,
      paddingTop: 8,
      scrollTop: 0,
    })
    expect(resolveCodeEditorLineAtClientY(atTop, atTop.clientYForLineCenter(5))).toBe(5)

    const at400 = createScrolledEditor({
      lineHeights,
      scrollerTop: 120,
      paddingTop: 8,
      scrollTop: 400,
    })
    // Before the fix, adding scrollTop again shifted line 25 by +400px to line 45.
    expect(resolveCodeEditorLineAtClientY(at400, at400.clientYForLineCenter(25))).toBe(25)

    const at2000 = createScrolledEditor({
      lineHeights,
      scrollerTop: 120,
      paddingTop: 8,
      scrollTop: 2000,
    })
    // Before the fix, adding scrollTop again pushed line 105 past the end to line 200.
    expect(resolveCodeEditorLineAtClientY(at2000, at2000.clientYForLineCenter(105))).toBe(105)
  })

  it('maps drag selection anchors and variable-height wrapped lines consistently while scrolled', () => {
    const lineHeights = Array.from({ length: 120 }, (_, index) => (index === 49 ? 60 : 20))
    const editor = createScrolledEditor({
      lineHeights,
      scrollerTop: 84,
      paddingTop: 8,
      scrollTop: 900,
    })

    const anchor = resolveCodeEditorLineAtClientY(editor, editor.clientYForLineCenter(48))
    const wrapped = resolveCodeEditorLineAtClientY(editor, editor.clientYForLineCenter(50))
    const end = resolveCodeEditorLineAtClientY(editor, editor.clientYForLineCenter(53))
    expect(anchor).toBe(48)
    expect(wrapped).toBe(50)
    expect(end).toBe(53)
  })

  it('clamps clicks above documentTop to line 1 and returns null for empty docs or non-finite coordinates', () => {
    const editor = createScrolledEditor({
      lineHeights: [20, 20, 20],
      scrollerTop: 100,
      paddingTop: 8,
      scrollTop: 0,
    })
    expect(resolveCodeEditorLineAtClientY(editor, editor.documentTop - 6)).toBe(1)
    expect(resolveCodeEditorLineAtClientY(editor, Number.NaN)).toBeNull()
    expect(resolveCodeEditorLineAtClientY(editor, Number.POSITIVE_INFINITY)).toBeNull()

    const emptyEditor: CodeEditorLineLookupView = {
      documentTop: 100,
      state: { doc: { lines: 0, lineAt: () => ({ number: 1 }) } },
      lineBlockAtHeight: () => ({ from: 0 }),
    }
    expect(resolveCodeEditorLineAtClientY(emptyEditor, 110)).toBeNull()
  })
})

describe('host file browser inline Escape handling (#7107)', () => {
  function createKeyEvent(key: string, extra?: { isComposing?: boolean; keyCode?: number }) {
    let prevented = false
    let stopped = false
    return {
      event: {
        key,
        ...extra,
        preventDefault: () => {
          prevented = true
        },
        stopPropagation: () => {
          stopped = true
        },
      },
      get prevented() {
        return prevented
      },
      get stopped() {
        return stopped
      },
    }
  }

  it('stops propagation and prevents default on Escape for inline rename and new-folder inputs', () => {
    const esc = createKeyEvent('Escape')
    expect(resolveHostInlineInputKeyDown(esc.event)).toBe('cancel')
    expect(esc.prevented).toBe(true)
    expect(esc.stopped).toBe(true)

    const enter = createKeyEvent('Enter')
    expect(resolveHostInlineInputKeyDown(enter.event)).toBe('submit')
    expect(enter.prevented).toBe(true)
    expect(enter.stopped).toBe(false)

    const regular = createKeyEvent('a')
    expect(resolveHostInlineInputKeyDown(regular.event)).toBe('ignored')
    expect(regular.prevented).toBe(false)
    expect(regular.stopped).toBe(false)
  })

  it('ignores Escape and Enter while IME composition is active', () => {
    for (const extra of [{ isComposing: true }, { keyCode: 229 }]) {
      const esc = createKeyEvent('Escape', extra)
      expect(resolveHostInlineInputKeyDown(esc.event)).toBe('ignored')
      expect(esc.prevented).toBe(false)
      expect(esc.stopped).toBe(false)

      const enter = createKeyEvent('Enter', extra)
      expect(resolveHostInlineInputKeyDown(enter.event)).toBe('ignored')
      expect(enter.prevented).toBe(false)
      expect(enter.stopped).toBe(false)
    }
  })

  it('cancels only inline rename or new-folder on first Escape and lets the next Escape close the dialog', () => {
    // Same native Escape already handled by the inline input must never close the outer dialog.
    expect(
      resolveHostBrowserCloseAttempt({
        reason: 'escape-key',
        escapeAlreadyHandled: true,
        hasNestedDialog: false,
        renaming: false,
        creatingFolder: false,
        dirty: false,
      }),
    ).toBe('block')

    // Escape reaching the dialog while renaming cancels rename instead of closing (even when dirty).
    expect(
      resolveHostBrowserCloseAttempt({
        reason: 'escape-key',
        hasNestedDialog: false,
        renaming: true,
        creatingFolder: false,
        dirty: true,
      }),
    ).toBe('cancel-rename')

    // Escape reaching the dialog while creating a folder cancels new-folder instead of closing.
    expect(
      resolveHostBrowserCloseAttempt({
        reason: 'escape-key',
        hasNestedDialog: false,
        renaming: false,
        creatingFolder: true,
        dirty: false,
      }),
    ).toBe('cancel-new-folder')

    // Next Escape with no inline edit closes when clean and guards when dirty.
    expect(
      resolveHostBrowserCloseAttempt({
        reason: 'escape-key',
        hasNestedDialog: false,
        renaming: false,
        creatingFolder: false,
        dirty: false,
      }),
    ).toBe('close')
    expect(
      resolveHostBrowserCloseAttempt({
        reason: 'escape-key',
        hasNestedDialog: false,
        renaming: false,
        creatingFolder: false,
        dirty: true,
      }),
    ).toBe('guard-unsaved')
  })

  it('preserves nested dialog blocks, IME Escape protection, and explicit close actions', () => {
    expect(
      resolveHostBrowserCloseAttempt({
        reason: 'escape-key',
        hasNestedDialog: true,
        renaming: true,
        creatingFolder: true,
        dirty: false,
      }),
    ).toBe('block')

    expect(
      resolveHostBrowserCloseAttempt({
        reason: 'escape-key',
        isEscapeComposing: true,
        hasNestedDialog: false,
        renaming: true,
        creatingFolder: false,
        dirty: false,
      }),
    ).toBe('block')

    // Explicit close-button or outside-press dismissal still closes even if an inline bar is open.
    for (const reason of ['close-press', 'outside-press'] as const) {
      expect(
        resolveHostBrowserCloseAttempt({
          reason,
          hasNestedDialog: false,
          renaming: true,
          creatingFolder: true,
          dirty: false,
        }),
      ).toBe('close')
      expect(
        resolveHostBrowserCloseAttempt({
          reason,
          hasNestedDialog: false,
          renaming: false,
          creatingFolder: true,
          dirty: true,
        }),
      ).toBe('guard-unsaved')
    }
  })
})

describe('shouldRefreshFilesForGitStatus (#7011)', () => {
  const baseStatus = (
    overrides: Partial<GitStatusWorkingTreeSnapshot> = {},
  ): GitStatusWorkingTreeSnapshot => ({
    repo: { root: '/repo', gitDir: '/repo/.git' },
    head: { branch: 'main', oid: 'abc123', detached: false },
    changes: {
      staged: 0,
      unstaged: 0,
      untracked: 0,
      untrackedExact: true,
      conflicted: 0,
      insertions: 0,
      deletions: 0,
    },
    operation: null,
    stale: false,
    ...overrides,
  })

  it('ignores initial baseline, stale fallbacks, and metadata-only refreshes', () => {
    const initial = baseStatus()
    expect(shouldRefreshFilesForGitStatus(undefined, initial)).toBe(false)
    expect(shouldRefreshFilesForGitStatus(initial, initial)).toBe(false)
    // Distinct object with identical working-tree state (e.g. bumped updatedAt/lastFetchedAt/upstream).
    expect(shouldRefreshFilesForGitStatus(initial, baseStatus())).toBe(false)
    // Stale error-fallback snapshot must never trigger a file tree rescan.
    expect(
      shouldRefreshFilesForGitStatus(
        initial,
        baseStatus({ stale: true, changes: { ...initial.changes, unstaged: 2 } }),
      ),
    ).toBe(false)
  })

  it('triggers refresh when repo, head, working-tree counts, or git operation actually change', () => {
    const initial = baseStatus()
    expect(shouldRefreshFilesForGitStatus(initial, baseStatus({ repo: null }))).toBe(true)
    expect(
      shouldRefreshFilesForGitStatus(
        initial,
        baseStatus({ head: { branch: 'dev', oid: 'abc123', detached: false } }),
      ),
    ).toBe(true)
    expect(
      shouldRefreshFilesForGitStatus(
        initial,
        baseStatus({ head: { branch: 'main', oid: 'def456', detached: false } }),
      ),
    ).toBe(true)
    expect(
      shouldRefreshFilesForGitStatus(
        initial,
        baseStatus({ changes: { ...initial.changes, untracked: 1 } }),
      ),
    ).toBe(true)
    expect(
      shouldRefreshFilesForGitStatus(
        initial,
        baseStatus({ changes: { ...initial.changes, insertions: 5 } }),
      ),
    ).toBe(true)
    expect(
      shouldRefreshFilesForGitStatus(
        initial,
        baseStatus({ operation: { kind: 'rebase', step: [1, 3] } }),
      ),
    ).toBe(true)
    expect(
      shouldRefreshFilesForGitStatus(
        baseStatus({ operation: { kind: 'rebase', step: [1, 3] } }),
        baseStatus({ operation: { kind: 'rebase', step: [2, 3] } }),
      ),
    ).toBe(true)
  })

  it('tells a change of added and removed lines alone from every other', () => {
    const initial = baseStatus()
    const lines = { ...initial.changes, insertions: 5, deletions: 2 }
    expect(onlyLineCountsChanged(initial, baseStatus({ changes: lines }))).toBe(true)
    for (const more of [{ untracked: 1 }, { changed: 2 }]) {
      expect(onlyLineCountsChanged(initial, baseStatus({ changes: { ...lines, ...more } }))).toBe(
        false,
      )
    }
    expect(
      onlyLineCountsChanged(
        initial,
        baseStatus({ changes: lines, head: { branch: 'dev', oid: 'abc123', detached: false } }),
      ),
    ).toBe(false)
    expect(onlyLineCountsChanged(undefined, initial)).toBe(false)
  })
})

describe('isNameTooLongError (#11269)', () => {
  it('matches structured name_too_long host errors and ignores legacy raw errors', () => {
    expect(
      isNameTooLongError({
        code: 'invalid_params',
        message: 'This name is too long.',
        data: { reason: 'name_too_long' },
      }),
    ).toBe(true)
    expect(isNameTooLongError({ code: 'invalid_params', data: { reason: 'is_directory' } })).toBe(
      false,
    )
    expect(isNameTooLongError(new Error('ENAMETOOLONG: name too long'))).toBe(false)
    expect(isNameTooLongError(null)).toBe(false)
    expect(isNameTooLongError(undefined)).toBe(false)
  })
})

describe('isCurrentTreeEditSession', () => {
  it('keeps a newer inline edit alive when an earlier async edit finishes', () => {
    const renameA = { kind: 'rename' as const, path: 'a.txt' }
    const newFile = { kind: 'new' as const, folder: '', type: 'file' as const }
    const renameB = { kind: 'rename' as const, path: 'b.txt' }
    const reopenedA = { kind: 'rename' as const, path: 'a.txt' }

    expect(
      isCurrentTreeEditSession({
        mounted: true,
        startedProjectPath: '/repo',
        currentProjectPath: '/repo',
        startedEdit: renameA,
        currentEdit: renameA,
      }),
    ).toBe(true)

    // Replaced by a new file or another rename while waiting on the host -> stale completion.
    expect(
      isCurrentTreeEditSession({
        mounted: true,
        startedProjectPath: '/repo',
        currentProjectPath: '/repo',
        startedEdit: renameA,
        currentEdit: newFile,
      }),
    ).toBe(false)
    expect(
      isCurrentTreeEditSession({
        mounted: true,
        startedProjectPath: '/repo',
        currentProjectPath: '/repo',
        startedEdit: renameA,
        currentEdit: renameB,
      }),
    ).toBe(false)
    // Even reopening rename on the same path starts a distinct edit session.
    expect(
      isCurrentTreeEditSession({
        mounted: true,
        startedProjectPath: '/repo',
        currentProjectPath: '/repo',
        startedEdit: renameA,
        currentEdit: reopenedA,
      }),
    ).toBe(false)
    // Cleared edit, switched project, or unmounted tree -> stale completion.
    expect(
      isCurrentTreeEditSession({
        mounted: true,
        startedProjectPath: '/repo',
        currentProjectPath: '/repo',
        startedEdit: renameA,
        currentEdit: null,
      }),
    ).toBe(false)
    expect(
      isCurrentTreeEditSession({
        mounted: true,
        startedProjectPath: '/repo',
        currentProjectPath: '/other-repo',
        startedEdit: renameA,
        currentEdit: renameA,
      }),
    ).toBe(false)
    expect(
      isCurrentTreeEditSession({
        mounted: false,
        startedProjectPath: '/repo',
        currentProjectPath: '/repo',
        startedEdit: renameA,
        currentEdit: renameA,
      }),
    ).toBe(false)
  })
})
