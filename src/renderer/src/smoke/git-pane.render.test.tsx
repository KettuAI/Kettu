import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { parseDiffFromFile } from '@pierre/diffs'
import { afterEach, expect, it } from 'vitest'
import { extractDiffChangeRefs } from '@shared/diff-change'
import type { BranchGraphCommit, ChangedFile, GitStatus } from '@shared/git'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import GitPane from '@renderer/features/git/pane/git-pane'
import { setGitPaneTab, useGitStore } from '@renderer/stores/git'
import * as git from '@renderer/stores/git'
import {
  toggleDiffChange,
  useGitPartialSelectionStore,
} from '@renderer/stores/git-partial-selection'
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

const SAMPLE_COMMITS: BranchGraphCommit[] = [
  {
    oid: 'a'.repeat(40),
    shortOid: 'aaaaaaa',
    parents: ['b'.repeat(40)],
    subject: 'feat(refund): keep order locked',
    authorName: 'Mia Zhou',
    authorEmail: 'mia@example.com',
    authoredAt: 1_735_000_000_000,
    refs: [{ name: 'main', kind: 'head', current: true }],
    onRemote: true,
  },
  {
    oid: 'b'.repeat(40),
    shortOid: 'bbbbbbb',
    parents: [],
    subject: 'chore: initial setup',
    authorName: 'Lin Chen',
    authorEmail: 'lin@example.com',
    authoredAt: 1_734_900_000_000,
    refs: [],
    onRemote: true,
  },
]

// The page's requests never answer, but the commit box only shows once the changes are known.
let graphHandler: (params: Record<string, unknown>) => Promise<unknown> = () =>
  Promise.resolve({
    commits: [],
    headOid: 'a'.repeat(40),
    currentBranch: 'main',
    detached: false,
    hasMore: false,
    nextSkip: 0,
    remotes: [],
  })
const cancelledRequests: string[] = []
let extraRequestHandler:
  ((method: string, params?: Record<string, unknown>) => Promise<unknown> | undefined) | null = null

Object.assign(window.kettu, {
  agents: {
    request: (method: string, params?: Record<string, unknown>) => {
      const handled = extraRequestHandler?.(method, params)
      if (handled !== undefined) return handled
      return method === 'git.changes'
        ? Promise.resolve(FILES)
        : method === 'git.graph'
          ? graphHandler(params ?? {})
          : method === 'git.cancelGraph'
            ? (cancelledRequests.push(String(params?.requestId ?? '')),
              Promise.resolve({ cancelled: true }))
            : new Promise(() => {})
    },
    onEvent: () => () => {},
    onConnection: () => () => {},
  },
})

