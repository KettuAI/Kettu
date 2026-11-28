import { describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import type { GitStatus, RepositorySummary } from '@shared/git'
import { onHost } from '@renderer/lib/host-paths'
import {
  collectProjectGitHubRepos,
  filterAndGroupRepositories,
  isMultiRepoProject,
  isSingleRootRepoProject,
  mergeRepositoryItems,
  needsRepositorySummaries,
  resolveActiveRepository,
  selectHoverCardRepositories,
  sessionDirectoryTag,
  summarizeProjectRepositories,
} from './project-repos'

const HOST_A = 'a'.repeat(32)

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    path: '/ws/kettu-ai',
    name: 'KettuAI',
    missing: false,
    lastOpenedAt: 1_000,
    ...overrides,
  }
}

function makeSummary(overrides: Partial<RepositorySummary> & { root: string }): RepositorySummary {
  return {
    name: overrides.root.split('/').at(-1) ?? 'repo',
    source: 'discovered',
    branch: 'main',
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    changed: 0,
    github: null,
    ...overrides,
  }
}

function makeStatus(projectPath: string, overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    projectPath,
    repo: { root: projectPath, gitDir: `${projectPath}/.git` },
    head: { branch: 'main', oid: 'abcdef1', detached: false },
    upstream: { name: 'origin/main', ahead: 0, behind: 0 },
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
    defaultBranch: 'main',
    push: null,
    lastFetchedAt: null,
    updatedAt: 1_000,
    stale: false,
    ...overrides,
  }
}

