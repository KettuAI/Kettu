import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary, SessionUsageItem } from '@shared/agent-host'
import type { SessionUsage } from '@shared/thread'
import enCommon from '@shared/locales/en/common.json'
import enSession from '@shared/locales/en/session.json'
import zhSession from '@shared/locales/zh-CN/session.json'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import {
  FINISHED_FILTER_THRESHOLD,
  FINISHED_PAGE_SIZE,
  buildSessionFamily,
  familyMemberStatus,
  fetchFamilyUsages,
  filterFinishedSubagents,
  isFinishedSubagent,
  mergeFamilyUsageSources,
  paginateFinishedSubagents,
  partitionFamilyMembers,
  resolveSessionFamily,
  rollupFamilyUsage,
  selectFamilyMember,
  selectSessionFamilyMembers,
  summarizeFamilyTrigger,
  type MemberUsageState,
} from './session-family-model'

const { mocks, storeState } = vi.hoisted(() => ({
  mocks: {
    hostAt: vi.fn(),
    openSession: vi.fn(),
    backTo: vi.fn((_view: unknown, open: () => void) => open()),
  },
  storeState: {
    sessionsById: {} as Record<string, SessionSummary>,
    replicas: {} as Record<
      string,
      {
        status: 'loading' | 'ready' | 'error'
        state: { session: { usage: SessionUsage | null } } | null
      }
    >,
  },
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const lookup = (obj: Record<string, unknown>, path: string): string | undefined => {
        let cur: unknown = obj
        for (const part of path.split('.')) {
          if (typeof cur !== 'object' || cur === null || !(part in cur)) return undefined
          cur = (cur as Record<string, unknown>)[part]
        }
        return typeof cur === 'string' ? cur : undefined
      }
      const dict = enSession as unknown as Record<string, unknown>
      const count = typeof params?.count === 'number' ? params.count : undefined
      const text =
        (count === 1 ? lookup(dict, `${key}_one`) : undefined) ??
        (count !== undefined ? lookup(dict, `${key}_other`) : undefined) ??
        lookup(dict, key) ??
        key
      if (!params) return text
      return text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? ''))
    },
  }),
}))

vi.mock('@renderer/lib/i18n', () => ({
  currentLocale: () => 'en',
  i18n: {
    t: (key: string, params?: Record<string, unknown>) => {
      const lookup = (obj: Record<string, unknown>, path: string): string | undefined => {
        let cur: unknown = obj
        for (const part of path.split('.')) {
          if (typeof cur !== 'object' || cur === null || !(part in cur)) return undefined
          cur = (cur as Record<string, unknown>)[part]
        }
        return typeof cur === 'string' ? cur : undefined
      }
      const dict = enCommon as unknown as Record<string, unknown>
      const count = typeof params?.count === 'number' ? params.count : undefined
      const text =
        (count === 1 ? lookup(dict, `${key}_one`) : undefined) ??
        (count !== undefined ? lookup(dict, `${key}_other`) : undefined) ??
        lookup(dict, key) ??
        key
      if (!params) return text
      return text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? ''))
    },
  },
}))

vi.mock('@renderer/lib/host', () => ({
  hostAt: (...args: unknown[]) => mocks.hostAt(...args),
}))

vi.mock('@renderer/app/history', () => ({
  backTo: (view: unknown, open: () => void) => mocks.backTo(view, open),
}))

vi.mock('@renderer/stores/view', () => ({
  openSession: (...args: unknown[]) => mocks.openSession(...args),
  openRoutine: vi.fn(),
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: <T>(
    selector: (state: {
      byId: Record<string, SessionSummary>
      regeneratingTitles: Record<string, true>
    }) => T,
  ) =>
    selector({
      byId: storeState.sessionsById,
      regeneratingTitles:
        (storeState as { regeneratingTitles?: Record<string, true> }).regeneratingTitles ?? {},
    }),
  hostOfSession: (summary: Pick<SessionSummary, 'projectPath'>) => hostOfPath(summary.projectPath),
  sessionTitle: (summary: Pick<SessionSummary, 'title' | 'id'>) => summary.title ?? summary.id,
  sessionArchived: (byId: Record<string, SessionSummary>, id: string) =>
    Boolean(byId[id]?.archivedAt),
  childSummaries: (byId: Record<string, SessionSummary>, parentId: string) =>
    Object.values(byId).filter((s) => s.parentId === parentId),
}))

vi.mock('@renderer/stores/threads', () => ({
  useThreadsStore: <T>(selector: (state: { replicas: typeof storeState.replicas }) => T) =>
    selector({ replicas: storeState.replicas }),
}))

vi.mock('@renderer/stores/agents', () => ({
  agentName: (agentId: string) =>
    agentId === 'claude-code' ? 'Claude Code' : agentId === 'codex' ? 'Codex' : agentId,
  agentsOn: () => ({ byId: {}, order: [] }),
  useAgentsStore: <T>(
    selector: (state: {
      byId: Record<string, never>
      order: string[]
      hosts: Record<string, never>
    }) => T,
  ) => selector({ byId: {}, order: [], hosts: {} }),
}))

vi.mock('@renderer/stores/projects', () => ({
  useProjectsStore: <T>(selector: (state: { projects: unknown[] }) => T) =>
    selector({ projects: [] }),
  isSessionInArchivedProject: () => false,
}))

vi.mock('@renderer/stores/routines', () => ({
  useRoutinesStore: <T>(selector: (state: { byId: Record<string, unknown> }) => T) =>
    selector({ byId: {} }),
}))

vi.mock('@renderer/stores/tasks', () => ({
  useTasksStore: <T>(selector: (state: { summaries: Record<string, unknown> }) => T) =>
    selector({ summaries: {} }),
  taskFrom: () => undefined,
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: ({ agent }: { agent: string }) => createElement('span', { 'data-agent-mark': agent }),
}))

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => createElement('span', { 'data-icon': '' }),
}))

vi.mock('@renderer/components/ui/popover', () => ({
  Popover: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  PopoverTrigger: ({ render }: { render: ReactNode }) => createElement('div', null, render),
  PopoverContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  TooltipTrigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) =>
    createElement('div', null, render ?? children),
  TooltipContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))

vi.mock('@renderer/features/split/pane-context', () => ({
  usePane: () => ({ paneId: 'pane-1', focused: true, cornered: false }),
}))

vi.mock('@renderer/features/split/session-drag-model', () => ({
  usePaneDragSource: () => ({ ref: () => undefined }),
}))

vi.mock('@renderer/features/git/pr-bar-chip', () => ({
  PrBarChip: () => null,
}))

vi.mock('@renderer/features/shell/header-tools', () => ({
  HeaderTools: () => null,
  SessionMoreMenu: () => null,
}))

