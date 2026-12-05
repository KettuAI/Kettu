import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import enSession from '@shared/locales/en/session.json'
import zhSession from '@shared/locales/zh-CN/session.json'
import type { PlanEntry, ThreadState } from '@shared/thread'

const state = vi.hoisted(() => ({
  isWeb: false,
  noHover: false,
  phone: false,
  planEntry: null as PlanEntry | null,
  sessionsById: {} as Record<string, SessionSummary>,
  openSessionCalls: [] as Array<{ sessionId: string; projectPath: string }>,
  hoverCardProps: [] as Record<string, unknown>[],
  popoverTriggerProps: [] as Record<string, unknown>[],
  popoverContentProps: [] as Record<string, unknown>[],
  now: 120_000,
}))

vi.mock('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: ReactNode }) => children,
  motion: {
    div: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('div', { className }, children),
    span: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('span', { className }, children),
  },
  useReducedMotion: () => true,
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}))

vi.mock('@renderer/lib/platform', () => ({
  get isWeb() {
    return state.isWeb
  },
}))

vi.mock('@renderer/lib/format', () => ({
  shortDuration: (ms: number) => `${Math.round(ms / 1000)}s`,
}))

vi.mock('@renderer/lib/use-now', () => ({
  subscribeSeconds: () => () => {},
  secondsTime: () => state.now,
}))

vi.mock('@renderer/hooks/use-no-hover', () => ({
  useNoHover: () => state.noHover,
}))

vi.mock('@renderer/features/shell/narrow', () => ({
  usePhoneWindow: () => state.phone,
}))

vi.mock('@renderer/stores/agents', () => ({
  agentName: (agentId: string) =>
    agentId === 'codex' ? 'Codex' : agentId === 'claude-code' ? 'Claude Code' : agentId,
}))

vi.mock('@renderer/stores/sessions', () => ({
  hostOfSession: () => null,
  sessionTitle: (summary: Pick<SessionSummary, 'title'>) => summary.title?.trim() || 'New session',
  childSummaries: (byId: Record<string, SessionSummary>, parentId: string) =>
    Object.values(byId).filter((s) => s.parentId === parentId),
  useSessionsStore: Object.assign(
    <T>(selector: (s: { byId: Record<string, SessionSummary> }) => T) =>
      selector({ byId: state.sessionsById }),
    {
      getState: () => ({ byId: state.sessionsById }),
    },
  ),
}))

vi.mock('@renderer/stores/view', () => ({
  openSession: (sessionId: string, projectPath: string) => {
    state.openSessionCalls.push({ sessionId, projectPath })
  },
}))

vi.mock('./subagent/progress', () => ({
  progressOf: (
    child: Pick<SessionSummary, 'status' | 'createdAt'>,
    digest: { durationMs: number | null } | null,
    now: number,
  ) => {
    const running =
      child.status === 'running' ||
      child.status === 'starting' ||
      child.status === 'awaiting_permission'
    return {
      tools: null,
      elapsedMs: running ? Math.max(0, now - child.createdAt) : (digest?.durationMs ?? null),
      running,
    }
  },
  readSubagent: () => Promise.resolve(),
  useSubagentDigests: () => ({}),
}))

vi.mock('@renderer/components/ui/hover-card', () => ({
  HoverCard: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => {
    state.hoverCardProps.push(props)
    return createElement('div', { 'data-mock-hover-card': '' }, children)
  },
  HoverCardTrigger: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock-hover-trigger': '' }, children),
  HoverCardContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock-hover-content': '' }, children),
}))

vi.mock('@renderer/components/ui/popover', () => ({
  Popover: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock-popover': '' }, children),
  PopoverTrigger: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => {
    state.popoverTriggerProps.push(props)
    return createElement('div', { 'data-mock-popover-trigger': '' }, children)
  },
  PopoverContent: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => {
    state.popoverContentProps.push(props)
    return createElement('div', { 'data-mock-popover-content': '' }, children)
  },
}))

