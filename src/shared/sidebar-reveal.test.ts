import { describe, expect, it } from 'vitest'
import type { NoProject, Project, ProjectGroup, SessionSummary } from './agent-host'
import { projectGroupCollapseKey } from './project-groups'
import {
  applyRevealPlanToViewState,
  checkSessionRevealAvailability,
  computeSessionRevealPlan,
  hostGroupKey,
  noProjectGroupKey,
  pickPreferredRevealRowIndex,
  SIDEBAR_PINNED_GROUP,
  SIDEBAR_ROWS_SHOWN,
} from './sidebar-reveal'
import type { TaskSummary } from './workflow'

const REMOTE_HOST_ID = '0123456789abcdef0123456789abcdef'

function onRemoteHost(path: string, hostId = REMOTE_HOST_ID): string {
  return `kettu-host:${hostId}:${path}`
}

function makeProject(overrides: Partial<Project> & { path: string; name?: string }): Project {
  return {
    name: overrides.name ?? overrides.path.split('/').pop() ?? 'proj',
    missing: false,
    lastOpenedAt: 1000,
    pinnedAt: null,
    archivedAt: null,
    ...overrides,
  }
}

function makeSession(
  overrides: Partial<SessionSummary> & { id: string; projectPath?: string },
): SessionSummary {
  return {
    agentId: 'claude-code',
    projectPath: '/workspace/alpha',
    scratch: false,
    title: overrides.id,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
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

function makeTask(
  overrides: Partial<TaskSummary> & { id: string; projectPath?: string },
): TaskSummary {
  return {
    projectPath: '/workspace/alpha',
    title: overrides.id,
    workflowId: 'wf-1',
    workflowName: 'Workflow',
    status: 'running',
    end: null,
    steps: [],
    at: 1,
    needsYou: false,
    error: false,
    running: true,
    branch: null,
    worktreePath: null,
    agents: ['claude-code'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 2000,
    updatedAt: 2000,
    ...overrides,
  }
}

describe('computeSessionRevealPlan', () => {
  it('expands a project folder and omits showAllRowsKey when within the first 5 rows', () => {
    const project = makeProject({ path: '/workspace/alpha' })
    const s1 = makeSession({ id: 's1', updatedAt: 5000 })
    const s2 = makeSession({ id: 's2', updatedAt: 4000 })

    const plan = computeSessionRevealPlan({
      sessionId: 's2',
      sessionsById: { s1, s2 },
      projects: [project],
    })

    expect(plan).toEqual({
      ok: true,
      targetSessionId: 's2',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: ['/workspace/alpha'],
      expandParentIds: [],
      showAllRowsKey: null,
    })
  })

  it('expands a named project group along with the owning project folder', () => {
    const group: ProjectGroup = { id: 'grp-work', name: 'Work', order: 0 }
    const project = makeProject({ path: '/workspace/alpha', groupId: 'grp-work' })
    const s1 = makeSession({ id: 's1' })

    const plan = computeSessionRevealPlan({
      sessionId: 's1',
      sessionsById: { s1 },
      projects: [project],
      projectGroups: { '': [group] },
    })

    expect(plan).toEqual({
      ok: true,
      targetSessionId: 's1',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: [projectGroupCollapseKey(null, 'grp-work'), '/workspace/alpha'],
      expandParentIds: [],
      showAllRowsKey: null,
    })
  })

  it('ignores stale project groupIds that no longer exist on the host', () => {
    const project = makeProject({ path: '/workspace/alpha', groupId: 'deleted-group' })
    const s1 = makeSession({ id: 's1' })

    const plan = computeSessionRevealPlan({
      sessionId: 's1',
      sessionsById: { s1 },
      projects: [project],
      projectGroups: { '': [] },
    })

    expect(plan.ok).toBe(true)
    if (plan.ok) {
      expect(plan.expandCollapsedKeys).toEqual(['/workspace/alpha'])
    }
  })

  it('expands the host heading in multi-host view only', () => {
    const remotePath = onRemoteHost('/srv/repo')
    const group: ProjectGroup = { id: 'grp-remote', name: 'Backend', order: 0 }
    const remoteProject = makeProject({ path: remotePath, groupId: 'grp-remote' })
    const remoteSession = makeSession({ id: 'rs1', projectPath: remotePath })

    const multiHostPlan = computeSessionRevealPlan({
      sessionId: 'rs1',
      sessionsById: { rs1: remoteSession },
      projects: [remoteProject],
      projectGroups: { [REMOTE_HOST_ID]: [group] },
      hosts: [null, REMOTE_HOST_ID],
    })

    expect(multiHostPlan).toEqual({
      ok: true,
      targetSessionId: 'rs1',
      resolvedViaParent: false,
      hostId: REMOTE_HOST_ID,
      expandCollapsedKeys: [
        hostGroupKey(REMOTE_HOST_ID),
        projectGroupCollapseKey(REMOTE_HOST_ID, 'grp-remote'),
        remotePath,
      ],
      expandParentIds: [],
      showAllRowsKey: null,
    })

    // Single-host filter showing only the remote host uses SingleHostProjects (no host/projects headings).
    const singleHostPlan = computeSessionRevealPlan({
      sessionId: 'rs1',
      sessionsById: { rs1: remoteSession },
      projects: [remoteProject],
      projectGroups: { [REMOTE_HOST_ID]: [group] },
      hosts: [REMOTE_HOST_ID],
    })

    expect(singleHostPlan.ok).toBe(true)
    if (singleHostPlan.ok) {
      expect(singleHostPlan.expandCollapsedKeys).toEqual([
        projectGroupCollapseKey(REMOTE_HOST_ID, 'grp-remote'),
        remotePath,
      ])
    }
  })

  it('reports host-filtered when the session belongs to a host excluded by the active host filter', () => {
    const remotePath = onRemoteHost('/srv/repo')
    const remoteProject = makeProject({ path: remotePath })
    const remoteSession = makeSession({ id: 'rs1', projectPath: remotePath })

    const input = {
      sessionId: 'rs1',
      sessionsById: { rs1: remoteSession },
      projects: [remoteProject],
      hosts: [null] as readonly (string | null)[],
    }

    expect(computeSessionRevealPlan(input)).toEqual({ ok: false, reason: 'host-filtered' })
    expect(checkSessionRevealAvailability(input)).toBe('host-filtered')
  })

  it('expands full nested ancestor parent session chains and skips intermediate subagent nodes', () => {
    const project = makeProject({ path: '/workspace/alpha' })
    const root = makeSession({ id: 'root', updatedAt: 3000 })
    const mid = makeSession({ id: 'mid', parentId: 'root', updatedAt: 2000 })
    const subagent = makeSession({
      id: 'subagent-1',
      parentId: 'mid',
      origin: 'subagent',
      updatedAt: 2500,
    })
    const leaf = makeSession({ id: 'leaf', parentId: 'subagent-1', updatedAt: 1000 })

    const plan = computeSessionRevealPlan({
      sessionId: 'leaf',
      sessionsById: { root, mid, 'subagent-1': subagent, leaf },
      projects: [project],
    })

    expect(plan).toEqual({
      ok: true,
      targetSessionId: 'leaf',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: ['/workspace/alpha'],
      expandParentIds: ['root', 'mid'],
      showAllRowsKey: null,
    })
  })

  it('resolves a subagent session to its nearest non-subagent parent row and expands ancestors', () => {
    const project = makeProject({ path: '/workspace/alpha' })
    const root = makeSession({ id: 'root' })
    const child = makeSession({ id: 'child', parentId: 'root' })
    const subagent = makeSession({ id: 'agent-1', parentId: 'child', origin: 'subagent' })
    const nestedSubagent = makeSession({
      id: 'agent-2',
      parentId: 'agent-1',
      origin: 'subagent',
    })

    const plan = computeSessionRevealPlan({
      sessionId: 'agent-2',
      sessionsById: { root, child, 'agent-1': subagent, 'agent-2': nestedSubagent },
      projects: [project],
    })

    expect(plan).toEqual({
      ok: true,
      targetSessionId: 'child',
      resolvedViaParent: true,
      hostId: null,
      expandCollapsedKeys: ['/workspace/alpha'],
      expandParentIds: ['root'],
      showAllRowsKey: null,
    })
  })

  it('sets showAllRowsKey only when the target top-level row falls past SIDEBAR_ROWS_SHOWN', () => {
    const project = makeProject({ path: '/workspace/alpha' })
    const sessionsById: Record<string, SessionSummary> = {}
    for (let i = 0; i < SIDEBAR_ROWS_SHOWN + 3; i++) {
      const id = `s${i}`
      sessionsById[id] = makeSession({
        id,
        updatedAt: 10_000 - i * 100,
        createdAt: 10_000 - i * 100,
      })
    }
    // Add a child under the 7th root (index 6 >= 5) to verify child reveal also expands Show more.
    sessionsById['child-of-s6'] = makeSession({
      id: 'child-of-s6',
      parentId: 's6',
      updatedAt: 20_000,
    })

    const visiblePlan = computeSessionRevealPlan({
      sessionId: 's4',
      sessionsById,
      projects: [project],
    })
    expect(visiblePlan.ok && visiblePlan.showAllRowsKey).toBeNull()

    const truncatedPlan = computeSessionRevealPlan({
      sessionId: 's5',
      sessionsById,
      projects: [project],
    })
    expect(truncatedPlan.ok && truncatedPlan.showAllRowsKey).toBe('/workspace/alpha')

    const nestedTruncatedPlan = computeSessionRevealPlan({
      sessionId: 'child-of-s6',
      sessionsById,
      projects: [project],
    })
    expect(nestedTruncatedPlan).toEqual({
      ok: true,
      targetSessionId: 'child-of-s6',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: ['/workspace/alpha'],
      expandParentIds: ['s6'],
      showAllRowsKey: '/workspace/alpha',
    })
  })

  it('omits showAllRowsKey when only one row sits past SIDEBAR_ROWS_SHOWN', () => {
    const project = makeProject({ path: '/workspace/alpha' })
    const sessionsById: Record<string, SessionSummary> = {}
    for (let i = 0; i < SIDEBAR_ROWS_SHOWN + 1; i++) {
      sessionsById[`s${i}`] = makeSession({
        id: `s${i}`,
        updatedAt: 10_000 - i * 100,
        createdAt: 10_000 - i * 100,
      })
    }

    const sixthPlan = computeSessionRevealPlan({
      sessionId: 's5',
      sessionsById,
      projects: [project],
    })
    expect(sixthPlan.ok && sixthPlan.showAllRowsKey).toBeNull()
  })

  it('respects project-pinned rows and custom session sort order when checking truncation', () => {
    const project = makeProject({
      path: '/workspace/alpha',
      sessionSort: 'custom',
      sessionOrder: ['s6', 's5', 's4', 's3', 's2', 's1', 's0'],
    })
    const sessionsById: Record<string, SessionSummary> = {}
    for (let i = 0; i < SIDEBAR_ROWS_SHOWN + 2; i++) {
      sessionsById[`s${i}`] = makeSession({
        id: `s${i}`,
        updatedAt: 1000 + i * 100,
        ...(i === 0 ? { pinnedAt: 500, pinScope: 'project' as const } : {}),
      })
    }

    // s0 is project-pinned so it sorts to index 0 regardless of custom order.
    const pinnedInProject = computeSessionRevealPlan({
      sessionId: 's0',
      sessionsById,
      projects: [project],
    })
    expect(pinnedInProject.ok && pinnedInProject.showAllRowsKey).toBeNull()

    // s1 sits at index 6 (after project-pinned s0 + s6, s5, s4, s3, s2), with 2 tail rows hidden.
    const truncated = computeSessionRevealPlan({
      sessionId: 's1',
      sessionsById,
      projects: [project],
    })
    expect(truncated.ok && truncated.showAllRowsKey).toBe('/workspace/alpha')
  })

  it('handles globally pinned sessions, pinned projects, and scratch (No project) groups', () => {
    const pinnedProject = makeProject({
      path: '/workspace/pinned-proj',
      pinnedAt: 500,
      groupId: 'grp-ignored-while-pinned',
    })
    const globalPinned = makeSession({
      id: 'gp1',
      projectPath: '/workspace/pinned-proj',
      pinnedAt: 900,
      pinScope: 'global',
    })
    const globalPinnedChild = makeSession({
      id: 'gp1-child',
      projectPath: '/workspace/pinned-proj',
      parentId: 'gp1',
    })
    const scratchSessions: Record<string, SessionSummary> = {
      gp1: globalPinned,
      'gp1-child': globalPinnedChild,
    }
    for (let i = 0; i < 7; i++) {
      scratchSessions[`scratch-${i}`] = makeSession({
        id: `scratch-${i}`,
        projectPath: `/scratch/dir-${i}`,
        scratch: true,
        updatedAt: 9000 - i * 100,
      })
    }
    const pinnedNoProject: NoProject = { pinnedAt: 100 }

    const globalPlan = computeSessionRevealPlan({
      sessionId: 'gp1-child',
      sessionsById: scratchSessions,
      projects: [pinnedProject],
      hosts: [null, REMOTE_HOST_ID],
    })
    expect(globalPlan).toEqual({
      ok: true,
      targetSessionId: 'gp1-child',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: [hostGroupKey(null)],
      expandParentIds: ['gp1'],
      showAllRowsKey: null,
    })
    const singleHostGlobalPlan = computeSessionRevealPlan({
      sessionId: 'gp1-child',
      sessionsById: scratchSessions,
      projects: [pinnedProject],
    })
    expect(singleHostGlobalPlan.ok && singleHostGlobalPlan.expandCollapsedKeys).toEqual([
      SIDEBAR_PINNED_GROUP,
    ])
    const multiHostTopPinnedPlan = computeSessionRevealPlan({
      sessionId: 'gp1-child',
      sessionsById: scratchSessions,
      projects: [pinnedProject],
      hosts: [null, REMOTE_HOST_ID],
      globalPins: true,
    })
    expect(multiHostTopPinnedPlan.ok && multiHostTopPinnedPlan.expandCollapsedKeys).toEqual([
      SIDEBAR_PINNED_GROUP,
    ])

    const pinnedProjSession = makeSession({ id: 'pp1', projectPath: '/workspace/pinned-proj' })
    const pinnedProjPlan = computeSessionRevealPlan({
      sessionId: 'pp1',
      sessionsById: { pp1: pinnedProjSession },
      projects: [pinnedProject],
      projectGroups: { '': [{ id: 'grp-ignored-while-pinned', name: 'G', order: 0 }] },
      hosts: [null, REMOTE_HOST_ID],
    })
    expect(pinnedProjPlan.ok && pinnedProjPlan.expandCollapsedKeys).toEqual([
      hostGroupKey(null),
      '/workspace/pinned-proj',
    ])
    const pinnedProjGlobalPlan = computeSessionRevealPlan({
      sessionId: 'pp1',
      sessionsById: { pp1: pinnedProjSession },
      projects: [pinnedProject],
      projectGroups: { '': [{ id: 'grp-ignored-while-pinned', name: 'G', order: 0 }] },
      hosts: [null, REMOTE_HOST_ID],
      globalPins: true,
    })
    expect(pinnedProjGlobalPlan.ok && pinnedProjGlobalPlan.expandCollapsedKeys).toEqual([
      SIDEBAR_PINNED_GROUP,
      '/workspace/pinned-proj',
    ])

    const scratchPlan = computeSessionRevealPlan({
      sessionId: 'scratch-6',
      sessionsById: scratchSessions,
      projects: [pinnedProject],
      noProjects: { '': pinnedNoProject },
    })
    expect(scratchPlan).toEqual({
      ok: true,
      targetSessionId: 'scratch-6',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: [SIDEBAR_PINNED_GROUP, noProjectGroupKey(null)],
      expandParentIds: [],
      showAllRowsKey: noProjectGroupKey(null),
    })
  })

  it('expands workflow tasks for step sessions (including historical rounds) and adopted origin sessions', () => {
    const project = makeProject({ path: '/workspace/alpha' })
    const origin = makeSession({ id: 'origin-1', updatedAt: 100 })
    const originChild = makeSession({ id: 'origin-child', parentId: 'origin-1', updatedAt: 150 })
    const stepSession = makeSession({
      id: 'step-round-1',
      origin: 'task',
      task: { taskId: 'task-1', stepId: 'plan', roundId: 'r1' },
    })
    const sessionsById: Record<string, SessionSummary> = {
      'origin-1': origin,
      'origin-child': originChild,
      'step-round-1': stepSession,
    }
    // Push the task into a truncated tail (>= 2 rows past the first 5) with newer sibling sessions.
    for (let i = 0; i < 6; i++) {
      sessionsById[`newer-${i}`] = makeSession({ id: `newer-${i}`, updatedAt: 5000 + i * 100 })
    }
    const task = makeTask({
      id: 'task-1',
      updatedAt: 200,
      from: { sessionId: 'origin-1' },
      steps: [
        {
          id: 'plan',
          name: 'Plan',
          state: 'done',
          rounds: 2,
          startedAt: 1000,
          endedAt: 2000,
          sessionId: 'step-round-2',
          agentId: 'claude-code',
          roundSessions: [
            { roundId: 'r1', n: 1, sessionId: 'step-round-1', agentId: 'claude-code' },
            { roundId: 'r2', n: 2, sessionId: 'step-round-2', agentId: 'claude-code' },
          ],
        },
      ],
    })

    // Historical step session in sessionsById
    const stepPlan = computeSessionRevealPlan({
      sessionId: 'step-round-1',
      sessionsById,
      projects: [project],
      tasks: { 'task-1': task },
    })
    expect(stepPlan).toEqual({
      ok: true,
      targetSessionId: 'step-round-1',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: ['/workspace/alpha'],
      expandParentIds: ['task-1'],
      showAllRowsKey: '/workspace/alpha',
    })

    // Step session referenced by task steps before its summary is loaded in sessionsById
    const unloadedStepPlan = computeSessionRevealPlan({
      sessionId: 'step-round-2',
      sessionsById,
      projects: [project],
      tasks: { 'task-1': task },
    })
    expect(unloadedStepPlan).toEqual({
      ok: true,
      targetSessionId: 'step-round-2',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: ['/workspace/alpha'],
      expandParentIds: ['task-1'],
      showAllRowsKey: '/workspace/alpha',
    })

    // Sub-session under the task's "Started here" origin session expands both the task and origin
    const originChildPlan = computeSessionRevealPlan({
      sessionId: 'origin-child',
      sessionsById,
      projects: [project],
      tasks: { 'task-1': task },
    })
    expect(originChildPlan).toEqual({
      ok: true,
      targetSessionId: 'origin-child',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: ['/workspace/alpha'],
      expandParentIds: ['task-1', 'origin-1'],
      showAllRowsKey: '/workspace/alpha',
    })
  })

  it('resolves multi-folder projects and projectOwner fallbacks', () => {
    const project = makeProject({
      path: '/workspace/main',
      folders: ['/workspace/main', '/workspace/extra'],
    })
    const secondary = makeSession({ id: 'sec', projectPath: '/workspace/extra' })
    const removedFolder = makeSession({
      id: 'owned',
      projectPath: '/workspace/removed',
      projectOwner: '/workspace/main',
    })

    expect(
      computeSessionRevealPlan({
        sessionId: 'sec',
        sessionsById: { sec: secondary },
        projects: [project],
      }),
    ).toMatchObject({ ok: true, expandCollapsedKeys: ['/workspace/main'] })

    expect(
      computeSessionRevealPlan({
        sessionId: 'owned',
        sessionsById: { owned: removedFolder },
        projects: [project],
      }),
    ).toMatchObject({ ok: true, expandCollapsedKeys: ['/workspace/main'] })
  })

  it('rejects archived, archived-project, missing, unlisted, and guards cyclic parent chains', () => {
    const activeProj = makeProject({ path: '/workspace/alpha' })
    const archivedProj = makeProject({ path: '/workspace/old', archivedAt: 500 })

    const archived = makeSession({ id: 'arch', archivedAt: 999 })
    const childOfArchived = makeSession({ id: 'child-arch', parentId: 'arch' })
    const inArchivedProj = makeSession({ id: 'in-old', projectPath: '/workspace/old' })
    const routine = makeSession({ id: 'rt', origin: 'routine' })
    const botMain = makeSession({ id: 'bm', origin: 'bot_main' })
    const inFlightBotWork = makeSession({
      id: 'bw-run',
      origin: 'bot_work',
      status: 'running',
      lastTurn: null,
      bot: { botId: 'bot-visible', role: 'work' },
    })
    const hiddenBotWork = makeSession({
      id: 'bw-hidden',
      origin: 'bot_work',
      status: 'running',
      lastTurn: null,
      bot: { botId: 'bot-hidden', role: 'work' },
    })
    const readyBotWork = makeSession({
      id: 'bw-done',
      origin: 'bot_work',
      status: 'ready',
      bot: { botId: 'bot-visible', role: 'work' },
    })
    const cycleA = makeSession({ id: 'cyc-a', parentId: 'cyc-b' })
    const cycleB = makeSession({ id: 'cyc-b', parentId: 'cyc-a' })

    const sessionsById = {
      arch: archived,
      'child-arch': childOfArchived,
      'in-old': inArchivedProj,
      rt: routine,
      bm: botMain,
      'bw-run': inFlightBotWork,
      'bw-hidden': hiddenBotWork,
      'bw-done': readyBotWork,
      'cyc-a': cycleA,
      'cyc-b': cycleB,
    }
    const projects = [activeProj, archivedProj]

    expect(computeSessionRevealPlan({ sessionId: 'missing', sessionsById, projects })).toEqual({
      ok: false,
      reason: 'not-found',
    })
    expect(computeSessionRevealPlan({ sessionId: 'arch', sessionsById, projects })).toEqual({
      ok: false,
      reason: 'archived',
    })
    expect(computeSessionRevealPlan({ sessionId: 'child-arch', sessionsById, projects })).toEqual({
      ok: false,
      reason: 'archived',
    })
    expect(computeSessionRevealPlan({ sessionId: 'in-old', sessionsById, projects })).toEqual({
      ok: false,
      reason: 'archived-project',
    })
    expect(computeSessionRevealPlan({ sessionId: 'rt', sessionsById, projects })).toEqual({
      ok: false,
      reason: 'unlisted',
    })
    expect(computeSessionRevealPlan({ sessionId: 'bm', sessionsById, projects })).toEqual({
      ok: false,
      reason: 'unlisted',
    })
    expect(
      computeSessionRevealPlan({
        sessionId: 'bw-run',
        sessionsById,
        projects,
        shownBotIds: new Set(['bot-visible']),
      }),
    ).toMatchObject({
      ok: true,
      targetSessionId: 'bw-run',
      expandCollapsedKeys: ['/workspace/alpha'],
    })
    // Default Bot work sessions without showWorkInProjects stay unlisted (bot_private).
    expect(
      computeSessionRevealPlan({
        sessionId: 'bw-hidden',
        sessionsById,
        projects,
        shownBotIds: new Set(['bot-visible']),
      }),
    ).toEqual({
      ok: false,
      reason: 'unlisted',
    })
    expect(
      checkSessionRevealAvailability({
        sessionId: 'bw-hidden',
        sessionsById,
        projects,
        shownBotIds: new Set(['bot-visible']),
      }),
    ).toBe('unlisted')
    // Explicit per-session visibility overrides the Bot default in both directions.
    const explicitProject = makeSession({
      id: 'bw-explicit-project',
      origin: 'bot_work',
      status: 'ready',
      bot: { botId: 'bot-hidden', role: 'work', visibility: 'project' },
    })
    const explicitPrivate = makeSession({
      id: 'bw-explicit-private',
      origin: 'bot_work',
      status: 'ready',
      bot: { botId: 'bot-visible', role: 'work', visibility: 'bot_private' },
    })
    const withOverrides = {
      ...sessionsById,
      'bw-explicit-project': explicitProject,
      'bw-explicit-private': explicitPrivate,
    }
    expect(
      checkSessionRevealAvailability({
        sessionId: 'bw-explicit-project',
        sessionsById: withOverrides,
        projects,
      }),
    ).toBe('ok')
    expect(
      checkSessionRevealAvailability({
        sessionId: 'bw-explicit-private',
        sessionsById: withOverrides,
        projects,
        shownBotIds: new Set(['bot-visible']),
      }),
    ).toBe('unlisted')
    expect(
      computeSessionRevealPlan({
        sessionId: 'bw-done',
        sessionsById,
        projects,
        shownBotIds: new Set(['bot-visible']),
      }),
    ).toMatchObject({
      ok: true,
      targetSessionId: 'bw-done',
      expandCollapsedKeys: ['/workspace/alpha'],
    })
    expect(
      checkSessionRevealAvailability({
        sessionId: 'bw-done',
        sessionsById,
        projects,
        shownBotIds: new Set(['bot-visible']),
      }),
    ).toBe('ok')
    expect(checkSessionRevealAvailability({ sessionId: 'in-old', sessionsById, projects })).toBe(
      'archived-project',
    )
    // Cyclic parent chain terminates cleanly without infinite recursion.
    expect(computeSessionRevealPlan({ sessionId: 'cyc-a', sessionsById, projects })).toMatchObject({
      ok: true,
      targetSessionId: 'cyc-a',
      expandCollapsedKeys: ['/workspace/alpha'],
    })
  })

  it('composes with drafted session prioritization and rowInSight past SIDEBAR_ROWS_SHOWN', () => {
    const activityProject = makeProject({ path: '/workspace/alpha', sessionSort: 'activity' })
    const customProject = makeProject({
      path: '/workspace/alpha',
      sessionSort: 'custom',
      sessionOrder: ['s0', 's1', 's2', 's3', 's4', 's5', 's6'],
    })
    const sessionsById: Record<string, SessionSummary> = {}
    for (let i = 0; i < SIDEBAR_ROWS_SHOWN + 2; i++) {
      sessionsById[`s${i}`] = makeSession({
        id: `s${i}`,
        updatedAt: 10_000 - i * 100,
        createdAt: 10_000 - i * 100,
      })
    }
    sessionsById['child-of-s5'] = makeSession({
      id: 'child-of-s5',
      parentId: 's5',
      updatedAt: 500,
    })

    // In activity mode, drafting s5's sub-session lifts s5 into view and shifts s4 past rowsShown.
    const draftedChild = new Set(['child-of-s5'])
    const revealDraftedChild = computeSessionRevealPlan({
      sessionId: 'child-of-s5',
      sessionsById,
      projects: [activityProject],
      draftedIds: draftedChild,
    })
    expect(revealDraftedChild.ok && revealDraftedChild.showAllRowsKey).toBeNull()
    expect(revealDraftedChild.ok && revealDraftedChild.expandParentIds).toEqual(['s5'])

    const revealShiftedRow = computeSessionRevealPlan({
      sessionId: 's4',
      sessionsById,
      projects: [activityProject],
      draftedIds: draftedChild,
    })
    expect(revealShiftedRow.ok && revealShiftedRow.showAllRowsKey).toBe('/workspace/alpha')

    // In custom sort mode, s5 stays visible via rowInSight (showAllRowsKey: null) without
    // displacing s4 from index 4.
    const revealDraftedCustom = computeSessionRevealPlan({
      sessionId: 's5',
      sessionsById,
      projects: [customProject],
      draftedIds: new Set(['s5']),
    })
    expect(revealDraftedCustom.ok && revealDraftedCustom.showAllRowsKey).toBeNull()

    const revealUnshiftedCustom = computeSessionRevealPlan({
      sessionId: 's4',
      sessionsById,
      projects: [customProject],
      draftedIds: new Set(['s5']),
    })
    expect(revealUnshiftedCustom.ok && revealUnshiftedCustom.showAllRowsKey).toBeNull()
  })

  it('counts globally pinned duplicate rows when checking truncation in projects and No project', () => {
    const project = makeProject({ path: '/workspace/alpha' })
    const sessionsById: Record<string, SessionSummary> = {
      gp0: makeSession({
        id: 'gp0',
        updatedAt: 20_000,
        createdAt: 20_000,
        pinnedAt: 100,
        pinScope: 'global',
      }),
      'scratch-gp0': makeSession({
        id: 'scratch-gp0',
        projectPath: '/scratch/dir-gp0',
        scratch: true,
        updatedAt: 20_000,
        createdAt: 20_000,
        pinnedAt: 100,
        pinScope: 'global',
      }),
    }
    // With 1 globally pinned row + 6 unpinned rows = 7 total rows, index 5 (u4) and index 6 (u5)
    // sit behind "Show 2 more".
    for (let i = 0; i < SIDEBAR_ROWS_SHOWN + 1; i++) {
      sessionsById[`u${i}`] = makeSession({
        id: `u${i}`,
        updatedAt: 10_000 - i * 100,
        createdAt: 10_000 - i * 100,
      })
      sessionsById[`scratch-u${i}`] = makeSession({
        id: `scratch-u${i}`,
        projectPath: `/scratch/dir-${i}`,
        scratch: true,
        updatedAt: 10_000 - i * 100,
        createdAt: 10_000 - i * 100,
      })
    }

    // Locating the globally pinned session itself still targets Pinned (not the project duplicate).
    const pinnedPlan = computeSessionRevealPlan({
      sessionId: 'gp0',
      sessionsById,
      projects: [project],
    })
    expect(pinnedPlan).toEqual({
      ok: true,
      targetSessionId: 'gp0',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: [SIDEBAR_PINNED_GROUP],
      expandParentIds: [],
      showAllRowsKey: null,
    })

    // Locating u4 (pushed to index 5 by gp0) must expand "Show more" in the project folder.
    const truncatedProjectSibling = computeSessionRevealPlan({
      sessionId: 'u4',
      sessionsById,
      projects: [project],
    })
    expect(truncatedProjectSibling.ok && truncatedProjectSibling.showAllRowsKey).toBe(
      '/workspace/alpha',
    )

    // Locating scratch-u4 (pushed to index 5 by scratch-gp0) must expand "Show more" in No project.
    const truncatedScratchSibling = computeSessionRevealPlan({
      sessionId: 'scratch-u4',
      sessionsById,
      projects: [project],
    })
    expect(truncatedScratchSibling.ok && truncatedScratchSibling.showAllRowsKey).toBe(
      noProjectGroupKey(null),
    )
  })

  it('reports status-filtered when hidden by active status filters and bypasses the 5-row limit when matched', () => {
    const project = makeProject({ path: '/workspace/alpha' })
    const sessionsById: Record<string, SessionSummary> = {}
    for (let i = 0; i < SIDEBAR_ROWS_SHOWN + 3; i++) {
      sessionsById[`s${i}`] = makeSession({
        id: `s${i}`,
        updatedAt: 10_000 - i * 100,
        createdAt: 10_000 - i * 100,
        attention: i === SIDEBAR_ROWS_SHOWN + 2 ? 'unread' : 'none',
      })
    }

    expect(
      checkSessionRevealAvailability({
        sessionId: 's0',
        sessionsById,
        projects: [project],
        sessionStatusFilters: ['unread'],
      }),
    ).toBe('status-filtered')

    const matchingDeep = computeSessionRevealPlan({
      sessionId: `s${SIDEBAR_ROWS_SHOWN + 2}`,
      sessionsById,
      projects: [project],
      sessionStatusFilters: ['unread'],
    })
    expect(matchingDeep.ok).toBe(true)
    expect(matchingDeep.ok && matchingDeep.showAllRowsKey).toBeNull()
  })
})

describe('pickPreferredRevealRowIndex', () => {
  it('prefers the row in Pinned rows over Needs you and project duplicates', () => {
    expect(pickPreferredRevealRowIndex([])).toBe(-1)

    // Even when a pinned project folder's duplicate row appears before the Pinned rows list in DOM.
    expect(
      pickPreferredRevealRowIndex([
        { inPinnedRows: false, inNeedsYou: true },
        { inPinnedRows: false, inNeedsYou: false },
        { inPinnedRows: true, inNeedsYou: false },
      ]),
    ).toBe(2)

    // For non-globally-pinned sessions, skips Needs you and chooses the project row.
    expect(
      pickPreferredRevealRowIndex([
        { inPinnedRows: false, inNeedsYou: true },
        { inPinnedRows: false, inNeedsYou: false },
      ]),
    ).toBe(1)

    // Falls back to the first match when only Needs you is mounted.
    expect(pickPreferredRevealRowIndex([{ inPinnedRows: false, inNeedsYou: true }])).toBe(0)
  })
})

describe('applyRevealPlanToViewState', () => {
  it('computes minimal patches and preserves unrelated collapse and expand entries', () => {
    const plan = {
      ok: true as const,
      targetSessionId: 'leaf',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: ['project-group:g1', '/workspace/alpha'],
      expandParentIds: ['root'],
      showAllRowsKey: '/workspace/alpha',
    }

    const patch = applyRevealPlanToViewState(
      {
        collapsedProjects: {
          'project-group:g1': true,
          '/workspace/alpha': true,
          '/workspace/other': true,
        },
        expandedParents: { root: false, unrelated: false },
        allRowsShown: { '/workspace/other': true },
      },
      plan,
    )

    expect(patch).toEqual({
      changed: true,
      collapsedProjects: { '/workspace/other': true },
      expandedParents: { root: true, unrelated: false },
      allRowsShown: { '/workspace/other': true, '/workspace/alpha': true },
    })

    // Re-applying once everything is already open is a no-op.
    const noop = applyRevealPlanToViewState(
      {
        collapsedProjects: patch.collapsedProjects!,
        expandedParents: patch.expandedParents!,
        allRowsShown: patch.allRowsShown!,
      },
      plan,
    )
    expect(noop).toEqual({ changed: false })
  })
})

describe('computeSessionRevealPlan primary-path precedence (#8361)', () => {
  it('reveals sessions under Project B primary path and excludes them from Project A row truncation', () => {
    const projectA = makeProject({
      path: '/data/hdsp-metadata',
      name: 'hdsp-metadata',
      folders: ['/data/hdsp-metadata', '/data/hdsp-agent', '/data/hdsp-ops'],
    })
    const projectB = makeProject({
      path: '/data/hdsp-ops',
      name: 'hdsp-ops',
    })
    const projects = [projectA, projectB]

    // Project A has 4 own sessions (under the 5-row fold threshold); Project B has 4 newer sessions
    // whose path is also listed in Project A's extra folders.
    const sessionsById: Record<string, SessionSummary> = {
      'a-1': makeSession({ id: 'a-1', projectPath: '/data/hdsp-metadata', updatedAt: 400 }),
      'a-2': makeSession({ id: 'a-2', projectPath: '/data/hdsp-agent', updatedAt: 300 }),
      'a-3': makeSession({ id: 'a-3', projectPath: '/data/hdsp-metadata', updatedAt: 200 }),
      'a-4': makeSession({ id: 'a-4', projectPath: '/data/hdsp-metadata', updatedAt: 100 }),
      'b-1': makeSession({ id: 'b-1', projectPath: '/data/hdsp-ops', updatedAt: 900 }),
      'b-2': makeSession({ id: 'b-2', projectPath: '/data/hdsp-ops', updatedAt: 800 }),
      'b-3': makeSession({ id: 'b-3', projectPath: '/data/hdsp-ops', updatedAt: 700 }),
      'b-4': makeSession({ id: 'b-4', projectPath: '/data/hdsp-ops', updatedAt: 600 }),
    }
    const tasks: Record<string, TaskSummary> = {
      'tb-1': makeTask({ id: 'tb-1', projectPath: '/data/hdsp-ops', updatedAt: 950 }),
    }

    // Revealing a session in Project B expands ONLY Project B, not Project A.
    const revealB = computeSessionRevealPlan({
      sessionId: 'b-1',
      sessionsById,
      projects,
      tasks,
    })
    expect(revealB).toEqual({
      ok: true,
      targetSessionId: 'b-1',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: ['/data/hdsp-ops'],
      expandParentIds: [],
      showAllRowsKey: null,
    })

    // Revealing the oldest session in Project A does NOT trigger showAllRowsKey because Project B's
    // sessions and tasks are not counted inside Project A's rows.
    const revealA = computeSessionRevealPlan({
      sessionId: 'a-4',
      sessionsById,
      projects,
      tasks,
    })
    expect(revealA).toEqual({
      ok: true,
      targetSessionId: 'a-4',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: ['/data/hdsp-metadata'],
      expandParentIds: [],
      showAllRowsKey: null,
    })
  })
})

describe('computeSessionRevealPlan with settled sessions (#3439)', () => {
  it('excludes settled sessions from the 5-row active limit and expands expandedSettled when revealing a settled session', () => {
    const project = makeProject({ path: '/workspace/alpha', name: 'Alpha' })
    const sessionsById: Record<string, SessionSummary> = {
      'a-1': makeSession({ id: 'a-1', updatedAt: 500 }),
      'a-2': makeSession({ id: 'a-2', updatedAt: 400 }),
      'a-3': makeSession({ id: 'a-3', updatedAt: 300 }),
      'a-4': makeSession({ id: 'a-4', updatedAt: 200 }),
      'a-5': makeSession({ id: 'a-5', updatedAt: 100 }),
      'settled-1': makeSession({ id: 'settled-1', updatedAt: 600, settledAt: 1_000 }),
      'settled-2': makeSession({ id: 'settled-2', updatedAt: 550, settledAt: 2_000 }),
      'scratch-settled': makeSession({
        id: 'scratch-settled',
        projectPath: '/scratch/s1',
        scratch: true,
        updatedAt: 500,
        settledAt: 3_000,
      }),
    }

    // Active row #5 is not truncated because the 2 settled sessions do not count toward the 5-row limit.
    const activePlan = computeSessionRevealPlan({
      sessionId: 'a-5',
      sessionsById,
      projects: [project],
    })
    expect(activePlan).toEqual({
      ok: true,
      targetSessionId: 'a-5',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: ['/workspace/alpha'],
      expandParentIds: [],
      showAllRowsKey: null,
    })

    // Revealing a settled project session expands the project's trailing settled section.
    const settledPlan = computeSessionRevealPlan({
      sessionId: 'settled-1',
      sessionsById,
      projects: [project],
    })
    expect(settledPlan).toEqual({
      ok: true,
      targetSessionId: 'settled-1',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: ['/workspace/alpha'],
      expandParentIds: [],
      showAllRowsKey: null,
      expandSettledKey: '/workspace/alpha',
    })

    const patch = applyRevealPlanToViewState(
      {
        collapsedProjects: { '/workspace/alpha': true },
        expandedParents: {},
        allRowsShown: {},
        expandedSettled: {},
      },
      settledPlan as Extract<typeof settledPlan, { ok: true }>,
    )
    expect(patch).toEqual({
      changed: true,
      collapsedProjects: {},
      expandedSettled: { '/workspace/alpha': true },
    })

    // Re-applying once already expanded is a no-op.
    expect(
      applyRevealPlanToViewState(
        {
          collapsedProjects: {},
          expandedParents: {},
          allRowsShown: {},
          expandedSettled: { '/workspace/alpha': true },
        },
        settledPlan as Extract<typeof settledPlan, { ok: true }>,
      ),
    ).toEqual({ changed: false })

    // Revealing a settled No-project session expands the No-project settled section.
    const scratchPlan = computeSessionRevealPlan({
      sessionId: 'scratch-settled',
      sessionsById,
      projects: [project],
    })
    expect(scratchPlan).toEqual({
      ok: true,
      targetSessionId: 'scratch-settled',
      resolvedViaParent: false,
      hostId: null,
      expandCollapsedKeys: [noProjectGroupKey(null)],
      expandParentIds: [],
      showAllRowsKey: null,
      expandSettledKey: noProjectGroupKey(null),
    })

    // Status filters hide settled sessions consistently.
    expect(
      computeSessionRevealPlan({
        sessionId: 'settled-1',
        sessionsById,
        projects: [project],
        sessionStatusFilters: ['unread'],
      }),
    ).toEqual({ ok: false, reason: 'status-filtered' })
  })
})
