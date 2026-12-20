import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, ImportableSession, Project, SessionSummary } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'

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

interface HookInstance {
  cursor: number
  states: { value: unknown }[]
  refs: { current: unknown }[]
  memos: { deps: readonly unknown[] | undefined; value: unknown }[]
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

function mountHook<T>(renderFn: () => T) {
  const inst: HookInstance = {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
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
    rerender(nextRender?: () => T): T {
      if (nextRender) inst.renderFn = nextRender
      return runRender<T>(inst)
    },
    unmount(): void {
      inst.mounted = false
      for (const slot of inst.effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      inst.effects.length = 0
      inst.pendingEffects.length = 0
    },
  }
}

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
    useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
      const inst = activeInstance!
      const idx = inst.cursor++
      inst.stagedEffects.push({ idx, deps, create })
    },
  }
  return { ...api, default: api }
})

const hostMock = vi.fn()
const toastMock = vi.fn()
const upsertMock = vi.fn()
const openSessionMock = vi.fn()
const setViewStateMock = vi.fn()

let mockAgents: AgentStatus[] = []
let mockProjects: Project[] = []

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock('@renderer/lib/i18n', () => ({
  i18n: { t: (key: string) => key },
}))

vi.mock('zustand/react/shallow', () => ({
  useShallow: <T>(selector: T) => selector,
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}))

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/features/agents/readiness', () => ({
  readiness: () => ({ kind: 'ready' }),
}))

vi.mock('@renderer/stores/agents', () => ({
  agentsOn: () => ({
    order: mockAgents.map((a) => a.id),
    byId: Object.fromEntries(mockAgents.map((a) => [a.id, a])),
  }),
  usableAgents: (order: AgentId[], byId: Record<string, AgentStatus>) =>
    order.map((id) => byId[id]!).filter(Boolean),
  useAgentsStore: <T>(selector: (state: unknown) => T) => selector({}),
}))

vi.mock('@renderer/stores/projects', () => ({
  activeProjects: (projects: Project[]) => projects,
  useProjectsStore: <T>(selector: (state: { projects: Project[] }) => T) =>
    selector({ projects: mockProjects }),
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: {
    getState: () => ({
      upsert: (...args: unknown[]) => upsertMock(...args),
    }),
  },
}))

vi.mock('@renderer/stores/view', () => ({
  openSession: (...args: unknown[]) => openSessionMock(...args),
  useViewStore: {
    setState: (...args: unknown[]) => setViewStateMock(...args),
  },
}))

import {
  applySessionPage,
  emptyScopedLists,
  importableKeys,
  importKey,
  isSelectableForImport,
  pruneSelectedForAgent,
  selectedCountForAgent,
  selectedSessions,
  sessionListState,
  shownAgent,
  sourceCount,
} from './import-sessions-model'
import { useImportSessions } from './use-import-sessions'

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
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

function makeProject(path: string, name: string): Project {
  return {
    path,
    name,
    missing: false,
    lastOpenedAt: 1,
  }
}

function makeAgent(id: AgentId, name: string, listAllSessions = false): AgentStatus {
  return {
    id,
    name,
    disabled: false,
    capabilities: {
      listSessions: true,
      listAllSessions,
    },
  } as unknown as AgentStatus
}

function makeSession(
  acpSessionId: string,
  overrides: Partial<ImportableSession> = {},
): ImportableSession {
  return {
    acpSessionId,
    title: `Session ${acpSessionId}`,
    updatedAt: '2026-12-20T00:00:00.000Z',
    imported: false,
    ...overrides,
  }
}

function makeSummary(id: string, projectPath: string, agentId: AgentId = 'claude-code') {
  return {
    id,
    agentId,
    projectPath,
    title: `Imported ${id}`,
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
  } as unknown as SessionSummary
}

