import { describe, expect, it } from 'vitest'
import type { SessionSummary } from './agent-host'
import { shouldNotifySessionOnInboxAnswer, type AgentInboxItem } from './agent-inbox'
import { botDeliveryWaits, type BotDelivery } from './bot-delivery'
import type { BotRequest, BotView } from './bots'
import {
  AgentInboxPageLoad,
  applyAgentInboxArchiveReports,
  applyAgentInboxEvent,
  applyAgentInboxMarkAllRead,
  applyOverviewUndoResult,
  blockingTagToneOf,
  buildRunningNowTasks,
  classifyOverviewDecisionGroup,
  countBlockingHomeBadge,
  countUnreadOpenMessages,
  createEmptyAgentInboxState,
  dedupeOverviewUndoTargets,
  formatHomeBadgeCount,
  formatOverviewUndoFailures,
  groupOverviewDecisions,
  homeMessageViewModeOf,
  isPendingBotWorktreeDelivery,
  matchesOverviewHostFilter,
  messageTagToneOf,
  OVERVIEW_THIS_COMPUTER,
  OverviewRefreshError,
  orderBlockingItems,
  overviewHostFilterTarget,
  refreshOverviewHosts,
  removeAgentInboxHost,
  resolveDefaultOverviewTab,
  resolveHomeKeyAction,
  resolveHomeMessagePrimary,
  resolveHomeMessageSentFeedback,
  resolveOverviewRefreshHosts,
  resolveTaskPanelStatus,
  rollbackAgentInboxArchiveReports,
  selectDoneAgentInboxItems,
  selectOpenAgentInboxItems,
  selectOverviewSignInAgents,
  selectPendingBotWorktreeDeliveries,
  summarizeOverviewRefresh,
  undoOverviewSessions,
  type AgentInboxStoreState,
  type HomeKeyInput,
  type OverviewDecisionSource,
  type OverviewUndoableHold,
  type OverviewUndoTarget,
  discardedDeliverySessions,
  isRecentBotDelivery,
} from './home-inbox'
import enOverview from './locales/en/overview.json'
import zhOverview from './locales/zh-CN/overview.json'
import type { RoutineView } from './routines'
import type { TaskSummary } from './workflow'

function makeInboxItem(overrides: Partial<AgentInboxItem> = {}): AgentInboxItem {
  return {
    id: overrides.id ?? 'ibx-1',
    sessionId: overrides.sessionId ?? 'sess-1',
    kind: overrides.kind ?? 'hand_off',
    renderKind: overrides.renderKind ?? 'question',
    title: overrides.title ?? 'Submit for review',
    taskTitle: overrides.taskTitle ?? 'Release 0.1.66',
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.updatedAt ?? 1_000,
    unread: overrides.unread ?? true,
    status: overrides.status ?? 'open',
    ...overrides,
  }
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: overrides.id ?? 'sess-1',
    title: overrides.title ?? 'Fix relay reconnect',
    projectPath: overrides.projectPath ?? '/repo/kettu',
    agentId: overrides.agentId ?? 'claude-code',
    status: overrides.status ?? 'ready',
    attention: overrides.attention ?? 'none',
    permissionCount: overrides.permissionCount ?? 0,
    origin: overrides.origin ?? 'user',
    parentId: overrides.parentId ?? null,
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.updatedAt ?? 1_000,
    archivedAt: overrides.archivedAt ?? null,
    ...overrides,
  } as SessionSummary
}

function makeTask(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: overrides.id ?? 'task-1',
    title: overrides.title ?? 'Migrate relay auth',
    workflowId: overrides.workflowId ?? 'wf-1',
    workflowName: overrides.workflowName ?? 'Migration',
    projectPath: overrides.projectPath ?? '/repo/kettu',
    status: overrides.status ?? 'running',
    end: overrides.end ?? null,
    at: overrides.at ?? null,
    needsYou: overrides.needsYou ?? false,
    error: overrides.error ?? false,
    running: overrides.running ?? true,
    pinnedAt: overrides.pinnedAt ?? null,
    archivedAt: overrides.archivedAt ?? null,
    unread: overrides.unread ?? false,
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.updatedAt ?? 1_000,
    steps: overrides.steps ?? [],
    agents: overrides.agents ?? ['claude-code'],
    ...overrides,
  } as TaskSummary
}

function baseKeyInput(overrides: Partial<HomeKeyInput> = {}): HomeKeyInput {
  return {
    key: 'j',
    mod: false,
    shift: false,
    alt: false,
    meta: false,
    ctrl: false,
    isComposing: false,
    typing: false,
    inReplyInput: false,
    onInteractiveControl: false,
    tab: 'open',
    hasSelected: true,
    hasUndoHold: false,
    isEnlarged: false,
    canEnlarge: false,
    isBatching: false,
    hasOptions: false,
    isSentAnimation: false,
    ...overrides,
  }
}

/** A host's list that fits in one page. */
function loadList(
  state: AgentInboxStoreState,
  hostId: string | null,
  items: readonly AgentInboxItem[],
): AgentInboxStoreState {
  return new AgentInboxPageLoad(hostId).page(state, items, true)
}

describe('multi-host agentInbox store reducer', () => {
  it('keeps what live events said while the pages come in, and drops what no page has', () => {
    const item = (id: string, overrides: Partial<AgentInboxItem> = {}) =>
      makeInboxItem({ id, ...overrides })
    let state = loadList(createEmptyAgentInboxState(), null, [item('gone'), item('late')])
    state = loadList(state, 'host-b', [item('elsewhere')])
    const load = new AgentInboxPageLoad(null)
    const live = (event: Parameters<AgentInboxPageLoad['event']>[0]) => {
      load.event(event)
      state = applyAgentInboxEvent(state, null, event)
    }

    state = load.page(state, [item('first')], false)
    // The rest of the last load stays until the last page is in.
    expect(Object.keys(state.byId).sort()).toEqual(['elsewhere', 'first', 'gone', 'late'])

    live({ item: item('posted', { updatedAt: 3_000 }) })
    live({ removedId: 'deleted' })
    const answered = item('answered', {
      status: 'done',
      updatedAt: 3_000,
      done: { answer: 'approve', at: 3_000 },
    })
    live({ item: answered })

    // The page was sent before the events, and arrives after them.
    state = load.page(state, [item('answered'), item('deleted'), item('late')], true)
    expect(Object.keys(state.byId).sort()).toEqual([
      'answered',
      'elsewhere',
      'first',
      'late',
      'posted',
    ])
    expect(state.byId.answered).toEqual(answered)
    expect(state.hosts.deleted).toBeUndefined()
    expect(load.stale).toBe(false)
    live({ allRead: true })
    expect(load.stale).toBe(true)
  })

  it('replaces items per host, applies scoped events, and drops disconnected hosts', () => {
    let state = createEmptyAgentInboxState()
    const localItem = makeInboxItem({ id: 'ibx-local', createdAt: 2_000, unread: true })
    const remoteItemA = makeInboxItem({
      id: 'ibx-remote-a',
      createdAt: 3_000,
      unread: true,
      kind: 'default_chosen',
      renderKind: 'pick',
    })
    const remoteItemB = makeInboxItem({
      id: 'ibx-remote-b',
      createdAt: 1_500,
      unread: false,
      status: 'done',
      done: { answer: 'approve', at: 4_000 },
    })

    state = loadList(state, null, [localItem])
    state = loadList(state, 'host-mini', [remoteItemA, remoteItemB])

    expect(Object.keys(state.byId)).toHaveLength(3)
    expect(state.hosts['ibx-local']).toBeNull()
    expect(state.hosts['ibx-remote-a']).toBe('host-mini')
    expect(state.loadedHosts.local).toBe(true)
    expect(state.loadedHosts['host-mini']).toBe(true)
    expect(countUnreadOpenMessages(state.byId)).toBe(2)

    // allRead from remote host only clears that host's items
    state = applyAgentInboxEvent(state, 'host-mini', { allRead: true })
    expect(state.byId['ibx-remote-a']?.unread).toBe(false)
    expect(state.byId['ibx-local']?.unread).toBe(true)

    // upsert and remove events
    const added = makeInboxItem({ id: 'ibx-remote-c', createdAt: 5_000, unread: true })
    state = applyAgentInboxEvent(state, 'host-mini', { item: added })
    expect(state.byId['ibx-remote-c']?.title).toBe('Submit for review')

    state = applyAgentInboxEvent(state, 'host-mini', { removedId: 'ibx-remote-a' })
    expect(state.byId['ibx-remote-a']).toBeUndefined()

    // markAllRead returns affected hosts across local and remote
    const marked = applyAgentInboxMarkAllRead(state)
    expect(marked.affectedHosts.sort()).toEqual(['host-mini', null].sort())
    expect(countUnreadOpenMessages(marked.state.byId)).toBe(0)

    // disconnecting remote host keeps local items intact
    state = removeAgentInboxHost(marked.state, 'host-mini')
    expect(Object.keys(state.byId)).toEqual(['ibx-local'])
    expect(state.loadedHosts['host-mini']).toBeUndefined()
    expect(state.loadedHosts.local).toBe(true)
  })

  it('orders open messages newest-first with deferred Later items at the end until laterAt expires', () => {
    const now = 10_000
    const byId: Record<string, AgentInboxItem> = {
      a: makeInboxItem({ id: 'a', createdAt: 1_000 }),
      b: makeInboxItem({ id: 'b', createdAt: 3_000, laterAt: 20_000 }),
      c: makeInboxItem({ id: 'c', createdAt: 2_000 }),
      d: makeInboxItem({ id: 'd', createdAt: 2_500, laterAt: 15_000 }),
      e: makeInboxItem({ id: 'e', createdAt: 4_000, laterAt: 9_000 }), // expired snooze
      done1: makeInboxItem({
        id: 'done1',
        status: 'done',
        done: { answer: 'approve', at: 5_000 },
      }),
      done2: makeInboxItem({
        id: 'done2',
        status: 'done',
        done: { answer: 'archive', at: 8_000 },
      }),
    }

    const open = selectOpenAgentInboxItems(byId, now)
    expect(open.map((i) => i.id)).toEqual(['e', 'c', 'a', 'd', 'b'])

    const done = selectDoneAgentInboxItems(byId)
    expect(done.map((i) => i.id)).toEqual(['done2', 'done1'])
  })

  it('filters open inbox items whose owning task or session is archived (#6675)', () => {
    const now = 10_000
    const byId: Record<string, AgentInboxItem> = {
      activeTaskItem: makeInboxItem({
        id: 'activeTaskItem',
        sessionId: 'sess-active-task',
        taskId: 'task-active',
        kind: 'failed',
        autoGenerated: true,
        createdAt: 4_000,
      }),
      archivedTaskDirect: makeInboxItem({
        id: 'archivedTaskDirect',
        sessionId: 'sess-archived-task',
        taskId: 'task-archived',
        kind: 'failed',
        autoGenerated: true,
        createdAt: 5_000,
      }),
      archivedTaskViaSession: makeInboxItem({
        id: 'archivedTaskViaSession',
        sessionId: 'sess-archived-task-legacy',
        kind: 'failed',
        autoGenerated: true,
        createdAt: 4_500,
      }),
      archivedSessionItem: makeInboxItem({
        id: 'archivedSessionItem',
        sessionId: 'sess-archived',
        kind: 'hand_off',
        createdAt: 4_800,
      }),
      standaloneItem: makeInboxItem({
        id: 'standaloneItem',
        sessionId: 'sess-standalone',
        kind: 'hand_off',
        createdAt: 3_000,
      }),
    }
    const tasksById = {
      'task-active': { archivedAt: null },
      'task-archived': { archivedAt: 9_000 },
    }
    const sessionsById = {
      'sess-active-task': { archivedAt: null, task: null },
      'sess-archived-task': { archivedAt: null, task: null },
      'sess-archived-task-legacy': {
        archivedAt: null,
        task: { taskId: 'task-archived', stepId: 's1', stepName: 'Step 1', taskTitle: 'Archived' },
      },
      'sess-archived': { archivedAt: 8_500, task: null },
      'sess-standalone': { archivedAt: null, task: null },
    }

    const visible = selectOpenAgentInboxItems(byId, now, { tasksById, sessionsById })
    expect(visible.map((i) => i.id)).toEqual(['activeTaskItem', 'standaloneItem'])
  })
})

