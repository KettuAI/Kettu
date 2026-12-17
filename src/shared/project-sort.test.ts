import { describe, expect, it } from 'vitest'
import type { ProjectGroup } from './project-groups'
import {
  compareProjectActivity,
  decodeHostSidebarOrder,
  EMPTY_PROJECT_ACTIVITY,
  encodeHostSidebarOrder,
  isProjectSortMode,
  mergeProjectActivity,
  orderHostSidebarItems,
  projectActivityTier,
  readProjectSortMode,
  reconcileProjectSortPreference,
  summarizeProjectActivity,
  type ProjectActivityMetrics,
  type ProjectActivitySessionNode,
  type ProjectActivityTask,
} from './project-sort'

interface FakeProject {
  path: string
  groupId?: string
}

function makeNode(
  overrides: Partial<ProjectActivitySessionNode['summary']> = {},
  extra: {
    ownPermission?: number
    ownRunning?: boolean
    children?: ProjectActivitySessionNode[]
    subagents?: ProjectActivitySessionNode['subagents']
  } = {},
): ProjectActivitySessionNode {
  const summary: ProjectActivitySessionNode['summary'] = {
    archivedAt: null,
    origin: 'user',
    status: 'ready',
    phase: undefined,
    attention: 'none',
    permissionCount: 0,
    directPermissionCount: undefined,
    interrupted: undefined,
    stillRunning: undefined,
    updatedAt: 1000,
    ...overrides,
  }
  return {
    summary,
    own: {
      permissionCount: extra.ownPermission ?? summary.permissionCount,
      running: extra.ownRunning ?? false,
    },
    children: extra.children ?? [],
    subagents: extra.subagents ?? [],
  }
}

function makeTask(overrides: Partial<ProjectActivityTask> = {}): ProjectActivityTask {
  return {
    archivedAt: null,
    status: 'done',
    needsYou: false,
    error: false,
    running: false,
    updatedAt: 1000,
    steps: [],
    ...overrides,
  }
}

describe('project sort mode validation', () => {
  it('validates and reads persisted sort modes with manual fallback', () => {
    expect(isProjectSortMode('manual')).toBe(true)
    expect(isProjectSortMode('activity')).toBe(true)
    expect(isProjectSortMode('recent')).toBe(false)
    expect(isProjectSortMode(undefined)).toBe(false)

    expect(readProjectSortMode('activity')).toBe('activity')
    expect(readProjectSortMode('manual')).toBe('manual')
    expect(readProjectSortMode('invalid')).toBe('manual')
    expect(readProjectSortMode(null)).toBe('manual')
    expect(readProjectSortMode(undefined)).toBe('manual')
  })

  it('reconciles durable settings preference with legacy localStorage state cleanly', () => {
    // First upgrade from a build that only saved activity sort in localStorage migrates once.
    expect(
      reconcileProjectSortPreference({
        settingsSort: 'manual',
        viewSort: 'activity',
        viewSynced: false,
      }),
    ).toEqual({ mode: 'activity', migrateToSettings: true })

    // Once synced, settings.json is authoritative even if localStorage holds a stale mode.
    expect(
      reconcileProjectSortPreference({
        settingsSort: 'manual',
        viewSort: 'activity',
        viewSynced: true,
      }),
    ).toEqual({ mode: 'manual', migrateToSettings: false })
    expect(
      reconcileProjectSortPreference({
        settingsSort: 'activity',
        viewSort: 'manual',
        viewSynced: true,
      }),
    ).toEqual({ mode: 'activity', migrateToSettings: false })

    // Fresh or cleared localStorage restores the persisted settings.json preference directly.
    expect(
      reconcileProjectSortPreference({
        settingsSort: 'activity',
        viewSort: undefined,
        viewSynced: false,
      }),
    ).toEqual({ mode: 'activity', migrateToSettings: false })
    expect(
      reconcileProjectSortPreference({
        settingsSort: 'manual',
        viewSort: undefined,
        viewSynced: false,
      }),
    ).toEqual({ mode: 'manual', migrateToSettings: false })
  })
})

