// Unit tests for Kimi Code native Goal session controller, import safety, and session-tools projection.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RemoteSessionSummary } from '@shared/host-dispatch'
import { computeGoalBudget, type SessionGoal } from '@shared/session-goal'
import type { AgentId } from '@shared/thread'
import { encodeKimiWorkDirKey, readKimiWireGoal } from '../acp/kimi-goal'
import {
  goalHeaderText,
  infoOf,
  sessionActiveWork,
  sessionLine,
  summaryToToolSession,
} from '../session-tools/text'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import { KimiGoalController, readImportedKimiGoal, type KimiGoalHost } from './kimi-goal'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 'sess-kimi-1',
    agentId: 'kimi' as AgentId,
    projectPath: '/workspace/demo',
    acpSessionId: 'acp-kimi-1',
    title: 'Kimi Goal Session',
    createdAt: 1_000,
    updatedAt: 2_000,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
    ...overrides,
  }
}

function makeGoal(overrides: Partial<SessionGoal> = {}): SessionGoal {
  return {
    goalId: 'goal-1',
    objective: 'Ship strict TypeScript cleanup',
    completionCriterion: 'Zero type errors in agent-host',
    status: 'active',
    turnsUsed: 4,
    tokensUsed: 42_000,
    wallClockMs: 95_000,
    wallClockResumedAt: 100_000,
    budget: computeGoalBudget(
      { tokenBudget: 120_000, turnBudget: 15, wallClockBudgetMs: null },
      { tokensUsed: 42_000, turnsUsed: 4, wallClockMs: 95_000 },
    ),
    terminalReason: null,
    actor: 'model',
    updatedAt: 100_000,
    ...overrides,
  }
}

