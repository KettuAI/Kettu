// Verifies active routine running badge (native 3x3 TurnDots), menu items, and duplicate/view-run actions.

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { RoutineRun, RoutineView } from '@shared/routines'
import enRoutines from '@shared/locales/en/routines.json'

const { hostMock, openRoutineMock, openSessionMock, routineHostMock, secondsNow, storeState } =
  vi.hoisted(() => ({
    hostMock: vi.fn<(method: string, params: unknown) => Promise<unknown>>(),
    openRoutineMock: vi.fn(),
    openSessionMock: vi.fn(),
    routineHostMock: vi.fn<(id: string) => string | null>(() => null),
    secondsNow: { value: 1_078_400 },
    storeState: {
      runs: {} as Record<string, { items: Array<RoutineRun & { session: SessionSummary | null }> }>,
      loadRuns: vi.fn<(routineId: string) => Promise<void>>(async () => {}),
      sessionsById: {} as Record<string, SessionSummary>,
      upsertSession: vi.fn<(summary: SessionSummary) => void>(),
    },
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

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => createElement('span', { 'data-testid': 'icon' }),
}))

vi.mock('@renderer/lib/use-now', () => ({
  useNow: () => secondsNow.value,
  useSeconds: () => secondsNow.value,
}))

vi.mock('@renderer/lib/host', () => ({
  host: (method: string, params: unknown) => hostMock(method, params),
  routineHost: (id: string) => routineHostMock(id),
}))

vi.mock('@renderer/stores/routines', () => ({
  useRoutinesStore: {
    getState: () => ({
      runs: storeState.runs,
      loadRuns: storeState.loadRuns,
    }),
  },
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: {
    getState: () => ({
      byId: storeState.sessionsById,
      upsert: storeState.upsertSession,
    }),
  },
}))

vi.mock('@renderer/stores/view', () => ({
  openRoutine: (...args: unknown[]) => openRoutineMock(...args),
  openSession: (...args: unknown[]) => openSessionMock(...args),
}))

import { i18n as appI18n } from '@renderer/lib/i18n'
import { duplicateRoutine, openActiveRun } from './actions'
import { routineMenu } from './menu-items'
import { RunningBadge, RunMark } from './run-mark'

const testI18n = i18next.createInstance()

function makeRun(overrides: Partial<RoutineRun> = {}): RoutineRun {
  return {
    id: 'run-1',
    routineId: 'r-abcdef123456',
    trigger: 'manual',
    scheduledFor: null,
    count: 1,
    status: 'running',
    reason: null,
    sessionId: 'sess-active-1',
    startedAt: 1_000_000,
    endedAt: null,
    workingMs: 0,
    stopReason: null,
    error: null,
    output: null,
    usage: null,
    changedFiles: [],
    seen: false,
    ...overrides,
  }
}

function makeRoutine(overrides: Partial<RoutineView> = {}): RoutineView {
  return {
    id: 'r-abcdef123456',
    name: 'Morning triage',
    prompt: 'Summarize open issues.',
    agentId: 'claude-code',
    projectPath: '/workspace/kettu',
    options: [{ id: 'model', value: 'claude-opus-4-1' }],
    trigger: {
      kind: 'schedule',
      schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' },
    },
    scope: { level: 'read', web: false },
    timeLimitMinutes: 60,
    keptRunSessions: 100,
    enabled: true,
    createdAt: 100,
    updatedAt: 200,
    checkedThrough: 200,
    state: 'on',
    nextRunAt: 300,
    pause: null,
    activeRun: null,
    lastRun: null,
    unseen: { failed: 0, ended: 0 },
    runs: 1,
    sessions: 1,
    ...overrides,
  }
}

function makeSessionSummary(id: string): SessionSummary {
  return {
    id,
    title: 'Routine run',
    agentId: 'claude-code',
    projectPath: '/workspace/kettu',
    origin: 'routine',
    createdAt: 1_000_000,
    updatedAt: 1_000_000,
    status: 'running',
  } as SessionSummary
}

