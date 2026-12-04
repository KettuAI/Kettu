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
import {
  disambiguateMentionDirs,
  foldersOf,
  matchMentions,
  matchMultiRootMentions,
  mentionFullPath,
  type MentionRow,
} from './mentions'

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

function row(
  path: string,
  extra: Partial<Pick<MentionRow, 'folder' | 'positions' | 'rootPath' | 'rootLabel'>> = {},
): MentionRow {
  return { path, folder: false, positions: [], ...extra }
}

describe('mentionFullPath', () => {
  it('formats single-root files, folders, and multi-root paths consistently', () => {
    expect(mentionFullPath(row('src/index.ts'))).toBe('src/index.ts')
    expect(mentionFullPath(row('src/features', { folder: true }))).toBe('src/features/')
    expect(mentionFullPath(row('src/index.ts', { rootPath: '/work/web', rootLabel: 'web' }))).toBe(
      'web/src/index.ts',
    )
    expect(
      mentionFullPath(
        row('src/features', { folder: true, rootPath: '/work/web', rootLabel: 'web' }),
      ),
    ).toBe('web/src/features/')
  })
})

describe('disambiguateMentionDirs', () => {
  it('leaves unique filenames untouched', () => {
    const rows = [
      row('src/renderer/src/features/session/composer/composer.tsx'),
      row('src/renderer/src/features/session/composer/prompt-box.tsx'),
      row('src/main/index.ts'),
    ]
    expect(disambiguateMentionDirs(rows).size).toBe(0)
  })

  it('highlights minimal distinguishing parent directory segments and left-truncates long shared prefixes', () => {
    const composer = row('src/renderer/src/features/session/composer/index.ts')
    const bots = row('src/agent-host/bots/index.ts')
    const remote = row('src/shared/remote/index.ts')
    const artifacts = row('src/renderer/src/features/artifacts/index.ts')
    const browser = row('src/main/browser/index.ts')

    const map = disambiguateMentionDirs([composer, bots, remote, artifacts, browser])

    expect(map.get(composer)).toEqual({
      prefixElided: true,
      prefix: { text: 'features/', offset: 17 },
      diff: { text: 'session/composer', offset: 26 },
      suffix: null,
      highlightRootLabel: false,
    })
    expect(map.get(bots)).toEqual({
      prefixElided: false,
      prefix: { text: 'src/', offset: 0 },
      diff: { text: 'agent-host/bots', offset: 4 },
      suffix: null,
      highlightRootLabel: false,
    })
    expect(map.get(remote)).toEqual({
      prefixElided: false,
      prefix: { text: 'src/', offset: 0 },
      diff: { text: 'shared/remote', offset: 4 },
      suffix: null,
      highlightRootLabel: false,
    })
    expect(map.get(artifacts)).toEqual({
      prefixElided: true,
      prefix: { text: 'features/', offset: 17 },
      diff: { text: 'artifacts', offset: 26 },
      suffix: null,
      highlightRootLabel: false,
    })
    expect(map.get(browser)).toEqual({
      prefixElided: false,
      prefix: { text: 'src/', offset: 0 },
      diff: { text: 'main/browser', offset: 4 },
      suffix: null,
      highlightRootLabel: false,
    })
  })

  it('trims shared trailing directory segments when monorepo packages share the same inner folder', () => {
    const web = row('packages/web/src/index.ts')
    const api = row('packages/api/src/index.ts')
    const cli = row('packages/cli/src/index.ts')

    const map = disambiguateMentionDirs([web, api, cli])

    expect(map.get(web)).toEqual({
      prefixElided: false,
      prefix: { text: 'packages/', offset: 0 },
      diff: { text: 'web', offset: 9 },
      suffix: { text: '/src', offset: 12 },
      highlightRootLabel: false,
    })
    expect(map.get(api)?.diff).toEqual({ text: 'api', offset: 9 })
    expect(map.get(api)?.suffix).toEqual({ text: '/src', offset: 12 })
    expect(map.get(cli)?.diff).toEqual({ text: 'cli', offset: 9 })
  })

  it('keeps the full distinguishing span across both varying axes when needed', () => {
    const webButton = row('packages/web/src/components/button/index.ts')
    const mobileButton = row('packages/mobile/src/components/button/index.ts')
    const webModal = row('packages/web/src/components/modal/index.ts')

    const map = disambiguateMentionDirs([webButton, mobileButton, webModal])

    expect(map.get(webButton)).toEqual({
      prefixElided: false,
      prefix: { text: 'packages/', offset: 0 },
      diff: { text: 'web/src/components/button', offset: 9 },
      suffix: null,
      highlightRootLabel: false,
    })
    expect(map.get(mobileButton)?.diff).toEqual({
      text: 'mobile/src/components/button',
      offset: 9,
    })
    expect(map.get(webModal)).toEqual({
      prefixElided: true,
      prefix: { text: 'components/', offset: 17 },
      diff: { text: 'modal', offset: 28 },
      suffix: null,
      highlightRootLabel: false,
    })
  })

  it('handles parent-child nested directories and root-level files cleanly', () => {
    const root = row('index.ts')
    const parent = row('src/features/index.ts')
    const child = row('src/features/session/index.ts')

    const map = disambiguateMentionDirs([root, parent, child])

    expect(map.has(root)).toBe(false)
    expect(map.get(parent)).toEqual({
      prefixElided: false,
      prefix: { text: 'src/', offset: 0 },
      diff: { text: 'features', offset: 4 },
      suffix: null,
      highlightRootLabel: false,
    })
    expect(map.get(child)).toEqual({
      prefixElided: false,
      prefix: { text: 'src/features/', offset: 0 },
      diff: { text: 'session', offset: 13 },
      suffix: null,
      highlightRootLabel: false,
    })
  })

  it('tightens deep unrelated root paths to the trailing distinguishing directories', () => {
    const a = row('packages/web/src/features/session/composer/index.ts')
    const b = row('apps/desktop/src/features/session/artifacts/index.ts')

    const map = disambiguateMentionDirs([a, b])

    expect(map.get(a)).toEqual({
      prefixElided: true,
      prefix: { text: 'features/', offset: 17 },
      diff: { text: 'session/composer', offset: 26 },
      suffix: null,
      highlightRootLabel: false,
    })
    expect(map.get(b)).toEqual({
      prefixElided: true,
      prefix: { text: 'features/', offset: 17 },
      diff: { text: 'session/artifacts', offset: 26 },
      suffix: null,
      highlightRootLabel: false,
    })
  })

  it('highlights workspace rootLabel when multi-root duplicates share the exact same relative directory', () => {
    const web = row('src/index.ts', { rootPath: '/work/web', rootLabel: 'web' })
    const api = row('src/index.ts', { rootPath: '/work/api', rootLabel: 'api' })

    const map = disambiguateMentionDirs([web, api])

    expect(map.get(web)).toEqual({
      prefixElided: false,
      prefix: null,
      diff: null,
      suffix: null,
      highlightRootLabel: true,
    })
    expect(map.get(api)).toEqual({
      prefixElided: false,
      prefix: null,
      diff: null,
      suffix: null,
      highlightRootLabel: true,
    })
  })

  it('disambiguates duplicate folder names separately from files and preserves exact UTF-16 offsets', () => {
    const folderA = row('src/renderer/src/features/session/utils', { folder: true })
    const folderB = row('src/main/utils', { folder: true })
    const fileWithSameName = row('scripts/utils', { folder: false })

    const map = disambiguateMentionDirs([folderA, folderB, fileWithSameName])

    expect(map.has(fileWithSameName)).toBe(false)
    const dA = map.get(folderA)!
    expect(dA.prefixElided).toBe(true)
    expect(folderA.path.slice(dA.prefix!.offset, dA.prefix!.offset + dA.prefix!.text.length)).toBe(
      dA.prefix!.text,
    )
    expect(folderA.path.slice(dA.diff!.offset, dA.diff!.offset + dA.diff!.text.length)).toBe(
      dA.diff!.text,
    )
    expect(dA.diff?.text).toBe('features/session')
    expect(map.get(folderB)).toEqual({
      prefixElided: false,
      prefix: { text: 'src/', offset: 0 },
      diff: { text: 'main', offset: 4 },
      suffix: null,
      highlightRootLabel: false,
    })
  })
})
