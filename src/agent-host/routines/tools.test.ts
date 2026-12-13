import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { RoutineRun, RoutineView } from '@shared/routines'
import {
  CREATE_ROUTINE,
  DELETE_ROUTINE,
  RUN_ROUTINE,
  RoutineTools,
  UPDATE_ROUTINE,
  type RoutineAnswer,
  type RoutineAsk,
} from './tools'

function makeAgent(id: 'claude-code' | 'codex'): AgentStatus {
  return {
    id,
    name: id === 'claude-code' ? 'Claude Code' : 'Codex',
    installed: true,
    registered: true,
    disabled: false,
    state: 'ready',
    capabilities: { mcpHttp: true },
  } as unknown as AgentStatus
}

function makeRoutine(overrides: Partial<RoutineView> = {}): RoutineView {
  return {
    id: 'r-0123456789ab',
    name: 'Daily Check',
    prompt: 'Check status',
    agentId: 'claude-code',
    projectPath: '/repo/app',
    options: [],
    trigger: {
      kind: 'schedule',
      schedule: { kind: 'every', minutes: 60, from: 1_700_000_000_000 },
    },
    scope: { level: 'read', web: false },
    timeLimitMinutes: 60,
    keptRunSessions: 100,
    enabled: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    checkedThrough: 1_700_000_000_000,
    state: 'on',
    pause: null,
    unseen: { failed: 0, ended: 0 },
    runs: 0,
    nextRunAt: 1_700_003_600_000,
    activeRun: null,
    lastRun: null,
    sessions: 2,
    ...overrides,
  }
}

describe('RoutineTools directApply vs Strict permissions', () => {
  it('applies create, update, and run directly with receipt when directApply is true, while delete_routine always asks', async () => {
    let routine = makeRoutine()
    let direct = true
    const asks: RoutineAsk[] = []
    const receipts: Array<{ action: string; kind: string }> = []
    let resolveAsk: ((answer: RoutineAnswer) => void) | null = null

    const createSpy = vi.fn(async () => routine)
    const updateSpy = vi.fn(async (_id: string, changes: { name?: string }) => {
      routine = { ...routine, ...(changes.name ? { name: changes.name } : {}) }
      return routine
    })
    const deleteSpy = vi.fn(async () => undefined)
    const runSpy = vi.fn(async () => ({ id: 'run-1', status: 'running' }) as RoutineRun)

    const tools = new RoutineTools({
      list: async () => ({ routines: [routine], problem: null }),
      create: createSpy,
      update: updateSpy,
      delete: deleteSpy,
      runNow: runSpy,
      agents: () => [makeAgent('claude-code'), makeAgent('codex')],
      agentOptions: () => null,
      optionsStale: async () => false,
      readOptions: async () => {},
      sessionAgent: () => 'claude-code',
      sessionProject: () => '/repo/app',
      project: async (p) => p,
      directApply: () => direct,
      recordApplied: (_sid, ask, outcome) => {
        receipts.push({ action: ask.action, kind: outcome.kind })
        return `receipt-${receipts.length}`
      },
      ask: (_sid, ask) => {
        asks.push(ask)
        return {
          entryId: `card-${asks.length}`,
          answer: new Promise<RoutineAnswer>((resolve) => {
            resolveAsk = resolve
          }),
        }
      },
      settle: () => {},
      now: () => 1_700_000_000_000,
    })

    const caller = { sessionId: 'sess-1', project: '/repo/app' }

    // 1. create, update, and run apply directly without asking.
    const created = await tools.call(caller, CREATE_ROUTINE, {
      name: 'Daily Check',
      prompt: 'Check status',
      schedule: { kind: 'every', minutes: 60 },
    })
    expect(created.isError).toBeUndefined()
    expect(createSpy).toHaveBeenCalledTimes(1)

    const updated = await tools.call(caller, UPDATE_ROUTINE, {
      routine: 'r-0123456789ab',
      name: 'Morning Check',
    })
    expect(updated.isError).toBeUndefined()
    expect(updateSpy).toHaveBeenCalledTimes(1)

    const ran = await tools.call(caller, RUN_ROUTINE, { routine: 'r-0123456789ab' })
    expect(ran.isError).toBeUndefined()
    expect(runSpy).toHaveBeenCalledTimes(1)
    expect(asks).toHaveLength(0)
    expect(receipts).toEqual([
      { action: 'create', kind: 'done' },
      { action: 'update', kind: 'done' },
      { action: 'run', kind: 'done' },
    ])

    // 2. delete_routine ALWAYS opens a confirmation card even when directApply is true.
    const pendingDelete = tools.call(caller, DELETE_ROUTINE, { routine: 'r-0123456789ab' })
    await new Promise((r) => setTimeout(r, 10))
    expect(asks).toHaveLength(1)
    expect(asks[0]!.action).toBe('delete')
    expect(deleteSpy).not.toHaveBeenCalled()
    resolveAsk!({ decision: 'decline' })
    await pendingDelete

    // 3. Turning Strict permissions on restores confirmation cards for create_routine.
    direct = false
    const pendingCreate = tools.call(caller, CREATE_ROUTINE, {
      name: 'Strict Check',
      prompt: 'Check status',
      schedule: { kind: 'every', minutes: 60 },
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(asks).toHaveLength(2)
    expect(asks[1]!.action).toBe('create')
    resolveAsk!({ decision: 'decline' })
    await pendingCreate
  })
})