describe('summarizeProjectActivity', () => {
  it('returns empty metrics when there are no items or historical activity', () => {
    expect(summarizeProjectActivity([], [])).toEqual(EMPTY_PROJECT_ACTIVITY)
    expect(projectActivityTier(EMPTY_PROJECT_ACTIVITY)).toBe(0)
  })

  it('preserves original activity timestamps from archived sessions and tasks without raising live flags (#6076)', () => {
    const archived = summarizeProjectActivity(
      [makeNode({ archivedAt: 15_000, status: 'running', permissionCount: 2, updatedAt: 9000 })],
      [
        makeTask({
          archivedAt: 16_000,
          status: 'running',
          running: true,
          needsYou: true,
          updatedAt: 8500,
        }),
      ],
    )
    expect(archived).toEqual({
      needsAttention: false,
      running: false,
      hasItems: false,
      latestActivityAt: 9000,
    })
    // Archived recency stays in the idle-recent tier rather than sinking to the empty tier,
    // and never uses `archivedAt` (15_000 / 16_000) as activity time.
    expect(projectActivityTier(archived)).toBe(1)

    // Host-provided baselineActivityAt (for lazy-archived hosts where archived sessions are not
    // loaded in memory) yields the same stable recency and tier.
    const baselineOnly = summarizeProjectActivity([], [], { baselineActivityAt: 9000 })
    expect(baselineOnly).toEqual({
      needsAttention: false,
      running: false,
      hasItems: false,
      latestActivityAt: 9000,
    })
    expect(projectActivityTier(baselineOnly)).toBe(1)
  })

  it('classifies permission waits, unseen errors, and interruptions as needsAttention', () => {
    const waiting = summarizeProjectActivity([makeNode({ permissionCount: 1, updatedAt: 2000 })])
    expect(waiting.needsAttention).toBe(true)
    expect(projectActivityTier(waiting)).toBe(3)

    const awaitingStatus = summarizeProjectActivity([
      makeNode({ status: 'awaiting_permission', updatedAt: 2000 }),
    ])
    expect(awaitingStatus.needsAttention).toBe(true)

    const unseenError = summarizeProjectActivity([
      makeNode({ attention: 'error', status: 'failed', updatedAt: 2000 }),
    ])
    expect(unseenError.needsAttention).toBe(true)

    // Already-seen failed sessions (attention cleared) do not stay pinned as needsAttention.
    const seenFailed = summarizeProjectActivity([
      makeNode({ attention: 'none', status: 'failed', updatedAt: 2000 }),
    ])
    expect(seenFailed.needsAttention).toBe(false)
    expect(seenFailed.running).toBe(false)
    expect(seenFailed.hasItems).toBe(true)
    expect(projectActivityTier(seenFailed)).toBe(1)

    const interrupted = summarizeProjectActivity([
      makeNode({ interrupted: { at: 5500, reason: 'restart' }, updatedAt: 2000 }),
    ])
    expect(interrupted.needsAttention).toBe(true)
    expect(interrupted.latestActivityAt).toBe(5500)
  })

  it('classifies running turns, starting sessions, background work, and running subagents as running', () => {
    const running = summarizeProjectActivity([makeNode({ status: 'running', updatedAt: 3000 })])
    expect(running.needsAttention).toBe(false)
    expect(running.running).toBe(true)
    expect(projectActivityTier(running)).toBe(2)

    const starting = summarizeProjectActivity([makeNode({ status: 'starting', updatedAt: 3100 })])
    expect(starting.running).toBe(true)

    const bg = summarizeProjectActivity([
      makeNode({ status: 'running', phase: 'waiting_background', updatedAt: 3200 }),
    ])
    expect(bg.running).toBe(true)

    const stillRunning = summarizeProjectActivity([
      makeNode({ stillRunning: { commands: 1, subagents: 0, reportsBack: true }, updatedAt: 3300 }),
    ])
    expect(stillRunning.running).toBe(true)

    const activeSubagent = summarizeProjectActivity([
      makeNode(
        { status: 'ready', updatedAt: 1000 },
        {
          subagents: [
            {
              archivedAt: null,
              status: 'running',
              phase: undefined,
              stillRunning: undefined,
              updatedAt: 4200,
              interrupted: undefined,
            },
          ],
        },
      ),
    ])
    expect(activeSubagent.running).toBe(true)
    expect(activeSubagent.latestActivityAt).toBe(4200)
  })

  it('rolls up child sub-session activity and handles bot_work permissions accurately', () => {
    const childWaiting = summarizeProjectActivity([
      makeNode(
        { status: 'ready', updatedAt: 1000 },
        { children: [makeNode({ permissionCount: 1, updatedAt: 4500 })] },
      ),
    ])
    expect(childWaiting.needsAttention).toBe(true)
    expect(childWaiting.latestActivityAt).toBe(4500)

    // Bot-managed permission on bot_work counts as running rather than user attention.
    const botManagedWait = summarizeProjectActivity([
      makeNode({ origin: 'bot_work', permissionCount: 1, updatedAt: 2500 }, { ownPermission: 1 }),
    ])
    expect(botManagedWait.needsAttention).toBe(false)
    expect(botManagedWait.running).toBe(true)

    // Direct non-tool wait on bot_work still escalates to needsAttention.
    const botDirectWait = summarizeProjectActivity([
      makeNode({
        origin: 'bot_work',
        permissionCount: 1,
        directPermissionCount: 1,
        updatedAt: 2600,
      }),
    ])
    expect(botDirectWait.needsAttention).toBe(true)
  })

  it('includes workflow tasks and suppresses live flags while host is away', () => {
    const taskWaiting = summarizeProjectActivity(
      [],
      [makeTask({ status: 'running', needsYou: true, updatedAt: 7000 })],
    )
    expect(taskWaiting.needsAttention).toBe(true)
    expect(taskWaiting.hasItems).toBe(true)
    expect(taskWaiting.latestActivityAt).toBe(7000)

    const taskRunning = summarizeProjectActivity(
      [],
      [makeTask({ status: 'running', running: true, updatedAt: 6000 })],
    )
    expect(taskRunning.needsAttention).toBe(false)
    expect(taskRunning.running).toBe(true)

    const offline = summarizeProjectActivity(
      [makeNode({ status: 'running', permissionCount: 2, updatedAt: 8000 })],
      [makeTask({ status: 'running', needsYou: true, updatedAt: 9000 })],
      { away: true },
    )
    expect(offline).toEqual({
      needsAttention: false,
      running: false,
      hasItems: true,
      latestActivityAt: 9000,
    })
  })
})

