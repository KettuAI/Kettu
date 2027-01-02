import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import type {
  BranchList,
  ChangedFile,
  CommitDetails,
  FileDiff,
  GitStatus,
  StashEntry,
} from '@shared/git'

interface EffectSlot {
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
  cleanup?: (() => void) | void
}

interface StagedEffect {
  idx: number
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
}

interface MemoSlot {
  deps: readonly unknown[] | undefined
  value: unknown
}

interface CallbackSlot {
  deps: readonly unknown[] | undefined
  fn: unknown
}

interface ExternalStoreSlot {
  subscribe: (onStoreChange: () => void) => () => void
  getSnapshot: () => unknown
  snapshot: unknown
  unsubscribe?: () => void
}

interface HookInstance {
  cursor: number
  states: { value: unknown }[]
  refs: { current: unknown }[]
  memos: (MemoSlot | undefined)[]
  callbacks: (CallbackSlot | undefined)[]
  stores: (ExternalStoreSlot | undefined)[]
  effects: (EffectSlot | undefined)[]
  stagedEffects: StagedEffect[]
  pendingEffects: number[]
  rendering: boolean
  renderDirty: boolean
  mounted: boolean
  renderFn: () => unknown
  lastResult: unknown
}

let activeInstance: HookInstance | null = null

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
  return false
}

function flushInstance(inst: HookInstance): void {
  const queue = inst.pendingEffects.splice(0)
  for (const idx of queue) {
    const slot = inst.effects[idx]
    if (!slot) continue
    if (typeof slot.cleanup === 'function') slot.cleanup()
    slot.cleanup = slot.create()
  }
}

function runRender<T>(inst: HookInstance, flushEffects = true): T {
  const prev = activeInstance
  activeInstance = inst
  inst.rendering = true
  try {
    let passes = 0
    do {
      inst.renderDirty = false
      inst.cursor = 0
      inst.stagedEffects.length = 0
      inst.lastResult = inst.renderFn()
      passes += 1
      if (passes > 25) throw new Error('Too many render-phase state updates')
    } while (inst.renderDirty)
  } finally {
    inst.rendering = false
    activeInstance = prev
  }

  for (const staged of inst.stagedEffects) {
    const existing = inst.effects[staged.idx]
    if (!existing || depsChanged(existing.deps, staged.deps)) {
      inst.effects[staged.idx] = {
        deps: staged.deps,
        create: staged.create,
        cleanup: existing?.cleanup,
      }
      inst.pendingEffects.push(staged.idx)
    }
  }
  inst.stagedEffects.length = 0

  if (flushEffects) flushInstance(inst)
  return inst.lastResult as T
}

function useMockSyncExternalStore<T>(
  subscribe: (onStoreChange: () => void) => () => void,
  getSnapshot: () => T,
): T {
  const inst = activeInstance!
  const idx = inst.cursor++
  const snapshot = getSnapshot()
  const prev = inst.stores[idx]
  if (!prev || prev.subscribe !== subscribe) {
    prev?.unsubscribe?.()
    const slot: ExternalStoreSlot = { subscribe, getSnapshot, snapshot }
    slot.unsubscribe = subscribe(() => {
      if (!inst.mounted) return
      const nextSnapshot = slot.getSnapshot()
      if (!Object.is(slot.snapshot, nextSnapshot)) {
        slot.snapshot = nextSnapshot
        runRender(inst)
      }
    })
    inst.stores[idx] = slot
  } else {
    prev.getSnapshot = getSnapshot
    prev.snapshot = snapshot
  }
  return snapshot
}

function mountHook<T>(renderFn: () => T) {
  const inst: HookInstance = {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
    callbacks: [],
    stores: [],
    effects: [],
    stagedEffects: [],
    pendingEffects: [],
    rendering: false,
    renderDirty: false,
    mounted: true,
    renderFn,
    lastResult: undefined,
  }
  runRender<T>(inst)
  return {
    get current(): T {
      return inst.lastResult as T
    },
    rerender(nextRender?: () => T, options?: { flushEffects?: boolean }): T {
      if (nextRender) inst.renderFn = nextRender
      return runRender<T>(inst, options?.flushEffects ?? true)
    },
    flushEffects(): void {
      flushInstance(inst)
    },
    unmount(): void {
      inst.mounted = false
      for (const slot of inst.effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      for (const slot of inst.stores) {
        slot?.unsubscribe?.()
      }
      inst.effects.length = 0
      inst.pendingEffects.length = 0
      inst.stores.length = 0
    },
  }
}

const { hostMock } = vi.hoisted(() => ({
  hostMock: vi.fn<(method: string, params?: unknown) => Promise<unknown>>(),
}))

vi.mock('react', () => {
  const api = {
    useState: <T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
      const inst = activeInstance!
      const idx = inst.cursor++
      let slot = inst.states[idx]
      if (!slot) {
        slot = {
          value: typeof initial === 'function' ? (initial as () => T)() : initial,
        }
        inst.states[idx] = slot
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const nextVal =
          typeof next === 'function' ? (next as (prev: T) => T)(slot.value as T) : next
        if (Object.is(slot.value, nextVal)) return
        slot.value = nextVal
        if (inst.rendering) {
          inst.renderDirty = true
        } else if (inst.mounted) {
          runRender(inst)
        }
      }
      return [slot.value as T, setState]
    },
    useRef: <T>(initial: T): { current: T } => {
      const inst = activeInstance!
      const idx = inst.cursor++
      let slot = inst.refs[idx]
      if (!slot) {
        slot = { current: initial }
        inst.refs[idx] = slot
      }
      return slot as { current: T }
    },
    useMemo: <T>(factory: () => T, deps?: readonly unknown[]): T => {
      const inst = activeInstance!
      const idx = inst.cursor++
      const prev = inst.memos[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory()
        inst.memos[idx] = { deps, value }
        return value
      }
      return prev.value as T
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T => {
      const inst = activeInstance!
      const idx = inst.cursor++
      const prev = inst.callbacks[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.callbacks[idx] = { deps, fn }
      }
      return inst.callbacks[idx]!.fn as T
    },
    useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
      const inst = activeInstance!
      const idx = inst.cursor++
      inst.stagedEffects.push({ idx, deps, create })
    },
    useSyncExternalStore: <T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
    ): T => useMockSyncExternalStore(subscribe, getSnapshot),
    useDebugValue: () => {},
  }
  return { ...api, default: api }
})

vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla')
  const createImpl = <T>(initializer: StateCreator<T, [], []>) => {
    const api = createStore<T>(initializer)
    const useBoundStore = <U = T>(selector: (state: T) => U = (s) => s as unknown as U): U =>
      useMockSyncExternalStore(api.subscribe, () => selector(api.getState()))
    return Object.assign(useBoundStore, api)
  }
  return {
    create: <T>(initializer?: StateCreator<T, [], []>) =>
      initializer ? createImpl(initializer) : createImpl,
  }
})

vi.mock('@renderer/lib/host', () => ({
  host: (method: string, params?: unknown) => hostMock(method, params),
  hostAt: vi.fn(() => new Promise(() => {})),
  errorCode: (error: unknown) =>
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : undefined,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/lib/i18n', () => ({
  i18n: {
    t: (key: string) => key,
  },
}))

vi.mock('@renderer/stores/files', () => ({
  diffId: ({ path }: { path: string }) => path,
  diffKey: (projectPath: string, id: string) => `${projectPath}\0${id}`,
  refreshFiles: vi.fn(),
  useFilesStore: (selector: (s: { diffs: Record<string, never> }) => unknown) =>
    selector({ diffs: {} }),
}))

import { parseDiffFromFile } from '@pierre/diffs'
import { extractDiffChangeRefs } from '@shared/diff-change'
import {
  beginRevertDiffChangeSelection,
  beginUndoRevertDiffChangeSelection,
  cancelRevertDiffChangeSelection,
  clearAllPartialForProject,
  collectPartialFileCommits,
  completeRevertDiffChangeSelection,
  prunePartialSelections,
  reconcilePartialSelections,
  resolveExcludedKeysForSnapshot,
  restoreFileSelection,
  snapshotFileSelection,
  syncDiffSnapshot,
  toggleDiffChange,
  useGitPartialSelectionStore,
  type DiffChangeSnapshot,
} from '@renderer/stores/git-partial-selection'

import { onHost } from '@renderer/lib/host-paths'
import {
  clearPullRequestDraftRequests,
  clearPullRequestForm,
  editCommitBoxMessage,
  EMPTY_BOX,
  EMPTY_PULL_REQUEST_FORM,
  forgetHostGit,
  generateCommitMessage,
  leaveAmend,
  loadAmendMessage,
  pullRequestDraftBranch,
  pullRequestDraftTarget,
  pullRequestFormKey,
  pullRequestFormOf,
  receiveGitStatus,
  requestPullRequestDraft,
  runGitOperation,
  setCommitAction,
  setLeftOut,
  updateCommitBox,
  updatePullRequestForm,
  useGitStore,
} from '@renderer/stores/git'
import { normalizeRepoPathKey } from '@renderer/stores/project-repos'
import {
  afterCommit,
  checkCommit,
  followChanges,
  leftOutExcept,
  planCommit,
  resolveChangesDisplay,
  tickedFiles,
  toggled,
} from './pane/commit-selection'
import {
  isPullRequestGuideLockActive,
  resolveCreatePullRequestFormKey,
  usePullRequestDraft,
  type PullRequestGuideLock,
} from './pane/pr-draft'
import { guideCommits, NO_PROGRESS, runPrGuide, type PrGuideProgress } from './pane/pr-guide'
import {
  changesRepoKey,
  clearChangesCache,
  clearCommitCaches,
  clearFileDiffCache,
  currentRepoKey,
  getCachedDiffBytesForTests,
  loadCommitFileDiff,
  loadFileDiff,
  peekFileDiff,
  retryCommit,
  setMaxCachedDiffBytesForTests,
  useBranches,
  useChanges,
  useCommit,
  useStashes,
} from './use-git-data'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function makeStatus(
  projectPath: string,
  options: { repoRoot?: string | null; updatedAt?: number; unstaged?: number } = {},
): GitStatus {
  const repoRoot = options.repoRoot === undefined ? projectPath : options.repoRoot
  return {
    projectPath,
    repo: repoRoot === null ? null : { root: repoRoot, gitDir: `${repoRoot}/.git` },
    head: { branch: 'main', oid: '1111111111111111111111111111111111111111', detached: false },
    upstream: null,
    base: null,
    remote: null,
    push: null,
    defaultBranch: 'main',
    operation: null,
    changes: {
      staged: 0,
      unstaged: options.unstaged ?? 1,
      untracked: 0,
      conflicted: 0,
      insertions: 1,
      deletions: 0,
    },
    commits: [],
    lastFetchedAt: null,
    stale: false,
    updatedAt: options.updatedAt ?? 100,
  }
}

function changedFile(path: string, status: ChangedFile['status'] = 'modified'): ChangedFile {
  return { path, oldPath: null, status, insertions: 2, deletions: 0 }
}

function stashEntry(ref: string, message: string): StashEntry {
  return { index: 0, ref, oid: `oid-${ref}`, message, branch: 'main', createdAt: 1000 }
}

function commitDetails(oid: string, subject: string): CommitDetails {
  return {
    oid,
    subject,
    body: '',
    authorName: 'Tester',
    authorEmail: 'tester@example.com',
    authoredAt: 1000,
    files: [],
  }
}

describe('changesRepoKey', () => {
  it('separates different repositories, hosts, and rebound repository roots', () => {
    const localA = changesRepoKey('/workspace/repo-a', '/workspace/repo-a')
    const localB = changesRepoKey('/workspace/repo-b', '/workspace/repo-b')
    const remoteHostId = '0123456789abcdef0123456789abcdef'
    const remoteA = changesRepoKey(onHost(remoteHostId, '/workspace/repo-a'), '/workspace/repo-a')
    const nestedParent = changesRepoKey('/workspace/mono/sub', '/workspace/mono')
    const nestedSelf = changesRepoKey('/workspace/mono/sub', '/workspace/mono/sub')

    expect(localA).not.toBe(localB)
    expect(localA).not.toBe(remoteA)
    expect(nestedParent).not.toBe(nestedSelf)
    expect(changesRepoKey('/workspace/repo-a/', '/workspace/repo-a')).toBe(localA)
  })
})

