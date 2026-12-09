import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand/vanilla'
import type { SessionSummary } from '@shared/agent-host'
import type { WorkflowSuggestion } from '@shared/workflow'

const hostMock = vi.fn()

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: true,
  isHosted: false,
  isRelayPage: false,
  webMode: 'direct',
  webVersion: null,
  windowFrame: 'none',
  hasBand: false,
  hostPlatform: () => 'darwin',
}))

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
  hostAt: vi.fn(),
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

const openBotChatMock = vi.fn()
const openSessionMock = vi.fn()
const revealMessageMock = vi.fn()

vi.mock('@renderer/features/bots/open-bot-chat', () => ({
  openBotChat: (...args: unknown[]) => openBotChatMock(...args),
}))

vi.mock('@renderer/stores/view', () => ({
  openSession: (...args: unknown[]) => openSessionMock(...args),
}))

vi.mock('@renderer/stores/reveal', () => ({
  revealMessage: (...args: unknown[]) => revealMessageMock(...args),
}))

interface EffectSlot {
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
  cleanup?: (() => void) | void
}

interface SubSlot {
  unsubscribe?: () => void
}

interface HookInstance {
  cursor: number
  slots: unknown[]
  effects: (EffectSlot | undefined)[]
  pendingEffects: number[]
  subs: Map<number, SubSlot>
  mounted: boolean
  rendering: boolean
  dirty: boolean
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

function runRender<T>(inst: HookInstance): T {
  if (inst.rendering) {
    inst.dirty = true
    return inst.lastResult as T
  }
  do {
    inst.dirty = false
    inst.rendering = true
    inst.cursor = 0
    const prev = activeInstance
    activeInstance = inst
    try {
      inst.lastResult = inst.renderFn()
    } finally {
      activeInstance = prev
      inst.rendering = false
    }
    flushInstance(inst)
  } while (inst.dirty && inst.mounted)
  return inst.lastResult as T
}

function mountHook<T>(renderFn: () => T) {
  const inst: HookInstance = {
    cursor: 0,
    slots: [],
    effects: [],
    pendingEffects: [],
    subs: new Map(),
    mounted: true,
    rendering: false,
    dirty: false,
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
      for (const sub of inst.subs.values()) sub.unsubscribe?.()
      inst.subs.clear()
      for (const slot of inst.effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      inst.effects.length = 0
    },
  }
}

vi.mock('zustand', async () => {
  const { createStore } = await vi.importActual<typeof import('zustand/vanilla')>('zustand/vanilla')
  return {
    create:
      <T>() =>
      (initializer: StateCreator<T>) => {
        const store = createStore<T>()(initializer)
        const useBound = <U>(selector?: (state: T) => U): U => {
          const inst = activeInstance
          if (inst) {
            const idx = inst.cursor++
            if (!inst.subs.has(idx)) {
              const slot: SubSlot = {}
              slot.unsubscribe = store.subscribe(() => {
                if (inst.mounted) runRender(inst)
              })
              inst.subs.set(idx, slot)
            }
          }
          const state = store.getState()
          return selector ? selector(state) : (state as unknown as U)
        }
        return Object.assign(useBound, store)
      },
  }
})

vi.mock('zustand/react/shallow', () => ({
  useShallow: <T, U>(selector: (state: T) => U) => selector,
}))

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef: <T>(initial: T): { current: T } => {
      const inst = activeInstance!
      const idx = inst.cursor++
      if (!(idx in inst.slots)) inst.slots[idx] = { current: initial }
      return inst.slots[idx] as { current: T }
    },
    useMemo: <T>(factory: () => T, deps: readonly unknown[]): T => {
      const inst = activeInstance!
      const idx = inst.cursor++
      const prev = inst.slots[idx] as { value: T; deps: readonly unknown[] } | undefined
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory()
        inst.slots[idx] = { value, deps }
        return value
      }
      return prev.value
    },
    useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
      const inst = activeInstance!
      const idx = inst.cursor++
      const prev = inst.effects[idx]
      if (!prev || deps === undefined || depsChanged(prev.deps, deps)) {
        inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
        inst.pendingEffects.push(idx)
      }
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useState: <T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
      const inst = activeInstance!
      const idx = inst.cursor++
      if (!(idx in inst.slots)) {
        inst.slots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = inst.slots[idx] as T
        inst.slots[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
        if (inst.mounted) runRender(inst)
      }
      return [inst.slots[idx] as T, setState]
    },
  }
})

