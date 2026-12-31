import { describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from './agent-host'
import { projectGroupCollapseKey } from './project-groups'
import {
  classifyCollapsedFolderSession,
  classifyCollapsedFolderTask,
  collectCollapsedFolderStatus,
  collectSidebarCollapsibleScope,
  collectVisibleSidebarOrder,
  hasAnyCollapsedSidebarGroup,
  hasAnyOpenSidebarGroup,
  isStoppedWorkflowStepsExpanded,
  resolveParentRowExpansion,
  setSidebarGroupsCollapsed,
  toggleSidebarGroupCollapse,
  type CollapsedSessionNode,
  type CollapsedSidebarRow,
  type VisibleOrderHostEntry,
  type VisibleOrderPinnedFolder,
  type VisibleOrderView,
} from './sidebar-collapsed'
import { hostGroupKey, noProjectGroupKey, SIDEBAR_PINNED_GROUP } from './sidebar-reveal'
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
  const own = nodeOverrides.own ?? {
    permissionCount: ownPermissions,
    running: ownRunning,
  }
  return {
    summary,
    children,
    subagents,
    ...(nodeOverrides.sides ? { sides: nodeOverrides.sides } : {}),
    own,
    permissionCount:
      nodeOverrides.permissionCount ??
      own.permissionCount + children.reduce((total, child) => total + child.permissionCount, 0),
    running: nodeOverrides.running ?? (own.running || children.some((child) => child.running)),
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

describe('collectCollapsedFolderStatus', () => {
  it('returns null when empty, all items are idle or archived, or the host is away', () => {
    expect(collectCollapsedFolderStatus([])).toBeNull()
    expect(
      collectCollapsedFolderStatus([
        makeNode({ id: 'idle', status: 'ready' }),
        makeNode({ id: 'arch-run', status: 'running', archivedAt: 1234 }),
      ]),
    ).toBeNull()
    expect(
      collectCollapsedFolderStatus([makeNode({ id: 'run', status: 'running' })], { away: true }),
    ).toBeNull()
  })

  it('prioritizes running, starting, and background sessions ahead of historical failed, interrupted, and unread items', () => {
    const failedNode = makeNode({ id: 'failed', status: 'failed', attention: 'error' })
    const interruptedNode = makeNode({
      id: 'interrupted',
      status: 'ready',
      interrupted: { at: 1500, reason: 'restart' },
    })
    const unreadNode = makeNode({ id: 'unread', status: 'ready', attention: 'unread' })

    // Active running beats failed/interrupted/unread.
    const withRunning = collectCollapsedFolderStatus([
      failedNode,
      interruptedNode,
      unreadNode,
      makeNode({ id: 'run', status: 'running', phase: 'writing' }),
    ])
    expect(withRunning).toMatchObject({
      kind: 'running',
      hasWaiting: false,
      hasRunning: true,
      counts: {
        waiting: 0,
        running: 1,
        starting: 0,
        background: 0,
        failed: 1,
        interrupted: 1,
        unread: 1,
      },
    })

    // Starting beats failed/interrupted/unread when no session is actively running yet.
    const withStarting = collectCollapsedFolderStatus([
      failedNode,
      interruptedNode,
      makeNode({ id: 'start', status: 'starting' }),
    ])
    expect(withStarting).toMatchObject({
      kind: 'starting',
      hasWaiting: false,
      hasRunning: true,
      counts: { starting: 1, failed: 1, interrupted: 1 },
    })

    // Background running beats failed/interrupted/unread when no turn is actively streaming.
    const withBackground = collectCollapsedFolderStatus([
      failedNode,
      unreadNode,
      makeNode({
        id: 'bg',
        status: 'ready',
        stillRunning: { commands: 1, subagents: 2, reportsBack: true },
      }),
    ])
    expect(withBackground).toMatchObject({
      kind: 'background',
      hasWaiting: false,
      hasRunning: true,
      background: { commands: 1, subagents: 2 },
      counts: { background: 1, failed: 1, unread: 1 },
    })

    // Without any running/starting/background work, falls back to failed -> interrupted -> unread.
    expect(collectCollapsedFolderStatus([failedNode, interruptedNode, unreadNode])?.kind).toBe(
      'failed',
    )
    expect(collectCollapsedFolderStatus([interruptedNode, unreadNode])?.kind).toBe('interrupted')
    expect(collectCollapsedFolderStatus([unreadNode])?.kind).toBe('unread')

    // Explicit `stillRunning: null` on a `waiting_background` unread session (e.g. passive daemon
    // preview server or idle Swarm workers) surfaces unread instead of background dots (#5478/#5796).
    const passiveWaitUnread = makeNode({
      id: 'passive-wait',
      status: 'running',
      phase: 'waiting_background',
      attention: 'unread',
      stillRunning: null,
    })
    expect(classifyCollapsedFolderSession(passiveWaitUnread)).toBe('unread')
    expect(collectCollapsedFolderStatus([passiveWaitUnread])).toMatchObject({
      kind: 'unread',
      hasWaiting: false,
      hasRunning: false,
      background: null,
      counts: { background: 0, unread: 1 },
    })
  })

  it('surfaces waiting approval alongside running work when both exist across sessions, sub-agents, or tasks', () => {
    const waitingNode = makeNode({
      id: 'wait',
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    const runningNode = makeNode({ id: 'run', status: 'running', phase: 'thinking' })

    expect(collectCollapsedFolderStatus([waitingNode])).toMatchObject({
      kind: 'waiting',
      hasWaiting: true,
      hasRunning: false,
      counts: { waiting: 1, running: 0 },
    })

    expect(collectCollapsedFolderStatus([waitingNode, runningNode])).toMatchObject({
      kind: 'waiting',
      hasWaiting: true,
      hasRunning: true,
      counts: { waiting: 1, running: 1 },
    })

    // A session awaiting permission on one sub-agent while a sibling sub-agent is actively running
    // also marks concurrent running so both cues appear together.
    const mixedSubagents = makeNode(
      { id: 'parent', status: 'ready' },
      {
        subagents: [
          makeSession({
            id: 'a-wait',
            origin: 'subagent',
            parentId: 'parent',
            status: 'awaiting_permission',
            permissionCount: 1,
          }),
          makeSession({
            id: 'a-run',
            origin: 'subagent',
            parentId: 'parent',
            status: 'running',
            phase: 'writing',
          }),
        ],
      },
    )
    expect(collectCollapsedFolderStatus([mixedSubagents])).toMatchObject({
      kind: 'waiting',
      hasWaiting: true,
      hasRunning: true,
      hasConcurrentRunning: true,
    })
  })

  it('counts running sub-sessions, running sub-agents, bot_work internal waits, and workflow tasks accurately', () => {
    const parentWithChildAndSubagent = makeNode(
      { id: 'p1', status: 'ready' },
      {
        subagents: [
          makeSession({
            id: 'sub-a',
            origin: 'subagent',
            parentId: 'p1',
            status: 'running',
            phase: 'thinking',
          }),
        ],
        children: [
          makeNode({
            id: 'child-bg',
            parentId: 'p1',
            status: 'running',
            phase: 'waiting_background',
          }),
        ],
      },
    )
    const botWorkWaiting = makeNode({
      id: 'bot-w',
      origin: 'bot_work',
      status: 'awaiting_permission',
      permissionCount: 1,
      attention: 'unread',
    })
    const runningTask = makeTask({ id: 't1', status: 'running', running: true })

    expect(classifyCollapsedFolderSession(botWorkWaiting)).toBe('running')
    expect(classifyCollapsedFolderTask(runningTask)).toBe('running')

    const status = collectCollapsedFolderStatus([parentWithChildAndSubagent, botWorkWaiting], {
      tasks: [runningTask],
    })
    expect(status).toMatchObject({
      kind: 'running',
      hasWaiting: false,
      hasRunning: true,
      counts: {
        waiting: 0,
        running: 3,
        background: 1,
        unread: 0,
      },
    })
  })

  it('deduplicates duplicate session nodes by summary id when combining pinned and project trees', () => {
    const runningPinned = makeNode({
      id: 'global-pin-running',
      status: 'running',
      phase: 'writing',
      pinnedAt: 100,
    })
    const unreadOther = makeNode({
      id: 'other-unread',
      status: 'ready',
      attention: 'unread',
    })

    const status = collectCollapsedFolderStatus([runningPinned, runningPinned, unreadOther])
    expect(status).toMatchObject({
      kind: 'running',
      hasWaiting: false,
      hasRunning: true,
      counts: {
        running: 1,
        unread: 1,
      },
    })
  })

  it('classifies scheduled-only sessions without marking the collapsed folder as running', () => {
    const nextAt = 1_760_000_000_000
    const scheduledNode = makeNode({
      id: 'scheduled-only',
      status: 'ready',
      stillRunning: {
        commands: 0,
        subagents: 0,
        scheduled: 1,
        nextScheduledAt: nextAt,
        reportsBack: true,
      },
    })
    const status = collectCollapsedFolderStatus([scheduledNode])
    expect(status).toMatchObject({
      kind: 'scheduled',
      hasWaiting: false,
      hasRunning: false,
      counts: {
        running: 0,
        background: 0,
        scheduled: 1,
      },
      background: {
        commands: 0,
        subagents: 0,
        scheduled: 1,
        nextScheduledAt: nextAt,
      },
    })
  })
})

describe('collectVisibleSidebarOrder (visibleOrder)', () => {
  function runOrder(params: {
    view: VisibleOrderView
    pinnedFolders?: readonly VisibleOrderPinnedFolder<Project>[]
    pinnedRows?: readonly CollapsedSidebarRow[]
    pinnedRowsByHost?: Readonly<Record<string, readonly CollapsedSidebarRow[]>>
    hostEntries?: Readonly<Record<string, readonly VisibleOrderHostEntry<Project>[]>>
    byProject?: Readonly<Record<string, readonly CollapsedSidebarRow[]>>
    noProject?: Readonly<Record<string, readonly CollapsedSidebarRow[]>>
    expandedTasks?: ReadonlySet<string>
  }): string[] {
    return collectVisibleSidebarOrder<Project, CollapsedSessionNode, CollapsedSidebarRow>(
      params.view,
      {
        pinnedFolders: () => params.pinnedFolders ?? [],
        pinnedRows: (hostId) =>
          hostId === undefined
            ? [...(params.pinnedRows ?? []), ...Object.values(params.pinnedRowsByHost ?? {}).flat()]
            : (params.pinnedRowsByHost?.[hostId ?? ''] ?? []),
        hostEntries: (hostId) => params.hostEntries?.[hostId ?? ''] ?? [],
        projectRows: (project) => params.byProject?.[project.path] ?? [],
        noProjectRows: (hostId) => params.noProject?.[hostId ?? ''] ?? [],
        isTaskExpanded: (row) =>
          params.expandedTasks?.has(row.id) ?? params.view.expandedParents[row.id] ?? false,
      },
    )
  }

  it('folds all rows completely when a project or No-project folder is collapsed, even for running, waiting, open, or unread sessions', () => {
    const projectA = makeProject({ path: '/work/a', name: 'A' })
    const projectB = makeProject({ path: '/work/b', name: 'B' })

    const rowsA: CollapsedSidebarRow[] = [
      sessionRow(makeNode({ id: 'run', status: 'running', phase: 'writing' })),
      sessionRow(makeNode({ id: 'wait', status: 'awaiting_permission', permissionCount: 1 })),
      sessionRow(makeNode({ id: 'start', status: 'starting' })),
      sessionRow(makeNode({ id: 'bg-wait', status: 'running', phase: 'waiting_background' })),
      sessionRow(makeNode({ id: 'unread', status: 'ready', attention: 'unread' })),
      sessionRow(makeNode({ id: 'open-primary', status: 'ready' })),
      sessionRow(makeNode({ id: 'idle', status: 'ready' })),
    ]
    const rowsB: CollapsedSidebarRow[] = [sessionRow(makeNode({ id: 'b-idle', status: 'ready' }))]

    const order = runOrder({
      view: {
        main: { kind: 'session', sessionId: 'open-primary' },
        collapsedProjects: { '/work/a': true, [noProjectGroupKey(null)]: true },
        expandedParents: {},
      },
      hostEntries: {
        '': [
          { kind: 'no-project', key: noProjectGroupKey(null) },
          { kind: 'project', key: '/work/a', project: projectA },
          { kind: 'project', key: '/work/b', project: projectB },
        ],
      },
      noProject: {
        '': [sessionRow(makeNode({ id: 'scratch-run', scratch: true, status: 'running' }))],
      },
      byProject: { '/work/a': rowsA, '/work/b': rowsB },
    })

    expect(order).toEqual(['b-idle'])
  })

  it('hides contents under collapsed Pinned, named project group, host heading, and pinned folders', () => {
    const localProj = makeProject({ path: '/work/local' })
    const groupedProj = makeProject({ path: '/work/grouped', groupId: 'g1' })
    const pinnedProj = makeProject({ path: '/work/pinned', pinnedAt: 100 })
    const remoteProj = makeProject({ path: onRemoteHost('/srv/app') })
    const groupKey = projectGroupCollapseKey(null, 'g1')

    const baseSources = {
      pinnedFolders: [{ project: pinnedProj, hostId: null }],
      pinnedRowsByHost: { '': [sessionRow(makeNode({ id: 'pin-s', pinnedAt: 200 }))] },
      hostEntries: {
        '': [
          { kind: 'no-project' as const, key: noProjectGroupKey(null) },
          { kind: 'project' as const, key: localProj.path, project: localProj },
          { kind: 'group' as const, key: groupKey, projects: [groupedProj] },
        ],
        [REMOTE_HOST_ID]: [{ kind: 'project' as const, key: remoteProj.path, project: remoteProj }],
      },
      noProject: {
        '': [sessionRow(makeNode({ id: 'scratch-run', scratch: true, status: 'running' }))],
      },
      byProject: {
        [pinnedProj.path]: [sessionRow(makeNode({ id: 'pinned-proj-run', status: 'running' }))],
        [localProj.path]: [sessionRow(makeNode({ id: 'local-run', status: 'running' }))],
        [groupedProj.path]: [sessionRow(makeNode({ id: 'grouped-run', status: 'running' }))],
        [remoteProj.path]: [
          sessionRow(
            makeNode({ id: 'remote-run', projectPath: remoteProj.path, status: 'running' }),
          ),
        ],
      },
    }

    expect(
      runOrder({
        ...baseSources,
        view: {
          main: { kind: 'launch' },
          hosts: [null, REMOTE_HOST_ID],
          collapsedProjects: {
            [pinnedProj.path]: true,
            [groupKey]: true,
            [hostGroupKey(REMOTE_HOST_ID)]: true,
          },
          expandedParents: {},
        },
      }),
    ).toEqual(['pin-s', 'scratch-run', 'local-run'])

    expect(
      runOrder({
        ...baseSources,
        view: {
          main: { kind: 'launch' },
          collapsedProjects: { [SIDEBAR_PINNED_GROUP]: true },
          expandedParents: {},
        },
      }),
    ).toEqual(['scratch-run', 'local-run', 'grouped-run'])
  })

  it('lists each host pins under its own heading in multi-host view', () => {
    const pinnedLocal = makeProject({ path: '/work/pinned', pinnedAt: 100 })
    const localProj = makeProject({ path: '/work/local' })
    const remoteProj = makeProject({ path: onRemoteHost('/srv/app') })
    const sources = {
      pinnedFolders: [{ project: pinnedLocal, hostId: null }],
      pinnedRowsByHost: {
        '': [sessionRow(makeNode({ id: 'pin-local', pinnedAt: 200 }))],
        [REMOTE_HOST_ID]: [
          sessionRow(makeNode({ id: 'pin-remote', projectPath: remoteProj.path, pinnedAt: 300 })),
        ],
      },
      hostEntries: {
        '': [{ kind: 'project' as const, key: localProj.path, project: localProj }],
        [REMOTE_HOST_ID]: [{ kind: 'project' as const, key: remoteProj.path, project: remoteProj }],
      },
      byProject: {
        [pinnedLocal.path]: [sessionRow(makeNode({ id: 'pinned-proj-run', status: 'running' }))],
        [localProj.path]: [sessionRow(makeNode({ id: 'local-run', status: 'running' }))],
        [remoteProj.path]: [
          sessionRow(makeNode({ id: 'remote-run', projectPath: remoteProj.path })),
        ],
      },
    }

    // A Pinned group folded before the hosts showed together no longer hides anything there.
    expect(
      runOrder({
        ...sources,
        view: {
          main: { kind: 'launch' },
          hosts: [null, REMOTE_HOST_ID],
          collapsedProjects: { [SIDEBAR_PINNED_GROUP]: true },
          expandedParents: {},
        },
      }),
    ).toEqual(['pinned-proj-run', 'pin-local', 'local-run', 'pin-remote', 'remote-run'])

    expect(
      runOrder({
        ...sources,
        view: {
          main: { kind: 'launch' },
          hosts: [null, REMOTE_HOST_ID],
          collapsedProjects: { [hostGroupKey(null)]: true },
          expandedParents: {},
        },
      }),
    ).toEqual(['pin-remote', 'remote-run'])

    expect(
      runOrder({
        ...sources,
        view: { main: { kind: 'launch' }, collapsedProjects: {}, expandedParents: {} },
      }),
    ).toEqual(['pinned-proj-run', 'pin-local', 'pin-remote', 'local-run'])

    // The Flat arrangement has no host headings: every host's pins sit together above the
    // projects, and a fold a host heading kept from By computer hides nothing.
    expect(
      runOrder({
        ...sources,
        view: {
          main: { kind: 'launch' },
          hosts: [null, REMOTE_HOST_ID],
          flat: true,
          collapsedProjects: { [hostGroupKey(REMOTE_HOST_ID)]: true },
          expandedParents: {},
        },
      }),
    ).toEqual(['pinned-proj-run', 'pin-local', 'pin-remote', 'local-run', 'remote-run'])
  })

  it('flattens expanded sub-sessions and workflow tasks in open projects', () => {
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
        collapsedProjects: {},
        expandedParents: { parent: true, 'task-1': true },
      },
      hostEntries: { '': [{ kind: 'project', key: '/work/a', project }] },
      byProject: { '/work/a': [sessionRow(parentNode), taskRow(task, originNode)] },
    })

    expect(order).toEqual(['parent', 'child-wait', 'task-1', 'origin-s', 'step-build'])
  })

  it('keeps nested stopped workflow steps collapsed by default even when viewing a step, and shows them when explicitly expanded', () => {
    const project = makeProject({ path: '/work/a' })
    const originNode = makeNode({ id: 'origin-s', status: 'ready' })
    const stoppedTask = makeTask({
      id: 'task-stopped',
      status: 'cancelled',
      running: false,
      from: { sessionId: 'origin-s' },
      steps: [
        makeStep({
          id: 'build',
          state: 'not_reached',
          sessionId: 'step-build',
          rounds: 1,
          startedAt: 1000,
        }),
      ],
    })
    const row: CollapsedSidebarRow = {
      kind: 'session',
      id: 'origin-s',
      node: originNode,
      stoppedTasks: [stoppedTask],
    }

    expect(isStoppedWorkflowStepsExpanded({}, 'task-stopped')).toBe(false)
    expect(isStoppedWorkflowStepsExpanded({ 'task-stopped': false }, 'task-stopped')).toBe(false)
    expect(isStoppedWorkflowStepsExpanded({ 'task-stopped': true }, 'task-stopped')).toBe(true)

    expect(
      runOrder({
        view: {
          main: { kind: 'session', sessionId: 'step-build' },
          hosts: [null],
          collapsedProjects: {},
          expandedParents: {},
        },
        hostEntries: { '': [{ kind: 'project', key: '/work/a', project }] },
        byProject: { '/work/a': [row] },
      }),
    ).toEqual(['origin-s', 'task-stopped'])

    expect(
      runOrder({
        view: {
          main: { kind: 'session', sessionId: 'step-build' },
          hosts: [null],
          collapsedProjects: {},
          expandedParents: { 'task-stopped': true },
        },
        hostEntries: { '': [{ kind: 'project', key: '/work/a', project }] },
        byProject: { '/work/a': [row] },
      }),
    ).toEqual(['origin-s', 'task-stopped', 'step-build'])
  })
})

describe('resolveParentRowExpansion', () => {
  it('latches expansion the first time a Swarm becomes active so idle/working flickers stay open', () => {
    // Initially idle Swarm with no user override stays collapsed without latching.
    expect(
      resolveParentRowExpansion({
        hasChildren: true,
        userExpanded: undefined,
        childActive: false,
        swarmActive: false,
      }),
    ).toEqual({ expanded: false, shouldLatch: false })

    // First active Swarm worker expands and requests latching expandedParents[id] = true.
    expect(
      resolveParentRowExpansion({
        hasChildren: true,
        userExpanded: undefined,
        childActive: false,
        swarmActive: true,
      }),
    ).toEqual({ expanded: true, shouldLatch: true })

    // Once latched as true, workers briefly going idle never collapse the member list.
    expect(
      resolveParentRowExpansion({
        hasChildren: true,
        userExpanded: true,
        childActive: false,
        swarmActive: false,
      }),
    ).toEqual({ expanded: true, shouldLatch: false })
  })

  it('still latches on active sub-sessions and respects explicit user collapse', () => {
    expect(
      resolveParentRowExpansion({
        hasChildren: true,
        userExpanded: undefined,
        childActive: true,
        swarmActive: false,
      }),
    ).toEqual({ expanded: true, shouldLatch: true })

    // Explicit user collapse stays collapsed even while Swarm or sub-session is active.
    expect(
      resolveParentRowExpansion({
        hasChildren: true,
        userExpanded: false,
        childActive: true,
        swarmActive: true,
      }),
    ).toEqual({ expanded: false, shouldLatch: false })
  })

  it('never expands or latches when there are no visible children or Swarm rows', () => {
    expect(
      resolveParentRowExpansion({
        hasChildren: false,
        userExpanded: true,
        childActive: false,
        swarmActive: false,
      }),
    ).toEqual({ expanded: false, shouldLatch: false })

    expect(
      resolveParentRowExpansion({
        hasChildren: false,
        userExpanded: undefined,
        childActive: false,
        swarmActive: true,
      }),
    ).toEqual({ expanded: false, shouldLatch: false })
  })
})

describe('toggleSidebarGroupCollapse', () => {
  it('clears allRowsShown[key] when folding a project so reopening returns to 5 rows', () => {
    const patch = toggleSidebarGroupCollapse(
      {
        collapsedProjects: { '/work/other': true },
        allRowsShown: { '/work/alpha': true, '/work/beta': true },
      },
      '/work/alpha',
    )

    expect(patch).toEqual({
      collapsedProjects: { '/work/other': true, '/work/alpha': true },
      allRowsShown: { '/work/beta': true },
    })
  })

  it('omits allRowsShown when folding a group without expanded rows or when reopening', () => {
    const foldWithoutExpanded = toggleSidebarGroupCollapse(
      {
        collapsedProjects: {},
        allRowsShown: { '/work/beta': true },
      },
      '/work/alpha',
    )
    expect(foldWithoutExpanded).toEqual({
      collapsedProjects: { '/work/alpha': true },
    })
    expect('allRowsShown' in foldWithoutExpanded).toBe(false)

    const reopen = toggleSidebarGroupCollapse(
      {
        collapsedProjects: { '/work/alpha': true },
        allRowsShown: { '/work/beta': true },
      },
      '/work/alpha',
    )
    expect(reopen).toEqual({ collapsedProjects: {} })
    expect('allRowsShown' in reopen).toBe(false)
  })
})

describe('sidebar collapse/expand all groups helpers', () => {
  it('collects projects, custom groups, Pinned, and No project while separating nested folders', () => {
    const groupKey = projectGroupCollapseKey(null, 'core')
    const noProj = noProjectGroupKey(null)
    const scope = collectSidebarCollapsibleScope({
      projectKeys: ['/work/pinned', '/work/grouped', '/work/ungrouped'],
      customGroupKeys: [groupKey],
      nestedProjectKeys: new Set(['/work/pinned', '/work/grouped']),
      pinnedGroupKey: SIDEBAR_PINNED_GROUP,
      noProjectGroupKey: noProj,
      noProjectNestedInPinned: false,
    })

    expect(scope.allKeys).toEqual([
      SIDEBAR_PINNED_GROUP,
      groupKey,
      noProj,
      '/work/pinned',
      '/work/grouped',
      '/work/ungrouped',
    ])
    expect(scope.topLevelKeys).toEqual([SIDEBAR_PINNED_GROUP, groupKey, noProj, '/work/ungrouped'])
  })

  it('tracks open/collapsed state accurately across collapsed containers and mixed states', () => {
    const groupKey = projectGroupCollapseKey(null, 'core')
    const scope = collectSidebarCollapsibleScope({
      projectKeys: ['/work/grouped', '/work/ungrouped'],
      customGroupKeys: [groupKey],
      nestedProjectKeys: new Set(['/work/grouped']),
      pinnedGroupKey: SIDEBAR_PINNED_GROUP,
      noProjectGroupKey: null,
    })

    // All top-level containers collapsed even though a nested project key is not explicitly marked.
    const allTopCollapsed: Record<string, true> = {
      [SIDEBAR_PINNED_GROUP]: true,
      [groupKey]: true,
      '/work/ungrouped': true,
    }
    expect(hasAnyOpenSidebarGroup(allTopCollapsed, scope)).toBe(false)
    expect(hasAnyCollapsedSidebarGroup(allTopCollapsed, scope)).toBe(true)

    // Mixed state: custom group is open while its child project is collapsed.
    const mixed: Record<string, true> = {
      [SIDEBAR_PINNED_GROUP]: true,
      '/work/grouped': true,
      '/work/ungrouped': true,
    }
    expect(hasAnyOpenSidebarGroup(mixed, scope)).toBe(true)
    expect(hasAnyCollapsedSidebarGroup(mixed, scope)).toBe(true)

    // Everything expanded.
    expect(hasAnyOpenSidebarGroup({}, scope)).toBe(true)
    expect(hasAnyCollapsedSidebarGroup({}, scope)).toBe(false)
  })

  it('collapses and expands all visible keys in scope while preserving Bots and other hosts', () => {
    const groupKey = projectGroupCollapseKey(null, 'core')
    const noProj = noProjectGroupKey(null)
    const botsKey = 'bots:local'
    const remoteProject = onRemoteHost('/remote/app')
    const keys = [SIDEBAR_PINNED_GROUP, groupKey, noProj, '/work/a', '/work/b']

    const collapsedPatch = setSidebarGroupsCollapsed(
      {
        collapsedProjects: { [botsKey]: true },
        allRowsShown: { '/work/a': true, [remoteProject]: true },
      },
      keys,
      true,
    )
    expect(collapsedPatch).toEqual({
      collapsedProjects: {
        [botsKey]: true,
        [SIDEBAR_PINNED_GROUP]: true,
        [groupKey]: true,
        [noProj]: true,
        '/work/a': true,
        '/work/b': true,
      },
      allRowsShown: { [remoteProject]: true },
    })

    // Collapsing again when already collapsed and allRowsShown cleared is a no-op.
    expect(
      setSidebarGroupsCollapsed(
        {
          collapsedProjects: collapsedPatch!.collapsedProjects,
          allRowsShown: collapsedPatch!.allRowsShown!,
        },
        keys,
        true,
      ),
    ).toBeNull()

    // Expanding removes only this scope's keys and keeps Bots and remote host state untouched.
    const expandedPatch = setSidebarGroupsCollapsed(
      {
        collapsedProjects: {
          ...collapsedPatch!.collapsedProjects,
          [remoteProject]: true,
        },
        allRowsShown: {},
      },
      keys,
      false,
    )
    expect(expandedPatch).toEqual({
      collapsedProjects: {
        [botsKey]: true,
        [remoteProject]: true,
      },
    })
    expect('allRowsShown' in expandedPatch!).toBe(false)

    // Expanding an already expanded scope is a no-op.
    expect(
      setSidebarGroupsCollapsed(
        { collapsedProjects: expandedPatch!.collapsedProjects, allRowsShown: {} },
        keys,
        false,
      ),
    ).toBeNull()
  })
})

describe('collapsed folder side-chat aggregation (#12214)', () => {
  it('surfaces side-chat waiting, running, and unread status on idle parent sessions', () => {
    const withWaitingSide = makeNode(
      { id: 'main-w', status: 'ready' },
      {
        sides: [
          makeSession({
            id: 'side-w',
            status: 'awaiting_permission',
            permissionCount: 1,
            attention: 'permission',
            side: { of: 'main-w', access: 'read', readAt: 1500 },
          }),
        ],
      },
    )
    expect(classifyCollapsedFolderSession(withWaitingSide)).toBe('waiting')
    expect(collectCollapsedFolderStatus([withWaitingSide])).toMatchObject({
      kind: 'waiting',
      hasWaiting: true,
      hasRunning: false,
      counts: { waiting: 1, running: 0, unread: 0 },
    })

    const withRunningSide = makeNode(
      { id: 'main-r', status: 'ready' },
      {
        sides: [
          makeSession({
            id: 'side-r',
            status: 'running',
            phase: 'working',
            side: { of: 'main-r', access: 'read', readAt: 1500 },
          }),
        ],
      },
    )
    expect(classifyCollapsedFolderSession(withRunningSide)).toBe('running')
    expect(collectCollapsedFolderStatus([withRunningSide])).toMatchObject({
      kind: 'running',
      hasWaiting: false,
      hasRunning: true,
      counts: { waiting: 0, running: 1, unread: 0 },
    })

    const withUnreadSide = makeNode(
      { id: 'main-u', status: 'ready' },
      {
        sides: [
          makeSession({
            id: 'side-u',
            status: 'ready',
            attention: 'unread',
            side: { of: 'main-u', access: 'read', readAt: 1500 },
          }),
        ],
      },
    )
    expect(classifyCollapsedFolderSession(withUnreadSide)).toBe('unread')
    expect(collectCollapsedFolderStatus([withUnreadSide])).toMatchObject({
      kind: 'unread',
      hasWaiting: false,
      hasRunning: false,
      counts: { waiting: 0, running: 0, unread: 1 },
    })

    // Archived side chats are ignored.
    const withArchivedSide = makeNode(
      { id: 'main-a', status: 'ready' },
      {
        sides: [
          makeSession({
            id: 'side-a',
            status: 'running',
            archivedAt: 5000,
            side: { of: 'main-a', access: 'read', readAt: 1500 },
          }),
        ],
      },
    )
    expect(classifyCollapsedFolderSession(withArchivedSide)).toBeNull()
    expect(collectCollapsedFolderStatus([withArchivedSide])).toBeNull()
  })
})