describe('useChanges cross-repository isolation (#7088)', () => {
  beforeEach(() => {
    hostMock.mockReset()
    clearChangesCache()
    clearCommitCaches()
    useGitStore.setState({
      status: {},
      leftOut: {},
      running: {},
      failed: {},
      stashRevision: {},
    })
  })

  afterEach(() => {
    clearChangesCache()
    clearCommitCaches()
  })

  it('clears repo A changes and blocks repo B commit when switching A -> B and repo B git.changes fails', async () => {
    const repoA = '/workspace/repo-a'
    const repoB = '/workspace/repo-b'
    const fileA = changedFile('fromA.md')
    const fileB = changedFile('fromB.md')

    receiveGitStatus(makeStatus(repoA, { updatedAt: 100 }))
    receiveGitStatus(makeStatus(repoB, { updatedAt: 200 }))

    let failRepoB = true
    hostMock.mockImplementation(async (method, params) => {
      if (method === 'git.changes') {
        const { projectPath } = params as { projectPath: string }
        if (projectPath === repoA) return [fileA]
        if (projectPath === repoB) {
          if (failRepoB) throw new Error('fatal: failed to read repo B changes')
          return [fileB]
        }
      }
      if (method === 'git.commitChanges') {
        return { status: makeStatus(repoB, { updatedAt: 300, unstaged: 0 }), log: 'committed' }
      }
      throw new Error(`unexpected method: ${method}`)
    })

    let activeRepo = repoA
    const hook = mountHook(() => useChanges(activeRepo, true))
    await flushMicrotasks()

    expect(hook.current).toEqual({ data: [fileA], error: null })
    expect(resolveChangesDisplay(hook.current)).toEqual({
      kind: 'list',
      error: null,
      listActionsPaused: false,
    })

    // Switch from repo A to repo B: stale repo A data must disappear synchronously on render.
    activeRepo = repoB
    hook.rerender(undefined, { flushEffects: false })
    expect(hook.current).toEqual({ data: null, error: null })
    expect(resolveChangesDisplay(hook.current)).toEqual({ kind: 'loading' })

    // Flush effects: repo B git.changes fails; repo A's file must NOT be re-tagged under repo B.
    hook.flushEffects()
    await flushMicrotasks()

    expect(hook.current).toEqual({
      data: null,
      error: 'fatal: failed to read repo B changes',
    })
    expect(resolveChangesDisplay(hook.current)).toEqual({
      kind: 'error',
      error: 'fatal: failed to read repo B changes',
    })

    // Commit planning for repo B must have no selected paths from repo A and must block committing.
    const blockedPlan = planCommit({
      files: hook.current.data,
      changesError: hook.current.error,
      leftOut: useGitStore.getState().leftOut[repoB] ?? [],
      message: 'chore: test commit',
      blocked: false,
      running: false,
    })
    expect(blockedPlan.ticked).toEqual([])
    expect(blockedPlan.paths).toEqual([])
    expect(blockedPlan.canCommit).toBe(false)
    expect(blockedPlan.blockReason).toBe('changesError')

    // Guarded commit path never invokes git.commitChanges with repo A's fromA.md targeting repo B.
    if (blockedPlan.canCommit) {
      await runGitOperation(repoB, {
        kind: 'commit',
        message: 'chore: test commit',
        paths: blockedPlan.paths,
      })
    }
    expect(hostMock).not.toHaveBeenCalledWith('git.commitChanges', expect.anything())

    // Once repo B refreshes successfully, repo B's real files load and commit uses repo B's paths.
    failRepoB = false
    receiveGitStatus(makeStatus(repoB, { updatedAt: 250 }))
    await flushMicrotasks()

    expect(hook.current).toEqual({ data: [fileB], error: null })
    expect(resolveChangesDisplay(hook.current)).toEqual({
      kind: 'list',
      error: null,
      listActionsPaused: false,
    })

    const readyPlan = planCommit({
      files: hook.current.data,
      changesError: hook.current.error,
      leftOut: useGitStore.getState().leftOut[repoB] ?? [],
      message: 'fix: repo B update',
      blocked: false,
      running: false,
    })
    expect(readyPlan.canCommit).toBe(true)
    expect(readyPlan.paths).toEqual(['fromB.md'])

    await runGitOperation(repoB, {
      kind: 'commit',
      message: 'fix: repo B update',
      paths: readyPlan.paths,
    })
    expect(hostMock).toHaveBeenCalledWith('git.commitChanges', {
      projectPath: repoB,
      message: 'fix: repo B update',
      paths: ['fromB.md'],
    })

    hook.unmount()
  })

  it('preserves previous files on same-repo transient refresh failure while surfacing error and pausing actions', async () => {
    const repoA = '/workspace/repo-a'
    const fileA1 = changedFile('fromA.md')
    const fileA2 = changedFile('extraA.md')

    receiveGitStatus(makeStatus(repoA, { updatedAt: 100 }))
    setLeftOut(repoA, [])

    let call = 0
    hostMock.mockImplementation(async (method) => {
      if (method !== 'git.changes') throw new Error(`unexpected method: ${method}`)
      call += 1
      if (call === 1) return [fileA1]
      if (call === 2) throw new Error('fatal: index.lock exists')
      return [fileA1, fileA2]
    })

    const hook = mountHook(() => useChanges(repoA, true))
    await flushMicrotasks()
    expect(hook.current).toEqual({ data: [fileA1], error: null })

    // Trigger a same-repo refresh that fails transiently.
    receiveGitStatus(makeStatus(repoA, { updatedAt: 200 }))
    await flushMicrotasks()

    // Same repo retains prior list, exposes the error (not hidden), and pauses list-dependent actions.
    expect(hook.current).toEqual({
      data: [fileA1],
      error: 'fatal: index.lock exists',
    })
    expect(resolveChangesDisplay(hook.current)).toEqual({
      kind: 'list',
      error: 'fatal: index.lock exists',
      listActionsPaused: true,
    })

    const pausedCommit = planCommit({
      files: hook.current.data,
      changesError: hook.current.error,
      leftOut: [],
      message: 'feat: save work',
      blocked: false,
      running: false,
    })
    expect(pausedCommit.canCommit).toBe(false)
    expect(pausedCommit.blockReason).toBe('changesError')
    expect(pausedCommit.paths).toEqual([])

    // A subsequent healthy refresh clears the error and resumes commit/discard actions.
    receiveGitStatus(makeStatus(repoA, { updatedAt: 300 }))
    await flushMicrotasks()

    expect(hook.current).toEqual({ data: [fileA1, fileA2], error: null })
    expect(resolveChangesDisplay(hook.current)).toEqual({
      kind: 'list',
      error: null,
      listActionsPaused: false,
    })

    const resumedCommit = planCommit({
      files: hook.current.data,
      changesError: hook.current.error,
      leftOut: [],
      message: 'feat: save work',
      blocked: false,
      running: false,
    })
    expect(resumedCommit.canCommit).toBe(true)
    expect(resumedCommit.paths).toEqual(['fromA.md', 'extraA.md'])

    hook.unmount()
  })

  it('surfaces error instead of empty state when a same-repo refresh fails after an empty list', async () => {
    const repoA = '/workspace/repo-a'
    receiveGitStatus(makeStatus(repoA, { updatedAt: 100, unstaged: 0 }))

    let call = 0
    hostMock.mockImplementation(async () => {
      call += 1
      if (call === 1) return []
      throw new Error('fatal: unable to read working tree')
    })

    const hook = mountHook(() => useChanges(repoA, true))
    await flushMicrotasks()
    expect(resolveChangesDisplay(hook.current)).toEqual({ kind: 'empty' })

    receiveGitStatus(makeStatus(repoA, { updatedAt: 200, unstaged: 1 }))
    await flushMicrotasks()

    expect(hook.current).toEqual({
      data: [],
      error: 'fatal: unable to read working tree',
    })
    expect(resolveChangesDisplay(hook.current)).toEqual({
      kind: 'error',
      error: 'fatal: unable to read working tree',
    })

    hook.unmount()
  })

  it('clears stale data across host boundaries and nested repository root rebinds', async () => {
    const remoteHostId = '0123456789abcdef0123456789abcdef'
    const localRepo = '/workspace/shared'
    const remoteRepo = onHost(remoteHostId, '/workspace/shared')
    const localFile = changedFile('local-only.ts')

    receiveGitStatus(makeStatus(localRepo, { repoRoot: '/workspace/shared', updatedAt: 100 }))
    receiveGitStatus(makeStatus(remoteRepo, { repoRoot: '/workspace/shared', updatedAt: 100 }))

    hostMock.mockImplementation(async (_method, params) => {
      const { projectPath } = params as { projectPath: string }
      if (projectPath === localRepo) return [localFile]
      throw new Error('remote host offline')
    })

    let activeRepo = localRepo
    const hook = mountHook(() => useChanges(activeRepo, true))
    await flushMicrotasks()
    expect(hook.current).toEqual({ data: [localFile], error: null })

    // Switching to the same raw path on a remote host must not retain local files on error.
    activeRepo = remoteRepo
    hook.rerender()
    await flushMicrotasks()
    expect(hook.current).toEqual({ data: null, error: 'remote host offline' })

    // Rebinding the same projectPath to a different nested repoRoot must also clear stale files.
    const monoSub = '/workspace/mono/sub'
    const parentFile = changedFile('parent.md')
    receiveGitStatus(makeStatus(monoSub, { repoRoot: '/workspace/mono', updatedAt: 100 }))
    let rebindFailed = false
    hostMock.mockImplementation(async () => {
      if (!rebindFailed) return [parentFile]
      throw new Error('nested repo unreadable')
    })

    activeRepo = monoSub
    hook.rerender()
    await flushMicrotasks()
    expect(hook.current).toEqual({ data: [parentFile], error: null })

    rebindFailed = true
    receiveGitStatus(makeStatus(monoSub, { repoRoot: '/workspace/mono/sub', updatedAt: 100 }))
    await flushMicrotasks()
    expect(hook.current).toEqual({ data: null, error: 'nested repo unreadable' })

    hook.unmount()
  })

  it('ignores late in-flight repo A resolutions after switching to repo B and clears state when disabled', async () => {
    const repoA = '/workspace/repo-a'
    const repoB = '/workspace/repo-b'
    const reqA = deferred<ChangedFile[]>()
    const reqB = deferred<ChangedFile[]>()

    receiveGitStatus(makeStatus(repoA, { updatedAt: 100 }))
    receiveGitStatus(makeStatus(repoB, { updatedAt: 200 }))

    hostMock.mockImplementation((_method, params) => {
      const { projectPath } = params as { projectPath: string }
      return projectPath === repoA ? reqA.promise : reqB.promise
    })

    let activeRepo = repoA
    let enabled = true
    const hook = mountHook(() => useChanges(activeRepo, enabled))

    // Switch to repo B before repo A finishes.
    activeRepo = repoB
    hook.rerender()
    expect(hook.current).toEqual({ data: null, error: null })

    // Repo B fails, then repo A resolves late: repo B must keep its error and never receive A's data.
    reqB.reject(new Error('repo B error'))
    await flushMicrotasks()
    expect(hook.current).toEqual({ data: null, error: 'repo B error' })

    reqA.resolve([changedFile('lateA.md')])
    await flushMicrotasks()
    expect(hook.current).toEqual({ data: null, error: 'repo B error' })

    // Disabling the hook clears state immediately.
    enabled = false
    hook.rerender()
    expect(hook.current).toEqual({ data: null, error: null })

    hook.unmount()
  })
})

