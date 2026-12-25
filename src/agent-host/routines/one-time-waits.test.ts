import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentStatus, PlanLimit, SessionSummary } from '@shared/agent-host'
import type { HostSyncRoutineItem } from '@shared/config-sync-bridge'
import type { RoutineWaitReason } from '@shared/routine-wait'
import type { Routine, RoutineRun, RoutineView } from '@shared/routines'
import type { ConfigOption } from '@shared/thread'
import { highPlanUsage } from '../bots/agent-checks'
import { JsonFile, parseRoutinesFile, writeFileAtomic, type RoutinesFile } from '../storage'
import type { ThreadStore } from '../threads/store'
import type { RoutineCallName } from './calls'
import type { RunTurnResult } from './hooks'
import { RoutinesManager, type RoutineBotBridge } from './manager'

const MINUTE = 60_000
const NOW = Date.UTC(2026, 10, 25, 12)
const DUE = NOW + MINUTE
const ID = 'r-101870000001'

const ONCE: Routine = {
  id: ID,
  name: 'Release notes',
  prompt: 'Write the notes',
  agentId: 'claude-code',
  projectPath: '/p',
  options: [],
  trigger: {
    kind: 'schedule',
    schedule: { kind: 'once', at: '2026-11-25T12:01', timeZone: 'UTC' },
  },
  scope: { level: 'read', web: false },
  timeLimitMinutes: 60,
  keptRunSessions: 100,
  enabled: true,
  createdAt: NOW,
  updatedAt: NOW,
  checkedThrough: NOW,
}
const HOURLY: Routine = {
  ...ONCE,
  id: 'r-101870000009',
  trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: DUE } },
}

const NEAR: PlanLimit = {
  window: 'five_hour',
  label: '5-hour',
  usedPercent: 95,
  resetsAt: NOW + 30 * MINUTE,
  state: 'ok',
  observedAt: NOW,
}

const ENDED: RunTurnResult = {
  stopReason: 'end_turn',
  error: null,
  output: 'Done',
  usage: null,
  changedFiles: [],
}

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-waits-'))
})
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))

/** A computer whose host can be stopped and started again over the same file and run records. */
class Computer {
  now = NOW
  limits: PlanLimit[] = []
  modelOption: ConfigOption | undefined
  /** Whether a reading of the limits fails, and how many were tried. */
  unreadable = false
  reads = 0
  botLimit: RoutineWaitReason | null = null
  /** The routines whose sessions started, in turn. */
  readonly started: string[] = []
  /** Whether the file still said that the run was owed when its session started. */
  readonly owedAtStart: boolean[] = []
  readonly shown = new Map<string, RoutineView>()
  readonly runs = new Map<string, RoutineRun>()
  manager!: RoutinesManager
  file!: JsonFile<RoutinesFile>
  /** Optional hook overriding disk writes for routines.json (for testing write failures). */
  onWriteFile: ((filePath: string, contents: string) => Promise<void>) | null = null
  writeAttempts = 0
  private timer: (() => void) | null = null
  /** The reads and writes of the file under way. */
  private disk = 0
  private readonly live = new Map<string, string>()

