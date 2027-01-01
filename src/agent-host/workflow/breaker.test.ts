import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { TaskEngine, type TaskEngineDeps } from './engine'
import { emptyWorkflowsFile, WorkflowLibrary } from './library'
import type { TaskRecord } from './model'
import { GET_TASK_TOOL, LIST_TASKS_TOOL, WorkflowTools } from './tools'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const TWO_STEP_FLOW = `format: 2
name: Timed Flow
limits:
  max_minutes: 240
steps:
  - id: plan
    name: Plan
    prompt: Plan the task.
    next: build
  - id: build
    name: Build
    prompt: Build the task.
    next: done
`

async function makeHarness(options: {
  now: () => number
  stored?: TaskRecord[]
  live?: string[]
  breakerTimerMaxStepMs?: number
}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-breaker-'))
  dirs.push(dir)
  const data = emptyWorkflowsFile()
  const library = new WorkflowLibrary({
    dir,
    file: { load: async () => data, save: () => {}, flush: async () => {} },
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log: () => {},
  })
  await library.load()
  const entry = await library.add({ kind: 'file', name: 'timed.yaml', text: TWO_STEP_FLOW })
  await library.approve(entry.id, entry.hash)

  const store = new Map<string, TaskRecord>(
    (options.stored ?? []).map((task) => [task.id, structuredClone(task)]),
  )
  const live = new Set<string>(options.live ?? [])
  const sent: { sessionId: string; text: string }[] = []
  const cancelled: string[] = []
  let seq = 0
  let randSeq = 0

  const deps: TaskEngineDeps = {
    store: {
      put: async (task) => {
        store.set(task.id, structuredClone(task))
        return null
      },
      all: async () => [...store.values()].map((task) => structuredClone(task)),
      remove: async (taskId) => {
        store.delete(taskId)
        return null
      },
    },
    library,
    sessions: {
      createStep: async (params) => {
        const id = `step-${++seq}`
        live.add(id)
        engine.sessionCreated(id, params.task)
        return { id } as SessionSummary
      },
      send: async (sessionId, text) => {
        sent.push({ sessionId, text })
      },
      cancel: async (sessionId) => {
        cancelled.push(sessionId)
      },
      withdrawPending: () => {},
      has: (sessionId) => live.has(sessionId),
      delete: async (sessionId) => {
        live.delete(sessionId)
      },
    },
    titleTask: async () => 'Timed task',
    worktrees: null,
    git: {
      isRepo: async () => false,
      head: async () => null,
      uncommitted: async () => [],
      merging: async () => false,
      conflicts: async () => [],
      merge: async () => ({ merged: true, conflicts: [], error: null }),
      abortMerge: async () => {},
      contains: async () => false,
      snapshot: async () => 'before',
      changedSince: async () => [],
    },
    documents: {
      written: async () => ({ ok: false as const, why: 'not_written' as const }),
      openComments: async () => [],
      createFromRemote: async () => ({ artifactId: 'doc-1', version: 1, title: 'Doc' }),
    },
    resolveProject: async (p) => p,
    agents: () => [
      {
        id: 'claude-code',
        name: 'Claude Code',
        harness: 'claude-code',
        disabled: false,
        missing: false,
        account: { kind: 'account', label: 'Plan' },
        apiKey: false,
        kettu: true,
        models: [{ value: 'opus', name: 'Opus', note: null, efforts: ['low', 'high'] }],
        efforts: null,
        limits: () => [],
        skills: new Set(),
        mcp: new Set(),
      },
    ],
    optionsOf: (pick) => ({
      ...(pick.model ? { model: pick.model } : {}),
      ...(pick.effort ? { effort: pick.effort } : {}),
    }),
    pickOf: (agentId, values) => ({
      agentId,
      model: typeof values.model === 'string' ? values.model : 'opus',
      effort: typeof values.effort === 'string' ? values.effort : null,
    }),
    events: {
      changed: () => {},
      removed: () => {},
      attention: () => {},
      ended: () => {},
    },
    log: () => {},
    now: options.now,
    random: () => (++randSeq).toString(16).padStart(12, '0'),
    ...(options.breakerTimerMaxStepMs !== undefined
      ? { breakerTimerMaxStepMs: options.breakerTimerMaxStepMs }
      : {}),
  }

  const engine = new TaskEngine(deps)
  await engine.load()

  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }

  return { engine, library, workflowId: entry.id, store, sent, cancelled, settle }
}

