import { describe, expect, it } from 'vitest'
import type { Project } from '@shared/agent-host'
import type { BranchList, GitStatus, RepositorySummary } from '@shared/git'
import {
  chooseBase,
  chooseWhere,
  useWorktreeChoice,
  worktreeRequest,
} from '@renderer/stores/worktree-choice'
import {
  buildWorktreeBaseGroups,
  collectWorktreeRepoCandidates,
  defaultSelectedWorktreeRepos,
  findWorktreeStatus,
  resolveSelectedWorktreeRepos,
  resolveWorktreeBaseInfo,
  resolveWorktreeBaseRepo,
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

describe('resolveWorktreeBaseRepo', () => {
  it('uses projectPath directly for single-repository projects', () => {
    expect(
      resolveWorktreeBaseRepo({
        projectPath: '/work/app',
        multiRepo: false,
        selectedRepos: [],
      }),
    ).toBe('/work/app')
  })

  it('resolves the checked non-primary sub-repository when only it is selected', () => {
    expect(
      resolveWorktreeBaseRepo({
        projectPath: '/work/ws',
        multiRepo: true,
        selectedRepos: ['/work/ws/sub-b'],
      }),
    ).toBe('/work/ws/sub-b')
  })

  it('resolves the first checked sub-repository when multiple non-primary repos are selected', () => {
    expect(
      resolveWorktreeBaseRepo({
        projectPath: '/work/ws',
        multiRepo: true,
        selectedRepos: ['/work/ws/sub-a', '/work/ws/sub-b'],
      }),
    ).toBe('/work/ws/sub-a')
  })

  it('prefers the deepest checked repository containing workingPath when multiple repos are selected', () => {
    expect(
      resolveWorktreeBaseRepo({
        projectPath: '/work/ws/packages/app',
        multiRepo: true,
        selectedRepos: ['/work/ws', '/work/ws/packages/app', '/work/ws/packages/lib'],
      }),
    ).toBe('/work/ws/packages/app')
    expect(
      resolveWorktreeBaseRepo({
        projectPath: '/work/ws',
        multiRepo: true,
        selectedRepos: ['/work/ws', '/work/ws/packages/app'],
      }),
    ).toBe('/work/ws')
  })

  it('returns null when no repositories are checked in multi-repo mode', () => {
    expect(
      resolveWorktreeBaseRepo({
        projectPath: '/work/ws',
        multiRepo: true,
        selectedRepos: [],
      }),
    ).toBeNull()
  })

  it('handles host-qualified and Windows paths without falling back to the primary repo', () => {
    expect(
      resolveWorktreeBaseRepo({
        projectPath: 'host-a:/work/ws',
        multiRepo: true,
        selectedRepos: ['host-a:/work/ws/api'],
      }),
    ).toBe('host-a:/work/ws/api')
    expect(
      resolveWorktreeBaseRepo({
        projectPath: 'C:\\Work\\WS\\Sub',
        multiRepo: true,
        selectedRepos: ['c:/work/ws', 'c:/work/ws/sub'],
      }),
    ).toBe('c:/work/ws/sub')
  })
})

describe('findWorktreeStatus, resolveWorktreeBaseInfo, and buildWorktreeBaseGroups', () => {
  it('matches live non-unborn statuses by exact or normalized path', () => {
    const primary = makeStatus('/work/ws', '1111111111111111', 'main')
    const sub = makeStatus('/work/ws/sub/', '2222222222222222', 'dev')
    const unborn = makeStatus('/work/ws/unborn', null, null)
    const statusMap = {
      '/work/ws': primary,
      '/work/ws/sub/': sub,
      '/work/ws/unborn': unborn,
    }
    expect(findWorktreeStatus(statusMap, '/work/ws')).toBe(primary)
    expect(findWorktreeStatus(statusMap, '/work/ws/sub')).toBe(sub)
    expect(findWorktreeStatus(statusMap, '/work/ws/unborn')).toBeNull()
    expect(findWorktreeStatus(statusMap, '/work/ws/missing')).toBeNull()
  })

  it('resolves default base from live status, loaded branch list, candidate summary, or detached HEAD', () => {
    const candidates: WorktreeRepoCandidate[] = [
      { path: '/work/ws', name: 'ws', source: 'root', branch: 'main', isCwd: true },
      { path: '/work/ws/api', name: 'api', source: 'discovered', branch: 'dev', isCwd: false },
      {
        path: '/work/ws/detached',
        name: 'detached',
        source: 'discovered',
        branch: null,
        isCwd: false,
      },
    ]
    const subBranches: BranchList = {
      branches: [
        { name: 'release', oid: 'aaaa1111', committedAt: 2000, current: true, worktree: null },
        { name: 'dev', oid: 'bbbb2222', committedAt: 1000, current: false, worktree: null },
      ],
      remoteBranches: [{ name: 'origin/release', oid: 'aaaa1111', committedAt: 2000 }],
      remotes: [],
    }
    const detachedBranches: BranchList = {
      branches: [
        { name: 'main', oid: 'cccc3333', committedAt: 1000, current: false, worktree: null },
      ],
      remoteBranches: [],
      remotes: [],
    }

    // Live status takes precedence (including detached commit oid).
    expect(
      resolveWorktreeBaseInfo({
        repoPath: '/work/ws/api',
        status: makeStatus('/work/ws/api', '9999999999999999', null),
        candidates,
        list: subBranches,
      }),
    ).toEqual({ current: '9999999999999999', detached: true })

    // Without live status, loaded git.branches is fresher than cached summaries.
    expect(
      resolveWorktreeBaseInfo({
        repoPath: '/work/ws/api',
        status: null,
        candidates,
        list: subBranches,
      }),
    ).toEqual({ current: 'release', detached: false })

    // Without live status and before git.branches resolves, uses the checked sub-repo summary branch.
    expect(
      resolveWorktreeBaseInfo({
        repoPath: '/work/ws/api',
        status: null,
        candidates,
        list: null,
      }),
    ).toEqual({ current: 'dev', detached: false })

    // Detached HEAD without live status resolves to HEAD once git.branches has no current branch.
    expect(
      resolveWorktreeBaseInfo({
        repoPath: '/work/ws/detached',
        status: null,
        candidates,
        list: detachedBranches,
      }),
    ).toEqual({ current: 'HEAD', detached: true })

    expect(
      resolveWorktreeBaseInfo({
        repoPath: null,
        status: null,
        candidates,
        list: null,
      }),
    ).toEqual({ current: null, detached: false })
  })

  it('orders current branch first and keeps remote branches deduplicated', () => {
    const list: BranchList = {
      branches: [
        { name: 'feat/api', oid: '2222', committedAt: 3000, current: false, worktree: null },
        { name: 'dev', oid: '1111', committedAt: 2000, current: true, worktree: null },
      ],
      remoteBranches: [
        { name: 'origin/dev', oid: '1111', committedAt: 2000 },
        { name: 'origin/main', oid: '0000', committedAt: 1000 },
      ],
      remotes: [],
    }
    expect(buildWorktreeBaseGroups(list, 'dev', 'dev')).toEqual([
      { value: 'local', items: ['dev', 'feat/api'] },
      { value: 'remote', items: ['origin/dev', 'origin/main'] },
    ])
    expect(buildWorktreeBaseGroups(list, 'HEAD', 'HEAD')).toEqual([
      { value: 'local', items: ['HEAD', 'feat/api', 'dev'] },
      { value: 'remote', items: ['origin/dev', 'origin/main'] },
    ])
  })

  it('scopes worktreeRequest base overrides to the active base repository instead of primary repo', () => {
    useWorktreeChoice.setState({
      where: {},
      base: {},
      slug: null,
      template: {},
      templateError: {},
      repositories: {},
      defaultRepositories: {},
    })
    chooseWhere('/work/ws', 'worktree')
    chooseBase('/work/ws', 'root-only')
    chooseBase('/work/ws/api', 'api-feature')

    // Checking only `/work/ws/api` uses `/work/ws/api`'s picked base, not `/work/ws`'s `root-only`.
    expect(worktreeRequest('/work/ws', 'dev', ['/work/ws/api'], '/work/ws/api')).toEqual({
      base: 'api-feature',
      repositories: ['/work/ws/api'],
    })

    // Checking only `/work/ws/web` (no override picked) uses `/work/ws/web`'s default base, not `/work/ws`'s.
    expect(worktreeRequest('/work/ws', 'staging', ['/work/ws/web'], '/work/ws/web')).toEqual({
      base: 'staging',
      repositories: ['/work/ws/web'],
    })
  })
})
