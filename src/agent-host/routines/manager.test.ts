import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { PlanLimit, SessionSummary } from '@shared/agent-host'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import type { LimitView } from '@shared/plan-limits'
import type { Platform } from '@shared/platform'
import type { Routine, RoutineRun, RoutineView } from '@shared/routines'
import { nextRuns } from '@shared/schedule'
import { setLocale } from '../i18n'
import { routinesFile, type JsonFile, type RoutinesFile } from '../storage'
import type { ThreadStore } from '../threads/store'
import type { RoutineCallName, RoutineCalls, RoutineRunStats } from './calls'
import type { RoutineSessions, RunTurnResult } from './hooks'
import { RoutinesManager, type RoutineBotBridge } from './manager'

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
          unseenFailed: runs.filter((run) => !run.seen && run.status === 'failed').length,
          unseenEnded: runs.filter((run) => !run.seen && !ACTIVE.has(run.status)).length,
          last: runs.at(-1) ?? null,
          active: runs.find((run) => ACTIVE.has(run.status)) ?? null,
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
      case 'beyond':
        return []
      case 'markSeen':
        return null
    }
  }
}

function setup(overrides?: {
  file?: JsonFile<RoutinesFile>
  initialRoutines?: Routine[]
  bots?: RoutineBotBridge
  platform?: Platform
  timings?: { minuteMs: number }
  limits?: () => readonly PlanLimit[]
  limitView?: () => LimitView
  isOfficialDisabled?: (agentId: string) => boolean
  readLimits?: (agentId: string) => Promise<void>
  onCancel?: (sessionId: string, manager: RoutinesManager) => Promise<void> | void
  summaryOf?: (sessionId: string) => SessionSummary | null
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
    } as unknown as JsonFile<RoutinesFile>)
  // What a client shows, fed by the events alone.
  const shown = new Map<string, RoutineView>()
  const events: string[] = []
  const attention: string[] = []
  const paused: { agentId: string; title: string; body: string }[] = []
  const live = new Set<string>()
  let project: Promise<void> = Promise.resolve()
  let creating: Promise<void> = Promise.resolve()
  let now = NOW
  let timer: (() => void) | null = null
  const createdRuns: Parameters<RoutineSessions['createRun']>[0][] = []
  const cancelledSessions: string[] = []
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
      live.delete(sessionId)
      manager.hooks.sessionGone(sessionId)
    },
    has: (sessionId) => live.has(sessionId),
    summary: (sessionId) => overrides?.summaryOf?.(sessionId) ?? null,
  }
  const manager: RoutinesManager = new RoutinesManager({
    userDataPath: '/data',
    file,
    threads: store as unknown as ThreadStore,
    sessions,
    agents: {
      limits: () => overrides?.limits?.() ?? [],
      modelOption: () => undefined,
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
      run: () => {},
      working: () => {},
      attention: (kind, sessionId) => attention.push(`${kind} ${sessionId}`),
      paused: (agentId, title, body) => paused.push({ agentId, title, body }),
    },
    resolveProject: async (folder) => {
      await project
      return folder
    },
    clock: {
      now: () => now,
      setTimeout: (callback) => {
        timer = callback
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
    store,
    saved,
    shown,
    events,
    paused,
    attention,
    live,
    createdRuns,
    cancelledSessions,
    holdProject,
    holdCreate,
    advance,
    setNow,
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
    await vi.waitFor(() => expect(h.store.waiting('remove')).toBe(1))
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
    await vi.waitFor(() => expect(h.store.waiting('remove')).toBe(1))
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
    await vi.waitFor(() => expect(h.store.waiting('remove')).toBe(1))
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
    await vi.waitFor(() => expect(h.store.waiting('remove')).toBe(1))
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
    const shortRoutine: Routine = { ...ROUTINE, timeLimitMinutes: 15 }
    const h = setup({
      initialRoutines: [shortRoutine],
      timings: { minuteMs: 2 },
      onCancel: (sessionId, manager) => {
        // 模拟 sessions.cancel 清理挂起权限并结束回合：waiting(false) 绝不能将已超时运行拉回 running。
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

    // 进入等待审批状态，验证超时计时器未被清除，到达 15*2=30ms 上限后自动中止并落库 timed_out。
    h.manager.hooks.waiting(sessionId, true, 'Read outside file')
    await settle()
    expect(h.shown.get(ID)?.activeRun?.status).toBe('waiting')

    await vi.waitFor(() => expect(h.cancelledSessions).toEqual([sessionId]), { timeout: 1000 })
    await settle()
    expect(h.shown.get(ID)?.activeRun).toBeNull()
    expect(h.shown.get(ID)?.lastRun?.status).toBe('timed_out')
    expect(h.attention.some((item) => item.startsWith('routine-ended '))).toBe(true)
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
    await vi.waitFor(() => expect(h.cancelledSessions).toEqual([sessionId]), { timeout: 1000 })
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
    const shortRoutine: Routine = { ...ROUTINE, timeLimitMinutes: 15 }
    const h = setup({
      initialRoutines: [shortRoutine],
      timings: { minuteMs: 1 },
      // Simulate a session stuck in ready/idle with no active turn: cancel resolves without turnEnded.
      onCancel: () => {},
      summaryOf: (id) => ({ id, status: 'ready' }) as SessionSummary,
    })
    const sessionId = await h.running()

    await vi.waitFor(() => expect(h.cancelledSessions).toEqual([sessionId]), { timeout: 1000 })
    await settle()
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
  })
})
