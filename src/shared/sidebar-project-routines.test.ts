import { describe, expect, it } from 'vitest'
import type { Project } from './agent-host'
import enRoutines from './locales/en/routines.json'
import enSidebar from './locales/en/sidebar.json'
import zhRoutines from './locales/zh-CN/routines.json'
import zhSidebar from './locales/zh-CN/sidebar.json'
import {
  DEFAULT_KEPT_RUN_SESSIONS,
  DEFAULT_SCHEDULE,
  DEFAULT_SCOPE,
  DEFAULT_TIME_LIMIT,
  type RoutineRun,
  type RoutineView,
} from './routines'
import {
  collectProjectRoutinesFoldedSignals,
  collectScopedProjectRoutineSignals,
  compareProjectRoutines,
  findRoutineProject,
  isBotOwnedRoutine,
  resolveProjectRoutineClickTarget,
  resolveProjectRoutineEndSignal,
  selectProjectRoutines,
  selectProjectsRoutines,
} from './sidebar-project-routines'

const HOST_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const HOST_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

const LOCAL_ALPHA = '/Users/dev/alpha'
const LOCAL_BETA = '/Users/dev/beta'
const HOST_A_ALPHA = `kettu-host:${HOST_A}:/srv/alpha`
const HOST_B_ALPHA = `kettu-host:${HOST_B}:/srv/alpha`

function makeProject(path: string, name: string): Project {
  return {
    path,
    name,
    missing: false,
    lastOpenedAt: 1000,
    pinnedAt: null,
  }
}

function makeRun(overrides: Partial<RoutineRun> = {}): RoutineRun {
  return {
    id: 'run-1',
    routineId: 'r-000000000001',
    trigger: 'schedule',
    scheduledFor: 1000,
    count: 1,
    status: 'succeeded',
    reason: null,
    sessionId: 'sess-run-1',
    startedAt: 1000,
    endedAt: 2000,
    workingMs: 1000,
    stopReason: 'end_turn',
    error: null,
    output: null,
    usage: null,
    changedFiles: [],
    seen: true,
    ...overrides,
  }
}

function makeRoutine(overrides: Partial<RoutineView> = {}): RoutineView {
  return {
    id: 'r-000000000001',
    name: 'Nightly sweep',
    prompt: 'Run tests',
    agentId: 'claude-code',
    projectPath: LOCAL_ALPHA,
    options: [],
    trigger: { kind: 'schedule', schedule: DEFAULT_SCHEDULE },
    scope: DEFAULT_SCOPE,
    timeLimitMinutes: DEFAULT_TIME_LIMIT,
    keptRunSessions: DEFAULT_KEPT_RUN_SESSIONS,
    enabled: true,
    createdAt: 1000,
    updatedAt: 2000,
    checkedThrough: 2000,
    state: 'on',
    nextRunAt: 3000,
    pause: null,
    activeRun: null,
    lastRun: null,
    unseen: { failed: 0, ended: 0 },
    runs: 0,
    sessions: 0,
    ...overrides,
  }
}