describe('blocking-only sidebar badge counter', () => {
  it('counts ONLY blocking waiting sessions and own-need tasks across hosts, ignoring ready/non-blocking', () => {
    const sessions: Record<string, SessionSummary> = {
      sWaitLocal: makeSession({ id: 'sWaitLocal', permissionCount: 2 }),
      sWaitRemote: makeSession({
        id: 'sWaitRemote',
        projectPath: 'host-mini:/work/repo',
        permissionCount: 1,
      }),
      sReadyUnread: makeSession({
        id: 'sReadyUnread',
        status: 'ready',
        attention: 'unread',
        permissionCount: 0,
      }),
      sArchived: makeSession({
        id: 'sArchived',
        permissionCount: 5,
        archivedAt: 1234,
      }),
      sArchivedBotChat: makeSession({
        id: 'sArchivedBotChat',
        origin: 'bot_main',
        permissionCount: 3,
        bot: { botId: 'bot-1', botName: 'Dev', role: 'main' },
      }),
      sStepWaiting: makeSession({ id: 'sStepWaiting', permissionCount: 1 }),
    }

    const bots: Record<string, BotView> = {
      'bot-1': {
        id: 'bot-1',
        name: 'Dev',
        mainSessionId: 'main-bot-sess',
        chats: [{ id: 'c1', sessionId: 'sArchivedBotChat', archived: true }],
      } as unknown as BotView,
    }

    const tasks: Record<string, TaskSummary> = {
      tOwnNeed: makeTask({
        id: 'tOwnNeed',
        needsYou: true,
        needKinds: ['person'],
      }),
      // A step's own question counts, though its session has no request (#9780).
      tQuestion: makeTask({ id: 'tQuestion', needsYou: true, needKinds: ['question'] }),
      tCoveredByStep: makeTask({
        id: 'tCoveredByStep',
        needsYou: true,
        needKinds: ['asking'],
        steps: [
          {
            id: 'st-1',
            name: 'Run',
            state: 'needs_you',
            agentId: 'claude-code',
            sessionId: 'sStepWaiting',
            startedAt: 1_000,
            endedAt: null,
            rounds: 1,
          },
        ],
      }),
      tFinishedUnread: makeTask({
        id: 'tFinishedUnread',
        status: 'done',
        unread: true,
        needsYou: false,
      }),
    }

    // 2 (sWaitLocal) + 1 (sWaitRemote) + 1 (sStepWaiting) + 1 (tOwnNeed) + 1 (tQuestion) = 6
    // sReadyUnread, sArchived, sArchivedBotChat, tCoveredByStep, tFinishedUnread do NOT count.
    expect(countBlockingHomeBadge(tasks, sessions, bots)).toBe(6)
    expect(formatHomeBadgeCount(5)).toBe('5')
    expect(formatHomeBadgeCount(99)).toBe('99')
    expect(formatHomeBadgeCount(100)).toBe('99+')
  })

  it('matches full-scan countBlockingHomeBadge when given pre-filtered waitingSessions', () => {
    const sessions: Record<string, SessionSummary> = {
      sWait: makeSession({ id: 'sWait', permissionCount: 2 }),
      sBotWorkDirect: makeSession({
        id: 'sBotWorkDirect',
        origin: 'bot_work',
        permissionCount: 3,
        directPermissionCount: 1,
        bot: { botId: 'bot-1', botName: 'Dev', role: 'work' },
      }),
      sBotWorkEscalatedOnly: makeSession({
        id: 'sBotWorkEscalatedOnly',
        origin: 'bot_work',
        permissionCount: 2,
        directPermissionCount: 0,
        bot: { botId: 'bot-1', botName: 'Dev', role: 'work' },
      }),
      sArchivedBotChat: makeSession({
        id: 'sArchivedBotChat',
        origin: 'bot_main',
        permissionCount: 4,
        bot: { botId: 'bot-1', botName: 'Dev', role: 'main' },
      }),
      sArchived: makeSession({ id: 'sArchived', permissionCount: 5, archivedAt: 100 }),
      sIdle: makeSession({ id: 'sIdle', permissionCount: 0 }),
      sStepWaiting: makeSession({ id: 'sStepWaiting', permissionCount: 1 }),
    }
    const bots: Record<string, BotView> = {
      'bot-1': {
        id: 'bot-1',
        name: 'Dev',
        mainSessionId: 'main-bot-sess',
        chats: [{ id: 'c1', sessionId: 'sArchivedBotChat', archived: true }],
      } as unknown as BotView,
    }
    const tasks: Record<string, TaskSummary> = {
      tLegacyCoveredByStep: makeTask({
        id: 'tLegacyCoveredByStep',
        needsYou: true,
        steps: [
          {
            id: 'st-1',
            name: 'Run',
            state: 'needs_you',
            agentId: 'claude-code',
            sessionId: 'sStepWaiting',
            startedAt: 1_000,
            endedAt: null,
            rounds: 1,
          },
        ],
      }),
      tLegacyOwnNeed: makeTask({
        id: 'tLegacyOwnNeed',
        needsYou: true,
        steps: [],
      }),
    }
    const prefiltered = [
      sessions.sWait!,
      sessions.sBotWorkDirect!,
      sessions.sArchivedBotChat!,
      sessions.sStepWaiting!,
    ]
    const fullScan = countBlockingHomeBadge(tasks, sessions, bots)
    const indexed = countBlockingHomeBadge(tasks, sessions, bots, prefiltered)
    // 2 (sWait) + 1 (sBotWorkDirect) + 1 (sStepWaiting) + 1 (tLegacyOwnNeed) = 5
    expect(fullScan).toBe(5)
    expect(indexed).toBe(fullScan)
  })

  it('assigns semantic tag tones and moves deferred blocking items to the end', () => {
    expect(blockingTagToneOf('permission', 'destructive')).toBe('danger')
    expect(blockingTagToneOf('permission', 'safe')).toBe('wait')
    expect(blockingTagToneOf('plan', null)).toBe('wait')
    expect(messageTagToneOf({ kind: 'hand_off' })).toBe('info')
    expect(messageTagToneOf({ kind: 'default_chosen' })).toBe('info')
    expect(messageTagToneOf({ kind: 'report' })).toBe('ok')
    expect(messageTagToneOf({ kind: 'failed' })).toBe('danger')

    const ordered = orderBlockingItems(
      [
        { key: 'a', askedAt: 100 },
        { key: 'b', askedAt: 300 },
        { key: 'c', askedAt: 200 },
      ],
      { b: 500 },
    )
    expect(ordered.map((x) => x.key)).toEqual(['c', 'a', 'b'])
  })
})