describe('import-sessions-model invariants (#7183, #7185)', () => {
  it('only reports empty state when sessions is empty AND nextCursor is null (#7183)', () => {
    const emptyWithCursor = {
      sessions: [],
      nextCursor: 'cursor-page-21',
      loading: false,
      error: null,
    }
    const emptyDone = {
      sessions: [],
      nextCursor: null,
      loading: false,
      error: null,
    }
    const emptyBlankCursor = {
      sessions: [],
      nextCursor: '',
      loading: false,
      error: null,
    }

    expect(sessionListState(emptyWithCursor, 0)).toBe('empty_more')
    expect(sessionListState(emptyDone, 0)).toBe('empty')
    expect(sessionListState(emptyBlankCursor, 0)).toBe('empty')
    expect(
      sessionListState({ sessions: [], nextCursor: null, loading: true, error: null }, 0),
    ).toBe('loading')

    // Agents with an empty batch but a continuation cursor must not be skipped as empty.
    expect(
      shownAgent(
        ['antigravity', 'codex'],
        { antigravity: emptyWithCursor, codex: emptyDone },
        null,
      ),
    ).toBe('antigravity')
    expect(
      shownAgent(
        ['antigravity', 'codex'],
        { antigravity: emptyDone, codex: emptyWithCursor },
        null,
      ),
    ).toBe('codex')

    expect(sourceCount('antigravity', emptyWithCursor, new Set())).toEqual({
      importable: 0,
      selected: 0,
      more: true,
      empty: false,
    })
    expect(sourceCount('antigravity', emptyDone, new Set())).toEqual({
      importable: 0,
      selected: 0,
      more: false,
      empty: true,
    })
  })

  it('shares isSelectableForImport across keys, counts, submission, and cross-scope syncing (#7185)', () => {
    const avail = makeSession('s-avail', { imported: false, held: false })
    const held = makeSession('s-held', { imported: false, held: true })
    const imported = makeSession('s-imported', { imported: true, held: false })

    expect(isSelectableForImport(avail)).toBe(true)
    expect(isSelectableForImport(held)).toBe(false)
    expect(isSelectableForImport(imported)).toBe(false)

    expect(importableKeys('claude-code', [avail, held, imported])).toEqual(['claude-code\ns-avail'])

    // Even if `selected` still holds all three keys and `all` scope lacks `held`,
    // neither selectedCountForAgent nor selectedSessions includes held or imported items.
    let scoped = emptyScopedLists()
    scoped = applySessionPage(
      scoped,
      'claude-code',
      'all',
      {
        sessions: [
          makeSession('s-avail', { imported: false }),
          makeSession('s-held', { imported: false }),
          makeSession('s-imported', { imported: true }),
        ],
        nextCursor: null,
      },
      false,
    )
    scoped = applySessionPage(
      scoped,
      'claude-code',
      'project',
      { sessions: [avail, held, imported], nextCursor: null },
      false,
    )

    // `project` scope's fresh `held: true` must also propagate to `all` scope.
    expect(scoped.all['claude-code']?.sessions.find((s) => s.acpSessionId === 's-held')?.held).toBe(
      true,
    )

    const staleSelected = new Set([
      importKey('claude-code', 's-avail'),
      importKey('claude-code', 's-held'),
      importKey('claude-code', 's-imported'),
    ])
    expect(selectedCountForAgent('claude-code', scoped, staleSelected)).toBe(1)
    expect(selectedSessions(['claude-code'], scoped, staleSelected)).toEqual([
      { agentId: 'claude-code', acpSessionId: 's-avail' },
    ])

    const pruned = pruneSelectedForAgent(
      staleSelected,
      'claude-code',
      [avail, held, imported],
      scoped,
      true,
    )
    expect(pruned.removed).toBe(2)
    expect([...pruned.selected]).toEqual(['claude-code\ns-avail'])
  })
})

