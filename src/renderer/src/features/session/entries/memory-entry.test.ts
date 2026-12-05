import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import enSession from '@shared/locales/en/session.json'
import zhSession from '@shared/locales/zh-CN/session.json'
import type { MemoryAction, MemoryLayer, MemoryWriteStatus } from '@shared/memory'
import {
  isMemoryProposal,
  isMemoryStep,
  type MemoryWriteEntry,
  type ThreadEntry,
  type ThreadState,
  type ToolEntry,
} from '@shared/thread'

interface CapturedAccessCardProps {
  action: string
  target?: string
  answer: string | null
  title?: (agent: string, action: string) => ReactNode
  words: {
    allow: { session: string; always: string }
    deny: string
    answer: (answer: string) => string
  }
  request: (decision: 'session' | 'always' | 'deny') => Promise<void>
}

const state = vi.hoisted(() => ({
  lastAccessCard: null as CapturedAccessCardProps | null,
  lastToolCallOnActivate: undefined as (() => void) | undefined,
  hostRpc: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  openBot: vi.fn<(botId: string) => void>(),
  openMemoryItem: vi.fn<(...args: unknown[]) => void>(),
}))

vi.mock(
  '@hugeicons/core-free-icons',
  () =>
    new Proxy(
      {},
      {
        get: (_target, prop) => (prop === '__esModule' ? true : prop === 'then' ? undefined : prop),
        has: (_target, prop) => prop !== 'then',
      },
    ),
)

vi.mock('@hugeicons/react', () => ({
  HugeiconsIcon: ({ icon }: { icon: unknown }) =>
    createElement('span', { 'data-icon': String(icon) }),
}))

// In renderToStaticMarkup (SSR), React reads Zustand's getInitialState instead of live getState.
// Wrap zustand's `create` so selector reads during static markup reflect current store state.
vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>()
  const make = <T>(initializer: StateCreator<T, [], []>) => {
    const api = actual.createStore(initializer)
    const read = <U = T>(selector?: (state: T) => U): U =>
      selector ? selector(api.getState()) : (api.getState() as unknown as U)
    return Object.assign(read, api)
  }
  const create = <T>(initializer?: StateCreator<T, [], []>) =>
    initializer ? make(initializer) : (fn: StateCreator<T, [], []>) => make(fn)
  return { ...actual, create }
})

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => state.hostRpc(...args),
  errorCode: () => null,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/stores/view', () => ({
  openBot: (botId: string) => state.openBot(botId),
}))

vi.mock('@renderer/features/settings/memory-items', () => ({
  openMemoryItem: (...args: unknown[]) => state.openMemoryItem(...args),
}))

vi.mock('../markdown', () => ({
  Markdown: ({ markdown }: { markdown: string }) => createElement('div', null, markdown),
}))

vi.mock('../clamp', () => ({
  Clamp: ({ children }: { children: ReactNode }) => createElement('div', null, children),
}))

vi.mock('./access-card', () => ({
  AccessCard: (props: CapturedAccessCardProps) => {
    state.lastAccessCard = props
    return createElement(
      'div',
      { 'data-testid': 'memory-proposal', 'data-answer': props.answer ?? 'pending' },
      props.title
        ? createElement('span', { 'data-part': 'title' }, props.title('Claude', props.action))
        : null,
      createElement('span', { 'data-part': 'action' }, props.action),
      createElement('span', { 'data-part': 'target' }, props.target ?? ''),
      createElement(
        'span',
        { 'data-part': 'status' },
        props.answer ? props.words.answer(props.answer) : props.words.allow.session,
      ),
    )
  },
}))

vi.mock('@renderer/components/affect/tool-call-card', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@renderer/components/affect/tool-call-card')>()
  return {
    ...actual,
    ToolCallCard: (props: Parameters<typeof actual.ToolCallCard>[0]) => {
      state.lastToolCallOnActivate = props.onActivate
      return actual.ToolCallCard(props)
    },
  }
})

const i18n = i18next.createInstance()