describe('Running Now projection & Task Panel status', () => {
  it('sorts Needs you first, then Running, then Paused, deduplicating task step sessions', () => {
    const task = makeTask({
      id: 't1',
      title: 'Auth migration',
      needsYou: true,
      updatedAt: 5_000,
      steps: [
        {
          id: '1',
          name: 'Draft',
          state: 'done',
          agentId: 'claude-code',
          sessionId: 'step-done',
          startedAt: 1_000,
          endedAt: 2_000,
          rounds: 1,
        },
        {
          id: '2',
          name: 'Confirm plan',
          state: 'needs_you',
          agentId: 'claude-code',
          sessionId: 'step-wait',
          startedAt: 2_000,
          endedAt: null,
          rounds: 1,
        },
      ],
    })
    const sessions: Record<string, SessionSummary> = {
      'step-wait': makeSession({ id: 'step-wait', permissionCount: 1, updatedAt: 5_000 }),
      's-run': makeSession({ id: 's-run', title: 'Fix sort', status: 'running', updatedAt: 4_000 }),
      's-wait': makeSession({
        id: 's-wait',
        title: 'Clean worktree',
        permissionCount: 1,
        updatedAt: 3_000,
      }),
      's-paused': makeSession({
        id: 's-paused',
        title: 'Integration test',
        status: 'ready',
        interrupted: { at: 6_000, reason: 'restart' },
        updatedAt: 6_000,
      }),
    }
    const routines: Record<string, RoutineView> = {
      r1: {
        id: 'r1',
        name: 'Daily check',
        projectPath: '/repo/kettu',
        updatedAt: 4_500,
        activeRun: { id: 'run-1', status: 'running', startedAt: 4_500, sessionId: null },
      } as unknown as RoutineView,
    }

    const list = buildRunningNowTasks({
      tasks: { t1: task },
      sessionsById: sessions,
      routines,
      hostOfPath: () => null,
      sessionTitleOf: (s) => s.title || s.id,
      labels: {
        waitingNeedsYou: 'Waiting on you',
        runningStep: 'Working',
        startingStep: 'Starting',
        pausedStep: 'Paused',
        waitingBgStep: 'Background',
        untitledRoutine: 'Routine',
        subSessionsRunning: (count) => `${count} running`,
      },
    })

    // step-wait is deduplicated into task t1
    expect(list.map((t) => [t.id, t.state])).toEqual([
      ['task:t1', 'needs-you'],
      ['session:s-wait', 'needs-you'],
      ['routine:r1:run-1', 'running'],
      ['session:s-run', 'running'],
      ['session:s-paused', 'paused'],
    ])
    expect(list[0]?.done).toBe(1)
    expect(list[0]?.total).toBe(2)
    expect(list[0]?.canPause).toBe(false)
    expect(list[0]?.canCancel).toBe(false)
    expect(list[2]?.canCancel).toBe(false)
    expect(list[3]?.canPause).toBe(true)
    expect(list[3]?.canCancel).toBe(false)
    expect(list[4]?.canResume).toBe(true)
  })

  it('never marks workflow tasks as canPause and exposes canCancel only while running (#6463)', () => {
    const runningTask = makeTask({
      id: 'wf-running',
      title: 'Deploy release',
      status: 'running',
      needsYou: false,
      error: false,
      updatedAt: 5_000,
      steps: [
        {
          id: 's1',
          name: 'Build',
          state: 'running',
          agentId: 'claude-code',
          sessionId: 'step-run',
          startedAt: 1_000,
          endedAt: null,
          rounds: 1,
        },
      ],
    })
    const waitingTask = makeTask({
      id: 'wf-waiting',
      title: 'Review spec',
      status: 'running',
      needsYou: true,
      error: false,
      updatedAt: 4_000,
      steps: [
        {
          id: 's1',
          name: 'Review',
          state: 'needs_you',
          agentId: 'claude-code',
          sessionId: 'step-wait',
          startedAt: 1_000,
          endedAt: null,
          rounds: 1,
        },
      ],
    })
    const erroredTask = makeTask({
      id: 'wf-errored',
      title: 'Migrate DB',
      status: 'running',
      needsYou: false,
      error: true,
      updatedAt: 3_000,
      steps: [
        {
          id: 's1',
          name: 'Migrate',
          state: 'error',
          agentId: 'claude-code',
          sessionId: 'step-err',
          startedAt: 1_000,
          endedAt: null,
          rounds: 1,
        },
      ],
    })

    const list = buildRunningNowTasks({
      tasks: {
        'wf-running': runningTask,
        'wf-waiting': waitingTask,
        'wf-errored': erroredTask,
      },
      sessionsById: {},
      hostOfPath: () => null,
      sessionTitleOf: (s) => s.title || s.id,
      labels: {
        waitingNeedsYou: 'Waiting on you',
        runningStep: 'Working',
        startingStep: 'Starting',
        pausedStep: 'Paused',
        waitingBgStep: 'Background',
        untitledRoutine: 'Routine',
        subSessionsRunning: (count) => `${count} running`,
      },
    })

    const byId = new Map(list.map((item) => [item.targetId, item]))
    expect(byId.get('wf-running')).toMatchObject({
      kind: 'task',
      state: 'running',
      canPause: false,
      canCancel: true,
      canResume: false,
    })
    expect(byId.get('wf-waiting')).toMatchObject({
      kind: 'task',
      state: 'needs-you',
      canPause: false,
      canCancel: false,
      canResume: false,
    })
    expect(byId.get('wf-errored')).toMatchObject({
      kind: 'task',
      state: 'paused',
      canPause: false,
      canCancel: false,
      canResume: false,
    })
  })

  it('matches full-scan buildRunningNowTasks when given pre-filtered candidateSessions', () => {
    const sessions: Record<string, SessionSummary> = {
      'parent-idle': makeSession({ id: 'parent-idle', status: 'ready', updatedAt: 1_000 }),
      'child-running': makeSession({
        id: 'child-running',
        parentId: 'parent-idle',
        status: 'running',
        updatedAt: 2_000,
      }),
      'child-waiting': makeSession({
        id: 'child-waiting',
        parentId: 'parent-idle',
        permissionCount: 1,
        updatedAt: 3_000,
      }),
      's-run': makeSession({ id: 's-run', status: 'running', updatedAt: 4_000 }),
      's-idle': makeSession({ id: 's-idle', status: 'ready', updatedAt: 5_000 }),
    }
    const labels = {
      waitingNeedsYou: 'Waiting on you',
      runningStep: 'Working',
      startingStep: 'Starting',
      pausedStep: 'Paused',
      waitingBgStep: 'Background',
      untitledRoutine: 'Routine',
      subSessionsRunning: (count: number) => `${count} running`,
    }
    const fullScan = buildRunningNowTasks({
      tasks: {},
      sessionsById: sessions,
      hostOfPath: () => null,
      sessionTitleOf: (s) => s.title || s.id,
      labels,
    })
    const indexed = buildRunningNowTasks({
      tasks: {},
      sessionsById: sessions,
      candidateSessions: [
        sessions['child-running']!,
        sessions['child-waiting']!,
        sessions['s-run']!,
      ],
      hostOfPath: () => null,
      sessionTitleOf: (s) => s.title || s.id,
      labels,
    })
    // child-running has no row of its own but keeps its idle parent listed, while child-waiting is
    // included because userWaitingCount > 0.
    expect(indexed).toEqual(fullScan)
    expect(indexed.map((t) => t.id)).toEqual([
      'session:child-waiting',
      'session:s-run',
      'session:parent-idle',
    ])
  })

  it('shows Waiting on you in Task Panel ONLY when selected item is blocking', () => {
    expect(
      resolveTaskPanelStatus({
        selectedBlocking: true,
        sessionStatus: 'running',
      }),
    ).toBe('waiting')

    expect(
      resolveTaskPanelStatus({
        selectedBlocking: false,
        sessionStatus: 'running',
      }),
    ).toBe('running')

    expect(
      resolveTaskPanelStatus({
        selectedBlocking: false,
        sessionStatus: 'ready',
      }),
    ).toBe('done')

    expect(
      resolveTaskPanelStatus({
        selectedBlocking: false,
        sessionStatus: 'failed',
      }),
    ).toBe('paused')
  })
})

