// Unit tests for Bot work hold release, cut-off resume recovery, deferred undelivered worktree
// cleanup, superseded request cleanup, and startup/on-view reconciliation (#5864).

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS, type BotRequest, type BotWorkSessionState } from '@shared/bots'
import type { AgentId } from '@shared/agents'
import type { Routine, RoutineRun } from '@shared/routines'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { FromSession, UserContent } from '@shared/thread'
import { BotManager, type BotManagerDeps, type BotSessionBridge } from './manager'

function makeHostSettings(): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: {},
    addedAgents: [],
    disabledAgents: [],
    proxy: { mode: 'environment' },
    git: { ...DEFAULT_SETTINGS.git },
    mcp: { kettu: { off: [] } },
    marketplace: { mcp: [], skills: [] },
    startModes: {},
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    bots: { maxConcurrent: 6, allowAgentHandoff: true },
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: 'claude-code',
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

function fakeAgent(id: AgentId, name: string): ReturnType<BotManagerDeps['agents']>[number] {
  return {
    id,
    name,
    shortName: name,
    category: 'cli',
    state: 'ready',
    installed: true,
    authenticated: true,
    kettuServer: { runs: true, ready: true },
    capabilities: { mcp: true, mcpHttp: true, resumeSession: true, forkSession: false },
    version: '1.0.0',
    message: null,
  } as unknown as ReturnType<BotManagerDeps['agents']>[number]
}

function createFakeBridge() {
  let seq = 1
  const mainSessions = new Map<string, { botId: string; nonEmpty: boolean }>()
  const workStates = new Map<string, BotWorkSessionState>()
  const holdReasons = new Map<string, string>()
  const runningSessions = new Set<string>()
  const repliesBySession = new Map<string, string | null>()
  const removedWorktrees: Array<{ sessionId: string; why: 'merged' | 'discarded' }> = []
  const refreshReleases: string[] = []
  const sent: Array<{ sessionId: string; text: string; kettu?: true; from?: FromSession }> = []
  const reports: Array<{ sessionId: string; text: string; from: FromSession }> = []
  const stopped: string[] = []
  const archived: string[] = []
  const resolvedWorkAutoInbox: Array<{
    sessionIds: readonly string[]
    options?: { label: string; outcome: string }
  }> = []
  let nextWorktreeResult: 'removed' | 'merged_kept' | 'kept' | 'gone' = 'removed'

  const bridge: BotSessionBridge = {
    createMainSession: vi.fn(async ({ bot }) => {
      const sessionId = `main-${seq++}`
      mainSessions.set(sessionId, { botId: bot.id, nonEmpty: false })
      return { sessionId }
    }),
    createWorkSession: vi.fn(async () => {
      const sessionId = `work-${seq++}`
      return { sessionId, branch: `bot/${sessionId}` }
    }),
    sendMessage: vi.fn(async (sessionId, content: readonly UserContent[], options) => {
      const text = content.map((c) => (c.type === 'text' ? (c.text ?? '') : '')).join('\n')
      sent.push({
        sessionId,
        text,
        ...(options?.kettu ? { kettu: true as const } : {}),
        ...(options?.from ? { from: options.from } : {}),
      })
      const main = mainSessions.get(sessionId)
      if (main) main.nonEmpty = true
    }),
    deliverReport: vi.fn(async (sessionId, text, from) => {
      reports.push({ sessionId, text, from })
      return true
    }),
    readLatestReply: vi.fn(async (sessionId) =>
      repliesBySession.has(sessionId) ? repliesBySession.get(sessionId)! : 'Work completed.',
    ),
    archiveSession: vi.fn(async (sessionId) => {
      archived.push(sessionId)
    }),
    resolveWorkAutoInbox: vi.fn((sessionIds, options) => {
      resolvedWorkAutoInbox.push({ sessionIds: [...sessionIds], options })
    }),
    deleteSession: vi.fn(async () => {}),
    stopSession: vi.fn(async (sessionId) => {
      stopped.push(sessionId)
    }),
    refreshRelease: vi.fn((sessionId) => {
      refreshReleases.push(sessionId)
    }),
    sessionHoldReason: vi.fn((sessionId) => holdReasons.get(sessionId) ?? null),
    isSessionRunning: vi.fn((sessionId) => runningSessions.has(sessionId)),
    isSessionWaiting: vi.fn(() => false),
    workState: vi.fn((sessionId) => workStates.get(sessionId) ?? null),
    hasActiveMainSession: vi.fn((sessionId, botId) => mainSessions.get(sessionId)?.botId === botId),
    isBotMainNonEmpty: vi.fn((sessionId) => mainSessions.get(sessionId)?.nonEmpty ?? false),
    countBotWorkSessions: vi.fn(() => 0),
    countBotMainSessions: vi.fn(() => 1),
    countWorkingSessions: vi.fn(() => runningSessions.size),
    removeBotWorktree: vi.fn(async (sessionId, why) => {
      removedWorktrees.push({ sessionId, why })
      return nextWorktreeResult
    }),
    upsertReceiptJob: vi.fn(() => {}),
    upsertRequestCard: vi.fn(async () => {}),
    addHandoffEntry: vi.fn(() => `handoff-entry-${seq++}`),
    updateHandoffEntry: vi.fn(() => {}),
    deleteBotSessions: vi.fn(async () => []),
  }

  return {
    bridge,
    mainSessions,
    workStates,
    holdReasons,
    runningSessions,
    repliesBySession,
    removedWorktrees,
    refreshReleases,
    sent,
    reports,
    stopped,
    archived,
    resolvedWorkAutoInbox,
    setWorktreeResult(result: 'removed' | 'merged_kept' | 'kept' | 'gone') {
      nextWorktreeResult = result
    },
  }
}