function makeMemoryEntry(
  id: string,
  layer: MemoryLayer,
  status: MemoryWriteStatus,
  overrides: Partial<MemoryWriteEntry> = {},
): MemoryWriteEntry {
  const proposal = status === 'proposed' || status === 'accepted' || status === 'declined'
  return {
    kind: 'memory',
    id,
    layer,
    action: 'remember' as MemoryAction,
    memoryId: proposal ? null : `mem-${id}`,
    title: `Memory title ${id}`,
    status,
    undo: status === 'written' ? `undo-${id}` : null,
    draft: proposal
      ? { title: `Draft title ${id}`, description: 'Short summary', body: 'Detailed note' }
      : null,
    after: null,
    ...overrides,
  }
}

function makeToolEntry(id: string): ToolEntry {
  return {
    kind: 'tool',
    id,
    title: 'Read README.md',
    toolKind: 'read',
    status: 'completed',
    content: [],
    locations: [{ path: '/repo/README.md' }],
    permission: null,
    permissionResult: null,
  }
}

function makeSession(id: string, projectPath: string, botId: string | null = null): SessionSummary {
  return {
    id,
    agentId: 'codex',
    projectPath,
    title: 'Bot session',
    status: 'ready',
    attention: null,
    origin: botId ? 'bot_main' : 'user',
    parentId: null,
    createdAt: 1,
    updatedAt: 2,
    archivedAt: null,
    acpSessionId: null,
    turnStartedAt: null,
    lastTurn: null,
    error: null,
    plan: null,
    routine: null,
    subagent: null,
    worktree: null,
    bot: botId ? { botId, role: 'main', name: 'Ops Bot' } : null,
  } as unknown as SessionSummary
}

function threadOf(entries: ThreadEntry[]): ThreadState {
  return {
    session: {} as ThreadState['session'],
    order: entries.map((entry) => entry.id),
    byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
  }
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    ns: ['session'],
    defaultNS: 'session',
    resources: { en: { session: enSession } },
    interpolation: { escapeValue: false },
  })
})

