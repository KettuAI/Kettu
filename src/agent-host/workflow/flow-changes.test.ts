// What the user changes about a running flow: a step left out or taken in again, the task ended
// early as done, and a finished step's outcome chosen anew.

import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import type { HostBridgeAnswer, HostBridgeCall } from '@shared/host-dispatch'
import { canFinishEarly } from '@shared/task-steps'
import type { StepState, TaskStart, TaskView, WorkflowDefaultStepAgent } from '@shared/workflow'
import type { AgentId } from '@shared/thread'
import { endedBody } from './brought-about'
import { formatWorkflowCompletionReport, selectFinalTaskRounds } from './completion-report'
import { TaskEngine, type TaskEngineDeps, type TaskStepStart } from './engine'
import type { MergeResult } from './git'
import { emptyWorkflowsFile, WorkflowLibrary } from './library'
import { taskRecordOf, type TaskRecord } from './model'
import type { WorkflowAgent } from './picks'
import { WorkflowTools, type WorkflowToolsDeps } from './tools'
import { deliveryOf } from './views'

const dirs: string[] = []
const engines: TaskEngine[] = []

afterEach(() => {
  for (const engine of engines.splice(0).reverse()) engine.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Arrow = [name: string, to: string | string[], limit?: number]

/** A workflow from its steps; `!done` and `!dropped` end it, and the first arrow is the usual one. */
function flow(
  steps: Record<string, { arrows: Arrow[]; extra?: string; you?: boolean }>,
  head = '',
): string {
  const text = Object.entries(steps).map(([id, step]) => {
    const outcomes = step.arrows.map(([name, to, limit]) => {
      const where =
        typeof to === 'string' && to.startsWith('!')
          ? `end: ${to.slice(1)}`
          : `to: ${typeof to === 'string' ? to : `[${to.join(', ')}]`}`
      return `      - name: ${name}\n        ${where}\n${limit ? `        limit: ${limit}\n` : ''}`
    })
    return (
      `  - id: ${id}\n    name: ${id.toUpperCase()}\n    prompt: Do ${id}.\n` +
      `${step.you ? '    by: you\n' : ''}${step.extra ? `    ${step.extra}\n` : ''}` +
      `    outcomes:\n${outcomes.join('')}`
    )
  })
  return `format: 1\nname: Flow\n${head}steps:\n${text.join('')}`
}

/** plan, build, a review that may send back once, then ship. */
const LINE = flow({
  plan: { arrows: [['Done', 'build']] },
  build: { arrows: [['Done', 'check']] },
  check: {
    arrows: [
      ['Pass', 'ship'],
      ['Fail', 'build', 1],
    ],
  },
  ship: { arrows: [['Done', '!done']] },
})

/** Two branches that join in a review before the last step. */
const BRANCHES = flow({
  split: { arrows: [['Done', ['front', 'back']]] },
  front: { arrows: [['Done', 'join']] },
  back: { arrows: [['Done', 'join']] },
  join: {
    arrows: [
      ['Pass', 'ship'],
      ['Fail', 'split', 1],
    ],
  },
  ship: { arrows: [['Done', '!done']] },
})

const REMOTE = `format: 2
name: Remote
steps:
  - id: work
    name: Work
    prompt: Work there.
    next: after
    options:
      host: mac-mini
      project: /remote/repo
  - id: after
    name: After
    prompt: Go on here.
    next: done
`

function agent(id: AgentId, extra: Partial<WorkflowAgent> = {}): WorkflowAgent {
  return {
    id,
    name: id,
    harness: id.startsWith('codex') ? 'codex' : 'claude-code',
    disabled: false,
    missing: false,
    account: { kind: 'account', label: 'Plan' },
    apiKey: false,
    kettu: true,
    models: [{ value: 'opus', name: 'opus', note: null, efforts: [] }],
    efforts: null,
    limits: () => [],
    skills: new Set(),
    mcp: new Set(),
    ...extra,
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve))
}

interface Options {
  workflow: string
  store?: Map<string, TaskRecord>
  hold?: boolean
  agents?: () => WorkflowAgent[]
  defaultStepAgent?: WorkflowDefaultStepAgent
  merge?: (branch: string) => MergeResult
  remoteCall?: (call: HostBridgeCall) => HostBridgeAnswer
  workingLimit?: number | (() => number)
}

async function open(options: Options) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-flow-changes-'))
  dirs.push(dir)
  const data = emptyWorkflowsFile()
  const library = new WorkflowLibrary({
    dir,
    file: { load: async () => data, save: () => {}, flush: async () => {} },
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log: () => {},
  })
  await library.load()
  const entry = await library.add({ kind: 'file', name: 'flow.yaml', text: options.workflow })
  await library.approve(entry.id, entry.hash)

  const store = options.store ?? new Map<string, TaskRecord>()
  const created: TaskStepStart[] = []
  const sent: { sessionId: string; text: string }[] = []
  const cancelled: string[] = []
  const merges: string[] = []
  const aborted: string[] = []
  const uncommitted = new Map<string, string[]>()
  const merging = new Set<string>()
  const conflicts = new Map<string, string[]>()
  const ended: TaskView[] = []
  const answered: boolean[] = []
  const sessions = new Set(
    [...store.values()].flatMap((task) => task.rounds.flatMap((r) => r.sessionId ?? [])),
  )
  let made = store.size === 0 ? 0 : 100
  let ids = store.size === 0 ? 0 : 1_000
  let time = store.size === 0 ? 1_000 : 9_000
  const branchOf = (record: { branch: string }) => record.branch
  const deps: TaskEngineDeps = {
    store: {
      put: async (task) => {
        // As the database does, so a field its reader does not take fails here.
        const read = taskRecordOf(JSON.parse(JSON.stringify(task)))
        if (!read) throw new Error('The stored task does not read')
        store.set(task.id, read)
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
        const id = `s${++made}`
        created.push(params)
        sessions.add(id)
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
      delete: async (sessionId) => {
        sessions.delete(sessionId)
      },
      has: (sessionId) => sessions.has(sessionId),
    },
    worktrees: {
      create: async (_project, request) => ({
        path: `/wt/${request.branch ?? 'main'}`,
        branch: request.branch ?? 'task',
        base: request.base,
        baseOid: 'c0ffee',
      }),
      inspect: async () => {
        throw new Error('Not inspected')
      },
      remove: async (target) => ({
        removed: false,
        kept: [
          {
            repo: '/repo',
            path: target.record.path,
            why: 'failed',
            message: branchOf(target.record),
          },
        ],
      }),
    },
    titleTask: async () => null,
    git: {
      isRepo: async () => true,
      head: async () => 'c0ffee',
      uncommitted: async (cwd) => uncommitted.get(cwd) ?? [],
      merging: async (cwd) => merging.has(cwd),
      conflicts: async (cwd) => conflicts.get(cwd) ?? [],
      merge: async (cwd, branch) => {
        merges.push(`${branch} into ${cwd}`)
        const result = options.merge?.(branch) ?? { merged: true, conflicts: [], error: null }
        if (result.conflicts.length > 0) {
          merging.add(cwd)
          conflicts.set(cwd, result.conflicts)
        }
        return result
      },
      abortMerge: async (cwd) => {
        aborted.push(cwd)
        merging.delete(cwd)
        conflicts.delete(cwd)
      },
      contains: async () => false,
      snapshot: async () => 'before',
      changedSince: async () => [],
    },
    documents: {
      written: async () => ({ ok: true, version: 1, title: 'Design' }),
      openComments: async () => [],
    },
    resolveProject: async (value) => value,
    agents: options.agents ?? (() => [agent('claude-code'), agent('codex')]),
    defaultStepAgent: () => options.defaultStepAgent ?? { mode: 'session' },
    optionsOf: (pick): Record<string, string> => (pick.model ? { model: pick.model } : {}),
    pickOf: (agentId, values) => ({
      agentId,
      model: typeof values.model === 'string' ? values.model : 'opus',
      effort: null,
    }),
    events: {
      changed: () => {},
      removed: () => {},
      attention: () => {},
      ended: (view, _written, told) => {
        ended.push(view)
        answered.push(told)
      },
    },
    ...(options.remoteCall
      ? {
          remote: {
            selfHostId: () => 'host-self',
            selfHostName: () => 'This Mac',
            call: async (call: HostBridgeCall) => options.remoteCall!(call),
            onEventsNeeded: () => {},
          },
        }
      : {}),
    ...(options.workingLimit !== undefined
      ? {
          workingLimit: () =>
            typeof options.workingLimit === 'function'
              ? options.workingLimit()
              : options.workingLimit!,
        }
      : {}),
    exists: async () => true,
    log: () => {},
    now: () => ++time,
    random: () => (++ids).toString(16).padStart(12, '0'),
  }
  const engine = new TaskEngine(deps)
  engines.push(engine)
  await engine.load({ hold: options.hold })
  await settle()

  let taskId = [...store.keys()][0] ?? ''
  const view = () => engine.get(taskId)
  const round = (stepId: string) => view().rounds.findLast((r) => r.stepId === stepId)
  const step = (stepId: string) => view().steps.find((s) => s.id === stepId)!
  const settled = async <T>(run: Promise<T>): Promise<T> => {
    try {
      return await run
    } finally {
      await settle()
    }
  }
  const report = async (stepId: string, outcome: string | null = null, note = `Did ${stepId}.`) => {
    const sessionId = round(stepId)?.sessionId
    if (!sessionId) throw new Error(`No session for ${stepId}`)
    const result = await settled(engine.report(sessionId, { outcome, note, artifactId: null }))
    if (!result.accepted) throw new Error(JSON.stringify(result.checks.filter((c) => !c.ok)))
    return result
  }
  return {
    engine,
    store,
    created,
    sent,
    cancelled,
    merges,
    aborted,
    uncommitted,
    merging,
    conflicts,
    ended,
    answered,
    view,
    round,
    step,
    report,
    settle,
    start: async (extra: Partial<TaskStart> = {}, from?: { sessionId: string }) => {
      const task = await settled(
        engine.start(
          {
            projectPath: '/repo',
            workflowId: entry.id,
            text: 'Add an export button',
            agentId: 'claude-code',
            options: { model: 'opus' },
            ...extra,
          },
          from,
        ),
      )
      taskId = task.id
      return task
    },
    skip: (stepId: string, skip = true) => settled(engine.skipStep(taskId, stepId, skip)),
    finishEarly: () => settled(engine.finishEarly(taskId)),
    /** What a tool tells the agent of the conversation the task started from, asked by the user. */
    tool: async (name: string, input: object = {}) => {
      const tools = new WorkflowTools({
        library,
        tasks: {
          list: () => engine.list(),
          get: (id: string) => engine.get(id),
          manage: { startedByUser: () => true, engine: () => engine },
        },
        isStep: () => false,
      } as unknown as WorkflowToolsDeps)
      const caller = { sessionId: 'source', project: '/repo' }
      const out = await settled(tools.call(caller, name, { task_id: taskId, ...input }))
      return out.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    },
    /** What its agent is told once it ended. */
    told: () => {
      const view = ended.at(-1)!
      const last = selectFinalTaskRounds(view).map((r) => ({
        round: r,
        stepName: r.stepId,
        agentName: null,
        latestReply: null,
      }))
      return formatWorkflowCompletionReport(view, last)
    },
    change: (stepId: string, outcome: string, note: string | null = null) =>
      settled(engine.changeOutcome(taskId, stepId, outcome, note)),
    record: () => store.get(taskId)!,
    /** Which steps had a session made for them, in order. */
    ran: () => created.map((params) => params.task.stepId),
    states: () =>
      Object.fromEntries(view().steps.map((s) => [s.id, s.state])) as Record<string, StepState>,
    again: (hold = false) => open({ ...options, store, hold }),
  }
}

type Harness = Awaited<ReturnType<typeof open>>

/** The task with both branches done and the join at work. */
async function atJoin(options: Partial<Options> = {}): Promise<Harness> {
  const h = await open({ workflow: BRANCHES, ...options })
  await h.start()
  await h.report('split')
  await h.report('front')
  await h.report('back')
  return h
}

describe('leaving a step out', () => {
  it('only marks a step not reached, and passes through it without a round', async () => {
    const h = await open({ workflow: LINE })
    await h.start({ maxRounds: 3 })
    await h.skip('build')
    expect(h.step('build')).toMatchObject({ skipped: true, state: 'not_reached', rounds: 0 })
    expect(h.round('plan')!.state).toBe('working')

    const result = await h.report('plan')
    // Its agent hears what starts now, not the step nobody does.
    expect(result.next).toEqual({ kind: 'start', steps: ['check'] })
    expect(h.ran()).toEqual(['plan', 'check'])
    expect(h.step('build')).toMatchObject({ skipped: true, state: 'not_reached', rounds: 0 })
    expect(h.view().waiting).toEqual([])
    expect(h.view().arrows).toContainEqual(expect.objectContaining({ from: 'build', taken: 1 }))
    // Two rounds so far, so a third still fits the limit of three.
    await h.report('check', 'Pass')
    expect(h.round('ship')!.state).toBe('working')
    expect(h.view().circuitBreaker?.tripped).toBeNull()
  })

  it('tells the later steps that the user left it out', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.skip('build')
    await h.report('plan')
    const prompt = h.created.at(-1)!.prompt
    expect(prompt).toContain('BUILD: left out by the user')
    expect(prompt).toContain('Do not do its work yourself')
  })

  it('passes several in a row at once', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.skip('check')
    await h.skip('build')
    await h.report('plan')
    expect(h.ran()).toEqual(['plan', 'ship'])
    await h.report('ship')
    expect(h.view().status).toBe('done')
    expect(endedBody('Line', h.view().steps)).toBe('Line · 2 steps')
  })

  it('stops a step at work and goes on in its folder', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.report('plan')
    const session = h.round('build')!.sessionId!
    h.uncommitted.set('/wt/main', ['src/half-done.ts'])
    await h.skip('build')
    expect(h.cancelled).toEqual([session])
    expect(h.round('build')!.state).toBe('stopped')
    expect(h.step('build').state).toBe('not_reached')
    expect(h.round('check')).toMatchObject({ state: 'working', branch: 'task' })
    // The stopped session has no say any more.
    const late = await h.engine.report(session, { outcome: null, note: 'Late', artifactId: null })
    expect(late.accepted).toBe(false)
  })

  it('stops a step held by the user, one that asks and one that is stuck', async () => {
    for (const reach of ['held', 'asks', 'stuck'] as const) {
      const h = await open({ workflow: LINE })
      await h.start()
      await h.report('plan')
      const session = h.round('build')!.sessionId!
      if (reach === 'held') {
        h.engine.turnEnded(session, { byUser: true, cancelled: true, cancelledByUser: true })
      } else if (reach === 'asks') {
        await h.engine.report(session, {
          outcome: null,
          note: null,
          artifactId: null,
          question: 'Which one?',
        })
      } else {
        h.engine.turnEnded(session, { byUser: false, error: 'stream disconnected' })
      }
      await h.settle()
      await h.skip('build')
      expect(h.round('build')!.state, reach).toBe('stopped')
      expect(h.round('check')!.state, reach).toBe('working')
      expect(h.view().needs, reach).toEqual([])
    }
  })

  it('passes a review and a step of the user', async () => {
    const h = await open({
      workflow: flow({
        design: { arrows: [['Done', 'agree']], extra: 'you_review: true' },
        agree: {
          arrows: [
            ['Yes', 'build'],
            ['No', '!dropped'],
          ],
          you: true,
        },
        build: { arrows: [['Done', '!done']] },
      }),
    })
    await h.start()
    await h.report('design')
    expect(h.round('design')!.state).toBe('reviewing')
    await h.skip('design')
    expect(h.round('agree')!.state).toBe('person')
    await h.skip('agree')
    expect(h.round('build')!.state).toBe('working')
    expect(h.view().needs).toEqual([])
  })

  it('passes a queued step and one that nobody can do yet', async () => {
    const queued = await open({ workflow: BRANCHES, workingLimit: 1 })
    await queued.start()
    await queued.report('split')
    expect(queued.round('back')!.state).toBe('queued')
    await queued.skip('back')
    expect(queued.ran()).toEqual(['split', 'front'])
    expect(queued.step('back')).toMatchObject({ skipped: true, state: 'not_reached', rounds: 0 })
    expect(queued.view().waiting.map((w) => w.stepId)).toEqual(['join'])

    let missing = false
    const blocked = await open({
      workflow: LINE,
      agents: () => [agent('claude-code'), agent('codex', { missing })],
    })
    await blocked.start({ pins: { build: { agentId: 'codex', model: 'opus', effort: null } } })
    missing = true
    await blocked.report('plan')
    expect(blocked.view().waiting[0]!.blocked?.kind).toBe('unusable')
    await blocked.skip('build')
    expect(blocked.round('check')!.state).toBe('working')
  })

  it('refuses a step that is done, until the flow comes to it again', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.report('plan')
    await h.report('build')
    await expect(h.skip('build')).rejects.toMatchObject({ code: 'conflict' })
    expect(h.step('build').skipped).toBeUndefined()
    await h.report('check', 'Fail', 'Fix it')
    await h.report('build')
    await h.report('check', 'Pass')
    await expect(h.skip('check')).rejects.toMatchObject({ code: 'conflict' })
  })

  it('refuses a step with more than one way on, the only step left and an ended task', async () => {
    const h = await open({
      workflow: flow({
        pick: {
          arrows: [
            ['Left', 'left'],
            ['Right', 'right'],
          ],
        },
        left: { arrows: [['Done', '!done']] },
        right: { arrows: [['Done', '!done']] },
      }),
    })
    await h.start()
    await expect(h.skip('pick')).rejects.toMatchObject({ code: 'conflict' })
    await expect(h.skip('nowhere')).rejects.toMatchObject({ code: 'not_found' })
    await h.report('pick', 'Left')
    await h.report('left')
    await expect(h.skip('right')).rejects.toMatchObject({ code: 'conflict' })
  })

  it('refuses to join branches in one skipped step and split them in the next', async () => {
    const h = await open({
      workflow: flow({
        split: { arrows: [['Done', ['a', 'b']]] },
        a: { arrows: [['Done', 'join']] },
        b: { arrows: [['Done', 'join']] },
        join: { arrows: [['Done', 'again']] },
        again: { arrows: [['Done', ['c', 'd']]] },
        c: { arrows: [['Done', '!done']] },
        d: { arrows: [['Done', '!done']] },
      }),
    })
    await h.start()
    await h.skip('join')
    await expect(h.skip('again')).rejects.toMatchObject({ code: 'conflict' })
  })

  it('hands the branches of a skipped join to the next step to merge', async () => {
    const h = await open({ workflow: BRANCHES })
    await h.start()
    await h.report('split')
    await h.report('front')
    await h.skip('join')
    // The other branch is not there yet.
    expect(h.ran()).toEqual(['split', 'front', 'back'])
    await h.report('back')
    expect(h.ran()).toEqual(['split', 'front', 'back', 'ship'])
    expect(h.round('ship')!.branch).toBe('task')
    expect(h.merges).toEqual(['task-front into /wt/main', 'task-back into /wt/main'])
  })

  it('splits after a skipped step as the step would have', async () => {
    const h = await open({ workflow: BRANCHES })
    await h.start()
    await h.skip('split')
    expect(h.round('front')).toMatchObject({ state: 'working', branch: 'task-front' })
    expect(h.round('back')).toMatchObject({ state: 'working', branch: 'task-back' })
    await h.report('front')
    await h.report('back')
    expect(h.merges).toEqual(['task-front into /wt/main', 'task-back into /wt/main'])
  })

  it('ends the task after a skipped last step, merging what is left to merge', async () => {
    const h = await atJoin()
    await h.report('join', 'Pass')
    await h.skip('ship')
    expect(h.view()).toMatchObject({ status: 'done', end: 'done' })
    expect(h.view().endedEarly).toBeUndefined()

    const branches = await open({ workflow: BRANCHES })
    await branches.start()
    await branches.skip('join')
    await branches.skip('ship')
    await branches.report('split')
    await branches.report('front')
    const last = await branches.report('back')
    expect(last.next).toEqual({ kind: 'end', end: 'done' })
    expect(branches.view().status).toBe('done')
    expect(branches.merges).toEqual(['task-front into /wt/main', 'task-back into /wt/main'])
  })

  it('waits for the user when the end of a skipped last step does not merge', async () => {
    let clash = true
    const h = await open({
      workflow: BRANCHES,
      merge: (branch) =>
        clash && branch === 'task-back'
          ? { merged: false, conflicts: ['app.ts'], error: null }
          : { merged: true, conflicts: [], error: null },
    })
    await h.start()
    await h.skip('join')
    await h.skip('ship')
    await h.report('split')
    await h.report('front')
    await h.report('back')
    expect(h.view().status).toBe('running')
    expect(h.view().needs).toEqual([
      { kind: 'end_merge', stepId: 'ship', conflicts: ['app.ts'], error: null },
    ])
    expect(h.step('ship').state).toBe('error')

    clash = false
    h.merging.clear()
    h.conflicts.clear()
    await h.engine.retry(h.view().id, 'ship', null)
    expect(h.view().status).toBe('done')
  })

  it('leaves the first steps out of the start, and the tray does the first one left', async () => {
    const h = await open({ workflow: LINE, defaultStepAgent: { mode: 'auto' } })
    const task = await h.start({ skip: ['plan'] })
    expect(h.ran()).toEqual(['build'])
    expect(h.round('build')).toMatchObject({
      pickedBy: { kind: 'first' },
      by: { agentId: 'claude-code' },
    })
    expect(task.steps[0]).toMatchObject({ skipped: true, state: 'not_reached' })

    await expect(h.start({ skip: ['nowhere'] })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(h.start({ skip: ['plan', 'build', 'check', 'ship'] })).rejects.toMatchObject({
      code: 'conflict',
    })
  })

  it('refuses while a branch about to be merged has files that are not committed', async () => {
    const h = await open({ workflow: BRANCHES })
    await h.start()
    await h.report('split')
    h.uncommitted.set('/wt/task-front', ['a.ts', 'b.ts'])
    const refused = h.skip('front')
    await expect(refused).rejects.toMatchObject({ code: 'conflict' })
    await expect(refused).rejects.toThrow(/2/)
    expect(h.round('front')!.state).toBe('working')
    expect(h.cancelled).toEqual([])
    expect(h.step('front').skipped).toBeUndefined()

    h.uncommitted.delete('/wt/task-front')
    await h.skip('front')
    expect(h.round('front')!.state).toBe('stopped')
    // As far as the step had committed, its branch is still merged.
    await h.report('back')
    expect(h.merges).toEqual(['task-front into /wt/main', 'task-back into /wt/main'])
  })

  it('lets an agent pick for the step behind a skipped one, and picks itself where none did', async () => {
    const h = await open({ workflow: LINE, defaultStepAgent: { mode: 'auto' } })
    await h.start()
    await h.skip('build')
    const result = await h.report('plan')
    expect(result.next).toEqual({ kind: 'pick', steps: ['check'] })
    const pick = {
      step: 'check',
      agent: 'codex',
      model: 'opus',
      effort: null,
      reason: 'Other eyes',
    }
    await h.engine.pick(h.round('plan')!.sessionId!, [pick])
    await h.settle()
    expect(h.round('check')!.by).toMatchObject({ agentId: 'codex' })

    // Its report was in and it owed a pick for a step that is left out now.
    const late = await open({ workflow: LINE, defaultStepAgent: { mode: 'auto' } })
    await late.start()
    await late.report('plan')
    expect(late.round('plan')!.state).toBe('picking')
    await late.skip('build')
    expect(late.round('plan')!.state).toBe('done')
    expect(late.round('check')!.state).toBe('working')
  })

  it('keeps its marks over a restart and carries on a skip that was not through', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.skip('build')
    const again = await h.again()
    expect(again.step('build').skipped).toBe(true)
    await again.report('plan')
    expect(again.ran()).toEqual(['check'])

    // Stopped between marking the step and passing it.
    const record = again.record()
    record.rounds = record.rounds.filter((r) => r.stepId === 'plan')
    record.waiting = [
      {
        stepId: 'build',
        since: 1,
        arrivals: ['main'],
        sentBack: null,
        retryNote: null,
        blocked: null,
        picker: null,
      },
    ]
    delete record.passed
    const held = await again.again(true)
    // Paused with the host, the step after it waits for the user and not the one left out.
    expect(held.ran()).toEqual([])
    expect(held.view().waiting.map((w) => w.stepId)).toEqual(['check'])
    await held.engine.retry(held.view().id, 'check', null)
    await held.settle()
    expect(held.ran()).toEqual(['check'])
  })

  it('stops the session of a step on another computer, or notes that it must still stop', async () => {
    const calls: string[] = []
    let online = true
    const h = await open({
      workflow: REMOTE,
      remoteCall: (call) => {
        calls.push(call.kind)
        if (call.kind === 'list_targets') return target()
        if (call.kind === 'create_session') {
          return {
            ok: true,
            data: { id: 'remote-1', status: 'running', projectPath: '/remote/repo' },
          }
        }
        if (call.kind === 'stop_session' && !online) {
          return { ok: false, code: 'offline', message: 'Offline' }
        }
        return { ok: true, data: null }
      },
    })
    await h.start()
    expect(h.round('work')).toMatchObject({ state: 'working', hostId: 'host-mini' })
    online = false
    await h.skip('work')
    expect(calls).toContain('stop_session')
    expect(h.view().pendingRemoteStops).toMatchObject([{ sessionId: 'remote-1', stepId: 'work' }])
    expect(h.round('after')).toMatchObject({ state: 'working' })

    // Taken in again, the round is the user's and its session still has to stop.
    await h.skip('work', false)
    expect(h.round('work')).toMatchObject({ state: 'working', heldByUser: 'stopped' })
    expect(h.view().pendingRemoteStops).toHaveLength(1)
  })
})