vi.mock('@renderer/features/tasks/step-crumb', () => ({
  StepRoundBadge: () => null,
  TaskCrumb: () => null,
  TaskCrumbLink: () => null,
}))

vi.mock('@renderer/features/tasks/use-task', () => ({
  useStepSessionTitle: () => null,
}))

vi.mock('@renderer/features/session/plan-chip', () => ({
  PlanChip: () => null,
}))

vi.mock('@renderer/features/session/viewers-chip', () => ({
  ViewersChip: () => null,
}))

vi.mock('@renderer/features/session/session-header-hooks', () => ({
  useBranchNavigatorState: () => ({
    supported: false,
    data: null,
    branchCount: 0,
    hasBranches: false,
    blocked: null,
    setData: () => undefined,
  }),
  useSessionWorkspaceModel: () => null,
  useSessionPlanState: () => null,
}))

vi.mock('@renderer/features/session/use-session-viewers', () => ({
  useSessionViewers: () => null,
}))

vi.mock('@renderer/features/session/session-header-overflow', () => ({
  SessionHeaderOverflow: () => null,
}))

vi.mock('@renderer/features/session/worktree/worktree-tag', () => ({
  WorktreeBarChip: () => null,
}))

vi.mock('@renderer/features/shell/top-bar', () => ({
  TopBar: ({ children }: { children?: ReactNode }) => createElement('header', null, children),
  NoDrag: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))

vi.mock('@renderer/features/sidebar/session-menu', () => ({
  SessionTitleField: () => null,
}))

vi.mock('@renderer/features/sidebar/use-renaming', () => ({
  useRenaming: () => ({
    renaming: false,
    start: () => undefined,
    finish: () => undefined,
    menu: { onRename: () => undefined, onLeave: () => undefined },
  }),
}))

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    agentId: 'claude-code',
    projectPath: '/repo/kettu',
    scratch: false,
    title: overrides.id,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 100,
    updatedAt: 100,
    parentId: null,
    origin: 'user',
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

function makeUsage(overrides: {
  total?: number
  input?: number
  output?: number
  cacheRead?: number | null
  cacheWrite?: number | null
  cost?: { amount: number; currency: string } | null
  noTokens?: boolean
}): SessionUsage {
  return {
    used: 10_000,
    size: 200_000,
    cost: overrides.cost === undefined ? { amount: 0.5, currency: 'USD' } : overrides.cost,
    tokens: overrides.noTokens
      ? null
      : {
          total: overrides.total ?? 10_000,
          input: overrides.input ?? 3_000,
          output: overrides.output ?? 2_000,
          thought: null,
          cacheRead: overrides.cacheRead === undefined ? 4_000 : overrides.cacheRead,
          cacheWrite: overrides.cacheWrite === undefined ? 1_000 : overrides.cacheWrite,
        },
  }
}

function flattenBaseKeys(obj: Record<string, unknown>, prefix = ''): Set<string> {
  const keys = new Set<string>()
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const nested of flattenBaseKeys(value as Record<string, unknown>, full)) {
        keys.add(nested)
      }
    } else {
      keys.add(full.replace(/_(zero|one|two|few|many|other)$/, ''))
    }
  }
  return keys
}

