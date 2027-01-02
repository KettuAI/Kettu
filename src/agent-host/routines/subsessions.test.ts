// Regression tests for #12918: `allowSubsessions: true` Bot Routine keeps both the routine run
// and parent BotRequest open while `report: true` child sessions run within `timeLimitMinutes`,
// wakes via `reportToFolderWork` for summary turns, and finishes once no open child work remains
// (or on timeout).

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotRequest } from '@shared/bots'
import type { RoutineRun, RoutineView } from '@shared/routines'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { BotManager } from '../bots/manager'
import type { BotManagerDeps, BotSessionBridge } from '../bots/manager-deps'
import { routineBots } from '../host/routine-bots'
import { followUpReport } from '../session-tools/bot-replies'
import { hasOpenReportingChildSessions } from '../sessions/routine-children'
import type { Live } from '../sessions/live'
import type { SessionRecord } from '../storage'
import { routinesFile } from '../storage'
import type { ThreadStore } from '../threads/store'
import type { RoutineCallName, RoutineCalls } from './calls'
import type { RoutineSessions } from './hooks'
import { RoutinesManager } from './manager'
import { settleWaitingRoutineRun } from './subsessions'

const APP = '/Users/dev/app'
const NOW = Date.UTC(2026, 11, 28, 9, 0, 0)

const tmpDirs: string[] = []
const botManagers: BotManager[] = []
const routineManagers: RoutinesManager[] = []