describe('project routine filtering, Bot exclusion, and name ordering (#6326)', () => {
  const localAlpha = makeProject(LOCAL_ALPHA, 'Alpha')
  const localBeta = makeProject(LOCAL_BETA, 'Beta')
  const remoteAlphaA = makeProject(HOST_A_ALPHA, 'Alpha (A)')
  const remoteAlphaB = makeProject(HOST_B_ALPHA, 'Alpha (B)')
  const allProjects = [localAlpha, localBeta, remoteAlphaA, remoteAlphaB]

  it('filters standalone routines matching routineProject() and excludes Bot-owned and scratch routines', () => {
    const rAlphaZ = makeRoutine({
      id: 'r-000000000001',
      name: 'Zeta check',
      projectPath: LOCAL_ALPHA,
    })
    const rAlphaA = makeRoutine({
      id: 'r-000000000002',
      name: 'Alpha audit',
      projectPath: LOCAL_ALPHA,
    })
    const rAlpha2 = makeRoutine({ id: 'r-000000000003', name: 'Check 2', projectPath: LOCAL_ALPHA })
    const rAlpha10 = makeRoutine({
      id: 'r-000000000004',
      name: 'Check 10',
      projectPath: LOCAL_ALPHA,
    })
    const rBotLocal = makeRoutine({
      id: 'r-000000000005',
      name: 'Bot-owned alpha routine',
      projectPath: LOCAL_ALPHA,
      botId: 'bot-1',
    })
    const rBotRemote = makeRoutine({
      id: 'r-000000000006',
      name: 'Bot-owned remote routine',
      projectPath: HOST_A_ALPHA,
      botId: `kettu-host:${HOST_A}:bot-1`,
    })
    const rScratch = makeRoutine({
      id: 'r-000000000007',
      name: 'No project job',
      projectPath: null,
    })
    const rOtherProject = makeRoutine({
      id: 'r-000000000008',
      name: 'Beta job',
      projectPath: LOCAL_BETA,
    })
    const rUnregistered = makeRoutine({
      id: 'r-000000000009',
      name: 'Unregistered path',
      projectPath: '/Users/dev/unknown',
    })

    const byId = Object.fromEntries(
      [
        rAlphaZ,
        rAlphaA,
        rAlpha2,
        rAlpha10,
        rBotLocal,
        rBotRemote,
        rScratch,
        rOtherProject,
        rUnregistered,
      ].map((r) => [r.id, r]),
    )
    const order = Object.keys(byId)

    expect(isBotOwnedRoutine(rBotLocal)).toBe(true)
    expect(isBotOwnedRoutine(rBotRemote)).toBe(true)
    expect(isBotOwnedRoutine(makeRoutine({ botId: '   ' }))).toBe(false)
    expect(isBotOwnedRoutine(rAlphaA)).toBe(false)
    expect(findRoutineProject(rAlphaA, allProjects)?.path).toBe(LOCAL_ALPHA)
    expect(findRoutineProject(rScratch, allProjects)).toBeNull()
    expect(findRoutineProject(rUnregistered, allProjects)).toBeNull()

    const alphaRoutines = selectProjectRoutines(order, byId, localAlpha, allProjects, {
      locale: 'en',
    })
    expect(alphaRoutines.map((r) => r.id)).toEqual([
      rAlphaA.id,
      rAlpha2.id,
      rAlpha10.id,
      rAlphaZ.id,
    ])

    // No project folder (null) never lists scratch or project routines.
    expect(selectProjectRoutines(order, byId, null, allProjects)).toEqual([])
  })

  it('orders routines deterministically by trimmed name and falls back to ID on ties or blank names', () => {
    const a = makeRoutine({ id: 'r-00000000000b', name: 'Same name' })
    const b = makeRoutine({ id: 'r-00000000000a', name: 'same name' })
    const blank = makeRoutine({ id: 'r-000000000001', name: '   ' })

    expect([a, b].sort((x, y) => compareProjectRoutines(x, y, 'en')).map((r) => r.id)).toEqual([
      'r-00000000000a',
      'r-00000000000b',
    ])
    expect(compareProjectRoutines(blank, blank, 'en')).toBe(0)
  })

  it('isolates routines by host in multi-host mode and honors window host filters', () => {
    const rLocal = makeRoutine({ id: 'r-local', name: 'Local job', projectPath: LOCAL_ALPHA })
    const rHostA = makeRoutine({ id: 'r-host-a', name: 'Host A job', projectPath: HOST_A_ALPHA })
    const rHostB = makeRoutine({ id: 'r-host-b', name: 'Host B job', projectPath: HOST_B_ALPHA })
    const rHostABot = makeRoutine({
      id: 'r-host-a-bot',
      name: 'Host A bot job',
      projectPath: HOST_A_ALPHA,
      botId: `kettu-host:${HOST_A}:bot-9`,
    })
    const hostMap: Record<string, string | null> = {
      'r-local': null,
      'r-host-a': HOST_A,
      'r-host-b': HOST_B,
      'r-host-a-bot': HOST_A,
    }
    const hostOfRoutine = (id: string) => hostMap[id] ?? null
    const byId = {
      [rLocal.id]: rLocal,
      [rHostA.id]: rHostA,
      [rHostB.id]: rHostB,
      [rHostABot.id]: rHostABot,
    }
    const order = Object.keys(byId)

    // Each host project receives only its own host's standalone routines.
    expect(
      selectProjectRoutines(order, byId, localAlpha, allProjects, { hostOfRoutine }).map(
        (r) => r.id,
      ),
    ).toEqual(['r-local'])
    expect(
      selectProjectRoutines(order, byId, remoteAlphaA, allProjects, { hostOfRoutine }).map(
        (r) => r.id,
      ),
    ).toEqual(['r-host-a'])
    expect(
      selectProjectRoutines(order, byId, remoteAlphaB, allProjects, { hostOfRoutine }).map(
        (r) => r.id,
      ),
    ).toEqual(['r-host-b'])

    // Filtering out Host A hides Host A's routines from Host A's project folder.
    expect(
      selectProjectRoutines(order, byId, remoteAlphaA, allProjects, {
        hostOfRoutine,
        showsHost: (hostId) => hostId !== HOST_A,
      }),
    ).toEqual([])

    // Rejects mismatched host ownership even if routine.projectPath points at another host's path.
    const spoofed = makeRoutine({ id: 'r-spoof', name: 'Spoofed', projectPath: LOCAL_ALPHA })
    expect(
      selectProjectRoutines(['r-spoof'], { 'r-spoof': spoofed }, localAlpha, allProjects, {
        hostOfRoutine: () => HOST_A,
      }),
    ).toEqual([])

    // selectProjectsRoutines aggregates across multiple projects while keeping Bot & host boundaries.
    expect(
      selectProjectsRoutines(order, byId, [localAlpha, remoteAlphaA], allProjects, {
        hostOfRoutine,
      }).map((r) => r.id),
    ).toEqual(['r-local', 'r-host-a'])
  })
})