  async boot(routines?: Routine[]): Promise<this> {
    const file = new JsonFile<RoutinesFile>({
      file: path.join(dir, 'state', 'routines.json'),
      version: 1,
      migrations: {},
      parse: parseRoutinesFile,
      empty: () => ({ version: 1, routines: [] }),
      log: () => {},
      writeFile: async (filePath, contents) => {
        this.writeAttempts++
        if (this.onWriteFile) {
          await this.onWriteFile(filePath, contents)
          return
        }
        await writeFileAtomic(filePath, contents)
      },
    })
    const flushWritten = file.flushWritten.bind(file)
    file.flushWritten = () => this.onDisk(flushWritten())
    this.file = file
    if (routines) {
      this.file.save({ version: 1, routines })
      await this.file.flush()
    }
    this.timer = null
    this.live.clear()
    const bots: RoutineBotBridge = {
      limitOf: async () => this.botLimit,
      prepareRun: async (botId, routine) =>
        this.botLimit
          ? { ok: false, reason: 'Full', skipReason: 'bot_limit', wait: this.botLimit }
          : {
              ok: true,
              scope: routine.scope,
              prompt: routine.prompt,
              workspaceDir: '/bot',
              bot: { botId, role: 'work', requestId: 'req-1', homeHostId: null },
            },
      recordRun: async () => {},
      notifyRunEnded: async () => {},
    }
    this.manager = new RoutinesManager({
      userDataPath: dir,
      file: this.file,
      threads: {
        routine: async (name: RoutineCallName, params: unknown) => this.answer(name, params),
      } as unknown as ThreadStore,
      sessions: {
        createRun: async ({ routine }) => {
          const saved = JSON.parse(await this.onDisk(readFile(file.file, 'utf8'))) as RoutinesFile
          const owing = saved.routines.find((each) => each.id === routine.routineId)
          this.owedAtStart.push(owing?.waiting !== undefined)
          this.started.push(routine.routineId)
          const id = `s-${this.started.length}`
          this.live.set(routine.routineId, id)
          this.manager.hooks.sessionCreated(id, routine)
          return { id, branch: null } as SessionSummary
        },
        cancel: async () => {},
        delete: async () => {},
        has: () => true,
        runHold: () => null,
        settledRunHold: async () => null,
        isUnreadable: () => false,
        summary: () => null,
      },
      agents: {
        limits: () => this.limits,
        modelOption: () => this.modelOption,
        readLimits: async () => {
          this.reads++
          if (this.unreadable) throw new Error('offline')
        },
        name: () => 'Claude Code',
      },
      bots,
      log: () => {},
      events: {
        changed: (view) => this.shown.set(view.id, view),
        removed: (routineId) => this.shown.delete(routineId),
        run: () => {},
        working: () => {},
        attention: () => {},
        paused: () => {},
      },
      resolveProject: async (folder) => folder,
      clock: {
        now: () => this.now,
        setTimeout: (callback) => (this.timer = callback),
        clearTimeout: () => (this.timer = null),
      },
    })
    await this.manager.load()
    this.manager.start()
    await this.settle()
    return this
  }

  /** Moves the clock and lets the scheduler look, as it does at least once a minute. */
  async at(now: number): Promise<void> {
    this.now = now
    const fire = this.timer
    this.timer = null
    fire?.()
    await this.settle()
  }

  async restart(): Promise<void> {
    await this.manager.shutdown()
    await this.boot()
  }

  async report(limits: PlanLimit[]): Promise<void> {
    this.limits = limits.map((limit) => ({ ...limit, observedAt: this.now }))
    this.manager.limitsChanged('claude-code')
    await this.settle()
  }

  async end(routineId = ID): Promise<void> {
    this.manager.hooks.turnEnded(this.live.get(routineId)!, ENDED)
    await this.settle()
  }

  async settle(): Promise<void> {
    // A run that starts writes and reads the file, however long the disk takes for it.
    for (let quiet = 0; quiet < 20; quiet++) {
      await new Promise((done) => setImmediate(done))
      if (this.disk > 0) quiet = 0
    }
  }

  private async onDisk<T>(work: Promise<T>): Promise<T> {
    this.disk++
    try {
      return await work
    } finally {
      this.disk--
    }
  }

  private answer(name: RoutineCallName, params: unknown): unknown {
    const { routineId, run } = params as { routineId: string; run: RoutineRun }
    const of = [...this.runs.values()].filter((each) => each.routineId === routineId)
    const active = (each: RoutineRun) => each.endedAt === null
    switch (name) {
      case 'put':
        this.runs.set(run.id, { ...run })
        return { seq: this.runs.size }
      case 'active':
        return [...this.runs.values()].filter(active)
      case 'stats':
        return {
          runs: of.length,
          sessions: 0,
          unseenFailed: 0,
          unseenEnded: 0,
          last: of.at(-1) ?? null,
          active: of.find(active) ?? null,
          recent: [],
        }
      case 'page':
        return { runs: of, older: null }
      case 'remove':
        for (const each of of) this.runs.delete(each.id)
        return null
      default:
        return []
    }
  }
}

const held = async (routines: Routine[] = [ONCE]): Promise<Computer> => {
  const c = new Computer()
  c.limits = [NEAR]
  await c.boot(routines)
  await c.at(DUE)
  expect(c.started).toEqual([])
  return c
}