function target(): HostBridgeAnswer {
  return {
    ok: true,
    data: [
      {
        hostId: 'host-mini',
        name: 'mac-mini',
        platform: 'darwin',
        online: true,
        self: false,
        projects: [{ path: '/remote/repo', name: 'repo' }],
        agents: [
          {
            id: 'claude-code',
            name: 'Claude Code',
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            ready: true,
            status: 'ready',
            mcp: true,
          },
        ],
        load: null,
      },
    ],
  }
}

describe('taking a step in again', () => {
  it('takes the mark off a step not reached', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.skip('build')
    await h.skip('build', false)
    expect(h.step('build').skipped).toBeUndefined()
    await h.report('plan')
    expect(h.ran()).toEqual(['plan', 'build'])
  })

  it('goes back to the round it cut short, held by the user', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.report('plan')
    const cut = h.round('build')!
    await h.skip('build')
    const check = h.round('check')!
    const sent = h.sent.length
    await h.skip('build', false)
    expect(h.cancelled).toEqual([cut.sessionId, check.sessionId])
    expect(h.round('check')!.state).toBe('stopped')
    expect(h.round('build')).toMatchObject({
      id: cut.id,
      state: 'working',
      heldByUser: 'stopped',
      endedAt: null,
    })
    expect(h.step('build')).toMatchObject({ rounds: 1, heldByUser: 'stopped' })
    expect(h.view().arrows).not.toContainEqual(expect.objectContaining({ from: 'build', taken: 1 }))
    expect(h.sent).toHaveLength(sent)

    // The cancelled turn ends only now, which changes nothing.
    h.engine.turnEnded(cut.sessionId!, { byUser: false, cancelled: true })
    await h.settle()
    expect(h.round('build')!.heldByUser).toBe('stopped')

    await h.engine.retry(h.view().id, 'build', 'Go on')
    expect(h.sent.at(-1)).toMatchObject({ sessionId: cut.sessionId })
    await h.report('build')
    expect(h.round('check')).toMatchObject({ state: 'working', n: 2 })
  })

  it('goes back to a stuck round and to one of the user as they were', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.report('plan')
    h.engine.turnEnded(h.round('build')!.sessionId!, { byUser: false, error: 'gone' })
    await h.settle()
    await h.skip('build')
    await h.skip('build', false)
    expect(h.round('build')).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report', detail: 'gone' },
    })

    const person = await open({
      workflow: flow({
        ask: {
          arrows: [
            ['Yes', 'build'],
            ['No', '!dropped'],
          ],
          you: true,
        },
        build: { arrows: [['Done', '!done']] },
      }),
    })
    await person.start()
    await person.skip('ask')
    await person.skip('ask', false)
    expect(person.round('build')!.state).toBe('stopped')
    expect(person.view().needs).toMatchObject([{ kind: 'person', stepId: 'ask' }])
  })

  it('does a step from the start that nobody had begun, also after a restart', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.skip('build')
    await h.report('plan')
    const again = await h.again()
    await again.skip('build', false)
    expect(again.round('check')!.state).toBe('stopped')
    expect(again.round('build')).toMatchObject({ state: 'working', n: 1 })
    expect(again.ran()).toEqual(['build'])
  })

  it('does it anew when its session is gone', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.report('plan')
    const cut = h.round('build')!
    await h.skip('build')
    await h.engine['deps'].sessions.delete(cut.sessionId!)
    await h.skip('build', false)
    expect(h.round('build')).toMatchObject({ state: 'working', n: 2 })
    expect(h.round('build')!.sessionId).not.toBe(cut.sessionId)
  })

  it('keeps the other branch when the branches had joined already', async () => {
    const h = await open({ workflow: BRANCHES })
    await h.start()
    await h.report('split')
    await h.report('back')
    await h.skip('front')
    expect(h.round('join')!.state).toBe('working')
    await h.skip('front', false)
    expect(h.round('join')!.state).toBe('stopped')
    expect(h.round('front')).toMatchObject({ state: 'working', heldByUser: 'stopped' })
    // Its branch is merged once more, into the folder that has the other one's work.
    const merged = h.merges.length
    await h.report('front')
    expect(h.round('join')).toMatchObject({ state: 'working', branch: 'task' })
    expect(h.merges.slice(merged)).toEqual(['task-front into /wt/main'])
    expect(h.round('back')!.state).toBe('done')
    expect(h.ran().filter((id) => id === 'back')).toHaveLength(1)
  })

  it('takes in a skipped join with the branches it was left out for', async () => {
    const h = await open({ workflow: BRANCHES })
    await h.start()
    await h.skip('join')
    await h.report('split')
    await h.report('front')
    await h.report('back')
    expect(h.round('ship')!.state).toBe('working')
    await h.skip('join', false)
    expect(h.round('ship')!.state).toBe('stopped')
    expect(h.round('join')).toMatchObject({ state: 'working', branch: 'task' })
    await h.report('join', 'Pass')
    expect(h.round('ship')).toMatchObject({ state: 'working', n: 2 })
  })

  it('refuses once the task has ended', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.skip('build')
    await h.skip('check')
    await h.report('plan')
    await h.report('ship')
    await expect(h.skip('build', false)).rejects.toMatchObject({ code: 'conflict' })
  })

  it('does a skipped step the user starts over', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.skip('build')
    await h.report('plan')
    await h.engine.retriggerStep(h.view().id, { stepId: 'build', text: 'Do it after all' })
    await h.settle()
    expect(h.step('build').skipped).toBeUndefined()
    expect(h.round('build')!.state).toBe('working')
    expect(h.round('check')!.state).toBe('stopped')
  })
})

