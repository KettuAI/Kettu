import { describe, expect, it } from 'vitest'
import type { Project } from '@shared/agent-host'
import type { GitStatus, RepositorySummary } from '@shared/git'
import {
  collectWorktreeRepoCandidates,
  defaultSelectedWorktreeRepos,
  resolveSelectedWorktreeRepos,
  shouldUseMultiRepoWorktree,
  type WorktreeRepoCandidate,
} from './worktree-repos'

function makeProject(
  path: string,
  repositories: Project['repositories'],
): Pick<Project, 'path' | 'repositories'> {
  return { path, repositories }
}

function makeStatus(projectPath: string, oid: string | null, branch: string | null): GitStatus {
  return {
    projectPath,
    repo: { root: projectPath, gitDir: `${projectPath}/.git` },
    head: { branch, oid, detached: oid !== null && branch === null },
    upstream: null,
    base: null,
    changes: {
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      insertions: 0,
      deletions: 0,
    },
    operation: null,
    commits: [],
    remote: null,
    defaultBranch: branch,
    push: null,
    lastFetchedAt: null,
    updatedAt: 0,
    stale: false,
  }
}

function makeSummary(root: string, overrides: Partial<RepositorySummary> = {}): RepositorySummary {
  return {
    root,
    name: root.split('/').pop() ?? root,
    source: 'discovered',
    branch: 'main',
    upstream: null,
    ahead: 0,
    behind: 0,
    changed: 0,
    github: null,
    ...overrides,
  }
}

describe('shouldUseMultiRepoWorktree', () => {
  it('stays false for classic single-root projects and older hosts without repositories', () => {
    expect(shouldUseMultiRepoWorktree(makeProject('/work/app', undefined))).toBe(false)
    expect(
      shouldUseMultiRepoWorktree(
        makeProject('/work/app', [{ path: '/work/app', name: 'app', source: 'root', git: true }]),
      ),
    ).toBe(false)
  })

  it('enables multi-repo worktrees for multi-repo projects and plain folders with sub-repos', () => {
    expect(
      shouldUseMultiRepoWorktree(
        makeProject('/work/ws', [
          { path: '/work/ws', name: 'ws', source: 'root', git: false },
          { path: '/work/ws/a', name: 'a', source: 'discovered', git: true },
        ]),
      ),
    ).toBe(true)
    expect(
      shouldUseMultiRepoWorktree(
        makeProject('/work/app', [
          { path: '/work/app', name: 'app', source: 'root', git: true },
          { path: '/work/lib', name: 'lib', source: 'added', git: true },
        ]),
      ),
    ).toBe(true)
  })
})

describe('collectWorktreeRepoCandidates', () => {
  it('excludes unborn, failed, missing and non-git entries while tagging the cwd repo', () => {
    const project = makeProject('/work/ws', [
      { path: '/work/ws', name: 'ws', source: 'root', git: false },
      { path: '/work/ws/api', name: 'api', source: 'discovered', git: true },
      { path: '/work/ws/unborn-summary', name: 'unborn-summary', source: 'discovered', git: true },
      { path: '/work/ws/unborn-live', name: 'unborn-live', source: 'discovered', git: true },
      { path: '/work/ws/broken', name: 'broken', source: 'discovered', git: true },
      { path: '/work/ws/gone', name: 'gone', source: 'added', git: true, missing: true },
      { path: '/work/ws/detached', name: 'detached', source: 'discovered', git: true },
    ])
    const candidates = collectWorktreeRepoCandidates({
      project,
      workingPath: '/work/ws/api',
      summaries: [
        makeSummary('/work/ws/api', { branch: 'main' }),
        makeSummary('/work/ws/unborn-summary', { branch: null, unborn: true }),
        makeSummary('/work/ws/broken', { branch: null, failed: true }),
        makeSummary('/work/ws/detached', { branch: null }),
      ],
      statusMap: {
        '/work/ws/unborn-live': makeStatus('/work/ws/unborn-live', null, null),
        '/work/ws/detached': makeStatus('/work/ws/detached', '1234567890abcdef'.repeat(2), null),
      },
    })

    expect(candidates).toEqual([
      { path: '/work/ws/api', name: 'api', source: 'discovered', branch: 'main', isCwd: true },
      {
        path: '/work/ws/detached',
        name: 'detached',
        source: 'discovered',
        branch: '1234567',
        isCwd: false,
      },
    ])
  })
})

describe('defaultSelectedWorktreeRepos and resolveSelectedWorktreeRepos', () => {
  const makeCandidates = (count: number): WorktreeRepoCandidate[] =>
    Array.from({ length: count }, (_, idx) => ({
      path: `/work/ws/repo-${idx + 1}`,
      name: `repo-${idx + 1}`,
      source: 'discovered',
      branch: 'main',
      isCwd: idx === 0,
    }))

  it('selects all repositories when count is 8 or fewer', () => {
    const eight = makeCandidates(8)
    expect(defaultSelectedWorktreeRepos(eight)).toEqual(eight.map((c) => c.path))
  })

  it('selects none by default when count exceeds 8', () => {
    const nine = makeCandidates(9)
    expect(defaultSelectedWorktreeRepos(nine)).toEqual([])
  })

  it('respects explicit project worktree.repositories settings', () => {
    const ten = makeCandidates(10)
    expect(defaultSelectedWorktreeRepos(ten, 'all')).toEqual(ten.map((c) => c.path))
    expect(defaultSelectedWorktreeRepos(ten, ['/work/ws/repo-2', '/work/ws/missing'])).toEqual([
      '/work/ws/repo-2',
    ])
  })

  it('preserves user picks filtered to eligible candidates, including explicit empty selection', () => {
    const four = makeCandidates(4)
    expect(resolveSelectedWorktreeRepos(four, undefined)).toHaveLength(4)
    expect(resolveSelectedWorktreeRepos(four, [])).toEqual([])
    expect(resolveSelectedWorktreeRepos(four, ['/work/ws/repo-2', '/work/ws/removed'])).toEqual([
      '/work/ws/repo-2',
    ])
  })
})