describe('keyboard shortcut resolution', () => {
  it('resolves J/K, arrows, 1-4, Enter, Mod+Enter, L, R, /, E, F, Esc, and Mod+Z', () => {
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'j' }))).toEqual({ type: 'move', delta: 1 })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'ArrowDown' }))).toEqual({
      type: 'move',
      delta: 1,
    })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'k' }))).toEqual({ type: 'move', delta: -1 })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'ArrowUp' }))).toEqual({
      type: 'move',
      delta: -1,
    })
    expect(resolveHomeKeyAction(baseKeyInput({ key: '2', hasOptions: true }))).toEqual({
      type: 'pick-option',
      index: 1,
    })
    expect(resolveHomeKeyAction(baseKeyInput({ key: '2', hasOptions: false }))).toBeNull()
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'Enter' }))).toEqual({ type: 'primary' })
    expect(
      resolveHomeKeyAction(
        baseKeyInput({ key: 'Enter', typing: true, inReplyInput: true, shift: false }),
      ),
    ).toEqual({ type: 'primary' })
    expect(
      resolveHomeKeyAction(
        baseKeyInput({ key: 'Enter', typing: true, inReplyInput: true, shift: true }),
      ),
    ).toBeNull()
    expect(
      resolveHomeKeyAction(baseKeyInput({ key: 'Enter', mod: true, meta: true, typing: true })),
    ).toEqual({ type: 'primary' })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'l' }))).toEqual({ type: 'later' })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'r' }))).toEqual({ type: 'focus-reply' })
    expect(resolveHomeKeyAction(baseKeyInput({ key: '/' }))).toEqual({ type: 'focus-reply' })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'e' }))).toEqual({ type: 'open-session' })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'f', canEnlarge: true }))).toEqual({
      type: 'toggle-enlarge',
    })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'Escape', isBatching: true }))).toEqual({
      type: 'clear-batch',
    })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'Escape', typing: true }))).toEqual({
      type: 'blur-reply',
    })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'Escape' }))).toEqual({ type: 'decline' })
    expect(
      resolveHomeKeyAction(baseKeyInput({ key: 'z', mod: true, meta: true, hasUndoHold: true })),
    ).toEqual({ type: 'undo' })
    expect(
      resolveHomeKeyAction(baseKeyInput({ key: 'Enter', isComposing: true, typing: true })),
    ).toBeNull()
  })

  it('supports I context drawer toggle, layered Escape closing, and review/panorama Overview tabs', () => {
    // I toggles the context drawer on the review tab when a single item is selected.
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'i', tab: 'review' }))).toEqual({
      type: 'toggle-drawer',
    })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'I', tab: 'review' }))).toEqual({
      type: 'toggle-drawer',
    })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'i', tab: 'review', typing: true }))).toBeNull()
    expect(
      resolveHomeKeyAction(baseKeyInput({ key: 'i', tab: 'review', isBatching: true })),
    ).toBeNull()
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'i', tab: 'done' }))).toBeNull()
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'i', tab: 'panorama' }))).toBeNull()

    // Escape closes layers strictly in order: enlarge -> typing -> drawer -> batch -> decline.
    expect(
      resolveHomeKeyAction(
        baseKeyInput({
          key: 'Escape',
          tab: 'review',
          isEnlarged: true,
          typing: true,
          drawerOpen: true,
          isBatching: true,
        }),
      ),
    ).toEqual({ type: 'close-enlarge' })
    expect(
      resolveHomeKeyAction(
        baseKeyInput({
          key: 'Escape',
          tab: 'review',
          typing: true,
          drawerOpen: true,
          isBatching: true,
        }),
      ),
    ).toEqual({ type: 'blur-reply' })
    expect(
      resolveHomeKeyAction(
        baseKeyInput({
          key: 'Escape',
          tab: 'review',
          drawerOpen: true,
          isBatching: true,
        }),
      ),
    ).toEqual({ type: 'close-drawer' })
    expect(
      resolveHomeKeyAction(
        baseKeyInput({
          key: 'Escape',
          tab: 'review',
          drawerOpen: false,
          isBatching: true,
        }),
      ),
    ).toEqual({ type: 'clear-batch' })
    expect(
      resolveHomeKeyAction(baseKeyInput({ key: 'Escape', tab: 'review', drawerOpen: false })),
    ).toEqual({ type: 'decline' })

    // Review tab keeps all review shortcuts active; panorama ignores them except Mod+Z undo.
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'j', tab: 'review' }))).toEqual({
      type: 'move',
      delta: 1,
    })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'l', tab: 'review' }))).toEqual({
      type: 'later',
    })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'r', tab: 'review' }))).toEqual({
      type: 'focus-reply',
    })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'Enter', mod: true, tab: 'review' }))).toEqual({
      type: 'primary',
    })
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'j', tab: 'panorama' }))).toBeNull()
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'l', tab: 'panorama' }))).toBeNull()
    expect(resolveHomeKeyAction(baseKeyInput({ key: 'e', tab: 'panorama' }))).toBeNull()
    expect(
      resolveHomeKeyAction(baseKeyInput({ key: 'Escape', tab: 'panorama', isBatching: true })),
    ).toBeNull()
    expect(
      resolveHomeKeyAction(
        baseKeyInput({ key: 'Enter', mod: true, tab: 'panorama', isBatching: true }),
      ),
    ).toBeNull()
    expect(
      resolveHomeKeyAction(
        baseKeyInput({ key: 'z', mod: true, meta: true, tab: 'panorama', hasUndoHold: true }),
      ),
    ).toEqual({ type: 'undo' })
  })

  it('ignores review-queue navigation and open shortcuts on the done (Resolved) tab', () => {
    for (const key of [
      'ArrowDown',
      'ArrowUp',
      'j',
      'J',
      'k',
      'K',
      'e',
      'E',
      'f',
      'i',
      'l',
      'r',
      '/',
      '1',
      'Enter',
    ]) {
      expect(
        resolveHomeKeyAction(
          baseKeyInput({
            key,
            tab: 'done',
            hasSelected: true,
            canEnlarge: true,
            hasOptions: true,
          }),
        ),
      ).toBeNull()
    }

    // Hidden Review batch selection must not fire from done either.
    expect(
      resolveHomeKeyAction(baseKeyInput({ key: 'Escape', tab: 'done', isBatching: true })),
    ).toBeNull()
    expect(
      resolveHomeKeyAction(
        baseKeyInput({ key: 'Enter', mod: true, tab: 'done', isBatching: true }),
      ),
    ).toBeNull()
    expect(
      resolveHomeKeyAction(
        baseKeyInput({ key: 'Enter', mod: true, tab: 'done', hasSelected: true }),
      ),
    ).toBeNull()
    expect(
      resolveHomeKeyAction(
        baseKeyInput({ key: 'Enter', tab: 'done', typing: true, inReplyInput: true }),
      ),
    ).toBeNull()

    // Undo during the hold window and blurring an active input still work on done.
    expect(
      resolveHomeKeyAction(
        baseKeyInput({ key: 'z', mod: true, meta: true, tab: 'done', hasUndoHold: true }),
      ),
    ).toEqual({ type: 'undo' })
    expect(
      resolveHomeKeyAction(baseKeyInput({ key: 'Escape', tab: 'done', typing: true })),
    ).toEqual({ type: 'blur-reply' })
  })
})

describe('buildRunningNowTasks idle parents of running sub-sessions (#7501)', () => {
  const project = (sessions: SessionSummary[]) =>
    buildRunningNowTasks({
      tasks: {},
      sessionsById: Object.fromEntries(sessions.map((s) => [s.id, s])),
      // As the store's index passes them: an idle parent is no candidate itself.
      candidateSessions: sessions.filter((s) => s.status !== 'ready'),
      hostOfPath: () => null,
      sessionTitleOf: (s) => s.title ?? '',
      labels: {
        waitingNeedsYou: 'Needs you',
        runningStep: 'Running',
        startingStep: 'Starting',
        pausedStep: 'Paused',
        waitingBgStep: 'Background',
        untitledRoutine: 'Routine',
        subSessionsRunning: (count) => `${count} running`,
      },
    })
  const child = (id: string, overrides: Partial<SessionSummary> = {}) =>
    makeSession({ id, parentId: 'parent', status: 'running', ...overrides })

  it('shows an idle parent once with the count of its running sub-sessions', () => {
    const list = project([
      makeSession({ id: 'parent', title: 'Parent' }),
      child('a'),
      child('b', { status: 'starting' }),
      child('done', { status: 'ready' }),
      child('agent', { origin: 'subagent' }),
    ])
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      id: 'session:parent',
      sessionId: 'parent',
      title: 'Parent',
      step: '2 running',
      state: 'running',
      canPause: false,
    })
  })

  it('leaves a running parent as it is and an archived one out', () => {
    const running = project([makeSession({ id: 'parent', status: 'running' }), child('a')])
    expect(running.map((item) => [item.id, item.step])).toEqual([['session:parent', 'Running']])
    expect(project([makeSession({ id: 'parent', archivedAt: 1 }), child('a')])).toEqual([])
  })
})

describe('buildRunningNowTasks bot_private visibility filtering', () => {
  it('hides bot_private work sessions while keeping project-visible bot_work sessions', () => {
    const sessionsById: Record<string, SessionSummary> = {
      'bw-default-private': makeSession({
        id: 'bw-default-private',
        origin: 'bot_work',
        status: 'running',
        bot: { botId: 'bot-priv', botName: 'Priv', role: 'work' },
      }),
      'bw-explicit-project': makeSession({
        id: 'bw-explicit-project',
        origin: 'bot_work',
        status: 'running',
        bot: { botId: 'bot-priv', botName: 'Priv', role: 'work', visibility: 'project' },
      }),
      'bw-bot-shown': makeSession({
        id: 'bw-bot-shown',
        origin: 'bot_work',
        status: 'running',
        bot: { botId: 'bot-shown', botName: 'Shown', role: 'work' },
      }),
      'bw-explicit-private': makeSession({
        id: 'bw-explicit-private',
        origin: 'bot_work',
        status: 'running',
        bot: { botId: 'bot-shown', botName: 'Shown', role: 'work', visibility: 'bot_private' },
      }),
    }
    const botsById: Record<string, BotView> = {
      'bot-priv': { id: 'bot-priv', name: 'Priv', mainSessionId: null } as unknown as BotView,
      'bot-shown': {
        id: 'bot-shown',
        name: 'Shown',
        mainSessionId: null,
        showWorkInProjects: true,
      } as unknown as BotView,
    }
    const running = buildRunningNowTasks({
      tasks: {},
      sessionsById,
      bots: botsById,
      hostOfPath: () => null,
      sessionTitleOf: (s) => s.title ?? '',
      labels: {
        waitingNeedsYou: 'Needs you',
        runningStep: 'Running',
        startingStep: 'Starting',
        pausedStep: 'Paused',
        waitingBgStep: 'Background',
        untitledRoutine: 'Routine',
        subSessionsRunning: (count) => `${count} running`,
      },
    })
    expect(running.map((item) => item.sessionId).sort()).toEqual([
      'bw-bot-shown',
      'bw-explicit-project',
    ])
  })
})

describe('Overview report/approval interaction and sent feedback (#5553)', () => {
  it('treats auto-generated and plain reports as quiet archive when empty and switches to wake send when text is typed', () => {
    const autoReport = makeInboxItem({
      kind: 'report',
      renderKind: 'report',
      autoGenerated: true,
    })
    const legacyAutoReport = makeInboxItem({
      kind: 'report',
      renderKind: 'approval',
      autoGenerated: true,
    })
    const plainReport = makeInboxItem({
      kind: 'report',
      renderKind: 'report',
    })

    for (const item of [autoReport, legacyAutoReport, plainReport]) {
      expect(homeMessageViewModeOf(item)).toBe('report')

      // Empty or whitespace-only input -> quiet Archive primary action, never wakes session.
      const emptyPrimary = resolveHomeMessagePrimary(item, { text: '   ' })
      expect(emptyPrimary).toEqual({ action: 'archive', ready: true, answer: 'archive' })
      expect(shouldNotifySessionOnInboxAnswer(item, emptyPrimary.answer!)).toBe(false)
      expect(resolveHomeMessageSentFeedback(item, emptyPrimary.answer!)).toBe('archived')

      // Typing follow-up text -> switches to Send primary action and wakes session.
      const typedPrimary = resolveHomeMessagePrimary(item, { text: '  Add one more test  ' })
      expect(typedPrimary).toEqual({
        action: 'send',
        ready: true,
        answer: { text: 'Add one more test' },
      })
      expect(shouldNotifySessionOnInboxAnswer(item, typedPrimary.answer!)).toBe(true)
      expect(resolveHomeMessageSentFeedback(item, typedPrimary.answer!)).toBe('sent')
    }
  })

  it('preserves explicit post_inbox approval Decline / Approve semantics and distinguishes silent decline feedback', () => {
    const explicitApproval = makeInboxItem({
      kind: 'report',
      renderKind: 'approval',
    })
    const handOffApproval = makeInboxItem({
      kind: 'hand_off',
      renderKind: 'approval',
    })

    expect(homeMessageViewModeOf(explicitApproval)).toBe('approval')
    expect(homeMessageViewModeOf(handOffApproval)).toBe('approval')

    // Empty input on explicit approval keeps Approve primary and wakes session.
    const approvePrimary = resolveHomeMessagePrimary(explicitApproval, { text: '' })
    expect(approvePrimary).toEqual({ action: 'approve', ready: true, answer: 'approve' })
    expect(shouldNotifySessionOnInboxAnswer(explicitApproval, approvePrimary.answer!)).toBe(true)
    expect(resolveHomeMessageSentFeedback(explicitApproval, 'approve')).toBe('sent')

    // Typed text switches explicit approval primary to Send.
    expect(resolveHomeMessagePrimary(explicitApproval, { text: 'Deploy after CI' })).toEqual({
      action: 'send',
      ready: true,
      answer: { text: 'Deploy after CI' },
    })

    // Silent decline on report/failed does NOT show "Sent – it'll take it from here".
    expect(shouldNotifySessionOnInboxAnswer(explicitApproval, 'decline')).toBe(false)
    expect(resolveHomeMessageSentFeedback(explicitApproval, 'decline')).toBe('declined')

    const failedItem = makeInboxItem({ kind: 'failed', renderKind: 'question' })
    expect(shouldNotifySessionOnInboxAnswer(failedItem, 'decline')).toBe(false)
    expect(resolveHomeMessageSentFeedback(failedItem, 'decline')).toBe('declined')

    // Waking decline on hand_off / default_chosen still shows 'sent'.
    expect(shouldNotifySessionOnInboxAnswer(handOffApproval, 'decline')).toBe(true)
    expect(resolveHomeMessageSentFeedback(handOffApproval, 'decline')).toBe('sent')

    const defaultChosen = makeInboxItem({
      kind: 'default_chosen',
      renderKind: 'pick',
      options: [
        { id: 'rec', title: 'Compact', recommended: true },
        { id: 'alt', title: 'Cozy' },
      ],
    })
    expect(resolveHomeMessagePrimary(defaultChosen, { option: 'rec', text: '' })).toEqual({
      action: 'keep_default',
      ready: true,
      answer: { option: 'rec' },
    })
    expect(resolveHomeMessageSentFeedback(defaultChosen, { option: 'rec' })).toBe('kept_default')
    expect(resolveHomeMessageSentFeedback(defaultChosen, 'approve')).toBe('kept_default')
    expect(resolveHomeMessageSentFeedback(defaultChosen, { option: 'alt' })).toBe('sent')
    expect(resolveHomeMessageSentFeedback(defaultChosen, 'decline')).toBe('sent')
  })
})