describe('ending a task early', () => {
  it('ends it as done with the rest not done, and delivers it', async () => {
    const h = await open({ workflow: LINE })
    await h.start({}, { sessionId: 'source' })
    await expect(h.finishEarly()).rejects.toMatchObject({ code: 'conflict' })
    await h.report('plan', null, 'Wrote **the plan**. It has two parts. They are small.')
    const session = h.round('build')!.sessionId!
    const view = await h.finishEarly()
    expect(view).toMatchObject({ status: 'done', end: 'done', endedEarly: true })
    expect(h.cancelled).toEqual([session])
    expect(h.states()).toEqual({
      plan: 'done',
      build: 'not_reached',
      check: 'not_reached',
      ship: 'not_reached',
    })
    expect(h.ended).toHaveLength(1)
    expect(deliveryOf(h.ended[0]!, null, 5_000)).toMatchObject({ status: 'done', steps: 1 })
    expect(endedBody('Line', view.steps)).toBe('Line · 1 step')
    // How long the workflow takes is not told by a task that was cut short.
    expect(h.engine.pastRuns(view.workflowId).runs).toBe(0)
    await expect(h.finishEarly()).rejects.toMatchObject({ code: 'conflict' })
    expect((await h.again()).view().endedEarly).toBe(true)
  })

  it('goes on when a step is started over', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.report('plan')
    await h.finishEarly()
    await h.engine.retriggerStep(h.view().id, { stepId: 'build' })
    await h.settle()
    expect(h.view().status).toBe('running')
    expect(h.view().endedEarly).toBeUndefined()
    expect(h.view().result).toBeUndefined()
  })

  it('merges the finished branches and leaves the unfinished ones', async () => {
    const h = await open({ workflow: BRANCHES })
    await h.start()
    await h.report('split')
    await h.report('front')
    await h.finishEarly()
    expect(h.merges).toEqual(['task-front into /wt/main'])
    expect(h.view().status).toBe('done')
    expect(h.record().lanes.map((l) => [l.id.split('~')[0], l.state])).toEqual([
      ['main', 'open'],
      ['front', 'merged'],
      ['back', 'abandoned'],
    ])
  })

  it('ends although a branch conflicts, and gives that merge up', async () => {
    const h = await open({
      workflow: BRANCHES,
      merge: (branch) =>
        branch === 'task-front'
          ? { merged: false, conflicts: ['app.ts'], error: null }
          : { merged: true, conflicts: [], error: null },
    })
    await h.start()
    await h.report('split')
    await h.report('front')
    await h.report('back')
    // The join works on the conflict; ending gives it up and keeps what does merge.
    expect(h.round('join')!.merge?.conflicts).toEqual(['app.ts'])
    await h.finishEarly()
    expect(h.view().status).toBe('done')
    expect(h.merging.size).toBe(0)
    expect(h.aborted).toEqual(['/wt/main', '/wt/main'])
    expect(h.merges.at(-1)).toBe('task-back into /wt/main')
    expect(h.view().keptWorktrees?.map((kept) => kept.branch)).toContain('task-front')
  })
})

