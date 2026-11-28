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
import type { Project } from '@shared/agent-host'
import {
  foldersOf,
  matchMultiRootMentions,
  mentionAttachName,
  mentionInsertName,
  mentionName,
} from '@renderer/features/session/composer/mentions'
import {
  mergeFileSearchResults,
  parseRootFileTabId,
  rankMultiRootPaths,
  resolveWorkspaceRoots,
  rootFileTabId,
} from './multi-root'

function makeProject(overrides: Partial<Project> & { path: string; name: string }): Project {
  return {
    missing: false,
    lastOpenedAt: 100,
    pinnedAt: null,
    order: null,
    ...overrides,
  }
}

describe('resolveWorkspaceRoots', () => {
  it('returns a single root for single-folder projects and linked worktrees', () => {
    const single = makeProject({ path: '/work/app', name: 'app' })
    expect(resolveWorkspaceRoots('/work/app', [single])).toEqual([
      { path: '/work/app', name: 'app', hint: null, label: 'app', isPrimary: true },
    ])

    const multi = makeProject({
      path: '/work/app',
      name: 'app',
      folders: ['/work/app', '/work/cloud'],
    })
    // A worktree session path outside `project.folders` stays strictly single-root.
    expect(resolveWorkspaceRoots('/worktrees/app-feat', [multi])).toEqual([
      {
        path: '/worktrees/app-feat',
        name: 'app-feat',
        hint: null,
        label: 'app-feat',
        isPrimary: true,
      },
    ])
  })

  it('returns primary and non-missing added folders with disambiguating hints on duplicate names', () => {
    const multi = makeProject({
      path: '/work/alpha/api',
      name: 'API',
      folders: ['/work/alpha/api', '/work/beta/api', '/work/gone/docs'],
      missingFolders: ['/work/gone/docs'],
    })
    expect(resolveWorkspaceRoots('/work/alpha/api', [multi])).toEqual([
      {
        path: '/work/alpha/api',
        name: 'api',
        hint: 'alpha',
        label: 'alpha/api',
        isPrimary: true,
      },
      {
        path: '/work/beta/api',
        name: 'api',
        hint: 'beta',
        label: 'beta/api',
        isPrimary: false,
      },
    ])
  })
})

describe('multi-root file tab ids, filtering and search merging', () => {
  const mainRoot = {
    path: '/work/main',
    name: 'main',
    hint: null,
    label: 'main',
    isPrimary: true,
  }
  const cloudRoot = {
    path: '/work/cloud',
    name: 'cloud',
    hint: null,
    label: 'cloud',
    isPrimary: false,
  }

  it('encodes external root file tab ids while leaving primary root paths unchanged', () => {
    expect(rootFileTabId('/work/main', '/work/main', 'src/index.ts')).toBe('src/index.ts')
    expect(parseRootFileTabId('/work/main', 'src/index.ts')).toEqual({
      root: '/work/main',
      path: 'src/index.ts',
      isExternal: false,
    })

    const externalId = rootFileTabId('/work/main', '/work/cloud', 'src/auth.ts')
    expect(externalId).toBe('/work/cloud\0src/auth.ts')
    expect(parseRootFileTabId('/work/main', externalId)).toEqual({
      root: '/work/cloud',
      path: 'src/auth.ts',
      isExternal: true,
    })
  })

  it('ranks paths across multiple roots and merges search matches preserving root metadata', () => {
    const ranked = rankMultiRootPaths(
      'auth',
      [
        { root: mainRoot, paths: ['src/app.ts', 'src/utils/auth-helper.ts'] },
        { root: cloudRoot, paths: ['src/auth.ts', 'README.md'] },
      ],
      10,
    )
    expect(ranked.total).toBe(2)
    expect(ranked.matches.map((m) => [m.root.label, m.path])).toEqual([
      ['cloud', 'src/auth.ts'],
      ['main', 'src/utils/auth-helper.ts'],
    ])

    const merged = mergeFileSearchResults([
      {
        root: mainRoot,
        result: { matches: [{ path: 'src/a.ts', line: 3, text: 'token()' }], truncated: false },
      },
      {
        root: cloudRoot,
        result: { matches: [{ path: 'src/b.ts', line: 9, text: 'token()' }], truncated: true },
      },
    ])
    expect(merged.truncated).toBe(true)
    expect(merged.matches.map((m) => [m.root.label, m.path, m.line])).toEqual([
      ['main', 'src/a.ts', 3],
      ['cloud', 'src/b.ts', 9],
    ])
  })
})

describe('multi-root @ mentions', () => {
  const mainFiles = ['src/index.ts', 'src/auth.ts']
  const cloudFiles = ['src/auth.ts', 'workers/relay.ts']
  const sources = [
    {
      rootPath: '/work/main',
      rootLabel: 'main',
      isCurrent: true,
      files: mainFiles,
      folders: foldersOf(mainFiles),
    },
    {
      rootPath: '/work/cloud',
      rootLabel: 'cloud',
      isCurrent: false,
      files: cloudFiles,
      folders: foldersOf(cloudFiles),
    },
  ]

  it('merges file and folder mentions across roots, prefers current cwd on ties, and supports root prefix filtering', () => {
    const hits = matchMultiRootMentions('auth', sources, 10)
    expect(hits.map((h) => [h.rootLabel, h.path])).toEqual([
      ['main', 'src/auth.ts'],
      ['cloud', 'src/auth.ts'],
    ])

    const scoped = matchMultiRootMentions('cloud/rel', sources, 10)
    expect(scoped.map((h) => [h.rootLabel, h.path])).toEqual([['cloud', 'workers/relay.ts']])
  })

  it('formats inserted mentions cleanly for single-root, primary cwd, and external folders', () => {
    // Single-folder row (no rootPath): unchanged basename behavior.
    const singleRow = { path: 'src/auth.ts', folder: false }
    expect(mentionInsertName(singleRow, '/work/main')).toBe(mentionName(singleRow))
    expect(mentionAttachName(singleRow, '/work/main')).toBeUndefined()

    // Multi-folder row in current cwd: relative path.
    const currentRow = {
      path: 'src/auth.ts',
      folder: false,
      rootPath: '/work/main',
      rootLabel: 'main',
    }
    expect(mentionInsertName(currentRow, '/work/main')).toBe('src/auth.ts')
    expect(mentionAttachName(currentRow, '/work/main')).toBe('src/auth.ts')

    // Multi-folder row in an external folder: prefixed with root label.
    const externalFile = {
      path: 'workers/relay.ts',
      folder: false,
      rootPath: '/work/cloud',
      rootLabel: 'cloud',
    }
    expect(mentionInsertName(externalFile, '/work/main')).toBe('cloud/workers/relay.ts')
    expect(mentionAttachName(externalFile, '/work/main')).toBe('cloud/workers/relay.ts')

    const externalFolder = {
      path: 'workers',
      folder: true,
      rootPath: '/work/cloud',
      rootLabel: 'cloud',
    }
    expect(mentionInsertName(externalFolder, '/work/main')).toBe('cloud/workers/')
    expect(mentionAttachName(externalFolder, '/work/main')).toBe('cloud/workers')
  })
})
