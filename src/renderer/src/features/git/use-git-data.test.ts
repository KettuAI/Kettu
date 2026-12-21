import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import type { ChangedFile, CommitDetails, GitStatus, StashEntry } from '@shared/git'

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
  hostAt: vi.fn(),
  errorCode: () => undefined,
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
  useFilesStore: (selector: (s: { diffs: Record<string, never> }) => unknown) =>
    selector({ diffs: {} }),
}))

import { onHost } from '@renderer/lib/host-paths'
import { receiveGitStatus, runGitOperation, setLeftOut, useGitStore } from '@renderer/stores/git'
import { planCommit, resolveChangesDisplay } from './pane/commit-selection'
import {
  changesRepoKey,
  clearChangesCache,
  clearCommitCaches,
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
})
