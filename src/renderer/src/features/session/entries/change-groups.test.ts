import { describe, expect, it } from 'vitest'
import type { ProjectRepository } from '@shared/agent-host'
import type { RepositorySummary } from '@shared/git'
import { onHost } from '@renderer/lib/host-paths'
import type { TurnChange } from '../turn-work'
import { groupTurnChanges } from './change-groups'

function change(path: string): TurnChange {
  return {
    path,
    diffs: [{ type: 'diff', path, oldText: 'a', newText: 'b' }],
    deleted: false,
    entryIds: ['e:1'],
  }
}

describe('groupTurnChanges', () => {
  const repos: ProjectRepository[] = [
    { path: '/work/KettuAI', name: 'KettuAI', source: 'root', git: false },
    { path: '/work/KettuAI/kettu', name: 'kettu', source: 'discovered', git: true },
    { path: '/work/KettuAI/ios', name: 'ios', source: 'discovered', git: true },
    { path: '/code/kettu-cloud', name: 'kettu-cloud', source: 'added', git: true },
  ]

  const summaries: RepositorySummary[] = [
    {
      root: '/work/KettuAI/kettu',
      name: 'kettu',
      source: 'discovered',
      branch: 'feat/p2',
      upstream: null,
      ahead: 0,
      behind: 0,
      changed: 2,
      github: null,
    },
    {
      root: '/code/kettu-cloud',
      name: 'kettu-cloud',
      source: 'added',
      branch: 'fix/auth',
      upstream: null,
      ahead: 0,
      behind: 0,
      changed: 1,
      github: null,
    },
  ]

  it('keeps single-repository turns flat without grouping', () => {
    const result = groupTurnChanges({
      changes: [change('/work/app/src/a.ts'), change('src/b.ts')],
      projectPath: '/work/app',
      repositories: [{ path: '/work/app', name: 'app', source: 'root', git: true }],
      gitStatuses: { '/work/app': { root: '/work/app', branch: 'main' } },
    })

    expect(result.grouped).toBe(false)
    expect(result.repositoryCount).toBe(1)
    expect(result.groups).toHaveLength(1)
    expect(result.groups[0]?.items.map((item) => item.displayPath)).toEqual([
      'src/a.ts',
      'src/b.ts',
    ])
  })

  it('groups changes across nested and external repositories by longest path prefix', () => {
    const result = groupTurnChanges({
      changes: [
        change('/work/KettuAI/kettu/src/git-pane.tsx'),
        change('kettu/src/pane-top.tsx'),
        change('/code/kettu-cloud/services/account/relay-auth.ts'),
        change('/work/KettuAI/notes.md'),
      ],
      projectPath: '/work/KettuAI',
      sessionFolders: ['/work/KettuAI', '/work/KettuAI/kettu', '/code/kettu-cloud'],
      repositories: repos,
      repositorySummaries: summaries,
      gitStatuses: {
        '/work/KettuAI/kettu': { root: '/work/KettuAI/kettu', branch: 'feat/live-branch' },
      },
    })

    expect(result.grouped).toBe(true)
    expect(result.repositoryCount).toBe(3)
    expect(result.groups.map((g) => g.name)).toEqual(['kettu', 'kettu-cloud', 'KettuAI'])
    // Live GitStatus branch overrides cached summary branch.
    expect(result.groups[0]).toMatchObject({
      repoRoot: '/work/KettuAI/kettu',
      branch: 'feat/live-branch',
      git: true,
    })
    expect(result.groups[0]?.items.map((item) => item.displayPath)).toEqual([
      'src/git-pane.tsx',
      'src/pane-top.tsx',
    ])
    expect(result.groups[1]).toMatchObject({
      repoRoot: '/code/kettu-cloud',
      branch: 'fix/auth',
      git: true,
    })
    expect(result.groups[1]?.items.map((item) => item.displayPath)).toEqual([
      'services/account/relay-auth.ts',
    ])
    expect(result.groups[2]).toMatchObject({
      repoRoot: '/work/KettuAI',
      git: false,
    })
    expect(result.groups[2]?.items[0]).toMatchObject({
      displayPath: 'notes.md',
      repoRelativePath: null,
    })
  })

  it('places unmatched files in a trailing Other group', () => {
    const result = groupTurnChanges({
      changes: [change('/tmp/scratch/outside.txt'), change('/work/KettuAI/kettu/src/index.ts')],
      projectPath: '/work/KettuAI',
      repositories: repos,
      repositorySummaries: summaries,
    })

    expect(result.grouped).toBe(true)
    expect(result.repositoryCount).toBe(1)
    expect(result.groups.map((g) => g.key)).toEqual([
      expect.stringContaining('/work/KettuAI/kettu'),
      'other',
    ])
    expect(result.groups[1]).toMatchObject({
      key: 'other',
      repoRoot: null,
      name: null,
      git: false,
    })
    expect(result.groups[1]?.items[0]?.displayPath).toBe('/tmp/scratch/outside.txt')
  })

  it('handles remote host-qualified project paths and raw absolute diff paths', () => {
    const hostId = 'a'.repeat(32)
    const result = groupTurnChanges({
      changes: [change('/srv/ws/api/src/server.ts'), change('/srv/extra/web/src/app.tsx')],
      projectPath: onHost(hostId, '/srv/ws'),
      sessionFolders: [onHost(hostId, '/srv/ws/api'), onHost(hostId, '/srv/extra/web')],
      repositories: [
        { path: onHost(hostId, '/srv/ws/api'), name: 'api', source: 'discovered', git: true },
        { path: onHost(hostId, '/srv/extra/web'), name: 'web', source: 'added', git: true },
      ],
    })

    expect(result.grouped).toBe(true)
    expect(result.groups.map((g) => g.repoRoot)).toEqual([
      onHost(hostId, '/srv/ws/api'),
      onHost(hostId, '/srv/extra/web'),
    ])
    expect(result.groups[0]?.items[0]?.displayPath).toBe('src/server.ts')
    expect(result.groups[1]?.items[0]?.displayPath).toBe('src/app.tsx')
  })

  it('handles Windows paths case-insensitively with mixed separators', () => {
    const result = groupTurnChanges({
      changes: [change('c:/Work/RepoA/src/main.ts'), change('D:\\Repos\\RepoB\\lib\\util.ts')],
      projectPath: 'C:\\Work',
      repositories: [
        { path: 'C:\\Work\\RepoA', name: 'RepoA', source: 'discovered', git: true },
        { path: 'D:\\Repos\\RepoB', name: 'RepoB', source: 'added', git: true },
      ],
    })

    expect(result.grouped).toBe(true)
    expect(result.groups.map((g) => g.name)).toEqual(['RepoA', 'RepoB'])
    expect(result.groups[0]?.items[0]?.displayPath).toBe('src/main.ts')
    expect(result.groups[1]?.items[0]?.displayPath).toBe('lib/util.ts')
  })
})
