import { describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import type { GitStatus, PullRequest, RepositorySummary } from '@shared/git'
import {
  applyFetchedStatusesToSummaries,
  isBoardGitRepoChanged,
  isNoRemoteFetchError,
  partitionBoardGitRepos,
  resolveBoardGitContext,
  type BoardGitRepoItem,
} from './board-git'
import type { FailedOperation, RunningOperation } from './git'

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    agentId: 'claude-code',
    projectPath: '/workspace',
    title: 'Multi-repo session',
    status: 'idle',
    createdAt: 1_000,
    updatedAt: 2_000,
    archivedAt: null,
    origin: 'user',
    ...overrides,
  } as SessionSummary
}

function makeStatus(projectPath: string, overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    projectPath,
    repo: { root: projectPath, gitDir: `${projectPath}/.git` },
    head: { branch: 'main', oid: 'abcdef1234567', detached: false },
    defaultBranch: 'main',
    upstream: { name: 'origin/main', ahead: 0, behind: 0 },
    base: null,
    remote: {
      name: 'origin',
      url: 'https://github.com/acme/repo.git',
      github: { owner: 'acme', repo: 'repo' },
    },
    push: {
      kind: 'remote',
      remote: 'origin',
      github: { owner: 'acme', repo: 'repo' },
      branch: 'main',
      setUpstream: false,
    },
    changes: {
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      insertions: 0,
      deletions: 0,
    },
    commits: [],
    operation: null,
    lastFetchedAt: 1_000,
    updatedAt: 2_000,
    stale: false,
    ...overrides,
  }
}

function makeSummary(root: string, overrides: Partial<RepositorySummary> = {}): RepositorySummary {
  return {
    root,
    name: root.split('/').pop() ?? root,
    source: 'discovered',
    branch: 'main',
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    changed: 0,
    github: { owner: 'acme', repo: root.split('/').pop() ?? 'repo' },
    ...overrides,
  }
}

function makePr(number = 42): PullRequest {
  return {
    url: `https://github.com/acme/repo/pull/${number}`,
    owner: 'acme',
    repo: 'repo',
    number,
    title: 'Sample PR',
    state: 'open',
    head: 'feat/test',
    base: 'main',
    checks: { state: 'passing', passed: 1, failed: 0, pending: 0, runs: [] },
    review: null,
    mergeable: 'clean',
    updatedAt: 2_000,
    author: null,
    createdAt: 1_000,
    mergedAt: null,
    closedAt: null,
    additions: 10,
    deletions: 2,
    changedFiles: 1,
  }
}