afterEach(async () => {
  for (const rmgr of routineManagers.splice(0)) await rmgr.shutdown()
  for (const bmgr of botManagers.splice(0)) await bmgr.dispose()
  for (const dir of tmpDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

class MemoryRoutineStore {
  readonly runs = new Map<string, RoutineRun>()

  async routine<K extends RoutineCallName>(
    name: K,
    params: RoutineCalls[K]['params'],
  ): Promise<RoutineCalls[K]['result']> {
    const byRoutine = (routineId: string) =>
      [...this.runs.values()].filter((run) => run.routineId === routineId)
    if (name === 'put') {
      const { run } = params as RoutineCalls['put']['params']
      this.runs.set(run.id, structuredClone(run))
      return null as RoutineCalls[K]['result']
    }
    if (name === 'active') {
      const active = new Set(['queued', 'starting', 'running', 'waiting'])
      return [...this.runs.values()]
        .filter((run) => active.has(run.status))
        .map((run) => structuredClone(run)) as RoutineCalls[K]['result']
    }
    if (name === 'stats') {
      const { routineId } = params as RoutineCalls['stats']['params']
      const list = byRoutine(routineId).sort(
        (a, b) => (b.startedAt ?? b.endedAt ?? 0) - (a.startedAt ?? a.endedAt ?? 0),
      )
      const active = list.find((run) =>
        ['queued', 'starting', 'running', 'waiting'].includes(run.status),
      )
      const last = list.find((run) => run.endedAt !== null) ?? null
      return {
        runs: list.length,
        sessions: list.filter((run) => run.sessionId !== null).length,
        unseenFailed: 0,
        unseenEnded: 0,
        last: last ? structuredClone(last) : null,
        active: active ? structuredClone(active) : null,
        recent: list.slice(0, 5).map((run) => structuredClone(run)),
      } as RoutineCalls[K]['result']
    }
    if (name === 'deliver') {
      const { runId, delivery } = params as RoutineCalls['deliver']['params']
      const run = this.runs.get(runId)
      if (!run) return null as RoutineCalls[K]['result']
      const next = { ...run, delivery }
      this.runs.set(runId, next)
      return structuredClone(next) as RoutineCalls[K]['result']
    }
    if (name === 'beyond' || name === 'clearSession' || name === 'markSeen') {
      return [] as unknown as RoutineCalls[K]['result']
    }
    if (name === 'page') {
      return { runs: [], older: null } as unknown as RoutineCalls[K]['result']
    }
    return null as RoutineCalls[K]['result']
  }
}

function createSignalMap() {
  const done = new Set<string>()
  const waiters = new Map<string, (() => void)[]>()
  return {
    resolve(key: string): void {
      done.add(key)
      for (const wake of waiters.get(key) ?? []) wake()
      waiters.delete(key)
    },
    wait(key: string): Promise<void> {
      if (done.has(key)) return Promise.resolve()
      return new Promise((resolve) => {
        const list = waiters.get(key) ?? []
        list.push(resolve)
        waiters.set(key, list)
      })
    },
  }
}

async function createBotRoutineHarness(options?: {
  minuteMs?: number
  deliverReportImpl?: (sessionId: string, text: string) => Promise<boolean>
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-routine-subsessions-'))
  tmpDirs.push(dir)
  let clock = NOW
  let seq = 0
  const deliveredReports: { sessionId: string; text: string }[] = []
  const routineDeliveries: { runId: string; text: string }[] = []
  const sessionStates = new Map<string, SessionSummary['status']>()
  const repliesBySession = new Map<string, string>()
  const cancelledSessions: string[] = []
  const views = new Map<string, RoutineView>()

  const routineSessions: RoutineSessions = {
    createRun: async (params) => {
      const id = `routine-sess-${++seq}`
      sessionStates.set(id, 'running')
      routines.hooks.sessionCreated(id, params.routine)
      return { id, status: 'running', branch: null } as unknown as SessionSummary
    },
    cancel: async (sessionId) => {
      cancelledSessions.push(sessionId)
      sessionStates.set(sessionId, 'ready')
    },
    delete: async (sessionId) => {
      sessionStates.delete(sessionId)
    },
    has: (sessionId) => sessionStates.has(sessionId),
    runHold: () => null,
    settledRunHold: async () => null,
    summary: (sessionId) =>
      sessionStates.has(sessionId)
        ? ({
            id: sessionId,
            status: sessionStates.get(sessionId)!,
            archivedAt: null,
          } as SessionSummary)
        : null,
  }

  const bridge = {
    createMainSession: async () => ({ sessionId: `main-${++seq}` }),
    createWorkSession: async () => {
      const sessionId = `child-${++seq}`
      sessionStates.set(sessionId, 'running')
      return { sessionId, branch: null }
    },
    sendMessage: async () => {},
    deliverReport: async (sessionId: string, text: string) => {
      deliveredReports.push({ sessionId, text })
      if (options?.deliverReportImpl) return options.deliverReportImpl(sessionId, text)
      return true
    },
    addNotice: () => {},
    readLatestReply: async (sessionId: string) => repliesBySession.get(sessionId) ?? null,
    archiveSession: async () => {},
    deleteSession: async () => {},
    renameSession: () => {},
    countBotWorkSessions: () => 0,
    isBotMainNonEmpty: () => true,
    hasActiveMainSession: () => true,
    chatSessionState: () => 'active',
    isSessionRunning: (sessionId: string) => sessionStates.get(sessionId) === 'running',
    workState: (sessionId: string) => ({
      status: sessionStates.get(sessionId) ?? 'ready',
      permissionCount: 0,
      archivedAt: null,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    }),
    upsertReceiptJob: () => {},
    addHandoffEntry: () => null,
    updateHandoffEntry: () => {},
  } as unknown as BotSessionBridge

  const store = new MemoryRoutineStore()
  const runRecorded = createSignalMap()
  const runEndedNotified = createSignalMap()
  const runDelivered = createSignalMap()

  const botBridge = routineBots(() => bots)
  const routines = new RoutinesManager({
    userDataPath: dir,
    file: routinesFile(dir, () => {}),
    threads: store as unknown as ThreadStore,
    sessions: routineSessions,
    agents: {
      limits: () => [],
      modelOption: () => undefined,
      readLimits: async () => {},
      name: () => 'Claude Code',
    },
    bots: {
      ...botBridge,
      recordRun: async (params) => {
        await botBridge.recordRun(params)
        runRecorded.resolve(params.run.id)
      },
      notifyRunEnded: async (botId, routine, run) => {
        await botBridge.notifyRunEnded(botId, routine, run)
        runEndedNotified.resolve(run.id)
      },
      deliverResult: async (_routine, run, text) => {
        routineDeliveries.push({ runId: run.id, text })
        runDelivered.resolve(run.id)
        return { direct: true, channelTitle: 'Chat', chatTitle: 'Chat', state: 'sent', at: clock }
      },
    },
    log: () => {},
    events: {
      changed: (view) => views.set(view.id, view),
      removed: (id) => views.delete(id),
      run: () => {},
      working: () => {},
      attention: () => {},
      paused: () => {},
    },
    resolveProject: async (p) => p,
    now: () => clock,
    timings: { minuteMs: options?.minuteMs ?? 60_000 },
  })
  routineManagers.push(routines)

  const bots = new BotManager({
    userDataPath: dir,
    platform: 'darwin',
    homeDir: dir,
    hostName: () => 'Mac',
    settings: () => ({ ...DEFAULT_SETTINGS, locale: 'en', startModes: {} }),
    projects: () => [{ path: APP, name: 'app', missing: false, lastOpenedAt: 1 }],
    agents: () => [],
    sessions: bridge,
    routineReportPolicy: (routineId: string) => routines.reportPolicyOf(routineId),
    onRoutineChildWorkSettled: (sessionId: string) => routines.settleWaitingRun(sessionId),
    emit: () => {},
    log: () => {},
    now: () => clock,
    reportDebounceMs: 5,
  } as unknown as BotManagerDeps)
  botManagers.push(bots)

  await routines.load()
  await bots.load()

  const bot = await bots.create({
    name: 'Reviewer',
    handle: 'reviewer',
    agentId: 'claude-code',
    grants: [{ kind: 'project', hostId: null, path: APP, level: 'commands' }],
  })
  await bots.ensureMainSession(bot.id)

  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  }

  const waitForRunReady = async (runId: string): Promise<string> => {
    await runRecorded.wait(runId)
    return store.runs.get(runId)!.sessionId!
  }

  const waitForRunSettled = async (
    runId: string,
    opts?: { expectDelivery?: boolean },
  ): Promise<void> => {
    await runEndedNotified.wait(runId)
    if (opts?.expectDelivery) await runDelivered.wait(runId)
  }

  const finishChild = async (child: BotRequest, reply: string) => {
    repliesBySession.set(child.sessionId!, reply)
    sessionStates.set(child.sessionId!, 'ready')
    clock += 1_000
    await bots.onLocalSessionUpdate({
      sessionId: child.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    await settle()
  }

  const failChild = async (child: BotRequest, error: string) => {
    sessionStates.set(child.sessionId!, 'failed')
    clock += 1_000
    await bots.onLocalSessionUpdate({
      sessionId: child.sessionId!,
      status: 'failed',
      permissionCount: 0,
      error,
      lastTurnEndedAt: clock,
      lastTurnReason: 'failed',
    })
    await settle()
  }

  const findWork = async (id: string) => (await bots.workOf(bot.id)).find((r) => r.id === id)!

  return {
    bots,
    routines,
    bot,
    store,
    views,
    deliveredReports,
    routineDeliveries,
    sessionStates,
    repliesBySession,
    cancelledSessions,
    finishChild,
    failChild,
    findWork,
    settle,
    waitForRunReady,
    waitForRunSettled,
    advanceClock: (ms: number) => {
      clock += ms
    },
    getClock: () => clock,
  }
}

describe('allowSubsessions Bot Routine lifecycle (#12918)', () => {
  it('reports a successful follow-up to a previously quiet Routine child once (#14841)', async () => {
    const h = await createBotRoutineHarness()
    const routine = await h.routines.create({
      name: 'Revision',
      prompt: 'Delegate a revision',
      agentId: 'claude-code',
      projectPath: null,
      botId: h.bot.id,
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
      scope: { level: 'commands', web: false },
      allowSubsessions: true,
      timeLimitMinutes: 30,
      keptRunSessions: 25,
    })
    const run = await h.routines.runNow(routine.id)
    const caller = await h.waitForRunReady(run.id)
    h.routines.hooks.turnStarted(caller)
    const child = await h.bots.dispatch({
      botId: h.bot.id,
      parentSessionId: caller,
      targetHostId: null,
      projectPath: APP,
      title: 'Quiet child',
      prompt: 'Inspect',
      report: false,
    })
    expect(child.source).toMatchObject({ kind: 'routine', reportPolicy: 'on_error' })
    const generic = followUpReport(
      {
        botReportsWorkTo: (...args) => h.bots.reportsWorkSessionTo(...args),
        botFollowUpReport: (...args) => h.bots.keepFollowUpReport(...args),
      },
      null,
      child.sessionId!,
      caller,
      true,
      null,
    )
    expect(generic).toBe(false)
    await h.finishChild(child, 'Revision ready')
    expect(h.deliveredReports.map((r) => r.sessionId)).toEqual([caller])
    expect(h.deliveredReports[0]!.text).toContain('Revision ready')
  })

  it('keeps routine run and parent BotRequest open across Turn 1 while report:true children run, wakes via reportToFolderWork, and finishes on final summary turn', async () => {
    const h = await createBotRoutineHarness()
    const created = await h.routines.create({
      name: 'Async Review Digest',
      prompt: 'Dispatch two parallel reviews and summarize when both report back.',
      agentId: 'claude-code',
      projectPath: null,
      botId: h.bot.id,
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
      scope: { level: 'commands', web: false },
      allowSubsessions: true,
      reportPolicy: 'always',
      timeLimitMinutes: 60,
      keptRunSessions: 25,
    })
    await h.routines.setDelivery(created.id, {
      botId: h.bot.id,
      direct: true,
      channelKey: 'direct',
      chatId: 'chat-1',
      channelTitle: 'Chat',
      chatTitle: 'Chat',
    })

    const run = await h.routines.runNow(created.id)
    const routineSessionId = await h.waitForRunReady(run.id)
    expect(routineSessionId).toBeTruthy()
    h.routines.hooks.turnStarted(routineSessionId)

    const parentReq = (await h.bots.workOf(h.bot.id)).find(
      (r) => r.source.kind === 'routine' && r.source.runId === run.id && !r.parentRequestId,
    )!
    expect(parentReq.status).toBe('running')

    // Turn 1 dispatches two async `report: true` child sessions.
    const child1 = await h.bots.dispatch({
      botId: h.bot.id,
      parentSessionId: routineSessionId,
      targetHostId: null,
      projectPath: APP,
      title: 'Review A',
      prompt: 'Review module A',
    })
    const child2 = await h.bots.dispatch({
      botId: h.bot.id,
      parentSessionId: routineSessionId,
      targetHostId: null,
      projectPath: APP,
      title: 'Review B',
      prompt: 'Review module B',
    })
    expect(child1.parentRequestId).toBe(parentReq.id)
    expect(child2.parentRequestId).toBe(parentReq.id)

    // Turn 1 ends while both children are still active.
    h.repliesBySession.set(routineSessionId, 'Dispatched Review A and B, waiting for reports.')
    h.sessionStates.set(routineSessionId, 'ready')
    h.advanceClock(2_000)
    await h.bots.onLocalSessionUpdate({
      sessionId: routineSessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.getClock(),
      lastTurnReason: 'end_turn',
    })
    h.routines.hooks.turnEnded(routineSessionId, {
      stopReason: 'end_turn',
      error: null,
      output: 'Dispatched Review A and B, waiting for reports.',
      usage: {
        total: 100,
        input: 60,
        output: 40,
        thought: null,
        cacheRead: null,
        cacheWrite: null,
      },
      changedFiles: ['a.ts'],
    })
    await h.settle()

    // Routine run and parent BotRequest MUST remain open.
    expect(h.routines.hooks.isRunActive?.(routineSessionId)).toBe(true)
    expect(h.store.runs.get(run.id)?.status).toBe('running')
    expect((await h.findWork(parentReq.id)).status).toBe('running')
    expect(h.routineDeliveries).toEqual([])

    // Child 1 completes -> wakes routine via reportToFolderWork.
    await h.finishChild(child1, 'Module A looks solid.')
    expect(h.deliveredReports).toHaveLength(1)
    expect(h.deliveredReports[0]?.sessionId).toBe(routineSessionId)
    expect(h.deliveredReports[0]?.text).toContain('Review A')
    expect(h.deliveredReports[0]?.text).toContain('Module A looks solid.')

    // Routine executes Turn 2 while Child 2 is still running -> still stays open.
    h.sessionStates.set(routineSessionId, 'running')
    h.routines.hooks.turnStarted(routineSessionId)
    h.sessionStates.set(routineSessionId, 'ready')
    h.advanceClock(2_000)
    await h.bots.onLocalSessionUpdate({
      sessionId: routineSessionId,
      status: 'ready',
      permissionCount: 0,
      workPending: false,
      lastTurnEndedAt: h.getClock(),
      lastTurnReason: 'end_turn',
    })
    h.routines.hooks.turnEnded(routineSessionId, {
      stopReason: 'end_turn',
      error: null,
      output: 'Received Review A, waiting for Review B.',
      usage: { total: 50, input: 30, output: 20, thought: null, cacheRead: null, cacheWrite: null },
      changedFiles: [],
    })
    await h.settle()
    expect(h.routines.hooks.isRunActive?.(routineSessionId)).toBe(true)
    expect(h.store.runs.get(run.id)?.status).toBe('running')
    expect((await h.findWork(parentReq.id)).status).toBe('running')

    // Child 2 completes -> wakes routine via reportToFolderWork for final summary turn.
    await h.finishChild(child2, 'Module B has 1 minor warning.')
    expect(h.deliveredReports).toHaveLength(2)
    expect(h.deliveredReports[1]?.sessionId).toBe(routineSessionId)
    expect(h.deliveredReports[1]?.text).toContain('Review B')

    // Final summary Turn 3 ends with NO open child work remaining.
    const finalSummary = 'Final digest: Module A solid; Module B has 1 minor warning.'
    h.repliesBySession.set(routineSessionId, finalSummary)
    h.sessionStates.set(routineSessionId, 'running')
    h.routines.hooks.turnStarted(routineSessionId)
    h.sessionStates.set(routineSessionId, 'ready')
    h.advanceClock(2_000)
    h.routines.hooks.turnEnded(routineSessionId, {
      stopReason: 'end_turn',
      error: null,
      output: finalSummary,
      usage: { total: 80, input: 50, output: 30, thought: null, cacheRead: null, cacheWrite: null },
      changedFiles: ['b.ts'],
    })
    await h.waitForRunSettled(run.id, { expectDelivery: true })

    expect(h.routines.hooks.isRunActive?.(routineSessionId)).toBe(false)
    const settledRun = h.store.runs.get(run.id)!
    expect(settledRun.status).toBe('succeeded')
    expect(settledRun.output).toBe(finalSummary)
    expect(settledRun.usage?.total).toBe(230)
    expect(settledRun.changedFiles).toEqual(['a.ts', 'b.ts'])
    expect((await h.findWork(parentReq.id)).status).toBe('delivered')
    expect((await h.findWork(parentReq.id)).summary).toBe(finalSummary)
    expect(h.routineDeliveries).toEqual([{ runId: run.id, text: finalSummary }])
  })

  it('settles a waiting allowSubsessions routine cleanly on timeLimitMinutes timeout and ignores late child callbacks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      vi.setSystemTime(NOW)
      const h = await createBotRoutineHarness({ minuteMs: 20 })
      const created = await h.routines.create({
        name: 'Timed Async Digest',
        prompt: 'Dispatch slow child work.',
        agentId: 'claude-code',
        projectPath: null,
        botId: h.bot.id,
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
        scope: { level: 'commands', web: false },
        allowSubsessions: true,
        timeLimitMinutes: 15,
        keptRunSessions: 25,
      })

      const run = await h.routines.runNow(created.id)
      const routineSessionId = await h.waitForRunReady(run.id)
      h.routines.hooks.turnStarted(routineSessionId)

      const parentReq = (await h.bots.workOf(h.bot.id)).find(
        (r) => r.source.kind === 'routine' && r.source.runId === run.id && !r.parentRequestId,
      )!
      const slowChild = await h.bots.dispatch({
        botId: h.bot.id,
        parentSessionId: routineSessionId,
        targetHostId: null,
        projectPath: APP,
        title: 'Slow Review',
        prompt: 'Take a long time',
      })

      h.sessionStates.set(routineSessionId, 'ready')
      h.routines.hooks.turnEnded(routineSessionId, {
        stopReason: 'end_turn',
        error: null,
        output: 'Waiting on Slow Review.',
        usage: null,
        changedFiles: [],
      })
      expect(h.routines.hooks.isRunActive?.(routineSessionId)).toBe(true)
      expect(h.store.runs.get(run.id)?.status).toBe('running')

      // Advance past timeLimitMinutes (15 * 20ms = 300ms).
      h.advanceClock(350)
      await vi.advanceTimersByTimeAsync(350)
      await h.waitForRunSettled(run.id)

      expect(h.store.runs.get(run.id)?.status).toBe('timed_out')
      expect(h.routines.hooks.isRunActive?.(routineSessionId)).toBe(false)
      expect((await h.findWork(parentReq.id)).status).toBe('failed')

      // Late child completion after timeout must NOT wake the timed-out routine session.
      h.repliesBySession.set(slowChild.sessionId!, 'Finished too late.')
      h.sessionStates.set(slowChild.sessionId!, 'ready')
      await h.bots.onLocalSessionUpdate({
        sessionId: slowChild.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: h.getClock() + 1000,
        lastTurnReason: 'end_turn',
      })
      await vi.advanceTimersByTimeAsync(50)
      await h.settle()
      expect(h.deliveredReports).toEqual([])
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('does not hold routine open for fire-and-forget report:false child work, and settles if a child report is dropped', async () => {
    // 1. report: false child finishes routine on Turn 1 without waiting.
    const h1 = await createBotRoutineHarness()
    const r1 = await h1.routines.create({
      name: 'Fire and Forget',
      prompt: 'Kick off quiet child.',
      agentId: 'claude-code',
      projectPath: null,
      botId: h1.bot.id,
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
      scope: { level: 'commands', web: false },
      allowSubsessions: true,
      timeLimitMinutes: 30,
      keptRunSessions: 25,
    })
    const run1 = await h1.routines.runNow(r1.id)
    const sid1 = await h1.waitForRunReady(run1.id)
    h1.routines.hooks.turnStarted(sid1)
    await h1.bots.dispatch({
      botId: h1.bot.id,
      parentSessionId: sid1,
      targetHostId: null,
      projectPath: APP,
      title: 'Quiet Child',
      prompt: 'Run quietly',
      report: false,
    })
    h1.sessionStates.set(sid1, 'ready')
    h1.routines.hooks.turnEnded(sid1, {
      stopReason: 'end_turn',
      error: null,
      output: 'Dispatched quiet child.',
      usage: null,
      changedFiles: [],
    })
    await h1.waitForRunSettled(run1.id)
    expect(h1.routines.hooks.isRunActive?.(sid1)).toBe(false)
    expect(h1.store.runs.get(run1.id)?.status).toBe('succeeded')

    // 2. Dropped report (deliverReport returns false) settles an idle waiting routine cleanly.
    const h2 = await createBotRoutineHarness({ deliverReportImpl: async () => false })
    const r2 = await h2.routines.create({
      name: 'Dropped Callback',
      prompt: 'Dispatch child.',
      agentId: 'claude-code',
      projectPath: null,
      botId: h2.bot.id,
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
      scope: { level: 'commands', web: false },
      allowSubsessions: true,
      timeLimitMinutes: 30,
      keptRunSessions: 25,
    })
    const run2 = await h2.routines.runNow(r2.id)
    const sid2 = await h2.waitForRunReady(run2.id)
    h2.routines.hooks.turnStarted(sid2)
    const child = await h2.bots.dispatch({
      botId: h2.bot.id,
      parentSessionId: sid2,
      targetHostId: null,
      projectPath: APP,
      title: 'Child With Dropped Report',
      prompt: 'Work',
    })
    h2.sessionStates.set(sid2, 'ready')
    h2.routines.hooks.turnEnded(sid2, {
      stopReason: 'end_turn',
      error: null,
      output: 'Turn 1 output.',
      usage: null,
      changedFiles: [],
    })
    expect(h2.routines.hooks.isRunActive?.(sid2)).toBe(true)
    expect(h2.store.runs.get(run2.id)?.status).toBe('running')

    await h2.finishChild(child, 'Child result')
    await h2.waitForRunSettled(run2.id)
    expect(h2.store.runs.get(run2.id)?.status).toBe('succeeded')
  })

  it('detects open local report:true children and queued inter-session reports via hasOpenReportingChildSessions', () => {
    const routineLive = {
      id: 'routine-1',
      pendingInterSession: [],
      deliveringInterSession: false,
      thread: { session: { queue: [] } },
    } as unknown as Live
    const childRecord = {
      id: 'child-1',
      origin: 'user',
      startedBy: 'routine-1',
      pendingIdleReports: [],
    } as unknown as SessionRecord
    const childLive = {
      id: 'child-1',
      turn: { entryId: 'e-1', ended: false, reportEntryIds: ['e-1'] },
      first: null,
      heldFirst: null,
      thread: { session: { queue: [] } },
      pendingInterSession: [],
    } as unknown as Live

    // Active report:true child keeps routine open.
    expect(
      hasOpenReportingChildSessions(
        {
          getLive: (id) =>
            id === 'routine-1' ? routineLive : id === 'child-1' ? childLive : undefined,
          outcomeOwed: () => false,
          cascadeDescendants: () => [childRecord],
          workOpen: () => true,
          reportableCallerOf: (_live, entryId) =>
            entryId === 'e-1' ? { starterId: 'routine-1', senderKey: '\0routine-1' } : null,
        },
        'routine-1',
      ),
    ).toBe(true)

    // report:false child (reportableCallerOf returns null) does NOT keep routine open.
    expect(
      hasOpenReportingChildSessions(
        {
          getLive: (id) =>
            id === 'routine-1' ? routineLive : id === 'child-1' ? childLive : undefined,
          outcomeOwed: () => false,
          cascadeDescendants: () => [childRecord],
          workOpen: () => true,
          reportableCallerOf: () => null,
        },
        'routine-1',
      ),
    ).toBe(false)

    // Already-queued inter-session report keeps routine open until Turn 2 drains it.
    routineLive.pendingInterSession = [{ id: 'msg-1' } as never]
    expect(
      hasOpenReportingChildSessions(
        {
          getLive: (id) => (id === 'routine-1' ? routineLive : undefined),
          outcomeOwed: () => false,
          cascadeDescendants: () => [],
          workOpen: () => false,
          reportableCallerOf: () => null,
        },
        'routine-1',
      ),
    ).toBe(true)

    // Report already moved into the session queue also keeps the routine open for Turn 2.
    routineLive.pendingInterSession = []
    routineLive.thread.session.queue = [{ id: 'q-1', from: { sessionId: 'child-1' } } as never]
    expect(
      hasOpenReportingChildSessions(
        {
          getLive: (id) => (id === 'routine-1' ? routineLive : undefined),
          outcomeOwed: () => false,
          cascadeDescendants: () => [],
          workOpen: () => false,
          reportableCallerOf: () => null,
        },
        'routine-1',
      ),
    ).toBe(true)
  })

  it('derives failed status in settleWaitingRoutineRun from child/session outcomes instead of hardcoding succeeded (#13217)', () => {
    const failed = settleWaitingRoutineRun({
      waitingChildren: true,
      intent: null,
      sessionIdleOrGone: true,
      sessionArchived: false,
      hasOpenChildWork: false,
      childOutcome: { status: 'failed', error: 'Worker build failed' },
      lastTurn: {
        stopReason: 'end_turn',
        output: 'Dispatched work.',
        usage: null,
        changedFiles: [],
      },
    })
    expect(failed).toEqual({
      status: 'failed',
      end: {
        stopReason: 'end_turn',
        output: 'Dispatched work.',
        usage: null,
        changedFiles: [],
        error: { message: 'Worker build failed' },
      },
    })

    const cancelled = settleWaitingRoutineRun({
      waitingChildren: true,
      intent: null,
      sessionIdleOrGone: true,
      sessionArchived: false,
      hasOpenChildWork: false,
      childOutcome: { status: 'cancelled' },
    })
    expect(cancelled).toEqual({ status: 'cancelled', end: {} })

    const failedSession = settleWaitingRoutineRun({
      waitingChildren: true,
      intent: null,
      sessionIdleOrGone: true,
      sessionArchived: false,
      sessionStatus: 'failed',
      hasOpenChildWork: false,
    })
    expect(failedSession?.status).toBe('failed')
    expect(failedSession?.end.error?.message).toBeTruthy()
  })

  it('records failed consistently in routine run and Bot ledger when all child work fails and report is dropped (#13217)', async () => {
    const h = await createBotRoutineHarness({ deliverReportImpl: async () => false })
    const alertSpy = vi.spyOn(
      (
        h.bots as unknown as {
          channels: { notifyOwnerAlert: (...args: unknown[]) => Promise<void> }
        }
      ).channels,
      'notifyOwnerAlert',
    )
    const created = await h.routines.create({
      name: 'All Children Fail',
      prompt: 'Dispatch child work.',
      agentId: 'claude-code',
      projectPath: null,
      botId: h.bot.id,
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
      scope: { level: 'commands', web: false },
      allowSubsessions: true,
      timeLimitMinutes: 30,
      keptRunSessions: 25,
    })
    const run = await h.routines.runNow(created.id)
    const sid = await h.waitForRunReady(run.id)
    h.routines.hooks.turnStarted(sid)

    const parentReq = (await h.bots.workOf(h.bot.id)).find(
      (r) => r.source.kind === 'routine' && r.source.runId === run.id && !r.parentRequestId,
    )!
    const child = await h.bots.dispatch({
      botId: h.bot.id,
      parentSessionId: sid,
      targetHostId: null,
      projectPath: APP,
      title: 'Failing Child',
      prompt: 'Run failing step',
    })

    h.sessionStates.set(sid, 'ready')
    h.routines.hooks.turnEnded(sid, {
      stopReason: 'end_turn',
      error: null,
      output: 'Waiting on Failing Child.',
      usage: null,
      changedFiles: [],
    })
    expect(h.store.runs.get(run.id)?.status).toBe('running')

    await h.failChild(child, 'Compilation failed with exit code 2')
    await h.waitForRunSettled(run.id)

    const settledRun = h.store.runs.get(run.id)!
    expect(settledRun.status).toBe('failed')
    expect(settledRun.error?.message).toContain('Compilation failed with exit code 2')

    const settledParent = await h.findWork(parentReq.id)
    expect(settledParent.status).toBe('failed')
    expect(settledParent.error).toContain('Compilation failed with exit code 2')
    expect(alertSpy).toHaveBeenCalledTimes(1)

    // Defensive check: notifyRoutineRunEnded with a stale 'succeeded' run never clobbers failed ledger.
    await h.bots.notifyRoutineRunEnded(h.bot.id, created, {
      ...settledRun,
      status: 'succeeded',
      error: null,
      output: 'Stale Turn 1 output',
    })
    const afterStaleNotify = await h.findWork(parentReq.id)
    expect(afterStaleNotify.status).toBe('failed')
    expect(afterStaleNotify.error).toContain('Compilation failed with exit code 2')
  })

  it('records failed in routine run and preserves failed Bot ledger when a delegated child handoff fails and its report is dropped (#13217)', async () => {
    const h = await createBotRoutineHarness({ deliverReportImpl: async () => false })
    const workerBot = await h.bots.create({
      name: 'Worker Bot',
      handle: 'worker-bot',
      agentId: 'claude-code',
      grants: [],
    })
    await h.bots.ensureMainSession(workerBot.id)
    const alertSpy = vi.spyOn(
      (
        h.bots as unknown as {
          channels: { notifyOwnerAlert: (...args: unknown[]) => Promise<void> }
        }
      ).channels,
      'notifyOwnerAlert',
    )

    const created = await h.routines.create({
      name: 'Handoff Fail Routine',
      prompt: 'Hand off task to Worker Bot.',
      agentId: 'claude-code',
      projectPath: null,
      botId: h.bot.id,
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
      scope: { level: 'commands', web: false },
      allowSubsessions: true,
      timeLimitMinutes: 30,
      keptRunSessions: 25,
    })
    const run = await h.routines.runNow(created.id)
    const sid = await h.waitForRunReady(run.id)
    h.routines.hooks.turnStarted(sid)

    const parentReq = (await h.bots.workOf(h.bot.id)).find(
      (r) => r.source.kind === 'routine' && r.source.runId === run.id && !r.parentRequestId,
    )!
    const handoff = await h.bots.handoff({
      botId: workerBot.id,
      sessionId: sid,
      title: 'Run remote diagnostics',
      text: 'Diagnose service outage',
    })
    const workerSessionId = handoff.botSessionId!

    h.sessionStates.set(sid, 'ready')
    h.routines.hooks.turnEnded(sid, {
      stopReason: 'end_turn',
      error: null,
      output: 'Handed off to Worker Bot.',
      usage: null,
      changedFiles: [],
    })
    expect(h.store.runs.get(run.id)?.status).toBe('running')

    h.sessionStates.set(workerSessionId, 'failed')
    h.advanceClock(1_000)
    await h.bots.onLocalSessionUpdate({
      sessionId: workerSessionId,
      status: 'failed',
      permissionCount: 0,
      error: 'Worker Bot lost connection',
      lastTurnEndedAt: h.getClock(),
      lastTurnReason: 'failed',
    })
    await h.waitForRunSettled(run.id)

    const settledRun = h.store.runs.get(run.id)!
    expect(settledRun.status).toBe('failed')
    expect(settledRun.error?.message).toContain('Worker Bot lost connection')

    const settledParent = await h.findWork(parentReq.id)
    expect(settledParent.status).toBe('failed')
    expect(settledParent.error).toContain('Worker Bot lost connection')
    expect(alertSpy).toHaveBeenCalledTimes(1)
  })
})