function makeBotDelivery(overrides: Partial<BotDelivery> = {}): BotDelivery {
  return {
    summary: 'Implemented fix and verified tests',
    checks: [{ name: 'Vitest', ok: true, count: 12 }],
    checksMs: 1_500,
    rule: null,
    steps: [],
    base: 'dev',
    added: 42,
    removed: 8,
    files: 3,
    reportedAt: 5_000,
    ...overrides,
  }
}

function makeBotRequest(
  overrides: Partial<
    Pick<
      BotRequest,
      'id' | 'status' | 'archivedAt' | 'supersededBy' | 'delivery' | 'endedAt' | 'updatedAt'
    >
  > = {},
): Pick<
  BotRequest,
  'id' | 'status' | 'archivedAt' | 'supersededBy' | 'delivery' | 'endedAt' | 'updatedAt'
> {
  return {
    id: overrides.id ?? 'req-1',
    status: overrides.status ?? 'delivered',
    archivedAt: overrides.archivedAt ?? null,
    supersededBy: overrides.supersededBy,
    delivery: overrides.delivery,
    endedAt: overrides.endedAt ?? 5_000,
    updatedAt: overrides.updatedAt ?? 5_000,
  }
}

describe('Overview Stage 1 shared models: archiveReports, Bot deliveries, 3-tier grouping, and default tab', () => {
  it('optimistically bulk-archives only open reports across hosts via applyAgentInboxArchiveReports', () => {
    let state = createEmptyAgentInboxState()
    state = loadList(state, null, [
      makeInboxItem({ id: 'rep-auto', kind: 'report', renderKind: 'report', autoGenerated: true }),
      makeInboxItem({ id: 'rep-explicit', kind: 'report', renderKind: 'report' }),
      makeInboxItem({ id: 'hand-off', kind: 'hand_off' }),
    ])
    state = loadList(state, 'host-b', [
      makeInboxItem({ id: 'rep-remote', kind: 'report', renderKind: 'report' }),
      makeInboxItem({ id: 'fail-remote', kind: 'failed', autoGenerated: true }),
      makeInboxItem({
        id: 'rep-done',
        kind: 'report',
        status: 'done',
        done: { answer: 'archive', at: 1_000 },
      }),
    ])

    const autoOnly = applyAgentInboxArchiveReports(state, { autoGeneratedOnly: true, at: 20_000 })
    expect(autoOnly.count).toBe(1)
    expect(autoOnly.affectedHosts).toEqual([null])
    expect(autoOnly.state.byId['rep-auto']).toMatchObject({
      status: 'done',
      unread: false,
      done: { answer: 'archive', at: 20_000, label: 'Archived', outcome: 'Archived' },
    })
    expect(autoOnly.state.byId['rep-explicit']?.status).toBe('open')
    expect(autoOnly.state.byId['rep-remote']?.status).toBe('open')

    const allReports = applyAgentInboxArchiveReports(autoOnly.state, { at: 21_000 })
    expect(allReports.count).toBe(2)
    expect(allReports.affectedHosts.sort()).toEqual(['host-b', null].sort())
    expect(allReports.state.byId['rep-explicit']?.status).toBe('done')
    expect(allReports.state.byId['rep-remote']?.status).toBe('done')
    // Non-report items stay strictly untouched.
    expect(allReports.state.byId['hand-off']?.status).toBe('open')
    expect(allReports.state.byId['fail-remote']?.status).toBe('open')

    // No-op when no open reports remain.
    const noop = applyAgentInboxArchiveReports(allReports.state, { at: 22_000 })
    expect(noop.count).toBe(0)
    expect(noop.affectedHosts).toEqual([])
    expect(noop.state).toBe(allReports.state)
  })

  it('identifies and sorts pending Bot worktree deliveries accurately', () => {
    const awaitingChoice = makeBotRequest({
      id: 'req-await',
      delivery: makeBotDelivery({ reportedAt: 10_000 }),
    })
    const ruleWithoutSteps = makeBotRequest({
      id: 'req-no-steps',
      delivery: makeBotDelivery({ rule: 'Manual review', steps: [], reportedAt: 12_000 }),
    })
    const heldBeforeMerge = makeBotRequest({
      id: 'req-held',
      delivery: makeBotDelivery({
        rule: 'Push, PR, CI, merge',
        steps: [
          { kind: 'push', state: 'done' },
          { kind: 'pr', state: 'done', pr: 42 },
          { kind: 'merge', state: 'todo' },
        ],
        held: true,
        reportedAt: 11_000,
      }),
    })
    const failedStep = makeBotRequest({
      id: 'req-failed-step',
      delivery: makeBotDelivery({
        rule: 'Open PR',
        steps: [
          { kind: 'push', state: 'done' },
          { kind: 'pr', state: 'failed' },
        ],
        reportedAt: 13_000,
      }),
    })
    const stoppedShort = makeBotRequest({
      id: 'req-stopped',
      delivery: makeBotDelivery({
        rule: 'Open PR',
        steps: [
          { kind: 'push', state: 'done' },
          { kind: 'pr', state: 'todo' },
        ],
        stoppedAt: 14_000,
        reportedAt: 9_000,
      }),
    })

    // Non-pending cases that must return false:
    const noDelivery = makeBotRequest({ id: 'req-none' })
    const emptyDelivery = makeBotRequest({
      id: 'req-empty',
      delivery: makeBotDelivery({ empty: true }),
    })
    const chosenPushPr = makeBotRequest({
      id: 'req-chosen',
      delivery: makeBotDelivery({
        choice: 'push_pr',
        steps: [
          { kind: 'push', state: 'done' },
          { kind: 'pr', state: 'done', pr: 77 },
        ],
      }),
    })
    const discarded = makeBotRequest({
      id: 'req-discarded',
      delivery: makeBotDelivery({ choice: 'discard' }),
    })
    const cleaned = makeBotRequest({
      id: 'req-cleaned',
      delivery: makeBotDelivery({ cleanedAt: 15_000 }),
    })
    const passedInChat = makeBotRequest({
      id: 'req-passed',
      delivery: makeBotDelivery({ passedAt: 15_500 }),
    })
    const rulelessPrDone = makeBotRequest({
      id: 'req-ruleless-pr',
      delivery: makeBotDelivery({
        rule: null,
        steps: [
          { kind: 'push', state: 'done' },
          { kind: 'pr', state: 'done', pr: 405 },
        ],
      }),
    })
    const merged = makeBotRequest({
      id: 'req-merged',
      delivery: makeBotDelivery({
        rule: 'Auto merge',
        steps: [{ kind: 'merge', state: 'done', into: 'dev' }],
      }),
    })
    const autoRuleDone = makeBotRequest({
      id: 'req-auto-done',
      delivery: makeBotDelivery({
        rule: 'Push and open PR',
        steps: [
          { kind: 'push', state: 'done' },
          { kind: 'pr', state: 'done', pr: 88 },
        ],
      }),
    })
    const archivedReq = makeBotRequest({
      id: 'req-archived',
      archivedAt: 16_000,
      delivery: makeBotDelivery(),
    })
    const supersededReq = makeBotRequest({
      id: 'req-superseded',
      supersededBy: 'req-next',
      delivery: makeBotDelivery(),
    })
    const stillRunning = makeBotRequest({
      id: 'req-running',
      status: 'running',
      delivery: makeBotDelivery(),
    })

    expect(isPendingBotWorktreeDelivery(null)).toBe(false)
    expect(isPendingBotWorktreeDelivery(awaitingChoice)).toBe(true)
    expect(isPendingBotWorktreeDelivery(ruleWithoutSteps)).toBe(true)
    expect(botDeliveryWaits(ruleWithoutSteps.delivery)).toBe(true)
    expect(isPendingBotWorktreeDelivery(heldBeforeMerge)).toBe(true)
    expect(isPendingBotWorktreeDelivery(failedStep)).toBe(true)
    expect(isPendingBotWorktreeDelivery(stoppedShort)).toBe(true)

    for (const ignored of [
      noDelivery,
      emptyDelivery,
      chosenPushPr,
      discarded,
      cleaned,
      passedInChat,
      rulelessPrDone,
      merged,
      autoRuleDone,
      archivedReq,
      supersededReq,
      stillRunning,
    ]) {
      expect(isPendingBotWorktreeDelivery(ignored)).toBe(false)
    }

    const selected = selectPendingBotWorktreeDeliveries([
      awaitingChoice,
      noDelivery,
      emptyDelivery,
      ruleWithoutSteps,
      heldBeforeMerge,
      autoRuleDone,
      failedStep,
      stoppedShort,
      archivedReq,
    ])
    expect(selected.map((r) => r.id)).toEqual([
      'req-failed-step',
      'req-no-steps',
      'req-held',
      'req-await',
      'req-stopped',
    ])
  })

  it('classifies and partitions items into blocking, delivery, and failure tiers with strict blocking count', () => {
    const samples: Array<{ id: string; meta: OverviewDecisionSource }> = [
      { id: 'b1', meta: { source: 'blocking' } },
      { id: 'd1', meta: { source: 'bot_delivery' } },
      { id: 'd2', meta: { source: 'inbox', kind: 'hand_off' } },
      { id: 'd3', meta: { source: 'inbox', kind: 'default_chosen' } },
      { id: 'd4', meta: { source: 'inbox', kind: 'report' } },
      { id: 'f1', meta: { source: 'inbox', kind: 'failed' } },
      { id: 'f2', meta: { source: 'failure' } },
      { id: 'b2', meta: { source: 'blocking' } },
    ]

    const grouped = groupOverviewDecisions(samples, (item) =>
      classifyOverviewDecisionGroup(item.meta),
    )

    expect(grouped.blocking.map((i) => i.id)).toEqual(['b1', 'b2'])
    expect(grouped.delivery.map((i) => i.id)).toEqual(['d1', 'd2', 'd3', 'd4'])
    expect(grouped.failure.map((i) => i.id)).toEqual(['f1', 'f2'])
    expect(grouped.counts).toEqual({
      blocking: 2,
      delivery: 4,
      failure: 2,
      total: 8,
    })

    // Strictly zero blocking count when only deliveries and failures exist.
    const nonBlockingOnly = groupOverviewDecisions(
      samples.filter((s) => s.meta.source !== 'blocking'),
      (item) => classifyOverviewDecisionGroup(item.meta),
    )
    expect(nonBlockingOnly.counts.blocking).toBe(0)
    expect(nonBlockingOnly.counts.delivery).toBe(4)
    expect(nonBlockingOnly.counts.failure).toBe(2)
    expect(nonBlockingOnly.counts.total).toBe(6)
  })

  it('resolves smart default Overview landing tab from open review count', () => {
    expect(resolveDefaultOverviewTab(3)).toBe('review')
    expect(resolveDefaultOverviewTab(1)).toBe('review')
    expect(resolveDefaultOverviewTab(0)).toBe('panorama')
    expect(resolveDefaultOverviewTab(-1)).toBe('panorama')
    expect(resolveDefaultOverviewTab(Number.NaN)).toBe('panorama')
  })

  it('scopes bulk archiveReports strictly to the filtered host without touching other hosts', () => {
    let state = createEmptyAgentInboxState()
    state = loadList(state, null, [
      makeInboxItem({ id: 'rep-local', kind: 'report', renderKind: 'report', unread: true }),
      makeInboxItem({ id: 'hand-local', kind: 'hand_off', unread: true }),
    ])
    state = loadList(state, 'host-b', [
      makeInboxItem({ id: 'rep-b', kind: 'report', renderKind: 'report', unread: true }),
    ])
    state = loadList(state, 'host-c', [
      makeInboxItem({ id: 'rep-c', kind: 'report', renderKind: 'report', unread: true }),
    ])

    expect(overviewHostFilterTarget(null)).toBeUndefined()
    expect(overviewHostFilterTarget(OVERVIEW_THIS_COMPUTER)).toBeNull()
    expect(overviewHostFilterTarget('host-b')).toBe('host-b')

    // Filtering to "This computer" archives only local reports and leaves remote hosts untouched.
    const localOnly = applyAgentInboxArchiveReports(state, {
      hostId: overviewHostFilterTarget(OVERVIEW_THIS_COMPUTER),
      at: 30_000,
    })
    expect(localOnly.count).toBe(1)
    expect(localOnly.affectedHosts).toEqual([null])
    expect(localOnly.state.byId['rep-local']?.status).toBe('done')
    expect(localOnly.state.byId['hand-local']?.status).toBe('open')
    expect(localOnly.state.byId['rep-b']?.status).toBe('open')
    expect(localOnly.state.byId['rep-b']?.unread).toBe(true)
    expect(localOnly.state.byId['rep-c']?.status).toBe('open')

    // Filtering to a single remote host archives only that remote host's reports.
    const remoteOnly = applyAgentInboxArchiveReports(state, {
      hostId: overviewHostFilterTarget('host-b'),
      at: 31_000,
    })
    expect(remoteOnly.count).toBe(1)
    expect(remoteOnly.affectedHosts).toEqual(['host-b'])
    expect(remoteOnly.state.byId['rep-b']?.status).toBe('done')
    expect(remoteOnly.state.byId['rep-local']?.status).toBe('open')
    expect(remoteOnly.state.byId['rep-c']?.status).toBe('open')

    // Filtering to "All computers" archives across all hosts with open reports.
    const allHosts = applyAgentInboxArchiveReports(state, {
      hostId: overviewHostFilterTarget(null),
      at: 32_000,
    })
    expect(allHosts.count).toBe(3)
    expect(allHosts.affectedHosts.sort()).toEqual(['host-b', 'host-c', null].sort())
    expect(allHosts.state.byId['hand-local']?.status).toBe('open')
  })

  it('resolves Panorama refresh targets, host filter matches, and sign-in alerts per host scope', () => {
    expect(matchesOverviewHostFilter(null, null)).toBe(true)
    expect(matchesOverviewHostFilter('host-b', null)).toBe(true)
    expect(matchesOverviewHostFilter(null, OVERVIEW_THIS_COMPUTER)).toBe(true)
    expect(matchesOverviewHostFilter('host-b', OVERVIEW_THIS_COMPUTER)).toBe(false)
    expect(matchesOverviewHostFilter(null, 'host-b')).toBe(false)
    expect(matchesOverviewHostFilter('host-b', 'host-b')).toBe(true)
    expect(matchesOverviewHostFilter('host-c', 'host-b')).toBe(false)

    const remotes = [
      { id: 'host-b', online: true },
      { id: 'host-c', online: false },
      { id: 'host-d', online: true },
    ]
    expect(resolveOverviewRefreshHosts(null, remotes)).toEqual([null, 'host-b', 'host-d'])
    expect(resolveOverviewRefreshHosts(OVERVIEW_THIS_COMPUTER, remotes)).toEqual([null])
    expect(resolveOverviewRefreshHosts('host-b', remotes)).toEqual(['host-b'])
    expect(resolveOverviewRefreshHosts('host-c', remotes)).toEqual([])

    const hosts = [
      {
        hostId: null,
        online: true,
        agents: [
          { id: 'claude-code', name: 'Claude Code', signIn: 'required' },
          { id: 'codex', name: 'Codex', signIn: 'required' },
          { id: 'disabled-agent', name: 'Disabled', disabled: true, signIn: 'required' },
        ],
      },
      {
        hostId: 'host-b',
        online: true,
        agents: [
          { id: 'claude-code', name: 'Claude Code', signIn: 'required' },
          { id: 'gemini', name: 'Gemini', signIn: 'signed-in' },
        ],
      },
      {
        hostId: 'host-c',
        online: false,
        agents: [{ id: 'codex', name: 'Codex', signIn: 'required' }],
      },
    ]

    // Local filter: respects local sidebar dismissals and ignores remote hosts.
    expect(
      selectOverviewSignInAgents({
        hostFilter: OVERVIEW_THIS_COMPUTER,
        hosts,
        dismissedLocalAgentIds: ['claude-code'],
      }).map((entry) => [entry.hostId, entry.agent.id]),
    ).toEqual([[null, 'codex']])

    // Remote filter: excludes local agents and does not let local dismissals hide remote sign-ins.
    expect(
      selectOverviewSignInAgents({
        hostFilter: 'host-b',
        hosts,
        dismissedLocalAgentIds: ['claude-code'],
      }).map((entry) => [entry.hostId, entry.agent.id]),
    ).toEqual([['host-b', 'claude-code']])

    // All computers: includes local (minus local dismissals) + online remotes, skips offline remotes.
    expect(
      selectOverviewSignInAgents({
        hostFilter: null,
        hosts,
        dismissedLocalAgentIds: ['claude-code'],
      }).map((entry) => [entry.hostId, entry.agent.id]),
    ).toEqual([
      [null, 'codex'],
      ['host-b', 'claude-code'],
    ])
  })

  it('aggregates Overview manual refresh outcomes across ok, partial, and full failure (#6894)', async () => {
    // 1. All target hosts and all three sources succeed -> status ok.
    const allOk = await refreshOverviewHosts([null, 'host-b'], {
      loadAgentInbox: async () => ({ ok: true }),
      loadRoutines: async () => ({ ok: true }),
      loadBots: async () => ({ ok: true }),
    })
    expect(allOk).toEqual({
      status: 'ok',
      totalHosts: 2,
      succeededHosts: [null, 'host-b'],
      failedHosts: [],
      totalChecks: 6,
      succeededChecks: 6,
      failedChecks: 0,
    })

    // 2. Local succeeds while remote host fails all three with the same error -> partial + deduped error.
    const remoteDown = await refreshOverviewHosts([null, 'host-b'], {
      loadAgentInbox: async (hostId) =>
        hostId === 'host-b' ? { ok: false, error: 'Host disconnected' } : { ok: true },
      loadRoutines: async (hostId) =>
        hostId === 'host-b' ? { ok: false, error: 'Host disconnected' } : { ok: true },
      loadBots: async (hostId) =>
        hostId === 'host-b' ? { ok: false, error: 'Host disconnected' } : { ok: true },
    })
    expect(remoteDown).toEqual({
      status: 'partial',
      totalHosts: 2,
      succeededHosts: [null],
      failedHosts: [
        {
          hostId: 'host-b',
          sources: ['agentInbox', 'routines', 'bots'],
          errors: ['Host disconnected'],
        },
      ],
      totalChecks: 6,
      succeededChecks: 3,
      failedChecks: 3,
    })

    // 3. Single host has 2 sources succeed and 1 fail -> partial (not ok, not full fail).
    const singleHostPartial = await refreshOverviewHosts([null], {
      loadAgentInbox: async () => ({ ok: true }),
      loadRoutines: async () => ({ ok: false, error: 'IPC timed out' }),
      loadBots: async () => ({ ok: true }),
    })
    expect(singleHostPartial.status).toBe('partial')
    expect(singleHostPartial.succeededHosts).toEqual([])
    expect(singleHostPartial.failedHosts).toEqual([
      { hostId: null, sources: ['routines'], errors: ['IPC timed out'] },
    ])

    // 4. Every source on every host fails (including an unexpected rejection) -> failed.
    const allFailed = await refreshOverviewHosts([null, 'host-b'], {
      loadAgentInbox: async () => ({ ok: false, error: 'inbox failed' }),
      loadRoutines: async () => Promise.reject(new Error('routines crashed')),
      loadBots: async () => ({ ok: false, error: 'bots failed' }),
    })
    expect(allFailed.status).toBe('failed')
    expect(allFailed.succeededHosts).toEqual([])
    expect(allFailed.succeededChecks).toBe(0)
    expect(allFailed.failedChecks).toBe(6)
    expect(allFailed.failedHosts.map((h) => h.hostId)).toEqual([null, 'host-b'])
    expect(allFailed.failedHosts[0]?.errors).toEqual([
      'inbox failed',
      'routines crashed',
      'bots failed',
    ])

    // 5. Empty target host list (filtered to an offline host) -> failed, never ok.
    const emptyTargets = await refreshOverviewHosts([], {
      loadAgentInbox: async () => ({ ok: true }),
      loadRoutines: async () => ({ ok: true }),
      loadBots: async () => ({ ok: true }),
    })
    expect(emptyTargets.status).toBe('failed')
    expect(emptyTargets.totalHosts).toBe(0)
    expect(emptyTargets.totalChecks).toBe(0)

    // 6. OverviewRefreshError carries summary; direct summarizeOverviewRefresh ignores empty errors.
    const direct = summarizeOverviewRefresh([
      { hostId: 'host-b', source: 'bots', result: { ok: false, error: '   ' } },
      { hostId: 'host-b', source: 'routines', result: { ok: true } },
    ])
    expect(direct.status).toBe('partial')
    expect(direct.failedHosts).toEqual([{ hostId: 'host-b', sources: ['bots'], errors: [] }])
    const err = new OverviewRefreshError(direct)
    expect(err.summary).toBe(direct)
    expect(err.name).toBe('OverviewRefreshError')
  })

  it('defines Overview manual refresh partial and failure copy in en and zh-CN locales (#6894)', () => {
    const enTopbar = enOverview.workbench.topbar
    const zhTopbar = zhOverview.workbench.topbar
    for (const key of [
      'refreshedToast',
      'refreshPartialToast',
      'refreshPartialHostToast',
      'refreshPartialHostsToast_other',
      'refreshFailedToast',
      'refreshFailedHostToast',
      'refreshHostOfflineDetail',
    ] as const) {
      expect(enTopbar[key].trim().length).toBeGreaterThan(0)
      expect(zhTopbar[key].trim().length).toBeGreaterThan(0)
    }
    expect(enTopbar.refreshPartialHostsToast_one.trim().length).toBeGreaterThan(0)
  })

  it('tracks partial and full batch undo failures and retains only failed sessions for retry (#6907)', async () => {
    const localSession: OverviewUndoTarget = {
      sessionId: 'ses-local',
      sessionTitle: 'Fix lint',
      hostId: null,
    }
    const remoteSessionA: OverviewUndoTarget = {
      sessionId: 'ses-remote-a',
      sessionTitle: 'Deploy worker',
      hostId: 'host-b',
    }
    const remoteSessionB: OverviewUndoTarget = {
      sessionId: 'ses-remote-b',
      sessionTitle: 'Run migrations',
      hostId: 'host-c',
    }

    // 1. All targets succeed -> status ok, hold cleared.
    const allOkSummary = await undoOverviewSessions([localSession, remoteSessionA], async () => {})
    expect(allOkSummary).toEqual({
      status: 'ok',
      total: 2,
      succeeded: [localSession, remoteSessionA],
      failed: [],
      remainingTargets: [],
    })
    expect(
      applyOverviewUndoResult(
        { key: 'batch', targets: [localSession, remoteSessionA], nextKey: 'next-1' },
        allOkSummary,
      ),
    ).toBeNull()

    // 2. Multi-step partial failure and retry only targets remaining failed sessions.
    const calls: string[] = []
    let failRemoteA = true
    let failRemoteB = true
    const sendPrompt = async (sessionId: string) => {
      calls.push(sessionId)
      if (sessionId === 'ses-remote-a' && failRemoteA) {
        throw new Error('Host disconnected')
      }
      if (sessionId === 'ses-remote-b' && failRemoteB) {
        throw new Error('Session is read-only')
      }
    }

    const initialHold: OverviewUndoableHold & { key: string; nextKey: string | null } = {
      key: 'batch',
      nextKey: 'item-next',
      targets: [localSession, remoteSessionA, remoteSessionB],
      initialTargetCount: 3,
      notifiedSessionIds: [],
      undoFailure: null,
    }

    // Attempt 1: local succeeds, both remote sessions fail -> partial, never ok.
    const attempt1 = await undoOverviewSessions(initialHold.targets, sendPrompt)
    expect(attempt1.status).toBe('partial')
    expect(attempt1.total).toBe(3)
    expect(attempt1.succeeded).toEqual([localSession])
    expect(attempt1.failed).toEqual([
      { target: remoteSessionA, error: 'Host disconnected' },
      { target: remoteSessionB, error: 'Session is read-only' },
    ])
    expect(attempt1.remainingTargets).toEqual([remoteSessionA, remoteSessionB])

    const holdAfter1 = applyOverviewUndoResult(initialHold, attempt1)
    expect(holdAfter1).not.toBeNull()
    expect(holdAfter1!.targets).toEqual([remoteSessionA, remoteSessionB])
    expect(holdAfter1!.notifiedSessionIds).toEqual(['ses-local'])
    expect(holdAfter1!.undoFailure).toEqual({
      status: 'partial',
      failed: attempt1.failed,
      notifiedCount: 1,
      totalCount: 3,
    })

    // Attempt 2: remote A recovers while remote B still fails -> local is NOT re-notified.
    failRemoteA = false
    const attempt2 = await undoOverviewSessions(holdAfter1!.targets, sendPrompt)
    expect(attempt2.status).toBe('partial')
    expect(attempt2.total).toBe(2)
    expect(attempt2.succeeded).toEqual([remoteSessionA])
    expect(attempt2.failed).toEqual([{ target: remoteSessionB, error: 'Session is read-only' }])

    const holdAfter2 = applyOverviewUndoResult(holdAfter1!, attempt2)
    expect(holdAfter2).not.toBeNull()
    expect(holdAfter2!.targets).toEqual([remoteSessionB])
    expect(holdAfter2!.notifiedSessionIds).toEqual(['ses-local', 'ses-remote-a'])
    expect(holdAfter2!.undoFailure).toEqual({
      status: 'partial',
      failed: attempt2.failed,
      notifiedCount: 2,
      totalCount: 3,
    })

    // Attempt 3: remaining remote B still fails -> attempt status is failed, hold retains remote B.
    const attempt3 = await undoOverviewSessions(holdAfter2!.targets, sendPrompt)
    expect(attempt3.status).toBe('failed')
    expect(attempt3.succeeded).toEqual([])
    expect(attempt3.remainingTargets).toEqual([remoteSessionB])

    const holdAfter3 = applyOverviewUndoResult(holdAfter2!, attempt3)
    expect(holdAfter3).not.toBeNull()
    expect(holdAfter3!.targets).toEqual([remoteSessionB])
    expect(holdAfter3!.undoFailure?.status).toBe('partial')
    expect(holdAfter3!.undoFailure?.notifiedCount).toBe(2)
    expect(holdAfter3!.undoFailure?.totalCount).toBe(3)

    // Attempt 4: remote B recovers -> status ok, hold finally clears.
    failRemoteB = false
    const attempt4 = await undoOverviewSessions(holdAfter3!.targets, sendPrompt)
    expect(attempt4.status).toBe('ok')
    expect(applyOverviewUndoResult(holdAfter3!, attempt4)).toBeNull()

    expect(calls).toEqual([
      'ses-local',
      'ses-remote-a',
      'ses-remote-b',
      'ses-remote-a',
      'ses-remote-b',
      'ses-remote-b',
      'ses-remote-b',
    ])

    // 3. Initial full failure retains all targets with undoFailure.status === 'failed'.
    const fullFail = await undoOverviewSessions([localSession, remoteSessionA], async () => {
      throw new Error('Offline')
    })
    expect(fullFail.status).toBe('failed')
    const retainedFullFail = applyOverviewUndoResult(
      { key: 'batch', targets: [localSession, remoteSessionA] },
      fullFail,
    )
    expect(retainedFullFail).not.toBeNull()
    expect(retainedFullFail!.targets).toEqual([localSession, remoteSessionA])
    expect(retainedFullFail!.undoFailure?.status).toBe('failed')
    expect(retainedFullFail!.undoFailure?.notifiedCount).toBe(0)
    expect(retainedFullFail!.undoFailure?.totalCount).toBe(2)

    // 4. Deduplicates duplicate sessionIds and captures synchronous throws without aborting siblings.
    expect(
      dedupeOverviewUndoTargets([localSession, { ...localSession }, remoteSessionA]).map(
        (target) => target.sessionId,
      ),
    ).toEqual(['ses-local', 'ses-remote-a'])
    const syncCalls: string[] = []
    const syncThrowSummary = await undoOverviewSessions(
      [localSession, { ...localSession }, remoteSessionA],
      (sessionId) => {
        syncCalls.push(sessionId)
        if (sessionId === 'ses-local') {
          throw new Error('Sync failure')
        }
        return Promise.resolve()
      },
    )
    expect(syncCalls).toEqual(['ses-local', 'ses-remote-a'])
    expect(syncThrowSummary.status).toBe('partial')
    expect(syncThrowSummary.succeeded).toEqual([remoteSessionA])
    expect(syncThrowSummary.failed).toEqual([{ target: localSession, error: 'Sync failure' }])

    // 5. Empty targets -> status failed and applyOverviewUndoResult clears hold rather than sticking.
    const emptySummary = await undoOverviewSessions([], async () => {})
    expect(emptySummary.status).toBe('failed')
    expect(emptySummary.total).toBe(0)
    expect(applyOverviewUndoResult({ key: 'batch', targets: [] }, emptySummary)).toBeNull()

    // 6. Failure list formatting for single (with/without error) and multiple failed targets.
    const labelOf = (target: OverviewUndoTarget) =>
      target.hostId ? `${target.sessionTitle} (${target.hostId})` : target.sessionTitle
    expect(formatOverviewUndoFailures([], labelOf, ' · ')).toBe('')
    expect(
      formatOverviewUndoFailures(
        [{ target: remoteSessionA, error: 'Host disconnected' }],
        labelOf,
        ' · ',
      ),
    ).toBe('Deploy worker (host-b) · Host disconnected')
    expect(
      formatOverviewUndoFailures([{ target: remoteSessionA, error: '   ' }], labelOf, ' · '),
    ).toBe('Deploy worker (host-b)')
    expect(
      formatOverviewUndoFailures(
        [
          { target: remoteSessionA, error: 'Host disconnected' },
          { target: remoteSessionB, error: 'Read-only' },
        ],
        labelOf,
        ' · ',
      ),
    ).toBe('Deploy worker (host-b) · Run migrations (host-c)')
  })

  it('defines Overview batch undo partial and retry copy in en and zh-CN locales (#6907)', () => {
    const enAnswered = enOverview.inbox.answered
    const zhAnswered = zhOverview.inbox.answered
    for (const key of [
      'undo',
      'undoRetry',
      'undoDismiss',
      'undoSessionOnHost',
      'undoneToast',
      'undoPartialToast_other',
      'undoFailed',
      'undoFailedSessions_other',
      'undoFailedDetail',
    ] as const) {
      expect(enAnswered[key].trim().length).toBeGreaterThan(0)
      expect(zhAnswered[key].trim().length).toBeGreaterThan(0)
    }
    expect(enAnswered.undoPartialToast_one.trim().length).toBeGreaterThan(0)
    expect(enAnswered.undoFailedSessions_one.trim().length).toBeGreaterThan(0)
  })

  it('rolls back only unchanged optimistic report archives on failed hosts while preserving succeeded and newer updates (#7150)', () => {
    const localReport = makeInboxItem({
      id: 'rep-local',
      kind: 'report',
      renderKind: 'report',
      unread: true,
      updatedAt: 1_000,
    })
    const remoteReportUnchanged = makeInboxItem({
      id: 'rep-b-1',
      kind: 'report',
      renderKind: 'report',
      unread: true,
      updatedAt: 2_000,
    })
    const remoteReportLiveUpdated = makeInboxItem({
      id: 'rep-b-2',
      kind: 'report',
      renderKind: 'report',
      unread: true,
      updatedAt: 2_100,
    })
    const remoteReportRemoved = makeInboxItem({
      id: 'rep-b-3',
      kind: 'report',
      renderKind: 'report',
      unread: true,
      updatedAt: 2_200,
    })
    const remoteReportHostC = makeInboxItem({
      id: 'rep-c-1',
      kind: 'report',
      renderKind: 'report',
      unread: true,
      updatedAt: 2_300,
    })

    let state = createEmptyAgentInboxState()
    state = loadList(state, null, [localReport])
    state = loadList(state, 'host-b', [
      remoteReportUnchanged,
      remoteReportLiveUpdated,
      remoteReportRemoved,
    ])
    state = loadList(state, 'host-c', [remoteReportHostC])

    const optimistic = applyAgentInboxArchiveReports(state, { at: 50_000 })
    expect(optimistic.count).toBe(5)
    expect(optimistic.changes).toHaveLength(5)

    // Simulate concurrent live events arriving before rollback runs:
    // - rep-b-2 receives a newer server update
    // - rep-b-3 is removed
    // - host-c disconnects (hostClosed)
    // - a brand-new rep-b-4 arrives on host-b
    const liveUpdatedItem: AgentInboxItem = {
      ...remoteReportLiveUpdated,
      title: 'Live refreshed title',
      updatedAt: 51_000,
    }
    const brandNewRemoteItem = makeInboxItem({
      id: 'rep-b-4',
      kind: 'report',
      renderKind: 'report',
      unread: true,
      updatedAt: 52_000,
    })
    let mutated = applyAgentInboxEvent(optimistic.state, 'host-b', { item: liveUpdatedItem })
    mutated = applyAgentInboxEvent(mutated, 'host-b', { removedId: 'rep-b-3' })
    mutated = applyAgentInboxEvent(mutated, 'host-b', { item: brandNewRemoteItem })
    mutated = removeAgentInboxHost(mutated, 'host-c')

    // Local succeeded; host-b and host-c failed both archive and reload.
    const rolled = rollbackAgentInboxArchiveReports(
      mutated,
      optimistic.changes,
      new Set<string | null>(['host-b', 'host-c']),
    )

    // Local host succeeded -> stays archived (done).
    expect(rolled.state.byId['rep-local']?.status).toBe('done')
    // Unchanged optimistic item on failed host-b -> rolled back to original open record.
    expect(rolled.state.byId['rep-b-1']).toBe(remoteReportUnchanged)
    expect(rolled.state.byId['rep-b-1']?.status).toBe('open')
    expect(rolled.state.byId['rep-b-1']?.unread).toBe(true)
    expect(rolled.state.byId['rep-b-1']?.done).toBeUndefined()
    // Newer live update on host-b -> preserved, not clobbered.
    expect(rolled.state.byId['rep-b-2']).toBe(liveUpdatedItem)
    // Deleted item on host-b -> stays removed, not resurrected.
    expect(rolled.state.byId['rep-b-3']).toBeUndefined()
    // Brand-new item on host-b -> preserved.
    expect(rolled.state.byId['rep-b-4']).toBe(brandNewRemoteItem)
    // Disconnected host-c -> stays removed, not resurrected.
    expect(rolled.state.byId['rep-c-1']).toBeUndefined()
    expect(rolled.rolledBackByHost.get('host-b')).toBe(1)
    expect(rolled.rolledBackByHost.get('host-c')).toBeUndefined()

    // Scoped retry via `hostIds` only touches listed hosts.
    const retryScope = applyAgentInboxArchiveReports(rolled.state, {
      hostIds: ['host-b'],
      at: 60_000,
    })
    expect(retryScope.affectedHosts).toEqual(['host-b'])
    expect(retryScope.count).toBe(3)
    expect(retryScope.state.byId['rep-local']).toBe(rolled.state.byId['rep-local'])

    // Empty `hostIds` matches nothing.
    const emptyScope = applyAgentInboxArchiveReports(rolled.state, { hostIds: [], at: 61_000 })
    expect(emptyScope.count).toBe(0)
    expect(emptyScope.affectedHosts).toEqual([])
    expect(emptyScope.state).toBe(rolled.state)
  })

  it('defines Overview bulk report archive failure and partial copy in en and zh-CN locales (#7150)', () => {
    const enTopbar = enOverview.workbench.topbar
    const zhTopbar = zhOverview.workbench.topbar
    for (const key of [
      'archiveReportsPartialHostToast_other',
      'archiveReportsPartialHostsToast_other',
      'archiveReportsFailedToast',
      'archiveReportsFailedHostToast',
      'archiveReportsFailedHostsToast_other',
    ] as const) {
      expect(enTopbar[key].trim().length).toBeGreaterThan(0)
      expect(zhTopbar[key].trim().length).toBeGreaterThan(0)
    }
    expect(enTopbar.archiveReportsPartialHostToast_one.trim().length).toBeGreaterThan(0)
    expect(enTopbar.archiveReportsPartialHostsToast_one.trim().length).toBeGreaterThan(0)
    expect(enTopbar.archiveReportsFailedHostsToast_one.trim().length).toBeGreaterThan(0)
  })

  it('defines Panorama workflow cancel labels without misleading pause copy in en and zh-CN (#6463)', () => {
    const enLive = enOverview.workbench.panorama.live as Record<string, unknown>
    const zhLive = zhOverview.workbench.panorama.live as Record<string, unknown>

    expect(enLive.pause).toBeUndefined()
    expect(zhLive.pause).toBeUndefined()

    for (const key of ['cancel', 'cancelWorkflowAria', 'cancelledToast'] as const) {
      expect(typeof enLive[key]).toBe('string')
      expect((enLive[key] as string).trim().length).toBeGreaterThan(0)
      expect(typeof zhLive[key]).toBe('string')
      expect((zhLive[key] as string).trim().length).toBeGreaterThan(0)
    }
    expect(enLive.cancelWorkflowAria).toContain('{{name}}')
    expect(zhLive.cancelWorkflowAria).toContain('{{name}}')
    expect(enLive.cancelledToast).toContain('{{name}}')
    expect(zhLive.cancelledToast).toContain('{{name}}')
  })
})

describe('Recent deliveries', () => {
  const discarded = {
    ...makeBotRequest({
      id: 'discarded',
      delivery: makeBotDelivery({
        choice: 'discard',
        steps: [{ kind: 'pr', state: 'done', pr: 12 }],
      }),
    }),
    sessionId: 's-discarded',
  }
  const merged = {
    ...makeBotRequest({
      id: 'merged',
      delivery: makeBotDelivery({ steps: [{ kind: 'merge', state: 'done', into: 'dev' }] }),
    }),
    sessionId: 's-merged',
  }

  it('leaves out a discarded delivery, with or without a pull request', () => {
    const plain = makeBotRequest({ id: 'p', delivery: makeBotDelivery({ choice: 'discard' }) })
    expect([merged, discarded, plain].filter(isRecentBotDelivery)).toEqual([merged])
  })

  it("leaves out a discarded change's session, unless it delivered something else", () => {
    expect([...discardedDeliverySessions([discarded, merged])]).toEqual(['s-discarded'])
    const again = { ...merged, sessionId: 's-discarded' }
    expect(discardedDeliverySessions([discarded, again]).size).toBe(0)
  })
})