describe('resolveBoardGitContext 单仓向后兼容与多仓库解析', () => {
  it('经典单根项目保持原有单仓形态且不触发多仓摘要加载', () => {
    const project: Project = {
      path: '/dev/app',
      name: 'app',
      repositories: [{ path: '/dev/app', name: 'app', source: 'root', git: true }],
    } as Project
    const status = makeStatus('/dev/app', {
      head: { branch: 'feat/single', oid: '1234567', detached: false },
      changes: {
        staged: 1,
        unstaged: 2,
        untracked: 0,
        conflicted: 0,
        insertions: 10,
        deletions: 3,
      },
    })
    const pr = makePr(101)

    const ctx = resolveBoardGitContext({
      summary: makeSession({ projectPath: '/dev/app' }),
      projects: [project],
      repositories: {},
      statusMap: { '/dev/app': status },
      currentPrMap: { '/dev/app': pr },
      selectedRepoMap: {},
      runningMap: {},
      failedMap: {},
    })

    expect(ctx.mode).toBe('single')
    if (ctx.mode !== 'single') return
    expect(ctx.repoRoot).toBe('/dev/app')
    expect(ctx.status).toBe(status)
    expect(ctx.branchPr).toBe(pr)
    expect(ctx.summaryKey).toBeNull()
    expect(ctx.shouldLoadSummaries).toBe(false)
  })

  it('旧版主机缺少 project.repositories 字段时保持单仓向后兼容', () => {
    const legacyProject: Project = { path: '/dev/legacy', name: 'legacy' } as Project
    const status = makeStatus('/dev/legacy')

    const ctx = resolveBoardGitContext({
      summary: makeSession({ projectPath: '/dev/legacy' }),
      projects: [legacyProject],
      repositories: {},
      statusMap: { '/dev/legacy': status },
      currentPrMap: {},
      selectedRepoMap: {},
      runningMap: {},
      failedMap: {},
    })

    expect(ctx.mode).toBe('single')
    if (ctx.mode !== 'single') return
    expect(ctx.repoRoot).toBe('/dev/legacy')
    expect(ctx.shouldLoadSummaries).toBe(false)
  })

  it('非仓库根目录仅含 1 个子仓库时按单仓形态呈现并命中该子仓库状态', () => {
    const project: Project = {
      path: '/workspace',
      name: 'workspace',
      repositories: [
        { path: '/workspace', name: 'workspace', source: 'root', git: false },
        { path: '/workspace/kettu', name: 'kettu', source: 'discovered', git: true },
      ],
    } as Project
    const status = makeStatus('/workspace/kettu')

    const ctx = resolveBoardGitContext({
      summary: makeSession({ projectPath: '/workspace' }),
      projects: [project],
      repositories: { '/workspace': [makeSummary('/workspace/kettu')] },
      statusMap: { '/workspace/kettu': status },
      currentPrMap: {},
      selectedRepoMap: {},
      runningMap: {},
      failedMap: {},
    })

    expect(ctx.mode).toBe('single')
    if (ctx.mode !== 'single') return
    expect(ctx.repoRoot).toBe('/workspace/kettu')
    expect(ctx.shouldLoadSummaries).toBe(true)
  })

  it('多仓库项目中的独立单仓 linked worktree 会话保持单仓形态', () => {
    const project: Project = {
      path: '/workspace',
      name: 'workspace',
      repositories: [
        { path: '/workspace/kettu', name: 'kettu', source: 'discovered', git: true },
        { path: '/workspace/relay', name: 'relay', source: 'discovered', git: true },
      ],
    } as Project
    const wtPath = '/tmp/kettu-wt/fix-1'
    const status = makeStatus(wtPath, {
      head: { branch: 'fix/1', oid: 'aaa1111', detached: false },
    })

    const ctx = resolveBoardGitContext({
      summary: makeSession({
        projectPath: '/workspace',
        worktree: {
          path: wtPath,
          branch: 'fix/1',
          base: 'dev',
          baseOid: '0000000',
          state: 'ready',
        },
      }),
      projects: [project],
      repositories: {
        '/workspace': [makeSummary('/workspace/kettu'), makeSummary('/workspace/relay')],
      },
      statusMap: { [wtPath]: status },
      currentPrMap: {},
      selectedRepoMap: {},
      runningMap: {},
      failedMap: {},
    })

    expect(ctx.mode).toBe('single')
    if (ctx.mode !== 'single') return
    expect(ctx.repoRoot).toBe(wtPath)
    expect(ctx.shouldLoadSummaries).toBe(false)
  })

  it('无 Git 仓库的项目返回 mode: none', () => {
    const project: Project = {
      path: '/plain',
      name: 'plain',
      repositories: [{ path: '/plain', name: 'plain', source: 'root', git: false }],
    } as Project

    const ctx = resolveBoardGitContext({
      summary: makeSession({ projectPath: '/plain' }),
      projects: [project],
      repositories: {},
      statusMap: {},
      currentPrMap: {},
      selectedRepoMap: {},
      runningMap: {},
      failedMap: {},
    })

    expect(ctx.mode).toBe('none')
  })

  it('多仓库项目正确合并实时状态、过滤缺失目录、拆分有变更/无改动仓库并按优先级稳定排序', () => {
    const project: Project = {
      path: '/workspace',
      name: 'KettuAI',
      repositories: [
        { path: '/workspace/docs', name: 'docs', source: 'discovered', git: true },
        { path: '/workspace/relay', name: 'relay', source: 'discovered', git: true },
        { path: '/workspace/kettu', name: 'kettu', source: 'discovered', git: true },
        { path: '/workspace/cloud', name: 'cloud', source: 'discovered', git: true },
        { path: '/workspace/ios', name: 'ios', source: 'discovered', git: true },
        { path: '/workspace/gone', name: 'gone', source: 'added', git: false, missing: true },
      ],
    } as Project

    const summaries: RepositorySummary[] = [
      // docs: 完全干净
      makeSummary('/workspace/docs', { branch: 'main', changed: 0 }),
      // relay: 仅 ahead 待推送
      makeSummary('/workspace/relay', { branch: 'feat/relay', ahead: 2, behind: 0, changed: 0 }),
      // kettu: 摘要陈旧显示 0，但 live status 有 3 处未提交改动（当前会话所在仓库）
      makeSummary('/workspace/kettu', { branch: 'dev', changed: 0 }),
      // cloud: 有未提交改动且存在 merge 冲突（最高优先级）
      makeSummary('/workspace/cloud', { branch: 'fix/sync', changed: 1 }),
      // ios: 完全干净但有未发布分支
      makeSummary('/workspace/ios', { branch: 'feat/draft', upstream: null, changed: 0 }),
    ]

    const statusMap: Record<string, GitStatus> = {
      '/workspace/kettu': makeStatus('/workspace/kettu', {
        head: { branch: 'fix/4601', oid: '1112222', detached: false },
        upstream: { name: 'origin/fix/4601', ahead: 1, behind: 0 },
        changes: {
          staged: 1,
          unstaged: 2,
          untracked: 0,
          conflicted: 0,
          insertions: 20,
          deletions: 4,
        },
      }),
      '/workspace/cloud': makeStatus('/workspace/cloud', {
        head: { branch: 'fix/sync', oid: '3334444', detached: false },
        upstream: { name: 'origin/fix/sync', ahead: 0, behind: 2 },
        changes: {
          staged: 0,
          unstaged: 1,
          untracked: 0,
          conflicted: 1,
          insertions: 0,
          deletions: 0,
        },
        operation: { kind: 'rebase', step: [1, 2] },
      }),
    }

    const runningMap: Record<string, RunningOperation> = {
      '/workspace/relay': { kind: 'fetch', startedAt: 100 },
    }
    const failedMap: Record<string, FailedOperation> = {}

    const ctx = resolveBoardGitContext({
      summary: makeSession({ projectPath: '/workspace/kettu', projectOwner: '/workspace' }),
      projects: [project],
      repositories: { '/workspace': summaries },
      statusMap,
      currentPrMap: {},
      selectedRepoMap: { '/workspace': '/workspace/cloud' },
      runningMap,
      failedMap,
    })

    expect(ctx.mode).toBe('multi')
    if (ctx.mode !== 'multi') return
    expect(ctx.summaryKey).toBe('/workspace')
    expect(ctx.isTaskWorktree).toBe(false)
    expect(ctx.shouldLoadSummaries).toBe(true)
    // 缺失的 gone 已被过滤，共 5 个有效仓库
    expect(ctx.allRepos).toHaveLength(5)
    expect(ctx.dirtyRepoCount).toBe(2) // kettu (3) + cloud (2)
    expect(ctx.totalChanges).toBe(5)
    expect(ctx.totalConflicts).toBe(1)
    expect(ctx.totalAhead).toBe(3) // relay (2) + kettu (1)
    expect(ctx.totalBehind).toBe(2) // cloud (2)
    expect(ctx.hasOperation).toBe(true)
    expect(ctx.anyRunning).toBe(true)
    expect(ctx.hasLoadedStatus).toBe(true)

    // 有变更仓库排序：cloud（冲突+rebase 最高优）> kettu（未提交改动+当前会话）> relay（仅 ahead）
    expect(ctx.changedRepos.map((r) => r.name)).toEqual(['cloud', 'kettu', 'relay'])
    expect(ctx.changedRepos[0]!.isSelected).toBe(true)
    expect(ctx.changedRepos[1]!.branch).toBe('fix/4601')
    expect(ctx.changedRepos[1]!.changed).toBe(3)
    expect(ctx.changedRepos[1]!.isSessionRepo).toBe(true)

    // 无改动仓库默认归入折叠组：docs, ios
    expect(ctx.cleanRepos.map((r) => r.name)).toEqual(['docs', 'ios'])
    expect(ctx.cleanRepos[1]!.unpublished).toBe(true)
  })

  it('全部仓库均无改动时 changedRepos 为空且全部归入 cleanRepos 折叠组', () => {
    const project: Project = {
      path: '/workspace',
      name: 'KettuAI',
      repositories: [
        { path: '/workspace/a', name: 'a', source: 'discovered', git: true },
        { path: '/workspace/b', name: 'b', source: 'discovered', git: true },
      ],
    } as Project

    const ctx = resolveBoardGitContext({
      summary: makeSession({ projectPath: '/workspace/b', projectOwner: '/workspace' }),
      projects: [project],
      repositories: {
        '/workspace': [makeSummary('/workspace/a'), makeSummary('/workspace/b')],
      },
      statusMap: {},
      currentPrMap: {},
      selectedRepoMap: {},
      runningMap: {},
      failedMap: {},
    })

    expect(ctx.mode).toBe('multi')
    if (ctx.mode !== 'multi') return
    expect(ctx.changedRepos).toHaveLength(0)
    // 当前会话所在仓库 b 在无改动组中也优先排第一
    expect(ctx.cleanRepos.map((r) => r.name)).toEqual(['b', 'a'])
    expect(ctx.hasLoadedStatus).toBe(true)
  })

  it('多仓库任务工作树（task-folder worktree）正确进入多仓模式并支持选中与分组', () => {
    const project: Project = {
      path: '/workspace',
      name: 'KettuAI',
      repositories: [
        { path: '/workspace/kettu', name: 'kettu', source: 'discovered', git: true },
        { path: '/workspace/relay', name: 'relay', source: 'discovered', git: true },
      ],
    } as Project
    const wtRoot = '/tmp/wt/task-42'

    const ctx = resolveBoardGitContext({
      summary: makeSession({
        projectPath: '/workspace',
        projectOwner: '/workspace',
        worktree: {
          path: wtRoot,
          cwd: `${wtRoot}/kettu`,
          branch: 'kettu/task-42',
          base: 'dev',
          baseOid: '1111111',
          state: 'ready',
          repositories: [
            { repo: '/workspace/kettu', path: `${wtRoot}/kettu`, base: 'dev', baseOid: '1111111' },
            { repo: '/workspace/relay', path: `${wtRoot}/relay`, base: 'main', baseOid: '2222222' },
          ],
        },
      }),
      projects: [project],
      repositories: {
        [wtRoot]: [
          makeSummary(`${wtRoot}/kettu`, { name: 'kettu', branch: 'kettu/task-42', changed: 4 }),
          makeSummary(`${wtRoot}/relay`, { name: 'relay', branch: 'kettu/task-42', changed: 0 }),
        ],
      },
      statusMap: {},
      currentPrMap: {},
      selectedRepoMap: { [wtRoot]: `${wtRoot}/relay` },
      runningMap: {},
      failedMap: {},
    })

    expect(ctx.mode).toBe('multi')
    if (ctx.mode !== 'multi') return
    expect(ctx.isTaskWorktree).toBe(true)
    expect(ctx.summaryKey).toBe(wtRoot)
    expect(ctx.activeRepoRoot).toBe(`${wtRoot}/relay`)
    expect(ctx.changedRepos.map((r) => r.name)).toEqual(['kettu'])
    expect(ctx.cleanRepos.map((r) => r.name)).toEqual(['relay'])
    expect(ctx.cleanRepos[0]!.isSelected).toBe(true)
  })
})

