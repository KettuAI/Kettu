import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import type { AgentStatus, Project, SessionSummary } from '@shared/agent-host'
import type { HarnessId } from '@shared/agents'
import type {
  DiscoveredImportProject,
  DiscoveredImportSession,
  DiscoverImportableResult,
  SessionImportBatchResult,
  SessionImportPreview,
} from '@shared/session-import'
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
  callbacks: { deps: readonly unknown[] | undefined; fn: unknown }[]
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
    callbacks: [],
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
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T => {
      const inst = activeInstance!
      const idx = inst.cursor++
      const prev = inst.callbacks[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.callbacks[idx] = { deps, fn }
        return fn
      }
      return prev.fn as T
    },
    useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
      const inst = activeInstance!
      const idx = inst.cursor++
      inst.stagedEffects.push({ idx, deps, create })
    },
    useSyncExternalStore: <T>(
      subscribe: (onChange: () => void) => () => void,
      getSnapshot: () => T,
    ): T => {
      const inst = activeInstance!
      const idx = inst.cursor++
      const value = getSnapshot()
      const slot = (inst.refs[idx] ??= { current: undefined })
      slot.current = value
      inst.stagedEffects.push({
        idx,
        deps: [subscribe],
        create: () =>
          subscribe(() => {
            if (inst.mounted && !inst.rendering && !Object.is(getSnapshot(), slot.current)) {
              runRender(inst)
            }
          }),
      })
      return value
    },
  }
  return { ...api, default: api }
})

// The stores the hook reads must run on the React above too.
vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla')
  const { useSyncExternalStore } = await import('react')
  const create = () => (init: StateCreator<object>) => {
    const api = createStore(init)
    const useStore = <T>(selector: (state: object) => T): T =>
      useSyncExternalStore(api.subscribe, () => selector(api.getState()))
    return Object.assign(useStore, api)
  }
  return { create }
})

const hostAtMock = vi.fn()
const toastMock = vi.fn()
const eventToastMock = vi.fn()
const upsertMock = vi.fn()
const openSessionMock = vi.fn()
const openSettingsMock = vi.fn()
const closeSettingsMock = vi.fn()
const setViewStateMock = vi.fn()
const refreshAgentsMock = vi.fn(() => Promise.resolve())
const loadProjectsMock = vi.fn(() => Promise.resolve())
const setAllProjectsMock = vi.fn()
const openProjectDialogMock = vi.fn()
const askHostPathMock = vi.fn()

let mockAgents: AgentStatus[] = []
let mockProjects: Project[] = []

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock('@renderer/lib/i18n', () => ({
  i18n: {
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  },
}))

vi.mock('@renderer/components/refresh', () => ({
  useRefresh: () => ({
    phase: 'idle',
    run: <T>(fn: () => Promise<T>) => fn(),
  }),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
  eventToast: (...args: unknown[]) => eventToastMock(...args),
}))

vi.mock('@renderer/lib/host', () => ({
  hostAt: (...args: unknown[]) => hostAtMock(...args),
  errorCode: (error: unknown) => (error as { code?: string } | null)?.code ?? null,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/lib/platform', () => ({
  isWeb: false,
  isMac: true,
}))

vi.mock('@renderer/web/host-path', () => ({
  homeStart: () => '/Users/demo',
}))

vi.mock('@renderer/web/host-path-request', () => ({
  askHostPath: (...args: unknown[]) => askHostPathMock(...args),
}))

vi.mock('@renderer/features/agents/readiness', () => ({
  readiness: () => ({ kind: 'ready' }),
}))

vi.mock('@renderer/stores/agents', () => ({
  AGENT_NAMES: {
    'claude-code': 'Claude Code',
    codex: 'Codex',
    opencode: 'OpenCode',
    zcode: 'ZCode',
    pi: 'Pi',
  },
  agentsOn: () => ({
    order: mockAgents.map((a) => a.id),
    byId: Object.fromEntries(mockAgents.map((a) => [a.id, a])),
  }),
  menuAgents: (order: AgentId[], byId: Record<string, AgentStatus>) =>
    order.map((id) => byId[id]!).filter(Boolean),
  usableAgents: (order: AgentId[], byId: Record<string, AgentStatus>) =>
    order.map((id) => byId[id]!).filter(Boolean),
  useAgentsStore: Object.assign(
    <T>(selector: (state: unknown) => T) =>
      selector({
        order: mockAgents.map((a) => a.id),
        byId: Object.fromEntries(mockAgents.map((a) => [a.id, a])),
        hosts: {},
      }),
    {
      getState: () => ({
        refresh: () => refreshAgentsMock(),
      }),
    },
  ),
}))

vi.mock('@renderer/stores/hosts', () => ({
  useHostsStore: <T>(selector: (state: { status: null }) => T) => selector({ status: null }),
}))

vi.mock('@renderer/stores/projects', () => ({
  activeProjects: (projects: Project[]) => projects,
  useProjectsStore: Object.assign(
    <T>(selector: (state: { projects: Project[] }) => T) => selector({ projects: mockProjects }),
    {
      getState: () => ({
        refresh: () => loadProjectsMock(),
        setAll: (...args: unknown[]) => setAllProjectsMock(...args),
      }),
    },
  ),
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
  openSettings: (...args: unknown[]) => openSettingsMock(...args),
  closeSettings: (...args: unknown[]) => closeSettingsMock(...args),
  useViewStore: {
    setState: (...args: unknown[]) => setViewStateMock(...args),
    getState: () => ({ projectPath: mockProjects[0]?.path ?? null }),
  },
}))

