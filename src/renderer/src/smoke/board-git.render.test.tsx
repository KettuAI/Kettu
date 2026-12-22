import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { GitStatus, PullRequest, RepositorySummary } from '@shared/git'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BoardContent } from '@renderer/features/board/board-pane'
import { useGitStore } from '@renderer/stores/git'
import { useSessionsStore } from '@renderer/stores/sessions'
import { mountGuard, seedStores, settle } from './fixtures'

const MAIN = '/Users/me/code/app'
const TREE = '/Users/me/.kettu/worktrees/topic'
const API = `${TREE}/api`
const WEB = `${TREE}/web`

function status(projectPath: string, changes: Partial<GitStatus['changes']> = {}): GitStatus {
  return {
    projectPath,
    repo: { root: projectPath, gitDir: `${projectPath}/.git` },
    head: { branch: 'topic', oid: 'a'.repeat(40), detached: false },
    upstream: { name: 'origin/topic', ahead: 0, behind: 0 },
    base: null,
    changes: {
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      insertions: 0,
      deletions: 0,
      ...changes,
    },
    operation: null,
    commits: [],
    remote: {
      name: 'origin',
      url: 'https://github.com/me/app.git',
      github: { owner: 'me', repo: 'app' },
    },
    defaultBranch: 'main',
    push: { kind: 'noRemote' },
    lastFetchedAt: null,
    updatedAt: 1,
    stale: false,
  }
}

const mainPr: PullRequest = {
  url: 'https://github.com/me/app/pull/42',
  owner: 'me',
  repo: 'app',
  number: 42,
  title: 'The main folder has this one',
  state: 'open',
  head: 'other',
  base: 'main',
  checks: { state: 'none', passed: 0, failed: 0, pending: 0, runs: [] },
  review: null,
  mergeable: 'clean',
  updatedAt: 1,
  author: null,
  createdAt: 1,
  mergedAt: null,
  closedAt: null,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
}

function repository(root: string, patch: Partial<RepositorySummary>): RepositorySummary {
  return {
    root,
    name: root.split('/').pop()!,
    source: 'discovered',
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    changed: 1,
    github: null,
    ...patch,
  }
}

/** The text of the board of a session that works in a worktree of the main folder. */
async function boardText(
  repositories: string[],
  git: Partial<ReturnType<typeof useGitStore.getState>>,
): Promise<string> {
  seedStores()
  // The session store takes the seeded sessions in a microtask.
  await settle()
  const summary = useSessionsStore.getState().byId.running!
  const worktree = {
    path: TREE,
    cwd: repositories[0] ?? TREE,
    branch: 'topic',
    base: 'main',
    state: 'active',
    ...(repositories.length > 0 && {
      repositories: repositories.map((path) => ({
        path,
        repo: path.replace(TREE, MAIN),
      })),
    }),
  } as unknown as SessionSummary['worktree']
  useSessionsStore.getState().upsert({ ...summary, projectPath: MAIN, worktree })
  useGitStore.setState({ status: {}, currentPr: {}, repositories: {}, selectedRepo: {}, ...git })
  const guard = mountGuard()
  try {
    const { container } = render(
      <TooltipProvider delay={0}>
        <BoardContent sessionId="running" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('Board')
    return container.textContent ?? ''
  } finally {
    guard.restore()
  }
}

/** The branch each listed repository shows. */
function rowBranches(): (string | null)[] {
  return [...document.querySelectorAll('.kb-git-repo-row__branch')].map((row) => row.textContent)
}

afterEach(cleanup)

it('offers to create a pull request when only the main folder has one (#9011)', async () => {
  await boardText([], {
    status: { [TREE]: status(TREE), [MAIN]: status(MAIN) },
    currentPr: { [TREE]: null, [MAIN]: mainPr },
  })
  expect(screen.queryByText('Create PR')).not.toBeNull()
  expect(screen.queryByText('PR #42')).toBeNull()
})

it("leaves the main folder's pull request out with several repositories (#9011)", async () => {
  const text = await boardText([API, WEB], {
    status: { [API]: status(API, { unstaged: 1 }), [WEB]: status(WEB) },
    currentPr: { [API]: null, [MAIN]: mainPr },
  })
  expect(rowBranches()).toEqual(['topic'])
  expect(text).not.toContain(mainPr.title)
})

it('counts a file with staged and unstaged changes once, as the host does (#9012)', async () => {
  const both = { staged: 1, unstaged: 1 }
  await boardText([], { status: { [TREE]: status(TREE, { ...both, changed: 1 }) } })
  expect(screen.queryByText('Diff · 1')).not.toBeNull()
  cleanup()
  // An older host sends no total.
  await boardText([], { status: { [TREE]: status(TREE, both) } })
  expect(screen.queryByText('Diff · 2')).not.toBeNull()
})

it('names the task branch only while a repository has no usable summary (#9013)', async () => {
  await boardText([API, WEB], {
    repositories: { [TREE]: [repository(API, {}), repository(WEB, { failed: true })] },
  })
  // The repository git could not read comes first.
  expect(rowBranches()).toEqual(['topic', 'Detached HEAD'])
})