describe('project routine row end-slot signals (#6326)', () => {
  it('maps waiting, running/starting, and unseen failure signals with priority and suppresses unread/idle/away', () => {
    expect(
      resolveProjectRoutineEndSignal(
        makeRoutine({
          activeRun: makeRun({ status: 'waiting' }),
          unseen: { failed: 1, ended: 1 },
        }),
      ),
    ).toEqual({ kind: 'waiting', count: 1 })

    expect(
      resolveProjectRoutineEndSignal(
        makeRoutine({
          activeRun: makeRun({ status: 'running' }),
          unseen: { failed: 1, ended: 1 },
        }),
      ),
    ).toEqual({ kind: 'running', count: 1 })

    expect(
      resolveProjectRoutineEndSignal(
        makeRoutine({
          activeRun: makeRun({ status: 'starting' }),
        }),
      ),
    ).toEqual({ kind: 'running', count: 1 })

    expect(
      resolveProjectRoutineEndSignal(
        makeRoutine({
          activeRun: null,
          unseen: { failed: 1, ended: 1 },
        }),
      ),
    ).toEqual({ kind: 'failed' })

    // Queued run or unseen ended (non-failed) leaves end slot empty per spec.
    expect(
      resolveProjectRoutineEndSignal(
        makeRoutine({
          activeRun: makeRun({ status: 'queued', sessionId: null }),
          unseen: { failed: 0, ended: 2 },
        }),
      ),
    ).toBeNull()

    expect(resolveProjectRoutineEndSignal(makeRoutine())).toBeNull()

    // Offline host suppresses all live signals.
    expect(
      resolveProjectRoutineEndSignal(
        makeRoutine({
          activeRun: makeRun({ status: 'waiting' }),
          unseen: { failed: 1, ended: 1 },
        }),
        { away: true },
      ),
    ).toBeNull()
  })
})

