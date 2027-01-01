import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { PlanLimit, SessionSummary } from '@shared/agent-host'
import { HOST_REQUEST_LIMITS } from '@shared/host-request-limits'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import type { HostSyncRoutineItem } from '@shared/config-sync-bridge'
import type { LimitView } from '@shared/plan-limits'
import type { Platform } from '@shared/platform'
import type { ConfigOption, FromSession } from '@shared/thread'
import {
  FAILED_RUN_STATUSES,
  RECENT_RUNS,
  runDigest,
  WORKING_RUNS,
  type Routine,
  type RoutineDraft,
  type RoutineRun,
  type RoutineView,
} from '@shared/routines'
import { nextRuns, validateSchedule } from '@shared/schedule'
import type { AgentManager } from '../agents'
import type { AgentConnection } from '../connection'
import { Diagnostics } from '../diagnostics'
import { setLocale } from '../i18n'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import {
  returnedFile,
  routinesFile,
  sessionsFile,
  type JsonFile,
  type RoutinesFile,
} from '../storage'
import type { ThreadStore } from '../threads/store'
import type { RoutineCallName, RoutineCalls, RoutineRunStats } from './calls'
import type { RoutineTargetLoss } from '@shared/routine-target'
import { HostError } from '../errors'
import type { RoutineDelivered } from '../sessions/routine-target'
import type {
  RoutineSessionHooksRef,
  RoutineSessions,
  RoutineTargetInfo,
  RunTurnResult,
} from './hooks'
import { runViewed } from '../host/routine-sessions'
import { RoutinesManager, type RoutineBotBridge } from './manager'
import { runWithBotStartLock } from './time-limit'

const ID = 'r-0123456789ab'
const NOW = Date.UTC(2026, 10, 25, 12)

const ROUTINE: Routine = {
  id: ID,
  name: 'Weekly check',
  prompt: 'Check the dependencies',
  agentId: 'claude-code',
  projectPath: '/p',
  options: [],
  trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } },
  scope: { level: 'read', web: false },
  timeLimitMinutes: 60,
  keptRunSessions: 100,
  enabled: true,
  createdAt: NOW,
  updatedAt: NOW,
  checkedThrough: NOW,
}

const ENDED: RunTurnResult = {
  stopReason: 'end_turn',
  error: null,
  output: 'Done',
  usage: null,
  changedFiles: [],
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => (resolve = done))
  return { promise, resolve }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done))
}

const ACTIVE = new Set<RoutineRun['status']>(['queued', 'starting', 'running', 'waiting'])

/** The thread worker's run records, whose calls a test can hold until it releases them. */
class FakeRuns {
  readonly runs = new Map<string, RoutineRun>()
  private readonly gates = new Map<RoutineCallName, Promise<void>>()
  private readonly waits = new Map<RoutineCallName, number>()

  hold(name: RoutineCallName): () => void {
    const gate = deferred()
    this.gates.set(name, gate.promise)
    return () => {
      this.gates.delete(name)
      gate.resolve()
    }
  }

  waiting(name: RoutineCallName): number {
    return this.waits.get(name) ?? 0
  }

  async routine<K extends RoutineCallName>(
    name: K,
    params: RoutineCalls[K]['params'],
  ): Promise<RoutineCalls[K]['result']> {
    const gate = this.gates.get(name)
    if (gate) {
      this.waits.set(name, this.waiting(name) + 1)
      await gate
      this.waits.set(name, this.waiting(name) - 1)
    } else {
      await Promise.resolve()
    }
    return this.answer(name, params) as RoutineCalls[K]['result']
  }

  private answer(name: RoutineCallName, params: unknown): unknown {
    const of = (routineId: string): RoutineRun[] =>
      [...this.runs.values()].filter((run) => run.routineId === routineId)
    switch (name) {
      case 'put': {
        const { run } = params as RoutineCalls['put']['params']
        this.runs.set(run.id, { ...run })
        return { seq: this.runs.size }
      }
      case 'page': {
        const { routineId } = params as RoutineCalls['page']['params']
        return { runs: of(routineId).reverse(), older: null }
      }
      case 'stats': {
        const runs = of((params as RoutineCalls['stats']['params']).routineId)
        const stats: RoutineRunStats = {
          runs: runs.length,
          sessions: runs.filter((run) => run.sessionId !== null).length,
          unseenFailed: runs.filter((run) => !run.seen && FAILED_RUN_STATUSES.includes(run.status))
            .length,
          unseenEnded: runs.filter((run) => !run.seen && !ACTIVE.has(run.status)).length,
          last: runs.at(-1) ?? null,
          active: runs.find((run) => ACTIVE.has(run.status)) ?? null,
          recent: runs.slice(-RECENT_RUNS).reverse().map(runDigest),
        }
        return stats
      }
      case 'clearSession': {
        const { sessionId } = params as RoutineCalls['clearSession']['params']
        const cleared: RoutineRun[] = []
        for (const run of this.runs.values()) {
          if (run.sessionId !== sessionId) continue
          run.sessionId = null
          cleared.push({ ...run })
        }
        return cleared
      }
      case 'remove': {
        const { routineId } = params as RoutineCalls['remove']['params']
        for (const run of of(routineId)) this.runs.delete(run.id)
        return null
      }
      case 'active':
        return []
      case 'beyond': {
        const { routineId, keep } = params as RoutineCalls['beyond']['params']
        const kept = of(routineId).flatMap((run) =>
          run.sessionId === null ? [] : [{ runId: run.id, sessionId: run.sessionId }],
        )
        return kept.slice(0, Math.max(0, kept.length - keep))
      }
      case 'markSeen': {
        const { routineId, sessionId } = params as RoutineCalls['markSeen']['params']
        const marked = of(routineId).filter(
          (run) =>
            !run.seen &&
            !ACTIVE.has(run.status) &&
            (sessionId === undefined || run.sessionId === sessionId),
        )
        for (const run of marked) run.seen = true
        return marked.map((run) => ({ ...run }))
      }
      case 'deliver': {
        const { runId, delivery } = params as RoutineCalls['deliver']['params']
        const run = this.runs.get(runId)
        if (run) this.runs.set(runId, { ...run, delivery })
        return run ? { ...run, delivery } : null
      }
    }
  }
}

function setup(overrides?: {
  file?: JsonFile<RoutinesFile>
  threads?: ThreadStore | null
  initialRoutines?: Routine[]
  now?: number
  timeZone?: () => string
  bots?: RoutineBotBridge
  platform?: Platform
  timings?: { minuteMs: number }
  limits?: () => readonly PlanLimit[]
  limitView?: () => LimitView
  modelOption?: (agentId: string) => ConfigOption | undefined
  isOfficialDisabled?: (agentId: string) => boolean
  readLimits?: (agentId: string) => Promise<void>
  onCancel?: (sessionId: string, manager: RoutinesManager) => Promise<void> | void
  inFront?: (sessionId: string) => boolean
  onDeleteSession?: (sessionId: string) => Promise<void> | void
  summaryOf?: (sessionId: string) => SessionSummary | null
  sendToTarget?: RoutineSessions['sendToTarget']
  target?: RoutineSessions['target']
  sessionSummary?: (
    params: Parameters<RoutineSessions['createRun']>[0],
    id: string,
  ) => SessionSummary
}) {
  const store = new FakeRuns()
  const saved: RoutinesFile[] = []
  const file =
    overrides?.file ??
    ({
      status: 'ok',
      backupPath: null,
      load: async () => ({
        version: 1,
        routines: (overrides?.initialRoutines ?? [ROUTINE]).map((routine) => ({ ...routine })),
      }),
      save: (data: RoutinesFile) => saved.push(structuredClone(data)),
      flush: async () => {},
      flushWritten: async () => true,
    } as unknown as JsonFile<RoutinesFile>)
  // What a client shows, fed by the events alone.
  const shown = new Map<string, RoutineView>()
  const events: string[] = []
  const runEvents: RoutineRun[] = []
  const attention: string[] = []
  const said: { title: string; body: string; full: string | undefined }[] = []
  const paused: { agentId: string; title: string; body: string }[] = []
  const live = new Set<string>()
  let project: Promise<void> = Promise.resolve()
  let creating: Promise<void> = Promise.resolve()
  let now = overrides?.now ?? NOW
  let timer: (() => void) | null = null
  let timerDelay: number | null = null
  const createdRuns: Parameters<RoutineSessions['createRun']>[0][] = []
  const cancelledSessions: string[] = []
  const deletedSessions: string[] = []
  /** Why a session stays: known at once, or only after a look at its messages and worktree. */
  const holds = new Map<string, string>()
  const settledHolds = new Map<string, string>()
  /** Sessions whose entry in the list did not read. */
  const unreadable = new Set<string>()
  const sessions: RoutineSessions = {
    // A session starts after its folder is resolved, as the sessions manager starts one.
    createRun: async (params) => {
      createdRuns.push(params)
      await creating
      const id = `s-${live.size + 1}`
      live.add(id)
      manager.hooks.sessionCreated(id, params.routine)
      return overrides?.sessionSummary
        ? overrides.sessionSummary(params, id)
        : ({ id, branch: null } as SessionSummary)
    },
    cancel: async (sessionId) => {
      cancelledSessions.push(sessionId)
      await overrides?.onCancel?.(sessionId, manager)
    },
    // A deleted session leaves the index before the delete settles.
    delete: async (sessionId) => {
      deletedSessions.push(sessionId)
      if (overrides?.onDeleteSession) {
        await overrides.onDeleteSession(sessionId)
        return
      }
      live.delete(sessionId)
      manager.hooks.sessionGone(sessionId)
    },
    has: (sessionId) => live.has(sessionId),
    runHold: (sessionId) => holds.get(sessionId) ?? null,
    settledRunHold: async (sessionId) =>
      holds.get(sessionId) ?? settledHolds.get(sessionId) ?? null,
    isUnreadable: (sessionId) => unreadable.has(sessionId),
    inFront: (sessionId) => overrides?.inFront?.(sessionId) ?? false,
    summary: (sessionId) => overrides?.summaryOf?.(sessionId) ?? null,
    ...(overrides?.sendToTarget ? { sendToTarget: overrides.sendToTarget } : {}),
    ...(overrides?.target ? { target: overrides.target } : {}),
  }
  const manager: RoutinesManager = new RoutinesManager({
    userDataPath: '/data',
    file,
    threads:
      overrides && 'threads' in overrides
        ? (overrides.threads ?? null)
        : (store as unknown as ThreadStore),
    sessions,
    agents: {
      limits: () => overrides?.limits?.() ?? [],
      modelOption: (agentId) => overrides?.modelOption?.(agentId),
      readLimits: async (agentId) => {
        await overrides?.readLimits?.(agentId)
      },
      name: () => 'Claude Code',
      ...(overrides?.isOfficialDisabled
        ? { isOfficialDisabled: overrides.isOfficialDisabled }
        : {}),
    },
    ...(overrides?.bots ? { bots: overrides.bots } : {}),
    ...(overrides?.platform ? { platform: overrides.platform } : {}),
    ...(overrides?.timeZone ? { timeZone: overrides.timeZone } : {}),
    ...(overrides?.timings ? { timings: overrides.timings } : {}),
    ...(overrides?.limitView ? { limitView: overrides.limitView } : {}),
    log: () => {},
    events: {
      changed: (view) => {
        events.push(`changed ${view.id}`)
        shown.set(view.id, view)
      },
      removed: (routineId) => {
        events.push(`removed ${routineId}`)
        shown.delete(routineId)
      },
      run: (run) => runEvents.push(run),
      working: () => {},
      attention: (kind, sessionId, title, body, full) => {
        attention.push(`${kind} ${sessionId}`)
        said.push({ title, body, full })
      },
      paused: (agentId, title, body) => paused.push({ agentId, title, body }),
    },
    resolveProject: async (folder) => {
      await project
      return folder
    },
    clock: {
      now: () => now,
      setTimeout: (callback, ms) => {
        timer = callback
        timerDelay = ms
        return 1
      },
      clearTimeout: () => {
        timer = null
      },
    },
  })
  const holdProject = (): (() => void) => {
    const gate = deferred()
    project = gate.promise
    return gate.resolve
  }
  /** Holds the next sessions' start until it is released or fails. */
  const holdCreate = (): { release: () => void; fail: (error: Error) => void } => {
    let release!: () => void
    let fail!: (error: Error) => void
    creating = new Promise<void>((resolve, reject) => {
      release = resolve
      fail = reject
    })
    return { release, fail }
  }
  /** Moves the clock to `at` and fires the scheduler's timer. */
  const advance = (at: number): void => {
    now = at
    const fire = timer
    timer = null
    fire?.()
  }
  /** 仅推进逻辑时钟，不触发调度器定时回调，用于校验超时墙钟计算。 */
  const setNow = (at: number): void => {
    now = at
  }
  /** Starts a run and its first turn; resolves with its session. */
  const running = async (): Promise<string> => {
    await manager.load()
    await manager.runNow(ID)
    await settle()
    const sessionId = [...live][0]!
    manager.hooks.turnStarted(sessionId)
    await settle()
    expect(shown.get(ID)?.activeRun?.status).toBe('running')
    return sessionId
  }
  return {
    manager,
    sessions,
    store,
    saved,
    shown,
    events,
    runEvents,
    paused,
    attention,
    said,
    live,
    createdRuns,
    cancelledSessions,
    deletedSessions,
    holds,
    settledHolds,
    unreadable,
    holdProject,
    holdCreate,
    advance,
    setNow,
    timerDelay: () => timerDelay,
    running,
  }
}

