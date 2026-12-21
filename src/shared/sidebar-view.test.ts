import { describe, expect, it } from 'vitest'
import type { TaskSummary } from './workflow'
import {
  activeSessionTier,
  filterSidebarRowsByStatus,
  formatSidebarFilterBarText,
  hasActiveSidebarViewOptions,
  hasMatchingSidebarRow,
  matchesSidebarStatusFilters,
  orderSidebarRowsActiveFirst,
  readActiveSessionsFirst,
  readSidebarStatusFilters,
  sameSidebarStatusFilters,
  sessionNodeStatusFlags,
  shouldBypassSidebarRowLimit,
  sidebarRowStatusFlags,
  SIDEBAR_STATUS_FILTERS,
  toggleSidebarStatusFilter,
  type SidebarStatusFilter,
  type SidebarViewRow,
  type SidebarViewSessionNode,
  type SidebarViewSessionSummary,
} from './sidebar-view'

function makeSummary(
  id: string,
  overrides: Partial<SidebarViewSessionSummary> = {},
): SidebarViewSessionSummary {
  return {
    id,
    archivedAt: null,
    origin: 'user',
    status: 'ready',
    phase: null,
    attention: 'none',
    permissionCount: 0,
    directPermissionCount: undefined,
    pinnedAt: null,
    pinScope: undefined,
    scratch: false,
    ...overrides,
  }
}

function makeNode(
  id: string,
  overrides: Partial<SidebarViewSessionSummary> = {},
  extra: {
    children?: SidebarViewSessionNode[]
    subagents?: SidebarViewSessionSummary[]
    permissionCount?: number
    running?: boolean
    own?: { permissionCount: number; running: boolean }
  } = {},
): SidebarViewSessionNode {
  const summary = makeSummary(id, overrides)
  const children = extra.children ?? []
  const subagents = extra.subagents ?? []
  const ownPerm =
    extra.own?.permissionCount ??
    summary.permissionCount + subagents.reduce((sum, a) => sum + a.permissionCount, 0)
  const ownRunning =
    extra.own?.running ??
    (summary.status === 'awaiting_permission' ||
      (summary.status === 'running' && summary.phase !== 'waiting_background'))
  return {
    summary,
    children,
    subagents,
    permissionCount:
      extra.permissionCount ?? ownPerm + children.reduce((sum, c) => sum + c.permissionCount, 0),
    running: extra.running ?? (ownRunning || children.some((c) => c.running)),
    own: extra.own ?? { permissionCount: ownPerm, running: ownRunning },
  }
}

function makeSessionRow(
  id: string,
  overrides: Partial<SidebarViewSessionSummary> = {},
  extra: Parameters<typeof makeNode>[2] = {},
): SidebarViewRow {
  return { kind: 'session', id, node: makeNode(id, overrides, extra) }
}

function makeTask(id: string, overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    title: id,
    projectPath: '/repo',
    status: 'idle',
    running: false,
    needsYou: false,
    unread: false,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    pinnedAt: null,
    archivedAt: null,
    steps: [],
    ...overrides,
  } as TaskSummary
}

