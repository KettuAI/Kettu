// Unit tests for Bot work hold release, cut-off resume recovery, deferred undelivered worktree
// cleanup, superseded request cleanup, and startup/on-view reconciliation (#5864).

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_BOT_LIMITS,
  type BotRemoteRequestSessionMatch,
  type BotRequest,
  type BotWorkSessionState,
} from '@shared/bots'
import type { AgentId } from '@shared/agents'
import type { Routine, RoutineRun } from '@shared/routines'
import { WorkReports } from '../sessions/work-reports'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { FromSession, UserContent } from '@shared/thread'
import { BotManager } from './manager'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'
import { BotStorage } from './storage'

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
    limits: [],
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

  function makeManager(over: Partial<BotManagerDeps> = {}): BotManager {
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
      ...over,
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

  it('leaves work cut off between two scheduled runs to the user unless an update cut it off', async () => {
    for (const [reason, resumed] of [
      ['restart', false],
      ['crash', false],
      ['update', true],
    ] as const) {
      const first = makeManager()
      await first.load()
      const bot = await first.create({
        name: `Loop Bot ${reason}`,
        handle: `loop-${reason}`,
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 2 },
      })
      const req = await first.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: `Watch CI ${reason}`,
        prompt: 'Check CI every 5 minutes',
      })
      await first.dispose()

      clock += 5_000
      fake.workStates.set(req.sessionId!, {
        status: 'closed',
        permissionCount: 0,
        error: null,
        lastTurnEndedAt: clock - 2_000,
        workPending: false,
        interrupted: { at: clock - 1_000, reason, waitingBackground: true, scheduled: true },
      })

      const second = makeManager()
      await second.load()
      await vi.waitFor(() => {
        const line = resumed ? 'was cut off and resumed' : 'it waits for the user'
        expect(logs.some((l) => l.message.includes(req.id) && l.message.includes(line))).toBe(true)
      })
      expect(logs.some((l) => l.message.includes(`${req.id} was cut off and resumed`))).toBe(
        resumed,
      )
      await second.dispose()
    }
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

  describe('failed work that changed nothing (#10093)', () => {
    async function start(manager: BotManager) {
      await manager.load()
      const bot = await manager.create({
        name: 'Ops Bot',
        handle: 'ops',
        agentId: 'antigravity',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 2 },
      })
      const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Run work' })
      return { botId: bot.id, mainId }
    }

    async function runWork(
      manager: BotManager,
      botId: string,
      reason: 'failed' | 'cancelled',
    ): Promise<string> {
      const req = await manager.dispatch({
        botId,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Fix tests',
        prompt: 'Fix tests',
      })
      expect(req.worktree).toBe(true)
      clock += 1_000
      await manager.onLocalSessionUpdate({
        sessionId: req.sessionId!,
        status: reason === 'failed' ? 'failed' : 'ready',
        permissionCount: 0,
        error: reason === 'failed' ? 'Agent exited unexpectedly' : null,
        lastTurnEndedAt: clock,
        lastTurnReason: reason,
        workPending: false,
      })
      await vi.waitFor(() => {
        expect(fake.removedWorktrees.map((item) => item.sessionId)).toContain(req.sessionId!)
      })
      return req.sessionId!
    }

    const marks = async (manager: BotManager, botId: string) => {
      const { workFailed, unread } = await manager.get(botId)
      return { workFailed, unread }
    }

    it('keeps the mark without its worktree and session and over a restart, until seen', async () => {
      const first = makeManager()
      const { botId, mainId } = await start(first)
      const sessionId = await runWork(first, botId, 'failed')
      expect(await marks(first, botId)).toEqual({ workFailed: true, unread: true })
      await first.onLocalSessionRemoved(sessionId)
      // The Bot's own turn that takes the report in is not the user looking.
      await first.onSessionSeen(mainId)
      expect((await marks(first, botId)).workFailed).toBe(true)
      await first.dispose()

      clock += 60_000
      const second = makeManager()
      await second.load()
      expect(await marks(second, botId)).toEqual({ workFailed: true, unread: true })
      await second.show(botId, 'port-1', null, true)
      expect(await marks(second, botId)).toEqual({ workFailed: false, unread: false })
      await second.dispose()

      const third = makeManager()
      await third.load()
      expect((await marks(third, botId)).workFailed).toBe(false)
    })

    it('ends when the work itself is opened, and marks a later failure again', async () => {
      const manager = makeManager()
      const { botId } = await start(manager)
      const sessionId = await runWork(manager, botId, 'failed')
      await manager.onSessionViewed('another-session')
      expect((await marks(manager, botId)).workFailed).toBe(true)
      await manager.onSessionViewed(sessionId)
      expect((await marks(manager, botId)).workFailed).toBe(false)
      await runWork(manager, botId, 'failed')
      expect((await marks(manager, botId)).workFailed).toBe(true)
    })

    it('ends when the work is opened on the other computer it ran on', async () => {
      const manager = makeManager({
        remote: async ({ kind }) => {
          if (kind === 'list_targets') {
            const projects = [{ path: '/srv/app', name: 'app' }]
            const target = { hostId: 'box', name: 'Box', platform: 'linux', online: true }
            return { ok: true, data: [{ ...target, self: false, projects }] }
          }
          if (kind !== 'dispatch_session') return { ok: true, data: null }
          return { ok: true, data: { sessionId: 'far-1', branch: null, worktree: false } }
        },
      })
      await manager.load()
      const bot = await manager.create({
        name: 'Far Bot',
        handle: 'far',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: 'box', path: '/srv/app', level: 'commands' }],
      })
      const work = { targetHostId: 'box', projectPath: '/srv/app', title: 'Far', prompt: 'Go' }
      await manager.dispatch({ botId: bot.id, ...work })
      const failed = {
        kind: 'session_update',
        hostId: 'box',
        sessionId: 'far-1',
        status: 'failed',
        permissionCount: 0,
        error: 'Out of credit',
        lastTurnEndedAt: (clock += 1_000),
      } as const
      await manager.onRemoteEvent(failed)
      // It closes there without anyone looking.
      await manager.onRemoteEvent({ ...failed, status: 'closed' })
      expect((await marks(manager, bot.id)).workFailed).toBe(true)
      await manager.onRemoteEvent({ ...failed, seen: true })
      expect((await marks(manager, bot.id)).workFailed).toBe(false)
    })

    it('never marks cancelled work', async () => {
      const manager = makeManager()
      const { botId } = await start(manager)
      await runWork(manager, botId, 'cancelled')
      expect(await marks(manager, botId)).toEqual({ workFailed: false, unread: false })
    })
  })

  describe('quota wait notices (#13417)', () => {
    async function start() {
      const manager = makeManager()
      await manager.load()
      const bot = await manager.create({
        name: 'Ops Bot',
        handle: 'ops',
        agentId: 'antigravity',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      })
      const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Run work' })
      const job = {
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Check release',
        prompt: 'Run tests',
      }
      const wait: BotWorkSessionState = {
        status: 'ready',
        permissionCount: 0,
        error: '5-hour limit reached. Bearer private-value',
        lastTurnReason: 'limit',
        lastTurnEndedAt: clock + 100,
        lastTurnContinuesAt: clock + 3_600_000,
        workPending: false,
      }
      return { manager, mainId, job, wait }
    }

    it('wakes the chat once across reconciliation and restart, then again for a new agent', async () => {
      const { manager, mainId, job, wait } = await start()
      const request = await manager.dispatch(job)
      const sessionId = request.sessionId!
      const notices = () => fake.sent.filter((m) => m.from?.sessionId === sessionId)
      fake.workStates.set(sessionId, wait)
      await Promise.all([
        manager.workOf(job.botId),
        manager.onLocalSessionUpdate({ sessionId, ...wait }),
      ])
      expect(notices()).toHaveLength(1)
      expect(notices()[0]).toMatchObject({
        sessionId: mainId,
        kettu: true,
        from: { report: false },
      })
      const text = notices()[0]!.text
      expect(text).toContain(`[${request.id}]`)
      expect(text).toContain(`sessionId=${sessionId}`)
      expect(text).toContain('5-hour')
      expect(text).toContain('antigravity')
      expect(text).toContain(new Date(wait.lastTurnContinuesAt!).toISOString())
      expect(text).toContain('switch_session_agent')
      expect(text).toContain('stop_session')
      expect(text).not.toContain('private-value')
      expect(fake.stopped).toEqual([])
      await manager.dispose()

      const restored = makeManager()
      await restored.load()
      expect(await restored.workOf(job.botId)).toMatchObject([
        { status: 'running', continuesAt: wait.lastTurnContinuesAt, endedAt: null, error: null },
      ])
      expect(notices()).toHaveLength(1)
      const switched = {
        sessionId,
        ...wait,
        worker: { agentId: 'claude-code' as const },
        lastTurnEndedAt: clock + 200,
      }
      // A switch closes the session with the previous agent's last turn until the next turn opens.
      await restored.onLocalSessionUpdate({ ...switched, ...wait, status: 'closed' })
      expect(notices()).toHaveLength(1)
      await restored.onLocalSessionUpdate({ sessionId, status: 'running', permissionCount: 0 })
      await restored.onLocalSessionUpdate(switched)
      await restored.onLocalSessionUpdate(switched)
      expect(notices()).toHaveLength(2)
      expect(notices()[1]!.text).toContain('claude-code')
    })

    it.each([true, false])(
      'deduplicates a reset across restart when the end timestamp was initially present=%s',
      async (known) => {
        const { manager, job, wait } = await start()
        const request = await manager.dispatch(job)
        const sessionId = request.sessionId!
        const initial = { ...wait, lastTurnEndedAt: known ? wait.lastTurnEndedAt : null }
        await manager.onLocalSessionUpdate({ ...initial, sessionId })
        await manager.dispose()
        const later = { ...wait, lastTurnEndedAt: known ? null : wait.lastTurnEndedAt }
        fake.workStates.set(sessionId, later)
        const restored = makeManager()
        await restored.load()
        await restored.workOf(job.botId)
        const switched = {
          ...later,
          sessionId,
          status: 'closed',
          worker: { agentId: 'claude-code' as const },
        }
        await restored.onLocalSessionUpdate(switched)
        const notices = () => fake.sent.filter((m) => m.from?.sessionId === sessionId)
        expect(notices()).toHaveLength(1)
        await restored.onLocalSessionUpdate({ ...switched, lastTurnContinuesAt: clock + 7200000 })
        expect(notices()).toHaveLength(2)
      },
    )

    it('keeps completion reports but suppresses quota notices while the main chat stops', async () => {
      const { manager, mainId, job, wait } = await start()
      const waiting = await manager.dispatch({ ...job, projectPath: '', workspace: true })
      const done = await manager.dispatch(job)
      const stopId = manager.beginSessionStop({
        callerSessionId: waiting.sessionId!,
        targetHostId: null,
        sessionId: mainId,
        cascade: false,
      })
      await manager.onLocalSessionUpdate({ ...wait, sessionId: waiting.sessionId! })
      await manager.onLocalSessionUpdate({
        sessionId: done.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: clock + 200,
        lastTurnReason: 'end_turn',
        workPending: false,
      })
      await manager['flushMainReports'](job.botId)
      manager.cancelSessionStop(stopId)
      expect(fake.sent.filter((m) => m.from)).toMatchObject([
        {
          sessionId: mainId,
          from: { sessionId: done.sessionId, ended: { stopReason: 'end_turn' } },
        },
      ])
    })

    it('adopts a remote quota wait after dispatch times out and notifies the chat once', async () => {
      const continuesAt = clock + 3_600_000
      const manager = makeManager({
        remote: async ({ kind }) => {
          if (kind === 'list_targets') {
            const projects = [{ path: '/srv/app', name: 'app' }]
            const target = { hostId: 'box', name: 'Box', platform: 'linux', online: true }
            return { ok: true, data: [{ ...target, self: false, projects }] }
          }
          if (kind === 'dispatch_session') {
            return { ok: false, code: 'timeout', message: 'Remote Bot bridge timed out.' }
          }
          if (kind !== 'find_request_session') return { ok: true, data: null }
          const state: BotWorkSessionState = {
            status: 'failed',
            permissionCount: 0,
            error: 'usage_limit',
            lastTurnEndedAt: clock + 100,
            lastTurnReason: 'failed',
            lastTurnContinuesAt: continuesAt,
            limitWindow: 'weekly',
            workPending: false,
          }
          return { ok: true, data: { sessionId: 'far-1', createdAt: clock, branch: null, state } }
        },
      })
      await manager.load()
      const bot = await manager.create({
        name: 'Far Bot',
        handle: 'far',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: 'box', path: '/srv/app', level: 'commands' }],
      })
      const { sessionId } = await manager.sendMain({ botId: bot.id, text: 'Run work' })
      const work = { targetHostId: 'box', projectPath: '/srv/app', title: 'Far', prompt: 'Go' }
      const request = await manager.dispatch({ botId: bot.id, ...work })
      expect(request).toMatchObject({
        sessionId: 'far-1',
        status: 'running',
        continuesAt,
        endedAt: null,
        error: null,
      })
      const notices = fake.sent.filter((m) => m.from?.sessionId === 'far-1')
      expect(notices).toMatchObject([{ sessionId, from: { report: false } }])
      expect(notices[0]!.text).toContain('weekly usage limit')
      expect(notices[0]!.text).toContain(new Date(continuesAt).toISOString())
    })

    it.each([
      'archived',
      'superseded',
      'missing',
      'handoff',
      'webhook',
      'silent',
      'retiring',
      'capped',
      'parent-ended',
      'parent-archived',
      'parent-superseded',
    ])('does not write or broadcast an unchanged ineligible wait (%s)', async (reason) => {
      const { manager, mainId, job, wait } = await start()
      const parent = reason.startsWith('parent-')
        ? await manager.dispatch({ ...job, projectPath: '', workspace: true })
        : null
      const request = await manager.dispatch({
        ...job,
        parentSessionId: parent?.sessionId ?? undefined,
      })
      const r = manager['requests'].get(request.id)!
      r.continuesAt = wait.lastTurnContinuesAt!
      if (reason === 'archived') r.archivedAt = clock
      if (reason === 'superseded') r.supersededBy = 'next'
      if (reason === 'missing') r.sessionId = null
      if (reason === 'handoff' || reason === 'webhook')
        Object.assign(r, { source: { kind: reason } })
      if (reason === 'silent')
        Object.assign(r, { source: { kind: 'routine', routineId: 'quiet', reportPolicy: 'never' } })
      if (reason === 'retiring') manager['retiringMainSessions'].add(mainId)
      if (reason === 'capped') manager['bots'].get(job.botId)!.limits.maxUnattendedRounds = 0
      if (parent) {
        const p = manager['requests'].get(parent.id)!
        if (reason === 'parent-ended') p.status = 'delivered'
        if (reason === 'parent-archived') p.archivedAt = clock
        if (reason === 'parent-superseded') p.supersededBy = 'next'
      }
      const write = vi.spyOn(manager['requestsWriter'], 'request')
      const events = vi.spyOn(manager['deps'], 'emit')
      const log = vi.spyOn(manager['deps'], 'log')
      const before = r.updatedAt
      for (let i = 0; i < 2; i++) await manager['applySessionState'](r, wait)
      expect(write).not.toHaveBeenCalled()
      expect(events.mock.calls.some(([e]) => e.type === 'bot.request')).toBe(false)
      expect(log.mock.calls.some(([, text]) => text.includes('unattended report limit'))).toBe(
        false,
      )
      expect(r.updatedAt).toBe(before)
      expect(r.limitNoticeKey).toBeUndefined()
      expect(fake.sent.some((m) => m.from?.sessionId === request.sessionId)).toBe(false)
      expect(fake.reports).toHaveLength(0)
      if (reason === 'retiring') {
        manager['retiringMainSessions'].delete(mainId)
        await manager['applySessionState'](r, wait)
        expect(write).toHaveBeenCalledOnce()
        expect(events.mock.calls.some(([e]) => e.type === 'bot.request')).toBe(false)
        expect(fake.sent.filter((m) => m.from?.sessionId === request.sessionId)).toHaveLength(1)
      }
    })

    it.each(['paused', 'queued'] as const)('reports to a nonterminal %s parent', async (status) => {
      const { manager, job, wait } = await start()
      const parent = await manager.dispatch({ ...job, projectPath: '', workspace: true })
      const child = await manager.dispatch({ ...job, parentSessionId: parent.sessionId! })
      manager['requests'].get(parent.id)!.status = status
      await manager.onLocalSessionUpdate({ ...wait, sessionId: child.sessionId! })
      expect(fake.reports).toHaveLength(1)
    })

    it('leaves an interrupted send off disk and retries after restart', async () => {
      const { manager, job, wait } = await start()
      const { sessionId } = await manager.dispatch(job)
      const started = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      vi.mocked(fake.bridge.sendMessage).mockImplementationOnce(async (_id, _content, options) => {
        started.resolve()
        await resume.promise
        expect(WorkReports.guards.get(options!.from!)?.()).toBe(false)
        throw new Error('disposed')
      })
      const pending = manager.onLocalSessionUpdate({ ...wait, sessionId: sessionId! })
      await started.promise
      const saved = async () =>
        (await new BotStorage(tmpDir, () => {}).loadRequests()).find(
          (r) => r.sessionId === sessionId,
        )
      expect((await saved())?.limitNoticeKey).toBeUndefined()
      await manager.dispose()
      resume.resolve()
      await pending
      expect((await saved())?.limitNoticeKey).toBeUndefined()
      fake.workStates.set(sessionId!, wait)
      const restored = makeManager()
      await restored.load()
      await restored.workOf(job.botId)
      await vi.waitFor(() =>
        expect(fake.sent.filter((m) => m.from?.sessionId === sessionId)).toHaveLength(1),
      )
    })

    it('remembers an interrupted agent switch even without a repeated turn timestamp', async () => {
      const { manager, job, wait } = await start()
      const { sessionId } = await manager.dispatch(job)
      const update = { ...wait, sessionId: sessionId! }
      const stale = {
        ...update,
        status: 'closed',
        worker: { agentId: 'claude-code' as const },
        lastTurnEndedAt: null,
      }
      const send = vi.mocked(fake.bridge.sendMessage).mockClear()
      const checks: (boolean | undefined)[] = []
      send.mockImplementationOnce(async (_id, _content, options) => {
        await manager.onLocalSessionUpdate(stale)
        checks.push(WorkReports.guards.get(options!.from!)?.())
        throw new Error('agent changed')
      })
      await manager.onLocalSessionUpdate(update)
      expect(checks).toEqual([false])
      await manager.onLocalSessionUpdate(stale)
      await manager.onLocalSessionUpdate({ ...stale, lastTurnEndedAt: wait.lastTurnEndedAt })
      expect(send).toHaveBeenCalledOnce()
      const saved = await new BotStorage(tmpDir, () => {}).loadRequests()
      expect(saved.find((r) => r.sessionId === sessionId)?.limitNoticeKey).toBe(
        `${wait.lastTurnEndedAt}:${wait.lastTurnContinuesAt}`,
      )
      await manager.onLocalSessionUpdate({ ...stale, lastTurnEndedAt: clock + 200 })
      expect(send).toHaveBeenCalledTimes(2)
    })

    it('does not retry a pending wait on an update without a schedule', async () => {
      const { manager, job, wait } = await start()
      const { sessionId } = await manager.dispatch(job)
      const send = vi
        .mocked(fake.bridge.sendMessage)
        .mockClear()
        .mockRejectedValueOnce(new Error('unavailable'))
      await manager.onLocalSessionUpdate({ ...wait, sessionId: sessionId! })
      await manager.onLocalSessionUpdate({
        sessionId: sessionId!,
        status: 'starting',
        permissionCount: 0,
      })
      expect(send).toHaveBeenCalledOnce()
    })

    it.each([-1, 0, 8.64e15 + 1])('rejects invalid reset date %s', async (lastTurnContinuesAt) => {
      const { manager, job, wait } = await start()
      const request = await manager.dispatch(job)
      await manager.onLocalSessionUpdate({
        ...wait,
        sessionId: request.sessionId!,
        status: 'failed',
        lastTurnContinuesAt,
      })
      const saved = manager['requests'].get(request.id)!
      expect(saved.status).toBe('failed')
      expect(saved.continuesAt).toBeUndefined()
      expect(saved.limitNoticeKey).toBeUndefined()
      expect(fake.sent.some((m) => m.text.includes('[Bot work limit notice'))).toBe(false)
    })

    it('falls back to the error for a blank window', async () => {
      const { manager, job, wait } = await start()
      const request = await manager.dispatch(job)
      const update = { ...wait, sessionId: request.sessionId!, limitWindow: '   ' }
      const notices = () => fake.sent.filter((m) => m.from?.sessionId === request.sessionId)
      await manager.onLocalSessionUpdate(update)
      expect(notices()).toHaveLength(1)
      expect(notices()[0]!.text).toContain('5-hour usage limit')
      expect(notices()[0]!.text).not.toContain('private-value')
    })

    it('persists and broadcasts a branch change on a paused worker with a planned retry', async () => {
      const { manager, mainId, job, wait } = await start()
      const request = await manager.dispatch(job)
      const sessionId = request.sessionId!
      const stop = { callerSessionId: mainId, targetHostId: null, sessionId, cascade: false }
      const stopId = manager.beginSessionStop(stop)
      await manager.finishSessionStop({ ...stop, stopId, sessionIds: [sessionId] })
      const emit = vi.spyOn(manager['deps'], 'emit')
      const branch = 'bot/updated'
      await manager.onLocalSessionUpdate({ ...wait, sessionId, status: 'failed', branch })
      const saved = await new BotStorage(tmpDir, () => {}).loadRequests()
      const expected = { id: request.id, status: 'paused', branch }
      expect(saved.find((r) => r.id === request.id)).toMatchObject(expected)
      expect(emit).toHaveBeenCalledWith({
        type: 'bot.request',
        request: expect.objectContaining(expected),
      })
      expect(fake.sent.some((m) => m.from?.sessionId === sessionId)).toBe(false)
      await manager.onLocalSessionUpdate({
        ...wait,
        sessionId,
        status: 'failed',
        lastTurnContinuesAt: 0,
      })
      expect(manager['requests'].get(request.id)?.status).not.toBe('running')
    })

    it.each([true, false])(
      'drops a notice when the worker stop settles during revival (cascade=%s)',
      async (cascade) => {
        const { manager, job, wait, mainId } = await start()
        const parent = cascade
          ? await manager.dispatch({ ...job, projectPath: '', workspace: true })
          : null
        const request = await manager.dispatch({
          ...job,
          parentSessionId: parent?.sessionId ?? undefined,
        })
        const sessionId = request.sessionId!
        const reviving = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        const checks: (boolean | undefined)[] = []
        async function revive(from: FromSession) {
          const check = WorkReports.guards.get(from)
          checks.push(check?.())
          reviving.resolve()
          await resume.promise
          checks.push(check?.())
          return checks.at(-1)
        }
        if (parent)
          vi.mocked(fake.bridge.deliverReport!).mockImplementationOnce(async (_id, _text, from) =>
            revive(from),
          )
        else
          vi.mocked(fake.bridge.sendMessage).mockImplementationOnce(async (_id, _blocks, opts) => {
            if (!(await revive(opts!.from!))) throw new Error('stopped')
          })
        const pending = manager.onLocalSessionUpdate({ ...wait, sessionId })
        await reviving.promise
        const stop = { callerSessionId: mainId, targetHostId: null, sessionId, cascade }
        const stopId = manager.beginSessionStop(stop)
        await manager.finishSessionStop({ ...stop, stopId, sessionIds: [sessionId] })
        resume.resolve()
        await pending
        expect(checks).toEqual([true, false])
        const saved = (await new BotStorage(tmpDir, () => {}).loadRequests()).find(
          (r) => r.id === request.id,
        )!
        expect(saved.status).toBe(cascade ? 'cancelled' : 'paused')
        expect(saved.continuesAt).toBeUndefined()
        expect(saved.limitNoticeKey).toBeUndefined()
      },
    )

    it.each(['chat', 'worker'])(
      'releases the claim if the %s stops during chat revival',
      async (target) => {
        const { manager, job, mainId, wait } = await start()
        const request = await manager.dispatch(job)
        const sessionId = request.sessionId!
        const update = { ...wait, sessionId }
        const reviving = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        const send = vi.mocked(fake.bridge.sendMessage)
        const checks: (boolean | undefined)[] = []
        send.mockImplementationOnce(async (_id, _content, options) => {
          checks.push(WorkReports.guards.get(options!.from!)?.())
          reviving.resolve()
          await resume.promise
          checks.push(WorkReports.guards.get(options!.from!)?.())
          if (!checks.at(-1)) throw new Error('stopped')
        })
        const pending = manager.onLocalSessionUpdate(update)
        await reviving.promise
        const stopId = manager.beginSessionStop({
          callerSessionId: target === 'chat' ? sessionId : mainId,
          targetHostId: null,
          sessionId: target === 'chat' ? mainId : sessionId,
          cascade: false,
        })
        resume.resolve()
        await pending
        manager.cancelSessionStop(stopId)
        expect(checks).toEqual([true, false])
        expect(manager['requests'].get(request.id)).not.toHaveProperty('limitNoticeKey')
        await manager.onLocalSessionUpdate(update)
        expect(fake.sent.filter((m) => m.from?.sessionId === sessionId)).toHaveLength(1)
      },
    )

    it('broadcasts and drains before delivery and contains a failed retry write', async () => {
      const { manager, job, wait } = await start()
      const request = await manager.dispatch(job)
      const update = { ...wait, sessionId: request.sessionId! }
      const events = vi.spyOn(manager['deps'], 'emit')
      const drain = vi.spyOn(
        manager as unknown as { drainAfter(r: BotRequest): void },
        'drainAfter',
      )
      const send = vi.mocked(fake.bridge.sendMessage).mockClear()
      send.mockImplementationOnce(async () => {
        vi.spyOn(manager['requestsWriter'], 'request').mockRejectedValueOnce(new Error('disk full'))
        throw new Error('revive failed')
      })
      await expect(manager.onLocalSessionUpdate(update)).resolves.toBeUndefined()
      const index = events.mock.calls.findIndex(([e]) => e.type === 'bot.request')
      expect(index).toBeGreaterThanOrEqual(0)
      expect(events.mock.invocationCallOrder[index]).toBeLessThan(send.mock.invocationCallOrder[0]!)
      expect(drain).toHaveBeenCalledBefore(send)
      expect(manager['requests'].get(request.id)).not.toHaveProperty('limitNoticeKey')
      await manager.onLocalSessionUpdate(update)
      expect(send).toHaveBeenCalledTimes(2)
    })

    it('restores the previous quota notice key when saving the next wait fails', async () => {
      const { manager, job, wait } = await start()
      const { sessionId } = await manager.dispatch(job)
      const update = { ...wait, sessionId: sessionId! }
      await manager.onLocalSessionUpdate(update)
      const next = { ...update, lastTurnContinuesAt: clock + 7_200_000 }
      vi.spyOn(manager['requestsWriter'], 'request').mockRejectedValueOnce(new Error('disk full'))
      await expect(manager.onLocalSessionUpdate(next)).rejects.toThrow('disk full')
      await manager.onLocalSessionUpdate(update)
      expect(fake.sent.filter((m) => m.from?.sessionId === sessionId)).toHaveLength(1)
      await manager.onLocalSessionUpdate(next)
      expect(fake.sent.filter((m) => m.from?.sessionId === sessionId)).toHaveLength(2)
    })

    it('persists a retry after a chat send fails', async () => {
      const { manager, job, wait } = await start()
      const { sessionId } = await manager.dispatch(job)
      const send = vi.mocked(fake.bridge.sendMessage)
      send.mockRejectedValueOnce(new Error('unavailable'))
      await manager.onLocalSessionUpdate({ ...wait, sessionId: sessionId! })
      await manager.dispose()
      const saved = await new BotStorage(tmpDir, () => {}).loadRequests()
      const pending = saved.find((r) => r.sessionId === sessionId)
      expect(pending).toMatchObject({ status: 'running', continuesAt: wait.lastTurnContinuesAt })
      expect(pending).not.toHaveProperty('limitNoticeKey')
      fake.workStates.set(sessionId!, wait)
      const restored = makeManager()
      const startup = vi.spyOn(
        restored as unknown as { runStartupRecovery(): Promise<void> },
        'runStartupRecovery',
      )
      await restored.load()
      await restored.workOf(job.botId)
      // Startup can claim the wait before workOf, then finish broadcasting after it returns.
      await startup.mock.results[0]!.value
      await restored.workOf(job.botId)
      expect(fake.sent.filter((m) => m.from?.sessionId === sessionId)).toHaveLength(1)
    })

    it('retries failed revival and refused delivery without recording a false success', async () => {
      const { manager, job, wait } = await start()
      const parent = await manager.dispatch({ ...job, projectPath: '', workspace: true })
      const child = await manager.dispatch({ ...job, parentSessionId: parent.sessionId! })
      const update = { ...wait, sessionId: child.sessionId! }
      const deliver = vi.mocked(fake.bridge.deliverReport!)
      deliver.mockRejectedValueOnce(new Error('revive failed')).mockResolvedValueOnce(false)
      await manager.onLocalSessionUpdate(update)
      await manager.onLocalSessionUpdate(update)
      await manager.onLocalSessionUpdate(update)
      expect(deliver).toHaveBeenCalledTimes(3)
      expect(fake.reports).toHaveLength(1)
    })

    it('keeps the newer wait claimed when an older send fails late', async () => {
      const { manager, job, wait } = await start()
      const { sessionId } = await manager.dispatch(job)
      const update = { ...wait, sessionId: sessionId! }
      const started = Promise.withResolvers<void>()
      const pending = Promise.withResolvers<void>()
      vi.mocked(fake.bridge.sendMessage).mockImplementationOnce(() => {
        started.resolve()
        return pending.promise
      })
      const first = manager.onLocalSessionUpdate(update)
      await started.promise
      const next = { ...update, lastTurnContinuesAt: clock + 7_200_000 }
      await manager.onLocalSessionUpdate(next)
      pending.reject(new Error('late failure'))
      await first
      await manager.onLocalSessionUpdate(next)
      const notices = fake.sent.filter((m) => m.from?.sessionId === sessionId)
      expect(notices).toHaveLength(1)
      expect(notices[0]!.text).toContain(new Date(next.lastTurnContinuesAt).toISOString())
    })

    it.each(['worker', 'parent'])(
      'retries after the %s stop during persistence is cancelled',
      async (target) => {
        const { manager, mainId, job, wait } = await start()
        const parent = await manager.dispatch({ ...job, projectPath: '', workspace: true })
        const child = await manager.dispatch({ ...job, parentSessionId: parent.sessionId! })
        const update = { ...wait, sessionId: child.sessionId! }
        const saving = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        const writer = manager['requestsWriter']
        const persist = writer.request.bind(writer)
        vi.spyOn(writer, 'request').mockImplementationOnce(async (...args) => {
          await persist(...args)
          saving.resolve()
          await resume.promise
        })
        const pending = manager.onLocalSessionUpdate(update)
        await saving.promise
        const stop = manager.beginSessionStop({
          callerSessionId: mainId,
          targetHostId: null,
          sessionId: target === 'worker' ? child.sessionId! : parent.sessionId!,
          cascade: false,
        })
        resume.resolve()
        await pending
        expect(fake.reports).toHaveLength(0)
        expect(manager['requests'].get(child.id)).not.toHaveProperty('limitNoticeKey')
        manager.cancelSessionStop(stop)
        await manager.onLocalSessionUpdate(update)
        await manager.onLocalSessionUpdate(update)
        expect(fake.reports).toHaveLength(1)
      },
    )

    it('rechecks a parent stopped while reviving it for a quota notice', async () => {
      const { manager, mainId, job, wait } = await start()
      const parent = await manager.dispatch({ ...job, projectPath: '', workspace: true })
      const child = await manager.dispatch({ ...job, parentSessionId: parent.sessionId! })
      const stop = {
        callerSessionId: mainId,
        targetHostId: null,
        sessionId: parent.sessionId!,
        cascade: false,
      }
      const reviving = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const deliver = vi.mocked(fake.bridge.deliverReport!)
      deliver.mockImplementationOnce(async (sessionId, text, from) => {
        const valid = WorkReports.guards.get(from)
        reviving.resolve()
        await resume.promise
        if (valid && !valid()) {
          manager.cancelSessionStop(stopId)
          return false
        }
        fake.reports.push({ sessionId, text, from })
        return true
      })
      const saving = manager.onLocalSessionUpdate({ ...wait, sessionId: child.sessionId! })
      await reviving.promise
      const stopId = manager.beginSessionStop(stop)
      resume.resolve()
      await saving
      expect(fake.reports).toEqual([])
      await manager.onLocalSessionUpdate({ ...wait, sessionId: child.sessionId! })
      expect(fake.reports).toHaveLength(1)
    })

    it('drops a wait that resumed while the parent was reviving', async () => {
      const { manager, job, wait } = await start()
      const parent = await manager.dispatch({ ...job, projectPath: '', workspace: true })
      const child = await manager.dispatch({ ...job, parentSessionId: parent.sessionId! })
      const sessionId = child.sessionId!
      const deliver = vi.mocked(fake.bridge.deliverReport!)
      const checks: (boolean | undefined)[] = []
      deliver.mockImplementationOnce(async (id, text, from) => {
        const valid = WorkReports.guards.get(from)
        checks.push(valid?.())
        await manager.onLocalSessionUpdate({ sessionId, status: 'running', permissionCount: 0 })
        checks.push(valid?.())
        if (!checks.at(-1)) return false
        fake.reports.push({ sessionId: id, text, from })
        return true
      })
      await manager.onLocalSessionUpdate({ ...wait, sessionId })
      expect(checks).toEqual([true, false])
      expect(fake.reports).toEqual([])
    })

    it('routes to the parent work session and suppresses a second wait while it stops', async () => {
      const { manager, mainId, job, wait } = await start()
      const parent = await manager.dispatch({ ...job, projectPath: '', workspace: true })
      const child = await manager.dispatch({ ...job, parentSessionId: parent.sessionId! })
      const update = { ...wait, sessionId: child.sessionId!, status: 'failed' }
      await manager.onLocalSessionUpdate(update)
      expect(fake.reports).toMatchObject([
        { sessionId: parent.sessionId, from: { sessionId: child.sessionId, report: false } },
      ])
      expect(fake.reports[0]!.from.ended).toBeUndefined()
      const stop = {
        callerSessionId: mainId,
        targetHostId: null,
        sessionId: parent.sessionId!,
        cascade: false,
      }
      const stopId = manager.beginSessionStop(stop)
      await manager.onLocalSessionUpdate({ ...update, lastTurnContinuesAt: clock + 7_200_000 })
      await manager.finishSessionStop({ ...stop, stopId, sessionIds: [stop.sessionId] })
      expect(fake.reports).toHaveLength(1)
      expect(fake.sent.some((m) => m.from?.sessionId === child.sessionId)).toBe(false)
    })

    it.each([false, true])('suppresses a wait racing stop (cascade=%s)', async (cascade) => {
      const { manager, mainId, job, wait } = await start()
      const { sessionId } = await manager.dispatch(job)
      const update = { ...wait, sessionId: sessionId!, status: 'failed' }
      const saving = manager.onLocalSessionUpdate(update)
      const stop = {
        callerSessionId: mainId,
        targetHostId: null,
        sessionId: sessionId!,
        cascade,
      }
      const stopId = manager.beginSessionStop(stop)
      await saving
      await manager.finishSessionStop({ ...stop, stopId, sessionIds: [sessionId!] })
      await manager.onLocalSessionUpdate({ ...update, lastTurnContinuesAt: clock + 7_200_000 })
      expect(fake.sent.some((m) => m.from?.sessionId === sessionId)).toBe(false)
      expect((await manager.workOf(job.botId))[0]!.status).toBe(cascade ? 'cancelled' : 'paused')
    })

    it('respects a silent routine, an archived request and a paused Bot', async () => {
      const { manager, job, wait } = await start()
      const silent = await manager.dispatch({
        ...job,
        source: { kind: 'routine', routineId: 'quiet', reportPolicy: 'never' },
      })
      await manager.onLocalSessionUpdate({ ...wait, sessionId: silent.sessionId! })
      const archived = await manager.dispatch(job)
      await manager.onLocalSessionUpdate({
        ...wait,
        sessionId: archived.sessionId!,
        archivedAt: clock,
      })
      const paused = await manager.dispatch(job)
      await manager.setPaused(job.botId, true)
      await manager.onLocalSessionUpdate({ ...wait, sessionId: paused.sessionId! })
      expect(fake.sent.filter((m) => m.text.includes('[Bot work limit notice'))).toEqual([])
      expect(manager['requests'].get(silent.id)?.limitNoticeKey).toBeUndefined()
      expect(manager['requests'].get(paused.id)).not.toHaveProperty('limitNoticeKey')
      await manager.setPaused(job.botId, false)
      await manager.onLocalSessionUpdate({ ...wait, sessionId: paused.sessionId! })
      await manager.onLocalSessionUpdate({ ...wait, sessionId: paused.sessionId! })
      expect(fake.sent.filter((m) => m.from?.sessionId === paused.sessionId)).toHaveLength(1)
    })

    it.each([true, false])(
      'redirects the notice after archiving the source chat (nonempty=%s)',
      async (startTurn) => {
        const { manager, mainId, job, wait } = await start()
        const chat = await manager.openSiblingChat({
          callerSessionId: mainId,
          title: 'Release review',
          brief: 'Check tests',
          startTurn,
        })
        const request = await manager.dispatch({
          ...job,
          source: { kind: 'main', sessionId: chat.sessionId },
        })
        await manager.archiveChat(job.botId, chat.chatId)
        await manager.onLocalSessionUpdate({ ...wait, sessionId: request.sessionId! })
        const messages = fake.sent.filter((m) => m.from?.sessionId === request.sessionId)
        expect(messages).toMatchObject([{ sessionId: mainId }])
        expect(messages[0]!.text).toContain(
          startTurn ? '"Release review" was archived' : 'was removed',
        )
        expect(messages[0]!.text).not.toContain('completion report')
        expect(messages[0]!.text).toContain('redirected')
        expect(messages[0]!.from?.ended).toBeUndefined()
      },
    )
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

  it('finishes work once nothing is owed to it and never reopens it for a late result (#7862)', async () => {
    const manager = makeManager()
    await manager.load()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 2 },
    })
    await manager.sendMain({ botId: bot.id, text: 'Restart nginx' })
    const request = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Restart nginx',
      prompt: 'Restart nginx over SSH',
    })
    clock += 1_000
    const update = {
      sessionId: request.sessionId!,
      status: 'ready' as const,
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn' as const,
    }
    const statusOf = async () =>
      (await manager.workOf(bot.id)).find((item) => item.id === request.id)?.status

    await manager.onLocalSessionUpdate({ ...update, workPending: true })
    expect(await statusOf()).toBe('running')
    await manager.onLocalSessionUpdate({ ...update, workPending: false })
    expect(await statusOf()).toBe('delivered')

    await manager.onLocalSessionUpdate({ ...update, workPending: true })
    expect(await statusOf()).toBe('delivered')
    await manager.onLocalSessionUpdate({ ...update, status: 'running', workPending: false })
    expect(await statusOf()).toBe('delivered')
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

  it('adopts already-started or already-closed remote sessions when dispatch_session times out or transiently disconnects without creating duplicates (#7705)', async () => {
    const remoteMatches = new Map<string, BotRemoteRequestSessionMatch>()
    const remoteReplies = new Map<string, string>()
    const dispatchCounts = new Map<string, number>()
    let mode: 'timeout_running' | 'offline_closed' | 'timeout_archived_done' = 'timeout_running'

    const manager = new BotManager({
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
                online: true,
                self: false,
                projects: [
                  {
                    path: 'C:\\work\\mono',
                    name: 'mono',
                    multiRepo: true,
                    repositories: ['api', 'web'],
                  },
                ],
                agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
                load: { cpuPct: null, memPct: null, workingSessions: 0 },
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          const reqId = call.bot.requestId!
          dispatchCounts.set(reqId, (dispatchCounts.get(reqId) ?? 0) + 1)
          if (mode === 'timeout_running') {
            // Remote Windows host finished creating the multi-repo worktree and started running,
            // but the local bridge timed out waiting for the RPC reply.
            remoteMatches.set(reqId, {
              sessionId: 'win-sess-running-1',
              branch: 'kettu/fix-api',
              worktree: true,
              baseBranch: 'dev',
              createdAt: clock,
              state: {
                status: 'running',
                permissionCount: 0,
                error: null,
                lastTurnEndedAt: null,
                workPending: false,
              },
            })
            return {
              ok: false,
              code: 'timeout',
              message: 'Remote Bot bridge timed out after 120000 ms (dispatch_session).',
            }
          }
          if (mode === 'offline_closed') {
            // Transient disconnect hit right after the remote host received sessions.create;
            // the session ran and finished cleanly on the remote host before reconciliation.
            remoteMatches.set(reqId, {
              sessionId: 'win-sess-closed-2',
              branch: 'kettu/fix-web',
              worktree: true,
              baseBranch: 'dev',
              createdAt: clock,
              state: {
                status: 'closed',
                permissionCount: 0,
                error: null,
                lastTurnEndedAt: clock + 50,
                lastTurnReason: 'end_turn',
                workPending: false,
              },
            })
            remoteReplies.set('win-sess-closed-2', 'Finished all multi-repo checks on Windows.')
            return {
              ok: false,
              code: 'offline',
              message: 'The connection to the host ended.',
            }
          }
          // Already completed AND archived on the remote host before local adoption.
          remoteMatches.set(reqId, {
            sessionId: 'win-sess-archived-3',
            branch: 'kettu/fix-archived',
            worktree: true,
            baseBranch: 'dev',
            createdAt: clock,
            state: {
              status: 'closed',
              permissionCount: 0,
              error: null,
              lastTurnEndedAt: clock + 80,
              lastTurnReason: 'end_turn',
              workPending: false,
              archivedAt: clock + 90,
            },
          })
          remoteReplies.set('win-sess-archived-3', 'Completed before archive.')
          return {
            ok: false,
            code: 'timeout',
            message: 'Remote Bot bridge timed out after 120000 ms (dispatch_session).',
          }
        }
        if (call.kind === 'find_request_session') {
          const match = remoteMatches.get(call.requestId)
          if (match && !call.excludeSessionIds?.includes(match.sessionId)) {
            return { ok: true, data: match }
          }
          return { ok: true, data: null }
        }
        if (call.kind === 'read_session_reply') {
          return { ok: true, data: remoteReplies.get(call.sessionId) ?? null }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: (level, message) => {
        logs.push({ level, message })
      },
      now: () => clock,
      reportDebounceMs: 10,
      waitingHostReconcileMs: 25,
    })
    managers.push(manager)
    await manager.load()
    const bot = await manager.create({
      name: 'Windows Bot',
      handle: 'winbot',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: 'win11-31', path: 'C:\\work\\mono', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
    })

    // 1. Bridge timeout while remote session is running -> adopts directly to `running` (never `waiting_host`).
    mode = 'timeout_running'
    const req1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\mono',
      repositories: ['api', 'web'],
      title: 'Fix API on Windows',
      prompt: 'Fix API',
    })
    expect(req1.status).toBe('running')
    expect(req1.sessionId).toBe('win-sess-running-1')
    expect(req1.startedAt).toBe(clock)
    expect(req1.branch).toBe('kettu/fix-api')
    expect(req1.summary).toBeNull()
    expect(dispatchCounts.get(req1.id)).toBe(1)

    // 2. Transient offline error while remote session already finished/closed -> adopts and settles to `delivered`.
    clock += 1_000
    mode = 'offline_closed'
    const req2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\mono',
      repositories: ['web'],
      title: 'Fix Web on Windows',
      prompt: 'Fix Web',
    })
    expect(req2.status).toBe('delivered')
    expect(req2.sessionId).toBe('win-sess-closed-2')
    expect(req2.startedAt).toBe(clock)
    expect(req2.summary).toBe('Finished all multi-repo checks on Windows.')
    expect(dispatchCounts.get(req2.id)).toBe(1)

    // 3. Already completed AND archived remote session still settles terminal status to `delivered` before marking archived.
    clock += 1_000
    mode = 'timeout_archived_done'
    const req3 = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\mono',
      repositories: ['api'],
      title: 'Archived finished task',
      prompt: 'Quick check',
    })
    expect(req3.status).toBe('delivered')
    expect(req3.sessionId).toBe('win-sess-archived-3')
    expect(req3.archivedAt).toBe(clock + 90)
    expect(dispatchCounts.get(req3.id)).toBe(1)

    // Verify the adopted sessionId, startedAt, and statuses were saved cleanly.
    const savedRequests = await new BotStorage(tmpDir, () => {}).loadRequests()
    const saved1 = savedRequests.find((r) => r.id === req1.id)!
    const saved2 = savedRequests.find((r) => r.id === req2.id)!
    expect(saved1).toMatchObject({
      status: 'running',
      sessionId: 'win-sess-running-1',
      startedAt: req1.startedAt,
      summary: null,
    })
    expect(saved2).toMatchObject({
      status: 'delivered',
      sessionId: 'win-sess-closed-2',
      startedAt: req2.startedAt,
    })
  })

  it('reconciles persisted waiting_host requests on an already-online host without waiting for a future offline->online edge event (#7705)', async () => {
    const remoteMatches = new Map<string, BotRemoteRequestSessionMatch>()
    const remoteReplies = new Map<string, string>()
    let dispatchCount = 0
    let remoteOnline = true

    const makeRemoteHandler = (): NonNullable<BotManagerDeps['remote']> => async (call) => {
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
              projects: [
                {
                  path: 'C:\\work\\mono',
                  name: 'mono',
                  multiRepo: true,
                  repositories: ['api', 'web'],
                },
              ],
              agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
              load: remoteOnline ? { cpuPct: null, memPct: null, workingSessions: 2 } : null,
            },
          ],
        }
      }
      if (call.kind === 'dispatch_session') {
        dispatchCount += 1
        return {
          ok: true,
          data: {
            sessionId: `fresh-remote-${dispatchCount}`,
            branch: `kettu/fresh-${dispatchCount}`,
            worktree: true,
            baseBranch: 'dev',
          },
        }
      }
      if (call.kind === 'find_request_session') {
        if (!remoteOnline) {
          return { ok: false, code: 'offline' as const, message: 'Host win11-31 is offline.' }
        }
        const match = remoteMatches.get(call.requestId)
        return { ok: true, data: match ?? null }
      }
      if (call.kind === 'read_session_reply') {
        return { ok: true, data: remoteReplies.get(call.sessionId) ?? null }
      }
      return { ok: true, data: null }
    }

    // Seed a Bot and 3 stuck `waiting_host` requests in state/bots-requests.json (the exact #7705
    // scenario: 2 already running + 1 already closed on an already-online remote Windows host).
    const seeder = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'Mac Studio',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: fake.bridge,
      remote: makeRemoteHandler(),
      emit: () => {},
      log: () => {},
      now: () => clock,
      waitingHostReconcileMs: 0,
    })
    managers.push(seeder)
    await seeder.load()
    const bot = await seeder.create({
      name: 'Issue Bot',
      handle: 'issuebot',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: 'win11-31', path: 'C:\\work\\mono', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
    })

    remoteOnline = false
    const stuck1 = await seeder.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\mono',
      repositories: ['api'],
      title: 'Concurrent remote 1',
      prompt: 'Task 1',
    })
    const stuck2 = await seeder.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\mono',
      repositories: ['web'],
      title: 'Concurrent remote 2',
      prompt: 'Task 2',
    })
    const stuck3 = await seeder.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\mono',
      repositories: ['api', 'web'],
      title: 'Concurrent remote 3',
      prompt: 'Task 3',
    })
    expect([stuck1.status, stuck2.status, stuck3.status]).toEqual([
      'waiting_host',
      'waiting_host',
      'waiting_host',
    ])
    expect(dispatchCount).toBe(0)
    await seeder.dispose()

    // On the remote host, all 3 sessions actually exist (2 running, 1 already closed) and the host
    // is ALREADY online when a fresh BotManager starts -- NO `host_online` edge event ever arrives.
    remoteOnline = true
    clock += 500
    remoteMatches.set(stuck1.id, {
      sessionId: 'remote-running-1',
      branch: 'kettu/c1',
      worktree: true,
      baseBranch: 'dev',
      createdAt: stuck1.createdAt + 10,
      state: {
        status: 'running',
        permissionCount: 0,
        error: null,
        lastTurnEndedAt: null,
        workPending: false,
      },
    })
    remoteMatches.set(stuck2.id, {
      sessionId: 'remote-running-2',
      branch: 'kettu/c2',
      worktree: true,
      baseBranch: 'dev',
      createdAt: stuck2.createdAt + 20,
      state: {
        status: 'running',
        permissionCount: 0,
        error: null,
        lastTurnEndedAt: null,
        workPending: false,
      },
    })
    remoteMatches.set(stuck3.id, {
      sessionId: 'remote-closed-3',
      branch: 'kettu/c3',
      worktree: true,
      baseBranch: 'dev',
      createdAt: stuck3.createdAt + 30,
      state: {
        status: 'closed',
        permissionCount: 0,
        error: null,
        lastTurnEndedAt: clock - 50,
        lastTurnReason: 'end_turn',
        workPending: false,
      },
    })
    remoteReplies.set('remote-closed-3', 'Task 3 finished on Windows.')

    const recovered = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'Mac Studio',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: fake.bridge,
      remote: makeRemoteHandler(),
      emit: () => {},
      log: (level, message) => {
        logs.push({ level, message })
      },
      now: () => clock,
      reportDebounceMs: 10,
      waitingHostReconcileMs: 25,
    })
    managers.push(recovered)
    await recovered.load()

    await vi.waitFor(async () => {
      const work = await recovered.workOf(bot.id)
      expect(work.find((r) => r.id === stuck1.id)?.status).toBe('running')
      expect(work.find((r) => r.id === stuck2.id)?.status).toBe('running')
      expect(work.find((r) => r.id === stuck3.id)?.status).toBe('delivered')
    })

    const finalWork = await recovered.workOf(bot.id)
    expect(finalWork.find((r) => r.id === stuck1.id)).toMatchObject({
      status: 'running',
      sessionId: 'remote-running-1',
      startedAt: stuck1.createdAt + 10,
      summary: null,
    })
    expect(finalWork.find((r) => r.id === stuck2.id)).toMatchObject({
      status: 'running',
      sessionId: 'remote-running-2',
      startedAt: stuck2.createdAt + 20,
      summary: null,
    })
    expect(finalWork.find((r) => r.id === stuck3.id)).toMatchObject({
      status: 'delivered',
      sessionId: 'remote-closed-3',
      startedAt: stuck3.createdAt + 30,
      summary: 'Task 3 finished on Windows.',
    })
    // Zero duplicate remote sessions were dispatched!
    expect(dispatchCount).toBe(0)

    // Verify a genuinely unstarted waiting_host request on an already-online host (e.g. after a
    // transient discovery blip) is ALSO flushed automatically by the waiting_host reconciler
    // without waiting for a future offline->online edge event.
    remoteOnline = false
    const unstarted = await recovered.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\mono',
      title: 'Delayed start while host already online',
      prompt: 'Run after discovery recovers',
    })
    expect(unstarted.status).toBe('waiting_host')
    expect(dispatchCount).toBe(0)

    // Host stays genuinely offline -> request remains waiting_host and does NOT dispatch.
    await new Promise((r) => setTimeout(r, 60))
    expect((await recovered.workOf(bot.id)).find((r) => r.id === unstarted.id)?.status).toBe(
      'waiting_host',
    )
    expect(dispatchCount).toBe(0)

    // Host is now online (no `host_online` event pushed) -> periodic reconciler flushes & launches it.
    remoteOnline = true
    await vi.waitFor(async () => {
      const current = (await recovered.workOf(bot.id)).find((r) => r.id === unstarted.id)
      expect(current?.status).toBe('running')
      expect(current?.sessionId).toBe('fresh-remote-1')
    })
    expect(dispatchCount).toBe(1)
  })

  it('adopts waiting_host requests when a live session_update with botRequestId or a late dispatch_session reply arrives after timeout, and ignores old sessions on retry (#7705)', async () => {
    let dispatchMode: 'timeout_empty' | 'fail_then_succeed' = 'timeout_empty'
    const remoteStates = new Map<string, BotWorkSessionState>()
    const remoteReplies = new Map<string, string>()
    const seenFindCalls: Array<{ requestId: string; excludeSessionIds?: string[] }> = []

    const manager = new BotManager({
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
                online: true,
                self: false,
                projects: [{ path: 'C:\\work\\app', name: 'app' }],
                agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
                load: { cpuPct: null, memPct: null, workingSessions: 0 },
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          if (dispatchMode === 'timeout_empty') {
            return {
              ok: false,
              code: 'timeout',
              message: 'Remote Bot bridge timed out after 120000 ms (dispatch_session).',
            }
          }
          return {
            ok: true,
            data: { sessionId: 'remote-retry-new', branch: 'kettu/retry-new', worktree: true },
          }
        }
        if (call.kind === 'find_request_session') {
          seenFindCalls.push({
            requestId: call.requestId,
            ...(call.excludeSessionIds ? { excludeSessionIds: call.excludeSessionIds } : {}),
          })
          return { ok: true, data: null }
        }
        if (call.kind === 'session_state') {
          const state = remoteStates.get(call.sessionId)
          return state
            ? { ok: true, data: state }
            : { ok: false, code: 'not_found', message: 'Session not found.' }
        }
        if (call.kind === 'read_session_reply') {
          return { ok: true, data: remoteReplies.get(call.sessionId) ?? null }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: () => {},
      now: () => clock,
      reportDebounceMs: 10,
      waitingHostReconcileMs: 0,
    })
    managers.push(manager)
    await manager.load()
    const bot = await manager.create({
      name: 'Slow Worktree Bot',
      handle: 'slowbot',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: 'win11-31', path: 'C:\\work\\app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
    })

    // 1. Dispatch times out while remote worktree creation is still in progress (session not yet in sessions.list).
    const slow1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\app',
      title: 'Slow worktree via session_update',
      prompt: 'Build app',
    })
    expect(slow1.status).toBe('waiting_host')
    expect(slow1.sessionId).toBeNull()

    // Remote host finishes creating the session and pushes a session_update carrying botRequestId.
    clock += 200
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'win11-31',
      sessionId: 'remote-slow-1',
      botId: bot.id,
      botRequestId: slow1.id,
      createdAt: clock - 50,
      status: 'running',
      permissionCount: 0,
      branch: 'kettu/slow-1',
      worktree: true,
      baseBranch: 'dev',
      archivedAt: null,
      workPending: false,
      lastTurnEndedAt: null,
      lastTurnReason: null,
    })
    const adopted1 = (await manager.workOf(bot.id)).find((r) => r.id === slow1.id)!
    expect(adopted1).toMatchObject({
      status: 'running',
      sessionId: 'remote-slow-1',
      startedAt: clock - 50,
      branch: 'kettu/slow-1',
      worktree: true,
      summary: null,
    })

    // 2. Late dispatch_session response arrives after bridge timeout and session already completed.
    const slow2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\app',
      title: 'Slow worktree via late reply',
      prompt: 'Run tests',
    })
    expect(slow2.status).toBe('waiting_host')
    clock += 300
    remoteStates.set('remote-slow-2', {
      status: 'closed',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
      workPending: false,
    })
    remoteReplies.set('remote-slow-2', 'Late reply completed cleanly.')
    await manager.onLateRemoteDispatchResult({
      hostId: 'win11-31',
      botId: bot.id,
      requestId: slow2.id,
      data: {
        sessionId: 'remote-slow-2',
        branch: 'kettu/slow-2',
        worktree: true,
        baseBranch: 'dev',
      },
    })
    const adopted2 = (await manager.workOf(bot.id)).find((r) => r.id === slow2.id)!
    expect(adopted2).toMatchObject({
      status: 'delivered',
      sessionId: 'remote-slow-2',
      summary: 'Late reply completed cleanly.',
    })

    // 3. Explicit retry of a failed remote request excludes the old failed sessionId so reconciliation
    //    never re-adopts the dead attempt.
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'win11-31',
      sessionId: 'remote-slow-1',
      status: 'failed',
      permissionCount: 0,
      error: 'Build failed',
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === slow1.id)?.status).toBe('failed')

    // Retry hits timeout; find_request_session must exclude `remote-slow-1`.
    seenFindCalls.length = 0
    const retriedTimeout = await manager.retryPending(slow1.id)
    expect(retriedTimeout.status).toBe('waiting_host')
    expect(retriedTimeout.sessionId).toBeNull()
    expect(seenFindCalls.at(-1)).toEqual({
      requestId: slow1.id,
      excludeSessionIds: ['remote-slow-1'],
    })

    // And an unrelated session_update for the old failed session is not re-adopted.
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'win11-31',
      sessionId: 'remote-slow-1',
      botId: bot.id,
      botRequestId: slow1.id,
      status: 'failed',
      permissionCount: 0,
      error: 'Build failed',
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === slow1.id)?.status).toBe(
      'waiting_host',
    )

    // Subsequent retry succeeds with a brand-new remote session.
    dispatchMode = 'fail_then_succeed'
    const retriedOk = await manager.retryPending(slow1.id)
    expect(retriedOk.status).toBe('running')
    expect(retriedOk.sessionId).toBe('remote-retry-new')
  })

  it('fails closed on failed or malformed find_request_session probes during waiting_host reconciliation and retryPending without duplicating remote work (#8130)', async () => {
    let probeMode: 'failed' | 'malformed' | 'found' = 'failed'
    let dispatchCount = 0
    const remoteMatches = new Map<string, BotRemoteRequestSessionMatch>()
    const findCalls: string[] = []

    const manager = new BotManager({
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
                online: true,
                self: false,
                projects: [{ path: 'C:\\work\\mono', name: 'mono' }],
                agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
                load: { cpuPct: null, memPct: null, workingSessions: 1 },
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          dispatchCount += 1
          const reqId = call.bot.requestId!
          // Remote host created the session, but the reply timed out before reaching home.
          remoteMatches.set(reqId, {
            sessionId: `remote-created-${dispatchCount}`,
            branch: `kettu/work-${dispatchCount}`,
            worktree: true,
            baseBranch: 'dev',
            createdAt: clock,
            state: {
              status: 'running',
              permissionCount: 0,
              error: null,
              lastTurnEndedAt: null,
              workPending: false,
            },
          })
          return {
            ok: false,
            code: 'timeout',
            message: 'Remote Bot bridge timed out after 120000 ms (dispatch_session).',
          }
        }
        if (call.kind === 'find_request_session') {
          findCalls.push(call.requestId)
          if (probeMode === 'failed') {
            return {
              ok: false,
              code: 'failed',
              // The dispatch's own probe comes first and logs its failure apart from the sweeps'.
              message:
                findCalls.length === 1
                  ? 'Probe after dispatch failed'
                  : 'Channel frame exceeded 32 MiB limit',
            }
          }
          if (probeMode === 'malformed') {
            return { ok: true, data: { unexpected: true } }
          }
          return { ok: true, data: remoteMatches.get(call.requestId) ?? null }
        }
        return { ok: true, data: null }
      },
      emit: () => {},
      log: (level, message) => {
        logs.push({ level, message })
      },
      now: () => clock,
      reportDebounceMs: 10,
      waitingHostReconcileMs: 25,
    })
    managers.push(manager)
    await manager.load()
    const bot = await manager.create({
      name: 'Issue Bot',
      handle: 'issuebot',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: 'win11-31', path: 'C:\\work\\mono', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
    })

    // 1. Dispatch times out while probe returns `failed` -> held in waiting_host, single dispatch.
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\mono',
      title: 'Fix failing probe duplication',
      prompt: 'Apply patch',
    })
    expect(req.status).toBe('waiting_host')
    expect(req.sessionId).toBeNull()
    expect(dispatchCount).toBe(1)

    // 2. Both host_online and periodic waiting_host reconciliation ticks fail closed on `failed`.
    await manager.onRemoteEvent({
      kind: 'host_online',
      hostId: 'win11-31',
      hostName: 'win11-31',
    })
    await vi.waitFor(() => {
      expect(findCalls.length).toBeGreaterThanOrEqual(4)
    })
    expect(dispatchCount).toBe(1)
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)).toMatchObject({
      status: 'waiting_host',
      sessionId: null,
    })
    // Identical repeated probe failures log a warning once instead of spamming every sweep.
    const failedWarns = logs.filter(
      (entry) =>
        entry.level === 'warn' && entry.message.includes('Channel frame exceeded 32 MiB limit'),
    )
    expect(failedWarns).toHaveLength(1)

    // 3. Explicit retryPending also fails closed with `unavailable` and does not duplicate.
    await expect(manager.retryPending(req.id)).rejects.toMatchObject({
      code: 'unavailable',
      message: expect.stringContaining('Channel frame exceeded 32 MiB limit'),
    })
    expect(dispatchCount).toBe(1)
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)?.status).toBe('waiting_host')

    // 4. Malformed non-null probe payload also fails closed without duplicating.
    probeMode = 'malformed'
    const callsBeforeMalformed = findCalls.length
    await vi.waitFor(() => {
      expect(findCalls.length).toBeGreaterThanOrEqual(callsBeforeMalformed + 2)
    })
    expect(dispatchCount).toBe(1)
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)?.status).toBe('waiting_host')
    expect(
      logs.some(
        (entry) =>
          entry.level === 'warn' &&
          entry.message.includes('Invalid request session lookup response'),
      ),
    ).toBe(true)

    // 5. Once the probe recovers with `found`, reconciliation adopts the existing session with zero duplicates.
    probeMode = 'found'
    await vi.waitFor(async () => {
      const current = (await manager.workOf(bot.id)).find((r) => r.id === req.id)
      expect(current?.status).toBe('running')
      expect(current?.sessionId).toBe('remote-created-1')
    })
    expect(dispatchCount).toBe(1)
  })

  it('keeps waiting_host pending across failed/offline probes until not_found confirms dispatch, and holds unstarted remote startup requests on failed probes (#8130)', async () => {
    let remoteOnline = false
    let probeMode: 'failed' | 'offline' | 'not_found' | 'found' = 'failed'
    let dispatchCount = 0
    let startupMatch: BotRemoteRequestSessionMatch | null = null

    const makeRemote = (): NonNullable<BotManagerDeps['remote']> => async (call) => {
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
              projects: [{ path: 'C:\\work\\mono', name: 'mono' }],
              agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
              load: remoteOnline ? { cpuPct: null, memPct: null, workingSessions: 0 } : null,
            },
          ],
        }
      }
      if (call.kind === 'dispatch_session') {
        dispatchCount += 1
        return {
          ok: true,
          data: {
            sessionId: `remote-fresh-${dispatchCount}`,
            branch: `kettu/fresh-${dispatchCount}`,
            worktree: true,
            baseBranch: 'dev',
          },
        }
      }
      if (call.kind === 'find_request_session') {
        if (probeMode === 'failed') {
          return { ok: false, code: 'failed', message: 'RPC error on sessions.list' }
        }
        if (probeMode === 'offline') {
          return { ok: false, code: 'timeout', message: 'Probe timed out' }
        }
        if (probeMode === 'found' && startupMatch) {
          return { ok: true, data: startupMatch }
        }
        return { ok: true, data: null }
      }
      return { ok: true, data: null }
    }

    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'Mac Studio',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: fake.bridge,
      remote: makeRemote(),
      emit: () => {},
      log: (level, message) => {
        logs.push({ level, message })
      },
      now: () => clock,
      reportDebounceMs: 10,
      waitingHostReconcileMs: 25,
    })
    managers.push(manager)
    await manager.load()
    const bot = await manager.create({
      name: 'Retry Bot',
      handle: 'retrybot',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: 'win11-31', path: 'C:\\work\\mono', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
    })

    // Host offline at dispatch -> held in waiting_host with 0 dispatches.
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\mono',
      title: 'Delayed work',
      prompt: 'Run once probe confirms not_found',
    })
    expect(req.status).toBe('waiting_host')
    expect(dispatchCount).toBe(0)

    // Host reports online, but probe fails -> stays waiting_host, 0 dispatches.
    remoteOnline = true
    probeMode = 'failed'
    await manager.onRemoteEvent({ kind: 'host_online', hostId: 'win11-31', hostName: 'win11-31' })
    await new Promise((r) => setTimeout(r, 60))
    expect(dispatchCount).toBe(0)
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)?.status).toBe('waiting_host')

    // Probe times out while list_targets is online -> retryPending fails closed, and does not call
    // the computer offline.
    probeMode = 'offline'
    await expect(manager.retryPending(req.id)).rejects.toMatchObject({
      code: 'conflict',
      message: 'win11-31 did not answer. It may still be online; try again in a moment.',
    })
    expect(dispatchCount).toBe(0)

    // Probe recovers with definitive `not_found` -> periodic reconciler dispatches exactly once.
    probeMode = 'not_found'
    await vi.waitFor(async () => {
      const current = (await manager.workOf(bot.id)).find((r) => r.id === req.id)
      expect(current?.status).toBe('running')
      expect(current?.sessionId).toBe('remote-fresh-1')
    })
    expect(dispatchCount).toBe(1)
    await manager.dispose()

    // Startup reconciliation of a crashed remote `received` request holds it in waiting_host when
    // find_request_session returns `failed`, then adopts once the probe returns `found`.
    const ledgerPath = path.join(tmpDir, 'state', 'bots-requests.json')
    const saved = JSON.parse(await readFile(ledgerPath, 'utf8')) as {
      version: number
      requests: BotRequest[]
    }
    const crashedReqId = 'req-crashed-remote-8130'
    saved.requests.push({
      id: crashedReqId,
      botId: bot.id,
      title: 'Crashed mid-dispatch',
      prompt: 'Resume after restart',
      source: { kind: 'main' },
      targetHostId: 'win11-31',
      targetHostName: 'win11-31',
      targetPlatform: 'win32',
      projectPath: 'C:\\work\\mono',
      projectName: 'mono',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'commands', web: true },
      worktree: true,
      branch: null,
      sessionId: null,
      status: 'received',
      summary: null,
      error: null,
      dedupKey: null,
      createdAt: clock,
      updatedAt: clock,
      startedAt: null,
      endedAt: null,
      archivedAt: null,
    })
    await writeFile(ledgerPath, JSON.stringify(saved, null, 2))

    probeMode = 'failed'
    dispatchCount = 0
    startupMatch = {
      sessionId: 'remote-survived-restart',
      branch: 'kettu/survived',
      worktree: true,
      baseBranch: 'dev',
      createdAt: clock,
      state: {
        status: 'running',
        permissionCount: 0,
        error: null,
        lastTurnEndedAt: null,
        workPending: false,
      },
    }

    const restarted = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'Mac Studio',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: fake.bridge,
      remote: makeRemote(),
      emit: () => {},
      log: (level, message) => {
        logs.push({ level, message })
      },
      now: () => clock + 100,
      reportDebounceMs: 10,
      waitingHostReconcileMs: 25,
    })
    managers.push(restarted)
    await restarted.load()

    await vi.waitFor(async () => {
      const current = (await restarted.workOf(bot.id)).find((r) => r.id === crashedReqId)
      expect(current?.status).toBe('waiting_host')
      expect(current?.sessionId).toBeNull()
    })
    expect(dispatchCount).toBe(0)

    probeMode = 'found'
    await vi.waitFor(async () => {
      const current = (await restarted.workOf(bot.id)).find((r) => r.id === crashedReqId)
      expect(current?.status).toBe('running')
      expect(current?.sessionId).toBe('remote-survived-restart')
    })
    expect(dispatchCount).toBe(0)
  })

  it('persists excluded remote session IDs across BotManager restarts so startup reconciliation and late events never re-adopt replaced attempts (#8157)', async () => {
    let remoteOnline = true
    let dispatchMode: 'succeed' | 'timeout' = 'succeed'
    let dispatchCount = 0
    let ignoreExcludeOnNextProbe = false
    const remoteSessions = new Map<string, BotRemoteRequestSessionMatch[]>()
    const remoteReplies = new Map<string, string>()
    const seenFindCalls: Array<{ requestId: string; excludeSessionIds?: string[] }> = []

    const makeRemote = (): NonNullable<BotManagerDeps['remote']> => async (call) => {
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
              load: remoteOnline ? { cpuPct: null, memPct: null, workingSessions: 0 } : null,
            },
          ],
        }
      }
      if (call.kind === 'dispatch_session') {
        dispatchCount += 1
        if (dispatchMode === 'timeout') {
          return {
            ok: false,
            code: 'timeout',
            message: 'Remote Bot bridge timed out after 120000 ms (dispatch_session).',
          }
        }
        const sessionId = `remote-attempt-${dispatchCount}`
        const match: BotRemoteRequestSessionMatch = {
          sessionId,
          branch: `kettu/attempt-${dispatchCount}`,
          worktree: true,
          baseBranch: 'dev',
          createdAt: clock,
          state: {
            status: 'running',
            permissionCount: 0,
            error: null,
            lastTurnEndedAt: null,
            workPending: false,
          },
        }
        const reqId = call.bot.requestId!
        const existing = remoteSessions.get(reqId) ?? []
        existing.push(match)
        remoteSessions.set(reqId, existing)
        return {
          ok: true,
          data: {
            sessionId,
            branch: match.branch,
            worktree: true,
            baseBranch: 'dev',
          },
        }
      }
      if (call.kind === 'find_request_session') {
        seenFindCalls.push({
          requestId: call.requestId,
          ...(call.excludeSessionIds ? { excludeSessionIds: [...call.excludeSessionIds] } : {}),
        })
        const list = remoteSessions.get(call.requestId) ?? []
        const excluded = ignoreExcludeOnNextProbe ? null : new Set(call.excludeSessionIds ?? [])
        ignoreExcludeOnNextProbe = false
        // Return the newest matching session, just like findRemoteBotRequestSession().
        const match = [...list].reverse().find((item) => !excluded || !excluded.has(item.sessionId))
        return { ok: true, data: match ?? null }
      }
      if (call.kind === 'session_state') {
        for (const list of remoteSessions.values()) {
          const found = list.find((item) => item.sessionId === call.sessionId)
          if (found) return { ok: true, data: found.state }
        }
        return { ok: false, code: 'not_found', message: 'Session not found.' }
      }
      if (call.kind === 'read_session_reply') {
        return { ok: true, data: remoteReplies.get(call.sessionId) ?? null }
      }
      return { ok: true, data: null }
    }

    const createManager = (waitingHostReconcileMs = 0) => {
      const m = new BotManager({
        userDataPath: tmpDir,
        platform: 'darwin',
        hostName: () => 'Mac Studio',
        settings: () => makeHostSettings(),
        projects: () => [],
        agents: () => [fakeAgent('claude-code', 'Claude Code')],
        sessions: fake.bridge,
        remote: makeRemote(),
        emit: () => {},
        log: () => {},
        now: () => clock,
        reportDebounceMs: 10,
        waitingHostReconcileMs,
      })
      managers.push(m)
      return m
    }

    // 1. Initial dispatch creates remote-attempt-1, which then fails remotely.
    const manager1 = createManager()
    await manager1.load()
    const bot = await manager1.create({
      name: 'Restart Retry Bot',
      handle: 'restartretry',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: 'win11-31', path: 'C:\\work\\app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 6 },
    })

    const req = await manager1.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\app',
      title: 'Remote retry across restarts',
      prompt: 'Run build',
    })
    expect(req.status).toBe('running')
    expect(req.sessionId).toBe('remote-attempt-1')
    expect(req.ignoredRemoteSessionIds).toBeUndefined()

    const attempt1 = remoteSessions.get(req.id)![0]!
    attempt1.state = {
      status: 'failed',
      permissionCount: 0,
      error: 'First attempt crashed',
      lastTurnEndedAt: clock,
      lastTurnReason: 'failed',
      workPending: false,
    }
    await manager1.onRemoteEvent({
      kind: 'session_update',
      hostId: 'win11-31',
      sessionId: 'remote-attempt-1',
      status: 'failed',
      permissionCount: 0,
      error: 'First attempt crashed',
    })
    expect((await manager1.workOf(bot.id)).find((r) => r.id === req.id)?.status).toBe('failed')

    // 2. Retry times out before creating a replacement session -> waiting_host with persisted exclusion.
    clock += 100
    dispatchMode = 'timeout'
    const retried1 = await manager1.retryPending(req.id)
    expect(retried1.status).toBe('waiting_host')
    expect(retried1.sessionId).toBeNull()
    expect(retried1.ignoredRemoteSessionIds).toEqual(['remote-attempt-1'])

    const savedAfterRetry1 = await new BotStorage(tmpDir, () => {}).loadRequests()
    expect(savedAfterRetry1.find((r) => r.id === req.id)?.ignoredRemoteSessionIds).toEqual([
      'remote-attempt-1',
    ])

    // 3. Restart Kettu (dispose and recreate BotManager from persisted storage).
    await manager1.dispose()
    seenFindCalls.length = 0
    remoteOnline = false

    const manager2 = createManager()
    await manager2.load()

    // While waiting_host after restart, neither a stale session_update nor a late dispatch result
    // for remote-attempt-1 may re-adopt the replaced session.
    await manager2.onRemoteEvent({
      kind: 'session_update',
      hostId: 'win11-31',
      sessionId: 'remote-attempt-1',
      botId: bot.id,
      botRequestId: req.id,
      status: 'failed',
      permissionCount: 0,
      error: 'First attempt crashed',
    })
    await manager2.onLateRemoteDispatchResult({
      hostId: 'win11-31',
      botId: bot.id,
      requestId: req.id,
      data: { sessionId: 'remote-attempt-1', branch: 'kettu/attempt-1', worktree: true },
    })
    expect((await manager2.workOf(bot.id)).find((r) => r.id === req.id)).toMatchObject({
      status: 'waiting_host',
      sessionId: null,
      ignoredRemoteSessionIds: ['remote-attempt-1'],
    })

    // Host comes online: reconciliation probes with excludeSessionIds: ['remote-attempt-1'],
    // does NOT re-adopt remote-attempt-1, and dispatches replacement remote-attempt-3.
    clock += 100
    remoteOnline = true
    dispatchMode = 'succeed'
    await manager2.onRemoteEvent({
      kind: 'host_online',
      hostId: 'win11-31',
      hostName: 'win11-31',
    })

    await vi.waitFor(async () => {
      const current = (await manager2.workOf(bot.id)).find((r) => r.id === req.id)
      expect(current?.status).toBe('running')
      expect(current?.sessionId).toBe('remote-attempt-3')
    })
    expect(seenFindCalls).toContainEqual({
      requestId: req.id,
      excludeSessionIds: ['remote-attempt-1'],
    })

    // 4. Second live attempt also fails, retry #2 times out, and Kettu restarts a second time.
    clock += 100
    const attempt2 = remoteSessions.get(req.id)!.find((s) => s.sessionId === 'remote-attempt-3')!
    attempt2.state = {
      status: 'failed',
      permissionCount: 0,
      error: 'Second attempt crashed',
      lastTurnEndedAt: clock,
      lastTurnReason: 'failed',
      workPending: false,
    }
    await manager2.onRemoteEvent({
      kind: 'session_update',
      hostId: 'win11-31',
      sessionId: 'remote-attempt-3',
      status: 'failed',
      permissionCount: 0,
      error: 'Second attempt crashed',
    })
    expect((await manager2.workOf(bot.id)).find((r) => r.id === req.id)?.status).toBe('failed')

    dispatchMode = 'timeout'
    const retried2 = await manager2.retryPending(req.id)
    expect(retried2.status).toBe('waiting_host')
    expect(retried2.sessionId).toBeNull()
    expect(retried2.ignoredRemoteSessionIds).toEqual(['remote-attempt-1', 'remote-attempt-3'])
    await manager2.dispose()

    // 5. Third manager boots directly with remote online; startup reconciliation excludes BOTH
    //    prior replaced session IDs (and defends locally even if the remote probe ignores exclusions)
    //    and dispatches replacement remote-attempt-5 cleanly.
    clock += 100
    seenFindCalls.length = 0
    dispatchMode = 'succeed'
    ignoreExcludeOnNextProbe = true
    const manager3 = createManager(25)
    await manager3.load()

    await vi.waitFor(async () => {
      const current = (await manager3.workOf(bot.id)).find((r) => r.id === req.id)
      expect(current?.status).toBe('running')
      expect(current?.sessionId).toBe('remote-attempt-5')
    })
    expect(seenFindCalls.some((call) => call.requestId === req.id)).toBe(true)
    for (const call of seenFindCalls.filter((c) => c.requestId === req.id)) {
      expect(call.excludeSessionIds).toEqual(['remote-attempt-1', 'remote-attempt-3'])
    }
    expect((await manager3.workOf(bot.id)).find((r) => r.id === req.id)).toMatchObject({
      status: 'running',
      sessionId: 'remote-attempt-5',
      ignoredRemoteSessionIds: ['remote-attempt-1', 'remote-attempt-3'],
    })

    // Confirm replacement attempt can finish cleanly as delivered.
    remoteReplies.set('remote-attempt-5', 'Third attempt succeeded.')
    await manager3.onRemoteEvent({
      kind: 'session_update',
      hostId: 'win11-31',
      sessionId: 'remote-attempt-5',
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock + 50,
      lastTurnReason: 'end_turn',
    })
    expect((await manager3.workOf(bot.id)).find((r) => r.id === req.id)).toMatchObject({
      status: 'delivered',
      sessionId: 'remote-attempt-5',
      summary: 'Third attempt succeeded.',
    })
  })

  it('preserves ignoredRemoteSessionIds across queued retries, stale received startup reconciliation, and legacy ledger entries without the field (#8157)', async () => {
    let dispatchMode: 'succeed' | 'timeout' = 'succeed'
    let dispatchCount = 0
    const seenFindCalls: Array<{ requestId: string; excludeSessionIds?: string[] }> = []
    const remoteSessions = new Map<string, BotRemoteRequestSessionMatch[]>()

    const makeRemote = (): NonNullable<BotManagerDeps['remote']> => async (call) => {
      if (call.kind === 'list_targets') {
        return {
          ok: true,
          data: [
            {
              hostId: 'win11-31',
              name: 'win11-31',
              platform: 'win32',
              online: true,
              self: false,
              projects: [{ path: 'C:\\work\\app', name: 'app' }],
              agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
              load: { cpuPct: null, memPct: null, workingSessions: 0 },
            },
          ],
        }
      }
      if (call.kind === 'dispatch_session') {
        dispatchCount += 1
        if (dispatchMode === 'timeout') {
          return {
            ok: false,
            code: 'timeout',
            message: 'Remote Bot bridge timed out after 120000 ms (dispatch_session).',
          }
        }
        const sessionId = `remote-q-${dispatchCount}`
        const reqId = call.bot.requestId!
        const list = remoteSessions.get(reqId) ?? []
        list.push({
          sessionId,
          branch: `kettu/q-${dispatchCount}`,
          worktree: true,
          baseBranch: 'dev',
          createdAt: clock,
          state: {
            status: 'running',
            permissionCount: 0,
            error: null,
            lastTurnEndedAt: null,
            workPending: false,
          },
        })
        remoteSessions.set(reqId, list)
        return { ok: true, data: { sessionId, branch: `kettu/q-${dispatchCount}`, worktree: true } }
      }
      if (call.kind === 'find_request_session') {
        seenFindCalls.push({
          requestId: call.requestId,
          ...(call.excludeSessionIds ? { excludeSessionIds: [...call.excludeSessionIds] } : {}),
        })
        const excluded = new Set(call.excludeSessionIds ?? [])
        const match = [...(remoteSessions.get(call.requestId) ?? [])]
          .reverse()
          .find((item) => !excluded.has(item.sessionId))
        return { ok: true, data: match ?? null }
      }
      if (call.kind === 'session_state') {
        for (const list of remoteSessions.values()) {
          const found = list.find((item) => item.sessionId === call.sessionId)
          if (found) return { ok: true, data: found.state }
        }
        return { ok: false, code: 'not_found', message: 'Session not found.' }
      }
      return { ok: true, data: null }
    }

    const createManager = () => {
      const m = new BotManager({
        userDataPath: tmpDir,
        platform: 'darwin',
        hostName: () => 'Mac Studio',
        settings: () => makeHostSettings(),
        projects: () => [],
        agents: () => [fakeAgent('claude-code', 'Claude Code')],
        sessions: fake.bridge,
        remote: makeRemote(),
        emit: () => {},
        log: () => {},
        now: () => clock,
        reportDebounceMs: 10,
        waitingHostReconcileMs: 0,
      })
      managers.push(m)
      return m
    }

    // 1. Concurrency cap of 1 forces retry into `queued`; old remote sessionId must persist.
    const manager1 = createManager()
    await manager1.load()
    const bot = await manager1.create({
      name: 'Queued Retry Bot',
      handle: 'queuedretry',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: 'win11-31', path: 'C:\\work\\app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 1 },
    })

    const req1 = await manager1.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\app',
      title: 'Queued retry job',
      prompt: 'Build first',
    })
    expect(req1.sessionId).toBe('remote-q-1')

    await manager1.onRemoteEvent({
      kind: 'session_update',
      hostId: 'win11-31',
      sessionId: 'remote-q-1',
      status: 'failed',
      permissionCount: 0,
      error: 'Crashed',
    })
    remoteSessions.get(req1.id)![0]!.state.status = 'failed'

    // Occupy the single concurrency slot with another remote request, then retry req1 -> queued.
    const blocker = await manager1.dispatch({
      botId: bot.id,
      targetHostId: 'win11-31',
      projectPath: 'C:\\work\\app',
      title: 'Blocker job',
      prompt: 'Hold slot',
    })
    expect(blocker.status).toBe('running')

    const queuedRetry = await manager1.retryPending(req1.id)
    expect(queuedRetry.status).toBe('queued')
    expect(queuedRetry.sessionId).toBeNull()
    expect(queuedRetry.ignoredRemoteSessionIds).toEqual(['remote-q-1'])
    await manager1.dispose()

    // Also inject: (a) a persisted `received` retry with ignoredRemoteSessionIds, and
    // (b) a legacy `waiting_host` record without the `ignoredRemoteSessionIds` key.
    const ledgerPath = path.join(tmpDir, 'state', 'bots-requests.json')
    const saved = JSON.parse(await readFile(ledgerPath, 'utf8')) as {
      version: number
      requests: BotRequest[]
    }
    const staleReceivedId = 'req-stale-received-8157'
    const legacyWaitingId = 'req-legacy-waiting-8157'
    remoteSessions.set(staleReceivedId, [
      {
        sessionId: 'remote-stale-old',
        branch: 'kettu/stale-old',
        worktree: true,
        baseBranch: 'dev',
        createdAt: clock,
        state: {
          status: 'failed',
          permissionCount: 0,
          error: 'Stale failed attempt',
          lastTurnEndedAt: clock,
          lastTurnReason: 'failed',
          workPending: false,
        },
      },
    ])
    saved.requests.push(
      {
        id: staleReceivedId,
        botId: bot.id,
        title: 'Stale received retry',
        prompt: 'Retry after crash',
        source: { kind: 'main' },
        targetHostId: 'win11-31',
        targetHostName: 'win11-31',
        targetPlatform: 'win32',
        projectPath: 'C:\\work\\app',
        projectName: 'app',
        agentId: 'claude-code',
        model: null,
        scope: { level: 'commands', web: true },
        worktree: true,
        branch: null,
        sessionId: null,
        ignoredRemoteSessionIds: ['remote-stale-old'],
        status: 'received',
        summary: null,
        error: null,
        dedupKey: null,
        createdAt: clock,
        updatedAt: clock,
        startedAt: null,
        endedAt: null,
        archivedAt: null,
      },
      {
        id: legacyWaitingId,
        botId: bot.id,
        title: 'Legacy waiting record',
        prompt: 'Old schema without ignoredRemoteSessionIds',
        source: { kind: 'main' },
        targetHostId: 'win11-31',
        targetHostName: 'win11-31',
        targetPlatform: 'win32',
        projectPath: 'C:\\work\\app',
        projectName: 'app',
        agentId: 'claude-code',
        model: null,
        scope: { level: 'commands', web: true },
        worktree: true,
        branch: null,
        sessionId: null,
        status: 'waiting_host',
        summary: null,
        error: null,
        dedupKey: null,
        createdAt: clock,
        updatedAt: clock,
        startedAt: null,
        endedAt: null,
        archivedAt: null,
      },
    )
    await writeFile(ledgerPath, JSON.stringify(saved))

    // 2. Restart manager: reconcileStaleUnstartedWork excludes `remote-stale-old` (fails instead of
    //    re-adopting the old failed session), legacy record loads cleanly without excludeSessionIds,
    //    and once blocker finishes, queued req1 drains and still excludes `remote-q-1` on timeout.
    dispatchMode = 'timeout'
    seenFindCalls.length = 0
    const manager2 = createManager()
    await manager2.load()

    await vi.waitFor(async () => {
      const work = await manager2.workOf(bot.id)
      const stale = work.find((r) => r.id === staleReceivedId)
      expect(stale?.status).toBe('failed')
      expect(stale?.sessionId).toBeNull()
    })
    expect(seenFindCalls).toContainEqual({
      requestId: staleReceivedId,
      excludeSessionIds: ['remote-stale-old'],
    })

    // Legacy waiting_host record loaded cleanly with ignoredRemoteSessionIds omitted.
    await vi.waitFor(() => {
      expect(seenFindCalls.some((call) => call.requestId === legacyWaitingId)).toBe(true)
    })
    const legacyCall = seenFindCalls.find((call) => call.requestId === legacyWaitingId)
    expect(legacyCall?.excludeSessionIds).toBeUndefined()
    const legacyAfter = (await manager2.workOf(bot.id)).find((r) => r.id === legacyWaitingId)
    expect(legacyAfter?.ignoredRemoteSessionIds).toBeUndefined()

    // Finish blocker so queued req1 drains; its timed-out dispatch must still exclude `remote-q-1`.
    await manager2.onRemoteEvent({
      kind: 'session_update',
      hostId: 'win11-31',
      sessionId: blocker.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock + 50,
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(async () => {
      const current = (await manager2.workOf(bot.id)).find((r) => r.id === req1.id)
      expect(current?.status).toBe('waiting_host')
      expect(current?.sessionId).toBeNull()
    })
    expect(seenFindCalls).toContainEqual({
      requestId: req1.id,
      excludeSessionIds: ['remote-q-1'],
    })
  })
})