describe('useStashes and useCommit cross-repository isolation', () => {
  beforeEach(() => {
    hostMock.mockReset()
    clearChangesCache()
    clearCommitCaches()
    useGitStore.setState({
      status: {},
      stashRevision: {},
    })
  })

  it('clears stashes on repo switch failure while retaining same-repo stashes on transient failure', async () => {
    const repoA = '/workspace/repo-a'
    const repoB = '/workspace/repo-b'
    const stashA = stashEntry('stash@{0}', 'WIP in A')

    receiveGitStatus(makeStatus(repoA, { updatedAt: 100 }))
    receiveGitStatus(makeStatus(repoB, { updatedAt: 200 }))

    let repoACalls = 0
    hostMock.mockImplementation(async (_method, params) => {
      const { projectPath } = params as { projectPath: string }
      if (projectPath === repoA) {
        repoACalls += 1
        if (repoACalls === 1) return [stashA]
        throw new Error('transient stash failure')
      }
      throw new Error('repo B stash failed')
    })

    let activeRepo = repoA
    const hook = mountHook(() => useStashes(activeRepo, true))
    await flushMicrotasks()
    expect(hook.current.data).toEqual([stashA])
    expect(hook.current.error).toBeNull()

    // Same-repo transient refresh preserves repo A's stashes alongside the error.
    hook.current.refresh()
    await flushMicrotasks()
    expect(hook.current.data).toEqual([stashA])
    expect(hook.current.error).toBe('transient stash failure')

    // Switching to repo B clears repo A's stashes immediately and keeps data null on error.
    activeRepo = repoB
    hook.rerender(undefined, { flushEffects: false })
    expect(hook.current.data).toBeNull()
    expect(hook.current.error).toBeNull()

    hook.flushEffects()
    await flushMicrotasks()
    expect(hook.current.data).toBeNull()
    expect(hook.current.error).toBe('repo B stash failed')

    hook.unmount()
  })

  it('scopes useCommit by repository path even when two repositories share the same commit oid', async () => {
    const repoA = '/workspace/repo-a'
    const repoB = '/workspace/repo-b'
    const sharedOid = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const detailsA = commitDetails(sharedOid, 'Commit in A')

    hostMock.mockImplementation(async (_method, params) => {
      const { projectPath } = params as { projectPath: string }
      if (projectPath === repoA) return detailsA
      throw new Error('commit unreadable in B')
    })

    let activeRepo = repoA
    const hook = mountHook(() => useCommit(activeRepo, sharedOid, true))
    await flushMicrotasks()
    expect(hook.current).toEqual({ data: detailsA, error: null })

    activeRepo = repoB
    hook.rerender(undefined, { flushEffects: false })
    expect(hook.current).toEqual({ data: null, error: null })

    hook.flushEffects()
    await flushMicrotasks()
    expect(hook.current).toEqual({ data: null, error: 'commit unreadable in B' })

    hook.unmount()
  })

  it('shows one state of a commit everywhere, whichever place reads it (#10145)', async () => {
    const repo = '/workspace/repo'
    const oid = 'b'.repeat(40)
    const details = commitDetails(oid, 'Read at last')
    let fails = true
    hostMock.mockImplementation(async () => {
      if (fails) throw new Error('read timeout')
      return details
    })

    const row = mountHook(() => useCommit(repo, oid, true))
    await flushMicrotasks()
    expect(row.current).toEqual({ data: null, error: 'read timeout' })

    // The card reads it again; meanwhile the row keeps what it shows.
    const failedCard = mountHook(() => useCommit(repo, oid, true))
    expect(row.current.error).toBe('read timeout')
    await flushMicrotasks()
    failedCard.unmount()
    fails = false
    const card = mountHook(() => useCommit(repo, oid, true))
    await flushMicrotasks()
    expect(card.current).toEqual({ data: details, error: null })
    expect(row.current).toEqual({ data: details, error: null })
    expect(hostMock).toHaveBeenCalledTimes(3)

    // What was read is not read again.
    retryCommit(repo, oid)
    expect(row.current.data).toBe(details)
    expect(hostMock).toHaveBeenCalledTimes(3)
    card.unmount()
    row.unmount()
  })

  it('reads a failed commit again on a retry, once', async () => {
    const repo = '/workspace/repo'
    const oid = 'c'.repeat(40)
    const details = commitDetails(oid, 'Read at last')
    hostMock.mockRejectedValueOnce(new Error('read timeout')).mockResolvedValue(details)
    const row = mountHook(() => useCommit(repo, oid, true))
    await flushMicrotasks()

    retryCommit(repo, oid)
    retryCommit(repo, oid)
    expect(row.current).toEqual({ data: null, error: null })
    await flushMicrotasks()
    expect(row.current).toEqual({ data: details, error: null })
    expect(hostMock).toHaveBeenCalledTimes(2)
    row.unmount()
  })

  it('keeps every commit on screen, however many there are', async () => {
    const repo = '/workspace/repo'
    hostMock.mockImplementation(async (_method, params) =>
      commitDetails((params as { oid: string }).oid, 'Subject'),
    )
    const rows = Array.from({ length: 80 }, (_, i) =>
      mountHook(() => useCommit(repo, String(i).padStart(40, '0'), true)),
    )
    await flushMicrotasks()
    for (const row of rows) {
      row.rerender()
      expect(row.current.data).not.toBeNull()
    }
    expect(hostMock).toHaveBeenCalledTimes(80)
    for (const row of rows) row.unmount()
  })
})

function makePrStatus(
  projectPath: string,
  branch: string,
  options: {
    defaultBranch?: string
    pushBranch?: string
    detached?: boolean
    setUpstream?: boolean
    unstaged?: number
  } = {},
): GitStatus {
  const defaultBranch = options.defaultBranch ?? 'main'
  const detached = options.detached ?? false
  const headBranch = detached ? null : branch
  const pushBranch = options.pushBranch ?? branch
  return {
    projectPath,
    repo: { root: projectPath, gitDir: `${projectPath}/.git` },
    head: { branch: headBranch, oid: '2222222222222222222222222222222222222222', detached },
    upstream: null,
    base: null,
    remote: {
      name: 'origin',
      url: 'https://github.com/octo/repo.git',
      github: { owner: 'octo', repo: 'repo' },
    },
    push: detached
      ? null
      : {
          kind: 'remote',
          remote: 'origin',
          github: { owner: 'octo', repo: 'repo' },
          branch: pushBranch,
          setUpstream: options.setUpstream ?? true,
        },
    defaultBranch,
    operation: null,
    changes: {
      staged: 0,
      unstaged: options.unstaged ?? 0,
      untracked: 0,
      conflicted: 0,
      insertions: 0,
      deletions: 0,
    },
    commits: [],
    lastFetchedAt: null,
    stale: false,
    updatedAt: 100,
  }
}