describe('isBoardGitRepoChanged 与 partitionBoardGitRepos', () => {
  function makeItem(overrides: Partial<BoardGitRepoItem>): BoardGitRepoItem {
    const base: Omit<BoardGitRepoItem, 'hasChanges'> = {
      root: '/r/a',
      name: 'a',
      source: 'discovered',
      location: { kind: 'relative', text: 'a' },
      branch: 'main',
      unborn: false,
      detached: false,
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      changed: 0,
      conflicted: 0,
      insertions: 0,
      deletions: 0,
      unpublished: false,
      operation: null,
      running: null,
      failedOperation: null,
      failed: false,
      isSessionRepo: false,
      isSelected: false,
      ...overrides,
    }
    return { ...base, hasChanges: isBoardGitRepoChanged(base) }
  }

  it('刷新失败或远端落后均归入有变更分组，避免被折叠隐藏', () => {
    const behind = makeItem({ root: '/r/behind', name: 'behind', behind: 3 })
    const failedFetch = makeItem({
      root: '/r/failed',
      name: 'failed',
      failedOperation: { kind: 'fetch', log: 'network error', busy: false },
    })
    const clean = makeItem({ root: '/r/clean', name: 'clean' })

    const { changedRepos, cleanRepos } = partitionBoardGitRepos([clean, behind, failedFetch])
    expect(changedRepos.map((r) => r.name)).toEqual(['failed', 'behind'])
    expect(cleanRepos.map((r) => r.name)).toEqual(['clean'])
  })
})