describe('project routine click target resolution (#6326)', () => {
  it('prefers activeRun session over lastRun session, and falls back to routine page when neither has a session', () => {
    const active = makeRun({ id: 'run-active', status: 'running', sessionId: 'sess-active' })
    const last = makeRun({ id: 'run-last', status: 'succeeded', sessionId: 'sess-last' })

    expect(
      resolveProjectRoutineClickTarget(makeRoutine({ activeRun: active, lastRun: last })),
    ).toEqual({
      kind: 'active-run',
      routineId: 'r-000000000001',
      runId: 'run-active',
      sessionId: 'sess-active',
    })

    // Queued active run without a session falls through to lastRun's session.
    expect(
      resolveProjectRoutineClickTarget(
        makeRoutine({
          activeRun: makeRun({ id: 'run-queued', status: 'queued', sessionId: null }),
          lastRun: last,
        }),
      ),
    ).toEqual({
      kind: 'last-run',
      routineId: 'r-000000000001',
      runId: 'run-last',
      sessionId: 'sess-last',
    })

    // No active run -> opens lastRun session.
    expect(resolveProjectRoutineClickTarget(makeRoutine({ lastRun: last }))).toEqual({
      kind: 'last-run',
      routineId: 'r-000000000001',
      runId: 'run-last',
      sessionId: 'sess-last',
    })

    // Never run, or last run had no session (skipped / purged) -> opens routine page.
    expect(resolveProjectRoutineClickTarget(makeRoutine())).toEqual({
      kind: 'routine-page',
      routineId: 'r-000000000001',
    })
    expect(
      resolveProjectRoutineClickTarget(
        makeRoutine({ lastRun: makeRun({ status: 'skipped', sessionId: null }) }),
      ),
    ).toEqual({
      kind: 'routine-page',
      routineId: 'r-000000000001',
    })
  })

  it('opens cached run session when offline and falls back to routine page when uncached', () => {
    const last = makeRun({ id: 'run-last', sessionId: 'sess-cached' })
    const routine = makeRoutine({ lastRun: last })

    expect(
      resolveProjectRoutineClickTarget(routine, {
        away: true,
        hasSession: (id) => id === 'sess-cached',
      }),
    ).toEqual({
      kind: 'last-run',
      routineId: routine.id,
      runId: 'run-last',
      sessionId: 'sess-cached',
    })

    expect(
      resolveProjectRoutineClickTarget(routine, {
        away: true,
        hasSession: () => false,
      }),
    ).toEqual({
      kind: 'routine-page',
      routineId: routine.id,
    })
  })

  it('defines matching project routine labels in en and zh-CN locales', () => {
    expect(enSidebar.project.menu.newRoutine).toBe('New routine')
    expect(zhSidebar.project.menu.newRoutine).toBe('新建定时任务')
    expect(enSidebar.routine.off).toBe('Off')
    expect(zhSidebar.routine.off).toBe('已关闭')
    expect(enSidebar.routine.open).toBe('Open routine')
    expect(zhSidebar.routine.open).toBe('打开定时任务')
    expect(enRoutines.routine.runNow).toBe('Run now')
    expect(zhRoutines.routine.runNow).toBe('立即运行')
    expect(enRoutines.menu.viewLastRun).toBe('View last run')
    expect(zhRoutines.menu.viewLastRun).toBe('查看上次运行')
  })
})