describe('ending a task early with a step that handed in its work', () => {
  const REVIEW = 'you_review: true'
  const REVIEWED = flow({
    plan: { arrows: [['Done', 'build']], extra: REVIEW },
    build: { arrows: [['Done', 'check']], extra: REVIEW },
    check: {
      arrows: [
        ['Pass', 'ship'],
        ['Fail', 'build', 1],
      ],
    },
    ship: { arrows: [['Done', '!done']] },
  })
  const FRONT_REVIEWED = flow({
    split: { arrows: [['Done', ['front', 'back']]] },
    front: { arrows: [['Done', 'join']], extra: REVIEW },
    back: { arrows: [['Done', 'join']] },
    join: { arrows: [['Done', '!done']] },
  })

  const review = async (h: Harness, stepId: string, approve: boolean, note?: string) => {
    await h.engine.review(h.view().id, h.round(stepId)!.id, approve, note ?? null)
    await h.settle()
  }
  const offered = (h: Harness) => canFinishEarly(h.view())
  const lanes = (h: Harness) =>
    Object.fromEntries(h.record().lanes.map((lane) => [lane.id.split('~')[0], lane.state]))

  /** The build has handed in its work, which the user has yet to look at. */
  const inReview = async (options: Partial<Options> = {}, extra: Partial<TaskStart> = {}) => {
    const h = await open({ workflow: REVIEWED, ...options })
    await h.start(extra, { sessionId: 'source' })
    await h.report('plan', null, 'Wrote the plan.')
    await review(h, 'plan', true)
    await h.report('build', null, 'Built the button. It is blue.')
    expect(h.step('build')).toMatchObject({ state: 'needs_you', handedIn: true })
    return h
  }

  it('counts it as done everywhere', async () => {
    const h = await inReview()
    const session = h.round('build')!.sessionId!
    const view = await h.finishEarly()
    expect(h.states()).toMatchObject({ plan: 'done', build: 'done', check: 'not_reached' })
    expect(h.step('build').did).toBe('Built the button')
    expect(h.step('build').handedIn).toBeUndefined()
    expect(h.step('build').stoppedHalfway).toBeUndefined()
    expect(h.cancelled).not.toContain(session)
    expect(view.result).toBe('Built the button. It is blue.')
    expect(view.arrows).toContainEqual(expect.objectContaining({ from: 'build', taken: 1 }))
    expect(endedBody('Flow', view.steps)).toBe('Flow · 2 steps')
    expect(deliveryOf(h.ended[0]!, null, 5_000)).toMatchObject({
      steps: 2,
      result: 'Built the button. It is blue.',
    })
    expect(h.told()).toContain('after 2 finished steps.')
    expect(h.told()).toContain('(build: state=done,')
    expect(h.told()).toContain('Last finished step:\n- build')
    expect(h.told()).not.toContain('halfway')
    expect((await h.again()).states()).toMatchObject({ build: 'done' })
  })

  it('tells the agent that ended it so', async () => {
    const h = await inReview()
    const said = await h.tool('manage_task', { action: 'finish_early' })
    expect(said).toContain('- BUILD (build): done. Built the button')
    expect(said).toContain('Result: Built the button. It is blue.')
    expect(said).not.toContain('halfway')
  })

  it('can end with nothing else done, but not before anything was handed in', async () => {
    const h = await open({ workflow: REVIEWED })
    await h.start()
    expect(offered(h)).toBe(false)
    await expect(h.finishEarly()).rejects.toMatchObject({ code: 'conflict' })
    await h.report('plan', null, 'Wrote the plan.')
    expect(offered(h)).toBe(true)
    await h.finishEarly()
    expect(h.view()).toMatchObject({ status: 'done', result: 'Wrote the plan.' })
    expect(h.step('plan').state).toBe('done')
  })

  it('merges the branch it worked on, and stops the one still at work', async () => {
    const h = await open({ workflow: FRONT_REVIEWED })
    await h.start()
    await h.report('split')
    await h.report('front')
    await h.finishEarly()
    expect(h.merges).toEqual(['task-front into /wt/main'])
    expect(lanes(h)).toEqual({ main: 'open', front: 'merged', back: 'abandoned' })
    expect(h.states()).toMatchObject({ front: 'done', back: 'not_reached' })
    expect(h.step('back').stoppedHalfway).toBe(true)
    // The other branch was cut short, so the task came to no result.
    expect(h.view().result).toBeUndefined()
  })

  it.each(['conflicts', 'files not committed'])('keeps its branch with %s', async (why) => {
    const h = await open({
      workflow: FRONT_REVIEWED,
      merge: () =>
        why === 'conflicts'
          ? { merged: false, conflicts: ['app.ts'], error: null }
          : { merged: true, conflicts: [], error: null },
    })
    await h.start()
    await h.report('split')
    await h.report('front')
    if (why !== 'conflicts') h.uncommitted.set('/wt/task-front', ['app.ts'])
    await h.finishEarly()
    expect(h.view().status).toBe('done')
    expect(h.step('front').state).toBe('done')
    expect(h.merging.size).toBe(0)
    expect(lanes(h)).toMatchObject({ front: 'abandoned' })
    expect(h.view().keptWorktrees?.map((kept) => kept.branch)).toContain('task-front')
  })

  it.each(['at work', 'queued', 'blocked'])(
    'is halfway once it was sent back, with the work on it %s',
    async (how) => {
      let missing = false
      let limit = 5
      const h = await inReview(
        {
          agents: () => [agent('claude-code'), agent('codex', { missing })],
          workingLimit: () => limit,
        },
        { pins: { build: { agentId: 'codex', model: 'opus', effort: null } } },
      )
      if (how === 'queued') limit = 0
      if (how === 'blocked') missing = true
      await review(h, 'build', false, 'Make it green.')
      expect(h.round('build')!.n).toBe(how === 'blocked' ? 1 : 2)
      expect(h.round('build')!.state).toBe(
        how === 'at work' ? 'working' : how === 'queued' ? 'queued' : 'done',
      )
      const said = await h.tool('manage_task', { action: 'finish_early' })
      for (const now of [h, await h.again()]) {
        expect(now.states()).toMatchObject({ plan: 'done', build: 'not_reached' })
        expect(now.step('build').stoppedHalfway).toBe(true)
        expect(now.step('build').did).toBeUndefined()
        expect(now.view().result).toBeUndefined()
      }
      expect(endedBody('Flow', h.view().steps)).toBe('Flow · 1 step')
      expect(said).toContain('- BUILD (build): stopped halfway')
      expect(said).toContain('what it had handed in before does not count')
      expect(said).not.toContain('Built the button')
      expect(h.told()).toContain('Last finished step:\n- plan')
      await expect(h.change('build', 'Done')).rejects.toMatchObject({ code: 'conflict' })
    },
  )

  it('delivers what it handed in, but not what was sent back', async () => {
    const link = {
      kind: 'link' as const,
      title: 'Preview',
      detail: null,
      url: 'https://example.com/preview',
    }
    for (const sentBack of [false, true]) {
      const h = await open({ workflow: REVIEWED })
      await h.start()
      await h.report('plan')
      await review(h, 'plan', true)
      await h.engine.report(h.round('build')!.sessionId!, {
        outcome: null,
        note: 'Built it.',
        artifactId: null,
        deliverables: [link],
      })
      await h.settle()
      if (sentBack) await review(h, 'build', false, 'Make it green.')
      expect(h.view().deliverables).toEqual([link])
      await h.finishEarly()
      expect(h.view().deliverables).toEqual(sentBack ? [] : [link])
    }
  })

  const AUTO = { defaultStepAgent: { mode: 'auto' } } as const
  const pick = (h: Harness, stepId: string, ...steps: string[]) =>
    h.engine.pick(
      h.round(stepId)!.sessionId!,
      steps.map((step) => ({ step, agent: 'codex', model: 'opus', effort: null, reason: 'Fits' })),
    )

  it.each(['still at it', 'stuck at it'])(
    'counts a step as done whose agent picks who goes on, %s',
    async (how) => {
      const h = await open({ workflow: LINE, ...AUTO })
      await h.start({}, { sessionId: 'source' })
      expect(offered(h)).toBe(false)
      await h.report('plan', null, 'Wrote the plan.')
      const session = h.round('plan')!.sessionId!
      if (how === 'stuck at it') {
        // Reminded once, it ended its turn again without a pick.
        for (let i = 0; i < 2; i++) h.engine.turnEnded(session, { byUser: false })
        await h.settle()
        expect(h.round('plan')!.stuck).toMatchObject({ reason: 'no_pick' })
      } else expect(h.round('plan')!.state).toBe('picking')
      expect(offered(h)).toBe(true)

      const view = await h.finishEarly()
      expect(view).toMatchObject({ status: 'done', result: 'Wrote the plan.', needs: [] })
      expect(h.step('plan')).toMatchObject({ state: 'done', did: 'Wrote the plan' })
      expect(h.step('plan').handedIn).toBeUndefined()
      expect(h.round('plan')!.stuck).toBeNull()
      expect(h.told()).toContain('after 1 finished step.')
      expect(h.told()).not.toContain('halfway')

      // Its agent is stopped, and whatever it still sends changes nothing.
      expect(h.cancelled).toEqual([session])
      expect((await pick(h, 'plan', 'build')).accepted).toBe(false)
      const again = { outcome: null, note: 'Wrote it twice.', artifactId: null }
      expect(await h.engine.report(session, again)).toMatchObject({
        accepted: false,
        next: { kind: 'stop' },
      })
      h.engine.turnEnded(session, { byUser: false, cancelled: true })
      await h.settle()
      expect(h.ran()).toEqual(['plan'])
      expect(h.ended).toHaveLength(1)
      expect((await h.again()).view()).toMatchObject({ status: 'done', result: 'Wrote the plan.' })
    },
  )

  it('merges the branch of a step whose agent picks who goes on', async () => {
    const h = await open({ workflow: BRANCHES, ...AUTO })
    await h.start()
    await h.report('split')
    await pick(h, 'split', 'front', 'back')
    await h.settle()
    await h.report('front')
    await h.report('back', null, 'Did the back.')
    expect(h.round('back')!.state).toBe('picking')
    await h.finishEarly()
    expect(h.merges).toEqual(['task-front into /wt/main', 'task-back into /wt/main'])
    expect(lanes(h)).toEqual({ main: 'open', front: 'merged', back: 'merged' })
    expect(h.view().result).toBe('Did the back.')
  })

  it('counts a review as done that sent the work back as often as it may', async () => {
    const h = await open({ workflow: LINE })
    await h.start({}, { sessionId: 'source' })
    await h.report('plan')
    await h.report('build')
    await h.report('check', 'Fail', 'It is green.')
    await h.report('build', null, 'Made it blue.')
    await h.report('check', 'Fail', 'It is too blue. Try a lighter one.')
    const session = h.round('check')!.sessionId!
    expect(h.round('check')!.stuck).toMatchObject({ reason: 'send_back_limit' })
    expect(h.step('check').handedIn).toBe(true)

    await h.finishEarly()
    for (const now of [h, await h.again()]) {
      expect(now.states()).toEqual({
        plan: 'done',
        build: 'done',
        check: 'done',
        ship: 'not_reached',
      })
      expect(now.round('check')).toMatchObject({ outcome: 'Fail', stuck: null })
      expect(now.step('check').did).toBe('It is too blue')
      // What it would have sent back was not begun again, so it stays as it was handed in.
      expect(now.step('build').did).toBe('Made it blue')
      expect(now.step('build').stoppedHalfway).toBeUndefined()
      expect(now.view()).toMatchObject({ result: 'It is too blue. Try a lighter one.', needs: [] })
    }
    expect(h.cancelled).not.toContain(session)
    expect(h.told()).toContain('after 3 finished steps.')
    expect(h.told()).toContain('Last finished step:\n- check')
    expect(h.told()).not.toContain('halfway')

    // Its outcome can be chosen anew like that of any finished step.
    await h.change('check', 'Pass')
    expect(h.round('ship')!.state).toBe('working')
    expect(h.view().arrows).toContainEqual(
      expect.objectContaining({ from: 'check', outcome: 'Fail', taken: 1 }),
    )
  })

  it('merges the branch of a review that sent the work back as often as it may', async () => {
    const h = await open({
      workflow: flow({
        split: { arrows: [['Done', ['front', 'back']]] },
        front: { arrows: [['Done', 'look']] },
        look: {
          arrows: [
            ['Pass', 'join'],
            ['Fail', 'front', 1],
          ],
        },
        back: { arrows: [['Done', 'join']] },
        join: { arrows: [['Done', '!done']] },
      }),
    })
    await h.start()
    await h.report('split')
    await h.report('front')
    await h.report('look', 'Fail')
    await h.report('front')
    await h.report('look', 'Fail')
    expect(h.round('look')!.state).toBe('stuck')
    await h.finishEarly()
    expect(h.merges).toEqual(['task-front into /wt/main'])
    expect(lanes(h)).toEqual({ main: 'open', front: 'merged', back: 'abandoned' })
    expect(h.states()).toMatchObject({ front: 'done', look: 'done', back: 'not_reached' })
  })

  it('is stopped with the workflow while its agent picks', async () => {
    const h = await open({ workflow: LINE, ...AUTO })
    await h.start()
    await h.report('plan')
    await h.engine.cancel(h.view().id)
    expect(h.states()).toMatchObject({ plan: 'not_reached' })
    expect(h.view().status).toBe('cancelled')
  })

  it('needs another step that is done while the only one is done again', async () => {
    const h = await open({ workflow: REVIEWED })
    await h.start()
    await h.report('plan')
    await review(h, 'plan', false, 'Too long.')
    expect(offered(h)).toBe(false)
    await expect(h.finishEarly()).rejects.toMatchObject({ code: 'conflict' })
    expect(h.round('plan')!.state).toBe('working')
    await h.report('plan', null, 'Wrote a shorter plan.')
    await h.finishEarly()
    expect(h.view().result).toBe('Wrote a shorter plan.')
  })

  it('leaves the branch of a step that was sent back', async () => {
    let limit = 5
    const h = await open({ workflow: FRONT_REVIEWED, workingLimit: () => limit })
    await h.start()
    await h.report('split')
    await h.report('front')
    limit = 1
    await review(h, 'front', false, 'Make it green.')
    expect(h.round('front')!.state).toBe('queued')
    await h.finishEarly()
    expect(h.merges).toEqual([])
    expect(lanes(h)).toMatchObject({ front: 'abandoned' })
  })

  it('stays halfway when it asked something midway', async () => {
    const h = await open({ workflow: REVIEWED })
    await h.start()
    await h.report('plan')
    await review(h, 'plan', true)
    h.engine.waiting(h.round('build')!.sessionId!, true)
    await h.settle()
    expect(h.step('build').state).toBe('needs_you')
    expect(h.step('build').handedIn).toBeUndefined()
    await h.finishEarly()
    expect(h.step('build')).toMatchObject({ state: 'not_reached', stoppedHalfway: true })
  })

  it('stops with the workflow as before', async () => {
    const h = await inReview()
    await h.engine.cancel(h.view().id)
    expect(h.view().status).toBe('cancelled')
    expect(h.states()).toMatchObject({ plan: 'done', build: 'not_reached' })
    expect(h.step('build').stoppedHalfway).toBeUndefined()
    expect(h.view().result).toBeUndefined()
  })
})