beforeEach(() => {
  state.lastAccessCard = null
  state.lastToolCallOnActivate = undefined
  state.hostRpc.mockReset().mockResolvedValue(undefined)
  state.openBot.mockReset()
  state.openMemoryItem.mockReset()
  vi.stubGlobal('window', {
    innerHeight: 900,
    kettu: {
      platform: 'darwin',
      hostPlatform: () => 'darwin',
    },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('memory entry classification, stepFacts, MemoryEntry and RunGroup (#3163)', () => {
  type Loaded = {
    MEMORY_GLYPH: typeof import('./tool-call-model').MEMORY_GLYPH
    stepFacts: typeof import('./tool-call-model').stepFacts
    MemoryEntry: typeof import('./memory-entry').MemoryEntry
    RunGroup: typeof import('./run-group').RunGroup
    useThreadsStore: typeof import('@renderer/stores/threads').useThreadsStore
    useSessionsStore: typeof import('@renderer/stores/sessions').useSessionsStore
    sessionI18n: typeof import('@renderer/lib/i18n').i18n
  }
  let mods: Loaded

  beforeAll(async () => {
    vi.stubGlobal('window', {
      innerHeight: 900,
      kettu: {
        platform: 'darwin',
        hostPlatform: () => 'darwin',
      },
    })
    const [
      { MEMORY_GLYPH, stepFacts },
      { MemoryEntry },
      { RunGroup },
      { useThreadsStore },
      { useSessionsStore },
      { i18n: sessionI18n },
    ] = await Promise.all([
      import('./tool-call-model'),
      import('./memory-entry'),
      import('./run-group'),
      import('@renderer/stores/threads'),
      import('@renderer/stores/sessions'),
      import('@renderer/lib/i18n'),
    ])
    await sessionI18n.changeLanguage('en')
    mods = {
      MEMORY_GLYPH,
      stepFacts,
      MemoryEntry,
      RunGroup,
      useThreadsStore,
      useSessionsStore,
      sessionI18n,
    }
  }, 30_000)

  function setThread(sessionId: string, entries: ThreadEntry[], botId: string | null = null) {
    mods.useSessionsStore.setState({
      byId: { [sessionId]: makeSession(sessionId, '/repo', botId) },
    })
    mods.useThreadsStore.setState({
      replicas: {
        [sessionId]: {
          seq: 1,
          state: threadOf(entries),
        } as never,
      },
    })
  }

  function renderMemoryEntry(sessionId: string, entryId: string): string {
    return renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(mods.MemoryEntry, { sessionId, entryId, agentName: 'Codex' }),
      ),
    )
  }

  function renderRunGroup(sessionId: string, entryIds: string[], signature: string): string {
    return renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(mods.RunGroup, {
          sessionId,
          entryIds,
          signature,
          projectPath: '/repo',
          agentName: 'Codex',
          latest: false,
        }),
      ),
    )
  }

  it('classifies every memory layer/status pair consistently via isMemoryProposal and isMemoryStep', () => {
    const stepCases: Array<[MemoryLayer, MemoryWriteStatus]> = [
      ['project', 'written'],
      ['project', 'undone'],
      ['bot', 'written'],
      ['bot', 'undone'],
    ]
    for (const [layer, status] of stepCases) {
      const entry = makeMemoryEntry(`${layer}-${status}`, layer, status)
      expect(isMemoryStep(entry), `${layer}/${status} step`).toBe(true)
      expect(isMemoryProposal(entry), `${layer}/${status} proposal`).toBe(false)
    }

    const proposalCases: Array<[MemoryLayer, MemoryWriteStatus]> = [
      ['global', 'proposed'],
      ['global', 'accepted'],
      ['global', 'declined'],
      ['bot', 'proposed'],
      ['bot', 'accepted'],
      ['bot', 'declined'],
    ]
    for (const [layer, status] of proposalCases) {
      const entry = makeMemoryEntry(`${layer}-${status}`, layer, status)
      expect(isMemoryProposal(entry), `${layer}/${status} proposal`).toBe(true)
      expect(isMemoryStep(entry), `${layer}/${status} step`).toBe(false)
    }
  })

  it('returns StepFacts for direct project/Bot memory writes and null for proposals', () => {
    expect(mods.stepFacts('s1', makeMemoryEntry('p1', 'project', 'written'))).toEqual({
      glyph: mods.MEMORY_GLYPH,
      status: 'success',
      time: false,
    })
    expect(mods.stepFacts('s1', makeMemoryEntry('p2', 'project', 'undone'))).toEqual({
      glyph: mods.MEMORY_GLYPH,
      status: 'cancelled',
      time: false,
    })
    expect(mods.stepFacts('s1', makeMemoryEntry('b1', 'bot', 'written'))).toEqual({
      glyph: mods.MEMORY_GLYPH,
      status: 'success',
      time: false,
    })
    expect(mods.stepFacts('s1', makeMemoryEntry('b2', 'bot', 'undone'))).toEqual({
      glyph: mods.MEMORY_GLYPH,
      status: 'cancelled',
      time: false,
    })

    for (const [layer, status] of [
      ['global', 'proposed'],
      ['global', 'accepted'],
      ['global', 'declined'],
      ['bot', 'proposed'],
      ['bot', 'accepted'],
      ['bot', 'declined'],
    ] as const) {
      expect(mods.stepFacts('s1', makeMemoryEntry(`${layer}-${status}`, layer, status))).toBeNull()
    }
  })

  it('renders MemoryEntry for direct Bot writes (written and undone) without crashing', () => {
    const written = makeMemoryEntry('b-written', 'bot', 'written', {
      title: 'Deploy on Fridays requires approval',
    })
    const undone = makeMemoryEntry('b-undone', 'bot', 'undone', {
      title: 'Old Bot rule',
    })
    setThread('s-bot', [written, undone], 'bot-1')

    const writtenHtml = renderMemoryEntry('s-bot', 'b-written')
    expect(writtenHtml).toContain('Remembered')
    expect(writtenHtml).toContain('Deploy on Fridays requires approval')
    expect(writtenHtml).toContain('Undo')
    expect(state.lastAccessCard).toBeNull()
    expect(state.lastToolCallOnActivate).toBeTypeOf('function')
    state.lastToolCallOnActivate?.()
    expect(state.openBot).toHaveBeenCalledWith('bot-1')
    expect(state.openMemoryItem).not.toHaveBeenCalled()

    const undoneHtml = renderMemoryEntry('s-bot', 'b-undone')
    expect(undoneHtml).toContain('Old Bot rule')
    expect(undoneHtml).toContain('Undone')
    expect(undoneHtml).not.toContain('Undo “Old Bot rule”')
  })

  it('does not route a Bot memory step to project memory when the session lacks bot metadata', () => {
    const written = makeMemoryEntry('b-orphan', 'bot', 'written', {
      title: 'Orphaned Bot memory',
    })
    setThread('s-no-bot', [written], null)

    const html = renderMemoryEntry('s-no-bot', 'b-orphan')
    expect(html).toContain('Orphaned Bot memory')
    expect(state.lastToolCallOnActivate).toBeUndefined()
  })

  it('renders MemoryEntry for Bot proposals and global proposals via MemoryProposal with layer-specific copy', () => {
    const botProposed = makeMemoryEntry('bp-1', 'bot', 'proposed', {
      title: 'Preferred channel',
    })
    const botAccepted = makeMemoryEntry('bp-2', 'bot', 'accepted', {
      title: 'Preferred channel',
    })
    const globalProposed = makeMemoryEntry('gp-1', 'global', 'proposed', {
      title: 'User prefers pnpm',
    })
    setThread('s-proposals', [botProposed, botAccepted, globalProposed], 'bot-1')

    const botProposedHtml = renderMemoryEntry('s-proposals', 'bp-1')
    expect(botProposedHtml).toContain('data-testid="memory-proposal"')
    expect(botProposedHtml).toContain('remember something in Bot memory')
    expect(botProposedHtml).toContain('Draft title bp-1')
    expect(botProposedHtml).not.toContain('Global memory always asks')
    expect(state.lastAccessCard?.title).toBeUndefined()
    expect(state.lastAccessCard?.answer).toBeNull()

    const botAcceptedHtml = renderMemoryEntry('s-proposals', 'bp-2')
    expect(botAcceptedHtml).toContain('Saved to Bot memory')
    expect(state.lastAccessCard?.answer).toBe('session')

    const globalProposedHtml = renderMemoryEntry('s-proposals', 'gp-1')
    expect(globalProposedHtml).toContain('remember something about you')
    expect(globalProposedHtml).toContain('Global memory always asks')
    expect(state.lastAccessCard?.title).toBeTypeOf('function')
  })

  it('renders RunGroup containing standalone and grouped Bot memory writes alongside tools and thoughts', () => {
    const thoughtEntry: ThreadEntry = {
      kind: 'thought',
      id: 'h1',
      markdown: '**Checking notes**\nUpdating Bot memory',
      streaming: false,
      durationMs: 1200,
    }
    const toolEntry = makeToolEntry('t1')
    const botMem1 = makeMemoryEntry('m1', 'bot', 'written', { title: 'Keep CI green' })
    const botMem2 = makeMemoryEntry('m2', 'bot', 'undone', { title: 'Temporary note' })
    setThread('s-run', [thoughtEntry, toolEntry, botMem1, botMem2], 'bot-1')

    // Single-item run of one Bot memory write renders directly as MemoryStep.
    const singleHtml = renderRunGroup('s-run', ['m1'], 'm')
    expect(singleHtml).toContain('Remembered')
    expect(singleHtml).toContain('Keep CI green')

    // Multi-step run folding thought, tool, and two Bot memory writes renders cleanly.
    const groupedHtml = renderRunGroup('s-run', ['h1', 't1', 'm1', 'm2'], 'hgmm')
    expect(groupedHtml).toContain('Read README.md')
    expect(groupedHtml).toContain('Updated memory 2 times')
  })

  it('keeps en and zh-CN session memory proposal keys synchronized', () => {
    expect(enSession.memory.globalAlwaysAsks).toBeTruthy()
    expect(zhSession.memory.globalAlwaysAsks).toBeTruthy()
    expect(Object.keys(zhSession.memory.botProposal).sort()).toEqual(
      Object.keys(enSession.memory.botProposal).sort(),
    )
    for (const action of ['remember', 'update', 'forget'] as const) {
      expect(Object.keys(zhSession.memory.botProposal[action]).sort()).toEqual(
        Object.keys(enSession.memory.botProposal[action]).sort(),
      )
    }
  })
})