describe('a one-time routine that could not run at its time (#10187)', () => {
  it('stays on at a plan limit and runs once when the limit allows it', async () => {
    const c = await held()
    expect(c.shown.get(ID)).toMatchObject({
      enabled: true,
      state: 'paused',
      waiting: { for: 'plan_limit', at: DUE },
    })
    expect([...c.runs.values()]).toMatchObject([{ status: 'skipped', reason: 'plan_limit' }])

    // Good, near again before the run ends, and good again: still one run.
    await c.report([])
    expect(c.started).toEqual([ID])
    expect(c.owedAtStart).toEqual([false])
    expect(c.shown.get(ID)?.activeRun).toMatchObject({ trigger: 'catch-up', scheduledFor: DUE })
    await c.report([NEAR])
    await c.end()
    await c.report([])
    await c.at(NOW + 40 * MINUTE)
    expect(c.started).toEqual([ID])
    const view = c.shown.get(ID)
    expect(view).toMatchObject({ enabled: false, state: 'done' })
    expect(view?.waiting).toBeUndefined()
  })

  it('goes on waiting while the limit comes and goes without room for the run', async () => {
    const c = await held()
    const later = { ...NEAR, resetsAt: NOW + 90 * MINUTE }
    await c.report([later])
    await c.at(NOW + 31 * MINUTE)
    await c.report([{ ...later, usedPercent: 99 }])
    expect(c.started).toEqual([])
    // Waiting adds no run to the history.
    expect(c.runs.size).toBe(1)
    await c.at(NOW + 90 * MINUTE)
    expect(c.started).toEqual([ID])
  })

  it('keeps waiting over restarts, and runs once over those after it', async () => {
    const c = await held()
    await c.restart()
    await c.restart()
    expect(c.started).toEqual([])
    expect(c.shown.get(ID)?.waiting ?? (await c.manager.list()).routines[0]?.waiting).toEqual({
      for: 'plan_limit',
      at: DUE,
    })
    c.limits = []
    await c.restart()
    expect(c.started).toEqual([ID])
    // Ended in the middle of its run: it is interrupted, as any run, and not run again.
    await c.restart()
    await c.at(NOW + 40 * MINUTE)
    expect(c.started).toEqual([ID])
    expect((await c.manager.list()).routines[0]).toMatchObject({ enabled: false, state: 'done' })
  })

  it('runs each of several that wait once, also through the queue and a restart', async () => {
    const all = [1, 2, 3, 4].map((n) => ({ ...ONCE, id: `r-10187000000${n}`, createdAt: NOW + n }))
    const c = await held(all)
    await c.report([])
    // Two start side by side, in either order.
    expect([...c.started].sort()).toEqual([all[0]!.id, all[1]!.id])
    // Two were queued behind them, and still owe their run after the restart.
    await c.restart()
    expect([...c.started].sort()).toEqual(all.map(({ id }) => id))
    for (const { id } of all.slice(2)) await c.end(id)
    await c.at(NOW + 40 * MINUTE)
    expect(c.started).toHaveLength(4)
  })

  it('gives the run up for a new time, when turned off and when deleted', async () => {
    const c = await held()
    await c.manager.update(ID, { name: 'Renamed' })
    expect(c.shown.get(ID)?.waiting).toBeDefined()
    await c.manager.update(ID, {
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'once', at: '2026-11-25T13:00', timeZone: 'UTC' },
      },
    })
    expect(c.shown.get(ID)?.waiting).toBeUndefined()
    await c.report([])
    expect(c.started).toEqual([])
    await c.at(NOW + 60 * MINUTE)
    expect(c.started).toEqual([ID])

    const off = await held()
    await off.manager.update(ID, { enabled: false })
    await off.report([])
    await off.restart()
    expect(off.started).toEqual([])
    await expect(off.manager.update(ID, { enabled: true })).rejects.toThrow()

    const gone = await held()
    await gone.manager.delete(ID)
    await gone.report([])
    await gone.restart()
    expect(gone.started).toEqual([])
  })

  it('does not start a queued run that was given up meanwhile', async () => {
    const all = [1, 2, 3].map((n) => ({ ...ONCE, id: `r-10187000000${n}`, createdAt: NOW + n }))
    const c = await held(all)
    await c.report([])
    await c.manager.update(all[2]!.id, { enabled: false })
    await c.end(all[0]!.id)
    expect([...c.started].sort()).toEqual([all[0]!.id, all[1]!.id])
    expect(c.shown.get(all[2]!.id)?.lastRun?.status).toBe('cancelled')
  })

  it('takes Run now for the run it owes', async () => {
    const c = await held()
    await c.manager.runNow(ID)
    await c.settle()
    expect(c.started).toEqual([ID])
    await c.report([])
    await c.end()
    await c.at(NOW + 40 * MINUTE)
    expect(c.started).toEqual([ID])
    expect(c.shown.get(ID)).toMatchObject({ enabled: false, state: 'done' })
  })

  it('goes by the last reading when the limits cannot be read, and runs without one', async () => {
    const c = await held()
    c.unreadable = true
    await c.restart()
    await c.at(NOW + 20 * MINUTE)
    expect(c.reads).toBeGreaterThan(0)
    expect(c.started).toEqual([])
    await c.at(NOW + 30 * MINUTE)
    expect(c.started).toEqual([ID])

    const unknown = await held()
    unknown.unreadable = true
    unknown.limits = []
    await unknown.restart()
    expect(unknown.started).toEqual([ID])
  })

  it('waits for its last run to end, and for its Bot', async () => {
    const c = await new Computer().boot([ONCE])
    await c.manager.runNow(ID)
    await c.at(DUE)
    expect(c.shown.get(ID)?.waiting).toEqual({ for: 'overlap', at: DUE })
    expect(c.started).toEqual([ID])
    await c.end()
    expect(c.started).toEqual([ID, ID])
    await c.end()
    expect(c.shown.get(ID)).toMatchObject({ enabled: false, state: 'done' })

    const bot = new Computer()
    bot.botLimit = 'bot_slots'
    await bot.boot([{ ...ONCE, botId: 'bot-1' }])
    await bot.at(DUE)
    expect(bot.shown.get(ID)?.waiting?.for).toBe('bot_slots')
    bot.botLimit = 'bot_daily'
    await bot.at(DUE + MINUTE)
    expect(bot.shown.get(ID)?.waiting?.for).toBe('bot_daily')
    expect(bot.runs.size).toBe(1)
    bot.botLimit = null
    await bot.at(DUE + 2 * MINUTE)
    await bot.at(DUE + 3 * MINUTE)
    expect(bot.started).toEqual([ID])
  })

  it('leaves the run to the computer that owes it when another has a synced copy', async () => {
    const c = await held()
    const [raw] = await c.manager.listRawForSync()
    const copy = { ...raw, projectName: null } as unknown as HostSyncRoutineItem
    await c.manager.shutdown()

    const other = new Computer()
    await other.boot([])
    other.now = DUE
    await other.manager.syncUpsertTemplate(copy)
    await other.at(NOW + 40 * MINUTE)
    expect(other.started).toEqual([])
    expect((await other.manager.list()).routines[0]).toMatchObject({ enabled: false })
    expect((await other.manager.list()).routines[0]?.waiting).toBeUndefined()
  })

  it('leaves one that an older version ended as it is', async () => {
    const c = new Computer()
    c.now = NOW + 60 * MINUTE
    await c.boot([
      { ...ONCE, enabled: false, checkedThrough: DUE },
      { ...ONCE, id: 'r-101870000002', checkedThrough: DUE },
    ])
    await c.at(NOW + 61 * MINUTE)
    expect(c.started).toEqual([])
    for (const view of (await c.manager.list()).routines) expect(view.enabled).toBe(false)
  })

  it('still catches up one the computer slept through, and only skips a repeating one', async () => {
    const slept = new Computer()
    slept.now = NOW + 5 * MINUTE
    await slept.boot([ONCE])
    expect(slept.started).toEqual([ID])

    const c = await held([HOURLY])
    expect(c.shown.get(HOURLY.id)?.waiting).toBeUndefined()
    await c.report([])
    await c.at(DUE + 5 * MINUTE)
    expect(c.started).toEqual([])
    await c.at(DUE + 60 * MINUTE)
    expect(c.started).toEqual([HOURLY.id])
  })

  it('defers an owed one-time run when persisting the wait removal fails, frees its slot, and retries later', async () => {
    const c = await held([ONCE, HOURLY])
    const attemptsBefore = c.writeAttempts
    c.onWriteFile = async () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    }

    await c.report([])
    expect(c.started).toEqual([])
    expect(c.shown.get(ID)).toMatchObject({
      enabled: true,
      waiting: { for: 'plan_limit', at: DUE },
    })
    expect(c.manager.activeRuns()).toEqual([])
    // Must not spin in an immediate retry loop.
    expect(c.writeAttempts - attemptsBefore).toBeLessThanOrEqual(2)

    // Another routine can still start immediately because the slot was released.
    await c.manager.runNow(HOURLY.id)
    await c.settle()
    expect(c.started).toEqual([HOURLY.id])
    await c.end(HOURLY.id)

    // Once writes succeed again, the next scheduler pass starts the owed run once and clears disk.
    c.onWriteFile = null
    await c.at(DUE + MINUTE)
    expect(c.started).toEqual([HOURLY.id, ID])
    expect(c.owedAtStart).toEqual([false, false])

    // Restarting afterwards never executes the owed one-time run a second time.
    await c.restart()
    await c.at(DUE + 2 * MINUTE)
    expect(c.started).toEqual([HOURLY.id, ID])
  })

  it('does not restore stale waiting when the routine is rescheduled, disabled, or deleted during a failing take() flush', async () => {
    const startBlockedWrite = (c: Computer) => {
      let entered!: () => void
      const inWrite = new Promise<void>((resolve) => {
        entered = resolve
      })
      let rejectWrite!: (error: Error) => void
      let blocked = true
      c.onWriteFile = () => {
        if (!blocked) return Promise.reject(new Error('disk full'))
        blocked = false
        entered()
        return new Promise<void>((_resolve, reject) => {
          rejectWrite = reject
        })
      }
      return { inWrite, fail: () => rejectWrite(new Error('ENOSPC')) }
    }

    // 1) Rescheduled while flush is in flight: keep new schedule without old waiting.
    const rescheduled = await held()
    const g1 = startBlockedWrite(rescheduled)
    const report1 = rescheduled.report([])
    await g1.inWrite
    await rescheduled.manager.update(ID, {
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'once', at: '2026-11-25T13:00', timeZone: 'UTC' },
      },
    })
    g1.fail()
    await report1
    expect(rescheduled.started).toEqual([])
    expect((await rescheduled.manager.list()).routines[0]).toMatchObject({
      enabled: true,
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'once', at: '2026-11-25T13:00', timeZone: 'UTC' },
      },
    })
    expect((await rescheduled.manager.list()).routines[0]?.waiting).toBeUndefined()

    // 2) Disabled while flush is in flight: stays disabled with no waiting.
    const disabled = await held()
    const g2 = startBlockedWrite(disabled)
    const report2 = disabled.report([])
    await g2.inWrite
    await disabled.manager.update(ID, { enabled: false })
    g2.fail()
    await report2
    expect(disabled.started).toEqual([])
    expect((await disabled.manager.list()).routines[0]?.enabled).toBe(false)
    expect((await disabled.manager.list()).routines[0]?.waiting).toBeUndefined()

    // 3) Deleted while flush is in flight: stays deleted and is not resurrected.
    const deleted = await held()
    const g3 = startBlockedWrite(deleted)
    const report3 = deleted.report([])
    await g3.inWrite
    const deleting = deleted.manager.delete(ID)
    g3.fail()
    await Promise.all([report3, deleting])
    expect(deleted.started).toEqual([])
    expect((await deleted.manager.list()).routines).toEqual([])
  })

  it('does not start an owed one-time run when routines.json is read-only', async () => {
    const c = await held()
    c.file.readOnly = true
    await c.report([])
    expect(c.started).toEqual([])
    expect(c.shown.get(ID)?.waiting).toEqual({ for: 'plan_limit', at: DUE })
    expect(c.manager.activeRuns()).toEqual([])
  })
})