describe('resolveActiveRepository (#3135)', () => {
  it('keeps single-root and legacy host projects unchanged', () => {
    const legacy = makeProject({ path: '/ws/solo', repositories: undefined })
    expect(isSingleRootRepoProject(legacy)).toBe(true)
    expect(needsRepositorySummaries(legacy)).toBe(false)
    expect(resolveActiveRepository({ project: legacy })).toBe('/ws/solo')
    expect(resolveActiveRepository({ project: legacy, sessionFolder: '/wt/solo-1' })).toBe(
      '/wt/solo-1',
    )

    const singleRoot = makeProject({
      path: '/ws/solo',
      repositories: [{ path: '/ws/solo', name: 'solo', source: 'root', git: true }],
    })
    expect(isSingleRootRepoProject(singleRoot)).toBe(true)
    expect(needsRepositorySummaries(singleRoot)).toBe(false)
    expect(resolveActiveRepository({ project: singleRoot })).toBe('/ws/solo')
    expect(resolveActiveRepository({ project: singleRoot, sessionFolder: '/wt/solo-2' })).toBe(
      '/wt/solo-2',
    )
  })

  it('preserves linked worktree folders for multi-repo projects', () => {
    const project = makeProject({
      repositories: [
        { path: '/ws/kettu-ai', name: 'kettu-ai', source: 'root', git: false },
        { path: '/ws/kettu-ai/kettu', name: 'kettu', source: 'discovered', git: true },
        { path: '/ws/kettu-ai/ios', name: 'ios', source: 'discovered', git: true },
      ],
    })
    expect(
      resolveActiveRepository({
        project,
        sessionFolder: '/tmp/kettu-worktrees/feat-123',
        selectedRepo: '/ws/kettu-ai/ios',
      }),
    ).toBe('/tmp/kettu-worktrees/feat-123')
  })

  it('prioritizes selectedRepo > sessionFolder > first dirty repo > first valid repo', () => {
    const project = makeProject({
      repositories: [
        { path: '/ws/kettu-ai', name: 'kettu-ai', source: 'root', git: false },
        { path: '/ws/kettu-ai/design', name: 'design', source: 'discovered', git: true },
        { path: '/ws/kettu-ai/kettu', name: 'kettu', source: 'discovered', git: true },
        { path: '/code/kettu-cloud', name: 'kettu-cloud', source: 'added', git: true },
      ],
    })
    const summaries = [
      makeSummary({ root: '/ws/kettu-ai/design', changed: 0 }),
      makeSummary({ root: '/ws/kettu-ai/kettu', changed: 5 }),
      makeSummary({ root: '/code/kettu-cloud', source: 'added', changed: 2 }),
    ]

    // 1. Explicit manual selection wins when still valid.
    expect(
      resolveActiveRepository({
        project,
        summaries,
        sessionFolder: '/ws/kettu-ai/kettu',
        selectedRepo: '/code/kettu-cloud',
      }),
    ).toBe('/code/kettu-cloud')

    // 2. Stale manual selection falls back to focused sessionFolder repo (deepest match).
    expect(
      resolveActiveRepository({
        project,
        summaries,
        sessionFolder: '/ws/kettu-ai/kettu/src/renderer',
        selectedRepo: '/ws/kettu-ai/removed',
      }),
    ).toBe('/ws/kettu-ai/kettu')

    // 3. Plain project root sessionFolder falls back to first repo with changes.
    expect(
      resolveActiveRepository({
        project,
        summaries,
        sessionFolder: '/ws/kettu-ai',
      }),
    ).toBe('/ws/kettu-ai/kettu')

    // 4. Clean repos fall back to first valid repo.
    const allClean = summaries.map((s) => ({ ...s, changed: 0 }))
    expect(
      resolveActiveRepository({
        project,
        summaries: allClean,
        sessionFolder: '/ws/kettu-ai',
      }),
    ).toBe('/ws/kettu-ai/design')
  })

  it('handles non-repo root with a single sub-repo or zero repos and remote host prefixes', () => {
    const singleSub = makeProject({
      path: onHost(HOST_A, '/ws/plain'),
      repositories: [
        { path: onHost(HOST_A, '/ws/plain'), name: 'plain', source: 'root', git: false },
        {
          path: onHost(HOST_A, '/ws/plain/apps/web'),
          name: 'web',
          source: 'discovered',
          git: true,
        },
      ],
    })
    expect(isSingleRootRepoProject(singleSub)).toBe(false)
    expect(isMultiRepoProject(singleSub)).toBe(false)
    expect(needsRepositorySummaries(singleSub)).toBe(true)
    expect(resolveActiveRepository({ project: singleSub })).toBe(
      onHost(HOST_A, '/ws/plain/apps/web'),
    )

    const empty = makeProject({
      path: '/ws/empty',
      repositories: [{ path: '/ws/empty', name: 'empty', source: 'root', git: false }],
    })
    expect(isSingleRootRepoProject(empty)).toBe(false)
    expect(needsRepositorySummaries(empty)).toBe(false)
    expect(resolveActiveRepository({ project: empty, summaries: [] })).toBeNull()
  })
})