afterEach(() => {
  cleanup()
  cancelledRequests.length = 0
  extraRequestHandler = null
  useGitPartialSelectionStore.setState({ byProject: {} })
  graphHandler = () =>
    Promise.resolve({
      commits: [],
      headOid: 'a'.repeat(40),
      currentBranch: 'main',
      detached: false,
      hasMore: false,
      nextSkip: 0,
      remotes: [],
    })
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

it('filters commits through one token search field and clears empty results', async () => {
  seedStores()
  useGitStore.setState({ status: { [APP]: status(APP) } })
  const seenFilters: unknown[] = []
  graphHandler = (params) => {
    const filter = params.filter as { messages?: string[]; paths?: string[] } | undefined
    if (filter) seenFilters.push(filter)
    const commits = !filter
      ? SAMPLE_COMMITS
      : filter.paths?.includes('missing')
        ? []
        : [SAMPLE_COMMITS[0]!]
    return Promise.resolve({
      commits,
      headOid: 'a'.repeat(40),
      currentBranch: 'main',
      detached: false,
      hasMore: false,
      nextSkip: commits.length,
      remotes: [],
    })
  }
  const guard = mountGuard()
  try {
    act(() => setGitPaneTab('panel-filter', 'history'))
    const { container } = render(
      <TooltipProvider delay={0}>
        <GitPane projectPath={APP} panel="panel-filter" maximized />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    const input = container.querySelector<HTMLInputElement>(
      '[data-git-history-filter] input[role="combobox"]',
    )
    expect(input).not.toBeNull()

    // Typing opens message / path / text / matching-author suggestions; ArrowDown + Enter picks path.
    fireEvent.focus(input!)
    fireEvent.change(input!, { target: { value: 'missing' } })
    await settle()
    expect(document.querySelector('[data-history-filter-menu]')).not.toBeNull()
    expect(document.querySelector('[data-filter-option="message"]')).not.toBeNull()
    expect(document.querySelector('[data-filter-option="path"]')).not.toBeNull()
    expect(document.querySelector('[data-filter-option="text"]')).not.toBeNull()

    fireEvent.keyDown(input!, { key: 'ArrowDown' })
    fireEvent.keyDown(input!, { key: 'Enter' })
    await settle()
    expect(container.querySelectorAll('[data-filter-token="path"]').length).toBe(1)
    expect(seenFilters).toContainEqual({ paths: ['missing'] })
    expect(container.querySelector('[data-history-no-matches]')).not.toBeNull()

    // Clicking Clear filters restores unfiltered commits without hiding the search field.
    const clearBtn = container.querySelector<HTMLButtonElement>('[data-history-filter-clear]')
    expect(clearBtn).not.toBeNull()
    fireEvent.click(clearBtn!)
    await settle()
    expect(container.querySelectorAll('[data-filter-token]').length).toBe(0)
    expect(container.querySelector('[data-history-no-matches]')).toBeNull()

    // Backspace on an empty input removes the last token; Escape clears remaining tokens.
    fireEvent.change(input!, { target: { value: 'Mia' } })
    await settle()
    expect(document.querySelector('[data-filter-option="author"]')).not.toBeNull()
    fireEvent.keyDown(input!, { key: 'Enter' })
    await settle()
    expect(container.querySelectorAll('[data-filter-token="message"]').length).toBe(1)

    fireEvent.keyDown(input!, { key: 'Backspace' })
    await settle()
    expect(container.querySelectorAll('[data-filter-token]').length).toBe(0)

    guard.expectNoCrash('History commit filter')
  } finally {
    guard.restore()
  }
})

it('writes commit messages after typing text and commits reconciled unmounted partial selections', async () => {
  seedStores()
  useGitStore.setState({ status: { [APP]: status(APP) }, box: {}, leftOut: {} })

  const oldVer = 'a'.repeat(64)
  const v1 = '1'.repeat(64)
  const v2 = '2'.repeat(64)
  const baseText = 'a1\np1\np2\np3\np4\nb1\np5\np6\np7\np8\nc1\n'
  const v1Text = 'a2\np1\np2\np3\np4\nb2\np5\np6\np7\np8\nc1\n'
  const v2Text = 'a2\np1\np2\np3\np4\nb2\np5\np6\np7\np8\nc2\n'
  const parsedV1 = parseDiffFromFile(
    { name: 'a.ts', contents: baseText },
    { name: 'a.ts', contents: v1Text },
  )
  const v1Changes = extractDiffChangeRefs({
    oldLines: parsedV1.deletionLines,
    newLines: parsedV1.additionLines,
    hunks: parsedV1.hunks,
    isPartial: parsedV1.isPartial,
  })
  // Untick the second hunk while DiffPreview is unmounted, then simulate disk edit to v2.
  toggleDiffChange(
    APP,
    { path: 'a.ts', oldPath: null, oldVersion: oldVer, newVersion: v1, changes: v1Changes },
    1,
  )

  const committedPartials: unknown[] = []
  let generatedIndex = 0
  extraRequestHandler = (method, params) => {
    if (method === 'git.fileDiff') {
      return Promise.resolve({
        path: 'a.ts',
        oldText: baseText,
        newText: v2Text,
        binary: false,
        tooLarge: false,
        oldVersion: oldVer,
        newVersion: v2,
      })
    }
    if (method === 'git.commitMessage') {
      generatedIndex++
      return Promise.resolve(generatedIndex === 1 ? 'feat: first ai msg' : 'feat: second ai msg')
    }
    if (method === 'git.commitChanges') {
      committedPartials.push(params?.partialFiles)
      return Promise.resolve({ status: status(APP, 3), log: '' })
    }
    return undefined
  }

  const guard = mountGuard()
  try {
    act(() => setGitPaneTab('panel-commit', 'changes'))
    const { container } = render(
      <TooltipProvider delay={0}>
        <GitPane projectPath={APP} panel="panel-commit" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const subjectInput = container.querySelector<HTMLInputElement>('.kg-commit__subject')
    const draftButton = container.querySelector<HTMLButtonElement>('.kg-commit__draft button')
    const commitButton = container.querySelector<HTMLButtonElement>(
      '.kg-commit__foot button[type="button"]',
    )
    expect(subjectInput).not.toBeNull()
    expect(draftButton).not.toBeNull()
    expect(commitButton).not.toBeNull()

    // Click AI write when empty -> fills commit message.
    fireEvent.click(draftButton!)
    await settle()
    expect(subjectInput!.value).toBe('feat: first ai msg')

    // Type manual text into the box, then click AI write again -> replaces with fresh AI message.
    fireEvent.change(subjectInput!, { target: { value: 'manual wip' } })
    expect(subjectInput!.value).toBe('manual wip')
    fireEvent.click(draftButton!)
    await settle()
    expect(subjectInput!.value).toBe('feat: second ai msg')

    // Click Commit -> sends reconciled v2 partial selection rather than stale v1.
    fireEvent.click(commitButton!)
    await settle()
    expect(committedPartials).toHaveLength(1)
    expect((committedPartials[0] as { newVersion: string }[])[0]?.newVersion).toBe(v2)

    guard.expectNoCrash('CommitBox AI draft and partial commit')
  } finally {
    guard.restore()
  }
})

it('does not trap vertical wheel scrolling on an expanded inline diff (#11312)', async () => {
  seedStores()
  useGitStore.setState({ status: { [APP]: status(APP) }, box: {}, leftOut: {} })

  const multiFiles: ChangedFile[] = [
    { path: 'a.ts', oldPath: null, status: 'modified', insertions: 3, deletions: 1 },
    { path: 'b.ts', oldPath: null, status: 'modified', insertions: 2, deletions: 0 },
    { path: 'c.ts', oldPath: null, status: 'modified', insertions: 1, deletions: 0 },
  ]
  extraRequestHandler = (method, params) => {
    if (method === 'git.changes') return Promise.resolve(multiFiles)
    if (method === 'git.fileDiff' && params?.path === 'a.ts') {
      return Promise.resolve({
        path: 'a.ts',
        oldText: 'line1\nline2\nline3\n',
        newText: 'line1\nline2-edited\nline3\nline4\nline5\n',
        binary: false,
        tooLarge: false,
        oldVersion: 'a'.repeat(64),
        newVersion: 'b'.repeat(64),
      })
    }
    return undefined
  }

  const guard = mountGuard()
  try {
    act(() => setGitPaneTab('panel-inline-scroll', 'changes'))
    const { container } = render(
      <TooltipProvider delay={0}>
        <GitPane projectPath={APP} panel="panel-inline-scroll" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    // Alt+click expands the inline diff for `a.ts`.
    const rowMain = container.querySelector<HTMLButtonElement>(
      '[data-file-entry="a.ts"] .kg-row__main',
    )
    expect(rowMain).not.toBeNull()
    fireEvent.click(rowMain!, { altKey: true })
    await settle()

    const inlineScroll = container.querySelector<HTMLDivElement>('[data-inline-diff-scroll]')
    const treeScroll = container.querySelector<HTMLDivElement>('[data-tree-scroll]')
    expect(inlineScroll).not.toBeNull()
    expect(treeScroll).not.toBeNull()
    expect(inlineScroll!.className).not.toContain('overscroll-contain')

    // Simulate a scrollable outer file tree and scrollable inner inline diff.
    Object.defineProperty(treeScroll!, 'clientHeight', { value: 300, configurable: true })
    Object.defineProperty(treeScroll!, 'scrollHeight', { value: 900, configurable: true })
    treeScroll!.scrollTop = 100

    Object.defineProperty(inlineScroll!, 'clientHeight', { value: 200, configurable: true })
    Object.defineProperty(inlineScroll!, 'scrollHeight', { value: 500, configurable: true })

    // 1. Mid-diff scroll stays on the inner container without hijacking the outer tree.
    inlineScroll!.scrollTop = 50
    const midWheel = new WheelEvent('wheel', { deltaY: 60, bubbles: true, cancelable: true })
    inlineScroll!.dispatchEvent(midWheel)
    expect(midWheel.defaultPrevented).toBe(false)
    expect(treeScroll!.scrollTop).toBe(100)

    // 2. At the bottom bound of the inline diff, downward wheel continues scrolling the tree.
    inlineScroll!.scrollTop = 300
    const bottomWheel = new WheelEvent('wheel', { deltaY: 80, bubbles: true, cancelable: true })
    inlineScroll!.dispatchEvent(bottomWheel)
    expect(bottomWheel.defaultPrevented).toBe(true)
    expect(treeScroll!.scrollTop).toBe(180)

    // 3. At the top bound of the inline diff, upward wheel continues scrolling the tree upward.
    inlineScroll!.scrollTop = 0
    const topWheel = new WheelEvent('wheel', { deltaY: -50, bubbles: true, cancelable: true })
    inlineScroll!.dispatchEvent(topWheel)
    expect(topWheel.defaultPrevented).toBe(true)
    expect(treeScroll!.scrollTop).toBe(130)

    // 4. Predominantly horizontal wheel gestures are never intercepted.
    const horizWheel = new WheelEvent('wheel', {
      deltaX: 90,
      deltaY: 5,
      bubbles: true,
      cancelable: true,
    })
    inlineScroll!.dispatchEvent(horizWheel)
    expect(horizWheel.defaultPrevented).toBe(false)
    expect(treeScroll!.scrollTop).toBe(130)

    guard.expectNoCrash('Inline diff wheel chaining')
  } finally {
    guard.restore()
  }
})

it('puts back what Amend loaded over, and keeps an edited message once HEAD is pushed', async () => {
  seedStores()
  extraRequestHandler = (m) => (m === 'git.commit' ? Promise.resolve({ subject: 'a' }) : undefined)
  render(<GitPane projectPath={APP} panel="panel" />, { wrapper: TooltipProvider })
  const after = async (step: () => unknown) => (await act(async () => void (await step())), box())
  const box = () => useGitStore.getState().box[APP]
  const press = (at: string) => after(() => fireEvent.click(document.querySelector(at)!))
  const pick = (to: string) =>
    press('.kg-split__menu').then(() => press(`[data-commit-action=${to}]`))
  const head = (pushed: boolean) => ({ ...status(APP), head: { ...status(APP).head, pushed } })
  await after(() => useGitStore.setState({ status: { [APP]: head(false) } }))
  await after(() => git.updateCommitBox(APP, { message: 'x\n\ny' }))
  await pick('amend')
  expect(await pick('amend')).toMatchObject({ message: 'a', aside: { message: 'x\n\ny' } })
  expect(await pick('commit')).toMatchObject({ message: 'x\n\ny', edited: false, aside: null })
  await pick('amend')
  await after(() => git.editCommitBoxMessage(APP, 'z'))
  const pushed = await after(() => useGitStore.setState({ status: { [APP]: head(true) } }))
  expect(pushed).toMatchObject({ message: 'z', edited: true, amendHead: null, aside: null })
})
