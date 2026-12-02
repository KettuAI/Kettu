import { afterAll, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  const storage = new Map<string, string>()
  vi.stubGlobal('window', {
    kettu: { platform: 'darwin', client: 'desktop', systemLocale: 'en' },
  })
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})

import { findChips, mentionResolver } from './chips'
import { foldersOf, matchMentions, matchMultiRootMentions } from './mentions'

describe('foldersOf', () => {
  it('includes empty folders and expands nested empty folders with intermediate parents', () => {
    expect(foldersOf([], ['empty'])).toEqual(['empty/'])
    expect(foldersOf([], ['a/b'])).toEqual(['a/', 'a/b/'])
    expect(foldersOf([], ['a/b/c'])).toEqual(['a/', 'a/b/', 'a/b/c/'])
  })

  it('normalizes leading, trailing, and duplicate slashes and ignores blank entries', () => {
    expect(foldersOf([], ['', '/', '///', '/empty/', 'a//b/', '//nested/deep///'])).toEqual([
      'a/',
      'a/b/',
      'empty/',
      'nested/',
      'nested/deep/',
    ])
  })

  it('merges, deduplicates, and sorts empty folders alongside non-empty file folders', () => {
    const files = ['src/main.ts', 'src/utils/path.ts', 'docs/guide/intro.md']
    const emptyFolders = ['src/new', 'src/utils', 'a/b', 'docs/empty/', 'empty']
    expect(foldersOf(files, emptyFolders)).toEqual([
      'a/',
      'a/b/',
      'docs/',
      'docs/empty/',
      'docs/guide/',
      'empty/',
      'src/',
      'src/new/',
      'src/utils/',
    ])
  })

  it('keeps a stable cached reference for identical inputs and refreshes when empty folders change', () => {
    const files = ['src/index.ts']
    const firstEmpty = ['empty-one']
    const secondEmpty = ['empty-two', 'a/b']

    const defaultA = foldersOf(files)
    const defaultB = foldersOf(files)
    expect(defaultA).toBe(defaultB)
    expect(defaultA).toEqual(['src/'])

    const firstA = foldersOf(files, firstEmpty)
    const firstB = foldersOf(files, firstEmpty)
    expect(firstA).toBe(firstB)
    expect(firstA).toEqual(['empty-one/', 'src/'])

    // Same `files` array reference with a new `emptyFolders` array must not hit stale cache.
    const second = foldersOf(files, secondEmpty)
    expect(second).not.toBe(firstA)
    expect(second).toEqual(['a/', 'a/b/', 'empty-two/', 'src/'])
    expect(foldersOf(files, secondEmpty)).toBe(second)
  })
})

describe('empty folder @ mention matching and chip resolution', () => {
  it('matches empty folders and nested empty parent folders in single-root mention autocomplete', () => {
    const files = ['src/app.ts']
    const emptyFolders = ['empty', 'a/b']
    const folders = foldersOf(files, emptyFolders)

    expect(matchMentions('empty', files, folders).map((row) => [row.path, row.folder])).toEqual([
      ['empty', true],
    ])

    expect(matchMentions('a/b', files, folders).map((row) => [row.path, row.folder])).toEqual([
      ['a/b', true],
    ])

    // Searching by parent segment surfaces both the intermediate parent `a` and leaf `a/b`.
    expect(
      matchMentions('a/', files, folders)
        .filter((row) => row.folder)
        .map((row) => row.path),
    ).toEqual(['a', 'a/b'])
  })

  it('matches empty folders across roots in multi-root mention autocomplete', () => {
    const mainFiles = ['src/index.ts']
    const cloudFiles: string[] = []
    const sources = [
      {
        rootPath: '/work/main',
        rootLabel: 'main',
        isCurrent: true,
        files: mainFiles,
        folders: foldersOf(mainFiles, ['scratch']),
      },
      {
        rootPath: '/work/cloud',
        rootLabel: 'cloud',
        isCurrent: false,
        files: cloudFiles,
        folders: foldersOf(cloudFiles, ['infra/empty']),
      },
    ]

    expect(
      matchMultiRootMentions('scratch', sources, 10).map((row) => [
        row.rootLabel,
        row.path,
        row.folder,
      ]),
    ).toEqual([['main', 'scratch', true]])

    expect(
      matchMultiRootMentions('cloud/infra', sources, 10).map((row) => [
        row.rootLabel,
        row.path,
        row.folder,
      ]),
    ).toEqual([
      ['cloud', 'infra', true],
      ['cloud', 'infra/empty', true],
    ])
  })

  it('resolves @ mentions of empty and nested empty folders as folder chips', () => {
    const files = ['src/app.ts']
    const emptyFolders = ['empty', 'a/b']
    const project = {
      files: new Set(files),
      folders: new Set(foldersOf(files, emptyFolders)),
    }
    const resolve = mentionResolver([], project)
    const chips = findChips('Check @empty, @empty/, @a/, and @a/b please', {
      commands: [],
      resolve,
    })

    expect(
      chips.map((chip) => (chip.kind === 'folder' ? [chip.kind, chip.path, chip.label] : null)),
    ).toEqual([
      ['folder', 'empty', 'empty/'],
      ['folder', 'empty', 'empty/'],
      ['folder', 'a', 'a/'],
      ['folder', 'a/b', 'a/b/'],
    ])
  })
})