describe('repository grouping, filtering, hover card selection and summaries (#3135)', () => {
  const project = makeProject({
    path: '/Users/dev/KettuAI',
    repositories: [
      { path: '/Users/dev/KettuAI', name: 'KettuAI', source: 'root', git: false },
      { path: '/Users/dev/KettuAI/kettu', name: 'kettu', source: 'discovered', git: true },
      { path: '/Users/dev/KettuAI/ios', name: 'ios', source: 'discovered', git: true },
      { path: '/Users/dev/code/kettu-cloud', name: 'kettu-cloud', source: 'added', git: true },
      {
        path: '/Users/dev/archive/legacy',
        name: 'legacy',
        source: 'added',
        git: false,
        missing: true,
      },
    ],
  })

  it('merges live GitStatus overrides, groups In this project vs Added folders, puts missing last, and filters', () => {
    const summaries = [
      makeSummary({
        root: '/Users/dev/KettuAI/kettu',
        branch: 'main',
        changed: 1,
        ahead: 0,
      }),
      makeSummary({
        root: '/Users/dev/KettuAI/ios',
        branch: 'feat/widgets',
        changed: 2,
        ahead: 1,
      }),
      makeSummary({
        root: '/Users/dev/code/kettu-cloud',
        source: 'added',
        branch: 'fix/auth',
        changed: 4,
        ahead: 1,
        behind: 2,
      }),
    ]
    const liveStatus = {
      '/Users/dev/KettuAI/kettu': makeStatus('/Users/dev/KettuAI/kettu', {
        head: { branch: 'feat/3135', oid: 'abc', detached: false },
        upstream: { name: 'origin/feat/3135', ahead: 3, behind: 0 },
        changes: {
          staged: 2,
          unstaged: 3,
          untracked: 0,
          conflicted: 0,
          insertions: 10,
          deletions: 2,
        },
      }),
    }

    const merged = mergeRepositoryItems(project, summaries, liveStatus, '/Users/dev/KettuAI/kettu')
    expect(merged[0]).toMatchObject({
      name: 'kettu',
      branch: 'feat/3135',
      ahead: 3,
      changed: 5,
      isSessionRepo: true,
      location: { kind: 'relative', text: 'kettu' },
    })
    expect(merged[2]).toMatchObject({
      name: 'kettu-cloud',
      location: { kind: 'external', text: '~/code/kettu-cloud' },
    })
    expect(merged[3]).toMatchObject({ name: 'legacy', missing: true })

    const grouped = filterAndGroupRepositories(merged, '')
    expect(grouped.hasAddedGroup).toBe(true)
    expect(grouped.inProject.map((r) => r.name)).toEqual(['kettu', 'ios'])
    expect(grouped.added.map((r) => r.name)).toEqual(['kettu-cloud', 'legacy'])
    expect(grouped.selectable.map((r) => r.name)).toEqual(['kettu', 'ios', 'kettu-cloud'])

    const filtered = filterAndGroupRepositories(merged, 'widgets')
    expect(filtered.matchedCount).toBe(1)
    expect(filtered.inProject[0]!.name).toBe('ios')

    const stats = summarizeProjectRepositories(merged, '/Users/dev/KettuAI/kettu')
    expect(stats).toEqual({ repoCount: 3, totalChanges: 11, hasOtherChanges: true })
  })

  it('prioritizes dirty and ahead/behind repos in hover card when more than 8 exist', () => {
    const many = Array.from({ length: 11 }, (_, i) => ({
      root: `/ws/repo-${i}`,
      name: `repo-${i}`,
      source: 'discovered' as const,
      location: { kind: 'relative' as const, text: `repo-${i}` },
      branch: 'main',
      upstream: 'origin/main',
      ahead: i === 9 ? 2 : 0,
      behind: 0,
      changed: i === 10 ? 4 : 0,
      github: null,
      missing: false,
      failed: false,
      isSessionRepo: i === 8,
    }))
    const { shown, hiddenCleanCount } = selectHoverCardRepositories(many, 8)
    expect(shown).toHaveLength(8)
    expect(shown.slice(0, 3).map((r) => r.name)).toEqual(['repo-8', 'repo-9', 'repo-10'])
    expect(hiddenCleanCount).toBe(3)
  })
})