vi.mock('@renderer/stores/threads', () => ({
  useThreadsStore: Object.assign(
    <T>(
      selector: (s: {
        replicas: Record<string, { state: ThreadState | null; plan: PlanEntry | null }>
      }) => T,
    ) => {
      const plan = state.planEntry
      const threadState = plan
        ? ({
            order: [plan.id],
            byId: { [plan.id]: plan },
            session: { waitingBackground: false },
          } as unknown as ThreadState)
        : null
      return selector({
        replicas: {
          s1: {
            state: threadState,
            plan,
          },
        },
      })
    },
    {
      subscribe: () => () => {},
      getState: () => ({ replicas: {} }),
    },
  ),
}))

import { subagentDisplayLabel } from '@shared/plan-subagents'
import { PlanChip, PlanPopoverBody } from './plan-chip'

function makeSummary(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    agentId: 'claude-code',
    projectPath: '/repo',
    scratch: false,
    title: overrides.id,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 60_000,
    updatedAt: 108_000,
    parentId: 's1',
    origin: 'subagent',
    routine: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    ...overrides,
  }
}

function flattenBaseKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = []
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      keys.push(...flattenBaseKeys(value as Record<string, unknown>, full))
    } else {
      keys.push(full.replace(/_(zero|one|two|few|many|other)$/, ''))
    }
  }
  return [...new Set(keys)].sort()
}

describe('PlanChip interaction mode (#3244)', () => {
  beforeEach(() => {
    state.isWeb = false
    state.noHover = false
    state.phone = false
    state.sessionsById = { s1: makeSummary({ id: 's1', parentId: null, origin: 'user' }) }
    state.openSessionCalls = []
    state.hoverCardProps = []
    state.popoverTriggerProps = []
    state.popoverContentProps = []
    state.planEntry = {
      id: 'plan-1',
      kind: 'plan',
      items: [
        { content: 'Inspect header', status: 'completed', priority: 'medium' },
        { content: 'Fix tap behavior', status: 'in_progress', priority: 'high' },
        { content: 'Verify web layout', status: 'pending', priority: 'low' },
      ],
    }
  })

  it('keeps HoverCard on desktop app', () => {
    const html = renderToStaticMarkup(
      createElement(PlanChip, { sessionId: 's1', status: 'running' }),
    )
    expect(html).toContain('data-mock-hover-card')
    expect(html).not.toContain('data-mock-popover')
  })

  it('keeps HoverCard on wide desktop web with hover pointer', () => {
    state.isWeb = true
    const html = renderToStaticMarkup(
      createElement(PlanChip, { sessionId: 's1', status: 'running' }),
    )
    expect(html).toContain('data-mock-hover-card')
    expect(html).not.toContain('data-mock-popover')
  })

  it('switches to click-only Popover on web phone viewport', () => {
    state.isWeb = true
    state.phone = true
    const html = renderToStaticMarkup(
      createElement(PlanChip, { sessionId: 's1', status: 'running' }),
    )
    expect(html).toContain('data-mock-popover')
    expect(html).not.toContain('data-mock-hover-card')
    expect(state.popoverTriggerProps[0]?.openOnHover).toBeUndefined()
    expect(state.popoverContentProps[0]?.collisionPadding).toBe(8)
  })

  it('switches to click-only Popover on touch / no-hover devices', () => {
    state.isWeb = true
    state.noHover = true
    const html = renderToStaticMarkup(
      createElement(PlanChip, { sessionId: 's1', status: 'running' }),
    )
    expect(html).toContain('data-mock-popover')
    expect(html).not.toContain('data-mock-hover-card')
    expect(state.popoverTriggerProps[0]?.openOnHover).toBeUndefined()
  })

  it('does not switch to Popover on desktop app even when narrow if hover is available', () => {
    state.isWeb = false
    state.phone = true
    state.noHover = false
    const html = renderToStaticMarkup(
      createElement(PlanChip, { sessionId: 's1', status: 'running' }),
    )
    expect(html).toContain('data-mock-hover-card')
    expect(html).not.toContain('data-mock-popover')
  })
})

