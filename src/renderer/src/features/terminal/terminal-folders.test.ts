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
import { groupTerminalFolders, terminalFolderOptions } from './terminal-folders'

function makeProject(overrides: Partial<Project> & { path: string; name: string }): Project {
  return {
    missing: false,
    lastOpenedAt: 100,
    pinnedAt: null,
    order: null,
    ...overrides,
  }
}

describe('terminalFolderOptions', () => {
  it('returns an empty list for single-folder single-repo projects and worktrees', () => {
    const single = makeProject({
      path: '/work/app',
      name: 'app',
      repositories: [{ path: '/work/app', name: 'app', source: 'root', git: true }],
    })
    expect(terminalFolderOptions('/work/app', [single])).toEqual([])

    const multi = makeProject({
      path: '/work/workspace',
      name: 'workspace',
      folders: ['/work/workspace', '/work/cloud'],
      repositories: [
        { path: '/work/workspace', name: 'workspace', source: 'root', git: false },
        { path: '/work/workspace/api', name: 'api', source: 'discovered', git: true },
        { path: '/work/cloud', name: 'cloud', source: 'added', git: true },
      ],
    })
    // Linked worktree outside known project roots stays single-folder.
    expect(terminalFolderOptions('/worktrees/ws-branch', [multi])).toEqual([])
  })

  it('lists primary root, discovered sub-repos, and non-missing added folders with safe launch targets', () => {
    const project = makeProject({
      path: '/work/workspace',
      name: 'workspace',
      folders: ['/work/workspace', '/work/cloud', '/work/gone'],
      missingFolders: ['/work/gone'],
      repositories: [
        { path: '/work/workspace', name: 'workspace', source: 'root', git: false },
        { path: '/work/workspace/packages/web', name: 'web', source: 'discovered', git: true },
        { path: '/work/cloud', name: 'cloud', source: 'added', git: true },
        { path: '/work/gone', name: 'gone', source: 'added', git: false, missing: true },
      ],
    })

    const fromPrimary = terminalFolderOptions('/work/workspace', [project])
    expect(fromPrimary).toEqual([
      {
        path: '/work/workspace',
        name: 'workspace',
        hint: '/work/workspace',
        source: 'root',
        isCurrent: true,
        targetProjectPath: '/work/workspace',
      },
      {
        path: '/work/workspace/packages/web',
        name: 'web',
        hint: 'packages/web',
        source: 'discovered',
        isCurrent: false,
        targetProjectPath: '/work/workspace',
        relativeFolder: 'packages/web',
      },
      {
        path: '/work/cloud',
        name: 'cloud',
        hint: '/work/cloud',
        source: 'added',
        isCurrent: false,
        targetProjectPath: '/work/cloud',
      },
    ])

    const grouped = groupTerminalFolders(fromPrimary)
    expect(grouped.inProject.map((item) => item.name)).toEqual(['workspace', 'web'])
    expect(grouped.added.map((item) => item.name)).toEqual(['cloud'])

    // When the session's cwd is the external folder, discovered sub-repos target their own root path directly.
    const fromCloud = terminalFolderOptions('/work/cloud', [project])
    expect(fromCloud.find((item) => item.name === 'cloud')?.isCurrent).toBe(true)
    expect(fromCloud.find((item) => item.name === 'web')).toMatchObject({
      targetProjectPath: '/work/workspace/packages/web',
    })
    expect(fromCloud.find((item) => item.name === 'web')?.relativeFolder).toBeUndefined()
  })
})