describe('Create PR draft branch & host isolation (#8404)', () => {
  beforeEach(() => {
    hostMock.mockReset()
    clearPullRequestDraftRequests()
    useGitStore.setState({
      status: {},
      pullRequestForm: {},
    })
  })

  afterEach(() => {
    clearPullRequestDraftRequests()
  })

  it('scopes PR form keys by host, repository path, and head branch, and pins key only for active guide branches', () => {
    const remoteHostId = '0123456789abcdef0123456789abcdef'
    const localRepoA = '/workspace/repo-a'
    const localRepoB = '/workspace/repo-b'
    const remoteRepoA = onHost(remoteHostId, '/workspace/repo-a')

    const keyLocalFeatA = pullRequestFormKey(localRepoA, 'feat/a')
    const keyLocalFeatB = pullRequestFormKey(localRepoA, 'feat/b')
    const keyLocalRepoBFeatA = pullRequestFormKey(localRepoB, 'feat/a')
    const keyRemoteFeatA = pullRequestFormKey(remoteRepoA, 'feat/a')

    expect(keyLocalFeatA).not.toBe(keyLocalFeatB)
    expect(keyLocalFeatA).not.toBe(keyLocalRepoBFeatA)
    expect(keyLocalFeatA).not.toBe(keyRemoteFeatA)
    expect(pullRequestFormKey('/workspace/repo-a/', 'feat/a')).toBe(keyLocalFeatA)

    // Disambiguate local branches that push to the same remote branch name.
    const sameRemoteA = makePrStatus(localRepoA, 'feat/a', { pushBranch: 'shared' })
    const sameRemoteB = makePrStatus(localRepoA, 'feat/b', { pushBranch: 'shared' })
    expect(pullRequestDraftBranch(sameRemoteA)).not.toBe(pullRequestDraftBranch(sameRemoteB))

    // Without a guide lock, switching branches produces a distinct React instance key.
    const statusFeatA = makePrStatus(localRepoA, 'feat/a')
    const statusFeatB = makePrStatus(localRepoA, 'feat/b')
    expect(resolveCreatePullRequestFormKey(statusFeatA, null)).toBe(keyLocalFeatA)
    expect(resolveCreatePullRequestFormKey(statusFeatB, null)).toBe(keyLocalFeatB)

    // During default-branch guided creation, the key stays pinned across main -> feat/new
    // and unpins immediately if the user switches to an unrelated branch or repository.
    const statusMain = makePrStatus(localRepoA, 'main')
    const statusGuidedTarget = makePrStatus(localRepoA, 'feat/new')
    const guideLock: PullRequestGuideLock = {
      projectKey: normalizeRepoPathKey(localRepoA),
      fromBranch: 'main',
      targetBranch: 'feat/new',
    }
    expect(isPullRequestGuideLockActive(statusMain, guideLock)).toBe(true)
    expect(isPullRequestGuideLockActive(statusGuidedTarget, guideLock)).toBe(true)
    expect(isPullRequestGuideLockActive(statusFeatB, guideLock)).toBe(false)
    expect(isPullRequestGuideLockActive(makePrStatus(localRepoB, 'feat/new'), guideLock)).toBe(
      false,
    )
    expect(resolveCreatePullRequestFormKey(statusMain, guideLock)).toBe(
      pullRequestFormKey(localRepoA, 'main'),
    )
    expect(resolveCreatePullRequestFormKey(statusGuidedTarget, guideLock)).toBe(
      pullRequestFormKey(localRepoA, 'main'),
    )
    expect(resolveCreatePullRequestFormKey(statusFeatB, guideLock)).toBe(keyLocalFeatB)
  })

  it('regenerates PR draft when switching feat/a -> feat/b with the same base and keeps branches isolated on switch back', async () => {
    const repo = '/workspace/repo'
    const statusA = makePrStatus(repo, 'feat/a', { defaultBranch: 'main' })
    const statusB = makePrStatus(repo, 'feat/b', { defaultBranch: 'main' })
    receiveGitStatus(statusA)

    let currentStatus = statusA
    hostMock.mockImplementation(async (method, params) => {
      if (method !== 'git.pullRequestDraft') throw new Error(`unexpected method: ${method}`)
      const { base } = params as { projectPath: string; base: string }
      const activeBranch = useGitStore.getState().status[repo]?.head.branch
      return {
        title: `PR for ${activeBranch} -> ${base}`,
        body: `Body for ${activeBranch} against ${base}`,
      }
    })

    const hook = mountHook(() => usePullRequestDraft(currentStatus, false))
    await flushMicrotasks()

    expect(hostMock).toHaveBeenCalledTimes(1)
    expect(hook.current.form.title).toBe('PR for feat/a -> main')
    expect(hook.current.form.body).toBe('Body for feat/a against main')
    expect(hook.current.form.draftedFor).toBe(pullRequestDraftTarget('feat/a', 'main'))
    expect(hook.current.drafted).toBe(true)

    // User edits feat/a title before switching to feat/b.
    updatePullRequestForm(repo, 'feat/a', { title: 'Custom title A', titleEdited: true })
    expect(hook.current.form.title).toBe('Custom title A')

    // Switch branch feat/a -> feat/b with the exact same base ('main').
    currentStatus = statusB
    receiveGitStatus(statusB)
    hook.rerender(undefined, { flushEffects: false })

    // Synchronously on render, feat/b must not see feat/a's title, body, or draftedFor.
    expect(hook.current.form).toEqual(EMPTY_PULL_REQUEST_FORM)
    expect(hook.current.drafted).toBe(false)

    // Flushing effects triggers a fresh git.pullRequestDraft for feat/b.
    hook.flushEffects()
    await flushMicrotasks()

    expect(hostMock).toHaveBeenCalledTimes(2)
    expect(hook.current.form.title).toBe('PR for feat/b -> main')
    expect(hook.current.form.body).toBe('Body for feat/b against main')
    expect(hook.current.form.draftedFor).toBe(pullRequestDraftTarget('feat/b', 'main'))
    expect(hook.current.drafted).toBe(true)

    // Switching back to feat/a restores feat/a's own draft without leaking feat/b or re-drafting.
    currentStatus = statusA
    receiveGitStatus(statusA)
    hook.rerender()
    await flushMicrotasks()

    expect(hostMock).toHaveBeenCalledTimes(2)
    expect(hook.current.form.title).toBe('Custom title A')
    expect(hook.current.form.body).toBe('Body for feat/a against main')
    expect(hook.current.drafted).toBe(true)

    // Changing base on feat/a regenerates only unedited fields on feat/a and does not touch feat/b.
    updatePullRequestForm(repo, 'feat/a', { base: 'dev' })
    await flushMicrotasks()

    expect(hostMock).toHaveBeenCalledTimes(3)
    expect(hook.current.form.title).toBe('Custom title A')
    expect(hook.current.form.body).toBe('Body for feat/a against dev')
    expect(hook.current.form.draftedFor).toBe(pullRequestDraftTarget('feat/a', 'dev'))
    expect(pullRequestFormOf(useGitStore.getState(), repo, 'feat/b')).toMatchObject({
      title: 'PR for feat/b -> main',
      body: 'Body for feat/b against main',
      base: null,
      draftedFor: pullRequestDraftTarget('feat/b', 'main'),
    })

    hook.unmount()
  })

  it('discards stale in-flight draft resolutions and errors after switching branches and allows clean re-draft on return', async () => {
    const repo = '/workspace/repo'
    const statusA = makePrStatus(repo, 'feat/a', { defaultBranch: 'main' })
    const statusB = makePrStatus(repo, 'feat/b', { defaultBranch: 'main' })
    receiveGitStatus(statusA)

    const reqA1 = deferred<{ title: string; body: string }>()
    const reqB = deferred<{ title: string; body: string }>()
    const reqA2 = deferred<{ title: string; body: string }>()
    const queue = [reqA1, reqB, reqA2]
    hostMock.mockImplementation(() => {
      const next = queue.shift()
      if (!next) throw new Error('unexpected extra git.pullRequestDraft call')
      return next.promise
    })

    let currentStatus = statusA
    const hook = mountHook(() => usePullRequestDraft(currentStatus, false))
    expect(hook.current.form.drafting).toBe(true)

    // Switch to feat/b while feat/a's draft request is still in flight.
    currentStatus = statusB
    receiveGitStatus(statusB)
    hook.rerender()

    expect(hook.current.form.drafting).toBe(true)
    expect(hook.current.form.title).toBe('')
    // feat/a's pristine in-flight slot was cleaned up so it will not stay stuck in drafting: true.
    expect(pullRequestFormOf(useGitStore.getState(), repo, 'feat/a')).toEqual(
      EMPTY_PULL_REQUEST_FORM,
    )

    // Late resolution from feat/a must be discarded and must never overwrite feat/b or poison feat/a.
    reqA1.resolve({ title: 'Stale A', body: 'Stale body A' })
    await flushMicrotasks()

    expect(hook.current.form.title).toBe('')
    expect(hook.current.form.body).toBe('')
    expect(hook.current.form.drafting).toBe(true)
    expect(pullRequestFormOf(useGitStore.getState(), repo, 'feat/a')).toEqual(
      EMPTY_PULL_REQUEST_FORM,
    )

    // feat/b's own draft lands cleanly.
    reqB.resolve({ title: 'Fresh B', body: 'Fresh body B' })
    await flushMicrotasks()

    expect(hook.current.form.title).toBe('Fresh B')
    expect(hook.current.form.body).toBe('Fresh body B')
    expect(hook.current.form.drafting).toBe(false)
    expect(hook.current.drafted).toBe(true)

    // Returning to feat/a starts a fresh draft cleanly instead of sticking on drafting: true.
    currentStatus = statusA
    receiveGitStatus(statusA)
    hook.rerender()
    expect(hook.current.form.drafting).toBe(true)

    reqA2.resolve({ title: 'Fresh A', body: 'Fresh body A' })
    await flushMicrotasks()

    expect(hook.current.form.title).toBe('Fresh A')
    expect(hook.current.form.body).toBe('Fresh body A')
    expect(hook.current.drafted).toBe(true)
    expect(hostMock).toHaveBeenCalledTimes(3)

    hook.unmount()
  })

  it('discards stale in-flight errors and protects a quick feat/a -> feat/b -> feat/a round-trip', async () => {
    const repo = '/workspace/repo'
    const statusA = makePrStatus(repo, 'feat/a', { defaultBranch: 'main' })
    const statusB = makePrStatus(repo, 'feat/b', { defaultBranch: 'main' })
    receiveGitStatus(statusA)

    const reqA1 = deferred<{ title: string; body: string }>()
    const reqA2 = deferred<{ title: string; body: string }>()
    const queue = [reqA1, reqA2]
    hostMock.mockImplementation(() => {
      const next = queue.shift()
      if (!next) throw new Error('unexpected extra git.pullRequestDraft call')
      return next.promise
    })

    // Start draft 1 on feat/a, user types a title before switching away.
    const p1 = requestPullRequestDraft(repo, 'feat/a', 'main')
    updatePullRequestForm(repo, 'feat/a', { title: 'Typed A', titleEdited: true })

    // Switch to feat/b (invalidates reqA1 while preserving Typed A) then immediately back to feat/a.
    receiveGitStatus(statusB)
    expect(pullRequestFormOf(useGitStore.getState(), repo, 'feat/a')).toMatchObject({
      title: 'Typed A',
      titleEdited: true,
      drafting: false,
      draftedFor: null,
    })

    receiveGitStatus(statusA)
    const p2 = requestPullRequestDraft(repo, 'feat/a', 'main')
    expect(pullRequestFormOf(useGitStore.getState(), repo, 'feat/a')).toMatchObject({
      title: 'Typed A',
      drafting: true,
      draftedFor: pullRequestDraftTarget('feat/a', 'main'),
    })

    // reqA1 fails late: must NOT set draftError or clear reqA2's active drafting state.
    reqA1.reject(new Error('old branch failure'))
    expect(await p1).toBe(false)
    expect(pullRequestFormOf(useGitStore.getState(), repo, 'feat/a')).toMatchObject({
      title: 'Typed A',
      drafting: true,
      draftError: null,
      draftedFor: pullRequestDraftTarget('feat/a', 'main'),
    })

    // reqA2 succeeds: preserves user's typed title and fills in body cleanly.
    reqA2.resolve({ title: 'Generated A', body: 'Fresh body A' })
    expect(await p2).toBe(true)
    expect(pullRequestFormOf(useGitStore.getState(), repo, 'feat/a')).toMatchObject({
      title: 'Typed A',
      body: 'Fresh body A',
      drafting: false,
      draftError: null,
    })
  })

  it('discards an in-flight draft when status switches to another branch without starting a new draft, and allows same-branch unmount completion', async () => {
    const repo = '/workspace/repo'
    const statusA = makePrStatus(repo, 'feat/a', { defaultBranch: 'main' })
    const statusMain = makePrStatus(repo, 'main', { defaultBranch: 'main' })
    receiveGitStatus(statusA)

    // 1. Direct status replacement (e.g. switching to default branch where no new draft starts).
    const reqStale = deferred<{ title: string; body: string }>()
    hostMock.mockImplementationOnce(() => reqStale.promise)
    const stalePromise = requestPullRequestDraft(repo, 'feat/a', 'main')
    useGitStore.setState((s) => ({ status: { ...s.status, [repo]: statusMain } }))

    reqStale.resolve({ title: 'Should discard', body: 'Should discard' })
    expect(await stalePromise).toBe(false)
    expect(pullRequestFormOf(useGitStore.getState(), repo, 'feat/a')).toEqual(
      EMPTY_PULL_REQUEST_FORM,
    )

    // 2. Staying on the same branch while leaving the PR tab still lets the draft land.
    receiveGitStatus(statusA)
    const reqSameBranch = deferred<{ title: string; body: string }>()
    hostMock.mockImplementationOnce(() => reqSameBranch.promise)

    const hook = mountHook(() => usePullRequestDraft(statusA, false))
    expect(hook.current.form.drafting).toBe(true)
    hook.unmount()

    reqSameBranch.resolve({ title: 'Background A', body: 'Ready on return' })
    await flushMicrotasks()

    expect(pullRequestFormOf(useGitStore.getState(), repo, 'feat/a')).toMatchObject({
      title: 'Background A',
      body: 'Ready on return',
      drafting: false,
      draftedFor: pullRequestDraftTarget('feat/a', 'main'),
    })
  })

  it('clears only the targeted branch on cancel/submit, discards late responses for cleared forms, and isolates remote hosts', async () => {
    const localRepo = '/workspace/shared'
    const remoteHostId = '0123456789abcdef0123456789abcdef'
    const remoteRepo = onHost(remoteHostId, '/workspace/shared')

    receiveGitStatus(makePrStatus(localRepo, 'feat/a'))
    receiveGitStatus(makePrStatus(remoteRepo, 'feat/a'))

    const localReq = deferred<{ title: string; body: string }>()
    const remoteReq = deferred<{ title: string; body: string }>()
    hostMock.mockImplementation((_method, params) => {
      const { projectPath } = params as { projectPath: string }
      return projectPath === localRepo ? localReq.promise : remoteReq.promise
    })

    // Local and remote drafts for the exact same raw path & branch run independently.
    const localDone = requestPullRequestDraft(localRepo, 'feat/a', 'main')
    const remoteDone = requestPullRequestDraft(remoteRepo, 'feat/a', 'main')

    localReq.resolve({ title: 'Local A', body: 'Local body' })
    remoteReq.resolve({ title: 'Remote A', body: 'Remote body' })
    expect(await localDone).toBe(true)
    expect(await remoteDone).toBe(true)

    expect(pullRequestFormOf(useGitStore.getState(), localRepo, 'feat/a').title).toBe('Local A')
    expect(pullRequestFormOf(useGitStore.getState(), remoteRepo, 'feat/a').title).toBe('Remote A')

    // Forgetting the remote host clears only the remote host's PR form, keeping local intact.
    forgetHostGit(remoteHostId)
    expect(pullRequestFormOf(useGitStore.getState(), remoteRepo, 'feat/a')).toEqual(
      EMPTY_PULL_REQUEST_FORM,
    )
    expect(pullRequestFormOf(useGitStore.getState(), localRepo, 'feat/a').title).toBe('Local A')

    // Clearing feat/b cancels an in-flight draft on feat/b without touching feat/a,
    // and allows feat/b to regenerate cleanly on next entry.
    receiveGitStatus(makePrStatus(localRepo, 'feat/b'))
    const reqB1 = deferred<{ title: string; body: string }>()
    const reqB2 = deferred<{ title: string; body: string }>()
    hostMock.mockImplementationOnce(() => reqB1.promise).mockImplementationOnce(() => reqB2.promise)

    const pB1 = requestPullRequestDraft(localRepo, 'feat/b', 'main')
    clearPullRequestForm(localRepo, 'feat/b')
    expect(pullRequestFormOf(useGitStore.getState(), localRepo, 'feat/b')).toEqual(
      EMPTY_PULL_REQUEST_FORM,
    )
    expect(pullRequestFormOf(useGitStore.getState(), localRepo, 'feat/a').title).toBe('Local A')

    // Late resolution for the cancelled feat/b draft must not resurrect it.
    reqB1.resolve({ title: 'Cancelled B', body: 'Should not appear' })
    expect(await pB1).toBe(false)
    expect(pullRequestFormOf(useGitStore.getState(), localRepo, 'feat/b')).toEqual(
      EMPTY_PULL_REQUEST_FORM,
    )

    // Opening feat/b again regenerates a fresh draft.
    const pB2 = requestPullRequestDraft(localRepo, 'feat/b', 'main')
    reqB2.resolve({ title: 'Regenerated B', body: 'Fresh body B' })
    expect(await pB2).toBe(true)
    expect(pullRequestFormOf(useGitStore.getState(), localRepo, 'feat/b')).toMatchObject({
      title: 'Regenerated B',
      body: 'Fresh body B',
      drafting: false,
    })
  })

  it('discards stale responses across rapid base switches main -> dev -> main on the same branch', async () => {
    const repo = '/workspace/repo'
    receiveGitStatus(makePrStatus(repo, 'feat/a', { defaultBranch: 'main' }))

    const reqMain1 = deferred<{ title: string; body: string }>()
    const reqDev = deferred<{ title: string; body: string }>()
    const reqMain2 = deferred<{ title: string; body: string }>()
    hostMock
      .mockImplementationOnce(() => reqMain1.promise)
      .mockImplementationOnce(() => reqDev.promise)
      .mockImplementationOnce(() => reqMain2.promise)

    const pMain1 = requestPullRequestDraft(repo, 'feat/a', 'main')
    const pDev = requestPullRequestDraft(repo, 'feat/a', 'dev')
    const pMain2 = requestPullRequestDraft(repo, 'feat/a', 'main')

    reqMain1.resolve({ title: 'Stale main 1', body: 'Old main' })
    reqDev.resolve({ title: 'Stale dev', body: 'Old dev' })
    expect(await pMain1).toBe(false)
    expect(await pDev).toBe(false)
    expect(pullRequestFormOf(useGitStore.getState(), repo, 'feat/a')).toMatchObject({
      title: '',
      body: '',
      drafting: true,
      draftedFor: pullRequestDraftTarget('feat/a', 'main'),
    })

    reqMain2.resolve({ title: 'Fresh main 2', body: 'Latest main' })
    expect(await pMain2).toBe(true)
    expect(pullRequestFormOf(useGitStore.getState(), repo, 'feat/a')).toMatchObject({
      title: 'Fresh main 2',
      body: 'Latest main',
      drafting: false,
      draftedFor: pullRequestDraftTarget('feat/a', 'main'),
    })
  })
})