describe('workflow duration circuit breaker reliability (#11664)', () => {
  it('trips max_duration on power resume after system sleep exceeds the configured limit', async () => {
    let clock = 1_000_000
    const hs = await makeHarness({ now: () => clock })
    try {
      const task = await hs.engine.start(
        {
          projectPath: '/repo',
          workflowId: hs.workflowId,
          text: 'Run two steps',
          agentId: 'claude-code',
          options: { model: 'opus' },
        },
        { sessionId: 'bot-main-1' },
      )
      await hs.settle()
      const step1 = hs.engine.get(task.id).rounds[0]!.sessionId!
      const reported = await hs.engine.report(step1, {
        outcome: 'Done',
        note: 'Plan ready',
        artifactId: null,
      })
      expect(reported.accepted).toBe(true)
      await hs.settle()

      const step2 = hs.engine.get(task.id).rounds[1]!.sessionId!
      expect(hs.engine.get(task.id).running).toBe(true)

      // Computer sleeps while step 2 is running; 8 hours pass (4h over the 240m limit).
      hs.engine.power('suspend')
      clock += 8 * 60 * 60_000
      hs.engine.power('resume')
      await hs.settle()

      const view = hs.engine.get(task.id)
      expect(view.circuitBreaker?.tripped).toMatchObject({
        kind: 'max_duration',
        limit: 240,
      })
      expect(view.running).toBe(false)
      expect(view.needsYou).toBe(true)
      expect(view.steps.find((s) => s.id === 'build')?.state).toBe('needs_you')
      expect(hs.cancelled).toContain(step2)
    } finally {
      hs.engine.close()
    }
  })

  it('trips max_duration via periodic wall-clock wake-up even without a power resume event', async () => {
    let clock = 1_000_000
    const hs = await makeHarness({ now: () => clock, breakerTimerMaxStepMs: 25 })
    try {
      const task = await hs.engine.start({
        projectPath: '/repo',
        workflowId: hs.workflowId,
        text: 'Long headless step',
        agentId: 'claude-code',
        options: { model: 'opus' },
      })
      await hs.settle()
      const step1 = hs.engine.get(task.id).rounds[0]!.sessionId!

      // Wall clock jumps past the 240-minute cap (e.g. VM pause / Linux daemon suspend).
      clock += 245 * 60_000
      await new Promise((resolve) => setTimeout(resolve, 90))
      await hs.settle()

      const view = hs.engine.get(task.id)
      expect(view.circuitBreaker?.tripped?.kind).toBe('max_duration')
      expect(view.running).toBe(false)
      expect(view.needsYou).toBe(true)
      expect(hs.cancelled).toContain(step1)
    } finally {
      hs.engine.close()
    }
  })

  it('trips an overdue max_duration task on restart before resuming in-flight rounds', async () => {
    let clock = 1_000_000
    const hs = await makeHarness({ now: () => clock })
    const task = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowId,
      text: 'Restart overdue task',
      agentId: 'claude-code',
      options: { model: 'opus' },
    })
    await hs.settle()
    const step1 = hs.engine.get(task.id).rounds[0]!.sessionId!
    const persisted = hs.store.get(task.id)!
    hs.engine.close()

    // Kettu was offline for 5 hours (> 240m limit) before restarting.
    clock += 5 * 60 * 60_000
    const hs2 = await makeHarness({
      now: () => clock,
      stored: [persisted],
      live: [step1],
    })
    try {
      await hs2.settle()
      const view = hs2.engine.get(task.id)
      expect(view.circuitBreaker?.tripped?.kind).toBe('max_duration')
      expect(view.running).toBe(false)
      expect(view.needsYou).toBe(true)
      expect(view.rounds[0]!.pausedByCircuitBreaker).toBe(true)
      // Must NOT send a resume prompt to an already timed-out step on startup.
      expect(hs2.sent).toEqual([])
    } finally {
      hs2.engine.close()
    }
  })

  it('settles overdue max_duration breakers before returning get_task and list_tasks', async () => {
    let clock = 1_000_000
    const hs = await makeHarness({ now: () => clock })
    try {
      const task = await hs.engine.start(
        {
          projectPath: '/repo',
          workflowId: hs.workflowId,
          text: 'Inspect overdue task',
          agentId: 'claude-code',
          options: { model: 'opus' },
        },
        { sessionId: 'bot-main-1' },
      )
      await hs.settle()

      const tools = new WorkflowTools({
        library: hs.library,
        marketplace: {
          publicWorkflows: async () => ({ items: [], status: 'available' }),
        },
        suggestions: {
          suggest: async () => {
            throw new Error('unused')
          },
          draft: async () => {
            throw new Error('unused')
          },
          keep: async () => {
            throw new Error('unused')
          },
          revoke: async () => {
            throw new Error('unused')
          },
          revokeSession: async () => [],
        },
        tasks: {
          list: () => hs.engine.list(),
          get: (id) => hs.engine.get(id),
          syncBreakers: () => hs.engine.syncCircuitBreakers(),
        },
        report: (sid, input, opts) => hs.engine.report(sid, input, opts),
        pick: (sid, picks) => hs.engine.pick(sid, picks),
        isStep: (sid) => hs.engine.refOf(sid) !== null,
        agentOf: () => 'claude-code',
      })

      // Jump past the 240-minute limit without waiting for the timer.
      clock += 250 * 60_000

      const getRes = await tools.call(
        { sessionId: 'bot-main-1', project: '/repo' },
        GET_TASK_TOOL,
        { task_id: task.id },
      )
      expect(getRes.isError).toBeUndefined()
      expect(getRes.structuredContent).toMatchObject({
        task: {
          id: task.id,
          running: false,
          needs_you: true,
          steps: [expect.objectContaining({ id: 'plan', state: 'needs_you' }), expect.anything()],
          needs: [expect.objectContaining({ kind: 'circuit_breaker', reason: 'max_duration' })],
        },
      })

      const listRes = await tools.call(
        { sessionId: 'bot-main-1', project: '/repo' },
        LIST_TASKS_TOOL,
        {},
      )
      expect(listRes.isError).toBeUndefined()
      expect(listRes.structuredContent).toMatchObject({
        tasks: [expect.objectContaining({ id: task.id, running: false, needs_you: true })],
      })
    } finally {
      hs.engine.close()
    }
  })

  it('tracks stepInitiatorSessionId across restarts and returns null for user-started tasks', async () => {
    const clock = 1_000_000
    const hs = await makeHarness({ now: () => clock })
    const botTask = await hs.engine.start(
      {
        projectPath: '/repo',
        workflowId: hs.workflowId,
        text: 'Bot started workflow',
        agentId: 'claude-code',
        options: { model: 'opus' },
      },
      { sessionId: 'bot-main-1' },
    )
    const userTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowId,
      text: 'Direct user workflow',
      agentId: 'claude-code',
      options: { model: 'opus' },
    })
    await hs.settle()

    const botStepSession = hs.engine.get(botTask.id).rounds[0]!.sessionId!
    const userStepSession = hs.engine.get(userTask.id).rounds[0]!.sessionId!
    expect(hs.engine.stepInitiatorSessionId(botStepSession)).toBe('bot-main-1')
    expect(hs.engine.stepInitiatorSessionId(userStepSession)).toBeNull()
    expect(hs.engine.stepInitiatorSessionId('unknown-session')).toBeNull()

    const persisted = [hs.store.get(botTask.id)!, hs.store.get(userTask.id)!]
    hs.engine.close()

    const hs2 = await makeHarness({
      now: () => clock + 60_000,
      stored: persisted,
      live: [botStepSession, userStepSession],
    })
    try {
      expect(hs2.engine.stepInitiatorSessionId(botStepSession)).toBe('bot-main-1')
      expect(hs2.engine.stepInitiatorSessionId(userStepSession)).toBeNull()
    } finally {
      hs2.engine.close()
    }
  })

  it('pauses the max_duration timer while a task is held by the user and resumes counting on retry', async () => {
    let clock = 1_000_000
    const hs = await makeHarness({ now: () => clock })
    const task = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowId,
      text: 'Held duration pause test',
      agentId: 'claude-code',
      options: { model: 'opus' },
    })
    await hs.settle()
    const step1 = hs.engine.get(task.id).rounds[0]!.sessionId!

    // Run actively for 100 minutes (out of 240m limit), then user stops the step.
    clock += 100 * 60_000
    hs.engine.turnEnded(step1, { byUser: false, cancelled: true, cancelledByUser: true })
    await hs.settle()
    expect(hs.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      heldByUser: 'stopped',
    })

    // 10 hours pass while held by the user (plus power resume and restart) -> must NOT trip.
    hs.engine.power('suspend')
    clock += 10 * 60 * 60_000
    hs.engine.power('resume')
    hs.engine.checkCircuitBreakers()
    await hs.settle()
    expect(hs.engine.get(task.id).circuitBreaker?.tripped ?? null).toBeNull()

    const persisted = hs.store.get(task.id)!
    hs.engine.close()

    // Another 5 hours offline before restart -> still held, still not tripped.
    clock += 5 * 60 * 60_000
    const hs2 = await makeHarness({
      now: () => clock,
      stored: [persisted],
      live: [step1],
    })
    try {
      await hs2.settle()
      expect(hs2.engine.get(task.id).circuitBreaker?.tripped ?? null).toBeNull()
      expect(hs2.engine.get(task.id).rounds[0]?.heldByUser).toBe('stopped')

      // User clicks "Keep going" (retry): timer resumes with 140 minutes remaining.
      await hs2.engine.retry(task.id, 'plan', null)
      await hs2.settle()
      expect(hs2.engine.get(task.id).rounds[0]?.heldByUser).toBeUndefined()

      // 130 active minutes later (total active = 230m < 240m): still not tripped.
      clock += 130 * 60_000
      hs2.engine.checkCircuitBreakers()
      await hs2.settle()
      expect(hs2.engine.get(task.id).circuitBreaker?.tripped ?? null).toBeNull()

      // 15 more active minutes (total active = 245m >= 240m): trips max_duration now.
      clock += 15 * 60_000
      hs2.engine.checkCircuitBreakers()
      await hs2.settle()
      expect(hs2.engine.get(task.id).circuitBreaker?.tripped).toMatchObject({
        kind: 'max_duration',
        limit: 240,
      })
    } finally {
      hs2.engine.close()
    }
  })
})