describe('sessionDirectoryTag and collectProjectGitHubRepos (#3135)', () => {
  const baseSession = (
    overrides: Partial<Pick<SessionSummary, 'projectPath' | 'projectOwner' | 'scratch'>> = {},
  ) => ({
    projectPath: '/ws/kettu-ai',
    projectOwner: undefined,
    scratch: false,
    ...overrides,
  })

  it('shows directory tag only for non-primary cwd sessions in multi-folder or multi-repo projects', () => {
    const single = makeProject({
      path: '/ws/solo',
      repositories: [{ path: '/ws/solo', name: 'solo', source: 'root', git: true }],
    })
    expect(sessionDirectoryTag(baseSession({ projectPath: '/ws/solo' }), single)).toBeNull()

    const multi = makeProject({
      path: '/ws/kettu-ai',
      folders: ['/ws/kettu-ai', '/code/kettu-cloud'],
      repositories: [
        { path: '/ws/kettu-ai', name: 'kettu-ai', source: 'root', git: false },
        { path: '/ws/kettu-ai/ios', name: 'ios', source: 'discovered', git: true },
        { path: '/code/kettu-cloud', name: 'kettu-cloud', source: 'added', git: true },
      ],
    })
    // Primary folder session shows no tag.
    expect(sessionDirectoryTag(baseSession({ projectPath: '/ws/kettu-ai' }), multi)).toBeNull()
    // Scratch session shows no tag.
    expect(
      sessionDirectoryTag(baseSession({ projectPath: '/code/kettu-cloud', scratch: true }), multi),
    ).toBeNull()
    // Sub-folder or added folder session shows basename tag with full path tooltip.
    expect(
      sessionDirectoryTag(
        baseSession({ projectPath: '/code/kettu-cloud', projectOwner: '/ws/kettu-ai' }),
        multi,
      ),
    ).toEqual({ label: 'kettu-cloud', fullPath: '/code/kettu-cloud' })
    expect(
      sessionDirectoryTag(
        baseSession({ projectPath: '/ws/kettu-ai/ios', projectOwner: '/ws/kettu-ai' }),
        multi,
      ),
    ).toEqual({ label: 'ios', fullPath: '/ws/kettu-ai/ios' })
  })

  it('collects deduplicated GitHub repositories across the project and tracks current cwd repo', () => {
    const project = makeProject({
      repositories: [
        { path: '/ws/kettu-ai', name: 'kettu-ai', source: 'root', git: false },
        { path: '/ws/kettu-ai/kettu', name: 'kettu', source: 'discovered', git: true },
        { path: '/ws/kettu-ai/ios', name: 'ios', source: 'discovered', git: true },
        { path: '/code/kettu-cloud', name: 'kettu-cloud', source: 'added', git: true },
      ],
    })
    const summaries = [
      makeSummary({
        root: '/ws/kettu-ai/kettu',
        github: { owner: 'KettuAI', repo: 'Kettu' },
      }),
      makeSummary({
        root: '/ws/kettu-ai/ios',
        github: { owner: 'KettuAI', repo: 'ios' },
      }),
      makeSummary({
        root: '/code/kettu-cloud',
        source: 'added',
        github: { owner: 'KettuAI', repo: 'kettu-cloud' },
      }),
    ]
    const statusMap = {
      '/ws/kettu-ai/kettu': makeStatus('/ws/kettu-ai/kettu', {
        remote: {
          name: 'origin',
          url: 'https://github.com/KettuAI/Kettu',
          github: { owner: 'KettuAI', repo: 'Kettu' },
        },
      }),
    }

    // Session cwd inside kettu: currentRepo is KettuAI/Kettu, listed first.
    const inSub = collectProjectGitHubRepos({
      project,
      sessionFolder: '/ws/kettu-ai/kettu',
      activeRepoRoot: '/ws/kettu-ai/kettu',
      statusMap,
      summaries,
    })
    expect(inSub.currentRepo).toEqual({ owner: 'KettuAI', repo: 'Kettu' })
    expect(inSub.repos).toEqual([
      { owner: 'KettuAI', repo: 'Kettu' },
      { owner: 'KettuAI', repo: 'ios' },
      { owner: 'KettuAI', repo: 'kettu-cloud' },
    ])

    // Session cwd at plain project root: currentRepo is null, all project repos still searchable.
    const atRoot = collectProjectGitHubRepos({
      project,
      sessionFolder: '/ws/kettu-ai',
      activeRepoRoot: '/ws/kettu-ai/kettu',
      statusMap,
      summaries,
    })
    expect(atRoot.currentRepo).toBeNull()
    expect(atRoot.repos).toHaveLength(3)
  })
})