describe('RoutinesManager', () => {
  it('keeps a routine deleted during a run out of the list', async () => {
    const h = setup()
    await h.running()
    const releaseStats = h.store.hold('stats')
    const releaseRemove = h.store.hold('remove')
    // Deleting ends the run, whose view is counted while the delete finishes.
    const deleting = h.manager.delete(ID)
    await vi.waitFor(() => expect(h.store.waiting('remove')).toBe(1), { timeout: 10_000 })
    await settle()
    releaseRemove()
    await deleting
    releaseStats()
    await settle()
    expect(h.events.at(-1)).toBe(`removed ${ID}`)
    expect(h.shown.has(ID)).toBe(false)
  })

  it('drops a view counted while its routine was deleted', async () => {
    const h = setup()
    const sessionId = await h.running()
    const releaseStats = h.store.hold('stats')
    h.manager.hooks.turnEnded(sessionId, ENDED)
    await settle()
    expect(h.store.waiting('stats')).toBe(1)
    await h.manager.delete(ID)
    releaseStats()
    await settle()
    expect(h.events.at(-1)).toBe(`removed ${ID}`)
    expect(h.shown.has(ID)).toBe(false)
  })

  it('keeps a routine turned off while its run ends off', async () => {
    const h = setup()
    const sessionId = await h.running()
    const releasePut = h.store.hold('put')
    h.manager.hooks.turnEnded(sessionId, ENDED)
    await settle()
    expect(h.store.waiting('put')).toBe(1)
    await h.manager.update(ID, { enabled: false })
    releasePut()
    await settle()
    expect(h.shown.get(ID)?.enabled).toBe(false)
    expect(h.shown.get(ID)?.activeRun).toBeNull()
  })

  it('fails an update whose routine was deleted before it applied', async () => {
    const h = setup()
    await h.manager.load()
    const release = h.holdProject()
    const updating = h.manager.update(ID, { projectPath: '/q' })
    await h.manager.delete(ID)
    release()
    await expect(updating).rejects.toMatchObject({ code: 'not_found' })
    expect((await h.manager.list()).routines).toEqual([])
    expect(h.saved.at(-1)?.routines).toEqual([])
    expect(h.shown.has(ID)).toBe(false)
  })

  it('fails an update whose routine was deleted while it was counted', async () => {
    const h = setup()
    await h.manager.load()
    const releaseStats = h.store.hold('stats')
    const updating = h.manager.update(ID, { name: 'Daily check' })
    await settle()
    expect(h.store.waiting('stats')).toBe(1)
    await h.manager.delete(ID)
    releaseStats()
    await expect(updating).rejects.toMatchObject({ code: 'not_found' })
    expect(h.events.at(-1)).toBe(`removed ${ID}`)
    expect(h.shown.has(ID)).toBe(false)
  })

  it('starts no run now for a routine being deleted', async () => {
    const h = setup()
    await h.manager.load()
    const releaseRemove = h.store.hold('remove')
    const deleting = h.manager.delete(ID)
    await vi.waitFor(() => expect(h.store.waiting('remove')).toBe(1), { timeout: 10_000 })
    await expect(h.manager.runNow(ID)).rejects.toMatchObject({ code: 'not_found' })
    releaseRemove()
    await deleting
    await settle()
    expect(h.live.size).toBe(0)
    expect(h.store.runs.size).toBe(0)
    expect(h.attention).toEqual([])
    expect(h.events.at(-1)).toBe(`removed ${ID}`)
  })

  it('starts no scheduled run for a routine being deleted', async () => {
    const h = setup()
    await h.manager.load()
    h.manager.start()
    const releaseRemove = h.store.hold('remove')
    const deleting = h.manager.delete(ID)
    await vi.waitFor(() => expect(h.store.waiting('remove')).toBe(1), { timeout: 10_000 })
    h.advance(nextRuns(ROUTINE.trigger.schedule, NOW, { count: 1 })[0]!.at)
    await settle()
    releaseRemove()
    await deleting
    for (const sessionId of [...h.live]) h.manager.hooks.turnEnded(sessionId, ENDED)
    await settle()
    expect(h.live.size).toBe(0)
    expect(h.store.runs.size).toBe(0)
    expect(h.attention).toEqual([])
    expect(h.events.at(-1)).toBe(`removed ${ID}`)
  })

  it('removes a session that started while its routine was deleted', async () => {
    const h = setup()
    await h.manager.load()
    const create = h.holdCreate()
    await h.manager.runNow(ID)
    await settle()
    const releaseRemove = h.store.hold('remove')
    const deleting = h.manager.delete(ID)
    await vi.waitFor(() => expect(h.store.waiting('remove')).toBe(1), { timeout: 10_000 })
    create.release()
    await settle()
    releaseRemove()
    await deleting
    h.manager.hooks.turnEnded('s-1', ENDED)
    await settle()
    expect(h.live.size).toBe(0)
    expect(h.store.runs.size).toBe(0)
    expect(h.attention).toEqual([])
    expect(h.events.at(-1)).toBe(`removed ${ID}`)
  })

  it('records nothing for a run that ends after its routine went', async () => {
    const h = setup()
    await h.manager.load()
    const create = h.holdCreate()
    await h.manager.runNow(ID)
    await settle()
    await h.manager.delete(ID)
    create.fail(new Error('The agent is not installed'))
    await settle()
    expect(h.store.runs.size).toBe(0)
    expect(h.attention).toEqual([])
    expect(h.events.at(-1)).toBe(`removed ${ID}`)
  })

  it('persists binding, switching, preserving, and unbinding botId across reloads', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-routines-bot-'))
    try {
      const seed = routinesFile(dir, () => {})
      seed.save({ version: 1, routines: [{ ...ROUTINE }] })
      await seed.flush()

      const file1 = routinesFile(dir, () => {})
      const h1 = setup({ file: file1 })
      await h1.manager.load()

      // Bind an unbound routine to a Bot.
      const bound = await h1.manager.update(ID, { botId: 'bot-1' })
      expect(bound.botId).toBe('bot-1')
      expect(h1.shown.get(ID)?.botId).toBe('bot-1')
      await file1.flush()

      // Reload from disk and verify binding persisted.
      const file2 = routinesFile(dir, () => {})
      const h2 = setup({ file: file2 })
      await h2.manager.load()
      expect((await h2.manager.list()).routines[0]?.botId).toBe('bot-1')

      // Switch to a different Bot.
      const switched = await h2.manager.update(ID, { botId: 'bot-2' })
      expect(switched.botId).toBe('bot-2')
      expect(h2.shown.get(ID)?.botId).toBe('bot-2')
      await file2.flush()

      // Update an unrelated field without botId: existing botId stays intact.
      const renamed = await h2.manager.update(ID, { name: 'Renamed check' })
      expect(renamed.name).toBe('Renamed check')
      expect(renamed.botId).toBe('bot-2')
      expect(h2.shown.get(ID)?.botId).toBe('bot-2')
      await file2.flush()

      const file3 = routinesFile(dir, () => {})
      const h3 = setup({ file: file3 })
      await h3.manager.load()
      expect((await h3.manager.list()).routines[0]).toMatchObject({
        name: 'Renamed check',
        botId: 'bot-2',
      })

      // Unbind with null: removes botId from returned view, emitted event, and saved file.
      const unbound = await h3.manager.update(ID, { botId: null })
      expect(unbound.botId).toBeUndefined()
      expect('botId' in unbound).toBe(false)
      expect(h3.shown.get(ID)?.botId).toBeUndefined()
      expect('botId' in (h3.shown.get(ID) ?? {})).toBe(false)
      await file3.flush()

      const file4 = routinesFile(dir, () => {})
      const h4 = setup({ file: file4 })
      await h4.manager.load()
      const reloaded = (await h4.manager.list()).routines[0]!
      expect(reloaded.botId).toBeUndefined()
      expect('botId' in reloaded).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('clears botId on empty string in update and omits null or empty botId on create', async () => {
    const h = setup({ initialRoutines: [{ ...ROUTINE, botId: 'bot-1' }] })
    await h.manager.load()

    const cleared = await h.manager.update(ID, { botId: '' })
    expect(cleared.botId).toBeUndefined()
    expect('botId' in cleared).toBe(false)
    expect('botId' in (h.saved.at(-1)?.routines[0] ?? {})).toBe(false)

    const baseDraft = {
      name: 'New routine',
      prompt: 'Check status',
      agentId: 'claude-code' as const,
      projectPath: null,
      options: [],
      trigger: {
        kind: 'schedule' as const,
        schedule: { kind: 'weekly' as const, days: [1], time: '09:00' },
      },
      scope: { level: 'read' as const, web: false },
      timeLimitMinutes: 60 as const,
      keptRunSessions: 100 as const,
    }

    const createdWithNull = await h.manager.create({ ...baseDraft, botId: null })
    expect(createdWithNull.botId).toBeUndefined()
    expect('botId' in createdWithNull).toBe(false)
    const savedNull = h.saved.at(-1)?.routines.find((r) => r.id === createdWithNull.id)
    expect(savedNull).toBeDefined()
    expect('botId' in savedNull!).toBe(false)

    const createdWithEmpty = await h.manager.create({ ...baseDraft, botId: '' })
    expect(createdWithEmpty.botId).toBeUndefined()
    expect('botId' in createdWithEmpty).toBe(false)

    const createdWithBot = await h.manager.create({ ...baseDraft, botId: 'bot-3' })
    expect(createdWithBot.botId).toBe('bot-3')
    const savedBot = h.saved.at(-1)?.routines.find((r) => r.id === createdWithBot.id)
    expect(savedBot?.botId).toBe('bot-3')
  })

  it('persists permissionMode and allowSubsessions, and forces null permissionMode when bound to a Bot (#2885)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-routines-perm-'))
    try {
      const file1 = routinesFile(dir, () => {})
      const h1 = setup({ file: file1 })
      await h1.manager.load()

      const standalone = await h1.manager.create({
        name: 'Unattended full access',
        prompt: 'Run nightly migration',
        agentId: 'claude-code',
        projectPath: '/p',
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } },
        scope: { level: 'commands', web: false },
        permissionMode: 'full-access',
        allowSubsessions: true,
        timeLimitMinutes: 60,
        keptRunSessions: 100,
      })
      expect(standalone.permissionMode).toBe('full-access')
      expect(standalone.allowSubsessions).toBe(true)

      const botBound = await h1.manager.create({
        name: 'Bot-bound routine',
        prompt: 'Check PRs',
        agentId: 'claude-code',
        projectPath: '/p',
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } },
        scope: { level: 'edit', web: false },
        permissionMode: 'full-access',
        allowSubsessions: true,
        botId: 'bot-1',
        timeLimitMinutes: 60,
        keptRunSessions: 100,
      })
      await file1.flush()

      // Reload from disk to confirm persistence.
      const file2 = routinesFile(dir, () => {})
      const h2 = setup({ file: file2 })
      await h2.manager.load()
      const reloaded = (await h2.manager.list()).routines
      expect(reloaded.find((r) => r.id === standalone.id)).toMatchObject({
        permissionMode: 'full-access',
        allowSubsessions: true,
      })

      // Running standalone routine passes permissionMode='full-access' & allowSubsessions=true.
      await h2.manager.runNow(standalone.id)
      await settle()
      expect(h2.createdRuns[0]).toMatchObject({
        permissionMode: 'full-access',
        allowSubsessions: true,
      })

      // Running Bot-bound routine MUST strip permissionMode down to null/undefined so Bot scope holds.
      await h2.manager.runNow(botBound.id)
      await settle()
      expect(h2.createdRuns[1]?.permissionMode ?? null).toBeNull()
      expect(h2.createdRuns[1]?.allowSubsessions).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('forwards Bot routine worktree decision to createRun and records worktree branch in Bot ledger (#3902)', async () => {
    const recorded: Parameters<RoutineBotBridge['recordRun']>[0][] = []
    const writeRoutine: Routine = {
      ...ROUTINE,
      id: 'r-bot-write',
      name: 'Nightly lint fix',
      botId: 'bot-1',
      scope: { level: 'edit', web: false },
    }
    const readRoutine: Routine = {
      ...ROUTINE,
      id: 'r-bot-read',
      name: 'Morning audit',
      botId: 'bot-1',
      scope: { level: 'read', web: false },
    }
    const bots: RoutineBotBridge = {
      prepareRun: async (_botId, routine) => ({
        ok: true,
        scope: routine.scope,
        prompt: routine.prompt,
        agentId: routine.agentId,
        worktree: routine.scope.level !== 'read',
        bot: {
          botId: 'bot-1',
          role: 'work',
          requestId: `req-${routine.id}`,
          homeHostId: null,
          botName: 'Dev',
          botHandle: 'dev',
          sourceKind: 'routine',
        },
      }),
      recordRun: async (params) => {
        recorded.push(params)
      },
      notifyRunEnded: async () => {},
    }
    const h = setup({
      initialRoutines: [writeRoutine, readRoutine],
      bots,
      sessionSummary: (params, id) =>
        ({
          id,
          branch: params.worktree ? 'kettu/nightly-lint-fix' : null,
          ...(params.worktree
            ? {
                worktree: {
                  path: '/p-worktrees/kettu-nightly-lint-fix',
                  branch: 'kettu/nightly-lint-fix',
                  base: 'main',
                  baseOid: 'a'.repeat(40),
                  state: 'ready',
                },
              }
            : {}),
        }) as SessionSummary,
    })
    await h.manager.load()

    await h.manager.runNow(writeRoutine.id)
    await settle()
    expect(h.createdRuns[0]).toMatchObject({
      worktree: true,
      worktreeText: 'Nightly lint fix',
    })
    expect(recorded[0]).toMatchObject({
      worktree: true,
      branch: 'kettu/nightly-lint-fix',
    })

    await h.manager.runNow(readRoutine.id)
    await settle()
    expect(h.createdRuns[1]).toMatchObject({
      worktree: false,
      worktreeText: 'Morning audit',
    })
    expect(recorded[1]).toMatchObject({
      worktree: false,
      branch: null,
    })
  })

  it('times out a run that stays in waiting state once timeLimitMinutes elapses (#3821)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const shortRoutine: Routine = { ...ROUTINE, timeLimitMinutes: 15 }
      const h = setup({
        initialRoutines: [shortRoutine],
        timings: { minuteMs: 2 },
        onCancel: (sessionId, manager) => {
          // Simulate sessions.cancel clearing pending permissions and ending the turn:
          // waiting(false) must never move a timed-out run back to running.
          manager.hooks.waiting(sessionId, false)
          manager.hooks.turnEnded(sessionId, {
            stopReason: 'cancelled',
            error: null,
            output: null,
            usage: null,
            changedFiles: [],
          })
        },
      })
      const sessionId = await h.running()

      // Enter waiting state and verify the timeout timer stays armed so hitting 15*2=30ms aborts
      // the run and records timed_out.
      h.manager.hooks.waiting(sessionId, true, 'Read outside file')
      await settle()
      expect(h.shown.get(ID)?.activeRun?.status).toBe('waiting')

      await vi.advanceTimersByTimeAsync(15 * 2)
      await settle()
      expect(h.cancelledSessions).toEqual([sessionId])
      expect(h.shown.get(ID)?.activeRun).toBeNull()
      expect(h.shown.get(ID)?.lastRun?.status).toBe('timed_out')
      expect(h.attention.some((item) => item.startsWith('routine-ended '))).toBe(true)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('counts waiting duration toward timeLimitMinutes when resuming or waking from sleep (#3821)', async () => {
    const shortRoutine: Routine = { ...ROUTINE, timeLimitMinutes: 15 }
    const h = setup({
      initialRoutines: [shortRoutine],
      timings: { minuteMs: 1000 },
      onCancel: (sessionId, manager) => {
        manager.hooks.turnEnded(sessionId, {
          stopReason: 'cancelled',
          error: null,
          output: null,
          usage: null,
          changedFiles: [],
        })
      },
    })
    const sessionId = await h.running()

    // 工作 5 个模拟分钟后进入 waiting，再推进 12 个模拟分钟（总耗时 17 > 15），唤醒后立即超时中止。
    h.setNow(NOW + 5_000)
    h.manager.hooks.waiting(sessionId, true, 'Read outside file')
    await settle()
    expect(h.shown.get(ID)?.activeRun?.status).toBe('waiting')

    h.setNow(NOW + 17_000)
    h.manager.power('resume')
    await vi.waitFor(() => expect(h.cancelledSessions).toEqual([sessionId]), { timeout: 10_000 })
    await settle()
    expect(h.shown.get(ID)?.activeRun).toBeNull()
    expect(h.shown.get(ID)?.lastRun?.status).toBe('timed_out')
    expect(h.shown.get(ID)?.lastRun?.workingMs).toBe(5_000)
  })

  it('persists, deduplicates, clears readRoots and strips them for Bot-bound routines (#3821)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-routines-roots-'))
    try {
      const file1 = routinesFile(dir, () => {})
      const h1 = setup({ file: file1, platform: 'win32' })
      await h1.manager.load()

      const standalone = await h1.manager.create({
        name: 'Sync tracker',
        prompt: 'Read tracker',
        agentId: 'claude-code',
        projectPath: 'C:\\Work\\BioTracker',
        readRoots: ['C:\\Users\\Me\\Desktop\\other', 'c:\\users\\me\\desktop\\other\\'],
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } },
        scope: { level: 'commands', web: false },
        timeLimitMinutes: 15,
        keptRunSessions: 100,
      })
      expect(standalone.readRoots).toEqual(['C:\\Users\\Me\\Desktop\\other'])

      const botBound = await h1.manager.create({
        name: 'Bot routine with roots',
        prompt: 'Read tracker',
        agentId: 'claude-code',
        projectPath: 'C:\\Work\\BioTracker',
        readRoots: ['C:\\Users\\Me\\Desktop\\other'],
        botId: 'bot-1',
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 15,
        keptRunSessions: 100,
      })
      await file1.flush()

      // 重载后验证持久化，且启动时仅独立定时任务透传 readRoots，Bot 绑定任务不绕过 Bot 授权。
      const file2 = routinesFile(dir, () => {})
      const h2 = setup({ file: file2, platform: 'win32' })
      await h2.manager.load()
      const listed = (await h2.manager.list()).routines
      expect(listed.find((r) => r.id === standalone.id)?.readRoots).toEqual([
        'C:\\Users\\Me\\Desktop\\other',
      ])

      await h2.manager.runNow(standalone.id)
      await settle()
      expect(h2.createdRuns[0]?.readRoots).toEqual(['C:\\Users\\Me\\Desktop\\other'])

      await h2.manager.runNow(botBound.id)
      await settle()
      expect(h2.createdRuns[1]?.readRoots).toBeUndefined()

      // 清空 readRoots 后字段从视图与磁盘中一并移除。
      const cleared = await h2.manager.update(standalone.id, { readRoots: [] })
      expect(cleared.readRoots).toBeUndefined()
      expect('readRoots' in cleared).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('formats routine pause alerts in remaining mode when limitView is left', async () => {
    const nearLimit: PlanLimit = {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 92,
      resetsAt: null,
      state: 'warning',
      observedAt: NOW,
    }
    try {
      setLocale('en')
      let currentLimits: PlanLimit[] = []
      const enHost = setup({ limits: () => currentLimits, limitView: () => 'left' })
      await enHost.manager.load()
      currentLimits = [nearLimit]
      enHost.manager.limitsChanged('claude-code')
      expect(enHost.paused).toHaveLength(1)
      expect(enHost.paused[0]?.body).toBe('5-hour limit 8% left')

      setLocale('zh-CN')
      let zhLimits: PlanLimit[] = []
      const zhHost = setup({ limits: () => zhLimits, limitView: () => 'left' })
      await zhHost.manager.load()
      zhLimits = [nearLimit]
      zhHost.manager.limitsChanged('claude-code')
      expect(zhHost.paused).toHaveLength(1)
      expect(zhHost.paused[0]?.body).toBe('5 小时限额剩余 8%')
    } finally {
      setLocale('en')
    }
  })

  it('settles timed_out and cancelled runs immediately when sessions.cancel returns on an idle session (#5510)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const shortRoutine: Routine = { ...ROUTINE, timeLimitMinutes: 15 }
      const h = setup({
        initialRoutines: [shortRoutine],
        timings: { minuteMs: 1 },
        // Simulate a session stuck in ready/idle with no active turn: cancel resolves without turnEnded.
        onCancel: () => {},
        summaryOf: (id) => ({ id, status: 'ready' }) as SessionSummary,
      })
      const sessionId = await h.running()

      await vi.advanceTimersByTimeAsync(15 * 1)
      await settle()
      expect(h.cancelledSessions).toEqual([sessionId])
      expect(h.shown.get(ID)?.activeRun).toBeNull()
      expect(h.shown.get(ID)?.lastRun?.status).toBe('timed_out')

      // Manual cancelRun also settles immediately when the session is already idle with no turn.
      const hCancel = setup({
        initialRoutines: [ROUTINE],
        onCancel: () => {},
        summaryOf: (id) => ({ id, status: 'ready' }) as SessionSummary,
      })
      await hCancel.running()
      const activeRunId = hCancel.shown.get(ID)?.activeRun?.id
      expect(activeRunId).toBeTruthy()
      await hCancel.manager.cancelRun(activeRunId!)
      await settle()
      expect(hCancel.shown.get(ID)?.activeRun).toBeNull()
      expect(hCancel.shown.get(ID)?.lastRun?.status).toBe('cancelled')
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('bypasses official plan-limit pauses for provider-model routines and officialDisabled agents (#5870)', async () => {
    const reachedLimit: PlanLimit = {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 100,
      resetsAt: NOW + 3_600_000,
      state: 'reached',
      observedAt: NOW,
    }
    const encodedModel = encodeProviderModelChoice('p-deepseek', 'deepseek-chat')
    const dueAt = nextRuns(ROUTINE.trigger.schedule, NOW, { count: 1 })[0]!.at

    // 1) Provider-model routine (even without cached modelOption) skips official plan-limit pauses.
    const readLimitsProvider = vi.fn(async () => {})
    const providerRoutine: Routine = {
      ...ROUTINE,
      options: [{ id: 'model', value: encodedModel }],
    }
    const hProvider = setup({
      initialRoutines: [providerRoutine],
      limits: () => [reachedLimit],
      readLimits: readLimitsProvider,
    })
    await hProvider.manager.load()
    hProvider.manager.start()
    hProvider.manager.limitsChanged('claude-code')
    expect(hProvider.paused).toHaveLength(0)
    const providerView = (await hProvider.manager.list()).routines.find((r) => r.id === ID)
    expect(providerView?.state).toBe('on')
    expect(providerView?.pause).toBeNull()

    hProvider.advance(dueAt)
    await settle()
    expect(readLimitsProvider).not.toHaveBeenCalled()
    expect(hProvider.createdRuns).toHaveLength(1)
    expect(hProvider.createdRuns[0]?.options).toEqual({ model: encodedModel })

    // 2) Routine on an officialDisabled agent skips official plan-limit pauses even with default options.
    const readLimitsDisabled = vi.fn(async () => {})
    const hDisabled = setup({
      initialRoutines: [ROUTINE],
      limits: () => [reachedLimit],
      isOfficialDisabled: () => true,
      readLimits: readLimitsDisabled,
    })
    await hDisabled.manager.load()
    hDisabled.manager.start()
    hDisabled.manager.limitsChanged('claude-code')
    expect(hDisabled.paused).toHaveLength(0)
    const disabledView = (await hDisabled.manager.list()).routines.find((r) => r.id === ID)
    expect(disabledView?.state).toBe('on')
    expect(disabledView?.pause).toBeNull()

    hDisabled.advance(dueAt)
    await settle()
    expect(readLimitsDisabled).not.toHaveBeenCalled()
    expect(hDisabled.createdRuns).toHaveLength(1)

    // 3) Routine with empty options whose agent modelOption defaults to a kettu-provider:* choice
    //    (from merged toolAgentOptions) also bypasses official plan-limit pauses, and routines
    //    stored with encoded kettu-provider:* + effort pass both options through to createRun.
    const readLimitsDefaultProvider = vi.fn(async () => {})
    const encodedGateway = encodeProviderModelChoice('magpie', 'workbuddy/deepseek-v4.1-flash')
    const hDefaultProvider = setup({
      initialRoutines: [
        ROUTINE,
        {
          ...ROUTINE,
          id: 'r-836300000001',
          agentId: 'opencode',
          options: [
            { id: 'model', value: encodedGateway },
            { id: 'effort', value: 'high' },
          ],
        },
      ],
      limits: () => [reachedLimit],
      modelOption: (agentId) =>
        agentId === 'claude-code'
          ? {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              value: encodedGateway,
              choices: [{ value: encodedGateway, name: 'Magpie · DeepSeek V4.1 Flash' }],
            }
          : undefined,
      readLimits: readLimitsDefaultProvider,
    })
    await hDefaultProvider.manager.load()
    hDefaultProvider.manager.start()
    hDefaultProvider.manager.limitsChanged('claude-code')
    expect(hDefaultProvider.paused).toHaveLength(0)

    await hDefaultProvider.manager.runNow('r-836300000001')
    await settle()
    expect(hDefaultProvider.createdRuns).toHaveLength(1)
    expect(hDefaultProvider.createdRuns[0]).toMatchObject({
      agentId: 'opencode',
      options: { model: encodedGateway, effort: 'high' },
    })
  })

  it('orders the changes of a routine even when the clock stands still or goes back (#8763)', async () => {
    const h = setup()
    await h.manager.load()
    const first = await h.manager.update(ID, { name: 'First' })
    const second = await h.manager.update(ID, { name: 'Second' })
    h.setNow(NOW - 60_000)
    const third = await h.manager.update(ID, { name: 'Third' })
    expect(first.updatedAt).toBeGreaterThan(ROUTINE.updatedAt)
    expect(second.updatedAt).toBeGreaterThan(first.updatedAt)
    expect(third.updatedAt).toBeGreaterThan(second.updatedAt)
  })

  it('runs a due one-off at once when a refresh replaces its timer (#8760)', async () => {
    const dueAt = NOW + 60_000
    const onceRoutine: Routine = {
      ...ROUTINE,
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'once', at: '2026-11-25T12:01', timeZone: 'UTC' },
      },
    }
    const h = setup({
      initialRoutines: [onceRoutine, { ...ROUTINE, id: 'r-876000000001' }],
    })
    await h.manager.load()
    h.manager.start()
    expect(h.timerDelay()).toBe(60_000)

    // Each update refreshes the scheduler before the due timer had its turn.
    for (const late of [1, 30_001]) {
      h.setNow(dueAt + late)
      await h.manager.update('r-876000000001', { name: `Renamed ${late}` })
      expect(h.timerDelay()).toBe(0)
    }

    h.advance(dueAt + 30_002)
    await settle()
    expect(h.createdRuns).toHaveLength(1)
    expect(h.timerDelay()).toBe(60_000)
  })

  it('holds a one-off due during a pause whichever of the limits and the wake comes first (#8762)', async () => {
    const minute = 60_000
    const near: PlanLimit = {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 95,
      resetsAt: NOW + 2 * minute,
      state: 'ok',
      observedAt: NOW,
    }
    const wake = async (at: string, limitsFirst: boolean) => {
      let limits: PlanLimit[] = [near]
      const h = setup({
        initialRoutines: [
          {
            ...ROUTINE,
            trigger: { kind: 'schedule', schedule: { kind: 'once', at, timeZone: 'UTC' } },
          },
        ],
        limits: () => limits,
      })
      await h.manager.load()
      h.manager.start()
      h.manager.limitsChanged('claude-code')
      expect(h.paused).toHaveLength(1)
      h.manager.power('suspend')
      h.setNow(NOW + 3 * minute)
      limits = []
      if (limitsFirst) h.manager.limitsChanged('claude-code')
      h.manager.power('resume')
      await settle()
      return h
    }

    for (const limitsFirst of [false, true]) {
      const held = await wake('2026-11-25T12:01', limitsFirst)
      // It could not run at its time, and does so once now that the limit is gone.
      expect(held.createdRuns).toHaveLength(1)
      expect([...held.store.runs.values()]).toMatchObject([
        { status: 'skipped', reason: 'plan_limit' },
        { trigger: 'catch-up' },
      ])
      // The time at the reset itself still runs.
      const atReset = await wake('2026-11-25T12:02', limitsFirst)
      expect(atReset.createdRuns).toHaveLength(1)
    }
  })

  it('keeps a newly rescheduled future one-off enabled when an older scheduled run finishes (#5977)', async () => {
    const startAt = Date.parse('2026-12-15T08:59:00Z')
    const firstDue = Date.parse('2026-12-15T09:00:00Z')
    const secondDue = Date.parse('2026-12-16T09:00:00Z')
    const onceRoutine: Routine = {
      ...ROUTINE,
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'once', at: '2026-12-15T09:00', timeZone: 'UTC' },
      },
      createdAt: startAt,
      updatedAt: startAt,
      checkedThrough: startAt,
    }
    const h = setup({
      initialRoutines: [onceRoutine],
      now: startAt,
      timeZone: () => 'UTC',
    })
    await h.manager.load()
    h.manager.start()

    // Trigger the first one-off run and let it enter running state.
    h.advance(firstDue)
    await settle()
    expect(h.createdRuns).toHaveLength(1)
    const firstSession = [...h.live][0]!
    h.manager.hooks.turnStarted(firstSession)
    await settle()

    // While the first run is active, reschedule the routine to a future one-off.
    const rescheduled = await h.manager.update(ID, {
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'once', at: '2026-12-16T09:00', timeZone: 'UTC' },
      },
    })
    expect(rescheduled.enabled).toBe(true)
    expect(rescheduled.nextRunAt).toBe(secondDue)

    // Completing the older run must NOT disable the newly rescheduled future one-off.
    h.manager.hooks.turnEnded(firstSession, ENDED)
    await settle()
    const afterFirst = (await h.manager.list()).routines[0]!
    expect(afterFirst.enabled).toBe(true)
    expect(afterFirst.state).toBe('on')
    expect(afterFirst.nextRunAt).toBe(secondDue)
    expect(h.saved.at(-1)?.routines[0]?.enabled).toBe(true)

    // Advancing to the new due time executes the new one-off, and completing it disables the routine.
    h.advance(secondDue)
    await settle()
    expect(h.createdRuns).toHaveLength(2)
    const secondSession = [...h.live][1]!
    h.manager.hooks.turnStarted(secondSession)
    h.manager.hooks.turnEnded(secondSession, ENDED)
    await settle()
    const afterSecond = (await h.manager.list()).routines[0]!
    expect(afterSecond.enabled).toBe(false)
    expect(afterSecond.state).toBe('done')
    expect(afterSecond.nextRunAt).toBeNull()
    expect(h.saved.at(-1)?.routines[0]?.enabled).toBe(false)
  })

  it('keeps a new future one-off enabled when a recurring run finishes or a stale queued run is skipped (#5977)', async () => {
    const startAt = Date.parse('2026-12-14T08:59:00Z') // Monday in UTC
    const recurringDue = Date.parse('2026-12-14T09:00:00Z')
    const futureDue = Date.parse('2026-12-16T09:00:00Z')
    const recurring: Routine = {
      ...ROUTINE,
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'weekly', days: [1], time: '09:00', timeZone: 'UTC' },
      },
      createdAt: startAt,
      updatedAt: startAt,
      checkedThrough: startAt,
    }
    const h = setup({
      initialRoutines: [recurring],
      now: startAt,
      timeZone: () => 'UTC',
    })
    await h.manager.load()
    h.manager.start()

    h.advance(recurringDue)
    await settle()
    const sessionId = [...h.live][0]!
    h.manager.hooks.turnStarted(sessionId)
    await settle()

    // Convert the active recurring routine to a future one-off.
    const converted = await h.manager.update(ID, {
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'once', at: '2026-12-16T09:00', timeZone: 'UTC' },
      },
    })
    expect(converted.enabled).toBe(true)
    expect(converted.nextRunAt).toBe(futureDue)

    // Completing the recurring run must leave the future one-off enabled.
    h.manager.hooks.turnEnded(sessionId, ENDED)
    await settle()
    const view = (await h.manager.list()).routines[0]!
    expect(view.enabled).toBe(true)
    expect(view.nextRunAt).toBe(futureDue)

    // Also verify skipHeld on a stale run does not disable a rescheduled future one-off.
    let currentLimits: PlanLimit[] = []
    const limitsGate = deferred()
    const staleOnce: Routine = {
      ...ROUTINE,
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'once', at: '2026-12-15T09:00', timeZone: 'UTC' },
      },
      createdAt: Date.parse('2026-12-15T08:59:00Z'),
      updatedAt: Date.parse('2026-12-15T08:59:00Z'),
      checkedThrough: Date.parse('2026-12-15T08:59:00Z'),
    }
    const hSkip = setup({
      initialRoutines: [staleOnce],
      now: Date.parse('2026-12-15T08:59:00Z'),
      timeZone: () => 'UTC',
      limits: () => currentLimits,
      readLimits: async () => {
        await limitsGate.promise
      },
    })
    await hSkip.manager.load()
    hSkip.manager.start()
    hSkip.advance(Date.parse('2026-12-15T09:00:00Z'))
    await settle()

    // Reschedule while the due run is paused awaiting plan-limit refresh.
    await hSkip.manager.update(ID, {
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'once', at: '2026-12-16T09:00', timeZone: 'UTC' },
      },
    })
    currentLimits = [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        resetsAt: Date.parse('2026-12-15T12:00:00Z'),
        state: 'reached',
        observedAt: Date.parse('2026-12-15T09:00:00Z'),
      },
    ]
    limitsGate.resolve()
    await settle()
    const afterSkip = (await hSkip.manager.list()).routines[0]!
    expect(afterSkip.enabled).toBe(true)
    expect(afterSkip.lastRun?.status).toBe('skipped')
  })

  it('never dispatches the first prompt when a starting routine is cancelled during project resolution or session setup (#5978)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-routines-cancel-start-'))
    const routineHooksRef: RoutineSessionHooksRef = { current: null }
    let resolveDirGate = deferred()
    let newSessionGate: { promise: Promise<void>; resolve: () => void } | null = null
    let attachGate: { promise: Promise<void>; resolve: () => void } | null = null
    let prePromptGate: { promise: Promise<void>; resolve: () => void } | null = null
    const calls: string[] = []
    const removedHidden: string[] = []
    let acpSeq = 0

    const fakeConnection: Partial<AgentConnection> = {
      isClosed: false,
      hiddenSessions: true,
      newSession: async () => {
        calls.push('newSession:start')
        if (newSessionGate) await newSessionGate.promise
        calls.push('newSession:done')
        return { sessionId: `acp-${++acpSeq}`, config: [] }
      },
      removeHidden: async (sid) => {
        removedHidden.push(sid)
      },
      closeSession: async (sid) => {
        removedHidden.push(sid)
      },
      prompt: async () => {
        calls.push('prompt')
        return { stopReason: 'end_turn' as const, tokens: null, models: [] }
      },
      cancel: async () => {
        calls.push('cancel')
      },
      register: () => {},
      unregister: () => {},
    }
    const fakeRuntime = {
      init: {
        capabilities: {
          loadSession: false,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: fakeConnection,
    }

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        name: () => 'Pi',
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({
          isDefault: true,
          capabilities: fakeRuntime.init.capabilities,
          limits: [],
          signIn: 'signed-in',
          account: null,
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => fakeRuntime,
        ensureReady: async () => fakeRuntime,
        authRequired: () => {},
        signedIn: () => {},
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        find: () => null,
        resolveDirectory: async (folder: string) => {
          await resolveDirGate.promise
          return folder
        },
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => true, create: async () => dir } as unknown as ScratchFolders,
      file: sessionsFile(dir, () => {}),
      returned: returnedFile(dir, () => {}),
      portOpen: () => true,
      threads: null,
      routine: routineHooksRef,
      memory: {
        enabled: true,
        index: async () => {
          if (attachGate && !calls.includes('newSession:done')) {
            calls.push('attach:wait')
            await attachGate.promise
            calls.push('attach:done')
          } else if (prePromptGate && calls.includes('newSession:done')) {
            calls.push('prePrompt:wait')
            await prePromptGate.promise
            calls.push('prePrompt:done')
          }
          return null
        },
      } as never,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
      settings: () =>
        ({
          startModes: {},
          sessionTitles: false,
          lightModel: { mode: 'small' },
        }) as never,
    })

    const store = new FakeRuns()
    const piRoutine: Routine = { ...ROUTINE, agentId: 'pi', projectPath: dir }
    const manager = new RoutinesManager({
      userDataPath: dir,
      file: {
        status: 'ok',
        backupPath: null,
        load: async () => ({ version: 1, routines: [piRoutine] }),
        save: () => {},
        flush: async () => {},
        flushWritten: async () => true,
      } as unknown as JsonFile<RoutinesFile>,
      threads: store as unknown as ThreadStore,
      sessions: {
        createRun: (params) => sessions.createRun(params),
        cancel: (sessionId) => sessions.cancel(sessionId),
        delete: (sessionId) => sessions.delete(sessionId),
        has: (sessionId) => sessions.has(sessionId),
        runHold: () => null,
        settledRunHold: async () => null,
        summary: (sessionId) => (sessions.has(sessionId) ? sessions.summary(sessionId) : null),
      },
      agents: {
        limits: () => [],
        modelOption: () => undefined,
        readLimits: async () => {},
        name: () => 'Pi',
      },
      log: () => {},
      events: {
        changed: () => {},
        removed: () => {},
        run: () => {},
        working: () => {},
        attention: () => {},
        paused: () => {},
      },
      resolveProject: async (folder) => folder,
      now: () => NOW,
    })
    routineHooksRef.current = manager.hooks

    try {
      await manager.load()

      // Case 1: Stop arrives while projects.resolveDirectory is still pending (no sessionId yet).
      const run1 = await manager.runNow(ID)
      expect(run1.sessionId).toBeNull()
      await manager.cancelRun(run1.id)
      resolveDirGate.resolve()
      await settle()

      expect(calls).toEqual([])
      const view1 = (await manager.list()).routines[0]!
      expect(view1.activeRun).toBeNull()
      expect(view1.lastRun?.id).toBe(run1.id)
      expect(view1.lastRun?.status).toBe('cancelled')
      expect(view1.lastRun?.error).toBeNull()

      // Case 2: Stop arrives after sessionCreated while connection.newSession is still pending.
      resolveDirGate = deferred()
      resolveDirGate.resolve()
      newSessionGate = deferred()
      const run2 = await manager.runNow(ID)
      await vi.waitFor(() => expect(calls).toEqual(['newSession:start']), { timeout: 10_000 })
      await manager.cancelRun(run2.id)
      newSessionGate.resolve()
      await settle()

      expect(calls).toEqual(['newSession:start', 'newSession:done'])
      expect(removedHidden).toEqual(['acp-1'])
      const view2 = (await manager.list()).routines[0]!
      expect(view2.activeRun).toBeNull()
      expect(view2.lastRun?.id).toBe(run2.id)
      expect(view2.lastRun?.status).toBe('cancelled')
      expect(view2.lastRun?.error).toBeNull()

      // Case 3: Stop arrives during attachOptions before connection.newSession is called.
      newSessionGate = null
      attachGate = deferred()
      calls.length = 0
      const run3 = await manager.runNow(ID)
      await vi.waitFor(() => expect(calls).toContain('attach:wait'), { timeout: 10_000 })
      await manager.cancelRun(run3.id)
      attachGate.resolve()
      await settle()

      expect(calls).toEqual(['attach:wait', 'attach:done'])
      const view3 = (await manager.list()).routines[0]!
      expect(view3.activeRun).toBeNull()
      expect(view3.lastRun?.id).toBe(run3.id)
      expect(view3.lastRun?.status).toBe('cancelled')
      expect(view3.lastRun?.error).toBeNull()

      // Case 4: Stop arrives after openTurn while runTurn is still preparing pre-prompt context.
      attachGate = null
      prePromptGate = deferred()
      calls.length = 0
      const run4 = await manager.runNow(ID)
      await vi.waitFor(() => expect(calls).toContain('prePrompt:wait'), { timeout: 10_000 })
      await manager.cancelRun(run4.id)
      prePromptGate.resolve()
      await settle()

      expect(calls).toEqual([
        'newSession:start',
        'newSession:done',
        'prePrompt:wait',
        'prePrompt:done',
      ])
      expect(calls).not.toContain('prompt')
      expect(calls).not.toContain('cancel')
      const view4 = (await manager.list()).routines[0]!
      expect(view4.activeRun).toBeNull()
      expect(view4.lastRun?.id).toBe(run4.id)
      expect(view4.lastRun?.status).toBe('cancelled')
      expect(view4.lastRun?.error).toBeNull()
    } finally {
      await manager.shutdown()
      sessions.shutdown()
      await sessions.flush()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('agrees across client/host time zones and rejects past one-offs instead of accepting enabled=true, nextRunAt=null (#5979)', async () => {
    const now = Date.parse('2026-12-15T08:59:00Z') // 16:59 in Asia/Shanghai
    const expectedAt = Date.parse('2026-12-15T09:00:00Z')
    const baseDraft = {
      name: 'Remote check',
      prompt: 'Read status',
      agentId: 'pi' as const,
      projectPath: '/isolated-project',
      options: [],
      scope: { level: 'read' as const, web: false },
      timeLimitMinutes: 60 as const,
      keptRunSessions: 100 as const,
    }

    const h = setup({
      initialRoutines: [],
      now,
      timeZone: () => 'Asia/Shanghai',
    })
    await h.manager.load()
    h.manager.start()

    expect((await h.manager.list()).timeZone).toBe('Asia/Shanghai')

    // 1. Timezone-less past one-off (09:00 Asia/Shanghai = 01:00 UTC < 08:59 UTC) must be rejected.
    await expect(
      h.manager.create({
        ...baseDraft,
        trigger: { kind: 'schedule', schedule: { kind: 'once', at: '2026-12-15T09:00' } },
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect((await h.manager.list()).routines).toHaveLength(0)

    // 2. Explicit client time zone ('UTC') matches client validation/preview and fires on the host.
    const zonedOnce = { kind: 'once' as const, at: '2026-12-15T09:00', timeZone: 'UTC' }
    expect(validateSchedule(zonedOnce, now, 'UTC')).toBeNull()
    const clientPreview = nextRuns(zonedOnce, now, { count: 1, timeZone: 'UTC' })[0]!.at
    expect(clientPreview).toBe(expectedAt)

    const createdOnce = await h.manager.create({
      ...baseDraft,
      trigger: { kind: 'schedule', schedule: zonedOnce },
    })
    expect(createdOnce.enabled).toBe(true)
    expect(createdOnce.nextRunAt).toBe(clientPreview)

    // Advancing to the previewed instant fires the routine on the Asia/Shanghai host.
    h.advance(expectedAt)
    await settle()
    expect(h.createdRuns).toHaveLength(1)
    expect(h.createdRuns[0]?.routine.scheduledFor).toBe(expectedAt)

    // Complete it so it disables, then verify re-enabling a past one-off is rejected while renaming works.
    const sessionId = [...h.live][0]!
    h.manager.hooks.turnStarted(sessionId)
    h.manager.hooks.turnEnded(sessionId, ENDED)
    await settle()
    expect((await h.manager.list()).routines[0]?.enabled).toBe(false)

    await expect(h.manager.update(createdOnce.id, { enabled: true })).rejects.toMatchObject({
      code: 'invalid_params',
    })
    await expect(
      h.manager.update(createdOnce.id, {
        trigger: { kind: 'schedule', schedule: { kind: 'once', at: '2026-12-15T09:00' } },
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    const renamed = await h.manager.update(createdOnce.id, { name: 'Completed remote check' })
    expect(renamed.name).toBe('Completed remote check')
    expect(renamed.enabled).toBe(false)

    // 3. Repeat schedules with explicit timeZone agree between UTC client preview and Asia/Shanghai host.
    const zonedWeekly = {
      kind: 'weekly' as const,
      days: [2],
      time: '09:00',
      timeZone: 'UTC',
    }
    const createdWeekly = await h.manager.create({
      ...baseDraft,
      name: 'Weekly UTC check',
      trigger: { kind: 'schedule', schedule: zonedWeekly },
    })
    expect(createdWeekly.nextRunAt).toBe(
      nextRuns(zonedWeekly, expectedAt, { count: 1, timeZone: 'UTC' })[0]!.at,
    )

    // 4. Legacy schedules without timeZone still evaluate in the host's own time zone.
    const legacyOnce = await h.manager.create({
      ...baseDraft,
      name: 'Host-local check',
      trigger: { kind: 'schedule', schedule: { kind: 'once', at: '2026-12-15T18:00' } },
    })
    expect(legacyOnce.nextRunAt).toBe(Date.parse('2026-12-15T10:00:00Z'))
  })

  it('applies Bot workspace directory, inherited options, bot_limit skips, and stricter Bot timeLimitMinutes (#6588)', async () => {
    const routineA: Routine = {
      ...ROUTINE,
      id: 'r-bot-coord-a',
      name: 'Bot triage A',
      botId: 'bot-ops',
      inheritBotAgent: true,
      projectPath: null,
      options: [],
      allowSubsessions: true,
      timeLimitMinutes: 120,
    }
    const routineB: Routine = {
      ...ROUTINE,
      id: 'r-bot-coord-b',
      name: 'Bot triage B',
      botId: 'bot-ops',
      inheritBotAgent: true,
      projectPath: null,
      options: [],
      timeLimitMinutes: 60,
    }
    let activeForBot = 0
    const recorded: Parameters<RoutineBotBridge['recordRun']>[0][] = []
    const bots: RoutineBotBridge = {
      resolveAgent: () => ({ agentId: 'codex', model: 'gpt-5-codex' }),
      prepareRun: async (_botId, routine) => {
        if (activeForBot >= 1) {
          return {
            ok: false,
            reason: 'Bot "Ops" reached its concurrent session limit (1).',
            skipReason: 'bot_limit',
          }
        }
        return {
          ok: true,
          scope: routine.scope,
          prompt: `<bot>${routine.prompt}</bot>`,
          agentId: 'codex',
          options: { model: 'gpt-5-codex', thought_level: 'high' },
          model: 'gpt-5-codex',
          effort: 'high',
          worktree: false,
          workspace: true,
          workspaceDir: '/bot-space/bot-ops',
          registerProject: false,
          timeLimitMinutes: 15,
          botTimeLimitMinutes: 15,
          bot: {
            botId: 'bot-ops',
            role: 'work',
            requestId: `req-${routine.id}`,
            homeHostId: null,
            botName: 'Ops',
            botHandle: 'ops',
            sourceKind: 'routine',
          },
        }
      },
      recordRun: async (params) => {
        activeForBot++
        recorded.push(params)
      },
      notifyRunEnded: async (_botId, _routine, run) => {
        if (run.status !== 'skipped') activeForBot = Math.max(0, activeForBot - 1)
      },
    }
    const h = setup({
      initialRoutines: [routineA, routineB],
      bots,
      timings: { minuteMs: 5 },
      onCancel: (sid, mgr) => mgr.hooks.turnEnded(sid, { ...ENDED, stopReason: 'cancelled' }),
    })
    await h.manager.load()

    // Concurrent launches for the same Bot are serialized so maxConcurrent=1 skips the second run cleanly.
    await Promise.all([h.manager.runNow(routineA.id), h.manager.runNow(routineB.id)])
    await settle()

    expect(h.createdRuns).toHaveLength(1)
    expect(h.createdRuns[0]).toMatchObject({
      agentId: 'codex',
      projectPath: '/bot-space/bot-ops',
      options: { model: 'gpt-5-codex', thought_level: 'high' },
      worktree: false,
      registerProject: false,
      allowSubsessions: true,
    })
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({
      workspace: true,
      agentId: 'codex',
      model: 'gpt-5-codex',
      effort: 'high',
    })

    const runsB = await h.manager.runsOf(routineB.id)
    expect(runsB.runs[0]).toMatchObject({
      status: 'skipped',
      reason: 'bot_limit',
      error: { message: 'Bot "Ops" reached its concurrent session limit (1).' },
    })

    // Stricter Bot time limit (15 * 5ms = 75ms) times out routineA well before its own 120 * 5ms = 600ms limit.
    const sessionId = [...h.live][0]!
    h.manager.hooks.turnStarted(sessionId)
    await new Promise((resolve) => setTimeout(resolve, 140))
    await settle()
    const runsA = await h.manager.runsOf(routineA.id)
    expect(runsA.runs[0]?.status).toBe('timed_out')

    // Clearing botId clears inheritBotAgent as well.
    const unbound = await h.manager.update(routineA.id, { botId: null })
    expect(unbound.botId).toBeUndefined()
    expect(unbound.inheritBotAgent).toBeUndefined()
  })

  it('does not finish a run twice when sessions.cancel rejects after turnEnded in cancelRun or reachLimit (#6889)', async () => {
    const botRoutine: Routine = { ...ROUTINE, botId: 'bot-1', timeLimitMinutes: 15 }
    const makeBot = (ended: RoutineRun[]): RoutineBotBridge => ({
      prepareRun: async (_botId, routine) => ({
        ok: true,
        scope: routine.scope,
        prompt: routine.prompt,
        agentId: routine.agentId,
        worktree: false,
        bot: {
          botId: 'bot-1',
          role: 'work',
          requestId: 'req-1',
          homeHostId: null,
          botName: 'Ops',
          botHandle: 'ops',
          sourceKind: 'routine',
        },
      }),
      recordRun: async () => {},
      notifyRunEnded: async (_botId, _routine, run) => {
        ended.push(run)
      },
    })

    // 1) cancelRun: turnEnded settles the run as cancelled while sessions.cancel is pending, then cancel rejects.
    const cancelEnded: RoutineRun[] = []
    let rejectCancel!: (error: Error) => void
    const hCancel = setup({
      initialRoutines: [botRoutine],
      bots: makeBot(cancelEnded),
      onCancel: () =>
        new Promise<void>((_resolve, reject) => {
          rejectCancel = reject
        }),
    })
    const cancelSession = await hCancel.running()
    const cancelRunId = hCancel.shown.get(ID)!.activeRun!.id
    const cancelling = hCancel.manager.cancelRun(cancelRunId)
    await vi.waitFor(() => expect(hCancel.cancelledSessions).toEqual([cancelSession]), {
      timeout: 10_000,
    })

    hCancel.manager.hooks.turnEnded(cancelSession, ENDED)
    await settle()
    rejectCancel(new Error('turn already ended'))
    await cancelling
    await settle()

    expect(hCancel.store.runs.get(cancelRunId)?.status).toBe('cancelled')
    expect(hCancel.store.runs.get(cancelRunId)?.output).toBe('Done')
    expect(
      hCancel.runEvents.filter((r) => r.id === cancelRunId && !ACTIVE.has(r.status)),
    ).toHaveLength(1)
    expect(hCancel.attention).toHaveLength(0)
    expect(cancelEnded).toHaveLength(1)
    expect(cancelEnded[0]?.status).toBe('cancelled')

    // 2) reachLimit: turnEnded settles the timed-out run with output while cancel is pending, then cancel rejects.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const limitEnded: RoutineRun[] = []
      let rejectLimitCancel!: (error: Error) => void
      const hLimit = setup({
        initialRoutines: [botRoutine],
        bots: makeBot(limitEnded),
        timings: { minuteMs: 2 },
        onCancel: () =>
          new Promise<void>((_resolve, reject) => {
            rejectLimitCancel = reject
          }),
      })
      const limitSession = await hLimit.running()
      const limitRunId = hLimit.shown.get(ID)!.activeRun!.id

      await vi.advanceTimersByTimeAsync(15 * 2)
      await vi.waitFor(() => expect(hLimit.cancelledSessions).toEqual([limitSession]), {
        timeout: 10_000,
      })

      hLimit.manager.hooks.turnEnded(limitSession, { ...ENDED, output: 'Partial work' })
      await settle()
      rejectLimitCancel(new Error('transport closed'))
      await settle()

      expect(hLimit.store.runs.get(limitRunId)?.status).toBe('timed_out')
      expect(hLimit.store.runs.get(limitRunId)?.output).toBe('Partial work')
      expect(
        hLimit.runEvents.filter((r) => r.id === limitRunId && !ACTIVE.has(r.status)),
      ).toHaveLength(1)
      expect(hLimit.attention).toHaveLength(1)
      expect(limitEnded).toHaveLength(1)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('does not resurrect runs or leak timers when delete, shutdown, turnEnded, or cancel races with botRecordPromise, and cancels post-shutdown createRun (#6889)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const botRoutine: Routine = { ...ROUTINE, botId: 'bot-1', timeLimitMinutes: 15 }
      const makeBotWithGate = (gate: Promise<void>): RoutineBotBridge => ({
        prepareRun: async (_botId, routine) => ({
          ok: true,
          scope: routine.scope,
          prompt: routine.prompt,
          agentId: routine.agentId,
          worktree: false,
          bot: {
            botId: 'bot-1',
            role: 'work',
            requestId: 'req-1',
            homeHostId: null,
            botName: 'Ops',
            botHandle: 'ops',
            sourceKind: 'routine',
          },
        }),
        recordRun: async () => {
          await gate
        },
        notifyRunEnded: async () => {},
      })

      // 1) delete() while awaiting botRecordPromise must not resurrect the run or arm an orphan timer.
      const deleteGate = deferred()
      const hDelete = setup({
        initialRoutines: [botRoutine],
        bots: makeBotWithGate(deleteGate.promise),
        timings: { minuteMs: 2 },
      })
      await hDelete.manager.load()
      await hDelete.manager.runNow(ID)
      await settle()
      await hDelete.manager.delete(ID)
      const eventsAfterDelete = hDelete.runEvents.length
      deleteGate.resolve()
      await settle()
      await vi.advanceTimersByTimeAsync(15 * 2 + 10)
      await settle()

      expect(hDelete.store.runs.size).toBe(0)
      expect(hDelete.live.size).toBe(0)
      expect(hDelete.runEvents.slice(eventsAfterDelete)).toEqual([])
      expect(hDelete.cancelledSessions).toEqual([])

      // 2) shutdown() while awaiting botRecordPromise must keep interrupted status and arm no orphan timer.
      const shutdownGate = deferred()
      const hShutdown = setup({
        initialRoutines: [botRoutine],
        bots: makeBotWithGate(shutdownGate.promise),
        timings: { minuteMs: 2 },
      })
      await hShutdown.manager.load()
      const shutdownRun = await hShutdown.manager.runNow(ID)
      await settle()
      await hShutdown.manager.shutdown()
      expect(hShutdown.store.runs.get(shutdownRun.id)?.status).toBe('interrupted')
      shutdownGate.resolve()
      await settle()
      const cancelsAfterResolve = hShutdown.cancelledSessions.length
      await vi.advanceTimersByTimeAsync(15 * 2 + 10)
      await settle()

      expect(hShutdown.store.runs.get(shutdownRun.id)?.status).toBe('interrupted')
      expect(hShutdown.cancelledSessions.length).toBe(cancelsAfterResolve)

      // 3) turnEnded while awaiting botRecordPromise must not overwrite succeeded status or arm a timer.
      const endedGate = deferred()
      const hEnded = setup({
        initialRoutines: [botRoutine],
        bots: makeBotWithGate(endedGate.promise),
        timings: { minuteMs: 2 },
      })
      await hEnded.manager.load()
      const endedRun = await hEnded.manager.runNow(ID)
      await settle()
      const endedSession = [...hEnded.live][0]!
      hEnded.manager.hooks.turnEnded(endedSession, ENDED)
      await settle()
      expect(hEnded.store.runs.get(endedRun.id)?.status).toBe('succeeded')
      endedGate.resolve()
      await settle()
      await vi.advanceTimersByTimeAsync(15 * 2 + 10)
      await settle()

      expect(hEnded.store.runs.get(endedRun.id)?.status).toBe('succeeded')
      expect(hEnded.cancelledSessions).toEqual([])

      // 4) cancelRun while awaiting botRecordPromise must not move the run back to running or arm a timer.
      const cancelGate = deferred()
      const cancelPending = deferred()
      const hCancelling = setup({
        initialRoutines: [botRoutine],
        bots: makeBotWithGate(cancelGate.promise),
        timings: { minuteMs: 2 },
        onCancel: () => cancelPending.promise,
      })
      await hCancelling.manager.load()
      const cancelRun = await hCancelling.manager.runNow(ID)
      await settle()
      const cancelPromise = hCancelling.manager.cancelRun(cancelRun.id)
      await settle()
      const runningEventsBefore = hCancelling.runEvents.filter((r) => r.status === 'running').length
      cancelGate.resolve()
      await settle()
      await vi.advanceTimersByTimeAsync(15 * 2 + 10)
      await settle()

      expect(hCancelling.runEvents.filter((r) => r.status === 'running').length).toBe(
        runningEventsBefore,
      )
      expect(hCancelling.store.runs.get(cancelRun.id)?.status).not.toBe('running')
      expect(hCancelling.cancelledSessions).toHaveLength(1)
      cancelPending.resolve()
      await cancelPromise
      await settle()

      // 5) createRun resolving after shutdown() must asynchronously cancel the newly created session.
      const hPostShutdown = setup({ initialRoutines: [ROUTINE] })
      await hPostShutdown.manager.load()
      const create = hPostShutdown.holdCreate()
      const postRun = await hPostShutdown.manager.runNow(ID)
      await settle()
      await hPostShutdown.manager.shutdown()
      create.release()
      await settle()

      expect(hPostShutdown.cancelledSessions).toEqual(['s-1'])
      expect(hPostShutdown.store.runs.get(postRun.id)?.status).toBe('interrupted')
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('deduplicates concurrent delete() calls and cleans bySession mappings and timers in delete() and syncDeleteTemplate() (#6889)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      // 1) Concurrent delete(ID) calls reuse the in-flight Promise and keep deleting guard active until completion.
      const hConcurrent = setup({
        initialRoutines: [{ ...ROUTINE, timeLimitMinutes: 15 }],
        timings: { minuteMs: 2 },
      })
      await hConcurrent.running()
      const releaseRemove = hConcurrent.store.hold('remove')
      const d1 = hConcurrent.manager.delete(ID)
      const d2 = hConcurrent.manager.delete(ID)
      await settle()
      expect(hConcurrent.store.waiting('remove')).toBe(1)
      const d3 = hConcurrent.manager.delete(ID)
      await settle()
      expect(hConcurrent.store.waiting('remove')).toBe(1)
      expect(hConcurrent.deletedSessions).toEqual(['s-1'])
      await expect(hConcurrent.manager.runNow(ID)).rejects.toMatchObject({ code: 'not_found' })
      releaseRemove()
      await Promise.all([d1, d2, d3])
      await settle()

      expect(hConcurrent.events.filter((e) => e === `removed ${ID}`)).toHaveLength(1)
      await expect(hConcurrent.manager.delete(ID)).rejects.toMatchObject({ code: 'not_found' })

      // Advancing past timeLimitMinutes must not fire a leaked timer cleared during sessionGone/delete.
      await vi.advanceTimersByTimeAsync(15 * 2 + 10)
      await settle()
      expect(hConcurrent.cancelledSessions).toEqual([])

      // 2) delete() cleans bySession even when sessions.delete rejects without invoking sessionGone.
      const hFailedSessionDelete = setup({
        initialRoutines: [ROUTINE],
        onDeleteSession: async () => {
          throw new Error('session store unavailable')
        },
      })
      const stuckSession = await hFailedSessionDelete.running()
      await hFailedSessionDelete.manager.delete(ID)
      const bySessionAfterDelete = (
        hFailedSessionDelete.manager as unknown as { bySession: Map<string, string> }
      ).bySession
      expect(bySessionAfterDelete.has(stuckSession)).toBe(false)
      expect(bySessionAfterDelete.size).toBe(0)

      // 3) syncDeleteTemplate() without threadDb cleans bySession and clears timers.
      const hSyncDelete = setup({
        initialRoutines: [{ ...ROUTINE, timeLimitMinutes: 15 }],
        threads: null,
        timings: { minuteMs: 2 },
      })
      await hSyncDelete.manager.load()
      await hSyncDelete.manager.runNow(ID)
      await settle()
      const syncSession = [...hSyncDelete.live][0]!
      hSyncDelete.manager.hooks.turnStarted(syncSession)
      await settle()

      const removed = await hSyncDelete.manager.syncDeleteTemplate(ID)
      expect(removed).toBe(true)
      const bySessionAfterSync = (
        hSyncDelete.manager as unknown as { bySession: Map<string, string> }
      ).bySession
      expect(bySessionAfterSync.has(syncSession)).toBe(false)
      expect(bySessionAfterSync.size).toBe(0)
      await vi.advanceTimersByTimeAsync(15 * 2 + 10)
      await settle()
      expect(hSyncDelete.cancelledSessions).toEqual([])
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('memoizes in-flight load() so concurrent startup calls cannot overwrite newer routines and retries after failure (#6889)', async () => {
    // 1) Concurrent startup calls share one file.load() and never overwrite subsequent writes.
    let loadCalls = 0
    const loadGate = deferred()
    const file = {
      status: 'ok' as const,
      backupPath: null,
      load: async () => {
        loadCalls++
        await loadGate.promise
        return { version: 1 as const, routines: [{ ...ROUTINE }] }
      },
      save: () => {},
      flush: async () => {},
      flushWritten: async () => true,
    } as unknown as JsonFile<RoutinesFile>
    const h = setup({ file })

    const listPromise = h.manager.list()
    const upsertPromise = h.manager.syncUpsertTemplate({
      kind: 'routine',
      id: ID,
      name: 'Synced name',
      prompt: ROUTINE.prompt,
      agentId: 'claude-code',
      projectName: null,
      options: [],
      trigger: ROUTINE.trigger,
      scope: ROUTINE.scope,
      timeLimitMinutes: ROUTINE.timeLimitMinutes,
      keptRunSessions: ROUTINE.keptRunSessions,
      enabled: false,
    })
    const createPromise = h.manager.create({
      name: 'Created during load',
      prompt: 'Check health',
      agentId: 'claude-code',
      projectPath: null,
      options: [],
      trigger: ROUTINE.trigger,
      scope: ROUTINE.scope,
      timeLimitMinutes: 60,
      keptRunSessions: 100,
    })

    await settle()
    expect(loadCalls).toBe(1)
    loadGate.resolve()

    const [, upsertResult, createdView] = await Promise.all([
      listPromise,
      upsertPromise,
      createPromise,
    ])
    expect(loadCalls).toBe(1)
    expect(upsertResult.status).toBe('updated')

    const listed = (await h.manager.list()).routines
    expect(listed.find((r) => r.id === ID)?.name).toBe('Synced name')
    expect(listed.find((r) => r.id === createdView.id)?.name).toBe('Created during load')

    // Calling load() again after completion must not reload stale data from disk.
    await h.manager.load()
    expect(loadCalls).toBe(1)
    expect((await h.manager.list()).routines.find((r) => r.id === ID)?.name).toBe('Synced name')

    // 2) Failed load() clears the in-flight promise so a subsequent retry succeeds.
    let attempt = 0
    const retryFile = {
      status: 'ok' as const,
      backupPath: null,
      load: async () => {
        attempt++
        if (attempt === 1) throw new Error('disk read failed')
        return { version: 1 as const, routines: [{ ...ROUTINE }] }
      },
      save: () => {},
      flush: async () => {},
      flushWritten: async () => true,
    } as unknown as JsonFile<RoutinesFile>
    const hRetry = setup({ file: retryFile })

    const results = await Promise.allSettled([hRetry.manager.load(), hRetry.manager.list()])
    expect(results[0]?.status).toBe('rejected')
    expect(results[1]?.status).toBe('rejected')
    expect(attempt).toBe(1)

    await hRetry.manager.load()
    expect(attempt).toBe(2)
    expect((await hRetry.manager.list()).routines).toHaveLength(1)
  })

  it('persists, updates, resolves, and syncs per-routine reportPolicy (#7835)', async () => {
    const h = setup()

    // 1. Default omitted reportPolicy resolves to 'always' and unknown IDs return null.
    const defaultCreated = await h.manager.create({
      name: 'Default report',
      prompt: 'Check health',
      agentId: 'claude-code',
      projectPath: null,
      options: [],
      trigger: ROUTINE.trigger,
      scope: ROUTINE.scope,
      timeLimitMinutes: 60,
      keptRunSessions: 100,
    })
    expect(defaultCreated.reportPolicy).toBeUndefined()
    expect(h.manager.reportPolicyOf(defaultCreated.id)).toBe('always')
    expect(h.manager.reportPolicyOf('r-ffffffffffff')).toBeNull()

    // 2. Non-default policies persist on create and update; resetting to 'always' clears stored field.
    const silentCreated = await h.manager.create({
      name: 'Silent report',
      prompt: 'Update notes',
      agentId: 'claude-code',
      projectPath: null,
      options: [],
      trigger: ROUTINE.trigger,
      scope: ROUTINE.scope,
      reportPolicy: 'never',
      timeLimitMinutes: 60,
      keptRunSessions: 100,
    })
    expect(silentCreated.reportPolicy).toBe('never')
    expect(h.manager.reportPolicyOf(silentCreated.id)).toBe('never')

    const onErrorUpdated = await h.manager.update(silentCreated.id, { reportPolicy: 'on_error' })
    expect(onErrorUpdated.reportPolicy).toBe('on_error')
    expect(h.manager.reportPolicyOf(silentCreated.id)).toBe('on_error')

    const resetAlways = await h.manager.update(silentCreated.id, { reportPolicy: 'always' })
    expect(resetAlways.reportPolicy).toBeUndefined()
    expect(h.manager.reportPolicyOf(silentCreated.id)).toBe('always')

    // 3. Config sync upsert preserves non-default reportPolicy and clears default 'always'.
    const syncedId = 'r-1234567890ab'
    await h.manager.syncUpsertTemplate({
      kind: 'routine',
      id: syncedId,
      name: 'Synced quiet',
      prompt: 'Write daily log',
      agentId: 'claude-code',
      projectName: null,
      options: [],
      trigger: ROUTINE.trigger,
      scope: ROUTINE.scope,
      reportPolicy: 'on_error',
      timeLimitMinutes: 60,
      keptRunSessions: 100,
      enabled: false,
    })
    expect(h.manager.reportPolicyOf(syncedId)).toBe('on_error')

    await h.manager.syncUpsertTemplate({
      kind: 'routine',
      id: syncedId,
      name: 'Synced default',
      prompt: 'Write daily log',
      agentId: 'claude-code',
      projectName: null,
      options: [],
      trigger: ROUTINE.trigger,
      scope: ROUTINE.scope,
      reportPolicy: 'always',
      timeLimitMinutes: 60,
      keptRunSessions: 100,
      enabled: false,
    })
    expect(h.manager.reportPolicyOf(syncedId)).toBe('always')
    const listed = (await h.manager.list()).routines.find((r) => r.id === syncedId)
    expect(listed?.reportPolicy).toBeUndefined()
  })

  it('disableForBot disables all bound routines, stops timers, flushes to disk, and keeps other routines active (#7773)', async () => {
    const rMoved1: Routine = {
      ...ROUTINE,
      id: 'r-111111111111',
      name: 'Moved 1',
      botId: 'bot-moved',
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
    }
    const rMoved2: Routine = {
      ...ROUTINE,
      id: 'r-222222222222',
      name: 'Moved 2',
      botId: 'bot-moved',
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
    }
    const rMovedAlreadyOff: Routine = {
      ...ROUTINE,
      id: 'r-333333333333',
      name: 'Moved Off',
      botId: 'bot-moved',
      enabled: false,
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
    }
    const rOther: Routine = {
      ...ROUTINE,
      id: 'r-444444444444',
      name: 'Other Bot',
      botId: 'bot-other',
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
    }
    const saved: RoutinesFile[] = []
    let flushCount = 0
    const file = {
      status: 'ok',
      backupPath: null,
      load: async () => ({
        version: 1,
        routines: [rMoved1, rMoved2, rMovedAlreadyOff, rOther].map((r) => ({ ...r })),
      }),
      save: (data: RoutinesFile) => saved.push(structuredClone(data)),
      flush: async () => {
        flushCount += 1
      },
      flushWritten: async () => {
        flushCount += 1
        return true
      },
    } as unknown as JsonFile<RoutinesFile>
    const preparedBots: string[] = []
    const h = setup({
      file,
      bots: {
        prepareRun: async (botId, routine) => {
          preparedBots.push(botId)
          if (botId === 'bot-moved') {
            return {
              ok: false,
              reason: `Assigned Bot (${botId}) no longer exists.`,
              skipReason: 'bot_unavailable',
            }
          }
          return {
            ok: true,
            scope: routine.scope,
            prompt: routine.prompt,
            bot: { botId, botName: 'Other', botHandle: 'other', homeHostId: null, role: 'work' },
          }
        },
        recordRun: async () => {},
        notifyRunEnded: async () => {},
      },
    })
    await h.manager.load()
    h.manager.start()

    await h.manager.disableForBot('bot-moved')
    expect(flushCount).toBe(1)
    expect(h.shown.get(rMoved1.id)?.enabled).toBe(false)
    expect(h.shown.get(rMoved1.id)?.state).toBe('off')
    expect(h.shown.get(rMoved1.id)?.nextRunAt).toBeNull()
    expect(h.shown.get(rMoved2.id)?.enabled).toBe(false)
    expect(h.shown.get(rMoved2.id)?.state).toBe('off')
    expect(h.shown.get(rMoved2.id)?.nextRunAt).toBeNull()

    const latestSaved = saved.at(-1)?.routines ?? []
    expect(latestSaved.find((r) => r.id === rMoved1.id)?.enabled).toBe(false)
    expect(latestSaved.find((r) => r.id === rMoved2.id)?.enabled).toBe(false)
    expect(latestSaved.find((r) => r.id === rMovedAlreadyOff.id)?.enabled).toBe(false)
    expect(latestSaved.find((r) => r.id === rOther.id)?.enabled).toBe(true)

    const listed = (await h.manager.list()).routines
    expect(listed.find((r) => r.id === rOther.id)?.nextRunAt).not.toBeNull()

    // Advancing past the next scheduled tick triggers only rOther, never bot-moved.
    h.advance(NOW + 60 * 60_000)
    await settle()
    expect(preparedBots).toEqual(['bot-other'])
    expect(h.runEvents.filter((run) => run.reason === 'bot_unavailable')).toEqual([])
    await h.manager.shutdown()
  })

  it('disableForBot cancels queued and pre-session starting runs before prepareRun executes (#7773)', async () => {
    const busyIds = Array.from({ length: WORKING_RUNS }, (_, i) => `r-aaaa0000000${i + 1}`)
    const busyRoutines: Routine[] = busyIds.map((id, i) => ({
      ...ROUTINE,
      id,
      name: `Busy ${i + 1}`,
      enabled: false,
    }))
    const queuedBotRoutine: Routine = {
      ...ROUTINE,
      id: 'r-bbbb00000001',
      name: 'Queued Bot Routine',
      botId: 'bot-moved',
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
    }
    const startingBotRoutine: Routine = {
      ...ROUTINE,
      id: 'r-bbbb00000002',
      name: 'Starting Bot Routine',
      botId: 'bot-moved-2',
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
    }

    // 1. Queued run behind WORKING_RUNS busy sessions is cancelled synchronously before startNext().
    const preparedQueued: string[] = []
    const hQueued = setup({
      initialRoutines: [...busyRoutines, queuedBotRoutine],
      bots: {
        prepareRun: async (botId) => {
          preparedQueued.push(botId)
          return {
            ok: false,
            reason: `Assigned Bot (${botId}) no longer exists.`,
            skipReason: 'bot_unavailable',
          }
        },
        recordRun: async () => {},
        notifyRunEnded: async () => {},
      },
    })
    await hQueued.manager.load()
    hQueued.manager.start()
    for (const busyId of busyIds) {
      await hQueued.manager.runNow(busyId)
    }
    await settle()
    const busySessions = hQueued.createdRuns.map((_, i) => `s-${i + 1}`)
    expect(busySessions).toHaveLength(WORKING_RUNS)

    // Advance clock so queuedBotRoutine comes due while all WORKING_RUNS slots are occupied.
    hQueued.advance(NOW + 60 * 60_000)
    await settle()
    const queuedRun = [...hQueued.store.runs.values()].find(
      (run) => run.routineId === queuedBotRoutine.id,
    )
    expect(queuedRun?.status).toBe('queued')

    // Disabling the Bot cancels the queued run immediately so freeing slots never invokes prepareRun.
    await hQueued.manager.disableForBot('bot-moved')
    for (const sid of busySessions) {
      hQueued.manager.hooks.turnEnded(sid, ENDED)
    }
    await settle()
    expect(preparedQueued).toEqual([])
    expect(hQueued.store.runs.get(queuedRun!.id)?.status).toBe('cancelled')
    expect(hQueued.runEvents.filter((run) => run.reason === 'bot_unavailable')).toEqual([])
    await hQueued.manager.shutdown()

    // 2. Pre-session starting run awaiting stale limit refresh aborts before prepareRun.
    const limitGate = deferred()
    const preparedStarting: string[] = []
    const hStarting = setup({
      initialRoutines: [startingBotRoutine],
      readLimits: async () => {
        await limitGate.promise
      },
      bots: {
        prepareRun: async (botId) => {
          preparedStarting.push(botId)
          return {
            ok: false,
            reason: `Assigned Bot (${botId}) no longer exists.`,
            skipReason: 'bot_unavailable',
          }
        },
        recordRun: async () => {},
        notifyRunEnded: async () => {},
      },
    })
    await hStarting.manager.load()
    hStarting.manager.start()

    hStarting.advance(NOW + 60 * 60_000)
    await settle()
    const startingRun = [...hStarting.store.runs.values()].find(
      (run) => run.routineId === startingBotRoutine.id,
    )
    expect(startingRun?.status).toBe('starting')

    await hStarting.manager.disableForBot('bot-moved-2')
    limitGate.resolve()
    await settle()
    expect(preparedStarting).toEqual([])
    expect(hStarting.store.runs.get(startingRun!.id)?.status).toBe('cancelled')
    expect(hStarting.runEvents.filter((run) => run.reason === 'bot_unavailable')).toEqual([])
    await hStarting.manager.shutdown()
  })

  it('forwards Bot-approved permissionMode and level while keeping routine readRoots stripped (#6948)', async () => {
    const recorded: Parameters<RoutineBotBridge['recordRun']>[0][] = []
    const workspaceRoutine: Routine = {
      ...ROUTINE,
      id: 'r-bot-ws-full',
      name: 'Workspace Full Access',
      botId: 'bot-1',
      projectPath: null,
      readRoots: ['/outside/extra'],
      scope: { level: 'commands', web: false },
      permissionMode: 'full-access',
    }
    const cappedRoutine: Routine = {
      ...ROUTINE,
      id: 'r-bot-write-cap',
      name: 'Write Grant Capped',
      botId: 'bot-1',
      projectPath: '/p',
      readRoots: ['/outside/extra'],
      scope: { level: 'commands', web: false },
      permissionMode: 'full-access',
    }
    const bots: RoutineBotBridge = {
      prepareRun: async (_botId, routine) => ({
        ok: true,
        scope:
          routine.id === workspaceRoutine.id
            ? { level: 'commands', web: false }
            : { level: 'edit', web: false },
        permissionMode: routine.id === workspaceRoutine.id ? 'full-access' : 'accept-edits',
        level: routine.id === workspaceRoutine.id ? 'full' : 'write',
        prompt: routine.prompt,
        agentId: routine.agentId,
        workspace: routine.projectPath === null,
        workspaceDir: routine.projectPath === null ? '/bot-workspace' : undefined,
        worktree: routine.projectPath !== null,
        bot: {
          botId: 'bot-1',
          role: 'work',
          requestId: `req-${routine.id}`,
          homeHostId: null,
          botName: 'Ops',
          botHandle: 'ops',
          sourceKind: 'routine',
        },
      }),
      recordRun: async (params) => {
        recorded.push(params)
      },
      notifyRunEnded: async () => {},
    }

    const h = setup({
      initialRoutines: [workspaceRoutine, cappedRoutine],
      bots,
    })
    await h.manager.load()

    await h.manager.runNow(workspaceRoutine.id)
    await h.manager.runNow(cappedRoutine.id)
    await settle()

    expect(h.createdRuns).toHaveLength(2)
    expect(h.createdRuns[0]).toMatchObject({
      projectPath: '/bot-workspace',
      permissionMode: 'full-access',
    })
    expect(h.createdRuns[0]?.readRoots).toBeUndefined()

    expect(h.createdRuns[1]).toMatchObject({
      projectPath: '/p',
      permissionMode: 'accept-edits',
    })
    expect(h.createdRuns[1]?.readRoots).toBeUndefined()

    expect(recorded.find((r) => r.routine.id === workspaceRoutine.id)?.level).toBe('full')
    expect(recorded.find((r) => r.routine.id === cappedRoutine.id)?.level).toBe('write')
    await h.manager.shutdown()
  })

  it('honors live.intent cancelled in turnEnded regardless of error or stopReason (#8311)', async () => {
    const botRoutine: Routine = { ...ROUTINE, botId: 'bot-1' }
    const makeBot = (ended: RoutineRun[]): RoutineBotBridge => ({
      prepareRun: async (_botId, routine) => ({
        ok: true,
        scope: routine.scope,
        prompt: routine.prompt,
        agentId: routine.agentId,
        worktree: false,
        bot: {
          botId: 'bot-1',
          role: 'work',
          requestId: 'req-1',
          homeHostId: null,
          botName: 'Ops',
          botHandle: 'ops',
          sourceKind: 'routine',
        },
      }),
      recordRun: async () => {},
      notifyRunEnded: async (_botId, _routine, run) => {
        ended.push(run)
      },
    })

    const cases: { name: string; result: RunTurnResult }[] = [
      {
        name: 'error outcome (abort/kill error with null stopReason)',
        result: {
          stopReason: null,
          error: { message: 'Process terminated by SIGTERM' },
          output: 'Partial output',
          usage: { total: 150, input: 120, output: 30, thought: null, cacheRead: 0, cacheWrite: 0 },
          changedFiles: ['src/index.ts'],
        },
      },
      {
        name: 'failed outcome (non-cancelled stopReason)',
        result: {
          stopReason: 'max_tokens',
          error: null,
          output: 'Truncated',
          usage: null,
          changedFiles: [],
        },
      },
      {
        name: 'failed outcome (null stopReason without error)',
        result: {
          stopReason: null,
          error: null,
          output: null,
          usage: null,
          changedFiles: [],
        },
      },
      {
        name: 'cancelled outcome (stopReason cancelled)',
        result: {
          stopReason: 'cancelled',
          error: null,
          output: 'Stopped cleanly',
          usage: null,
          changedFiles: [],
        },
      },
      {
        name: 'cancelled outcome with error',
        result: {
          stopReason: 'cancelled',
          error: { message: 'Request aborted' },
          output: null,
          usage: null,
          changedFiles: [],
        },
      },
      {
        name: 'ended outcome (stopReason end_turn)',
        result: {
          stopReason: 'end_turn',
          error: null,
          output: 'Finished right as cancel fired',
          usage: null,
          changedFiles: [],
        },
      },
    ]

    for (const testCase of cases) {
      const botEnded: RoutineRun[] = []
      const h = setup({
        initialRoutines: [botRoutine],
        bots: makeBot(botEnded),
        onCancel: (sessionId, manager) => {
          manager.hooks.turnEnded(sessionId, testCase.result)
        },
      })
      const sessionId = await h.running()
      const runId = h.shown.get(ID)!.activeRun!.id

      await h.manager.cancelRun(runId)
      await settle()

      const stored = h.store.runs.get(runId)
      expect(stored?.status, testCase.name).toBe('cancelled')
      expect(stored?.error, testCase.name).toBeNull()
      expect(stored?.stopReason, testCase.name).toBe(testCase.result.stopReason)
      expect(stored?.output, testCase.name).toBe(testCase.result.output)
      expect(stored?.usage, testCase.name).toEqual(testCase.result.usage)
      expect(stored?.changedFiles, testCase.name).toEqual(testCase.result.changedFiles)
      expect(h.shown.get(ID)?.activeRun, testCase.name).toBeNull()
      expect(h.shown.get(ID)?.lastRun?.status, testCase.name).toBe('cancelled')
      expect(h.shown.get(ID)?.unseen.failed, testCase.name).toBe(0)
      expect(h.attention, testCase.name).toEqual([])
      expect(botEnded, testCase.name).toHaveLength(1)
      expect(botEnded[0]?.status, testCase.name).toBe('cancelled')
      expect(botEnded[0]?.error, testCase.name).toBeNull()
      expect(h.cancelledSessions, testCase.name).toEqual([sessionId])
      await h.manager.shutdown()
    }

    // Cancelling while waiting for permission approval also settles as cancelled when turnEnded reports an error.
    const waitBotEnded: RoutineRun[] = []
    const hWaiting = setup({
      initialRoutines: [botRoutine],
      bots: makeBot(waitBotEnded),
      onCancel: (sessionId, manager) => {
        manager.hooks.waiting(sessionId, false)
        manager.hooks.turnEnded(sessionId, {
          stopReason: null,
          error: { message: 'Permission cancelled' },
          output: null,
          usage: null,
          changedFiles: [],
        })
      },
    })
    const waitSession = await hWaiting.running()
    hWaiting.manager.hooks.waiting(waitSession, true, 'Write file')
    await settle()
    expect(hWaiting.shown.get(ID)?.activeRun?.status).toBe('waiting')
    const waitRunId = hWaiting.shown.get(ID)!.activeRun!.id
    hWaiting.attention.length = 0

    await hWaiting.manager.cancelRun(waitRunId)
    await settle()
    expect(hWaiting.store.runs.get(waitRunId)?.status).toBe('cancelled')
    expect(hWaiting.store.runs.get(waitRunId)?.error).toBeNull()
    expect(hWaiting.shown.get(ID)?.unseen.failed).toBe(0)
    expect(hWaiting.attention).toEqual([])
    expect(waitBotEnded).toHaveLength(1)
    expect(waitBotEnded[0]?.status).toBe('cancelled')
    await hWaiting.manager.shutdown()
  })

  it('preserves genuine failures, normal outcomes, and timed_out precedence in turnEnded (#8311)', async () => {
    const botRoutine: Routine = { ...ROUTINE, botId: 'bot-1', timeLimitMinutes: 15 }
    const makeBot = (ended: RoutineRun[]): RoutineBotBridge => ({
      prepareRun: async (_botId, routine) => ({
        ok: true,
        scope: routine.scope,
        prompt: routine.prompt,
        agentId: routine.agentId,
        worktree: false,
        bot: {
          botId: 'bot-1',
          role: 'work',
          requestId: 'req-1',
          homeHostId: null,
          botName: 'Ops',
          botHandle: 'ops',
          sourceKind: 'routine',
        },
      }),
      recordRun: async () => {},
      notifyRunEnded: async (_botId, _routine, run) => {
        ended.push(run)
      },
    })

    // 1) Genuine error without cancelRun records failed, preserves error, emits attention, and increments unseen.failed.
    const errEnded: RoutineRun[] = []
    const hErr = setup({ initialRoutines: [botRoutine], bots: makeBot(errEnded) })
    const errSession = await hErr.running()
    const errRunId = hErr.shown.get(ID)!.activeRun!.id
    hErr.manager.hooks.turnEnded(errSession, {
      stopReason: null,
      error: { message: 'Upstream 500' },
      output: null,
      usage: null,
      changedFiles: [],
    })
    await settle()
    expect(hErr.store.runs.get(errRunId)?.status).toBe('failed')
    expect(hErr.store.runs.get(errRunId)?.error).toEqual({ message: 'Upstream 500' })
    expect(hErr.shown.get(ID)?.unseen.failed).toBe(1)
    expect(hErr.attention).toEqual([`routine-ended ${errSession}`])
    expect(errEnded).toHaveLength(1)
    expect(errEnded[0]?.status).toBe('failed')
    await hErr.manager.shutdown()

    // 2) Non-end_turn / non-cancelled stopReason without cancelRun records failed.
    const maxTokensEnded: RoutineRun[] = []
    const hMaxTokens = setup({ initialRoutines: [botRoutine], bots: makeBot(maxTokensEnded) })
    const maxTokensSession = await hMaxTokens.running()
    const maxTokensRunId = hMaxTokens.shown.get(ID)!.activeRun!.id
    hMaxTokens.manager.hooks.turnEnded(maxTokensSession, {
      stopReason: 'max_tokens',
      error: null,
      output: 'Partial answer',
      usage: null,
      changedFiles: [],
    })
    await settle()
    expect(hMaxTokens.store.runs.get(maxTokensRunId)?.status).toBe('failed')
    expect(hMaxTokens.shown.get(ID)?.unseen.failed).toBe(1)
    expect(hMaxTokens.attention).toEqual([`routine-ended ${maxTokensSession}`])
    expect(maxTokensEnded[0]?.status).toBe('failed')
    await hMaxTokens.manager.shutdown()

    // 3) Normal end_turn without cancelRun records succeeded.
    const okEnded: RoutineRun[] = []
    const hOk = setup({ initialRoutines: [botRoutine], bots: makeBot(okEnded) })
    const okSession = await hOk.running()
    const okRunId = hOk.shown.get(ID)!.activeRun!.id
    hOk.manager.hooks.turnEnded(okSession, ENDED)
    await settle()
    expect(hOk.store.runs.get(okRunId)?.status).toBe('succeeded')
    expect(hOk.shown.get(ID)?.unseen.failed).toBe(0)
    expect(hOk.attention).toEqual([`routine-ended ${okSession}`])
    expect(okEnded[0]?.status).toBe('succeeded')
    await hOk.manager.shutdown()

    // 4) Direct session cancellation (stopReason: cancelled without cancelRun) still records cancelled.
    const directCancelEnded: RoutineRun[] = []
    const hDirect = setup({ initialRoutines: [botRoutine], bots: makeBot(directCancelEnded) })
    const directSession = await hDirect.running()
    const directRunId = hDirect.shown.get(ID)!.activeRun!.id
    hDirect.manager.hooks.turnEnded(directSession, {
      stopReason: 'cancelled',
      error: null,
      output: null,
      usage: null,
      changedFiles: [],
    })
    await settle()
    expect(hDirect.store.runs.get(directRunId)?.status).toBe('cancelled')
    expect(hDirect.shown.get(ID)?.unseen.failed).toBe(0)
    expect(hDirect.attention).toEqual([])
    expect(directCancelEnded[0]?.status).toBe('cancelled')
    await hDirect.manager.shutdown()

    // 5) Timeout precedence: timed_out holds even if turnEnded reports an error or cancelRun races after reachLimit.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const timeoutEnded: RoutineRun[] = []
      const cancelGate = deferred()
      const hTimeout = setup({
        initialRoutines: [botRoutine],
        bots: makeBot(timeoutEnded),
        timings: { minuteMs: 2 },
        onCancel: () => cancelGate.promise,
      })
      const timeoutSession = await hTimeout.running()
      const timeoutRunId = hTimeout.shown.get(ID)!.activeRun!.id

      await vi.advanceTimersByTimeAsync(15 * 2)
      await vi.waitFor(() => expect(hTimeout.cancelledSessions).toEqual([timeoutSession]), {
        timeout: 10_000,
      })

      // A concurrent user cancelRun while timeout cancellation is in flight must not overwrite timed_out.
      const racingCancel = hTimeout.manager.cancelRun(timeoutRunId)
      hTimeout.manager.hooks.turnEnded(timeoutSession, {
        stopReason: null,
        error: { message: 'Aborted on timeout' },
        output: 'Partial output',
        usage: null,
        changedFiles: [],
      })
      cancelGate.resolve()
      await racingCancel
      await settle()

      expect(hTimeout.store.runs.get(timeoutRunId)?.status).toBe('timed_out')
      expect(hTimeout.store.runs.get(timeoutRunId)?.error).toEqual({
        message: 'Aborted on timeout',
      })
      expect(hTimeout.shown.get(ID)?.unseen.failed).toBe(1)
      expect(hTimeout.attention).toEqual([`routine-ended ${timeoutSession}`])
      expect(timeoutEnded).toHaveLength(1)
      expect(timeoutEnded[0]?.status).toBe('timed_out')
      await hTimeout.manager.shutdown()
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })
})

describe('sessions of old runs (#9640)', () => {
  const SYNCED: HostSyncRoutineItem = {
    kind: 'routine',
    id: ID,
    name: ROUTINE.name,
    prompt: ROUTINE.prompt,
    agentId: 'claude-code',
    projectName: null,
    options: [],
    trigger: ROUTINE.trigger,
    scope: ROUTINE.scope,
    timeLimitMinutes: ROUTINE.timeLimitMinutes,
    keptRunSessions: 100,
    enabled: false,
  }

  /** A routine with `count` ended runs, whose sessions are old-1 (the oldest) and on. */
  async function withRuns(count: number, routine: Partial<Routine> = {}) {
    const h = setup({ initialRoutines: [{ ...ROUTINE, ...routine }] })
    h.manager.hooks.turnEnded(await h.running(), ENDED)
    await settle()
    const [ended] = [...h.store.runs.values()]
    h.store.runs.clear()
    h.live.clear()
    for (let i = 1; i <= count; i++) {
      const id = `old-${i}`
      h.live.add(id)
      h.store.runs.set(id, { ...ended!, id, sessionId: id })
    }
    /** Starts one more run, which trims the older ones. */
    const start = async (): Promise<void> => {
      await h.manager.runNow(ID)
      await settle()
    }
    return { ...h, start }
  }

  const saved = (h: ReturnType<typeof setup>) => h.saved.at(-1)?.routines[0]

  it('deletes the oldest beyond the number, and counts none that has to stay', async () => {
    const plain = await withRuns(12, { keptRunSessions: 10 })
    await plain.start()
    expect(plain.deletedSessions).toEqual(['old-1', 'old-2', 'old-3'])

    const h = await withRuns(14, { keptRunSessions: 10 })
    h.holds.set('old-1', 'pinned')
    h.settledHolds.set('old-3', 'worktree')
    h.settledHolds.set('old-14', 'continued')
    await h.start()
    expect(h.deletedSessions).toEqual(['old-2', 'old-4'])
  })

  it('keeps one whose state cannot be read', async () => {
    const h = await withRuns(11, { keptRunSessions: 10 })
    vi.spyOn(h.sessions, 'settledRunHold').mockImplementation(async (id) => {
      if (id === 'old-1') throw new Error('unreadable')
      return null
    })
    await h.start()
    expect(h.deletedSessions).toEqual(['old-2'])
  })

  it('keeps a run tied to its session when that one did not read, and does not count it', async () => {
    const h = await withRuns(13, { keptRunSessions: 10 })
    for (const id of ['old-1', 'old-2']) h.live.delete(id)
    h.unreadable.add('old-1')
    expect(await h.manager.countRemoved({ routineId: ID, keptRunSessions: 10 })).toEqual({
      count: 2,
    })
    await h.start()
    expect(h.store.runs.get('old-1')?.sessionId).toBe('old-1')
    expect(h.store.runs.get('old-2')?.sessionId).toBeNull()
    expect(h.deletedSessions).toEqual(['old-3', 'old-4'])
  })

  it('keeps one pinned, and stops for a larger number, while older ones are deleted', async () => {
    const h = await withRuns(13, { keptRunSessions: 10 })
    const gate = deferred()
    const remove = h.sessions.delete
    vi.spyOn(h.sessions, 'delete').mockImplementation(async (id) => {
      await remove(id)
      await gate.promise
    })
    await h.start()
    expect(h.deletedSessions).toEqual(['old-1'])
    h.holds.set('old-2', 'pinned')
    gate.resolve()
    await settle()
    expect(h.deletedSessions).toEqual(['old-1', 'old-3', 'old-4'])

    const raised = await withRuns(13, { keptRunSessions: 10 })
    const wait = deferred()
    const removeRaised = raised.sessions.delete
    vi.spyOn(raised.sessions, 'delete').mockImplementation(async (id) => {
      await removeRaised(id)
      await wait.promise
    })
    await raised.start()
    await raised.manager.update(ID, { keptRunSessions: 200, keepAllRunSessions: true })
    wait.resolve()
    await settle()
    expect(raised.deletedSessions).toEqual(['old-1'])
  })

  it('deletes nothing while all are kept', async () => {
    const h = await withRuns(230, { keptRunSessions: 200, keepAllRunSessions: true })
    await h.start()
    expect(h.deletedSessions).toEqual([])
    expect(await h.manager.countRemoved({ routineId: ID, keptRunSessions: 200 })).toEqual({
      count: 31,
    })
    // A number chosen here applies at once, and takes the mark away.
    await h.manager.update(ID, { keptRunSessions: 200 })
    await settle()
    expect(h.deletedSessions).toHaveLength(31)
    expect(saved(h)).not.toHaveProperty('keepAllRunSessions')
  })

  it('asks here before a smaller number from another computer applies', async () => {
    const h = await withRuns(30)
    await h.manager.syncUpsertTemplate({ ...SYNCED, keptRunSessions: 10 })
    await h.start()
    expect(h.deletedSessions).toEqual([])
    expect(saved(h)).toMatchObject({ keptRunSessions: 100, waitingKeptRunSessions: 10 })
    expect(h.shown.get(ID)).toMatchObject({ keptRunSessions: 100, waitingKeptRunSessions: 10 })

    await h.manager.update(ID, { keptRunSessions: 10 })
    await settle()
    expect(h.deletedSessions).toHaveLength(21)
    expect(saved(h)?.keptRunSessions).toBe(10)
    expect(saved(h)).not.toHaveProperty('waitingKeptRunSessions')
  })

  it('takes a larger number and all from another computer at once', async () => {
    const h = await withRuns(3, { keptRunSessions: 10, waitingKeptRunSessions: 25 })
    await h.manager.syncUpsertTemplate({ ...SYNCED, keptRunSessions: 25 })
    expect(saved(h)?.keptRunSessions).toBe(25)
    expect(saved(h)).not.toHaveProperty('waitingKeptRunSessions')
    const all = { ...SYNCED, keptRunSessions: 200 as const, keepAllRunSessions: true }
    await h.manager.syncUpsertTemplate(all)
    expect(saved(h)).toMatchObject({ keptRunSessions: 200, keepAllRunSessions: true })
    // An older version sends the largest number back without the mark; a newer one says no.
    await h.manager.syncUpsertTemplate({ ...SYNCED, keptRunSessions: 200 })
    expect(saved(h)?.keepAllRunSessions).toBe(true)
    await h.manager.syncUpsertTemplate({ ...all, keepAllRunSessions: false })
    expect(saved(h)).toMatchObject({ keepAllRunSessions: true, waitingKeptRunSessions: 200 })
  })

  it('asks as well about the number of a routine that is new on this computer', async () => {
    const h = setup({ initialRoutines: [] })
    await h.manager.load()
    await h.manager.syncUpsertTemplate({ ...SYNCED, keptRunSessions: 25 })
    expect(saved(h)).toMatchObject({ keptRunSessions: 100, waitingKeptRunSessions: 25 })
  })
})

describe('the runs the user has seen', () => {
  const ref = { routine: { routineId: ID } } as unknown as SessionSummary

  it('counts only the run whose session is viewed, and tells the clients', async () => {
    const h = setup({ summaryOf: () => ref })
    const first = await h.running()
    h.manager.hooks.turnEnded(first, ENDED)
    await settle()
    await h.manager.runNow(ID)
    await settle()
    const second = [...h.store.runs.values()].find((run) => run.sessionId !== first)!.sessionId!
    h.manager.hooks.turnStarted(second)
    // Viewed while it works: there is no result to see yet.
    await runViewed(h.manager, h.sessions, second)
    h.manager.hooks.turnEnded(second, { ...ENDED, stopReason: null, error: { message: 'boom' } })
    await settle()
    expect(h.shown.get(ID)?.unseen).toEqual({ failed: 1, ended: 2 })

    await runViewed(h.manager, h.sessions, first)
    await settle()
    expect(h.shown.get(ID)?.unseen).toEqual({ failed: 1, ended: 1 })
    expect(h.runEvents.at(-1)).toMatchObject({ sessionId: first, seen: true })

    await runViewed(h.manager, h.sessions, second)
    await settle()
    expect(h.shown.get(ID)?.unseen).toEqual({ failed: 0, ended: 0 })
    await h.manager.shutdown()
  })

  it('takes a run that ends while its session is in front as seen', async () => {
    const h = setup({ inFront: () => true })
    h.manager.hooks.turnEnded(await h.running(), ENDED)
    await settle()
    expect(h.shown.get(ID)?.lastRun).toMatchObject({ status: 'succeeded', seen: true })
    expect(h.shown.get(ID)?.unseen).toEqual({ failed: 0, ended: 0 })
    await h.manager.shutdown()
  })

  it('clears unseen failed and ended counts when a routine is turned off manually', async () => {
    const h = setup()
    h.manager.hooks.turnEnded(await h.running(), {
      ...ENDED,
      stopReason: null,
      error: { message: 'boom' },
    })
    await settle()
    expect(h.shown.get(ID)?.unseen).toEqual({ failed: 1, ended: 1 })

    const updated = await h.manager.update(ID, { enabled: false })
    expect(updated.state).toBe('off')
    expect(updated.unseen).toEqual({ failed: 0, ended: 0 })
    expect(h.shown.get(ID)?.unseen).toEqual({ failed: 0, ended: 0 })
    await h.manager.shutdown()
  })
})

describe('the notice of an ended run', () => {
  it('says a line in the notice and all of the result beside it, with secrets masked', async () => {
    const said = async (result: Partial<RunTurnResult>) => {
      const h = setup()
      h.manager.hooks.turnEnded(await h.running(), { ...ENDED, ...result })
      await settle()
      await h.manager.shutdown()
      expect(h.said).toHaveLength(1)
      return h.said[0]!
    }
    const key = `sk-${'a1'.repeat(16)}`
    const list = `## Today\n\n- Task 1\n- Task 2 with ${key}`
    const found = await said({ output: list })
    expect(found.body).toBe('Today')
    expect(found.full).toBe(list.replace(key, '<redacted>'))

    const error = { message: `Upstream 500\nretried 3 times with ${key}`, detail: 'at fetch' }
    const failed = await said({ stopReason: null, error, output: null })
    expect(failed.body).toBe('Upstream 500')
    expect(failed.full).toBe('Upstream 500\nretried 3 times with <redacted>\n\nat fetch')

    // The key lies across the cut, which leaves no half of it.
    const long = await said({ output: `Long\n${'x'.repeat(65_520)} ${key} end` })
    expect(long.full).not.toContain('sk-')
    expect(long.full).toMatch(/\n\n[^\n]*cut off[^\n]*$/)
  })
})

describe('deleting routines with many historical runs (#11588)', () => {
  function seedHistoricalRuns(h: ReturnType<typeof setup>, count: number): string[] {
    const sessionIds: string[] = []
    for (let i = 1; i <= count; i++) {
      const sessionId = `hist-s-${i}`
      sessionIds.push(sessionId)
      h.live.add(sessionId)
      h.store.runs.set(`hist-run-${i}`, {
        id: `hist-run-${i}`,
        routineId: ID,
        trigger: 'schedule',
        scheduledFor: NOW - i * 60_000,
        count: 1,
        status: 'succeeded',
        reason: null,
        sessionId,
        startedAt: NOW - i * 60_000,
        endedAt: NOW - i * 60_000 + 1_000,
        workingMs: 1_000,
        stopReason: 'end_turn',
        error: null,
        output: 'ok',
        usage: null,
        changedFiles: [],
        seen: true,
      })
    }
    return sessionIds
  }

  it('uses an unbounded host request timeout tier for routines.delete', () => {
    expect(HOST_REQUEST_LIMITS['routines.delete']).toBeNull()
  })

  it('deactivates immediately, deletes historical sessions with bounded concurrency, and reuses in-flight deletion', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const gates = new Map<string, ReturnType<typeof deferred>>()
    const h = setup({
      onDeleteSession: async (sessionId) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        const gate = deferred()
        gates.set(sessionId, gate)
        await gate.promise
        inFlight--
        h.live.delete(sessionId)
        h.manager.hooks.sessionGone(sessionId)
      },
    })
    await h.manager.load()
    h.manager.start()
    const sessionIds = seedHistoricalRuns(h, 10)

    const d1 = h.manager.delete(ID)
    const d2 = h.manager.delete(ID)
    await vi.waitFor(() => expect(gates.size).toBeGreaterThan(0), { timeout: 10_000 })
    await settle()

    // Routine must already be persisted as disabled so no scheduled run can fire while deleting.
    expect(h.saved.at(-1)?.routines.find((r) => r.id === ID)?.enabled).toBe(false)
    h.advance(nextRuns(ROUTINE.trigger.schedule, NOW, { count: 1 })[0]!.at)
    await settle()
    expect(h.createdRuns).toEqual([])

    // Historical session deletion runs concurrently (> 1) but strictly bounded (< all 10 at once).
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThan(sessionIds.length)
    expect(inFlight).toBe(maxInFlight)

    // Release batches as workers advance until all 10 sessions finish.
    while (h.deletedSessions.length < sessionIds.length || inFlight > 0) {
      for (const [id, gate] of [...gates]) {
        gates.delete(id)
        gate.resolve()
      }
      await settle()
    }

    await Promise.all([d1, d2])
    expect(new Set(h.deletedSessions)).toEqual(new Set(sessionIds))
    expect(h.deletedSessions).toHaveLength(sessionIds.length)
    expect(h.live.size).toBe(0)
    expect(h.events.at(-1)).toBe(`removed ${ID}`)
    expect((await h.manager.list()).routines).toEqual([])
  })

  it('keeps the routine visible and disabled when deletion fails mid-way so retrying cleans up cleanly', async () => {
    const h = setup()
    await h.manager.load()
    h.manager.start()
    seedHistoricalRuns(h, 3)

    const origRoutine = h.store.routine.bind(h.store)
    let failRemove = true
    h.store.routine = async (name, params) => {
      if (name === 'remove' && failRemove) {
        failRemove = false
        throw new Error('database busy')
      }
      return origRoutine(name, params)
    }

    await expect(h.manager.delete(ID)).rejects.toThrow('database busy')
    await settle()

    // Routine was not removed from the list (still retryable) and stays disabled so it will not trigger again.
    const listed = await h.manager.list()
    expect(listed.routines).toHaveLength(1)
    expect(listed.routines[0]).toMatchObject({ id: ID, enabled: false })
    expect(h.events.includes(`removed ${ID}`)).toBe(false)
    h.advance(nextRuns(ROUTINE.trigger.schedule, NOW, { count: 1 })[0]!.at)
    await settle()
    expect(h.createdRuns).toEqual([])

    // Retrying delete completes cleanly.
    await h.manager.delete(ID)
    expect((await h.manager.list()).routines).toEqual([])
    expect(h.events.at(-1)).toBe(`removed ${ID}`)
  })
})

describe('starting run time limits', () => {
  it('times out runs stuck in starting, frees slots for queued runs, and cleans up a late createRun session', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const r1: Routine = { ...ROUTINE, id: 'r-119580000001', timeLimitMinutes: 15 }
      const r2: Routine = { ...ROUTINE, id: 'r-119580000002', timeLimitMinutes: 15 }
      const r3: Routine = { ...ROUTINE, id: 'r-119580000003', timeLimitMinutes: 15 }
      const createGates = new Map<string, ReturnType<typeof deferred>>()
      const signals = new Map<string, AbortSignal | undefined>()
      const createdIds: string[] = []
      const live = new Set<string>()
      const cancelled: string[] = []
      const deleted: string[] = []
      const store = new FakeRuns()
      const file = {
        status: 'ok',
        backupPath: null,
        readOnly: false,
        load: async () => ({ version: 1, routines: [r1, r2, r3].map((r) => ({ ...r })) }),
        save: () => {},
        flush: async () => {},
        flushWritten: async () => true,
      } as unknown as JsonFile<RoutinesFile>

      const manager = new RoutinesManager({
        userDataPath: '/data',
        file,
        threads: store as unknown as ThreadStore,
        sessions: {
          createRun: async (params) => {
            signals.set(params.routine.routineId, params.signal)
            const gate = createGates.get(params.routine.routineId)
            if (gate) await gate.promise
            const id = `s-${createdIds.length + 1}`
            createdIds.push(id)
            live.add(id)
            manager.hooks.sessionCreated(id, params.routine)
            return { id, branch: null } as SessionSummary
          },
          cancel: async (sessionId) => {
            cancelled.push(sessionId)
          },
          delete: async (sessionId) => {
            deleted.push(sessionId)
            live.delete(sessionId)
            manager.hooks.sessionGone(sessionId)
          },
          has: (sessionId) => live.has(sessionId),
          runHold: () => null,
          settledRunHold: async () => null,
          summary: () => null,
        },
        agents: {
          limits: () => [],
          modelOption: () => undefined,
          readLimits: async () => {},
          name: () => 'Claude Code',
        },
        log: () => {},
        events: {
          changed: () => {},
          removed: () => {},
          run: () => {},
          working: () => {},
          attention: () => {},
          paused: () => {},
        },
        resolveProject: async (folder) => folder,
        timings: { minuteMs: 2 },
        now: () => NOW,
      })

      createGates.set(r1.id, deferred())
      createGates.set(r2.id, deferred())
      await manager.load()

      const run1 = await manager.runNow(r1.id)
      const run2 = await manager.runNow(r2.id)
      const run3 = await manager.runNow(r3.id)
      await settle()

      expect(run1.status).toBe('starting')
      expect(run2.status).toBe('starting')
      expect(run3.status).toBe('queued')
      expect(createdIds).toEqual([])

      await vi.advanceTimersByTimeAsync(15 * 2)
      await settle()

      expect(signals.get(r1.id)?.aborted).toBe(true)
      expect(signals.get(r2.id)?.aborted).toBe(true)
      expect(store.runs.get(run1.id)?.status).toBe('timed_out')
      expect(store.runs.get(run2.id)?.status).toBe('timed_out')
      // Queued third run starts once the hung slots are freed.
      expect(store.runs.get(run3.id)?.status).toBe('running')
      expect(createdIds).toEqual(['s-1'])

      // Late createRun resolving after timeout must clean up its orphan session and never revert run1.
      createGates.get(r1.id)!.resolve()
      await settle()
      expect(cancelled).toContain('s-2')
      expect(deleted).toContain('s-2')
      expect(live.has('s-2')).toBe(false)
      expect(store.runs.get(run1.id)?.status).toBe('timed_out')
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('uses a fallback starting ceiling when timeLimitMinutes is absent and releases the Bot start lock on timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      // 1) Routine without a finite positive timeLimitMinutes still times out while starting.
      const unlimited = {
        ...ROUTINE,
        id: 'r-119580000010',
        timeLimitMinutes: undefined as unknown as Routine['timeLimitMinutes'],
      }
      const hUnlimited = setup({
        initialRoutines: [unlimited],
        timings: { minuteMs: 2 },
      })
      await hUnlimited.manager.load()
      const gate = hUnlimited.holdCreate()
      const unlimitedRun = await hUnlimited.manager.runNow(unlimited.id)
      await settle()

      await vi.advanceTimersByTimeAsync(9 * 2)
      await settle()
      expect(hUnlimited.store.runs.get(unlimitedRun.id)?.status).toBe('starting')

      await vi.advanceTimersByTimeAsync(2 * 2)
      await settle()
      expect(hUnlimited.store.runs.get(unlimitedRun.id)?.status).toBe('timed_out')
      expect(hUnlimited.manager.activeRuns()).toEqual([])
      gate.release()
      await settle()

      // 2) Hung Bot prepareRun releases the per-Bot start lock on timeout so the next run proceeds.
      const botA: Routine = {
        ...ROUTINE,
        id: 'r-119580000011',
        botId: 'bot-1',
        timeLimitMinutes: 15,
      }
      const botB: Routine = {
        ...ROUTINE,
        id: 'r-119580000012',
        botId: 'bot-1',
        timeLimitMinutes: 30,
      }
      const hungPrepare = deferred()
      const preparedIds: string[] = []
      const hBot = setup({
        initialRoutines: [botA, botB],
        timings: { minuteMs: 2 },
        bots: {
          prepareRun: async (_botId, routine) => {
            preparedIds.push(routine.id)
            if (routine.id === botA.id) await hungPrepare.promise
            return {
              ok: true,
              scope: routine.scope,
              prompt: routine.prompt,
              worktree: false,
              bot: {
                botId: 'bot-1',
                role: 'work',
                requestId: `req-${routine.id}`,
                homeHostId: null,
              },
            }
          },
          recordRun: async () => {},
          notifyRunEnded: async () => {},
        },
      })
      await hBot.manager.load()
      const runA = await hBot.manager.runNow(botA.id)
      const runB = await hBot.manager.runNow(botB.id)
      await settle()

      expect(preparedIds).toEqual([botA.id])
      expect(hBot.store.runs.get(runA.id)?.status).toBe('starting')
      expect(hBot.store.runs.get(runB.id)?.status).toBe('starting')

      await vi.advanceTimersByTimeAsync(15 * 2)
      await settle()

      expect(hBot.store.runs.get(runA.id)?.status).toBe('timed_out')
      expect(preparedIds).toEqual([botA.id, botB.id])
      expect(hBot.store.runs.get(runB.id)?.status).toBe('running')
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('re-arms a starting run time limit on power resume and when timeLimitMinutes changes', async () => {
    const slow: Routine = { ...ROUTINE, id: 'r-119580000020', timeLimitMinutes: 60 }
    const hResume = setup({ initialRoutines: [slow], timings: { minuteMs: 1000 } })
    await hResume.manager.load()
    const g1 = hResume.holdCreate()
    const run1 = await hResume.manager.runNow(slow.id)
    await settle()

    hResume.setNow(NOW + 61_000)
    hResume.manager.power('resume')
    await settle()
    expect(hResume.store.runs.get(run1.id)?.status).toBe('timed_out')
    g1.release()
    await settle()

    const hUpdate = setup({ initialRoutines: [slow], timings: { minuteMs: 1000 } })
    await hUpdate.manager.load()
    const g2 = hUpdate.holdCreate()
    const run2 = await hUpdate.manager.runNow(slow.id)
    await settle()

    hUpdate.setNow(NOW + 20_000)
    await hUpdate.manager.update(slow.id, { timeLimitMinutes: 15 })
    await settle()
    expect(hUpdate.store.runs.get(run2.id)?.status).toBe('timed_out')
    g2.release()
    await settle()
  })

  it('keeps Bot start serialization intact when a queued waiter releases early and empties the lock map afterward', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      // 1) Direct lock test: A holds lock, B queues and releases early, C must wait for A; map empties.
      const locks = new Map<string, Promise<void>>()
      const gateA = deferred()
      const entered: string[] = []
      let releaseB: (() => void) | undefined

      const pA = runWithBotStartLock(
        locks,
        'bot-1',
        () => {},
        async () => {
          entered.push('A')
          await gateA.promise
        },
      )
      const pB = runWithBotStartLock(
        locks,
        'bot-1',
        (release) => {
          releaseB = release
        },
        async () => {
          entered.push('B')
        },
      )
      await settle()
      expect(entered).toEqual(['A'])

      releaseB?.()
      await settle()

      const pC = runWithBotStartLock(
        locks,
        'bot-1',
        () => {},
        async () => {
          entered.push('C')
        },
      )
      await settle()
      expect(entered).toEqual(['A'])

      gateA.resolve()
      await Promise.all([pA, pB, pC])
      await settle()
      expect(entered).toEqual(['A', 'C'])
      expect(locks.size).toBe(0)

      // 2) End-to-end through RoutinesManager: A hangs in prepareRun, B queues behind A then
      // times out/frees its slot, C starts and must wait until A finishes before entering prepareRun.
      const botA: Routine = {
        ...ROUTINE,
        id: 'r-119580000031',
        botId: 'bot-1',
        timeLimitMinutes: 30,
      }
      const botB: Routine = {
        ...ROUTINE,
        id: 'r-119580000032',
        botId: 'bot-1',
        timeLimitMinutes: 15,
      }
      const botC: Routine = {
        ...ROUTINE,
        id: 'r-119580000033',
        botId: 'bot-1',
        timeLimitMinutes: 30,
      }
      const prepareA = deferred()
      const prepared: string[] = []
      const h = setup({
        initialRoutines: [botA, botB, botC],
        timings: { minuteMs: 2 },
        bots: {
          prepareRun: async (_botId, routine) => {
            prepared.push(routine.id)
            if (routine.id === botA.id) await prepareA.promise
            return {
              ok: true,
              scope: routine.scope,
              prompt: routine.prompt,
              worktree: false,
              bot: {
                botId: 'bot-1',
                role: 'work',
                requestId: `req-${routine.id}`,
                homeHostId: null,
              },
            }
          },
          recordRun: async () => {},
          notifyRunEnded: async () => {},
        },
      })
      await h.manager.load()
      const runA = await h.manager.runNow(botA.id)
      const runB = await h.manager.runNow(botB.id)
      await settle()
      expect(prepared).toEqual([botA.id])

      // B times out while queued behind A on the Bot lock, freeing its concurrency slot.
      await vi.advanceTimersByTimeAsync(15 * 2)
      await settle()
      expect(h.store.runs.get(runB.id)?.status).toBe('timed_out')

      // C starts while A is still in prepareRun: C must wait for A before entering prepareRun.
      const runC = await h.manager.runNow(botC.id)
      await settle()
      expect(prepared).toEqual([botA.id])
      expect(h.store.runs.get(runC.id)?.status).toBe('starting')

      // Once A finishes (or times out), C proceeds into prepareRun and runs.
      prepareA.resolve()
      await settle()
      expect(prepared).toEqual([botA.id, botC.id])
      expect(h.store.runs.get(runA.id)?.status).toBe('running')
      expect(h.store.runs.get(runC.id)?.status).toBe('running')
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })
})

describe('RoutinesManager: a routine bound to a session', () => {
  const CHAT = 's-chat'
  const BOUND: Routine = { ...ROUTINE, targetSessionId: CHAT }
  const info = (refusal: RoutineTargetLoss | null = null): RoutineTargetInfo => ({
    title: 'My chat',
    agentId: 'codex',
    model: null,
    projectPath: '/p',
    refusal,
  })

  function bound(answers: RoutineDelivered[], overrides?: Parameters<typeof setup>[0]) {
    const sent: { sessionId: string; from: FromSession; steer: boolean }[] = []
    let refusal: RoutineTargetLoss | null = null
    let present = true
    const h = setup({
      initialRoutines: [BOUND],
      sendToTarget: async (sessionId, _text, from, steer) => {
        sent.push({ sessionId, from, steer })
        return answers.shift() ?? 'sent'
      },
      target: () => (present ? info(refusal) : null),
      ...overrides,
    })
    return {
      ...h,
      sent,
      refuse: (reason: RoutineTargetLoss) => (refusal = reason),
      remove: () => (present = false),
    }
  }

  it('sends the prompt into the session at no more than the routine level', async () => {
    const h = bound(['sent'])
    await h.manager.load()
    const run = await h.manager.runNow(ID)
    await settle()
    expect(h.createdRuns).toHaveLength(0)
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]!.sessionId).toBe(CHAT)
    expect(h.sent[0]!.from.routine).toMatchObject({ id: ID, runId: run.id, level: 'read' })
    expect(h.sent[0]!.from.report).toBe(false)
    h.manager.hooks.boundTurnStarted?.(run.id, false)
    h.manager.hooks.boundTurnEnded?.(run.id, ENDED)
    await settle()
    const ended = h.store.runs.get(run.id)!
    expect(ended.status).toBe('succeeded')
    expect(ended.sessionId).toBeNull()
    expect(ended.targetSessionId).toBe(CHAT)
    expect(ended.output).toBe('Done')
  })

  it("holds the prompt to the routine's own hold, and carries its web setting", async () => {
    const held: Routine = {
      ...BOUND,
      scope: { level: 'commands', web: true },
      hold: { outside: false, level: 'write' },
      startedOutside: true,
    }
    const h = bound(['sent'], { initialRoutines: [held] })
    await h.manager.load()
    await h.manager.runNow(ID)
    await settle()
    expect(h.sent[0]!.from.routine).toMatchObject({ level: 'write', web: true })
  })

  it('fails only the run when the session cannot hold its level', async () => {
    const h = bound([], {
      sendToTarget: async () => {
        throw new HostError('invalid_params', 'No mode narrow enough')
      },
    })
    await h.manager.load()
    const run = await h.manager.runNow(ID)
    await settle()
    expect(h.store.runs.get(run.id)).toMatchObject({ status: 'failed' })
    expect(h.shown.get(ID)?.enabled).toBe(true)
    expect(h.shown.get(ID)?.targetLost).toBeUndefined()
    expect(h.paused).toHaveLength(0)
  })

  it("leaves the session's next turn alone once the run's turn ended unread", async () => {
    const h = bound(['sent'])
    await h.manager.load()
    const run = await h.manager.runNow(ID)
    await settle()
    h.manager.hooks.boundTurnStarted?.(run.id, false)
    h.manager.hooks.boundTurnLeft?.(run.id, true)
    await settle()
    expect(h.store.runs.get(run.id)?.status).toBe('queued')
    await h.manager.cancelRun(run.id)
    expect(h.cancelledSessions).toEqual([])
    expect(h.store.runs.get(run.id)?.status).toBe('cancelled')
  })

  it('waits while the session is busy and sends once its turn ends', async () => {
    const h = bound(['busy', 'sent'])
    await h.manager.load()
    const run = await h.manager.runNow(ID)
    await settle()
    expect(h.store.runs.get(run.id)?.status).toBe('queued')
    h.manager.hooks.targetIdle?.(CHAT)
    await vi.waitFor(() => expect(h.sent).toHaveLength(2))
    h.manager.hooks.boundTurnStarted?.(run.id, false)
    await settle()
    expect(h.shown.get(ID)?.activeRun?.status).toBe('running')
  })

  it('records a joined run without the turn output that is not its own', async () => {
    const h = bound(['steered'], { initialRoutines: [{ ...BOUND, sendMode: 'steer' }] })
    await h.manager.load()
    const run = await h.manager.runNow(ID)
    await settle()
    expect(h.sent[0]!.steer).toBe(true)
    h.manager.hooks.boundTurnStarted?.(run.id, true)
    h.manager.hooks.boundTurnEnded?.(run.id, { ...ENDED, output: null })
    await settle()
    expect(h.store.runs.get(run.id)).toMatchObject({ status: 'succeeded', joined: true })
  })

  it('stops only a turn the run started itself', async () => {
    const joined = bound(['steered'], { initialRoutines: [{ ...BOUND, sendMode: 'steer' }] })
    await joined.manager.load()
    const run = await joined.manager.runNow(ID)
    await settle()
    joined.manager.hooks.boundTurnStarted?.(run.id, true)
    await joined.manager.cancelRun(run.id)
    expect(joined.cancelledSessions).toEqual([])
    expect(joined.store.runs.get(run.id)?.status).toBe('cancelled')

    const own = bound(['sent'])
    await own.manager.load()
    const ownRun = await own.manager.runNow(ID)
    await settle()
    own.manager.hooks.boundTurnStarted?.(ownRun.id, false)
    await own.manager.cancelRun(ownRun.id)
    expect(own.cancelledSessions).toEqual([CHAT])
  })

  it('turns off and tells the user when its session is deleted', async () => {
    const h = bound(['busy'])
    await h.manager.load()
    const run = await h.manager.runNow(ID)
    await settle()
    h.remove()
    h.manager.hooks.targetGone?.(CHAT, 'deleted')
    await settle()
    const view = h.shown.get(ID)!
    expect(view.enabled).toBe(false)
    expect(view.targetLost?.reason).toBe('deleted')
    expect(h.paused).toHaveLength(1)
    expect(h.store.runs.get(run.id)).toMatchObject({
      status: 'skipped',
      reason: 'session_unavailable',
    })
  })

  it('refuses a session that takes no runs, a Bot, and a turn someone else set off', async () => {
    const h = bound([])
    await h.manager.load()
    const draft: RoutineDraft = {
      name: 'Bound',
      prompt: ROUTINE.prompt,
      agentId: ROUTINE.agentId,
      projectPath: ROUTINE.projectPath,
      options: [],
      trigger: ROUTINE.trigger,
      scope: ROUTINE.scope,
      timeLimitMinutes: ROUTINE.timeLimitMinutes,
      keptRunSessions: ROUTINE.keptRunSessions,
      targetSessionId: CHAT,
    }
    await expect(h.manager.create(draft, { outside: true, level: 'read' })).rejects.toMatchObject({
      code: 'restricted',
    })
    await expect(h.manager.create({ ...draft, botId: 'b-1' })).rejects.toMatchObject({
      code: 'invalid_params',
    })
    h.refuse('archived')
    await expect(h.manager.create(draft)).rejects.toMatchObject({ code: 'invalid_params' })
    h.refuse(null as unknown as RoutineTargetLoss)
    const made = await h.manager.create(draft)
    expect(made).toMatchObject({ targetSessionId: CHAT, agentId: 'codex' })
  })

  it('never deletes the session it is bound to with its run sessions', async () => {
    const h = bound([], { initialRoutines: [BOUND, { ...ROUTINE, id: 'r-0123456789ac' }] })
    await h.manager.load()
    h.live.add(CHAT)
    h.store.runs.set('run-old', {
      ...(await h.manager.runNow('r-0123456789ac')),
      id: 'run-old',
      sessionId: CHAT,
      status: 'succeeded',
    })
    await settle()
    await h.manager.delete('r-0123456789ac')
    expect(h.deletedSessions).not.toContain(CHAT)
  })

  it('never deletes a run session that the bound session sits below', async () => {
    const PARENT = 's-parent'
    const h = bound([], {
      initialRoutines: [BOUND, { ...ROUTINE, id: 'r-0123456789ac' }],
      summaryOf: (id) =>
        ({ id, parentId: id === CHAT ? PARENT : null, status: 'ready' }) as SessionSummary,
    })
    await h.manager.load()
    h.live.add(CHAT)
    h.live.add(PARENT)
    h.store.runs.set('run-old', {
      ...(await h.manager.runNow('r-0123456789ac')),
      id: 'run-old',
      sessionId: PARENT,
      status: 'succeeded',
    })
    await settle()
    await h.manager.delete('r-0123456789ac')
    expect(h.deletedSessions).not.toContain(PARENT)
    expect(h.deletedSessions).not.toContain(CHAT)
  })

  it("keeps the Bot of a bound Bot's chat, and lets it go with the binding", async () => {
    const h = bound([], { target: () => ({ ...info(), botId: 'b-ops' }) })
    await h.manager.load()
    const made = await h.manager.create({
      name: 'Bound',
      prompt: ROUTINE.prompt,
      agentId: ROUTINE.agentId,
      projectPath: ROUTINE.projectPath,
      options: [],
      trigger: ROUTINE.trigger,
      scope: ROUTINE.scope,
      timeLimitMinutes: ROUTINE.timeLimitMinutes,
      keptRunSessions: ROUTINE.keptRunSessions,
      targetSessionId: CHAT,
    })
    expect(made.targetBotId).toBe('b-ops')
    expect(h.shown.get(made.id)?.targetBotId).toBe('b-ops')
    const unbound = await h.manager.update(made.id, { targetSessionId: null })
    expect(unbound.targetBotId).toBeUndefined()
  })
})