describe('a step stopped before it was done', () => {
  const HALFWAY =
    '"BUILD" was stopped halfway, before it handed anything in. What it had changed by then ' +
    "stayed in the task's folder (/wt/main), uncommitted."

  it.each(['at work', 'held by the user', 'stuck'])(
    'is told as halfway when the task is ended early with it %s',
    async (how) => {
      const h = await open({ workflow: LINE })
      await h.start({}, { sessionId: 'source' })
      await h.report('plan', null, 'Wrote the plan.')
      const session = h.round('build')!.sessionId!
      if (how === 'held by the user') {
        h.engine.turnEnded(session, { byUser: true, cancelled: true, cancelledByUser: true })
      } else if (how === 'stuck') {
        h.engine.turnEnded(session, { byUser: false, error: 'stream disconnected' })
      }
      await h.settle()
      expect(h.step('build').stoppedHalfway).toBeUndefined()
      await h.finishEarly()

      expect(h.step('build')).toMatchObject({ state: 'not_reached', stoppedHalfway: true })
      expect(h.step('check').stoppedHalfway).toBeUndefined()
      // What the plan said is not what came of the task.
      expect(h.view().result).toBeUndefined()
      expect(deliveryOf(h.ended[0]!, null, 5_000).result).toBeUndefined()

      const told = h.told()
      expect(told).toContain('after 1 finished step.')
      expect(told).toContain('(build: state=stopped halfway,')
      expect(told).toContain('(check: state=not_reached,')
      expect(told).toContain(HALFWAY)
      expect(told).toContain('Last finished step:\n- plan')
      const task = await h.tool('get_task')
      expect(task).toContain('(build: state=stopped_halfway,')
      expect(task).toContain(HALFWAY)
      expect((await h.again()).step('build').stoppedHalfway).toBe(true)
    },
  )

  it('is halfway on a branch that got stuck before the other one was done', async () => {
    const h = await open({ workflow: BRANCHES })
    await h.start()
    await h.report('split')
    h.engine.turnEnded(h.round('front')!.sessionId!, { byUser: false, error: 'disconnected' })
    await h.settle()
    await h.report('back')
    await h.finishEarly()
    expect(h.step('front').stoppedHalfway).toBe(true)
    expect(h.view().result).toBeUndefined()
  })

  it('was not begun by an agent that only waited for its turn', async () => {
    let missing = false
    const h = await open({
      workflow: LINE,
      agents: () => [agent('claude-code'), agent('codex', { missing })],
    })
    await h.start(
      { pins: { build: { agentId: 'codex', model: 'opus', effort: null } } },
      { sessionId: 'source' },
    )
    missing = true
    await h.report('plan', null, 'Wrote the plan.')
    expect(h.round('build')).toBeUndefined()
    await h.finishEarly()
    expect(h.step('build').stoppedHalfway).toBeUndefined()
    expect(h.view().result).toBe('Wrote the plan.')
    expect(h.told()).not.toContain('halfway')

    const queued = await open({ workflow: BRANCHES, workingLimit: 1 })
    await queued.start()
    await queued.report('split')
    expect(queued.round('back')!.state).toBe('queued')
    await queued.finishEarly()
    expect(queued.step('front').stoppedHalfway).toBe(true)
    expect(queued.step('back').stoppedHalfway).toBeUndefined()
  })

  it('is told as halfway when the user leaves it out, until it is taken in again', async () => {
    const h = await open({ workflow: LINE })
    await h.start({}, { sessionId: 'source' })
    await h.report('plan')
    const said = await h.tool('manage_task', { action: 'skip_step', step_id: 'build' })
    expect(said).toContain('- BUILD (build): left out by the user, stopped halfway')
    expect(said).toContain(HALFWAY)
    await h.skip('build', false)
    expect(h.step('build').stoppedHalfway).toBeUndefined()
    await h.skip('build')
    await h.report('check', 'Pass')
    await h.report('ship', null, 'Shipped it.')
    // The task went on to its end without it.
    expect(h.view().result).toBe('Shipped it.')
    expect(h.told()).toContain('(build: state=left out by the user, stopped halfway,')
    expect(h.told()).toContain('Final step result:\n- ship')
  })

  it('is told as halfway when the workflow is stopped', async () => {
    const h = await open({ workflow: LINE })
    await h.start({}, { sessionId: 'source' })
    await h.report('plan')
    const said = await h.tool('manage_task', { action: 'stop' })
    expect(said).toContain('- BUILD (build): stopped halfway')
    expect(said).toContain('- CHECK (check): not done')
    expect(said).toContain(HALFWAY)
  })
})

describe('who is told that a task ended', () => {
  const begin = async (): Promise<Harness> => {
    const h = await open({ workflow: LINE })
    await h.start({}, { sessionId: 'source' })
    await h.report('plan', null, 'Wrote the plan.')
    return h
  }

  it('answers an agent that ended it itself, which needs no report then', async () => {
    const early = await begin()
    const said = await early.tool('manage_task', { action: 'finish_early' })
    expect(early.answered).toEqual([true])
    expect(said).toContain('Kettu sends no report of it here')
    expect(said).toContain('is done, ended early by the user')
    expect(said).toContain('- PLAN (plan): done')
    expect(said).toContain('- BUILD (build): stopped halfway')

    const last = await begin()
    await last.report('build')
    await last.report('check', 'Pass', 'It works.')
    const left = await last.tool('manage_task', { action: 'skip_step', step_id: 'ship' })
    expect(last.view().status).toBe('done')
    expect(last.answered).toEqual([true])
    expect(left).toContain('Kettu sends no report of it here')
    expect(left).toContain('Result: It works.')
  })

  it('reports an end the user made on their own, and one that comes later', async () => {
    const menu = await begin()
    await menu.finishEarly()
    expect(menu.answered).toEqual([false])

    const later = await begin()
    const said = await later.tool('manage_task', { action: 'skip_step', step_id: 'ship' })
    expect(said).not.toContain('Kettu sends no report')
    await later.report('build')
    await later.report('check', 'Pass')
    expect(later.view().status).toBe('done')
    expect(later.answered).toEqual([false])
  })
})