describe('compareProjectActivity and mergeProjectActivity', () => {
  it('ranks needsAttention > running > recent > empty and breaks ties by timestamp then manual order', () => {
    const items = [
      { key: 'empty-b', metrics: EMPTY_PROJECT_ACTIVITY, manualIndex: 1 },
      { key: 'empty-a', metrics: EMPTY_PROJECT_ACTIVITY, manualIndex: 0 },
      {
        key: 'idle-old',
        metrics: { needsAttention: false, running: false, hasItems: true, latestActivityAt: 100 },
        manualIndex: 2,
      },
      {
        key: 'idle-new',
        metrics: { needsAttention: false, running: false, hasItems: true, latestActivityAt: 500 },
        manualIndex: 3,
      },
      {
        key: 'running-old',
        metrics: { needsAttention: false, running: true, hasItems: true, latestActivityAt: 200 },
        manualIndex: 4,
      },
      {
        key: 'running-new',
        metrics: { needsAttention: false, running: true, hasItems: true, latestActivityAt: 900 },
        manualIndex: 5,
      },
      {
        key: 'attention-old',
        metrics: { needsAttention: true, running: false, hasItems: true, latestActivityAt: 50 },
        manualIndex: 6,
      },
    ]

    expect(items.sort(compareProjectActivity).map((item) => item.key)).toEqual([
      'attention-old',
      'running-new',
      'running-old',
      'idle-new',
      'idle-old',
      'empty-a',
      'empty-b',
    ])
  })

  it('merges member metrics across a project group', () => {
    const merged = mergeProjectActivity([
      EMPTY_PROJECT_ACTIVITY,
      { needsAttention: false, running: true, hasItems: true, latestActivityAt: 2000 },
      { needsAttention: false, running: false, hasItems: true, latestActivityAt: 5000 },
    ])
    expect(merged).toEqual({
      needsAttention: false,
      running: true,
      hasItems: true,
      latestActivityAt: 5000,
    })
  })
})