async function seedWire(home: string, cwd: string, acpSessionId: string, lines: object[]) {
  const wireDir = path.join(
    home,
    '.kimi-code',
    'sessions',
    encodeKimiWorkDirKey(cwd),
    acpSessionId,
    'agents',
    'main',
  )
  await mkdir(wireDir, { recursive: true })
  const wirePath = path.join(wireDir, 'wire.jsonl')
  await writeFile(wirePath, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8')
  return wirePath
}

describe('readImportedKimiGoal', () => {
  it('forces active imported goals to paused with inherited=true and pauses them on disk', async () => {
    const home = await makeTempDir('kettu-kimi-import-')
    const cwd = '/workspace/demo'
    const wirePath = await seedWire(home, cwd, 'acp-import-1', [
      {
        type: 'goal.create',
        goalId: 'g-legacy',
        objective: 'Finish migration scripts',
        status: 'active',
        budgetLimits: { tokenBudget: 80_000 },
        time: 10_000,
      },
    ])

    const imported = await readImportedKimiGoal({
      acpSessionId: 'acp-import-1',
      cwd,
      pauseOnDisk: true,
      env: {},
      home,
      platform: 'darwin',
      now: 25_000,
    })

    expect(imported).toMatchObject({
      goalId: 'g-legacy',
      objective: 'Finish migration scripts',
      status: 'paused',
      inherited: true,
      wallClockMs: 15_000,
      wallClockResumedAt: null,
      terminalReason: 'Paused on import',
    })

    const disk = await readKimiWireGoal(wirePath)
    expect(disk?.goal?.status).toBe('paused')
    expect(disk?.goal?.terminalReason).toBe('Paused on import')
  })

  it('ignores already-completed goals during import', async () => {
    const home = await makeTempDir('kettu-kimi-import-done-')
    const cwd = '/workspace/demo'
    await seedWire(home, cwd, 'acp-import-done', [
      { type: 'goal.create', objective: 'Done task', status: 'active', time: 1_000 },
      { type: 'goal.update', status: 'complete', reason: 'All done', time: 2_000 },
    ])

    const imported = await readImportedKimiGoal({
      acpSessionId: 'acp-import-done',
      cwd,
      pauseOnDisk: true,
      env: {},
      home,
      platform: 'darwin',
      now: 5_000,
    })
    expect(imported).toBeNull()
  })
})

describe('KimiGoalController', () => {
  function setupController(home: string, record: SessionRecord, live?: Live) {
    let now = 110_000
    const records = new Map([[record.id, record]])
    const liveMap = new Map<string, Live>()
    if (live) liveMap.set(record.id, live)
    const calls = {
      saveIndex: vi.fn(),
      writeIndexNow: vi.fn(),
      touch: vi.fn(),
      syncIdleRelease: vi.fn(),
      cancel: vi.fn(async () => {}),
      resumePrompt: vi.fn(async () => {}),
      settleAutonomousTurn: vi.fn(),
      log: vi.fn(),
    }
    const host: KimiGoalHost = {
      records,
      live: liveMap,
      platform: 'darwin',
      env: {},
      home,
      now: () => now,
      recordOf: (id) => {
        const found = records.get(id)
        if (!found) throw new Error(`missing ${id}`)
        return found
      },
      workDirOf: (r) => r.projectPath,
      ...calls,
    }
    return {
      controller: new KimiGoalController(host),
      calls,
      setNow: (value: number) => {
        now = value
      },
    }
  }

  it('marks unseen legacy goals loaded from wire as paused and inherited so they never auto-continue', async () => {
    const home = await makeTempDir('kettu-kimi-ctrl-legacy-')
    const record = makeRecord()
    const live = { id: record.id, record, turn: null } as unknown as Live
    const { controller, calls } = setupController(home, record, live)

    controller.onGoalEffect(live, {
      kind: 'goal',
      source: 'wire',
      goal: makeGoal({ status: 'active', wallClockMs: 5_000, wallClockResumedAt: 100_000 }),
    })

    expect(record.goal).toMatchObject({
      status: 'paused',
      inherited: true,
      wallClockResumedAt: null,
    })
    expect(calls.touch).toHaveBeenCalledWith(record.id)
    expect(calls.syncIdleRelease).toHaveBeenCalled()
  })

  it('pauses active goal during a continuation gap by writing wire goal.update and resuming session', async () => {
    const home = await makeTempDir('kettu-kimi-ctrl-pause-')
    const record = makeRecord({ goal: makeGoal({ status: 'active', wallClockResumedAt: 100_000 }) })
    const wirePath = await seedWire(home, record.projectPath, record.acpSessionId, [
      {
        type: 'goal.create',
        goalId: 'goal-1',
        objective: record.goal!.objective,
        status: 'active',
        time: 1_000,
      },
    ])
    const connection = {
      capabilities: { resumeSession: true, loadSession: true },
      closeSession: vi.fn(async () => {}),
      reopen: vi.fn(),
      register: vi.fn(),
      resumeSession: vi.fn(async () => {}),
      loadSession: vi.fn(async () => {}),
    }
    const live = {
      id: record.id,
      record,
      turn: null,
      agentTurn: false,
      connection,
      target: {},
    } as unknown as Live

    const { controller, calls } = setupController(home, record, live)
    const result = await controller.performAction(record.id, 'pause')

    expect(calls.cancel).not.toHaveBeenCalled()
    expect(connection.closeSession).toHaveBeenCalledWith(record.acpSessionId)
    expect(connection.resumeSession).toHaveBeenCalledWith(record.acpSessionId, record.projectPath)
    expect(result).toMatchObject({
      status: 'paused',
      actor: 'user',
      terminalReason: 'Paused by user',
      wallClockMs: 105_000,
    })
    expect(record.goal?.inherited).toBeUndefined()

    const disk = await readKimiWireGoal(wirePath)
    expect(disk?.goal?.status).toBe('paused')
    expect(disk?.goal?.actor).toBe('user')
  })

  it('cancels a goal by clearing wire.jsonl and deleting record.goal', async () => {
    const home = await makeTempDir('kettu-kimi-ctrl-cancel-')
    const record = makeRecord({ goal: makeGoal({ status: 'paused', inherited: true }) })
    const wirePath = await seedWire(home, record.projectPath, record.acpSessionId, [
      {
        type: 'goal.create',
        goalId: 'goal-1',
        objective: record.goal!.objective,
        status: 'paused',
        time: 1_000,
      },
    ])

    const { controller } = setupController(home, record)
    const result = await controller.performAction(record.id, 'cancel')

    expect(result).toBeNull()
    expect(record.goal).toBeUndefined()
    const disk = await readKimiWireGoal(wirePath)
    expect(disk?.goal).toBeNull()
  })

  it('resumes a paused inherited goal by clearing inherited and prompting UpdateGoal', async () => {
    const home = await makeTempDir('kettu-kimi-ctrl-resume-')
    const record = makeRecord({
      goal: makeGoal({ status: 'paused', inherited: true, terminalReason: 'Paused on import' }),
    })
    const { controller, calls } = setupController(home, record)

    const result = await controller.performAction(record.id, 'resume', 'port-1')

    expect(result?.status).toBe('active')
    expect(result?.inherited).toBeUndefined()
    expect(result?.terminalReason).toBeNull()
    expect(calls.resumePrompt).toHaveBeenCalledWith(
      record.id,
      expect.stringContaining('UpdateGoal'),
      'port-1',
    )
  })
})

describe('session-tools goal projection', () => {
  it('surfaces goal metadata and active goal work in list_sessions and get_session helpers', () => {
    const activeGoal = makeGoal({
      status: 'active',
      actor: 'model',
    })
    const summary: RemoteSessionSummary = {
      id: 'sess-1',
      agentId: 'kimi' as AgentId,
      projectPath: '/workspace/demo',
      scratch: false,
      title: 'Nightly cleanup',
      status: 'ready',
      attention: 'none',
      permissionCount: 0,
      createdAt: 1_000,
      updatedAt: 5_000,
      parentId: null,
      origin: 'user',
      routine: null,
      description: null,
      missing: false,
      branch: null,
      pr: null,
      cache: null,
      model: null,
      acpSessionId: 'acp-kimi-1',
      archivedAt: null,
      goal: activeGoal,
    }

    const toolSession = summaryToToolSession(summary, true, 'caller-1')
    expect(toolSession.goal).toEqual(activeGoal)

    const activeWork = sessionActiveWork(toolSession)
    expect(activeWork.runningWork).toContain('active goal')

    const info = infoOf(toolSession, 'caller-1')
    expect(info.running_work).toContain('active goal')
    expect(info.goal).toEqual({
      goal_id: 'goal-1',
      objective: 'Ship strict TypeScript cleanup',
      completion_criterion: 'Zero type errors in agent-host',
      status: 'active',
      turns_used: 4,
      tokens_used: 42_000,
      wall_clock_ms: 95_000,
      budget: {
        token_budget: 120_000,
        turn_budget: 15,
        wall_clock_budget_ms: null,
        over_budget: false,
      },
      actor: 'model',
    })

    expect(sessionLine(toolSession, 'caller-1', { activeWork })).toContain('goal: active (model)')
    expect(sessionLine(toolSession, 'caller-1', { activeWork })).toContain('running: active goal')

    const pausedInherited = makeGoal({
      status: 'paused',
      inherited: true,
      actor: 'runtime',
      terminalReason: 'Paused on import',
    })
    expect(goalHeaderText(pausedInherited)).toBe(
      ', goal: paused, inherited, by runtime, Paused on import',
    )
  })
})