describe('useImportSessions regressions (#7183, #7184, #7185)', () => {
  const projectA = makeProject('/projects/project-a', 'Project A')
  const projectB = makeProject('/projects/project-b', 'Project B')

  beforeEach(() => {
    hostMock.mockReset()
    toastMock.mockReset()
    upsertMock.mockReset()
    openSessionMock.mockReset()
    setViewStateMock.mockReset()
    mockAgents = [makeAgent('claude-code', 'Claude Code', true)]
    mockProjects = [projectA, projectB]
  })

  it('keeps nextCursor and allows fetching page 21+ when first 20 pages return empty (#7183)', async () => {
    mockAgents = [makeAgent('antigravity', 'Antigravity', false)]
    const page1To20 = deferred<{ sessions: ImportableSession[]; nextCursor: string | null }>()
    const page21To40 = deferred<{ sessions: ImportableSession[]; nextCursor: string | null }>()
    const page41 = deferred<{ sessions: ImportableSession[]; nextCursor: string | null }>()

    hostMock
      .mockImplementationOnce(() => page1To20.promise)
      .mockImplementationOnce(() => page21To40.promise)
      .mockImplementationOnce(() => page41.promise)

    const hook = mountHook(() =>
      useImportSessions({ project: projectA, open: true, onOpenChange: vi.fn() }),
    )

    expect(sessionListState(hook.current.shownList, hook.current.visibleSessions.length)).toBe(
      'loading',
    )

    // Batch 1 (pages 1..20): zero matches for this folder, non-null nextCursor for page 21.
    page1To20.resolve({ sessions: [], nextCursor: 'cursor-page-21' })
    await flushMicrotasks()

    expect(hook.current.shown).toBe('antigravity')
    expect(hook.current.shownList?.sessions).toEqual([])
    expect(hook.current.shownList?.nextCursor).toBe('cursor-page-21')
    expect(sessionListState(hook.current.shownList, hook.current.visibleSessions.length)).toBe(
      'empty_more',
    )

    // Clicking "Show older sessions" continues with cursor-page-21 -> still empty, cursor-page-41.
    hook.current.loadMore('antigravity', 'project', 'cursor-page-21')
    expect(hostMock).toHaveBeenLastCalledWith('agents.listSessions', {
      agentId: 'antigravity',
      projectPath: projectA.path,
      cursor: 'cursor-page-21',
    })
    expect(sessionListState(hook.current.shownList, hook.current.visibleSessions.length)).toBe(
      'loading',
    )

    page21To40.resolve({ sessions: [], nextCursor: 'cursor-page-41' })
    await flushMicrotasks()
    expect(hook.current.shownList?.nextCursor).toBe('cursor-page-41')
    expect(sessionListState(hook.current.shownList, hook.current.visibleSessions.length)).toBe(
      'empty_more',
    )

    // Next continuation hits a matching session on page 41.
    hook.current.loadMore('antigravity', 'project', 'cursor-page-41')
    page41.resolve({
      sessions: [makeSession('match-page-41', { cwd: projectA.path })],
      nextCursor: null,
    })
    await flushMicrotasks()

    expect(sessionListState(hook.current.shownList, hook.current.visibleSessions.length)).toBe(
      'ready',
    )
    expect(hook.current.visibleSessions.map((s) => s.acpSessionId)).toEqual(['match-page-41'])
    expect(hook.current.keys).toEqual(['antigravity\nmatch-page-41'])

    hook.unmount()
  })

  it('shows true empty state only when continuation reaches nextCursor === null (#7183)', async () => {
    mockAgents = [makeAgent('antigravity', 'Antigravity', false)]
    const batch1 = deferred<{ sessions: ImportableSession[]; nextCursor: string | null }>()
    const batch2 = deferred<{ sessions: ImportableSession[]; nextCursor: string | null }>()

    hostMock
      .mockImplementationOnce(() => batch1.promise)
      .mockImplementationOnce(() => batch2.promise)

    const hook = mountHook(() =>
      useImportSessions({ project: projectA, open: true, onOpenChange: vi.fn() }),
    )

    batch1.resolve({ sessions: [], nextCursor: 'cursor-page-21' })
    await flushMicrotasks()
    expect(sessionListState(hook.current.shownList, hook.current.visibleSessions.length)).toBe(
      'empty_more',
    )

    hook.current.loadMore('antigravity', 'project', 'cursor-page-21')
    batch2.resolve({ sessions: [], nextCursor: null })
    await flushMicrotasks()

    expect(hook.current.shownList?.nextCursor).toBeNull()
    expect(sessionListState(hook.current.shownList, hook.current.visibleSessions.length)).toBe(
      'empty',
    )

    hook.unmount()
  })

  it('ignores stale Project A fork resolution after cancel and opening Project B without closing B, navigating, or clobbering B busy state (#7184)', async () => {
    const forkA = deferred<SessionSummary>()
    const forkB = deferred<SessionSummary>()

    hostMock.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === 'agents.listSessions') {
        if (params.projectPath === projectA.path) {
          return Promise.resolve({
            sessions: [makeSession('held-a', { held: true })],
            nextCursor: null,
          })
        }
        return Promise.resolve({
          sessions: [makeSession('held-b', { held: true })],
          nextCursor: null,
        })
      }
      if (method === 'sessions.import' && params.fork === true) {
        return params.projectPath === projectA.path ? forkA.promise : forkB.promise
      }
      throw new Error(`Unexpected host call: ${method}`)
    })

    const onOpenChange = vi.fn()
    let currentProject = projectA
    let isOpen = true

    const hook = mountHook(() =>
      useImportSessions({ project: currentProject, open: isOpen, onOpenChange }),
    )
    await flushMicrotasks()

    // 1. Start Fork in Project A.
    const forkAPromise = hook.current.forkSession('claude-code', 'held-a')
    expect(hook.current.running).toBe(true)
    expect(hook.current.busy).toBe('claude-code\nheld-a')

    // 2. Click Cancel before Project A's fork finishes.
    hook.current.handleOpenChange(false)
    expect(onOpenChange).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
    isOpen = false
    hook.rerender()

    // 3. Immediately open import dialog in Project B.
    onOpenChange.mockClear()
    currentProject = projectB
    isOpen = true
    hook.rerender()
    await flushMicrotasks()

    expect(hook.current.targetProject.path).toBe(projectB.path)
    expect(hook.current.running).toBe(false)
    expect(hook.current.busy).toBeNull()

    // Start Project B's own fork so we can also prove A's late callback never clears B's busy state.
    const forkBPromise = hook.current.forkSession('claude-code', 'held-b')
    expect(hook.current.running).toBe(true)
    expect(hook.current.busy).toBe('claude-code\nheld-b')

    // 4. Project A's stale fork resolves late.
    const summaryA = makeSummary('session-copy-a', projectA.path)
    forkA.resolve(summaryA)
    await forkAPromise
    await flushMicrotasks()

    // Created session enters the global session store, but Project B's dialog stays open,
    // navigation does NOT jump to A, and Project B's busy/running state is untouched.
    expect(upsertMock).toHaveBeenCalledWith(summaryA)
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(openSessionMock).not.toHaveBeenCalled()
    expect(hook.current.running).toBe(true)
    expect(hook.current.busy).toBe('claude-code\nheld-b')
    expect(hook.current.failed).toEqual({})

    // 5. Project B's own fork still completes normally and navigates to B's copy.
    const summaryB = makeSummary('session-copy-b', projectB.path)
    forkB.resolve(summaryB)
    await forkBPromise
    await flushMicrotasks()

    expect(upsertMock).toHaveBeenCalledWith(summaryB)
    expect(onOpenChange).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(openSessionMock).toHaveBeenCalledWith(summaryB.id, summaryB.projectPath)
    expect(hook.current.running).toBe(false)
    expect(hook.current.busy).toBeNull()

    hook.unmount()
  })

  it('ignores stale Project A fork rejection after switching to Project B and does not leak errors or reset busy state (#7184)', async () => {
    const forkA = deferred<SessionSummary>()
    const importB = deferred<SessionSummary>()

    hostMock.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === 'agents.listSessions') {
        if (params.projectPath === projectA.path) {
          return Promise.resolve({
            sessions: [makeSession('held-a', { held: true })],
            nextCursor: null,
          })
        }
        return Promise.resolve({
          sessions: [makeSession('avail-b')],
          nextCursor: null,
        })
      }
      if (method === 'sessions.import') {
        return params.fork === true ? forkA.promise : importB.promise
      }
      throw new Error(`Unexpected host call: ${method}`)
    })

    const onOpenChange = vi.fn()
    let currentProject = projectA
    let isOpen = true

    const hook = mountHook(() =>
      useImportSessions({ project: currentProject, open: isOpen, onOpenChange }),
    )
    await flushMicrotasks()

    const forkAPromise = hook.current.forkSession('claude-code', 'held-a')
    hook.current.handleOpenChange(false)
    isOpen = false
    hook.rerender()

    onOpenChange.mockClear()
    currentProject = projectB
    isOpen = true
    hook.rerender()
    await flushMicrotasks()

    hook.current.selectKeys(['claude-code\navail-b'], true)
    const importBPromise = hook.current.importSelected()
    expect(hook.current.running).toBe(true)
    expect(hook.current.busy).toBe('claude-code\navail-b')

    // Stale fork from Project A rejects late.
    forkA.reject(new Error('Project A copy failed'))
    await forkAPromise
    await flushMicrotasks()

    expect(onOpenChange).not.toHaveBeenCalled()
    expect(openSessionMock).not.toHaveBeenCalled()
    expect(hook.current.failed).toEqual({})
    expect(hook.current.running).toBe(true)
    expect(hook.current.busy).toBe('claude-code\navail-b')

    importB.resolve(makeSummary('imported-b', projectB.path))
    await importBPromise
    await flushMicrotasks()
    expect(onOpenChange).toHaveBeenCalledWith(false)

    hook.unmount()
  })

  it('does not navigate when a cancelled fork resolves while no dialog is open or after reopening the same project (#7184)', async () => {
    const fork1 = deferred<SessionSummary>()
    hostMock.mockImplementation((method: string) => {
      if (method === 'agents.listSessions') {
        return Promise.resolve({
          sessions: [makeSession('held-a', { held: true })],
          nextCursor: null,
        })
      }
      if (method === 'sessions.import') return fork1.promise
      throw new Error(`Unexpected host call: ${method}`)
    })

    const onOpenChange = vi.fn()
    let isOpen = true
    const hook = mountHook(() =>
      useImportSessions({ project: projectA, open: isOpen, onOpenChange }),
    )
    await flushMicrotasks()

    const fork1Promise = hook.current.forkSession('claude-code', 'held-a')
    hook.current.handleOpenChange(false)
    isOpen = false
    hook.rerender()

    // Reopen the SAME Project A dialog.
    onOpenChange.mockClear()
    isOpen = true
    hook.rerender()
    await flushMicrotasks()

    const summaryA = makeSummary('late-copy-a', projectA.path)
    fork1.resolve(summaryA)
    await fork1Promise
    await flushMicrotasks()

    expect(upsertMock).toHaveBeenCalledWith(summaryA)
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(openSessionMock).not.toHaveBeenCalled()

    hook.unmount()
  })

  it('ignores stale fork completion after unmount and stale batch import callbacks after switching projects (#7184)', async () => {
    const forkUnmount = deferred<SessionSummary>()
    hostMock.mockImplementation((method: string) => {
      if (method === 'agents.listSessions') {
        return Promise.resolve({
          sessions: [makeSession('held-u', { held: true })],
          nextCursor: null,
        })
      }
      if (method === 'sessions.import') return forkUnmount.promise
      throw new Error(`Unexpected host call: ${method}`)
    })

    const onOpenChangeUnmount = vi.fn()
    const unmountHook = mountHook(() =>
      useImportSessions({ project: projectA, open: true, onOpenChange: onOpenChangeUnmount }),
    )
    await flushMicrotasks()

    const forkPromise = unmountHook.current.forkSession('claude-code', 'held-u')
    unmountHook.unmount()

    const summaryU = makeSummary('copy-after-unmount', projectA.path)
    forkUnmount.resolve(summaryU)
    await forkPromise
    await flushMicrotasks()

    expect(upsertMock).toHaveBeenCalledWith(summaryU)
    expect(onOpenChangeUnmount).not.toHaveBeenCalled()
    expect(openSessionMock).not.toHaveBeenCalled()

    // Batch import stale rejection from Project A must not leak into Project B either.
    hostMock.mockReset()
    upsertMock.mockReset()
    const batchA = deferred<SessionSummary>()
    hostMock.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === 'agents.listSessions') {
        return Promise.resolve({
          sessions: [makeSession(params.projectPath === projectA.path ? 'a-1' : 'b-1')],
          nextCursor: null,
        })
      }
      if (method === 'sessions.import') return batchA.promise
      throw new Error(`Unexpected host call: ${method}`)
    })

    const onOpenChange = vi.fn()
    let currentProject = projectA
    let isOpen = true
    const hook = mountHook(() =>
      useImportSessions({ project: currentProject, open: isOpen, onOpenChange }),
    )
    await flushMicrotasks()

    hook.current.selectKeys(['claude-code\na-1'], true)
    const batchPromise = hook.current.importSelected()
    hook.current.handleOpenChange(false)
    isOpen = false
    hook.rerender()

    onOpenChange.mockClear()
    currentProject = projectB
    isOpen = true
    hook.rerender()
    await flushMicrotasks()

    batchA.reject(new Error('Project A batch failed'))
    await batchPromise
    await flushMicrotasks()

    expect(onOpenChange).not.toHaveBeenCalled()
    expect(hook.current.failed).toEqual({})
    expect(hook.current.running).toBe(false)
    expect(hook.current.busy).toBeNull()

    hook.unmount()
  })

  it('prunes terminal-busy sessions from selection on retry/reload so count is 0 and busy items are never submitted (#7185)', async () => {
    const imported999 = Array.from({ length: 10 }, (_, idx) =>
      makeSession(`already-${idx}`, { imported: true }),
    )
    let page1Call = 0
    hostMock.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === 'agents.listSessions') {
        if (params.cursor === 'page-2') {
          return Promise.reject(new Error('network blip'))
        }
        page1Call += 1
        if (page1Call === 1) {
          return Promise.resolve({
            sessions: [...imported999, makeSession('s-target', { imported: false, held: false })],
            nextCursor: 'page-2',
          })
        }
        // Retry refreshes page 1: `s-target` is now held by a terminal.
        return Promise.resolve({
          sessions: [...imported999, makeSession('s-target', { imported: false, held: true })],
          nextCursor: 'page-2',
        })
      }
      throw new Error(`Unexpected host call: ${method}`)
    })

    const hook = mountHook(() =>
      useImportSessions({ project: projectA, open: true, onOpenChange: vi.fn() }),
    )
    await flushMicrotasks()

    // Select the only available session on page 1.
    expect(hook.current.keys).toEqual(['claude-code\ns-target'])
    hook.current.selectKeys(['claude-code\ns-target'], true)
    expect(hook.current.toImport).toEqual([{ agentId: 'claude-code', acpSessionId: 's-target' }])
    expect(
      selectedCountForAgent('claude-code', hook.current.scopedLists, hook.current.selected),
    ).toBe(1)

    // Trigger page 2 failure, then click Retry (reload page 1).
    hook.current.loadMore('claude-code', 'project', 'page-2')
    await flushMicrotasks()
    expect(hook.current.shownList?.error).toBe('network blip')

    hook.current.reload('claude-code', 'project')
    await flushMicrotasks()

    // Checkbox count, selected Set, per-agent count, sourceCount, and batch submission all drop to 0.
    expect(hook.current.keys).toEqual([])
    expect(hook.current.selected.size).toBe(0)
    expect(
      selectedCountForAgent('claude-code', hook.current.scopedLists, hook.current.selected),
    ).toBe(0)
    expect(sourceCount('claude-code', hook.current.shownList, hook.current.selected, 0)).toEqual({
      importable: 0,
      selected: 0,
      more: true,
      empty: false,
    })
    expect(hook.current.toImport).toEqual([])
    expect(toastMock).toHaveBeenCalledWith('import.selectionPruned:{"count":1}', undefined, {
      tone: 'info',
    })

    // Calling importSelected must be a complete no-op (never submits the held item).
    const callsBefore = hostMock.mock.calls.length
    await hook.current.importSelected()
    expect(hostMock.mock.calls.length).toBe(callsBefore)

    hook.unmount()
  })

  it('keeps still-selectable sessions and other agents intact while pruning newly busy or imported items on reload (#7185)', async () => {
    mockAgents = [makeAgent('claude-code', 'Claude Code', true), makeAgent('codex', 'Codex', false)]
    let claudeLoads = 0
    const importedCalls: Array<Record<string, unknown>> = []

    hostMock.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === 'agents.listSessions') {
        if (params.agentId === 'codex') {
          return Promise.resolve({
            sessions: [makeSession('codex-1')],
            nextCursor: null,
          })
        }
        claudeLoads += 1
        if (claudeLoads === 1) {
          return Promise.resolve({
            sessions: [
              makeSession('c-keep', { imported: false, held: false }),
              makeSession('c-busy', { imported: false, held: false }),
              makeSession('c-imported', { imported: false, held: false }),
            ],
            nextCursor: null,
          })
        }
        return Promise.resolve({
          sessions: [
            makeSession('c-keep', { imported: false, held: false }),
            makeSession('c-busy', { imported: false, held: true }),
            makeSession('c-imported', { imported: true, held: false }),
          ],
          nextCursor: null,
        })
      }
      if (method === 'sessions.import') {
        importedCalls.push(params)
        return Promise.resolve(
          makeSummary(
            `ok-${String(params.acpSessionId)}`,
            projectA.path,
            params.agentId as AgentId,
          ),
        )
      }
      throw new Error(`Unexpected host call: ${method}`)
    })

    const hook = mountHook(() =>
      useImportSessions({ project: projectA, open: true, onOpenChange: vi.fn() }),
    )
    await flushMicrotasks()

    hook.current.selectKeys(
      ['claude-code\nc-keep', 'claude-code\nc-busy', 'claude-code\nc-imported', 'codex\ncodex-1'],
      true,
    )
    expect(hook.current.toImport).toHaveLength(4)

    // Reload Claude Code only: c-busy becomes held, c-imported becomes imported, c-keep & codex-1 stay selectable.
    hook.current.reload('claude-code', 'project')
    await flushMicrotasks()

    expect([...hook.current.selected].sort()).toEqual(['claude-code\nc-keep', 'codex\ncodex-1'])
    expect(hook.current.toImport).toEqual([
      { agentId: 'claude-code', acpSessionId: 'c-keep' },
      { agentId: 'codex', acpSessionId: 'codex-1' },
    ])
    expect(toastMock).toHaveBeenCalledWith('import.selectionPruned:{"count":2}', undefined, {
      tone: 'info',
    })

    await hook.current.importSelected()
    expect(importedCalls.map((c) => `${String(c.agentId)}:${String(c.acpSessionId)}`)).toEqual([
      'claude-code:c-keep',
      'codex:codex-1',
    ])

    hook.unmount()
  })

  it('prunes orphaned page-2 selection on page-1 retry so later pagination does not resurrect it (#7185)', async () => {
    hostMock.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === 'agents.listSessions') {
        if (params.cursor === 'page-2') {
          return Promise.resolve({
            sessions: [makeSession('s-page-2')],
            nextCursor: 'page-3',
          })
        }
        if (params.cursor === 'page-3') {
          return Promise.reject(new Error('timeout'))
        }
        return Promise.resolve({
          sessions: [makeSession('s-page-1')],
          nextCursor: 'page-2',
        })
      }
      throw new Error(`Unexpected host call: ${method}`)
    })

    const hook = mountHook(() =>
      useImportSessions({ project: projectA, open: true, onOpenChange: vi.fn() }),
    )
    await flushMicrotasks()

    hook.current.loadMore('claude-code', 'project', 'page-2')
    await flushMicrotasks()
    hook.current.selectKeys(['claude-code\ns-page-2'], true)
    expect(hook.current.toImport).toEqual([{ agentId: 'claude-code', acpSessionId: 's-page-2' }])

    // Page 3 fails -> retry reloads page 1 (which does not include s-page-2).
    hook.current.loadMore('claude-code', 'project', 'page-3')
    await flushMicrotasks()
    hook.current.reload('claude-code', 'project')
    await flushMicrotasks()

    expect(hook.current.selected.size).toBe(0)
    expect(hook.current.toImport).toEqual([])

    // Loading page 2 again must NOT silently re-check s-page-2.
    hook.current.loadMore('claude-code', 'project', 'page-2')
    await flushMicrotasks()
    expect(hook.current.selected.has('claude-code\ns-page-2')).toBe(false)
    expect(hook.current.toImport).toEqual([])

    hook.unmount()
  })

  it('syncs newly terminal-busy status across project and all scopes on reload so held sessions cannot leak from all scope (#7185)', async () => {
    let projectLoads = 0
    hostMock.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === 'agents.listSessions') {
        if (params.allFolders === true) {
          // Host skips per-session terminal-hold checks in all-folders mode (`held` omitted).
          return Promise.resolve({
            sessions: [
              makeSession('s-shared', { imported: false, cwd: projectA.path }),
              makeSession('s-other-folder', { imported: false, cwd: '/projects/elsewhere' }),
            ],
            nextCursor: null,
          })
        }
        projectLoads += 1
        return Promise.resolve({
          sessions: [
            makeSession('s-shared', {
              imported: false,
              held: projectLoads > 1,
              cwd: projectA.path,
            }),
          ],
          nextCursor: null,
        })
      }
      throw new Error(`Unexpected host call: ${method}`)
    })

    const hook = mountHook(() =>
      useImportSessions({ project: projectA, open: true, onOpenChange: vi.fn() }),
    )
    await flushMicrotasks()

    // Switch to all folders so both scopes have `s-shared`, select both items, then return to project.
    hook.current.changeScope('claude-code', 'all')
    await flushMicrotasks()
    hook.current.selectKeys(['claude-code\ns-shared', 'claude-code\ns-other-folder'], true)
    expect(hook.current.toImport).toHaveLength(2)

    hook.current.changeScope('claude-code', 'project')
    hook.current.reload('claude-code', 'project')
    await flushMicrotasks()

    // `s-shared` became held in project scope: pruned from selection AND synced to all scope,
    // while `s-other-folder` from all scope remains selected.
    expect([...hook.current.selected]).toEqual(['claude-code\ns-other-folder'])
    expect(hook.current.toImport).toEqual([
      { agentId: 'claude-code', acpSessionId: 's-other-folder' },
    ])
    expect(
      hook.current.scopedLists.all['claude-code']?.sessions.find(
        (s) => s.acpSessionId === 's-shared',
      )?.held,
    ).toBe(true)

    hook.unmount()
  })
})