describe("changing a finished step's outcome", () => {
  it('sends back past the limit in the words of the user', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.report('plan')
    await h.report('build')
    await h.report('check', 'Fail', 'Tests break')
    await h.report('build')
    await h.report('check', 'Pass', 'Looks good')
    const ship = h.round('ship')!.sessionId!
    await h.change('check', 'Fail', 'The button must be blue')
    expect(h.cancelled).toContain(ship)
    expect(h.round('ship')!.state).toBe('stopped')
    expect(h.round('check')).toMatchObject({ state: 'done', outcome: 'Fail', note: 'Looks good' })
    expect(h.round('build')).toMatchObject({
      state: 'working',
      n: 3,
      sentBack: { stepId: 'check', by: 'person', note: 'The button must be blue', count: 2 },
    })
    const told = h.sent.at(-1)!.text
    expect(told).toContain('The user')
    expect(told).toContain('The button must be blue')
    expect(told).not.toContain('2 of 1')
    expect(h.view().arrows).toContainEqual(
      expect.objectContaining({ from: 'check', outcome: 'Fail', taken: 2 }),
    )
    expect(h.view().arrows).not.toContainEqual(
      expect.objectContaining({ from: 'check', outcome: 'Pass' }),
    )
  })

  it('reads well without a note', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.report('plan')
    await h.report('build')
    await h.report('check', 'Pass')
    await h.change('check', 'Fail')
    const told = h.sent.at(-1)!.text
    expect(told).toContain('The user wants this step done again')
    expect(told).not.toContain('What must change')
  })

  it('takes a send back away and goes on with the work as it is', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.report('plan')
    await h.report('build')
    await h.report('check', 'Fail', 'Tests break')
    const build = h.round('build')!.sessionId!
    await h.change('check', 'Pass', 'Fine as it is')
    expect(h.cancelled).toEqual([build])
    expect(h.round('build')).toMatchObject({ state: 'stopped', n: 2 })
    expect(h.round('ship')!.state).toBe('working')
    expect(h.created.at(-1)!.prompt).toContain('Fine as it is')
  })

  it('opens an ended task again, but not a cancelled one', async () => {
    const h = await atJoin()
    await h.report('join', 'Pass')
    await h.report('ship')
    expect(h.view().status).toBe('done')
    await h.change('join', 'Fail', 'Once more')
    expect(h.view().status).toBe('running')
    expect(h.round('split')).toMatchObject({ state: 'working', sentBack: { by: 'person' } })
    await h.engine.cancel(h.view().id)
    await expect(h.change('front', 'Done')).rejects.toMatchObject({ code: 'conflict' })
  })

  it('refuses an outcome the step has not, the same one and a step that is not done', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.report('plan')
    await expect(h.change('build', 'Done')).rejects.toMatchObject({ code: 'conflict' })
    await h.report('build')
    await h.report('check', 'Pass')
    await expect(h.change('check', 'Maybe')).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(h.change('check', 'pass')).rejects.toMatchObject({ code: 'conflict' })
    await expect(h.change('nowhere', 'Pass')).rejects.toMatchObject({ code: 'not_found' })
    expect(h.round('ship')!.state).toBe('working')
  })

  it('refuses a split while files are not committed, with nothing stopped', async () => {
    const h = await open({
      workflow: flow({
        plan: {
          arrows: [
            ['Small', 'build'],
            ['Large', 'gate'],
          ],
        },
        build: { arrows: [['Done', 'ship']] },
        gate: { arrows: [['Done', ['front', 'back']]] },
        front: { arrows: [['Done', 'ship']] },
        back: { arrows: [['Done', 'ship']] },
        ship: { arrows: [['Done', '!done']] },
      }),
    })
    await h.start()
    await h.report('plan', 'Small')
    h.uncommitted.set('/wt/main', ['a.ts', 'b.ts', 'c.ts'])
    // One step alone goes on in the same folder; past it when it is left out, two do not.
    await h.skip('gate')
    const refused = h.change('plan', 'Large')
    await expect(refused).rejects.toMatchObject({ code: 'conflict' })
    await expect(refused).rejects.toThrow(/3/)
    expect(h.cancelled).toEqual([])
    expect(h.round('build')!.state).toBe('working')
    expect(h.round('plan')).toMatchObject({ state: 'done', outcome: 'Small' })

    h.uncommitted.delete('/wt/main')
    await h.change('plan', 'Large')
    expect(h.round('build')!.state).toBe('stopped')
    expect([h.round('front')!.state, h.round('back')!.state]).toEqual(['working', 'working'])
  })

  it('refuses while a branch to be merged once more has files not committed', async () => {
    const h = await open({
      workflow: flow({
        split: { arrows: [['Done', ['front', 'back']]] },
        front: {
          arrows: [
            ['Done', 'join'],
            ['Rough', 'join'],
            ['More', 'polish'],
          ],
        },
        polish: { arrows: [['Done', 'join']] },
        back: { arrows: [['Done', 'join']] },
        join: { arrows: [['Done', 'ship']] },
        ship: { arrows: [['Done', '!done']] },
      }),
    })
    await h.start()
    await h.report('split')
    await h.report('front', 'Done')
    await h.report('back')
    await h.report('join')
    h.uncommitted.set('/wt/task-front', ['a.ts'])
    await expect(h.change('front', 'Rough')).rejects.toMatchObject({ code: 'conflict' })
    expect(h.round('ship')!.state).toBe('working')
    // The step in between works in the same folder and can still commit them.
    await h.change('front', 'More')
    expect(h.round('polish')).toMatchObject({ state: 'working', branch: 'task-front' })
  })

  it('leaves a branch beside it alone and joins again', async () => {
    const h = await open({
      workflow: flow({
        split: { arrows: [['Done', ['front', 'back']]] },
        front: {
          arrows: [
            ['Done', 'join'],
            ['More', 'polish'],
          ],
        },
        polish: { arrows: [['Done', 'join']] },
        back: { arrows: [['Done', 'join']] },
        join: { arrows: [['Done', '!done']] },
      }),
    })
    await h.start()
    await h.report('split')
    await h.report('front', 'Done')
    await h.change('front', 'More')
    expect(h.round('back')!.state).toBe('working')
    expect(h.round('polish')).toMatchObject({ state: 'working', branch: 'task-front' })
    await h.report('back')
    await h.report('polish')
    expect(h.round('join')!.state).toBe('working')
    expect(h.merges).toEqual(['task-back into /wt/main', 'task-front into /wt/main'])

    // Once joined, the branch opens again and the other one's work stays.
    await h.change('front', 'Done')
    expect(h.round('polish')!.state).toBe('done')
    expect(h.round('join')).toMatchObject({ state: 'working', n: 2, branch: 'task' })
    expect(h.round('back')!.state).toBe('done')
  })

  it('brings a stopped sibling branch back when changing an outcome that went back before a split (#14761)', async () => {
    const splitBack = flow({
      plan: { arrows: [['Done', ['front', 'back']]] },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })
    const h = await open({ workflow: splitBack })
    await h.start()
    await h.report('plan')
    const backCut = h.round('back')!
    const backLane = h.record().rounds.find((r) => r.id === backCut.id)!.lane
    expect(backCut.state).toBe('working')

    await h.report('front', 'Back to the plan')
    expect(h.round('back')!.state).toBe('stopped')
    expect(h.record().lanes.find((l) => l.id === backLane)?.state).toBe('abandoned')
    expect(h.round('plan')).toMatchObject({ state: 'working', n: 2 })
    expect(taskRecordOf(structuredClone(h.record()))).toEqual(h.record())

    // Survives a restart before the user changes the outcome.
    const h2 = await h.again()
    const sent = h2.sent.length
    await h2.change('front', 'Done')
    expect(h2.round('plan')!.state).toBe('stopped')
    expect(h2.round('back')).toMatchObject({
      id: backCut.id,
      state: 'working',
      heldByUser: 'stopped',
      endedAt: null,
    })
    expect(h2.sent).toHaveLength(sent)
    expect(h2.round('join')).toBeUndefined()
    expect(h2.view().waiting.map((w) => w.stepId)).toEqual(['join'])
    expect(h2.record().lanes.find((l) => l.id === backLane)?.state).toBe('open')

    await h2.engine.retry(h2.view().id, 'back', 'Continue')
    await h2.report('back')
    expect(h2.round('join')).toMatchObject({ state: 'working', branch: 'task' })
    expect(h2.merges.sort()).toEqual(['task-back into /wt/main', 'task-front into /wt/main'])
  })

  it('restores a finished sibling waiting at the join and a queued sibling held by the user (#14761)', async () => {
    const splitBack = flow({
      plan: { arrows: [['Done', ['front', 'back']]] },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })

    // Subcase A: back already finished and was waiting at the join.
    const finished = await open({ workflow: splitBack })
    await finished.start()
    await finished.report('plan')
    await finished.report('back')
    await finished.report('front', 'Back to the plan')
    expect(finished.view().waiting).toEqual([])
    await finished.change('front', 'Done')
    expect(finished.round('join')).toMatchObject({ state: 'working', branch: 'task' })
    expect(finished.merges.sort()).toEqual(['task-back into /wt/main', 'task-front into /wt/main'])

    // Subcase B: back was queued without a session yet under workingLimit: 1.
    const queued = await open({ workflow: splitBack, workingLimit: 1 })
    await queued.start()
    await queued.report('plan')
    expect(queued.round('back')!.state).toBe('queued')
    await queued.report('front', 'Back to the plan')
    const createdBefore = queued.created.length
    await queued.change('front', 'Done')
    expect(queued.created).toHaveLength(createdBefore)
    expect(queued.round('join')).toBeUndefined()
    expect(
      queued
        .view()
        .waiting.map((w) => w.stepId)
        .sort(),
    ).toEqual(['back', 'join'])
    expect(queued.record().waiting.find((w) => w.stepId === 'back')?.heldAtStart).toBe(true)
  })

  it('preserves accepted picker ahead choices and unanswered remote launch identity across send-back undo (#14761)', async () => {
    const pickFlow = flow({
      plan: { arrows: [['Done', ['front', 'back']]] },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back: { arrows: [['Done', 'x']] },
      x: { arrows: [['Done', 'y']] },
      y: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })

    // Case 1: cut picking round preserves accepted task.ahead choices.
    const picker = await open({ workflow: pickFlow })
    await picker.start()
    await picker.report('plan')
    const backRec = picker.record().rounds.find((r) => r.stepId === 'back')!
    const aheadX = {
      by: { agentId: 'codex' as const, model: 'gpt-5', effort: null },
      pickedBy: {
        kind: 'agent' as const,
        stepId: 'back',
        roundId: backRec.id,
        agentId: 'claude-code' as const,
      },
      reason: 'best fit',
      roundId: backRec.id,
    }
    backRec.state = 'picking'
    backRec.picks = { needed: ['x', 'y'], made: ['x'], refusals: 0 }
    picker.record().ahead.x = aheadX
    const picker2 = await picker.again()
    await picker2.report('front', 'Back to the plan')
    expect(picker2.record().ahead.x).toBeUndefined()
    await picker2.change('front', 'Done')
    expect(picker2.round('back')).toMatchObject({ state: 'picking', heldByUser: 'stopped' })
    expect(picker2.record().ahead.x).toEqual(aheadX)

    // Case 2: dropped remote waiting entry preserves unanswered launch identity.
    const remoteSplit = flow({
      plan: { arrows: [['Done', ['front', 'back']]] },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })
    const remote = await open({ workflow: remoteSplit, workingLimit: 1 })
    await remote.start()
    await remote.report('plan')
    const launch = {
      requestId: 'req-123',
      hostId: 'mac-mini',
      sessionId: null,
      baseLastTurnAt: null,
      note: 'initial launch',
    }
    const backRound = remote.record().rounds.find((r) => r.stepId === 'back')!
    backRound.state = 'stopped'
    backRound.endedAt = 2_000
    remote.record().waiting.push({
      stepId: 'back',
      since: 2_000,
      arrivals: [backRound.lane],
      sentBack: null,
      retryNote: null,
      blocked: { kind: 'host_offline', host: 'mac-mini', hostId: 'mac-mini' },
      launch,
      picker: null,
    })
    const remote2 = await remote.again()
    await remote2.report('front', 'Back to the plan')
    expect(remote2.record().waiting.find((w) => w.stepId === 'back')).toBeUndefined()
    await remote2.change('front', 'Done')
    expect(remote2.record().waiting.find((w) => w.stepId === 'back')).toMatchObject({
      heldAtStart: true,
      launch,
    })
  })

  it('reopens abandoned ancestor lanes above restored nested branches (#14761)', async () => {
    const nested = flow({
      plan: { arrows: [['Done', ['front', 'back']]] },
      front: {
        arrows: [
          ['Done', 'ship'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back: { arrows: [['Done', ['p', 'q']]] },
      p: { arrows: [['Done', 'j']] },
      q: { arrows: [['Done', 'j']] },
      j: { arrows: [['Done', 'ship']] },
      ship: { arrows: [['Done', '!done']] },
    })

    const h = await open({ workflow: nested })
    await h.start()
    await h.report('plan')
    await h.report('back')
    const backLane = h.record().rounds.find((r) => r.stepId === 'back')!.lane
    const pLane = h.record().rounds.find((r) => r.stepId === 'p')!.lane
    const qLane = h.record().rounds.find((r) => r.stepId === 'q')!.lane
    expect(h.record().lanes.find((l) => l.id === pLane)?.parent).toBe(backLane)
    expect(h.record().lanes.find((l) => l.id === qLane)?.parent).toBe(backLane)

    await h.report('front', 'Back to the plan')
    expect(h.record().lanes.find((l) => l.id === backLane)?.state).toBe('abandoned')
    expect(h.record().lanes.find((l) => l.id === pLane)?.state).toBe('abandoned')
    expect(h.record().lanes.find((l) => l.id === qLane)?.state).toBe('abandoned')

    await h.change('front', 'Done')
    for (const laneId of [backLane, pLane, qLane]) {
      const lane = h.record().lanes.find((l) => l.id === laneId)
      expect(lane?.state).toBe('open')
      expect(lane?.kept).toBeUndefined()
    }

    await h.engine.retry(h.view().id, 'p', 'Continue p')
    await h.engine.retry(h.view().id, 'q', 'Continue q')
    await h.report('p')
    await h.report('q')
    expect(h.round('j')).toMatchObject({ state: 'working', branch: 'task-back' })

    await h.report('j')
    await h.engine.finishEarly(h.view().id)
    expect(h.record().lanes.find((l) => l.id === backLane)?.state).toBe('merged')
    expect(h.merges).toContain('task-back into /wt/main')
  })

  it('refuses an ended task outcome change with uncommitted files when cut siblings would be restored (#14761)', async () => {
    const splitBack = flow({
      plan: {
        arrows: [
          ['Done', ['front', 'back']],
          ['End', '!done'],
        ],
      },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })

    const h = await open({ workflow: splitBack })
    await h.start()
    await h.report('plan', 'Done')
    await h.report('front', 'Back to the plan')
    await h.report('plan', 'End')
    const endedStatus = h.view().status
    expect(endedStatus).toBe('done')

    const frontRound = h.record().rounds.find((r) => r.stepId === 'front')!
    expect(frontRound.cutBeside?.length).toBeGreaterThan(0)
    const frontLane = h.record().lanes.find((l) => l.id === frontRound.lane)!
    frontLane.state = 'abandoned'
    frontLane.kept = [
      { repo: '/repo', path: '/wt/task-front', why: 'failed', message: 'task-front' },
    ]
    const h2 = await h.again()

    h2.uncommitted.set('/wt/task-front', ['dirty.ts'])
    await expect(h2.change('front', 'Done')).rejects.toMatchObject({ code: 'conflict' })
    expect(h2.view().status).toBe('done')
    expect(
      h2.record().rounds.find((r) => r.id === frontRound.id)?.cutBeside?.length,
    ).toBeGreaterThan(0)

    h2.uncommitted.delete('/wt/task-front')
    await h2.change('front', 'Done')
    expect(h2.view().status).toBe('running')
    expect(h2.round('back')).toMatchObject({ state: 'working', heldByUser: 'stopped' })
  })

  it('keeps a restored waiting sibling held when another arrow from the changed step can reach it (#14761)', async () => {
    const forwardToSibling = flow({
      plan: { arrows: [['Done', ['front', 'back']]] },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Other', 'back'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })

    const h = await open({ workflow: forwardToSibling, workingLimit: 1 })
    await h.start()
    await h.report('plan')
    expect(h.record().waiting.find((w) => w.stepId === 'back')).toBeDefined()
    await h.report('front', 'Back to the plan')

    const createdBefore = h.created.length
    await h.change('front', 'Done')
    expect(h.created).toHaveLength(createdBefore)
    expect(h.record().waiting.find((w) => w.stepId === 'back')?.heldAtStart).toBe(true)
    expect(h.round('join')).toBeUndefined()
  })

  it('does not hold a finished join arrival when the changed outcome bypasses its join (#14761)', async () => {
    const bypassJoin = flow({
      plan: { arrows: [['Done', ['front', 'back']]] },
      front: {
        arrows: [
          ['Done', 'early'],
          ['Other', 'late'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back: { arrows: [['Done', 'early']] },
      early: { arrows: [['Done', 'late']] },
      late: { arrows: [['Done', '!done']] },
    })

    const h = await open({ workflow: bypassJoin })
    await h.start()
    await h.report('plan')
    await h.report('back')
    expect(h.record().waiting.find((w) => w.stepId === 'early')).toBeDefined()
    await h.report('front', 'Back to the plan')

    await h.change('front', 'Other')
    const earlyWaiting = h.record().waiting.find((w) => w.stepId === 'early')
    expect(earlyWaiting?.heldAtStart).toBeUndefined()
    expect(h.round('early')?.state).toBe('working')
    expect(h.round('late')).toBeUndefined()
  })

  it('refuses changing a send-back outcome when a restorable sibling worktree was already removed (#14761)', async () => {
    const splitBack = flow({
      plan: {
        arrows: [
          ['Done', ['front', 'back']],
          ['End', '!done'],
        ],
      },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })

    const h = await open({ workflow: splitBack })
    await h.start()
    await h.report('plan', 'Done')
    const backLaneId = h.record().rounds.find((r) => r.stepId === 'back')!.lane
    await h.report('front', 'Back to the plan')
    await h.report('plan', 'End')
    expect(h.view().status).toBe('done')

    // Simulate cleanup having removed back's worktree while keeping its Git branch.
    const backLane = h.record().lanes.find((l) => l.id === backLaneId)!
    backLane.state = 'removed'
    const backBranch = backLane.worktree!.branch
    const h2 = await h.again()

    const refused = h2.change('front', 'Done')
    await expect(refused).rejects.toMatchObject({ code: 'conflict' })
    await expect(refused).rejects.toThrow(backBranch)
    expect(h2.view().status).toBe('done')
    expect(h2.record().lanes.find((l) => l.id === backLaneId)?.worktree?.branch).toBe(backBranch)
  })

  it('refuses reopening an ended task when the changed round ancestor lane lost its worktree (#14761)', async () => {
    const nested = flow({
      plan: {
        arrows: [
          ['Done', ['front', 'back']],
          ['End', '!done'],
        ],
      },
      front: { arrows: [['Done', 'join']] },
      back: { arrows: [['Done', ['p', 'q']]] },
      p: {
        arrows: [
          ['Done', 'innerjoin'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      q: { arrows: [['Done', 'innerjoin']] },
      innerjoin: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })

    const h = await open({ workflow: nested })
    await h.start()
    await h.report('plan', 'Done')
    const backLaneId = h.record().rounds.find((r) => r.stepId === 'back')!.lane
    await h.report('back', 'Done')
    await h.report('p', 'Back to the plan')
    await h.report('plan', 'End')
    expect(h.view().status).toBe('done')

    // Simulate the parent ancestor lane having been cleaned while p keeps its own cutBeside.
    const backLane = h.record().lanes.find((l) => l.id === backLaneId)!
    backLane.state = 'removed'
    const backBranch = backLane.worktree!.branch
    const h2 = await h.again()

    const refused = h2.change('p', 'Done')
    await expect(refused).rejects.toMatchObject({ code: 'conflict' })
    await expect(refused).rejects.toThrow(backBranch)
    expect(h2.record().lanes.find((l) => l.id === backLaneId)?.state).toBe('removed')
  })

  it('restores a third sibling branch when a partial join sends back (#14761)', async () => {
    const partial = flow({
      plan: { arrows: [['Done', ['a', 'b', 'c']]] },
      a: { arrows: [['Done', 'abjoin']] },
      b: { arrows: [['Done', 'abjoin']] },
      abjoin: {
        arrows: [
          ['Done', 'final'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      c: { arrows: [['Done', 'final']] },
      final: { arrows: [['Done', '!done']] },
    })

    const h = await open({ workflow: partial })
    await h.start()
    await h.report('plan', 'Done')
    await h.report('a', 'Done')
    await h.report('b', 'Done')
    expect(h.round('abjoin')?.state).toBe('working')
    expect(h.round('c')?.state).toBe('working')

    await h.report('abjoin', 'Back to the plan')
    expect(h.round('c')?.state).toBe('stopped')

    await h.change('abjoin', 'Done')
    expect(h.round('c')?.state).toBe('working')
    expect(h.round('c')?.heldByUser).toBe('stopped')
  })

  it('captures a sibling waiting on the back-arrow target and restores it (#14761)', async () => {
    const siblingTarget = flow({
      plan: { arrows: [['Done', ['front', 'back']]] },
      back: { arrows: [['Done', 'join']] },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Redo back', 'back', 1],
        ],
      },
      join: { arrows: [['Done', '!done']] },
    })

    const h = await open({
      workflow: siblingTarget,
      agents: () => [agent('claude-code'), agent('codex', { missing: true })],
    })
    await h.start({ pins: { back: { agentId: 'codex', model: 'opus', effort: null } } })
    await h.report('plan', 'Done')
    expect(h.round('front')?.state).toBe('working')
    expect(h.record().waiting.find((w) => w.stepId === 'back')).toBeDefined()

    await h.report('front', 'Redo back')
    const frontRound = h.record().rounds.find((r) => r.stepId === 'front')!
    expect(frontRound.cutBeside?.some((entry) => entry.stepId === 'back')).toBe(true)

    await h.change('front', 'Done')
    expect(h.record().waiting.find((w) => w.stepId === 'back')).toBeDefined()
  })

  it('restores a skipped sibling join arrival unheld (#14761)', async () => {
    const skippedSibling = flow({
      plan: { arrows: [['Done', ['front', 'back']]] },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })

    const h = await open({ workflow: skippedSibling })
    await h.start()
    await h.skip('back')
    await h.report('plan', 'Done')
    expect(h.record().waiting.find((w) => w.stepId === 'join')).toBeDefined()
    await h.report('front', 'Back to the plan')

    await h.change('front', 'Done')
    const joinWaiting = h.record().waiting.find((w) => w.stepId === 'join')
    expect(joinWaiting?.heldAtStart).toBeUndefined()
    expect(h.round('join')?.state).toBe('working')
  })

  it('allows switching a send-back outcome to terminal even after a sibling worktree was removed (#14761)', async () => {
    const withTerminal = flow({
      plan: {
        arrows: [
          ['Done', ['front', 'back']],
          ['End', '!done'],
        ],
      },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Back to the plan', 'plan', 1],
          ['Drop', '!dropped'],
        ],
      },
      back: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })

    const h = await open({ workflow: withTerminal })
    await h.start()
    await h.report('plan', 'Done')
    const backLaneId = h.record().rounds.find((r) => r.stepId === 'back')!.lane
    await h.report('front', 'Back to the plan')
    await h.report('plan', 'End')

    const backLane = h.record().lanes.find((l) => l.id === backLaneId)!
    backLane.state = 'removed'
    const h2 = await h.again()

    await h2.change('front', 'Drop')
    expect(h2.view().status).toBe('dropped')
    expect(h2.record().rounds.find((r) => r.stepId === 'back')?.state).toBe('stopped')
    // Retained across terminal switches so changing away from !dropped can still restore siblings.
    expect(h2.record().rounds.find((r) => r.stepId === 'front')?.cutBeside).toBeDefined()
  })

  it('refuses reopening via removedLaneBranch when no cutBeside lives under the removed ancestor (#14761)', async () => {
    const nested = flow({
      plan: {
        arrows: [
          ['Done', ['front', 'back']],
          ['End', '!done'],
        ],
      },
      front: { arrows: [['Done', 'join']] },
      back: { arrows: [['Done', ['p', 'q']]] },
      p: {
        arrows: [
          ['Done', 'innerjoin'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      q: { arrows: [['Done', 'innerjoin']] },
      innerjoin: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })

    const h = await open({ workflow: nested })
    await h.start()
    await h.report('plan', 'Done')
    const backLaneId = h.record().rounds.find((r) => r.stepId === 'back')!.lane
    await h.report('back', 'Done')
    await h.report('p', 'Back to the plan')
    await h.report('plan', 'End')
    expect(h.view().status).toBe('done')

    // Clear cutBeside on p so removedCutBesideBranch() returns null, and mark p's lane kept so
    // laneAfterEnd keeps p's lane and removedLaneBranch() walks p -> back.
    const pRound = h.record().rounds.find((r) => r.stepId === 'p')!
    delete pRound.cutBeside
    const pLane = h.record().lanes.find((l) => l.id === pRound.lane)!
    pLane.state = 'abandoned'
    pLane.kept = [{ repo: '/repo', path: pLane.worktree!.path, why: 'uncommitted', count: 1 }]
    const backLane = h.record().lanes.find((l) => l.id === backLaneId)!
    backLane.state = 'removed'
    const backBranch = backLane.worktree!.branch
    const h2 = await h.again()

    const refused = h2.change('p', 'Done')
    await expect(refused).rejects.toMatchObject({ code: 'conflict' })
    await expect(refused).rejects.toThrow(backBranch)
  })

  it('keeps a blocked downstream sibling waiting step held on restore (#14761)', async () => {
    const chain = flow({
      plan: { arrows: [['Done', ['front', 'back1']]] },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back1: { arrows: [['Done', 'back2']] },
      back2: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })
    const h = await open({
      workflow: chain,
      agents: () => [agent('claude-code'), agent('codex', { missing: true })],
    })
    await h.start({ pins: { back2: { agentId: 'codex', model: 'opus', effort: null } } })
    await h.report('plan', 'Done')
    await h.report('back1', 'Done')
    expect(h.record().waiting.find((w) => w.stepId === 'back2')?.blocked).toBeTruthy()

    await h.report('front', 'Back to the plan')
    await h.change('front', 'Done')

    const restored = h.record().waiting.find((w) => w.stepId === 'back2')
    expect(restored?.heldAtStart).toBe(true)
  })

  it('still restores a sibling when switching from !dropped back to Done (#14761)', async () => {
    const withTerminal = flow({
      plan: {
        arrows: [
          ['Done', ['front', 'back']],
          ['End', '!done'],
        ],
      },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Back to the plan', 'plan', 1],
          ['Drop', '!dropped'],
        ],
      },
      back: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })

    const h = await open({ workflow: withTerminal })
    await h.start()
    await h.report('plan', 'Done')
    await h.report('front', 'Back to the plan')
    await h.change('front', 'Drop')
    expect(h.view().status).toBe('dropped')
    expect(h.record().rounds.find((r) => r.stepId === 'front')?.cutBeside).toBeDefined()

    await h.change('front', 'Done')
    expect(h.view().status).toBe('running')
    expect(h.round('back')?.state).toBe('working')
    expect(h.round('back')?.heldByUser).toBe('stopped')
  })

  it('migrates round.cutBeside[*].ahead[*].by in moveProvider() (#14761)', async () => {
    const parallel = flow({
      plan: { arrows: [['Done', ['front', 'back']]] },
      front: { arrows: [['Done', 'join']] },
      back: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })
    const from = encodeProviderModelChoice('openai', 'gpt-5')
    const to = encodeProviderModelChoice('openai-moved', 'gpt-5')
    const h = await open({ workflow: parallel })
    await h.start()
    await h.report('plan', 'Done')
    const frontRound = h.record().rounds.find((r) => r.stepId === 'front')!
    frontRound.cutBeside = [
      {
        stepId: 'back',
        arrivals: ['back~1'],
        ahead: {
          join: {
            by: { agentId: 'claude-code', model: from, effort: null },
            pickedBy: {
              kind: 'agent',
              stepId: 'back',
              roundId: 'r-1',
              agentId: 'claude-code',
            },
            reason: 'fit',
            roundId: 'r-1',
          },
        },
        sentBack: null,
        retryNote: null,
      },
    ]
    const h2 = await h.again()
    await h2.engine.moveProvider({ fromId: 'openai', toId: 'openai-moved' })
    const migrated = h2.record().rounds.find((r) => r.stepId === 'front')!
    expect(migrated.cutBeside?.[0]?.ahead?.join?.by).toEqual({
      agentId: 'claude-code',
      model: to,
      effort: null,
    })
  })

  it('moves a resurrected earlier round to the end of task.rounds so findLast finds the live round (#14761)', async () => {
    const downstream = flow({
      plan: { arrows: [['Done', ['front1', 'back']]] },
      front1: { arrows: [['Done', 'front2']] },
      front2: {
        arrows: [
          ['Done', 'join'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })
    const h = await open({ workflow: downstream })
    await h.start()
    await h.report('plan', 'Done')
    await h.report('front1', 'Done')
    const back1Id = h.record().rounds.find((r) => r.stepId === 'back')!.id
    await h.report('front2', 'Back to the plan')
    // Plan round 2 splits again, creating back#2 later in task.rounds than back#1.
    await h.report('plan', 'Done')
    const roundsBefore = h.record().rounds.filter((r) => r.stepId === 'back')
    expect(roundsBefore.length).toBeGreaterThanOrEqual(2)

    await h.change('front2', 'Done')
    const lastBack = h.record().rounds.findLast((r) => r.stepId === 'back')
    expect(lastBack?.id).toBe(back1Id)
    expect(lastBack?.state).toBe('working')
  })

  it('captures and restores a sibling partial join sharing the main lane (#14761)', async () => {
    const fourWay = flow({
      plan: { arrows: [['Done', ['a', 'b', 'c', 'd']]] },
      a: { arrows: [['Done', 'abjoin']] },
      b: { arrows: [['Done', 'abjoin']] },
      c: { arrows: [['Done', 'cdjoin']] },
      d: { arrows: [['Done', 'cdjoin']] },
      abjoin: {
        arrows: [
          ['Done', 'final'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      cdjoin: { arrows: [['Done', 'final']] },
      final: { arrows: [['Done', '!done']] },
    })
    const h = await open({ workflow: fourWay })
    await h.start()
    await h.report('plan', 'Done')
    await h.report('a', 'Done')
    await h.report('b', 'Done')
    await h.report('c', 'Done')
    await h.report('d', 'Done')
    expect(h.round('abjoin')?.state).toBe('working')
    expect(h.round('cdjoin')?.state).toBe('working')

    await h.report('abjoin', 'Back to the plan')
    expect(h.round('cdjoin')?.state).toBe('stopped')

    await h.change('abjoin', 'Done')
    expect(h.round('cdjoin')?.state).toBe('working')
    expect(h.round('cdjoin')?.heldByUser).toBe('stopped')
  })

  it('does not resurrect a live round for a step still in task.skipped and preserves cut on waiting (#14761)', async () => {
    const parallel = flow({
      plan: { arrows: [['Done', ['front', 'back']]] },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })
    const h = await open({ workflow: parallel })
    await h.start()
    await h.report('plan', 'Done')
    const backRound = h.record().rounds.find((r) => r.stepId === 'back')!
    await h.report('front', 'Back to the plan')
    // Simulate back being skipped while its cut metadata remained captured on front.cutBeside.
    const h2 = await h.again()
    const frontRound = h2.record().rounds.find((r) => r.stepId === 'front')!
    expect(frontRound.cutBeside?.find((e) => e.stepId === 'back')?.cut?.roundId).toBe(backRound.id)
    h2.record().skipped = ['back']
    const h3 = await h2.again()

    await h3.change('front', 'Done')
    expect(h3.record().rounds.find((r) => r.id === backRound.id)?.state).toBe('stopped')
    expect(h3.record().waiting.find((w) => w.stepId === 'back')?.cut?.roundId).toBe(backRound.id)
  })

  it('refuses reopening when a lane worktree is currently being removed by BranchWorktrees (#14761)', async () => {
    const parallel = flow({
      plan: {
        arrows: [
          ['Done', ['front', 'back']],
          ['End', '!done'],
        ],
      },
      front: {
        arrows: [
          ['Done', 'join'],
          ['Back to the plan', 'plan', 1],
        ],
      },
      back: { arrows: [['Done', 'join']] },
      join: { arrows: [['Done', '!done']] },
    })
    const h = await open({ workflow: parallel })
    await h.start()
    await h.report('plan', 'Done')
    const backLaneId = h.record().rounds.find((r) => r.stepId === 'back')!.lane
    await h.report('front', 'Back to the plan')
    await h.report('plan', 'End')
    const backLane = h.record().lanes.find((l) => l.id === backLaneId)!
    const backBranch = backLane.worktree!.branch

    // Mark the lane busy inside BranchWorktrees to simulate an in-flight removal.
    const busy = (h.engine as unknown as { branches: { busy: Set<string> } }).branches.busy
    busy.add(`${h.record().id}:${backLaneId}`)
    try {
      const refused = h.change('front', 'Done')
      await expect(refused).rejects.toMatchObject({ code: 'conflict' })
      await expect(refused).rejects.toThrow(backBranch)
    } finally {
      busy.delete(`${h.record().id}:${backLaneId}`)
    }
  })
})

describe('what is stored of the changes', () => {
  it('reads back what it wrote and refuses what it never writes', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.report('plan')
    await h.skip('build')
    await h.report('check', 'Pass')
    await h.change('check', 'Fail', 'Once more')
    const stored = h.record()
    expect(stored.skipped).toEqual([])
    expect(stored.rounds.find((r) => r.stepId === 'check')!.changed).toEqual({
      from: 'Pass',
      note: 'Once more',
    })
    expect(taskRecordOf(structuredClone(stored))).toEqual(stored)

    const passed = { arrivals: ['main'], after: null, sentBack: null, retryNote: null }
    const cut = { roundId: 'r-1', state: 'working', stuck: null }
    const good = { ...stored, skipped: ['build'], passed: { build: { ...passed, cut } } }
    expect(taskRecordOf(good)).toEqual(good)
    for (const bad of [
      { skipped: 'build' },
      { skipped: [1] },
      { passed: [] },
      { passed: { build: { ...passed, arrivals: null } } },
      { passed: { build: { ...passed, cut: { ...cut, state: 'done' } } } },
      { endedEarly: false },
    ]) {
      expect(taskRecordOf({ ...good, ...bad }), JSON.stringify(bad)).toBeNull()
    }

    const ahead = {
      x: {
        by: { agentId: 'codex' as const, model: 'gpt-5', effort: null },
        pickedBy: {
          kind: 'agent' as const,
          stepId: 'back',
          roundId: 'r-1',
          agentId: 'claude-code' as const,
        },
        reason: 'fit',
        roundId: 'r-1',
      },
    }
    const launch = {
      requestId: 'req-1',
      hostId: 'mac-mini',
      sessionId: null,
      baseLastTurnAt: null,
      note: null,
    }
    const cutBeside = [
      { stepId: 'back', arrivals: ['back~2'], cut, ahead, launch, sentBack: null, retryNote: null },
    ]
    const withBeside = {
      ...stored,
      rounds: stored.rounds.map((r, i) => (i === 0 ? { ...r, cutBeside } : r)),
    }
    expect(taskRecordOf(withBeside)).toEqual(withBeside)
    for (const badEntry of [
      { ...cutBeside[0]!, arrivals: 'bad' },
      { ...cutBeside[0]!, ahead: { x: { roundId: 1 } } },
      { ...cutBeside[0]!, launch: { requestId: '', hostId: 'mac-mini' } },
    ]) {
      expect(
        taskRecordOf({
          ...stored,
          rounds: stored.rounds.map((r, i) => (i === 0 ? { ...r, cutBeside: [badEntry] } : r)),
        }),
      ).toBeNull()
    }
  })
})

describe('what a step and a task brought about, in one line', () => {
  it('takes the first sentence of the latest finished round', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.report('plan', null, '## Summary\n\n- Moved `app.config.ts` to **v0.2.3**. Then more.')
    expect(h.step('plan').did).toBe('Moved app.config.ts to v0.2.3')
    await h.report('build', null, `${'word '.repeat(40)}end.`)
    expect(h.step('build').did!.length).toBeLessThanOrEqual(80)
    await h.report('check', 'Pass', '把导出按钮做成了蓝色。顺手改了样式。')
    expect(h.step('check').did).toBe('把导出按钮做成了蓝色')
    expect(h.view().result).toBeUndefined()
    await h.report('ship', null, '发出去了！[看这里](https://example.com/a.b)。别的没动。')
    expect(h.view().result).toBe('发出去了！看这里。')
    expect(h.view().endedEarly).toBeUndefined()
  })

  it('leaves out the full stop of a step alone', async () => {
    const h = await open({ workflow: LINE })
    await h.start()
    await h.report('plan', null, 'Which one do we keep?')
    expect(h.step('plan').did).toBe('Which one do we keep?')
    await h.report('build', null, 'Still looking...')
    expect(h.step('build').did).toBe('Still looking...')
    await h.report('check', 'Pass', '全都过了！')
    expect(h.step('check').did).toBe('全都过了！')
    await h.report('ship', null, '发出去了。')
    expect(h.step('ship').did).toBe('发出去了')
    expect(h.view().result).toBe('发出去了。')
  })
})