import { useImportBatchStore } from '@renderer/stores/import-batch'
import {
  SESSION_IMPORT_OPEN_EVENT,
  closeSessionImportDialog,
  installSessionImportEventBridge,
  openSessionImportDialog,
  registerDefaultImportProjectReader,
  useSessionImportStore,
} from '@renderer/stores/session-import'
import {
  computeHarnessChips,
  foldEarlierVersions,
  countUnaddedSelectedProjects,
  filterDiscoveredSessions,
  groupDiscoveredByProject,
  isSessionPickable,
  matchesImportSearch,
  resolveImportDialogViewState,
  selectRowRange,
  splitInlineCode,
  toggleRowSelection,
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
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

function makeProject(path: string, name: string): Project {
  return {
    path,
    name,
    missing: false,
    lastOpenedAt: 1,
  }
}

function makeAgent(id: AgentId, name: string): AgentStatus {
  return {
    id,
    name,
    harnessId: id.split('~')[0] as HarnessId,
    disabled: false,
    capabilities: {
      listSessions: true,
      listAllSessions: true,
    },
  } as unknown as AgentStatus
}

function makeDiscovered(
  acpSessionId: string,
  overrides: Partial<DiscoveredImportSession> = {},
): DiscoveredImportSession {
  const harnessId = overrides.harnessId ?? 'claude-code'
  return {
    dedupeKey: `${harnessId}\0\0${acpSessionId}`,
    harnessId,
    agentId: overrides.agentId !== undefined ? overrides.agentId : harnessId,
    acpSessionId,
    remoteSessionId: null,
    title: `Session ${acpSessionId}`,
    firstPrompt: `Prompt for ${acpSessionId}`,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    model: 'Opus 4.5',
    messageCount: 10,
    cwd: '/projects/kettu',
    cwdExists: true,
    attributedProjectPath: '/projects/kettu',
    worktreePath: null,
    worktreeBranch: null,
    externalWorktree: false,
    configDir: '~/.claude',
    canonicalConfigDir: '/Users/demo/.claude',
    unregisteredConfigDir: false,
    canRegisterConfigDir: false,
    tier: 'native',
    historyInOriginalTool: false,
    channel: 'disk',
    cache: null,
    held: false,
    imported: false,
    importedSessionId: null,
    importedProjectPath: null,
    ...overrides,
  }
}

function makePreview(session: DiscoveredImportSession): SessionImportPreview {
  return {
    dedupeKey: session.dedupeKey,
    harnessId: session.harnessId,
    agentId: session.agentId,
    nativeSessionId: session.acpSessionId,
    title: session.title,
    firstPrompt: session.firstPrompt,
    latestReply: 'Updated `refreshInFlight` single-flight queue in `auth/client.ts`.',
    recentTurns: [],
    turnCount: 11,
    messageCount: 22,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    model: session.model,
    cwd: session.cwd,
    cwdExists: session.cwdExists,
    attributedProjectPath: session.attributedProjectPath,
    worktreePath: session.worktreePath,
    worktreeBranch: session.worktreeBranch,
    externalWorktree: session.externalWorktree,
    configDir: session.configDir,
    unregisteredConfigDir: session.unregisteredConfigDir,
    canRegisterConfigDir: session.canRegisterConfigDir,
    suggestedAgentName: session.suggestedAgentName,
    tier: session.tier,
    historyInOriginalTool: session.historyInOriginalTool,
    remoteSessionId: session.remoteSessionId ?? null,
    cache: session.cache ?? null,
    held: session.held === true,
    imported: session.imported,
    importedSessionId: session.importedSessionId ?? null,
    importedProjectPath: session.importedProjectPath ?? null,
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

describe('import-sessions-model 2.0 invariants (#8560)', () => {
  const kettuProject = makeProject('/projects/kettu', 'kettu')

  it('excludes terminal-held, already-imported, and unregistered profiles from regular pickability', () => {
    const pickable = makeDiscovered('s1')
    const held = makeDiscovered('s2', { held: true })
    const imported = makeDiscovered('s3', { imported: true })
    const unreg = makeDiscovered('s4', {
      agentId: null,
      unregisteredConfigDir: true,
      canRegisterConfigDir: true,
    })

    expect(isSessionPickable(pickable)).toBe(true)
    expect(isSessionPickable(held)).toBe(false)
    expect(isSessionPickable(imported)).toBe(false)
    expect(isSessionPickable(unreg)).toBe(false)
  })

  it('supports unified search and pasted CLI resume commands across harnesses', () => {
    const claude = makeDiscovered('sess-oauth-991', {
      harnessId: 'claude-code',
      title: 'Refactor OAuth token refresh',
      worktreeBranch: 'feat/oauth',
    })
    const codex = makeDiscovered('cx-4412', {
      harnessId: 'codex',
      title: 'Fix prompt cache drop',
      worktreeBranch: 'fix/cache',
    })

    expect(matchesImportSearch(claude, 'claude --resume sess-oauth-991')).toBe(true)
    expect(matchesImportSearch(codex, 'claude --resume sess-oauth-991')).toBe(false)
    expect(matchesImportSearch(codex, 'codex resume cx-4412')).toBe(true)
    expect(matchesImportSearch(claude, 'feat/oauth')).toBe(true)
    expect(matchesImportSearch(codex, 'codex cache')).toBe(true)

    const filtered = filterDiscoveredSessions([claude, codex], {
      query: 'oauth',
      selectedHarnesses: new Set<HarnessId>(['claude-code']),
    })
    expect(filtered.map((s) => s.acpSessionId)).toEqual(['sess-oauth-991'])
  })

  it('computes text-only Agent chips, project grouping, auto-add counts, and Shift range selection', () => {
    const s1 = makeDiscovered('s1', {
      harnessId: 'claude-code',
      attributedProjectPath: '/projects/kettu',
    })
    const s2 = makeDiscovered('s2', {
      harnessId: 'codex',
      attributedProjectPath: '/projects/kettu',
      held: true,
    })
    const s3 = makeDiscovered('s3', {
      harnessId: 'claude-code',
      attributedProjectPath: '/projects/website',
    })
    const s4 = makeDiscovered('s4', {
      harnessId: 'zcode',
      attributedProjectPath: '/projects/website',
      tier: 'resumable',
      historyInOriginalTool: true,
    })

    const chips = computeHarnessChips([s1, s2, s3, s4])
    expect(chips.total).toBe(4)
    expect(chips.chips.map((c) => `${c.label}:${c.count}`)).toEqual([
      'Claude Code:2',
      'Codex:1',
      'ZCode:1',
    ])

    const discoveredProjects: DiscoveredImportProject[] = [
      {
        path: '/projects/kettu',
        registered: true,
        exists: true,
        sessionCount: 2,
        importableCount: 1,
        latestUpdatedAt: 2,
        worktrees: [],
        harnesses: ['claude-code', 'codex'],
      },
      {
        path: '/projects/website',
        registered: false,
        exists: true,
        sessionCount: 2,
        importableCount: 2,
        latestUpdatedAt: 1,
        worktrees: [],
        harnesses: ['claude-code', 'zcode'],
      },
    ]
    const groups = groupDiscoveredByProject(
      [s1, s2, s3, s4],
      discoveredProjects,
      [kettuProject],
      null,
      'Other folders',
    )
    expect(
      groups.map((g) => ({ name: g.name, registered: g.registered, count: g.sessions.length })),
    ).toEqual([
      { name: 'kettu', registered: true, count: 2 },
      { name: 'website', registered: false, count: 2 },
    ])

    // Shift-selecting across s1..s4 skips terminal-held s2 and selects s1, s3, s4.
    let sel = toggleRowSelection(new Set(), s1.dedupeKey)
    sel = selectRowRange(sel, [s1, s2, s3, s4], s1.dedupeKey, s4.dedupeKey)
    expect([...sel]).toEqual([s1.dedupeKey, s3.dedupeKey, s4.dedupeKey])

    // Only /projects/website is unregistered -> 1 project will auto-add to sidebar.
    expect(
      countUnaddedSelectedProjects(sel, [s1, s2, s3, s4], discoveredProjects, [kettuProject], null),
    ).toBe(1)
  })

  it('safely splits inline backtick code spans and classifies dialog states', () => {
    expect(splitInlineCode('Updated `refreshInFlight` in `auth/client.ts`.')).toEqual([
      { code: false, text: 'Updated ' },
      { code: true, text: 'refreshInFlight' },
      { code: false, text: ' in ' },
      { code: true, text: 'auth/client.ts' },
      { code: false, text: '.' },
    ])

    expect(
      resolveImportDialogViewState({
        batchActive: true,
        loading: false,
        error: null,
        scopedCount: 0,
        visibleCount: 0,
        hasActiveFilter: false,
      }),
    ).toBe('batch')
    expect(
      resolveImportDialogViewState({
        batchActive: false,
        loading: false,
        error: null,
        scopedCount: 0,
        visibleCount: 0,
        hasActiveFilter: false,
      }),
    ).toBe('empty')
    expect(
      resolveImportDialogViewState({
        batchActive: false,
        loading: false,
        error: null,
        scopedCount: 4,
        visibleCount: 0,
        hasActiveFilter: true,
      }),
    ).toBe('no_match')
  })
})

describe('global session-import store and event bridge (#8560)', () => {
  beforeEach(() => {
    closeSessionImportDialog()
    registerDefaultImportProjectReader(() => '/projects/kettu')
  })

  it('defaults global opens to All folders while project opens pre-select This project', () => {
    openSessionImportDialog({ scope: 'all' })
    expect(useSessionImportStore.getState()).toMatchObject({
      open: true,
      scope: 'all',
      projectPath: '/projects/kettu',
      hostId: null,
    })

    openSessionImportDialog({ scope: 'project', projectPath: '/projects/website' })
    expect(useSessionImportStore.getState()).toMatchObject({
      open: true,
      scope: 'project',
      projectPath: '/projects/website',
      hostId: null,
    })

    closeSessionImportDialog()
    expect(useSessionImportStore.getState().open).toBe(false)
  })

  it('responds to kettu:open-session-import window event for Settings › Import & Migration', () => {
    const listeners = new Map<string, Set<(e: Event) => void>>()
    vi.stubGlobal('window', {
      addEventListener: (name: string, fn: (e: Event) => void) => {
        const set = listeners.get(name) ?? new Set()
        set.add(fn)
        listeners.set(name, set)
      },
      removeEventListener: (name: string, fn: (e: Event) => void) => {
        listeners.get(name)?.delete(fn)
      },
    })
    const uninstall = installSessionImportEventBridge()
    try {
      for (const fn of listeners.get(SESSION_IMPORT_OPEN_EVENT) ?? []) {
        fn({ detail: { scope: 'all' } } as unknown as Event)
      }
      expect(useSessionImportStore.getState().open).toBe(true)
      expect(useSessionImportStore.getState().scope).toBe('all')
    } finally {
      uninstall()
      vi.unstubAllGlobals()
    }
  })
})

describe('useImportSessions 2.0 controller (#8560)', () => {
  const projectKettu = makeProject('/projects/kettu', 'kettu')

  beforeEach(() => {
    hostAtMock.mockReset()
    toastMock.mockReset()
    eventToastMock.mockReset()
    useImportBatchStore.setState({ batches: {}, viewing: null })
    upsertMock.mockReset()
    openSessionMock.mockReset()
    openSettingsMock.mockReset()
    closeSettingsMock.mockReset()
    setViewStateMock.mockReset()
    refreshAgentsMock.mockClear()
    loadProjectsMock.mockClear()
    setAllProjectsMock.mockReset()
    openProjectDialogMock.mockReset()
    askHostPathMock.mockReset()
    mockAgents = [makeAgent('claude-code', 'Claude Code'), makeAgent('codex', 'Codex')]
    mockProjects = [projectKettu]
    vi.stubGlobal('window', {
      kettu: {
        dialogs: {
          openProject: (...args: unknown[]) => openProjectDialogMock(...args),
        },
      },
    })
  })

  it('discovers sessions, fetches preview strictly on demand for focused row, and clears on close', async () => {
    const s1 = makeDiscovered('s1', { title: 'OAuth refresh' })
    const s2 = makeDiscovered('s2', { harnessId: 'codex', agentId: 'codex', title: 'Cache fix' })
    const discoverResult: DiscoverImportableResult = {
      sessions: [s1, s2],
      projects: [],
      unregisteredConfigDirs: [],
      warnings: [],
      total: 2,
      nextCursor: null,
    }
    hostAtMock.mockImplementation(
      (_hostId: unknown, method: string, params: Record<string, unknown>) => {
        if (method === 'sessions.discoverImportable') return Promise.resolve(discoverResult)
        if (method === 'sessions.previewImportable') {
          const match = params.nativeSessionId === 's1' ? s1 : s2
          return Promise.resolve(makePreview(match))
        }
        throw new Error(`Unexpected RPC ${method}`)
      },
    )

    const onOpenChange = vi.fn()
    const hook = mountHook(() =>
      useImportSessions({
        open: true,
        requestId: 1,
        initialScope: 'all',
        initialProjectPath: projectKettu.path,
        hostId: null,
        onOpenChange,
      }),
    )
    await flushMicrotasks()

    expect(hook.current.viewState).toBe('ready')
    expect(hook.current.focusedSession?.acpSessionId).toBe('s1')
    expect(hook.current.preview?.nativeSessionId).toBe('s1')

    // Preview called ONLY once for s1 (not eagerly for s2).
    const previewCalls = hostAtMock.mock.calls.filter((c) => c[1] === 'sessions.previewImportable')
    expect(previewCalls).toHaveLength(1)
    expect(previewCalls[0]![2]).toMatchObject({ nativeSessionId: 's1' })

    // Clicking s2 focuses & toggles s2 and fetches s2's preview on demand.
    hook.current.handleRowClick(s2)
    await flushMicrotasks()
    expect(hook.current.selectedCount).toBe(1)
    expect(hook.current.focusedSession?.acpSessionId).toBe('s2')
    expect(hook.current.preview?.nativeSessionId).toBe('s2')

    hook.unmount()
  })

  it('runs bounded-concurrency batch import (4), supports Stop remaining and Choose folder & retry', async () => {
    const sessions = [1, 2, 3, 4, 5].map((n) =>
      makeDiscovered(`s${n}`, {
        title: `Session ${n}`,
        cwd: n === 3 ? '/old/missing' : '/projects/kettu',
      }),
    )
    const firstChunk = deferred<SessionImportBatchResult<SessionSummary>>()

    hostAtMock.mockImplementation(
      (_hostId: unknown, method: string, params: Record<string, unknown>) => {
        if (method === 'sessions.discoverImportable') {
          return Promise.resolve({
            sessions,
            projects: [],
            unregisteredConfigDirs: [],
            warnings: [],
            total: sessions.length,
            nextCursor: null,
          })
        }
        if (method === 'sessions.previewImportable') {
          return Promise.resolve(makePreview(sessions[0]!))
        }
        if (method === 'sessions.importBatch') {
          const items = params.items as {
            acpSessionId: string
            projectPath?: string
            overrideCwd?: string
          }[]
          if (items.length === 4) {
            expect(params.concurrency).toBe(4)
            return firstChunk.promise
          }
          // Single retry with overrideCwd.
          expect(items[0]!.overrideCwd).toBe('/projects/recovered')
          expect(items[0]!.projectPath).toBe('/projects/recovered')
          return Promise.resolve({
            results: [
              {
                index: 0,
                clientKey: sessions[2]!.dedupeKey,
                acpSessionId: 's3',
                ok: true,
                session: makeSummary('imp-3', '/projects/recovered'),
                tier: 'native',
              },
            ],
            importedCount: 1,
            failedCount: 0,
            addedProjects: ['/projects/recovered'],
          })
        }
        throw new Error(`Unexpected RPC ${method}`)
      },
    )

    openProjectDialogMock.mockResolvedValue('/projects/recovered')

    const hook = mountHook(() =>
      useImportSessions({
        open: true,
        requestId: 1,
        initialScope: 'all',
        initialProjectPath: projectKettu.path,
        hostId: null,
        onOpenChange: vi.fn(),
      }),
    )
    await flushMicrotasks()

    // Select all 5 sessions.
    for (const s of sessions) hook.current.handleRowClick(s)
    expect(hook.current.selectedCount).toBe(5)

    // Start batch import -> chunk 1 (4 items) runs while item 5 stays pending.
    const batchPromise = hook.current.startBatchImport()
    expect(hook.current.batchActive).toBe(true)
    expect(hook.current.batchRunning).toBe(true)
    expect(hook.current.batchItems[4]!.status).toBe('pending')

    // Click Stop remaining before chunk 1 finishes -> item 5 becomes stopped and chunk 2 never runs.
    hook.current.stopRemainingBatch()
    expect(hook.current.batchItems[4]!.status).toBe('stopped')

    firstChunk.resolve({
      results: [
        {
          index: 0,
          clientKey: sessions[0]!.dedupeKey,
          acpSessionId: 's1',
          ok: true,
          session: makeSummary('imp-1', '/projects/kettu'),
        },
        {
          index: 1,
          clientKey: sessions[1]!.dedupeKey,
          acpSessionId: 's2',
          ok: true,
          session: makeSummary('imp-2', '/projects/kettu'),
        },
        {
          index: 2,
          clientKey: sessions[2]!.dedupeKey,
          acpSessionId: 's3',
          ok: false,
          error: {
            code: 'cwd_missing',
            message: 'Missing folder',
            needsOverrideCwd: true,
            missingCwd: '/old/missing',
          },
        },
        {
          index: 3,
          clientKey: sessions[3]!.dedupeKey,
          acpSessionId: 's4',
          ok: true,
          session: makeSummary('imp-4', '/projects/kettu'),
        },
      ],
      importedCount: 3,
      failedCount: 1,
      addedProjects: [],
    })
    await batchPromise
    await flushMicrotasks()

    expect(hook.current.batchRunning).toBe(false)
    expect(hook.current.batchItems.map((i) => i.status)).toEqual([
      'imported',
      'imported',
      'error',
      'imported',
      'stopped',
    ])

    // Click Choose folder & retry on failed s3.
    await hook.current.retryBatchItem(sessions[2]!.dedupeKey)
    await flushMicrotasks()
    expect(openProjectDialogMock).toHaveBeenCalledTimes(1)
    expect(hook.current.batchItems[2]!.status).toBe('imported')
    expect(loadProjectsMock).toHaveBeenCalled()

    hook.unmount()
  })

  it('guards stale Fork copy callbacks after dialog close/reopen and supports Continue with another Agent & Register config dir', async () => {
    const held = makeDiscovered('held-1', { held: true })
    const unreg = makeDiscovered('unreg-1', {
      agentId: null,
      configDir: '/Users/demo/.claude-work',
      unregisteredConfigDir: true,
      canRegisterConfigDir: true,
      suggestedAgentName: 'Claude Work',
    })
    const forkDeferred = deferred<SessionSummary>()

    hostAtMock.mockImplementation(
      (_hostId: unknown, method: string, params: Record<string, unknown>) => {
        if (method === 'sessions.discoverImportable') {
          return Promise.resolve({
            sessions: [held, unreg],
            projects: [],
            unregisteredConfigDirs: [],
            warnings: [],
            total: 2,
            nextCursor: null,
          })
        }
        if (method === 'sessions.previewImportable') {
          return Promise.resolve(makePreview(held))
        }
        if (method === 'sessions.import' && params.fork === true) {
          return forkDeferred.promise
        }
        if (method === 'sessions.import' && params.continueWithAgentId === 'codex') {
          return Promise.resolve(makeSummary('replica-1', '/projects/kettu', 'codex'))
        }
        if (method === 'sessions.registerImportConfigDir') {
          return Promise.resolve({
            agentId: 'claude-code~work',
            name: 'Claude Work',
            configDir: '/Users/demo/.claude-work',
            alreadyRegistered: false,
          })
        }
        throw new Error(`Unexpected RPC ${method}`)
      },
    )

    const onOpenChange = vi.fn()
    let isOpen = true
    let reqId = 1
    const hook = mountHook(() =>
      useImportSessions({
        open: isOpen,
        requestId: reqId,
        initialScope: 'all',
        initialProjectPath: projectKettu.path,
        hostId: null,
        onOpenChange,
      }),
    )
    await flushMicrotasks()

    // Start Fork copy then cancel & reopen before fork resolves.
    const forkPromise = hook.current.forkSession(held)
    hook.current.handleOpenChange(false)
    isOpen = false
    hook.rerender()

    onOpenChange.mockClear()
    isOpen = true
    reqId = 2
    hook.rerender()
    await flushMicrotasks()

    const staleSummary = makeSummary('stale-fork', '/projects/kettu')
    forkDeferred.resolve(staleSummary)
    await forkPromise
    await flushMicrotasks()

    // Stale fork still upserts into store, but NEVER closes the new dialog or navigates away.
    expect(upsertMock).toHaveBeenCalledWith(staleSummary)
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(openSessionMock).not.toHaveBeenCalled()

    // Register isolated config dir refreshes agents & re-discovers.
    await hook.current.registerConfigDir(unreg)
    await flushMicrotasks()
    expect(refreshAgentsMock).toHaveBeenCalledTimes(1)

    // Continue with another Agent (Tier C replica) opens the new session & closes dialog.
    await hook.current.continueWithAgent(held, 'codex')
    await flushMicrotasks()
    expect(openSessionMock).toHaveBeenCalledWith('replica-1', '/projects/kettu')
    expect(closeSettingsMock).toHaveBeenCalled()

    // Empty state CTA navigates to Settings › Import & Migration ('migration').
    hook.current.openMigrationSettings()
    expect(openSettingsMock).toHaveBeenCalledWith('migration')

    hook.unmount()
  })

  it('finishes a rescan that a server-side search overlaps (#8740)', async () => {
    const s1 = makeDiscovered('s1', { title: 'OAuth refresh' })
    const page = (sessions: DiscoveredImportSession[]): DiscoverImportableResult => ({
      sessions,
      projects: [],
      unregisteredConfigDirs: [],
      warnings: [],
      total: 900,
      nextCursor: 'more',
    })
    const rescan = deferred<DiscoverImportableResult>()
    const search = deferred<DiscoverImportableResult>()
    let discoveries = 0
    hostAtMock.mockImplementation(
      (_hostId: unknown, method: string, params: Record<string, unknown>) => {
        if (method === 'sessions.discoverImportable') {
          if (params.query) return search.promise
          discoveries += 1
          return discoveries === 1 ? Promise.resolve(page([s1])) : rescan.promise
        }
        if (method === 'sessions.previewImportable') return Promise.resolve(makePreview(s1))
        throw new Error(`Unexpected RPC ${method}`)
      },
    )

    vi.useFakeTimers()
    try {
      const hook = mountHook(() =>
        useImportSessions({
          open: true,
          requestId: 1,
          initialScope: 'all',
          initialProjectPath: projectKettu.path,
          hostId: null,
          onOpenChange: vi.fn(),
        }),
      )
      await flushMicrotasks()
      expect(hook.current.viewState).toBe('ready')

      hook.current.rescan()
      hook.current.setQuery('absent')
      await vi.advanceTimersByTimeAsync(200)
      expect(hostAtMock.mock.calls.some((c) => c[2]?.query === 'absent')).toBe(true)

      search.resolve(page([]))
      await flushMicrotasks()
      expect(hook.current.viewState).toBe('loading')
      rescan.resolve(page([s1, makeDiscovered('s2')]))
      await flushMicrotasks()
      expect(hook.current.viewState).toBe('no_match')

      hook.current.setQuery('')
      await flushMicrotasks()
      expect(hook.current.orderedVisibleSessions.map((s) => s.acpSessionId)).toEqual(['s1', 's2'])
      hook.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('pages through unimported sessions and asks the host for imported ones (#8874)', async () => {
    const page = (
      sessions: DiscoveredImportSession[],
      nextCursor: string | null,
    ): DiscoverImportableResult => ({
      sessions,
      projects: [],
      unregisteredConfigDirs: [],
      warnings: [],
      total: sessions.length,
      nextCursor,
    })
    const s1 = makeDiscovered('s1')
    const older = makeDiscovered('older', { updatedAt: '2026-11-01T00:00:00.000Z' })
    const imported = makeDiscovered('done', { title: 'Shipped work', imported: true })
    let left = [s1, older]
    hostAtMock.mockImplementation(
      (_hostId: unknown, method: string, params: Record<string, unknown>) => {
        if (method === 'sessions.previewImportable') return Promise.resolve(makePreview(s1))
        if (method !== 'sessions.discoverImportable') throw new Error(`Unexpected RPC ${method}`)
        if (params.query) return Promise.resolve(page([imported], null))
        if (params.hideImported !== true) return Promise.resolve(page([imported], '1'))
        if (params.cursor === '1') return Promise.resolve(page(left.slice(1), null))
        return Promise.resolve(page(left.slice(0, 1), left.length > 1 ? '1' : null))
      },
    )

    vi.useFakeTimers()
    try {
      const hook = mountHook(() =>
        useImportSessions({ open: true, requestId: 1, onOpenChange: vi.fn() }),
      )
      const shown = () => hook.current.orderedVisibleSessions.map((s) => s.acpSessionId)
      await flushMicrotasks()
      expect(shown()).toEqual(['s1'])
      expect(hook.current.hasMore).toBe(true)

      hook.current.showMore()
      await flushMicrotasks()
      expect(shown()).toEqual(['s1', 'older'])
      expect(hook.current.hasMore).toBe(false)

      left = []
      hook.current.rescan()
      await flushMicrotasks()
      expect(hook.current.viewState).toBe('empty')

      hook.current.setQuery('shipped')
      expect(hook.current.viewState).toBe('loading')
      await vi.advanceTimersByTimeAsync(200)
      expect(shown()).toEqual(['done'])
      hook.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('folds earlier versions across pages, search and import (#8983)', async () => {
    const page = (
      sessions: DiscoveredImportSession[],
      nextCursor: string | null,
    ): DiscoverImportableResult => ({
      sessions,
      projects: [],
      unregisteredConfigDirs: [],
      warnings: [],
      total: sessions.length,
      nextCursor,
    })
    const version = (id: string, day: number, extra: Partial<DiscoveredImportSession> = {}) =>
      makeDiscovered(id, {
        versionGroup: 'conversation',
        updatedAt: `2026-11-0${day}T00:00:00.000Z`,
        ...extra,
      })
    const newest = version('newest', 9)
    const middle = version('middle', 8, { earlierVersion: true })
    const single = makeDiscovered('single', { updatedAt: '2026-11-07T00:00:00.000Z' })
    const oldest = version('oldest', 2, { earlierVersion: true, title: 'Real branch' })
    hostAtMock.mockImplementation(
      (_hostId: unknown, method: string, params: Record<string, unknown>) => {
        if (method === 'sessions.previewImportable') return Promise.resolve(makePreview(newest))
        if (method !== 'sessions.discoverImportable') throw new Error(`Unexpected RPC ${method}`)
        if (params.query) return Promise.resolve(page([oldest], null))
        if (params.cursor === '3') return Promise.resolve(page([oldest], null))
        return Promise.resolve(page([newest, middle, single], '3'))
      },
    )

    vi.useFakeTimers()
    try {
      const hook = mountHook(() =>
        useImportSessions({ open: true, requestId: 1, onOpenChange: vi.fn() }),
      )
      const shown = () => hook.current.orderedVisibleSessions.map((s) => s.acpSessionId)
      const row = () => hook.current.projectGroups[0]!.rows[0]!
      await flushMicrotasks()
      expect(shown()).toEqual(['newest', 'single'])
      hook.current.showMore()
      await flushMicrotasks()
      expect(shown()).toEqual(['newest', 'single'])
      expect(row().earlier.map((s) => s.acpSessionId)).toEqual(['middle', 'oldest'])
      expect(hook.current.harnessSummary.total).toBe(2)

      // A range picks only what is on screen.
      hook.current.handleRowClick(newest)
      hook.current.handleRowClick(single, { shiftKey: true })
      expect([...hook.current.selectedKeys]).toEqual([newest.dedupeKey, single.dedupeKey])

      hook.current.toggleVersions(row())
      expect(shown()).toEqual(['newest', 'middle', 'oldest', 'single'])
      hook.current.handleRowClick(oldest)
      hook.current.toggleVersions(row())
      expect(shown()).toEqual(['newest', 'single'])
      expect(hook.current.effectiveFocusedKey).toBe(newest.dedupeKey)
      expect(hook.current.selectedCount).toBe(3)

      // A search that only an earlier version matches shows that version itself.
      hook.current.setQuery('branch')
      await vi.advanceTimersByTimeAsync(200)
      expect(shown()).toEqual(['oldest'])
      hook.unmount()
    } finally {
      vi.useRealTimers()
    }

    // An imported newest version leaves the others; a host that does not tell folds nothing.
    const fold = (sessions: DiscoveredImportSession[]) =>
      foldEarlierVersions(sessions).map((r) => [r.session.acpSessionId, r.earlier.length])
    expect(fold([middle, single, oldest])).toEqual([
      ['middle', 1],
      ['single', 0],
    ])
    expect(fold([makeDiscovered('a'), makeDiscovered('b')])).toEqual([
      ['a', 0],
      ['b', 0],
    ])
  })

  it('keeps loading and the selection of each scope apart (#9145)', async () => {
    const page = (
      sessions: DiscoveredImportSession[],
      nextCursor: string | null,
    ): DiscoverImportableResult => ({
      sessions,
      projects: [],
      unregisteredConfigDirs: [],
      warnings: [],
      total: sessions.length,
      nextCursor,
    })
    const mine = makeDiscovered('mine')
    const other = makeDiscovered('other', {
      cwd: '/projects/other',
      attributedProjectPath: '/projects/other',
    })
    const older = makeDiscovered('older', { updatedAt: '2026-11-01T00:00:00.000Z' })
    const firstProject = deferred<DiscoverImportableResult>()
    const allMore = [
      deferred<DiscoverImportableResult>(),
      deferred<DiscoverImportableResult>(),
    ] as const
    let moreAsked = 0
    let projectAsked = 0
    hostAtMock.mockImplementation(
      (_hostId: unknown, method: string, params: Record<string, unknown>) => {
        if (method === 'sessions.previewImportable') return Promise.resolve(makePreview(mine))
        if (method !== 'sessions.discoverImportable') throw new Error(`Unexpected RPC ${method}`)
        if (params.projectPath) {
          projectAsked += 1
          return projectAsked === 1 ? firstProject.promise : Promise.resolve(page([mine], '1'))
        }
        if (params.cursor) return allMore[moreAsked++]!.promise
        return Promise.resolve(page([other], '1'))
      },
    )

    const hook = mountHook(() =>
      useImportSessions({
        open: true,
        requestId: 1,
        initialScope: 'project',
        initialProjectPath: projectKettu.path,
        onOpenChange: vi.fn(),
      }),
    )
    const shown = () => hook.current.orderedVisibleSessions.map((s) => s.acpSessionId)
    await flushMicrotasks()
    expect(hook.current.viewState).toBe('loading')

    // The project's first load goes on in the background and is not asked for twice.
    hook.current.changeScope('all')
    await flushMicrotasks()
    expect(hook.current.viewState).toBe('ready')
    hook.current.handleRowClick(other)
    firstProject.resolve(page([mine], '1'))
    await flushMicrotasks()
    expect([...hook.current.selectedKeys]).toEqual([other.dedupeKey])
    hook.current.handleRowClick(other)

    hook.current.showMore()
    expect(hook.current.loadingMore).toBe(true)
    hook.current.changeScope('project')
    await flushMicrotasks()
    expect(projectAsked).toBe(1)
    expect(shown()).toEqual(['mine'])
    expect(hook.current.loadingMore).toBe(false)
    hook.current.handleRowClick(mine)

    allMore[0].resolve(page([older], '2'))
    await flushMicrotasks()
    expect([...hook.current.selectedKeys]).toEqual([mine.dedupeKey])
    hook.current.changeScope('all')
    await flushMicrotasks()
    expect(shown()).toEqual(['other', 'older'])
    expect(hook.current.loadingMore).toBe(false)

    // A rescan drops the other scope's running page, which belongs to the list it replaces.
    hook.current.showMore()
    hook.current.changeScope('project')
    hook.current.rescan()
    allMore[1].resolve(page([makeDiscovered('late')], null))
    await flushMicrotasks()
    hook.current.changeScope('all')
    await flushMicrotasks()
    expect(shown()).toEqual(['other'])
    expect(hook.current.loadingMore).toBe(false)

    hook.unmount()
  })

  it('re-reads the remote host projects after batch import and retry add one (#8740)', async () => {
    const sessions = [makeDiscovered('s1'), makeDiscovered('s2')]
    const listed = [makeProject('/projects/kettu', 'kettu')]
    let batches = 0
    hostAtMock.mockImplementation((_hostId: unknown, method: string) => {
      if (method === 'sessions.discoverImportable') {
        return Promise.resolve({
          sessions,
          projects: [],
          unregisteredConfigDirs: [],
          warnings: [],
          total: 2,
          nextCursor: null,
        })
      }
      if (method === 'sessions.previewImportable') return Promise.resolve(makePreview(sessions[0]!))
      if (method === 'projects.list') return Promise.resolve(listed)
      if (method === 'sessions.importBatch') {
        batches += 1
        const imported = (n: number) => ({
          index: 0,
          clientKey: sessions[n]!.dedupeKey,
          acpSessionId: sessions[n]!.acpSessionId,
          ok: true,
          session: makeSummary(`imp-${n}`, '/projects/kettu'),
        })
        const failed = {
          index: 1,
          clientKey: sessions[1]!.dedupeKey,
          acpSessionId: 's2',
          ok: false,
          error: { code: 'internal', message: 'Failed' },
        }
        return Promise.resolve({
          results: batches === 1 ? [imported(0), failed] : [imported(1)],
          importedCount: 1,
          failedCount: batches === 1 ? 1 : 0,
          addedProjects: ['/projects/kettu'],
        })
      }
      throw new Error(`Unexpected RPC ${method}`)
    })

    const hook = mountHook(() =>
      useImportSessions({
        open: true,
        requestId: 1,
        initialScope: 'all',
        hostId: 'host-b',
        onOpenChange: vi.fn(),
      }),
    )
    await flushMicrotasks()
    for (const s of sessions) hook.current.handleRowClick(s)

    await hook.current.startBatchImport()
    await flushMicrotasks()
    expect(setAllProjectsMock.mock.calls).toEqual([[listed, 'host-b']])

    await hook.current.retryBatchItem(sessions[1]!.dedupeKey)
    await flushMicrotasks()
    expect(setAllProjectsMock).toHaveBeenCalledTimes(2)
    expect(hostAtMock).toHaveBeenCalledWith('host-b', 'projects.list', undefined)
    expect(loadProjectsMock).not.toHaveBeenCalled()

    hook.unmount()
  })

  const listing = (
    sessions: DiscoveredImportSession[],
    nextCursor: string | null = null,
  ): DiscoverImportableResult => ({
    sessions,
    projects: [],
    unregisteredConfigDirs: [],
    warnings: [],
    total: sessions.length,
    nextCursor,
  })

  it('fills in titles without moving rows or picks, and stops when closed (#10028)', async () => {
    const sessions = Array.from({ length: 20 }, (_, i) =>
      makeDiscovered(`s${i}`, { title: null, firstPrompt: null, titlePending: true }),
    )
    const batches: { keys: string[]; answer: ReturnType<typeof deferred<unknown>> }[] = []
    let previews = 0
    hostAtMock.mockImplementation(
      (_hostId: unknown, method: string, params: Record<string, unknown>) => {
        if (method === 'sessions.discoverImportable') return Promise.resolve(listing(sessions))
        if (method === 'sessions.previewImportable') {
          previews += 1
          return Promise.resolve(makePreview(sessions[0]!))
        }
        if (method !== 'sessions.importableTitles') throw new Error(`Unexpected RPC ${method}`)
        const answer = deferred<unknown>()
        batches.push({ keys: params.dedupeKeys as string[], answer })
        return answer.promise
      },
    )
    let open = true
    const hook = mountHook(() => useImportSessions({ open, requestId: 1, onOpenChange: vi.fn() }))
    await flushMicrotasks()
    const order = hook.current.orderedVisibleSessions.map((s) => s.dedupeKey)
    expect(order).toHaveLength(20)
    expect(batches).toHaveLength(1)
    hook.current.handleRowClick(sessions[1]!)
    const picked = [...hook.current.selectedKeys]

    const answerFirst = (n: number): void =>
      batches[n]!.answer.resolve({
        titles: batches[n]!.keys.map((dedupeKey) => ({
          dedupeKey,
          title: `Title of ${dedupeKey}`,
          firstPrompt: null,
        })),
      })
    answerFirst(0)
    await flushMicrotasks()
    expect(hook.current.sessionTitle(sessions[1]!)).toBe(`Title of ${sessions[1]!.dedupeKey}`)
    expect(hook.current.orderedVisibleSessions.map((s) => s.dedupeKey)).toEqual(order)
    expect([...hook.current.selectedKeys]).toEqual(picked)
    expect(picked).toEqual([sessions[1]!.dedupeKey])
    expect(batches).toHaveLength(2)
    expect(new Set(batches.flatMap((b) => b.keys)).size).toBe(16)
    // The first row's and the clicked row's, neither again for its title.
    expect(previews).toBe(2)

    open = false
    hook.rerender()
    answerFirst(1)
    await flushMicrotasks()
    expect(batches).toHaveLength(2)
    hook.unmount()
  })

  it('keeps a late preview or error out of the pane of another row (#9558)', async () => {
    const s1 = makeDiscovered('s1')
    const s2 = makeDiscovered('s2')
    const s3 = makeDiscovered('s3')
    const late = { s2: deferred<SessionImportPreview>(), s3: deferred<SessionImportPreview>() }
    const asked: unknown[] = []
    hostAtMock.mockImplementation(
      (_hostId: unknown, method: string, params: Record<string, unknown>) => {
        if (method === 'sessions.discoverImportable') return Promise.resolve(listing([s1, s2, s3]))
        if (method !== 'sessions.previewImportable') throw new Error(`Unexpected RPC ${method}`)
        asked.push(params.nativeSessionId)
        if (params.nativeSessionId === 's2') return late.s2.promise
        if (params.nativeSessionId === 's3') return late.s3.promise
        return Promise.resolve(makePreview(s1))
      },
    )
    const hook = mountHook(() =>
      useImportSessions({ open: true, requestId: 1, onOpenChange: vi.fn() }),
    )
    const pane = () => ({
      focused: hook.current.focusedSession?.acpSessionId,
      preview: hook.current.preview?.nativeSessionId,
      loading: hook.current.previewLoading,
      error: hook.current.previewError,
    })
    const onS1 = { focused: 's1', preview: 's1', loading: false, error: null }
    await flushMicrotasks()
    expect(pane()).toEqual(onS1)

    hook.current.moveFocusBy(1)
    hook.current.moveFocusBy(-1)
    late.s2.resolve(makePreview(s2))
    await flushMicrotasks()
    expect(pane()).toEqual(onS1)

    hook.current.handleRowClick(s3, { focusOnly: true })
    hook.current.handleRowClick(s1, { focusOnly: true })
    late.s3.reject(new Error('Too late'))
    await flushMicrotasks()
    expect(pane()).toEqual(onS1)

    // The late preview is there for its own row.
    hook.current.moveFocusBy(1)
    expect(pane()).toEqual({ focused: 's2', preview: 's2', loading: false, error: null })
    expect(asked).toEqual(['s1', 's2', 's3'])
    hook.unmount()
  })

  it('shows the first preview of a row that was left and focused again (#9558)', async () => {
    const s1 = makeDiscovered('s1')
    const s2 = makeDiscovered('s2')
    const previews = [deferred<SessionImportPreview>(), deferred<SessionImportPreview>()] as const
    let asked = 0
    hostAtMock.mockImplementation(
      (_hostId: unknown, method: string, params: Record<string, unknown>) => {
        if (method === 'sessions.discoverImportable') return Promise.resolve(listing([s1, s2]))
        if (method !== 'sessions.previewImportable') throw new Error(`Unexpected RPC ${method}`)
        return params.nativeSessionId === 's1'
          ? Promise.resolve(makePreview(s1))
          : previews[asked++]!.promise
      },
    )
    const hook = mountHook(() =>
      useImportSessions({ open: true, requestId: 1, onOpenChange: vi.fn() }),
    )
    await flushMicrotasks()
    hook.current.moveFocusBy(1)
    hook.current.moveFocusBy(-1)
    hook.current.moveFocusBy(1)
    expect(asked).toBe(2)

    previews[0].resolve(makePreview(s2))
    await flushMicrotasks()
    expect(hook.current.preview?.nativeSessionId).toBe('s2')
    expect(hook.current.previewLoading).toBe(false)
    previews[1].reject(new Error('Too late'))
    await flushMicrotasks()
    expect(hook.current.preview?.nativeSessionId).toBe('s2')
    expect(hook.current.previewError).toBeNull()
    hook.unmount()
  })

  /** A host with one unfiltered page, and the pages of each search by query and cursor. */
  function searchHost(
    list: () => DiscoverImportableResult,
    searches: Record<string, DiscoverImportableResult | Promise<DiscoverImportableResult>>,
  ): string[][] {
    const batches: string[][] = []
    hostAtMock.mockImplementation(
      (_hostId: unknown, method: string, params: Record<string, unknown>) => {
        if (method === 'sessions.previewImportable') {
          return Promise.resolve(makePreview(makeDiscovered(String(params.nativeSessionId))))
        }
        if (method === 'sessions.importBatch') {
          const items = params.items as { acpSessionId: string; clientKey: string }[]
          batches.push(items.map((item) => item.acpSessionId))
          return Promise.resolve({
            results: items.map((item, index) => ({
              index,
              clientKey: item.clientKey,
              acpSessionId: item.acpSessionId,
              ok: true,
              session: makeSummary(`imp-${item.acpSessionId}`, '/projects/kettu'),
            })),
            importedCount: items.length,
            failedCount: 0,
            addedProjects: [],
          })
        }
        if (method !== 'sessions.discoverImportable') throw new Error(`Unexpected RPC ${method}`)
        if (!params.query) return Promise.resolve(list())
        const key = `${String(params.query)}@${String(params.cursor ?? 0)}`
        const answer = searches[key]
        if (!answer) throw new Error(`Unexpected search ${key}`)
        return Promise.resolve(answer)
      },
    )
    return batches
  }

  it('keeps picks from the list and from several searches until deselected (#9565)', async () => {
    const a = makeDiscovered('a')
    const b = makeDiscovered('b', { title: 'Bravo' })
    const c = makeDiscovered('c', { title: 'Charlie' })
    let list = listing([a], '500')
    const batches = searchHost(() => list, {
      'bravo@0': listing([b]),
      'charlie@0': listing([c]),
    })
    vi.useFakeTimers()
    try {
      const hook = mountHook(() =>
        useImportSessions({ open: true, requestId: 1, onOpenChange: vi.fn() }),
      )
      const search = async (query: string) => {
        hook.current.setQuery(query)
        await vi.advanceTimersByTimeAsync(200)
      }
      await flushMicrotasks()
      hook.current.handleRowClick(a)
      await search('bravo')
      hook.current.handleRowClick(b)
      await search('charlie')
      hook.current.handleRowClick(c)
      expect(hook.current.selectedCount).toBe(3)
      expect(hook.current.selectedKeys.size).toBe(3)

      // Rows a refreshed first page does not reach stay picked, and one can still be taken off.
      hook.current.rescan()
      await vi.advanceTimersByTimeAsync(200)
      expect(hook.current.selectedCount).toBe(3)
      await search('bravo')
      hook.current.handleRowClick(b)
      expect(hook.current.selectedCount).toBe(2)
      hook.current.handleRowClick(b)

      await hook.current.startBatchImport()
      expect(batches.map((items) => [...items].sort())).toEqual([['a', 'b', 'c']])
      expect(hook.current.batchItems).toHaveLength(3)
      expect(hook.current.selectedCount).toBe(0)
      hook.unmount()

      // A complete listing without a picked session shows it can no longer be imported.
      const again = mountHook(() =>
        useImportSessions({ open: true, requestId: 1, onOpenChange: vi.fn() }),
      )
      await flushMicrotasks()
      again.current.handleRowClick(a)
      list = listing([c])
      again.current.rescan()
      await flushMicrotasks()
      expect(again.current.selectedCount).toBe(0)
      again.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts a search pick only in the scope it was made in (#9565)', async () => {
    const mine = makeDiscovered('mine')
    const far = makeDiscovered('far', {
      title: 'Bravo',
      cwd: '/projects/other',
      attributedProjectPath: '/projects/other',
    })
    searchHost(() => listing([mine], '500'), { 'bravo@0': listing([far]) })
    vi.useFakeTimers()
    try {
      const hook = mountHook(() =>
        useImportSessions({
          open: true,
          requestId: 1,
          initialScope: 'project',
          initialProjectPath: projectKettu.path,
          onOpenChange: vi.fn(),
        }),
      )
      await flushMicrotasks()
      hook.current.changeScope('all')
      await flushMicrotasks()
      hook.current.handleRowClick(mine)
      hook.current.setQuery('bravo')
      await vi.advanceTimersByTimeAsync(200)
      hook.current.handleRowClick(far)
      expect(hook.current.selectedCount).toBe(2)

      hook.current.setQuery('')
      hook.current.changeScope('project')
      await flushMicrotasks()
      expect([...hook.current.selectedKeys]).toEqual([mine.dedupeKey])
      expect(hook.current.selectedCount).toBe(1)
      hook.current.changeScope('all')
      await flushMicrotasks()
      expect(hook.current.selectedCount).toBe(2)
      hook.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('pages through a search and ignores a page of an older one (#9568)', async () => {
    const widget = (id: string, day: number) =>
      makeDiscovered(id, {
        title: `Widget ${id}`,
        imported: true,
        updatedAt: `2026-11-0${day}T00:00:00.000Z`,
      })
    const [w1, w2, w3] = [widget('w1', 9), widget('w2', 8), widget('w3', 7)]
    const lateWidget = deferred<DiscoverImportableResult>()
    const g1 = makeDiscovered('g1', { title: 'Gadget' })
    const g2 = makeDiscovered('g2', { title: 'Gadget', updatedAt: '2026-11-01T00:00:00.000Z' })
    searchHost(() => listing([]), {
      'widget@0': listing([w1, w2], '2'),
      'widget@2': listing([w2, w3], '4'),
      'widget@4': lateWidget.promise,
      'gadget@0': listing([g1], '1'),
      'gadget@1': listing([g2]),
    })
    vi.useFakeTimers()
    try {
      const hook = mountHook(() =>
        useImportSessions({ open: true, requestId: 1, onOpenChange: vi.fn() }),
      )
      const shown = () => hook.current.orderedVisibleSessions.map((s) => s.acpSessionId)
      await flushMicrotasks()
      hook.current.setQuery('widget')
      await vi.advanceTimersByTimeAsync(200)
      expect(shown()).toEqual(['w1', 'w2'])
      expect(hook.current.hasMore).toBe(true)

      hook.current.showMore()
      expect(hook.current.loadingMore).toBe(true)
      await flushMicrotasks()
      expect(shown()).toEqual(['w1', 'w2', 'w3'])
      expect(hook.current.query).toBe('widget')
      expect(hook.current.loadingMore).toBe(false)

      hook.current.showMore()
      hook.current.setQuery('gadget')
      await vi.advanceTimersByTimeAsync(200)
      expect(shown()).toEqual(['g1'])
      expect(hook.current.loadingMore).toBe(false)
      lateWidget.resolve(listing([widget('w4', 6)]))
      await flushMicrotasks()
      expect(shown()).toEqual(['g1'])
      expect(hook.current.hasMore).toBe(true)

      hook.current.showMore()
      await flushMicrotasks()
      expect(shown()).toEqual(['g1', 'g2'])
      expect(hook.current.hasMore).toBe(false)
      hook.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the search and its cursor when a further page fails (#9568)', async () => {
    const w1 = makeDiscovered('w1', { title: 'Widget' })
    const failed = deferred<DiscoverImportableResult>()
    const searches: Parameters<typeof searchHost>[1] = {
      'widget@0': listing([w1], '1'),
      'widget@1': failed.promise,
    }
    searchHost(() => listing([]), searches)
    vi.useFakeTimers()
    try {
      const hook = mountHook(() =>
        useImportSessions({ open: true, requestId: 1, onOpenChange: vi.fn() }),
      )
      const shown = () => hook.current.orderedVisibleSessions.map((s) => s.acpSessionId)
      await flushMicrotasks()
      hook.current.setQuery('widget')
      await vi.advanceTimersByTimeAsync(200)
      hook.current.showMore()
      failed.reject(new Error('Offline'))
      await flushMicrotasks()
      expect(hook.current.searchError).toBe('Offline')
      expect(shown()).toEqual(['w1'])
      expect(hook.current.loadingMore).toBe(false)

      searches['widget@1'] = listing([
        makeDiscovered('w2', { title: 'Widget', updatedAt: '2026-11-01T00:00:00.000Z' }),
      ])
      hook.current.showMore()
      await flushMicrotasks()
      expect(shown()).toEqual(['w1', 'w2'])
      hook.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads on for the agent filter, then offers the older pages (#9758)', async () => {
    const review = (n: number) => makeDiscovered(`c${n}`, { title: `Review ${n}` })
    const target = makeDiscovered('target', { harnessId: 'codex', title: 'Review target' })
    const other = makeDiscovered('other', { harnessId: 'codex', title: 'Unrelated' })
    const searches: Parameters<typeof searchHost>[1] = {}
    for (let n = 0; n < 6; n++) searches[`review@${n}`] = listing([review(n)], String(n + 1))
    searches['review@6'] = listing([target])
    searchHost(() => listing([other]), searches)
    const asked = () =>
      hostAtMock.mock.calls.filter((call) => (call[2] as { query?: string } | undefined)?.query)
    vi.useFakeTimers()
    try {
      const hook = mountHook(() =>
        useImportSessions({ open: true, requestId: 1, onOpenChange: vi.fn() }),
      )
      await flushMicrotasks()
      hook.current.toggleHarness('codex')
      const held = deferred<DiscoverImportableResult>()
      searches['review@1'] = held.promise
      hook.current.setQuery('review')
      await vi.advanceTimersByTimeAsync(200)
      expect(hook.current.viewState).toBe('searching_more')
      held.resolve(listing([review(1)], '2'))
      for (let n = 0; n < 6; n++) await flushMicrotasks()

      // The first page and three more, and then only when asked.
      expect(asked()).toHaveLength(4)
      expect(hook.current).toMatchObject({ viewState: 'no_match', hasMore: true })

      hook.current.showMore()
      expect(hook.current.viewState).toBe('searching_more')
      for (let n = 0; n < 6; n++) await flushMicrotasks()
      expect(hook.current.viewState).toBe('ready')
      expect(hook.current.orderedVisibleSessions.map((s) => s.acpSessionId)).toEqual(['target'])
      expect(asked()).toHaveLength(7)
      hook.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('tells a failed search from one without a match, and retries it (#9793)', async () => {
    const loaded = makeDiscovered('loaded', { title: 'Notes' })
    const older = makeDiscovered('older', { title: 'Puffin notes' })
    const offline = (): Promise<DiscoverImportableResult> => {
      const failed = Promise.reject(new Error('Discovery timed out'))
      failed.catch(() => undefined)
      return failed
    }
    const searches: Parameters<typeof searchHost>[1] = {
      'puffin@0': offline(),
      'walrus@0': listing([]),
      'notes@0': offline(),
    }
    searchHost(() => listing([loaded]), searches)
    vi.useFakeTimers()
    try {
      const hook = mountHook(() =>
        useImportSessions({ open: true, requestId: 1, onOpenChange: vi.fn() }),
      )
      const shown = () => hook.current.orderedVisibleSessions.map((s) => s.acpSessionId)
      const search = async (query: string): Promise<void> => {
        hook.current.setQuery(query)
        await vi.advanceTimersByTimeAsync(200)
        await flushMicrotasks()
      }
      await flushMicrotasks()

      await search('puffin')
      expect(hook.current).toMatchObject({
        viewState: 'search_error',
        searchError: 'Discovery timed out',
      })
      await search('walrus')
      expect(hook.current).toMatchObject({ viewState: 'no_match', searchError: null })

      // The same query asks again, by typing it or with Retry.
      searches['puffin@0'] = offline()
      await search('puffin')
      expect(hook.current.viewState).toBe('search_error')
      searches['puffin@0'] = listing([older])
      hook.current.retrySearch()
      await flushMicrotasks()
      expect(hook.current).toMatchObject({ viewState: 'ready', searchError: null })
      expect(shown()).toEqual(['older'])

      // Loaded matches stay, marked as not all.
      await search('notes')
      expect(hook.current).toMatchObject({
        viewState: 'ready',
        searchError: 'Discovery timed out',
      })
      expect(shown()).toEqual(['loaded'])
      hook.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('imports a pick from the second page of an earlier search (#9565, #9568)', async () => {
    const a = makeDiscovered('a')
    const w1 = makeDiscovered('w1', { title: 'Widget' })
    const w2 = makeDiscovered('w2', { title: 'Widget' })
    const g1 = makeDiscovered('g1', { title: 'Gadget' })
    const batches = searchHost(() => listing([a], '500'), {
      'widget@0': listing([w1], '1'),
      'widget@1': listing([w2]),
      'gadget@0': listing([g1]),
    })
    vi.useFakeTimers()
    try {
      const hook = mountHook(() =>
        useImportSessions({ open: true, requestId: 1, onOpenChange: vi.fn() }),
      )
      await flushMicrotasks()
      hook.current.setQuery('widget')
      await vi.advanceTimersByTimeAsync(200)
      hook.current.showMore()
      await flushMicrotasks()
      hook.current.handleRowClick(w2)
      hook.current.setQuery('gadget')
      await vi.advanceTimersByTimeAsync(200)
      expect(hook.current.orderedVisibleSessions.map((s) => s.acpSessionId)).toEqual(['g1'])
      expect(hook.current.selectedCount).toBe(1)
      await hook.current.startBatchImport()
      expect(batches).toEqual([['w2']])
      hook.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  describe('a batch in the background (#9815, #9822)', () => {
    type Results = SessionImportBatchResult<SessionSummary>
    type Item = { clientKey: string; acpSessionId: string; overrideCwd?: string }
    interface Sent {
      hostId: string | null
      items: Item[]
      answer: (failed?: readonly string[], needsOverrideCwd?: boolean) => Promise<void>
    }

    function setUp(count: number) {
      const sessions = Array.from({ length: count }, (_, n) => makeDiscovered(`s${n + 1}`))
      const sent: Sent[] = []
      hostAtMock.mockImplementation(
        (hostId: string | null, method: string, params: { items: Item[] }) => {
          if (method === 'sessions.discoverImportable') {
            return Promise.resolve({
              sessions,
              projects: [],
              unregisteredConfigDirs: [],
              warnings: [],
              total: count,
              nextCursor: null,
            })
          }
          if (method === 'sessions.previewImportable') {
            return Promise.resolve(makePreview(sessions[0]!))
          }
          const { promise, resolve } = deferred<Results>()
          const { items } = params
          sent.push({
            hostId,
            items,
            answer: async (failed = [], needsOverrideCwd = false) => {
              resolve({
                results: items.map(({ clientKey, acpSessionId }, index) =>
                  failed.includes(acpSessionId)
                    ? {
                        index,
                        clientKey,
                        acpSessionId,
                        ok: false,
                        error: { code: 'internal', message: 'No luck', needsOverrideCwd },
                      }
                    : {
                        index,
                        clientKey,
                        acpSessionId,
                        ok: true,
                        session: makeSummary(`imp-${acpSessionId}`, '/projects/kettu'),
                      },
                ),
                importedCount: items.length - failed.length,
                failedCount: failed.length,
                addedProjects: [],
              })
              await flushMicrotasks()
            },
          })
          return promise
        },
      )
      let open = true
      let requestId = 1
      let hostId: string | null = null
      const hook = mountHook(() =>
        useImportSessions({
          open,
          requestId,
          hostId,
          onOpenChange: (next) => {
            open = next
          },
        }),
      )
      return {
        sessions,
        sent,
        hook,
        isOpen: () => open,
        show: async (on: string | null = null) => {
          open = true
          requestId += 1
          hostId = on
          hook.rerender()
          await flushMicrotasks()
        },
        start: async () => {
          await flushMicrotasks()
          for (const session of sessions) hook.current.handleRowClick(session)
          void hook.current.startBatchImport()
          await flushMicrotasks()
        },
        statuses: () => hook.current.batchItems.map((item) => item.status),
      }
    }

    it('goes on when a finished row is opened, and leads back to its rows', async () => {
      const { hook, sent, start, show, isOpen, statuses } = setUp(9)
      await start()
      await sent[0]!.answer()
      expect(sent[1]!.items).toHaveLength(4)

      hook.current.openBatchImportedSession(hook.current.batchItems[0]!)
      hook.rerender()
      expect(openSessionMock).toHaveBeenCalledWith('imp-s1', '/projects/kettu')
      expect(isOpen()).toBe(false)

      await sent[1]!.answer(['s6'])
      expect(eventToastMock).not.toHaveBeenCalled()
      await sent[2]!.answer()
      expect(sent.map(({ items }) => items.length)).toEqual([4, 4, 1])
      const ids = sent.flatMap(({ items }) => items.map((item) => item.acpSessionId))
      expect(new Set(ids).size).toBe(9)

      expect(eventToastMock).toHaveBeenCalledTimes(1)
      const [content, action, options] = eventToastMock.mock.calls[0] as [
        object,
        { onClick: () => void },
        { duration?: number } | undefined,
      ]
      expect(content).toEqual({
        title: 'sidebar:import.batchNotice:{"count":8}',
        description: 'sidebar:import.batchNoticeAttention:{"count":1}',
        warning: true,
      })
      // Background session import feedback keeps eventToast's default 6s duration regardless of notifications.toastDuration.
      expect(options).toBeUndefined()
      action.onClick()
      expect(useSessionImportStore.getState()).toMatchObject({ open: true, hostId: null })
      closeSessionImportDialog()

      await show()
      expect(hook.current.viewState).toBe('batch')
      expect(statuses().filter((status) => status === 'imported')).toHaveLength(8)
      expect(statuses()[5]).toBe('error')

      // Opening a row leaves the failed one to come back to; closing the settled batch does not.
      hook.current.openBatchImportedSession(hook.current.batchItems[0]!)
      await show()
      expect(hook.current.batchActive).toBe(true)
      hook.current.handleOpenChange(false)
      await show()
      expect(hook.current.batchActive).toBe(false)
      hook.unmount()
    })

    it('goes on when the dialog is closed, and only Stop remaining stops it', async () => {
      const { hook, sent, start, show, statuses } = setUp(9)
      await start()
      hook.current.handleOpenChange(false)
      hook.rerender()
      await sent[0]!.answer()
      expect(sent).toHaveLength(2)

      await show()
      expect(statuses().slice(3)).toEqual([
        'imported',
        'running',
        'running',
        'running',
        'running',
        'pending',
      ])
      expect(hook.current.batchRunning).toBe(true)
      hook.current.stopRemainingBatch()
      await sent[1]!.answer()
      expect(sent).toHaveLength(2)
      expect(statuses().filter((status) => status === 'stopped')).toHaveLength(1)
      expect(hook.current.batchRunning).toBe(false)
      expect(eventToastMock).not.toHaveBeenCalled()
      hook.unmount()
    })

    it('keeps the batch of each computer apart', async () => {
      const { hook, sent, start, show } = setUp(5)
      await start()
      await show('remote-1')
      expect(hook.current.batchActive).toBe(false)
      await start()
      expect(sent.map(({ hostId, items }) => [hostId, items.length])).toEqual([
        [null, 4],
        ['remote-1', 4],
      ])
      await sent[0]!.answer()
      expect(sent[2]).toMatchObject({ hostId: null })
      await sent[2]!.answer()
      expect(eventToastMock).toHaveBeenCalledTimes(1)
      expect(hook.current.batchRunning).toBe(true)

      await show()
      expect(hook.current.batchItems.every(({ status }) => status === 'imported')).toBe(true)
      hook.unmount()
    })

    it('stays unfinished while retries run, several at once', async () => {
      const { hook, sent, sessions, start, statuses } = setUp(3)
      await start()
      await sent[0]!.answer(['s1', 's2'])
      expect(hook.current.batchRunning).toBe(false)

      void hook.current.retryBatchItem(sessions[0]!.dedupeKey)
      void hook.current.retryBatchItem(sessions[0]!.dedupeKey)
      void hook.current.retryBatchItem(sessions[1]!.dedupeKey)
      await flushMicrotasks()
      expect(sent.slice(1).map(({ items }) => items.map((i) => i.acpSessionId))).toEqual([
        ['s1'],
        ['s2'],
      ])
      expect(statuses()).toEqual(['running', 'running', 'imported'])
      expect(hook.current.batchRunning).toBe(true)

      await sent[2]!.answer()
      expect(statuses()).toEqual(['running', 'imported', 'imported'])
      expect(hook.current.batchRunning).toBe(true)
      await sent[1]!.answer(['s1'])
      expect(statuses()).toEqual(['error', 'imported', 'imported'])
      expect(hook.current.batchRunning).toBe(false)
      hook.unmount()
    })

    it('retries in the folder that was chosen before', async () => {
      const { hook, sent, sessions, start } = setUp(1)
      openProjectDialogMock.mockResolvedValue('/projects/recovered')
      await start()
      await sent[0]!.answer(['s1'], true)
      const { dedupeKey } = sessions[0]!
      void hook.current.retryBatchItem(dedupeKey)
      await flushMicrotasks()
      await sent[1]!.answer(['s1'])
      void hook.current.retryBatchItem(dedupeKey)
      await flushMicrotasks()
      expect(sent[2]!.items[0]).toMatchObject({ overrideCwd: '/projects/recovered' })
      expect(openProjectDialogMock).toHaveBeenCalledTimes(1)
      hook.unmount()
    })
  })
})