describe('applyFetchedStatusesToSummaries 与 isNoRemoteFetchError', () => {
  it('用新鲜 GitStatus 覆盖旧摘要字段并保留未命中仓库', () => {
    const oldSummaries: RepositorySummary[] = [
      makeSummary('/workspace/a', {
        branch: 'main',
        ahead: 0,
        behind: 0,
        changed: 0,
        failed: true,
      }),
      makeSummary('/workspace/b', { branch: 'dev', ahead: 1, behind: 0, changed: 2 }),
    ]
    const fetched = new Map<string, GitStatus>([
      [
        '\0/workspace/a',
        makeStatus('/workspace/a', {
          head: { branch: 'feat/new', oid: '9999999', detached: false },
          upstream: { name: 'origin/feat/new', ahead: 0, behind: 4 },
          changes: {
            staged: 2,
            unstaged: 1,
            untracked: 0,
            conflicted: 0,
            insertions: 5,
            deletions: 1,
          },
        }),
      ],
    ])

    const merged = applyFetchedStatusesToSummaries(oldSummaries, fetched)
    expect(merged[0]).toEqual({
      root: '/workspace/a',
      name: 'a',
      source: 'discovered',
      branch: 'feat/new',
      upstream: 'origin/feat/new',
      ahead: 0,
      behind: 4,
      changed: 3,
      github: { owner: 'acme', repo: 'repo' },
    })
    expect(merged[0]!.failed).toBeUndefined()
    expect(merged[1]).toEqual(oldSummaries[1])
  })

  it('准确识别无远程仓库报错且不误伤真实网络/认证错误', () => {
    expect(isNoRemoteFetchError('fatal: No remote repository specified.')).toBe(true)
    expect(isNoRemoteFetchError('fatal: No configured push destination.')).toBe(true)
    expect(isNoRemoteFetchError('没有远程仓库')).toBe(true)
    expect(isNoRemoteFetchError('fatal: unable to access https://github.com/acme/repo.git/')).toBe(
      false,
    )
    expect(isNoRemoteFetchError('Permission denied (publickey).')).toBe(false)
  })
})