describe('PlanChip subagent jump popover (#3800)', () => {
  beforeEach(() => {
    state.isWeb = false
    state.noHover = false
    state.phone = false
    state.openSessionCalls = []
    state.now = 144_000
  })

  it('uses native 3x3 TurnDots for active steps and running subagents with no circular spinner', () => {
    const childResearch = makeSummary({
      id: 'c1',
      title: 'Research sub-session',
      status: 'ready',
    })
    const childScheduler = makeSummary({
      id: 'c2',
      agentId: 'codex',
      title: 'Scheduler refactor',
      status: 'running',
      createdAt: 60_000,
    })
    const childTests = makeSummary({
      id: 'c3',
      agentId: 'claude-code',
      title: 'Unit test coverage',
      status: 'ready',
      createdAt: 60_000,
      updatedAt: 108_000,
    })
    state.sessionsById = {
      s1: makeSummary({ id: 's1', parentId: null, origin: 'user', agentId: 'claude-code' }),
      c1: childResearch,
      c2: childScheduler,
      c3: childTests,
    }
    state.planEntry = {
      id: 'plan-1',
      kind: 'plan',
      items: [
        {
          content: '1. Audit worktree lifecycle',
          status: 'completed',
          priority: 'medium',
          sessionIds: ['c1'],
        },
        {
          content: '2. Modify scheduler and tests in parallel',
          status: 'in_progress',
          priority: 'high',
          sessionIds: ['c2', 'c3'],
        },
        {
          content: '3. Verify in main session',
          status: 'completed',
          priority: 'medium',
        },
        {
          content: '4. Update PR summary',
          status: 'pending',
          priority: 'low',
        },
      ],
    }

    const html = renderToStaticMarkup(
      createElement(PlanChip, { sessionId: 's1', status: 'running' }),
    )

    // Native 3x3 TurnDots (1 for in_progress step + 1 for running subagent c2).
    expect(html.match(/data-turn-dots/g)).toHaveLength(2)
    expect(html).not.toContain('ui-stc')
    expect(html).not.toContain('animate-spin')

    // Single subagent step renders as clickable button with chip label.
    expect(html).toContain('data-testid="plan-step-0"')
    expect(html).toContain('data-clickable=""')
    expect(html).toContain('Research sub-session')

    // Multi-subagent in_progress step renders count chip and auto-expands indented sublist.
    expect(html).toContain('data-testid="plan-step-chip-1"')
    expect(html).toContain('planChip.subagentCount:{&quot;count&quot;:2}')
    expect(html).toContain('data-testid="plan-step-sublist-1"')
    expect(html).toContain('data-testid="plan-subrow-c2"')
    expect(html).toContain('Scheduler refactor')
    expect(html).toContain('(Codex)')
    expect(html).toContain('data-testid="plan-subrow-c3"')
    expect(html).toContain('Unit test coverage')
    expect(html).toContain('48s')

    // Unlinked completed step stays non-clickable with mainSessionHint title.
    expect(html).toContain('planChip.mainSessionHint')
    expect(html).not.toContain('data-testid="plan-step-chip-2"')
    expect(html).not.toContain('data-testid="plan-step-chip-3"')
  })

  it('renders live running duration when PlanPopoverBody is open and calls onOpenSubagent on click', () => {
    const childSingle = makeSummary({ id: 'c1', title: 'Explore worker', projectPath: '/proj-a' })
    const childRun = makeSummary({
      id: 'c2',
      title: 'Fix worker',
      status: 'running',
      createdAt: 60_000,
      projectPath: '/proj-b',
    })
    const childDone = makeSummary({
      id: 'c3',
      title: 'Test worker',
      status: 'ready',
      createdAt: 60_000,
      updatedAt: 108_000,
      projectPath: '/proj-b',
    })

    const opened: SessionSummary[] = []
    const html = renderToStaticMarkup(
      createElement(PlanPopoverBody, {
        items: [
          { content: 'Step 1', status: 'completed', priority: 'medium', sessionIds: ['c1'] },
          { content: 'Step 2', status: 'in_progress', priority: 'high', sessionIds: ['c2', 'c3'] },
        ],
        stepTimes: [{}, {}],
        stepSessions: [[childSingle], [childRun, childDone]],
        parentAgentId: 'claude-code',
        tone: 'running',
        open: true,
        onOpenSubagent: (child) => opened.push(child),
      }),
    )

    // Running child shows live elapsed duration (144_000 - 60_000 = 84s).
    expect(html).toContain('planChip.subagentStatus.running · 84s')
    expect(html).toContain('planChip.subagentStatus.done · 48s')
    expect(html).toContain('planChip.jumpHint')
    // Single-child step is a button, and unlinked steps are omitted from chips.
    expect(html).toContain('<button type="button" class="ks-plan-step" data-status="completed"')
    expect(opened).toEqual([])
  })

  it('keeps completed multi-subagent steps collapsed by default', () => {
    const c1 = makeSummary({ id: 'c1', title: 'Worker A' })
    const c2 = makeSummary({ id: 'c2', title: 'Worker B' })
    const html = renderToStaticMarkup(
      createElement(PlanPopoverBody, {
        items: [
          { content: 'Step 1', status: 'completed', priority: 'medium', sessionIds: ['c1', 'c2'] },
          { content: 'Step 2', status: 'in_progress', priority: 'medium' },
        ],
        stepTimes: [{}, {}],
        stepSessions: [[c1, c2], []],
        parentAgentId: 'claude-code',
        tone: 'running',
        open: true,
        onOpenSubagent: () => {},
      }),
    )

    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('data-testid="plan-step-sublist-0"')
  })

  it('falls back cleanly when a subagent has no title, using description or fallback label', () => {
    expect(
      subagentDisplayLabel(
        { title: null, description: 'Audit logs', origin: 'subagent' },
        'Sub-agent',
        'New session',
      ),
    ).toBe('Audit logs')
    expect(
      subagentDisplayLabel(
        { title: '  ', description: null, origin: 'subagent' },
        'Sub-agent',
        'New session',
      ),
    ).toBe('Sub-agent')
    expect(
      subagentDisplayLabel(
        { title: null, description: null, origin: 'user' },
        'Sub-agent',
        'New session',
      ),
    ).toBe('New session')
  })

  it('ignores deleted sessionIds so stale links become non-clickable', () => {
    state.sessionsById = { s1: makeSummary({ id: 's1', parentId: null, origin: 'user' }) }
    state.planEntry = {
      id: 'plan-1',
      kind: 'plan',
      items: [
        {
          content: 'Step 1',
          status: 'completed',
          priority: 'medium',
          sessionIds: ['missing-child'],
        },
        { content: 'Step 2', status: 'in_progress', priority: 'medium' },
      ],
    }

    const html = renderToStaticMarkup(
      createElement(PlanChip, { sessionId: 's1', status: 'running' }),
    )
    expect(html).not.toContain('data-clickable=""')
    expect(html).not.toContain('planChip.jumpHint')
  })

  it('renders waiting, failed, and background subagent indicators cleanly', () => {
    const waitingChild = makeSummary({
      id: 'w1',
      title: 'Waiting worker',
      status: 'awaiting_permission',
      permissionCount: 1,
      attention: 'permission',
    })
    const failedChild = makeSummary({
      id: 'f1',
      title: 'Failed worker',
      status: 'failed',
      attention: 'error',
    })
    const bgChild = makeSummary({
      id: 'b1',
      title: 'Background worker',
      status: 'ready',
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
    })

    const html = renderToStaticMarkup(
      createElement(PlanPopoverBody, {
        items: [
          {
            content: 'Parallel workers',
            status: 'in_progress',
            priority: 'high',
            sessionIds: ['w1', 'f1', 'b1'],
          },
        ],
        stepTimes: [{}],
        stepSessions: [[waitingChild, failedChild, bgChild]],
        parentAgentId: 'claude-code',
        tone: 'running',
        open: true,
        onOpenSubagent: () => {},
      }),
    )

    expect(html).toContain('data-tone="waiting"')
    expect(html).toContain('planChip.subagentStatus.waiting')
    expect(html).toContain('data-tone="failed"')
    expect(html).toContain('planChip.subagentStatus.failed')
    expect(html).toContain('data-tone="background"')
    expect(html).toContain('planChip.subagentStatus.background')
    // 1 TurnDots for in_progress step + 1 BackgroundDots for background child.
    expect(html.match(/data-turn-dots/g)).toHaveLength(2)
  })

  it('keeps en and zh-CN planChip locale keys synchronized', () => {
    expect(flattenBaseKeys(zhSession.planChip)).toEqual(flattenBaseKeys(enSession.planChip))
  })
})