describe('files left out of a commit (#10130)', () => {
  const app = changedFile('app.txt')
  const renamed = (path: string, oldPath: string): ChangedFile => ({
    ...changedFile(path, 'renamed'),
    oldPath,
  })
  const names = (files: readonly ChangedFile[], leftOut: readonly string[]): string[] =>
    tickedFiles(files, leftOut).map((file) => `${file.status} ${file.path}`)

  it.each([
    ['added', 'untracked'],
    ['untracked', 'added'],
    ['modified', 'typechange'],
    ['modified', 'deleted'],
  ] as const)('keeps a file left out when it goes from %s to %s', (from, to) => {
    const before = [app, changedFile('draft.txt', from)]
    const leftOut = toggled(before, [], before[1]!, false)
    const after = [app, changedFile('draft.txt', to)]
    const plan = planCommit({
      files: after,
      changesError: null,
      leftOut,
      message: 'fix: app',
      blocked: false,
      running: false,
    })
    expect(plan.paths).toEqual(['app.txt'])
    expect(toggled(after, leftOut, after[1]!, true)).toEqual([])
  })

  it('keeps the two entries of one path apart until they become one', () => {
    const pair = [changedFile('a', 'deleted'), changedFile('a', 'untracked')]
    for (const entry of pair) {
      const leftOut = toggled(pair, [], entry, false)
      expect(tickedFiles(pair, leftOut)).toEqual(pair.filter((file) => file !== entry))
      expect(followChanges(pair, leftOut)).toBe(leftOut)
      const merged = [changedFile('a')]
      expect(names(merged, leftOut)).toEqual([])
      expect(names(pair, followChanges(merged, leftOut))).toEqual([])
    }
  })

  it('follows a rename and its undoing', () => {
    const before = [app, changedFile('old')]
    const staged = [app, renamed('new', 'old')]
    const undone = [app, changedFile('old', 'deleted'), changedFile('new', 'untracked')]

    let leftOut: readonly string[] = toggled(before, [], before[1]!, false)
    for (const files of [staged, undone, staged]) {
      expect(names(files, leftOut)).toEqual(['modified app.txt'])
      leftOut = followChanges(files, leftOut)
    }
  })

  it('ticks a rename and a new file at its old path on their own', () => {
    const files = [renamed('new', 'old'), changedFile('old', 'untracked')]
    const all = leftOutExcept(files, [])
    expect(names(files, all)).toEqual([])
    expect(names(files, toggled(files, all, files[0]!, true))).toEqual(['renamed new'])
    expect(names(files, toggled(files, all, files[1]!, true))).toEqual(['untracked old'])
  })

  it('keeps what is left out after a commit of the rest', () => {
    const files = [app, changedFile('draft.txt', 'added')]
    const leftOut = toggled(files, [], files[1]!, false)
    expect(afterCommit(files, leftOut, ['app.txt'])).toEqual(leftOut)
    expect(afterCommit(files, leftOut, ['draft.txt'])).toEqual([])
  })

  it('commits only what was shown as ticked', () => {
    const shown = [app]
    const draft = changedFile('draft.txt', 'untracked')
    const ok = { kind: 'ok', paths: ['app.txt'] }
    expect(checkCommit(shown, [app, draft], ['draft.txt'])).toEqual(ok)
    // One that appeared since was not shown, so it stays out without stopping the commit.
    expect(checkCommit(shown, [app, draft], [])).toEqual(ok)

    const changed = { kind: 'changed' }
    expect(checkCommit(shown, [draft], [])).toEqual(changed)
    expect(checkCommit(shown, [app], ['app.txt'])).toEqual(changed)
    expect(checkCommit(shown, [changedFile('app.txt', 'conflicted')], [])).toEqual(changed)
    // Staged meanwhile, the new file and the deletion the user left out are one rename.
    expect(
      checkCommit([changedFile('new', 'untracked')], [renamed('new', 'old')], ['old']),
    ).toEqual(changed)
    expect(checkCommit([changedFile('new', 'untracked')], [renamed('new', 'old')], [])).toEqual(
      changed,
    )
    expect(
      checkCommit(
        [changedFile('new', 'untracked'), changedFile('old', 'deleted')],
        [renamed('new', 'old')],
        [],
      ),
    ).toEqual({ kind: 'ok', paths: ['new'] })
  })

  it('refuses a path with one entry ticked and one left out', () => {
    const pair = [changedFile('a', 'deleted'), changedFile('a', 'untracked')]
    const leftOut = toggled(pair, [], pair[0]!, false)
    expect(checkCommit(tickedFiles(pair, leftOut), pair, leftOut)).toEqual({
      kind: 'split',
      path: 'a',
    })
  })
})

describe('the steps from the default branch to a pull request (#10169)', () => {
  const repo = '/workspace/repo'
  const app = changedFile('app.txt')
  const lib = changedFile('lib.txt')
  const secret = changedFile('secret.txt', 'untracked')

  // The working tree, the branch and what the host was asked to write.
  let tree: ChangedFile[]
  let branch: string
  let writes: unknown[]
  let fails: string | null
  let onSwitch: () => void
  let progress: PrGuideProgress

  const statusNow = (): GitStatus => ({
    ...makeStatus(repo, { unstaged: tree.length }),
    head: { branch, oid: '1'.repeat(40), detached: false },
    push: {
      kind: 'remote',
      remote: 'origin',
      github: { owner: 'octo', repo: 'repo' },
      branch,
      setUpstream: branch !== 'main',
    },
  })

  const run = (leftOut: string[] = []) => {
    setLeftOut(repo, leftOut)
    return runPrGuide({
      status: statusNow(),
      branch: 'feat/a',
      message: 'feat: a',
      shown: { ticked: tickedFiles(tree, leftOut), leftOut },
      progress,
      onProgress: (next) => (progress = next),
      onStep: () => {},
      isAlive: () => true,
    })
  }

  beforeEach(() => {
    tree = [app, lib, secret]
    branch = 'main'
    writes = []
    fails = null
    onSwitch = () => {}
    progress = NO_PROGRESS
    useGitStore.setState({ status: {}, leftOut: {}, running: {}, failed: {} })
    hostMock.mockReset()
    hostMock.mockImplementation(async (method, params) => {
      if (method === 'git.changes') return tree
      if (method === 'git.status') return statusNow()
      if (method === 'git.currentPullRequest') return null
      if (method === fails) throw new Error(`${method} failed`)
      if (method === 'git.switchBranch') {
        branch = (params as { branch: string }).branch
        writes.push('switch')
        onSwitch()
      } else if (method === 'git.commitChanges') {
        const { paths } = params as { paths: string[] }
        tree = tree.filter((file) => !paths.includes(file.path))
        writes.push(paths)
      } else if (method === 'git.publishBranch') {
        writes.push('push')
      } else {
        throw new Error(`unexpected method: ${method}`)
      }
      return { status: statusNow(), log: '' }
    })
  })

  it('commits and pushes only the ticked files', async () => {
    expect(await run(['secret.txt'])).toMatchObject({ kind: 'done' })
    expect(writes).toEqual(['switch', ['app.txt', 'lib.txt'], 'push'])
    expect(tree).toEqual([secret])
    expect(useGitStore.getState().leftOut[repo]).toEqual(['secret.txt'])
  })

  it('writes nothing with no file ticked, or with files that changed since', async () => {
    const all = ['app.txt', 'lib.txt', 'secret.txt']
    expect(await run(all)).toMatchObject({ kind: 'failed', step: 'commit' })

    const shown = { ticked: [app, lib], leftOut: ['secret.txt'] }
    tree = [app, secret]
    const result = await runPrGuide({
      status: statusNow(),
      branch: 'feat/a',
      message: 'feat: a',
      shown,
      progress,
      onProgress: (next) => (progress = next),
      onStep: () => {},
      isAlive: () => true,
    })
    expect(result).toMatchObject({ kind: 'failed', step: 'commit' })
    expect(writes).toEqual([])
    // Nothing ran yet, so the next try takes what is ticked by then.
    expect(progress).toEqual(NO_PROGRESS)
  })

  it('checks the files again on the new branch', async () => {
    const added = changedFile('new', 'untracked')
    const old = changedFile('old', 'deleted')
    tree = [added, old]
    // Staged by a hook, the ticked file and the one left out became one rename.
    onSwitch = () => (tree = [{ ...changedFile('new', 'renamed'), oldPath: 'old' }])
    expect(await run(['old'])).toMatchObject({ kind: 'failed', step: 'commit' })
    expect(writes).toEqual(['switch'])

    // Undone, the retry goes on without a second branch and still leaves the file out.
    tree = [added, old]
    expect(await run()).toMatchObject({ kind: 'done' })
    expect(writes).toEqual(['switch', ['new'], 'push'])
  })

  it('keeps the first selection when the remaining steps are tried again', async () => {
    fails = 'git.commitChanges'
    expect(await run(['secret.txt'])).toMatchObject({ kind: 'failed', step: 'commit' })
    // One ticked file is gone, one is new, and the one left out was ticked meanwhile.
    tree = [app, secret, changedFile('later.txt', 'untracked')]
    fails = null
    expect(await run()).toMatchObject({ kind: 'done' })
    expect(writes).toEqual(['switch', ['app.txt'], 'push'])
  })

  it('makes no second commit when only the push is tried again', async () => {
    fails = 'git.publishBranch'
    expect(await run(['secret.txt'])).toMatchObject({ kind: 'failed', step: 'push' })
    tree = [app, secret]
    expect(guideCommits(statusNow(), progress)).toBe(false)
    fails = null
    expect(await run()).toMatchObject({ kind: 'done' })
    expect(writes).toEqual(['switch', ['app.txt', 'lib.txt'], 'push'])
  })

  it('adds no commit to a retry of a try that had none', async () => {
    tree = []
    fails = 'git.publishBranch'
    expect(await run()).toMatchObject({ kind: 'failed', step: 'push' })
    tree = [secret]
    fails = null
    expect(await run()).toMatchObject({ kind: 'done' })
    expect(writes).toEqual(['switch', 'push'])
  })

  it('forwards partial file selections and clears them after commit', async () => {
    const sentPartial: unknown[] = []
    const prevImpl = hostMock.getMockImplementation()!
    hostMock.mockImplementation(async (method, params) => {
      if (method === 'git.commitChanges') {
        sentPartial.push((params as { partialFiles?: unknown }).partialFiles)
      }
      return prevImpl(method, params)
    })

    const snapshot: DiffChangeSnapshot = {
      path: 'app.txt',
      oldPath: null,
      oldVersion: 'a'.repeat(64),
      newVersion: 'b'.repeat(64),
      changes: [
        { oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, contentHash: '1'.repeat(64) },
        { oldStart: 5, oldCount: 1, newStart: 5, newCount: 1, contentHash: '3'.repeat(64) },
      ],
    }
    useGitPartialSelectionStore.setState({ byProject: {} })
    toggleDiffChange(repo, snapshot, 1)

    expect(await run(['secret.txt'])).toMatchObject({ kind: 'done' })
    expect(sentPartial).toEqual([
      [
        {
          path: 'app.txt',
          oldPath: null,
          oldVersion: 'a'.repeat(64),
          newVersion: 'b'.repeat(64),
          changes: [snapshot.changes[0]],
        },
      ],
    ])
    expect(collectPartialFileCommits(repo, ['app.txt'])).toEqual([])
  })
})