describe('folded Activity-panel header routine signals (#8325)', () => {
  const localUnpinned = makeProject(LOCAL_ALPHA, 'Alpha')
  const localPinned: Project = { ...makeProject(LOCAL_BETA, 'Beta'), pinnedAt: 2000 }
  const localArchived: Project = {
    ...makeProject('/Users/dev/archived', 'Archived'),
    archivedAt: 3000,
  }
  const remoteHostA = makeProject(HOST_A_ALPHA, 'Alpha (A)')
  const remoteHostAPinned: Project = {
    ...makeProject(`kettu-host:${HOST_A}:/srv/beta`, 'Beta (A)'),
    pinnedAt: 2500,
  }
  const remoteHostB = makeProject(HOST_B_ALPHA, 'Alpha (B)')
  const allProjects = [
    localUnpinned,
    localPinned,
    localArchived,
    remoteHostA,
    remoteHostAPinned,
    remoteHostB,
  ]
  const activeProjectsList = allProjects.filter((p) => p.archivedAt == null)

  it('maps individual routine run statuses to folded header waiting/running signals', () => {
    expect(collectProjectRoutinesFoldedSignals([])).toEqual({
      hasWaiting: false,
      hasRunning: false,
    })
    expect(
      collectProjectRoutinesFoldedSignals([
        makeRoutine({ activeRun: makeRun({ status: 'running' }) }),
      ]),
    ).toEqual({ hasWaiting: false, hasRunning: true })
    expect(
      collectProjectRoutinesFoldedSignals([
        makeRoutine({ activeRun: makeRun({ status: 'starting' }) }),
      ]),
    ).toEqual({ hasWaiting: false, hasRunning: true })
    expect(
      collectProjectRoutinesFoldedSignals([
        makeRoutine({ activeRun: makeRun({ status: 'waiting' }) }),
      ]),
    ).toEqual({ hasWaiting: true, hasRunning: false })
    expect(
      collectProjectRoutinesFoldedSignals([
        makeRoutine({ id: 'r-000000000001', activeRun: makeRun({ status: 'waiting' }) }),
        makeRoutine({ id: 'r-000000000002', activeRun: makeRun({ status: 'running' }) }),
      ]),
    ).toEqual({ hasWaiting: true, hasRunning: true })
    // Idle, queued, and unseen historical failures/completions do not trigger live header signals.
    expect(
      collectProjectRoutinesFoldedSignals([
        makeRoutine({
          id: 'r-000000000001',
          activeRun: null,
          unseen: { failed: 2, ended: 3 },
        }),
        makeRoutine({
          id: 'r-000000000002',
          activeRun: makeRun({ status: 'queued', sessionId: null }),
        }),
      ]),
    ).toEqual({ hasWaiting: false, hasRunning: false })
  })

  it('aggregates running, waiting, and idle routines in folded Projects and respects pinScope', () => {
    const runningUnpinned = makeRoutine({
      id: 'r-000000000001',
      projectPath: localUnpinned.path,
      activeRun: makeRun({ status: 'running' }),
    })
    const waitingPinned = makeRoutine({
      id: 'r-000000000002',
      projectPath: localPinned.path,
      activeRun: makeRun({ status: 'waiting' }),
    })
    const idleUnpinned = makeRoutine({
      id: 'r-000000000003',
      projectPath: localUnpinned.path,
      activeRun: null,
    })
    const byId = {
      [runningUnpinned.id]: runningUnpinned,
      [waitingPinned.id]: waitingPinned,
      [idleUnpinned.id]: idleUnpinned,
    }
    const order = Object.keys(byId)

    // Folded Projects with includePins: false (top-level Pinned active) sees only unpinned projects.
    expect(
      collectScopedProjectRoutineSignals({
        order,
        byId,
        projects: activeProjectsList,
        allProjects,
        hosts: [null],
        pinScope: 'unpinned',
      }),
    ).toEqual({ hasWaiting: false, hasRunning: true })

    // Folded Projects with includePins: true (per-host pins) sees both pinned and unpinned projects.
    expect(
      collectScopedProjectRoutineSignals({
        order,
        byId,
        projects: activeProjectsList,
        allProjects,
        hosts: [null],
        pinScope: 'all',
      }),
    ).toEqual({ hasWaiting: true, hasRunning: true })

    // Folded top-level Pinned view sees only pinned projects.
    expect(
      collectScopedProjectRoutineSignals({
        order,
        byId,
        projects: activeProjectsList,
        allProjects,
        hosts: [null],
        pinScope: 'pinned',
      }),
    ).toEqual({ hasWaiting: true, hasRunning: false })

    // Idle-only routines produce no folded header signal.
    expect(
      collectScopedProjectRoutineSignals({
        order: [idleUnpinned.id],
        byId: { [idleUnpinned.id]: idleUnpinned },
        projects: activeProjectsList,
        allProjects,
        hosts: [null],
        pinScope: 'all',
      }),
    ).toEqual({ hasWaiting: false, hasRunning: false })
  })

  it('respects host inclusion, away suppression, and host-ownership matching', () => {
    const rHostA = makeRoutine({
      id: 'r-host-a',
      projectPath: remoteHostA.path,
      activeRun: makeRun({ status: 'running' }),
    })
    const rHostAPinned = makeRoutine({
      id: 'r-host-a-pinned',
      projectPath: remoteHostAPinned.path,
      activeRun: makeRun({ status: 'waiting' }),
    })
    const rHostB = makeRoutine({
      id: 'r-host-b',
      projectPath: remoteHostB.path,
      activeRun: makeRun({ status: 'waiting' }),
    })
    const rSpoofed = makeRoutine({
      id: 'r-spoofed',
      projectPath: localUnpinned.path,
      activeRun: makeRun({ status: 'waiting' }),
    })
    const hostMap: Record<string, string | null> = {
      'r-host-a': HOST_A,
      'r-host-a-pinned': HOST_A,
      'r-host-b': HOST_B,
      'r-spoofed': HOST_A,
    }
    const hostOfRoutine = (id: string) => hostMap[id] ?? null

    // Online HOST_A included in hosts surfaces its unpinned running routine in Projects.
    expect(
      collectScopedProjectRoutineSignals({
        order: ['r-host-a', 'r-host-b'],
        byId: { 'r-host-a': rHostA, 'r-host-b': rHostB },
        projects: activeProjectsList,
        allProjects,
        hosts: [null, HOST_A],
        away: [],
        pinScope: 'unpinned',
        hostOfRoutine,
      }),
    ).toEqual({ hasWaiting: false, hasRunning: true })

    // Away HOST_A suppresses its cached running/waiting routines in both Projects and Pinned.
    expect(
      collectScopedProjectRoutineSignals({
        order: ['r-host-a', 'r-host-a-pinned'],
        byId: { 'r-host-a': rHostA, 'r-host-a-pinned': rHostAPinned },
        projects: activeProjectsList,
        allProjects,
        hosts: [null, HOST_A],
        away: [HOST_A],
        pinScope: 'all',
        hostOfRoutine,
      }),
    ).toEqual({ hasWaiting: false, hasRunning: false })
    expect(
      collectScopedProjectRoutineSignals({
        order: ['r-host-a-pinned'],
        byId: { 'r-host-a-pinned': rHostAPinned },
        projects: activeProjectsList,
        allProjects,
        hosts: [null, HOST_A],
        away: [HOST_A],
        pinScope: 'pinned',
        hostOfRoutine,
      }),
    ).toEqual({ hasWaiting: false, hasRunning: false })

    // Online HOST_A pinned project routine surfaces in folded Pinned view.
    expect(
      collectScopedProjectRoutineSignals({
        order: ['r-host-a-pinned'],
        byId: { 'r-host-a-pinned': rHostAPinned },
        projects: activeProjectsList,
        allProjects,
        hosts: [null, HOST_A],
        away: [],
        pinScope: 'pinned',
        hostOfRoutine,
      }),
    ).toEqual({ hasWaiting: true, hasRunning: false })

    // Excluded host (HOST_B not in hosts) never contributes.
    expect(
      collectScopedProjectRoutineSignals({
        order: ['r-host-b'],
        byId: { 'r-host-b': rHostB },
        projects: activeProjectsList,
        allProjects,
        hosts: [null, HOST_A],
        pinScope: 'all',
        hostOfRoutine,
      }),
    ).toEqual({ hasWaiting: false, hasRunning: false })

    // Mismatched hostOfRoutine targeting a local project path is rejected.
    expect(
      collectScopedProjectRoutineSignals({
        order: ['r-spoofed'],
        byId: { 'r-spoofed': rSpoofed },
        projects: activeProjectsList,
        allProjects,
        hosts: [null, HOST_A],
        pinScope: 'all',
        hostOfRoutine,
      }),
    ).toEqual({ hasWaiting: false, hasRunning: false })
  })

  it('excludes Bot-owned, scratch, unregistered, and archived-project routines', () => {
    const rBotUnpinned = makeRoutine({
      id: 'r-bot-unpinned',
      projectPath: localUnpinned.path,
      botId: 'bot-1',
      activeRun: makeRun({ status: 'waiting' }),
    })
    const rBotPinned = makeRoutine({
      id: 'r-bot-pinned',
      projectPath: localPinned.path,
      botId: 'bot-2',
      activeRun: makeRun({ status: 'running' }),
    })
    const rScratch = makeRoutine({
      id: 'r-scratch',
      projectPath: null,
      activeRun: makeRun({ status: 'waiting' }),
    })
    const rUnregistered = makeRoutine({
      id: 'r-unregistered',
      projectPath: '/Users/dev/unknown',
      activeRun: makeRun({ status: 'running' }),
    })
    const rArchived = makeRoutine({
      id: 'r-archived',
      projectPath: localArchived.path,
      activeRun: makeRun({ status: 'waiting' }),
    })
    const byId = {
      [rBotUnpinned.id]: rBotUnpinned,
      [rBotPinned.id]: rBotPinned,
      [rScratch.id]: rScratch,
      [rUnregistered.id]: rUnregistered,
      [rArchived.id]: rArchived,
    }
    const order = Object.keys(byId)

    // Excluded even if callers pass allProjects (including archived projects) directly.
    for (const pinScope of ['all', 'unpinned', 'pinned'] as const) {
      expect(
        collectScopedProjectRoutineSignals({
          order,
          byId,
          projects: allProjects,
          allProjects,
          hosts: [null],
          pinScope,
        }),
      ).toEqual({ hasWaiting: false, hasRunning: false })
    }

    // Whitespace-only botId is treated as a standalone project routine, matching project rows.
    const rBlankBot = makeRoutine({
      id: 'r-blank-bot',
      projectPath: localUnpinned.path,
      botId: '   ',
      activeRun: makeRun({ status: 'starting' }),
    })
    expect(
      collectScopedProjectRoutineSignals({
        order: [rBlankBot.id],
        byId: { [rBlankBot.id]: rBlankBot },
        projects: activeProjectsList,
        allProjects,
        hosts: [null],
        pinScope: 'unpinned',
      }),
    ).toEqual({ hasWaiting: false, hasRunning: true })
  })
})
