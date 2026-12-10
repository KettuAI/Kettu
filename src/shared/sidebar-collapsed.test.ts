import { describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from './agent-host'
import { projectGroupCollapseKey } from './project-groups'
import {
  collectVisibleSidebarOrder,
  hasOpenSidebarId,
  isBackgroundSessionSummary,
  isCollapsedFolderSessionVisible,
  isCollapsedVisibleRow,
  isCollapsedVisibleSessionNode,
  isCollapsedVisibleSessionSummary,
  isOpenSessionNode,
  isOpenSidebarRow,
  isRunningSessionSummary,
  isUnreadSessionSummary,
  partitionCollapsedRows,
  primarySidebarId,
  resolveOpenSidebarIds,
  type CollapsedSessionNode,
  type CollapsedSidebarRow,
  type VisibleOrderHostEntry,
  type VisibleOrderPinnedFolder,
  type VisibleOrderView,
} from './sidebar-collapsed'
import {
  hostGroupKey,
  noProjectGroupKey,
  projectsSubgroupKey,
  SIDEBAR_PINNED_GROUP,
} from './sidebar-reveal'
import type { TaskStepSummary, TaskSummary } from './workflow'

const REMOTE_HOST_ID = '0123456789abcdef0123456789abcdef'

function onRemoteHost(path: string): string {
  return `kettu-host:${REMOTE_HOST_ID}:${path}`
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    path: '/workspace/alpha',
    name: 'Alpha',
    missing: false,
    lastOpenedAt: 1000,
    pinnedAt: null,
    archivedAt: null,
    sessionSort: 'activity',
    ...overrides,
  }
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's1',
    agentId: 'claude-code',
    projectPath: '/workspace/alpha',
    scratch: false,
    title: 'Session',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1000,
    updatedAt: 2000,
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

function makeNode(
  summaryOverrides: Partial<SessionSummary> = {},
  nodeOverrides: Partial<Omit<CollapsedSessionNode, 'summary'>> = {},
): CollapsedSessionNode {
  const summary = makeSession(summaryOverrides)
  const children = nodeOverrides.children ?? []
  const subagents = nodeOverrides.subagents ?? []
  const ownRunning =
    summary.status === 'awaiting_permission' ||
    (summary.status === 'running' && summary.phase !== 'waiting_background')
  const ownPermissions =
    summary.permissionCount + subagents.reduce((total, agent) => total + agent.permissionCount, 0)
  return {
    summary,
    children,
    subagents,
    permissionCount:
      nodeOverrides.permissionCount ??
      ownPermissions + children.reduce((total, child) => total + child.permissionCount, 0),
    running: nodeOverrides.running ?? (ownRunning || children.some((child) => child.running)),
  }
}

function makeStep(overrides: Partial<TaskStepSummary> = {}): TaskStepSummary {
  return {
    id: 'step-1',
    name: 'Plan',
    agentId: 'claude-code',
    state: 'done',
    rounds: 1,
    sessionId: 'step-s1',
    startedAt: 1000,
    endedAt: 2000,
    ...overrides,
  }
}

function makeTask(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: 'task-1',
    projectPath: '/workspace/alpha',
    title: 'Ship feature',
    workflowId: 'wf-1',
    workflowName: 'Ship',
    status: 'done',
    end: 'done',
    steps: [],
    at: 1,
    needsYou: false,
    error: false,
    running: false,
    branch: null,
    worktreePath: null,
    agents: ['claude-code'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }
}

function sessionRow(node: CollapsedSessionNode): CollapsedSidebarRow {
  return { kind: 'session', id: node.summary.id, node }
}

function taskRow(task: TaskSummary, origin?: CollapsedSessionNode): CollapsedSidebarRow {
  return origin ? { kind: 'task', id: task.id, task, origin } : { kind: 'task', id: task.id, task }
}

describe('collapsed session summary predicates', () => {
  it('classifies running, starting, and awaiting-approval summaries', () => {
    expect(isRunningSessionSummary(makeSession({ status: 'running', phase: 'writing' }))).toBe(true)
    expect(isRunningSessionSummary(makeSession({ status: 'awaiting_permission' }))).toBe(true)
    expect(isRunningSessionSummary(makeSession({ status: 'starting' }))).toBe(true)
    expect(isRunningSessionSummary(makeSession({ status: 'ready', permissionCount: 1 }))).toBe(true)
    expect(
      isRunningSessionSummary(
        makeSession({ origin: 'bot_work', status: 'ready', directPermissionCount: 1 }),
      ),
    ).toBe(true)
    expect(isRunningSessionSummary(makeSession({ status: 'ready', attention: 'permission' }))).toBe(
      true,
    )

    expect(
      isRunningSessionSummary(makeSession({ status: 'running', phase: 'waiting_background' })),
    ).toBe(false)
    expect(isRunningSessionSummary(makeSession({ status: 'ready' }))).toBe(false)
    expect(isRunningSessionSummary(makeSession({ status: 'failed', attention: 'error' }))).toBe(
      false,
    )
    expect(isRunningSessionSummary(makeSession({ status: 'running', archivedAt: 1234 }))).toBe(
      false,
    )
  })

  it('classifies background work summaries accurately', () => {
    expect(
      isBackgroundSessionSummary(makeSession({ status: 'running', phase: 'waiting_background' })),
    ).toBe(true)
    expect(
      isBackgroundSessionSummary(
        makeSession({ origin: 'bot_work', status: 'ready', workPending: true }),
      ),
    ).toBe(true)
    expect(
      isBackgroundSessionSummary(
        makeSession({ stillRunning: { commands: 1, subagents: 0, reportsBack: true } }),
      ),
    ).toBe(true)
    expect(
      isBackgroundSessionSummary(
        makeSession({ stillRunning: { commands: 0, subagents: 2, reportsBack: true } }),
      ),
    ).toBe(true)
    expect(
      isBackgroundSessionSummary(
        makeSession({
          stillRunning: { commands: 0, subagents: 0, monitors: 1, reportsBack: true },
        }),
      ),
    ).toBe(true)
    expect(
      isBackgroundSessionSummary(
        makeSession({
          stillRunning: { commands: 0, subagents: 0, scheduled: 1, reportsBack: true },
        }),
      ),
    ).toBe(true)
    expect(
      isBackgroundSessionSummary(
        makeSession({
          stillRunning: { commands: 0, subagents: 0, unnamed: true, reportsBack: true },
        }),
      ),
    ).toBe(true)

    expect(
      isBackgroundSessionSummary(
        makeSession({ stillRunning: { commands: 0, subagents: 0, reportsBack: true } }),
      ),
    ).toBe(false)
    expect(
      isBackgroundSessionSummary(
        makeSession({
          status: 'failed',
          stillRunning: { commands: 1, subagents: 0, reportsBack: true },
        }),
      ),
    ).toBe(false)
    expect(
      isBackgroundSessionSummary(
        makeSession({
          archivedAt: 1000,
          stillRunning: { commands: 1, subagents: 0, reportsBack: true },
        }),
      ),
    ).toBe(false)
  })

  it('classifies newly completed unread summaries while excluding failed, bot_work, and archived', () => {
    expect(isUnreadSessionSummary(makeSession({ status: 'ready', attention: 'unread' }))).toBe(true)
    expect(isUnreadSessionSummary(makeSession({ status: 'closed', attention: 'unread' }))).toBe(
      true,
    )

    expect(isUnreadSessionSummary(makeSession({ status: 'ready', attention: 'none' }))).toBe(false)
    expect(isUnreadSessionSummary(makeSession({ status: 'failed', attention: 'unread' }))).toBe(
      false,
    )
    expect(
      isUnreadSessionSummary(
        makeSession({ origin: 'bot_work', status: 'ready', attention: 'unread' }),
      ),
    ).toBe(false)
    expect(
      isUnreadSessionSummary(
        makeSession({ status: 'ready', attention: 'unread', archivedAt: 1000 }),
      ),
    ).toBe(false)
  })

  it('keeps failed, interrupted, and idle sessions out of collapsed-visible summaries', () => {
    expect(isCollapsedVisibleSessionSummary(makeSession({ status: 'ready' }))).toBe(false)
    expect(
      isCollapsedVisibleSessionSummary(makeSession({ status: 'failed', attention: 'error' })),
    ).toBe(false)
    expect(
      isCollapsedVisibleSessionSummary(
        makeSession({
          status: 'ready',
          interrupted: { at: 1500, reason: 'restart' },
        }),
      ),
    ).toBe(false)
  })
})

describe('collapsed node and row surfacing predicates', () => {
  it('surfaces parent nodes when a child sub-session or sub-agent is active or backgrounded', () => {
    const idleWithRunningChild = makeNode(
      { id: 'parent-1', status: 'ready' },
      { children: [makeNode({ id: 'child-1', status: 'running', phase: 'thinking' })] },
    )
    const idleWithUnreadChild = makeNode(
      { id: 'parent-2', status: 'ready' },
      { children: [makeNode({ id: 'child-2', status: 'ready', attention: 'unread' })] },
    )
    const idleWithBgSubagent = makeNode(
      { id: 'parent-3', status: 'ready' },
      {
        subagents: [
          makeSession({
            id: 'agent-1',
            origin: 'subagent',
            parentId: 'parent-3',
            status: 'ready',
            stillRunning: { commands: 1, subagents: 0, reportsBack: true },
          }),
        ],
      },
    )
    const idleWithArchivedRunningSubagent = makeNode(
      { id: 'parent-4', status: 'ready' },
      {
        subagents: [
          makeSession({
            id: 'agent-2',
            origin: 'subagent',
            parentId: 'parent-4',
            status: 'running',
            archivedAt: 1000,
          }),
        ],
      },
    )

    expect(isCollapsedVisibleSessionNode(idleWithRunningChild)).toBe(true)
    expect(isCollapsedVisibleSessionNode(idleWithUnreadChild)).toBe(true)
    expect(isCollapsedVisibleSessionNode(idleWithBgSubagent)).toBe(true)
    expect(isCollapsedVisibleSessionNode(idleWithArchivedRunningSubagent)).toBe(false)
  })

  it('matches open sessions, split-pane sessions, sub-sessions, sub-agents, tasks, origins, and historical step rounds', () => {
    const shown = resolveOpenSidebarIds(
      primarySidebarId({ kind: 'session', sessionId: 'main-s' }),
      ['split-s', 'round-1-s'],
    )
    expect(hasOpenSidebarId(shown, 'main-s')).toBe(true)
    expect(hasOpenSidebarId(shown, 'split-s')).toBe(true)
    expect(hasOpenSidebarId(shown, 'other-s')).toBe(false)

    const parentWithSubagent = makeNode(
      { id: 'root-a' },
      {
        subagents: [makeSession({ id: 'split-s', origin: 'subagent', parentId: 'root-a' })],
      },
    )
    const parentWithChild = makeNode(
      { id: 'root-b' },
      { children: [makeNode({ id: 'main-s', parentId: 'root-b' })] },
    )
    expect(isOpenSessionNode(parentWithSubagent, shown)).toBe(true)
    expect(isOpenSessionNode(parentWithChild, shown)).toBe(true)

    const multiRoundTask = makeTask({
      id: 'task-multi',
      steps: [
        makeStep({
          id: 'review',
          sessionId: 'round-2-s',
          roundSessions: [
            { roundId: 'r1', n: 1, sessionId: 'round-1-s', agentId: 'claude-code' },
            { roundId: 'r2', n: 2, sessionId: 'round-2-s', agentId: 'claude-code' },
          ],
        }),
      ],
    })
    expect(isOpenSidebarRow(taskRow(multiRoundTask), shown)).toBe(true)
    expect(isCollapsedVisibleRow(taskRow(multiRoundTask), shown)).toBe(true)
  })

  it('evaluates workflow tasks for running, waiting, failed, completed-unread, and active-origin states', () => {
    const runningTask = taskRow(makeTask({ id: 't-run', status: 'running', running: true }))
    const waitingTask = taskRow(
      makeTask({ id: 't-wait', status: 'running', needsYou: true, error: false }),
    )
    const failedTask = taskRow(
      makeTask({ id: 't-fail', status: 'running', error: true, needsYou: true, unread: true }),
    )
    const unreadDoneTask = taskRow(makeTask({ id: 't-unread', status: 'done', unread: true }))
    const idleDoneTask = taskRow(makeTask({ id: 't-done', status: 'done', unread: false }))
    const taskWithUnreadOrigin = taskRow(
      makeTask({ id: 't-origin', status: 'done', unread: false }),
      makeNode({ id: 'origin-1', attention: 'unread' }),
    )

    expect(isCollapsedVisibleRow(runningTask)).toBe(true)
    expect(isCollapsedVisibleRow(waitingTask)).toBe(true)
    expect(isCollapsedVisibleRow(failedTask)).toBe(false)
    expect(isCollapsedVisibleRow(unreadDoneTask)).toBe(true)
    expect(isCollapsedVisibleRow(idleDoneTask)).toBe(false)
    expect(isCollapsedVisibleRow(taskWithUnreadOrigin)).toBe(true)
  })
})

describe('partitionCollapsedRows', () => {
  it('returns an empty partition when the project folder is open', () => {
    const rows = [sessionRow(makeNode({ id: 'run', status: 'running' }))]
    const result = partitionCollapsedRows(rows, { open: true, away: false, shown: null })
    expect(result.surfaced).toEqual([])
    expect(result.hidden).toEqual([])
    expect(result.hiddenNodes).toEqual([])
    expect(result.hiddenTasks).toEqual([])
  })

  it('excludes surfaced rows and their adopted origins from hiddenNodes/hiddenTasks to avoid duplicate collapsedFolderStatus counts', () => {
    const runNode = makeNode({ id: 'run', status: 'running' })
    const waitNode = makeNode({ id: 'wait', status: 'awaiting_permission', permissionCount: 1 })
    const bgNode = makeNode({
      id: 'bg',
      status: 'ready',
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
    })
    const unreadNode = makeNode({ id: 'unread', status: 'ready', attention: 'unread' })
    const openIdleNode = makeNode({ id: 'open-idle', status: 'ready' })
    const failedNode = makeNode({ id: 'failed', status: 'failed', attention: 'error' })
    const interruptedNode = makeNode({
      id: 'interrupted',
      status: 'ready',
      interrupted: { at: 1500, reason: 'restart' },
    })
    const idleNode = makeNode({ id: 'idle', status: 'ready' })

    const activeTaskOrigin = makeNode({ id: 'origin-active', status: 'failed', attention: 'error' })
    const activeTask = makeTask({ id: 'task-active', status: 'running', running: true })
    const hiddenTaskOrigin = makeNode({ id: 'origin-hidden', status: 'failed', attention: 'error' })
    const hiddenTask = makeTask({ id: 'task-hidden', status: 'running', error: true })

    const rows: CollapsedSidebarRow[] = [
      sessionRow(runNode),
      sessionRow(waitNode),
      sessionRow(bgNode),
      sessionRow(unreadNode),
      sessionRow(openIdleNode),
      sessionRow(failedNode),
      sessionRow(interruptedNode),
      sessionRow(idleNode),
      taskRow(activeTask, activeTaskOrigin),
      taskRow(hiddenTask, hiddenTaskOrigin),
    ]

    const result = partitionCollapsedRows(rows, {
      open: false,
      away: false,
      shown: 'open-idle',
    })

    expect(result.surfaced.map((r) => r.id)).toEqual([
      'run',
      'wait',
      'bg',
      'unread',
      'open-idle',
      'task-active',
    ])
    expect(result.hidden.map((r) => r.id)).toEqual(['failed', 'interrupted', 'idle', 'task-hidden'])
    expect(result.hiddenNodes.map((n) => n.summary.id)).toEqual([
      'failed',
      'interrupted',
      'idle',
      'origin-hidden',
    ])
    expect(result.hiddenTasks.map((t) => t.id)).toEqual(['task-hidden'])
  })

  it('surfaces nothing when the host is away while keeping all rows in hidden sets', () => {
    const rows = [
      sessionRow(makeNode({ id: 'run', status: 'running' })),
      sessionRow(makeNode({ id: 'open', status: 'ready' })),
    ]
    const result = partitionCollapsedRows(rows, { open: false, away: true, shown: 'open' })
    expect(result.surfaced).toEqual([])
    expect(result.hidden.map((r) => r.id)).toEqual(['run', 'open'])
    expect(result.hiddenNodes.map((n) => n.summary.id)).toEqual(['run', 'open'])
  })

  it('retracts an unread row once it is read and navigated away from', () => {
    const rowsUnread = [sessionRow(makeNode({ id: 's1', status: 'ready', attention: 'unread' }))]
    expect(
      partitionCollapsedRows(rowsUnread, { open: false, away: false, shown: 'other' }).surfaced.map(
        (r) => r.id,
      ),
    ).toEqual(['s1'])

    // User opens s1 and host marks it read: still visible while open.
    const rowsRead = [sessionRow(makeNode({ id: 's1', status: 'ready', attention: 'none' }))]
    expect(
      partitionCollapsedRows(rowsRead, { open: false, away: false, shown: 's1' }).surfaced.map(
        (r) => r.id,
      ),
    ).toEqual(['s1'])

    // User navigates away to another session: s1 retracts automatically.
    expect(
      partitionCollapsedRows(rowsRead, { open: false, away: false, shown: 'other' }).surfaced,
    ).toEqual([])
  })
})

describe('isCollapsedFolderSessionVisible', () => {
  it('matches collapsed folder visibility for fast Tab-stop checks', () => {
    const idle = makeSession({ id: 'idle', status: 'ready' })
    const running = makeSession({ id: 'run', status: 'running' })
    const unread = makeSession({ id: 'unread', status: 'ready', attention: 'unread' })

    expect(
      isCollapsedFolderSessionVisible({
        collapsed: false,
        away: true,
        isShown: false,
        summary: idle,
      }),
    ).toBe(true)
    expect(
      isCollapsedFolderSessionVisible({
        collapsed: true,
        away: false,
        isShown: true,
        summary: idle,
      }),
    ).toBe(true)
    expect(
      isCollapsedFolderSessionVisible({
        collapsed: true,
        away: false,
        isShown: false,
        summary: running,
      }),
    ).toBe(true)
    expect(
      isCollapsedFolderSessionVisible({
        collapsed: true,
        away: false,
        isShown: false,
        summary: unread,
      }),
    ).toBe(true)
    expect(
      isCollapsedFolderSessionVisible({
        collapsed: true,
        away: false,
        isShown: false,
        summary: idle,
      }),
    ).toBe(false)
    expect(
      isCollapsedFolderSessionVisible({
        collapsed: true,
        away: true,
        isShown: true,
        summary: running,
      }),
    ).toBe(false)
  })
})

describe('collectVisibleSidebarOrder (visibleOrder)', () => {
  function runOrder(params: {
    view: VisibleOrderView
    needsYou?: readonly CollapsedSidebarRow[]
    pinnedFolders?: readonly VisibleOrderPinnedFolder<Project>[]
    pinnedRows?: readonly CollapsedSidebarRow[]
    hostEntries?: Readonly<Record<string, readonly VisibleOrderHostEntry<Project>[]>>
    byProject?: Readonly<Record<string, readonly CollapsedSidebarRow[]>>
    noProject?: Readonly<Record<string, readonly CollapsedSidebarRow[]>>
    expandedTasks?: ReadonlySet<string>
  }): string[] {
    return collectVisibleSidebarOrder<Project, CollapsedSessionNode, CollapsedSidebarRow>(
      params.view,
      {
        needsYouRows: () => params.needsYou ?? [],
        pinnedFolders: () => params.pinnedFolders ?? [],
        pinnedRows: () => params.pinnedRows ?? [],
        hostEntries: (hostId) => params.hostEntries?.[hostId ?? ''] ?? [],
        projectRows: (project) => params.byProject?.[project.path] ?? [],
        noProjectRows: (hostId) => params.noProject?.[hostId ?? ''] ?? [],
        isTaskExpanded: (row) =>
          params.expandedTasks?.has(row.id) ?? params.view.expandedParents[row.id] ?? false,
      },
    )
  }

  it('keeps running, waiting, background, open, split-open, and unread rows in collapsed projects while hiding idle, failed, and interrupted rows', () => {
    const projectA = makeProject({ path: '/work/a', name: 'A' })
    const projectB = makeProject({ path: '/work/b', name: 'B' })

    const rowsA: CollapsedSidebarRow[] = [
      sessionRow(makeNode({ id: 'run', status: 'running', phase: 'writing' })),
      sessionRow(makeNode({ id: 'wait', status: 'awaiting_permission', permissionCount: 1 })),
      sessionRow(makeNode({ id: 'start', status: 'starting' })),
      sessionRow(makeNode({ id: 'bg-wait', status: 'running', phase: 'waiting_background' })),
      sessionRow(
        makeNode({
          id: 'bg-cmd',
          status: 'ready',
          stillRunning: { commands: 1, subagents: 0, reportsBack: true },
        }),
      ),
      sessionRow(makeNode({ id: 'unread', status: 'ready', attention: 'unread' })),
      sessionRow(makeNode({ id: 'open-primary', status: 'ready' })),
      sessionRow(makeNode({ id: 'open-split', status: 'ready' })),
      sessionRow(makeNode({ id: 'failed', status: 'failed', attention: 'error' })),
      sessionRow(
        makeNode({
          id: 'interrupted',
          status: 'ready',
          interrupted: { at: 1500, reason: 'restart' },
        }),
      ),
      sessionRow(makeNode({ id: 'idle', status: 'ready' })),
    ]
    const rowsB: CollapsedSidebarRow[] = [sessionRow(makeNode({ id: 'b-idle', status: 'ready' }))]

    const order = runOrder({
      view: {
        main: { kind: 'session', sessionId: 'open-primary' },
        collapsedProjects: { '/work/a': true },
        expandedParents: {},
        openSessionIds: ['open-split'],
      },
      hostEntries: {
        '': [
          { kind: 'project', key: '/work/a', project: projectA },
          { kind: 'project', key: '/work/b', project: projectB },
        ],
      },
      byProject: { '/work/a': rowsA, '/work/b': rowsB },
    })

    expect(order).toEqual([
      'run',
      'wait',
      'start',
      'bg-wait',
      'bg-cmd',
      'unread',
      'open-primary',
      'open-split',
      'b-idle',
    ])
  })

  it('retracts a read session once navigated away and when removed from split panes', () => {
    const project = makeProject({ path: '/work/a' })
    const rows = [
      sessionRow(makeNode({ id: 's1', status: 'ready', attention: 'none' })),
      sessionRow(makeNode({ id: 's2', status: 'ready', attention: 'none' })),
    ]
    const hostEntries = { '': [{ kind: 'project' as const, key: '/work/a', project }] }

    expect(
      runOrder({
        view: {
          main: { kind: 'session', sessionId: 's1' },
          collapsedProjects: { '/work/a': true },
          expandedParents: {},
          openSessionIds: ['s2'],
        },
        hostEntries,
        byProject: { '/work/a': rows },
      }),
    ).toEqual(['s1', 's2'])

    expect(
      runOrder({
        view: {
          main: { kind: 'launch' },
          collapsedProjects: { '/work/a': true },
          expandedParents: {},
          openSessionIds: [],
        },
        hostEntries,
        byProject: { '/work/a': rows },
      }),
    ).toEqual([])
  })

  it('surfaces active rows in collapsed No project and pinned projects, but hides everything under collapsed Pinned, Host, Projects, named group, or away hosts', () => {
    const localProj = makeProject({ path: '/work/local' })
    const groupedProj = makeProject({ path: '/work/grouped', groupId: 'g1' })
    const pinnedProj = makeProject({ path: '/work/pinned', pinnedAt: 100 })
    const remoteProj = makeProject({ path: onRemoteHost('/srv/app') })
    const groupKey = projectGroupCollapseKey(null, 'g1')

    const baseSources = {
      pinnedFolders: [{ project: pinnedProj, hostId: null }],
      pinnedRows: [sessionRow(makeNode({ id: 'pin-s', pinnedAt: 200 }))],
      hostEntries: {
        '': [
          { kind: 'no-project' as const, key: noProjectGroupKey(null) },
          { kind: 'project' as const, key: localProj.path, project: localProj },
          { kind: 'group' as const, key: groupKey, projects: [groupedProj] },
        ],
        [REMOTE_HOST_ID]: [
          { kind: 'no-project' as const, key: noProjectGroupKey(REMOTE_HOST_ID) },
          { kind: 'project' as const, key: remoteProj.path, project: remoteProj },
        ],
      },
      noProject: {
        '': [
          sessionRow(makeNode({ id: 'scratch-run', scratch: true, status: 'running' })),
          sessionRow(makeNode({ id: 'scratch-idle', scratch: true, status: 'ready' })),
        ],
        [REMOTE_HOST_ID]: [
          sessionRow(
            makeNode({
              id: 'r-scratch-run',
              projectPath: onRemoteHost('/tmp/s'),
              scratch: true,
              status: 'running',
            }),
          ),
        ],
      },
      byProject: {
        [pinnedProj.path]: [
          sessionRow(makeNode({ id: 'pinned-proj-run', status: 'running' })),
          sessionRow(makeNode({ id: 'pinned-proj-idle', status: 'ready' })),
        ],
        [localProj.path]: [sessionRow(makeNode({ id: 'local-run', status: 'running' }))],
        [groupedProj.path]: [sessionRow(makeNode({ id: 'grouped-run', status: 'running' }))],
        [remoteProj.path]: [
          sessionRow(
            makeNode({
              id: 'remote-run',
              projectPath: remoteProj.path,
              status: 'running',
            }),
          ),
        ],
      },
    }

    // All leaf ProjectGroups collapsed, remote host away: local collapsed projects & pinned project surface; remote away hides.
    expect(
      runOrder({
        ...baseSources,
        view: {
          main: { kind: 'launch' },
          hosts: [null, REMOTE_HOST_ID],
          away: [REMOTE_HOST_ID],
          collapsedProjects: {
            [pinnedProj.path]: true,
            [noProjectGroupKey(null)]: true,
            [localProj.path]: true,
            [groupedProj.path]: true,
            [noProjectGroupKey(REMOTE_HOST_ID)]: true,
            [remoteProj.path]: true,
          },
          expandedParents: {},
        },
      }),
    ).toEqual(['pinned-proj-run', 'pin-s', 'scratch-run', 'local-run', 'grouped-run'])

    // Collapsing Pinned, named project group, host heading, or Projects subgroup hides their contents.
    expect(
      runOrder({
        ...baseSources,
        view: {
          main: { kind: 'launch' },
          hosts: [null, REMOTE_HOST_ID],
          away: [],
          collapsedProjects: {
            [SIDEBAR_PINNED_GROUP]: true,
            [groupKey]: true,
            [hostGroupKey(REMOTE_HOST_ID)]: true,
            [localProj.path]: true,
            [noProjectGroupKey(null)]: true,
          },
          expandedParents: {},
        },
      }),
    ).toEqual(['scratch-run', 'local-run'])

    expect(
      runOrder({
        ...baseSources,
        view: {
          main: { kind: 'launch' },
          hosts: [null, REMOTE_HOST_ID],
          away: [],
          collapsedProjects: {
            [SIDEBAR_PINNED_GROUP]: true,
            [projectsSubgroupKey(null)]: true,
            [remoteProj.path]: true,
            [noProjectGroupKey(REMOTE_HOST_ID)]: true,
          },
          expandedParents: {},
        },
      }),
    ).toEqual(['r-scratch-run', 'remote-run'])
  })

  it('flattens expanded sub-sessions and workflow tasks under collapsed projects and deduplicates Needs you', () => {
    const project = makeProject({ path: '/work/a' })
    const parentNode = makeNode(
      { id: 'parent', status: 'ready' },
      {
        children: [
          makeNode({
            id: 'child-wait',
            parentId: 'parent',
            status: 'awaiting_permission',
            permissionCount: 1,
          }),
        ],
      },
    )
    const originNode = makeNode({ id: 'origin-s', status: 'ready' })
    const task = makeTask({
      id: 'task-1',
      status: 'running',
      running: true,
      steps: [makeStep({ id: 'build', sessionId: 'step-build', rounds: 1, startedAt: 1000 })],
    })

    const order = runOrder({
      view: {
        main: { kind: 'session', sessionId: 'step-build' },
        hosts: [null],
        collapsedProjects: { '/work/a': true },
        expandedParents: { parent: true, 'task-1': true },
      },
      needsYou: [sessionRow(parentNode)],
      hostEntries: { '': [{ kind: 'project', key: '/work/a', project }] },
      byProject: { '/work/a': [sessionRow(parentNode), taskRow(task, originNode)] },
    })

    // `parent` appears once (first from Needs you, deduped when surfaced in project); child and expanded task rows follow.
    expect(order).toEqual(['parent', 'child-wait', 'task-1', 'origin-s', 'step-build'])
  })
})