describe('git partial selection store (#11097)', () => {
  const repo = '/workspace/partial-repo'
  const c1 = {
    oldStart: 1,
    oldCount: 1,
    newStart: 1,
    newCount: 1,
    contentHash: '1'.repeat(64),
  }
  const c2 = {
    oldStart: 6,
    oldCount: 1,
    newStart: 6,
    newCount: 1,
    contentHash: '3'.repeat(64),
  }
  const c3 = {
    oldStart: 12,
    oldCount: 1,
    newStart: 12,
    newCount: 1,
    contentHash: '5'.repeat(64),
  }
  const baseSnap: DiffChangeSnapshot = {
    path: 'src/app.ts',
    oldPath: null,
    oldVersion: 'a'.repeat(64),
    newVersion: 'b'.repeat(64),
    changes: [c1, c2, c3],
  }

  beforeEach(() => {
    useGitStore.setState({ status: {}, leftOut: {}, running: {}, failed: {} })
    useGitPartialSelectionStore.setState({ byProject: {} })
  })

  it('moves file to leftOut when unticking its last change and re-enables single change on tick', () => {
    toggleDiffChange(repo, baseSnap, 0)
    toggleDiffChange(repo, baseSnap, 2)
    expect(collectPartialFileCommits(repo, ['src/app.ts'])[0]?.changes).toEqual([c2])

    // Unticking the last remaining ticked change unticks the whole file in leftOut.
    toggleDiffChange(repo, baseSnap, 1)
    expect(useGitStore.getState().leftOut[repo]).toContain('src/app.ts')
    expect(collectPartialFileCommits(repo, ['src/app.ts'])).toEqual([])

    // Ticking one change inside an unticked file enables only that change.
    toggleDiffChange(repo, baseSnap, 1)
    expect(useGitStore.getState().leftOut[repo] ?? []).not.toContain('src/app.ts')
    expect(collectPartialFileCommits(repo, ['src/app.ts'])[0]?.changes).toEqual([c2])
  })

  it('keeps excluded changes across file edits and starts new changes ticked', () => {
    toggleDiffChange(repo, baseSnap, 1) // exclude c2
    const c4 = {
      oldStart: 20,
      oldCount: 0,
      newStart: 20,
      newCount: 2,
      contentHash: '7'.repeat(64),
    }
    syncDiffSnapshot(repo, {
      ...baseSnap,
      newVersion: 'c'.repeat(64),
      changes: [c1, c2, c3, c4],
    })
    const collected = collectPartialFileCommits(repo, ['src/app.ts'])
    expect(collected).toHaveLength(1)
    expect(collected[0]!.newVersion).toBe('c'.repeat(64))
    expect(collected[0]!.changes).toEqual([c1, c3, c4])
  })

  it('saves and restores partial selection across single-change revert and undo', () => {
    toggleDiffChange(repo, baseSnap, 2)
    const saved = snapshotFileSelection(repo, 'src/app.ts', null)
    clearAllPartialForProject(repo)
    expect(collectPartialFileCommits(repo, ['src/app.ts'])).toEqual([])

    restoreFileSelection(repo, 'src/app.ts', null, saved)
    expect(collectPartialFileCommits(repo, ['src/app.ts'])[0]?.changes).toEqual([c1, c2])

    prunePartialSelections(repo, [changedFile('other.ts')], [])
    expect(collectPartialFileCommits(repo, ['src/app.ts'])).toEqual([])
  })

  it('keeps an excluded later identical edit unticked when reverting an earlier identical edit (#11394)', async () => {
    const baseIni = [
      '[alpha]',
      'enabled=false',
      'alpha-end',
      '[beta]',
      'enabled=false',
      'beta-end',
      '[gamma]',
      'level=0',
      'gamma-end',
      '',
    ].join('\n')
    const allEditedIni = [
      '[alpha]',
      'enabled=true',
      'alpha-end',
      '[beta]',
      'enabled=true',
      'beta-end',
      '[gamma]',
      'level=1',
      'gamma-end',
      '',
    ].join('\n')
    const afterAlphaRevertIni = [
      '[alpha]',
      'enabled=false',
      'alpha-end',
      '[beta]',
      'enabled=true',
      'beta-end',
      '[gamma]',
      'level=1',
      'gamma-end',
      '',
    ].join('\n')
    const headVer = 'a'.repeat(64)
    const v1 = '1'.repeat(64)
    const v2 = '2'.repeat(64)

    const snap1 = buildSnapshotFromTexts('config.ini', baseIni, allEditedIni, headVer, v1)
    const snap2 = buildSnapshotFromTexts('config.ini', baseIni, afterAlphaRevertIni, headVer, v2)
    expect(snap1.changes).toHaveLength(3)
    expect(snap1.changes[0]!.contentHash).toBe(snap1.changes[1]!.contentHash)
    expect(snap2.changes).toHaveLength(2)

    // Untick beta (index 1); alpha (0) and gamma (2) remain ticked -> [true, false, true].
    toggleDiffChange(repo, snap1, 1)
    const saved = snapshotFileSelection(repo, 'config.ini', null, {
      snapshot: snap1,
      changeIndex: 0,
    })
    expect(saved.revertedChange?.revertedExcluded).toBe(false)

    // Begin revert of alpha (index 0): an in-flight background reconcile must not clobber beta.
    const token = beginRevertDiffChangeSelection(repo, 'config.ini', {
      oldVersion: headVer,
      fromNewVersion: v1,
      removedKey: saved.revertedChange!.revertedKey,
    })
    hostMock.mockImplementation(async () => {
      throw new Error('should not fetch while revert is in flight')
    })
    await reconcilePartialSelections(repo, [changedFile('config.ini')], ['config.ini'])
    expect(
      useGitPartialSelectionStore.getState().byProject[repo]?.['config.ini']?.excludedKeys,
    ).toEqual([`${snap1.changes[1]!.contentHash}:1`])

    // Host confirms post-revert version v2. Pre-effect display helper immediately shows beta excluded.
    completeRevertDiffChangeSelection(repo, 'config.ini', token, v2)
    const snap2Keys = [`${snap2.changes[0]!.contentHash}:0`, `${snap2.changes[1]!.contentHash}:0`]
    expect(
      resolveExcludedKeysForSnapshot(
        repo,
        snap2,
        snap2Keys,
        useGitPartialSelectionStore.getState().byProject[repo]?.['config.ini'] ?? null,
      ),
    ).toEqual([`${snap2.changes[0]!.contentHash}:0`])

    // Syncing the post-revert diff keeps beta unticked and leaves only gamma in the commit selection.
    syncDiffSnapshot(repo, snap2)
    const partial = collectPartialFileCommits(repo, ['config.ini'])
    expect(partial).toHaveLength(1)
    expect(partial[0]!.newVersion).toBe(v2)
    expect(partial[0]!.changes).toEqual([snap2.changes[1]])
  })

  it('preserves intervening checkbox toggles when undoing a single-change revert (#11396)', async () => {
    const baseIni = [
      '[alpha]',
      'enabled=false',
      'alpha-end',
      '[beta]',
      'enabled=false',
      'beta-end',
      '[gamma]',
      'level=0',
      'gamma-end',
      '',
    ].join('\n')
    const allEditedIni = [
      '[alpha]',
      'enabled=auto',
      'alpha-end',
      '[beta]',
      'enabled=true',
      'beta-end',
      '[gamma]',
      'level=1',
      'gamma-end',
      '',
    ].join('\n')
    const afterAlphaRevertIni = [
      '[alpha]',
      'enabled=false',
      'alpha-end',
      '[beta]',
      'enabled=true',
      'beta-end',
      '[gamma]',
      'level=1',
      'gamma-end',
      '',
    ].join('\n')
    const headVer = 'a'.repeat(64)
    const v1 = '1'.repeat(64)
    const v2 = '2'.repeat(64)

    const snap1 = buildSnapshotFromTexts('config.ini', baseIni, allEditedIni, headVer, v1)
    const snap2 = buildSnapshotFromTexts('config.ini', baseIni, afterAlphaRevertIni, headVer, v2)
    expect(snap1.changes).toHaveLength(3)
    expect(snap2.changes).toHaveLength(2)

    // Start with all three changes ticked, revert alpha, then untick gamma while Undo bar is open.
    const saved = snapshotFileSelection(repo, 'config.ini', null, {
      snapshot: snap1,
      changeIndex: 0,
    })
    const revertToken = beginRevertDiffChangeSelection(repo, 'config.ini', {
      oldVersion: headVer,
      fromNewVersion: v1,
      removedKey: saved.revertedChange!.revertedKey,
    })
    completeRevertDiffChangeSelection(repo, 'config.ini', revertToken, v2)
    syncDiffSnapshot(repo, snap2)

    toggleDiffChange(repo, snap2, 1) // untick gamma -> [true, false]
    expect(collectPartialFileCommits(repo, ['config.ini'])[0]?.changes).toEqual([snap2.changes[0]])

    // Begin Undo guard: background reconcile during undo RPC must not mutate selection.
    beginUndoRevertDiffChangeSelection(repo, 'config.ini')
    hostMock.mockImplementation(async () => {
      throw new Error('should not fetch while undo is in flight')
    })
    await reconcilePartialSelections(repo, [changedFile('config.ini')], ['config.ini'])

    // Undo restores alpha (ticked) while keeping gamma unticked -> [true, true, false].
    restoreFileSelection(repo, 'config.ini', null, saved)
    const partial = collectPartialFileCommits(repo, ['config.ini'])
    expect(partial).toHaveLength(1)
    expect(partial[0]!.newVersion).toBe(v1)
    expect(partial[0]!.changes).toEqual([snap1.changes[0], snap1.changes[1]])
  })

  it('merges identical-edit revert, intervening untick into leftOut, and undo (#11394 + #11396)', () => {
    const baseIni = [
      '[alpha]',
      'enabled=false',
      'alpha-end',
      '[beta]',
      'enabled=false',
      'beta-end',
      '[gamma]',
      'level=0',
      'gamma-end',
      '',
    ].join('\n')
    const allEditedIni = [
      '[alpha]',
      'enabled=true',
      'alpha-end',
      '[beta]',
      'enabled=true',
      'beta-end',
      '[gamma]',
      'level=1',
      'gamma-end',
      '',
    ].join('\n')
    const afterAlphaRevertIni = [
      '[alpha]',
      'enabled=false',
      'alpha-end',
      '[beta]',
      'enabled=true',
      'beta-end',
      '[gamma]',
      'level=1',
      'gamma-end',
      '',
    ].join('\n')
    const headVer = 'a'.repeat(64)
    const v1 = '1'.repeat(64)
    const v2 = '2'.repeat(64)

    const snap1 = buildSnapshotFromTexts('config.ini', baseIni, allEditedIni, headVer, v1)
    const snap2 = buildSnapshotFromTexts('config.ini', baseIni, afterAlphaRevertIni, headVer, v2)

    // Untick beta (identical to alpha), revert alpha -> beta stays unticked.
    toggleDiffChange(repo, snap1, 1)
    const saved = snapshotFileSelection(repo, 'config.ini', null, {
      snapshot: snap1,
      changeIndex: 0,
    })
    const revertToken = beginRevertDiffChangeSelection(repo, 'config.ini', {
      oldVersion: headVer,
      fromNewVersion: v1,
      removedKey: saved.revertedChange!.revertedKey,
    })
    completeRevertDiffChangeSelection(repo, 'config.ini', revertToken, v2)
    syncDiffSnapshot(repo, snap2)

    // Untick gamma too: all remaining changes are unticked so the file moves to leftOut.
    toggleDiffChange(repo, snap2, 1)
    expect(useGitStore.getState().leftOut[repo]).toContain('config.ini')

    // Click Undo: alpha returns ticked, file leaves leftOut, beta and gamma stay unticked.
    restoreFileSelection(repo, 'config.ini', null, saved)
    expect(useGitStore.getState().leftOut[repo] ?? []).not.toContain('config.ini')
    const partial = collectPartialFileCommits(repo, ['config.ini'])
    expect(partial).toHaveLength(1)
    expect(partial[0]!.changes).toEqual([snap1.changes[0]])

    // Cancelling a failed revert guard leaves no stuck state.
    const failedToken = beginRevertDiffChangeSelection(repo, 'config.ini', {
      oldVersion: headVer,
      fromNewVersion: v1,
      removedKey: saved.revertedChange!.revertedKey,
    })
    cancelRevertDiffChangeSelection(repo, 'config.ini', failedToken)
  })
})

