import { describe, expect, it } from 'vitest'
import type { ProjectRepository } from '@shared/agent-host'
import {
  GIT_CHANGES_LIMIT,
  type ChangedFile,
  type GitStatus,
  type RepositorySummary,
} from '@shared/git'
import {
  buildGitStatusHints,
  evaluateTurnChangeGroupDirtyState,
  groupTurnChanges,
  matchLiveGitStatus,
  resolveFileOpenTarget,
  resolveTurnChangeGroupActions,
  resolveTurnUndoCardState,
  type TurnChangeRef,
} from './turn-change-actions'

function makeStatus(
  projectPath: string,
  repoRoot: string | null,
  branch: string | null = 'main',
): GitStatus {
  return {
    projectPath,
    repo: repoRoot ? { root: repoRoot, gitDir: `${repoRoot}/.git` } : null,
    head: { branch: repoRoot ? branch : null, oid: repoRoot ? 'abc1234' : null, detached: false },
    upstream: null,
    base: null,
    changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, insertions: 0, deletions: 0 },
    operation: null,
    commits: [],
    remote: null,
    defaultBranch: null,
    push: null,
    lastFetchedAt: null,
    updatedAt: 1,
    stale: false,
  }
}

function makeSummary(root: string, overrides: Partial<RepositorySummary> = {}): RepositorySummary {
  return {
    root,
    name: root.split(/[\\/]/).filter(Boolean).pop() ?? 'repo',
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

describe('buildGitStatusHints', () => {
  it('preserves both confirmed Git repositories and confirmed non-Git folders', () => {
    const hints = buildGitStatusHints({
      '/workspace/repo': makeStatus('/workspace/repo', '/workspace/repo', 'dev'),
      '/workspace/notes': makeStatus('/workspace/notes', null),
      '/workspace/unloaded': undefined,
    })

    expect(hints).toEqual({
      '/workspace/repo': { root: '/workspace/repo', branch: 'dev' },
      '/workspace/notes': { root: null, branch: null },
    })
  })

  it('applies worktree fallbacks only when live status is absent and never overrides confirmed non-Git', () => {
    const hints = buildGitStatusHints(
      {
        '/wt/repo-a': makeStatus('/wt/repo-a', '/wt/repo-a', 'feat/a'),
        '/wt/broken': makeStatus('/wt/broken', null),
      },
      {
        branch: 'feat/task',
        repositories: [{ path: '/wt/repo-a' }, { path: '/wt/repo-b' }, { path: '/wt/broken' }],
      },
    )

    expect(hints).toEqual({
      '/wt/repo-a': { root: '/wt/repo-a', branch: 'feat/a' },
      '/wt/repo-b': { root: '/wt/repo-b', branch: 'feat/task' },
      '/wt/broken': { root: null, branch: null },
    })
  })
})

describe('pure Git repository scenarios', () => {
  it('keeps Git Diff review and Commit actions for a single-root Git repository', () => {
    const projectPath = '/work/kettu'
    const changes: TurnChangeRef[] = [
      { path: '/work/kettu/src/app.ts' },
      { path: '/work/kettu/README.md' },
    ]
    const hints = buildGitStatusHints({
      [projectPath]: makeStatus(projectPath, projectPath, 'dev'),
    })

    const grouping = groupTurnChanges({
      changes,
      projectPath,
      repositories: [{ path: projectPath, name: 'kettu', source: 'root', git: true }],
      gitStatuses: hints,
    })

    expect(grouping.grouped).toBe(false)
    expect(grouping.repositoryCount).toBe(1)
    expect(grouping.groups).toHaveLength(1)
    expect(grouping.groups[0]!.git).toBe(true)
    expect(grouping.groups[0]!.gitRoot).toBe(projectPath)

    const actions = resolveTurnChangeGroupActions({
      group: grouping.groups[0]!,
      projectPath,
      projectGitRoot: hints[projectPath]?.root ?? null,
    })

    expect(actions).toEqual({
      git: true,
      primary: {
        kind: 'diff',
        path: 'src/app.ts',
        projectFile: 'src/app.ts',
      },
      commit: {
        only: ['src/app.ts', 'README.md'],
      },
    })
  })

  it('computes repo-relative Git paths when session opens a subdirectory of an enclosing Git repo', () => {
    const projectPath = '/work/monorepo/packages/web'
    const gitRoot = '/work/monorepo'
    const changes: TurnChangeRef[] = [{ path: '/work/monorepo/packages/web/src/index.ts' }]
    const hints = buildGitStatusHints({
      [projectPath]: makeStatus(projectPath, gitRoot, 'main'),
    })

    const grouping = groupTurnChanges({
      changes,
      projectPath,
      repositories: [{ path: projectPath, name: 'web', source: 'root', git: true }],
      gitStatuses: hints,
    })

    expect(grouping.grouped).toBe(false)
    const group = grouping.groups[0]!
    expect(group.git).toBe(true)
    expect(group.repoRoot).toBe(projectPath)
    expect(group.gitRoot).toBe(gitRoot)
    expect(group.items[0]!.displayPath).toBe('src/index.ts')
    expect(group.items[0]!.repoRelativePath).toBe('packages/web/src/index.ts')

    const actions = resolveTurnChangeGroupActions({
      group,
      projectPath,
      projectGitRoot: gitRoot,
    })

    expect(actions).toEqual({
      git: true,
      primary: {
        kind: 'diff',
        path: 'packages/web/src/index.ts',
        projectFile: 'src/index.ts',
      },
      commit: {
        only: ['packages/web/src/index.ts'],
      },
    })
  })

  it('allows Diff review with null projectFile and Commit for deleted files in a Git repo', () => {
    const projectPath = '/work/repo'
    const changes: TurnChangeRef[] = [{ path: '/work/repo/old.ts', deleted: true }]
    const grouping = groupTurnChanges({
      changes,
      projectPath,
      gitStatuses: buildGitStatusHints({ [projectPath]: makeStatus(projectPath, projectPath) }),
    })

    const actions = resolveTurnChangeGroupActions({
      group: grouping.groups[0]!,
      projectPath,
      projectGitRoot: projectPath,
    })

    expect(actions).toEqual({
      git: true,
      primary: {
        kind: 'diff',
        path: 'old.ts',
        projectFile: null,
      },
      commit: {
        only: ['old.ts'],
      },
    })
  })

  it('hides Commit while keeping Diff review when canCommitRepo returns false', () => {
    const projectPath = '/work/repo'
    const changes: TurnChangeRef[] = [{ path: '/work/repo/a.ts' }]
    const grouping = groupTurnChanges({
      changes,
      projectPath,
      gitStatuses: buildGitStatusHints({ [projectPath]: makeStatus(projectPath, projectPath) }),
    })

    const actions = resolveTurnChangeGroupActions({
      group: grouping.groups[0]!,
      projectPath,
      projectGitRoot: projectPath,
      canCommitRepo: () => false,
    })

    expect(actions.git).toBe(true)
    expect(actions.primary).toEqual({ kind: 'diff', path: 'a.ts', projectFile: 'a.ts' })
    expect(actions.commit).toBeNull()
  })
})

describe('pure non-Git directory scenarios (#4944)', () => {
  it('hides Commit and routes primary action to Files preview in a non-Git folder', () => {
    const projectPath = '/work/notes'
    const changes: TurnChangeRef[] = [{ path: '/work/notes/AGENTS.md' }]
    const grouping = groupTurnChanges({
      changes,
      projectPath,
      repositories: [{ path: projectPath, name: 'notes', source: 'root', git: false }],
    })

    expect(grouping.grouped).toBe(false)
    expect(grouping.repositoryCount).toBe(0)
    expect(grouping.groups[0]!.git).toBe(false)
    expect(grouping.groups[0]!.gitRoot).toBeNull()

    const actions = resolveTurnChangeGroupActions({
      group: grouping.groups[0]!,
      projectPath,
      projectGitRoot: null,
    })

    expect(actions).toEqual({
      git: false,
      primary: { kind: 'open-file', path: 'AGENTS.md' },
      commit: null,
    })
  })

  it('overrides stale repositories[].git=true when live git.status confirms repo=null', () => {
    // Reproduces the exact #4944 failure where repository scan marked git=true (e.g. ancestor
    // or invalid .git under Windows/WSL2) while host git.status confirmed not a repository.
    const projectPath = '/home/echo/non-git-dir'
    const changes: TurnChangeRef[] = [{ path: '/home/echo/non-git-dir/AGENTS.md' }]
    const hints = buildGitStatusHints({
      [projectPath]: makeStatus(projectPath, null),
    })

    const grouping = groupTurnChanges({
      changes,
      projectPath,
      repositories: [{ path: projectPath, name: 'non-git-dir', source: 'root', git: true }],
      gitStatuses: hints,
    })

    expect(grouping.grouped).toBe(false)
    expect(grouping.repositoryCount).toBe(0)
    expect(grouping.groups[0]!.git).toBe(false)
    expect(grouping.groups[0]!.gitRoot).toBeNull()
    expect(grouping.groups[0]!.branch).toBeNull()

    const actions = resolveTurnChangeGroupActions({
      group: grouping.groups[0]!,
      projectPath,
      projectGitRoot: hints[projectPath]?.root ?? null,
    })

    expect(actions).toEqual({
      git: false,
      primary: { kind: 'open-file', path: 'AGENTS.md' },
      commit: null,
    })
  })

  it('prevents a confirmed non-Git projectPath from inheriting an ancestor Git repository', () => {
    const projectPath = '/workspace/notes'
    const changes: TurnChangeRef[] = [{ path: '/workspace/notes/AGENTS.md' }]
    const hints = buildGitStatusHints({
      [projectPath]: makeStatus(projectPath, null),
    })

    const grouping = groupTurnChanges({
      changes,
      projectPath,
      repositories: [{ path: '/workspace', name: 'workspace', source: 'root', git: true }],
      gitStatuses: hints,
    })

    expect(grouping.grouped).toBe(false)
    expect(grouping.groups[0]!.git).toBe(false)
    expect(grouping.groups[0]!.repoRoot).toBe(projectPath)

    const actions = resolveTurnChangeGroupActions({
      group: grouping.groups[0]!,
      projectPath,
      projectGitRoot: null,
    })

    expect(actions).toEqual({
      git: false,
      primary: { kind: 'open-file', path: 'AGENTS.md' },
      commit: null,
    })
  })

  it('opens in-project file even before repositories or git status load (Other fallback)', () => {
    const projectPath = '/work/plain'
    const changes: TurnChangeRef[] = [{ path: 'AGENTS.md' }]
    const grouping = groupTurnChanges({ changes, projectPath })

    expect(grouping.grouped).toBe(false)
    expect(grouping.groups[0]!.key).toBe('other')
    expect(grouping.groups[0]!.git).toBe(false)

    const actions = resolveTurnChangeGroupActions({
      group: grouping.groups[0]!,
      projectPath,
    })

    expect(actions).toEqual({
      git: false,
      primary: { kind: 'open-file', path: 'AGENTS.md' },
      commit: null,
    })
  })

  it('skips deleted files when picking the Files preview target and hides button if all deleted', () => {
    const projectPath = '/work/notes'
    const partialGrouping = groupTurnChanges({
      changes: [
        { path: '/work/notes/removed.md', deleted: true },
        { path: '/work/notes/AGENTS.md', deleted: false },
      ],
      projectPath,
      repositories: [{ path: projectPath, name: 'notes', source: 'root', git: false }],
    })

    expect(
      resolveTurnChangeGroupActions({
        group: partialGrouping.groups[0]!,
        projectPath,
      }),
    ).toEqual({
      git: false,
      primary: { kind: 'open-file', path: 'AGENTS.md' },
      commit: null,
    })

    const allDeletedGrouping = groupTurnChanges({
      changes: [{ path: '/work/notes/removed.md', deleted: true }],
      projectPath,
      repositories: [{ path: projectPath, name: 'notes', source: 'root', git: false }],
    })

    expect(
      resolveTurnChangeGroupActions({
        group: allDeletedGrouping.groups[0]!,
        projectPath,
      }),
    ).toEqual({
      git: false,
      primary: null,
      commit: null,
    })
  })

  it('returns null primary and commit actions when changed files live outside the workspace', () => {
    const projectPath = '/work/notes'
    const grouping = groupTurnChanges({
      changes: [{ path: '/tmp/outside.txt' }, { path: '../escape.md' }, { path: '~/secret.md' }],
      projectPath,
    })

    expect(
      resolveTurnChangeGroupActions({
        group: grouping.groups[0]!,
        projectPath,
      }),
    ).toEqual({
      git: false,
      primary: null,
      commit: null,
    })
  })
})

describe('mixed multi-directory and multi-repository workspace scenarios', () => {
  it('evaluates Git sub-repo and non-Git parent folder actions independently in grouped view', () => {
    const projectPath = '/workspace'
    const repositories: ProjectRepository[] = [
      { path: '/workspace', name: 'workspace', source: 'root', git: false },
      { path: '/workspace/app', name: 'app', source: 'discovered', git: true },
    ]
    const hints = buildGitStatusHints({
      '/workspace': makeStatus('/workspace', null),
      '/workspace/app': makeStatus('/workspace/app', '/workspace/app', 'feat/x'),
    })

    const grouping = groupTurnChanges({
      changes: [{ path: '/workspace/app/src/index.ts' }, { path: '/workspace/AGENTS.md' }],
      projectPath,
      repositories,
      gitStatuses: hints,
    })

    expect(grouping.grouped).toBe(true)
    expect(grouping.repositoryCount).toBe(1)
    expect(grouping.groups).toHaveLength(2)

    const appGroup = grouping.groups.find((g) => g.repoRoot === '/workspace/app')!
    const rootGroup = grouping.groups.find((g) => g.repoRoot === '/workspace')!

    expect(
      resolveTurnChangeGroupActions({
        group: appGroup,
        projectPath,
        projectGitRoot: null,
        grouped: true,
      }),
    ).toEqual({
      git: true,
      primary: {
        kind: 'diff',
        path: 'src/index.ts',
        projectFile: 'app/src/index.ts',
        repoPath: '/workspace/app',
      },
      commit: {
        only: ['src/index.ts'],
        repoRoot: '/workspace/app',
      },
    })

    expect(
      resolveTurnChangeGroupActions({
        group: rootGroup,
        projectPath,
        projectGitRoot: null,
        grouped: true,
      }),
    ).toEqual({
      git: false,
      primary: {
        kind: 'open-file',
        path: 'AGENTS.md',
      },
      commit: null,
    })
  })

  it('handles single-group changes in a Git sub-repo under a non-Git workspace with repoPath/repoRoot', () => {
    const projectPath = '/workspace'
    const grouping = groupTurnChanges({
      changes: [{ path: '/workspace/app/src/index.ts' }],
      projectPath,
      repositories: [
        { path: '/workspace', name: 'workspace', source: 'root', git: false },
        { path: '/workspace/app', name: 'app', source: 'discovered', git: true },
      ],
      repositorySummaries: [makeSummary('/workspace/app', { branch: 'main' })],
    })

    expect(grouping.grouped).toBe(false)
    expect(grouping.repositoryCount).toBe(1)

    expect(
      resolveTurnChangeGroupActions({
        group: grouping.groups[0]!,
        projectPath,
        projectGitRoot: null,
        grouped: false,
      }),
    ).toEqual({
      git: true,
      primary: {
        kind: 'diff',
        path: 'src/index.ts',
        projectFile: 'app/src/index.ts',
        repoPath: '/workspace/app',
      },
      commit: {
        only: ['src/index.ts'],
        repoRoot: '/workspace/app',
      },
    })
  })

  it('handles added non-Git folder beside a Git primary project without leaking primary projectGitRoot', () => {
    const projectPath = '/workspace/repo-a'
    const addedFolder = '/external/notes'
    const repositories: ProjectRepository[] = [
      { path: projectPath, name: 'repo-a', source: 'root', git: true },
      { path: addedFolder, name: 'notes', source: 'added', git: false },
    ]
    const hints = buildGitStatusHints({
      [projectPath]: makeStatus(projectPath, projectPath, 'dev'),
    })

    // Single-group: turn touched ONLY the added non-Git folder.
    const singleNonGit = groupTurnChanges({
      changes: [{ path: '/external/notes/AGENTS.md' }],
      projectPath,
      sessionFolders: [projectPath, addedFolder],
      repositories,
      gitStatuses: hints,
    })

    expect(singleNonGit.grouped).toBe(false)
    expect(singleNonGit.groups[0]!.git).toBe(false)
    expect(
      resolveTurnChangeGroupActions({
        group: singleNonGit.groups[0]!,
        projectPath,
        projectGitRoot: projectPath,
        grouped: false,
      }),
    ).toEqual({
      git: false,
      primary: {
        kind: 'open-file',
        path: 'AGENTS.md',
        root: addedFolder,
      },
      commit: null,
    })

    // Multi-group: turn touched BOTH the Git primary repo and the added non-Git folder.
    const mixed = groupTurnChanges({
      changes: [{ path: '/workspace/repo-a/src/a.ts' }, { path: '/external/notes/AGENTS.md' }],
      projectPath,
      sessionFolders: [projectPath, addedFolder],
      repositories,
      gitStatuses: hints,
    })

    expect(mixed.grouped).toBe(true)
    expect(mixed.repositoryCount).toBe(1)

    const repoAGroup = mixed.groups.find((g) => g.repoRoot === projectPath)!
    const notesGroup = mixed.groups.find((g) => g.repoRoot === addedFolder)!

    expect(
      resolveTurnChangeGroupActions({
        group: repoAGroup,
        projectPath,
        projectGitRoot: projectPath,
        grouped: true,
      }),
    ).toEqual({
      git: true,
      primary: { kind: 'diff', path: 'src/a.ts', projectFile: 'src/a.ts' },
      commit: { only: ['src/a.ts'], repoRoot: projectPath },
    })

    expect(
      resolveTurnChangeGroupActions({
        group: notesGroup,
        projectPath,
        projectGitRoot: projectPath,
        grouped: true,
      }),
    ).toEqual({
      git: false,
      primary: { kind: 'open-file', path: 'AGENTS.md', root: addedFolder },
      commit: null,
    })
  })

  it('targets added Git repository cleanly when turn edits only that repository', () => {
    const projectPath = '/workspace/repo-a'
    const addedRepo = '/external/repo-b'
    const repositories: ProjectRepository[] = [
      { path: projectPath, name: 'repo-a', source: 'root', git: true },
      { path: addedRepo, name: 'repo-b', source: 'added', git: true },
    ]
    const hints = buildGitStatusHints({
      [projectPath]: makeStatus(projectPath, projectPath, 'dev'),
    })

    const grouping = groupTurnChanges({
      changes: [{ path: '/external/repo-b/lib.ts' }],
      projectPath,
      repositories,
      repositorySummaries: [makeSummary(addedRepo, { source: 'added', branch: 'main' })],
      gitStatuses: hints,
    })

    expect(grouping.grouped).toBe(false)
    expect(
      resolveTurnChangeGroupActions({
        group: grouping.groups[0]!,
        projectPath,
        projectGitRoot: projectPath,
        grouped: false,
      }),
    ).toEqual({
      git: true,
      primary: {
        kind: 'diff',
        path: 'lib.ts',
        projectFile: null,
        repoPath: addedRepo,
      },
      commit: {
        only: ['lib.ts'],
        repoRoot: addedRepo,
      },
    })
  })

  it('downgrades stale repositories[].git=true when repositorySummary failed without live status', () => {
    const projectPath = '/workspace'
    const repositories: ProjectRepository[] = [
      { path: '/workspace', name: 'workspace', source: 'root', git: false },
      { path: '/workspace/broken', name: 'broken', source: 'discovered', git: true },
      { path: '/workspace/healthy', name: 'healthy', source: 'discovered', git: true },
    ]
    const summaries: RepositorySummary[] = [
      makeSummary('/workspace/broken', { failed: true, branch: null }),
      makeSummary('/workspace/healthy', { branch: 'main' }),
    ]

    const grouping = groupTurnChanges({
      changes: [{ path: '/workspace/broken/AGENTS.md' }, { path: '/workspace/healthy/app.ts' }],
      projectPath,
      repositories,
      repositorySummaries: summaries,
    })

    expect(grouping.grouped).toBe(true)
    expect(grouping.repositoryCount).toBe(1)

    const brokenGroup = grouping.groups.find((g) => g.repoRoot === '/workspace/broken')!
    const healthyGroup = grouping.groups.find((g) => g.repoRoot === '/workspace/healthy')!

    expect(
      resolveTurnChangeGroupActions({ group: brokenGroup, projectPath, grouped: true }),
    ).toEqual({
      git: false,
      primary: { kind: 'open-file', path: 'broken/AGENTS.md' },
      commit: null,
    })
    expect(
      resolveTurnChangeGroupActions({ group: healthyGroup, projectPath, grouped: true }),
    ).toEqual({
      git: true,
      primary: {
        kind: 'diff',
        path: 'app.ts',
        projectFile: 'healthy/app.ts',
        repoPath: '/workspace/healthy',
      },
      commit: {
        only: ['app.ts'],
        repoRoot: '/workspace/healthy',
      },
    })
  })

  it('keeps repositoryCount at 0 for multi-folder workspaces with zero Git repositories', () => {
    const projectPath = '/workspace/docs'
    const extraFolder = '/workspace/notes'
    const grouping = groupTurnChanges({
      changes: [{ path: '/workspace/docs/a.md' }, { path: '/workspace/notes/b.md' }],
      projectPath,
      sessionFolders: [projectPath, extraFolder],
      repositories: [
        { path: projectPath, name: 'docs', source: 'root', git: false },
        { path: extraFolder, name: 'notes', source: 'added', git: false },
      ],
    })

    expect(grouping.grouped).toBe(true)
    expect(grouping.repositoryCount).toBe(0)
    expect(grouping.groups.every((g) => !g.git)).toBe(true)
  })

  it('supports task-folder worktrees with both Git worktree repos and non-Git task root files', () => {
    const taskRoot = '/wt/task-1'
    const repoA = '/wt/task-1/repo-a'
    const hints = buildGitStatusHints(
      { [taskRoot]: makeStatus(taskRoot, null) },
      { branch: 'task/1', repositories: [{ path: repoA }] },
    )
    const grouping = groupTurnChanges({
      changes: [{ path: '/wt/task-1/repo-a/index.ts' }, { path: '/wt/task-1/PLAN.md' }],
      projectPath: taskRoot,
      sessionFolders: [taskRoot, repoA],
      repositories: [{ path: repoA, name: 'repo-a', source: 'discovered', git: true }],
      gitStatuses: hints,
    })

    expect(grouping.grouped).toBe(true)
    expect(grouping.repositoryCount).toBe(1)

    const repoGroup = grouping.groups.find((g) => g.repoRoot === repoA)!
    const taskGroup = grouping.groups.find((g) => g.repoRoot === taskRoot)!

    expect(
      resolveTurnChangeGroupActions({ group: repoGroup, projectPath: taskRoot, grouped: true }),
    ).toEqual({
      git: true,
      primary: {
        kind: 'diff',
        path: 'index.ts',
        projectFile: 'repo-a/index.ts',
        repoPath: repoA,
      },
      commit: { only: ['index.ts'], repoRoot: repoA },
    })
    expect(
      resolveTurnChangeGroupActions({ group: taskGroup, projectPath: taskRoot, grouped: true }),
    ).toEqual({
      git: false,
      primary: { kind: 'open-file', path: 'PLAN.md' },
      commit: null,
    })
  })
})

describe('cross-platform and remote host path handling', () => {
  it('handles Windows drive paths case-insensitively and with mixed separators', () => {
    const projectPath = 'C:\\Users\\Echo\\Docs'
    const grouping = groupTurnChanges({
      changes: [{ path: 'c:/users/echo/docs/sub\\AGENTS.md' }],
      projectPath,
      repositories: [{ path: projectPath, name: 'Docs', source: 'root', git: true }],
      gitStatuses: buildGitStatusHints({
        [projectPath]: makeStatus(projectPath, null),
      }),
    })

    expect(grouping.groups[0]!.git).toBe(false)
    expect(resolveTurnChangeGroupActions({ group: grouping.groups[0]!, projectPath })).toEqual({
      git: false,
      primary: { kind: 'open-file', path: 'sub/AGENTS.md' },
      commit: null,
    })
  })

  it('handles Windows WSL2 UNC non-Git paths cleanly', () => {
    const projectPath = '\\\\wsl.localhost\\Ubuntu\\home\\echo\\notes'
    const grouping = groupTurnChanges({
      changes: [{ path: '\\\\wsl.localhost\\Ubuntu\\home\\echo\\notes\\AGENTS.md' }],
      projectPath,
      repositories: [{ path: projectPath, name: 'notes', source: 'root', git: true }],
      gitStatuses: buildGitStatusHints({
        [projectPath]: makeStatus(projectPath, null),
      }),
    })

    expect(grouping.groups[0]!.git).toBe(false)
    expect(resolveTurnChangeGroupActions({ group: grouping.groups[0]!, projectPath })).toEqual({
      git: false,
      primary: { kind: 'open-file', path: 'AGENTS.md' },
      commit: null,
    })
  })

  it('handles remote kettu-host paths and rejects cross-host open targets', () => {
    const hostA = '0123456789abcdef0123456789abcdef'
    const hostB = 'fedcba9876543210fedcba9876543210'
    const projectPath = `kettu-host:${hostA}:/home/dev/workspace`
    const addedFolder = `kettu-host:${hostA}:/home/dev/notes`

    expect(resolveFileOpenTarget('/home/dev/workspace/AGENTS.md', projectPath)).toEqual({
      kind: 'open-file',
      path: 'AGENTS.md',
    })
    expect(resolveFileOpenTarget('/home/dev/notes/AGENTS.md', projectPath, addedFolder)).toEqual({
      kind: 'open-file',
      path: 'AGENTS.md',
      root: addedFolder,
    })
    expect(
      resolveFileOpenTarget(`kettu-host:${hostB}:/home/dev/workspace/AGENTS.md`, projectPath),
    ).toBeNull()

    const grouping = groupTurnChanges({
      changes: [{ path: '/home/dev/workspace/AGENTS.md' }],
      projectPath,
      repositories: [{ path: projectPath, name: 'workspace', source: 'root', git: true }],
      gitStatuses: buildGitStatusHints({
        [projectPath]: makeStatus(projectPath, null),
      }),
    })

    expect(grouping.groups[0]!.git).toBe(false)
    expect(resolveTurnChangeGroupActions({ group: grouping.groups[0]!, projectPath })).toEqual({
      git: false,
      primary: { kind: 'open-file', path: 'AGENTS.md' },
      commit: null,
    })
  })

  it('groups legacy /C:/... Windows URL paths inside the matching Windows project', () => {
    const projectPath = 'C:\\Users\\Administrator\\repo'
    const grouping = groupTurnChanges({
      changes: [{ path: '/C:/Users/Administrator/repo/src/index.ts' }],
      projectPath,
      repositories: [{ path: projectPath, name: 'repo', source: 'root', git: true }],
      gitStatuses: buildGitStatusHints({
        [projectPath]: makeStatus(projectPath, projectPath, 'dev'),
      }),
    })

    expect(grouping.grouped).toBe(false)
    expect(grouping.groups[0]!.repoRoot).toBe(projectPath)
    expect(grouping.groups[0]!.items[0]!.displayPath).toBe('src/index.ts')
    expect(resolveFileOpenTarget('/C:/Users/Administrator/repo/src/index.ts', projectPath)).toEqual(
      {
        kind: 'open-file',
        path: 'src/index.ts',
      },
    )
  })
})

describe('live Git working-tree filtering for turn change actions (#11353)', () => {
  const dirtyFile = (
    path: string,
    status: ChangedFile['status'] = 'modified',
    oldPath: string | null = null,
  ): ChangedFile => ({
    path,
    oldPath,
    status,
    insertions: 1,
    deletions: 0,
  })

  function makeDirtyStatus(
    projectPath: string,
    repoRoot: string,
    counts: Partial<GitStatus['changes']>,
    stale = false,
  ): GitStatus {
    const base = makeStatus(projectPath, repoRoot, 'feat/demo')
    return {
      ...base,
      changes: { ...base.changes, ...counts },
      stale,
    }
  }

  it('hides commit and undo while keeping read-only diff review when all turn files are committed', () => {
    const projectPath = '/work/repo'
    const cleanStatus = makeDirtyStatus(projectPath, projectPath, {
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
    })
    const grouping = groupTurnChanges({
      changes: [{ path: '/work/repo/a.ts' }, { path: '/work/repo/b.ts' }],
      projectPath,
      gitStatuses: buildGitStatusHints({ [projectPath]: cleanStatus }),
    })
    const group = grouping.groups[0]!
    const liveState = { status: cleanStatus, changes: null }
    const dirtyState = evaluateTurnChangeGroupDirtyState(group, liveState)

    expect(dirtyState).toEqual({
      kind: 'known',
      dirtyPaths: [],
      totalCount: 2,
      allDirty: false,
      partial: false,
      clean: true,
    })
    expect(
      resolveTurnChangeGroupActions({
        group,
        projectPath,
        projectGitRoot: projectPath,
        gitLiveState: liveState,
      }),
    ).toEqual({
      git: true,
      primary: { kind: 'recorded-diff', groupKey: group.key },
      commit: null,
    })
    expect(resolveTurnUndoCardState(grouping.groups, { [group.key]: dirtyState })).toEqual({
      visibility: 'hidden',
    })
  })

  it('preselects only remaining dirty files and disables whole-turn undo after a partial commit', () => {
    const projectPath = '/work/repo'
    const status = makeDirtyStatus(projectPath, projectPath, { unstaged: 2 })
    const grouping = groupTurnChanges({
      changes: [{ path: '/work/repo/a.ts' }, { path: '/work/repo/b.ts' }],
      projectPath,
      gitStatuses: buildGitStatusHints({ [projectPath]: status }),
    })
    const group = grouping.groups[0]!
    // File a.ts was committed; b.ts and an unrelated c.ts remain dirty.
    const liveState = {
      status,
      changes: [dirtyFile('b.ts'), dirtyFile('c.ts', 'untracked')],
    }
    const dirtyState = evaluateTurnChangeGroupDirtyState(group, liveState)

    expect(dirtyState).toEqual({
      kind: 'known',
      dirtyPaths: ['b.ts'],
      totalCount: 2,
      allDirty: false,
      partial: true,
      clean: false,
    })
    expect(
      resolveTurnChangeGroupActions({
        group,
        projectPath,
        projectGitRoot: projectPath,
        gitLiveState: liveState,
      }),
    ).toEqual({
      git: true,
      primary: { kind: 'diff', path: 'b.ts', projectFile: 'b.ts' },
      commit: { only: ['b.ts'] },
    })
    expect(resolveTurnUndoCardState(grouping.groups, { [group.key]: dirtyState })).toEqual({
      visibility: 'disabled',
      reason: 'partiallyCommitted',
    })
  })

  it('hides commit and undo when only unrelated files are dirty in the repository', () => {
    const projectPath = '/work/repo'
    const status = makeDirtyStatus(projectPath, projectPath, { untracked: 1 })
    const grouping = groupTurnChanges({
      changes: [{ path: '/work/repo/a.ts' }, { path: '/work/repo/b.ts' }],
      projectPath,
      gitStatuses: buildGitStatusHints({ [projectPath]: status }),
    })
    const group = grouping.groups[0]!
    const liveState = { status, changes: [dirtyFile('unrelated.ts', 'untracked')] }
    const dirtyState = evaluateTurnChangeGroupDirtyState(group, liveState)

    expect(dirtyState.kind === 'known' && dirtyState.clean).toBe(true)
    expect(
      resolveTurnChangeGroupActions({
        group,
        projectPath,
        projectGitRoot: projectPath,
        gitLiveState: liveState,
      }),
    ).toEqual({
      git: true,
      primary: { kind: 'recorded-diff', groupKey: group.key },
      commit: null,
    })
    expect(resolveTurnUndoCardState(grouping.groups, { [group.key]: dirtyState })).toEqual({
      visibility: 'hidden',
    })
  })

  it('falls back safely to unknown when git.changes is truncated, errored, or status is stale', () => {
    const projectPath = '/work/repo'
    const status = makeDirtyStatus(projectPath, projectPath, { unstaged: GIT_CHANGES_LIMIT + 5 })
    const grouping = groupTurnChanges({
      changes: [{ path: '/work/repo/a.ts' }],
      projectPath,
      gitStatuses: buildGitStatusHints({ [projectPath]: status }),
    })
    const group = grouping.groups[0]!

    const truncatedChanges = Array.from({ length: GIT_CHANGES_LIMIT }, (_, i) =>
      dirtyFile(`other-${i}.ts`),
    )
    expect(evaluateTurnChangeGroupDirtyState(group, { status, changes: truncatedChanges })).toEqual(
      { kind: 'unknown' },
    )
    expect(
      evaluateTurnChangeGroupDirtyState(group, { status, changes: null, changesError: true }),
    ).toEqual({ kind: 'unknown' })
    expect(
      evaluateTurnChangeGroupDirtyState(group, {
        status: makeDirtyStatus(projectPath, projectPath, { unstaged: 0 }, true),
        changes: null,
      }),
    ).toEqual({ kind: 'unknown' })
  })

  it('handles multi-repo partial commit and preserves non-Git directory behavior', () => {
    const projectPath = '/workspace'
    const cleanA = makeDirtyStatus('/workspace/repo-a', '/workspace/repo-a', { unstaged: 0 })
    const dirtyB = makeDirtyStatus('/workspace/repo-b', '/workspace/repo-b', { staged: 1 })
    const grouping = groupTurnChanges({
      changes: [
        { path: '/workspace/repo-a/a.ts' },
        { path: '/workspace/repo-b/b.ts' },
        { path: '/workspace/notes.md' },
      ],
      projectPath,
      repositories: [
        { path: '/workspace', name: 'workspace', source: 'root', git: false },
        { path: '/workspace/repo-a', name: 'repo-a', source: 'discovered', git: true },
        { path: '/workspace/repo-b', name: 'repo-b', source: 'discovered', git: true },
      ],
      gitStatuses: buildGitStatusHints({
        '/workspace': makeStatus('/workspace', null),
        '/workspace/repo-a': cleanA,
        '/workspace/repo-b': dirtyB,
      }),
    })
    const groupA = grouping.groups.find((g) => g.repoRoot === '/workspace/repo-a')!
    const groupB = grouping.groups.find((g) => g.repoRoot === '/workspace/repo-b')!
    const groupRoot = grouping.groups.find((g) => g.repoRoot === '/workspace')!

    const liveA = { status: cleanA, changes: null }
    const liveB = { status: dirtyB, changes: [dirtyFile('b.ts', 'added')] }
    const stateA = evaluateTurnChangeGroupDirtyState(groupA, liveA)
    const stateB = evaluateTurnChangeGroupDirtyState(groupB, liveB)

    expect(
      resolveTurnChangeGroupActions({
        group: groupA,
        projectPath,
        grouped: true,
        gitLiveState: liveA,
      }),
    ).toEqual({
      git: true,
      primary: { kind: 'recorded-diff', groupKey: groupA.key },
      commit: null,
    })
    expect(
      resolveTurnChangeGroupActions({
        group: groupB,
        projectPath,
        grouped: true,
        gitLiveState: liveB,
      }),
    ).toEqual({
      git: true,
      primary: {
        kind: 'diff',
        path: 'b.ts',
        projectFile: 'repo-b/b.ts',
        repoPath: '/workspace/repo-b',
      },
      commit: { only: ['b.ts'], repoRoot: '/workspace/repo-b' },
    })
    expect(resolveTurnChangeGroupActions({ group: groupRoot, projectPath, grouped: true })).toEqual(
      {
        git: false,
        primary: { kind: 'open-file', path: 'notes.md' },
        commit: null,
      },
    )
    expect(
      resolveTurnUndoCardState(grouping.groups, { [groupA.key]: stateA, [groupB.key]: stateB }),
    ).toEqual({
      visibility: 'disabled',
      reason: 'partiallyCommitted',
    })
  })

  it('matches remote kettu-host statuses without leaking local statuses on the same path', () => {
    const hostA = '0123456789abcdef0123456789abcdef'
    const remoteProject = `kettu-host:${hostA}:/home/dev/repo`
    const remoteSub = `kettu-host:${hostA}:/home/dev/repo/packages/web`
    const localSamePath = '/home/dev/repo'

    const remoteClean = makeDirtyStatus(remoteSub, '/home/dev/repo', { unstaged: 0 })
    const localDirty = makeDirtyStatus(localSamePath, localSamePath, { unstaged: 3 })

    const grouping = groupTurnChanges({
      changes: [{ path: '/home/dev/repo/packages/web/index.ts' }],
      projectPath: remoteSub,
      gitStatuses: buildGitStatusHints({ [remoteSub]: remoteClean }),
    })
    const group = grouping.groups[0]!

    // Strictly ignores local status even when its filesystem path matches the remote repo root.
    expect(matchLiveGitStatus(group, { [localSamePath]: localDirty }, remoteSub)).toBeNull()
    expect(
      matchLiveGitStatus(
        group,
        { [localSamePath]: localDirty, [remoteSub]: remoteClean },
        remoteSub,
      ),
    ).toBe(remoteClean)

    const actions = resolveTurnChangeGroupActions({
      group,
      projectPath: remoteSub,
      projectGitRoot: remoteProject,
      gitLiveState: { status: remoteClean, changes: null },
    })
    expect(actions.commit).toBeNull()
    expect(actions.primary).toEqual({ kind: 'recorded-diff', groupKey: group.key })
  })
})