describe('the plan limits of unattended work (#10187)', () => {
  const option: ConfigOption = {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'opus',
    choices: [
      { value: 'opus', name: 'Opus' },
      { value: 'fable', name: 'Fable' },
    ],
  }
  const week = { ...NEAR, window: 'seven_day_fable', label: 'Weekly Fable' }

  it.each<[string, PlanLimit[], string, boolean]>([
    ['a window near its end', [NEAR], 'opus', true],
    ['one that rounds to 90%', [{ ...NEAR, usedPercent: 89.6 }], 'opus', true],
    ['one with room', [{ ...NEAR, usedPercent: 89 }], 'opus', false],
    ['one extra usage covers', [{ ...NEAR, state: 'reached', extraUsage: true }], 'opus', false],
    ['one past its reset', [{ ...NEAR, resetsAt: NOW }], 'opus', false],
    ["another model's window", [week], 'opus', false],
    ["the model's own window", [week], 'fable', true],
  ])('are the same for a Bot and a routine: %s', async (_name, limits, model, holds) => {
    const agent = { name: 'Claude Code', limits } as unknown as AgentStatus
    expect(highPlanUsage(agent, option, model, NOW) !== null).toBe(holds)
    const c = new Computer()
    c.limits = limits
    c.modelOption = option
    await c.boot([{ ...HOURLY, options: [{ id: 'model', value: model }] }])
    await c.at(DUE)
    expect(c.started.length === 0).toBe(holds)
  })
})