import { useHostsStore } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { resetSuggestionsStore, useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import {
  forgetInboxSession,
  inboxHostOpened,
  observeInboxSessionSummary,
  openRequestSession,
  receiveInboxSuggestion,
  resetInboxRequestsStore,
  useInboxRequests,
} from '@renderer/features/overview/use-inbox-requests'
import { entryToInboxItem } from '@renderer/features/overview/inbox-model'

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's-1',
    agentId: 'antigravity',
    projectPath: '/repo',
    title: 'Workflow session',
    status: 'awaiting_permission',
    attention: 'permission',
    permissionCount: 1,
    parentId: null,
    origin: 'user',
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    turnStartedAt: null,
    ...overrides,
  } as SessionSummary
}

function makeSuggestion(
  id: string,
  name: string,
  answer: WorkflowSuggestion['answer'] = { kind: 'waiting' },
  createdAt = 2_000,
): WorkflowSuggestion {
  return {
    id,
    sessionId: 's-1',
    purpose: 'start',
    source: { kind: 'draft', draftId: `draft:${id.slice(4)}` },
    workflow: {
      name,
      description: '',
      locales: {},
      steps: [],
    },
    hash: 'a'.repeat(64),
    approves: true,
    task: 'Do work',
    title: name,
    pace: 'balanced',
    paceReason: null,
    agentId: 'antigravity',
    tools: [],
    facts: { pastMs: null, runs: 0, worktree: false },
    answer,
    createdAt,
  } as unknown as WorkflowSuggestion
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

describe('useInboxRequests (#4618)', () => {
  beforeEach(() => {
    hostMock.mockReset()
    openBotChatMock.mockReset()
    openSessionMock.mockReset()
    revealMessageMock.mockReset()
    resetInboxRequestsStore()
    resetSuggestionsStore()
    useSessionsStore.setState({ byId: {} })
    useThreadsStore.setState({ replicas: {} })
    useHostsStore.setState({ status: null })
  })

  afterEach(() => {
    resetInboxRequestsStore()
    resetSuggestionsStore()
  })

  it('同会话经历 1 -> 0 -> 1 重推新卡后切回总览不再滞留旧卡', async () => {
    const wfs1 = makeSuggestion('wfs-aaaaaaaaaaaa', 'Workflow v1', { kind: 'waiting' }, 1_000)
    const wfs2 = makeSuggestion('wfs-bbbbbbbbbbbb', 'Workflow v2', { kind: 'waiting' }, 2_000)

    const s1Wait1 = makeSummary({ permissionCount: 1, turnStartedAt: 100 })
    observeInboxSessionSummary(s1Wait1)
    useSessionsStore.setState({ byId: { 's-1': s1Wait1 } })
    hostMock.mockResolvedValueOnce({ entries: [], askedAt: {}, suggestions: [wfs1] })

    const view1 = mountHook(() => useInboxRequests([], 'zh-CN'))
    await flushMicrotasks()

    expect(hostMock).toHaveBeenCalledTimes(1)
    expect(view1.current.map((item) => item.key)).toEqual(['suggestion:wfs-aaaaaaaaaaaa'])

    // 切回会话页（卸载总览）
    view1.unmount()

    // 用户发消息提出修改：服务端 turnStarted 让 permissionCount 1 -> 0（注意旧卡 answer.kind 仍为 waiting）
    const s1Turn2 = makeSummary({
      status: 'running',
      attention: 'none',
      permissionCount: 0,
      turnStartedAt: 200,
    })
    observeInboxSessionSummary(s1Turn2)
    useSessionsStore.setState({ byId: { 's-1': s1Turn2 } })

    // Agent 重推新卡 wfs-2，permissionCount 0 -> 1 回到相同计数
    useSuggestionsStore.getState().receive(wfs2)
    receiveInboxSuggestion(wfs2)
    const s1Wait2 = makeSummary({ permissionCount: 1, turnStartedAt: 200 })
    observeInboxSessionSummary(s1Wait2)
    useSessionsStore.setState({ byId: { 's-1': s1Wait2 } })

    // 切回总览页（重新挂载）：必须重新拉取 sessions.requests，呈现最新 wfs-2 而非旧卡 wfs-1
    hostMock.mockResolvedValueOnce({ entries: [], askedAt: {}, suggestions: [wfs2] })
    const view2 = mountHook(() => useInboxRequests([], 'zh-CN'))
    await flushMicrotasks()

    expect(hostMock).toHaveBeenCalledTimes(2)
    expect(view2.current.map((item) => item.key)).toEqual(['suggestion:wfs-bbbbbbbbbbbb'])
    view2.unmount()
  })

  it('关闭旧卡后再次推送新卡（即使停留在总览页且计数同为 1）立即显示新卡且不再空白', async () => {
    const wfs1 = makeSuggestion('wfs-cccccccccccc', 'Workflow Old', { kind: 'waiting' }, 1_000)
    const wfs1Declined = makeSuggestion(
      'wfs-cccccccccccc',
      'Workflow Old',
      { kind: 'declined' },
      1_000,
    )
    const wfs2 = makeSuggestion('wfs-dddddddddddd', 'Workflow New', { kind: 'waiting' }, 3_000)

    const initial = makeSummary({ permissionCount: 1 })
    observeInboxSessionSummary(initial)
    useSessionsStore.setState({ byId: { 's-1': initial } })
    hostMock.mockResolvedValueOnce({ entries: [], askedAt: {}, suggestions: [wfs1] })

    const view = mountHook(() => useInboxRequests([], 'zh-CN'))
    await flushMicrotasks()
    expect(view.current.map((item) => item.key)).toEqual(['suggestion:wfs-cccccccccccc'])

    // 点击「直接在这里做」关闭旧卡
    useSuggestionsStore.getState().receive(wfs1Declined)
    receiveInboxSuggestion(wfs1Declined)
    const afterDecline = makeSummary({ status: 'running', attention: 'none', permissionCount: 0 })
    observeInboxSessionSummary(afterDecline)
    useSessionsStore.setState({ byId: { 's-1': afterDecline } })
    expect(view.current).toEqual([])

    // Agent 再次调用 suggest_workflow 生成新卡 wfs-2，permissionCount 再次回到 1
    hostMock.mockResolvedValueOnce({ entries: [], askedAt: {}, suggestions: [wfs2] })
    useSuggestionsStore.getState().receive(wfs2)
    receiveInboxSuggestion(wfs2)
    const afterResuggest = makeSummary({ permissionCount: 1 })
    observeInboxSessionSummary(afterResuggest)
    useSessionsStore.setState({ byId: { 's-1': afterResuggest } })
    await flushMicrotasks()

    expect(hostMock).toHaveBeenCalledTimes(2)
    expect(view.current.map((item) => item.key)).toEqual(['suggestion:wfs-dddddddddddd'])
    view.unmount()
  })

  it('停留在总览页期间，即使 summary 1->0->1 被合批跳过，新 workflows.suggestion 推送仍立即合并并刷新', async () => {
    const wfs1 = makeSuggestion('wfs-eeeeeeeeeeee', 'Old', { kind: 'waiting' }, 1_000)
    const wfs2 = makeSuggestion('wfs-ffffffffffff', 'New', { kind: 'waiting' }, 2_000)

    const initial = makeSummary({ permissionCount: 1 })
    observeInboxSessionSummary(initial)
    useSessionsStore.setState({ byId: { 's-1': initial } })
    hostMock.mockResolvedValueOnce({ entries: [], askedAt: {}, suggestions: [wfs1] })

    const view = mountHook(() => useInboxRequests([], 'zh-CN'))
    await flushMicrotasks()
    expect(view.current.map((item) => item.key)).toEqual(['suggestion:wfs-eeeeeeeeeeee'])

    // 同一帧只收到新卡推送，尚未看到 permissionCount=0：应立即合并新卡并触发权威拉取清理旧卡
    hostMock.mockResolvedValueOnce({ entries: [], askedAt: {}, suggestions: [wfs2] })
    useSuggestionsStore.getState().receive(wfs2)
    receiveInboxSuggestion(wfs2)
    expect(view.current.map((item) => item.key)).toContain('suggestion:wfs-ffffffffffff')

    await flushMicrotasks()
    expect(hostMock).toHaveBeenCalledTimes(2)
    expect(view.current.map((item) => item.key)).toEqual(['suggestion:wfs-ffffffffffff'])
    view.unmount()
  })

  it('流式输出更新不触发冗余 RPC，主机重连与会话删除按预期失效/清理', async () => {
    const wfs1 = makeSuggestion('wfs-gggggggggggg', 'Steady', { kind: 'waiting' }, 1_000)
    const initial = makeSummary({ permissionCount: 1, updatedAt: 2_000 })
    observeInboxSessionSummary(initial)
    useSessionsStore.setState({ byId: { 's-1': initial } })
    hostMock.mockResolvedValueOnce({ entries: [], askedAt: {}, suggestions: [wfs1] })

    const view = mountHook(() => useInboxRequests([], 'zh-CN'))
    await flushMicrotasks()
    expect(hostMock).toHaveBeenCalledTimes(1)

    // 流式输出仅更新 updatedAt，不应重拉 sessions.requests
    const streaming = makeSummary({ permissionCount: 1, updatedAt: 3_000 })
    observeInboxSessionSummary(streaming)
    useSessionsStore.setState({ byId: { 's-1': streaming } })
    await flushMicrotasks()
    expect(hostMock).toHaveBeenCalledTimes(1)

    // 同卡片重复推送 waiting 事件也不应重拉
    receiveInboxSuggestion(wfs1)
    await flushMicrotasks()
    expect(hostMock).toHaveBeenCalledTimes(1)

    // 主机重连应刷新缓存
    hostMock.mockResolvedValueOnce({ entries: [], askedAt: {}, suggestions: [wfs1] })
    inboxHostOpened(null)
    await flushMicrotasks()
    expect(hostMock).toHaveBeenCalledTimes(2)

    forgetInboxSession('s-1')
    view.unmount()
  })

  it('bot_work 带直审非工具权限时进入 Inbox 并过滤工具条目，openRequestSession 对 bot_main 切对话定位卡片', async () => {
    const botWork = makeSummary({
      id: 'bw-1',
      origin: 'bot_work',
      permissionCount: 2,
      directPermissionCount: 1,
      bot: { botId: 'bot-1', botName: '云效评审助手', role: 'work' },
    })
    const botMain = makeSummary({
      id: 'bm-topic-2',
      origin: 'bot_main',
      permissionCount: 1,
      bot: { botId: 'bot-1', botName: '云效评审助手', role: 'main' },
    })
    observeInboxSessionSummary(botWork)
    observeInboxSessionSummary(botMain)
    useSessionsStore.setState({ byId: { [botWork.id]: botWork, [botMain.id]: botMain } })

    const originEntry = {
      kind: 'browser_origin' as const,
      id: 'e-origin',
      requestId: 7,
      origin: 'https://devops.aliyun.com',
      decision: null,
      after: null,
    }
    const toolEntry = {
      kind: 'tool' as const,
      id: 'e-tool',
      title: 'Run shell',
      toolKind: 'execute' as const,
      status: 'pending' as const,
      locations: [],
      content: [],
      permission: {
        requestId: 'req-tool',
        options: [{ id: 'once', name: 'Allow', kind: 'allow_once' as const }],
      },
      permissionResult: null,
    }

    hostMock.mockImplementation(async (_method: string, params: { sessionId: string }) => {
      if (params.sessionId === botWork.id) {
        return {
          entries: [toolEntry, originEntry],
          askedAt: { 'e-origin': 2_000 },
          suggestions: [],
        }
      }
      return { entries: [originEntry], askedAt: { 'e-origin': 3_000 }, suggestions: [] }
    })

    const view = mountHook(() => useInboxRequests([], 'zh-CN'))
    await flushMicrotasks()

    // bot_work 仅暴露非工具直审项（browser_origin），不重复暴露工具权限；bot_main 正常暴露自身站点授权（按 askedAt 倒序）。
    expect(view.current.map((item) => item.key)).toEqual(['bm-topic-2:e-origin', 'bw-1:e-origin'])

    // 从 Inbox 打开 bot_main 自身站点授权时，精准走 openBotChat 切换对话并定位卡片。
    const mainItem = entryToInboxItem(originEntry, botMain, 3_000)!
    openRequestSession(mainItem)
    expect(openBotChatMock).toHaveBeenCalledWith('bot-1', 'bm-topic-2', 'e-origin')
    expect(openSessionMock).not.toHaveBeenCalled()

    // 从 Inbox 打开 bot_work 的非工具直审项时，直接打开工作会话并定位对应条目。
    const workItem = entryToInboxItem(originEntry, botWork, 2_000)!
    openRequestSession(workItem)
    expect(openSessionMock).toHaveBeenCalledWith('bw-1', '/repo')
    expect(revealMessageMock).toHaveBeenCalledWith({
      sessionId: 'bw-1',
      entryId: 'e-origin',
      pos: null,
    })

    view.unmount()
  })
})