beforeEach(() => {
  mocks.hostAt.mockReset()
  mocks.openSession.mockReset()
  mocks.backTo.mockClear()
  storeState.sessionsById = {}
  storeState.replicas = {}
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('resolveSessionFamily', () => {
  it('returns null for standalone sessions with no parent and no children', () => {
    const solo = makeSession({ id: 'solo', title: 'Solo work' })
    expect(resolveSessionFamily({ solo }, 'solo')).toBeNull()
    expect(resolveSessionFamily({ solo }, 'missing')).toBeNull()
  })

  it('resolves the same ordered tree from parent, child, and nested grandchild views', () => {
    const root = makeSession({ id: 'root', title: 'Main task', createdAt: 10 })
    const childB = makeSession({
      id: 'child-b',
      parentId: 'root',
      title: 'Second child',
      createdAt: 30,
      status: 'running',
    })
    const childA = makeSession({
      id: 'child-a',
      parentId: 'root',
      title: 'First child',
      createdAt: 20,
      origin: 'subagent',
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    const grand = makeSession({
      id: 'grand',
      parentId: 'child-a',
      title: 'Grandchild',
      createdAt: 25,
      status: 'failed',
    })
    const prepared = makeSession({
      id: 'draft',
      parentId: 'root',
      createdAt: 40,
      prepared: { agentId: 'codex', projectPath: '/repo/kettu' } as never,
    })
    const archivedChild = makeSession({
      id: 'archived',
      parentId: 'root',
      createdAt: 50,
      archivedAt: 999,
    })

    const byId = {
      root,
      'child-b': childB,
      'child-a': childA,
      grand,
      draft: prepared,
      archived: archivedChild,
    }

    const fromRoot = resolveSessionFamily(byId, 'root')
    expect(fromRoot).not.toBeNull()
    expect(fromRoot!.root.id).toBe('root')
    expect(fromRoot!.parent).toBeNull()
    expect(fromRoot!.childCount).toBe(3)
    expect(fromRoot!.members.map((m) => [m.summary.id, m.depth, m.isRoot, m.isCurrent])).toEqual([
      ['root', 0, true, true],
      ['child-a', 1, false, false],
      ['grand', 2, false, false],
      ['child-b', 1, false, false],
    ])
    expect(fromRoot!.activity).toEqual({
      waitingCount: 1,
      errorCount: 1,
      runningCount: 1,
      backgroundCount: 0,
      startingCount: 0,
      hasActive: true,
    })

    const fromGrand = resolveSessionFamily(byId, 'grand')
    expect(fromGrand).not.toBeNull()
    expect(fromGrand!.root.id).toBe('root')
    expect(fromGrand!.parent?.id).toBe('child-a')
    expect(fromGrand!.members.find((m) => m.summary.id === 'child-a')?.isDirectParent).toBe(true)
    expect(fromGrand!.members.find((m) => m.summary.id === 'grand')?.isCurrent).toBe(true)
  })

  it('guards against parent cycles without infinite loops', () => {
    const a = makeSession({ id: 'a', parentId: 'b', createdAt: 1 })
    const b = makeSession({ id: 'b', parentId: 'a', createdAt: 2 })
    const family = resolveSessionFamily({ a, b }, 'a')
    expect(family).not.toBeNull()
    expect(family!.members.map((m) => m.summary.id)).toEqual(['b', 'a'])
  })

  it('keeps archived children visible when viewing an archived family root', () => {
    const root = makeSession({ id: 'root', archivedAt: 500, createdAt: 1 })
    const child = makeSession({ id: 'child', parentId: 'root', archivedAt: 500, createdAt: 2 })
    const family = resolveSessionFamily({ root, child }, 'root')
    expect(family?.members.map((m) => m.summary.id)).toEqual(['root', 'child'])
  })
})

describe('familyMemberStatus', () => {
  it('applies priority order consistently across all live states', () => {
    expect(
      familyMemberStatus(
        makeSession({ id: 's', status: 'running', permissionCount: 1, attention: 'error' }),
        false,
      ),
    ).toBe('waiting')
    expect(familyMemberStatus(makeSession({ id: 's', status: 'failed' }), false)).toBe('error')
    expect(familyMemberStatus(makeSession({ id: 's', status: 'auth_required' }), false)).toBe(
      'auth',
    )
    expect(familyMemberStatus(makeSession({ id: 's', status: 'running' }), false)).toBe('running')
    expect(
      familyMemberStatus(
        makeSession({ id: 's', status: 'running', phase: 'waiting_background' }),
        false,
      ),
    ).toBe('background')
    expect(
      familyMemberStatus(
        makeSession({
          id: 's',
          status: 'ready',
          stillRunning: { commands: 1, subagents: 0, reportsBack: false },
        }),
        false,
      ),
    ).toBe('background')
    expect(familyMemberStatus(makeSession({ id: 's', status: 'starting' }), false)).toBe('starting')
    expect(familyMemberStatus(makeSession({ id: 's', attention: 'unread' }), false)).toBe('unread')
    expect(familyMemberStatus(makeSession({ id: 's', attention: 'unread' }), true)).toBe('idle')
    expect(
      familyMemberStatus(makeSession({ id: 's', origin: 'subagent', attention: 'unread' }), false),
    ).toBe('idle')
  })
})

describe('rollupFamilyUsage (verifiable totals & never treating unknown as zero)', () => {
  const members = [
    { summary: makeSession({ id: 'parent' }) },
    { summary: makeSession({ id: 'child-1', parentId: 'parent' }) },
    { summary: makeSession({ id: 'child-2', parentId: 'parent', origin: 'subagent' }) },
  ]

  it('sums tokens (including cache in input) and USD cost accurately when all members report', () => {
    const usageById: Record<string, MemberUsageState> = {
      parent: {
        loadState: 'ready',
        usage: makeUsage({
          total: 120_000,
          input: 10_000,
          output: 20_000,
          cacheRead: 80_000,
          cacheWrite: 10_000,
          cost: { amount: 0.6, currency: 'USD' },
        }),
      },
      'child-1': {
        loadState: 'ready',
        usage: makeUsage({
          total: 45_000,
          input: 15_000,
          output: 5_000,
          cacheRead: 20_000,
          cacheWrite: 5_000,
          cost: { amount: 0.25, currency: 'USD' },
        }),
      },
      'child-2': {
        loadState: 'ready',
        usage: makeUsage({
          total: 10_000,
          input: 8_000,
          output: 2_000,
          cacheRead: null,
          cacheWrite: null,
          cost: { amount: 0.15, currency: 'USD' },
        }),
      },
    }

    const rollup = rollupFamilyUsage(members, usageById)
    expect(rollup.tokens).toEqual({
      total: 175_000,
      input: 148_000,
      output: 27_000,
      cacheRead: 100_000,
      cacheWrite: 15_000,
      knownCount: 3,
      missingCount: 0,
      partial: false,
    })
    expect(rollup.cost.totals).toHaveLength(1)
    expect(rollup.cost.totals[0]!.currency).toBe('USD')
    expect(rollup.cost.totals[0]!.amount).toBeCloseTo(1.0, 6)
    expect(rollup.cost.knownCount).toBe(3)
    expect(rollup.cost.missingCount).toBe(0)
    expect(rollup.cost.partial).toBe(false)
    expect(rollup.missingBothCount).toBe(0)
  })

  it('marks partial cost explicitly when a child has tokens but no cost data', () => {
    const usageById: Record<string, MemberUsageState> = {
      parent: {
        loadState: 'ready',
        usage: makeUsage({ total: 100_000, cost: { amount: 0.5, currency: 'USD' } }),
      },
      'child-1': {
        loadState: 'ready',
        usage: makeUsage({ total: 40_000, cost: null }),
      },
      'child-2': {
        loadState: 'ready',
        usage: null,
      },
    }

    const rollup = rollupFamilyUsage(members, usageById)
    expect(rollup.tokens.total).toBe(140_000)
    expect(rollup.tokens.knownCount).toBe(2)
    expect(rollup.tokens.missingCount).toBe(1)
    expect(rollup.tokens.partial).toBe(true)

    expect(rollup.cost.totals).toEqual([{ currency: 'USD', amount: 0.5 }])
    expect(rollup.cost.knownCount).toBe(1)
    expect(rollup.cost.missingCount).toBe(2)
    expect(rollup.cost.partial).toBe(true)
    expect(rollup.missingBothCount).toBe(1)
    expect(rollup.sameMissingSet).toBe(false)
  })

  it('returns null tokens and empty cost totals (NEVER 0 or $0.00) when all members lack data', () => {
    const usageById: Record<string, MemberUsageState> = {
      parent: { loadState: 'ready', usage: null },
      'child-1': { loadState: 'ready', usage: makeUsage({ noTokens: true, cost: null }) },
      'child-2': { loadState: 'error', usage: null },
    }

    const rollup = rollupFamilyUsage(members, usageById)
    expect(rollup.tokens.total).toBeNull()
    expect(rollup.tokens.input).toBeNull()
    expect(rollup.tokens.output).toBeNull()
    expect(rollup.tokens.knownCount).toBe(0)
    expect(rollup.tokens.missingCount).toBe(3)
    expect(rollup.tokens.partial).toBe(false)

    expect(rollup.cost.totals).toEqual([])
    expect(rollup.cost.knownCount).toBe(0)
    expect(rollup.cost.missingCount).toBe(3)
    expect(rollup.cost.partial).toBe(false)
    expect(rollup.errorCount).toBe(1)
    expect(rollup.sameMissingSet).toBe(true)
  })

  it('distinguishes explicit known zero from missing usage data', () => {
    const two = members.slice(0, 2)
    const usageById: Record<string, MemberUsageState> = {
      parent: {
        loadState: 'ready',
        usage: makeUsage({
          total: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { amount: 0, currency: 'USD' },
        }),
      },
      'child-1': {
        loadState: 'ready',
        usage: makeUsage({
          total: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { amount: 0, currency: 'USD' },
        }),
      },
    }

    const rollup = rollupFamilyUsage(two, usageById)
    expect(rollup.tokens.total).toBe(0)
    expect(rollup.tokens.knownCount).toBe(2)
    expect(rollup.tokens.missingCount).toBe(0)
    expect(rollup.cost.totals).toEqual([{ currency: 'USD', amount: 0 }])
    expect(rollup.cost.knownCount).toBe(2)
    expect(rollup.cost.missingCount).toBe(0)
  })

  it('keeps distinct currencies separate instead of summing them together', () => {
    const two = members.slice(0, 2)
    const usageById: Record<string, MemberUsageState> = {
      parent: {
        loadState: 'ready',
        usage: makeUsage({ total: 1000, cost: { amount: 1.5, currency: 'cny' } }),
      },
      'child-1': {
        loadState: 'ready',
        usage: makeUsage({ total: 2000, cost: { amount: 0.4, currency: 'USD' } }),
      },
    }

    const rollup = rollupFamilyUsage(two, usageById)
    expect(rollup.cost.totals).toEqual([
      { currency: 'USD', amount: 0.4 },
      { currency: 'CNY', amount: 1.5 },
    ])
  })

  it('tracks loading members separately without counting them as missing or zero', () => {
    const two = members.slice(0, 2)
    const usageById: Record<string, MemberUsageState> = {
      parent: {
        loadState: 'ready',
        usage: makeUsage({ total: 5_000, cost: { amount: 0.1, currency: 'USD' } }),
      },
      'child-1': { loadState: 'loading', usage: null },
    }
    const rollup = rollupFamilyUsage(two, usageById)
    expect(rollup.loadingCount).toBe(1)
    expect(rollup.tokens.total).toBe(5_000)
    expect(rollup.tokens.missingCount).toBe(0)
    expect(rollup.cost.missingCount).toBe(0)
  })
})

describe('fetchFamilyUsages & mergeFamilyUsageSources', () => {
  it('groups requests by host and isolates host failures as error state', async () => {
    const remoteHostId = '0123456789abcdef0123456789abcdef'
    const members = [
      { summary: makeSession({ id: 'local-1', projectPath: '/repo/a' }) },
      {
        summary: makeSession({
          id: 'remote-1',
          parentId: 'local-1',
          projectPath: onHost(remoteHostId, '/srv/a'),
        }),
      },
    ]
    const localUsage = makeUsage({ total: 8_000, cost: { amount: 0.2, currency: 'USD' } })
    const fetcher = vi.fn(
      async (
        hostId: string | null,
        sessionIds: string[],
      ): Promise<{ sessions: SessionUsageItem[] }> => {
        if (hostId === null) {
          return { sessions: sessionIds.map((sessionId) => ({ sessionId, usage: localUsage })) }
        }
        throw new Error('method_not_found')
      },
    )

    const fetched = await fetchFamilyUsages(members, fetcher)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetched['local-1']).toEqual({ loadState: 'ready', usage: localUsage })
    expect(fetched['remote-1']).toEqual({ loadState: 'error', usage: null })

    // Live replica overrides host error when already loaded in memory.
    const liveUsage = makeUsage({ total: 2_000, cost: null })
    const merged = mergeFamilyUsageSources(members, { 'remote-1': liveUsage }, fetched, false)
    expect(merged['local-1']).toEqual({ loadState: 'ready', usage: localUsage })
    expect(merged['remote-1']).toEqual({ loadState: 'ready', usage: liveUsage })
  })
})

describe('SessionHeader & SessionFamilyPopoverContent rendering', () => {
  it('keeps standalone sessions completely unchanged with no family trigger', async () => {
    const { SessionHeader } = await import('./session-header')
    const solo = makeSession({ id: 'solo', title: 'Standalone chat' })
    storeState.sessionsById = { solo }

    const html = renderToStaticMarkup(
      createElement(SessionHeader, { summary: solo, session: undefined }),
    )
    expect(html).not.toContain('session-family-trigger')
  })

  it('shows 3x3 TurnDots and regenerating label in the header title area while regenerating (#3827)', async () => {
    const { SessionHeader } = await import('./session-header')
    const solo = makeSession({ id: 'solo-regen', title: 'Original title' })
    storeState.sessionsById = { 'solo-regen': solo }
    ;(storeState as { regeneratingTitles?: Record<string, true> }).regeneratingTitles = {
      'solo-regen': true,
    }
    try {
      const html = renderToStaticMarkup(
        createElement(SessionHeader, { summary: solo, session: undefined }),
      )
      expect(html).toContain('data-regenerating-title=""')
      expect(html).toContain('data-turn-dots="true"')
      expect(html).not.toContain('animate-spin')
      expect(html).not.toContain('Original title')
    } finally {
      ;(storeState as { regeneratingTitles?: Record<string, true> }).regeneratingTitles = {}
    }
  })

  it('renders the extended parent-session crumb trigger for child sessions and chip trigger for parent sessions', async () => {
    const { SessionHeader } = await import('./session-header')
    const parent = makeSession({ id: 'p1', title: 'Main plan', createdAt: 1 })
    const child = makeSession({
      id: 'c1',
      parentId: 'p1',
      title: 'Research worker',
      createdAt: 2,
      status: 'running',
    })
    storeState.sessionsById = { p1: parent, c1: child }

    const childHtml = renderToStaticMarkup(
      createElement(SessionHeader, { summary: child, session: undefined }),
    )
    expect(childHtml).toContain('data-testid="session-family-trigger"')
    expect(childHtml).toContain('Main plan')

    const parentHtml = renderToStaticMarkup(
      createElement(SessionHeader, { summary: parent, session: undefined }),
    )
    expect(parentHtml).toContain('data-testid="session-family-trigger"')
    expect(parentHtml).toContain('1 running')
    expect(parentHtml).toContain('aria-label="1 running (1 sub-session in this group)"')

    // Idle regular sub-session keeps the familiar sub-session wording.
    const idleChild = makeSession({
      id: 'c1',
      parentId: 'p1',
      title: 'Research worker',
      createdAt: 2,
      status: 'ready',
    })
    storeState.sessionsById = { p1: parent, c1: idleChild }
    const idleParentHtml = renderToStaticMarkup(
      createElement(SessionHeader, { summary: parent, session: undefined }),
    )
    expect(idleParentHtml).toContain('1 sub-session')
  })

  it('reduces chip noise when finished sub-agents dominate and ignores root activity in the chip', async () => {
    const { SessionHeader } = await import('./session-header')
    const root = makeSession({ id: 'root', title: 'Coordinator', createdAt: 1, status: 'running' })
    const byId: Record<string, SessionSummary> = { root }
    for (let i = 1; i <= 64; i++) {
      byId[`done-${i}`] = makeSession({
        id: `done-${i}`,
        parentId: 'root',
        origin: 'subagent',
        title: `Finished worker ${i}`,
        createdAt: 10 + i,
        updatedAt: 100 + i,
        status: 'ready',
      })
    }

    // All 64 sub-agents finished (even while root itself runs): quiet sub-agent count, no false "1 running".
    storeState.sessionsById = byId
    const quietHtml = renderToStaticMarkup(
      createElement(SessionHeader, { summary: root, session: undefined }),
    )
    expect(quietHtml).toContain('ks-family-chip--quiet')
    expect(quietHtml).toContain('64 sub-agents')
    expect(quietHtml).not.toContain('1 running')

    // Add 1 active sub-agent: chip highlights "1 running" with subdued total "65".
    byId['live-1'] = makeSession({
      id: 'live-1',
      parentId: 'root',
      origin: 'subagent',
      title: 'Active worker',
      createdAt: 500,
      updatedAt: 500,
      status: 'running',
    })
    storeState.sessionsById = { ...byId }
    const activeHtml = renderToStaticMarkup(
      createElement(SessionHeader, { summary: root, session: undefined }),
    )
    expect(activeHtml).toContain('1 running')
    expect(activeHtml).toContain('ks-family-chip__total')
    expect(activeHtml).toContain('>65<')
    expect(activeHtml).not.toContain('>65 sub-sessions<')
  })

  it('renders verifiable family usage, marks current session, and explicitly annotates missing cost', async () => {
    const { SessionFamilyPopoverContent } = await import('./session-family-menu')
    const parent = makeSession({ id: 'p1', title: 'Parent task', createdAt: 1, status: 'ready' })
    const child = makeSession({
      id: 'c1',
      parentId: 'p1',
      agentId: 'codex',
      title: 'Codex worker',
      createdAt: 2,
      status: 'running',
    })
    const byId = { p1: parent, c1: child }
    const family = resolveSessionFamily(byId, 'c1')!

    storeState.sessionsById = byId
    storeState.replicas = {
      p1: {
        status: 'ready',
        state: {
          session: {
            usage: makeUsage({ total: 100_000, cost: { amount: 0.65, currency: 'USD' } }),
          },
        },
      },
      c1: {
        status: 'ready',
        state: {
          session: {
            usage: makeUsage({ total: 50_000, cost: null }),
          },
        },
      },
    }

    const html = renderToStaticMarkup(
      createElement(SessionFamilyPopoverContent, { family, onClose: () => undefined }),
    )

    expect(html).toContain('Parent task')
    expect(html).toContain('Codex worker')
    expect(html).toContain('aria-current="true"')
    expect(html).toContain('Current')
    expect(html).toContain('Running')
    expect(html).toContain('150K')
    expect(html).toContain('$0.65')
    expect(html).toContain('Partial')
    expect(html).toContain('Cost total excludes 1 session without cost data.')
    expect(html).toContain('No cost')
  })

  it('displays Unavailable instead of 0 or $0.00 when no member has reported usage', async () => {
    const { SessionFamilyPopoverContent } = await import('./session-family-menu')
    const parent = makeSession({ id: 'p1', title: 'Fresh parent', createdAt: 1 })
    const child = makeSession({ id: 'c1', parentId: 'p1', title: 'Fresh child', createdAt: 2 })
    const byId = { p1: parent, c1: child }
    const family = resolveSessionFamily(byId, 'p1')!

    storeState.sessionsById = byId
    storeState.replicas = {
      p1: { status: 'ready', state: { session: { usage: null } } },
      c1: { status: 'ready', state: { session: { usage: null } } },
    }

    const html = renderToStaticMarkup(
      createElement(SessionFamilyPopoverContent, { family, onClose: () => undefined }),
    )
    expect(html).toContain('Unavailable')
    expect(html).toContain('No usage data reported for sessions in this group yet.')
    expect(html).not.toContain('$0.00')
  })

  it('switches to parent via backTo, to sibling/child via openSession, and only closes on current', () => {
    const parent = makeSession({ id: 'p1', projectPath: '/repo/a', createdAt: 1 })
    const childA = makeSession({ id: 'c1', parentId: 'p1', projectPath: '/repo/a', createdAt: 2 })
    const childB = makeSession({ id: 'c2', parentId: 'p1', projectPath: '/repo/a', createdAt: 3 })
    const family = resolveSessionFamily({ p1: parent, c1: childA, c2: childB }, 'c1')!

    const onClose = vi.fn()
    const actions = { onClose, backTo: mocks.backTo, openSession: mocks.openSession }
    const currentMember = family.members.find((m) => m.summary.id === 'c1')!
    const parentMember = family.members.find((m) => m.summary.id === 'p1')!
    const siblingMember = family.members.find((m) => m.summary.id === 'c2')!

    selectFamilyMember(currentMember, actions)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(mocks.backTo).not.toHaveBeenCalled()
    expect(mocks.openSession).not.toHaveBeenCalled()

    selectFamilyMember(parentMember, actions)
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(mocks.backTo).toHaveBeenCalledWith(
      { kind: 'session', sessionId: 'p1' },
      expect.any(Function),
    )
    expect(mocks.openSession).toHaveBeenCalledWith('p1', '/repo/a')

    mocks.openSession.mockClear()
    mocks.backTo.mockClear()
    selectFamilyMember(siblingMember, actions)
    expect(onClose).toHaveBeenCalledTimes(3)
    expect(mocks.backTo).not.toHaveBeenCalled()
    expect(mocks.openSession).toHaveBeenCalledWith('c2', '/repo/a')
  })

  it('keeps en and zh-CN sessionFamily locale keys synchronized', () => {
    const enKeys = flattenBaseKeys(enSession.sessionFamily as Record<string, unknown>)
    const zhKeys = flattenBaseKeys(zhSession.sessionFamily as Record<string, unknown>)
    expect([...zhKeys].sort()).toEqual([...enKeys].sort())
  })

  it('keeps selectSessionFamilyMembers stable across unrelated session updates', () => {
    const solo = makeSession({ id: 'solo', title: 'Solo' })
    const other1 = makeSession({ id: 'other', title: 'Other', updatedAt: 10 })
    const other2 = makeSession({ id: 'other', title: 'Other', updatedAt: 20 })

    const soloBefore = selectSessionFamilyMembers({ solo, other: other1 }, 'solo')
    const soloAfter = selectSessionFamilyMembers({ solo, other: other2 }, 'solo')
    expect(soloBefore).toBe(soloAfter)
    expect(soloBefore).toEqual([])
    expect(buildSessionFamily(soloAfter, 'solo')).toBeNull()

    const parent = makeSession({ id: 'p1', createdAt: 1 })
    const child = makeSession({ id: 'c1', parentId: 'p1', createdAt: 2 })
    const familyBefore = selectSessionFamilyMembers({ p1: parent, c1: child, other: other1 }, 'p1')
    const familyAfter = selectSessionFamilyMembers({ p1: parent, c1: child, other: other2 }, 'p1')
    expect(familyBefore).toEqual(familyAfter)
    expect(familyBefore.every((item, i) => item === familyAfter[i])).toBe(true)
    expect(buildSessionFamily(familyAfter, 'p1')?.childCount).toBe(1)
  })
})

describe('partitionFamilyMembers, finished sorting, filtering, pagination & trigger summary', () => {
  it('partitions root, regular sub-sessions, active sub-agents, and current finished sub-agent vs folded finished sub-agents', () => {
    const root = makeSession({ id: 'root', title: 'Main session', createdAt: 1, updatedAt: 1 })
    const regularA = makeSession({
      id: 'reg-a',
      parentId: 'root',
      origin: 'user',
      title: 'Manual follow-up A',
      createdAt: 10,
      updatedAt: 10,
      status: 'ready',
    })
    const regularB = makeSession({
      id: 'reg-b',
      parentId: 'root',
      origin: 'user',
      title: 'Manual follow-up B',
      createdAt: 20,
      updatedAt: 5,
      status: 'ready',
    })
    const waitOld = makeSession({
      id: 'wait-old',
      parentId: 'root',
      origin: 'subagent',
      status: 'awaiting_permission',
      permissionCount: 1,
      createdAt: 30,
      updatedAt: 100,
    })
    const waitNew = makeSession({
      id: 'wait-new',
      parentId: 'root',
      origin: 'subagent',
      status: 'awaiting_permission',
      permissionCount: 1,
      createdAt: 31,
      updatedAt: 200,
    })
    const errSub = makeSession({
      id: 'err-sub',
      parentId: 'root',
      origin: 'subagent',
      status: 'failed',
      createdAt: 32,
      updatedAt: 150,
    })
    const authSub = makeSession({
      id: 'auth-sub',
      parentId: 'root',
      origin: 'subagent',
      status: 'auth_required',
      createdAt: 33,
      updatedAt: 180,
    })
    const runOld = makeSession({
      id: 'run-old',
      parentId: 'root',
      origin: 'subagent',
      status: 'running',
      createdAt: 34,
      updatedAt: 300,
    })
    const startMid = makeSession({
      id: 'start-mid',
      parentId: 'root',
      origin: 'subagent',
      status: 'starting',
      createdAt: 35,
      updatedAt: 350,
    })
    const runNew = makeSession({
      id: 'run-new',
      parentId: 'root',
      origin: 'subagent',
      status: 'running',
      createdAt: 36,
      updatedAt: 400,
    })
    const bgSub = makeSession({
      id: 'bg-sub',
      parentId: 'root',
      origin: 'subagent',
      status: 'running',
      phase: 'waiting_background',
      createdAt: 37,
      updatedAt: 500,
    })
    const unreadReg = makeSession({
      id: 'unread-reg',
      parentId: 'root',
      origin: 'user',
      status: 'ready',
      attention: 'unread',
      createdAt: 38,
      updatedAt: 620,
    })
    const unreadSub = makeSession({
      id: 'unread-sub',
      parentId: 'root',
      origin: 'subagent',
      status: 'ready',
      attention: 'unread',
      createdAt: 39,
      updatedAt: 600,
    })
    const doneOlder = makeSession({
      id: 'done-older',
      parentId: 'root',
      origin: 'subagent',
      status: 'ready',
      createdAt: 2,
      updatedAt: 700,
    })
    const doneNewest = makeSession({
      id: 'done-newest',
      parentId: 'root',
      origin: 'subagent',
      status: 'ready',
      createdAt: 3,
      updatedAt: 950,
    })
    const doneCurrent = makeSession({
      id: 'done-current',
      parentId: 'root',
      origin: 'subagent',
      status: 'ready',
      createdAt: 4,
      updatedAt: 800,
    })

    const byId = {
      root,
      'reg-a': regularA,
      'reg-b': regularB,
      'wait-old': waitOld,
      'wait-new': waitNew,
      'err-sub': errSub,
      'auth-sub': authSub,
      'run-old': runOld,
      'start-mid': startMid,
      'run-new': runNew,
      'bg-sub': bgSub,
      'unread-reg': unreadReg,
      'unread-sub': unreadSub,
      'done-older': doneOlder,
      'done-newest': doneNewest,
      'done-current': doneCurrent,
    }

    const family = resolveSessionFamily(byId, 'done-current')!
    const partition = partitionFamilyMembers(family.members)

    expect(partition.primary.map((m) => m.summary.id)).toEqual([
      'root',
      'wait-new',
      'wait-old',
      'auth-sub',
      'err-sub',
      'run-new',
      'start-mid',
      'run-old',
      'bg-sub',
      'unread-reg',
      'reg-a',
      'reg-b',
      'done-current',
    ])
    // Folded finished sub-agents exclude the currently viewed finished sub-agent and sort newest first.
    expect(partition.finishedSubagents.map((m) => m.summary.id)).toEqual([
      'done-newest',
      'done-older',
      'unread-sub',
    ])
    expect(partition.activeChildCount).toBe(6)
    expect(
      isFinishedSubagent(partition.primary.find((m) => m.summary.id === 'done-current')!),
    ).toBe(true)
    expect(isFinishedSubagent(partition.primary.find((m) => m.summary.id === 'reg-a')!)).toBe(false)
  })

  it('keeps a finished sub-agent in primary when it has an active or current descendant, and folds nested finished subtrees', () => {
    const root = makeSession({ id: 'root', createdAt: 1, updatedAt: 1 })
    const parentOfActive = makeSession({
      id: 'sub-ancestor',
      parentId: 'root',
      origin: 'subagent',
      status: 'ready',
      createdAt: 10,
      updatedAt: 100,
    })
    const activeGrandchild = makeSession({
      id: 'sub-grand-live',
      parentId: 'sub-ancestor',
      origin: 'subagent',
      status: 'running',
      createdAt: 11,
      updatedAt: 400,
    })
    const finishedParent = makeSession({
      id: 'sub-done-parent',
      parentId: 'root',
      origin: 'subagent',
      status: 'ready',
      createdAt: 20,
      updatedAt: 200,
    })
    const finishedChild = makeSession({
      id: 'sub-done-child',
      parentId: 'sub-done-parent',
      origin: 'subagent',
      status: 'ready',
      createdAt: 21,
      updatedAt: 350,
    })

    const family = resolveSessionFamily(
      {
        root,
        'sub-ancestor': parentOfActive,
        'sub-grand-live': activeGrandchild,
        'sub-done-parent': finishedParent,
        'sub-done-child': finishedChild,
      },
      'root',
    )!
    const partition = partitionFamilyMembers(family.members)

    expect(partition.primary.map((m) => m.summary.id)).toEqual([
      'root',
      'sub-ancestor',
      'sub-grand-live',
    ])
    expect(partition.finishedSubagents.map((m) => m.summary.id)).toEqual([
      'sub-done-child',
      'sub-done-parent',
    ])
  })

  it('filters finished sub-agents by title or description and paginates accurately', () => {
    const root = makeSession({ id: 'root', createdAt: 1, updatedAt: 1 })
    const byId: Record<string, SessionSummary> = { root }
    for (let i = 1; i <= 25; i++) {
      byId[`s-${i}`] = makeSession({
        id: `s-${i}`,
        parentId: 'root',
        origin: 'subagent',
        title: i === 18 ? 'Audit OAuth Callback' : `Worker task ${i}`,
        description: i === 7 ? 'Investigates scrollbar gutter shift' : null,
        createdAt: 10 + i,
        updatedAt: 1_000 + i * 10,
        status: 'ready',
      })
    }

    const family = resolveSessionFamily(byId, 'root')!
    const { finishedSubagents } = partitionFamilyMembers(family.members)
    expect(finishedSubagents).toHaveLength(25)
    expect(finishedSubagents[0]!.summary.id).toBe('s-25')
    expect(finishedSubagents[24]!.summary.id).toBe('s-1')

    const page1 = paginateFinishedSubagents(finishedSubagents, FINISHED_PAGE_SIZE)
    expect(page1.visible).toHaveLength(FINISHED_PAGE_SIZE)
    expect(page1.visible[0]!.summary.id).toBe('s-25')
    expect(page1.visible[FINISHED_PAGE_SIZE - 1]!.summary.id).toBe('s-16')
    expect(page1.remainingCount).toBe(15)

    const page2 = paginateFinishedSubagents(finishedSubagents, FINISHED_PAGE_SIZE * 2)
    expect(page2.visible).toHaveLength(20)
    expect(page2.remainingCount).toBe(5)

    const getTitle = (s: SessionSummary) => s.title ?? s.id
    expect(
      filterFinishedSubagents(finishedSubagents, '  oauth ', getTitle).map((m) => m.summary.id),
    ).toEqual(['s-18'])
    expect(
      filterFinishedSubagents(finishedSubagents, 'scrollbar', getTitle).map((m) => m.summary.id),
    ).toEqual(['s-7'])
    expect(filterFinishedSubagents(finishedSubagents, 'nonexistent', getTitle)).toEqual([])
    expect(filterFinishedSubagents(finishedSubagents, '   ', getTitle)).toHaveLength(25)
  })

  it('summarizes header chip trigger tone with priority waiting > running > background > error > subagents > default', () => {
    const root = makeSession({ id: 'root', createdAt: 1 })
    const makeFinished = (id: string) =>
      makeSession({ id, parentId: 'root', origin: 'subagent', status: 'ready', createdAt: 2 })

    const withWaiting = resolveSessionFamily(
      {
        root,
        w1: makeSession({
          id: 'w1',
          parentId: 'root',
          origin: 'subagent',
          status: 'awaiting_permission',
          permissionCount: 1,
          createdAt: 3,
        }),
        f1: makeFinished('f1'),
      },
      'root',
    )!
    expect(summarizeFamilyTrigger(withWaiting)).toMatchObject({
      tone: 'waiting',
      primaryCount: 1,
      totalCount: 2,
      showSubduedTotal: true,
    })

    const withBg = resolveSessionFamily(
      {
        root,
        b1: makeSession({
          id: 'b1',
          parentId: 'root',
          origin: 'subagent',
          status: 'running',
          phase: 'waiting_background',
          createdAt: 3,
        }),
        f1: makeFinished('f1'),
      },
      'root',
    )!
    expect(summarizeFamilyTrigger(withBg)).toMatchObject({
      tone: 'background',
      primaryCount: 1,
      totalCount: 2,
      showSubduedTotal: true,
    })

    const withErr = resolveSessionFamily(
      {
        root,
        e1: makeSession({
          id: 'e1',
          parentId: 'root',
          origin: 'subagent',
          status: 'failed',
          createdAt: 3,
        }),
        f1: makeFinished('f1'),
      },
      'root',
    )!
    expect(summarizeFamilyTrigger(withErr)).toMatchObject({
      tone: 'error',
      primaryCount: 1,
      totalCount: 2,
      showSubduedTotal: true,
    })
  })
})

describe('SessionFamilyPopoverContent folding, wording, rollup integrity & layout-shift guards', () => {
  it('folds finished sub-agents by default while keeping group token and cost rollups accurate across all members', async () => {
    const { SessionFamilyPopoverContent } = await import('./session-family-menu')
    const now = Date.now()
    const root = makeSession({ id: 'root', title: 'Parent task', createdAt: 1, updatedAt: now })
    const active = makeSession({
      id: 'active-sub',
      parentId: 'root',
      origin: 'subagent',
      title: 'Live analyzer',
      createdAt: 2,
      updatedAt: now - 10_000,
      status: 'running',
    })
    const failed = makeSession({
      id: 'failed-sub',
      parentId: 'root',
      origin: 'subagent',
      title: 'Broken scraper',
      createdAt: 3,
      updatedAt: now - 120_000,
      status: 'failed',
    })

    const byId: Record<string, SessionSummary> = {
      root,
      'active-sub': active,
      'failed-sub': failed,
    }
    const replicas: typeof storeState.replicas = {
      root: {
        status: 'ready',
        state: {
          session: { usage: makeUsage({ total: 50_000, cost: { amount: 0.2, currency: 'USD' } }) },
        },
      },
      'active-sub': {
        status: 'ready',
        state: {
          session: { usage: makeUsage({ total: 10_000, cost: { amount: 0.05, currency: 'USD' } }) },
        },
      },
      'failed-sub': {
        status: 'ready',
        state: { session: { usage: null } },
      },
    }

    for (let i = 1; i <= 12; i++) {
      const id = `done-${i}`
      byId[id] = makeSession({
        id,
        parentId: 'root',
        origin: 'subagent',
        title: `Finished task ${i}`,
        createdAt: 10 + i,
        updatedAt: now - (13 - i) * 60_000,
        status: 'ready',
      })
      // Give the newest finished sub-agent usage data; leave the rest without usage data.
      replicas[id] = {
        status: 'ready',
        state: {
          session: {
            usage:
              i === 12
                ? makeUsage({ total: 40_000, cost: { amount: 0.25, currency: 'USD' } })
                : null,
          },
        },
      }
    }

    storeState.sessionsById = byId
    storeState.replicas = replicas
    const family = resolveSessionFamily(byId, 'root')!

    // Default collapsed render: primary items + collapsed footer row, rollup includes folded done-12 (50K+10K+40K = 100K, $0.50).
    const collapsedHtml = renderToStaticMarkup(
      createElement(SessionFamilyPopoverContent, { family, onClose: () => undefined }),
    )
    expect(collapsedHtml).toContain('Parent task')
    expect(collapsedHtml).toContain('Live analyzer')
    expect(collapsedHtml).toContain('Broken scraper')
    expect(collapsedHtml).toContain('Failed')
    expect(collapsedHtml).toContain('data-testid="session-family-finished-toggle"')
    expect(collapsedHtml).toContain('aria-expanded="false"')
    expect(collapsedHtml).toContain('Finished sub-agents')
    expect(collapsedHtml).toContain('>12<')
    expect(collapsedHtml).not.toContain('data-testid="session-family-item-done-12"')
    expect(collapsedHtml).toContain('100K')
    expect(collapsedHtml).toContain('$0.50')

    // Expanded render: newest-first batch of 10, inline filter (>8), Show more (2 older), Done wording, no repetitive No data on finished rows.
    const expandedHtml = renderToStaticMarkup(
      createElement(SessionFamilyPopoverContent, {
        family,
        onClose: () => undefined,
        initialFinishedExpanded: true,
      }),
    )
    expect(expandedHtml).toContain('aria-expanded="true"')
    expect(expandedHtml).toContain('data-testid="session-family-finished-filter"')
    expect(expandedHtml).toContain('data-testid="session-family-show-more"')
    expect(expandedHtml).toContain('Show more (2 older)')
    expect(expandedHtml).toContain('data-testid="session-family-item-done-12"')
    expect(expandedHtml).toContain('data-testid="session-family-item-done-3"')
    expect(expandedHtml).not.toContain('data-testid="session-family-item-done-2"')
    expect(expandedHtml).not.toContain('data-testid="session-family-item-done-1"')

    const idxDone12 = expandedHtml.indexOf('session-family-item-done-12')
    const idxDone11 = expandedHtml.indexOf('session-family-item-done-11')
    expect(idxDone12).toBeGreaterThan(-1)
    expect(idxDone11).toBeGreaterThan(idxDone12)

    const finishedListSlice = expandedHtml.slice(
      expandedHtml.indexOf('data-testid="session-family-finished-list"'),
    )
    expect(finishedListSlice).toContain('Done')
    expect(finishedListSlice).toContain('40K')
    expect(finishedListSlice).not.toContain('>Idle<')
    expect(finishedListSlice).not.toContain('No data')

    // Filtered render: matching query narrows list, unmatched query shows empty state.
    const matchedHtml = renderToStaticMarkup(
      createElement(SessionFamilyPopoverContent, {
        family,
        onClose: () => undefined,
        initialFinishedExpanded: true,
        initialFilterQuery: 'Task 12',
      }),
    )
    expect(matchedHtml).toContain('session-family-item-done-12')
    expect(matchedHtml).not.toContain('session-family-item-done-11')
    expect(matchedHtml).not.toContain('session-family-show-more')

    const emptyHtml = renderToStaticMarkup(
      createElement(SessionFamilyPopoverContent, {
        family,
        onClose: () => undefined,
        initialFinishedExpanded: true,
        initialFilterQuery: 'does-not-exist',
      }),
    )
    expect(emptyHtml).toContain('data-testid="session-family-finished-empty"')
    expect(emptyHtml).toContain('No matching finished sub-agents')

    // Viewing a finished sub-agent keeps it in the primary list with Current + Done and excludes it from the folded group.
    const fromFinishedFamily = resolveSessionFamily(byId, 'done-12')!
    const fromFinishedHtml = renderToStaticMarkup(
      createElement(SessionFamilyPopoverContent, {
        family: fromFinishedFamily,
        onClose: () => undefined,
        initialFinishedExpanded: true,
      }),
    )
    const primarySlice = fromFinishedHtml.slice(
      fromFinishedHtml.indexOf('data-testid="session-family-primary-list"'),
      fromFinishedHtml.indexOf('data-testid="session-family-finished-section"'),
    )
    const foldedSlice = fromFinishedHtml.slice(
      fromFinishedHtml.indexOf('data-testid="session-family-finished-section"'),
    )
    expect(primarySlice).toContain('data-testid="session-family-item-done-12"')
    expect(primarySlice).toContain('Current')
    expect(primarySlice).toContain('Done')
    expect(foldedSlice).toContain('>11<')
    expect(foldedSlice).not.toContain('data-testid="session-family-item-done-12"')
  })

  it('omits the inline filter input when finished sub-agents are at or below the threshold', async () => {
    const { SessionFamilyPopoverContent } = await import('./session-family-menu')
    const root = makeSession({ id: 'root', title: 'Parent', createdAt: 1, updatedAt: 100 })
    const byId: Record<string, SessionSummary> = { root }
    for (let i = 1; i <= FINISHED_FILTER_THRESHOLD; i++) {
      byId[`done-${i}`] = makeSession({
        id: `done-${i}`,
        parentId: 'root',
        origin: 'subagent',
        title: `Done ${i}`,
        createdAt: 10 + i,
        updatedAt: 100 + i,
        status: 'ready',
      })
    }
    storeState.sessionsById = byId
    const family = resolveSessionFamily(byId, 'root')!
    const html = renderToStaticMarkup(
      createElement(SessionFamilyPopoverContent, {
        family,
        onClose: () => undefined,
        initialFinishedExpanded: true,
      }),
    )
    expect(html).not.toContain('data-testid="session-family-finished-filter"')
    expect(html).not.toContain('data-testid="session-family-show-more"')
  })

  it('reserves a stable scrollbar gutter on .ks-family__list to prevent horizontal shift on expand/collapse', () => {
    const cssPath = fileURLToPath(new URL('../../styles/session.css', import.meta.url))
    const css = readFileSync(cssPath, 'utf8')
    const listBlock = css.match(/\.ks-family__list\s*\{([^}]+)\}/)
    expect(listBlock).not.toBeNull()
    expect(listBlock![1]).toContain('scrollbar-gutter: stable')
    expect(listBlock![1]).toContain('overflow-x: hidden')
    expect(css).toMatch(/:root\[data-platform='win32'\]\s+\.ks-family__list\s*\{[^}]*padding-right/)

    const headBlock = css.match(/\.ks-family__head\s*\{([^}]+)\}/)
    expect(headBlock).not.toBeNull()
    expect(headBlock![1]).toContain('flex: none')
  })

  it('keeps native 3x3 9-dot TurnDots/BackgroundDots indicators instead of RingSpinner in SessionFamilyMenu', () => {
    const menuPath = fileURLToPath(new URL('./session-family-menu.tsx', import.meta.url))
    const source = readFileSync(menuPath, 'utf8')
    expect(source).toContain('<TurnDots')
    expect(source).toContain('<BackgroundDots')
    expect(source).not.toContain('RingSpinner')
  })
})
