import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import type { ChangedFile, GitStatus } from '@shared/git'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import GitPane from '@renderer/features/git/pane/git-pane'
import { setGitPaneTab, useGitStore } from '@renderer/stores/git'
import { mountGuard, seedStores, settle } from './fixtures'

const FILES: ChangedFile[] = [
  { path: 'a.ts', oldPath: null, status: 'modified', insertions: 1, deletions: 0 },
]

const APP = '/Users/me/code/app'
const SITE = '/Users/me/code/site'

function status(projectPath: string, updatedAt = 1): GitStatus {
  return {
    projectPath,
    repo: { root: projectPath, gitDir: `${projectPath}/.git` },
    head: { branch: 'main', oid: 'a'.repeat(40), detached: false },
    upstream: null,
    base: null,
    changes: {
      staged: 0,
      unstaged: 1,
      untracked: 0,
      conflicted: 0,
      insertions: 1,
      deletions: 0,
    },
    operation: null,
    commits: [],
    remote: null,
    defaultBranch: 'main',
    push: { kind: 'noRemote' },
    lastFetchedAt: null,
    updatedAt,
    stale: false,
  }
}

// The page's requests never answer, but the commit box only shows once the changes are known.
Object.assign(window.kettu, {
  agents: {
    request: (method: string) =>
      method === 'git.changes'
        ? Promise.resolve(FILES)
        : method === 'git.graph'
          ? Promise.resolve({
              commits: [],
              headOid: 'a'.repeat(40),
              currentBranch: 'main',
              detached: false,
              hasMore: false,
              nextSkip: 0,
              remotes: [],
            })
          : new Promise(() => {}),
    onEvent: () => () => {},
    onConnection: () => () => {},
  },
})

afterEach(() => {
  cleanup()
})

it('keeps one commit box across tab, repository and status changes', async () => {
  seedStores()
  useGitStore.setState({ status: { [APP]: status(APP), [SITE]: status(SITE) } })
  const guard = mountGuard()
  const pane = (projectPath: string) => (
    <TooltipProvider delay={0}>
      <GitPane projectPath={projectPath} panel="panel" />
    </TooltipProvider>
  )
  try {
    const { container, rerender } = render(pane(APP), guard.rootOptions)
    await settle()
    const boxes = () => container.querySelectorAll('[data-git-commit-box]').length
    expect(boxes()).toBe(1)
    expect(container.querySelector('[data-git-stash]')).toBeNull()

    for (const tab of ['history', 'pr'] as const) {
      act(() => setGitPaneTab('panel', tab))
      await settle()
      expect(boxes()).toBe(0)
      act(() => setGitPaneTab('panel', 'changes'))
      await settle()
      expect(boxes()).toBe(1)
    }

    for (const path of [SITE, APP]) {
      rerender(pane(path))
      await settle()
      expect(boxes()).toBe(1)
    }

    act(() => useGitStore.setState((s) => ({ status: { ...s.status, [APP]: status(APP, 2) } })))
    await settle()
    expect(boxes()).toBe(1)
    guard.expectNoCrash('Git pane')
  } finally {
    guard.restore()
  }
})

it('renders the maximized Git pane with one toolbar, sync group, and one commit box', async () => {
  seedStores()
  useGitStore.setState({ status: { [APP]: status(APP) } })
  const guard = mountGuard()
  try {
    const { container, rerender } = render(
      <TooltipProvider delay={0}>
        <GitPane projectPath={APP} panel="panel-max" maximized />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    expect(container.querySelector('[data-git-maximized-toolbar]')).not.toBeNull()
    expect(container.querySelectorAll('[data-git-sync]').length).toBe(3)
    expect(container.querySelectorAll('[data-git-commit-box]').length).toBe(1)
    expect(container.querySelector('[data-git-maximized-changes]')).not.toBeNull()

    act(() => setGitPaneTab('panel-max', 'history'))
    await settle()
    expect(container.querySelector('[data-git-maximized-history]')).not.toBeNull()
    expect(container.querySelectorAll('[data-git-commit-box]').length).toBe(0)

    // Restoring keeps rendering cleanly without dropping into a crash.
    rerender(
      <TooltipProvider delay={0}>
        <GitPane projectPath={APP} panel="panel-max" maximized={false} />
      </TooltipProvider>,
    )
    await settle()
    expect(container.querySelector('[data-git-maximized-toolbar]')).toBeNull()
    guard.expectNoCrash('Maximized Git pane')
  } finally {
    guard.restore()
  }
})