function buildSnapshotFromTexts(
  path: string,
  oldText: string | null,
  newText: string | null,
  oldVersion: string | null,
  newVersion: string | null,
  oldPath: string | null = null,
): DiffChangeSnapshot {
  const parsed = parseDiffFromFile(
    oldText === null ? null : { name: path, contents: oldText },
    newText === null ? null : { name: path, contents: newText },
  )
  return {
    path,
    oldPath,
    oldVersion,
    newVersion,
    changes: extractDiffChangeRefs({
      oldLines: parsed.deletionLines,
      newLines: parsed.additionLines,
      hunks: parsed.hunks,
      isPartial: parsed.isPartial,
    }),
  }
}

describe('unmounted DiffPreview partial-selection reconciliation (#11555)', () => {
  const repo = '/workspace/unmounted-partial-repo'
  const oldVer = 'a'.repeat(64)
  const v1 = '1'.repeat(64)
  const v2 = '2'.repeat(64)
  const v3 = '3'.repeat(64)

  const baseText = [
    'const one = 1',
    'const pad1 = true',
    'const pad2 = true',
    'const pad3 = true',
    'const pad4 = true',
    'const two = 2',
    'const pad5 = true',
    'const pad6 = true',
    'const pad7 = true',
    'const pad8 = true',
    'const three = 3',
    '',
  ].join('\n')

  const v1Text = baseText
    .replace('const one = 1', 'const one = 10')
    .replace('const two = 2', 'const two = 20')

  // Disk edit while DiffPreview is unmounted: keeps excluded hunk 2 verbatim and adds hunk 3.
  const v2Text = v1Text.replace('const three = 3', 'const three = 30')

  // Disk edit that reverts the ticked hunk 1 so only the unticked hunk 2 remains.
  const onlyExcludedText = baseText.replace('const two = 2', 'const two = 20')

  beforeEach(() => {
    hostMock.mockReset()
    useGitStore.setState({ status: {}, leftOut: {}, running: {}, failed: {}, box: {} })
    useGitPartialSelectionStore.setState({ byProject: {} })
  })

  it('reconciles stale versions and preserves unticked hunks when edited with DiffPreview unmounted', async () => {
    const initial = buildSnapshotFromTexts('a.ts', baseText, v1Text, oldVer, v1)
    expect(initial.changes).toHaveLength(2)
    toggleDiffChange(repo, initial, 1) // untick hunk 2 (const two = 20)
    expect(collectPartialFileCommits(repo, ['a.ts'])[0]?.newVersion).toBe(v1)

    hostMock.mockImplementation(async (method) => {
      if (method === 'git.fileDiff') {
        return {
          path: 'a.ts',
          oldText: baseText,
          newText: v2Text,
          binary: false,
          tooLarge: false,
          oldVersion: oldVer,
          newVersion: v2,
        }
      }
      throw new Error(`unexpected method: ${method}`)
    })

    const outcome = await reconcilePartialSelections(repo, [changedFile('a.ts')], ['a.ts'])
    expect(outcome).toEqual({ reconciledPaths: ['a.ts'], movedToLeftOut: [], failedPaths: [] })

    const updated = collectPartialFileCommits(repo, ['a.ts'])
    expect(updated).toHaveLength(1)
    expect(updated[0]!.newVersion).toBe(v2)
    // Hunk 1 and newly added hunk 3 are ticked; hunk 2 remains unticked.
    expect(updated[0]!.changes).toHaveLength(2)
    expect(updated[0]!.changes.map((c) => c.contentHash)).not.toContain(
      initial.changes[1]!.contentHash,
    )
    expect(updated[0]!.changes[0]!.contentHash).toBe(initial.changes[0]!.contentHash)
  })

  it('moves file to leftOut when only unticked changes remain after an unmounted disk edit', async () => {
    const initial = buildSnapshotFromTexts('a.ts', baseText, v1Text, oldVer, v1)
    toggleDiffChange(repo, initial, 1) // untick hunk 2

    hostMock.mockImplementation(async (method) => {
      if (method === 'git.fileDiff') {
        return {
          path: 'a.ts',
          oldText: baseText,
          newText: onlyExcludedText,
          binary: false,
          tooLarge: false,
          oldVersion: oldVer,
          newVersion: v2,
        }
      }
      throw new Error(`unexpected method: ${method}`)
    })

    const outcome = await reconcilePartialSelections(repo, [changedFile('a.ts')], ['a.ts'])
    expect(outcome).toEqual({
      reconciledPaths: ['a.ts'],
      movedToLeftOut: ['a.ts'],
      failedPaths: [],
    })
    expect(collectPartialFileCommits(repo, ['a.ts'])).toEqual([])
    expect(useGitStore.getState().leftOut[repo]).toContain('a.ts')
  })

  it('clears stale partial selection when file becomes binary or too large, and keeps it on diff error', async () => {
    const initial = buildSnapshotFromTexts('a.ts', baseText, v1Text, oldVer, v1)
    toggleDiffChange(repo, initial, 1)

    hostMock.mockRejectedValueOnce(new Error('transient read error'))
    const failed = await reconcilePartialSelections(repo, [changedFile('a.ts')], ['a.ts'])
    expect(failed.failedPaths).toEqual(['a.ts'])
    expect(collectPartialFileCommits(repo, ['a.ts'])).toHaveLength(1)

    hostMock.mockResolvedValueOnce({
      path: 'a.ts',
      oldText: null,
      newText: null,
      binary: true,
      tooLarge: false,
      oldVersion: null,
      newVersion: null,
    })
    const cleared = await reconcilePartialSelections(repo, [changedFile('a.ts')], ['a.ts'])
    expect(cleared.reconciledPaths).toEqual(['a.ts'])
    expect(collectPartialFileCommits(repo, ['a.ts'])).toEqual([])
  })

  it('ignores out-of-order fileDiff responses superseded by a newer toggle', async () => {
    const initial = buildSnapshotFromTexts('a.ts', baseText, v1Text, oldVer, v1)
    toggleDiffChange(repo, initial, 1)

    const slowDiff = deferred<FileDiff>()
    hostMock.mockImplementation((method) => {
      if (method === 'git.fileDiff') return slowDiff.promise
      throw new Error(`unexpected method: ${method}`)
    })

    const pending = reconcilePartialSelections(repo, [changedFile('a.ts')], ['a.ts'])
    // User ticks hunk 2 back on while the older fileDiff is still in flight.
    toggleDiffChange(repo, initial, 1)
    expect(collectPartialFileCommits(repo, ['a.ts'])).toEqual([])

    slowDiff.resolve({
      path: 'a.ts',
      oldText: baseText,
      newText: v2Text,
      binary: false,
      tooLarge: false,
      oldVersion: oldVer,
      newVersion: v2,
    })
    await pending
    expect(collectPartialFileCommits(repo, ['a.ts'])).toEqual([])
  })

  it('reconciles stale unmounted partial selections for AI commit message and retries mid-flight conflict', async () => {
    const initial = buildSnapshotFromTexts('a.ts', baseText, v1Text, oldVer, v1)
    toggleDiffChange(repo, initial, 1)

    let diffVersion = v2
    let diffText = v2Text
    let commitMessageCalls = 0
    const sentVersions: (string | null)[] = []

    hostMock.mockImplementation(async (method, params) => {
      if (method === 'git.changes') return [changedFile('a.ts'), changedFile('b.ts')]
      if (method === 'git.fileDiff') {
        return {
          path: 'a.ts',
          oldText: baseText,
          newText: diffText,
          binary: false,
          tooLarge: false,
          oldVersion: oldVer,
          newVersion: diffVersion,
        }
      }
      if (method === 'git.commitMessage') {
        commitMessageCalls++
        const partial = (params as { partialFiles?: { newVersion: string | null }[] }).partialFiles
        sentVersions.push(partial?.[0]?.newVersion ?? null)
        // Simulate a concurrent edit right before the first commitMessage call.
        if (commitMessageCalls === 1) {
          diffVersion = v3
          diffText = v2Text.replace('const one = 10', 'const one = 100')
          throw Object.assign(new Error('a.ts changed on disk'), { code: 'conflict' })
        }
        return 'feat: update selected hunks'
      }
      throw new Error(`unexpected method: ${method}`)
    })

    const ok = await generateCommitMessage(repo, ['a.ts', 'b.ts'])
    expect(ok).toBe(true)
    expect(sentVersions).toEqual([v2, v3])
    expect(useGitStore.getState().box[repo]?.message).toBe('feat: update selected hunks')
    expect(collectPartialFileCommits(repo, ['a.ts'])[0]?.newVersion).toBe(v3)
  })

  it('reconciles a renamed partially-selected file when called with the new path', async () => {
    const initial = buildSnapshotFromTexts('old-a.ts', baseText, v1Text, oldVer, v1)
    toggleDiffChange(repo, initial, 1)

    hostMock.mockImplementation(async (method) => {
      if (method === 'git.fileDiff') {
        return {
          path: 'a.ts',
          oldText: baseText,
          newText: v2Text,
          binary: false,
          tooLarge: false,
          oldVersion: oldVer,
          newVersion: v2,
        }
      }
      throw new Error(`unexpected method: ${method}`)
    })

    const renamed: ChangedFile = {
      path: 'a.ts',
      oldPath: 'old-a.ts',
      status: 'renamed',
      insertions: 2,
      deletions: 1,
    }
    const outcome = await reconcilePartialSelections(repo, [renamed], ['a.ts'])
    expect(outcome).toEqual({ reconciledPaths: ['a.ts'], movedToLeftOut: [], failedPaths: [] })
    const collected = collectPartialFileCommits(repo, ['a.ts'])
    expect(collected).toHaveLength(1)
    expect(collected[0]!.oldPath).toBe('old-a.ts')
    expect(collected[0]!.newVersion).toBe(v2)
    expect(collected[0]!.changes).toHaveLength(2)
  })

  it('reconciles unmounted partial selections in runPrGuide instead of deadlocking on stale conflicts', async () => {
    const initial = buildSnapshotFromTexts('a.ts', baseText, v1Text, oldVer, v1)
    toggleDiffChange(repo, initial, 1)

    let branch = 'main'
    let tree: ChangedFile[] = [changedFile('a.ts'), changedFile('b.ts')]
    let diffVersion = v2
    let diffText = v2Text
    let commitAttempts = 0
    const sentVersions: (string | null)[] = []

    const statusNow = (): GitStatus => ({
      ...makeStatus(repo, { unstaged: tree.length }),
      head: { branch, oid: '1'.repeat(40), detached: false },
      defaultBranch: 'main',
      push: {
        kind: 'remote',
        remote: 'origin',
        github: { owner: 'octo', repo: 'repo' },
        branch,
        setUpstream: branch !== 'main',
      },
    })

    hostMock.mockImplementation(async (method, params) => {
      if (method === 'git.changes') return tree
      if (method === 'git.status') return statusNow()
      if (method === 'git.currentPullRequest') return null
      if (method === 'git.fileDiff') {
        return {
          path: 'a.ts',
          oldText: baseText,
          newText: diffText,
          binary: false,
          tooLarge: false,
          oldVersion: oldVer,
          newVersion: diffVersion,
        }
      }
      if (method === 'git.switchBranch') {
        branch = (params as { branch: string }).branch
        return { status: statusNow(), log: '' }
      }
      if (method === 'git.commitChanges') {
        commitAttempts++
        const partial = (params as { partialFiles?: { newVersion: string | null }[] }).partialFiles
        sentVersions.push(partial?.[0]?.newVersion ?? null)
        // First commit hits a mid-flight edit on disk; recovery reconciles to v3 so retry succeeds.
        if (commitAttempts === 1) {
          diffVersion = v3
          diffText = v2Text.replace('const one = 10', 'const one = 100')
          throw Object.assign(new Error('a.ts is stale'), { code: 'conflict' })
        }
        tree = []
        return { status: statusNow(), log: '' }
      }
      if (method === 'git.publishBranch') {
        return { status: statusNow(), log: '' }
      }
      throw new Error(`unexpected method: ${method}`)
    })

    let progress = NO_PROGRESS
    const run = () =>
      runPrGuide({
        status: statusNow(),
        branch: 'feat/reconcile',
        message: 'feat: reconcile partial selection',
        shown: { ticked: tree, leftOut: [] },
        progress,
        onProgress: (next) => (progress = next),
        onStep: () => {},
        isAlive: () => true,
      })

    const first = await run()
    expect(first).toMatchObject({ kind: 'failed', step: 'commit' })
    expect(sentVersions).toEqual([v2])
    // Recovery reconciled the unmounted partial selection to v3 before returning.
    expect(collectPartialFileCommits(repo, ['a.ts'])[0]?.newVersion).toBe(v3)

    const retry = await run()
    expect(retry).toMatchObject({ kind: 'done' })
    expect(sentVersions).toEqual([v2, v3])
    expect(collectPartialFileCommits(repo, ['a.ts'])).toEqual([])
  })
})