describe('sidebar-view helpers (#3380)', () => {
  describe('readers, toggles, and active-option detection', () => {
    it('reads activeSessionsFirst safely with default off', () => {
      expect(readActiveSessionsFirst(undefined)).toBe(false)
      expect(readActiveSessionsFirst(null)).toBe(false)
      expect(readActiveSessionsFirst(false)).toBe(false)
      expect(readActiveSessionsFirst('true')).toBe(false)
      expect(readActiveSessionsFirst(true)).toBe(true)
    })

    it('normalizes persisted status filters into canonical order and drops invalid values', () => {
      expect(readSidebarStatusFilters(undefined)).toEqual([])
      expect(readSidebarStatusFilters('running')).toEqual([])
      expect(readSidebarStatusFilters(['unread', 'bogus', 'running', 'unread'])).toEqual([
        'running',
        'unread',
      ])
      expect(readSidebarStatusFilters(['unread', 'waiting', 'running'])).toEqual([
        ...SIDEBAR_STATUS_FILTERS,
      ])
    })

    it('toggles status filters without mutation and preserves canonical order', () => {
      const start: SidebarStatusFilter[] = []
      const s1 = toggleSidebarStatusFilter(start, 'unread')
      expect(s1).toEqual(['unread'])
      expect(start).toEqual([])
      const s2 = toggleSidebarStatusFilter(s1, 'running')
      expect(s2).toEqual(['running', 'unread'])
      const s3 = toggleSidebarStatusFilter(s2, 'waiting')
      expect(s3).toEqual(['running', 'waiting', 'unread'])
      const s4 = toggleSidebarStatusFilter(s3, 'waiting')
      expect(s4).toEqual(['running', 'unread'])
      expect(sameSidebarStatusFilters(s2, s4)).toBe(true)
      expect(sameSidebarStatusFilters(s2, s3)).toBe(false)
    })

    it('detects any non-default option for highlighting the View header button', () => {
      expect(
        hasActiveSidebarViewOptions({
          projectSort: 'manual',
          activeSessionsFirst: false,
          sessionStatusFilters: [],
        }),
      ).toBe(false)
      expect(
        hasActiveSidebarViewOptions({
          projectSort: 'activity',
          activeSessionsFirst: false,
          sessionStatusFilters: [],
        }),
      ).toBe(true)
      expect(
        hasActiveSidebarViewOptions({
          projectSort: 'manual',
          activeSessionsFirst: true,
          sessionStatusFilters: [],
        }),
      ).toBe(true)
      expect(
        hasActiveSidebarViewOptions({
          projectSort: 'manual',
          activeSessionsFirst: false,
          sessionStatusFilters: ['unread'],
        }),
      ).toBe(true)
    })

    it('formats filter bar summaries in zh-CN and en in canonical chip order', () => {
      expect(
        formatSidebarFilterBarText([], {
          names: { running: '运行中', waiting: '等你处理', unread: '未读' },
          separator: '、',
          format: (joined) => `筛选：${joined}`,
        }),
      ).toBeNull()

      expect(
        formatSidebarFilterBarText(['unread', 'running'], {
          names: { running: '运行中', waiting: '等你处理', unread: '未读' },
          separator: '、',
          format: (joined) => `筛选：${joined}`,
        }),
      ).toBe('筛选：运行中、未读')

      expect(
        formatSidebarFilterBarText(['unread', 'waiting', 'running'], {
          names: { running: 'Running', waiting: 'Needs you', unread: 'Unread' },
          separator: ', ',
          format: (joined) => `Filter: ${joined}`,
        }),
      ).toBe('Filter: Running, Needs you, Unread')
    })

    it('bypasses the 5-row limit whenever any status filter is active', () => {
      expect(shouldBypassSidebarRowLimit([])).toBe(false)
      expect(shouldBypassSidebarRowLimit(['running'])).toBe(true)
      expect(shouldBypassSidebarRowLimit(['waiting', 'unread'])).toBe(true)
    })
  })

  describe('status classification and OR filtering', () => {
    it('classifies waiting, running, starting, and unread cleanly without leaking awaiting_permission into running', () => {
      const waitingRow = makeSessionRow('w', {
        status: 'awaiting_permission',
        permissionCount: 1,
        attention: 'permission',
      })
      const runningRow = makeSessionRow('r', { status: 'running', phase: 'working' })
      const bgIdleRow = makeSessionRow('bg', { status: 'running', phase: 'waiting_background' })
      const startingRow = makeSessionRow('s', { status: 'starting' })
      const unreadRow = makeSessionRow('u', { status: 'ready', attention: 'unread' })
      const idleRow = makeSessionRow('i', { status: 'ready' })

      expect(activeSessionTier(waitingRow)).toBe(0)
      expect(activeSessionTier(runningRow)).toBe(1)
      expect(activeSessionTier(startingRow)).toBe(2)
      expect(activeSessionTier(bgIdleRow)).toBe(3)
      expect(activeSessionTier(unreadRow)).toBe(3)
      expect(activeSessionTier(idleRow)).toBe(3)

      // Waiting strictly matches waiting, NOT running alone.
      expect(matchesSidebarStatusFilters(waitingRow, ['waiting'])).toBe(true)
      expect(matchesSidebarStatusFilters(waitingRow, ['running'])).toBe(false)
      // Running matches both running and starting.
      expect(matchesSidebarStatusFilters(runningRow, ['running'])).toBe(true)
      expect(matchesSidebarStatusFilters(startingRow, ['running'])).toBe(true)
      expect(matchesSidebarStatusFilters(startingRow, ['waiting'])).toBe(false)
      // Unread matches unread only.
      expect(matchesSidebarStatusFilters(unreadRow, ['unread'])).toBe(true)
      expect(matchesSidebarStatusFilters(unreadRow, ['running'])).toBe(false)
      // Multi-select is OR across selected chips.
      expect(matchesSidebarStatusFilters(waitingRow, ['running', 'waiting'])).toBe(true)
      expect(matchesSidebarStatusFilters(unreadRow, ['running', 'unread'])).toBe(true)
      expect(matchesSidebarStatusFilters(idleRow, ['running', 'waiting', 'unread'])).toBe(false)
    })

    it('rolls up status from child sub-sessions and sub-agents', () => {
      const parentWithRunningChild = makeSessionRow(
        'p-run',
        { status: 'ready' },
        { children: [makeNode('c-run', { status: 'running', phase: 'working' })] },
      )
      const parentWithWaitingSubagent = makeSessionRow(
        'p-wait',
        { status: 'ready' },
        {
          subagents: [
            makeSummary('sa-wait', { status: 'awaiting_permission', permissionCount: 1 }),
          ],
        },
      )
      const parentWithStartingSubagent = makeSessionRow(
        'p-start',
        { status: 'ready' },
        { subagents: [makeSummary('sa-start', { status: 'starting' })] },
      )
      const parentWithUnreadChild = makeSessionRow(
        'p-unread',
        { status: 'ready' },
        { children: [makeNode('c-unread', { status: 'ready', attention: 'unread' })] },
      )

      expect(activeSessionTier(parentWithRunningChild)).toBe(1)
      expect(activeSessionTier(parentWithWaitingSubagent)).toBe(0)
      expect(activeSessionTier(parentWithStartingSubagent)).toBe(2)
      expect(matchesSidebarStatusFilters(parentWithRunningChild, ['running'])).toBe(true)
      expect(matchesSidebarStatusFilters(parentWithWaitingSubagent, ['waiting'])).toBe(true)
      expect(matchesSidebarStatusFilters(parentWithStartingSubagent, ['running'])).toBe(true)
      expect(matchesSidebarStatusFilters(parentWithUnreadChild, ['unread'])).toBe(true)
    })

    it('respects bot_work read-only approval semantics and suppresses live flags on away hosts', () => {
      const botAutonomousWait = makeSessionRow('bw-auto', {
        origin: 'bot_work',
        status: 'awaiting_permission',
        permissionCount: 1,
        attention: 'unread',
      })
      const botDirectWait = makeSessionRow('bw-direct', {
        origin: 'bot_work',
        status: 'awaiting_permission',
        permissionCount: 1,
        directPermissionCount: 1,
      })

      expect(activeSessionTier(botAutonomousWait)).toBe(1)
      expect(matchesSidebarStatusFilters(botAutonomousWait, ['running'])).toBe(true)
      expect(matchesSidebarStatusFilters(botAutonomousWait, ['waiting'])).toBe(false)
      expect(matchesSidebarStatusFilters(botAutonomousWait, ['unread'])).toBe(false)

      expect(activeSessionTier(botDirectWait)).toBe(0)
      expect(matchesSidebarStatusFilters(botDirectWait, ['waiting'])).toBe(true)

      expect(
        sessionNodeStatusFlags(makeNode('offline', { status: 'running' }), { away: true }),
      ).toEqual({ waiting: false, running: false, starting: false, unread: false })
      expect(matchesSidebarStatusFilters(botDirectWait, ['waiting'], { away: true })).toBe(false)
    })

    it('filters tasks, routines, and partially matching folded bot-work groups cleanly', () => {
      const idleRoutine: SidebarViewRow = {
        kind: 'routine',
        id: 'rt-idle',
        routine: { activeRun: null, unseen: { ended: 0, failed: 0 } },
      }
      const runningRoutine: SidebarViewRow = {
        kind: 'routine',
        id: 'rt-run',
        routine: {
          activeRun: {
            id: '1',
            routineId: 'rt-run',
            trigger: 'manual',
            scheduledFor: null,
            count: 1,
            status: 'running',
            reason: null,
            sessionId: 's1',
            startedAt: 1,
            endedAt: null,
            workingMs: 0,
            stopReason: null,
            error: null,
            output: null,
            usage: null,
            changedFiles: [],
            seen: false,
          },
          unseen: { ended: 0, failed: 0 },
        },
      }
      const waitingTask: SidebarViewRow = {
        kind: 'task',
        id: 't-wait',
        task: makeTask('t-wait', { status: 'running', needsYou: true }),
      }
      const unreadTask: SidebarViewRow = {
        kind: 'task',
        id: 't-unread',
        task: makeTask('t-unread', { status: 'done', unread: true }),
      }
      const foldedBotWork: SidebarViewRow = {
        kind: 'bot-work',
        id: 'bw-group',
        botId: 'bot-1',
        nodes: [
          makeNode('bw-1', { origin: 'bot_work', status: 'running', phase: 'working' }),
          makeNode('bw-2', { origin: 'bot_work', status: 'ready' }),
        ],
      }

      const rows = [idleRoutine, runningRoutine, waitingTask, unreadTask, foldedBotWork]

      // Idle routine is hidden; single matching bot-work session unwraps to a session row.
      const runningOnly = filterSidebarRowsByStatus(rows, ['running'])
      expect(runningOnly.map((r) => `${r.kind}:${r.id}`)).toEqual([
        'routine:rt-run',
        'session:bw-1',
      ])

      // Waiting + unread OR match.
      const waitOrUnread = filterSidebarRowsByStatus(rows, ['waiting', 'unread'])
      expect(waitOrUnread.map((r) => `${r.kind}:${r.id}`)).toEqual(['task:t-wait', 'task:t-unread'])

      // Project with only idle rows reports no match so the project hides.
      expect(hasMatchingSidebarRow([idleRoutine, makeSessionRow('idle')], ['running'])).toBe(false)
    })

    it('supports per-row away predicates for multi-host global Pinned groups', () => {
      const localRunning = makeSessionRow('local-run', { status: 'running', phase: 'working' })
      const remoteRunningOffline = makeSessionRow('remote-run', {
        status: 'running',
        phase: 'working',
      })
      const remoteUnreadOnline = makeSessionRow('remote-unread', {
        status: 'ready',
        attention: 'unread',
      })

      const filtered = filterSidebarRowsByStatus(
        [localRunning, remoteRunningOffline, remoteUnreadOnline],
        ['running', 'unread'],
        { away: (row) => row.id === 'remote-run' },
      )
      expect(filtered.map((row) => row.id)).toEqual(['local-run', 'remote-unread'])
    })
  })

  describe('active-first ordering and update stability', () => {
    it('returns rows unchanged when activeSessionsFirst is off', () => {
      const rows = [
        makeSessionRow('idle-1'),
        makeSessionRow('start-1', { status: 'starting' }),
        makeSessionRow('run-1', { status: 'running', phase: 'working' }),
        makeSessionRow('wait-1', { status: 'awaiting_permission', permissionCount: 1 }),
      ]
      const { rows: ordered, snapshot } = orderSidebarRowsActiveFirst(rows, { enabled: false })
      expect(ordered.map((r) => r.id)).toEqual(['idle-1', 'start-1', 'run-1', 'wait-1'])
      expect(snapshot).toBeNull()
    })

    it('floats waiting -> running -> starting above inactive rows while preserving routines, project pins, and inactive sort order', () => {
      const routine: SidebarViewRow = {
        kind: 'routine',
        id: 'rt-1',
        routine: { activeRun: null, unseen: { ended: 0, failed: 0 } },
      }
      const pinnedIdle = makeSessionRow('pin-idle', { pinnedAt: 10, pinScope: 'project' })
      const rows: SidebarViewRow[] = [
        routine,
        pinnedIdle,
        makeSessionRow('idle-a'),
        makeSessionRow('start-1', { status: 'starting' }),
        makeSessionRow('idle-b'),
        makeSessionRow('run-1', { status: 'running', phase: 'working' }),
        makeSessionRow('wait-1', { status: 'awaiting_permission', permissionCount: 1 }),
        makeSessionRow('run-2', { status: 'running', phase: 'working' }),
        makeSessionRow('idle-c'),
      ]

      const { rows: ordered } = orderSidebarRowsActiveFirst(rows, { enabled: true })
      expect(ordered.map((r) => r.id)).toEqual([
        'rt-1',
        'pin-idle',
        'wait-1',
        'run-1',
        'run-2',
        'start-1',
        'idle-a',
        'idle-b',
        'idle-c',
      ])
    })

    it('does not reshuffle active rows on non-status updates and moves rows only when their status tier changes', () => {
      // Initial render: run-1 sits above run-2 in the running tier.
      const tick1 = orderSidebarRowsActiveFirst(
        [
          makeSessionRow('idle-1'),
          makeSessionRow('run-1', { status: 'running', phase: 'working' }),
          makeSessionRow('run-2', { status: 'running', phase: 'working' }),
          makeSessionRow('idle-2'),
        ],
        { enabled: true },
      )
      expect(tick1.rows.map((r) => r.id)).toEqual(['run-1', 'run-2', 'idle-1', 'idle-2'])

      // Non-status update: run-2 streams new output and moves ahead of run-1 in base updatedAt order.
      // Because neither run-1 nor run-2 changed status tier, their relative order stays locked.
      const tick2 = orderSidebarRowsActiveFirst(
        [
          makeSessionRow('run-2', { status: 'running', phase: 'thinking' }),
          makeSessionRow('idle-1'),
          makeSessionRow('run-1', { status: 'running', phase: 'working' }),
          makeSessionRow('idle-2'),
        ],
        { enabled: true, previous: tick1.snapshot },
      )
      expect(tick2.rows.map((r) => r.id)).toEqual(['run-1', 'run-2', 'idle-1', 'idle-2'])

      // Status change: run-2 requests approval -> moves to waiting tier above run-1.
      const tick3 = orderSidebarRowsActiveFirst(
        [
          makeSessionRow('run-2', { status: 'awaiting_permission', permissionCount: 1 }),
          makeSessionRow('idle-1'),
          makeSessionRow('run-1', { status: 'running', phase: 'working' }),
          makeSessionRow('idle-2'),
        ],
        { enabled: true, previous: tick2.snapshot },
      )
      expect(tick3.rows.map((r) => r.id)).toEqual(['run-2', 'run-1', 'idle-1', 'idle-2'])

      // Status change: idle-2 starts up -> floats into starting tier below running and above idle-1.
      const tick4 = orderSidebarRowsActiveFirst(
        [
          makeSessionRow('run-2', { status: 'awaiting_permission', permissionCount: 1 }),
          makeSessionRow('idle-1'),
          makeSessionRow('run-1', { status: 'running', phase: 'working' }),
          makeSessionRow('idle-2', { status: 'starting' }),
        ],
        { enabled: true, previous: tick3.snapshot },
      )
      expect(tick4.rows.map((r) => r.id)).toEqual(['run-2', 'run-1', 'idle-2', 'idle-1'])

      // Status change: run-2 finishes -> drops back into inactive rows in the project's own sort order.
      const tick5 = orderSidebarRowsActiveFirst(
        [
          makeSessionRow('run-2', { status: 'ready', attention: 'unread' }),
          makeSessionRow('idle-1'),
          makeSessionRow('run-1', { status: 'running', phase: 'working' }),
          makeSessionRow('idle-2', { status: 'starting' }),
        ],
        { enabled: true, previous: tick4.snapshot },
      )
      expect(tick5.rows.map((r) => r.id)).toEqual(['run-1', 'idle-2', 'run-2', 'idle-1'])
    })

    it('keeps No-project rows ordered identically to project rows', () => {
      const noProjectRows = [
        makeSessionRow('np-idle', { scratch: true }),
        makeSessionRow('np-start', { scratch: true, status: 'starting' }),
        makeSessionRow('np-run', { scratch: true, status: 'running', phase: 'working' }),
        makeSessionRow('np-wait', {
          scratch: true,
          status: 'awaiting_permission',
          permissionCount: 1,
        }),
      ]
      const { rows: ordered } = orderSidebarRowsActiveFirst(noProjectRows, { enabled: true })
      expect(ordered.map((r) => r.id)).toEqual(['np-wait', 'np-run', 'np-start', 'np-idle'])
    })

    it('suppresses live/unread status flags for settled sessions so they never float or match active filters', () => {
      const settledUnread = makeSessionRow('settled-unread', {
        attention: 'unread',
        settledAt: 9_000,
      })
      const settledRunning = makeSessionRow('settled-running', {
        status: 'running',
        phase: 'working',
        settledAt: 9_000,
      })
      const activeIdle = makeSessionRow('active-idle')
      const activeUnread = makeSessionRow('active-unread', { attention: 'unread' })

      expect(sidebarRowStatusFlags(settledUnread)).toEqual({
        waiting: false,
        running: false,
        starting: false,
        unread: false,
      })
      expect(sidebarRowStatusFlags(settledRunning)).toEqual({
        waiting: false,
        running: false,
        starting: false,
        unread: false,
      })
      expect(
        filterSidebarRowsByStatus(
          [settledUnread, settledRunning, activeIdle, activeUnread],
          ['running', 'unread'],
        ).map((row) => row.id),
      ).toEqual(['active-unread'])
      expect(
        orderSidebarRowsActiveFirst([activeIdle, settledRunning], { enabled: true }).rows.map(
          (row) => row.id,
        ),
      ).toEqual(['active-idle', 'settled-running'])
    })
  })
})