describe('Bot work hold release and reconciliation (#5864)', () => {
  let tmpDir: string
  let clock: number
  let fake: ReturnType<typeof createFakeBridge>
  let logs: Array<{ level: string; message: string }>
  const managers: BotManager[] = []

  function makeManager(): BotManager {
    const made = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [
        fakeAgent('antigravity', 'Antigravity'),
        fakeAgent('claude-code', 'Claude Code'),
      ],
      sessions: fake.bridge,
      emit: () => {},
      log: (level, message) => {
        logs.push({ level, message })
      },
      now: () => clock,
      reportDebounceMs: 10,
    })
    managers.push(made)
    return made
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-5864-'))
    clock = 1_765_000_000_000
    fake = createFakeBridge()
    logs = []
  })

  afterEach(async () => {
    for (const made of managers.splice(0)) await made.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('retries skipped request-failed worktree cleanup once idle and releases bot work hold after cut-off resume', async () => {
    const first = makeManager()
    await first.load()
    const bot = await first.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'antigravity',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 2 },
    })
    const { sessionId: mainId } = await first.sendMain({ botId: bot.id, text: 'Run work' })

    const req = await first.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Cut-off job',
      prompt: 'Fix tests',
    })
    expect(req.status).toBe('running')
    expect(req.worktree).toBe(true)
    expect(first.hasActiveWorkForMainSession(mainId)).toBe(true)
    await first.dispose()

    // Restart: the work session was interrupted, so startup auto-resumes it.
    clock += 5_000
    fake.workStates.set(req.sessionId!, {
      status: 'closed',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      workPending: false,
      interrupted: { at: clock - 1_000, reason: 'restart' },
    })

    const second = makeManager()
    await second.load()
    await vi.waitFor(() => {
      expect(
        logs.some((l) => l.message.includes(`Bot work ${req.id} was cut off and resumed`)),
      ).toBe(true)
    })

    // Failure arrives while the work session still temporarily reports held (running).
    fake.holdReasons.set(req.sessionId!, 'running')
    fake.refreshReleases.length = 0
    clock += 2_000
    await second.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'failed',
      permissionCount: 0,
      error: 'Agent exited unexpectedly',
      lastTurnEndedAt: clock,
      workPending: false,
    })

    expect(
      logs.some((l) =>
        l.message.includes(
          `Skipped undelivered worktree cleanup for request ${req.id} (session=${req.sessionId}`,
        ),
      ),
    ).toBe(true)
    expect(fake.removedWorktrees).toHaveLength(0)

    // Debounced failure report flushes and releases the main session's bot work hold.
    await vi.waitFor(() => {
      expect(second.hasActiveWorkForMainSession(mainId)).toBe(false)
    })
    expect(fake.refreshReleases).toContain(mainId)

    // Once the work session clears its hold and settles idle, deferred undelivered cleanup succeeds.
    fake.holdReasons.delete(req.sessionId!)
    await second.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'closed',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: clock,
    })
    await vi.waitFor(() => {
      expect(fake.removedWorktrees).toEqual([{ sessionId: req.sessionId!, why: 'merged' }])
    })
    expect(second.hasActiveWorkForMainSession(mainId)).toBe(false)
  })

  it('does not leak bot work hold or concurrency slots for superseded non-terminal attempts', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'antigravity',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 1 },
    })
    const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Retry flow' })

    const firstAttempt = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Flaky task',
      prompt: 'Attempt 1',
    })
    await manager.onLocalSessionUpdate({
      sessionId: firstAttempt.sessionId!,
      status: 'awaiting_permission',
      permissionCount: 1,
      lastTurnEndedAt: null,
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === firstAttempt.id)?.status).toBe(
      'waiting_user',
    )

    // Supersede the waiting_user attempt via retry_of.
    const secondAttempt = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Flaky task',
      prompt: 'Attempt 2',
      retryOf: firstAttempt.id,
    })
    // Wait: maxConcurrent is 1, so because firstAttempt is superseded it must not hold the slot.
    expect(secondAttempt.status).toBe('running')
    expect(manager.hasActiveRequestForWorkSession(firstAttempt.sessionId!)).toBe(false)
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(true)

    // Complete the second attempt; superseded firstAttempt must NOT keep mainId held in bot work.
    fake.refreshReleases.length = 0
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: secondAttempt.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      workPending: false,
    })

    await vi.waitFor(() => {
      expect(manager.hasActiveWorkForMainSession(mainId)).toBe(false)
    })
    expect(fake.refreshReleases).toContain(mainId)
    const view = await manager.get(bot.id)
    expect(view.activeCount).toBe(0)
    expect(view.status).toBe('idle')
  })

  it('self-heals orphaned running work on bots.show and releases bot work hold when session already finished', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'antigravity',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 2 },
    })
    const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Check self-heal' })

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Missed update job',
      prompt: 'Do silent work',
    })
    expect(req.status).toBe('running')
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(true)

    // Simulate a missed session.summary event: underlying session already finished cleanly.
    clock += 3_000
    fake.workStates.set(req.sessionId!, {
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
      workPending: false,
    })

    // Opening the Bot triggers on-view reconciliation, settles the ledger, and releases the hold.
    fake.refreshReleases.length = 0
    await manager.show(bot.id, 'port-1')

    await vi.waitFor(() => {
      expect(manager.hasActiveWorkForMainSession(mainId)).toBe(false)
      expect(fake.refreshReleases).toContain(mainId)
    })
    const settled = (await manager.workOf(bot.id)).find((r) => r.id === req.id)!
    expect(settled.status).toBe('delivered')
    expect((await manager.get(bot.id)).activeCount).toBe(0)
  })

  it('reconciles a local work session whose completion update was dropped while a stop guard was cancelled', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'antigravity',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })
    const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Stop race' })

    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Stop race job',
      prompt: 'Run task',
    })

    // A stop guard suppresses an in-flight completion update, then stop_session fails and cancels.
    const stopId = manager.beginSessionStop({
      callerSessionId: mainId,
      targetHostId: null,
      sessionId: req.sessionId!,
      cascade: false,
    })
    clock += 1_000
    fake.workStates.set(req.sessionId!, {
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
      workPending: false,
    })
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
      workPending: false,
    })
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(true)

    manager.cancelSessionStop(stopId)

    await vi.waitFor(() => {
      expect(manager.hasActiveWorkForMainSession(mainId)).toBe(false)
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)?.status).toBe('delivered')
  })

  it('releases bot work hold immediately when work finishes while paused or when a work session is archived', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'antigravity',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })
    const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Paused finish' })

    const pausedWork = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Job finishing while paused',
      prompt: 'Finish after pause',
    })
    await manager.setPaused(bot.id, true)
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(true)

    fake.refreshReleases.length = 0
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: pausedWork.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      workPending: false,
    })

    // scheduleMainReport returns false when paused, so finishRequest must release mainId directly.
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(false)
    expect(fake.refreshReleases).toContain(mainId)

    // Resume bot, dispatch another job, and archive its underlying work session mid-run.
    await manager.setPaused(bot.id, false)
    const archivedWork = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Archived mid-run job',
      prompt: 'Archive me',
    })
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(true)

    fake.refreshReleases.length = 0
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: archivedWork.sessionId!,
      status: 'closed',
      permissionCount: 0,
      archivedAt: clock,
      workPending: false,
    })

    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(false)
    expect(fake.refreshReleases).toContain(mainId)
    expect((await manager.get(bot.id)).activeCount).toBe(0)
  })

  it('does not let an archived child request block parent folder work from settling and releasing hold', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'antigravity',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })
    const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Folder work' })

    const parent = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'Parent folder job',
      prompt: 'Coordinate project work',
    })
    const child = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      parentSessionId: parent.sessionId!,
      title: 'Child project job',
      prompt: 'Edit code',
    })

    // Parent turn finishes while child is still open -> stays running.
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: parent.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      workPending: false,
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === parent.id)?.status).toBe('running')

    // Child is archived without transitioning to terminal status -> parent must no longer be blocked.
    clock += 1_000
    await manager.archiveRequest(child.id)
    fake.workStates.set(parent.sessionId!, {
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: clock - 1_000,
      lastTurnReason: 'end_turn',
      workPending: false,
    })

    fake.refreshReleases.length = 0
    await manager.show(bot.id, 'port-1')
    await vi.waitFor(() => {
      expect(manager.hasActiveWorkForMainSession(mainId)).toBe(false)
      expect(fake.refreshReleases).toContain(mainId)
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === parent.id)?.status).toBe('delivered')
  })

  it('blocks stale pre-wake ready snapshots via wakeBoundaries until woken folder work enters its next turn (#6051)', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'antigravity',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })
    await manager.sendMain({ botId: bot.id, text: 'Run coordinated folder work' })

    const parent = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'Parent folder work',
      prompt: 'Delegate child and summarize',
    })
    const child = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      parentSessionId: parent.sessionId!,
      title: 'Child project work',
      prompt: 'Apply fix',
    })

    // Parent's initial turn finishes while child is still active.
    const priorParentTurnEndedAt = clock + 1_000
    clock = priorParentTurnEndedAt
    fake.workStates.set(parent.sessionId!, {
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: priorParentTurnEndedAt,
      lastTurnReason: 'end_turn',
      workPending: true,
    })
    await manager.onLocalSessionUpdate({
      sessionId: parent.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: priorParentTurnEndedAt,
      lastTurnReason: 'end_turn',
      workPending: true,
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === parent.id)?.status).toBe('running')

    // Child finishes -> reportToFolderWork wakes parent and sets wakeBoundaries.
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: child.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
      workPending: false,
    })
    expect(fake.reports.some((r) => r.sessionId === parent.sessionId)).toBe(true)

    // Stale pre-wake ready+workPending=false snapshot must NOT settle parent prematurely.
    fake.repliesBySession.set(parent.sessionId!, null)
    await manager.onLocalSessionUpdate({
      sessionId: parent.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: priorParentTurnEndedAt,
      lastTurnReason: 'end_turn',
      workPending: false,
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === parent.id)?.status).toBe('running')

    // Intermediate workPending=true while still ready must also keep wakeBoundaries armed.
    await manager.onLocalSessionUpdate({
      sessionId: parent.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: priorParentTurnEndedAt,
      lastTurnReason: 'end_turn',
      workPending: true,
    })
    await manager.onLocalSessionUpdate({
      sessionId: parent.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: priorParentTurnEndedAt,
      lastTurnReason: 'end_turn',
      workPending: false,
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === parent.id)?.status).toBe('running')

    // Once the woken turn actually enters running and finishes, parent settles with its real summary.
    clock += 500
    await manager.onLocalSessionUpdate({
      sessionId: parent.sessionId!,
      status: 'running',
      permissionCount: 0,
      lastTurnEndedAt: null,
      workPending: false,
    })
    clock += 2_000
    fake.repliesBySession.set(parent.sessionId!, 'Full post-wake summary from parent.')
    await manager.onLocalSessionUpdate({
      sessionId: parent.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
      workPending: false,
    })
    const settled = (await manager.workOf(bot.id)).find((r) => r.id === parent.id)!
    expect(settled.status).toBe('delivered')
    expect(settled.summary).toBe('Full post-wake summary from parent.')
  })

  it('reports settled bot_work sessions for bot_main continuation and clears auto inbox on archiveRequests (#6062)', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'antigravity',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 2 },
    })
    const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Start tasks' })

    const doneReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Finished work',
      prompt: 'Do first task',
    })
    const activeReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Still running work',
      prompt: 'Do second task',
    })

    // Neither work session is settled while running.
    expect(manager.settledWorkSessionsForSession(mainId)).toEqual([])

    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: doneReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
      workPending: false,
    })

    // Once the debounced report flushes to mainId, only the settled work session is eligible.
    await vi.waitFor(() => {
      expect(manager.settledWorkSessionsForSession(mainId)).toEqual([doneReq.sessionId!])
    })
    expect(manager.settledWorkSessionsForSession(mainId)).not.toContain(activeReq.sessionId!)

    // Dismissing the finished request via archiveRequests resolves residual auto inbox items.
    fake.resolvedWorkAutoInbox.length = 0
    await manager.archiveRequests([doneReq.id])
    expect(fake.resolvedWorkAutoInbox).toEqual([
      {
        sessionIds: [doneReq.sessionId!],
        options: { label: 'Archived', outcome: 'Session archived' },
      },
    ])
  })

  it('settles bot_work to failed on turn_failed even when workPending is true, while preserving normal queued turns (#6528, #6051)', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 2 },
    })
    await manager.sendMain({ botId: bot.id, text: 'Run checks' })

    // 1. Normal end_turn with workPending=true must stay running (#6051 invariant).
    const normalReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Normal queued follow-up',
      prompt: 'Run first turn',
    })
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: normalReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
      workPending: true,
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === normalReq.id)?.status).toBe(
      'running',
    )

    // 2. turn_failed with workPending=true (even when lastTurnEndedAt is null) must settle to failed (#6528).
    const failedReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Failed with queued follow-up',
      prompt: 'Run failing turn',
    })
    clock += 1_000
    await manager.onLocalSessionUpdate({
      sessionId: failedReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
      error: 'Upstream stream error',
      lastTurnEndedAt: null,
      lastTurnReason: 'failed',
      workPending: true,
    })
    const settled = (await manager.workOf(bot.id)).find((r) => r.id === failedReq.id)!
    expect(settled.status).toBe('failed')
    expect(settled.error).toBe('Upstream stream error')
    expect(settled.endedAt).not.toBeNull()

    // 3. Reconciling a running request whose workState reports workPending=true + failed also settles it.
    const reconciledReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Reconcile failed with pending',
      prompt: 'Run second failing turn',
    })
    fake.runningSessions.delete(reconciledReq.sessionId!)
    fake.workStates.set(reconciledReq.sessionId!, {
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      lastTurnReason: 'failed',
      workPending: true,
    })
    const reconciled = (await manager.workOf(bot.id)).find((r) => r.id === reconciledReq.id)!
    expect(reconciled.status).toBe('failed')
    expect(reconciled.error).toBe('Turn failed.')
    expect(reconciled.endedAt).not.toBeNull()
  })

  it('keeps a Bot-bound routine running on pre-turn ready (lastTurnEndedAt === null) until its first turn finishes (#6943)', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      grants: [],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 2 },
    })
    await manager.sendMain({ botId: bot.id, text: 'Monitor routines' })

    const makeRoutineRun = (id: string, runId: string, sessionId: string) => {
      const routine: Routine = {
        id,
        name: `Routine ${id}`,
        prompt: 'Write daily digest',
        agentId: 'claude-code',
        projectPath: null,
        botId: bot.id,
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'cron', expression: '35 9 * * *' } },
        scope: { level: 'edit', web: false },
        timeLimitMinutes: 30,
        keptRunSessions: 10,
        enabled: true,
        createdAt: clock,
        updatedAt: clock,
        checkedThrough: clock,
      }
      const run: RoutineRun = {
        id: runId,
        routineId: id,
        trigger: 'schedule',
        scheduledFor: clock,
        count: 1,
        status: 'starting',
        reason: null,
        sessionId,
        startedAt: clock,
        endedAt: null,
        workingMs: 0,
        stopReason: null,
        error: null,
        output: null,
        usage: null,
        changedFiles: [],
        seen: false,
      }
      return { routine, run }
    }

    // 1. Pre-turn ready with lastTurnEndedAt === null must NOT deliver or send an empty report.
    const sessionId = 'routine-session-6943'
    const { routine, run } = makeRoutineRun('r-000000006943', 'run-6943-1', sessionId)
    fake.repliesBySession.set(sessionId, null)
    await manager.recordRoutineRun({
      botId: bot.id,
      routine,
      run,
      sessionId,
      projectPath: '/Users/dev/bot-space',
      scope: routine.scope,
      agentId: routine.agentId,
      workspace: true,
      bot: {
        botId: bot.id,
        role: 'work',
        homeHostId: null,
        requestId: 'req-routine-6943-1',
      },
    })

    await manager.onLocalSessionUpdate({
      sessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: null,
      lastTurnReason: null,
    })
    await new Promise((resolve) => setTimeout(resolve, 30))

    const reports = () => fake.sent.filter((s) => s.kettu && s.text.includes('[Bot work report'))
    const stillRunning = (await manager.workOf(bot.id)).find((r) => r.id === 'req-routine-6943-1')!
    expect(stillRunning.status).toBe('running')
    expect(stillRunning.endedAt).toBeNull()
    expect(stillRunning.summary).toBeNull()
    expect(reports()).toHaveLength(0)

    // Once the first prompt runs and ends with a real turn timestamp, it settles as delivered once.
    await manager.onLocalSessionUpdate({
      sessionId,
      status: 'running',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: null,
      lastTurnReason: null,
    })
    clock += 5_000
    fake.repliesBySession.set(sessionId, 'Daily digest written.')
    await manager.onLocalSessionUpdate({
      sessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() => {
      expect(reports()).toHaveLength(1)
    })

    const delivered = (await manager.workOf(bot.id)).find((r) => r.id === 'req-routine-6943-1')!
    expect(delivered.status).toBe('delivered')
    expect(delivered.summary).toBe('Daily digest written.')
    expect(reports()[0]!.text).toContain('Daily digest written.')

    // 2. Closed without completing any turn still fails, and cancelled still cancels.
    const closedSessionId = 'routine-session-6943-closed'
    const closedFixture = makeRoutineRun('r-000000006944', 'run-6943-2', closedSessionId)
    await manager.recordRoutineRun({
      botId: bot.id,
      routine: closedFixture.routine,
      run: closedFixture.run,
      sessionId: closedSessionId,
      projectPath: '/Users/dev/bot-space',
      scope: closedFixture.routine.scope,
      agentId: closedFixture.routine.agentId,
      workspace: true,
      bot: {
        botId: bot.id,
        role: 'work',
        homeHostId: null,
        requestId: 'req-routine-6943-closed',
      },
    })
    await manager.onLocalSessionUpdate({
      sessionId: closedSessionId,
      status: 'closed',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: null,
      lastTurnReason: null,
    })
    const closedReq = (await manager.workOf(bot.id)).find(
      (r) => r.id === 'req-routine-6943-closed',
    )!
    expect(closedReq.status).toBe('failed')
    expect(closedReq.error).toBe('Work session closed before finishing.')

    const cancelledSessionId = 'routine-session-6943-cancelled'
    const cancelledFixture = makeRoutineRun('r-000000006945', 'run-6943-3', cancelledSessionId)
    await manager.recordRoutineRun({
      botId: bot.id,
      routine: cancelledFixture.routine,
      run: cancelledFixture.run,
      sessionId: cancelledSessionId,
      projectPath: '/Users/dev/bot-space',
      scope: cancelledFixture.routine.scope,
      agentId: cancelledFixture.routine.agentId,
      workspace: true,
      bot: {
        botId: bot.id,
        role: 'work',
        homeHostId: null,
        requestId: 'req-routine-6943-cancelled',
      },
    })
    await manager.onLocalSessionUpdate({
      sessionId: cancelledSessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: null,
      lastTurnReason: 'cancelled',
    })
    const cancelledReq = (await manager.workOf(bot.id)).find(
      (r) => r.id === 'req-routine-6943-cancelled',
    )!
    expect(cancelledReq.status).toBe('cancelled')
  })

  it('resumes all concurrent update-interrupted local Bot work items in their original sessions without demoting any to queued (#7740)', async () => {
    const first = makeManager()
    await first.load()
    const bot = await first.create({
      name: 'Release Bot',
      handle: 'release',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
    })
    await first.sendMain({ botId: bot.id, text: 'Run parallel tasks' })

    const dispatched: BotRequest[] = []
    for (let i = 1; i <= 5; i++) {
      const req = await first.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: `Update task ${i}`,
        prompt: `Work item ${i}`,
      })
      expect(req.status).toBe('running')
      dispatched.push(req)
    }
    const createdBeforeRestart = (fake.bridge.createWorkSession as ReturnType<typeof vi.fn>).mock
      .calls.length
    await first.dispose()

    // Simulate an update restart from 0.1.84 -> 0.1.85 where all 5 running sessions (exceeding
    // DEFAULT_STARTUP_AUTO_RESUME_CONCURRENCY = 2) were recorded as update-interrupted, including
    // background-waiting sessions.
    clock += 5_000
    for (let i = 0; i < dispatched.length; i++) {
      const req = dispatched[i]!
      fake.workStates.set(req.sessionId!, {
        status: 'closed',
        permissionCount: 0,
        error: null,
        lastTurnEndedAt: i >= 3 ? clock - 2_000 : null,
        workPending: false,
        interrupted: {
          at: clock - 1_000,
          reason: 'update',
          fromVersion: '0.1.84',
          ...(i >= 3 ? { waitingBackground: true } : {}),
        },
      })
    }

    fake.sent.length = 0
    const second = makeManager()
    await second.load()

    await vi.waitFor(() => {
      const resumedSessionIds = new Set(fake.sent.map((entry) => entry.sessionId))
      expect(resumedSessionIds.size).toBe(5)
    })

    const after = await second.workOf(bot.id)
    for (const original of dispatched) {
      const current = after.find((r) => r.id === original.id)!
      expect(current.status).toBe('running')
      expect(current.sessionId).toBe(original.sessionId)
      expect(current.cutAt).toBeUndefined()
      expect(current.queuedSince).toBeUndefined()
      expect(current.interruptions).toBeUndefined()
    }
    // No duplicate work sessions were created and zero items were demoted into queued state.
    expect((fake.bridge.createWorkSession as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      createdBeforeRestart,
    )
    expect(after.filter((r) => r.status === 'queued')).toHaveLength(0)
    // Background-waiting sessions received the background resume prompt.
    const bgSent = fake.sent.find((entry) => entry.sessionId === dispatched[3]!.sessionId)
    expect(bgSent?.text).toContain('waiting on background tasks or subagents')
  })

  it('resumes all concurrent update-interrupted remote Bot work items on host_online without demoting to queued or stranding previously interrupted tasks (#7740)', async () => {
    const remoteStates = new Map<string, BotWorkSessionState>()
    const remoteSends: Array<{ hostId: string; sessionId: string; text: string }> = []
    let remoteSeq = 1
    let remoteOnline = true

    const makeRemoteManager = () => {
      const made = new BotManager({
        userDataPath: tmpDir,
        platform: 'darwin',
        hostName: () => 'Mac Studio',
        settings: () => makeHostSettings(),
        projects: () => [],
        agents: () => [fakeAgent('claude-code', 'Claude Code')],
        sessions: fake.bridge,
        remote: async (call) => {
          if (call.kind === 'list_targets') {
            return {
              ok: true,
              data: [
                {
                  hostId: 'win11-31',
                  name: 'win11-31',
                  platform: 'win32',
                  online: remoteOnline,
                  self: false,
                  projects: [{ path: 'C:\\work\\app', name: 'app' }],
                  agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
                  load: { cpuPct: null, memPct: null, workingSessions: 0 },
                },
              ],
            }
          }
          if (call.kind === 'dispatch_session') {
            const sessionId = `remote-work-${remoteSeq++}`
            return { ok: true, data: { sessionId, branch: `bot/${sessionId}` } }
          }
          if (call.kind === 'session_state') {
            if (!remoteOnline) {
              return { ok: false, code: 'offline', message: 'Host win11-31 is offline.' }
            }
            const state = remoteStates.get(call.sessionId)
            return state
              ? { ok: true, data: state }
              : { ok: false, code: 'not_found', message: 'Session not found' }
          }
          if (call.kind === 'send_session') {
            remoteSends.push({
              hostId: call.hostId,
              sessionId: call.sessionId,
              text: call.text,
            })
            return { ok: true, data: null }
          }
          return { ok: true, data: null }
        },
        emit: () => {},
        log: (level, message) => {
          logs.push({ level, message })
        },
        now: () => clock,
        reportDebounceMs: 10,
      })
      managers.push(made)
      return made
    }

    const manager = makeRemoteManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Windows Worker Bot',
      handle: 'winbot',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: 'win11-31', path: 'C:\\work\\app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
    })
    await manager.sendMain({ botId: bot.id, text: 'Dispatch remote tasks' })

    const reqs: BotRequest[] = []
    for (let i = 1; i <= 4; i++) {
      const req = await manager.dispatch({
        botId: bot.id,
        targetHostId: 'win11-31',
        projectPath: 'C:\\work\\app',
        title: `Remote task ${i}`,
        prompt: `Execute remote step ${i}`,
      })
      expect(req.status).toBe('running')
      reqs.push(req)
    }

    // Remote Windows host restarts to update from 0.1.84 -> 0.1.85.
    remoteOnline = false
    clock += 1_000
    await manager.onRemoteEvent({ kind: 'host_offline', hostId: 'win11-31' })

    // Simulate even a skewed remote lastTurnEndedAt and all 4 sessions marked interrupted by update.
    remoteOnline = true
    clock += 2_000
    for (let i = 0; i < reqs.length; i++) {
      remoteStates.set(reqs[i]!.sessionId!, {
        status: 'closed',
        permissionCount: 0,
        error: null,
        lastTurnEndedAt: i % 2 === 0 ? null : clock + 5_000,
        workPending: false,
        interrupted: {
          at: clock - 500,
          reason: 'update',
          fromVersion: '0.1.84',
          ...(i % 2 === 1 ? { waitingBackground: true } : {}),
        },
      })
    }

    await manager.onRemoteEvent({
      kind: 'host_online',
      hostId: 'win11-31',
      hostName: 'win11-31',
    })

    const afterFirstUpdate = await manager.workOf(bot.id)
    expect(remoteSends).toHaveLength(4)
    for (const original of reqs) {
      const current = afterFirstUpdate.find((r) => r.id === original.id)!
      expect(current.status).toBe('running')
      expect(current.sessionId).toBe(original.sessionId)
      expect(current.cutAt).toBeUndefined()
    }
    expect(afterFirstUpdate.filter((r) => r.status === 'queued')).toHaveLength(0)

    // A second update restart in a row still resumes in the original sessions instead of
    // escalating to waiting_user.
    remoteOnline = false
    clock += 1_000
    await manager.onRemoteEvent({ kind: 'host_offline', hostId: 'win11-31' })
    remoteOnline = true
    clock += 2_000
    await manager.onRemoteEvent({
      kind: 'host_online',
      hostId: 'win11-31',
      hostName: 'win11-31',
    })

    const afterSecondUpdate = await manager.workOf(bot.id)
    expect(remoteSends).toHaveLength(8)
    for (const original of reqs) {
      const current = afterSecondUpdate.find((r) => r.id === original.id)!
      expect(current.status).toBe('running')
      expect(current.sessionId).toBe(original.sessionId)
    }
  })
})