describe('generateCommitMessage with existing or cleared text (#11317)', () => {
  const repo = '/workspace/commit-message-repo'

  beforeEach(() => {
    hostMock.mockReset()
    useGitStore.setState({ status: {}, leftOut: {}, running: {}, failed: {}, box: {} })
    useGitPartialSelectionStore.setState({ byProject: {} })
  })

  it('writes the generated message when the box is empty, cleared after typing, or already has text', async () => {
    let generated = 'feat: first draft'
    hostMock.mockImplementation(async (method) => {
      if (method === 'git.changes') return [changedFile('a.ts')]
      if (method === 'git.commitMessage') return generated
      throw new Error(`unexpected method: ${method}`)
    })

    // 1. Empty box.
    expect(await generateCommitMessage(repo, ['a.ts'])).toBe(true)
    expect(useGitStore.getState().box[repo]).toMatchObject({
      message: 'feat: first draft',
      edited: false,
      writing: false,
      problem: null,
    })

    // 2. Typed text then deleted it all.
    editCommitBoxMessage(repo, 'temporary text')
    expect(useGitStore.getState().box[repo]?.edited).toBe(true)
    editCommitBoxMessage(repo, '')
    expect(useGitStore.getState().box[repo]?.edited).toBe(false)

    generated = 'feat: after clearing'
    expect(await generateCommitMessage(repo, ['a.ts'])).toBe(true)
    expect(useGitStore.getState().box[repo]).toMatchObject({
      message: 'feat: after clearing',
      edited: false,
      writing: false,
    })

    // 3. Text is still present in the box when AI write is triggered.
    editCommitBoxMessage(repo, 'manual wip note')
    expect(useGitStore.getState().box[repo]?.edited).toBe(true)

    generated = 'fix: replace existing text'
    expect(await generateCommitMessage(repo, ['a.ts'])).toBe(true)
    expect(useGitStore.getState().box[repo]).toMatchObject({
      message: 'fix: replace existing text',
      edited: false,
      amendHead: null,
      writing: false,
      problem: null,
    })
  })

  it('discards a late response if the box is edited while generation is in flight', async () => {
    const pending = deferred<string>()
    hostMock.mockImplementation(async (method) => {
      if (method === 'git.changes') return [changedFile('a.ts')]
      if (method === 'git.commitMessage') return pending.promise
      throw new Error(`unexpected method: ${method}`)
    })

    editCommitBoxMessage(repo, 'before')
    const run = generateCommitMessage(repo, ['a.ts'])
    await flushMicrotasks()
    editCommitBoxMessage(repo, 'typed during generation')
    pending.resolve('stale ai output')

    expect(await run).toBe(false)
    expect(useGitStore.getState().box[repo]).toMatchObject({
      message: 'typed during generation',
      edited: true,
      writing: false,
    })
  })

  it('preserves user-typed text and edited state when generation fails', async () => {
    hostMock.mockImplementation(async (method) => {
      if (method === 'git.changes') return [changedFile('a.ts')]
      if (method === 'git.commitMessage') throw new Error('model unavailable')
      throw new Error(`unexpected method: ${method}`)
    })

    editCommitBoxMessage(repo, 'keep my draft')
    expect(await generateCommitMessage(repo, ['a.ts'])).toBe(false)
    expect(useGitStore.getState().box[repo]).toMatchObject({
      message: 'keep my draft',
      edited: true,
      writing: false,
      problem: 'model unavailable',
    })
  })

  it('discards a late response if the box is reset by a commit while generation is in flight', async () => {
    const pending = deferred<string>()
    hostMock.mockImplementation(async (method) => {
      if (method === 'git.changes') return [changedFile('a.ts')]
      if (method === 'git.commitMessage') return pending.promise
      throw new Error(`unexpected method: ${method}`)
    })

    const run = generateCommitMessage(repo, ['a.ts'])
    await flushMicrotasks()
    updateCommitBox(repo, { ...EMPTY_BOX })
    pending.resolve('late ai output')

    expect(await run).toBe(false)
    expect(useGitStore.getState().box[repo]?.message).toBe('')
  })
})

it('gives the typed message back when Amend is left unedited (#14309)', async () => {
  const repo = '/workspace/amend-repo'
  hostMock.mockReset()
  hostMock.mockResolvedValue({ subject: 'last commit', body: '' })
  useGitStore.setState({ status: {}, box: {} })
  editCommitBoxMessage(repo, 'typed')
  setCommitAction(repo, 'amend')
  await loadAmendMessage(repo, 'a', { force: true })
  await loadAmendMessage(repo, 'a', { force: true })
  expect(useGitStore.getState().box[repo]?.message).toBe('last commit')
  leaveAmend(repo)
  leaveAmend(repo)
  expect(useGitStore.getState().box[repo]).toMatchObject({ message: 'typed', amendHead: null })
  await loadAmendMessage(repo, 'a', { force: true })
  editCommitBoxMessage(repo, 'edited')
  setCommitAction(repo, 'commit')
  editCommitBoxMessage(repo, '')
  expect(useGitStore.getState().box[repo]).toMatchObject({ amendHead: null, aside: null })
})

describe('useBranches cross-repository isolation (#10131)', () => {
  const repoA = '/workspace/repo-a'
  const repoB = '/workspace/repo-b'
  const listOf = (name: string): BranchList => ({
    branches: [{ name, oid: '1'.repeat(40), committedAt: null, current: false, worktree: null }],
    remoteBranches: [],
    remotes: [],
  })

  beforeEach(() => {
    hostMock.mockReset()
    useGitStore.setState({ status: {} })
    receiveGitStatus(makeStatus(repoA))
    receiveGitStatus(makeStatus(repoB))
  })

  it('drops the last repository at once and ignores its late answer', async () => {
    const answers: Record<string, ReturnType<typeof deferred<BranchList>>> = {
      [repoA]: deferred<BranchList>(),
      [repoB]: deferred<BranchList>(),
    }
    hostMock.mockImplementation((_method, params) => {
      return answers[(params as { projectPath: string }).projectPath]!.promise
    })
    let active = repoA
    let open = true
    const hook = mountHook(() => useBranches(active, open))
    answers[repoA]!.resolve(listOf('only-A'))
    await flushMicrotasks()
    expect(hook.current.data).toEqual(listOf('only-A'))

    active = repoB
    hook.rerender(undefined, { flushEffects: false })
    expect(hook.current).toEqual({ data: null, error: null, key: currentRepoKey(repoB) })
    hook.flushEffects()

    // Back in A and in B again, A's second answer comes last.
    const late = deferred<BranchList>()
    answers[repoA] = late
    active = repoA
    hook.rerender()
    active = repoB
    hook.rerender()
    answers[repoB]!.resolve(listOf('only-B'))
    await flushMicrotasks()
    late.resolve(listOf('late-A'))
    await flushMicrotasks()
    expect(hook.current.data).toEqual(listOf('only-B'))

    // Closed, the list waits for the next opening of the same repository.
    open = false
    hook.rerender()
    expect(hook.current.data).toEqual(listOf('only-B'))
    hook.unmount()
  })

  it('tells when the folder turned into another repository', () => {
    const before = currentRepoKey(repoA)
    receiveGitStatus(makeStatus(repoA, { repoRoot: `${repoA}/nested` }))
    expect(currentRepoKey(repoA)).not.toBe(before)
  })
})

describe('file diff cache byte budget (C10)', () => {
  const repo = '/workspace/diff-budget-repo'
  const makeDiff = (path: string, charCount: number) => ({
    path,
    oldText: 'a'.repeat(charCount),
    newText: 'b'.repeat(charCount),
    binary: false,
    tooLarge: false,
  })
  const makeFile = (
    path: string,
  ): Pick<ChangedFile, 'path' | 'oldPath' | 'status' | 'insertions' | 'deletions'> => ({
    path,
    oldPath: null,
    status: 'modified',
    insertions: 1,
    deletions: 1,
  })

  afterEach(() => {
    setMaxCachedDiffBytesForTests(null)
    clearFileDiffCache()
    clearCommitCaches()
    hostMock.mockReset()
  })

  it('evicts oldest diffs across working-tree and commit caches to stay within the combined byte cap', async () => {
    // Each diff has ~4000 UTF-16 chars (~8256 bytes); 20 KB budget holds at most 2 diffs.
    setMaxCachedDiffBytesForTests(20_000)
    hostMock.mockImplementation(async (_method, params) => {
      const { path } = params as { path: string }
      return makeDiff(path, 2_000)
    })

    await loadFileDiff(repo, makeFile('wt-1.ts'), 1)
    await loadFileDiff(repo, makeFile('wt-2.ts'), 1)
    expect(peekFileDiff(repo, makeFile('wt-1.ts'))).not.toBeNull()
    expect(peekFileDiff(repo, makeFile('wt-2.ts'))).not.toBeNull()
    expect(getCachedDiffBytesForTests()).toBeLessThanOrEqual(20_000)

    // Loading a commit diff pushes combined bytes over budget and evicts the oldest working-tree diff.
    await loadCommitFileDiff(repo, '1'.repeat(40), makeFile('commit-1.ts'))
    expect(getCachedDiffBytesForTests()).toBeLessThanOrEqual(20_000)
    expect(peekFileDiff(repo, makeFile('wt-1.ts'))).toBeNull()
    expect(peekFileDiff(repo, makeFile('wt-2.ts'))).not.toBeNull()

    // An oversized single diff resolves to its caller without evicting smaller cached entries.
    hostMock.mockImplementationOnce(async () => makeDiff('huge.ts', 20_000))
    const huge = await loadFileDiff(repo, makeFile('huge.ts'), 1)
    expect(huge.path).toBe('huge.ts')
    expect(peekFileDiff(repo, makeFile('huge.ts'))).toBeNull()
    expect(peekFileDiff(repo, makeFile('wt-2.ts'))).not.toBeNull()
    expect(getCachedDiffBytesForTests()).toBeLessThanOrEqual(20_000)
  })
})