describe('routine running indicator, menu, and actions', () => {
  beforeAll(async () => {
    await appI18n.changeLanguage('en')
    await testI18n.use(initReactI18next).init({
      lng: 'en',
      ns: ['routines'],
      defaultNS: 'routines',
      resources: { en: { routines: enRoutines } },
      interpolation: { escapeValue: false },
    })
  })

  beforeEach(() => {
    hostMock.mockReset()
    openRoutineMock.mockReset()
    openSessionMock.mockReset()
    routineHostMock.mockReset()
    routineHostMock.mockReturnValue(null)
    storeState.runs = {}
    storeState.loadRuns.mockReset()
    storeState.loadRuns.mockResolvedValue(undefined)
    storeState.sessionsById = {}
    storeState.upsertSession.mockReset()
    secondsNow.value = 1_078_400
  })

  it('renders RunningBadge with native 3x3 TurnDots and elapsed duration, never an SVG spinner', () => {
    const runningHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n: testI18n },
        createElement(RunningBadge, { status: 'running', since: 1_000_000 }),
      ),
    )
    expect(runningHtml).toContain('data-turn-dots="true"')
    expect(runningHtml).toContain('text-(--attention)')
    expect(runningHtml).toContain('Running · 1m 18s')
    expect(runningHtml).not.toContain('<svg')

    const startingHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n: testI18n },
        createElement(RunningBadge, { status: 'starting', since: 1_000_000 }),
      ),
    )
    expect(startingHtml).toContain('data-turn-dots="true"')
    expect(startingHtml).toContain('Starting')
    expect(startingHtml).not.toContain('<svg')

    const markStarting = renderToStaticMarkup(createElement(RunMark, { status: 'starting' }))
    const markRunning = renderToStaticMarkup(createElement(RunMark, { status: 'running' }))
    expect(markStarting).toContain('data-turn-dots="true"')
    expect(markRunning).toContain('data-turn-dots="true"')
    expect(markStarting).not.toContain('<svg')
  })

  it('exposes view-running-session, stop, and duplicate when active, and run-now + duplicate when idle', () => {
    const t = testI18n.getFixedT('en', 'routines')
    const callbacks = {
      onOpen: vi.fn(),
      onViewRun: vi.fn(),
      onStopRun: vi.fn(),
      onRunNow: vi.fn(),
      onDuplicate: vi.fn(),
      onToggle: vi.fn(),
      onDelete: vi.fn(),
    }

    const activeItems = routineMenu(makeRoutine({ activeRun: makeRun() }), t, callbacks)
    expect(activeItems.map((item) => item.label)).toEqual([
      'Open',
      'View running session',
      'Stop',
      'Duplicate',
      'Turn off',
      'Delete…',
    ])
    expect(activeItems.find((item) => item.label === 'Stop')?.danger).toBe(true)

    const queuedItems = routineMenu(
      makeRoutine({ activeRun: makeRun({ status: 'queued', sessionId: null }) }),
      t,
      callbacks,
    )
    expect(queuedItems.map((item) => item.label)).toEqual([
      'Open',
      'Stop',
      'Duplicate',
      'Turn off',
      'Delete…',
    ])

    const idleItems = routineMenu(makeRoutine({ activeRun: null }), t, callbacks)
    expect(idleItems.map((item) => item.label)).toEqual([
      'Open',
      'Run now',
      'Duplicate',
      'Turn off',
      'Delete…',
    ])
  })

  it('opens active run session from cache or direct host fallback when loadRuns skips', async () => {
    const summary = makeSessionSummary('sess-active-1')
    const routine = makeRoutine({ activeRun: makeRun({ sessionId: summary.id }) })

    // Falls back to host('routines.runs') when sessions store and loadRuns cache are both empty.
    hostMock.mockResolvedValue({
      runs: [{ ...routine.activeRun!, session: summary }],
      older: null,
    })

    await openActiveRun(routine)

    expect(storeState.loadRuns).toHaveBeenCalledWith(routine.id)
    expect(hostMock).toHaveBeenCalledWith('routines.runs', { routineId: routine.id })
    expect(storeState.upsertSession).toHaveBeenCalledWith(summary)
    expect(openSessionMock).toHaveBeenCalledWith(summary.id, summary.projectPath)
  })

  it('opens New routine with a full prefilled duplicate draft and owning hostId', () => {
    routineHostMock.mockReturnValue('host-remote-9')
    const routine = makeRoutine()

    duplicateRoutine(routine)

    expect(openRoutineMock).toHaveBeenCalledWith(null, {
      duplicate: {
        sourceId: routine.id,
        hostId: 'host-remote-9',
        draft: expect.objectContaining({
          name: 'Morning triage (Copy)',
          prompt: routine.prompt,
          agentId: routine.agentId,
          projectPath: routine.projectPath,
          options: routine.options,
        }),
      },
    })
  })
})