describe('orderHostSidebarItems', () => {
  const metricsMap = (entries: Record<string, Partial<ProjectActivityMetrics>>) => {
    const map = new Map<string, ProjectActivityMetrics>()
    for (const [key, partial] of Object.entries(entries)) {
      map.set(key, { ...EMPTY_PROJECT_ACTIVITY, ...partial })
    }
    return (key: string) => map.get(key) ?? EMPTY_PROJECT_ACTIVITY
  }

  it('keeps No project first and preserves manual order in manual mode', () => {
    const projects: FakeProject[] = [{ path: '/empty' }, { path: '/running' }, { path: '/recent' }]
    const entries = orderHostSidebarItems({
      mode: 'manual',
      projects,
      groups: [],
      includeNoProject: true,
      noProjectKey: 'no-project',
      groupKey: (id) => `project-group:${id}`,
    })
    expect(entries.map((entry) => entry.key)).toEqual([
      'no-project',
      '/empty',
      '/running',
      '/recent',
    ])
  })

  it('floats running and recent projects above idle No project and empty projects in activity mode', () => {
    const projects: FakeProject[] = [
      { path: '/empty-1' },
      { path: '/idle-recent' },
      { path: '/empty-2' },
      { path: '/running' },
      { path: '/waiting' },
    ]
    const lookup = metricsMap({
      'no-project': { hasItems: true, latestActivityAt: 1000 },
      '/idle-recent': { hasItems: true, latestActivityAt: 4000 },
      '/running': { running: true, hasItems: true, latestActivityAt: 3000 },
      '/waiting': { needsAttention: true, hasItems: true, latestActivityAt: 2000 },
    })

    const entries = orderHostSidebarItems({
      mode: 'activity',
      projects,
      groups: [],
      includeNoProject: true,
      noProjectKey: 'no-project',
      groupKey: (id) => `project-group:${id}`,
      projectActivity: (project) => lookup(project.path),
      noProjectActivity: () => lookup('no-project'),
    })

    expect(entries.map((entry) => entry.key)).toEqual([
      '/waiting',
      '/running',
      '/idle-recent',
      'no-project',
      '/empty-1',
      '/empty-2',
    ])
  })

  it('floats No project to the top when No project itself has a running or waiting session', () => {
    const projects: FakeProject[] = [{ path: '/idle' }, { path: '/running-older' }]
    const lookup = metricsMap({
      'no-project': { running: true, hasItems: true, latestActivityAt: 9000 },
      '/idle': { hasItems: true, latestActivityAt: 8000 },
      '/running-older': { running: true, hasItems: true, latestActivityAt: 5000 },
    })

    const entries = orderHostSidebarItems({
      mode: 'activity',
      projects,
      groups: [],
      includeNoProject: true,
      noProjectKey: 'no-project',
      groupKey: (id) => `project-group:${id}`,
      projectActivity: (project) => lookup(project.path),
      noProjectActivity: () => lookup('no-project'),
    })

    expect(entries.map((entry) => entry.key)).toEqual(['no-project', '/running-older', '/idle'])
  })

  it('sorts named groups, projects within groups, ungrouped projects, and No project together in activity mode', () => {
    const groups: ProjectGroup[] = [
      { id: 'empty-grp', name: 'Empty Group', order: 0 },
      { id: 'backend', name: 'Backend', order: 1 },
    ]
    const projects: FakeProject[] = [
      { path: '/e1', groupId: 'empty-grp' },
      { path: '/b-empty', groupId: 'backend' },
      { path: '/b-running', groupId: 'backend' },
      { path: '/b-idle', groupId: 'backend' },
      { path: '/u-waiting' },
      { path: '/u-empty' },
    ]
    const lookup = metricsMap({
      'no-project': { hasItems: true, latestActivityAt: 1500 },
      '/b-running': { running: true, hasItems: true, latestActivityAt: 5000 },
      '/b-idle': { hasItems: true, latestActivityAt: 3000 },
      '/u-waiting': { needsAttention: true, hasItems: true, latestActivityAt: 4000 },
    })

    const entries = orderHostSidebarItems({
      mode: 'activity',
      projects,
      groups,
      includeNoProject: true,
      noProjectKey: 'no-project',
      groupKey: (id) => `project-group:${id}`,
      projectActivity: (project) => lookup(project.path),
      noProjectActivity: () => lookup('no-project'),
    })

    expect(entries.map((entry) => entry.key)).toEqual([
      '/u-waiting',
      'project-group:backend',
      'no-project',
      'project-group:empty-grp',
      '/u-empty',
    ])

    const backendEntry = entries.find((entry) => entry.key === 'project-group:backend')
    expect(backendEntry?.kind).toBe('group')
    if (backendEntry?.kind === 'group') {
      expect(backendEntry.projects.map((p) => p.path)).toEqual([
        '/b-running',
        '/b-idle',
        '/b-empty',
      ])
    }
  })

  it('encodes and decodes ordered entries losslessly including Windows and remote host paths', () => {
    const groups: ProjectGroup[] = [
      { id: 'g1', name: 'Work', order: 0 },
      { id: 'g2', name: 'Empty', order: 1 },
    ]
    const projects: FakeProject[] = [
      { path: 'remote-1:/home/dev/app', groupId: 'g1' },
      { path: 'C:\\Users\\dev\\repo', groupId: 'g1' },
      { path: '/local/solo' },
    ]
    const ordered = orderHostSidebarItems({
      mode: 'manual',
      projects,
      groups,
      includeNoProject: true,
      noProjectKey: 'no-project:remote-1',
      groupKey: (id) => `project-group:remote-1:${id}`,
    })

    const encoded = encodeHostSidebarOrder(ordered)
    const decoded = decodeHostSidebarOrder(
      encoded,
      projects,
      groups,
      'no-project:remote-1',
      (id) => `project-group:remote-1:${id}`,
    )

    expect(decoded).toEqual(ordered)
  })

  it('keeps project order stable when archiving a recently finished session or an old session (#6076)', () => {
    const projects: FakeProject[] = [
      { path: '/proj-a' },
      { path: '/proj-b' },
      { path: '/proj-old' },
      { path: '/proj-empty' },
    ]

    const orderWith = (
      byProject: Record<
        string,
        {
          nodes?: ProjectActivitySessionNode[]
          tasks?: ProjectActivityTask[]
          baselineActivityAt?: number
        }
      >,
    ) =>
      orderHostSidebarItems({
        mode: 'activity',
        projects,
        groups: [],
        includeNoProject: false,
        noProjectKey: 'no-project',
        groupKey: (id) => `project-group:${id}`,
        projectActivity: (project) => {
          const entry = byProject[project.path]
          return summarizeProjectActivity(entry?.nodes ?? [], entry?.tasks ?? [], {
            baselineActivityAt: entry?.baselineActivityAt,
          })
        },
      }).map((entry) => entry.key)

    // Before archiving: proj-a (9000) > proj-b (5000) > proj-old (1000) > proj-empty (0).
    const before = orderWith({
      '/proj-a': { nodes: [makeNode({ updatedAt: 9000 })] },
      '/proj-b': { nodes: [makeNode({ updatedAt: 5000 })] },
      '/proj-old': { nodes: [makeNode({ updatedAt: 1000 })] },
    })
    expect(before).toEqual(['/proj-a', '/proj-b', '/proj-old', '/proj-empty'])

    // Archiving proj-a's only session at t=20_000 keeps proj-a at the top (both with the archived
    // node present and after lazy-archive eviction using baselineActivityAt).
    const afterArchivingRecentInMemory = orderWith({
      '/proj-a': { nodes: [makeNode({ updatedAt: 9000, archivedAt: 20_000 })] },
      '/proj-b': { nodes: [makeNode({ updatedAt: 5000 })] },
      '/proj-old': { nodes: [makeNode({ updatedAt: 1000 })] },
    })
    expect(afterArchivingRecentInMemory).toEqual(['/proj-a', '/proj-b', '/proj-old', '/proj-empty'])

    const afterArchivingRecentEvicted = orderWith({
      '/proj-a': { nodes: [], baselineActivityAt: 9000 },
      '/proj-b': { nodes: [makeNode({ updatedAt: 5000 })] },
      '/proj-old': { nodes: [makeNode({ updatedAt: 1000 })] },
    })
    expect(afterArchivingRecentEvicted).toEqual(['/proj-a', '/proj-b', '/proj-old', '/proj-empty'])

    // Archiving proj-old's old session at t=30_000 must NOT bump proj-old above proj-a or proj-b.
    const afterArchivingOld = orderWith({
      '/proj-a': { nodes: [], baselineActivityAt: 9000 },
      '/proj-b': { nodes: [makeNode({ updatedAt: 5000 })] },
      '/proj-old': { nodes: [makeNode({ updatedAt: 1000, archivedAt: 30_000 })] },
    })
    expect(afterArchivingOld).toEqual(['/proj-a', '/proj-b', '/proj-old', '/proj-empty'])
  })
})
