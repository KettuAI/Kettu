import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { KettuRole, SessionSummary } from '@shared/agent-host'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import type { HostBridgeAnswer, HostBridgeCall } from '@shared/host-dispatch'
import type { TaskPermissionPolicy } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import {
  DEFAULT_WORKING_STEPS,
  MAX_TASK_STEPS,
  type StepPick,
  type TaskView,
} from '@shared/workflow'
import type { AgentId } from '@shared/thread'
import {
  Attachments,
  materializeStepAttachment,
  readMaterializedAttachmentText,
} from '../attachments'
import { HostError } from '../errors'
import { setLocale } from '../i18n'
import { createExec } from '../git/exec'
import { agentInboxFile, AgentInboxStore } from '../inbox/store'
import { createWorktreeGit } from '../worktrees/git'
import { needsYouBody, type PendingSessionRequest } from './ask-user'
import { taskWorktreeRemoval } from './branch-worktrees'
import { formatWorkflowCompletionReport } from './completion-report'
import {
  ReportAbortError,
  TaskEngine,
  type StepSendOptions,
  type TaskEngineDeps,
  type TaskSessions,
  type TaskStepStart,
} from './engine'
import { createTaskGit, type MergeResult, type TaskGit } from './git'
import { optionsOfPick, pickOfOptions } from './host-agents'
import { emptyWorkflowsFile, WorkflowLibrary } from './library'
import { taskRecordOf, type TaskRecord } from './model'
import type { RoleHint, WorkflowAgent } from './picks'
import { PICK_TOOL, REPORT_TOOL, WorkflowTools } from './tools'
import { deliveryOf } from './views'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Split runs front and back at once; join reviews front and may send the work back once. */
const PARALLEL = `format: 1
name: Parallel
steps:
  - id: split
    name: Split
    prompt: Split it.
    outcomes:
      - name: Done
        to: [front, back]
  - id: front
    name: Front
    prompt: Front.
    outcomes:
      - name: Done
        to: join
  - id: back
    name: Back
    prompt: Back.
    outcomes:
      - name: Done
        to: join
  - id: join
    name: Join
    hand_in: outcome
    review_of: [front]
    prompt: Check it.
    outcomes:
      - name: Pass
        end: done
      - name: Fail
        to: split
        limit: 1
`

/** A designed document the user reviews, then a person decides. */
const REVIEWED = `format: 1
name: Reviewed
steps:
  - id: design
    name: Design
    hand_in: document
    you_review: true
    prompt: Design it.
    outcomes:
      - name: Done
        to: build
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        to: ship
  - id: ship
    name: Ship it?
    by: you
    prompt: Ship it?
    outcomes:
      - name: Yes
        end: done
      - name: No
        end: dropped
`

/** One step that names the MCP server and Skill it works with. */
const TOOLS = `format: 1
name: Tools
steps:
  - id: research
    name: Research
    prompt: Look it up.
    tools:
      mcp: [docs]
      skills: [review-kit]
    outcomes:
      - name: Done
        end: done
`

/** A step whose session is given a role of Kettu's. */
const ROLES = `format: 1
name: Roles
steps:
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        to: check
  - id: check
    name: Check
    prompt: Check it.
    role: reviewer
    outcomes:
      - name: Done
        end: done
`

/** Split runs four branches at once, more than one task may run together. */
const WIDE = `format: 1
name: Wide
steps:
  - id: split
    name: Split
    prompt: Split it.
    outcomes:
      - name: Done
        to: [a, b, c, d]
  - id: a
    name: A
    prompt: A.
    outcomes:
      - name: Done
        end: done
  - id: b
    name: B
    prompt: B.
    outcomes:
      - name: Done
        end: done
  - id: c
    name: C
    prompt: C.
    outcomes:
      - name: Done
        end: done
  - id: d
    name: D
    prompt: D.
    outcomes:
      - name: Done
        end: done
`

/** A person decides first, so no step has a session when the task needs them. */
const ASK_FIRST = `format: 1
name: Ask first
steps:
  - id: decide
    name: Decide
    by: you
    prompt: Go ahead?
    outcomes:
      - name: Yes
        to: build
      - name: No
        end: dropped
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        end: done
`

function agent(id: AgentId, models: string[], extra: Partial<WorkflowAgent> = {}): WorkflowAgent {
  return {
    id,
    name: id,
    harness: id.startsWith('codex') ? 'codex' : 'claude-code',
    disabled: false,
    missing: false,
    account: { kind: 'account', label: 'Plan' },
    apiKey: false,
    kettu: true,
    models: models.map((value) => ({
      value,
      name: value,
      note: null,
      efforts: ['low', 'high'],
    })),
    efforts: null,
    limits: () => [],
    skills: new Set(),
    mcp: new Set(),
    ...extra,
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve))
}

async function harness(
  options: {
    projectPath?: string
    workflows?: Record<string, string>
    agents?: WorkflowAgent[]
    stored?: TaskRecord[]
    /** Loads with the running tasks paused. */
    hold?: boolean
    /** Defers remote discovery/reconciliation until `engine.startRemote()`. */
    deferRemote?: boolean
    titleTask?: TaskEngineDeps['titleTask']
    titleStep?: TaskEngineDeps['titleStep']
    createWorktree?: NonNullable<TaskEngineDeps['worktrees']>['create']
    removeWorktree?: NonNullable<TaskEngineDeps['worktrees']>['remove']
    storePut?: (task: TaskRecord, put: () => void) => Promise<void>
    git?: Partial<TaskGit>
    merge?: (branch: string) => MergeResult | Promise<MergeResult>
    /** 覆盖文档只读校验逻辑，便于模拟慢文档查询。 */
    writtenDocument?: TaskEngineDeps['documents']['written']
    /** 覆盖交付文件存在性只读校验逻辑，便于模拟慢磁盘 stat()。 */
    exists?: (file: string) => Promise<boolean>
    /** The MCP servers and Skills the host knows, which a workflow may name. */
    known?: { mcp: string[]; skills: string[] }
    /** Sessions there before the engine loads. */
    live?: string[]
    /** Holds a step's session start after it exists, until it settles. */
    starting?: () => Promise<void>
    /** Overrides how `sessions.send` resolves for testing queued/steered round handoffs. */
    send?: TaskSessions['send']
    comments?: string[]
    workingLimit?: () => number
    /** The files there on the host, for what a report hands over. */
    files?: string[]
    /** The pull requests of each session. */
    pullRequests?: Record<string, string[]>
    /** What each role suggests, by its reference. */
    roles?: Record<string, RoleHint>
    /** This computer's roles, checked before a task starts. */
    kettuRoles?: TaskEngineDeps['roles']
    /** Agent running a source session when a task starts from one. */
    sourceAgent?: TaskEngineDeps['sourceAgent']
    /** Inherited options provided for a source session and target agent. */
    sourceOptions?: TaskEngineDeps['sourceOptions']
    /** Inherited permission policy captured from a source session. */
    sourcePermission?: TaskEngineDeps['sourcePermission']
    /** Default permission policy resolved from Settings > Harness > New session mode. */
    defaultPermission?: TaskEngineDeps['defaultPermission']
    /** Optional host attachment store bridge for step input / retrigger attachment resolution. */
    attachments?: TaskEngineDeps['attachments']
    /** Optional remote host bridge for testing cross-host workflow step dispatch. */
    remote?: TaskEngineDeps['remote']
    /** Host-level default agent strategy for unpinned steps. */
    defaultStepAgent?: TaskEngineDeps['defaultStepAgent']
    /** 为 true 时使用宿主真实默认策略（Follow session），否则沿用 Auto 兼容既有测试矩阵。 */
    useRealDefault?: boolean
    hasPending?: (sessionId: string) => boolean
    pendingRequests?: (sessionId: string) => readonly PendingSessionRequest[]
    /** Marks step sessions that report via structured fenced JSON instead of MCP tools. */
    usesStructuredReport?: (sessionId: string) => boolean
    /** Optional non-blocking Agent inbox callbacks for verifying task lifecycle resolution. */
    agentInbox?: TaskEngineDeps['agentInbox']
    optionsOf?: TaskEngineDeps['optionsOf']
    pickOf?: TaskEngineDeps['pickOf']
    readAgentOptions?: TaskEngineDeps['readAgentOptions']
    now?: () => number
    /** Whether someone else's text set off a session's last turn. */
    fromOutside?: TaskEngineDeps['fromOutside']
  } = {},
) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-tasks-'))
  dirs.push(dir)
  const data = emptyWorkflowsFile()
  const library = new WorkflowLibrary({
    dir,
    file: { load: async () => data, save: () => {}, flush: async () => {} },
    knownTools: () => ({
      mcp: new Set(options.known?.mcp ?? []),
      skills: new Set(options.known?.skills ?? []),
    }),
    log: () => {},
  })
  await library.load()
  const workflowIds: Record<string, string> = {}
  for (const [name, text] of Object.entries(options.workflows ?? {})) {
    const entry = await library.add({ kind: 'file', name: `${name}.yaml`, text })
    await library.approve(entry.id, entry.hash)
    workflowIds[name] = entry.id
  }
  const store = new Map<string, TaskRecord>(
    (options.stored ?? []).map((task) => [task.id, structuredClone(task)]),
  )
  const created: TaskStepStart[] = []
  const sent: {
    sessionId: string
    text: string
    due?: () => boolean
    options?: StepSendOptions
  }[] = []
  const cancelled: string[] = []
  const withdrawn: string[] = []
  const sessions = new Set<string>(options.live ?? [])
  const merges: { cwd: string; branch: string }[] = []
  const uncommitted = new Map<string, string[]>()
  const documents = new Set<string>()
  const createdDocuments: { id: string; title: string; content: string }[] = []
  const events: {
    changed: TaskView[]
    removed: string[]
    attention: string[]
    ended: { view: TaskView; written: boolean }[]
    sessionBound: string[]
  } = { changed: [], removed: [], attention: [], ended: [], sessionBound: [] }
  const files = new Set(options.files ?? [])
  const logs: { level: 'info' | 'warn' | 'error'; message: string }[] = []
  const metaUpdates: { sessionId: string; patch: Record<string, unknown> }[] = []
  let n = 0
  let ids = 0
  const git: TaskGit = {
    isRepo: async () => true,
    head: async () => 'c0ffee',
    uncommitted: async (cwd) => uncommitted.get(cwd) ?? [],
    merging: async () => false,
    conflicts: async () => [],
    merge: async (cwd, branch) => {
      merges.push({ cwd, branch })
      return (await options.merge?.(branch)) ?? { merged: true, conflicts: [], error: null }
    },
    abortMerge: async () => {},
    contains: async () => false,
    snapshot: async () => 'before',
    changedSince: async () => [],
    ...options.git,
  }
  const deps: TaskEngineDeps = {
    store: {
      put: async (task) => {
        const write = () => {
          store.set(task.id, structuredClone(task))
        }
        if (options.storePut) await options.storePut(task, write)
        else write()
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
        created.push(params)
        const id = `s${++n}`
        sessions.add(id)
        // As the session manager does, before the session starts.
        engine.sessionCreated(id, params.task)
        await options.starting?.()
        return { id } as SessionSummary
      },
      send: async (sessionId, text, due, sendOptions) => {
        sent.push({ sessionId, text, due, options: sendOptions })
        if (options.send) return await options.send(sessionId, text, due, sendOptions)
      },
      cancel: async (sessionId) => {
        cancelled.push(sessionId)
      },
      withdrawPending: (sessionId) => {
        withdrawn.push(sessionId)
      },
      ...(options.hasPending ? { hasPending: options.hasPending } : {}),
      ...(options.pendingRequests ? { pendingRequests: options.pendingRequests } : {}),
      delete: async (sessionId) => {
        sessions.delete(sessionId)
      },
      has: (sessionId) => sessions.has(sessionId),
      ...(options.usesStructuredReport
        ? { usesStructuredReport: options.usesStructuredReport }
        : {}),
      updateTaskMeta: (sessionId, patch) => {
        metaUpdates.push({ sessionId, patch: { ...patch } })
      },
    },
    worktrees: {
      create:
        options.createWorktree ??
        (async (_project, request) => ({
          path: `/wt/${request.branch ?? 'task'}`,
          branch: request.branch ?? 'kettu/task',
          base: request.base,
          baseOid: 'c0ffee',
        })),
      inspect: async () => {
        throw new Error('Not inspected')
      },
      remove: options.removeWorktree ?? (async () => ({ removed: true })),
    },
    titleTask: options.titleTask ?? (async () => null),
    ...(options.titleStep ? { titleStep: options.titleStep } : {}),
    git,
    documents: {
      written:
        options.writtenDocument ??
        (async (artifactId) =>
          documents.has(artifactId)
            ? { ok: true, version: 1, title: 'Design' }
            : { ok: false, why: 'not_written' }),
      openComments: async () => options.comments ?? ['Say how it is undone'],
      createFromRemote: async (input) => {
        const id = `doc-${createdDocuments.length + 1}`
        documents.add(id)
        createdDocuments.push({ id, title: input.title, content: input.content })
        return { artifactId: id, version: 1, title: input.title }
      },
    },
    resolveProject: async (value) => value,
    ...(options.fromOutside ? { fromOutside: options.fromOutside } : {}),
    agents: () =>
      options.agents ?? [agent('claude-code', ['opus', 'sonnet']), agent('codex', ['gpt'])],
    ...(options.readAgentOptions ? { readAgentOptions: options.readAgentOptions } : {}),
    optionsOf:
      options.optionsOf ??
      ((pick): Record<string, string> => ({
        ...(pick.model ? { model: pick.model } : {}),
        ...(pick.effort ? { effort: pick.effort } : {}),
      })),
    pickOf:
      options.pickOf ??
      ((agentId, values) => ({
        agentId,
        model: typeof values.model === 'string' ? values.model : 'sonnet',
        effort: typeof values.effort === 'string' ? values.effort : null,
      })),
    ...(options.sourceAgent ? { sourceAgent: options.sourceAgent } : {}),
    ...(options.sourceOptions ? { sourceOptions: options.sourceOptions } : {}),
    ...(options.sourcePermission ? { sourcePermission: options.sourcePermission } : {}),
    ...(options.defaultPermission ? { defaultPermission: options.defaultPermission } : {}),
    ...(options.attachments ? { attachments: options.attachments } : {}),
    ...(options.remote ? { remote: options.remote } : {}),
    events: {
      changed: (view) => events.changed.push(view),
      removed: (taskId) => events.removed.push(taskId),
      attention: (task, kind) => events.attention.push(`${task.title}:${kind}`),
      ended: (view, written) => events.ended.push({ view, written }),
      sessionBound: (sessionId) => events.sessionBound.push(sessionId),
    },
    ...(options.agentInbox ? { agentInbox: options.agentInbox } : {}),
    ...(options.workingLimit ? { workingLimit: options.workingLimit } : {}),
    ...(options.defaultStepAgent
      ? { defaultStepAgent: options.defaultStepAgent }
      : options.useRealDefault
        ? {}
        : { defaultStepAgent: () => ({ mode: 'auto' as const }) }),
    roleHint: async (ref) => options.roles?.[ref] ?? null,
    ...(options.kettuRoles ? { roles: options.kettuRoles } : {}),
    exists: options.exists ?? (async (file) => files.has(file)),
    pullRequests: (ids) => ids.flatMap((id) => options.pullRequests?.[id] ?? []),
    log: (level, message) => {
      logs.push({ level, message })
    },
    now: options.now ?? (() => 1_000),
    random: () => (++ids).toString(16).padStart(12, '0'),
  }
  const engine = new TaskEngine(deps)
  await engine.load({ deferRemote: options.deferRemote, hold: options.hold })
  const start = async (
    workflow: string,
    values: Record<string, string> = { model: 'opus' },
    from?: { sessionId: string; outside?: boolean },
    language?: string,
  ) => {
    const view = await engine.start(
      {
        projectPath: options.projectPath ?? '/repo',
        workflowId: workflowIds[workflow] ?? workflow,
        text: 'Add an export button',
        pace: 'balanced',
        agentId: 'claude-code',
        options: values,
        ...(language ? { language } : {}),
      },
      from,
    )
    await settle()
    return view
  }
  const sessionOf = (taskId: string, stepId: string): string => {
    const round = engine.get(taskId).rounds.findLast((r) => r.stepId === stepId)
    if (!round?.sessionId) throw new Error(`No session for ${stepId}`)
    return round.sessionId
  }
  const pick = (
    step: string,
    agentId: AgentId,
    model: string | null,
  ): StepPick & { step: string } => ({
    step,
    agentId,
    model,
    effort: null,
  })
  return {
    engine,
    library,
    workflowIds,
    store,
    created,
    sent,
    cancelled,
    withdrawn,
    sessions,
    merges,
    uncommitted,
    documents,
    logs,
    metaUpdates,
    events,
    start,
    sessionOf,
    pick,
    settle,
  }
}

const done = { outcome: null, note: 'Did it and ran the checks.', artifactId: null }

/** A design handed in as a document, then a build that ends the task. */
const SHIP = `format: 1
name: Ship
steps:
  - id: design
    name: Design
    hand_in: document
    prompt: Design it.
    outcomes:
      - name: Done
        to: build
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        end: done
`

describe('the task engine', () => {
  it('starts the first step in its own worktree with the agent and model of the tray', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    expect(task.worktreePath).toBe('/wt/task')
    expect(h.created).toHaveLength(1)
    expect(h.created[0]).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'opus' },
      worktree: { path: '/wt/task' },
      prepare: true,
      task: { taskId: task.id, stepId: 'split' },
    })
    expect(h.created[0]!.prompt).toContain('Add an export button')
    expect(h.created[0]!.prompt).toContain('report_step')
    const view = h.engine.get(task.id)
    expect(view.rounds[0]).toMatchObject({ state: 'working', pickedBy: { kind: 'first' } })
    expect(view.steps.map((s) => s.state)).toEqual([
      'running',
      'not_reached',
      'not_reached',
      'not_reached',
    ])
  })

  it('stores the written title and branch for an untitled task from a session', async () => {
    const h = await harness({
      workflows: { reviewed: REVIEWED },
      titleTask: async (sessionId, text, language) => {
        expect(sessionId).toBe('source-session')
        expect(text).toBe('Add an export button')
        expect(language).toBe('zh-CN')
        return '添加导出按钮'
      },
      createWorktree: async (project, request, first) => {
        expect(project).toBe('/repo')
        expect(request.text).toBe('Add an export button')
        expect(first).toEqual({ agentId: 'claude-code', options: { model: 'opus' } })
        return {
          path: '/wt/temporary',
          branch: 'kettu/add-export',
          base: 'HEAD',
          baseOid: 'c0ffee',
        }
      },
    })
    const task = await h.start('reviewed', undefined, { sessionId: 'source-session' }, 'zh-CN')

    expect(h.store.get(task.id)).toMatchObject({
      title: '添加导出按钮',
      text: 'Add an export button',
      lanes: [{ id: 'main', worktree: { path: '/wt/temporary', branch: 'kettu/add-export' } }],
    })
    expect(h.created[0]?.prompt).toContain('on the branch `kettu/add-export`')
  })

  it('uses the workflow name when a suggested task has no title to use', async () => {
    const h = await harness({ workflows: { reviewed: REVIEWED } })
    const task = await h.start('reviewed', undefined, { sessionId: 'source-session' })

    expect(h.store.get(task.id)?.title).toBe('Reviewed')
  })

  it("follows a model provider's new id, but not in what runs on another computer (#9003)", async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const { id } = await h.start('parallel')
    const from = encodeProviderModelChoice('openai', 'gpt-5')
    const to = encodeProviderModelChoice('openai-moved', 'gpt-5')
    const pick = { agentId: 'claude-code' as const, model: from, effort: null }
    // What the store holds is a copy, so a second engine starts from the changed record.
    const record = structuredClone(h.store.get(id)!)
    record.first.options.model = from
    record.origin = { ...pick }
    record.stepModel = { mode: 'follow', pick: { ...pick } }
    record.autoPool = [{ agentId: 'claude-code', model: from }]
    record.pins = { split: { ...pick }, away: { ...pick, host: 'office' } }
    record.rounds[0]!.by = { ...pick }
    const updatedAt = record.updatedAt

    const moved = await harness({ workflows: { parallel: PARALLEL }, stored: [record] })
    await moved.engine.moveProvider({ fromId: 'openai', toId: 'openai-moved' })
    await settle()
    const stored = moved.store.get(id)!
    expect(stored.first.options.model).toBe(to)
    expect(stored.origin?.model).toBe(to)
    expect(stored.stepModel).toEqual({ mode: 'follow', pick: { ...pick, model: to } })
    expect(stored.autoPool).toEqual([{ agentId: 'claude-code', model: to }])
    expect(stored.pins.split?.model).toBe(to)
    expect(stored.pins.away?.model).toBe(from)
    expect(stored.rounds[0]?.by?.model).toBe(to)
    expect(stored.updatedAt).toBe(updatedAt)
  })

  it('refuses a report that is not complete, and says what is missing', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    const noNote = await h.engine.report(session, { outcome: null, note: null, artifactId: null })
    expect(noNote.accepted).toBe(false)
    expect(noNote.checks.find((c) => c.check === 'note')?.ok).toBe(false)
    h.uncommitted.set('/wt/task', ['src/a.ts'])
    const dirty = await h.engine.report(session, done)
    expect(dirty.accepted).toBe(false)
    expect(dirty.checks.find((c) => c.check === 'committed')).toMatchObject({ ok: false })
    expect(h.engine.get(task.id).rounds[0]!.state).toBe('working')
    await expect(h.engine.report('not-a-step', done)).rejects.toMatchObject({ code: 'restricted' })
  })

  it('has the reporting agent pick for the next steps, and checks only that each pick holds', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    const report = await h.engine.report(session, done)
    expect(report).toMatchObject({
      accepted: true,
      next: { kind: 'pick', steps: ['front', 'back'] },
    })
    expect(report.facts?.agents.map((a) => a.id)).toEqual(['claude-code', 'codex'])
    expect(report.facts?.task.text).toBe('Add an export button')

    const bad = await h.engine.pick(session, [
      { step: 'front', agent: 'opencode', model: null, effort: null, reason: 'fast' },
      { step: 'back', agent: 'codex', model: 'gpt-9', effort: null, reason: 'fast' },
    ])
    expect(bad.accepted).toBe(false)
    expect(bad.checks[0]!.lines.find((l) => !l.ok)?.check).toBe('agent')
    expect(bad.checks[1]!.lines.find((l) => !l.ok)?.check).toBe('model')

    const good = await h.engine.pick(session, [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: 'high', reason: 'UI work' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: 'low', reason: 'Small API' },
    ])
    expect(good).toMatchObject({ accepted: true, next: { kind: 'start' } })
    await h.settle()
    const view = h.engine.get(task.id)
    const front = view.rounds.find((r) => r.stepId === 'front')!
    expect(front).toMatchObject({
      by: { agentId: 'claude-code', model: 'sonnet', effort: 'high' },
      pickedBy: { kind: 'agent', stepId: 'split' },
      reason: 'UI work',
      state: 'working',
    })
    // Each parallel branch works in a worktree of its own, cut from the split's commit.
    expect(h.created.slice(1).map((c) => c.worktree?.branch)).toEqual([
      'kettu/task-front',
      'kettu/task-back',
    ])
  })

  it('probes an agent on demand during pick when an explicit model is requested for a cold cache', async () => {
    const cursorAgent = { ...agent('cursor', []), models: null as WorkflowAgent['models'] }
    const agents = [agent('claude-code', ['opus', 'sonnet']), cursorAgent]
    const probed: AgentId[] = []
    const h = await harness({
      workflows: { parallel: PARALLEL },
      agents,
      readAgentOptions: async (agentId) => {
        probed.push(agentId)
        if (agentId === 'cursor') {
          cursorAgent.models = [
            { value: 'auto', name: 'Auto', note: null, efforts: null },
            { value: 'composer-2-fast', name: 'Composer 2 Fast', note: null, efforts: null },
          ]
        }
      },
    })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    await h.engine.report(session, done)

    const picked = await h.engine.pick(session, [
      { step: 'front', agent: 'cursor', model: 'composer-2-fast', effort: null, reason: 'fast' },
      { step: 'back', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'review' },
    ])
    expect(probed).toEqual(['cursor'])
    expect(picked).toMatchObject({ accepted: true, next: { kind: 'start' } })
  })

  it('stops the task for the user after three refused picks in a row', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    await h.engine.report(session, done)
    const wrong = [{ step: 'front', agent: 'nobody', model: null, effort: null, reason: 'x' }]
    await h.engine.pick(session, wrong)
    await h.engine.pick(session, wrong)
    const third = await h.engine.pick(session, wrong)
    expect(third.next).toEqual({ kind: 'stuck' })
    const view = h.engine.get(task.id)
    expect(view.rounds[0]!.stuck?.reason).toBe('picks_refused')
    expect(view.needs).toEqual([
      expect.objectContaining({ kind: 'stuck', reason: 'picks_refused' }),
    ])
    expect(view.needsYou).toBe(true)
    expect(h.events.attention).toContain('Add an export button:needs-you')
  })

  it('starts a join only once every branch arrived, merging them in order, and the last picks', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const split = h.sessionOf(task.id, 'split')
    await h.engine.report(split, done)
    await h.engine.pick(split, [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'a' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'b' },
    ])
    await h.settle()
    const front = h.sessionOf(task.id, 'front')
    const first = await h.engine.report(front, done)
    expect(first.next).toEqual({ kind: 'wait', steps: ['join'] })
    expect(h.engine.get(task.id).rounds.some((r) => r.stepId === 'join')).toBe(false)

    const back = h.sessionOf(task.id, 'back')
    const last = await h.engine.report(back, done)
    expect(last.next).toEqual({ kind: 'pick', steps: ['join'] })
    // The review may not be done by the agent and model that built what it reviews.
    const same = await h.engine.pick(back, [
      { step: 'join', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'c' },
    ])
    expect(same.checks[0]!.lines.find((l) => !l.ok)?.check).toBe('review')
    await h.engine.pick(back, [
      { step: 'join', agent: 'claude-code', model: 'opus', effort: null, reason: 'c' },
    ])
    await h.settle()
    expect(h.merges).toEqual([
      { cwd: '/wt/task', branch: 'kettu/task-front' },
      { cwd: '/wt/task', branch: 'kettu/task-back' },
    ])
    const join = h.engine.get(task.id).rounds.find((r) => r.stepId === 'join')!
    expect(join).toMatchObject({ state: 'working', branch: 'kettu/task' })
  })

  it('sends work back along a drawn arrow, then stops when that arrow is used up', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const run = async (step: string, picks?: Parameters<TaskEngine['pick']>[1]) => {
      const session = h.sessionOf(task.id, step)
      const result = await h.engine.report(session, done)
      if (result.next.kind === 'pick' && picks) await h.engine.pick(session, picks)
      await h.settle()
      return session
    }
    const picks = [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'a' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'b' },
    ]
    await run('split', picks)
    await run('front')
    await run('back', [{ step: 'join', agent: 'codex', model: 'gpt', effort: null, reason: 'c' }])
    const join = h.sessionOf(task.id, 'join')
    const fail = await h.engine.report(join, {
      outcome: 'fail',
      note: 'Tests break',
      artifactId: null,
    })
    expect(fail.next).toEqual({ kind: 'start', steps: ['split'] })
    await h.settle()
    const again = h.engine.get(task.id)
    const split2 = again.rounds.filter((r) => r.stepId === 'split')
    expect(split2).toHaveLength(2)
    // The step sent back keeps its person and works on in its own session.
    expect(split2[1]).toMatchObject({
      n: 2,
      pickedBy: { kind: 'previous' },
      sessionId: split2[0]!.sessionId,
      sentBack: { stepId: 'join', outcome: 'Fail', note: 'Tests break', count: 1, limit: 1 },
    })
    expect(h.sent.at(-1)?.text).toContain('Tests break')

    await run('split')
    await run('front')
    await run('back')
    const join2 = h.sessionOf(task.id, 'join')
    const limited = await h.engine.report(join2, {
      outcome: 'Fail',
      note: 'Still',
      artifactId: null,
    })
    expect(limited.next).toEqual({ kind: 'stuck' })
    const stuck = h.engine.get(task.id)
    expect(stuck.needs).toEqual([
      expect.objectContaining({ kind: 'stuck', stepId: 'join', reason: 'send_back_limit' }),
    ])
    expect(stuck.arrows.find((a) => a.from === 'join' && a.back)).toMatchObject({
      taken: 1,
      limit: 1,
    })

    // Retry lets the arrow be taken once more.
    await h.engine.retry(task.id, 'join', 'One more try')
    await h.settle()
    expect(h.engine.get(task.id).rounds.filter((r) => r.stepId === 'split')).toHaveLength(3)
  })

  it('waits for the user to review a document, and sends it back with their comments', async () => {
    const h = await harness({ workflows: { reviewed: REVIEWED } })
    const task = await h.start('reviewed')
    const design = h.sessionOf(task.id, 'design')
    const missing = await h.engine.report(design, {
      outcome: null,
      note: null,
      artifactId: 'art_x',
    })
    expect(missing.checks.find((c) => c.check === 'document')?.ok).toBe(false)
    h.documents.add('art_x')
    const report = await h.engine.report(design, { outcome: null, note: null, artifactId: 'art_x' })
    // The design's agent picks ahead for the build, which starts once the user approves.
    expect(report.next).toEqual({ kind: 'pick', steps: ['build'] })
    const picked = await h.engine.pick(design, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'Plain work' },
    ])
    expect(picked.next).toEqual({ kind: 'review' })
    let view = h.engine.get(task.id)
    const round = view.rounds[0]!
    expect(view.needs).toEqual([{ kind: 'review', stepId: 'design', roundId: round.id }])

    view = await h.engine.review(task.id, round.id, false, 'Cover undo')
    await h.settle()
    const redo = view.rounds.find((r) => r.stepId === 'design' && r.n === 2)!
    expect(redo.sentBack).toMatchObject({
      by: 'person',
      note: 'Cover undo',
      comments: ['Say how it is undone'],
    })
    // The pick made ahead is void once the user sends the step back.
    expect(view.waiting).toEqual([])
    expect(h.engine.get(task.id).rounds.some((r) => r.stepId === 'build')).toBe(false)

    await h.engine.report(design, { outcome: null, note: null, artifactId: 'art_x' })
    await h.engine.pick(design, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'Plain work' },
    ])
    const reviewing = h.engine.get(task.id).rounds.findLast((r) => r.stepId === 'design')!
    await h.engine.review(task.id, reviewing.id, true, null)
    await h.settle()
    const build = h.engine.get(task.id).rounds.find((r) => r.stepId === 'build')!
    expect(build).toMatchObject({ state: 'working', by: { agentId: 'codex', model: 'gpt' } })

    const ship = await h.engine.report(h.sessionOf(task.id, 'build'), done)
    expect(ship.next).toEqual({ kind: 'person', steps: ['ship'] })
    const person = h.engine.get(task.id).rounds.find((r) => r.stepId === 'ship')!
    await expect(h.engine.answer(task.id, person.id, 'Maybe', null)).rejects.toThrow()
    const ended = await h.engine.answer(task.id, person.id, 'Yes', null)
    expect(ended).toMatchObject({ status: 'done', end: 'done' })
    expect(h.events.attention).toContain('Add an export button:ended')
  })

  it('uses a pin over Auto and holds a step whose pinned agent cannot run', async () => {
    const h = await harness({
      workflows: { reviewed: REVIEWED },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'], { disabled: true })],
    })
    const task = await h.start('reviewed')
    await h.engine.pinStep(task.id, 'build', { agentId: 'codex', model: 'gpt', effort: null })
    const design = h.sessionOf(task.id, 'design')
    h.documents.add('art_x')
    const report = await h.engine.report(design, { outcome: null, note: null, artifactId: 'art_x' })
    expect(report.next).toEqual({ kind: 'review' })
    const round = h.engine.get(task.id).rounds[0]!
    const view = await h.engine.review(task.id, round.id, true, null)
    expect(view.waiting).toEqual([
      expect.objectContaining({
        stepId: 'build',
        blocked: { kind: 'unusable', agentId: 'codex', why: 'disabled' },
      }),
    ])
    expect(view.needs).toEqual([expect.objectContaining({ kind: 'blocked', stepId: 'build' })])
    const pinned = await h.engine.pinStep(task.id, 'build', {
      agentId: 'claude-code',
      model: 'opus',
      effort: null,
    })
    expect(pinned.rounds.find((r) => r.stepId === 'build')?.pickedBy).toEqual({ kind: 'task_pin' })
  })

  it(`works at most ${DEFAULT_WORKING_STEPS} step sessions at once across tasks`, async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    for (let i = 0; i < DEFAULT_WORKING_STEPS + 1; i++) await h.start('parallel')
    const states = h.engine.list().map((t) => h.engine.get(t.id).rounds[0]!.state)
    expect(states.filter((s) => s === 'working')).toHaveLength(DEFAULT_WORKING_STEPS)
    expect(states.filter((s) => s === 'queued')).toHaveLength(1)
    const busy = h.engine.list().find((t) => h.engine.get(t.id).rounds[0]!.state === 'working')!
    await h.engine.cancel(busy.id)
    await h.settle()
    expect(h.engine.list().every((t) => h.engine.get(t.id).rounds[0]!.state !== 'queued')).toBe(
      true,
    )
  })

  it('reminds a step that ends its turn without a report once, then waits for the user', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    h.engine.turnEnded(session, { byUser: false })
    await h.settle()
    expect(h.sent.at(-1)).toMatchObject({ sessionId: session })
    expect(h.sent.at(-1)!.text).toContain('report_step')
    h.engine.turnEnded(session, { byUser: false })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]!.stuck?.reason).toBe('no_report')
    expect(h.engine.working(session)).toBe(false)
    await h.engine.retry(task.id, 'split', 'Please finish')
    expect(h.engine.get(task.id).rounds[0]!.state).toBe('working')
    expect(h.sent.at(-1)!.text).toContain('Please finish')
  })

  it('waits with the error of a failed turn, without a reminder or using it up', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    const round = () => h.engine.get(task.id).rounds[0]!
    const error = 'exceeded retry limit, last status: 429 Too Many Requests'
    const before = h.sent.length
    h.engine.turnEnded(session, { byUser: false, error })
    await h.settle()
    expect(h.sent).toHaveLength(before)
    expect(round()).toMatchObject({ state: 'stuck', stuck: { reason: 'no_report', detail: error } })

    // Once it carries on, a turn that does end without a report still gets its one reminder.
    await h.engine.retry(task.id, 'split', 'Go on')
    const retried = h.sent.length
    h.engine.turnEnded(session, { byUser: false })
    await h.settle()
    expect(h.sent).toHaveLength(retried + 1)
    expect(round().state).toBe('working')

    // The same while it owes its picks.
    await h.engine.report(session, done)
    expect(round().state).toBe('picking')
    const picking = h.sent.length
    h.engine.turnEnded(session, { byUser: false, error })
    await h.settle()
    expect(h.sent).toHaveLength(picking)
    expect(round()).toMatchObject({ state: 'stuck', stuck: { reason: 'no_pick', detail: error } })
  })

  it('stops a step whose session is closing with that reason (#9258)', async () => {
    let refusal = new HostError('busy', 'The session is starting', { status: 'starting' })
    const h = await harness({
      workflows: { parallel: PARALLEL },
      send: async () => {
        throw refusal
      },
    })
    const task = await h.start('parallel')
    const round = () => h.engine.get(task.id).rounds[0]!
    // Busy for another reason, it goes on once that has passed.
    await h.engine.note(task.id, 'A note')
    await h.settle()
    expect(round().state).toBe('working')

    refusal = new HostError('busy', 'The session is being closed', { reason: 'closing' })
    h.engine.turnEnded(h.sessionOf(task.id, 'split'), { byUser: false })
    await h.settle()
    expect(round()).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'start_failed', detail: 'The session is being closed' },
    })
  })

  it('takes a whole structured report from a failed turn, and else waits with its error', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const error = 'stream disconnected'
    const failed = await h.start('parallel')
    const before = h.sent.length
    h.engine.turnEnded(h.sessionOf(failed.id, 'split'), {
      byUser: false,
      structuredReport: true,
      output: 'Still working on it.',
      error,
    })
    await h.settle()
    expect(h.sent).toHaveLength(before)
    expect(h.engine.get(failed.id).rounds[0]!.stuck).toEqual({ reason: 'no_report', detail: error })

    const finished = await h.start('parallel')
    h.engine.turnEnded(h.sessionOf(finished.id, 'split'), {
      byUser: false,
      structuredReport: true,
      output: '```kettu-step-report\n{"outcome":"Done","note":"Split"}\n```',
      error,
    })
    await h.settle()
    expect(h.engine.get(finished.id).rounds[0]!.outcome).toBe('Done')
  })

  it('holds a step a used-up plan limit stopped, without a reminder, until its session goes on', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    const before = h.sent.length
    const held = { kind: 'limit', agentId: 'claude-code', resetsAt: 5_000 }
    h.engine.turnEnded(session, { byUser: false, limit: { continuesAt: 5_000 } })
    h.engine.turnEnded(session, { byUser: false, limit: { continuesAt: 5_000 } })
    await h.settle()
    expect(h.sent).toHaveLength(before)
    const view = h.engine.get(task.id)
    expect(view.rounds[0]).toMatchObject({ state: 'working', stuck: null })
    expect(view.needs).toEqual([{ kind: 'blocked', stepId: 'split', reason: held }])
    expect(h.engine.list()[0]).toMatchObject({ needsYou: true, error: false, running: false })
    expect(h.events.attention).toEqual(['Add an export button:needs-you'])

    // The session's carry-on waits for a later window, then is turned off: the time follows it.
    h.engine.turnLimit(session, { continuesAt: 9_000 })
    await h.settle()
    expect(h.engine.get(task.id).needs).toEqual([
      { kind: 'blocked', stepId: 'split', reason: { ...held, resetsAt: 9_000 } },
    ])
    h.engine.turnLimit(session, {
      continuesAt: null,
      continuePaused: { reason: 'cold_cache', contextTokens: 342_000 },
      limitResetsAt: 12_000,
    })
    await h.settle()
    expect(h.engine.get(task.id).needs).toEqual([
      {
        kind: 'blocked',
        stepId: 'split',
        reason: {
          ...held,
          resetsAt: null,
          continuePaused: { reason: 'cold_cache', contextTokens: 342_000 },
          limitResetsAt: 12_000,
        },
      },
    ])

    // Persisted cold-cache blocked metadata survives a host restart through `isBlocked`.
    const restartedCold = await harness({
      workflows: { parallel: PARALLEL },
      stored: [...h.store.values()],
    })
    expect(restartedCold.engine.get(task.id).needs).toEqual([
      {
        kind: 'blocked',
        stepId: 'split',
        reason: {
          ...held,
          resetsAt: null,
          continuePaused: { reason: 'cold_cache', contextTokens: 342_000 },
          limitResetsAt: 12_000,
        },
      },
    ])

    h.engine.turnLimit(session, { continuesAt: null })
    await h.settle()
    expect(h.engine.get(task.id).needs).toEqual([
      { kind: 'blocked', stepId: 'split', reason: { ...held, resetsAt: null } },
    ])

    // A restart leaves the held step to its session's own carry-on.
    const restarted = await harness({
      workflows: { parallel: PARALLEL },
      stored: [...h.store.values()],
    })
    expect(restarted.sent).toEqual([])
    expect(restarted.engine.get(task.id).needs).toHaveLength(1)

    // Its session goes on: the step works again and owes its report as before.
    h.engine.turnLimit(session, null)
    await h.settle()
    expect(h.engine.get(task.id).needs).toEqual([])
    h.engine.turnEnded(session, { byUser: false })
    await h.settle()
    expect(h.sent.at(-1)!.text).toContain('report_step')
    expect((await h.engine.report(session, done)).accepted).toBe(true)
  })

  it('takes a step stuck by a turn that a plan limit turns out to have stopped for a held one', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    h.engine.turnEnded(session, { byUser: false })
    h.engine.turnEnded(session, { byUser: false })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]!.stuck?.reason).toBe('no_report')
    h.engine.turnLimit(session, { continuesAt: 5_000 })
    await h.settle()
    const view = h.engine.get(task.id)
    expect(view.rounds[0]).toMatchObject({ state: 'working', stuck: null })
    expect(view.needs).toEqual([
      {
        kind: 'blocked',
        stepId: 'split',
        reason: { kind: 'limit', agentId: 'claude-code', resetsAt: 5_000 },
      },
    ])
  })

  it('retries a held step in its session, or starts it again with someone pinned', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    h.engine.turnEnded(session, { byUser: false, limit: { continuesAt: null } })
    await h.settle()
    await h.engine.retry(task.id, 'split', 'Try again now')
    expect(h.sent.at(-1)).toMatchObject({ sessionId: session })
    expect(h.sent.at(-1)!.text).toContain('Try again now')
    expect(h.engine.get(task.id).needs).toEqual([])

    h.engine.turnEnded(session, { byUser: false, limit: { continuesAt: 5_000 } })
    await h.settle()
    const view = await h.engine.pinStep(task.id, 'split', {
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })
    await h.settle()
    // Its session stops, carry-on included, and the pinned agent starts the step afresh.
    expect(h.cancelled).toContain(session)
    expect(view.needs).toEqual([])
    const rounds = h.engine.get(task.id).rounds.filter((r) => r.stepId === 'split')
    expect(rounds.map((r) => r.state)).toEqual(['stopped', 'working'])
    expect(rounds[1]).toMatchObject({ by: { agentId: 'codex', model: 'gpt' } })
    expect(h.created.at(-1)).toMatchObject({ agentId: 'codex' })
    expect(rounds[1]!.sessionId).not.toBe(session)
  })

  it('drops a reminder still queued once its step reported or picked', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    h.engine.turnEnded(session, { byUser: false })
    await h.settle()
    const report = h.sent.at(-1)!
    expect(report.text).toContain('report_step')
    // Queued behind the user's message, it goes out only while the step still owes its report.
    expect(report.due?.()).toBe(true)
    await h.engine.report(session, done)
    expect(report.due?.()).toBe(false)

    h.engine.turnEnded(session, { byUser: false })
    await h.settle()
    const pick = h.sent.at(-1)!
    expect(pick.text).toContain('pick_step_agents')
    expect(pick.due?.()).toBe(true)
    await h.engine.pick(session, [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'UI' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'API' },
    ])
    expect(pick.due?.()).toBe(false)
    expect(report.due?.()).toBe(false)
  })

  it('drops a reminder still queued once its task is cancelled', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    h.engine.turnEnded(session, { byUser: false })
    await h.settle()
    const reminder = h.sent.at(-1)!
    expect(reminder.due?.()).toBe(true)
    await h.engine.cancel(task.id)
    expect(reminder.due?.()).toBe(false)
  })

  it('carries on after a restart from the stored task', async () => {
    const first = await harness({ workflows: { parallel: PARALLEL } })
    const task = await first.start('parallel')
    const stored = [...first.store.values()]
    expect(stored).toHaveLength(1)
    const second = await harness({ workflows: { parallel: PARALLEL }, stored })
    expect(second.engine.get(task.id).rounds[0]!.state).toBe('working')
    second.sessions.add(second.engine.get(task.id).rounds[0]!.sessionId!)
    // The step that was working is told to finish and report.
    expect(second.sent.at(-1)?.text).toContain('restarted')
    const report = await second.engine.report(
      second.engine.get(task.id).rounds[0]!.sessionId!,
      done,
    )
    expect(report.accepted).toBe(true)
  })

  it('hands a step its tools whoever does it, and holds it only for a tool the host lacks', async () => {
    const lacking = agent('claude-code', ['opus', 'sonnet'])
    const h = await harness({
      workflows: { tools: TOOLS },
      known: { mcp: ['docs'], skills: ['review-kit'] },
      agents: [lacking],
    })
    const task = await h.start('tools')
    const view = h.engine.get(task.id)
    expect(h.created).toHaveLength(0)
    expect(view.waiting).toEqual([
      expect.objectContaining({
        stepId: 'research',
        blocked: { kind: 'tools', missing: ['docs', 'review-kit'] },
      }),
    ])
    expect(view.needs).toEqual([expect.objectContaining({ kind: 'blocked', stepId: 'research' })])

    // Installed and on, they go to the step's session even though the agent's own list has neither.
    lacking.mcp = new Set(['docs'])
    lacking.skills = new Set(['review-kit'])
    h.engine.recheck()
    await h.settle()
    expect(h.created).toHaveLength(1)
    const round = h.engine.get(task.id).rounds[0]!
    expect(round.state).toBe('working')
    expect(h.engine.toolsOf({ taskId: task.id, stepId: 'research', roundId: round.id })).toEqual({
      mcp: ['docs'],
      skills: ['review-kit'],
    })
  })

  it('hands a step its role, and gives whoever picks for it the role’s suggestions as a hint only', async () => {
    const h = await harness({
      workflows: { roles: ROLES },
      roles: { reviewer: { name: 'Reviewer', suggests: { agent: 'codex', model: 'gpt-5' } } },
    })
    const task = await h.start('roles')
    expect(h.created).toHaveLength(1)
    expect(h.created[0]!.role).toBeUndefined()
    const report = await h.engine.report(h.sessionOf(task.id, 'build'), done)
    expect(report.facts?.steps).toEqual([
      expect.objectContaining({
        id: 'check',
        role: { name: 'Reviewer', suggests: { agent: 'codex', model: 'gpt-5' } },
      }),
    ])
    // The pick is the agent's own: the suggestion pins nothing.
    const picked = await h.engine.pick(h.sessionOf(task.id, 'build'), [
      { step: 'check', agent: 'claude-code', model: 'opus', effort: null, reason: 'cheap' },
    ])
    expect(picked.accepted).toBe(true)
    await h.settle()
    expect(h.created[1]).toMatchObject({ agentId: 'claude-code', role: 'reviewer' })
  })

  it('holds a step as talking after turns that answered the user until retried', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    const before = h.sent.length
    h.engine.turnEnded(session, { byUser: true })
    h.engine.turnEnded(session, { byUser: true })
    h.engine.turnEnded(session, { byUser: true })
    await h.settle()
    expect(h.sent).toHaveLength(before)
    const heldView = h.engine.get(task.id)
    expect(heldView.running).toBe(false)
    expect(heldView.needsYou).toBe(false)
    expect(heldView.steps[0]).toMatchObject({ state: 'waiting', heldByUser: 'talking' })
    expect(heldView.rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'talking',
    })
    // Once the user lets it keep going, the agent's own turn owes the report again.
    await h.engine.retry(task.id, 'split', null)
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]!.heldByUser).toBeUndefined()
    h.engine.turnEnded(session, { byUser: false })
    await h.settle()
    expect(h.sent.at(-1)!.text).toContain('report_step')
    expect(h.engine.get(task.id).rounds[0]!.state).toBe('working')
  })

  it('tells a step that was picking after a restart to pick, not to report', async () => {
    const first = await harness({ workflows: { parallel: PARALLEL } })
    const task = await first.start('parallel')
    const session = first.sessionOf(task.id, 'split')
    await first.engine.report(session, done)
    await first.settle()
    const second = await harness({
      workflows: { parallel: PARALLEL },
      stored: [...first.store.values()],
    })
    await second.settle()
    const resume = second.sent.find((m) => m.sessionId === session)!.text
    expect(resume).toContain('pick_step_agents')
    expect(resume).toContain('"front"')
    expect(resume).toContain('"back"')
    expect(resume).not.toContain('call `report_step`')
  })

  it('refuses a workflow whose outcome neither goes on nor ends', async () => {
    const h = await harness()
    const entry = await h.library.add({
      kind: 'file',
      name: 'nowhere.yaml',
      text: `format: 1
name: Nowhere
steps:
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        end: done
      - name: Lost
        end: null
`,
    })
    expect(entry.problems).toEqual([
      expect.objectContaining({
        at: 'steps[0].outcomes[1]',
        message: expect.stringContaining('needs to'),
      }),
    ])
    await expect(h.start(entry.id)).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('stops a step session that was still starting when the task was cancelled', async () => {
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const h = await harness({ workflows: { parallel: PARALLEL }, starting: () => gate })
    const task = await h.start('parallel')
    expect(h.engine.get(task.id).rounds[0]!.state).toBe('starting')
    await h.engine.cancel(task.id)
    // A cancel before the session has a turn stops nothing; it must come once its prompt went.
    const early = h.cancelled.length
    release()
    await h.settle()
    const round = h.engine.get(task.id).rounds[0]!
    expect(round.state).toBe('stopped')
    expect(h.cancelled.slice(early)).toEqual([round.sessionId])
  })

  it('gives a step whose session was made before a restart the whole task again', async () => {
    const first = await harness({ workflows: { parallel: PARALLEL } })
    const task = await first.start('parallel')
    const stored = structuredClone([...first.store.values()])
    const round = stored[0]!.rounds[0]!
    // The host stopped after the step's session was made, before it was marked working.
    round.state = 'starting'
    const session = round.sessionId!
    const second = await harness({
      workflows: { parallel: PARALLEL },
      stored,
      live: [session],
    })
    await second.settle()
    expect(second.created).toHaveLength(0)
    const sent = second.sent.filter((m) => m.sessionId === session).map((m) => m.text)
    expect(sent.at(-1)).toContain('## The task\n\nAdd an export button')
    expect(second.engine.get(task.id).rounds[0]!.state).toBe('working')
  })

  it('notifies from the task itself when it needs the user, and stays quiet when cancelled', async () => {
    const h = await harness({ workflows: { ask: ASK_FIRST, parallel: PARALLEL } })
    const asked = await h.start('ask')
    // No step has a session yet; the task still notifies.
    expect(h.engine.get(asked.id).needs).toEqual([expect.objectContaining({ kind: 'person' })])
    expect(h.events.attention).toEqual(['Add an export button:needs-you'])

    h.events.attention.length = 0
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    // A step's session asking notifies by itself, however often it asks.
    h.engine.waiting(session, true)
    h.engine.waiting(session, false)
    h.engine.waiting(session, true)
    await h.settle()
    expect(h.engine.get(task.id).needs).toEqual([expect.objectContaining({ kind: 'asking' })])
    expect(h.events.attention).toEqual([])

    const cancelled = await h.engine.cancel(task.id)
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.unread).toBe(false)
    expect(cancelled.needs).toEqual([])
    expect(h.events.attention).toEqual([])
  })

  it('sends a review back only with a note or an open comment', async () => {
    const h = await harness({ workflows: { reviewed: REVIEWED }, comments: [] })
    const task = await h.start('reviewed')
    const design = h.sessionOf(task.id, 'design')
    h.documents.add('art_x')
    await h.engine.report(design, { outcome: null, note: null, artifactId: 'art_x' })
    await h.engine.pick(design, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'Plain work' },
    ])
    const round = h.engine.get(task.id).rounds[0]!
    await expect(h.engine.review(task.id, round.id, false, '  ')).rejects.toMatchObject({
      code: 'invalid_params',
    })
    expect(h.engine.get(task.id).rounds[0]!.state).toBe('reviewing')
    expect(h.engine.get(task.id).arrows.find((a) => a.from === 'design')?.taken).toBe(0)
    const view = await h.engine.review(task.id, round.id, false, 'Cover undo')
    expect(view.rounds.find((r) => r.n === 2)?.sentBack).toMatchObject({ note: 'Cover undo' })
  })

  it(`runs at most ${MAX_TASK_STEPS} steps of one task at once, and the host's total across tasks`, async () => {
    let limit = DEFAULT_WORKING_STEPS
    const h = await harness({ workflows: { wide: WIDE }, workingLimit: () => limit })
    const task = await h.start('wide')
    const split = h.sessionOf(task.id, 'split')
    await h.engine.report(split, done)
    await h.engine.pick(
      split,
      ['a', 'b', 'c', 'd'].map((step) => ({
        step,
        agent: 'claude-code',
        model: 'sonnet',
        effort: null,
        reason: 'x',
      })),
    )
    await h.settle()
    const branches = () =>
      h.engine
        .get(task.id)
        .rounds.filter((r) => r.stepId !== 'split')
        .map((r) => r.state)
    expect(branches().filter((s) => s === 'working')).toHaveLength(MAX_TASK_STEPS)
    expect(branches().filter((s) => s === 'queued')).toHaveLength(1)

    // Another task still starts beside it.
    const other = await h.start('wide')
    expect(h.engine.get(other.id).rounds[0]!.state).toBe('working')

    // The host's total holds the rest back, and a higher one lets them go.
    limit = 4
    const third = await h.start('wide')
    expect(h.engine.get(third.id).rounds[0]!.state).toBe('queued')
    limit = 5
    h.engine.limitChanged()
    await h.settle()
    expect(h.engine.get(third.id).rounds[0]!.state).toBe('working')
    expect(branches().filter((s) => s === 'queued')).toHaveLength(1)
  })

  it('honors limits.parallel: 1 (serial) and limits.parallel: 5, capped by the global working-steps limit', async () => {
    const makeWideSix = (parallel: number) => `format: 2
name: Wide six (${parallel})
limits:
  parallel: ${parallel}
steps:
  - id: split
    name: Split
    prompt: Split into six.
    next: [a, b, c, d, e, f]
  - id: a
    name: A
    prompt: A.
    next: join
  - id: b
    name: B
    prompt: B.
    next: join
  - id: c
    name: C
    prompt: C.
    next: join
  - id: d
    name: D
    prompt: D.
    next: join
  - id: e
    name: E
    prompt: E.
    next: join
  - id: f
    name: F
    prompt: F.
    next: join
  - id: join
    name: Join
    prompt: Combine all branches.
    next: done
`
    const sixPicks = ['a', 'b', 'c', 'd', 'e', 'f'].map((step) => ({
      step,
      agent: 'claude-code' as const,
      model: 'sonnet',
      effort: null,
      reason: 'branch',
    }))

    // 1. limits.parallel: 1 runs strictly 1 branch at a time even when global limit is 6.
    const hSerial = await harness({
      workflows: { serial: makeWideSix(1) },
      workingLimit: () => 6,
    })
    const serialTask = await hSerial.start('serial')
    const serialSplit = hSerial.sessionOf(serialTask.id, 'split')
    await hSerial.engine.report(serialSplit, done)
    await hSerial.engine.pick(serialSplit, sixPicks)
    await hSerial.settle()
    const serialStates = () =>
      hSerial.engine
        .get(serialTask.id)
        .rounds.filter((r) => r.stepId !== 'split')
        .map((r) => r.state)
    expect(serialStates().filter((s) => s === 'working')).toHaveLength(1)
    expect(serialStates().filter((s) => s === 'queued')).toHaveLength(5)

    // Completing the running branch starts the next single branch.
    const firstBranchSession = hSerial.sessionOf(serialTask.id, 'a')
    await hSerial.engine.report(firstBranchSession, done)
    await hSerial.settle()
    expect(serialStates().filter((s) => s === 'done')).toHaveLength(1)
    expect(serialStates().filter((s) => s === 'working')).toHaveLength(1)
    expect(serialStates().filter((s) => s === 'queued')).toHaveLength(4)

    // 2. limits.parallel: 5 runs 5 branches at once when global limit >= 5, and is capped when global limit < 5.
    let globalLimit = 2
    const hFive = await harness({
      workflows: { five: makeWideSix(5) },
      workingLimit: () => globalLimit,
    })
    const fiveTask = await hFive.start('five')
    const fiveSplit = hFive.sessionOf(fiveTask.id, 'split')
    await hFive.engine.report(fiveSplit, done)
    await hFive.engine.pick(fiveSplit, sixPicks)
    await hFive.settle()
    const fiveStates = () =>
      hFive.engine
        .get(fiveTask.id)
        .rounds.filter((r) => r.stepId !== 'split')
        .map((r) => r.state)
    // Global limit 2 caps workflow limits.parallel: 5 to 2 active branches.
    expect(fiveStates().filter((s) => s === 'working')).toHaveLength(2)
    expect(fiveStates().filter((s) => s === 'queued')).toHaveLength(4)

    // Raising global limit to 8 lets the task expand up to its own limits.parallel: 5 (leaving 1 queued).
    globalLimit = 8
    hFive.engine.limitChanged()
    await hFive.settle()
    expect(fiveStates().filter((s) => s === 'working')).toHaveLength(5)
    expect(fiveStates().filter((s) => s === 'queued')).toHaveLength(1)
  })

  it('keeps what steps hand over and the conversation a task started from, and tells it at the end', async () => {
    const h = await harness({
      workflows: { ship: SHIP },
      files: ['/wt/task/dist/app.dmg'],
      pullRequests: { s2: ['https://github.com/acme/app/pull/7'] },
    })
    const task = await h.start('ship', { model: 'opus' }, { sessionId: 'chat' })
    expect(h.engine.list()[0]).toMatchObject({ id: task.id, from: { sessionId: 'chat' } })
    expect(h.store.get(task.id)!.from).toEqual({ sessionId: 'chat' })

    const design = h.sessionOf(task.id, 'design')
    h.documents.add('art_d')
    const reported = await h.engine.report(design, {
      outcome: null,
      note: null,
      artifactId: 'art_d',
      deliverables: [
        { kind: 'link', title: 'Spec', detail: null, url: 'https://example.com/spec' },
      ],
    })
    expect(reported.accepted).toBe(true)
    await h.engine.pick(design, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'Plain work' },
    ])
    await h.settle()

    const build = h.sessionOf(task.id, 'build')
    const installer = {
      kind: 'file' as const,
      title: 'Installer',
      detail: 'macOS',
      path: 'dist/app.dmg',
    }
    const refused = await h.engine.report(build, {
      ...done,
      deliverables: [installer, { kind: 'file', title: 'Logs', detail: null, path: 'logs.zip' }],
    })
    expect(refused.accepted).toBe(false)
    expect(refused.checks.find((c) => c.check === 'deliverables')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('logs.zip'),
    })
    const ended = await h.engine.report(build, { ...done, deliverables: [installer] })
    expect(ended.next).toEqual({ kind: 'end', end: 'done' })

    const delivered = [
      { kind: 'pull_request', url: 'https://github.com/acme/app/pull/7' },
      { kind: 'link', title: 'Spec', detail: null, url: 'https://example.com/spec' },
      { ...installer, path: '/wt/task/dist/app.dmg' },
      { kind: 'document', artifactId: 'art_d', version: 1, title: 'Design' },
    ]
    expect(h.engine.get(task.id).deliverables).toEqual(delivered)
    expect(h.events.ended).toHaveLength(1)
    const { view, written } = h.events.ended[0]!
    expect(written).toBe(false)
    expect(view).toMatchObject({ status: 'done', from: { sessionId: 'chat' } })
    expect(deliveryOf(view, null, 5_000)).toEqual({
      taskId: task.id,
      title: 'Ship',
      status: 'done',
      steps: 2,
      durationMs: 0,
      deliverables: delivered,
      result: 'Did it and ran the checks.',
      written: null,
    })

    // What the host stored reads back, and so does a round stored before deliverables.
    const stored = h.store.get(task.id)!
    expect(taskRecordOf(stored)?.rounds[1]!.deliverables).toEqual([
      { ...installer, path: '/wt/task/dist/app.dmg' },
    ])
    const older = structuredClone(stored)
    for (const round of older.rounds) delete round.deliverables
    expect(taskRecordOf(older)).not.toBeNull()
    const bad = structuredClone(stored)
    bad.rounds[0]!.deliverables = [{ kind: 'link', title: 'x', detail: null, url: 'file:///etc' }]
    expect(taskRecordOf(bad)).toBeNull()
  })

  it('tells only a task that started from a conversation when it is cancelled', async () => {
    const h = await harness({ workflows: { ship: SHIP } })
    const plain = await h.start('ship')
    await h.engine.cancel(plain.id)
    expect(h.events.ended).toEqual([])
    const fromCard = await h.start('ship', { model: 'opus' }, { sessionId: 'chat' })
    await h.engine.cancel(fromCard.id)
    expect(h.events.ended.map((e) => e.view.status)).toEqual(['cancelled'])
    expect(deliveryOf(h.events.ended[0]!.view, 'claude-code', 9_000)).toMatchObject({
      status: 'cancelled',
      steps: 1,
      written: null,
    })
  })

  it('keeps a task only once it is not running, and deletes its step sessions with it', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    await expect(h.engine.delete(task.id)).rejects.toMatchObject({ code: 'conflict' })
    await h.engine.cancel(task.id)
    expect(h.cancelled).toEqual([h.created.length > 0 ? 's1' : ''])
    await h.engine.delete(task.id)
    expect(h.store.has(task.id)).toBe(false)
    expect(h.sessions.has('s1')).toBe(false)
  })

  it('refuses report_step while a question awaits the user, then accepts once answered', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')

    h.engine.waiting(session, true)
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]!.asking).toBe(true)

    const refused = await h.engine.report(session, done)
    expect(refused.accepted).toBe(false)
    expect(refused.next).toEqual({ kind: 'retry' })
    expect(refused.checks).toContainEqual({
      check: 'answered',
      ok: false,
      detail: expect.stringContaining('report_step'),
    })
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({ state: 'working', asking: true })

    // Once the user answers, the report is accepted normally.
    h.engine.waiting(session, false)
    h.engine.turnStarted(session, { byUser: false })
    await h.settle()
    const accepted = await h.engine.report(session, done)
    expect(accepted.accepted).toBe(true)
    expect(accepted.checks.some((c) => c.check === 'answered')).toBe(false)
  })

  it('includes the unanswered waiting_for_user question when refusing report_step (#14109)', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')

    const asked = await h.engine.report(session, {
      outcome: null,
      note: null,
      artifactId: null,
      question: 'Approve deploying the hotfix?',
    })
    expect(asked.accepted).toBe(true)

    // Inter-session turn (byUser: false) does not answer the question, and report_step names the open question.
    h.engine.turnStarted(session, { byUser: false })
    const refused = await h.engine.report(session, done)
    expect(refused.accepted).toBe(false)
    expect(refused.checks).toContainEqual({
      check: 'answered',
      ok: false,
      detail: expect.stringContaining('Approve deploying the hotfix?'),
    })
  })

  it('pauses turnEnded reminders while an async question awaits the user', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    const before = h.sent.length

    h.engine.waiting(session, true)
    h.engine.turnEnded(session, { byUser: false })
    h.engine.turnEnded(session, { byUser: false })
    await h.settle()

    expect(h.sent).toHaveLength(before)
    const view = h.engine.get(task.id)
    expect(view.rounds[0]).toMatchObject({ state: 'working', asking: true, stuck: null })
    expect(view.needs).toEqual([
      { kind: 'asking', stepId: 'split', roundId: view.rounds[0]!.id, sessionId: session },
    ])
  })

  it('starts the reply turn cleanly when answered, but wakes the step when skipped while idle', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')

    // Case 1: User answers the async question after turnEnded. settlePermission calls waiting(false)
    // synchronously before the async question handler's microtask starts the reply turn.
    h.engine.waiting(session, true)
    h.engine.turnEnded(session, { byUser: false })
    await h.settle()
    const beforeAnswer = h.sent.length

    h.engine.waiting(session, false)
    queueMicrotask(() => {
      h.engine.turnStarted(session, { byUser: false })
    })
    await h.settle()
    expect(h.sent).toHaveLength(beforeAnswer)
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      asking: false,
      stuck: null,
    })

    // Case 2: Turn ends while another async question is open, then the user skips/cancels it
    // without starting a new turn -> the step is reminded instead of hanging silently.
    h.engine.waiting(session, true)
    h.engine.turnEnded(session, { byUser: false })
    await h.settle()
    expect(h.sent).toHaveLength(beforeAnswer)

    h.engine.waiting(session, false)
    await h.settle()
    expect(h.sent).toHaveLength(beforeAnswer + 1)
    expect(h.sent.at(-1)).toMatchObject({ sessionId: session })
    expect(h.sent.at(-1)!.text).toContain('report_step')
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      asking: false,
      stuck: null,
    })
  })

  it('holds the step instead of reminding when a question is skipped after a user chat turn', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    const before = h.sent.length

    h.engine.waiting(session, true)
    h.engine.turnEnded(session, { byUser: false })
    await h.settle()
    // A user chat turn runs and ends while the async question card stays open.
    h.engine.turnStarted(session, { byUser: true, text: 'Let us discuss first' })
    h.engine.turnEnded(session, { byUser: true, userText: 'Let us discuss first' })
    await h.settle()
    expect(h.sent).toHaveLength(before)

    // Skipping the question card afterwards holds the step for the user instead of reminding.
    h.engine.waiting(session, false)
    await h.settle()
    expect(h.sent).toHaveLength(before)
    expect(h.engine.get(task.id).running).toBe(false)
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      asking: false,
      stuck: null,
      heldByUser: 'talking',
    })
  })

  it('does not send a reminder when a question is cleared before the turn ends', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')
    const before = h.sent.length

    h.engine.waiting(session, true)
    h.engine.waiting(session, false)
    await h.settle()
    expect(h.sent).toHaveLength(before)
  })

  it('withdraws pending requests and clears asking whenever a round leaves working state', async () => {
    // 1. Entering reviewing (afterReport) and done (follow)
    const h = await harness({ workflows: { reviewed: REVIEWED } })
    const reviewed = await h.start('reviewed')
    const design = h.sessionOf(reviewed.id, 'design')
    h.documents.add('art_x')
    await h.engine.report(design, { outcome: null, note: null, artifactId: 'art_x' })
    // Even if a non-blocking question opens during picking, moving to reviewing clears it.
    h.engine.waiting(design, true)
    await h.settle()
    expect(h.engine.get(reviewed.id).rounds[0]!.asking).toBe(true)

    await h.engine.pick(design, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'Plain work' },
    ])
    const reviewingRound = h.engine.get(reviewed.id).rounds[0]!
    expect(reviewingRound).toMatchObject({ state: 'reviewing', asking: false })
    expect(h.withdrawn).toContain(design)

    // A late waiting(true) on a non-working round does not re-mark it asking.
    h.engine.waiting(design, true)
    await h.settle()
    expect(h.engine.get(reviewed.id).rounds[0]!.asking).toBe(false)

    // Approving moves the round to done and withdraws pending requests.
    const beforeApprove = h.withdrawn.length
    await h.engine.review(reviewed.id, reviewingRound.id, true, null)
    await h.settle()
    expect(h.engine.get(reviewed.id).rounds[0]).toMatchObject({ state: 'done', asking: false })
    expect(h.withdrawn.slice(beforeApprove)).toContain(design)

    // 2. Cancelling a task with an idle round waiting on an async question stops it, withdraws
    // pending requests, clears asking, and never fires a deferred reminder.
    const build = h.sessionOf(reviewed.id, 'build')
    h.engine.waiting(build, true)
    h.engine.turnEnded(build, { byUser: false })
    await h.settle()
    const beforeCancelWithdrawn = h.withdrawn.length
    const beforeCancelSent = h.sent.length
    await h.engine.cancel(reviewed.id)
    h.engine.waiting(build, false)
    await h.settle()
    expect(h.engine.get(reviewed.id).rounds.find((r) => r.stepId === 'build')).toMatchObject({
      state: 'stopped',
      asking: false,
    })
    expect(h.withdrawn.slice(beforeCancelWithdrawn)).toContain(build)
    expect(h.sent).toHaveLength(beforeCancelSent)

    // 3. Sticking a round also clears asking and withdraws pending requests.
    const stuckTask = await h.start('reviewed')
    const stuckSession = h.sessionOf(stuckTask.id, 'design')
    const beforeStick = h.withdrawn.length
    h.engine.turnEnded(stuckSession, { byUser: false })
    h.engine.turnEnded(stuckSession, { byUser: false })
    await h.settle()
    expect(h.engine.get(stuckTask.id).rounds[0]).toMatchObject({ state: 'stuck', asking: false })
    expect(h.withdrawn.slice(beforeStick)).toContain(stuckSession)
  })

  it('clears stale asking flags on restart', async () => {
    const first = await harness({ workflows: { parallel: PARALLEL } })
    const task = await first.start('parallel')
    const session = first.sessionOf(task.id, 'split')
    first.engine.waiting(session, true)
    await first.settle()
    expect(first.store.get(task.id)!.rounds[0]!.asking).toBe(true)

    const second = await harness({
      workflows: { parallel: PARALLEL },
      stored: [...first.store.values()],
      live: [session],
    })
    expect(second.engine.get(task.id).rounds[0]!.asking).toBe(false)
    expect((await second.engine.report(session, done)).accepted).toBe(true)
  })

  it('keeps a reused round queued until its start prompt is delivered, then marks it working', async () => {
    const h = await harness({
      workflows: { reviewed: REVIEWED },
      send: async () => 'queued',
    })
    const task = await h.start('reviewed')
    const design = h.sessionOf(task.id, 'design')
    h.documents.add('art_q')
    await h.engine.report(design, { outcome: null, note: null, artifactId: 'art_q' })
    await h.engine.pick(design, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'Plain work' },
    ])
    const r1 = h.engine.get(task.id).rounds[0]!
    await h.engine.review(task.id, r1.id, false, 'Tighten the scope')
    await h.settle()

    // Round 2 reused the session and asked to wake interruptible waits, but dispatch stayed queued.
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]!.text).toContain('starts again (round 2)')
    expect(h.sent[0]!.options?.wakeInterruptible).toBe(true)
    expect(h.sent[0]!.due?.()).toBe(true)

    const queuedView = h.engine.get(task.id)
    expect(queuedView.rounds[1]).toMatchObject({
      n: 2,
      state: 'queued',
      startedAt: null,
      sessionId: design,
    })
    expect(queuedView.steps.find((s) => s.id === 'design')?.state).toBe('waiting')
    expect(h.engine.working(design)).toBe(false)

    // While round 2's prompt is still undelivered, the prior turn ending does not remind or stick
    // round 2, and a premature report is refused.
    h.engine.turnEnded(design, { byUser: false })
    await h.settle()
    expect(h.sent).toHaveLength(1)
    const premature = await h.engine.report(design, {
      outcome: null,
      note: null,
      artifactId: 'art_q',
    })
    expect(premature.accepted).toBe(false)
    expect(premature.checks).toContainEqual(
      expect.objectContaining({ check: 'step_open', ok: false }),
    )

    // Re-running pump() does not re-launch a round whose prompt is already queued on its session.
    h.engine.limitChanged()
    await h.settle()
    expect(h.sent).toHaveLength(1)

    // Once the session actually delivers the queued round-start prompt, round 2 becomes working.
    h.sent[0]!.options?.onDelivered?.()
    await h.settle()
    const runningView = h.engine.get(task.id)
    expect(runningView.rounds[1]).toMatchObject({ n: 2, state: 'working', sessionId: design })
    expect(runningView.rounds[1]!.startedAt).not.toBeNull()
    expect(runningView.steps.find((s) => s.id === 'design')?.state).toBe('running')
    expect(h.engine.working(design)).toBe(true)

    const accepted = await h.engine.report(design, {
      outcome: null,
      note: null,
      artifactId: 'art_q',
    })
    expect(accepted.accepted).toBe(true)
  })

  it('sticks a queued reused round if its queued prompt is removed, unless the task was cancelled', async () => {
    // Case 1: Prompt manually dropped before delivery -> stuck(start_failed), not wedged in queued.
    const dropped = await harness({
      workflows: { reviewed: REVIEWED },
      send: async () => 'queued',
    })
    const task1 = await dropped.start('reviewed')
    const design1 = dropped.sessionOf(task1.id, 'design')
    dropped.documents.add('art_d1')
    await dropped.engine.report(design1, { outcome: null, note: null, artifactId: 'art_d1' })
    await dropped.engine.pick(design1, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'Plain work' },
    ])
    await dropped.engine.review(task1.id, dropped.engine.get(task1.id).rounds[0]!.id, false, 'Fix')
    await dropped.settle()

    dropped.sent[0]!.options?.onDropped?.()
    await dropped.settle()
    expect(dropped.engine.get(task1.id).rounds[1]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'start_failed' },
    })

    // Case 2: Task cancelled while round 2 is queued -> due() flips false and onDropped keeps stopped.
    const cancelled = await harness({
      workflows: { reviewed: REVIEWED },
      send: async () => 'queued',
    })
    const task2 = await cancelled.start('reviewed')
    const design2 = cancelled.sessionOf(task2.id, 'design')
    cancelled.documents.add('art_d2')
    await cancelled.engine.report(design2, { outcome: null, note: null, artifactId: 'art_d2' })
    await cancelled.engine.pick(design2, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'Plain work' },
    ])
    await cancelled.engine.review(
      task2.id,
      cancelled.engine.get(task2.id).rounds[0]!.id,
      false,
      'Fix',
    )
    await cancelled.settle()

    await cancelled.engine.cancel(task2.id)
    expect(cancelled.sent[0]!.due?.()).toBe(false)
    cancelled.sent[0]!.options?.onDropped?.()
    await cancelled.settle()
    expect(cancelled.engine.get(task2.id).rounds[1]).toMatchObject({ state: 'stopped' })
  })

  it('accepts report_step and advances join when parallel steps resume in-session after stuck(no_report)', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const split = h.sessionOf(task.id, 'split')
    await h.engine.report(split, done)
    await h.engine.pick(split, [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'UI' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'API' },
    ])
    await h.settle()

    const front = h.sessionOf(task.id, 'front')
    const back = h.sessionOf(task.id, 'back')

    // Both parallel steps end twice without reporting (initial turn + reminder turn) -> stuck(no_report).
    h.engine.turnEnded(front, { byUser: false })
    h.engine.turnEnded(front, { byUser: false })
    h.engine.turnEnded(back, { byUser: false })
    h.engine.turnEnded(back, { byUser: false })
    await h.settle()
    expect(h.engine.get(task.id).rounds.find((r) => r.stepId === 'front')).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })
    expect(h.engine.get(task.id).rounds.find((r) => r.stepId === 'back')).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })
    expect(h.engine.working(front)).toBe(false)
    expect(h.engine.working(back)).toBe(false)

    // User opens both step sessions directly and sends follow-up prompts without clicking Retry.
    h.engine.turnStarted(front, { byUser: true })
    h.engine.turnStarted(back, { byUser: true })
    await h.settle()
    expect(h.engine.working(front)).toBe(true)
    expect(h.engine.working(back)).toBe(true)
    expect(h.engine.get(task.id).needs).toEqual([])

    // First parallel step reports: recorded and waits for its sibling before join starts.
    const frontReport = await h.engine.report(front, done)
    expect(frontReport).toMatchObject({ accepted: true, next: { kind: 'wait', steps: ['join'] } })
    h.engine.turnEnded(front, { byUser: true })
    await h.settle()
    expect(h.engine.get(task.id).rounds.find((r) => r.stepId === 'front')).toMatchObject({
      state: 'done',
      outcome: 'Done',
      stuck: null,
    })

    // Second parallel step reports and picks join: both branches merge and join launches.
    const backReport = await h.engine.report(back, done)
    expect(backReport).toMatchObject({ accepted: true, next: { kind: 'pick', steps: ['join'] } })
    const picked = await h.engine.pick(back, [
      { step: 'join', agent: 'codex', model: 'gpt', effort: null, reason: 'Fresh eyes' },
    ])
    expect(picked.accepted).toBe(true)
    h.engine.turnEnded(back, { byUser: true })
    await h.settle()

    const view = h.engine.get(task.id)
    expect(view.rounds.find((r) => r.stepId === 'back')).toMatchObject({
      state: 'done',
      outcome: 'Done',
      stuck: null,
    })
    expect(view.rounds.find((r) => r.stepId === 'join')).toMatchObject({ state: 'working' })
    expect(h.merges).toHaveLength(2)
  })

  it('accepts report_step directly from stuck(no_report), while keeping other stuck reasons closed', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const split = h.sessionOf(task.id, 'split')
    await h.engine.report(split, done)
    await h.engine.pick(split, [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'UI' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'API' },
    ])
    await h.settle()

    const front = h.sessionOf(task.id, 'front')
    const back = h.sessionOf(task.id, 'back')
    h.engine.turnEnded(front, { byUser: false })
    h.engine.turnEnded(front, { byUser: false })
    h.engine.turnEnded(back, { byUser: false })
    h.engine.turnEnded(back, { byUser: false })
    await h.settle()

    // Direct report_step calls from stuck(no_report) succeed and advance the join cleanly.
    expect((await h.engine.report(front, done)).accepted).toBe(true)
    const backReport = await h.engine.report(back, done)
    expect(backReport).toMatchObject({ accepted: true, next: { kind: 'pick', steps: ['join'] } })
    expect(
      (
        await h.engine.pick(back, [
          { step: 'join', agent: 'codex', model: 'gpt', effort: null, reason: 'Check' },
        ])
      ).accepted,
    ).toBe(true)
    await h.settle()

    // send_back_limit cannot be bypassed by user turns or report_step.
    const join1 = h.sessionOf(task.id, 'join')
    expect(
      (await h.engine.report(join1, { outcome: 'Fail', note: 'Fix 1', artifactId: null })).accepted,
    ).toBe(true)
    await h.settle()
    await h.engine.report(split, done)
    await h.settle()
    await h.engine.report(h.sessionOf(task.id, 'front'), done)
    await h.engine.report(h.sessionOf(task.id, 'back'), done)
    await h.settle()
    const join2 = h.sessionOf(task.id, 'join')
    const limited = await h.engine.report(join2, {
      outcome: 'Fail',
      note: 'Fix 2',
      artifactId: null,
    })
    expect(limited.next).toEqual({ kind: 'stuck' })

    h.engine.turnStarted(join2, { byUser: true })
    await h.settle()
    expect(h.engine.get(task.id).rounds.findLast((r) => r.stepId === 'join')).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'send_back_limit' },
    })
    const refused = await h.engine.report(join2, {
      outcome: 'Pass',
      note: 'Bypass',
      artifactId: null,
    })
    expect(refused.accepted).toBe(false)
    expect(refused.checks).toContainEqual(
      expect.objectContaining({ check: 'step_open', ok: false }),
    )
  })

  it('holds a user-resumed stuck round when the user turn ends normally, and sticks again on error', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const session = h.sessionOf(task.id, 'split')

    h.engine.turnEnded(session, { byUser: false })
    h.engine.turnEnded(session, { byUser: false })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })
    const sentBefore = h.sent.length

    // User asks a question in the stuck session; turn ends without reporting -> held by user, not stuck.
    h.engine.turnStarted(session, { byUser: true, text: 'Explain what happened' })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({ state: 'working', stuck: null })

    h.engine.turnEnded(session, { byUser: true, userText: 'Explain what happened' })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'talking',
    })
    expect(h.engine.working(session)).toBe(false)
    expect(h.sent).toHaveLength(sentBefore)

    // If a non-blocking question stays open when the user turn ends, keep it open until skipped, then hold.
    h.engine.turnStarted(session, { byUser: true, text: 'Check this detail' })
    h.engine.waiting(session, true)
    h.engine.turnEnded(session, { byUser: true, userText: 'Check this detail' })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      asking: true,
      stuck: null,
    })

    h.engine.waiting(session, false)
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      asking: false,
      stuck: null,
      heldByUser: 'talking',
    })
    expect(h.sent).toHaveLength(sentBefore)

    // A genuine error during a user turn still sticks the round.
    h.engine.turnStarted(session, { byUser: true, text: 'Try again' })
    h.engine.turnEnded(session, { byUser: true, error: 'Model crashed' })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report', detail: 'Model crashed' },
    })
    expect(h.engine.get(task.id).rounds[0]!.heldByUser).toBeUndefined()
  })

  it('accepts pick_step_agents when resumed in-session from stuck(no_pick) or stuck(picks_refused)', async () => {
    // Case 1: stuck(no_pick)
    const h1 = await harness({ workflows: { parallel: PARALLEL } })
    const task1 = await h1.start('parallel')
    const split1 = h1.sessionOf(task1.id, 'split')
    await h1.engine.report(split1, done)
    h1.engine.turnEnded(split1, { byUser: false })
    h1.engine.turnEnded(split1, { byUser: false })
    await h1.settle()
    expect(h1.engine.get(task1.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_pick' },
    })

    // Calling report_step while stuck(no_pick) directs the agent to pick_step_agents.
    const dupReport = await h1.engine.report(split1, done)
    expect(dupReport.accepted).toBe(false)
    expect(dupReport.checks).toContainEqual(
      expect.objectContaining({
        check: 'step_open',
        ok: false,
        detail: expect.stringContaining('pick_step_agents'),
      }),
    )

    // User resumes in-session, then ends without picking -> held by user in picking state.
    h1.engine.turnStarted(split1, { byUser: true, text: 'Wait a moment' })
    await h1.settle()
    expect(h1.engine.get(task1.id).rounds[0]).toMatchObject({ state: 'picking', stuck: null })
    h1.engine.turnEnded(split1, { byUser: true, userText: 'Wait a moment' })
    await h1.settle()
    expect(h1.engine.get(task1.id).rounds[0]).toMatchObject({
      state: 'picking',
      stuck: null,
      heldByUser: 'talking',
    })

    // User resumes again and the agent calls pick_step_agents -> advances to front & back.
    h1.engine.turnStarted(split1, { byUser: true })
    await h1.settle()
    const picked1 = await h1.engine.pick(split1, [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'UI' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'API' },
    ])
    expect(picked1.accepted).toBe(true)
    h1.engine.turnEnded(split1, { byUser: true })
    await h1.settle()
    expect(h1.engine.get(task1.id).rounds.map((r) => [r.stepId, r.state])).toEqual([
      ['split', 'done'],
      ['front', 'working'],
      ['back', 'working'],
    ])

    // Case 2: stuck(picks_refused) accepts valid picks directly in-session.
    const h2 = await harness({ workflows: { parallel: PARALLEL } })
    const task2 = await h2.start('parallel')
    const split2 = h2.sessionOf(task2.id, 'split')
    await h2.engine.report(split2, done)
    const bad = [
      { step: 'front', agent: 'codex', model: 'no-such-model', effort: null, reason: 'Bad' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'OK' },
    ]
    await h2.engine.pick(split2, bad)
    await h2.engine.pick(split2, [bad[0]!])
    await h2.engine.pick(split2, [bad[0]!])
    expect(h2.engine.get(task2.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'picks_refused' },
    })
    const recovered = await h2.engine.pick(split2, [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'Fixed' },
    ])
    expect(recovered.accepted).toBe(true)
    await h2.settle()
    expect(h2.engine.get(task2.id).rounds.find((r) => r.stepId === 'split')).toMatchObject({
      state: 'done',
      stuck: null,
    })

    // Case 3: User-resumed stuck(no_report) reports into picking, then ends turn without picking -> held in picking.
    const h3 = await harness({ workflows: { parallel: PARALLEL } })
    const task3 = await h3.start('parallel')
    const split3 = h3.sessionOf(task3.id, 'split')
    h3.engine.turnEnded(split3, { byUser: false })
    h3.engine.turnEnded(split3, { byUser: false })
    await h3.settle()
    h3.engine.turnStarted(split3, { byUser: true, text: 'Report first' })
    await h3.settle()
    const reported3 = await h3.engine.report(split3, done)
    expect(reported3).toMatchObject({ accepted: true, next: { kind: 'pick' } })
    h3.engine.turnEnded(split3, { byUser: true, userText: 'Report first' })
    await h3.settle()
    expect(h3.engine.get(task3.id).rounds[0]).toMatchObject({
      state: 'picking',
      stuck: null,
      heldByUser: 'talking',
    })
  })

  it('preserves existing documents and clears stuck when a reviewed step reports after stuck(no_report)', async () => {
    const h = await harness({ workflows: { reviewed: REVIEWED } })
    const task = await h.start('reviewed')
    const design = h.sessionOf(task.id, 'design')
    const originalStartedAt = h.engine.get(task.id).rounds[0]!.startedAt
    h.documents.add('art_saved')

    h.engine.turnEnded(design, { byUser: false })
    h.engine.turnEnded(design, { byUser: false })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })

    h.engine.turnStarted(design, { byUser: true })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]!.startedAt).toBe(originalStartedAt)

    const report = await h.engine.report(design, {
      outcome: null,
      note: 'Ready for review',
      artifactId: 'art_saved',
    })
    expect(report).toMatchObject({ accepted: true, next: { kind: 'pick', steps: ['build'] } })
    const picked = await h.engine.pick(design, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'Build' },
    ])
    expect(picked).toMatchObject({ accepted: true, next: { kind: 'review' } })
    h.engine.turnEnded(design, { byUser: true })
    await h.settle()

    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'reviewing',
      stuck: null,
      document: { artifactId: 'art_saved', version: 1, title: 'Design' },
    })
  })

  it('inherits the main session non-default model and effort for same-agent steps, safely falls back cross-agent, and respects explicit overrides', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel', { model: 'opus' })
    const split = h.sessionOf(task.id, 'split')
    const reported = await h.engine.report(split, done)
    expect(reported.accepted).toBe(true)
    expect(reported.next).toEqual({ kind: 'pick', steps: ['front', 'back'] })

    // Same-agent step without an explicit model override inherits the main/starting model;
    // cross-agent step on codex (which does not offer opus) safely falls back to codex default.
    const picked = await h.engine.pick(split, [
      { step: 'front', agent: 'claude-code', model: null, effort: null, reason: 'same agent' },
      { step: 'back', agent: 'codex', model: null, effort: null, reason: 'cross agent' },
    ])
    expect(picked.accepted).toBe(true)
    await h.settle()

    const view = h.engine.get(task.id)
    expect(view.rounds.find((r) => r.stepId === 'front')?.by).toEqual({
      agentId: 'claude-code',
      model: 'opus',
      effort: null,
    })
    expect(view.rounds.find((r) => r.stepId === 'back')?.by).toEqual({
      agentId: 'codex',
      model: null,
      effort: null,
    })
    const frontStart = h.created.find((c) => c.task.stepId === 'front')
    const backStart = h.created.find((c) => c.task.stepId === 'back')
    expect(frontStart?.options).toEqual({ model: 'opus' })
    expect(backStart?.options).toEqual({})
  })

  it('inherits the main session model for pinned steps without an explicit model override and respects explicit pin overrides', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel', { model: 'opus' })
    await h.engine.pinStep(task.id, 'front', {
      agentId: 'claude-code',
      model: null,
      effort: null,
    })
    await h.engine.pinStep(task.id, 'back', {
      agentId: 'claude-code',
      model: 'sonnet',
      effort: 'low',
    })
    const split = h.sessionOf(task.id, 'split')
    const reported = await h.engine.report(split, done)
    expect(reported.accepted).toBe(true)
    expect(reported.next).toEqual({ kind: 'start', steps: ['front', 'back'] })
    await h.settle()

    const frontStart = h.created.find((c) => c.task.stepId === 'front')
    const backStart = h.created.find((c) => c.task.stepId === 'back')
    expect(frontStart?.options).toEqual({ model: 'opus' })
    expect(backStart?.options).toEqual({ model: 'sonnet', effort: 'low' })
    const view = h.engine.get(task.id)
    expect(view.rounds.find((r) => r.stepId === 'front')?.by).toEqual({
      agentId: 'claude-code',
      model: 'opus',
      effort: null,
    })
    expect(view.rounds.find((r) => r.stepId === 'back')?.by).toEqual({
      agentId: 'claude-code',
      model: 'sonnet',
      effort: 'low',
    })
  })

  it('inherits the source session non-default model and effort on start and across steps when options are omitted', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      sourceOptions: (sessionId, agentId): Record<string, string | boolean> => {
        if (sessionId !== 'main-chat') return {}
        return agentId === 'claude-code' ? { model: 'opus', effort: 'high' } : {}
      },
    })
    const task = await h.start('parallel', {}, { sessionId: 'main-chat' })

    // Step 0 inherits the source session model and effort even when start options were empty.
    expect(h.created[0]).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'opus', effort: 'high' },
    })

    const split = h.sessionOf(task.id, 'split')
    const reported = await h.engine.report(split, done)
    expect(reported.accepted).toBe(true)
    expect(reported.facts?.task.inherited).toEqual({
      agentId: 'claude-code',
      model: 'opus',
      effort: 'high',
    })

    // Step 1 on same agent with omitted model/effort inherits opus + high;
    // Step 2 on codex (without opus) safely falls back to codex default.
    const picked = await h.engine.pick(split, [
      { step: 'front', agent: 'claude-code', model: null, effort: null, reason: 'same agent' },
      { step: 'back', agent: 'codex', model: null, effort: null, reason: 'different agent' },
    ])
    expect(picked.accepted).toBe(true)
    await h.settle()

    expect(h.created.find((c) => c.task.stepId === 'front')).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'opus', effort: 'high' },
    })
    expect(h.created.find((c) => c.task.stepId === 'back')).toMatchObject({
      agentId: 'codex',
      options: {},
    })

    // Join reviews front (which ran on claude-code + opus): omitting model on claude-code resolves
    // to opus and is caught by the review conflict check; explicit override to sonnet succeeds.
    await h.engine.report(h.sessionOf(task.id, 'front'), done)
    const back = h.sessionOf(task.id, 'back')
    const joinReport = await h.engine.report(back, done)
    expect(joinReport.next).toEqual({ kind: 'pick', steps: ['join'] })

    const conflicted = await h.engine.pick(back, [
      { step: 'join', agent: 'claude-code', model: null, effort: null, reason: 'inherit' },
    ])
    expect(conflicted.accepted).toBe(false)
    expect(conflicted.checks[0]!.lines.find((l) => !l.ok)?.check).toBe('review')

    const overridden = await h.engine.pick(back, [
      { step: 'join', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'other model' },
    ])
    expect(overridden.accepted).toBe(true)
    await h.settle()
    expect(h.created.find((c) => c.task.stepId === 'join')).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'sonnet' },
    })
  })

  it('inherits main session model for workflow-level pins on same agent and falls back safely cross-agent', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const [wf] = await h.library.list()
    await h.library.setPin(wf!.id, 'front', { agentId: 'claude-code', model: null, effort: null })
    await h.library.setPin(wf!.id, 'back', { agentId: 'codex', model: null, effort: null })

    const task = await h.start('parallel', { model: 'opus', effort: 'high' })
    const split = h.sessionOf(task.id, 'split')
    const reported = await h.engine.report(split, done)
    expect(reported.accepted).toBe(true)
    expect(reported.next).toEqual({ kind: 'start', steps: ['front', 'back'] })
    await h.settle()

    expect(h.created.find((c) => c.task.stepId === 'front')).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'opus', effort: 'high' },
    })
    expect(h.created.find((c) => c.task.stepId === 'back')).toMatchObject({
      agentId: 'codex',
      options: {},
    })
  })

  it('reuses the step session on send-back even when agent default options become cached after round 1 starts', async () => {
    let cachedDefault: { model: string; effort: string } | null = null
    const h = await harness({
      workflows: { reviewed: REVIEWED },
      pickOf: (agentId, values) => ({
        agentId,
        model: typeof values.model === 'string' ? values.model : (cachedDefault?.model ?? null),
        effort: typeof values.effort === 'string' ? values.effort : (cachedDefault?.effort ?? null),
      }),
    })

    // Round 1 starts before agent options are cached, recording model: null / effort: null.
    const task = await h.start('reviewed', {})
    const designSession = h.sessionOf(task.id, 'design')
    expect(h.engine.get(task.id).rounds[0]?.by).toEqual({
      agentId: 'claude-code',
      model: null,
      effort: null,
    })

    // Starting the round populates the agent's cached default model and effort.
    cachedDefault = { model: 'sonnet', effort: 'high' }

    h.documents.add('art_reuse')
    await h.engine.report(designSession, { outcome: null, note: null, artifactId: 'art_reuse' })
    await h.engine.pick(designSession, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'Plain work' },
    ])
    const r1 = h.engine.get(task.id).rounds[0]!
    await h.engine.review(task.id, r1.id, false, 'Cover the edge case')
    await h.settle()

    // Round 2 must reuse round 1's session and send the round-2 prompt rather than opening a new one.
    expect(h.created).toHaveLength(1)
    const r2 = h.engine.get(task.id).rounds[1]!
    expect(r2).toMatchObject({
      n: 2,
      state: 'working',
      sessionId: designSession,
      pickedBy: { kind: 'previous', roundId: r1.id },
      by: { agentId: 'claude-code', model: null, effort: null },
    })
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]).toMatchObject({ sessionId: designSession })
    expect(h.sent[0]!.text).toContain('starts again (round 2)')
  })

  it('reuses a pinned step session when default options populate mid-task, and starts fresh when the pin overrides the model', async () => {
    let cachedDefault: { model: string; effort: string } | null = null
    const h = await harness({
      workflows: { reviewed: REVIEWED },
      pickOf: (agentId, values) => ({
        agentId,
        model: typeof values.model === 'string' ? values.model : (cachedDefault?.model ?? null),
        effort: typeof values.effort === 'string' ? values.effort : (cachedDefault?.effort ?? null),
      }),
    })
    const [wf] = await h.library.list()
    await h.library.setPin(wf!.id, 'design', {
      agentId: 'claude-code',
      model: null,
      effort: null,
    })

    const task = await h.start('reviewed', {})
    const designSession = h.sessionOf(task.id, 'design')
    expect(h.created).toHaveLength(1)

    cachedDefault = { model: 'sonnet', effort: 'high' }
    h.documents.add('art_pin_reuse')
    await h.engine.report(designSession, {
      outcome: null,
      note: null,
      artifactId: 'art_pin_reuse',
    })
    await h.engine.pick(designSession, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'Plain work' },
    ])
    const r1 = h.engine.get(task.id).rounds[0]!
    await h.engine.review(task.id, r1.id, false, 'Round 2 note')
    await h.settle()

    expect(h.created).toHaveLength(1)
    const r2 = h.engine.get(task.id).rounds[1]!
    expect(r2).toMatchObject({ n: 2, state: 'working', sessionId: designSession })
    expect(h.sent.at(-1)?.text).toContain('starts again (round 2)')

    // Explicitly updating the workflow pin to an override model before the next send-back starts a fresh session.
    await h.engine.report(designSession, {
      outcome: null,
      note: null,
      artifactId: 'art_pin_reuse',
    })
    await h.engine.pick(designSession, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'Plain work' },
    ])
    await h.library.setPin(wf!.id, 'design', {
      agentId: 'claude-code',
      model: 'opus',
      effort: null,
    })
    await h.engine.review(task.id, r2.id, false, 'Round 3 with opus')
    await h.settle()

    expect(h.created).toHaveLength(2)
    expect(h.created[1]).toMatchObject({ agentId: 'claude-code', options: { model: 'opus' } })
    const r3 = h.engine.get(task.id).rounds[2]!
    expect(r3.sessionId).not.toBe(designSession)
    expect(r3.by).toEqual({ agentId: 'claude-code', model: 'opus', effort: null })
  })

  it('inherits originating session permission policy across every workflow step and persists it (#3312)', async () => {
    const inherited = {
      source: 'inherited' as const,
      level: 'auto' as const,
      agentId: 'claude-code' as const,
      mode: 'auto',
    }
    const h = await harness({
      workflows: { reviewed: REVIEWED },
      sourcePermission: (sessionId) => (sessionId === 'origin-1' ? inherited : null),
    })

    const view = await h.start('reviewed', { model: 'opus' }, { sessionId: 'origin-1' })
    expect(view.permission).toEqual(inherited)
    expect(h.created).toHaveLength(1)
    expect(h.created[0]!.permission).toEqual(inherited)
    expect(h.created[0]!.options).toEqual({ model: 'opus' })

    // Advance to the next step (on a different agent) and verify the task policy propagates cleanly.
    const designSession = h.sessionOf(view.id, 'design')
    h.documents.add('art_perm')
    await h.engine.report(designSession, {
      outcome: null,
      note: null,
      artifactId: 'art_perm',
    })
    await h.engine.pick(designSession, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'Build it' },
    ])
    const r1 = h.engine.get(view.id).rounds[0]!
    await h.engine.review(view.id, r1.id, true, null)
    await h.settle()

    expect(h.created).toHaveLength(2)
    expect(h.created[1]!.agentId).toBe('codex')
    expect(h.created[1]!.permission).toEqual(inherited)

    // Stored record round-trips through taskRecordOf cleanly, while malformed permission fails validation.
    const saved = h.store.get(view.id)!
    expect(saved.permission).toEqual(inherited)
    expect(taskRecordOf(structuredClone(saved))?.permission).toEqual(inherited)
    expect(
      taskRecordOf({
        ...structuredClone(saved),
        permission: { source: 'explicit', level: 'plan' },
      }),
    ).toBeNull()
  })

  it('honors explicit permissionMode override, clamps Codex collaboration plan mode, and strips mode from step options (#3312)', async () => {
    const inherited = {
      source: 'inherited' as const,
      level: 'ask' as const,
      agentId: 'claude-code' as const,
      mode: 'default',
    }
    const h = await harness({
      workflows: { reviewed: REVIEWED },
      agents: [
        agent('claude-code', ['opus']),
        agent('codex', ['gpt']),
        agent('opencode', ['default']),
      ],
      sourcePermission: () => inherited,
    })

    const [wf] = await h.library.list()
    const reviewedId = wf!.id

    // Explicit permissionMode overrides sourcePermission and strips any raw mode from options.
    const override = await h.engine.start(
      {
        projectPath: '/repo',
        workflowId: reviewedId,
        text: 'Override permission',
        pace: 'balanced',
        agentId: 'claude-code',
        options: { model: 'opus', mode: 'default' },
        permissionMode: 'full-access',
      },
      { sessionId: 'origin-1' },
    )
    await h.settle()
    expect(override.permission).toEqual({ source: 'explicit', level: 'full-access' })
    expect(h.created[0]!.permission).toEqual({ source: 'explicit', level: 'full-access' })
    expect(h.created[0]!.options).toEqual({ model: 'opus' })

    // Codex with collaboration_mode='plan' alongside mode='agent-full-access' clamps safely to ask
    // and strips collaboration_mode='plan' so workflow steps never enter plan mode.
    const codexPlan = await h.engine.start({
      projectPath: '/repo',
      workflowId: reviewedId,
      text: 'From codex plan',
      pace: 'balanced',
      agentId: 'codex',
      options: { model: 'gpt', mode: 'agent-full-access', collaboration_mode: 'plan' },
    })
    await h.settle()
    expect(codexPlan.permission).toEqual({ source: 'explicit', level: 'ask' })
    expect(h.created[1]!.permission).toEqual({ source: 'explicit', level: 'ask' })
    expect(h.created[1]!.options).toEqual({ model: 'gpt' })

    // Unranked harness mode option is captured into task permission and stripped from step options.
    const unranked = await h.engine.start({
      projectPath: '/repo',
      workflowId: reviewedId,
      text: 'From opencode build',
      pace: 'balanced',
      agentId: 'opencode',
      options: { model: 'default', mode: 'build' },
    })
    await h.settle()
    expect(unranked.permission).toEqual({
      source: 'explicit',
      level: null,
      agentId: 'opencode',
      mode: 'build',
    })
    expect(h.created[2]!.options).toEqual({ model: 'default' })
  })

  it('falls back to Settings new-session mode when parent session or start params omit permission (#4994)', async () => {
    const settingsFull: TaskPermissionPolicy = {
      source: 'inherited',
      level: 'full-access',
      agentId: 'codex',
      mode: 'agent-full-access',
    }
    const parentAccept: TaskPermissionPolicy = {
      source: 'inherited',
      level: 'accept-edits',
      agentId: 'claude-code',
      mode: 'acceptEdits',
    }
    const h = await harness({
      workflows: { reviewed: REVIEWED },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
      sourcePermission: (sessionId) => (sessionId === 'parent-accept' ? parentAccept : null),
      defaultPermission: (agentId) => (agentId === 'codex' ? settingsFull : null),
    })

    const [wf] = await h.library.list()
    const reviewedId = wf!.id

    // 1. Main session permission mode takes precedence over Settings > New session mode.
    const fromParent = await h.engine.start(
      {
        projectPath: '/repo',
        workflowId: reviewedId,
        text: 'From parent with accept-edits',
        pace: 'balanced',
        agentId: 'codex',
        options: { model: 'gpt' },
        permissionMode: 'inherit',
      },
      { sessionId: 'parent-accept' },
    )
    await h.settle()
    expect(fromParent.permission).toEqual(parentAccept)
    expect(h.created[0]!.permission).toEqual(parentAccept)

    // 2. When parent session yields no permission, falls back to Settings > New session mode.
    const fromMissingParent = await h.engine.start(
      {
        projectPath: '/repo',
        workflowId: reviewedId,
        text: 'From parent without mode',
        pace: 'balanced',
        agentId: 'codex',
        options: { model: 'gpt' },
        permissionMode: 'inherit',
      },
      { sessionId: 'parent-unknown' },
    )
    await h.settle()
    expect(fromMissingParent.permission).toEqual(settingsFull)
    expect(h.created[1]!.permission).toEqual(settingsFull)

    // 3. Starting directly without `from` or explicit mode also falls back to Settings > New session mode.
    const withoutFrom = await h.engine.start({
      projectPath: '/repo',
      workflowId: reviewedId,
      text: 'Direct start without explicit mode',
      pace: 'balanced',
      agentId: 'codex',
      options: { model: 'gpt' },
    })
    await h.settle()
    expect(withoutFrom.permission).toEqual(settingsFull)
    expect(h.created[2]!.permission).toEqual(settingsFull)
  })

  it('honors per-step StepPick.permissionMode overrides (including downward full-access -> auto), task updates, and remote step forwarding', async () => {
    const remoteCalls: HostBridgeCall[] = []
    const remoteWorkflow = [
      'format: 1',
      'name: Remote reviewed',
      'steps:',
      '  - id: design',
      '    name: Design',
      '    by: agent',
      '    prompt: Design the change',
      '    outcomes:',
      '      - name: Done',
      '        to: build',
      '  - id: build',
      '    name: Build',
      '    by: agent',
      '    host: mac-mini',
      '    prompt: Build remotely',
      '    outcomes:',
      '      - name: Done',
      '        to: verify',
      '  - id: verify',
      '    name: Verify',
      '    by: agent',
      '    prompt: Verify locally',
      '    outcomes:',
      '      - name: Done',
      '        end: done',
    ].join('\n')

    const h = await harness({
      workflows: { remoteFlow: remoteWorkflow },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
      remote: {
        selfHostId: () => 'host-local',
        selfHostName: () => 'Local',
        call: async (call) => {
          remoteCalls.push(call)
          if (call.kind === 'list_targets') {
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
                      id: 'codex',
                      name: 'Codex',
                      harnessId: 'codex',
                      harnessName: 'Codex',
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
          if (call.kind === 'list_agents') {
            return {
              ok: true,
              data: {
                agents: [
                  {
                    id: 'codex',
                    name: 'Codex',
                    harnessId: 'codex',
                    harnessName: 'Codex',
                    status: 'ready',
                    offersFullAccess: true,
                    models: [{ id: 'gpt', name: 'GPT', efforts: null }],
                    efforts: null,
                  },
                ],
                roles: [],
              },
            }
          }
          if (call.kind === 'create_session') {
            return {
              ok: true,
              data: { id: 'remote-s-1', status: 'running', projectPath: '/remote/repo' },
            }
          }
          if (call.kind === 'inspect_session') {
            return {
              ok: true,
              data: {
                summary: {
                  id: 'remote-s-1',
                  status: 'idle',
                  permissionCount: 0,
                  projectPath: '/remote/repo',
                  lastTurn: { endedAt: 2_000 },
                },
                lastReply: '```kettu-step-report\n{"outcome":"Done","note":"Built remotely"}\n```',
                mode: null,
                choices: { model: null, effort: null },
                held: false,
              },
            }
          }
          return { ok: true, data: {} }
        },
      },
    })

    const [wf] = await h.library.list()
    const wfId = wf!.id

    // Workflow-level pin sets 'accept-edits' on design and 'auto' on build (narrowing a full-access task).
    await h.library.setPin(wfId, 'design', {
      agentId: 'claude-code',
      model: 'opus',
      effort: null,
      permissionMode: 'accept-edits',
    })
    await h.library.setPin(wfId, 'build', {
      agentId: 'codex',
      model: 'gpt',
      effort: null,
      host: 'mac-mini',
      permissionMode: 'auto',
    })

    // Task starts in full-access, with task pin explicitly clearing design's workflow pin back to follow (null).
    const task = await h.engine.start({
      projectPath: '/repo',
      workflowId: wfId,
      text: 'Ship cross-host work',
      pace: 'balanced',
      agentId: 'claude-code',
      options: { model: 'opus' },
      permissionMode: 'full-access',
      pins: {
        design: { agentId: 'claude-code', model: 'opus', effort: null, permissionMode: null },
        verify: { agentId: 'claude-code', model: 'opus', effort: null },
      },
    })
    await h.settle()

    // 1. Task pin permissionMode: null clears workflow pin override -> inherits task full-access.
    expect(h.created[0]!.permission).toEqual({ source: 'explicit', level: 'full-access' })

    // 2. Advance to remote step 'build': workflow pin permissionMode: 'auto' narrows full-access -> auto
    //    and forwards both permissionMode and Codex's mapped native mode ('agent') to create_session.
    await h.engine.report(h.sessionOf(task.id, 'design'), {
      outcome: 'Done',
      note: 'Design ready',
      artifactId: null,
    })
    await h.settle()

    const createCall = remoteCalls.find(
      (call): call is Extract<HostBridgeCall, { kind: 'create_session' }> =>
        call.kind === 'create_session',
    )
    expect(createCall).toBeDefined()
    expect(createCall!.params.permissionMode).toBe('auto')
    expect(createCall!.params.from).toBeUndefined()
    expect(createCall!.params.options).toMatchObject({ mode: 'agent' })

    // 3. Updating task permission via engine.update() applies to upcoming steps.
    const updated = await h.engine.update(task.id, { permissionMode: 'accept-edits' })
    expect(updated.permission).toEqual({ source: 'explicit', level: 'accept-edits' })
    expect(h.store.get(task.id)?.permission).toEqual({ source: 'explicit', level: 'accept-edits' })

    // Complete remote build step via remote idle event -> verify step starts with updated 'accept-edits'.
    h.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: {
        id: 'remote-s-1',
        status: 'idle',
        permissionCount: 0,
        projectPath: '/remote/repo',
        lastTurn: { endedAt: 2_000 },
      } as unknown as SessionSummary,
    })
    await h.settle()
    await h.settle()
    const verifyStart = h.created.find((c) => c.task.stepId === 'verify')
    expect(verifyStart?.permission).toEqual({ source: 'explicit', level: 'accept-edits' })

    // 4. What a step on another computer is sent says so when the task came from outside.
    remoteCalls.length = 0
    const outside = await h.engine.start(
      {
        projectPath: '/repo',
        workflowId: wfId,
        text: 'Ship cross-host work',
        pace: 'balanced',
        agentId: 'claude-code',
        options: { model: 'opus' },
      },
      { sessionId: 'chat', outside: true },
    )
    await h.settle()
    await h.engine.report(h.sessionOf(outside.id, 'design'), {
      outcome: 'Done',
      note: 'Design ready',
      artifactId: null,
    })
    await h.settle()
    const outsideCreate = remoteCalls.find((call) => call.kind === 'create_session')
    expect(outsideCreate).toMatchObject({
      params: { from: { sessionId: 'chat', hostId: 'host-local', outside: true } },
    })
  })
})

describe('host-level workflow default step agent (#3466)', () => {
  const MIXED_ROLES = `
format: 1
name: Mixed roles
description: Mix of unpinned, role-configured and pinned steps.
steps:
  - id: start
    name: Start
    prompt: Start the work.
    outcomes:
      - name: ready
        to: [plain, reviewer]
  - id: plain
    name: Plain
    prompt: Plain unpinned step.
    outcomes:
      - name: done
        to: finish
  - id: reviewer
    name: Reviewer
    prompt: Role-configured review step.
    role: reviewer
    outcomes:
      - name: done
        to: finish
  - id: finish
    name: Finish
    prompt: Final step.
    review_of: [plain]
    outcomes:
      - name: done
        end: done
`

  const PERSON_FIRST = `
format: 1
name: Person first
description: Starts with a human decision then runs an agent step.
steps:
  - id: decide
    name: Decide
    prompt: Pick a path.
    by: you
    outcomes:
      - name: go
        to: run
      - name: stop
        end: dropped
  - id: run
    name: Run
    prompt: Do the work.
    outcomes:
      - name: done
        end: done
`

  it('keeps existing automatic picking behavior in auto mode', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      defaultStepAgent: () => ({ mode: 'auto' }),
      sourceAgent: () => 'claude-code',
      sourceOptions: () => ({ model: 'opus', effort: 'high' }),
    })
    const task = await h.start('parallel', {}, { sessionId: 'main-chat' })
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      pickedBy: { kind: 'first' },
      by: { agentId: 'claude-code', model: 'opus', effort: 'high' },
    })

    const reported = await h.engine.report(h.sessionOf(task.id, 'split'), done)
    expect(reported.accepted).toBe(true)
    expect(reported.next).toEqual({ kind: 'pick', steps: ['front', 'back'] })
  })

  it('follows the originating session agent, model and effort for all unpinned steps in session mode', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      defaultStepAgent: () => ({ mode: 'session' }),
      sourceAgent: (id) => (id === 'main-chat' ? 'claude-code' : null),
      sourceOptions: (id, agentId): Record<string, string | boolean> =>
        id === 'main-chat' && agentId === 'claude-code' ? { model: 'opus', effort: 'high' } : {},
    })
    // Caller passes a different agentId; session mode still follows the originating session.
    const [wf] = await h.library.list()
    const task = await h.engine.start(
      {
        projectPath: '/repo',
        workflowId: wf!.id,
        text: 'Follow starting session',
        pace: 'balanced',
        agentId: 'codex',
        options: { model: 'gpt' },
      },
      { sessionId: 'main-chat' },
    )
    await h.settle()

    expect(h.created[0]).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'opus', effort: 'high' },
    })
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      pickedBy: { kind: 'default_session' },
      by: { agentId: 'claude-code', model: 'opus', effort: 'high' },
    })

    // Downstream unpinned steps skip pick_step_agents and inherit the starting session directly.
    const splitReport = await h.engine.report(h.sessionOf(task.id, 'split'), done)
    expect(splitReport.accepted).toBe(true)
    expect(splitReport.next).toEqual({ kind: 'start', steps: ['front', 'back'] })
    await h.settle()

    expect(h.created.find((c) => c.task.stepId === 'front')).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'opus', effort: 'high' },
    })
    expect(h.created.find((c) => c.task.stepId === 'back')).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'opus', effort: 'high' },
    })

    // 交叉审查第 3 顺位保护：当本机有其他可用 Agent 时，review_of 节点自动避开同模型审查。
    await h.engine.report(h.sessionOf(task.id, 'front'), done)
    const backReport = await h.engine.report(h.sessionOf(task.id, 'back'), done)
    expect(backReport.accepted).toBe(true)
    expect(backReport.next).toEqual({ kind: 'start', steps: ['join'] })
    await h.settle()

    expect(h.created.find((c) => c.task.stepId === 'join')).toMatchObject({
      agentId: 'codex',
    })
    expect(h.engine.get(task.id).rounds.find((r) => r.stepId === 'join')).toMatchObject({
      pickedBy: { kind: 'default_session' },
      by: { agentId: 'codex' },
    })
  })

  it('persists originating session origin across engine reload in session mode', async () => {
    const first = await harness({
      workflows: { parallel: PARALLEL },
      defaultStepAgent: () => ({ mode: 'session' }),
      sourceAgent: () => 'claude-code',
      sourceOptions: () => ({ model: 'opus', effort: 'high' }),
    })
    const task = await first.start('parallel', {}, { sessionId: 'main-chat' })
    const splitId = first.sessionOf(task.id, 'split')
    const stored = [...first.store.values()]

    // Reload engine without the originating session; stored origin still drives downstream steps.
    const reloaded = await harness({
      workflows: { parallel: PARALLEL },
      stored,
      live: [splitId],
      defaultStepAgent: () => ({ mode: 'session' }),
      sourceAgent: () => null,
    })
    const report = await reloaded.engine.report(splitId, done)
    expect(report.accepted).toBe(true)
    expect(report.next).toEqual({ kind: 'start', steps: ['front', 'back'] })
    await reloaded.settle()

    expect(reloaded.created.find((c) => c.task.stepId === 'front')).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'opus', effort: 'high' },
    })
    expect(reloaded.created.find((c) => c.task.stepId === 'back')).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'opus', effort: 'high' },
    })
  })

  it('follows the New session tray model in session mode when started without an originating session', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      defaultStepAgent: () => ({ mode: 'session' }),
    })
    const task = await h.start('parallel', { model: 'opus' })
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      pickedBy: { kind: 'default_session' },
      by: { agentId: 'claude-code', model: 'opus', effort: null },
    })

    // 从新建会话发起也继承托盘模型，下游不额外进入 pick_step_agents。
    const reported = await h.engine.report(h.sessionOf(task.id, 'split'), done)
    expect(reported.accepted).toBe(true)
    expect(reported.next).toEqual({ kind: 'start', steps: ['front', 'back'] })
  })

  it('runs Antigravity and OpenCode directly in session mode when the originating session uses them', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      agents: [
        agent('claude-code', ['opus', 'sonnet']),
        agent('antigravity', ['gemini-2.5-pro'], { harness: 'antigravity' }),
        agent('opencode', ['deepseek-r1'], { harness: 'opencode' }),
      ],
      defaultStepAgent: () => ({ mode: 'session' }),
      sourceAgent: (id) => (id === 'agy-chat' ? 'antigravity' : 'opencode'),
      sourceOptions: (_id, agentId): Record<string, string | boolean> =>
        agentId === 'antigravity'
          ? { model: 'gemini-2.5-pro' }
          : agentId === 'opencode'
            ? { model: 'deepseek-r1' }
            : {},
    })
    const [wf] = await h.library.list()

    const agyTask = await h.engine.start(
      {
        projectPath: '/repo',
        workflowId: wf!.id,
        text: 'From Antigravity session',
        pace: 'balanced',
        agentId: 'antigravity',
        options: { model: 'gemini-2.5-pro' },
      },
      { sessionId: 'agy-chat' },
    )
    await h.settle()
    expect(h.created[0]).toMatchObject({
      agentId: 'antigravity',
      options: { model: 'gemini-2.5-pro' },
    })
    expect(h.engine.get(agyTask.id).rounds[0]?.pickedBy).toEqual({ kind: 'default_session' })
    const agyReported = await h.engine.report(h.sessionOf(agyTask.id, 'split'), done)
    expect(agyReported.accepted).toBe(true)
    expect(agyReported.next).toEqual({ kind: 'start', steps: ['front', 'back'] })
    await h.settle()
    expect(h.created.filter((c) => c.task.taskId === agyTask.id).map((c) => c.agentId)).toEqual([
      'antigravity',
      'antigravity',
      'antigravity',
    ])

    const openCodeTask = await h.engine.start(
      {
        projectPath: '/repo',
        workflowId: wf!.id,
        text: 'From OpenCode session',
        pace: 'balanced',
        agentId: 'opencode',
        options: { model: 'deepseek-r1' },
      },
      { sessionId: 'opencode-chat' },
    )
    await h.settle()
    const firstOpenCode = h.created.find((c) => c.task.taskId === openCodeTask.id)
    expect(firstOpenCode).toMatchObject({ agentId: 'opencode', options: { model: 'deepseek-r1' } })
  })

  it('falls back safely to Auto in session mode when the originating session agent is disabled', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      agents: [
        agent('claude-code', ['opus', 'sonnet']),
        agent('codex', ['gpt']),
        agent('opencode', ['deepseek-r1'], { harness: 'opencode', disabled: true }),
      ],
      defaultStepAgent: () => ({ mode: 'session' }),
      sourceAgent: () => 'opencode',
      sourceOptions: (_id, agentId): Record<string, string | boolean> =>
        agentId === 'opencode' ? { model: 'deepseek-r1' } : {},
    })
    const [wf] = await h.library.list()
    // Starting from a disabled agent falls back to an available enabled agent on step 0.
    const task = await h.engine.start(
      {
        projectPath: '/repo',
        workflowId: wf!.id,
        text: 'From disabled agent',
        pace: 'balanced',
        agentId: 'opencode',
        options: { model: 'deepseek-r1' },
      },
      { sessionId: 'opencode-chat' },
    )
    await h.settle()

    expect(h.created[0]).toMatchObject({ agentId: 'claude-code', options: {} })
    expect(h.engine.get(task.id).rounds[0]?.pickedBy).toEqual({ kind: 'first' })

    // Downstream steps also fall back to automatic picking instead of failing.
    const reported = await h.engine.report(h.sessionOf(task.id, 'split'), done)
    expect(reported.accepted).toBe(true)
    expect(reported.next).toEqual({ kind: 'pick', steps: ['front', 'back'] })
  })

  it('runs unpinned steps with the pinned default agent and model while honoring explicit pins and roles', async () => {
    const h = await harness({
      workflows: { mixed: MIXED_ROLES },
      roles: { reviewer: { name: 'Reviewer', suggests: { agent: 'claude-code', model: 'opus' } } },
      defaultStepAgent: () => ({ mode: 'pinned', agentId: 'codex', model: 'gpt' }),
    })
    const [wf] = await h.library.list()
    await h.library.setPin(wf!.id, 'finish', {
      agentId: 'claude-code',
      model: 'sonnet',
      effort: null,
    })

    const task = await h.engine.start({
      projectPath: '/repo',
      workflowId: wf!.id,
      text: 'Pinned default with role and pin',
      pace: 'balanced',
      agentId: 'claude-code',
      options: { model: 'opus', mode: 'bypassPermissions' },
    })
    await h.settle()

    // Step 0 is unpinned and has no role: runs on the pinned host default while keeping task permission.
    expect(h.created[0]).toMatchObject({
      agentId: 'codex',
      options: { model: 'gpt' },
      permission: { source: 'explicit', level: 'full-access' },
    })
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      pickedBy: { kind: 'default_pinned' },
      by: { agentId: 'codex', model: 'gpt', effort: null },
    })

    // Reporting step 0 asks only for `reviewer` (explicit role); `plain` uses the pinned default.
    const startSession = h.sessionOf(task.id, 'start')
    const startReport = await h.engine.report(startSession, {
      outcome: 'ready',
      note: 'Started work',
      artifactId: null,
    })
    expect(startReport.accepted).toBe(true)
    expect(startReport.next).toEqual({ kind: 'pick', steps: ['reviewer'] })
    expect(startReport.facts?.steps).toEqual([
      expect.objectContaining({
        id: 'reviewer',
        role: { name: 'Reviewer', suggests: { agent: 'claude-code', model: 'opus' } },
      }),
    ])

    const picked = await h.engine.pick(startSession, [
      { step: 'reviewer', agent: 'claude-code', model: 'opus', effort: null, reason: 'role' },
    ])
    expect(picked.accepted).toBe(true)
    await h.settle()

    expect(h.created.find((c) => c.task.stepId === 'plain')).toMatchObject({
      agentId: 'codex',
      options: { model: 'gpt' },
    })
    expect(h.created.find((c) => c.task.stepId === 'reviewer')).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'opus' },
      role: 'reviewer',
    })

    // Step `finish` has a workflow pin, which takes priority over the pinned host default.
    await h.engine.report(h.sessionOf(task.id, 'plain'), {
      outcome: 'done',
      note: 'Plain done',
      artifactId: null,
    })
    const finishReport = await h.engine.report(h.sessionOf(task.id, 'reviewer'), {
      outcome: 'done',
      note: 'Review done',
      artifactId: null,
    })
    expect(finishReport.accepted).toBe(true)
    expect(finishReport.next).toEqual({ kind: 'start', steps: ['finish'] })
    await h.settle()

    expect(h.created.find((c) => c.task.stepId === 'finish')).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'sonnet' },
    })
    expect(h.engine.get(task.id).rounds.find((r) => r.stepId === 'finish')?.pickedBy).toEqual({
      kind: 'workflow_pin',
    })
  })

  it('respects explicit task pins over both session and pinned host defaults', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      defaultStepAgent: () => ({ mode: 'pinned', agentId: 'codex', model: 'gpt' }),
    })
    const [wf] = await h.library.list()
    const task = await h.engine.start({
      projectPath: '/repo',
      workflowId: wf!.id,
      text: 'Task pin priority',
      pace: 'balanced',
      agentId: 'claude-code',
      options: { model: 'opus' },
      pins: {
        split: { agentId: 'claude-code', model: 'opus', effort: null },
        front: { agentId: 'claude-code', model: 'sonnet', effort: null },
      },
    })
    await h.settle()

    expect(h.created[0]).toMatchObject({ agentId: 'claude-code', options: { model: 'opus' } })
    expect(h.engine.get(task.id).rounds[0]?.pickedBy).toEqual({ kind: 'task_pin' })

    const reported = await h.engine.report(h.sessionOf(task.id, 'split'), done)
    expect(reported.accepted).toBe(true)
    expect(reported.next).toEqual({ kind: 'start', steps: ['front', 'back'] })
    await h.settle()

    // `front` obeys its task pin; `back` (unpinned) follows the pinned host default.
    expect(h.created.find((c) => c.task.stepId === 'front')).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'sonnet' },
    })
    expect(h.created.find((c) => c.task.stepId === 'back')).toMatchObject({
      agentId: 'codex',
      options: { model: 'gpt' },
    })
  })

  it('falls back safely to Auto when the pinned host default agent or model is unavailable', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      agents: [
        agent('claude-code', ['opus', 'sonnet']),
        agent('codex', ['gpt'], { disabled: true }),
      ],
      defaultStepAgent: () => ({ mode: 'pinned', agentId: 'codex', model: 'gpt' }),
    })
    const task = await h.start('parallel', { model: 'opus' })
    expect(h.created[0]).toMatchObject({ agentId: 'claude-code', options: { model: 'opus' } })
    expect(h.engine.get(task.id).rounds[0]?.pickedBy).toEqual({ kind: 'first' })

    // Downstream steps fall back to automatic picking rather than blocking on the disabled agent.
    const reported = await h.engine.report(h.sessionOf(task.id, 'split'), done)
    expect(reported.accepted).toBe(true)
    expect(reported.next).toEqual({ kind: 'pick', steps: ['front', 'back'] })

    // 自定义/未列在静态目录中的模型 ID 在 pinned 模式下原样透传放行。
    const hCustomModel = await harness({
      workflows: { parallel: PARALLEL },
      defaultStepAgent: () => ({
        mode: 'pinned',
        agentId: 'codex',
        model: 'xingchiapi/gpt-6.1-sol',
        effort: 'high',
      }),
    })
    const task2 = await hCustomModel.start('parallel', { model: 'opus' })
    expect(hCustomModel.created[0]).toMatchObject({
      agentId: 'codex',
      options: { model: 'xingchiapi/gpt-6.1-sol', effort: 'high' },
    })
    const report2 = await hCustomModel.engine.report(
      hCustomModel.sessionOf(task2.id, 'split'),
      done,
    )
    expect(report2.next).toEqual({ kind: 'start', steps: ['front', 'back'] })
  })

  it('unblocks a waiting step on recheck when host default switches from auto to pinned', async () => {
    let defaultSetting: { mode: 'auto' } | { mode: 'pinned'; agentId: 'codex'; model: 'gpt' } = {
      mode: 'auto',
    }
    const h = await harness({
      workflows: { personFirst: PERSON_FIRST },
      defaultStepAgent: () => defaultSetting,
    })
    const task = await h.start('personFirst')
    const decide = h.engine.get(task.id).rounds[0]!
    await h.engine.answer(task.id, decide.id, 'go', null)
    await h.settle()

    expect(h.engine.get(task.id).waiting[0]?.blocked).toEqual({ kind: 'no_picker' })

    // Switching the host setting to a pinned default and rechecking starts the waiting step.
    defaultSetting = { mode: 'pinned', agentId: 'codex', model: 'gpt' }
    h.engine.recheck()
    await h.settle()

    expect(h.created).toHaveLength(1)
    expect(h.created[0]).toMatchObject({ agentId: 'codex', options: { model: 'gpt' } })
    expect(h.engine.get(task.id).rounds.find((r) => r.stepId === 'run')).toMatchObject({
      state: 'working',
      pickedBy: { kind: 'default_pinned' },
    })
  })

  it('locks every unpinned step across the whole task when stepModel is locked, overriding Auto, role and reviewOf (#4621)', async () => {
    const ROLE_AND_REVIEW = `format: 1
name: Locked Flow
steps:
  - id: plan
    name: Plan
    role: architect
    prompt: Plan it.
    outcomes:
      - name: Done
        to: build
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        to: review
  - id: review
    name: Review
    review_of: build
    prompt: Review it.
    outcomes:
      - name: Done
        end: done
`
    const h = await harness({
      workflows: { locked: ROLE_AND_REVIEW },
      agents: [
        agent('claude-code', ['opus', 'sonnet']),
        agent('codex', ['gpt-5.4'], {
          models: [
            {
              value: 'gpt-5.4',
              name: 'gpt-5.4',
              note: null,
              efforts: ['low', 'medium', 'high', 'xhigh'],
            },
          ],
        }),
      ],
      defaultStepAgent: () => ({ mode: 'auto' }),
    })

    const lockedPolicy = {
      mode: 'locked' as const,
      pick: { agentId: 'codex' as const, model: 'gpt-5.4', effort: 'xhigh' },
    }
    const task = await h.engine.start(
      {
        projectPath: '/repo',
        workflowId: h.workflowIds.locked!,
        text: 'Lock all steps',
        pace: 'balanced',
        agentId: 'claude-code',
        options: { model: 'opus' },
        stepModel: lockedPolicy,
      },
      { sessionId: 'main-chat' },
    )
    await h.settle()

    // 第 1 步虽带有 role 且发起会话是 claude-code，仍严格执行锁定的 codex/gpt-5.4/xhigh。
    expect(h.created[0]).toMatchObject({
      agentId: 'codex',
      options: { model: 'gpt-5.4', effort: 'xhigh' },
    })
    expect(h.engine.get(task.id).stepModel).toEqual(lockedPolicy)

    // 第 1 步汇报后无需 pick_step_agents，直接以锁定模型启动第 2 步。
    const r1 = await h.engine.report(h.sessionOf(task.id, 'plan'), done)
    expect(r1.accepted).toBe(true)
    expect(r1.next).toEqual({ kind: 'start', steps: ['build'] })
    await h.settle()
    expect(h.created[1]).toMatchObject({
      agentId: 'codex',
      options: { model: 'gpt-5.4', effort: 'xhigh' },
    })

    // 即使第 3 步带 review_of: build，显式全流程锁模也不应私自改换其他模型。
    const r2 = await h.engine.report(h.sessionOf(task.id, 'build'), done)
    expect(r2.accepted).toBe(true)
    expect(r2.next).toEqual({ kind: 'start', steps: ['review'] })
    await h.settle()
    expect(h.created[2]).toMatchObject({
      agentId: 'codex',
      options: { model: 'gpt-5.4', effort: 'xhigh' },
    })

    // 验证持久化恢复后 stepModel 完整保留，且单步 task pin 仍可覆盖特定步骤。
    const stored = [...h.store.values()]
    expect(stored[0]?.stepModel).toEqual(lockedPolicy)
    expect(taskRecordOf(stored[0])?.stepModel).toEqual(lockedPolicy)

    // 同时验证自定义/中转模型 ID 与 effort 在 locked 策略下全链路原样透传。
    const customTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.locked!,
      text: 'Custom model lock',
      pace: 'balanced',
      agentId: 'claude-code',
      options: {},
      stepModel: {
        mode: 'locked',
        pick: { agentId: 'codex', model: 'relay/gpt-custom-pro', effort: 'xhigh' },
      },
      pins: {
        build: { agentId: 'claude-code', model: 'sonnet', effort: null },
      },
    })
    await h.settle()
    expect(h.created.at(-1)).toMatchObject({
      agentId: 'codex',
      options: { model: 'relay/gpt-custom-pro', effort: 'xhigh' },
    })
    const cr1 = await h.engine.report(h.sessionOf(customTask.id, 'plan'), done)
    expect(cr1.next).toEqual({ kind: 'start', steps: ['build'] })
    await h.settle()
    // 单步显式 Pin 优先级高于任务级锁定模型。
    expect(h.created.at(-1)).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'sonnet' },
    })
  })

  it('overrides host pinned/session default back to Auto when task stepModel is auto (#4621)', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      agents: [agent('claude-code', ['opus', 'sonnet']), agent('codex', ['gpt'])],
      defaultStepAgent: () => ({ mode: 'pinned', agentId: 'codex', model: 'gpt' }),
    })

    const task = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.parallel!,
      text: 'Force auto',
      pace: 'balanced',
      agentId: 'claude-code',
      options: { model: 'opus' },
      stepModel: { mode: 'auto' },
    })
    await h.settle()

    expect(h.created[0]).toMatchObject({ agentId: 'claude-code', options: { model: 'opus' } })
    const reported = await h.engine.report(h.sessionOf(task.id, 'split'), done)
    expect(reported.accepted).toBe(true)
    expect(reported.next).toEqual({ kind: 'pick', steps: ['front', 'back'] })
  })
})

describe('local structured-report fallback for harnesses without Kettu MCP', () => {
  const DOC_TO_BUILD = `format: 1
name: Doc to Build
steps:
  - id: design
    name: Design
    hand_in: document
    prompt: Design it.
    outcomes:
      - name: Ready
        to: build
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        end: done
`

  it('settles a local non-MCP step via kettu-step-report, creates a document artifact, and auto-picks downstream steps', async () => {
    const h = await harness({
      workflows: { linear: DOC_TO_BUILD },
      agents: [
        agent('gemini', ['gemini-2.5-pro'], { harness: 'gemini', kettu: false }),
        agent('antigravity', ['gemini-2.5-pro'], { harness: 'antigravity', kettu: true }),
      ],
      usesStructuredReport: (sessionId) => sessionId === 's1',
    })
    const [wf] = await h.library.list()
    const task = await h.engine.start({
      projectPath: '/repo',
      workflowId: wf!.id,
      text: 'Design and build with Gemini CLI',
      pace: 'balanced',
      agentId: 'gemini',
      options: { model: 'gemini-2.5-pro' },
    })
    await h.settle()

    expect(h.created[0]).toMatchObject({ agentId: 'gemini' })
    expect(h.created[0]?.fallbackPrompt).toContain('```kettu-step-report')
    expect(h.store.get(task.id)?.rounds[0]?.structuredReport).toBe(true)

    const sessionId = h.sessionOf(task.id, 'design')

    // Missing report on first turn sends one structured reminder rather than sticking immediately.
    h.engine.turnEnded(sessionId, {
      byUser: false,
      output: 'I drafted the design in prose without JSON.',
      structuredReport: true,
    })
    await h.settle()
    expect(h.sent.at(-1)?.sessionId).toBe(sessionId)
    expect(h.sent.at(-1)?.text).toContain('```kettu-step-report')
    expect(h.engine.get(task.id).rounds[0]?.state).toBe('working')

    // Returning a fenced kettu-step-report with document content creates a local document artifact
    // and auto-picks the downstream Auto step without waiting for pick_step_agents.
    const reportOutput = [
      'Done.',
      '```kettu-step-report',
      JSON.stringify({
        outcome: 'Ready',
        note: 'Design written for review',
        document: { title: 'Export Design', content: '# Export\n\nAdd button.' },
      }),
      '```',
    ].join('\n')
    h.engine.turnEnded(sessionId, {
      byUser: false,
      output: reportOutput,
      structuredReport: true,
    })
    await h.settle()

    const updated = h.engine.get(task.id)
    expect(updated.rounds[0]).toMatchObject({
      state: 'done',
      outcome: 'Ready',
      document: { artifactId: 'doc-1', version: 1, title: 'Export Design' },
    })
    expect(updated.rounds.find((r) => r.stepId === 'build')).toMatchObject({
      state: 'working',
      pickedBy: { kind: 'agent' },
    })
    expect(h.created).toHaveLength(2)
  })

  it('sticks no_report if a local non-MCP step omits kettu-step-report after the reminder', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      agents: [agent('gemini', ['gemini-2.5-pro'], { harness: 'gemini', kettu: false })],
      usesStructuredReport: () => true,
    })
    const [wf] = await h.library.list()
    const task = await h.engine.start({
      projectPath: '/repo',
      workflowId: wf!.id,
      text: 'Forget to report',
      pace: 'balanced',
      agentId: 'gemini',
      options: { model: 'gemini-2.5-pro' },
    })
    await h.settle()

    const sessionId = h.sessionOf(task.id, 'split')
    h.engine.turnEnded(sessionId, {
      byUser: false,
      output: 'Still prose only.',
      structuredReport: true,
    })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]?.state).toBe('working')

    h.engine.turnEnded(sessionId, {
      byUser: false,
      output: 'Still no JSON block.',
      structuredReport: true,
    })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })
  })

  it('步骤会话切换 Agent 接手时同步更新 round.by、清除旧 Agent 限额且不影响已完成轮次', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const sessionId = h.sessionOf(task.id, 'split')

    // 模拟原 Agent（claude-code）在执行中触发额度限额。
    const resetsAt = Date.now() + 60_000
    h.engine.turnLimit(sessionId, { continuesAt: resetsAt })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      by: { agentId: 'claude-code' },
    })
    expect(h.engine.get(task.id).needs).toEqual([
      {
        kind: 'blocked',
        stepId: 'split',
        reason: { kind: 'limit', agentId: 'claude-code', resetsAt },
      },
    ])

    // 切换由 codex 接手，应更新 round.by、TaskSummary 的 step.agentId 并清除过时的限额。
    h.engine.sessionAgentChanged(sessionId, 'codex', { model: 'gpt', effort: 'high' })
    await h.settle()

    const updated = h.engine.get(task.id)
    expect(updated.rounds[0]).toMatchObject({
      by: { agentId: 'codex', model: 'gpt', effort: 'high' },
    })
    expect(updated.needs).toEqual([])
    const summary = h.engine.list().find((item) => item.id === task.id)
    expect(summary?.steps.find((s) => s.id === 'split')?.agentId).toBe('codex')
    expect(summary?.agents).toContain('codex')

    // 完成该步骤并挑完下游执行者使其进入 done 后，再触发切换不应篡改已完成轮次的历史执行者。
    const report = await h.engine.report(sessionId, {
      outcome: 'done',
      note: 'done',
      artifactId: null,
    })
    expect(report.accepted).toBe(true)
    const picked = await h.engine.pick(sessionId, [
      { step: 'front', agent: 'codex', model: 'gpt', effort: null, reason: 'next' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'next' },
    ])
    expect(picked.accepted).toBe(true)
    await h.settle()
    h.engine.sessionAgentChanged(sessionId, 'claude-code', { model: 'sonnet' })
    await h.settle()

    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'done',
      by: { agentId: 'codex', model: 'gpt', effort: 'high' },
    })
  })
})

describe('Workflow v2 P0: Follow session default, custom models and deadlock recovery', () => {
  it('默认采用 Follow session 并将中转自定义模型全链路透传至下游步骤', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      useRealDefault: true,
      agents: [agent('codex', ['gpt-5.3-codex'])],
    })
    const [wf] = await h.library.list()
    const task = await h.engine.start({
      projectPath: '/repo',
      workflowId: wf!.id,
      text: 'Custom relay model passthrough',
      agentId: 'codex',
      options: { model: 'xingchiapi/gpt-6.1-sol', effort: 'high' },
    })
    await h.settle()
    expect(h.created[0]).toMatchObject({
      agentId: 'codex',
      options: { model: 'xingchiapi/gpt-6.1-sol', effort: 'high' },
    })
    const reported = await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'done',
      note: 'split done',
      artifactId: null,
    })
    expect(reported.accepted).toBe(true)
    expect(reported.next).toEqual({ kind: 'start', steps: ['front', 'back'] })
    await h.settle()
    expect(h.created.find((c) => c.task.stepId === 'front')).toMatchObject({
      agentId: 'codex',
      options: { model: 'xingchiapi/gpt-6.1-sol', effort: 'high' },
    })
    // 交叉审查第 3 顺位保护：codex 拥有不同模型 gpt-5.3-codex 时自动避开同模型审查。
    await h.engine.report(h.sessionOf(task.id, 'front'), {
      outcome: 'done',
      note: 'fe done',
      artifactId: null,
    })
    await h.engine.report(h.sessionOf(task.id, 'back'), {
      outcome: 'done',
      note: 'be done',
      artifactId: null,
    })
    await h.settle()
    const joinRound = h.engine.get(task.id).rounds.find((r) => r.stepId === 'join')
    expect(joinRound?.by).toEqual({
      agentId: 'codex',
      model: 'gpt-5.3-codex',
      effort: null,
    })
    expect(joinRound?.reason).toContain('Cross-review switched')

    // 当整机仅存在单一模型时，reviewOf 例外放行并注明原因。
    const hSingle = await harness({
      workflows: { parallel: PARALLEL },
      useRealDefault: true,
      agents: [agent('codex', ['xingchiapi/gpt-6.1-sol'])],
    })
    const [wfSingle] = await hSingle.library.list()
    const taskSingle = await hSingle.engine.start({
      projectPath: '/repo',
      workflowId: wfSingle!.id,
      text: 'Single custom model review exception',
      agentId: 'codex',
      options: { model: 'xingchiapi/gpt-6.1-sol', effort: 'high' },
    })
    await hSingle.settle()
    await hSingle.engine.report(hSingle.sessionOf(taskSingle.id, 'split'), {
      outcome: 'done',
      note: 'split',
      artifactId: null,
    })
    await hSingle.settle()
    await hSingle.engine.report(hSingle.sessionOf(taskSingle.id, 'front'), {
      outcome: 'done',
      note: 'fe',
      artifactId: null,
    })
    await hSingle.engine.report(hSingle.sessionOf(taskSingle.id, 'back'), {
      outcome: 'done',
      note: 'be',
      artifactId: null,
    })
    await hSingle.settle()
    const singleJoin = hSingle.engine.get(taskSingle.id).rounds.find((r) => r.stepId === 'join')
    expect(singleJoin?.by).toEqual({
      agentId: 'codex',
      model: 'xingchiapi/gpt-6.1-sol',
      effort: 'high',
    })
    expect(singleJoin?.reason).toContain('No other usable model')
  })

  it('KR-P4SZS2 回归：内存已无活待答卡片时自动清理脏 asking 并放行 report_step，且支持 clearAsking 逃生门', async () => {
    let livePending = false
    const h = await harness({
      workflows: { parallel: PARALLEL },
      useRealDefault: true,
      hasPending: () => livePending,
    })
    const task = await h.start('parallel', { model: 'opus' })
    const sid = h.sessionOf(task.id, 'split')
    const roundId = h.engine.get(task.id).rounds[0]!.id
    // 模拟卡片已不可见（livePending = false）但引擎仍残留 asking = true。
    h.engine.waiting(sid, true)
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]?.asking).toBe(true)

    const reported = await h.engine.report(sid, {
      outcome: 'done',
      note: 'recovered',
      artifactId: null,
    })
    expect(reported.accepted).toBe(true)
    expect(h.engine.get(task.id).rounds[0]?.asking).toBe(false)
    await h.settle()

    // 当卡片仍在挂起（livePending = true）时，用户仍可调用 clearAsking 一键强制解锁续跑。
    livePending = true
    const frontSid = h.sessionOf(task.id, 'front')
    const frontRound = h.engine.get(task.id).rounds.find((r) => r.stepId === 'front')!
    h.engine.waiting(frontSid, true)
    await h.settle()
    const cleared = await h.engine.clearAsking(task.id, frontRound.id)
    expect(cleared.rounds.find((r) => r.id === frontRound.id)?.asking).toBe(false)
    expect(h.withdrawn).toContain(frontSid)
    expect(roundId).toBeTruthy()
  })

  it('reconciles empty-answer settled questions in report_step and reports live blocking request diagnostics', async () => {
    let liveRequests: PendingSessionRequest[] = [
      { id: 'p7', entryId: 't:ask-empty', summary: 'Which deployment target should be used?' },
    ]
    const h = await harness({
      workflows: { parallel: PARALLEL },
      useRealDefault: true,
      pendingRequests: () => liveRequests,
    })
    const task = await h.start('parallel', { model: 'opus' })
    const sid = h.sessionOf(task.id, 'split')
    h.engine.waiting(sid, true)
    await h.settle()

    // While a genuine live pending question exists, report_step fails with actionable context.
    const blocked = await h.engine.report(sid, {
      outcome: 'done',
      note: 'premature report',
      artifactId: null,
    })
    expect(blocked.accepted).toBe(false)
    const answeredCheck = blocked.checks.find((c) => c.check === 'answered')
    expect(answeredCheck).toMatchObject({ ok: false })
    expect(answeredCheck?.detail).toContain('p7')
    expect(answeredCheck?.detail).toContain('t:ask-empty')
    expect(answeredCheck?.detail).toContain('Which deployment target should be used?')
    expect(answeredCheck?.detail).toContain('report_step')
    expect(h.engine.get(task.id).rounds[0]?.asking).toBe(true)

    // Once the empty-answer request_user_input settles (no live pending requests remain),
    // report_step reconciles stale asking automatically and accepts the report.
    liveRequests = []
    const accepted = await h.engine.report(sid, {
      outcome: 'done',
      note: 'settled after empty answers',
      artifactId: null,
    })
    expect(accepted.accepted).toBe(true)
    expect(h.engine.get(task.id).rounds[0]?.asking).toBe(false)
  })

  it('KR-N4KHC3 回归：已结束轮次调用 report_step 返回 stop 阻止死循环，且支持 isActiveStepSession 与 reopenRound', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      useRealDefault: true,
    })
    const task = await h.start('parallel', { model: 'opus' })
    const sid = h.sessionOf(task.id, 'split')
    expect(h.engine.isActiveStepSession(sid)).toBe(true)

    const firstReport = await h.engine.report(sid, {
      outcome: 'done',
      note: 'first done',
      artifactId: null,
    })
    expect(firstReport.accepted).toBe(true)
    expect(h.engine.isActiveStepSession(sid)).toBe(false)

    // 重复调用 report_step 必须返回 next.kind === 'stop'，避免触发模型无限 retry 循环。
    const duplicate = await h.engine.report(sid, {
      outcome: 'done',
      note: 'dup',
      artifactId: null,
    })
    expect(duplicate.accepted).toBe(false)
    expect(duplicate.next).toEqual({ kind: 'stop' })

    // 通过 reopenRound 可显式重开轮次恢复执行。
    const doneRound = h.engine.get(task.id).rounds.find((r) => r.stepId === 'split')!
    const reopened = await h.engine.reopenRound(task.id, doneRound.id, 'recheck please')
    await h.settle()
    expect(reopened.rounds.filter((r) => r.stepId === 'split').length).toBe(2)
  })

  it('reopenRound 在 stuck(no_report) 下不触发非重入锁自死锁，能恢复执行且放行后续引擎锁操作', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const sid = h.sessionOf(task.id, 'split')

    // 连续两次未交件结束回合，使轮次进入 stuck(no_report)。
    h.engine.turnEnded(sid, { byUser: false })
    await h.settle()
    h.engine.turnEnded(sid, { byUser: false })
    await h.settle()
    const stuckRound = h.engine.get(task.id).rounds[0]!
    expect(stuckRound.state).toBe('stuck')
    expect(stuckRound.stuck?.reason).toBe('no_report')

    // 关键回归：在 stuck 回合调用 reopenRound 不得在 this.locked() 内重入 retry() 导致永久死锁。
    const reopened = await h.engine.reopenRound(task.id, stuckRound.id, 'Please report now')
    expect(reopened.rounds[0]).toMatchObject({
      id: stuckRound.id,
      state: 'working',
      stuck: null,
    })
    expect(h.sent.at(-1)?.sessionId).toBe(sid)
    expect(h.sent.at(-1)?.text).toContain('Please report now')

    // 验证全局 TaskEngine 锁链未被冻结：同引擎新建其他任务以及取消当前任务都能正常完成。
    const otherTask = await h.start('parallel')
    expect(otherTask.status).toBe('running')
    const cancelled = await h.engine.cancel(task.id)
    expect(cancelled.status).toBe('cancelled')
  })

  it('reopenRound 在 stuck(session_gone) 下不触发自死锁，可终止旧轮次并拉起新轮次且放行后续锁操作', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const oldSid = h.sessionOf(task.id, 'split')

    // 模拟步骤会话丢失进入 stuck(session_gone)。
    h.engine.sessionGone(oldSid)
    await h.settle()
    const stuckRound = h.engine.get(task.id).rounds[0]!
    expect(stuckRound.state).toBe('stuck')
    expect(stuckRound.stuck?.reason).toBe('session_gone')

    // 重开卡死轮次：旧轮次变为 stopped，新建第 2 轮并由 pump() 拉起新会话。
    const reopened = await h.engine.reopenRound(task.id, stuckRound.id, 'Restart after crash')
    expect(reopened.rounds).toHaveLength(2)
    expect(reopened.rounds[0]).toMatchObject({ id: stuckRound.id, state: 'stopped' })
    expect(reopened.rounds[1]).toMatchObject({ stepId: 'split', n: 2 })
    await h.settle()

    const latest = h.engine.get(task.id)
    expect(latest.rounds[1]?.state).toBe('working')
    expect(latest.rounds[1]?.sessionId).toBeTruthy()
    expect(latest.rounds[1]?.sessionId).not.toBe(oldSid)

    // 后续持锁操作（cancel）应立即放行。
    const cancelled = await h.engine.cancel(task.id)
    expect(cancelled.status).toBe('cancelled')
  })

  it('#4362：慢文档与交付物只读校验在锁外执行，不阻塞同引擎其他步骤 report 及已关闭步骤快速返回 stop', async () => {
    let releaseDoc!: () => void
    let releaseFile!: () => void
    let docStartedResolve!: () => void
    const docStarted = new Promise<void>((resolve) => {
      docStartedResolve = resolve
    })
    const docGate = new Promise<void>((resolve) => {
      releaseDoc = resolve
    })
    let fileStartedResolve!: () => void
    const fileStarted = new Promise<void>((resolve) => {
      fileStartedResolve = resolve
    })
    const fileGate = new Promise<void>((resolve) => {
      releaseFile = resolve
    })

    const h = await harness({
      workflows: { reviewed: REVIEWED, parallel: PARALLEL },
      useRealDefault: true,
      writtenDocument: async (artifactId) => {
        if (artifactId === 'art_slow') {
          docStartedResolve()
          await docGate
          return { ok: true, version: 2, title: 'Slow Design Doc' }
        }
        return { ok: false, why: 'not_written' }
      },
      exists: async (file) => {
        if (file.endsWith('slow-bundle.dmg')) {
          fileStartedResolve()
          await fileGate
          return true
        }
        return true
      },
    })

    const docTask = await h.start('reviewed', { model: 'opus' })
    const parallelTask = await h.start('parallel', { model: 'opus' })
    const designSid = h.sessionOf(docTask.id, 'design')
    const splitSid = h.sessionOf(parallelTask.id, 'split')

    // 先把 parallel 的 split 上报完毕并关闭，拉起 front/back。
    const splitFirst = await h.engine.report(splitSid, done)
    expect(splitFirst.accepted).toBe(true)
    await h.settle()
    const frontSid = h.sessionOf(parallelTask.id, 'front')

    // 发起带慢文档 + 慢文件校验的 report_step（此时卡在文档只读校验阶段）。
    const slowReportPromise = h.engine.report(designSid, {
      outcome: 'Done',
      note: 'hand in slow doc and bundle',
      artifactId: 'art_slow',
      deliverables: [
        { kind: 'file', title: 'Bundle', detail: 'macOS', path: 'dist/slow-bundle.dmg' },
      ],
    })
    await docStarted

    // 文档只读校验挂起期间，已关闭步骤 split 仍应立即返回 stop，不被锁阻塞。
    const closedWhileDocBlocked = await h.engine.report(splitSid, done)
    expect(closedWhileDocBlocked.accepted).toBe(false)
    expect(closedWhileDocBlocked.next).toEqual({ kind: 'stop' })

    // 同一引擎其他活跃步骤 front 也能立即完成 report 并推进，不受慢校验阻塞。
    const frontResult = await h.engine.report(frontSid, done)
    expect(frontResult.accepted).toBe(true)

    // 放行文档校验，让其卡在交付物文件 stat() 阶段，验证依然不阻塞其他步骤。
    releaseDoc()
    await fileStarted
    const backSid = h.sessionOf(parallelTask.id, 'back')
    const backResult = await h.engine.report(backSid, done)
    expect(backResult.accepted).toBe(true)

    // 最终放行慢文件校验，确认原本的 slowReport 也完整验收进入 reviewing。
    releaseFile()
    const slowResult = await slowReportPromise
    expect(slowResult.accepted).toBe(true)
    expect(slowResult.next).toEqual({ kind: 'review' })
    expect(h.engine.get(docTask.id).rounds[0]).toMatchObject({
      state: 'reviewing',
      document: { artifactId: 'art_slow', version: 2, title: 'Slow Design Doc' },
    })
    h.engine.close()
  })

  it('#4362：全局锁被长操作占用时已关闭步骤无锁快速返回 stop，排队等待锁超时或取消的 report 绝不迟到推进状态机', async () => {
    let releaseMerge!: () => void
    let mergeStartedResolve!: () => void
    const mergeStarted = new Promise<void>((resolve) => {
      mergeStartedResolve = resolve
    })
    const mergeGate = new Promise<void>((resolve) => {
      releaseMerge = resolve
    })

    // 构造一个两步分叉工作流，使分支 end: done 触发 git.merge 长期占用全局锁。
    const BRANCH_END = `format: 1
name: BranchEnd
steps:
  - id: split
    name: Split
    prompt: Split.
    outcomes:
      - name: Done
        to: [a, b]
  - id: a
    name: A
    prompt: A.
    outcomes:
      - name: Done
        end: done
  - id: b
    name: B
    prompt: B.
    outcomes:
      - name: Done
        end: done
`

    const h = await harness({
      workflows: { branchEnd: BRANCH_END, reviewed: REVIEWED },
      useRealDefault: true,
      merge: async () => {
        mergeStartedResolve()
        await mergeGate
        return { merged: true, conflicts: [], error: null }
      },
    })

    const slowTask = await h.start('branchEnd', { model: 'opus' })
    const targetTask = await h.start('reviewed', { model: 'opus' })
    h.documents.add('art_ready')

    const splitSid = h.sessionOf(slowTask.id, 'split')
    expect((await h.engine.report(splitSid, done)).accepted).toBe(true)
    await h.settle()

    const branchASid = h.sessionOf(slowTask.id, 'a')
    const targetSid = h.sessionOf(targetTask.id, 'design')

    // 让 branchA 触发 end: done 分支合并，长期占住全局 locked() 队列。
    const lockHolder = h.engine.report(branchASid, done)
    await mergeStarted

    // 1. 即使全局锁被占住，已关闭步骤 split 仍应无锁快速返回 stop。
    const closedFast = await h.engine.report(splitSid, done)
    expect(closedFast.accepted).toBe(false)
    expect(closedFast.next).toEqual({ kind: 'stop' })

    // 2. targetTask 排队等锁超过 timeoutMs，应在 lock_wait 阶段立刻返回 timeout 错误。
    const lockTimeoutError = await h.engine
      .report(
        targetSid,
        { outcome: 'Done', note: 'timed out in lock wait', artifactId: 'art_ready' },
        { timeoutMs: 40 },
      )
      .catch((error: unknown) => error)
    expect(lockTimeoutError).toBeInstanceOf(ReportAbortError)
    expect(lockTimeoutError).toMatchObject({
      code: 'timeout',
      stage: 'lock_wait',
    })

    // 3. 排队等锁期间外部 AbortSignal 取消，应在 lock_wait 阶段立刻中止。
    const ac = new AbortController()
    const cancelPromise = h.engine.report(
      targetSid,
      { outcome: 'Done', note: 'cancelled in lock wait', artifactId: 'art_ready' },
      { signal: ac.signal, timeoutMs: 5_000 },
    )
    // 等待只读校验完成进入锁排队后再取消。
    await new Promise((resolve) => setTimeout(resolve, 15))
    ac.abort()
    await expect(cancelPromise).rejects.toMatchObject({
      name: 'ReportAbortError',
      code: 'cancelled',
      stage: 'lock_wait',
    })

    // 释放全局锁并让所有排队回调 drain：此前超时和取消的请求绝不得迟到推进 targetTask！
    releaseMerge()
    expect((await lockHolder).accepted).toBe(true)
    await h.settle()

    const targetAfterDrain = h.engine.get(targetTask.id).rounds[0]!
    expect(targetAfterDrain.state).toBe('working')
    expect(targetAfterDrain.outcome).toBeNull()
    expect(targetAfterDrain.document).toBeNull()

    // 之后正常补交一次 report_step 依然可以顺利验收进入 reviewing。
    const retryOk = await h.engine.report(targetSid, {
      outcome: 'Done',
      note: 'clean retry',
      artifactId: 'art_ready',
    })
    expect(retryOk.accepted).toBe(true)
    expect(retryOk.next).toEqual({ kind: 'review' })
    h.engine.close()
  })

  it('#4362：只读文档/文件校验期间超时或取消能提前中止，慢 I/O 迟到完成后绝不推进轮次状态', async () => {
    let releaseDoc!: () => void
    let releaseFile!: () => void
    let fileCheckStartedResolve!: () => void
    const fileCheckStarted = new Promise<void>((resolve) => {
      fileCheckStartedResolve = resolve
    })
    let allowDocImmediately = false

    const h = await harness({
      workflows: { reviewed: REVIEWED },
      useRealDefault: true,
      writtenDocument: async () => {
        if (allowDocImmediately) return { ok: true, version: 1, title: 'Spec' }
        await new Promise<void>((resolve) => {
          releaseDoc = resolve
        })
        return { ok: true, version: 1, title: 'Spec' }
      },
      exists: async () => {
        fileCheckStartedResolve()
        await new Promise<void>((resolve) => {
          releaseFile = resolve
        })
        return true
      },
    })

    const task = await h.start('reviewed', { model: 'opus' })
    const sid = h.sessionOf(task.id, 'design')

    // 场景 A：文档校验超时。
    await expect(
      h.engine.report(
        sid,
        { outcome: 'Done', note: 'doc timeout', artifactId: 'art_1' },
        { timeoutMs: 40 },
      ),
    ).rejects.toMatchObject({
      name: 'ReportAbortError',
      code: 'timeout',
      stage: 'verify_document',
    })
    // 迟到放行文档校验 Promise，确认状态机未被迟到推进。
    releaseDoc()
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      outcome: null,
      document: null,
    })

    // 场景 B：文档通过后，交付物文件 stat() 阶段收到 AbortSignal 取消。
    allowDocImmediately = true
    const ac = new AbortController()
    const fileReportPromise = h.engine.report(
      sid,
      {
        outcome: 'Done',
        note: 'file cancel',
        artifactId: 'art_1',
        deliverables: [{ kind: 'file', title: 'Report', detail: null, path: 'out/a.bin' }],
      },
      { signal: ac.signal, timeoutMs: 5_000 },
    )
    await fileCheckStarted
    ac.abort()
    await expect(fileReportPromise).rejects.toMatchObject({
      name: 'ReportAbortError',
      code: 'cancelled',
      stage: 'verify_deliverables',
    })
    // 迟到放行文件校验 Promise，确认状态机依然保持 working。
    releaseFile()
    await h.settle()
    const round = h.engine.get(task.id).rounds[0]!
    expect(round.state).toBe('working')
    expect(round.outcome).toBeNull()
    expect(round.deliverables ?? []).toEqual([])
    h.engine.close()
  })

  it('#4362：正常带文档产物与多文件交付物的 report_step 完整验收无回归，且阶段诊断日志严格脱敏', async () => {
    const absFile = path.resolve('/tmp/secret-customer-release/private-key-installer.dmg')
    const relResolved = path.resolve('/wt/task', 'artifacts/confidential-report.pdf')
    const h = await harness({
      workflows: { reviewed: REVIEWED },
      useRealDefault: true,
      files: [absFile, relResolved],
      writtenDocument: async (artifactId) =>
        artifactId === 'art_spec_99'
          ? { ok: true, version: 3, title: 'Top Secret Architecture Doc' }
          : { ok: false, why: 'not_found' },
    })

    const task = await h.start('reviewed', { model: 'opus' })
    const sid = h.sessionOf(task.id, 'design')

    const sensitiveNote = 'PRIVATE_NOTE_TOKEN_XYZ_987654'
    const sensitiveUrl = 'https://internal.example.com/secret-build/42'
    const result = await h.engine.report(sid, {
      outcome: 'Done',
      note: sensitiveNote,
      artifactId: 'art_spec_99',
      deliverables: [
        {
          kind: 'file',
          title: 'Confidential PDF',
          detail: 'v1',
          path: 'artifacts/confidential-report.pdf',
        },
        { kind: 'file', title: 'Private DMG', detail: 'arm64', path: absFile },
        { kind: 'link', title: 'Internal Link', detail: null, url: sensitiveUrl },
      ],
    })

    expect(result.accepted).toBe(true)
    expect(result.next).toEqual({ kind: 'review' })
    expect(result.checks.every((line) => line.ok)).toBe(true)

    const round = h.engine.get(task.id).rounds[0]!
    expect(round.state).toBe('reviewing')
    expect(round.document).toEqual({
      artifactId: 'art_spec_99',
      version: 3,
      title: 'Top Secret Architecture Doc',
    })
    expect(round.deliverables).toEqual([
      { kind: 'file', title: 'Confidential PDF', detail: 'v1', path: relResolved },
      { kind: 'file', title: 'Private DMG', detail: 'arm64', path: absFile },
      { kind: 'link', title: 'Internal Link', detail: null, url: sensitiveUrl },
    ])

    // 验证脱敏诊断日志包含关键阶段与耗时，且严禁泄露正文、note、文件路径、标题或 URL。
    const reportLogs = h.logs
      .map((entry) => entry.message)
      .filter((m) => m.startsWith('workflow.report'))
    expect(
      reportLogs.some(
        (m) =>
          m.includes('workflow.report received') && m.includes('files=2') && m.includes('links=1'),
      ),
    ).toBe(true)
    expect(
      reportLogs.some(
        (m) =>
          m.includes('workflow.report done') &&
          m.includes('docVerifyMs=') &&
          m.includes('filesVerifyMs=') &&
          m.includes('lockWaitMs=') &&
          m.includes('commitMs=') &&
          m.includes('totalMs='),
      ),
    ).toBe(true)
    const joined = reportLogs.join('\n')
    expect(joined).not.toContain(sensitiveNote)
    expect(joined).not.toContain('private-key-installer.dmg')
    expect(joined).not.toContain('confidential-report.pdf')
    expect(joined).not.toContain('Top Secret Architecture Doc')
    expect(joined).not.toContain(sensitiveUrl)
    h.engine.close()
  })

  it('#4362：预检与进锁之间 asking 刚解除时自动退锁重检，不在全局锁内执行只读 I/O', async () => {
    let livePending = true
    let docCalls = 0
    const h = await harness({
      workflows: { reviewed: REVIEWED },
      useRealDefault: true,
      hasPending: () => livePending,
      writtenDocument: async () => {
        docCalls++
        return { ok: true, version: 1, title: 'Design' }
      },
    })

    const task = await h.start('reviewed', { model: 'opus' })
    const sid = h.sessionOf(task.id, 'design')

    // 模拟 round.asking=true 且初始快照时 livePending=true，但在排队进入锁之前待答已清空。
    h.engine.waiting(sid, true)
    await h.settle()
    // 安排在锁队列中先清掉 livePending 与 asking，再紧接着发起 report。
    h.engine.waiting(sid, false)
    // 让快照看到 asking=true && livePending=true，随后锁内 waiting(false) 先落地。
    const reportPromise = h.engine.report(sid, {
      outcome: 'Done',
      note: 'after answer',
      artifactId: 'art_after_ask',
    })
    livePending = false

    const res = await reportPromise
    expect(res.accepted).toBe(true)
    expect(res.next).toEqual({ kind: 'review' })
    expect(docCalls).toBe(1)
    expect(
      h.logs.some(
        (entry) =>
          entry.message.includes('workflow.report done') && entry.message.includes('attempts=2'),
      ),
    ).toBe(true)
    h.engine.close()
  })

  it('#4271：新建与复用工作流步骤会话时均触发 sessionBound 通知刷新 MCP 工具暴露', async () => {
    const h = await harness({
      workflows: { reviewed: REVIEWED },
      useRealDefault: true,
      writtenDocument: async () => ({ ok: true, version: 1, title: 'Design' }),
    })

    const task = await h.start('reviewed', { model: 'opus' })
    const sid = h.sessionOf(task.id, 'design')
    expect(h.events.sessionBound).toContain(sid)

    // 汇报并由人工退回重做，引擎复用同一步骤会话时应再次触发 sessionBound。
    const reported = await h.engine.report(sid, {
      outcome: 'Done',
      note: 'First draft',
      artifactId: 'art_1',
    })
    expect(reported.accepted).toBe(true)
    const firstRound = h.engine.get(task.id).rounds[0]!
    const countBeforeReuse = h.events.sessionBound.length

    await h.engine.review(task.id, firstRound.id, false, 'Refine section 2')
    await h.settle()
    expect(h.events.sessionBound.length).toBeGreaterThan(countBeforeReuse)
    expect(h.events.sessionBound.at(-1)).toBe(sid)
    h.engine.close()
  })

  it('#4408：pinStep 可接管 stuck(no_report) 步骤，仅启动一次新模型并在重启后一致生效，且保留普通 working 的 conflict 保护', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel', { model: 'opus' })
    const oldSession = h.sessionOf(task.id, 'split')

    // 普通活跃运行中的步骤必须继续返回 conflict，禁止直接覆盖。
    await expect(
      h.engine.pinStep(task.id, 'split', { agentId: 'codex', model: 'gpt', effort: 'high' }),
    ).rejects.toThrow(/conflict|started|不能固定/)

    // 两次未交件结束回合使该步骤进入 stuck(no_report)。
    h.engine.turnEnded(oldSession, { byUser: false })
    await h.settle()
    h.engine.turnEnded(oldSession, { byUser: false })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })

    // 对 stuck 步骤调用 pinStep 切换新执行者与模型：旧轮次干净停止、替代轮次仅启动一次且不复用旧会话。
    const createdBefore = h.created.length
    const pinned = await h.engine.pinStep(task.id, 'split', {
      agentId: 'codex',
      model: 'gpt',
      effort: 'high',
    })
    await h.settle()

    expect(pinned.pins.split).toEqual({ agentId: 'codex', model: 'gpt', effort: 'high' })
    expect(h.cancelled).toContain(oldSession)
    expect(h.withdrawn).toContain(oldSession)
    expect(h.created).toHaveLength(createdBefore + 1)
    expect(h.created.at(-1)).toMatchObject({
      agentId: 'codex',
      options: { model: 'gpt', effort: 'high' },
    })

    const latest = h.engine.get(task.id)
    const splitRounds = latest.rounds.filter((r) => r.stepId === 'split')
    expect(splitRounds).toHaveLength(2)
    expect(splitRounds[0]).toMatchObject({
      state: 'stopped',
      stuck: null,
      asking: false,
      sessionId: oldSession,
    })
    expect(splitRounds[1]).toMatchObject({
      n: 2,
      state: 'working',
      by: { agentId: 'codex', model: 'gpt', effort: 'high' },
      pickedBy: { kind: 'task_pin' },
    })
    expect(splitRounds[1]!.sessionId).not.toBe(oldSession)
    expect(latest.needs).toEqual([])

    // 新轮次进入普通 working 后，再次 pinStep 仍受 conflict 保护。
    await expect(
      h.engine.pinStep(task.id, 'split', { agentId: 'claude-code', model: 'sonnet', effort: null }),
    ).rejects.toThrow(/conflict|started|不能固定/)

    // 持久化重启恢复后，pins 与当前执行者/模型保持一致，且只恢复新轮次会话而非旧 stopped 轮次。
    const restarted = await harness({
      workflows: { parallel: PARALLEL },
      stored: [...h.store.values()],
      live: [oldSession, splitRounds[1]!.sessionId!],
    })
    const recovered = restarted.engine.get(task.id)
    expect(recovered.pins.split).toEqual({ agentId: 'codex', model: 'gpt', effort: 'high' })
    expect(recovered.rounds.filter((r) => r.stepId === 'split').map((r) => r.state)).toEqual([
      'stopped',
      'working',
    ])
    expect(recovered.rounds[1]?.by).toEqual({ agentId: 'codex', model: 'gpt', effort: 'high' })
    expect(restarted.sent.every((m) => m.sessionId === splitRounds[1]!.sessionId)).toBe(true)
    restarted.engine.close()
    h.engine.close()
  })

  it('#4408：pinStep 接管 stuck 步骤时严格执行可用性、权限继承、交叉审查与 pick=null 清除逻辑', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      useRealDefault: true,
      agents: [
        agent('claude-code', ['opus', 'sonnet']),
        agent('codex', ['gpt']),
        agent('gemini', ['pro'], { disabled: true }),
      ],
    })
    const [wf] = await h.library.list()
    const task = await h.engine.start({
      projectPath: '/repo',
      workflowId: wf!.id,
      text: 'Check validation on stuck takeover',
      agentId: 'claude-code',
      options: { model: 'opus' },
      permissionMode: 'accept-edits',
    })
    await h.settle()

    // 推进到 join（review_of: [front]）：split -> front/back -> join。
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await h.settle()
    await h.engine.report(h.sessionOf(task.id, 'front'), {
      outcome: 'Done',
      note: 'front',
      artifactId: null,
    })
    await h.engine.report(h.sessionOf(task.id, 'back'), {
      outcome: 'Done',
      note: 'back',
      artifactId: null,
    })
    await h.settle()

    const joinSession = h.sessionOf(task.id, 'join')
    // 使 join 进入 stuck(no_report)。
    h.engine.turnEnded(joinSession, { byUser: false })
    await h.settle()
    h.engine.turnEnded(joinSession, { byUser: false })
    await h.settle()
    expect(h.engine.get(task.id).rounds.find((r) => r.stepId === 'join')?.state).toBe('stuck')

    // 1. 传入 pick=null（清除 pin）在 stuck 状态下不应误停旧轮次或重复启动。
    const createdBeforeNull = h.created.length
    const clearedOnStuck = await h.engine.pinStep(task.id, 'join', null)
    await h.settle()
    expect(clearedOnStuck.pins.join).toBeUndefined()
    expect(clearedOnStuck.rounds.filter((r) => r.stepId === 'join')).toHaveLength(1)
    expect(clearedOnStuck.rounds.find((r) => r.stepId === 'join')?.state).toBe('stuck')
    expect(h.created).toHaveLength(createdBeforeNull)

    // 2. 切到已禁用的 agent：旧 stuck 轮次停止，但校验拦截在 waiting.blocked（不启动会话）。
    const blocked = await h.engine.pinStep(task.id, 'join', {
      agentId: 'gemini',
      model: 'pro',
      effort: null,
    })
    await h.settle()
    expect(blocked.waiting).toEqual([
      expect.objectContaining({
        stepId: 'join',
        blocked: { kind: 'unusable', agentId: 'gemini', why: 'disabled' },
      }),
    ])
    expect(h.created).toHaveLength(createdBeforeNull)

    // 3. 在 blocked 态传入 pick=null 清除 pin：恢复为此前通过交叉审查避开 front（claude-code/opus）的 codex，
    // 同时新会话完整继承任务级权限策略（accept-edits）。
    await h.engine.pinStep(task.id, 'join', null)
    await h.settle()
    expect(h.created).toHaveLength(createdBeforeNull + 1)
    const resumedJoin = h.engine.get(task.id).rounds.findLast((r) => r.stepId === 'join')!
    expect(resumedJoin.state).toBe('working')
    expect(resumedJoin.by).toEqual({ agentId: 'codex', model: null, effort: null })
    expect(h.created.at(-1)?.permission).toEqual({ source: 'explicit', level: 'accept-edits' })

    // 4. 若 front 在 stuck 后经 pinStep 改为 codex/gpt 并完成，随后首次启动的 join（review_of: [front]）
    // 仍严格触发交叉审查避开 codex/gpt。
    const task2 = await h.engine.start({
      projectPath: '/repo',
      workflowId: wf!.id,
      text: 'Verify cross-review after stuck pin takeover',
      agentId: 'codex',
      options: { model: 'gpt' },
    })
    await h.settle()
    await h.engine.report(h.sessionOf(task2.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await h.settle()
    const front2 = h.sessionOf(task2.id, 'front')
    h.engine.turnEnded(front2, { byUser: false, cancelled: true })
    await h.settle()
    await h.engine.pinStep(task2.id, 'front', { agentId: 'codex', model: 'gpt', effort: null })
    await h.settle()
    await h.engine.report(h.sessionOf(task2.id, 'front'), {
      outcome: 'Done',
      note: 'front',
      artifactId: null,
    })
    await h.engine.report(h.sessionOf(task2.id, 'back'), {
      outcome: 'Done',
      note: 'back',
      artifactId: null,
    })
    await h.settle()
    const join2 = h.engine.get(task2.id).rounds.find((r) => r.stepId === 'join')!
    expect(join2.by?.agentId).toBe('claude-code')
    expect(join2.reason).toContain('Cross-review switched')
    h.engine.close()
  })

  it('#4408：pinStep 接管 stuck(no_pick) 与 stuck(merge_failed) 时清理孤儿 picker 并保留待合并分支', async () => {
    // 场景 A：stuck(no_pick) 接管后清理旧轮次遗留的 waiting.picker，并仅启动一次新轮次。
    const hPick = await harness({ workflows: { parallel: PARALLEL } })
    const taskPick = await hPick.start('parallel', { model: 'opus' })
    const splitSid = hPick.sessionOf(taskPick.id, 'split')
    const reported = await hPick.engine.report(splitSid, {
      outcome: 'Done',
      note: 'split ready',
      artifactId: null,
    })
    expect(reported.next).toEqual({ kind: 'pick', steps: ['front', 'back'] })
    hPick.engine.turnEnded(splitSid, { byUser: false })
    await hPick.settle()
    hPick.engine.turnEnded(splitSid, { byUser: false })
    await hPick.settle()
    expect(hPick.engine.get(taskPick.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_pick' },
    })

    await hPick.engine.pinStep(taskPick.id, 'split', {
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })
    await hPick.settle()
    const afterPick = hPick.engine.get(taskPick.id)
    expect(afterPick.rounds.filter((r) => r.stepId === 'split').map((r) => r.state)).toEqual([
      'stopped',
      'working',
    ])
    expect(afterPick.waiting).toEqual([])
    hPick.engine.close()

    // 场景 B：join 在 merge_failed 卡住后通过 pinStep 换模型，仍保留待合并分支并触发合并。
    let failMerge = true
    const hMerge = await harness({
      workflows: { parallel: PARALLEL },
      useRealDefault: true,
      createWorktree: async (_projectPath, req) => {
        const branch = req.branch ?? 'task-branch'
        return {
          path: `/wt/${branch}`,
          branch,
          base: 'main',
          baseOid: 'c0ffee',
        }
      },
      merge: () =>
        failMerge
          ? { merged: false, conflicts: [], error: 'merge exploded' }
          : { merged: true, conflicts: [], error: null },
    })
    const taskMerge = await hMerge.start('parallel', { model: 'opus' })
    await hMerge.engine.report(hMerge.sessionOf(taskMerge.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await hMerge.settle()
    await hMerge.engine.report(hMerge.sessionOf(taskMerge.id, 'front'), {
      outcome: 'Done',
      note: 'front',
      artifactId: null,
    })
    await hMerge.engine.report(hMerge.sessionOf(taskMerge.id, 'back'), {
      outcome: 'Done',
      note: 'back',
      artifactId: null,
    })
    await hMerge.settle()
    expect(hMerge.engine.get(taskMerge.id).rounds.find((r) => r.stepId === 'join')).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'merge_failed' },
    })

    failMerge = false
    const mergesBefore = hMerge.merges.length
    await hMerge.engine.pinStep(taskMerge.id, 'join', {
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })
    await hMerge.settle()
    const afterMerge = hMerge.engine.get(taskMerge.id)
    const joinRounds = afterMerge.rounds.filter((r) => r.stepId === 'join')
    expect(joinRounds.map((r) => r.state)).toEqual(['stopped', 'working'])
    expect(joinRounds[1]?.by).toEqual({ agentId: 'codex', model: 'gpt', effort: null })
    expect(hMerge.merges.length).toBeGreaterThan(mergesBefore)
    hMerge.engine.close()
  })

  it('#4408：手动停止步骤会话（cancelled）直接收敛为 stuck 且不发 reminder，随后 pinStep 切换模型不报 conflict', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel', { model: 'opus' })
    const sid = h.sessionOf(task.id, 'split')

    // 1. 普通步骤回合被手动取消（含 asking 尚未清除的竞态）：直接收敛为 stuck(no_report)，绝不发 reminder 重启会话。
    h.engine.waiting(sid, true)
    await h.settle()
    const sentBefore = h.sent.length
    h.engine.turnEnded(sid, { byUser: false, cancelled: true })
    await h.settle()

    expect(h.sent).toHaveLength(sentBefore)
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      asking: false,
      stuck: { reason: 'no_report' },
    })
    expect(h.engine.working(sid)).toBe(false)

    // 立即调用 pinStep 切换模型：顺畅接管，不报 conflict。
    const pinned = await h.engine.pinStep(task.id, 'split', {
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })
    await h.settle()
    expect(pinned.rounds.filter((r) => r.stepId === 'split')).toHaveLength(2)
    const secondSid = h.sessionOf(task.id, 'split')
    expect(secondSid).not.toBe(sid)

    // 2. 用户在步骤会话里追发消息后手动停止（byUser=true, cancelled=true）：同样收敛为 stuck 而不是滞留在空闲 working。
    h.engine.turnEnded(secondSid, { byUser: true, cancelled: true })
    await h.settle()
    expect(h.engine.get(task.id).rounds[1]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })

    // 3. picking 阶段被手动停止：直接收敛为 stuck(no_pick) 且不发 reminder。
    await h.engine.retry(task.id, 'split', null)
    const report = await h.engine.report(secondSid, {
      outcome: 'Done',
      note: 'done',
      artifactId: null,
    })
    expect(report.next).toEqual({ kind: 'pick', steps: ['front', 'back'] })
    const sentBeforePickCancel = h.sent.length
    h.engine.turnEnded(secondSid, { byUser: false, cancelled: true })
    await h.settle()
    expect(h.sent).toHaveLength(sentBeforePickCancel)
    expect(h.engine.get(task.id).rounds[1]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_pick' },
    })
    h.engine.close()
  })

  it('#4408：并行分支一方处于 stuck 时保留 LIVE 语义不提前触发 join，换模型完成后正常汇合', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL }, useRealDefault: true })
    const task = await h.start('parallel', { model: 'opus' })
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await h.settle()

    const frontSid = h.sessionOf(task.id, 'front')
    const backSid = h.sessionOf(task.id, 'back')

    // front 被手动取消进入 stuck；back 正常完成。
    h.engine.turnEnded(frontSid, { byUser: false, cancelled: true })
    await h.settle()
    await h.engine.report(backSid, { outcome: 'Done', note: 'back done', artifactId: null })
    await h.settle()

    // 因为 stuck 仍在 LIVE 集合中，join 必须等待 front，绝不能提前启动。
    expect(h.engine.get(task.id).rounds.some((r) => r.stepId === 'join')).toBe(false)

    // 通过 pinStep 为 stuck 的 front 切换模型并完成汇报后，join 正常启动。
    await h.engine.pinStep(task.id, 'front', { agentId: 'codex', model: 'gpt', effort: null })
    await h.settle()
    const newFrontSid = h.sessionOf(task.id, 'front')
    expect(newFrontSid).not.toBe(frontSid)
    await h.engine.report(newFrontSid, { outcome: 'Done', note: 'front done', artifactId: null })
    await h.settle()
    expect(h.engine.get(task.id).rounds.find((r) => r.stepId === 'join')?.state).toBe('working')
    h.engine.close()
  })

  it('#4546：多仓库任务容器并行步骤逐仓校验 HEAD、以共享分支名与仓库列表派生分支并逐仓合流', async () => {
    const repoA = '/proj/repo-a'
    const repoB = '/proj/repo-b'
    const containerOf = (branch: string) => `/wt/${branch.replaceAll('/', '-')}`
    const multiRecord = (branch: string, base: string, withCwd = true) => {
      const container = containerOf(branch)
      return {
        path: container,
        ...(withCwd ? { cwd: `${container}/repo-a` } : {}),
        branch,
        base,
        baseOid: 'aaa111',
        repositories: [
          { repo: repoA, path: `${container}/repo-a`, base, baseOid: 'aaa111' },
          { repo: repoB, path: `${container}/repo-b`, base, baseOid: 'bbb222' },
        ],
      }
    }

    const createCalls: { base: string; branch?: string; repositories?: string[]; text: string }[] =
      []
    const headCalls: string[] = []
    const mergeCalls: { cwd: string; branch: string }[] = []
    const containsCalls: { cwd: string; branch: string }[] = []

    const h = await harness({
      workflows: { parallel: PARALLEL },
      useRealDefault: true,
      createWorktree: async (_projectPath, req) => {
        createCalls.push({ ...req })
        const branch = req.branch ?? 'kettu/multi-research'
        return multiRecord(branch, req.base, createCalls.length === 1)
      },
      git: {
        // 模拟真实多仓库容器：外层容器目录本身并非 Git 仓库（head 返回 null），仅各子仓库有各自 HEAD。
        head: async (cwd) => {
          headCalls.push(cwd)
          if (cwd.endsWith('/repo-a')) return 'aaa111'
          if (cwd.endsWith('/repo-b')) return 'bbb222'
          return null
        },
        abortMerge: async () => {},
        contains: async (cwd, branch) => {
          containsCalls.push({ cwd, branch })
          return false
        },
        merge: async (cwd, branch) => {
          mergeCalls.push({ cwd, branch })
          if (!cwd.endsWith('/repo-a') && !cwd.endsWith('/repo-b')) {
            return { merged: false, conflicts: [], error: 'not a git repository' }
          }
          return { merged: true, conflicts: [], error: null }
        },
      },
    })

    const task = await h.start('parallel', { model: 'opus' })
    const splitSid = h.sessionOf(task.id, 'split')
    const mainContainer = containerOf('kettu/multi-research')

    // 分叉前若任一子仓库存在未提交改动，report_step 应能按子仓路径前缀拦截。
    h.uncommitted.set(`${mainContainer}/repo-b`, ['src/draft.ts'])
    const blocked = await h.engine.report(splitSid, {
      outcome: 'Done',
      note: 'split ready',
      artifactId: null,
    })
    expect(blocked.accepted).toBe(false)
    expect(blocked.checks.find((c) => c.check === 'committed')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('repo-b/src/draft.ts'),
    })

    // 提交改动后顺利分叉，两个并行分支均应启动成功且不报 noCommit。
    h.uncommitted.delete(`${mainContainer}/repo-b`)
    const splitReport = await h.engine.report(splitSid, {
      outcome: 'Done',
      note: 'split done',
      artifactId: null,
    })
    expect(splitReport.accepted).toBe(true)
    await h.settle()

    const afterSplit = h.engine.get(task.id)
    expect(afterSplit.rounds.find((r) => r.stepId === 'front')?.state).toBe('working')
    expect(afterSplit.rounds.find((r) => r.stepId === 'back')?.state).toBe('working')
    // 确认从未把外层容器目录传给 git.head()。
    expect(headCalls.includes(mainContainer)).toBe(false)
    // 并行分支创建必须以父 lane 共享分支名作为 base，并透传 repositories 源仓库列表。
    expect(createCalls.slice(1)).toEqual([
      expect.objectContaining({
        base: 'kettu/multi-research',
        branch: 'kettu/multi-research-front',
        repositories: [repoA, repoB],
      }),
      expect.objectContaining({
        base: 'kettu/multi-research',
        branch: 'kettu/multi-research-back',
        repositories: [repoA, repoB],
      }),
    ])

    // 两个并行分支完成后在 join 汇聚，验证逐子仓库合流进主任务容器的 repo-a 和 repo-b。
    await h.engine.report(h.sessionOf(task.id, 'front'), {
      outcome: 'Done',
      note: 'front done',
      artifactId: null,
    })
    await h.engine.report(h.sessionOf(task.id, 'back'), {
      outcome: 'Done',
      note: 'back done',
      artifactId: null,
    })
    await h.settle()

    expect(h.engine.get(task.id).rounds.find((r) => r.stepId === 'join')?.state).toBe('working')
    expect(mergeCalls).toEqual([
      { cwd: `${mainContainer}/repo-a`, branch: 'kettu/multi-research-front' },
      { cwd: `${mainContainer}/repo-b`, branch: 'kettu/multi-research-front' },
      { cwd: `${mainContainer}/repo-a`, branch: 'kettu/multi-research-back' },
      { cwd: `${mainContainer}/repo-b`, branch: 'kettu/multi-research-back' },
    ])
    expect(containsCalls.every((call) => call.cwd !== mainContainer)).toBe(true)
    h.engine.close()
  })

  it('#4546：多仓库合流首仓冲突时不丢弃剩余子仓合并，冲突解决提交后继续合流并放行上报', async () => {
    const repoA = '/proj/repo-a'
    const repoB = '/proj/repo-b'
    const containerOf = (branch: string) => `/wt/${branch.replaceAll('/', '-')}`
    const multiRecord = (branch: string, base: string) => {
      const container = containerOf(branch)
      return {
        path: container,
        branch,
        base,
        baseOid: 'aaa111',
        repositories: [
          { repo: repoA, path: `${container}/repo-a`, base, baseOid: 'aaa111' },
          { repo: repoB, path: `${container}/repo-b`, base, baseOid: 'bbb222' },
        ],
      }
    }

    const mergedPairs = new Set<string>()
    let repoAConflicting = true
    const mergeCalls: { cwd: string; branch: string }[] = []

    const h = await harness({
      workflows: { parallel: PARALLEL },
      useRealDefault: true,
      createWorktree: async (_projectPath, req) =>
        multiRecord(req.branch ?? 'kettu/multi-conflict', req.base),
      git: {
        head: async (cwd) => (cwd.endsWith('/repo-a') || cwd.endsWith('/repo-b') ? 'abc123' : null),
        abortMerge: async () => {},
        contains: async (cwd, branch) => mergedPairs.has(`${cwd}::${branch}`),
        merging: async (cwd) => repoAConflicting && cwd.endsWith('/repo-a'),
        conflicts: async (cwd) =>
          repoAConflicting && cwd.endsWith('/repo-a') ? ['shared.ts'] : [],
        merge: async (cwd, branch) => {
          mergeCalls.push({ cwd, branch })
          if (repoAConflicting && cwd.endsWith('/repo-a') && branch.endsWith('-front')) {
            return { merged: false, conflicts: ['shared.ts'], error: null }
          }
          mergedPairs.add(`${cwd}::${branch}`)
          return { merged: true, conflicts: [], error: null }
        },
      },
    })

    const task = await h.start('parallel', { model: 'opus' })
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await h.settle()
    await h.engine.report(h.sessionOf(task.id, 'front'), {
      outcome: 'Done',
      note: 'front',
      artifactId: null,
    })
    await h.engine.report(h.sessionOf(task.id, 'back'), {
      outcome: 'Done',
      note: 'back',
      artifactId: null,
    })
    await h.settle()

    const joinSid = h.sessionOf(task.id, 'join')
    const mainContainer = containerOf('kettu/multi-conflict')

    // 冲突尚未解决前，join 上报应被子仓 merging/conflicts 检测拦截并标明 repo-a/shared.ts。
    const whileConflicting = await h.engine.report(joinSid, {
      outcome: 'Pass',
      note: null,
      artifactId: null,
    })
    expect(whileConflicting.accepted).toBe(false)
    expect(whileConflicting.checks.find((c) => c.check === 'merged')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('repo-a/shared.ts'),
    })

    // 解决并提交 repo-a 冲突（repo-a 现已包含 front 分支），再次 report_step 时应自动继续合流 repo-b 与 back 分支并放行。
    repoAConflicting = false
    mergedPairs.add(`${mainContainer}/repo-a::kettu/multi-conflict-front`)
    const afterResolved = await h.engine.report(joinSid, {
      outcome: 'Pass',
      note: null,
      artifactId: null,
    })
    expect(afterResolved.accepted).toBe(true)
    expect(mergeCalls).toEqual([
      { cwd: `${mainContainer}/repo-a`, branch: 'kettu/multi-conflict-front' },
      { cwd: `${mainContainer}/repo-b`, branch: 'kettu/multi-conflict-front' },
      { cwd: `${mainContainer}/repo-a`, branch: 'kettu/multi-conflict-back' },
      { cwd: `${mainContainer}/repo-b`, branch: 'kettu/multi-conflict-back' },
    ])
    expect(h.engine.get(task.id).status).toBe('done')
    h.engine.close()
  })

  it('#4546：多仓库中存在真实 unborn 子仓时仍准确报 noCommit，且旧 start_failed 任务重试后正常续跑', async () => {
    const repoA = '/proj/repo-a'
    const repoB = '/proj/repo-b'
    const containerOf = (branch: string) => `/wt/${branch.replaceAll('/', '-')}`
    const multiRecord = (branch: string, base: string) => {
      const container = containerOf(branch)
      return {
        path: container,
        cwd: `${container}/repo-a`,
        branch,
        base,
        baseOid: 'aaa111',
        repositories: [
          { repo: repoA, path: `${container}/repo-a`, base, baseOid: 'aaa111' },
          { repo: repoB, path: `${container}/repo-b`, base, baseOid: 'bbb222' },
        ],
      }
    }

    let repoBHasCommit = false
    const createCalls: { base: string; branch?: string; repositories?: string[] }[] = []

    const h = await harness({
      workflows: { parallel: PARALLEL },
      useRealDefault: true,
      createWorktree: async (_projectPath, req) => {
        createCalls.push({
          base: req.base,
          branch: req.branch,
          ...(req.repositories ? { repositories: req.repositories } : {}),
        })
        return multiRecord(req.branch ?? 'kettu/unborn-check', req.base)
      },
      git: {
        head: async (cwd) => {
          if (cwd.endsWith('/repo-a')) return 'aaa111'
          if (cwd.endsWith('/repo-b')) return repoBHasCommit ? 'bbb222' : null
          return null
        },
      },
    })

    const task = await h.start('parallel', { model: 'opus' })
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split done',
      artifactId: null,
    })
    await h.settle()

    // repo-b 为真实 unborn 仓库：两个并行步骤均进入 start_failed，不创建并行 worktree。
    const stuckTask = h.engine.get(task.id)
    expect(stuckTask.rounds.find((r) => r.stepId === 'front')).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'start_failed' },
    })
    expect(stuckTask.rounds.find((r) => r.stepId === 'back')).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'start_failed' },
    })
    expect(createCalls).toHaveLength(1)

    // 模拟已落盘的 start_failed 状态在 repo-b 具备提交后重试：保留已完成 split，成功启动两个并行分支。
    repoBHasCommit = true
    await h.engine.retry(task.id, 'front', null)
    await h.engine.retry(task.id, 'back', null)
    await h.settle()

    const retried = h.engine.get(task.id)
    expect(retried.rounds.filter((r) => r.stepId === 'split')).toHaveLength(1)
    expect(retried.rounds.findLast((r) => r.stepId === 'front')?.state).toBe('working')
    expect(retried.rounds.findLast((r) => r.stepId === 'back')?.state).toBe('working')
    expect(createCalls.slice(1)).toEqual([
      {
        base: 'kettu/unborn-check',
        branch: 'kettu/unborn-check-front',
        repositories: [repoA, repoB],
      },
      {
        base: 'kettu/unborn-check',
        branch: 'kettu/unborn-check-back',
        repositories: [repoA, repoB],
      },
    ])
    h.engine.close()
  })

  it('#4546：多仓库并行分支直接 end: done 时逐仓合入主任务容器并支持冲突重试续合', async () => {
    const repoA = '/proj/repo-a'
    const repoB = '/proj/repo-b'
    const containerOf = (branch: string) => `/wt/${branch.replaceAll('/', '-')}`
    const multiRecord = (branch: string, base: string) => {
      const container = containerOf(branch)
      return {
        path: container,
        branch,
        base,
        baseOid: 'aaa111',
        repositories: [
          { repo: repoA, path: `${container}/repo-a`, base, baseOid: 'aaa111' },
          { repo: repoB, path: `${container}/repo-b`, base, baseOid: 'bbb222' },
        ],
      }
    }

    const mergedPairs = new Set<string>()
    let conflictOnA = true
    const mergeCalls: { cwd: string; branch: string }[] = []

    const h = await harness({
      workflows: { wide: WIDE },
      useRealDefault: true,
      createWorktree: async (_projectPath, req) =>
        multiRecord(req.branch ?? 'kettu/wide-multi', req.base),
      git: {
        head: async (cwd) => (cwd.endsWith('/repo-a') || cwd.endsWith('/repo-b') ? 'abc123' : null),
        abortMerge: async () => {},
        contains: async (cwd, branch) => mergedPairs.has(`${cwd}::${branch}`),
        merge: async (cwd, branch) => {
          mergeCalls.push({ cwd, branch })
          if (conflictOnA && cwd.endsWith('/repo-a')) {
            return { merged: false, conflicts: ['index.ts'], error: null }
          }
          mergedPairs.add(`${cwd}::${branch}`)
          return { merged: true, conflicts: [], error: null }
        },
      },
    })

    const task = await h.start('wide', { model: 'opus' })
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await h.settle()

    const mainContainer = containerOf('kettu/wide-multi')
    const reportEnd = await h.engine.report(h.sessionOf(task.id, 'a'), {
      outcome: 'Done',
      note: 'a done',
      artifactId: null,
    })
    // The agent hears which file conflicts and where; its step stays open meanwhile.
    expect(reportEnd).toMatchObject({ accepted: false, next: { kind: 'retry' } })
    const refusal = reportEnd.checks.find((c) => c.check === 'merged')?.detail
    expect(refusal).toContain('repo-a/index.ts')
    expect(refusal).toContain(mainContainer)
    expect(h.engine.get(task.id).status).toBe('running')

    // 解决 repo-a 冲突并提交后点 Retry，跳过已合入的 repo-a 并继续合并 repo-b 直至任务完成。
    conflictOnA = false
    mergedPairs.add(`${mainContainer}/repo-a::kettu/wide-multi-a`)
    await h.engine.retry(task.id, 'a', null)
    expect(h.engine.get(task.id).status).toBe('done')
    expect(mergeCalls).toEqual([
      { cwd: `${mainContainer}/repo-a`, branch: 'kettu/wide-multi-a' },
      { cwd: `${mainContainer}/repo-b`, branch: 'kettu/wide-multi-a' },
    ])
    h.engine.close()
  })

  it('#4546：真实双独立 Git 仓库多仓库容器端到端分叉、各自新提交与汇聚合并', async () => {
    const fixture = mkdtempSync(path.join(os.tmpdir(), 'kettu-multi-wf-git-'))
    dirs.push(fixture)
    const emptyConfig = path.join(fixture, 'empty.gitconfig')
    writeFileSync(emptyConfig, '')
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: emptyConfig,
    }
    const runGit = (cwd: string, ...args: string[]): string =>
      execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim()
    const commitFile = (cwd: string, file: string, content: string, message: string): void => {
      writeFileSync(path.join(cwd, file), content)
      runGit(cwd, 'add', file)
      runGit(cwd, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message)
    }

    // 构建两个历史完全独立的真实 Git 仓库，并把项目根设为 repo-a、额外仓库含 repo-b。
    const repoA = path.join(fixture, 'repo-a')
    const repoB = path.join(fixture, 'repo-b')
    mkdirSync(repoA)
    mkdirSync(repoB)
    runGit(repoA, 'init', '-q', '-b', 'main')
    commitFile(repoA, 'a.txt', 'init-a\n', 'init repo-a')
    runGit(repoB, 'init', '-q', '-b', 'main')
    commitFile(repoB, 'b.txt', 'init-b\n', 'init repo-b')

    const exec = createExec(() => gitEnv).exec
    const realTaskGit = createTaskGit(exec)
    const realWorktrees = createWorktreeGit({
      exec,
      platform: process.platform as Platform,
      homeDir: path.join(fixture, 'home'),
      random: () => 'fedcba9876',
    })
    const wtRoot = path.join(fixture, 'worktrees')

    const h = await harness({
      projectPath: repoA,
      workflows: { parallel: PARALLEL },
      useRealDefault: true,
      git: realTaskGit,
      createWorktree: async (projectPath, req) =>
        realWorktrees.create({
          projectPath,
          projectRoot: repoA,
          projectRepositories: [repoA, repoB],
          ...(req.repositories ? { repositories: req.repositories } : {}),
          root: wtRoot,
          base: req.base,
          ...(req.branch ? { branch: req.branch } : {}),
          template: 'kettu/{slug}',
          text: req.text,
        }),
    })

    const task = await h.start('parallel', { model: 'opus' })
    const waitForState = async (stepId: string, expected: string): Promise<void> => {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        const round = h.engine.get(task.id).rounds.findLast((r) => r.stepId === stepId)
        if (round?.state === expected) return
        if (round?.state === 'stuck') {
          throw new Error(
            `step ${stepId} stuck: ${round.stuck?.reason} (${round.stuck?.detail ?? ''})`,
          )
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error(
        `timed out waiting for ${stepId} -> ${expected}; rounds=${JSON.stringify(h.engine.get(task.id).rounds)}`,
      )
    }

    await waitForState('split', 'working')
    const splitStep = h.created.find((item) => item.task.stepId === 'split')!
    const mainWt = splitStep.worktree!
    expect(mainWt.repositories).toHaveLength(2)
    expect(mainWt.cwd).not.toBe(mainWt.path)
    // 外层容器本身确非 Git 仓库（直接 rev-parse HEAD 返回 null）。
    expect(await realTaskGit.head(mainWt.path)).toBeNull()

    const mainRepoA = mainWt.repositories![0]!.path
    const mainRepoB = mainWt.repositories![1]!.path
    // 父分支在两个子仓库各自新增一次提交，确保并行分支均从父分支最新提交起步而非回退到旧默认分支。
    commitFile(mainRepoA, 'parent-a.txt', 'from-split-a\n', 'split commit in repo-a')
    commitFile(mainRepoB, 'parent-b.txt', 'from-split-b\n', 'split commit in repo-b')

    const splitRes = await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split finished',
      artifactId: null,
    })
    expect(splitRes.accepted).toBe(true)
    await waitForState('front', 'working')
    await waitForState('back', 'working')

    const frontWt = h.created.find((item) => item.task.stepId === 'front')!.worktree!
    const backWt = h.created.find((item) => item.task.stepId === 'back')!.worktree!
    expect(frontWt.repositories).toHaveLength(2)
    expect(backWt.repositories).toHaveLength(2)
    // 两个并行分支都继承了父分支在两个子仓库的新提交。
    expect(readFileSync(path.join(frontWt.repositories![0]!.path, 'parent-a.txt'), 'utf8')).toBe(
      'from-split-a\n',
    )
    expect(readFileSync(path.join(frontWt.repositories![1]!.path, 'parent-b.txt'), 'utf8')).toBe(
      'from-split-b\n',
    )
    expect(readFileSync(path.join(backWt.repositories![0]!.path, 'parent-a.txt'), 'utf8')).toBe(
      'from-split-a\n',
    )
    expect(readFileSync(path.join(backWt.repositories![1]!.path, 'parent-b.txt'), 'utf8')).toBe(
      'from-split-b\n',
    )

    // front 在 repo-a 提交、back 在 repo-b 提交，然后汇聚进 join。
    commitFile(frontWt.repositories![0]!.path, 'front-a.txt', 'front-work\n', 'front commit')
    commitFile(backWt.repositories![1]!.path, 'back-b.txt', 'back-work\n', 'back commit')

    await h.engine.report(h.sessionOf(task.id, 'front'), {
      outcome: 'Done',
      note: 'front done',
      artifactId: null,
    })
    await h.engine.report(h.sessionOf(task.id, 'back'), {
      outcome: 'Done',
      note: 'back done',
      artifactId: null,
    })
    await waitForState('join', 'working')

    expect(h.engine.get(task.id).rounds.find((r) => r.stepId === 'join')?.state).toBe('working')
    expect(readFileSync(path.join(mainRepoA, 'front-a.txt'), 'utf8')).toBe('front-work\n')
    expect(readFileSync(path.join(mainRepoB, 'back-b.txt'), 'utf8')).toBe('back-work\n')

    const joinRes = await h.engine.report(h.sessionOf(task.id, 'join'), {
      outcome: 'Pass',
      note: null,
      artifactId: null,
    })
    expect(joinRes.accepted).toBe(true)
    expect(h.engine.get(task.id).status).toBe('done')
    h.engine.close()
  })
})

describe('workflow ignorePlanLimits (#4669)', () => {
  it('默认保留套餐限额保护等待，在启动等待态点击忽略限额继续后放行本任务、跳过后续预检且重启不丢', async () => {
    const resetsAt = Date.now() + 3_600_000
    const limitedCodex = agent('codex', ['gpt-5.4'], {
      limits: () => [
        {
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 100,
          resetsAt,
          state: 'reached',
          observedAt: Date.now(),
        },
      ],
    })
    const h = await harness({
      workflows: { parallel: PARALLEL },
      agents: [limitedCodex],
      useRealDefault: true,
    })
    const [wf] = await h.library.list()

    // 任务 A 与任务 B 默认均受套餐窗口用尽保护等待，不自动启动会话。
    const taskA = await h.engine.start({
      projectPath: '/repo',
      workflowId: wf!.id,
      text: 'Run with extra credits',
      agentId: 'codex',
      options: { model: 'gpt-5.4' },
    })
    const taskB = await h.engine.start({
      projectPath: '/repo',
      workflowId: wf!.id,
      text: 'Keep protected',
      agentId: 'codex',
      options: { model: 'gpt-5.4' },
    })
    await h.settle()
    expect(taskA.ignorePlanLimits).toBeUndefined()
    expect(taskA.waiting).toEqual([
      expect.objectContaining({
        stepId: 'split',
        blocked: { kind: 'limit', agentId: 'codex', resetsAt },
      }),
    ])
    expect(taskA.needs).toEqual([
      { kind: 'blocked', stepId: 'split', reason: { kind: 'limit', agentId: 'codex', resetsAt } },
    ])
    expect(h.created).toHaveLength(0)

    // 普通 retry 保留保护等待，不绕过本地套餐预检。
    const retried = await h.engine.retry(taskA.id, 'split', null)
    await h.settle()
    expect(retried.waiting[0]?.blocked).toEqual({ kind: 'limit', agentId: 'codex', resetsAt })
    expect(h.created).toHaveLength(0)

    // 仅对任务 A 点击「忽略限额继续」：任务 A 立即放行启动并透传备注，任务 B 保持等待。
    const resumed = await h.engine.ignorePlanLimits(taskA.id, 'split', 'Use add-on credits')
    await h.settle()
    expect(resumed.ignorePlanLimits).toBe(true)
    expect(resumed.waiting).toEqual([])
    expect(resumed.needs).toEqual([])
    expect(h.engine.get(taskA.id).rounds[0]).toMatchObject({
      stepId: 'split',
      state: 'working',
      by: { agentId: 'codex', model: 'gpt-5.4' },
    })
    expect(h.created).toHaveLength(1)
    expect(h.created[0]!.prompt).toContain('Use add-on credits')
    expect(h.engine.get(taskB.id).waiting[0]?.blocked).toEqual({
      kind: 'limit',
      agentId: 'codex',
      resetsAt,
    })

    // 模拟宿主重启并经 taskRecordOf 反序列化：任务 A 的 ignorePlanLimits 必须持久化不丢。
    const persisted = [...h.store.values()].map((record) => {
      const checked = taskRecordOf(JSON.parse(JSON.stringify(record)))
      expect(checked).not.toBeNull()
      return checked!
    })
    const liveIds = h.engine
      .get(taskA.id)
      .rounds.map((r) => r.sessionId)
      .filter((id): id is string => id !== null)
    const restarted = await harness({
      workflows: { parallel: PARALLEL },
      agents: [limitedCodex],
      useRealDefault: true,
      stored: persisted,
      live: liveIds,
    })
    await restarted.settle()
    expect(restarted.engine.get(taskA.id).ignorePlanLimits).toBe(true)
    expect(restarted.engine.get(taskB.id).ignorePlanLimits).toBeUndefined()

    // 重启后完成第一步，流转到下游并行步骤 front/back 时仍跳过本地套餐预检直接启动。
    const splitSession = restarted.sessionOf(taskA.id, 'split')
    const report = await restarted.engine.report(splitSession, {
      outcome: 'Done',
      note: 'Split finished',
      artifactId: null,
    })
    expect(report.accepted).toBe(true)
    await restarted.settle()

    const afterSplit = restarted.engine.get(taskA.id)
    expect(afterSplit.waiting).toEqual([])
    expect(afterSplit.needs).toEqual([])
    expect(afterSplit.rounds.filter((r) => r.stepId === 'front')[0]?.state).toBe('working')
    expect(afterSplit.rounds.filter((r) => r.stepId === 'back')[0]?.state).toBe('working')
    // 任务 B 重启后仍维持默认限额保护。
    expect(restarted.engine.get(taskB.id).waiting[0]?.blocked).toEqual({
      kind: 'limit',
      agentId: 'codex',
      resetsAt,
    })

    h.engine.close()
    restarted.engine.close()
  })

  it('在步骤继续等待态（含并行等待、Auto 选人与运行中限额暂停）均可通过忽略限额继续放行并守住非限额边界', async () => {
    const resetsAt = Date.now() + 3_600_000
    let exhausted = false
    const dynamicCodex = agent('codex', ['gpt-5.4'], {
      limits: () =>
        exhausted
          ? [
              {
                window: 'five_hour',
                label: '5-hour',
                usedPercent: 100,
                resetsAt,
                state: 'reached',
                observedAt: Date.now(),
              },
            ]
          : [],
    })
    const h = await harness({
      workflows: { parallel: PARALLEL, tools: TOOLS },
      known: { mcp: ['docs'], skills: ['review-kit'] },
      agents: [dynamicCodex],
      useRealDefault: true,
    })
    const list = await h.library.list()
    const parallelWf = list.find((w) => w.name === 'Parallel')!
    const toolsWf = list.find((w) => w.name === 'Tools')!

    // 场景 1：第一步正常完成，流转到下游并行步骤时限额耗尽 -> front/back 双双卡在等待态；
    // 点击一次 ignorePlanLimits 后两步同时放行，备注仅传给触发步骤。
    const flowTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: parallelWf.id,
      text: 'Mid-workflow exhaustion',
      agentId: 'codex',
      options: { model: 'gpt-5.4' },
    })
    await h.settle()
    exhausted = true
    const splitReport = await h.engine.report(h.sessionOf(flowTask.id, 'split'), {
      outcome: 'Done',
      note: 'Ready for front and back',
      artifactId: null,
    })
    expect(splitReport.accepted).toBe(true)
    await h.settle()

    const blockedView = h.engine.get(flowTask.id)
    expect(blockedView.waiting.map((w) => w.stepId).sort()).toEqual(['back', 'front'])
    expect(blockedView.waiting.every((w) => w.blocked?.kind === 'limit')).toBe(true)

    const unblocked = await h.engine.ignorePlanLimits(flowTask.id, 'front', 'Continue front first')
    await h.settle()
    expect(unblocked.ignorePlanLimits).toBe(true)
    expect(unblocked.waiting).toEqual([])
    const frontCreated = h.created.find(
      (c) => c.task.taskId === flowTask.id && c.task.stepId === 'front',
    )!
    const backCreated = h.created.find(
      (c) => c.task.taskId === flowTask.id && c.task.stepId === 'back',
    )!
    expect(frontCreated.prompt).toContain('Continue front first')
    expect(backCreated.prompt).not.toContain('Continue front first')

    // 场景 2：运行中步骤因限额暂停（round.limited）时调用 ignorePlanLimits 唤醒会话并支持 Auto 选人放行。
    const autoH = await harness({
      workflows: { parallel: PARALLEL },
      agents: [dynamicCodex],
    })
    exhausted = false
    const [autoWf] = await autoH.library.list()
    const heldTask = await autoH.engine.start({
      projectPath: '/repo',
      workflowId: autoWf!.id,
      text: 'Held mid-turn',
      agentId: 'codex',
      options: { model: 'gpt-5.4' },
    })
    await autoH.settle()
    const heldSession = autoH.sessionOf(heldTask.id, 'split')
    exhausted = true
    autoH.engine.turnEnded(heldSession, { byUser: false, limit: { continuesAt: resetsAt } })
    await autoH.settle()
    expect(autoH.engine.get(heldTask.id).needs).toEqual([
      { kind: 'blocked', stepId: 'split', reason: { kind: 'limit', agentId: 'codex', resetsAt } },
    ])

    const resumedHeld = await autoH.engine.ignorePlanLimits(
      heldTask.id,
      'split',
      'Credits available now',
    )
    await autoH.settle()
    expect(resumedHeld.ignorePlanLimits).toBe(true)
    expect(resumedHeld.needs).toEqual([])
    expect(autoH.sent.at(-1)).toMatchObject({ sessionId: heldSession })
    expect(autoH.sent.at(-1)!.text).toContain('Credits available now')

    // 唤醒后该步骤交件并调用 pick_step_agents 选同一个已达限额的 codex 时，checkPick 自动跳过本地限额预检放行。
    const heldReport = await autoH.engine.report(heldSession, {
      outcome: 'Done',
      note: 'Finished split',
      artifactId: null,
    })
    expect(heldReport.accepted).toBe(true)
    const picked = await autoH.engine.pick(heldSession, [
      { step: 'front', agent: 'codex', model: 'gpt-5.4', effort: null, reason: 'extra credits' },
      { step: 'back', agent: 'codex', model: 'gpt-5.4', effort: null, reason: 'extra credits' },
    ])
    expect(picked.accepted).toBe(true)
    await autoH.settle()
    expect(autoH.engine.get(heldTask.id).waiting).toEqual([])
    expect(autoH.engine.get(heldTask.id).rounds.filter((r) => r.stepId === 'front')[0]?.state).toBe(
      'working',
    )

    // 场景 3：start() 显式传入 ignorePlanLimits: true 时跳过启动预检直接开跑。
    const directTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: parallelWf.id,
      text: 'Direct start ignoring limits',
      agentId: 'codex',
      options: { model: 'gpt-5.4' },
      ignorePlanLimits: true,
    })
    await h.settle()
    expect(directTask.ignorePlanLimits).toBe(true)
    expect(directTask.waiting).toEqual([])
    expect(h.engine.get(directTask.id).rounds[0]?.state).toBe('working')

    // 场景 4：非限额阻塞（缺工具）不会被 ignorePlanLimits 误放行；未知步骤与已结束任务返回规范错误。
    const toolsTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: toolsWf.id,
      text: 'Missing tools',
      agentId: 'codex',
      options: { model: 'gpt-5.4' },
    })
    await h.settle()
    expect(toolsTask.waiting[0]?.blocked).toEqual({
      kind: 'tools',
      missing: ['docs', 'review-kit'],
    })
    const stillToolsBlocked = await h.engine.ignorePlanLimits(toolsTask.id, 'research', null)
    expect(stillToolsBlocked.waiting[0]?.blocked).toEqual({
      kind: 'tools',
      missing: ['docs', 'review-kit'],
    })
    await expect(
      h.engine.ignorePlanLimits(toolsTask.id, 'no-such-step', null),
    ).rejects.toMatchObject({ code: 'not_found' })
    await h.engine.cancel(toolsTask.id)
    await expect(h.engine.ignorePlanLimits(toolsTask.id, 'research', null)).rejects.toMatchObject({
      code: 'conflict',
    })

    h.engine.close()
    autoH.engine.close()
  })

  it('#4724：interactive: true 步骤允许自由多轮对话不催促不标 stuck，用户确认后调 report_step 推进 DAG，且默认步骤保持原逻辑', async () => {
    const INTERACTIVE_FLOW = `format: 1
name: Interactive Polish
steps:
  - id: refine
    name: Refine Draft
    interactive: true
    prompt: Collaborate with the user to polish the draft across multiple turns.
    outcomes:
      - name: Ready
        to: publish
  - id: publish
    name: Publish
    prompt: Publish the finalized draft.
    outcomes:
      - name: Done
        end: done
`
    const h = await harness({
      workflows: { interactive: INTERACTIVE_FLOW, standard: PARALLEL },
      useRealDefault: true,
    })

    // 1. 验证默认（未设 interactive）步骤仍保持原有追促 + stuck(no_report) 防漏报逻辑
    const stdTask = await h.start('standard')
    const stdSid = h.sessionOf(stdTask.id, 'split')
    expect(h.created[0]!.prompt).toContain('Do not end your turn before your report is accepted.')
    h.engine.turnEnded(stdSid, { byUser: false })
    await h.settle()
    expect(h.sent.filter((m) => m.sessionId === stdSid)).toHaveLength(1)
    expect(h.sent.at(-1)!.text).toContain('report_step')
    h.engine.turnEnded(stdSid, { byUser: false })
    await h.settle()
    expect(h.engine.get(stdTask.id).rounds[0]!.stuck?.reason).toBe('no_report')

    // 2. 验证 interactive: true 步骤首轮启动 prompt 注入多轮自由对话引导（不要求首轮前强行 report，不滥用阻塞卡片）
    const task = await h.start('interactive')
    const sid = h.sessionOf(task.id, 'refine')
    const refinePrompt = h.created.find((c) => c.task.stepId === 'refine')!.prompt
    expect(refinePrompt).toContain('multi-turn conversation')
    expect(refinePrompt).toContain('blocking question cards')
    expect(refinePrompt).toContain('report_step')
    expect(refinePrompt).not.toContain('Do not end your turn before your report is accepted.')

    // 3. 首轮 Agent 正常回复结束（未调 report_step）：严禁追发催促消息，严禁标 stuck，保持会话存活在等待用户态
    const sentBefore = h.sent.filter((m) => m.sessionId === sid).length
    h.engine.turnEnded(sid, { byUser: false })
    await h.settle()
    expect(h.sent.filter((m) => m.sessionId === sid)).toHaveLength(sentBefore)
    let view = h.engine.get(task.id)
    expect(view.status).toBe('running')
    expect(view.running).toBe(false)
    expect(view.rounds[0]).toMatchObject({
      stepId: 'refine',
      state: 'working',
      stuck: null,
      awaitingUser: true,
    })
    expect(view.steps[0]!.state).toBe('needs_you')
    expect(h.engine.isActiveStepSession(sid)).toBe(true)
    expect(h.engine.working(sid)).toBe(true)

    // 4. 用户连续 3 轮自由发消息交互：每轮开始恢复运行态、正常结束后继续保持存活等待用户，不受轮数限制
    for (let turn = 1; turn <= 3; turn++) {
      h.engine.turnStarted(sid, { byUser: true })
      await h.settle()
      const activeView = h.engine.get(task.id)
      expect(activeView.running).toBe(true)
      expect(activeView.rounds[0]!.awaitingUser).toBeUndefined()
      expect(activeView.steps[0]!.state).toBe('running')

      h.engine.turnEnded(sid, { byUser: true })
      await h.settle()
      const waitingView = h.engine.get(task.id)
      expect(waitingView.running).toBe(false)
      expect(waitingView.rounds[0]).toMatchObject({
        state: 'working',
        stuck: null,
        awaitingUser: true,
      })
      expect(h.sent.filter((m) => m.sessionId === sid)).toHaveLength(sentBefore)
    }

    // 5. 第 4 轮用户确认完成后，Agent 调用 report_step：顺利结束本步并推进到下游节点 publish
    h.engine.turnStarted(sid, { byUser: true })
    await h.settle()
    const report = await h.engine.report(sid, {
      outcome: 'Ready',
      note: 'User confirmed the revised draft after 3 turns.',
      artifactId: null,
    })
    await h.settle()
    expect(report.accepted).toBe(true)
    expect(report.next).toEqual({ kind: 'start', steps: ['publish'] })

    view = h.engine.get(task.id)
    expect(view.rounds[0]).toMatchObject({
      stepId: 'refine',
      state: 'done',
      outcome: 'Ready',
    })
    expect(view.rounds[0]!.awaitingUser).toBeUndefined()
    expect(view.rounds[1]).toMatchObject({
      stepId: 'publish',
      state: 'working',
    })

    h.engine.close()
  })

  it('#4724：interactive: true 步骤在重启恢复后保持等待用户态不误发催促，且支持继续多轮对话并完成流转', async () => {
    const INTERACTIVE_FLOW = `format: 1
name: Interactive Restart
steps:
  - id: discuss
    name: Discuss
    interactive: true
    prompt: Discuss freely with the user before reporting.
    outcomes:
      - name: Agreed
        to: build
  - id: build
    name: Build
    prompt: Implement the agreed design.
    outcomes:
      - name: Done
        end: done
`
    const h1 = await harness({
      workflows: { flow: INTERACTIVE_FLOW },
      useRealDefault: true,
    })
    const task = await h1.start('flow')
    const sid = h1.sessionOf(task.id, 'discuss')
    h1.engine.turnEnded(sid, { byUser: false })
    await h1.settle()

    // 持久化记录经 taskRecordOf 反序列化校验后仍完整保留 interactive 与 awaitingUser
    const persisted = taskRecordOf(h1.store.get(task.id))
    expect(persisted).not.toBeNull()
    expect(persisted!.workflow.steps[0]!.interactive).toBe(true)
    expect(persisted!.rounds[0]!.awaitingUser).toBe(true)
    h1.engine.close()

    // 1. 重启恢复场景 A：重启前已处于 awaitingUser 等待态 -> 绝不发送 resumePrompt 催促，继续保持存活
    const h2 = await harness({
      workflows: { flow: INTERACTIVE_FLOW },
      stored: [persisted!],
      live: [sid],
      useRealDefault: true,
    })
    await h2.settle()
    expect(h2.sent).toEqual([])
    expect(h2.engine.isActiveStepSession(sid)).toBe(true)
    expect(h2.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      awaitingUser: true,
    })

    // 重启后用户继续多轮对话，再调 report_step 推进下游 build
    h2.engine.turnStarted(sid, { byUser: true })
    await h2.settle()
    h2.engine.turnEnded(sid, { byUser: true })
    await h2.settle()
    expect(h2.sent).toEqual([])
    expect(h2.engine.get(task.id).rounds[0]!.awaitingUser).toBe(true)

    const report = await h2.engine.report(sid, {
      outcome: 'Agreed',
      note: 'Finalized after restart.',
      artifactId: null,
    })
    await h2.settle()
    expect(report.accepted).toBe(true)
    expect(h2.engine.get(task.id).rounds[1]).toMatchObject({ stepId: 'build', state: 'working' })
    h2.engine.close()

    // 2. 重启恢复场景 B：重启时正在生成回复（awaitingUser 未置位）-> 发送交互式恢复提示，不催促未经确认就交件
    const midTurn = structuredClone(persisted!)
    delete midTurn.rounds[0]!.awaitingUser
    const h3 = await harness({
      workflows: { flow: INTERACTIVE_FLOW },
      stored: [midTurn],
      live: [sid],
      useRealDefault: true,
    })
    await h3.settle()
    expect(h3.sent).toHaveLength(1)
    expect(h3.sent[0]!.text).toContain('interactive step')
    expect(h3.sent[0]!.text).toContain('Do not call `report_step` until the user confirms')
    h3.engine.close()

    // 3. 重启恢复场景 C：重启后关联会话已丢失 -> 正常收敛为 stuck(session_gone) 不吞错
    const h4 = await harness({
      workflows: { flow: INTERACTIVE_FLOW },
      stored: [persisted!],
      live: [],
      useRealDefault: true,
    })
    await h4.settle()
    expect(h4.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'session_gone' },
    })
    h4.engine.close()
  })

  it('#4724：interactive: true 步骤遇到真实报错、显式取消、删会话或 picking 漏选时不吞错，且兼容本地结构化回报', async () => {
    const INTERACTIVE_AUTO = `format: 1
name: Interactive Edge Cases
steps:
  - id: chat
    name: Chat
    interactive: true
    prompt: Discuss with the user.
    outcomes:
      - name: Next
        to: build
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        end: done
`
    // 1. 真实错误（首轮报错 & 用户追问轮报错）与显式取消：均进入 stuck(no_report) 且保留错误详情
    const h = await harness({ workflows: { flow: INTERACTIVE_AUTO } })
    const task = await h.start('flow')
    const sid = h.sessionOf(task.id, 'chat')

    h.engine.turnEnded(sid, { byUser: false, error: 'Upstream API crashed' })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report', detail: 'Upstream API crashed' },
    })

    // 用户直接发消息继续对话并正常回复后，从 stuck 恢复为 awaitingUser，不再回弹 stuck
    h.engine.turnStarted(sid, { byUser: true })
    await h.settle()
    h.engine.turnEnded(sid, { byUser: true })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      awaitingUser: true,
    })

    // 用户追问轮中若被显式取消，仍按取消逻辑收敛为 stuck(no_report)
    h.engine.turnStarted(sid, { byUser: true })
    await h.settle()
    h.engine.turnEnded(sid, { byUser: true, cancelled: true })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })

    // 点击 Retry 恢复交互步骤时发送交互式续跑提示而非强制交件催促
    await h.engine.retry(task.id, 'chat', 'Try again')
    await h.settle()
    expect(h.sent.at(-1)!.text).toContain('Try again')
    expect(h.sent.at(-1)!.text).toContain('only after the user confirms')
    expect(h.sent.at(-1)!.text).not.toContain('stops the task for the user')

    // 交互步骤弹出非阻塞提问卡并被跳过关闭后，回到 awaitingUser 而不发催促
    const sentBeforeAsk = h.sent.length
    h.engine.waiting(sid, true)
    await h.settle()
    h.engine.turnEnded(sid, { byUser: false })
    await h.settle()
    h.engine.waiting(sid, false)
    await h.settle()
    expect(h.sent).toHaveLength(sentBeforeAsk)
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      asking: false,
      awaitingUser: true,
    })

    // 调用 report_step 进入 picking 阶段后若未调 pick_step_agents 结束回合，仍按原逻辑追促并标 no_pick
    const rep = await h.engine.report(sid, {
      outcome: 'Next',
      note: 'Confirmed by user',
      artifactId: null,
    })
    await h.settle()
    expect(rep.accepted).toBe(true)
    expect(rep.next).toEqual({ kind: 'pick', steps: ['build'] })
    expect(h.engine.get(task.id).rounds[0]!.state).toBe('picking')
    expect(h.engine.get(task.id).rounds[0]!.awaitingUser).toBeUndefined()

    h.engine.turnEnded(sid, { byUser: false })
    await h.settle()
    expect(h.sent.at(-1)!.text).toContain('pick_step_agents')
    h.engine.turnEnded(sid, { byUser: false })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_pick' },
    })
    h.engine.close()

    // 2. 本地非 MCP 结构化回报（structuredReport）+ interactive: true：
    // 普通对话回合不带 kettu-step-report 块时保持 awaitingUser，确认后附上块即自动推进
    const hs = await harness({
      workflows: { flow: INTERACTIVE_AUTO },
      usesStructuredReport: () => true,
      useRealDefault: true,
    })
    const st = await hs.start('flow')
    const ssid = hs.sessionOf(st.id, 'chat')
    expect(hs.created[0]!.fallbackPrompt).toContain('multi-turn conversation')

    hs.engine.turnEnded(ssid, {
      byUser: false,
      structuredReport: true,
      output: 'Here is draft v1. What would you like to revise?',
    })
    await hs.settle()
    expect(hs.sent).toEqual([])
    expect(hs.engine.get(st.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      awaitingUser: true,
    })

    hs.engine.turnStarted(ssid, { byUser: true })
    await hs.settle()
    hs.engine.turnEnded(ssid, {
      byUser: true,
      structuredReport: true,
      output: 'Updated section 2 as requested. Ready to proceed?',
    })
    await hs.settle()
    expect(hs.sent).toEqual([])
    expect(hs.engine.get(st.id).rounds[0]!.awaitingUser).toBe(true)

    hs.engine.turnStarted(ssid, { byUser: true })
    await hs.settle()
    hs.engine.turnEnded(ssid, {
      byUser: true,
      structuredReport: true,
      output:
        'Great, submitting now.\n\n```kettu-step-report\n{"outcome":"Next","note":"Confirmed by user"}\n```',
    })
    await hs.settle()
    expect(hs.engine.get(st.id).rounds[0]).toMatchObject({
      stepId: 'chat',
      state: 'done',
      outcome: 'Next',
    })
    expect(hs.engine.get(st.id).rounds[1]).toMatchObject({
      stepId: 'build',
      state: 'working',
    })
    hs.engine.close()
  })
})

describe('workflow activityViews (#4753)', () => {
  it('activityViews 仅返回未归档的运行中及近 30 分钟内完成任务，并过滤取消/丢弃/超窗任务', async () => {
    const hs = await harness({ workflows: { reviewed: REVIEWED } })

    // 1. 运行中任务（含步骤切换与等待人工审核）始终包含在 activityViews 中
    const runningTask = await hs.start('reviewed')
    expect(hs.engine.activityViews().map((t) => t.id)).toEqual([runningTask.id])

    // 2. 完成的任务在 30 分钟窗口内包含，超过 30 分钟后自动排除
    const doneTask = await hs.start('reviewed')
    const designDone = hs.sessionOf(doneTask.id, 'design')
    hs.documents.add('art_done_1')
    await hs.engine.report(designDone, { outcome: null, note: null, artifactId: 'art_done_1' })
    await hs.engine.pick(designDone, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'ok' },
    ])
    await hs.engine.review(doneTask.id, hs.engine.get(doneTask.id).rounds[0]!.id, true, null)
    await hs.settle()
    const buildDone = hs.sessionOf(doneTask.id, 'build')
    await hs.engine.report(buildDone, { outcome: 'Done', note: 'Built cleanly', artifactId: null })
    const shipRound = hs.engine.get(doneTask.id).rounds.find((r) => r.stepId === 'ship')!
    await hs.engine.answer(doneTask.id, shipRound.id, 'Yes', null)
    const doneView = hs.engine.get(doneTask.id)
    expect(doneView.status).toBe('done')
    const doneAt = doneView.endedAt!

    // 3. 取消与丢弃的任务立即从 activityViews 排除
    const cancelledTask = await hs.start('reviewed')
    await hs.engine.cancel(cancelledTask.id)
    expect(hs.engine.get(cancelledTask.id).status).toBe('cancelled')

    const droppedTask = await hs.start('reviewed')
    const designDrop = hs.sessionOf(droppedTask.id, 'design')
    hs.documents.add('art_drop_1')
    await hs.engine.report(designDrop, { outcome: null, note: null, artifactId: 'art_drop_1' })
    await hs.engine.pick(designDrop, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'ok' },
    ])
    await hs.engine.review(droppedTask.id, hs.engine.get(droppedTask.id).rounds[0]!.id, true, null)
    await hs.settle()
    const buildDrop = hs.sessionOf(droppedTask.id, 'build')
    await hs.engine.report(buildDrop, { outcome: 'Done', note: 'Drop candidate', artifactId: null })
    const shipDrop = hs.engine.get(droppedTask.id).rounds.find((r) => r.stepId === 'ship')!
    await hs.engine.answer(droppedTask.id, shipDrop.id, 'No', null)
    expect(hs.engine.get(droppedTask.id).status).toBe('dropped')

    // 4. Archived tasks are excluded immediately without bumping their original updatedAt (#6076).
    const archivedTask = await hs.start('reviewed')
    const archivedBefore = hs.engine.get(archivedTask.id).updatedAt
    await hs.engine.update(archivedTask.id, { archived: true })
    const archivedAfter = hs.engine.get(archivedTask.id)
    expect(archivedAfter.archivedAt).not.toBeNull()
    expect(archivedAfter.updatedAt).toBe(archivedBefore)

    expect(
      hs.engine
        .activityViews(doneAt + 1_000)
        .map((t) => t.id)
        .sort(),
    ).toEqual([runningTask.id, doneTask.id].sort())

    // 推进 31 分钟后，已完成任务滑出 30 分钟窗口，仅剩运行中任务
    expect(hs.engine.activityViews(doneAt + 31 * 60_000).map((t) => t.id)).toEqual([runningTask.id])

    // 取消并删除运行中任务均触发变更/移除事件并彻底清空
    const changedBefore = hs.events.changed.length
    const removedBefore = hs.events.removed.length
    await hs.engine.cancel(runningTask.id)
    expect(hs.events.changed.length).toBeGreaterThan(changedBefore)
    expect(hs.engine.activityViews(doneAt + 31 * 60_000)).toEqual([])
    await hs.engine.delete(runningTask.id)
    expect(hs.events.removed).toContain(runningTask.id)
    expect(hs.events.removed.length).toBeGreaterThan(removedBefore)

    hs.engine.close()
  })
})

describe('workflow global circuit breaker (#4410)', () => {
  const LOOP_FLOW = `format: 1
name: Loop Flow
send_back_limit: 10
max_rounds: 2
steps:
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        to: review
  - id: review
    name: Review
    hand_in: outcome
    prompt: Review it.
    outcomes:
      - name: Pass
        end: done
      - name: Fix
        to: build
`

  it('trips max_rounds before starting the (N+1)th round, converges to needs_you, and resumes after extension', async () => {
    let clock = 10_000
    const hs = await harness({
      workflows: { loop: LOOP_FLOW },
      now: () => clock,
    })

    const task = await hs.start('loop')
    expect(task.circuitBreaker).toEqual({
      maxRounds: 2,
      maxDurationMinutes: null,
      tripped: null,
      pausedMs: 0,
    })

    // Round 1 (build) -> Round 2 (review)
    const sBuild = hs.sessionOf(task.id, 'build')
    await hs.engine.report(sBuild, { outcome: 'Done', note: 'Built v1', artifactId: null })
    await hs.engine.pick(sBuild, [
      { step: 'review', agent: 'codex', model: 'gpt', effort: null, reason: 'ok' },
    ])
    await hs.settle()
    expect(hs.engine.get(task.id).rounds).toHaveLength(2)

    // Review sends back to build -> would be round 3, which exceeds max_rounds=2 -> trips breaker.
    clock += 60_000
    const sReview = hs.sessionOf(task.id, 'review')
    await hs.engine.report(sReview, { outcome: 'Fix', note: 'Fix edge case', artifactId: null })
    await hs.settle()

    const paused = hs.engine.get(task.id)
    expect(paused.status).toBe('running')
    expect(paused.needsYou).toBe(true)
    expect(paused.error).toBe(false)
    expect(paused.running).toBe(false)
    expect(paused.rounds).toHaveLength(2)
    expect(paused.waiting.map((w) => w.stepId)).toEqual(['build'])
    expect(paused.circuitBreaker?.tripped).toMatchObject({
      kind: 'max_rounds',
      rounds: 2,
      limit: 2,
    })
    expect(paused.needs).toContainEqual(
      expect.objectContaining({
        kind: 'circuit_breaker',
        reason: 'max_rounds',
        rounds: 2,
        limit: 2,
      }),
    )

    // Extending by +2 rounds clears the pause and launches round 3 cleanly.
    clock += 120_000
    const resumed = await hs.engine.extendCircuitBreaker(task.id, {
      addRounds: 2,
      note: 'Carry on for two more rounds',
    })
    await hs.settle()

    expect(resumed.circuitBreaker?.tripped).toBeNull()
    expect(resumed.circuitBreaker?.maxRounds).toBe(4)
    expect(resumed.circuitBreaker?.pausedMs).toBe(120_000)
    expect(hs.engine.get(task.id).rounds).toHaveLength(3)
    expect(hs.engine.get(task.id).rounds[2]!.stepId).toBe('build')

    // Round 3 (build) -> Round 4 (review) -> Pass -> Done without re-tripping.
    const sBuild2 = hs.sessionOf(task.id, 'build')
    await hs.engine.report(sBuild2, { outcome: 'Done', note: 'Built v2', artifactId: null })
    await hs.settle()
    const sReview2 = hs.sessionOf(task.id, 'review')
    await hs.engine.report(sReview2, { outcome: 'Pass', note: 'LGTM', artifactId: null })
    await hs.settle()
    expect(hs.engine.get(task.id).status).toBe('done')

    hs.engine.close()
  })

  it('safely pauses in-flight rounds on max_duration without marking stuck, accounts for pausedMs, and resumes or cancels cleanly', async () => {
    let clock = 1_000_000
    const hs = await harness({
      workflows: { loop: LOOP_FLOW },
      now: () => clock,
    })

    // Start options override workflow YAML: clear maxRounds (null) and enforce maxDurationMinutes=10.
    const task = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.loop!,
      text: 'Long running task',
      pace: 'balanced',
      agentId: 'claude-code',
      options: { model: 'opus' },
      maxRounds: null,
      maxDurationMinutes: 10,
    })
    await hs.settle()
    expect(task.circuitBreaker).toEqual({
      maxRounds: null,
      maxDurationMinutes: 10,
      tripped: null,
      pausedMs: 0,
    })
    const sBuild = hs.sessionOf(task.id, 'build')

    // Advance virtual clock by 10 minutes and trigger breaker check while step 1 is still working.
    clock += 10 * 60_000
    hs.engine.checkCircuitBreakers()
    await hs.settle()

    // Active session must have been cancelled to stop token burn immediately.
    expect(hs.cancelled).toContain(sBuild)

    // Asynchronous cancelled turnEnded event from the harness must NOT mark the paused round stuck.
    hs.engine.turnEnded(sBuild, { byUser: false, cancelled: true })
    await hs.settle()

    const paused = hs.engine.get(task.id)
    expect(paused.status).toBe('running')
    expect(paused.needsYou).toBe(true)
    expect(paused.error).toBe(false)
    expect(paused.running).toBe(false)
    expect(paused.rounds[0]!.state).toBe('working')
    expect(paused.rounds[0]!.pausedByCircuitBreaker).toBe(true)
    expect(paused.rounds[0]!.stuck).toBeNull()
    expect(hs.engine.isActiveStepSession(sBuild)).toBe(false)
    expect(paused.circuitBreaker?.tripped).toMatchObject({
      kind: 'max_duration',
      limit: 10,
      elapsedMs: 10 * 60_000,
    })

    // Late report_step while paused is refused cleanly with next: stop.
    const refused = await hs.engine.report(sBuild, {
      outcome: 'Done',
      note: 'Late report',
      artifactId: null,
    })
    expect(refused.accepted).toBe(false)
    expect(refused.next).toEqual({ kind: 'stop' })

    // Persist and reload across host restart: must stay safely paused without auto-resuming.
    const persisted = hs.store.get(task.id)!
    expect(taskRecordOf(persisted)).not.toBeNull()
    hs.engine.close()

    // User stays away for 2 hours before extending by +15 minutes.
    clock += 120 * 60_000
    const hs2 = await harness({
      workflows: { loop: LOOP_FLOW },
      stored: [persisted],
      live: [sBuild],
      now: () => clock,
    })
    expect(hs2.sent).toHaveLength(0)
    expect(hs2.engine.get(task.id).circuitBreaker?.tripped?.kind).toBe('max_duration')

    const resumed = await hs2.engine.extendCircuitBreaker(task.id, { addDurationMinutes: 15 })
    await hs2.settle()

    expect(resumed.circuitBreaker?.tripped).toBeNull()
    // 10 min active + 15 min extension = 25 min cap, with the 2h pause excluded via pausedMs.
    expect(resumed.circuitBreaker?.maxDurationMinutes).toBe(25)
    expect(resumed.circuitBreaker?.pausedMs).toBe(120 * 60_000)
    expect(resumed.rounds[0]!.pausedByCircuitBreaker).toBeUndefined()
    expect(hs2.sent.some((m) => m.sessionId === sBuild)).toBe(true)

    // 10 more minutes active (20 min total active < 25 min cap) does NOT re-trip.
    clock += 10 * 60_000
    hs2.engine.checkCircuitBreakers()
    await hs2.settle()
    expect(hs2.engine.get(task.id).circuitBreaker?.tripped).toBeNull()

    // Another 5 minutes active (25 min total active >= 25 min cap) trips again; cancel ends cleanly.
    clock += 5 * 60_000
    hs2.engine.checkCircuitBreakers()
    await hs2.settle()
    expect(hs2.engine.get(task.id).circuitBreaker?.tripped?.kind).toBe('max_duration')

    const cancelled = await hs2.engine.cancel(task.id)
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.circuitBreaker?.tripped).toBeNull()
    hs2.engine.close()
  })
})

describe('Workflow Auto (Agent, Model) candidate pool & locking (#4935)', () => {
  const TWO_STEP = `format: 1
name: Two step
steps:
  - id: plan
    name: Plan
    prompt: Plan it.
    outcomes:
      - name: Done
        to: build
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        end: done
`

  const BUILD_REVIEW = `format: 1
name: Build and review
steps:
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        to: review
  - id: review
    name: Review
    hand_in: outcome
    review_of: [build]
    prompt: Review it.
    outcomes:
      - name: Pass
        end: done
      - name: Fail
        to: build
        limit: 2
`

  it('inherits persisted default pool across tasks, snapshots it at start, and isolates running tasks from later Settings edits', async () => {
    const hs = await harness({
      workflows: { two: TWO_STEP, rev: BUILD_REVIEW },
      agents: [
        agent('claude-code', ['sonnet', 'opus', 'haiku'], { defaultModel: 'haiku' }),
        agent('codex', ['gpt', 'mini'], { defaultModel: 'mini' }),
      ],
      defaultStepAgent: () => ({ mode: 'auto' }),
    })

    hs.library.setSettings({
      autoModelPool: [
        { agentId: 'claude-code', model: 'sonnet' },
        { agentId: 'claude-code', model: 'opus' },
        { agentId: 'codex', model: 'gpt' },
      ],
    })

    // Caller passes an out-of-pool model (haiku); Step 0 must pick strictly within the pool.
    const taskA = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.two!,
      text: 'Task A',
      agentId: 'claude-code',
      options: { model: 'haiku' },
    })
    await hs.settle()
    expect(taskA.autoPoolSource).toBe('settings')
    expect(taskA.autoPool).toEqual([
      { agentId: 'claude-code', model: 'sonnet' },
      { agentId: 'claude-code', model: 'opus' },
      { agentId: 'codex', model: 'gpt' },
    ])
    expect(hs.engine.get(taskA.id).rounds[0]?.by).toEqual({
      agentId: 'claude-code',
      model: 'sonnet',
      effort: null,
    })

    // Consecutive task on a different workflow automatically inherits the same default pool.
    const taskB = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.rev!,
      text: 'Task B',
      agentId: 'codex',
      options: { model: 'mini' },
    })
    await hs.settle()
    expect(taskB.autoPoolSource).toBe('settings')
    expect(hs.engine.get(taskB.id).rounds[0]?.by).toEqual({
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })

    // Changing Settings default pool later affects new tasks ONLY, not already-running taskA.
    hs.library.setSettings({
      autoModelPool: [{ agentId: 'codex', model: 'mini' }],
    })
    const sPlan = hs.engine.get(taskA.id).rounds[0]!.sessionId!
    const reported = await hs.engine.report(sPlan, {
      outcome: 'Done',
      note: 'Planned',
      artifactId: null,
    })
    expect(reported.accepted).toBe(true)
    expect(reported.facts?.agents).toEqual([
      expect.objectContaining({
        id: 'claude-code',
        models: [
          expect.objectContaining({ value: 'sonnet' }),
          expect.objectContaining({ value: 'opus' }),
        ],
      }),
      expect.objectContaining({
        id: 'codex',
        models: [expect.objectContaining({ value: 'gpt' })],
      }),
    ])
    // New Settings model (codex:mini) is refused on taskA because taskA locked its own snapshot!
    const refusedNewSetting = await hs.engine.pick(sPlan, [
      { step: 'build', agent: 'codex', model: 'mini', effort: null, reason: 'try new settings' },
    ])
    expect(refusedNewSetting.accepted).toBe(false)
    // Task A's snapshotted pool candidate (claude-code:opus) succeeds.
    const acceptedSnapshotted = await hs.engine.pick(sPlan, [
      { step: 'build', agent: 'claude-code', model: 'opus', effort: null, reason: 'in snapshot' },
    ])
    expect(acceptedSnapshotted.accepted).toBe(true)

    // Newly started taskC gets the updated Settings default pool.
    const taskC = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.two!,
      text: 'Task C',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
    })
    await hs.settle()
    expect(hs.engine.get(taskC.id).rounds[0]?.by).toEqual({
      agentId: 'codex',
      model: 'mini',
      effort: null,
    })
    hs.engine.close()
  })

  it('supports per-task override (both restricting and lifting) without mutating persisted Settings', async () => {
    const hs = await harness({
      workflows: { two: TWO_STEP },
      agents: [agent('claude-code', ['sonnet', 'opus']), agent('codex', ['gpt', 'mini'])],
      defaultStepAgent: () => ({ mode: 'auto' }),
    })

    hs.library.setSettings({
      autoModelPool: [{ agentId: 'claude-code', model: 'sonnet' }],
    })

    // Override to codex:gpt for this task only.
    const overrideTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.two!,
      text: 'Override pool',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      stepModel: { mode: 'auto', pool: [{ agentId: 'codex', model: 'gpt' }] },
    })
    await hs.settle()
    expect(overrideTask.autoPoolSource).toBe('override')
    expect(hs.engine.get(overrideTask.id).rounds[0]?.by).toEqual({
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })
    // Persisted default pool in Settings stays untouched!
    expect(hs.library.autoModelPool()).toEqual([{ agentId: 'claude-code', model: 'sonnet' }])

    // Override to unrestricted (`pool: null`) for this task only.
    const liftedTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.two!,
      text: 'Lift restriction',
      agentId: 'codex',
      options: { model: 'mini' },
      stepModel: { mode: 'auto', pool: null },
    })
    await hs.settle()
    expect(liftedTask.autoPool).toBeUndefined()
    expect(liftedTask.autoPoolSource).toBe('override')
    expect(hs.engine.get(liftedTask.id).rounds[0]?.by).toEqual({
      agentId: 'codex',
      model: 'mini',
      effort: null,
    })
    expect(hs.library.autoModelPool()).toEqual([{ agentId: 'claude-code', model: 'sonnet' }])
    hs.engine.close()
  })

  it('validates same model ID separately per agent and blocks bypass via omitted, inherited, or default model resolution', async () => {
    const hs = await harness({
      workflows: { two: TWO_STEP },
      agents: [
        agent('claude-code', ['shared', 'other'], { defaultModel: 'other' }),
        agent('codex', ['shared', 'allowed-default'], { defaultModel: 'allowed-default' }),
        agent('gemini', ['allowed-default'], {
          harness: 'gemini',
          defaultModel: 'allowed-default',
        }),
        agent('opencode' as AgentId, ['shared'], { harness: 'opencode', defaultModel: null }),
      ],
      defaultStepAgent: () => ({ mode: 'auto' }),
    })

    hs.library.setSettings({
      autoModelPool: [
        { agentId: 'claude-code', model: 'shared' },
        { agentId: 'codex', model: 'allowed-default' },
        { agentId: 'gemini', model: 'allowed-default' },
      ],
    })

    const task = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.two!,
      text: 'Check bypass vectors',
      agentId: 'claude-code',
      options: { model: 'shared' },
    })
    await hs.settle()
    const sPlan = hs.engine.get(task.id).rounds[0]!.sessionId!
    await hs.engine.report(sPlan, { outcome: 'Done', note: 'Planned', artifactId: null })

    // 1. Same model ID (`shared`) on a different agent (`codex`) is refused.
    const wrongAgentSameModel = await hs.engine.pick(sPlan, [
      { step: 'build', agent: 'codex', model: 'shared', effort: null, reason: 'wrong agent' },
    ])
    expect(wrongAgentSameModel.accepted).toBe(false)
    expect(wrongAgentSameModel.checks[0]?.lines.find((l) => l.check === 'model')?.ok).toBe(false)

    // 2. Omitting model on `codex` inherits `shared` from claude-code, which is NOT in pool for codex -> refused!
    const inheritedBypass = await hs.engine.pick(sPlan, [
      { step: 'build', agent: 'codex', model: null, effort: null, reason: 'inherited bypass' },
    ])
    expect(inheritedBypass.accepted).toBe(false)

    // 3. Omitting model on `opencode` (unknown defaultModel `null`, doesn't inherit) -> refused!
    const unknownDefault = await hs.engine.pick(sPlan, [
      { step: 'build', agent: 'opencode', model: null, effort: null, reason: 'omit model' },
    ])
    expect(unknownDefault.accepted).toBe(false)

    // Reset refusals via retry so we can verify concrete defaultModel resolution on `gemini`.
    await hs.engine.retry(task.id, 'plan', null)
    const resolvedDefault = await hs.engine.pick(sPlan, [
      { step: 'build', agent: 'gemini', model: null, effort: null, reason: 'default in pool' },
    ])
    expect(resolvedDefault.accepted).toBe(true)
    await hs.settle()
    expect(hs.engine.get(task.id).rounds.find((r) => r.stepId === 'build')?.by).toEqual({
      agentId: 'gemini',
      model: 'allowed-default',
      effort: null,
    })
    hs.engine.close()
  })

  it('never silently falls back when pool is empty or all candidates are disabled/disallowed, and exposes structured diagnostics', async () => {
    const hs = await harness({
      workflows: { two: TWO_STEP },
      agents: [
        agent('claude-code', ['sonnet'], { disabled: true }),
        agent('codex', ['gpt'], { apiKey: true }), // API-key agent off by default for Auto!
        agent('gemini' as AgentId, ['pro'], { harness: 'gemini' }), // Ready agent OUTSIDE the pool!
      ],
      defaultStepAgent: () => ({ mode: 'auto' }),
    })

    // Case 1: Explicitly restricted empty pool `[]` must pause, NOT fall back to `gemini`.
    const emptyTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.two!,
      text: 'Empty pool task',
      agentId: 'gemini' as AgentId,
      options: { model: 'pro' },
      stepModel: { mode: 'auto', pool: [] },
    })
    await hs.settle()
    expect(emptyTask.rounds).toHaveLength(0)
    expect(emptyTask.waiting[0]?.blocked).toEqual({
      kind: 'pool_unavailable',
      empty: true,
      issues: [],
    })

    // Case 2: Non-empty pool whose candidates are disabled / Auto-disallowed must pause with exact reasons.
    const unavailTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.two!,
      text: 'Unavailable pool task',
      agentId: 'gemini' as AgentId,
      options: { model: 'pro' },
      stepModel: {
        mode: 'auto',
        pool: [
          { agentId: 'claude-code', model: 'sonnet' },
          { agentId: 'codex', model: 'gpt' },
        ],
      },
    })
    await hs.settle()
    expect(unavailTask.rounds).toHaveLength(0)
    expect(unavailTask.waiting[0]?.blocked).toEqual({
      kind: 'pool_unavailable',
      empty: false,
      issues: [
        { agentId: 'claude-code', model: 'sonnet', why: 'disabled' },
        { agentId: 'codex', model: 'gpt', why: 'not_allowed' },
      ],
    })

    // Enabling Auto permission for codex unblocks cleanly onto codex:gpt (still never gemini).
    hs.library.setSettings({ autoPick: { codex: true } })
    hs.engine.recheck()
    await hs.settle()
    expect(hs.engine.get(unavailTask.id).rounds[0]?.by).toEqual({
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })
    hs.engine.close()
  })

  it('enforces reviewer separation strictly inside the pool and pauses with conflict diagnostics on 1-model pools', async () => {
    const hs = await harness({
      workflows: { rev: BUILD_REVIEW },
      agents: [agent('claude-code', ['sonnet', 'opus']), agent('codex', ['gpt'])],
      defaultStepAgent: () => ({ mode: 'auto' }),
    })

    // A) 2-model pool on same agent: review must pick opus, rejecting sonnet and out-of-pool codex:gpt.
    const twoModelTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.rev!,
      text: 'Two models in pool',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      stepModel: {
        mode: 'auto',
        pool: [
          { agentId: 'claude-code', model: 'sonnet' },
          { agentId: 'claude-code', model: 'opus' },
        ],
      },
    })
    await hs.settle()
    const sBuild = hs.engine.get(twoModelTask.id).rounds[0]!.sessionId!
    await hs.engine.report(sBuild, { outcome: 'Done', note: 'Built', artifactId: null })

    // Reusing sonnet is refused because opus is available inside the pool.
    const sameRefused = await hs.engine.pick(sBuild, [
      { step: 'review', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'same' },
    ])
    expect(sameRefused.accepted).toBe(false)
    expect(sameRefused.checks[0]?.lines.find((l) => l.check === 'review')?.ok).toBe(false)

    // Escaping to codex:gpt is refused because it is outside the pool.
    const escapeRefused = await hs.engine.pick(sBuild, [
      { step: 'review', agent: 'codex', model: 'gpt', effort: null, reason: 'escape' },
    ])
    expect(escapeRefused.accepted).toBe(false)

    // Picking in-pool distinct model (claude-code:opus) succeeds!
    const distinctOk = await hs.engine.pick(sBuild, [
      { step: 'review', agent: 'claude-code', model: 'opus', effort: null, reason: 'in-pool alt' },
    ])
    expect(distinctOk.accepted).toBe(true)
    await hs.settle()
    expect(hs.engine.get(twoModelTask.id).rounds.find((r) => r.stepId === 'review')?.by).toEqual({
      agentId: 'claude-code',
      model: 'opus',
      effort: null,
    })

    // B) 1-model pool: review must pause with pool_conflict(review) instead of escaping to codex or silently sharing.
    const oneModelTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.rev!,
      text: 'One model in pool',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      stepModel: {
        mode: 'auto',
        pool: [{ agentId: 'claude-code', model: 'sonnet' }],
      },
    })
    await hs.settle()
    const sBuildOne = hs.engine.get(oneModelTask.id).rounds[0]!.sessionId!
    const repOne = await hs.engine.report(sBuildOne, {
      outcome: 'Done',
      note: 'Built',
      artifactId: null,
    })
    await hs.settle()
    expect(repOne.accepted).toBe(true)
    const waitingReview = hs.engine.get(oneModelTask.id).waiting.find((w) => w.stepId === 'review')
    expect(waitingReview?.blocked).toEqual({
      kind: 'pool_conflict',
      conflict: 'review',
      agentId: 'claude-code',
      model: 'sonnet',
      reviewedSteps: ['build'],
    })

    // Adjusting this task's pool to add codex:gpt immediately unblocks review onto codex:gpt!
    const adjusted = await hs.engine.setAutoPool(oneModelTask.id, [
      { agentId: 'claude-code', model: 'sonnet' },
      { agentId: 'codex', model: 'gpt' },
    ])
    await hs.settle()
    expect(adjusted.waiting).toHaveLength(0)
    expect(hs.engine.get(oneModelTask.id).rounds.find((r) => r.stepId === 'review')?.by).toEqual({
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })

    // C) Explicit user approval via allowSharedReview unblocks a 1-model review conflict onto the in-pool model.
    const sharedTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.rev!,
      text: 'Allow shared review',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      stepModel: {
        mode: 'auto',
        pool: [{ agentId: 'claude-code', model: 'sonnet' }],
      },
    })
    await hs.settle()
    await hs.engine.report(hs.engine.get(sharedTask.id).rounds[0]!.sessionId!, {
      outcome: 'Done',
      note: 'Built',
      artifactId: null,
    })
    await hs.settle()
    expect(hs.engine.get(sharedTask.id).waiting[0]?.blocked?.kind).toBe('pool_conflict')
    await hs.engine.allowSharedReview(sharedTask.id, 'review')
    await hs.settle()
    expect(hs.engine.get(sharedTask.id).rounds.find((r) => r.stepId === 'review')?.by).toEqual({
      agentId: 'claude-code',
      model: 'sonnet',
      effort: null,
    })
    hs.engine.close()
  })

  it('pauses on explicit pin conflict with pool and enforces pool across retry, fallback, and restart recovery', async () => {
    const liveAgents = [
      agent('claude-code', ['sonnet', 'opus']),
      agent('codex', ['gpt']),
      agent('gemini' as AgentId, ['pro'], { harness: 'gemini' }),
    ]
    const hs = await harness({
      workflows: { two: TWO_STEP },
      agents: liveAgents,
      defaultStepAgent: () => ({ mode: 'auto' }),
    })

    // 1. Explicit workflow pin outside the task's Auto pool pauses with pool_conflict(pin).
    await hs.library.setPin(hs.workflowIds.two!, 'plan', {
      agentId: 'gemini' as AgentId,
      model: 'pro',
      effort: null,
    })
    const pinConflictTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.two!,
      text: 'Pin conflicts with pool',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      stepModel: {
        mode: 'auto',
        pool: [
          { agentId: 'claude-code', model: 'sonnet' },
          { agentId: 'codex', model: 'gpt' },
        ],
      },
    })
    await hs.settle()
    expect(pinConflictTask.rounds).toHaveLength(0)
    expect(pinConflictTask.waiting[0]?.blocked).toEqual({
      kind: 'pool_conflict',
      conflict: 'pin',
      agentId: 'gemini',
      model: 'pro',
    })

    // Clearing the conflicting workflow pin for this task ("Use Auto pool") runs cleanly inside the pool.
    await hs.engine.pinStep(pinConflictTask.id, 'plan', null)
    await hs.settle()
    const firstRound = hs.engine.get(pinConflictTask.id).rounds[0]!
    expect(firstRound.by).toEqual({ agentId: 'claude-code', model: 'sonnet', effort: null })

    // 2. Plan-limit auto-fallback guard strictly allows only in-pool candidates.
    expect(hs.engine.allowsAutoFallback(firstRound.sessionId!, 'codex', 'gpt')).toBe(true)
    expect(hs.engine.allowsAutoFallback(firstRound.sessionId!, 'claude-code', 'opus')).toBe(false)
    expect(hs.engine.allowsAutoFallback(firstRound.sessionId!, 'gemini' as AgentId, 'pro')).toBe(
      false,
    )

    // 3. Session deleted -> stuck(session_gone) -> claude-code disabled -> retry falls back strictly to codex:gpt (in pool), never gemini!
    hs.engine.sessionGone(firstRound.sessionId!)
    await hs.settle()
    expect(hs.engine.get(pinConflictTask.id).rounds[0]?.state).toBe('stuck')
    liveAgents[0]!.disabled = true
    await hs.engine.retry(pinConflictTask.id, 'plan', 'Retry after failure')
    await hs.settle()
    const retried = hs.engine.get(pinConflictTask.id).rounds.at(-1)!
    expect(retried.by).toEqual({ agentId: 'codex', model: 'gpt', effort: null })

    // 4. Restart recovery preserves locked task pool even if Settings changed before reboot.
    const persisted = hs.store.get(pinConflictTask.id)!
    expect(taskRecordOf(persisted)?.autoPool).toEqual([
      { agentId: 'claude-code', model: 'sonnet' },
      { agentId: 'codex', model: 'gpt' },
    ])
    hs.engine.close()

    const hs2 = await harness({
      workflows: { two: TWO_STEP },
      agents: [
        agent('claude-code', ['sonnet', 'opus']),
        agent('codex', ['gpt']),
        agent('gemini' as AgentId, ['pro'], { harness: 'gemini' }),
      ],
      stored: [persisted],
      live: [retried.sessionId!],
      defaultStepAgent: () => ({ mode: 'auto' }),
    })
    // Even if host Settings now has unrestricted pool, recovered task keeps its locked pool!
    expect(hs2.library.autoModelPool()).toBeNull()
    const repAfterReboot = await hs2.engine.report(retried.sessionId!, {
      outcome: 'Done',
      note: 'Finished after reboot',
      artifactId: null,
    })
    expect(repAfterReboot.accepted).toBe(true)
    expect(repAfterReboot.facts?.agents.map((a) => a.id)).toEqual(['claude-code', 'codex'])
    const outOfPoolAfterReboot = await hs2.engine.pick(retried.sessionId!, [
      { step: 'build', agent: 'gemini', model: 'pro', effort: null, reason: 'out of pool' },
    ])
    expect(outOfPoolAfterReboot.accepted).toBe(false)
    hs2.engine.close()
  })

  it('keeps follow-session and locked-model modes unaffected even when an Auto pool is saved in Settings', async () => {
    const hs = await harness({
      workflows: { two: TWO_STEP },
      agents: [agent('claude-code', ['sonnet', 'opus']), agent('codex', ['gpt', 'mini'])],
      defaultStepAgent: () => ({ mode: 'session' }),
    })

    hs.library.setSettings({
      autoModelPool: [{ agentId: 'claude-code', model: 'sonnet' }],
    })

    // Follow-session task with codex:mini stays on codex:mini (NOT hijacked by Auto pool).
    const sessionTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.two!,
      text: 'Follow session',
      agentId: 'codex',
      options: { model: 'mini' },
    })
    await hs.settle()
    expect(hs.engine.get(sessionTask.id).rounds[0]?.by).toEqual({
      agentId: 'codex',
      model: 'mini',
      effort: null,
    })

    // Locked-model task stays on locked pick.
    const lockedTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.two!,
      text: 'Locked model',
      agentId: 'codex',
      options: { model: 'gpt' },
      stepModel: {
        mode: 'locked',
        pick: { agentId: 'codex', model: 'gpt', effort: null },
      },
    })
    await hs.settle()
    expect(hs.engine.get(lockedTask.id).rounds[0]?.by).toEqual({
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })
    hs.engine.close()
  })

  it('enforces the locked Auto pool during engine-side autoPickLocal after structured-report steps', async () => {
    const hs = await harness({
      workflows: { rev: BUILD_REVIEW },
      agents: [
        agent('claude-code', ['sonnet', 'opus']),
        agent('codex', ['gpt']),
        agent('gemini' as AgentId, ['pro'], { harness: 'gemini' }),
      ],
      defaultStepAgent: () => ({ mode: 'auto' }),
      usesStructuredReport: () => true,
    })

    const task = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.rev!,
      text: 'Structured handoff within pool',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      stepModel: {
        mode: 'auto',
        pool: [
          { agentId: 'claude-code', model: 'sonnet' },
          { agentId: 'claude-code', model: 'opus' },
        ],
      },
    })
    await hs.settle()
    const buildSession = hs.engine.get(task.id).rounds[0]!.sessionId!
    expect(hs.engine.get(task.id).rounds[0]?.by).toEqual({
      agentId: 'claude-code',
      model: 'sonnet',
      effort: null,
    })

    // Completing build via structured report triggers engine-side autoPickLocal for review:
    // must pick claude-code:opus (distinct in pool), never codex or gemini!
    hs.engine.turnEnded(buildSession, {
      byUser: false,
      structuredReport: true,
      output: '```kettu-step-report\n{"outcome":"Done","note":"Built"}\n```',
    })
    await hs.settle()
    expect(hs.engine.get(task.id).rounds.find((r) => r.stepId === 'review')?.by).toEqual({
      agentId: 'claude-code',
      model: 'opus',
      effort: null,
    })
    hs.engine.close()
  })

  it('propagates workflow pin StepPick.fast (true, false, omitted) into step session launch options (#5218)', async () => {
    const THREE_STEPS = `format: 1
name: Three steps
description: Three sequential steps for fast-mode pin propagation.
steps:
  - id: first
    name: First
    prompt: First step.
    outcomes:
      - name: Next
        to: second
  - id: second
    name: Second
    prompt: Second step.
    outcomes:
      - name: Next
        to: third
  - id: third
    name: Third
    prompt: Third step.
    outcomes:
      - name: Done
        end: done
`
    const codexOpts = {
      agentId: 'codex' as const,
      config: [
        {
          id: 'model',
          name: 'Model',
          type: 'select' as const,
          category: 'model' as const,
          value: '6-luna',
          choices: [{ value: '6-luna', name: '6 Luna' }],
        },
        {
          id: 'reasoning_effort',
          name: 'Effort',
          type: 'select' as const,
          category: 'thought_level' as const,
          value: 'high',
          choices: [{ value: 'high', name: 'High' }],
        },
        {
          id: 'fast-mode',
          name: 'Fast mode',
          type: 'boolean' as const,
          category: 'model_config' as const,
          value: true,
        },
      ],
      levels: {},
      remembered: {},
      observedAt: 0,
    }

    const h = await harness({
      workflows: { three: THREE_STEPS },
      agents: [agent('codex', ['6-luna'])],
      optionsOf: (pick) => optionsOfPick(pick.agentId === 'codex' ? codexOpts : null, pick),
      pickOf: (agentId, values) =>
        pickOfOptions(agentId === 'codex' ? codexOpts : null, agentId, values),
    })
    const [wf] = await h.library.list()
    const workflowId = wf!.id
    await h.library.setPin(workflowId, 'first', {
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
      fast: false,
    })
    await h.library.setPin(workflowId, 'second', {
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
      fast: true,
    })
    await h.library.setPin(workflowId, 'third', {
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
    })

    const task = await h.engine.start({
      projectPath: '/repo',
      workflowId,
      text: 'Verify per-step fast mode pins',
      agentId: 'codex',
      options: { model: '6-luna', reasoning_effort: 'high' },
    })
    await h.settle()

    const firstStart = h.created.find((c) => c.task.stepId === 'first')
    expect(firstStart?.options).toEqual({
      model: '6-luna',
      reasoning_effort: 'high',
      'fast-mode': false,
    })

    await h.engine.report(h.sessionOf(task.id, 'first'), {
      outcome: 'Next',
      note: 'done first',
      artifactId: null,
    })
    await h.settle()

    const secondStart = h.created.find((c) => c.task.stepId === 'second')
    expect(secondStart?.options).toEqual({
      model: '6-luna',
      reasoning_effort: 'high',
      'fast-mode': true,
    })

    await h.engine.report(h.sessionOf(task.id, 'second'), {
      outcome: 'Next',
      note: 'done second',
      artifactId: null,
    })
    await h.settle()

    const thirdStart = h.created.find((c) => c.task.stepId === 'third')
    expect(thirdStart?.options).toEqual({
      model: '6-luna',
      reasoning_effort: 'high',
    })
    h.engine.close()

    // With remembered fast-mode: false on Codex (even when config.toml defaults to priority),
    // a legacy/unpinned step receives explicit fast-mode: false while an explicit fast: true pin wins.
    const rememberedOffOpts = { ...codexOpts, remembered: { 'fast-mode': false } }
    const h2 = await harness({
      workflows: { three: THREE_STEPS },
      agents: [agent('codex', ['6-luna'])],
      optionsOf: (pick) => optionsOfPick(pick.agentId === 'codex' ? rememberedOffOpts : null, pick),
      pickOf: (agentId, values) =>
        pickOfOptions(agentId === 'codex' ? rememberedOffOpts : null, agentId, values),
    })
    const [wf2] = await h2.library.list()
    await h2.library.setPin(wf2!.id, 'first', {
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
    })
    await h2.library.setPin(wf2!.id, 'second', {
      agentId: 'codex',
      model: '6-luna',
      effort: 'high',
      fast: true,
    })
    const task2 = await h2.engine.start({
      projectPath: '/repo',
      workflowId: wf2!.id,
      text: 'Honor remembered fast-mode false on legacy pins',
      agentId: 'codex',
      options: { model: '6-luna', reasoning_effort: 'high' },
    })
    await h2.settle()
    expect(h2.created.find((c) => c.task.stepId === 'first')?.options).toEqual({
      model: '6-luna',
      reasoning_effort: 'high',
      'fast-mode': false,
    })
    await h2.engine.report(h2.sessionOf(task2.id, 'first'), {
      outcome: 'Next',
      note: 'done first',
      artifactId: null,
    })
    await h2.settle()
    expect(h2.created.find((c) => c.task.stepId === 'second')?.options).toEqual({
      model: '6-luna',
      reasoning_effort: 'high',
      'fast-mode': true,
    })
    h2.engine.close()
  })
})

describe('Workflow data integrity, merge, deliverables and cleanup regressions (#6012-#6015)', () => {
  const HUMAN_JOIN = `format: 1
name: Human join
steps:
  - id: split
    name: Split
    prompt: Split work.
    outcomes:
      - name: Done
        to: [a, b]
  - id: a
    name: Branch A
    prompt: Do A.
    outcomes:
      - name: Done
        to: join
  - id: b
    name: Branch B
    prompt: Do B.
    outcomes:
      - name: Done
        to: join
  - id: join
    name: Approve
    by: you
    prompt: Review both branches.
    outcomes:
      - name: Approve
        end: done
      - name: Drop
        end: dropped
`

  const HUMAN_JOIN_FORWARD = `format: 1
name: Human join forward
steps:
  - id: split
    name: Split
    prompt: Split work.
    outcomes:
      - name: Done
        to: [a, b]
  - id: a
    name: Branch A
    prompt: Do A.
    outcomes:
      - name: Done
        to: gate
  - id: b
    name: Branch B
    prompt: Do B.
    outcomes:
      - name: Done
        to: gate
  - id: gate
    name: Gate
    by: you
    prompt: Continue?
    outcomes:
      - name: Continue
        to: finish
      - name: Drop
        end: dropped
  - id: finish
    name: Finish
    prompt: Finish.
    outcomes:
      - name: Done
        end: done
`

  const AGENT_JOIN = `format: 1
name: Agent join
steps:
  - id: split
    name: Split
    prompt: Split work.
    outcomes:
      - name: Done
        to: [a, b]
  - id: a
    name: Branch A
    prompt: Do A.
    outcomes:
      - name: Done
        to: join
  - id: b
    name: Branch B
    prompt: Do B.
    outcomes:
      - name: Done
        to: join
  - id: join
    name: Join
    prompt: Join work.
    outcomes:
      - name: Done
        end: done
`

  function makeGitRepoFixture(prefix: string) {
    const fixture = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)))
    dirs.push(fixture)
    const repo = path.join(fixture, 'repo')
    mkdirSync(repo)
    const emptyConfig = path.join(fixture, 'empty.gitconfig')
    writeFileSync(emptyConfig, '')
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: emptyConfig,
    }
    const runGit = (cwd: string, ...args: string[]): string =>
      execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim()
    const commitFile = (cwd: string, relFile: string, content: string, message: string): void => {
      const full = path.join(cwd, relFile)
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, content)
      runGit(cwd, 'add', relFile)
      runGit(cwd, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message)
    }
    runGit(repo, 'init', '-q', '-b', 'main')
    commitFile(repo, 'seed.txt', 'seed\n', 'seed')

    const exec = createExec(() => gitEnv).exec
    const realGit = createTaskGit(exec)
    let wtSeq = 0
    const createWorktree: NonNullable<TaskEngineDeps['worktrees']>['create'] = async (
      _projectPath,
      request,
    ) => {
      const branch = request.branch ?? `wt-main-${++wtSeq}`
      const dir = path.join(fixture, `wt-${branch.replace(/[^A-Za-z0-9_-]/g, '-')}`)
      runGit(repo, 'worktree', 'add', '-q', '-b', branch, dir, request.base)
      return {
        path: dir,
        branch,
        base: request.base,
        baseOid: runGit(dir, 'rev-parse', 'HEAD'),
      }
    }
    const { remove: removeWorktree } = taskWorktreeRemoval(
      createWorktreeGit({ exec, platform: process.platform as Platform, homeDir: fixture }),
      { worktreeUsers: () => [], usersBesideTask: () => [], closeUsers: async () => {} },
    )

    return { fixture, repo, runGit, commitFile, realGit, createWorktree, removeWorktree }
  }

  async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
    const start = Date.now()
    while (!check()) {
      if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  it('#6015: background lane cleanup cannot resurrect a task deleted while removal is in flight', async () => {
    let releaseRemoval!: () => void
    const removalStarted = new Promise<void>((resolve) => {
      releaseRemoval = resolve
    })
    let finishRemoval!: () => void
    const removalGate = new Promise<void>((resolve) => {
      finishRemoval = resolve
    })
    let removeCalls = 0

    const h = await harness({
      workflows: { parallel: AGENT_JOIN },
      useRealDefault: true,
      removeWorktree: async () => {
        removeCalls++
        if (removeCalls === 1) {
          releaseRemoval()
          await removalGate
        }
        return { removed: true }
      },
    })

    const task = await h.start('parallel')
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'split' && r.state === 'working'),
    )
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await waitFor(
      () =>
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'a' && r.state === 'working') &&
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'b' && r.state === 'working'),
    )
    await h.engine.report(h.sessionOf(task.id, 'a'), {
      outcome: 'Done',
      note: 'a',
      artifactId: null,
    })
    await h.engine.report(h.sessionOf(task.id, 'b'), {
      outcome: 'Done',
      note: 'b',
      artifactId: null,
    })
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'join' && r.state === 'working'),
    )
    await h.engine.report(h.sessionOf(task.id, 'join'), {
      outcome: 'Done',
      note: 'joined',
      artifactId: null,
    })

    await removalStarted
    expect(h.engine.get(task.id).status).toBe('done')

    // Delete the completed task while background cleanLanes is still awaiting worktree removal.
    const changedCountBeforeDelete = h.events.changed.length
    await h.engine.delete(task.id)
    expect(h.store.has(task.id)).toBe(false)
    expect(h.engine.list()).toEqual([])

    // Allow background cleanLanes to finish all worktree removals and attempt its trailing save.
    finishRemoval()
    await waitFor(() => removeCalls === 2)
    await h.settle()

    expect(removeCalls).toBe(2)
    expect(h.store.has(task.id)).toBe(false)
    expect(h.engine.list()).toEqual([])
    expect(h.events.changed.length).toBe(changedCountBeforeDelete)

    // Reloading a fresh TaskEngine from storage must still see zero tasks.
    const reloaded = await harness({
      workflows: { parallel: AGENT_JOIN },
      stored: [...h.store.values()],
    })
    expect(reloaded.engine.list()).toEqual([])
    reloaded.engine.close()
    h.engine.close()
  })

  it('#6015: delete waits for an already in-flight store.put before removing the task', async () => {
    let releasePut!: () => void
    let slowPutStarted!: () => void
    const slowPutInFlight = new Promise<void>((resolve) => {
      slowPutStarted = resolve
    })
    const slowPutGate = new Promise<void>((resolve) => {
      releasePut = resolve
    })
    let holdNextPut = false

    const h = await harness({
      workflows: { tools: TOOLS },
      known: { mcp: ['docs'], skills: ['review-kit'] },
      storePut: async (_task, write) => {
        if (holdNextPut) {
          holdNextPut = false
          slowPutStarted()
          await slowPutGate
        }
        write()
      },
    })

    const task = await h.start('tools')
    holdNextPut = true
    await h.engine.cancel(task.id)
    await slowPutInFlight

    const deleting = h.engine.delete(task.id)
    releasePut()
    await deleting

    expect(h.store.has(task.id)).toBe(false)
    expect(h.engine.list()).toEqual([])
    h.engine.close()
  })

  it('#6013: plugin-contributed workflow tasks persist workflowSource=plugin and survive reload', async () => {
    const h = await harness({
      known: { mcp: ['docs'], skills: ['review-kit'] },
    })
    const pluginWorkflowId = await h.library.installPlugin(TOOLS, {
      kind: 'plugin',
      pluginId: 'plug-demo',
      name: 'research',
      plugin: 'Demo Plugin',
    })
    const entry = (await h.library.list()).find((item) => item.id === pluginWorkflowId)
    expect(entry?.source).toBe('plugin')
    await h.library.approve(pluginWorkflowId, entry!.hash)

    const task = await h.start(pluginWorkflowId)
    const persisted = h.store.get(task.id)
    expect(persisted?.workflowSource).toBe('plugin')
    expect(taskRecordOf(structuredClone(persisted))?.workflowSource).toBe('plugin')

    const reloaded = await harness({
      stored: persisted ? [taskRecordOf(structuredClone(persisted))!] : [],
      known: { mcp: ['docs'], skills: ['review-kit'] },
    })
    expect(reloaded.engine.list().map((item) => item.id)).toEqual([task.id])
    expect(reloaded.store.get(task.id)?.workflowSource).toBe('plugin')
    reloaded.engine.close()
    h.engine.close()
  })

  it('#6014: relocates branch worktree file deliverables to the retained main worktree before cleanup', async () => {
    const gitFixture = makeGitRepoFixture('kettu-wf-deliverable-')
    const h = await harness({
      projectPath: gitFixture.repo,
      workflows: { parallel: AGENT_JOIN },
      useRealDefault: true,
      git: gitFixture.realGit,
      createWorktree: gitFixture.createWorktree,
      removeWorktree: gitFixture.removeWorktree,
      exists: async (file) => existsSync(file),
    })

    const task = await h.start('parallel', { model: 'opus' }, { sessionId: 'chat-origin' })
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'split' && r.state === 'working'),
    )
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await waitFor(
      () =>
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'a' && r.state === 'working') &&
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'b' && r.state === 'working'),
    )

    const mainWt = h.created.find((entry) => entry.task.stepId === 'split')!.worktree!
    const branchAWt = h.created.find((entry) => entry.task.stepId === 'a')!.worktree!
    gitFixture.commitFile(branchAWt.path, 'out/a.txt', 'Committed deliverable\n', 'add a.txt')

    const reportA = await h.engine.report(h.sessionOf(task.id, 'a'), {
      outcome: 'Done',
      note: 'a done',
      artifactId: null,
      deliverables: [{ kind: 'file', title: 'Result A', detail: null, path: 'out/a.txt' }],
    })
    expect(reportA.accepted).toBe(true)

    const reportB = await h.engine.report(h.sessionOf(task.id, 'b'), {
      outcome: 'Done',
      note: 'b done',
      artifactId: null,
    })
    expect(reportB.accepted).toBe(true)
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'join' && r.state === 'working'),
    )

    await h.engine.report(h.sessionOf(task.id, 'join'), {
      outcome: 'Done',
      note: 'merged all',
      artifactId: null,
    })
    await waitFor(() =>
      h.store
        .get(task.id)!
        .lanes.filter((lane) => lane.id !== 'main')
        .every((lane) => lane.state === 'removed'),
    )

    const stored = h.store.get(task.id)!
    expect(
      stored.lanes.filter((lane) => lane.id !== 'main').every((lane) => lane.state === 'removed'),
    ).toBe(true)
    expect(existsSync(branchAWt.path)).toBe(false)

    const expectedPath = path.join(mainWt.path, 'out/a.txt')
    const view = h.engine.get(task.id)
    const fileDeliverable = view.deliverables?.find((item) => item.kind === 'file')
    expect(fileDeliverable).toEqual({
      kind: 'file',
      title: 'Result A',
      detail: null,
      path: expectedPath,
    })
    expect(existsSync(expectedPath)).toBe(true)
    expect(readFileSync(expectedPath, 'utf8')).toBe('Committed deliverable\n')

    // Completion delivery and formatted report also receive the relocated path.
    expect(h.events.ended).toHaveLength(1)
    expect(h.events.ended[0]!.view.deliverables).toContainEqual(fileDeliverable)
    const reportText = formatWorkflowCompletionReport(h.events.ended[0]!.view, [])
    expect(reportText).toContain(expectedPath)
    expect(reportText).not.toContain(branchAWt.path)

    // Persisted record keeps the relocated path across reload.
    expect(
      taskRecordOf(structuredClone(stored))?.rounds.find((r) => r.stepId === 'a')?.deliverables,
    ).toEqual([fileDeliverable])
    h.engine.close()
  })

  it('#6014: relocates multi-repo nested and same-basename deliverables by repo identity and checks destination', async () => {
    const repoA = '/ws/team-a/service'
    const repoSub = '/ws/team-a/service/sub'
    const repoB = '/ws/team-b/service'
    const existingFiles = new Set<string>([
      '/wt-a/service/summary.md',
      '/wt-a/service/sub/nested.txt',
      '/wt-a/service/dist/ignored.bin',
      '/wt-b/service-2/summary.md',
      // Main worktree swaps flat folder names to verify repo-identity pairing rather than basename.
      '/wt-main/service-2/summary.md',
      '/wt-main/service-2/sub/nested.txt',
      '/wt-main/service/summary.md',
      // Deliberately omit /wt-main/service-2/dist/ignored.bin to verify destination check.
    ])

    const h = await harness({
      workflows: { parallel: AGENT_JOIN },
      useRealDefault: true,
      exists: async (file) => existingFiles.has(file),
      createWorktree: async (_project, req) => {
        const branch = req.branch ?? 'kettu/main'
        if (!req.branch) {
          return {
            path: '/wt-main',
            cwd: '/wt-main/service-2',
            branch,
            base: req.base,
            baseOid: 'c0ffee',
            repositories: [
              { repo: repoB, path: '/wt-main/service', base: req.base, baseOid: 'c0ffee' },
              { repo: repoA, path: '/wt-main/service-2', base: req.base, baseOid: 'c0ffee' },
              { repo: repoSub, path: '/wt-main/service-2/sub', base: req.base, baseOid: 'c0ffee' },
            ],
          }
        }
        const root = branch.endsWith('-a') ? '/wt-a' : '/wt-b'
        return {
          path: root,
          cwd: `${root}/service`,
          branch,
          base: req.base,
          baseOid: 'c0ffee',
          repositories: [
            { repo: repoA, path: `${root}/service`, base: req.base, baseOid: 'c0ffee' },
            { repo: repoSub, path: `${root}/service/sub`, base: req.base, baseOid: 'c0ffee' },
            { repo: repoB, path: `${root}/service-2`, base: req.base, baseOid: 'c0ffee' },
          ],
        }
      },
    })

    const task = await h.start('parallel')
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'split' && r.state === 'working'),
    )
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await waitFor(
      () =>
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'a' && r.state === 'working') &&
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'b' && r.state === 'working'),
    )

    await h.engine.report(h.sessionOf(task.id, 'a'), {
      outcome: 'Done',
      note: 'a',
      artifactId: null,
      deliverables: [
        {
          kind: 'file',
          title: 'Service A Summary',
          detail: null,
          path: '/wt-a/service/summary.md',
        },
        { kind: 'file', title: 'Nested Sub', detail: null, path: '/wt-a/service/sub/nested.txt' },
        {
          kind: 'file',
          title: 'Ignored Build',
          detail: null,
          path: '/wt-a/service/dist/ignored.bin',
        },
      ],
    })
    await h.engine.report(h.sessionOf(task.id, 'b'), {
      outcome: 'Done',
      note: 'b',
      artifactId: null,
      deliverables: [
        {
          kind: 'file',
          title: 'Service B Summary',
          detail: null,
          path: '/wt-b/service-2/summary.md',
        },
      ],
    })
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'join' && r.state === 'working'),
    )

    await h.engine.report(h.sessionOf(task.id, 'join'), {
      outcome: 'Done',
      note: 'done',
      artifactId: null,
    })
    await waitFor(() =>
      h.store
        .get(task.id)!
        .lanes.filter((lane) => lane.id !== 'main')
        .every((lane) => lane.state === 'removed'),
    )

    const deliverables = h.engine.get(task.id).deliverables ?? []
    expect(deliverables).toEqual([
      {
        kind: 'file',
        title: 'Service A Summary',
        detail: null,
        path: '/wt-main/service-2/summary.md',
      },
      {
        kind: 'file',
        title: 'Nested Sub',
        detail: null,
        path: '/wt-main/service-2/sub/nested.txt',
      },
      {
        kind: 'file',
        title: 'Ignored Build',
        detail: null,
        path: '/wt-a/service/dist/ignored.bin',
      },
      {
        kind: 'file',
        title: 'Service B Summary',
        detail: null,
        path: '/wt-main/service/summary.md',
      },
    ])
    h.engine.close()
  })

  it('#6012: human join done merges all pending branch worktrees and relocates deliverables before cleanup', async () => {
    const gitFixture = makeGitRepoFixture('kettu-wf-human-join-')
    const h = await harness({
      projectPath: gitFixture.repo,
      workflows: { humanJoin: HUMAN_JOIN },
      useRealDefault: true,
      git: gitFixture.realGit,
      createWorktree: gitFixture.createWorktree,
      removeWorktree: gitFixture.removeWorktree,
      exists: async (file) => existsSync(file),
    })

    const task = await h.start('humanJoin')
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'split' && r.state === 'working'),
    )
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await waitFor(
      () =>
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'a' && r.state === 'working') &&
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'b' && r.state === 'working'),
    )

    const mainWt = h.created.find((entry) => entry.task.stepId === 'split')!.worktree!
    const wtA = h.created.find((entry) => entry.task.stepId === 'a')!.worktree!
    const wtB = h.created.find((entry) => entry.task.stepId === 'b')!.worktree!
    gitFixture.commitFile(wtA.path, 'a.txt', 'from branch A\n', 'branch a change')
    gitFixture.commitFile(wtB.path, 'b.txt', 'from branch B\n', 'branch b change')

    await h.engine.report(h.sessionOf(task.id, 'a'), {
      outcome: 'Done',
      note: 'a ready',
      artifactId: null,
      deliverables: [{ kind: 'file', title: 'Artifact A', detail: null, path: 'a.txt' }],
    })
    await h.engine.report(h.sessionOf(task.id, 'b'), {
      outcome: 'Done',
      note: 'b ready',
      artifactId: null,
    })
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'join' && r.state === 'person'),
    )

    const joinRound = h.engine.get(task.id).rounds.find((r) => r.stepId === 'join')!
    expect(joinRound.state).toBe('person')
    expect(joinRound.merge?.branches).toHaveLength(2)

    const ended = await h.engine.answer(task.id, joinRound.id, 'Approve', 'Looks good')
    await waitFor(() =>
      h.store
        .get(task.id)!
        .lanes.filter((lane) => lane.id !== 'main')
        .every((lane) => lane.state === 'removed'),
    )

    expect(ended.status).toBe('done')
    expect(readFileSync(path.join(mainWt.path, 'a.txt'), 'utf8')).toBe('from branch A\n')
    expect(readFileSync(path.join(mainWt.path, 'b.txt'), 'utf8')).toBe('from branch B\n')
    expect(existsSync(wtA.path)).toBe(false)
    expect(existsSync(wtB.path)).toBe(false)
    expect(ended.deliverables).toEqual([
      { kind: 'file', title: 'Artifact A', detail: null, path: path.join(mainWt.path, 'a.txt') },
    ])
    h.engine.close()
  })

  it('#6012: human join done keeps task open on merge conflict and finishes after conflict resolution and retry', async () => {
    const gitFixture = makeGitRepoFixture('kettu-wf-human-join-conflict-')
    const h = await harness({
      projectPath: gitFixture.repo,
      workflows: { humanJoin: HUMAN_JOIN },
      useRealDefault: true,
      git: gitFixture.realGit,
      createWorktree: gitFixture.createWorktree,
      removeWorktree: gitFixture.removeWorktree,
      exists: async (file) => existsSync(file),
    })

    const task = await h.start('humanJoin')
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'split' && r.state === 'working'),
    )
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await waitFor(
      () =>
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'a' && r.state === 'working') &&
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'b' && r.state === 'working'),
    )

    const mainWt = h.created.find((entry) => entry.task.stepId === 'split')!.worktree!
    const wtA = h.created.find((entry) => entry.task.stepId === 'a')!.worktree!
    const wtB = h.created.find((entry) => entry.task.stepId === 'b')!.worktree!
    gitFixture.commitFile(wtA.path, 'shared.txt', 'version A\n', 'branch a shared')
    gitFixture.commitFile(wtB.path, 'shared.txt', 'version B\n', 'branch b shared')

    await h.engine.report(h.sessionOf(task.id, 'a'), {
      outcome: 'Done',
      note: 'a ready',
      artifactId: null,
    })
    await h.engine.report(h.sessionOf(task.id, 'b'), {
      outcome: 'Done',
      note: 'b ready',
      artifactId: null,
    })
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'join' && r.state === 'person'),
    )

    const joinRound = h.engine.get(task.id).rounds.find((r) => r.stepId === 'join')!
    const afterAnswer = await h.engine.answer(task.id, joinRound.id, 'Approve', null)
    await h.settle()

    expect(afterAnswer.status).toBe('running')
    expect(afterAnswer.needs).toContainEqual({
      kind: 'end_merge',
      stepId: 'join',
      conflicts: ['shared.txt'],
      error: null,
    })
    // Both branch worktrees stay intact while the merge conflict is unresolved.
    expect(existsSync(wtA.path)).toBe(true)
    expect(existsSync(wtB.path)).toBe(true)

    // Retrying before resolving and committing the merge keeps the task open.
    const stillBlocked = await h.engine.retry(task.id, 'join', null)
    expect(stillBlocked.status).toBe('running')
    expect(stillBlocked.needs).toContainEqual({
      kind: 'end_merge',
      stepId: 'join',
      conflicts: ['shared.txt'],
      error: null,
    })

    // Resolve and commit the merge in the retained main worktree, then retry to complete.
    writeFileSync(path.join(mainWt.path, 'shared.txt'), 'resolved A+B\n')
    gitFixture.runGit(mainWt.path, 'add', 'shared.txt')
    gitFixture.runGit(mainWt.path, '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-edit')

    const completed = await h.engine.retry(task.id, 'join', null)
    await waitFor(() =>
      h.store
        .get(task.id)!
        .lanes.filter((lane) => lane.id !== 'main')
        .every((lane) => lane.state === 'removed'),
    )
    expect(completed.status).toBe('done')
    expect(readFileSync(path.join(mainWt.path, 'shared.txt'), 'utf8')).toBe('resolved A+B\n')
    expect(existsSync(wtA.path)).toBe(false)
    expect(existsSync(wtB.path)).toBe(false)
    h.engine.close()
  })

  it('#6012: human join forwarding to another step carries pending branch arrivals to that step', async () => {
    const h = await harness({
      workflows: { forward: HUMAN_JOIN_FORWARD },
      useRealDefault: true,
    })

    const task = await h.start('forward')
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'split' && r.state === 'working'),
    )
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await waitFor(
      () =>
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'a' && r.state === 'working') &&
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'b' && r.state === 'working'),
    )
    await h.engine.report(h.sessionOf(task.id, 'a'), {
      outcome: 'Done',
      note: 'a',
      artifactId: null,
    })
    await h.engine.report(h.sessionOf(task.id, 'b'), {
      outcome: 'Done',
      note: 'b',
      artifactId: null,
    })
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'gate' && r.state === 'person'),
    )

    const gateRound = h.engine.get(task.id).rounds.find((r) => r.stepId === 'gate')!
    await h.engine.answer(task.id, gateRound.id, 'Continue', null)
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'finish' && r.state === 'working'),
    )

    expect(h.merges.map((m) => m.branch)).toEqual(['kettu/task-a', 'kettu/task-b'])
    await h.engine.report(h.sessionOf(task.id, 'finish'), {
      outcome: 'Done',
      note: 'done',
      artifactId: null,
    })
    await waitFor(() => h.engine.get(task.id).status === 'done')
    expect(h.engine.get(task.id).status).toBe('done')
    h.engine.close()
  })

  it.each([false, true])(
    'merges a human join before splitting again (conflict: %s)',
    async (conflict) => {
      const git = makeGitRepoFixture('kettu-wf-join-split-')
      const workflow = HUMAN_JOIN_FORWARD.replace('to: finish', 'to: [c, d]').replace(
        '  - id: finish',
        `  - { id: c, name: C, prompt: Do C, outcomes: [{ name: Done, to: finish }] }
  - { id: d, name: D, prompt: Do D, outcomes: [{ name: Done, to: finish }] }
  - id: finish`,
      )
      const h = await harness({
        projectPath: git.repo,
        workflows: { workflow },
        useRealDefault: true,
        git: git.realGit,
        createWorktree: git.createWorktree,
        removeWorktree: git.removeWorktree,
      })
      const { id } = await h.start('workflow')
      const round = (step: string) => h.engine.get(id).rounds.find((r) => r.stepId === step)
      const folder = (step: string) => h.created.find((s) => s.task.stepId === step)!.worktree!.path
      const report = (step: string) => h.engine.report(h.sessionOf(id, step), done)
      await waitFor(() => round('split')?.state === 'working')
      await report('split')
      await waitFor(() => round('a')?.state === 'working' && round('b')?.state === 'working')
      git.commitFile(folder('a'), 'a.txt', 'A', 'first branch')
      git.commitFile(folder('b'), conflict ? 'a.txt' : 'b.txt', 'B', 'second branch')
      await report('a')
      await report('b')
      await h.engine.answer(id, round('gate')!.id, 'Continue', null)
      if (conflict) {
        expect(h.engine.get(id).needs).toContainEqual(
          expect.objectContaining({
            stepId: 'gate',
            reason: 'merge_failed',
            detail: expect.stringContaining('a.txt'),
          }),
        )
        await h.engine.retry(id, 'gate', null)
        expect(round('c')).toBeUndefined()
        expect(round('d')).toBeUndefined()
        expect(round('gate')?.merge?.branches).toHaveLength(1)
        git.commitFile(folder('split'), 'a.txt', 'AB', 'resolve conflict')
        await h.engine.retry(id, 'gate', null)
      }
      await waitFor(() => round('c')?.state === 'working' && round('d')?.state === 'working')
      for (const step of ['c', 'd', 'finish']) {
        await waitFor(() => round(step)?.state === 'working')
        expect(readFileSync(path.join(folder(step), 'a.txt'), 'utf8')).toBe(conflict ? 'AB' : 'A')
        if (!conflict) expect(readFileSync(path.join(folder(step), 'b.txt'), 'utf8')).toBe('B')
        await report(step)
      }
      expect(h.engine.get(id).status).toBe('done')
      h.engine.close()
    },
  )

  async function endConflict(prefix: string) {
    const gitFixture = makeGitRepoFixture(prefix)
    const h = await harness({
      projectPath: gitFixture.repo,
      workflows: { wide: WIDE },
      useRealDefault: true,
      git: gitFixture.realGit,
      createWorktree: gitFixture.createWorktree,
      removeWorktree: gitFixture.removeWorktree,
      exists: async (file) => existsSync(file),
    })
    const task = await h.start('wide')
    const working = (stepId: string) =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === stepId && r.state === 'working')
    await waitFor(() => working('split'))
    const done = { outcome: 'Done', note: 'done', artifactId: null }
    await h.engine.report(h.sessionOf(task.id, 'split'), done)
    await waitFor(() => working('a') && working('b'))
    const folder = h.created.find((entry) => entry.task.stepId === 'split')!.worktree!.path
    const wtA = h.created.find((entry) => entry.task.stepId === 'a')!.worktree!
    gitFixture.commitFile(folder, 'shared.txt', 'from the task\n', 'task shared')
    gitFixture.commitFile(wtA.path, 'shared.txt', 'from branch A\n', 'branch a shared')
    const stateOf = (stepId: string) =>
      h.engine.get(task.id).rounds.findLast((r) => r.stepId === stepId)!.state
    const resolve = () => {
      writeFileSync(path.join(folder, 'shared.txt'), 'resolved\n')
      gitFixture.runGit(folder, 'add', 'shared.txt')
      gitFixture.runGit(folder, '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-edit')
    }
    const report = (stepId: string) => h.engine.report(h.sessionOf(task.id, stepId), done)
    return { h, task, folder, stateOf, resolve, report }
  }

  it('#9837: an end that conflicts keeps every step open until its agent has merged', async () => {
    const { h, task, folder, stateOf, resolve, report } = await endConflict('kettu-wf-end-agent-')

    for (let i = 0; i < 2; i++) {
      const refused = await report('a')
      expect(refused).toMatchObject({ accepted: false, next: { kind: 'retry' } })
      const detail = refused.checks.find((c) => c.check === 'merged')!.detail!
      expect(detail).toContain('shared.txt')
      expect(detail).toContain(folder)
      expect(h.engine.get(task.id)).toMatchObject({ status: 'running', end: null, needs: [] })
      expect(stateOf('a')).toBe('working')
      expect(stateOf('b')).toBe('working')
    }

    // Another step that would end the task meanwhile is told to leave the merge alone.
    const other = await report('b')
    expect(other.accepted).toBe(false)
    expect(other.checks.find((c) => c.check === 'merged')!.detail).toContain('Leave that merge')
    expect(stateOf('b')).toBe('working')

    resolve()
    const accepted = await report('a')
    expect(accepted).toMatchObject({ accepted: true, next: { kind: 'end', end: 'done' } })
    expect(h.engine.get(task.id).status).toBe('done')
    expect(stateOf('a')).toBe('done')
    expect(stateOf('b')).toBe('stopped')
    expect(h.store.get(task.id)!.arrows['a/Done']).toBe(1)
    expect(readFileSync(path.join(folder, 'shared.txt'), 'utf8')).toBe('resolved\n')
    h.engine.close()
  }, 30_000)

  it('#9837: the user resolves an end conflict its agent gave up on', async () => {
    const { h, task, stateOf, resolve, report } = await endConflict('kettu-wf-end-user-')
    await report('a')
    const sid = h.sessionOf(task.id, 'a')
    for (let i = 0; i < 2; i++) {
      h.engine.turnEnded(sid, { byUser: false })
      await h.settle()
    }
    await waitFor(() => stateOf('a') === 'stuck')
    expect(h.engine.get(task.id).needs).toEqual([
      { kind: 'end_merge', stepId: 'a', conflicts: ['shared.txt'], error: null },
    ])
    resolve()
    const ended = await h.engine.retry(task.id, 'a', null)
    expect(ended.status).toBe('done')
    expect(stateOf('a')).toBe('done')
    h.engine.close()
  }, 30_000)

  it('#7543: keeps conflicting lane open and queued across git merge --abort until actually merged', async () => {
    const gitFixture = makeGitRepoFixture('kettu-wf-conflict-abort-')
    const h = await harness({
      projectPath: gitFixture.repo,
      workflows: { agentJoin: AGENT_JOIN },
      useRealDefault: true,
      git: gitFixture.realGit,
      createWorktree: gitFixture.createWorktree,
      removeWorktree: gitFixture.removeWorktree,
      exists: async (file) => existsSync(file),
    })

    const task = await h.start('agentJoin')
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'split' && r.state === 'working'),
    )
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await waitFor(
      () =>
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'a' && r.state === 'working') &&
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'b' && r.state === 'working'),
    )

    const mainWt = h.created.find((entry) => entry.task.stepId === 'split')!.worktree!
    const wtA = h.created.find((entry) => entry.task.stepId === 'a')!.worktree!
    const wtB = h.created.find((entry) => entry.task.stepId === 'b')!.worktree!
    gitFixture.commitFile(wtA.path, 'shared.txt', 'from branch A\n', 'branch a shared')
    gitFixture.commitFile(wtB.path, 'shared.txt', 'from branch B\n', 'branch b shared')
    gitFixture.commitFile(wtB.path, 'b-only.txt', 'unique B file\n', 'branch b unique')

    await h.engine.report(h.sessionOf(task.id, 'a'), {
      outcome: 'Done',
      note: 'a ready',
      artifactId: null,
    })
    await h.engine.report(h.sessionOf(task.id, 'b'), {
      outcome: 'Done',
      note: 'b ready',
      artifactId: null,
    })
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'join' && r.state === 'working'),
    )

    const storedAfterLaunch = h.store.get(task.id)!
    const laneA = storedAfterLaunch.lanes.find((l) => l.worktree?.branch === wtA.branch)!
    const laneB = storedAfterLaunch.lanes.find((l) => l.worktree?.branch === wtB.branch)!
    const joinRound = storedAfterLaunch.rounds.find((r) => r.stepId === 'join')!
    expect(laneA.state).toBe('merged')
    expect(laneB.state).toBe('open')
    expect(joinRound.merge).toEqual({
      lanes: [laneB.id],
      conflicts: ['shared.txt'],
      error: null,
    })

    // Aborting the merge clears MERGE_HEAD, but report_step must refuse and re-merge branch B.
    gitFixture.runGit(mainWt.path, 'merge', '--abort')
    expect(await gitFixture.realGit.merging(mainWt.path)).toBe(false)

    const joinSid = h.sessionOf(task.id, 'join')
    const afterAbort = await h.engine.report(joinSid, {
      outcome: 'Done',
      note: 'aborted merge and tried to report',
      artifactId: null,
    })
    expect(afterAbort.accepted).toBe(false)
    expect(afterAbort.checks.find((c) => c.check === 'merged')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('shared.txt'),
    })
    expect(h.engine.get(task.id).status).toBe('running')
    expect(await gitFixture.realGit.merging(mainWt.path)).toBe(true)

    const storedAfterAbort = h.store.get(task.id)!
    expect(storedAfterAbort.lanes.find((l) => l.id === laneB.id)?.state).toBe('open')
    expect(storedAfterAbort.rounds.find((r) => r.stepId === 'join')?.merge).toEqual({
      lanes: [laneB.id],
      conflicts: ['shared.txt'],
      error: null,
    })

    // Resolving the conflict and committing the merge allows report_step to finish without data loss.
    writeFileSync(path.join(mainWt.path, 'shared.txt'), 'resolved A+B\n')
    gitFixture.runGit(mainWt.path, 'add', 'shared.txt')
    gitFixture.runGit(mainWt.path, '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-edit')

    const accepted = await h.engine.report(joinSid, {
      outcome: 'Done',
      note: 'resolved and committed',
      artifactId: null,
    })
    expect(accepted.accepted).toBe(true)
    expect(accepted.checks.find((c) => c.check === 'merged')).toMatchObject({ ok: true })
    await waitFor(() =>
      h.store
        .get(task.id)!
        .lanes.filter((l) => l.id !== 'main')
        .every((l) => l.state === 'removed'),
    )
    expect(h.engine.get(task.id).status).toBe('done')
    expect(readFileSync(path.join(mainWt.path, 'shared.txt'), 'utf8')).toBe('resolved A+B\n')
    expect(readFileSync(path.join(mainWt.path, 'b-only.txt'), 'utf8')).toBe('unique B file\n')
    h.engine.close()
  })

  it('#7543: retriggerStep on conflicting join preserves and re-merges the conflicting branch', async () => {
    const gitFixture = makeGitRepoFixture('kettu-wf-conflict-retrigger-')
    const h = await harness({
      projectPath: gitFixture.repo,
      workflows: { agentJoin: AGENT_JOIN },
      useRealDefault: true,
      git: gitFixture.realGit,
      createWorktree: gitFixture.createWorktree,
      removeWorktree: gitFixture.removeWorktree,
      exists: async (file) => existsSync(file),
    })

    const task = await h.start('agentJoin')
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'split' && r.state === 'working'),
    )
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await waitFor(
      () =>
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'a' && r.state === 'working') &&
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'b' && r.state === 'working'),
    )

    const mainWt = h.created.find((entry) => entry.task.stepId === 'split')!.worktree!
    const wtA = h.created.find((entry) => entry.task.stepId === 'a')!.worktree!
    const wtB = h.created.find((entry) => entry.task.stepId === 'b')!.worktree!
    gitFixture.commitFile(wtA.path, 'shared.txt', 'from branch A\n', 'branch a shared')
    gitFixture.commitFile(wtB.path, 'shared.txt', 'from branch B\n', 'branch b shared')
    gitFixture.commitFile(wtB.path, 'b-only.txt', 'unique B file\n', 'branch b unique')

    await h.engine.report(h.sessionOf(task.id, 'a'), {
      outcome: 'Done',
      note: 'a ready',
      artifactId: null,
    })
    await h.engine.report(h.sessionOf(task.id, 'b'), {
      outcome: 'Done',
      note: 'b ready',
      artifactId: null,
    })
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'join' && r.state === 'working'),
    )

    const laneB = h.store.get(task.id)!.lanes.find((l) => l.worktree?.branch === wtB.branch)!
    expect(laneB.state).toBe('open')

    // Case 1: Retrigger while conflict resolution was staged (`git add`) but not yet committed.
    writeFileSync(path.join(mainWt.path, 'shared.txt'), 'staged A+B\n')
    gitFixture.runGit(mainWt.path, 'add', 'shared.txt')
    await h.engine.retriggerStep(task.id, {
      stepId: 'join',
      text: 'Retry join with uncommitted staged merge',
    })
    await waitFor(() =>
      h.engine
        .get(task.id)
        .rounds.some((r) => r.stepId === 'join' && r.n === 2 && r.state === 'working'),
    )
    const r2Stored = h.store.get(task.id)!
    expect(r2Stored.lanes.find((l) => l.id === laneB.id)?.state).toBe('open')
    expect(r2Stored.rounds.find((r) => r.stepId === 'join' && r.n === 2)?.merge).toEqual({
      lanes: [laneB.id],
      conflicts: [],
      error: null,
    })
    const r2Prompt = h.created.findLast((c) => c.task.stepId === 'join')!.prompt
    expect(r2Prompt).toContain('uncommitted merge is still in progress')
    expect(r2Prompt).not.toContain('These files conflict: .')

    // Case 2: Retrigger after `git merge --abort` re-merges branch B and reproduces conflicts.
    gitFixture.runGit(mainWt.path, 'merge', '--abort')
    await h.engine.retriggerStep(task.id, {
      stepId: 'join',
      text: 'Retry join after merge abort',
    })
    await waitFor(() =>
      h.engine
        .get(task.id)
        .rounds.some((r) => r.stepId === 'join' && r.n === 3 && r.state === 'working'),
    )
    const r3Stored = h.store.get(task.id)!
    expect(r3Stored.lanes.find((l) => l.id === laneB.id)?.state).toBe('open')
    expect(r3Stored.rounds.find((r) => r.stepId === 'join' && r.n === 3)?.merge).toEqual({
      lanes: [laneB.id],
      conflicts: ['shared.txt'],
      error: null,
    })
    expect(await gitFixture.realGit.merging(mainWt.path)).toBe(true)

    // Resolving and committing on the retriggered round completes cleanly with both branches intact.
    writeFileSync(path.join(mainWt.path, 'shared.txt'), 'final A+B\n')
    gitFixture.runGit(mainWt.path, 'add', 'shared.txt')
    gitFixture.runGit(mainWt.path, '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-edit')

    const join3Sid = h.sessionOf(task.id, 'join')
    const reported = await h.engine.report(join3Sid, {
      outcome: 'Done',
      note: 'resolved after retrigger',
      artifactId: null,
    })
    expect(reported.accepted).toBe(true)
    await waitFor(() =>
      h.store
        .get(task.id)!
        .lanes.filter((l) => l.id !== 'main')
        .every((l) => l.state === 'removed'),
    )
    expect(h.engine.get(task.id).status).toBe('done')
    expect(readFileSync(path.join(mainWt.path, 'shared.txt'), 'utf8')).toBe('final A+B\n')
    expect(readFileSync(path.join(mainWt.path, 'b-only.txt'), 'utf8')).toBe('unique B file\n')
    h.engine.close()
  })

  it('#7543: advances through three parallel branches with sequential conflicts without losing or re-merging branches', async () => {
    const threeWayJoin = `format: 1
name: Three-way join
steps:
  - id: split
    name: Split
    prompt: Split work.
    outcomes:
      - name: Done
        to: [a, b, c]
  - id: a
    name: Branch A
    prompt: Do A.
    outcomes:
      - name: Done
        to: join
  - id: b
    name: Branch B
    prompt: Do B.
    outcomes:
      - name: Done
        to: join
  - id: c
    name: Branch C
    prompt: Do C.
    outcomes:
      - name: Done
        to: join
  - id: join
    name: Join
    prompt: Join work.
    outcomes:
      - name: Done
        end: done
`
    const gitFixture = makeGitRepoFixture('kettu-wf-three-way-conflict-')
    const h = await harness({
      projectPath: gitFixture.repo,
      workflows: { threeWayJoin },
      useRealDefault: true,
      git: gitFixture.realGit,
      createWorktree: gitFixture.createWorktree,
      removeWorktree: gitFixture.removeWorktree,
      exists: async (file) => existsSync(file),
    })

    const task = await h.start('threeWayJoin')
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'split' && r.state === 'working'),
    )
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'split',
      artifactId: null,
    })
    await waitFor(
      () =>
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'a' && r.state === 'working') &&
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'b' && r.state === 'working') &&
        h.engine.get(task.id).rounds.some((r) => r.stepId === 'c' && r.state === 'working'),
    )

    const mainWt = h.created.find((entry) => entry.task.stepId === 'split')!.worktree!
    const wtA = h.created.find((entry) => entry.task.stepId === 'a')!.worktree!
    const wtB = h.created.find((entry) => entry.task.stepId === 'b')!.worktree!
    const wtC = h.created.find((entry) => entry.task.stepId === 'c')!.worktree!
    gitFixture.commitFile(wtA.path, 'shared.txt', 'from A\n', 'branch a shared')
    gitFixture.commitFile(wtA.path, 'a.txt', 'file A\n', 'branch a unique')
    gitFixture.commitFile(wtB.path, 'shared.txt', 'from B\n', 'branch b shared')
    gitFixture.commitFile(wtB.path, 'b.txt', 'file B\n', 'branch b unique')
    gitFixture.commitFile(wtC.path, 'shared.txt', 'from C\n', 'branch c shared')
    gitFixture.commitFile(wtC.path, 'c.txt', 'file C\n', 'branch c unique')

    await h.engine.report(h.sessionOf(task.id, 'a'), {
      outcome: 'Done',
      note: 'a ready',
      artifactId: null,
    })
    await h.engine.report(h.sessionOf(task.id, 'b'), {
      outcome: 'Done',
      note: 'b ready',
      artifactId: null,
    })
    await h.engine.report(h.sessionOf(task.id, 'c'), {
      outcome: 'Done',
      note: 'c ready',
      artifactId: null,
    })
    await waitFor(() =>
      h.engine.get(task.id).rounds.some((r) => r.stepId === 'join' && r.state === 'working'),
    )

    const afterLaunch = h.store.get(task.id)!
    const laneA = afterLaunch.lanes.find((l) => l.worktree?.branch === wtA.branch)!
    const laneB = afterLaunch.lanes.find((l) => l.worktree?.branch === wtB.branch)!
    const laneC = afterLaunch.lanes.find((l) => l.worktree?.branch === wtC.branch)!
    expect(laneA.state).toBe('merged')
    expect(laneB.state).toBe('open')
    expect(laneC.state).toBe('open')
    expect(afterLaunch.rounds.find((r) => r.stepId === 'join')?.merge).toEqual({
      lanes: [laneB.id, laneC.id],
      conflicts: ['shared.txt'],
      error: null,
    })

    // Resolve and commit branch B; report_step marks B merged and starts merging branch C, which conflicts.
    writeFileSync(path.join(mainWt.path, 'shared.txt'), 'resolved A+B\n')
    gitFixture.runGit(mainWt.path, 'add', 'shared.txt')
    gitFixture.runGit(mainWt.path, '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-edit')

    const joinSid = h.sessionOf(task.id, 'join')
    const afterB = await h.engine.report(joinSid, {
      outcome: 'Done',
      note: 'resolved B',
      artifactId: null,
    })
    expect(afterB.accepted).toBe(false)
    expect(afterB.checks.find((c) => c.check === 'merged')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('The next branch conflicts in: shared.txt'),
    })

    const storedAfterB = h.store.get(task.id)!
    expect(storedAfterB.lanes.find((l) => l.id === laneB.id)?.state).toBe('merged')
    expect(storedAfterB.lanes.find((l) => l.id === laneC.id)?.state).toBe('open')
    expect(storedAfterB.rounds.find((r) => r.stepId === 'join')?.merge).toEqual({
      lanes: [laneC.id],
      conflicts: ['shared.txt'],
      error: null,
    })

    // Aborting branch C's conflict must still be rejected by report_step.
    gitFixture.runGit(mainWt.path, 'merge', '--abort')
    const afterAbortC = await h.engine.report(joinSid, {
      outcome: 'Done',
      note: 'aborted C',
      artifactId: null,
    })
    expect(afterAbortC.accepted).toBe(false)
    expect(afterAbortC.checks.find((c) => c.check === 'merged')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('The merge is not committed yet'),
    })
    expect(h.store.get(task.id)!.lanes.find((l) => l.id === laneC.id)?.state).toBe('open')

    // Resolving and committing branch C finishes cleanly with all three branches preserved.
    writeFileSync(path.join(mainWt.path, 'shared.txt'), 'resolved A+B+C\n')
    gitFixture.runGit(mainWt.path, 'add', 'shared.txt')
    gitFixture.runGit(mainWt.path, '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-edit')

    const afterC = await h.engine.report(joinSid, {
      outcome: 'Done',
      note: 'resolved C',
      artifactId: null,
    })
    expect(afterC.accepted).toBe(true)
    await waitFor(() =>
      h.store
        .get(task.id)!
        .lanes.filter((l) => l.id !== 'main')
        .every((l) => l.state === 'removed'),
    )
    expect(h.engine.get(task.id).status).toBe('done')
    expect(readFileSync(path.join(mainWt.path, 'shared.txt'), 'utf8')).toBe('resolved A+B+C\n')
    expect(readFileSync(path.join(mainWt.path, 'a.txt'), 'utf8')).toBe('file A\n')
    expect(readFileSync(path.join(mainWt.path, 'b.txt'), 'utf8')).toBe('file B\n')
    expect(readFileSync(path.join(mainWt.path, 'c.txt'), 'utf8')).toBe('file C\n')
    h.engine.close()
  })

  it('#6212: respects worktree: false and forwards selected repositories to worktrees.create', async () => {
    const worktreeCalls: {
      projectPath: string
      request: { base: string; branch?: string; repositories?: string[]; text: string }
    }[] = []
    const h = await harness({
      workflows: { reviewed: REVIEWED },
      git: { isRepo: async () => true },
      createWorktree: async (projectPath, request) => {
        worktreeCalls.push({ projectPath, request })
        return {
          path: '/wt/main',
          branch: request.branch ?? 'kettu/task',
          base: request.base,
          baseOid: 'c0ffee',
        }
      },
    })

    // 1. Explicit worktree: false skips worktree creation even inside a Git repository.
    const localTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.reviewed!,
      text: 'Run directly in project folder',
      pace: 'balanced',
      agentId: 'claude-code',
      options: { model: 'opus' },
      worktree: false,
    })
    await h.settle()
    expect(worktreeCalls).toHaveLength(0)
    expect(h.store.get(localTask.id)?.lanes[0]?.worktree).toBeNull()
    expect(localTask.branch).toBeNull()

    // 2. Selected repositories are forwarded to worktrees.create.
    const multiTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.reviewed!,
      text: 'Run in selected repositories',
      pace: 'balanced',
      agentId: 'claude-code',
      options: { model: 'opus' },
      worktree: { base: 'dev', repositories: ['/repo/app', '/repo/api'] },
    })
    await h.settle()
    expect(worktreeCalls).toHaveLength(1)
    expect(worktreeCalls[0]?.request).toMatchObject({
      base: 'dev',
      repositories: ['/repo/app', '/repo/api'],
    })
    expect(h.store.get(multiTask.id)?.lanes[0]?.worktree?.path).toBe('/wt/main')
    h.engine.close()

    // 3. Plain-folder multi-repo project (git.isRepo === false) still creates a worktree when repositories are passed.
    const plainCalls: { repositories?: string[]; base: string }[] = []
    const hPlain = await harness({
      workflows: { reviewed: REVIEWED },
      git: { isRepo: async () => false },
      createWorktree: async (_projectPath, request) => {
        plainCalls.push({ base: request.base, repositories: request.repositories })
        return {
          path: '/wt/plain',
          branch: 'kettu/plain',
          base: request.base,
          baseOid: 'c0ffee',
        }
      },
    })
    const plainTask = await hPlain.engine.start({
      projectPath: '/repo',
      workflowId: hPlain.workflowIds.reviewed!,
      text: 'Plain folder multi-repo task',
      pace: 'balanced',
      agentId: 'claude-code',
      options: { model: 'opus' },
      worktree: { repositories: ['/repo/sub'] },
    })
    await hPlain.settle()
    expect(plainCalls).toEqual([{ base: 'HEAD', repositories: ['/repo/sub'] }])
    expect(hPlain.store.get(plainTask.id)?.lanes[0]?.worktree?.path).toBe('/wt/plain')
    hPlain.engine.close()
  })
})

describe('Workflow v2 (#6221): format: 2, 2-layer model policy, trigger RPCs & structured titles', () => {
  const V2_FLOW = `format: 2
name: Ship Feature
short_name: Ship
description: Gather brief, collaborate on spec, and build.
steps:
  - id: brief
    name: Brief
    prefix: "01 Brief"
    mode: input
    prompt: Share your target scope and references.
    input:
      placeholder: Enter requirements
      allow_attachments: true
      required: true
      choices: [Desktop, Web]
    next: design
  - id: design
    name: Design
    mode: collab
    prompt: Discuss design options with the user.
    next: build
  - id: build
    name: Build
    mode: auto
    prompt: Implement and verify.
    next: done
`

  it('executes format: 2 input -> collab -> auto via triggerInput, completeStep and retriggerStep without stalling in Auto mode', async () => {
    const h = await harness({
      workflows: { v2: V2_FLOW },
      defaultStepAgent: () => ({ mode: 'auto' }),
      titleStep: async ({ stepName }) => `Focus on ${stepName}`,
    })

    const task = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.v2!,
      text: 'Build workflow redesign',
      agentId: 'claude-code',
      options: { model: 'opus' },
      stepModel: { mode: 'auto' },
    })
    expect(task.pace).toBeUndefined()
    expect(task.workflowShortName).toBe('Ship')
    expect(task.rounds[0]).toMatchObject({ stepId: 'brief', state: 'person' })

    // Required input step rejects empty triggerInput.
    await expect(h.engine.triggerInput(task.id, { stepId: 'brief' })).rejects.toMatchObject({
      code: 'invalid_params',
    })

    // Submitting text + choice + attachment advances immediately into collab step without no_picker.
    const afterInput = await h.engine.triggerInput(task.id, {
      stepId: 'brief',
      text: 'Support vertical layout',
      choice: 'Desktop',
      attachments: [{ kind: 'file', name: 'wireframe.png', path: '/repo/wireframe.png' }],
    })
    await h.settle()
    expect(afterInput.rounds[0]).toMatchObject({
      stepId: 'brief',
      state: 'done',
      outcome: 'Done',
      userInput: {
        text: 'Support vertical layout',
        choice: 'Desktop',
        attachments: [{ kind: 'file', name: 'wireframe.png', path: '/repo/wireframe.png' }],
      },
    })
    expect(h.created).toHaveLength(1)
    expect(h.created[0]!.prompt).toContain('Support vertical layout')
    expect(h.created[0]!.prompt).toContain('Choice: Desktop')
    expect(h.created[0]!.prompt).toContain('wireframe.png')
    expect(h.created[0]!.task).toMatchObject({
      taskId: task.id,
      stepId: 'design',
      stepIndex: 1,
      stepPrefix: '02 Design',
      workflowShortName: 'Ship',
      stepMode: 'collab',
    })

    // Collab step waits gracefully on normal turn end, then advances deterministically via completeStep.
    const designSession = h.sessionOf(task.id, 'design')
    h.engine.turnEnded(designSession, {
      byUser: false,
      output: 'Drafted vertical canvas structure and node modes for review.',
    })
    await h.settle()
    const duringCollab = h.engine.get(task.id)
    expect(duringCollab.rounds.find((r) => r.stepId === 'design')?.state).toBe('working')
    expect(duringCollab.rounds.find((r) => r.stepId === 'design')?.generatedTitle).toBe(
      'Focus on Design',
    )

    await h.engine.completeStep(task.id, {
      stepId: 'design',
      note: 'Design confirmed by maintainer.',
    })
    await h.settle()
    expect(h.cancelled).toContain(designSession)
    expect(h.engine.get(task.id).rounds.find((r) => r.stepId === 'build')?.state).toBe('working')

    // Finish build so task ends as done.
    const buildSession = h.sessionOf(task.id, 'build')
    await h.engine.report(buildSession, done)
    await h.settle()
    expect(h.engine.get(task.id).status).toBe('done')

    // Retrigger completed build step on an ended task with new instructions + attachment.
    const reopened = await h.engine.retriggerStep(task.id, {
      stepId: 'build',
      text: 'Also polish dark mode contrast',
      attachments: [{ kind: 'file', name: 'tokens.css', path: '/repo/tokens.css' }],
    })
    await h.settle()
    expect(reopened.status).toBe('running')
    const latestBuild = h.engine.get(task.id).rounds.findLast((r) => r.stepId === 'build')!
    expect(latestBuild.n).toBe(2)
    expect(latestBuild.state).toBe('working')
    expect(latestBuild.userInput).toMatchObject({
      text: 'Also polish dark mode contrast',
      attachments: [{ kind: 'file', name: 'tokens.css', path: '/repo/tokens.css' }],
    })
    expect(
      h.sent.some(
        (s) => s.text.includes('Also polish dark mode contrast') && s.text.includes('tokens.css'),
      ),
    ).toBe(true)
    h.engine.close()
  })

  it('supports 2-layer follow + stepOverrides policy, async direct task titling, and locked step suffix renames', async () => {
    const TWO_AGENT_V2 = `format: 2
name: Two Step
short_name: Two
steps:
  - id: plan
    name: Plan
    mode: auto
    prompt: Plan it.
    next: code
  - id: code
    name: Code
    mode: auto
    prompt: Code it.
    next: done
`
    let resolveTaskTitle!: (value: string | null) => void
    const titlePromise = new Promise<string | null>((resolve) => {
      resolveTaskTitle = resolve
    })
    const h = await harness({
      workflows: { two: TWO_AGENT_V2 },
      titleTask: async (sessionId) => {
        expect(sessionId).toBeNull()
        return await titlePromise
      },
      titleStep: async () => '[01 Plan] Draft API schema',
    })

    const started = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.two!,
      text: 'Implement v2 workflow schema\nWith full backward compatibility',
      agentId: 'claude-code',
      options: { model: 'opus' },
      stepModel: { mode: 'follow' },
      stepOverrides: {
        code: { agentId: 'codex', model: 'gpt', effort: 'high' },
      },
    })
    await h.settle()
    // Placeholder title is immediate; step 1 follows tray pick; step 2 override is stored.
    expect(started.title).toBe('Implement v2 workflow schema')
    expect(started.stepOverrides?.code).toEqual({ agentId: 'codex', model: 'gpt', effort: 'high' })
    expect(h.created[0]).toMatchObject({
      agentId: 'claude-code',
      options: { model: 'opus' },
      title: 'Implement v2 workflow schema · Plan',
      task: {
        stepName: 'Plan',
        stepPrefix: '01 Plan',
        workflowShortName: 'Two',
        taskTitle: 'Implement v2 workflow schema',
      },
    })

    // Resolving async task title updates the task and propagates taskTitle to step session metadata.
    resolveTaskTitle('Workflow v2 Schema')
    await h.settle()
    expect(h.engine.get(started.id).title).toBe('Workflow v2 Schema')
    expect(h.metaUpdates).toContainEqual({
      sessionId: h.sessionOf(started.id, 'plan'),
      patch: { taskTitle: 'Workflow v2 Schema' },
    })

    // Step report generates stripped dynamic suffix (removing echoed "[01 Plan]" prefix) and moves to overridden step 2.
    const planSession = h.sessionOf(started.id, 'plan')
    await h.engine.report(planSession, done)
    await h.settle()
    const afterPlan = h.engine.get(started.id)
    expect(afterPlan.rounds[0]?.generatedTitle).toBe('Draft API schema')
    expect(h.created[1]).toMatchObject({
      agentId: 'codex',
      options: { model: 'gpt', effort: 'high' },
      task: { stepPrefix: '02 Code', taskTitle: 'Workflow v2 Schema' },
    })

    // User renaming a step session locks its suffix while keeping immutable prefix intact.
    const codeSession = h.sessionOf(started.id, 'code')
    h.engine.stepRenamed(codeSession, 'Custom build suffix')
    await h.settle()
    h.engine.turnEnded(codeSession, {
      byUser: false,
      output: 'A very long output that must not overwrite the locked custom suffix title.',
    })
    await h.settle()
    const codeRound = h.engine.get(started.id).rounds.find((r) => r.stepId === 'code')!
    expect(codeRound.generatedTitle).toBe('Custom build suffix')
    expect(codeRound.titleLocked).toBe(true)

    // Manually renaming the task locks titleManuallySet.
    const renamed = await h.engine.update(started.id, { title: 'Maintainer Custom Title' })
    expect(renamed.title).toBe('Maintainer Custom Title')
    expect(renamed.titleManuallySet).toBe(true)
    h.engine.close()
  })

  it('preserves reused branch lane and completed sibling arrivals when retriggering a parallel branch', async () => {
    const removed: { branch: string; mode: string }[] = []
    const h = await harness({
      workflows: { parallel: PARALLEL },
      removeWorktree: async ({ record }, mode) => {
        removed.push({ branch: record.branch, mode })
        return { removed: true }
      },
    })
    const task = await h.start('parallel')
    const split = h.sessionOf(task.id, 'split')
    await h.engine.report(split, done)
    await h.engine.pick(split, [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'a' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'b' },
    ])
    await h.settle()

    // Sibling branch `back` finishes first and registers its arrival at `join`.
    const back = h.sessionOf(task.id, 'back')
    const backRes = await h.engine.report(back, done)
    expect(backRes.next).toEqual({ kind: 'wait', steps: ['join'] })

    // Retrigger `front` twice while `back` is waiting at `join`.
    await h.engine.retriggerStep(task.id, { stepId: 'front', text: 'Add edge case check' })
    await h.settle()
    const frontR2 = h.engine.get(task.id).rounds.findLast((r) => r.stepId === 'front')!
    expect(frontR2).toMatchObject({ n: 2, state: 'working', branch: 'kettu/task-front' })

    await h.engine.retriggerStep(task.id, { stepId: 'front', text: 'Also update error text' })
    await h.settle()
    const frontR3 = h.engine.get(task.id).rounds.findLast((r) => r.stepId === 'front')!
    expect(frontR3).toMatchObject({ n: 3, state: 'working', branch: 'kettu/task-front' })

    // Once retriggered `front` finishes, `join` must merge BOTH `back` and `front` into main.
    const frontSession = h.sessionOf(task.id, 'front')
    const frontRes = await h.engine.report(frontSession, done)
    expect(frontRes.next).toEqual({ kind: 'pick', steps: ['join'] })
    await h.engine.pick(frontSession, [
      { step: 'join', agent: 'claude-code', model: 'opus', effort: null, reason: 'c' },
    ])
    await h.settle()

    expect(h.merges).toEqual([
      { cwd: '/wt/task', branch: 'kettu/task-back' },
      { cwd: '/wt/task', branch: 'kettu/task-front' },
    ])
    const joinRound = h.engine.get(task.id).rounds.find((r) => r.stepId === 'join')!
    expect(joinRound).toMatchObject({ state: 'working', branch: 'kettu/task' })

    const joinSession = h.sessionOf(task.id, 'join')
    await h.engine.report(joinSession, {
      outcome: 'Pass',
      note: 'Verified both branches',
      artifactId: null,
    })
    await h.settle()

    expect(h.engine.get(task.id).status).toBe('done')
    expect(removed).toEqual(
      expect.arrayContaining([
        { branch: 'kettu/task-front', mode: 'delete' },
        { branch: 'kettu/task-back', mode: 'delete' },
      ]),
    )
    h.engine.close()
  })

  it('strips only the retriggered branch arrival from a blocked join and abandons old lanes on split retrigger', async () => {
    const blockedJoin = `format: 1
name: Blocked Join
steps:
  - id: split
    name: Split
    prompt: Split it.
    outcomes:
      - name: Done
        to: [front, back]
  - id: front
    name: Front
    prompt: Front.
    outcomes:
      - name: Done
        to: join
  - id: back
    name: Back
    prompt: Back.
    outcomes:
      - name: Done
        to: join
  - id: join
    name: Join
    tools:
      mcp: [special-mcp]
    prompt: Join it.
    outcomes:
      - name: Pass
        end: done
`
    const h = await harness({
      workflows: { blockedJoin },
      known: { mcp: ['special-mcp'], skills: [] },
    })
    const task = await h.start('blockedJoin')
    await h.engine.pinStep(task.id, 'join', { agentId: 'codex', model: 'gpt', effort: null })
    const split = h.sessionOf(task.id, 'split')
    await h.engine.report(split, done)
    await h.engine.pick(split, [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'a' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'b' },
    ])
    await h.settle()

    await h.engine.report(h.sessionOf(task.id, 'back'), done)
    await h.engine.report(h.sessionOf(task.id, 'front'), done)
    await h.settle()

    // Both branches arrived at `join`, which is blocked on missing MCP server.
    const storedBefore = h.store.get(task.id)!
    const joinWaitingBefore = storedBefore.waiting.find((w) => w.stepId === 'join')!
    expect(joinWaitingBefore.arrivals).toEqual(['back~2', 'front~1'])
    expect(joinWaitingBefore.blocked).toMatchObject({ kind: 'tools', missing: ['special-mcp'] })

    // Retriggering `front` strips only `front~1` while keeping `back~2` waiting and both lanes open.
    await h.engine.retriggerStep(task.id, { stepId: 'front', text: 'Re-check front' })
    await h.settle()

    const storedAfterFront = h.store.get(task.id)!
    const joinWaitingAfterFront = storedAfterFront.waiting.find((w) => w.stepId === 'join')!
    expect(joinWaitingAfterFront.arrivals).toEqual(['back~2'])
    expect(joinWaitingAfterFront.blocked).toBeNull()
    expect(storedAfterFront.lanes.find((l) => l.id === 'front~1')?.state).toBe('open')
    expect(storedAfterFront.lanes.find((l) => l.id === 'back~2')?.state).toBe('open')

    // Retriggering `split` (before the fork) clears `join` waiting completely and abandons both old branch lanes.
    await h.engine.retriggerStep(task.id, { stepId: 'split', text: 'Redo split' })
    await h.settle()

    const storedAfterSplit = h.store.get(task.id)!
    expect(storedAfterSplit.waiting.some((w) => w.stepId === 'join')).toBe(false)
    expect(storedAfterSplit.lanes.find((l) => l.id === 'front~1')?.state).toBe('abandoned')
    expect(storedAfterSplit.lanes.find((l) => l.id === 'back~2')?.state).toBe('abandoned')
    h.engine.close()
  })

  it('preserves completed sibling arrival at join when another parallel branch sends back within itself', async () => {
    const branchLoop = `format: 1
name: Branch Loop
steps:
  - id: split
    name: Split
    prompt: Split it.
    outcomes:
      - name: Done
        to: [a1, back]
  - id: a1
    name: A1
    prompt: Build A.
    outcomes:
      - name: Done
        to: a2
  - id: a2
    name: A2
    prompt: Check A.
    outcomes:
      - name: Fix
        to: a1
        limit: 2
      - name: Ok
        to: join
  - id: back
    name: Back
    prompt: Build Back.
    outcomes:
      - name: Done
        to: join
  - id: join
    name: Join
    prompt: Join it.
    outcomes:
      - name: Pass
        end: done
`
    const h = await harness({ workflows: { branchLoop } })
    const task = await h.start('branchLoop')
    const split = h.sessionOf(task.id, 'split')
    await h.engine.report(split, done)
    await h.engine.pick(split, [
      { step: 'a1', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'a' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'b' },
    ])
    await h.settle()

    // `back` finishes first and waits at `join`.
    await h.engine.report(h.sessionOf(task.id, 'back'), done)
    await h.settle()

    // `a1 -> a2` loops back to `a1` inside branch A.
    const a1 = h.sessionOf(task.id, 'a1')
    await h.engine.report(a1, done)
    await h.engine.pick(a1, [
      { step: 'a2', agent: 'claude-code', model: 'opus', effort: null, reason: 'check' },
    ])
    await h.settle()
    await h.engine.report(h.sessionOf(task.id, 'a2'), {
      outcome: 'Fix',
      note: 'Fix edge case',
      artifactId: null,
    })
    await h.settle()

    // `back`'s arrival at `join` must still be waiting and open.
    const storedMid = h.store.get(task.id)!
    expect(storedMid.waiting.find((w) => w.stepId === 'join')?.arrivals).toEqual(['back~2'])
    expect(storedMid.lanes.find((l) => l.id === 'back~2')?.state).toBe('open')

    // Complete branch A and verify `join` merges both branches.
    await h.engine.report(h.sessionOf(task.id, 'a1'), done)
    await h.settle()
    const a2Session = h.sessionOf(task.id, 'a2')
    const a2Res = await h.engine.report(a2Session, {
      outcome: 'Ok',
      note: 'Ready',
      artifactId: null,
    })
    expect(a2Res.next).toEqual({ kind: 'pick', steps: ['join'] })
    await h.engine.pick(a2Session, [
      { step: 'join', agent: 'claude-code', model: 'opus', effort: null, reason: 'join' },
    ])
    await h.settle()

    expect(h.merges).toEqual([
      { cwd: '/wt/task', branch: 'kettu/task-back' },
      { cwd: '/wt/task', branch: 'kettu/task-a1' },
    ])
    h.engine.close()
  })

  it('resolves open AgentInbox cards when a workflow task is archived, cancelled, completed, retried, or deleted (#6675)', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-task-inbox-'))
    dirs.push(dir)
    const inbox = new AgentInboxStore({ file: agentInboxFile(dir, () => {}) })
    await inbox.load()

    const h = await harness({
      workflows: { reviewed: REVIEWED },
      agentInbox: {
        resolveOpenForTask: (taskId, sessionIds, options) => {
          inbox.resolveOpenForTasks([taskId], { ...options, sessionIds })
        },
        resolveOpenForSessions: (sessionIds, options) => {
          inbox.resolveOpenForSessions(sessionIds, options)
        },
        removeForTask: (taskId) => {
          inbox.removeForTasks([taskId])
        },
      },
    })

    // 1. Archiving a task resolves both auto-generated failure cards and explicit cards for the task.
    const toArchive = await h.start('reviewed')
    const archiveStepSess = h.sessionOf(toArchive.id, 'design')
    const archiveFail = inbox.add({
      sessionId: archiveStepSess,
      taskId: toArchive.id,
      kind: 'failed',
      title: 'Step failed',
      taskTitle: toArchive.title,
      autoGenerated: true,
    })
    const archiveHandOff = inbox.add({
      sessionId: archiveStepSess,
      kind: 'hand_off',
      title: 'Step handoff without taskId',
      taskTitle: toArchive.title,
    })
    await h.engine.update(toArchive.id, { archived: true })
    expect(inbox.get(archiveFail.id)).toMatchObject({
      status: 'done',
      done: { label: 'Archived', outcome: 'Task archived' },
    })
    expect(inbox.get(archiveHandOff.id)).toMatchObject({
      status: 'done',
      done: { label: 'Archived', outcome: 'Task archived' },
    })

    // 2. Cancelling a task resolves all open inbox items for that task, and deleting removes them.
    const toCancel = await h.start('reviewed')
    const cancelStepSess = h.sessionOf(toCancel.id, 'design')
    const cancelFail = inbox.add({
      sessionId: cancelStepSess,
      taskId: toCancel.id,
      kind: 'failed',
      title: 'Step failed before cancel',
      taskTitle: toCancel.title,
      autoGenerated: true,
    })
    await h.engine.cancel(toCancel.id)
    expect(inbox.get(cancelFail.id)).toMatchObject({
      status: 'done',
      done: { label: 'Cancelled', outcome: 'Task cancelled' },
    })
    await h.engine.delete(toCancel.id)
    expect(inbox.get(cancelFail.id)).toBeNull()

    // 2b. Cancelling a task with a remote step resolves local hand_off items keyed by the remote
    // step session even when the paired host is unreachable (#13817).
    const remoteFlow = `format: 1
name: Remote Cancel Inbox Flow
steps:
  - id: remote-step
    name: Remote Step
    host: mac-mini
    project: /remote/repo
    prompt: Run remotely.
    outcomes:
      - name: Done
        end: done
`
    let remoteOnline = true
    const remoteHarness = await harness({
      workflows: { remoteFlow },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
      remote: {
        selfHostId: () => 'host-local',
        selfHostName: () => 'Local',
        call: async (call): Promise<HostBridgeAnswer> => {
          if (call.kind === 'list_targets') {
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
                      id: 'codex',
                      name: 'Codex',
                      harnessId: 'codex',
                      harnessName: 'Codex',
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
          if (call.kind === 'list_agents') {
            return {
              ok: true,
              data: {
                agents: [
                  {
                    id: 'codex',
                    name: 'Codex',
                    harnessId: 'codex',
                    harnessName: 'Codex',
                    status: 'ready',
                    offersFullAccess: true,
                    models: [{ id: 'gpt', name: 'GPT', efforts: null }],
                    efforts: null,
                  },
                ],
                roles: [],
              },
            }
          }
          if (call.kind === 'create_session') {
            return {
              ok: true,
              data: {
                id: 'remote-inbox-s1',
                status: 'running',
                permissionCount: 0,
                projectPath: '/remote/repo',
              },
            }
          }
          if (call.kind === 'stop_session' && !remoteOnline) {
            return { ok: false, code: 'offline', message: 'Host offline' }
          }
          return { ok: true, data: null }
        },
      },
      agentInbox: {
        resolveOpenForTask: (taskId, sessionIds, options) => {
          inbox.resolveOpenForTasks([taskId], { ...options, sessionIds })
        },
        resolveOpenForSessions: (sessionIds, options) => {
          inbox.resolveOpenForSessions(sessionIds, options)
        },
        removeForTask: (taskId) => {
          inbox.removeForTasks([taskId])
        },
      },
    })
    const remoteTask = await remoteHarness.start('remoteFlow')
    await remoteHarness.settle()
    const qualifiedHandOff = inbox.add({
      sessionId: 'kettu-host:host-mini:remote-inbox-s1',
      kind: 'hand_off',
      title: 'Remote step handoff (qualified)',
      taskTitle: remoteTask.title,
    })
    const rawHandOff = inbox.add({
      sessionId: 'remote-inbox-s1',
      kind: 'hand_off',
      title: 'Remote step handoff (raw)',
      taskTitle: remoteTask.title,
    })
    remoteOnline = false
    await remoteHarness.engine.cancel(remoteTask.id)
    expect(inbox.get(qualifiedHandOff.id)).toMatchObject({
      status: 'done',
      done: { label: 'Cancelled', outcome: 'Task cancelled' },
    })
    expect(inbox.get(rawHandOff.id)).toMatchObject({
      status: 'done',
      done: { label: 'Cancelled', outcome: 'Task cancelled' },
    })
    remoteHarness.engine.close()

    // 3. Completing a task (`done`) resolves residual auto-generated `failed` items while keeping
    // explicit `hand_off` cards open; retrying a failed stuck step resolves its old round failure.
    const toFinish = await h.start('reviewed')
    const designSess1 = h.sessionOf(toFinish.id, 'design')
    const retryFail = inbox.add({
      sessionId: designSess1,
      taskId: toFinish.id,
      kind: 'failed',
      title: 'First attempt failed',
      taskTitle: toFinish.title,
      autoGenerated: true,
    })
    h.engine.turnEnded(designSess1, { byUser: false })
    await h.settle()
    h.engine.turnEnded(designSess1, { byUser: false })
    await h.settle()
    await h.engine.retry(toFinish.id, 'design', null)
    await h.settle()
    expect(inbox.get(retryFail.id)).toMatchObject({
      status: 'done',
      done: { label: 'Retried', outcome: 'Step retried' },
    })

    const designSess2 = h.sessionOf(toFinish.id, 'design')
    const residualFail = inbox.add({
      sessionId: designSess2,
      taskId: toFinish.id,
      kind: 'failed',
      title: 'Transient failure before recovery',
      taskTitle: toFinish.title,
      autoGenerated: true,
    })
    const explicitDeliverable = inbox.add({
      sessionId: designSess2,
      taskId: toFinish.id,
      kind: 'hand_off',
      title: 'Explicit follow-up for completed task',
      taskTitle: toFinish.title,
    })
    h.documents.add('art_done_6675')
    await h.engine.report(designSess2, { outcome: null, note: null, artifactId: 'art_done_6675' })
    await h.engine.pick(designSess2, [
      { step: 'build', agent: 'codex', model: 'gpt', effort: null, reason: 'ok' },
    ])
    const designReviewRound = h.engine
      .get(toFinish.id)
      .rounds.findLast((r) => r.stepId === 'design')!
    await h.engine.review(toFinish.id, designReviewRound.id, true, null)
    await h.settle()
    const buildSess = h.sessionOf(toFinish.id, 'build')
    await h.engine.report(buildSess, { outcome: 'Done', note: 'Built cleanly', artifactId: null })
    const shipRound = h.engine.get(toFinish.id).rounds.find((r) => r.stepId === 'ship')!
    await h.engine.answer(toFinish.id, shipRound.id, 'Yes', null)

    expect(h.engine.get(toFinish.id).status).toBe('done')
    expect(inbox.get(residualFail.id)).toMatchObject({
      status: 'done',
      done: { label: 'Resolved', outcome: 'Task completed' },
    })
    expect(inbox.get(explicitDeliverable.id)?.status).toBe('open')

    h.engine.close()
  })

  it('falls back step session titles to task/workflow and step name when auto-titling fails or returns raw system prompt (#6823)', async () => {
    const FLOW = `format: 2
name: Release Flow
short_name: Release
steps:
  - id: plan
    name: Plan Release
    prefix: "01 Plan"
    mode: collab
    prompt: Plan the release.
    next: verify
  - id: verify
    name: Verify Build
    mode: auto
    prompt: Verify the build.
    next: done
`
    let stepTitleCall = 0
    const h = await harness({
      workflows: { release: FLOW },
      titleTask: async () => null,
      titleStep: async () => {
        stepTitleCall++
        if (stepTitleCall === 1) {
          throw new Error('its reply holds no JSON object of titles')
        }
        return 'You are doing one step of a task that Kettu runs through the'
      },
    })

    // 1. Task with explicit title falls back to task and step name.
    const started = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.release!,
      title: 'Ship v0.1.83',
      text: 'Prepare release notes and verify build.',
      agentId: 'claude-code',
      options: { model: 'opus' },
      stepModel: { mode: 'follow' },
    })
    await h.settle()
    expect(h.created[0]).toMatchObject({
      title: 'Ship v0.1.83 · Plan Release',
      task: {
        stepName: 'Plan Release',
        stepPrefix: '01 Plan',
        taskTitle: 'Ship v0.1.83',
      },
    })
    expect(h.created[0]!.title).not.toContain('You are doing one step')

    // When titleStep throws invalid-JSON error, generatedTitle stays unset and no raw prompt leaks.
    const planSession = h.sessionOf(started.id, 'plan')
    h.engine.turnEnded(planSession, {
      byUser: false,
      output: 'Collected candidate commits and release checklist for review.',
    })
    await h.settle()
    expect(stepTitleCall).toBe(1)
    expect(h.engine.get(started.id).rounds[0]?.generatedTitle).toBeUndefined()

    // Moving to step 2 when titleStep echoes raw system prompt also rejects it cleanly.
    await h.engine.completeStep(started.id, { stepId: 'plan' })
    await h.settle()
    expect(h.created[1]).toMatchObject({
      title: 'Ship v0.1.83 · Verify Build',
      task: {
        stepName: 'Verify Build',
        stepPrefix: '02 Verify Build',
        taskTitle: 'Ship v0.1.83',
      },
    })
    const verifySession = h.sessionOf(started.id, 'verify')
    await h.engine.report(verifySession, done)
    await h.settle()
    expect(stepTitleCall).toBe(2)
    expect(h.engine.get(started.id).rounds[1]?.generatedTitle).toBeUndefined()

    // 2. When a suggested task has no distinct title and falls back to the workflow name, step title uses workflow and step name.
    const wfFallback = await h.engine.start(
      {
        projectPath: '/repo',
        workflowId: h.workflowIds.release!,
        text: 'Prepare release notes',
        agentId: 'claude-code',
        options: { model: 'opus' },
        stepModel: { mode: 'follow' },
      },
      { sessionId: 'source-session-1' },
    )
    await h.settle()
    expect(wfFallback.title).toBe('Release Flow')
    expect(h.created[2]?.title).toBe('Release Flow · Plan Release')

    h.engine.close()
  })

  it('#6887: cleans up worktrees and avoids post-cancel createStep when cancelled during prepareLane', async () => {
    let releaseBranchWorktree!: () => void
    let branchCreateStartedResolve!: () => void
    const branchCreateStarted = new Promise<void>((resolve) => {
      branchCreateStartedResolve = resolve
    })
    const removed: { branch: string; mode: string }[] = []

    const h = await harness({
      workflows: { parallel: PARALLEL },
      createWorktree: async (_project, request) => {
        if (request.branch?.endsWith('-front')) {
          branchCreateStartedResolve()
          await new Promise<void>((resolve) => {
            releaseBranchWorktree = resolve
          })
        }
        return {
          path: `/wt/${request.branch ?? 'task'}`,
          branch: request.branch ?? 'kettu/task',
          base: request.base,
          baseOid: 'c0ffee',
        }
      },
      removeWorktree: async ({ record }, mode) => {
        removed.push({ branch: record.branch, mode })
        return { removed: true }
      },
    })

    const task = await h.start('parallel')
    const split = h.sessionOf(task.id, 'split')
    await h.engine.report(split, done)
    await h.engine.pick(split, [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'a' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'b' },
    ])

    await branchCreateStarted
    await h.engine.cancel(task.id)
    releaseBranchWorktree()
    await h.settle()

    // Branch worktree created after cancel must be removed immediately and never start a step session.
    expect(removed).toContainEqual({ branch: 'kettu/task-front', mode: 'delete' })
    expect(h.created.some((item) => item.task.stepId === 'front')).toBe(false)
    const frontRound = h.engine.get(task.id).rounds.find((r) => r.stepId === 'front')!
    expect(frontRound.state).toBe('stopped')
    h.engine.close()
  })

  it('#6887: deletes orphan step session and removes bySession when task is cancelled and deleted during createStep', async () => {
    let releaseCreate!: () => void
    let createStartedResolve!: () => void
    const createStarted = new Promise<void>((resolve) => {
      createStartedResolve = resolve
    })
    let callCount = 0

    const h = await harness({
      workflows: { ship: SHIP },
      starting: async () => {
        callCount++
        if (callCount === 1) {
          createStartedResolve()
          await new Promise<void>((resolve) => {
            releaseCreate = resolve
          })
        }
      },
    })

    const task = await h.start('ship')
    await createStarted
    const createdSessionId = 's1'
    expect(h.sessions.has(createdSessionId)).toBe(true)

    await h.engine.cancel(task.id)
    await h.engine.delete(task.id)
    releaseCreate()
    await h.settle()

    // Orphaned session must not remain registered in bySession or alive in the session manager.
    expect(h.sessions.has(createdSessionId)).toBe(false)
    expect(h.engine.working(createdSessionId)).toBe(false)
    await expect(h.engine.report(createdSessionId, done)).rejects.toThrow(
      'This session does not work on a workflow step',
    )
    h.engine.close()
  })

  it('#6887: does not dispatch remote create_session when task is cancelled during list_agents', async () => {
    let releaseListAgents!: () => void
    let listAgentsStartedResolve!: () => void
    const listAgentsStarted = new Promise<void>((resolve) => {
      listAgentsStartedResolve = resolve
    })
    const remoteCalls: string[] = []
    const remoteWorkflow = [
      'format: 1',
      'name: Remote Cancel Flow',
      'steps:',
      '  - id: remote-build',
      '    name: Remote Build',
      '    host: mac-mini',
      '    project: /remote/repo',
      '    prompt: Run remotely.',
      '    outcomes:',
      '      - name: Done',
      '        end: done',
    ].join('\n')

    const h = await harness({
      workflows: { remoteFlow: remoteWorkflow },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
      remote: {
        selfHostId: () => 'host-local',
        selfHostName: () => 'Local',
        call: async (call) => {
          remoteCalls.push(call.kind)
          if (call.kind === 'list_targets') {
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
                      id: 'codex',
                      name: 'Codex',
                      harnessId: 'codex',
                      harnessName: 'Codex',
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
          if (call.kind === 'list_agents') {
            listAgentsStartedResolve()
            await new Promise<void>((resolve) => {
              releaseListAgents = resolve
            })
            return {
              ok: true,
              data: {
                agents: [
                  {
                    id: 'codex',
                    name: 'Codex',
                    harnessId: 'codex',
                    harnessName: 'Codex',
                    status: 'ready',
                    offersFullAccess: true,
                    models: [{ id: 'gpt', name: 'GPT', efforts: null }],
                    efforts: null,
                  },
                ],
                roles: [],
              },
            }
          }
          return {
            ok: true,
            data: { id: 'remote-orphan', status: 'running', projectPath: '/remote/repo' },
          }
        },
      },
    })

    const task = await h.start('remoteFlow')
    await listAgentsStarted
    await h.engine.cancel(task.id)
    releaseListAgents()
    await h.settle()

    expect(remoteCalls).toContain('list_agents')
    expect(remoteCalls).not.toContain('create_session')
    h.engine.close()
  })

  it('#6887: holds engine lock until timed-out/cancelled mergeArrivals settles and avoids false not-committed copy', async () => {
    let activeMerges = 0
    let maxConcurrentMerges = 0
    let slowMergeStartedResolve!: () => void
    const slowMergeStarted = new Promise<void>((resolve) => {
      slowMergeStartedResolve = resolve
    })
    let releaseSlowMerge!: () => void
    let receivedSignal: AbortSignal | undefined
    let secondBranchSlow = true
    let firstBranchResolved = false

    const h = await harness({
      workflows: { parallel: PARALLEL },
      git: {
        abortMerge: async () => {},
        contains: async (_cwd, branch) => firstBranchResolved && branch === 'kettu/task-front',
        merge: async (_cwd, branch, _message, options) => {
          if (branch === 'kettu/task-front') {
            // First branch conflicts on join launch so the second branch stays queued for report().
            return { merged: false, conflicts: ['src/app.ts'], error: null }
          }
          if (branch === 'kettu/task-back' && secondBranchSlow) {
            secondBranchSlow = false
            receivedSignal = options?.signal
            activeMerges++
            maxConcurrentMerges = Math.max(maxConcurrentMerges, activeMerges)
            slowMergeStartedResolve()
            await new Promise<void>((resolve) => {
              releaseSlowMerge = resolve
            })
            activeMerges--
            return { merged: false, conflicts: [], error: 'The command was aborted' }
          }
          activeMerges++
          maxConcurrentMerges = Math.max(maxConcurrentMerges, activeMerges)
          const res = { merged: true, conflicts: [] as string[], error: null }
          activeMerges--
          return res
        },
      },
    })

    const task = await h.start('parallel')
    const split = h.sessionOf(task.id, 'split')
    await h.engine.report(split, done)
    await h.engine.pick(split, [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'a' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'b' },
    ])
    await h.settle()

    await h.engine.report(h.sessionOf(task.id, 'front'), done)
    await h.engine.report(h.sessionOf(task.id, 'back'), done)
    await h.engine.pick(h.sessionOf(task.id, 'back'), [
      { step: 'join', agent: 'claude-code', model: 'opus', effort: null, reason: 'c' },
    ])
    await h.settle()

    const joinSid = h.sessionOf(task.id, 'join')
    firstBranchResolved = true
    const ac = new AbortController()
    const firstReport = h.engine.report(
      joinSid,
      { outcome: 'Pass', note: 'Resolved first conflict', artifactId: null },
      { signal: ac.signal, timeoutMs: 5_000 },
    )
    await slowMergeStarted
    expect(receivedSignal).toBeDefined()
    expect(receivedSignal!.aborted).toBe(false)

    // Abort while mergeArrivals is still running inside the commit stage.
    ac.abort()
    const abortErr = await firstReport.catch((error: unknown) => error)
    expect(abortErr).toBeInstanceOf(ReportAbortError)
    expect(abortErr).toMatchObject({ code: 'cancelled', stage: 'commit' })
    expect((abortErr as Error).message).not.toContain('the report was not committed')
    expect(receivedSignal!.aborted).toBe(true)

    // Retry immediately before the slow git merge exits: it must wait on the engine lock.
    const retryReport = h.engine.report(joinSid, {
      outcome: 'Pass',
      note: 'Retry after abort',
      artifactId: null,
    })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(maxConcurrentMerges).toBe(1)

    releaseSlowMerge()
    const retryResult = await retryReport
    expect(retryResult.accepted).toBe(true)
    expect(maxConcurrentMerges).toBe(1)
    expect(h.engine.get(task.id).status).toBe('done')
    h.engine.close()
  })

  it('#6887: fails committed check when git status fails instead of swallowing error as clean', async () => {
    const h = await harness({
      workflows: { parallel: PARALLEL },
      git: {
        uncommitted: async () => {
          throw new Error('git status: fatal: Unable to create .git/index.lock: File exists.')
        },
      },
    })

    const task = await h.start('parallel')
    const split = h.sessionOf(task.id, 'split')
    const result = await h.engine.report(split, done)
    expect(result.accepted).toBe(false)
    expect(result.checks).toContainEqual(
      expect.objectContaining({
        check: 'committed',
        ok: false,
        detail: expect.stringContaining('.git/index.lock'),
      }),
    )
    expect(h.engine.get(task.id).rounds[0]!.state).toBe('working')
    h.engine.close()
  })

  it('tells where commits are kept also when a part of the worktree stays (#10532)', async () => {
    const kept = [{ repo: '/repo/web', path: '/wt/web', why: 'uncommitted' as const, count: 1 }]
    const saved = [{ repo: '/repo/api', ref: 'refs/kettu/removed/1', count: 1, until: 1 }]
    const h = await harness({
      workflows: { ship: SHIP },
      removeWorktree: async () => ({ removed: false, kept, saved }),
    })
    const task = await h.start('ship')
    await h.engine.cancel(task.id)
    await h.settle()
    const shown = {
      exists: true,
      branchExists: true,
      head: null,
      uncommitted: 1,
      unpushed: 0,
      merged: false,
    }
    expect(await h.engine.removeWorktree(task.id, 'main', shown)).toMatchObject({ kept, saved })
    h.engine.close()
  })

  it('#6887: cleans up worktrees on start failure/close and on cancel of parallel lanes', async () => {
    const removedOnStartFail: { branch: string; mode: string }[] = []
    const hFail = await harness({
      workflows: { ship: SHIP },
      titleTask: async () => {
        throw new Error('title generator failed')
      },
      removeWorktree: async ({ record }, mode) => {
        removedOnStartFail.push({ branch: record.branch, mode })
        return { removed: true }
      },
    })
    await expect(
      hFail.engine.start(
        {
          projectPath: '/repo',
          workflowId: hFail.workflowIds.ship!,
          text: 'Test start failure cleanup',
          agentId: 'claude-code',
          options: { model: 'opus' },
        },
        { sessionId: 'origin-session' },
      ),
    ).rejects.toThrow('title generator failed')
    expect(removedOnStartFail).toEqual([{ branch: 'kettu/task', mode: 'delete' }])
    expect(hFail.engine.list()).toEqual([])
    hFail.engine.close()

    // Closing the engine while start() is creating a worktree must delete the worktree and reject.
    let releaseCloseCreate!: () => void
    let closeCreateStartedResolve!: () => void
    const closeCreateStarted = new Promise<void>((resolve) => {
      closeCreateStartedResolve = resolve
    })
    const removedOnClose: { branch: string; mode: string }[] = []
    const hClose = await harness({
      workflows: { ship: SHIP },
      createWorktree: async (_project, request) => {
        closeCreateStartedResolve()
        await new Promise<void>((resolve) => {
          releaseCloseCreate = resolve
        })
        return {
          path: `/wt/${request.branch ?? 'task'}`,
          branch: request.branch ?? 'kettu/task',
          base: request.base,
          baseOid: 'c0ffee',
        }
      },
      removeWorktree: async ({ record }, mode) => {
        removedOnClose.push({ branch: record.branch, mode })
        return { removed: true }
      },
    })
    const startPromise = hClose.start('ship')
    await closeCreateStarted
    hClose.engine.close()
    releaseCloseCreate()
    await expect(startPromise).rejects.toThrow('Workflow engine is closed')
    expect(removedOnClose).toEqual([{ branch: 'kettu/task', mode: 'delete' }])
    expect(hClose.engine.list()).toEqual([])

    // Cancelling a running task with open parallel lanes must abandon and clean non-main worktrees.
    const removedOnCancel: { branch: string; mode: string }[] = []
    const hCancel = await harness({
      workflows: { parallel: PARALLEL },
      removeWorktree: async ({ record }, mode) => {
        removedOnCancel.push({ branch: record.branch, mode })
        return { removed: true }
      },
    })
    const task = await hCancel.start('parallel')
    const split = hCancel.sessionOf(task.id, 'split')
    await hCancel.engine.report(split, done)
    await hCancel.engine.pick(split, [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'a' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'b' },
    ])
    await hCancel.settle()

    await hCancel.engine.cancel(task.id)
    await hCancel.settle()

    expect(removedOnCancel).toEqual(
      expect.arrayContaining([
        { branch: 'kettu/task-front', mode: 'keep' },
        { branch: 'kettu/task-back', mode: 'keep' },
      ]),
    )
    expect(removedOnCancel.some((item) => item.branch === 'kettu/task')).toBe(false)
    const stored = hCancel.store.get(task.id)!
    expect(
      stored.lanes.filter((lane) => lane.id !== 'main').every((lane) => lane.state === 'removed'),
    ).toBe(true)
    await hCancel.engine.delete(task.id)
    hCancel.engine.close()
  })

  it('#6887: createTaskGit forwards AbortSignal to exec for merge and uncommitted checks', async () => {
    const calls: { args: readonly string[]; signal?: AbortSignal }[] = []
    const ac = new AbortController()
    const git = createTaskGit(async (_file, args, options) => {
      calls.push({ args, signal: options.signal })
      // Git knows who commits.
      if (args[0] === 'var') return { code: 0, stdout: '', stderr: '', failure: null, message: '' }
      if (args[0] === 'merge') {
        ac.abort()
        return {
          code: null,
          stdout: '',
          stderr: '',
          failure: 'killed',
          message: 'The command was aborted',
        }
      }
      return {
        code: 128,
        stdout: '',
        stderr: 'fatal: Unable to create .git/index.lock: File exists.',
        failure: null,
        message: 'exit 128',
      }
    })

    const mergeRes = await git.merge('/wt/task', 'kettu/task-a', 'Merge a', { signal: ac.signal })
    expect(mergeRes.merged).toBe(false)
    expect(mergeRes.conflicts).toEqual([])
    expect(calls.map(({ args }) => args[0])).toEqual(['var', 'var', 'merge'])
    expect(calls.every(({ signal }) => signal === ac.signal)).toBe(true)

    const ac2 = new AbortController()
    await expect(git.uncommitted('/wt/task', { signal: ac2.signal })).rejects.toThrow(
      '.git/index.lock',
    )
    expect(calls[3]!.signal).toBe(ac2.signal)
  })

  it('#7595: sticks remote round and releases concurrency slot when reminder send_session fails or throws', async () => {
    const remoteWorkflow = [
      'format: 1',
      'name: Remote Reminder Flow',
      'steps:',
      '  - id: remote-build',
      '    name: Remote Build',
      '    host: mac-mini',
      '    project: /remote/repo',
      '    prompt: Build remotely.',
      '    outcomes:',
      '      - name: Done',
      '        end: done',
    ].join('\n')
    const localWorkflow = [
      'format: 1',
      'name: Local Queued Flow',
      'steps:',
      '  - id: work',
      '    name: Work',
      '    prompt: Run locally.',
      '    outcomes:',
      '      - name: Done',
      '        end: done',
    ].join('\n')

    const makeRemoteHarness = async (options: {
      onSend: (call: Extract<HostBridgeCall, { kind: 'send_session' }>) => Promise<HostBridgeAnswer>
      callTimeoutMs?: number
    }) => {
      let createCount = 0
      let inspectReply = 'Worked on the task without adding a report block.'
      let inspectTurnAt = 1_000
      const createdIds: string[] = []
      const h = await harness({
        workflows: { remoteFlow: remoteWorkflow, localFlow: localWorkflow },
        agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
        workingLimit: () => 1,
        remote: {
          selfHostId: () => 'host-local',
          selfHostName: () => 'Local',
          ...(options.callTimeoutMs !== undefined ? { callTimeoutMs: options.callTimeoutMs } : {}),
          call: async (call): Promise<HostBridgeAnswer> => {
            if (call.kind === 'list_targets') {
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
                        id: 'codex',
                        name: 'Codex',
                        harnessId: 'codex',
                        harnessName: 'Codex',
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
            if (call.kind === 'list_agents') {
              return {
                ok: true,
                data: {
                  agents: [
                    {
                      id: 'codex',
                      name: 'Codex',
                      harnessId: 'codex',
                      harnessName: 'Codex',
                      status: 'ready',
                      offersFullAccess: true,
                      models: [{ id: 'gpt', name: 'GPT', efforts: null }],
                      efforts: null,
                    },
                  ],
                  roles: [],
                },
              }
            }
            if (call.kind === 'create_session') {
              const id = `remote-s-${++createCount}`
              createdIds.push(id)
              return {
                ok: true,
                data: { id, status: 'running', projectPath: '/remote/repo' },
              }
            }
            if (call.kind === 'inspect_session') {
              return {
                ok: true,
                data: {
                  summary: {
                    id: call.sessionId,
                    status: 'ready',
                    permissionCount: 0,
                    projectPath: '/remote/repo',
                    lastTurn: { reason: 'completed', endedAt: inspectTurnAt },
                  },
                  lastReply: inspectReply,
                },
              }
            }
            if (call.kind === 'send_session') {
              return await options.onSend(call)
            }
            return { ok: true, data: null }
          },
        },
      })
      return {
        h,
        createdIds,
        setInspect: (reply: string, turnAt: number) => {
          inspectReply = reply
          inspectTurnAt = turnAt
        },
      }
    }

    // 1. not_found during reminder -> stuck(session_gone), clears sessionId, frees slot for queued task.
    {
      const { h } = await makeRemoteHarness({
        onSend: async () => ({ ok: false, code: 'not_found', message: 'Session not found' }),
      })
      const remoteTask = await h.start('remoteFlow')
      await h.settle()
      const queuedLocal = await h.start('localFlow')
      await h.settle()
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('queued')

      h.engine.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-mini',
        summary: {
          id: 'remote-s-1',
          status: 'ready',
          permissionCount: 0,
          projectPath: '/remote/repo',
          lastTurn: { reason: 'completed', endedAt: 1_000 },
        } as unknown as SessionSummary,
      })
      await h.settle()

      const stuckRound = h.engine.get(remoteTask.id).rounds[0]!
      expect(stuckRound.state).toBe('stuck')
      expect(stuckRound.sessionId).toBeNull()
      expect(stuckRound.stuck).toEqual({ reason: 'session_gone', detail: null })
      // Concurrency slot was released so the waiting local task launched immediately.
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('working')
      h.engine.close()
    }

    // 2. offline during reminder -> stuck(no_report), keeps sessionId, frees slot, and retry reuses session.
    {
      let sendOnline = false
      const sentTargets: string[] = []
      const { h, setInspect } = await makeRemoteHarness({
        onSend: async (call) => {
          sentTargets.push(call.sessionId)
          if (!sendOnline) {
            return { ok: false, code: 'offline', message: 'Host mac-mini is offline.' }
          }
          return { ok: true, data: { delivered: 'sent' } }
        },
      })
      const remoteTask = await h.start('remoteFlow')
      await h.settle()
      const queuedLocal = await h.start('localFlow')
      await h.settle()
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('queued')

      h.engine.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-mini',
        summary: {
          id: 'remote-s-1',
          status: 'ready',
          permissionCount: 0,
          projectPath: '/remote/repo',
          lastTurn: { reason: 'completed', endedAt: 1_000 },
        } as unknown as SessionSummary,
      })
      await h.settle()

      const stuckRound = h.engine.get(remoteTask.id).rounds[0]!
      expect(stuckRound.state).toBe('stuck')
      expect(stuckRound.sessionId).toBe('remote-s-1')
      expect(stuckRound.stuck).toEqual({
        reason: 'no_report',
        detail: 'Could not reach remote host "mac-mini" (Host mac-mini is offline.).',
      })
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('working')

      // Complete local task, bring remote host back online, and verify Retry reuses remote-s-1.
      await h.engine.report(h.sessionOf(queuedLocal.id, 'work'), done)
      await h.settle()
      sendOnline = true
      await h.engine.retry(remoteTask.id, 'remote-build', 'Please report now')
      await h.settle()
      expect(sentTargets).toEqual(['remote-s-1', 'remote-s-1'])
      expect(h.engine.get(remoteTask.id).rounds[0]!.state).toBe('working')

      setInspect('```kettu-step-report\n{"outcome":"Done","note":"Completed"}\n```', 2_000)
      h.engine.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-mini',
        summary: {
          id: 'remote-s-1',
          status: 'ready',
          permissionCount: 0,
          projectPath: '/remote/repo',
          lastTurn: { reason: 'completed', endedAt: 2_000 },
        } as unknown as SessionSummary,
      })
      await h.settle()
      expect(h.engine.get(remoteTask.id).status).toBe('done')
      h.engine.close()
    }

    // 3. Thrown bridge error during reminder -> stuck(start_failed), frees slot, and retry launches a fresh session.
    {
      const { h, createdIds } = await makeRemoteHarness({
        onSend: async () => {
          throw new Error('Bridge transport crashed')
        },
      })
      const remoteTask = await h.start('remoteFlow')
      await h.settle()
      const queuedLocal = await h.start('localFlow')
      await h.settle()
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('queued')

      h.engine.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-mini',
        summary: {
          id: 'remote-s-1',
          status: 'ready',
          permissionCount: 0,
          projectPath: '/remote/repo',
          lastTurn: { reason: 'completed', endedAt: 1_000 },
        } as unknown as SessionSummary,
      })
      await h.settle()

      const stuckRound = h.engine.get(remoteTask.id).rounds[0]!
      expect(stuckRound.state).toBe('stuck')
      expect(stuckRound.stuck).toEqual({
        reason: 'start_failed',
        detail: 'Bridge transport crashed',
      })
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('working')

      await h.engine.report(h.sessionOf(queuedLocal.id, 'work'), done)
      await h.settle()
      await h.engine.retry(remoteTask.id, 'remote-build', 'Start fresh')
      await h.settle()
      expect(createdIds).toEqual(['remote-s-1', 'remote-s-2'])
      expect(h.engine.get(remoteTask.id).rounds[1]!.state).toBe('working')
      expect(h.engine.get(remoteTask.id).rounds[1]!.sessionId).toBe('remote-s-2')
      h.engine.close()
    }

    // 4. Bridge timeout during reminder -> stuck(no_report) with timeout detail and slot released.
    {
      const { h } = await makeRemoteHarness({
        callTimeoutMs: 25,
        onSend: async () => await new Promise<HostBridgeAnswer>(() => {}),
      })
      const remoteTask = await h.start('remoteFlow')
      await h.settle()
      const queuedLocal = await h.start('localFlow')
      await h.settle()
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('queued')

      h.engine.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-mini',
        summary: {
          id: 'remote-s-1',
          status: 'ready',
          permissionCount: 0,
          projectPath: '/remote/repo',
          lastTurn: { reason: 'completed', endedAt: 1_000 },
        } as unknown as SessionSummary,
      })
      await new Promise((resolve) => setTimeout(resolve, 60))
      await h.settle()

      const stuckRound = h.engine.get(remoteTask.id).rounds[0]!
      expect(stuckRound.state).toBe('stuck')
      expect(stuckRound.stuck?.reason).toBe('no_report')
      expect(stuckRound.stuck?.detail).toContain('timed out')
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('working')
      h.engine.close()
    }

    // 5. A computer that takes no such messages -> stuck(start_failed) with its reason, both for a
    // reminder and for a step that goes on in its session.
    {
      const message = 'Update Kettu on mac-mini to 0.1.43 or later, then try again.'
      const { h, createdIds, setInspect } = await makeRemoteHarness({
        onSend: async () => ({ ok: false, code: 'failed', message }),
      })
      const ended = (sessionId: string, endedAt: number) =>
        h.engine.onRemoteEvent({
          kind: 'session_update',
          hostId: 'host-mini',
          summary: {
            id: sessionId,
            status: 'ready',
            permissionCount: 0,
            projectPath: '/remote/repo',
            lastTurn: { reason: 'completed', endedAt },
          } as unknown as SessionSummary,
        })
      const task = await h.start('remoteFlow')
      await h.settle()
      ended('remote-s-1', 1_000)
      await h.settle()
      const refused = { state: 'stuck', stuck: { reason: 'start_failed', detail: message } }
      expect(h.engine.get(task.id).rounds.at(-1)).toMatchObject(refused)

      const { id } = await h.start('remoteFlow')
      await h.settle()
      expect(createdIds).toHaveLength(2)
      setInspect('```kettu-step-report\n{"outcome":"Done","note":"Completed"}\n```', 2_000)
      ended('remote-s-2', 2_000)
      await h.settle()
      expect(h.engine.get(id).status).toBe('done')
      await h.engine.retriggerStep(id, { stepId: 'remote-build' })
      await h.settle()
      expect(h.engine.get(id).rounds.at(-1)).toMatchObject(refused)
      expect(createdIds).toHaveLength(2)
      h.engine.close()
    }
  })

  it('#7595: converges remote round to stuck and releases slot on send failure across retry, breaker, reopen, clearAsking, ignorePlanLimits, and note', async () => {
    const remoteWorkflow = [
      'format: 1',
      'name: Remote Recovery Flow',
      'steps:',
      '  - id: remote-build',
      '    name: Remote Build',
      '    host: mac-mini',
      '    project: /remote/repo',
      '    prompt: Build remotely.',
      '    outcomes:',
      '      - name: Done',
      '        end: done',
    ].join('\n')
    const localWorkflow = [
      'format: 1',
      'name: Local Queued Flow',
      'steps:',
      '  - id: work',
      '    name: Work',
      '    prompt: Run locally.',
      '    outcomes:',
      '      - name: Done',
      '        end: done',
    ].join('\n')

    const makeHarnessWithRemote = async (
      onSend: (
        call: Extract<HostBridgeCall, { kind: 'send_session' }>,
      ) => Promise<HostBridgeAnswer>,
      extra: {
        now?: () => number
        stored?: TaskRecord[]
        inspectReply?: string
        inspectError?: string
      } = {},
    ) => {
      const h = await harness({
        workflows: { remoteFlow: remoteWorkflow, localFlow: localWorkflow },
        agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
        workingLimit: () => 1,
        ...(extra.now ? { now: extra.now } : {}),
        ...(extra.stored ? { stored: extra.stored } : {}),
        remote: {
          selfHostId: () => 'host-local',
          selfHostName: () => 'Local',
          call: async (call): Promise<HostBridgeAnswer> => {
            if (call.kind === 'list_targets') {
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
                        id: 'codex',
                        name: 'Codex',
                        harnessId: 'codex',
                        harnessName: 'Codex',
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
            if (call.kind === 'list_agents') {
              return {
                ok: true,
                data: {
                  agents: [
                    {
                      id: 'codex',
                      name: 'Codex',
                      harnessId: 'codex',
                      harnessName: 'Codex',
                      status: 'ready',
                      offersFullAccess: true,
                      models: [{ id: 'gpt', name: 'GPT', efforts: null }],
                      efforts: null,
                    },
                  ],
                  roles: [],
                },
              }
            }
            if (call.kind === 'create_session') {
              return {
                ok: true,
                data: { id: 'remote-s-1', status: 'running', projectPath: '/remote/repo' },
              }
            }
            if (call.kind === 'inspect_session') {
              return {
                ok: true,
                data: {
                  summary: {
                    id: call.sessionId,
                    status: 'ready',
                    permissionCount: 0,
                    projectPath: '/remote/repo',
                    lastTurn: extra.inspectError
                      ? { reason: 'failed', endedAt: 2_000, error: extra.inspectError }
                      : { reason: 'completed', endedAt: 2_000 },
                  },
                  lastReply:
                    extra.inspectReply ??
                    '```kettu-step-report\n{"outcome":"Done","note":"Finished"}\n```',
                },
              }
            }
            if (call.kind === 'send_session') {
              return await onSend(call)
            }
            return { ok: true, data: null }
          },
        },
      })
      return h
    }

    // 0. A remote turn that failed waits with its error, and no reminder is sent.
    {
      const sends: string[] = []
      const h = await makeHarnessWithRemote(
        async (call) => {
          sends.push(call.sessionId)
          return { ok: true, data: null }
        },
        { inspectReply: 'No report block here', inspectError: '429 Too Many Requests' },
      )
      const remoteTask = await h.start('remoteFlow')
      await h.settle()
      h.engine.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-mini',
        summary: {
          id: 'remote-s-1',
          status: 'ready',
          permissionCount: 0,
          projectPath: '/remote/repo',
          lastTurn: { reason: 'failed', endedAt: 2_000, error: '429 Too Many Requests' },
        } as unknown as SessionSummary,
      })
      await h.settle()
      expect(h.engine.get(remoteTask.id).rounds[0]!.stuck).toEqual({
        reason: 'no_report',
        detail: '429 Too Many Requests',
      })
      expect(sends).toEqual([])
      h.engine.close()
    }

    // 1. retry() on stuck(no_report) remote round when send_session returns conflict.
    {
      let sendResult: HostBridgeAnswer = { ok: false, code: 'offline', message: 'Host down' }
      const h = await makeHarnessWithRemote(async () => sendResult, {
        inspectReply: 'No report block here',
      })
      const remoteTask = await h.start('remoteFlow')
      await h.settle()
      // Move round into stuck(no_report) via cancelled remote turn.
      h.engine.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-mini',
        summary: {
          id: 'remote-s-1',
          status: 'ready',
          permissionCount: 0,
          projectPath: '/remote/repo',
          lastTurn: { reason: 'cancelled', endedAt: 1_000 },
        } as unknown as SessionSummary,
      })
      await h.settle()
      expect(h.engine.get(remoteTask.id).rounds[0]!.state).toBe('stuck')

      sendResult = { ok: false, code: 'conflict', message: 'Remote session is in failed status' }
      const queuedLocal = await h.start('localFlow')
      await h.settle()
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('working')
      await h.engine.report(h.sessionOf(queuedLocal.id, 'work'), done)
      await h.settle()

      await h.engine.retry(remoteTask.id, 'remote-build', 'Try again')
      const queuedLocal2 = await h.start('localFlow')
      await h.settle()
      const round = h.engine.get(remoteTask.id).rounds[0]!
      expect(round.state).toBe('stuck')
      expect(round.stuck).toEqual({
        reason: 'start_failed',
        detail: 'Remote session is in failed status',
      })
      expect(h.engine.get(queuedLocal2.id).rounds[0]!.state).toBe('working')
      h.engine.close()
    }

    // 2. extendCircuitBreaker() on paused remote round when send_session returns not_found.
    {
      let nowMs = 1_000_000
      const h = await makeHarnessWithRemote(
        async () => ({ ok: false, code: 'not_found', message: 'Session deleted while paused' }),
        { now: () => nowMs },
      )
      const remoteTask = await h.engine.start({
        projectPath: '/repo',
        workflowId: h.workflowIds.remoteFlow!,
        text: 'Breaker test',
        agentId: 'claude-code',
        options: { model: 'opus' },
        maxRounds: 5,
        maxDurationMinutes: 10,
      })
      await h.settle()
      expect(h.engine.get(remoteTask.id).rounds[0]!.state).toBe('working')

      // Advance past maxDurationMinutes and trigger circuit breaker check while remote step is working.
      nowMs += 10 * 60_000
      h.engine.checkCircuitBreakers()
      await h.settle()
      const localTask = await h.start('localFlow')
      await h.settle()
      expect(h.engine.get(remoteTask.id).circuitBreaker?.tripped?.kind).toBe('max_duration')
      expect(h.engine.get(remoteTask.id).rounds[0]!.pausedByCircuitBreaker).toBe(true)
      expect(h.engine.get(localTask.id).rounds[0]!.state).toBe('working')

      // Finish local task, extend breaker (send_session fails not_found), verify round sticks and slot frees.
      await h.engine.report(h.sessionOf(localTask.id, 'work'), done)
      await h.settle()
      await h.engine.extendCircuitBreaker(remoteTask.id, { addDurationMinutes: 10 })
      await h.settle()
      const round = h.engine.get(remoteTask.id).rounds[0]!
      expect(round.state).toBe('stuck')
      expect(round.sessionId).toBeNull()
      expect(round.stuck).toEqual({ reason: 'session_gone', detail: null })

      const nextLocal = await h.start('localFlow')
      await h.settle()
      expect(h.engine.get(nextLocal.id).rounds[0]!.state).toBe('working')
      h.engine.close()
    }

    // 2b. A failed turn that also asks keeps its error; the note on a paused question answers it.
    {
      let nowMs = 1_000_000
      const sends: string[] = []
      const extra: { now: () => number; inspectReply: string; inspectError?: string } = {
        now: () => nowMs,
        inspectReply: '```kettu-step-report\n{"waiting_for_user":"May I publish 1.2?"}\n```',
        inspectError: '429 Too Many Requests',
      }
      const h = await makeHarnessWithRemote(async (call) => {
        sends.push(call.text)
        return { ok: true, data: null }
      }, extra)
      const { id } = await h.engine.start({
        projectPath: '/repo',
        workflowId: h.workflowIds.remoteFlow!,
        text: 'Breaker test',
        agentId: 'claude-code',
        options: { model: 'opus' },
        maxDurationMinutes: 10,
      })
      await h.settle()
      const turnEnds = async (endedAt: number) => {
        h.engine.onRemoteEvent({
          kind: 'session_update',
          hostId: 'host-mini',
          summary: {
            id: 'remote-s-1',
            status: 'ready',
            permissionCount: 0,
            projectPath: '/remote/repo',
            lastTurn: { reason: 'completed', endedAt },
          } as unknown as SessionSummary,
        })
        await h.settle()
      }
      await turnEnds(1_500)
      expect(h.engine.get(id).rounds[0]!.stuck?.detail).toBe('429 Too Many Requests')

      delete extra.inspectError
      await h.engine.retry(id, 'remote-build', null)
      await turnEnds(2_000)
      expect(h.engine.get(id).rounds[0]!.question).toBe('May I publish 1.2?')
      nowMs += 10 * 60_000
      h.engine.checkCircuitBreakers()
      await h.settle()
      sends.length = 0
      await h.engine.extendCircuitBreaker(id, { note: 'Yes, publish it.' })
      await h.settle()
      expect(sends).toEqual([expect.stringContaining('Yes, publish it.')])
      expect(h.engine.get(id).rounds[0]!.question).toBeUndefined()
      extra.inspectReply = '```kettu-step-report\n{"outcome":"Done","note":"Finished"}\n```'
      await turnEnds(3_000)
      expect(h.engine.get(id).status).toBe('done')
      h.engine.close()
    }

    // 3. reopenRound() on working remote round when send_session returns offline.
    {
      const h = await makeHarnessWithRemote(async () => ({
        ok: false,
        code: 'offline',
        message: 'Peer disconnected',
      }))
      const remoteTask = await h.start('remoteFlow')
      await h.settle()
      const roundId = h.engine.get(remoteTask.id).rounds[0]!.id
      const queuedLocal = await h.start('localFlow')
      await h.settle()
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('queued')

      await h.engine.reopenRound(remoteTask.id, roundId, 'Please continue')
      await h.settle()
      const round = h.engine.get(remoteTask.id).rounds[0]!
      expect(round.state).toBe('stuck')
      expect(round.stuck).toEqual({
        reason: 'no_report',
        detail: 'Could not reach remote host "mac-mini" (Peer disconnected).',
      })
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('working')
      h.engine.close()
    }

    // 4. clearAsking() on asking remote round when send_session fails.
    {
      const h = await makeHarnessWithRemote(async () => ({
        ok: false,
        code: 'failed',
        message: 'Permission prompt could not be cleared remotely',
      }))
      const remoteTask = await h.start('remoteFlow')
      await h.settle()
      const roundId = h.engine.get(remoteTask.id).rounds[0]!.id
      const queuedLocal = await h.start('localFlow')
      await h.settle()

      h.engine.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-mini',
        summary: {
          id: 'remote-s-1',
          status: 'awaiting_permission',
          permissionCount: 1,
          projectPath: '/remote/repo',
        } as unknown as SessionSummary,
      })
      await h.settle()
      expect(h.engine.get(remoteTask.id).rounds[0]!.asking).toBe(true)

      await h.engine.clearAsking(remoteTask.id, roundId)
      await h.settle()
      const round = h.engine.get(remoteTask.id).rounds[0]!
      expect(round.state).toBe('stuck')
      expect(round.asking).toBe(false)
      expect(round.stuck).toEqual({
        reason: 'start_failed',
        detail: 'Permission prompt could not be cleared remotely',
      })
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('working')
      h.engine.close()
    }

    // 5. ignorePlanLimits() and retry() on limited remote rounds when send_session returns offline.
    {
      const seedH = await makeHarnessWithRemote(async () => ({ ok: true, data: null }))
      const seedTask = await seedH.start('remoteFlow')
      await seedH.settle()
      const persisted = structuredClone(seedH.store.get(seedTask.id)!)
      persisted.id = 'persisted-limited-remote-task'
      persisted.rounds[0]!.limited = {
        kind: 'limit',
        agentId: 'codex',
        resetsAt: 61_000,
      }
      seedH.engine.close()

      const h = await makeHarnessWithRemote(
        async () => ({ ok: false, code: 'offline', message: 'Host unreachable' }),
        { stored: [persisted] },
      )
      const queuedLocal = await h.start('localFlow')
      await h.settle()
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('queued')

      await h.engine.ignorePlanLimits(persisted.id, 'remote-build', 'Continue anyway')
      await h.settle()
      const round = h.engine.get(persisted.id).rounds[0]!
      expect(round.state).toBe('stuck')
      expect(round.stuck).toEqual({
        reason: 'no_report',
        detail: 'Could not reach remote host "mac-mini" (Host unreachable).',
      })
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('working')
      h.engine.close()

      const persistedForRetry = structuredClone(persisted)
      persistedForRetry.id = 'persisted-held-remote-task'
      const hRetry = await makeHarnessWithRemote(
        async () => ({ ok: false, code: 'not_found', message: 'Held remote session gone' }),
        { stored: [persistedForRetry] },
      )
      const queuedLocal2 = await hRetry.start('localFlow')
      await hRetry.settle()
      expect(hRetry.engine.get(queuedLocal2.id).rounds[0]!.state).toBe('queued')

      await hRetry.engine.retry(persistedForRetry.id, 'remote-build', 'Resume held remote step')
      await hRetry.settle()
      const retriedRound = hRetry.engine.get(persistedForRetry.id).rounds[0]!
      expect(retriedRound.state).toBe('stuck')
      expect(retriedRound.sessionId).toBeNull()
      expect(retriedRound.stuck).toEqual({ reason: 'session_gone', detail: null })
      expect(hRetry.engine.get(queuedLocal2.id).rounds[0]!.state).toBe('working')
      hRetry.engine.close()
    }

    // 6. note() on running remote round: transient offline does not disrupt running step, while not_found cleans up session_gone.
    {
      let noteAnswer: HostBridgeAnswer = { ok: false, code: 'offline', message: 'Transient blip' }
      const h = await makeHarnessWithRemote(async () => noteAnswer)
      const remoteTask = await h.start('remoteFlow')
      await h.settle()

      await h.engine.note(remoteTask.id, 'Heads up: keep exports stable')
      await h.settle()
      expect(h.engine.get(remoteTask.id).rounds[0]!.state).toBe('working')

      const queuedLocal = await h.start('localFlow')
      await h.settle()
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('queued')

      noteAnswer = { ok: false, code: 'not_found', message: 'Session vanished' }
      await h.engine.note(remoteTask.id, 'Second note')
      await h.settle()
      const round = h.engine.get(remoteTask.id).rounds[0]!
      expect(round.state).toBe('stuck')
      expect(round.sessionId).toBeNull()
      expect(round.stuck).toEqual({ reason: 'session_gone', detail: null })
      expect(h.engine.get(queuedLocal.id).rounds[0]!.state).toBe('working')
      h.engine.close()
    }
  })

  it('#7595: ignores superseded send failures and offline timeouts after remote activity already began', async () => {
    const remoteWorkflow = [
      'format: 1',
      'name: Remote Race Flow',
      'steps:',
      '  - id: remote-build',
      '    name: Remote Build',
      '    host: mac-mini',
      '    project: /remote/repo',
      '    prompt: Build remotely.',
      '    outcomes:',
      '      - name: Done',
      '        end: done',
    ].join('\n')

    const pendingSends: Array<(answer: HostBridgeAnswer) => void> = []
    const h = await harness({
      workflows: { remoteFlow: remoteWorkflow },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
      remote: {
        selfHostId: () => 'host-local',
        selfHostName: () => 'Local',
        call: async (call): Promise<HostBridgeAnswer> => {
          if (call.kind === 'list_targets') {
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
                      id: 'codex',
                      name: 'Codex',
                      harnessId: 'codex',
                      harnessName: 'Codex',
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
          if (call.kind === 'list_agents') {
            return {
              ok: true,
              data: {
                agents: [
                  {
                    id: 'codex',
                    name: 'Codex',
                    harnessId: 'codex',
                    harnessName: 'Codex',
                    status: 'ready',
                    offersFullAccess: true,
                    models: [{ id: 'gpt', name: 'GPT', efforts: null }],
                    efforts: null,
                  },
                ],
                roles: [],
              },
            }
          }
          if (call.kind === 'create_session') {
            return {
              ok: true,
              data: { id: 'remote-s-1', status: 'running', projectPath: '/remote/repo' },
            }
          }
          if (call.kind === 'send_session') {
            return await new Promise<HostBridgeAnswer>((resolve) => {
              pendingSends.push(resolve)
            })
          }
          return { ok: true, data: null }
        },
      },
    })

    const task = await h.start('remoteFlow')
    await h.settle()
    const roundId = h.engine.get(task.id).rounds[0]!.id

    // Call 1 (clearAsking) is slow and will fail; Call 2 (reopenRound) supersedes it and succeeds.
    await h.engine.clearAsking(task.id, roundId)
    await h.engine.reopenRound(task.id, roundId, 'Second attempt')
    expect(pendingSends).toHaveLength(2)

    pendingSends[1]!({ ok: true, data: { delivered: 'sent' } })
    pendingSends[0]!({ ok: false, code: 'failed', message: 'Stale call 1 failed' })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]!.state).toBe('working')

    // Call 3 times out with offline AFTER remote host already reported status: 'running' (sawActive).
    await h.engine.reopenRound(task.id, roundId, 'Third attempt')
    expect(pendingSends).toHaveLength(3)
    h.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: {
        id: 'remote-s-1',
        status: 'running',
        permissionCount: 0,
        projectPath: '/remote/repo',
      } as unknown as SessionSummary,
    })
    await h.settle()
    pendingSends[2]!({ ok: false, code: 'offline', message: 'RPC ack timed out' })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]!.state).toBe('working')

    // Closing the engine while send_session is in flight must not stick or mutate the round.
    await h.engine.reopenRound(task.id, roundId, 'Fourth attempt before close')
    expect(pendingSends).toHaveLength(4)
    h.engine.close()
    pendingSends[3]!({ ok: false, code: 'not_found', message: 'Late error after close' })
    await h.settle()
    expect(h.store.get(task.id)!.rounds[0]!.state).toBe('working')
  })
})

describe('remote step explicit project guard (#7756)', () => {
  function makeRemoteTarget(projects: { path: string; name: string }[]) {
    return {
      hostId: 'host-mini',
      name: 'mac-mini',
      platform: 'darwin' as const,
      online: true,
      self: false,
      projects,
      agents: [
        {
          id: 'codex' as const,
          name: 'Codex',
          harnessId: 'codex' as const,
          harnessName: 'Codex',
          ready: true,
          status: 'ready' as const,
          mcp: true,
        },
      ],
      load: null,
    }
  }

  function makeRemoteBridge(
    getProjects: () => { path: string; name: string }[],
    calls: HostBridgeCall[],
  ) {
    return {
      selfHostId: () => 'host-local',
      selfHostName: () => 'Local',
      call: async (call: HostBridgeCall): Promise<HostBridgeAnswer> => {
        calls.push(call)
        if (call.kind === 'list_targets') {
          return { ok: true, data: [makeRemoteTarget(getProjects())] }
        }
        if (call.kind === 'list_agents') {
          return {
            ok: true,
            data: {
              agents: [
                {
                  id: 'codex',
                  name: 'Codex',
                  harnessId: 'codex',
                  harnessName: 'Codex',
                  status: 'ready',
                  offersFullAccess: true,
                  models: [{ id: 'gpt', name: 'GPT', efforts: null }],
                  efforts: null,
                },
              ],
              roles: [],
            },
          }
        }
        if (call.kind === 'create_session') {
          return {
            ok: true,
            data: {
              id: `remote-s-${calls.length}`,
              status: 'running',
              projectPath: call.params.projectPath ?? '/remote/default',
            },
          }
        }
        return { ok: true, data: null }
      },
    }
  }

  it('blocks with project_unknown instead of falling back to a same-name remote repo, persists cleanly, and recovers on retry', async () => {
    const workflow = [
      'format: 1',
      'name: Explicit remote project',
      'steps:',
      '  - id: build',
      '    name: Build',
      '    by: agent',
      '    host: mac-mini',
      '    project: ios-app',
      '    prompt: Build the iOS repo remotely',
      '    outcomes:',
      '      - name: Done',
      '        end: done',
    ].join('\n')

    const calls: HostBridgeCall[] = []
    let remoteProjects = [{ path: '/remote/repo', name: 'repo' }]

    const h = await harness({
      workflows: { explicitRemote: workflow },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
      projectPath: '/local/repo',
      remote: makeRemoteBridge(() => remoteProjects, calls),
    })

    const task = await h.start('explicitRemote')
    await h.settle()

    const view = h.engine.get(task.id)
    expect(view.rounds).toEqual([])
    expect(calls.some((call) => call.kind === 'create_session')).toBe(false)
    expect(view.waiting).toHaveLength(1)
    expect(view.waiting[0]?.blocked).toEqual({
      kind: 'project_unknown',
      host: 'mac-mini',
      project: 'ios-app',
    })
    expect(view.needs).toContainEqual({
      kind: 'blocked',
      stepId: 'build',
      reason: { kind: 'project_unknown', host: 'mac-mini', project: 'ios-app' },
    })
    expect(view.steps.find((s) => s.id === 'build')?.state).toBe('needs_you')

    // Persisted record must pass model validation so restarts preserve the blocked state.
    const persisted = h.store.get(task.id)
    expect(taskRecordOf(structuredClone(persisted))).not.toBeNull()

    // Register the expected project on the remote host and retry: engine refreshes targets and dispatches there.
    remoteProjects = [
      { path: '/remote/repo', name: 'repo' },
      { path: '/remote/mobile/ios-app', name: 'ios-app' },
    ]
    await h.engine.retry(task.id, 'build', null)
    await h.settle()

    const createCall = calls.find(
      (call): call is Extract<HostBridgeCall, { kind: 'create_session' }> =>
        call.kind === 'create_session',
    )
    expect(createCall).toBeDefined()
    expect(createCall!.params.projectPath).toBe('/remote/mobile/ios-app')
    expect(h.engine.get(task.id).waiting).toEqual([])
  })

  it('blocks when a task pin specifies an unmatched remote project even if a same-name remote repo exists', async () => {
    const workflow = [
      'format: 1',
      'name: Pinned remote project',
      'steps:',
      '  - id: build',
      '    name: Build',
      '    by: agent',
      '    host: mac-mini',
      '    prompt: Build remotely',
      '    outcomes:',
      '      - name: Done',
      '        end: done',
    ].join('\n')

    const calls: HostBridgeCall[] = []
    const h = await harness({
      workflows: { pinnedRemote: workflow },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
      projectPath: '/local/repo',
      remote: makeRemoteBridge(() => [{ path: '/remote/repo', name: 'repo' }], calls),
    })

    const [wf] = await h.library.list()
    const task = await h.engine.start({
      projectPath: '/local/repo',
      workflowId: wf!.id,
      text: 'Build with explicit pin project',
      pace: 'balanced',
      agentId: 'codex',
      options: { model: 'gpt' },
      pins: {
        build: {
          agentId: 'codex',
          model: 'gpt',
          effort: null,
          host: 'mac-mini',
          project: 'missing-pin-project',
        },
      },
    })
    await h.settle()

    expect(calls.some((call) => call.kind === 'create_session')).toBe(false)
    expect(h.engine.get(task.id).waiting[0]?.blocked).toEqual({
      kind: 'project_unknown',
      host: 'mac-mini',
      project: 'missing-pin-project',
    })
  })

  it('preserves explicit project matches, absolute paths, and omitted-project fallback behavior', async () => {
    const byNameWorkflow = [
      'format: 1',
      'name: Explicit name remote project',
      'steps:',
      '  - id: run',
      '    name: Run',
      '    by: agent',
      '    host: mac-mini',
      '    project: ios-app',
      '    prompt: Build iOS',
      '    outcomes:',
      '      - name: Done',
      '        end: done',
    ].join('\n')
    const absWorkflow = [
      'format: 1',
      'name: Abs remote project',
      'steps:',
      '  - id: run',
      '    name: Run',
      '    by: agent',
      '    host: mac-mini',
      '    project: /srv/custom-path',
      '    prompt: Run on explicit abs path',
      '    outcomes:',
      '      - name: Done',
      '        end: done',
    ].join('\n')
    const omittedWorkflow = [
      'format: 1',
      'name: Omitted remote project',
      'steps:',
      '  - id: run',
      '    name: Run',
      '    by: agent',
      '    host: mac-mini',
      '    prompt: Run with omitted project',
      '    outcomes:',
      '      - name: Done',
      '        end: done',
    ].join('\n')

    const calls: HostBridgeCall[] = []
    let remoteProjects = [
      { path: '/remote/repo', name: 'repo' },
      { path: '/remote/mobile/ios-app', name: 'ios-app' },
    ]
    const h = await harness({
      workflows: {
        byNameRemote: byNameWorkflow,
        absRemote: absWorkflow,
        omittedRemote: omittedWorkflow,
      },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
      projectPath: '/local/repo',
      remote: makeRemoteBridge(() => remoteProjects, calls),
    })

    const t1 = await h.start('byNameRemote')
    await h.settle()
    const t2 = await h.start('absRemote')
    await h.settle()
    const t3 = await h.start('omittedRemote')
    await h.settle()

    // When project is omitted and remote has no matching basename, projectPath stays null.
    remoteProjects = [{ path: '/remote/other', name: 'other' }]
    const hNoMatch = await harness({
      workflows: { omittedRemote: omittedWorkflow },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
      projectPath: '/local/repo',
      remote: makeRemoteBridge(() => remoteProjects, calls),
    })
    const t4 = await hNoMatch.start('omittedRemote')
    await hNoMatch.settle()

    const createPaths = calls
      .filter(
        (call): call is Extract<HostBridgeCall, { kind: 'create_session' }> =>
          call.kind === 'create_session',
      )
      .map((call) => call.params.projectPath)

    expect(createPaths).toEqual([
      '/remote/mobile/ios-app',
      '/srv/custom-path',
      '/remote/repo',
      null,
    ])
    expect(h.engine.get(t1.id).waiting).toEqual([])
    expect(h.engine.get(t2.id).waiting).toEqual([])
    expect(h.engine.get(t3.id).waiting).toEqual([])
    expect(hNoMatch.engine.get(t4.id).waiting).toEqual([])
  })

  it('#7074: resolves uploaded attachmentId to readable host files in both triggerInput and retriggerStep, enforces boundaries, and forwards text to remote steps', async () => {
    const userDataPath = mkdtempSync(path.join(os.tmpdir(), 'kettu-7074-attachments-'))
    dirs.push(userDataPath)
    const attachmentStore = new Attachments({ userDataPath, log: () => {} })
    await attachmentStore.load()
    const taskAttachments: NonNullable<TaskEngineDeps['attachments']> = {
      materialize: (id) => materializeStepAttachment(attachmentStore, id),
      release: (ids) => attachmentStore.release(ids),
      readRemoteText: (att, maxBytes) =>
        readMaterializedAttachmentText(attachmentStore, att, maxBytes),
    }

    const uploadText = async (name: string, text: string) => {
      const encoded = new TextEncoder().encode(text)
      return attachmentStore.add(
        {
          name,
          mimeType: 'text/plain',
          bytes: encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength),
        },
        null,
      )
    }

    // 1. Local workflow: input step (allow_attachments: true) -> agent step, plus retriggerStep.
    const LOCAL_FLOW = `format: 2
name: Attachment Check
steps:
  - id: brief
    name: Brief
    mode: input
    prompt: Attach brief.txt
    input:
      allow_attachments: true
      required: true
    next: work
  - id: work
    name: Work
    mode: auto
    prompt: Read attached materials.
    next: done
`
    const h = await harness({
      workflows: { local: LOCAL_FLOW },
      attachments: taskAttachments,
    })
    const task = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.local!,
      text: 'Verify uploaded step attachments',
      agentId: 'claude-code',
      options: { model: 'opus' },
    })

    // Unknown/forged attachmentId fails without advancing the input round.
    await expect(
      h.engine.triggerInput(task.id, {
        stepId: 'brief',
        attachments: [{ kind: 'file', name: 'brief.txt', attachmentId: 'forged-id' }],
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
    expect(h.engine.get(task.id).rounds[0]!.state).toBe('person')

    // Valid uploaded attachmentId in triggerInput materializes a durable host file readable by the next step.
    const inputMarker = 'KETTU_7074_INPUT_UNIQUE_MARKER'
    const inputAtt = await uploadText('brief.txt', inputMarker)
    const afterInput = await h.engine.triggerInput(task.id, {
      stepId: 'brief',
      attachments: [
        {
          kind: 'file',
          name: 'brief.txt',
          mimeType: 'text/plain',
          path: '/spoofed/should-be-ignored.txt',
          attachmentId: inputAtt.id,
        },
      ],
    })
    await h.settle()
    const storedInputAtt = afterInput.rounds[0]!.userInput!.attachments![0]!
    expect(storedInputAtt.attachmentId).toBe(inputAtt.id)
    expect(storedInputAtt.path).toBeDefined()
    expect(storedInputAtt.path).not.toBe('/spoofed/should-be-ignored.txt')
    expect(storedInputAtt.path!.startsWith(attachmentStore.sentFolder)).toBe(true)
    expect(readFileSync(storedInputAtt.path!, 'utf8')).toBe(inputMarker)
    // Draft record was released after commit, while durable sent copy stays readable.
    expect(() => attachmentStore.get(inputAtt.id)).toThrow()
    expect(h.created).toHaveLength(1)
    expect(h.created[0]!.prompt).toContain(`- [file] brief.txt (\`${storedInputAtt.path}\`)`)

    // Finish step 2, then test retriggerStep with forged id (must not reopen task) and valid uploaded file.
    const workSession = h.sessionOf(task.id, 'work')
    await h.engine.report(workSession, { outcome: 'Done', note: 'initial pass', artifactId: null })
    await h.settle()
    expect(h.engine.get(task.id).status).toBe('done')

    await expect(
      h.engine.retriggerStep(task.id, {
        stepId: 'work',
        attachments: [{ kind: 'file', name: 'bad.txt', attachmentId: 'missing-retrigger-id' }],
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
    expect(h.engine.get(task.id).status).toBe('done')

    const retriggerMarker = 'KETTU_7074_RETRIGGER_UNIQUE_MARKER'
    const retriggerAtt = await uploadText('retrigger-brief.txt', retriggerMarker)
    await h.engine.retriggerStep(task.id, {
      stepId: 'work',
      attachments: [
        {
          kind: 'file',
          name: 'retrigger-brief.txt',
          mimeType: 'text/plain',
          attachmentId: retriggerAtt.id,
        },
      ],
    })
    await h.settle()
    const workRound2 = h.engine.get(task.id).rounds.findLast((r) => r.stepId === 'work')!
    const storedRetriggerAtt = workRound2.userInput!.attachments![0]!
    expect(storedRetriggerAtt.attachmentId).toBe(retriggerAtt.id)
    expect(storedRetriggerAtt.path!.startsWith(attachmentStore.sentFolder)).toBe(true)
    expect(readFileSync(storedRetriggerAtt.path!, 'utf8')).toBe(retriggerMarker)
    expect(
      h.sent.some((msg) =>
        msg.text.includes(`- [file] retrigger-brief.txt (\`${storedRetriggerAtt.path}\`)`),
      ),
    ).toBe(true)
    h.engine.close()

    // 2. Input step with allow_attachments: false rejects attachments.
    const NO_ATTACH_FLOW = `format: 2
name: No Attach
steps:
  - id: brief
    name: Brief
    mode: input
    prompt: Text only
    input:
      allow_attachments: false
      required: true
    next: done
`
    const hNoAttach = await harness({
      workflows: { noAttach: NO_ATTACH_FLOW },
      attachments: taskAttachments,
    })
    const noAttachTask = await hNoAttach.engine.start({
      projectPath: '/repo',
      workflowId: hNoAttach.workflowIds.noAttach!,
      text: 'Disallow attachments',
      agentId: 'claude-code',
      options: { model: 'opus' },
    })
    const blockedAtt = await uploadText('blocked.txt', 'NOPE')
    await expect(
      hNoAttach.engine.triggerInput(noAttachTask.id, {
        stepId: 'brief',
        attachments: [{ kind: 'file', name: 'blocked.txt', attachmentId: blockedAtt.id }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    // Rejected before consuming the attachment.
    expect(attachmentStore.get(blockedAtt.id)).toBeDefined()
    await attachmentStore.release([blockedAtt.id])
    hNoAttach.engine.close()

    // 3. Cross-host remote step receives inline UTF-8 content for both triggerInput and retriggerStep.
    const REMOTE_FLOW = `format: 2
name: Remote Attachment Flow
steps:
  - id: brief
    name: Brief
    mode: input
    prompt: Attach brief.txt
    input:
      allow_attachments: true
      required: true
    next: worker
  - id: worker
    name: Worker
    mode: auto
    prompt: Inspect attached file.
    options:
      host: worker-mac
      project: /remote/repo
    next: done
`
    const remoteCalls: HostBridgeCall[] = []
    let remoteSessionCounter = 0
    const hRemote = await harness({
      workflows: { remote: REMOTE_FLOW },
      attachments: taskAttachments,
      remote: {
        selfHostId: () => 'coord-mac',
        selfHostName: () => 'Coordinator Mac',
        call: async (call) => {
          remoteCalls.push(call)
          if (call.kind === 'list_targets') {
            return {
              ok: true,
              data: [
                {
                  hostId: 'host-worker',
                  name: 'worker-mac',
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
          if (call.kind === 'list_agents') {
            return { ok: true, data: { agents: [], roles: [] } }
          }
          if (call.kind === 'create_session') {
            const id = `rem-s-${++remoteSessionCounter}`
            return {
              ok: true,
              data: {
                id,
                agentId: call.params.agentId,
                projectPath: call.params.projectPath ?? '/remote/repo',
                title: call.params.title ?? 'Worker',
                status: 'running',
                createdAt: 1_000,
                updatedAt: 1_000,
              } satisfies Partial<SessionSummary>,
            }
          }
          if (call.kind === 'inspect_session') {
            return {
              ok: true,
              data: {
                summary: {
                  id: call.sessionId,
                  agentId: 'claude-code',
                  projectPath: '/remote/repo',
                  title: 'Worker',
                  status: 'ready',
                  createdAt: 1_000,
                  updatedAt: 2_000,
                  lastTurn: { reason: 'completed', endedAt: 1_500 },
                },
                lastReply:
                  'Done!\n```kettu-step-report\n{"outcome":"Done","note":"Verified brief"}\n```',
                mode: null,
                choices: { model: null, effort: null },
                held: false,
              },
            }
          }
          if (call.kind === 'send_session') {
            return { ok: true, data: { delivered: 'sent' } }
          }
          return { ok: true, data: {} }
        },
      },
    })
    const remoteTask = await hRemote.engine.start({
      projectPath: '/repo',
      workflowId: hRemote.workflowIds.remote!,
      text: 'Verify cross-host remote step attachment forwarding',
      agentId: 'claude-code',
      options: { model: 'opus' },
    })
    const remoteInputMarker = 'KETTU_7074_REMOTE_INPUT_MARKER'
    const remoteInputAtt = await uploadText('brief.txt', remoteInputMarker)
    await hRemote.engine.triggerInput(remoteTask.id, {
      stepId: 'brief',
      attachments: [
        {
          kind: 'file',
          name: 'brief.txt',
          mimeType: 'text/plain',
          attachmentId: remoteInputAtt.id,
        },
      ],
    })
    await vi.waitFor(() => {
      expect(remoteCalls.some((call) => call.kind === 'create_session')).toBe(true)
    })
    const createdRemote = remoteCalls.find(
      (call): call is Extract<HostBridgeCall, { kind: 'create_session' }> =>
        call.kind === 'create_session',
    )
    expect(createdRemote).toBeDefined()
    const createdText = createdRemote!.params
      .prompt!.map((part) => (part.type === 'text' ? part.text : ''))
      .join('\n')
    expect(createdText).toContain(remoteInputMarker)
    expect(createdText).not.toContain(attachmentStore.sentFolder)

    // Complete remote round 1 so retriggerStep exercises remote session reuse (`send_session` / `remoteAgainPrompt`).
    hRemote.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-worker',
      summary: {
        id: 'rem-s-1',
        status: 'ready',
        permissionCount: 0,
        projectPath: '/remote/repo',
        lastTurn: { reason: 'completed', endedAt: 1_500 },
      } as unknown as SessionSummary,
    })
    await vi.waitFor(() => {
      expect(hRemote.engine.get(remoteTask.id).status).toBe('done')
    })

    const remoteRetriggerMarker = 'KETTU_7074_REMOTE_RETRIGGER_MARKER'
    const remoteRetriggerAtt = await uploadText('brief-2.txt', remoteRetriggerMarker)
    await hRemote.engine.retriggerStep(remoteTask.id, {
      stepId: 'worker',
      attachments: [
        {
          kind: 'file',
          name: 'brief-2.txt',
          mimeType: 'text/plain',
          attachmentId: remoteRetriggerAtt.id,
        },
      ],
    })
    await vi.waitFor(() => {
      expect(remoteCalls.some((call) => call.kind === 'send_session')).toBe(true)
    })
    const sentRemote = remoteCalls.find(
      (call): call is Extract<HostBridgeCall, { kind: 'send_session' }> =>
        call.kind === 'send_session',
    )
    expect(sentRemote).toBeDefined()
    expect(sentRemote!.text).toContain(remoteRetriggerMarker)
    expect(sentRemote!.text).toContain(remoteInputMarker)
    expect(sentRemote!.text).not.toContain(attachmentStore.sentFolder)
    hRemote.engine.close()
    await attachmentStore.flush()
  })

  it('#7709: narrows step permission caps without widening, forwards allowed_paths to prompts/sessions, and enriches termination receipts', async () => {
    const SCOPED_FLOW = `format: 2
name: Scoped Audit Flow
steps:
  - id: audit
    name: Audit
    prompt: Audit the codebase read-only.
    next: docs
    options:
      role: security-reviewer
      permission: read-only
  - id: docs
    name: Docs
    prompt: Update docs only.
    next: done
    options:
      role: tech-writer
      permission: auto
      allowed_paths:
        - docs/guide.md
        - README.md
`
    const h = await harness({ workflows: { scoped: SCOPED_FLOW } })

    // 1. Task started under full-access narrows step 1 (`audit`) to read-only (`ask` + `readOnly: true`)
    //    and narrows step 2 (`docs`) to `auto` while forwarding `allowedPaths` and `## Scope constraints`.
    const fullTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.scoped!,
      text: 'Audit and document auth changes',
      agentId: 'claude-code',
      options: { model: 'opus' },
      permissionMode: 'full-access',
    })
    await vi.waitFor(() => {
      expect(h.created).toHaveLength(1)
    })
    expect(h.created[0]).toMatchObject({
      task: { taskId: fullTask.id, stepId: 'audit' },
      permission: { source: 'explicit', level: 'ask', readOnly: true },
    })
    expect(h.created[0]!.prompt).toContain('## Scope constraints')
    expect(h.created[0]!.prompt).toContain('read-only')

    // Complete step 1 so step 2 starts with narrowed 'auto' permission and allowed_paths.
    const auditSess1 = h.sessionOf(fullTask.id, 'audit')
    const rep1 = await h.engine.report(auditSess1, {
      outcome: 'Done',
      note: 'Audit ok',
      artifactId: null,
    })
    expect(rep1.accepted).toBe(true)
    if (rep1.next?.kind === 'pick') {
      const picked1 = await h.engine.pick(auditSess1, [
        { step: 'docs', agent: 'claude-code', model: 'opus', effort: null, reason: 'docs' },
      ])
      expect(picked1.accepted).toBe(true)
    }
    await h.settle()
    await vi.waitFor(() => {
      expect(h.created).toHaveLength(2)
    })
    expect(h.created[1]).toMatchObject({
      task: { taskId: fullTask.id, stepId: 'docs' },
      permission: { source: 'explicit', level: 'auto' },
      allowedPaths: ['docs/guide.md', 'README.md'],
    })
    expect(h.created[1]!.prompt).toContain('## Scope constraints')
    expect(h.created[1]!.prompt).toContain('docs/guide.md')
    expect(h.created[1]!.prompt).toContain('README.md')

    // Cancel task mid-step and verify termination receipt surfaces task permission, per-step metadata, and inspection hints.
    await h.engine.cancel(fullTask.id)
    const cancelledView = h.engine.get(fullTask.id)
    expect(cancelledView.status).toBe('cancelled')
    const receipt = formatWorkflowCompletionReport(cancelledView, [])
    expect(receipt).toContain('Task permission: full-access (explicit).')
    expect(receipt).toContain('Workflow steps:')
    expect(receipt).toContain(
      'Audit (audit: state=done, permission=read-only, role=security-reviewer',
    )
    expect(receipt).toContain('Docs (docs: state=')
    expect(receipt).toContain('permission=auto, role=tech-writer')
    expect(receipt).toContain('allowed_paths=docs/guide.md, README.md')
    expect(receipt).toContain(`get_task(task_id: "${fullTask.id}")`)
    expect(receipt).toContain('list_tasks()')

    // 2. Task started under stricter 'ask' permission is NEVER widened by step 2's `permission: auto`.
    const askTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.scoped!,
      text: 'Strict ask run',
      agentId: 'claude-code',
      options: { model: 'opus' },
      permissionMode: 'ask',
    })
    await vi.waitFor(() => {
      expect(h.created).toHaveLength(3)
    })
    expect(h.created[2]!.permission).toEqual({ source: 'explicit', level: 'ask', readOnly: true })
    const auditSess2 = h.sessionOf(askTask.id, 'audit')
    const rep2 = await h.engine.report(auditSess2, {
      outcome: 'Done',
      note: 'Audit ok',
      artifactId: null,
    })
    expect(rep2.accepted).toBe(true)
    if (rep2.next?.kind === 'pick') {
      const picked2 = await h.engine.pick(auditSess2, [
        { step: 'docs', agent: 'claude-code', model: 'opus', effort: null, reason: 'docs' },
      ])
      expect(picked2.accepted).toBe(true)
    }
    await h.settle()
    await vi.waitFor(() => {
      expect(h.created).toHaveLength(4)
    })
    expect(h.created[3]).toMatchObject({
      task: { taskId: askTask.id, stepId: 'docs' },
      permission: { source: 'explicit', level: 'ask' },
      allowedPaths: ['docs/guide.md', 'README.md'],
    })

    h.engine.close()
  })

  it('#8064: forwards allowedPaths on paired-host step create_session and omits when unset', async () => {
    const remoteCalls: HostBridgeCall[] = []
    let createSeq = 0
    const REMOTE_SCOPED_FLOW = `format: 2
name: Paired Scoped Paths Flow
steps:
  - id: docs
    name: Docs
    prompt: Update docs on paired host.
    next: verify
    options:
      host: mac-mini
      permission: auto
      allowed_paths:
        - docs/guide.md
        - README.md
  - id: verify
    name: Verify
    prompt: Verify changes on paired host.
    next: done
    options:
      host: mac-mini
      permission: auto
`

    const h = await harness({
      workflows: { remoteScoped: REMOTE_SCOPED_FLOW },
      agents: [agent('claude-code', ['opus'])],
      remote: {
        selfHostId: () => 'host-local',
        selfHostName: () => 'Local',
        call: async (call) => {
          remoteCalls.push(call)
          if (call.kind === 'list_targets') {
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
                      id: 'opencode',
                      name: 'OpenCode',
                      harnessId: 'opencode',
                      harnessName: 'OpenCode',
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
          if (call.kind === 'list_agents') {
            return {
              ok: true,
              data: {
                agents: [
                  {
                    id: 'opencode',
                    name: 'OpenCode',
                    harnessId: 'opencode',
                    harnessName: 'OpenCode',
                    status: 'ready',
                    offersFullAccess: true,
                    models: [],
                    efforts: null,
                  },
                ],
                roles: [],
              },
            }
          }
          if (call.kind === 'create_session') {
            const id = `remote-scoped-${++createSeq}`
            return {
              ok: true,
              data: { id, status: 'running', projectPath: '/remote/repo' },
            }
          }
          if (call.kind === 'inspect_session') {
            return {
              ok: true,
              data: {
                summary: {
                  id: call.sessionId,
                  status: 'idle',
                  permissionCount: 0,
                  projectPath: '/remote/repo',
                  lastTurn: { endedAt: 2_000 },
                },
                lastReply: '```kettu-step-report\n{"outcome":"Done","note":"Remote ok"}\n```',
                mode: null,
                choices: { model: null, effort: null },
                held: false,
              },
            }
          }
          return { ok: true, data: {} }
        },
      },
    })

    await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.remoteScoped!,
      text: 'Update paired docs',
      agentId: 'claude-code',
      options: { model: 'opus' },
      permissionMode: 'full-access',
    })
    await vi.waitFor(() => {
      expect(remoteCalls.filter((call) => call.kind === 'create_session')).toHaveLength(1)
    })

    const createCalls1 = remoteCalls.filter(
      (call): call is Extract<HostBridgeCall, { kind: 'create_session' }> =>
        call.kind === 'create_session',
    )
    expect(createCalls1[0]!.params.permissionMode).toBe('auto')
    expect(createCalls1[0]!.params.allowedPaths).toEqual(['docs/guide.md', 'README.md'])

    // Complete step 1 on the paired host so step 2 (without allowed_paths) launches next.
    h.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: {
        id: 'remote-scoped-1',
        status: 'idle',
        permissionCount: 0,
        projectPath: '/remote/repo',
        lastTurn: { endedAt: 2_000 },
      } as unknown as SessionSummary,
    })
    await vi.waitFor(() => {
      expect(remoteCalls.filter((call) => call.kind === 'create_session')).toHaveLength(2)
    })

    const createCalls2 = remoteCalls.filter(
      (call): call is Extract<HostBridgeCall, { kind: 'create_session' }> =>
        call.kind === 'create_session',
    )
    expect(createCalls2[1]!.params.permissionMode).toBe('auto')
    expect(createCalls2[1]!.params.allowedPaths).toBeUndefined()
    expect('allowedPaths' in createCalls2[1]!.params).toBe(false)

    h.engine.close()
  })

  it('#7382: reports distinct wait reasons for blocked steps and circuit breakers vs plain join waits', async () => {
    const LINEAR = `format: 2
name: Blocked Next Flow
steps:
  - id: first
    name: First
    prompt: Do first step.
    next: second
  - id: second
    name: Second
    prompt: Do second step.
    next: done
`
    const BREAKER = `format: 2
name: Breaker Flow
limits:
  max_rounds: 1
steps:
  - id: first
    name: First
    prompt: Do first step.
    next: second
  - id: second
    name: Second
    prompt: Do second step.
    next: done
`
    const h = await harness({
      workflows: { linear: LINEAR, breaker: BREAKER },
      agents: [
        agent('claude-code', ['opus', 'sonnet']),
        agent('codex', ['gpt'], { disabled: true }),
      ],
    })
    const tools = new WorkflowTools({
      library: h.library,
      marketplace: { publicWorkflows: async () => ({ items: [], status: 'available' }) },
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
      report: (sessionId, input, options) => h.engine.report(sessionId, input, options),
      pick: (sessionId, picks) => h.engine.pick(sessionId, picks),
      isStep: (sessionId) => h.engine.isActiveStepSession(sessionId),
      agentOf: () => 'claude-code',
    })
    const toolText = (res: Awaited<ReturnType<WorkflowTools['call']>>) =>
      res.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n')

    // 1. Pinned disabled agent on next step: report_step returns next.kind === 'wait' with reason & needsUser: true.
    const blockedTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.linear!,
      text: 'Test blocked next step',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      pins: {
        second: { agentId: 'codex', model: 'gpt', effort: null },
      },
    })
    await h.settle()
    const blockedSess = h.sessionOf(blockedTask.id, 'first')
    const blockedRes = await tools.call({ sessionId: blockedSess, project: '/repo' }, REPORT_TOOL, {
      outcome: 'Done',
      note: 'first done',
    })
    expect(blockedRes.isError).toBeUndefined()
    expect(blockedRes.structuredContent).toMatchObject({
      accepted: true,
      next: {
        kind: 'wait',
        steps: ['second'],
        reason: 'agent codex is disabled',
        needsUser: true,
      },
    })
    expect(toolText(blockedRes)).toContain('Next step second has not started yet and is waiting')
    expect(toolText(blockedRes)).toContain('agent codex is disabled')
    expect(toolText(blockedRes)).toContain('User intervention is required')

    // 2. Circuit breaker tripped on max_rounds: report_step returns next.kind === 'wait' explaining breaker pause.
    const breakerTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.breaker!,
      text: 'Test circuit breaker wait',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      pins: {
        second: { agentId: 'claude-code', model: 'sonnet', effort: null },
      },
    })
    await h.settle()
    const breakerSess = h.sessionOf(breakerTask.id, 'first')
    const breakerRes = await tools.call({ sessionId: breakerSess, project: '/repo' }, REPORT_TOOL, {
      outcome: 'Done',
      note: 'first done',
    })
    expect(breakerRes.isError).toBeUndefined()
    expect(breakerRes.structuredContent).toMatchObject({
      accepted: true,
      next: {
        kind: 'wait',
        steps: ['second'],
        needsUser: true,
      },
    })
    expect(toolText(breakerRes)).toContain('has not started yet and is waiting')
    expect(toolText(breakerRes)).toContain('round limit (1)')
    expect(toolText(breakerRes)).toContain('User intervention is required')

    // 3. Normal start next step vs parallel join wait yield distinct text via WorkflowTools.
    const startTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.linear!,
      text: 'Test normal start next step',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      pins: {
        second: { agentId: 'claude-code', model: 'sonnet', effort: null },
      },
    })
    await h.settle()
    const startSess = h.sessionOf(startTask.id, 'first')
    const startRes = await tools.call({ sessionId: startSess, project: '/repo' }, REPORT_TOOL, {
      outcome: 'Done',
      note: 'first done',
    })
    expect(startRes.structuredContent).toMatchObject({
      accepted: true,
      next: { kind: 'start', steps: ['second'] },
    })
    expect(toolText(startRes)).toBe(
      'Report accepted. Kettu started the next step: second. You are done.',
    )

    h.engine.close()
  })

  it('#8087: reports mixed parallel outcomes accurately for start+person, start+blocked/wait, wait+person, pick_step_agents, and pure splits', async () => {
    const START_PERSON = `format: 2
name: Start And Person Split
steps:
  - id: split
    name: Split
    prompt: Split work.
    next: [front, approve]
  - id: front
    name: Front
    prompt: Do front work.
    next: done
  - id: approve
    name: Approve
    mode: input
    prompt: User approval.
    next: done
`
    const START_TWO = `format: 2
name: Parallel Agent Split
steps:
  - id: split
    name: Split
    prompt: Split work.
    next: [front, back]
  - id: front
    name: Front
    prompt: Do front work.
    next: done
  - id: back
    name: Back
    prompt: Do back work.
    next: done
`
    const START_JOIN = `format: 2
name: Start And Join Split
steps:
  - id: split
    name: Split
    prompt: Split work.
    next: [front, join]
  - id: front
    name: Front
    prompt: Do front work.
    next: join
  - id: join
    name: Join
    prompt: Combine work.
    next: done
`
    const THREE_WAY = `format: 2
name: Three Way Split
steps:
  - id: split
    name: Split
    prompt: Split work.
    next: [front, remote, approve]
  - id: front
    name: Front
    prompt: Do front work.
    next: done
  - id: remote
    name: Remote
    prompt: Run on paired host.
    options:
      host: mini
      project: /remote/repo
    next: done
  - id: approve
    name: Approve
    mode: input
    prompt: User approval.
    next: done
`
    const TWO_PERSON = `format: 2
name: Two Person Split
steps:
  - id: split
    name: Split
    prompt: Split work.
    next: [approve1, approve2]
  - id: approve1
    name: Approve 1
    mode: input
    prompt: First approval.
    next: done
  - id: approve2
    name: Approve 2
    mode: input
    prompt: Second approval.
    next: done
`
    const BREAKER_SPLIT = `format: 2
name: Breaker Split
limits:
  max_rounds: 2
steps:
  - id: split
    name: Split
    prompt: Split work.
    next: [front, back]
  - id: front
    name: Front
    prompt: Do front work.
    next: done
  - id: back
    name: Back
    prompt: Do back work.
    next: done
`

    const h = await harness({
      workflows: {
        startPerson: START_PERSON,
        startTwo: START_TWO,
        startJoin: START_JOIN,
        threeWay: THREE_WAY,
        twoPerson: TWO_PERSON,
        breakerSplit: BREAKER_SPLIT,
      },
      agents: [
        agent('claude-code', ['opus', 'sonnet']),
        agent('codex', ['gpt'], { disabled: true }),
      ],
      remote: {
        selfHostId: () => 'host-local',
        selfHostName: () => 'Local',
        call: async (call) => {
          if (call.kind === 'list_targets') {
            return {
              ok: true,
              data: [
                {
                  hostId: 'host-mini',
                  name: 'mini',
                  self: false,
                  online: false,
                  projects: [{ path: '/remote/repo', name: 'repo' }],
                  agents: [],
                  sessions: { total: 0, running: 0, waiting: 0 },
                  load: null,
                },
              ],
            }
          }
          return { ok: true, data: {} }
        },
      },
    })

    const tools = new WorkflowTools({
      library: h.library,
      marketplace: { publicWorkflows: async () => ({ items: [], status: 'available' }) },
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
      report: (sessionId, input, options) => h.engine.report(sessionId, input, options),
      pick: (sessionId, picks) => h.engine.pick(sessionId, picks),
      isStep: (sessionId) => h.engine.isActiveStepSession(sessionId),
      agentOf: () => 'claude-code',
    })
    const toolText = (res: Awaited<ReturnType<WorkflowTools['call']>>) =>
      res.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n')

    // 1. start + person: front starts, approve waits for user input.
    const spTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.startPerson!,
      text: 'Split start and person',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      pins: { front: { agentId: 'claude-code', model: 'sonnet', effort: null } },
    })
    await h.settle()
    const spRes = await tools.call(
      { sessionId: h.sessionOf(spTask.id, 'split'), project: '/repo' },
      REPORT_TOOL,
      { outcome: 'Done', note: 'split complete' },
    )
    expect(spRes.isError).toBeUndefined()
    expect(spRes.structuredContent).toMatchObject({
      accepted: true,
      next: {
        kind: 'mixed',
        started: ['front'],
        person: ['approve'],
      },
    })
    expect((spRes.structuredContent as { next: Record<string, unknown> }).next).not.toHaveProperty(
      'waiting',
    )
    expect(toolText(spRes)).toBe(
      'Report accepted. Kettu started the next step: front. ' +
        'Next step approve is waiting for user input before the task can continue. ' +
        'Your step is done.',
    )
    const spView = h.engine.get(spTask.id)
    expect(spView.rounds.some((r) => r.stepId === 'front' && r.state !== 'done')).toBe(true)
    expect(spView.rounds.some((r) => r.stepId === 'approve' && r.state === 'person')).toBe(true)
    await h.engine.cancel(spTask.id)

    // 2. start + blocked: front starts, back stays waiting because codex is disabled.
    const sbTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.startTwo!,
      text: 'Split start and blocked',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      pins: {
        front: { agentId: 'claude-code', model: 'sonnet', effort: null },
        back: { agentId: 'codex', model: 'gpt', effort: null },
      },
    })
    await h.settle()
    const sbRes = await tools.call(
      { sessionId: h.sessionOf(sbTask.id, 'split'), project: '/repo' },
      REPORT_TOOL,
      { outcome: 'Done', note: 'split complete' },
    )
    expect(sbRes.isError).toBeUndefined()
    expect(sbRes.structuredContent).toMatchObject({
      accepted: true,
      next: {
        kind: 'mixed',
        started: ['front'],
        waiting: {
          steps: ['back'],
          reason: 'agent codex is disabled',
          needsUser: true,
        },
      },
    })
    expect(toolText(sbRes)).toBe(
      'Report accepted. Kettu started the next step: front. ' +
        'Next step back has not started yet and is waiting: agent codex is disabled. ' +
        'User intervention is required before it can start. Your step is done.',
    )
    const sbView = h.engine.get(sbTask.id)
    expect(sbView.rounds.some((r) => r.stepId === 'front' && r.state !== 'done')).toBe(true)
    expect(sbView.waiting.find((w) => w.stepId === 'back')?.blocked).toEqual({
      kind: 'unusable',
      agentId: 'codex',
      why: 'disabled',
    })
    await h.engine.cancel(sbTask.id)

    // 3. start + join wait: front starts, join waits for front to finish.
    const sjTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.startJoin!,
      text: 'Split start and join wait',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      pins: {
        front: { agentId: 'claude-code', model: 'sonnet', effort: null },
        join: { agentId: 'claude-code', model: 'sonnet', effort: null },
      },
    })
    await h.settle()
    const sjRes = await tools.call(
      { sessionId: h.sessionOf(sjTask.id, 'split'), project: '/repo' },
      REPORT_TOOL,
      { outcome: 'Done', note: 'split complete' },
    )
    expect(sjRes.isError).toBeUndefined()
    expect(sjRes.structuredContent).toMatchObject({
      accepted: true,
      next: {
        kind: 'mixed',
        started: ['front'],
        waiting: { steps: ['join'] },
      },
    })
    expect(toolText(sjRes)).toBe(
      'Report accepted. Kettu started the next step: front. ' +
        'Next step join has not started yet and is waiting for other parallel branches to finish before starting (no user action needed). ' +
        'Your step is done.',
    )
    await h.engine.cancel(sjTask.id)

    // 4. wait + person: front is blocked (disabled agent) and approve waits for user input.
    const wpTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.startPerson!,
      text: 'Split blocked and person',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      pins: { front: { agentId: 'codex', model: 'gpt', effort: null } },
    })
    await h.settle()
    const wpRes = await tools.call(
      { sessionId: h.sessionOf(wpTask.id, 'split'), project: '/repo' },
      REPORT_TOOL,
      { outcome: 'Done', note: 'split complete' },
    )
    expect(wpRes.isError).toBeUndefined()
    expect(wpRes.structuredContent).toMatchObject({
      accepted: true,
      next: {
        kind: 'mixed',
        waiting: {
          steps: ['front'],
          reason: 'agent codex is disabled',
          needsUser: true,
        },
        person: ['approve'],
      },
    })
    expect((wpRes.structuredContent as { next: Record<string, unknown> }).next).not.toHaveProperty(
      'started',
    )
    expect(toolText(wpRes)).not.toContain('Kettu started')
    expect(toolText(wpRes)).toContain('Next step front has not started yet and is waiting')
    expect(toolText(wpRes)).toContain('Next step approve is waiting for user input')
    await h.engine.cancel(wpTask.id)

    // 5. Three-way mix: front starts, remote waits (offline paired host), approve is person.
    const threeTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.threeWay!,
      text: 'Three way mixed split',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      pins: { front: { agentId: 'claude-code', model: 'sonnet', effort: null } },
    })
    await h.settle()
    const threeRes = await tools.call(
      { sessionId: h.sessionOf(threeTask.id, 'split'), project: '/repo' },
      REPORT_TOOL,
      { outcome: 'Done', note: 'split complete' },
    )
    expect(threeRes.isError).toBeUndefined()
    expect(threeRes.structuredContent).toMatchObject({
      accepted: true,
      next: {
        kind: 'mixed',
        started: ['front'],
        waiting: {
          steps: ['remote'],
          reason: 'target host "mini" is offline',
          needsUser: true,
        },
        person: ['approve'],
      },
    })
    expect(toolText(threeRes)).toContain('Kettu started the next step: front.')
    expect(toolText(threeRes)).toContain('target host "mini" is offline')
    expect(toolText(threeRes)).toContain('Next step approve is waiting for user input')
    await h.engine.cancel(threeTask.id)

    // 6. pick_step_agents leading into a mixed parallel outcome (start + person).
    const pickMixTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.startPerson!,
      text: 'Pick then mixed split',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      stepModel: { mode: 'auto' },
    })
    await h.settle()
    const pickSess = h.sessionOf(pickMixTask.id, 'split')
    const needPickRes = await tools.call({ sessionId: pickSess, project: '/repo' }, REPORT_TOOL, {
      outcome: 'Done',
      note: 'ready to pick',
    })
    expect(needPickRes.structuredContent).toMatchObject({
      accepted: true,
      next: { kind: 'pick', steps: ['front'] },
    })
    const pickedRes = await tools.call({ sessionId: pickSess, project: '/repo' }, PICK_TOOL, {
      picks: [{ step: 'front', agent: 'claude-code', model: 'sonnet', reason: 'fits front' }],
    })
    expect(pickedRes.isError).toBeUndefined()
    expect(pickedRes.structuredContent).toMatchObject({
      accepted: true,
      next: {
        kind: 'mixed',
        started: ['front'],
        person: ['approve'],
      },
    })
    expect(toolText(pickedRes)).toBe(
      'Picked. Kettu started the next step: front. ' +
        'Next step approve is waiting for user input before the task can continue. ' +
        'Your step is done.',
    )
    await h.engine.cancel(pickMixTask.id)

    // 7. Mid-split circuit breaker (max_rounds: 2): front queues then back trips breaker, so neither starts.
    const brkTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.breakerSplit!,
      text: 'Breaker trips mid split',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      pins: {
        front: { agentId: 'claude-code', model: 'sonnet', effort: null },
        back: { agentId: 'claude-code', model: 'sonnet', effort: null },
      },
    })
    await h.settle()
    const brkRes = await tools.call(
      { sessionId: h.sessionOf(brkTask.id, 'split'), project: '/repo' },
      REPORT_TOOL,
      { outcome: 'Done', note: 'split complete' },
    )
    expect(brkRes.isError).toBeUndefined()
    expect(brkRes.structuredContent).toMatchObject({
      accepted: true,
      next: {
        kind: 'wait',
        steps: ['front', 'back'],
        reason: 'task reached its round limit (2) and is paused for the user to extend or stop it',
        needsUser: true,
      },
    })
    expect(toolText(brkRes)).not.toContain('Kettu started')
    expect(toolText(brkRes)).toContain(
      'Next steps front, back have not started yet and are waiting',
    )
    await h.engine.cancel(brkTask.id)

    // 8. Pure single-kind parallel outcomes keep existing wire shapes intact.
    const pureStartTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.startTwo!,
      text: 'Pure parallel start',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      pins: {
        front: { agentId: 'claude-code', model: 'sonnet', effort: null },
        back: { agentId: 'claude-code', model: 'sonnet', effort: null },
      },
    })
    await h.settle()
    const pureStartRes = await tools.call(
      { sessionId: h.sessionOf(pureStartTask.id, 'split'), project: '/repo' },
      REPORT_TOOL,
      { outcome: 'Done', note: 'all start' },
    )
    expect(pureStartRes.structuredContent).toMatchObject({
      accepted: true,
      next: { kind: 'start', steps: ['front', 'back'] },
    })
    await h.engine.cancel(pureStartTask.id)

    const pureWaitTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.startTwo!,
      text: 'Pure parallel blocked',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      pins: {
        front: { agentId: 'codex', model: 'gpt', effort: null },
        back: { agentId: 'codex', model: 'gpt', effort: null },
      },
    })
    await h.settle()
    const pureWaitRes = await tools.call(
      { sessionId: h.sessionOf(pureWaitTask.id, 'split'), project: '/repo' },
      REPORT_TOOL,
      { outcome: 'Done', note: 'all blocked' },
    )
    expect(pureWaitRes.structuredContent).toMatchObject({
      accepted: true,
      next: {
        kind: 'wait',
        steps: ['front', 'back'],
        reason: 'front: agent codex is disabled; back: agent codex is disabled',
        needsUser: true,
      },
    })
    await h.engine.cancel(pureWaitTask.id)

    const purePersonTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.twoPerson!,
      text: 'Pure parallel person',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
    })
    await h.settle()
    const purePersonRes = await tools.call(
      { sessionId: h.sessionOf(purePersonTask.id, 'split'), project: '/repo' },
      REPORT_TOOL,
      { outcome: 'Done', note: 'all person' },
    )
    expect(purePersonRes.structuredContent).toMatchObject({
      accepted: true,
      next: { kind: 'person', steps: ['approve1', 'approve2'] },
    })
    await h.engine.cancel(purePersonTask.id)

    h.engine.close()
  })

  it('#8304: retriggerStep validates required input and explicit outcome before mutating state or cancelling downstream sessions', async () => {
    const REQUIRED_INPUT_FLOW = `format: 2
name: Required Input Flow
steps:
  - id: brief
    name: Brief
    mode: input
    prompt: Describe what to build.
    input:
      required: true
    next: work
  - id: work
    name: Work
    mode: auto
    prompt: Build it.
    next: done
`
    const h = await harness({ workflows: { req: REQUIRED_INPUT_FLOW } })
    const task = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.req!,
      text: 'Validate retrigger preconditions',
      agentId: 'claude-code',
      options: { model: 'opus' },
    })
    await h.engine.triggerInput(task.id, { stepId: 'brief', text: 'Initial brief' })
    await h.settle()

    const workSession = h.sessionOf(task.id, 'work')
    const snapshotRunning = structuredClone(h.store.get(task.id)!)
    const cancelledBefore = h.cancelled.length

    // 1. Missing input with explicit outcome must fail without cancelling downstream work or mutating state.
    await expect(
      h.engine.retriggerStep(task.id, { stepId: 'brief', outcome: 'Done' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(h.cancelled).toHaveLength(cancelledBefore)
    expect(h.cancelled).not.toContain(workSession)
    expect(h.store.get(task.id)).toEqual(snapshotRunning)
    expect(h.engine.get(task.id).rounds.findLast((r) => r.stepId === 'work')?.state).toBe('working')

    // 2. Whitespace-only text with explicit outcome is also rejected without side effects.
    await expect(
      h.engine.retriggerStep(task.id, { stepId: 'brief', text: '   ', outcome: 'Done' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(h.cancelled).toHaveLength(cancelledBefore)
    expect(h.store.get(task.id)).toEqual(snapshotRunning)

    // 3. Unknown explicit outcome is rejected before cancelling downstream work or mutating state.
    await expect(
      h.engine.retriggerStep(task.id, {
        stepId: 'brief',
        text: 'Has text',
        outcome: 'DoesNotExist',
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(h.cancelled).toHaveLength(cancelledBefore)
    expect(h.store.get(task.id)).toEqual(snapshotRunning)

    // 4. Finish the task so it ends as done, then verify rejected retriggers do not reopen it.
    await h.engine.report(workSession, done)
    await h.settle()
    expect(h.engine.get(task.id).status).toBe('done')
    const snapshotEnded = structuredClone(h.store.get(task.id)!)

    await expect(
      h.engine.retriggerStep(task.id, { stepId: 'brief', outcome: 'Done' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(h.engine.get(task.id).status).toBe('done')
    expect(h.engine.get(task.id).end).toBe('done')
    expect(h.engine.get(task.id).endedAt).toBe(snapshotEnded.endedAt)
    expect(h.store.get(task.id)).toEqual(snapshotEnded)

    await expect(
      h.engine.retriggerStep(task.id, { stepId: 'brief', text: 'Updated', outcome: 'Nope' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(h.engine.get(task.id).status).toBe('done')
    expect(h.store.get(task.id)).toEqual(snapshotEnded)

    // 5. Pure rewind (no input and no outcome) still reopens to the person step waiting for input.
    const rewound = await h.engine.retriggerStep(task.id, { stepId: 'brief' })
    expect(rewound.status).toBe('running')
    expect(rewound.rounds.findLast((r) => r.stepId === 'brief')?.state).toBe('person')

    // 6. Retrigger with valid input and explicit outcome advances downstream cleanly.
    const advanced = await h.engine.retriggerStep(task.id, {
      stepId: 'brief',
      text: 'Revised brief',
      outcome: 'Done',
    })
    await h.settle()
    expect(advanced.rounds.findLast((r) => r.stepId === 'brief')).toMatchObject({
      state: 'done',
      outcome: 'Done',
      userInput: { text: 'Revised brief' },
    })
    expect(h.engine.get(task.id).rounds.findLast((r) => r.stepId === 'work')?.state).toBe('working')

    h.engine.close()
  })

  it('keeps on every step whether the turn that started it came from outside', async () => {
    const from = { sessionId: 'chat', outside: true }
    const h = await harness({ workflows: { roles: ROLES, parallel: PARALLEL } })
    const task = await h.start('roles', { model: 'opus' }, from)
    await h.engine.report(h.sessionOf(task.id, 'build'), done)
    await h.engine.pick(h.sessionOf(task.id, 'build'), [
      { step: 'check', agent: 'codex', model: 'gpt', effort: null, reason: 'Plain work' },
    ])
    await h.settle()
    expect(h.created.map((c) => [c.task.stepId, c.task.outside])).toEqual([
      ['build', true],
      ['check', true],
    ])
    expect(h.engine.fromOutside(task.id)).toBe(true)

    // A step that starts, or starts again, after a restart keeps it too.
    const stored = taskRecordOf(JSON.parse(JSON.stringify(h.store.get(task.id))))!
    expect(stored.outside).toBe(true)
    const again = await harness({ stored: [stored], live: ['s1', 's2'] })
    await again.engine.retriggerStep(task.id, { stepId: 'build' })
    await again.settle()
    const marks = [
      ...again.created.map((c) => c.task.outside),
      ...again.metaUpdates.map((update) => update.patch.outside),
    ]
    expect(marks.length).toBeGreaterThan(0)
    expect(marks.every((mark) => mark === true)).toBe(true)

    const own = await h.start('parallel', { model: 'opus' }, { sessionId: 'chat' })
    expect(h.created.at(-1)!.task).not.toHaveProperty('outside')
    expect(h.engine.fromOutside(own.id)).toBe(false)
  })

  it('reads the origin of a task stored without one from the session it started from', async () => {
    const h = await harness({ workflows: { roles: ROLES } })
    const fromChat = await h.start('roles', { model: 'opus' }, { sessionId: 'chat' })
    const plain = await h.start('roles')
    const stored = [...h.store.values()].map((task) => {
      const older = structuredClone(task)
      delete older.outside
      return older
    })
    for (const outside of [true, false]) {
      const again = await harness({
        stored,
        live: ['s1', 's2'],
        fromOutside: (id) => id === 'chat' && outside,
      })
      expect(again.engine.fromOutside(fromChat.id)).toBe(outside)
      expect(again.engine.fromOutside(plain.id)).toBe(false)
      expect(again.store.get(fromChat.id)!.outside).toBe(outside)
      const marked = again.metaUpdates.filter((update) => update.patch.outside === true)
      expect(marked.map((update) => update.sessionId)).toEqual(outside ? ['s1'] : [])
    }
  })
})

/** Three steps name two roles, the last on a paired computer. */
const ROLE_STEPS = `format: 1
name: Role steps
steps:
  - id: collect
    name: Collect
    prompt: Collect it.
    outcomes:
      - name: Done
        to: plan
  - id: plan
    name: Plan
    prompt: Plan it.
    role: Codex
    outcomes:
      - name: Done
        to: check
  - id: check
    name: Check
    prompt: Check it.
    role: Codex
    outcomes:
      - name: Done
        to: ship
  - id: ship
    name: Ship
    prompt: Ship it.
    role: release:shipper
    host: mac-mini
    outcomes:
      - name: Done
        end: done
`

describe('looking for missing roles before a start (#8623)', () => {
  const userRole = (ref: string): KettuRole => ({
    ref,
    title: ref,
    description: '',
    suggests: {},
    origin: { kind: 'user' },
  })
  const shipper: KettuRole = {
    ...userRole('shipper'),
    origin: { kind: 'plugin', id: 'p1', name: 'release', title: 'Release' },
  }

  /** `remote` is what the paired computer answers when asked for its roles. */
  async function rolesHarness(
    local: KettuRole[],
    remote: HostBridgeAnswer = { ok: true, data: [shipper] },
    online = true,
  ) {
    const calls: HostBridgeCall['kind'][] = []
    const worktrees: string[] = []
    const h = await harness({
      workflows: { roles: ROLE_STEPS },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'], { name: 'Codex' })],
      kettuRoles: async () => local,
      createWorktree: async (project) => {
        worktrees.push(project)
        return { path: '/wt/task', branch: 'kettu/task', base: 'HEAD', baseOid: 'c0ffee' }
      },
      remote: {
        selfHostId: () => 'host-local',
        selfHostName: () => 'Local',
        call: async (call): Promise<HostBridgeAnswer> => {
          calls.push(call.kind)
          if (call.kind === 'list_roles') return remote
          return {
            ok: true,
            data: [
              {
                hostId: 'host-mini',
                name: 'mac-mini',
                platform: 'darwin',
                online,
                self: false,
                projects: [],
                agents: [],
                load: null,
              },
            ],
          }
        },
      },
    })
    const params = {
      projectPath: '/repo',
      workflowId: h.workflowIds.roles!,
      text: 'Add an export button',
      agentId: 'claude-code' as const,
      options: { model: 'opus' },
    }
    return { h, calls, worktrees, params, workflowId: params.workflowId }
  }

  it('finds nothing when every computer has its steps’ roles, by qualified names too', async () => {
    const { h, calls, params, workflowId } = await rolesHarness([userRole('Codex')])
    expect(await h.engine.checkRoles({ workflowId })).toEqual({ missing: [], unchecked: [] })
    expect(calls).toEqual(['list_targets', 'list_roles'])
    await h.engine.start(params)
    await h.settle()
    expect(h.created).toHaveLength(1)
  })

  it('groups a missing role with all its steps, the roles there and an agent of its name', async () => {
    const { h, workflowId } = await rolesHarness([userRole('reviewer')])
    const local = { hostId: null, host: null }
    expect(await h.engine.checkRoles({ workflowId })).toEqual({
      missing: [
        {
          role: 'Codex',
          steps: [
            { id: 'plan', ...local },
            { id: 'check', ...local },
          ],
          roles: [{ ref: 'reviewer', title: 'reviewer' }],
          sameNameAgent: 'Codex',
        },
      ],
      unchecked: [],
    })
    // The text of a workflow not saved yet is checked the same way.
    const draft = await h.engine.checkRoles({ text: ROLE_STEPS })
    expect(draft.missing.map(({ role }) => role)).toEqual(['Codex'])
  })

  it('starts with another role or none chosen for this task, leaving the workflow as it is', async () => {
    const { h, params, workflowId } = await rolesHarness([userRole('reviewer')])
    const stepRoles = { plan: 'reviewer', check: null }
    expect((await h.engine.checkRoles({ workflowId, stepRoles })).missing).toEqual([])
    const task = await h.engine.start({ ...params, stepRoles })
    expect(task.workflow.steps.map((step) => step.role)).toEqual([
      undefined,
      'reviewer',
      undefined,
      'release:shipper',
    ])
    const kept = await h.library.resolve(workflowId)
    expect(kept.workflow.steps.map((step) => step.role)).toEqual([
      undefined,
      'Codex',
      'Codex',
      'release:shipper',
    ])
  })

  it('looks on the computer a step is moved to for this task', async () => {
    const { h, workflowId } = await rolesHarness([userRole('Codex')])
    const { missing } = await h.engine.checkRoles({
      workflowId,
      stepOverrides: {
        plan: { agentId: 'codex', model: null, effort: null, host: 'mac-mini' },
      },
    })
    expect(missing).toMatchObject([
      { role: 'Codex', steps: [{ id: 'plan', hostId: 'host-mini', host: 'mac-mini' }] },
    ])
    expect(missing[0]!.roles).toEqual([{ ref: 'shipper', title: 'shipper' }])
  })

  it.each([
    ['offline', { ok: true, data: [] }, false],
    ['offline', { ok: false, code: 'offline', message: 'gone' }, true],
    ['unsupported', { ok: true, data: null }, true],
    ['failed', { ok: false, code: 'failed', message: 'broken' }, true],
  ] as [string, HostBridgeAnswer, boolean][])(
    'says a computer could not be asked (%s) and still starts',
    async (why, answer, online) => {
      const { h, params, workflowId } = await rolesHarness([userRole('Codex')], answer, online)
      expect(await h.engine.checkRoles({ workflowId })).toEqual({
        missing: [],
        unchecked: [
          { host: 'mac-mini', why, steps: [{ id: 'ship', hostId: 'host-mini', host: 'mac-mini' }] },
        ],
      })
      await h.engine.start(params, { sessionId: 'chat' })
      await h.settle()
      expect(h.created).toHaveLength(1)
    },
  )

  it.each(['chat', 'routine-run', 'bot-work'])(
    'names the missing roles and makes nothing when session %s starts it',
    async (sessionId) => {
      const { h, worktrees, params } = await rolesHarness([], { ok: true, data: [] })
      const start = h.engine.start(params, { sessionId })
      await expect(start).rejects.toThrow(
        /Codex \(Plan and Check\).*release:shipper \(Ship on mac-mini\)/,
      )
      await h.settle()
      expect(h.created).toEqual([])
      expect(worktrees).toEqual([])
      expect(h.engine.list()).toEqual([])
    },
  )

  it('starts when a role goes after the client checked, and leaves the step to fail', async () => {
    const { h, params } = await rolesHarness([])
    const task = await h.engine.start({ ...params, rolesChecked: true })
    await h.settle()
    expect(h.engine.get(task.id).status).toBe('running')
    expect(h.created).toHaveLength(1)
  })
})

describe('a step that waits for the user whatever its outcomes (#9780)', () => {
  const ONE = `format: 1
name: One
steps:
  - id: ship
    name: Ship
    prompt: Ship it.
    outcomes:
      - name: Done
        end: done
`
  const done = { outcome: 'Done', note: 'Shipped.', artifactId: null }
  const ask = { outcome: null, note: null, artifactId: null, question: 'May I publish 1.2?' }

  async function asked() {
    const h = await harness({ workflows: { one: ONE } })
    const task = await h.start('one')
    const id = h.sessionOf(task.id, 'ship')
    expect(await h.engine.report(id, ask)).toMatchObject({ accepted: true, next: { kind: 'user' } })
    h.engine.turnEnded(id, { byUser: false })
    await h.settle()
    return { h, task, id }
  }
  const summary = (h: Awaited<ReturnType<typeof harness>>) => h.engine.list()[0]!

  it('asks, waits through a restart, gets the answer once and finishes', async () => {
    const { h, task, id } = await asked()
    expect(h.sent).toEqual([])
    expect(h.events.attention).toEqual(['Add an export button:needs-you'])
    expect(summary(h)).toMatchObject({
      needsYou: true,
      needKinds: ['question'],
      running: false,
      steps: [{ state: 'needs_you', question: 'May I publish 1.2?' }],
    })
    // Nothing moves on while it waits, also when it says Done or a background task wakes it.
    expect((await h.engine.report(id, done)).accepted).toBe(false)
    expect(needsYouBody(summary(h), summary(h).steps[0])).toBe('Ship asks: May I publish 1.2?')
    h.engine.turnStarted(id, { byUser: false })
    h.engine.turnEnded(id, { byUser: false })
    await h.settle()
    expect(h.sent).toEqual([])

    const again = await harness({
      workflows: { one: ONE },
      stored: [...h.store.values()],
      live: [id],
    })
    await again.settle()
    expect(again.sent).toEqual([])
    expect(again.engine.get(task.id).needs).toEqual([
      expect.objectContaining({ kind: 'asking', sessionId: id, question: 'May I publish 1.2?' }),
    ])
    again.engine.turnStarted(id, { byUser: true })
    await again.settle()
    expect(again.engine.get(task.id).needs).toEqual([])
    expect(again.sent).toEqual([])
    expect((await again.engine.report(id, done)).accepted).toBe(true)
    await again.settle()
    expect(again.engine.get(task.id)).toMatchObject({ status: 'done' })
  })

  it('reminds once when the turn with the answer ends without a report', async () => {
    const { h, task, id } = await asked()
    h.engine.turnStarted(id, { byUser: true })
    h.engine.turnEnded(id, { byUser: true })
    await h.settle()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]!.text).toContain('waiting_for_user')
    // It may ask again instead, and no second reminder comes.
    await h.engine.report(id, ask)
    h.engine.turnEnded(id, { byUser: false })
    await h.settle()
    expect(h.sent).toHaveLength(1)
    expect(h.engine.get(task.id).needs).toHaveLength(1)
  })

  it('takes a message sent into the running turn as the answer', async () => {
    const { h, task, id } = await asked()
    h.engine.turnStarted(id, { byUser: false })
    h.engine.userJoined(id)
    await h.settle()
    expect(h.engine.get(task.id).needs).toEqual([])
    expect((await h.engine.report(id, done)).accepted).toBe(true)
  })

  it('says that going on without an answer is no approval', async () => {
    const { h, task, id } = await asked()
    const { roundId } = h.engine.get(task.id).needs[0] as { roundId: string }
    await h.engine.clearAsking(task.id, roundId)
    await h.settle()
    expect(h.sent.map((message) => message.sessionId)).toEqual([id])
    expect(h.sent[0]!.text).toContain('That is no approval')
    expect(h.engine.get(task.id).needs).toEqual([])
  })

  it('gives its place to another task while it waits', async () => {
    const h = await harness({ workflows: { one: ONE }, workingLimit: () => 1 })
    const first = await h.start('one')
    await h.start('one')
    expect(h.created).toHaveLength(1)
    await h.engine.report(h.sessionOf(first.id, 'ship'), ask)
    await h.settle()
    expect(h.created).toHaveLength(2)
  })

  it('asks in the reply of an agent without tools', async () => {
    const h = await harness({ workflows: { one: ONE }, usesStructuredReport: () => true })
    const task = await h.start('one')
    const id = h.sessionOf(task.id, 'ship')
    const reply = (fields: object) => '```kettu-step-report\n' + JSON.stringify(fields) + '\n```'
    h.engine.turnEnded(id, {
      byUser: false,
      output: reply({ waiting_for_user: 'May I publish 1.2?' }),
      structuredReport: true,
    })
    await h.settle()
    expect(h.sent).toEqual([])
    expect(summary(h).steps[0]).toMatchObject({ question: 'May I publish 1.2?' })
    h.engine.turnStarted(id, { byUser: true })
    h.engine.turnEnded(id, {
      byUser: true,
      output: reply({ outcome: 'Done', note: 'Shipped.' }),
      structuredReport: true,
    })
    await h.settle()
    expect(h.engine.get(task.id)).toMatchObject({ status: 'done' })
  })
  it('keeps the error of a turn that failed with its question in the reply (#10591)', async () => {
    const h = await harness({ workflows: { one: ONE }, usesStructuredReport: () => true })
    const task = await h.start('one')
    h.engine.turnEnded(h.sessionOf(task.id, 'ship'), {
      byUser: false,
      error: '429 Too Many Requests',
      output: '```kettu-step-report\n{"waiting_for_user":"May I publish 1.2?"}\n```',
      structuredReport: true,
    })
    await h.settle()
    const round = h.engine.get(task.id).rounds[0]!
    expect(round.stuck).toEqual({ reason: 'no_report', detail: '429 Too Many Requests' })
    expect(round.question).toBeUndefined()
  })

  it('refuses picks until the user answers (#10590)', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const id = h.sessionOf(task.id, 'split')
    expect((await h.engine.report(id, done)).next.kind).toBe('pick')
    const question = 'Which agent does the back end?'
    expect((await h.engine.report(id, { ...ask, question })).accepted).toBe(true)
    const picks = ['front', 'back'].map((step) => ({
      step,
      agent: 'codex',
      model: 'gpt',
      effort: null,
      reason: 'ok',
    }))
    const refused = await h.engine.pick(id, picks)
    expect(refused).toMatchObject({ accepted: false, next: { kind: 'retry' } })
    const { detail } = refused.checks[0]!.lines[0]!
    expect(detail).toContain(question)
    expect(detail).toContain('before calling pick_step_agents')
    expect(h.engine.get(task.id).rounds).toHaveLength(1)

    h.engine.turnStarted(id, { byUser: true })
    await h.settle()
    expect((await h.engine.pick(id, picks)).accepted).toBe(true)
    await h.settle()
    expect(h.engine.get(task.id).rounds).toHaveLength(3)
  })

  describe('paused by the circuit breaker (#10587)', () => {
    /** Both branches ask, then the time limit pauses the task. */
    async function paused() {
      let clock = 1_000_000
      const h = await harness({ workflows: { parallel: PARALLEL }, now: () => clock })
      const task = await h.engine.start({
        projectPath: '/repo',
        workflowId: h.workflowIds.parallel!,
        text: 'Add an export button',
        agentId: 'claude-code',
        options: { model: 'opus' },
        maxDurationMinutes: 10,
      })
      await h.settle()
      const split = h.sessionOf(task.id, 'split')
      await h.engine.report(split, done)
      await h.engine.pick(
        split,
        ['front', 'back'].map((step) => ({
          step,
          agent: 'codex',
          model: 'gpt',
          effort: null,
          reason: 'ok',
        })),
      )
      await h.settle()
      const ids = ['front', 'back'].map((step) => h.sessionOf(task.id, step))
      for (const id of ids) {
        expect((await h.engine.report(id, ask)).accepted).toBe(true)
        h.engine.turnEnded(id, { byUser: false })
      }
      clock += 10 * 60_000
      h.engine.checkCircuitBreakers()
      await h.settle()
      expect(h.engine.get(task.id).circuitBreaker?.tripped).toBeTruthy()
      h.sent.length = 0
      return { h, task, ids }
    }

    it('takes the note as the answer of every step that asked', async () => {
      const { h, task, ids } = await paused()
      await h.engine.extendCircuitBreaker(task.id, { note: 'Yes, publish it.' })
      await h.settle()
      expect(h.engine.get(task.id).needs).toEqual([])
      expect(h.sent.map((message) => message.sessionId)).toEqual(ids)
      for (const message of h.sent) expect(message.text).toContain('Yes, publish it.')
      for (const id of ids) expect((await h.engine.report(id, done)).accepted).toBe(true)
    })

    it('goes on waiting for every answer without a note', async () => {
      const { h, task, ids } = await paused()
      await h.engine.extendCircuitBreaker(task.id, {})
      await h.settle()
      expect(h.sent).toEqual([])
      expect(h.engine.get(task.id).needs).toHaveLength(2)
      for (const id of ids) expect((await h.engine.report(id, done)).accepted).toBe(false)
    })
  })

  describe('asked on a paired computer (#10624, #10625)', () => {
    const block = (report: object) => '```kettu-step-report\n' + JSON.stringify(report) + '\n```'
    const report = block({ outcome: 'Done', note: 'Published.' })

    /** The step there asked in a turn that ended at 1000; `old` for a computer that never says who wrote. */
    async function askedThere(old = false) {
      let clock = 1_000_000
      const there = {
        summary: {
          id: 'there-1',
          status: 'ready',
          permissionCount: 0,
          projectPath: '/remote/repo',
          lastTurn: { reason: 'completed', endedAt: 1000 },
          ...(old ? {} : { userTurnAt: null }),
        } as unknown as SessionSummary,
        reply: block({ waiting_for_user: 'May I publish 1.2?' }),
      }
      const agentThere = {
        id: 'codex',
        name: 'Codex',
        harnessId: 'codex',
        harnessName: 'Codex',
        ready: true,
        status: 'ready',
        mcp: true,
      }
      const target = {
        hostId: 'host-mini',
        name: 'mac-mini',
        platform: 'darwin',
        online: true,
        self: false,
        projects: [{ path: '/remote/repo', name: 'repo' }],
        agents: [agentThere],
        load: null,
      }
      const h = await harness({
        workflows: {
          there: `format: 1
name: There
steps:
  - id: ship
    name: Ship
    host: mac-mini
    project: /remote/repo
    prompt: Ship it.
    outcomes:
      - name: Done
        end: done
`,
        },
        now: () => clock,
        remote: {
          selfHostId: () => 'host-local',
          selfHostName: () => 'Local',
          call: async (call): Promise<HostBridgeAnswer> => {
            if (call.kind === 'list_targets') return { ok: true, data: [target] }
            if (call.kind === 'create_session') {
              return { ok: true, data: { ...there.summary, status: 'running', lastTurn: null } }
            }
            if (call.kind === 'inspect_session') {
              return { ok: true, data: { summary: there.summary, lastReply: there.reply } }
            }
            return { ok: true, data: null }
          },
        },
      })
      const task = await h.engine.start({
        projectPath: '/repo',
        workflowId: h.workflowIds.there!,
        text: 'Ship 1.2',
        agentId: 'claude-code',
        options: { model: 'opus' },
        maxDurationMinutes: 10,
      })
      await h.settle()
      const tell = async (change: Partial<SessionSummary>) => {
        there.summary = { ...there.summary, ...change }
        h.engine.onRemoteEvent({
          kind: 'session_update',
          hostId: 'host-mini',
          summary: there.summary,
        })
        await h.settle()
      }
      /** A turn runs there from `at` on, the user's own when `user`, and ends with `reply`. */
      const turn = async (at: number, reply: string, user: boolean) => {
        const wrote = user && !old ? { userTurnAt: at } : {}
        await tell({ status: 'running', lastTurn: null, ...wrote })
        there.reply = reply
        await tell({ status: 'ready', lastTurn: { reason: 'end_turn', endedAt: at + 500 } })
      }
      await tell({})
      const view = () => h.engine.get(task.id)
      expect(view().rounds[0]!.question).toBe('May I publish 1.2?')
      const pause = async () => {
        clock += 10 * 60_000
        h.engine.checkCircuitBreakers()
        await h.settle()
        expect(view().circuitBreaker?.tripped).toBeTruthy()
      }
      const resume = async () => {
        await h.engine.extendCircuitBreaker(task.id, {})
        await h.settle()
      }
      return { view, tell, turn, pause, resume }
    }

    it('waits on through a turn the user did not start, then takes their reply', async () => {
      const { view, turn } = await askedThere()
      await turn(2000, report, false)
      expect(view()).toMatchObject({ status: 'running' })
      expect(view().rounds[0]!.question).toBe('May I publish 1.2?')
      await turn(3000, report, true)
      expect(view().status).toBe('done')
    })

    it('waits on when such a turn fails', async () => {
      const { view, tell } = await askedThere()
      await tell({ lastTurn: { reason: 'failed', endedAt: 2500, error: '429' } })
      expect(view().rounds[0]).toMatchObject({ state: 'working', question: 'May I publish 1.2?' })
    })

    it('takes a message the user sent into such a turn', async () => {
      const { view, tell } = await askedThere()
      await tell({ status: 'running', lastTurn: null })
      expect(view().rounds[0]!.question).toBe('May I publish 1.2?')
      await tell({ userTurnAt: 2200 })
      expect(view().rounds[0]!.question).toBeUndefined()
    })

    it('goes on with any later turn of a computer that does not say who wrote', async () => {
      const { view, turn } = await askedThere(true)
      await turn(2000, report, false)
      expect(view().status).toBe('done')
    })

    it.each([false, true])(
      'reads the report of an answer given while paused (old: %s)',
      async (old) => {
        const { view, turn, pause, resume } = await askedThere(old)
        await pause()
        await turn(2000, report, true)
        expect(view().rounds[0]!.question).toBe('May I publish 1.2?')
        await resume()
        expect(view().status).toBe('done')
      },
    )

    it('goes on with an answer given while paused whose turn still runs', async () => {
      const { view, tell, pause, resume } = await askedThere()
      await pause()
      await tell({ status: 'running', lastTurn: null, userTurnAt: 2000 })
      await resume()
      expect(view().rounds[0]).toMatchObject({ state: 'working' })
      expect(view().rounds[0]!.question).toBeUndefined()
    })

    it.each([false, true])('still asks after a pause without an answer (old: %s)', async (old) => {
      const { view, pause, resume } = await askedThere(old)
      await pause()
      await resume()
      expect(view().rounds[0]).toMatchObject({ state: 'working', question: 'May I publish 1.2?' })
    })
  })

  it('pins tasks across global, project, and sidebar scopes, and clears pin on archive', async () => {
    let clock = 2_000
    const h = await harness({ workflows: { parallel: PARALLEL }, now: () => (clock += 100) })
    const task = await h.start('parallel')

    const onHost = await h.engine.update(task.id, { pinned: true })
    expect(onHost.pinnedAt).toEqual(expect.any(Number))
    expect(onHost.pinScope).toBe('global')
    const firstPinnedAt = onHost.pinnedAt!

    // Re-pinning in the same scope keeps pinnedAt unchanged.
    const sameScope = await h.engine.update(task.id, { pinned: true, pinScope: 'global' })
    expect(sameScope.pinnedAt).toBe(firstPinnedAt)
    expect(sameScope.pinScope).toBe('global')

    // Switching place updates scope and refreshes pinnedAt from the host clock.
    const inProject = await h.engine.update(task.id, { pinned: true, pinScope: 'project' })
    expect(inProject.pinScope).toBe('project')
    expect(inProject.pinnedAt).toBeGreaterThan(firstPinnedAt)
    const inSidebar = await h.engine.update(task.id, { pinned: true, pinScope: 'sidebar' })
    expect(inSidebar.pinScope).toBe('sidebar')
    expect(inSidebar.pinnedAt).toBeGreaterThan(inProject.pinnedAt!)

    // Archiving clears both pinnedAt and pinScope.
    const archived = await h.engine.update(task.id, { archived: true })
    expect(archived.archivedAt).toEqual(expect.any(Number))
    expect(archived.pinnedAt).toBeNull()
    expect(archived.pinScope).toBeUndefined()
  })
})

describe('cross-review avoidance and Auto scope enforcement', () => {
  const REVIEW_FLOW = `format: 1
name: Build and Review
steps:
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        to: review
  - id: review
    name: Review
    review_of: [build]
    prompt: Review it.
    outcomes:
      - name: Done
        end: done
`

  const doneReport = { outcome: 'Done', note: 'Finished', artifactId: null }

  it('skips Auto-excluded and default-off API-key agents during follow-session cross-review avoidance', async () => {
    const h = await harness({
      workflows: { rev: REVIEW_FLOW },
      agents: [
        agent('codex', ['gpt'], { harness: 'codex', name: 'Codex' }),
        agent('glm', ['glm-4'], { harness: 'glm', name: 'GLM' }),
        agent('claude-code', ['sonnet'], {
          harness: 'claude-code',
          name: 'Claude API',
          apiKey: true,
        }),
        agent('deepseek', ['r1'], { harness: 'deepseek', name: 'DeepSeek' }),
      ],
      defaultStepAgent: () => ({ mode: 'session' }),
      sourceAgent: () => 'codex',
      sourceOptions: () => ({ model: 'gpt' }),
    })
    h.library.setSettings({ autoPick: { glm: false } })

    const task = await h.engine.start(
      {
        projectPath: '/repo',
        workflowId: h.workflowIds.rev!,
        text: 'Respect Auto exclusions',
        agentId: 'codex',
        options: { model: 'gpt' },
      },
      { sessionId: 'origin-codex' },
    )
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]?.by).toEqual({
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })

    await h.engine.report(h.sessionOf(task.id, 'build'), doneReport)
    await h.settle()

    const reviewRound = h.engine.get(task.id).rounds.find((r) => r.stepId === 'review')
    expect(reviewRound?.by?.agentId).toBe('deepseek')
    expect(reviewRound?.reason).toContain('Cross-review switched')
    expect(reviewRound?.reason).toContain('DeepSeek')
    h.engine.close()
  })

  it('prefers the task candidate pool over Settings during cross-review avoidance in follow mode', async () => {
    const h = await harness({
      workflows: { rev: REVIEW_FLOW },
      agents: [
        agent('codex', ['gpt'], { harness: 'codex', name: 'Codex' }),
        agent('deepseek', ['r1'], { harness: 'deepseek', name: 'DeepSeek' }),
        agent('claude-code', ['sonnet', 'opus'], { harness: 'claude-code', name: 'Claude' }),
        agent('glm', ['glm-4'], { harness: 'glm', name: 'GLM' }),
      ],
      defaultStepAgent: () => ({ mode: 'session' }),
    })
    // Settings restricts Auto to codex:gpt and deepseek:r1; glm is excluded from Auto.
    h.library.setSettings({
      autoPick: { glm: false },
      autoModelPool: [
        { agentId: 'codex', model: 'gpt' },
        { agentId: 'deepseek', model: 'r1' },
      ],
    })

    // 1. Without a task-level override, follow mode uses the Settings candidate pool (deepseek:r1).
    const settingsPoolTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.rev!,
      text: 'Use Settings pool',
      agentId: 'codex',
      options: { model: 'gpt' },
      stepModel: { mode: 'follow' },
    })
    await h.settle()
    await h.engine.report(h.sessionOf(settingsPoolTask.id, 'build'), doneReport)
    await h.settle()
    expect(h.engine.get(settingsPoolTask.id).rounds.find((r) => r.stepId === 'review')?.by).toEqual(
      {
        agentId: 'deepseek',
        model: 'r1',
        effort: null,
      },
    )

    // 2. A task-level candidate pool overrides Settings (and still ignores excluded glm).
    const taskPoolTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.rev!,
      text: 'Task pool overrides Settings',
      agentId: 'codex',
      options: { model: 'gpt' },
      stepModel: { mode: 'follow' },
    })
    await h.settle()
    await h.engine.setAutoPool(taskPoolTask.id, [
      { agentId: 'codex', model: 'gpt' },
      { agentId: 'glm', model: 'glm-4' },
      { agentId: 'claude-code', model: 'opus' },
    ])
    await h.engine.report(h.sessionOf(taskPoolTask.id, 'build'), doneReport)
    await h.settle()

    const overrideReview = h.engine.get(taskPoolTask.id).rounds.find((r) => r.stepId === 'review')
    expect(overrideReview?.by).toEqual({
      agentId: 'claude-code',
      model: 'opus',
      effort: null,
    })
    expect(overrideReview?.reason).toContain('Claude (opus)')
    h.engine.close()
  })

  it('keeps the same model without pausing and writes localized reasons when no other model exists in scope', async () => {
    const h = await harness({
      workflows: { rev: REVIEW_FLOW },
      agents: [
        agent('codex', ['gpt'], { harness: 'codex', name: 'Codex' }),
        agent('glm', ['glm-4'], { harness: 'glm', name: 'GLM' }),
      ],
      defaultStepAgent: () => ({ mode: 'session' }),
    })
    h.library.setSettings({ autoPick: { glm: false } })

    try {
      // English: no other allowed Auto agent exists -> keep codex:gpt, do not pause.
      setLocale('en')
      const enTask = await h.engine.start({
        projectPath: '/repo',
        workflowId: h.workflowIds.rev!,
        text: 'English fallback',
        agentId: 'codex',
        options: { model: 'gpt' },
      })
      await h.settle()
      await h.engine.report(h.sessionOf(enTask.id, 'build'), doneReport)
      await h.settle()

      const enView = h.engine.get(enTask.id)
      expect(enView.waiting).toHaveLength(0)
      const enReview = enView.rounds.find((r) => r.stepId === 'review')
      expect(enReview?.by).toEqual({ agentId: 'codex', model: 'gpt', effort: null })
      expect(enReview?.reason).toContain('No other usable model')

      // Chinese: same scenario under zh-CN locale writes a Chinese explanation.
      setLocale('zh-CN')
      const zhTask = await h.engine.start({
        projectPath: '/repo',
        workflowId: h.workflowIds.rev!,
        text: 'Chinese fallback',
        agentId: 'codex',
        options: { model: 'gpt' },
      })
      await h.settle()
      await h.engine.report(h.sessionOf(zhTask.id, 'build'), doneReport)
      await h.settle()

      const zhView = h.engine.get(zhTask.id)
      expect(zhView.waiting).toHaveLength(0)
      const zhReview = zhView.rounds.find((r) => r.stepId === 'review')
      expect(zhReview?.by).toEqual({ agentId: 'codex', model: 'gpt', effort: null })
      expect(zhReview?.reason).toContain('同一模型审查')

      // Pool scope with no other usable model (e.g. single-model task pool) also does not pause.
      const poolTask = await h.engine.start({
        projectPath: '/repo',
        workflowId: h.workflowIds.rev!,
        text: 'Single-model pool fallback',
        agentId: 'codex',
        options: { model: 'gpt' },
      })
      await h.settle()
      await h.engine.setAutoPool(poolTask.id, [{ agentId: 'codex', model: 'gpt' }])
      await h.engine.report(h.sessionOf(poolTask.id, 'build'), doneReport)
      await h.settle()

      const poolView = h.engine.get(poolTask.id)
      expect(poolView.waiting).toHaveLength(0)
      const poolReview = poolView.rounds.find((r) => r.stepId === 'review')
      expect(poolReview?.by).toEqual({ agentId: 'codex', model: 'gpt', effort: null })
      expect(poolReview?.reason).toContain('候选池')

      // Empty task pool override must not fall back to Settings agents; stays on same model.
      const emptyPoolTask = await h.engine.start({
        projectPath: '/repo',
        workflowId: h.workflowIds.rev!,
        text: 'Empty pool override',
        agentId: 'codex',
        options: { model: 'gpt' },
      })
      await h.settle()
      await h.engine.setAutoPool(emptyPoolTask.id, [])
      await h.engine.report(h.sessionOf(emptyPoolTask.id, 'build'), doneReport)
      await h.settle()

      const emptyView = h.engine.get(emptyPoolTask.id)
      expect(emptyView.waiting).toHaveLength(0)
      const emptyReview = emptyView.rounds.find((r) => r.stepId === 'review')
      expect(emptyReview?.by).toEqual({ agentId: 'codex', model: 'gpt', effort: null })
      expect(emptyReview?.reason).toContain('候选池')
    } finally {
      setLocale('en')
      h.engine.close()
    }
  })

  it('does not interfere with explicitly pinned reviewers even when Auto excludes them', async () => {
    const h = await harness({
      workflows: { rev: REVIEW_FLOW },
      agents: [
        agent('codex', ['gpt'], { harness: 'codex', name: 'Codex' }),
        agent('glm', ['glm-4'], { harness: 'glm', name: 'GLM' }),
        agent('deepseek', ['r1'], { harness: 'deepseek', name: 'DeepSeek' }),
      ],
      defaultStepAgent: () => ({ mode: 'session' }),
    })
    h.library.setSettings({ autoPick: { glm: false } })

    // Task pin to an Auto-excluded agent still runs on that pinned agent.
    const pinnedExcluded = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.rev!,
      text: 'Explicit task pin to excluded GLM',
      agentId: 'codex',
      options: { model: 'gpt' },
      pins: { review: { agentId: 'glm', model: 'glm-4', effort: null } },
    })
    await h.settle()
    await h.engine.report(h.sessionOf(pinnedExcluded.id, 'build'), doneReport)
    await h.settle()
    const excludedRound = h.engine.get(pinnedExcluded.id).rounds.find((r) => r.stepId === 'review')
    expect(excludedRound?.by).toEqual({ agentId: 'glm', model: 'glm-4', effort: null })
    expect(excludedRound?.pickedBy).toEqual({ kind: 'task_pin' })

    // Workflow pin to the same model as build is also respected without auto-switching.
    await h.library.setPin(h.workflowIds.rev!, 'review', {
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })
    const pinnedSame = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.rev!,
      text: 'Explicit workflow pin to same model',
      agentId: 'codex',
      options: { model: 'gpt' },
    })
    await h.settle()
    await h.engine.report(h.sessionOf(pinnedSame.id, 'build'), doneReport)
    await h.settle()
    const sameRound = h.engine.get(pinnedSame.id).rounds.find((r) => r.stepId === 'review')
    expect(sameRound?.by).toEqual({ agentId: 'codex', model: 'gpt', effort: null })
    expect(sameRound?.pickedBy).toEqual({ kind: 'workflow_pin' })
    h.engine.close()
  })

  it('enforces Auto scope in Auto default strategy across pick, autoPickLocal, fallback and start', async () => {
    const h = await harness({
      workflows: { rev: REVIEW_FLOW },
      agents: [
        agent('codex', ['gpt'], { harness: 'codex', name: 'Codex' }),
        agent('glm', ['glm-4'], { harness: 'glm', name: 'GLM' }),
        agent('deepseek', ['r1'], { harness: 'deepseek', name: 'DeepSeek' }),
        agent('opencode', ['o1'], { harness: 'opencode', name: 'OpenCode', disabled: true }),
      ],
      defaultStepAgent: () => ({ mode: 'auto' }),
    })
    h.library.setSettings({ autoPick: { glm: false } })

    // 1. Auto mode with excluded glm: facts omit glm, pick rejects glm, allowsAutoFallback rejects glm even with pool=null.
    const autoTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.rev!,
      text: 'Auto strategy respects excluded agents',
      agentId: 'codex',
      options: { model: 'gpt' },
    })
    await h.settle()
    const buildSession = h.sessionOf(autoTask.id, 'build')
    expect(h.engine.allowsAutoFallback(buildSession, 'glm', 'glm-4')).toBe(false)
    expect(h.engine.allowsAutoFallback(buildSession, 'deepseek', 'r1')).toBe(true)

    const reported = await h.engine.report(buildSession, doneReport)
    expect(reported.accepted).toBe(true)
    expect(reported.next).toEqual({ kind: 'pick', steps: ['review'] })
    expect(reported.facts?.agents.map((a) => a.id)).toEqual(['codex', 'deepseek'])

    const rejectedGlm = await h.engine.pick(buildSession, [
      { step: 'review', agent: 'glm', model: 'glm-4', effort: null, reason: 'try excluded' },
    ])
    expect(rejectedGlm.accepted).toBe(false)
    expect(rejectedGlm.checks[0]?.lines.find((l) => l.check === 'allowed')?.ok).toBe(false)

    const pickedDs = await h.engine.pick(buildSession, [
      { step: 'review', agent: 'deepseek', model: 'r1', effort: null, reason: 'allowed' },
    ])
    expect(pickedDs.accepted).toBe(true)
    await h.settle()
    expect(h.engine.get(autoTask.id).rounds.find((r) => r.stepId === 'review')?.by).toEqual({
      agentId: 'deepseek',
      model: 'r1',
      effort: null,
    })

    // 2. Auto mode where the only other agent is excluded: checkPick allows same-model review.
    h.library.setSettings({ autoPick: { glm: false, deepseek: false } })
    const soloAutoTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.rev!,
      text: 'Auto strategy single allowed model',
      agentId: 'codex',
      options: { model: 'gpt' },
    })
    await h.settle()
    const soloBuild = h.sessionOf(soloAutoTask.id, 'build')
    await h.engine.report(soloBuild, doneReport)
    const pickedSame = await h.engine.pick(soloBuild, [
      { step: 'review', agent: 'codex', model: 'gpt', effort: null, reason: 'only allowed' },
    ])
    expect(pickedSame.accepted).toBe(true)
    await h.settle()

    // 3. Auto mode structured-report autoPickLocal skips excluded glm and explains when keeping same model.
    const hStructured = await harness({
      workflows: { rev: REVIEW_FLOW },
      agents: [
        agent('codex', ['gpt'], { harness: 'codex', name: 'Codex' }),
        agent('glm', ['glm-4'], { harness: 'glm', name: 'GLM' }),
      ],
      defaultStepAgent: () => ({ mode: 'auto' }),
      usesStructuredReport: () => true,
    })
    hStructured.library.setSettings({ autoPick: { glm: false } })
    const structuredTask = await hStructured.engine.start({
      projectPath: '/repo',
      workflowId: hStructured.workflowIds.rev!,
      text: 'Structured autoPickLocal respects Auto scope',
      agentId: 'codex',
      options: { model: 'gpt' },
    })
    await hStructured.settle()
    hStructured.engine.turnEnded(hStructured.sessionOf(structuredTask.id, 'build'), {
      byUser: false,
      structuredReport: true,
      output: '```kettu-step-report\n{"outcome":"Done","note":"Built"}\n```',
    })
    await hStructured.settle()
    const structuredReview = hStructured.engine
      .get(structuredTask.id)
      .rounds.find((r) => r.stepId === 'review')
    expect(structuredReview?.by).toEqual({ agentId: 'codex', model: 'gpt', effort: null })
    expect(structuredReview?.reason).toContain('No other usable model')

    // 4. Follow-session start fallback from a disabled origin agent honors Settings autoModelPool.
    const hFallback = await harness({
      workflows: { rev: REVIEW_FLOW },
      agents: [
        agent('claude-code', ['sonnet'], { harness: 'claude-code', name: 'Claude' }),
        agent('codex', ['gpt'], { harness: 'codex', name: 'Codex' }),
        agent('opencode', ['o1'], { harness: 'opencode', name: 'OpenCode', disabled: true }),
      ],
      defaultStepAgent: () => ({ mode: 'session' }),
      sourceAgent: () => 'opencode',
      sourceOptions: () => ({ model: 'o1' }),
    })
    hFallback.library.setSettings({
      autoModelPool: [{ agentId: 'codex', model: 'gpt' }],
    })
    const fbTask = await hFallback.engine.start(
      {
        projectPath: '/repo',
        workflowId: hFallback.workflowIds.rev!,
        text: 'Disabled origin honors Auto pool',
        agentId: 'opencode',
        options: { model: 'o1' },
      },
      { sessionId: 'disabled-origin' },
    )
    await hFallback.settle()
    expect(hFallback.engine.get(fbTask.id).rounds[0]?.by).toEqual({
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })

    h.engine.close()
    hStructured.engine.close()
    hFallback.engine.close()
  })

  it('marks a step stuck with the disabled agent reason when resume or retry send is rejected (#11113)', async () => {
    const disabledError = new HostError(
      'agent_unavailable',
      'Codex is turned off. Turn it on in Settings › Agents to use it.',
      { agentId: 'codex' },
    )
    let rejectSend = false
    const h = await harness({
      workflows: { parallel: PARALLEL },
      agents: [
        agent('codex', ['gpt'], { harness: 'codex', name: 'Codex' }),
        agent('claude-code', ['opus'], { harness: 'claude-code', name: 'Claude' }),
      ],
      send: async () => {
        if (rejectSend) throw disabledError
      },
    })
    const task = await h.start('parallel', { agentId: 'codex', model: 'gpt' })
    const sid = h.sessionOf(task.id, 'split')

    // 1. Restart recovery while the step's agent is turned off: must stick with disabled reason,
    // free its working slot, and surface in needs instead of staying stuck in `working`.
    const restarted = await harness({
      workflows: { parallel: PARALLEL },
      stored: [...h.store.values()],
      live: [sid],
      agents: [
        agent('codex', ['gpt'], { harness: 'codex', name: 'Codex', disabled: true }),
        agent('claude-code', ['opus'], { harness: 'claude-code', name: 'Claude' }),
      ],
      send: async () => {
        throw disabledError
      },
    })
    await restarted.settle()
    const afterBoot = restarted.engine.get(task.id)
    expect(afterBoot.needsYou).toBe(true)
    expect(afterBoot.running).toBe(false)
    expect(afterBoot.rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: {
        reason: 'start_failed',
        detail: disabledError.message,
      },
    })
    expect(afterBoot.needs).toContainEqual(
      expect.objectContaining({
        kind: 'stuck',
        stepId: 'split',
        reason: 'start_failed',
        detail: disabledError.message,
      }),
    )
    expect(restarted.engine.working(sid)).toBe(false)
    restarted.engine.close()

    // 2. Retry after no_report while the step's agent is turned off: must also transition to stuck
    // naming the disabled agent instead of spinning in `working`.
    h.engine.turnEnded(sid, { byUser: false })
    await h.settle()
    h.engine.turnEnded(sid, { byUser: false })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })

    rejectSend = true
    await h.engine.retry(task.id, 'split', null)
    await h.settle()
    const afterRetry = h.engine.get(task.id)
    expect(afterRetry.needsYou).toBe(true)
    expect(afterRetry.running).toBe(false)
    expect(afterRetry.rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: {
        reason: 'start_failed',
        detail: disabledError.message,
      },
    })
    expect(afterRetry.needs).toContainEqual(
      expect.objectContaining({
        kind: 'stuck',
        stepId: 'split',
        reason: 'start_failed',
        detail: disabledError.message,
      }),
    )
    expect(h.engine.working(sid)).toBe(false)
    h.engine.close()
  })

  it('re-checks review_of cross-review separation on previous-round reuse in pool and non-pool modes (#11423)', async () => {
    const DESIGN_REVIEW_LOOP = `format: 2
name: Design Review Loop
limits:
  send_back: 5
steps:
  - id: design
    name: Design
    prompt: Draft the design.
    next: design-review
  - id: design-review
    name: Design Review
    options:
      review_of: [design]
    prompt: Review the design.
    branches:
      - label: Pass
        end: done
      - label: Fix
        to: design
`
    // 1. Auto model pool: Round 1 design=claude-code:sonnet, review=codex:gpt.
    // On rework Round 2, claude-code:sonnet hits its plan limit so design falls back to codex:gpt.
    // Round 2 of design-review must NOT silently self-review on codex:gpt: it blocks with pool_conflict(review),
    // switches if another in-pool model becomes usable, or runs only after explicit allowSharedReview.
    let claudeLimited = false
    const hPool = await harness({
      workflows: { loop: DESIGN_REVIEW_LOOP },
      agents: [
        agent('claude-code', ['sonnet'], {
          harness: 'claude-code',
          name: 'Claude',
          limits: () =>
            claudeLimited
              ? [
                  {
                    window: 'five_hour',
                    label: '5-hour',
                    usedPercent: 100,
                    resetsAt: Date.now() + 3_600_000,
                    state: 'reached',
                    observedAt: Date.now(),
                  },
                ]
              : [],
        }),
        agent('codex', ['gpt'], { harness: 'codex', name: 'Codex' }),
      ],
      defaultStepAgent: () => ({ mode: 'auto' }),
    })
    const poolTask = await hPool.engine.start({
      projectPath: '/repo',
      workflowId: hPool.workflowIds.loop!,
      text: 'Test cross-review after fallback',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      stepModel: {
        mode: 'auto',
        pool: [
          { agentId: 'claude-code', model: 'sonnet' },
          { agentId: 'codex', model: 'gpt' },
        ],
      },
    })
    await hPool.settle()
    expect(hPool.engine.get(poolTask.id).rounds[0]?.by).toMatchObject({
      agentId: 'claude-code',
      model: 'sonnet',
    })
    const designR1 = hPool.sessionOf(poolTask.id, 'design')
    const r1Report = await hPool.engine.report(designR1, {
      outcome: 'Done',
      note: 'Design v1',
      artifactId: null,
    })
    if (r1Report.next.kind === 'pick') {
      await hPool.engine.pick(designR1, [
        {
          step: 'design-review',
          agent: 'codex',
          model: 'gpt',
          effort: null,
          reason: 'cross-review',
        },
      ])
    }
    await hPool.settle()
    expect(
      hPool.engine.get(poolTask.id).rounds.find((r) => r.stepId === 'design-review')?.by,
    ).toMatchObject({ agentId: 'codex', model: 'gpt' })

    // Send back while claude-code:sonnet is rate-limited -> design Round 2 falls back to codex:gpt.
    claudeLimited = true
    await hPool.engine.report(hPool.sessionOf(poolTask.id, 'design-review'), {
      outcome: 'Fix',
      note: 'Revise',
      artifactId: null,
    })
    await hPool.settle()
    const designR2 = hPool.engine.get(poolTask.id).rounds.findLast((r) => r.stepId === 'design')!
    expect(designR2.by).toMatchObject({ agentId: 'codex', model: 'gpt' })

    // Complete design Round 2 on codex:gpt -> design-review Round 2 must pause with pool_conflict(review).
    await hPool.engine.report(hPool.sessionOf(poolTask.id, 'design'), {
      outcome: 'Done',
      note: 'Design v2',
      artifactId: null,
    })
    await hPool.settle()
    const blockedPool = hPool.engine.get(poolTask.id)
    expect(blockedPool.rounds.filter((r) => r.stepId === 'design-review')).toHaveLength(1)
    expect(blockedPool.waiting).toContainEqual(
      expect.objectContaining({
        stepId: 'design-review',
        blocked: expect.objectContaining({
          kind: 'pool_conflict',
          conflict: 'review',
          agentId: 'codex',
          model: 'gpt',
          reviewedSteps: ['design'],
        }),
      }),
    )

    // Once claude-code:sonnet becomes usable again, design-review switches to claude-code:sonnet.
    claudeLimited = false
    await hPool.engine.retry(poolTask.id, 'design-review', null)
    await hPool.settle()
    const reviewR2 = hPool.engine
      .get(poolTask.id)
      .rounds.findLast((r) => r.stepId === 'design-review')!
    expect(reviewR2.by).toMatchObject({ agentId: 'claude-code', model: 'sonnet' })
    hPool.engine.close()

    // 2. Non-pool mode (follow-session): when rework switches design to codex:gpt, design-review
    // Round 2 must not reuse codex:gpt and instead switches via applyCrossReviewAvoidance.
    const hFollow = await harness({
      workflows: { loop: DESIGN_REVIEW_LOOP },
      useRealDefault: true,
      agents: [
        agent('claude-code', ['sonnet'], { harness: 'claude-code', name: 'Claude' }),
        agent('codex', ['gpt'], { harness: 'codex', name: 'Codex' }),
      ],
    })
    const followTask = await hFollow.engine.start({
      projectPath: '/repo',
      workflowId: hFollow.workflowIds.loop!,
      text: 'Non-pool cross-review after pin',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
    })
    await hFollow.settle()
    await hFollow.engine.report(hFollow.sessionOf(followTask.id, 'design'), {
      outcome: 'Done',
      note: 'v1',
      artifactId: null,
    })
    await hFollow.settle()
    expect(
      hFollow.engine.get(followTask.id).rounds.find((r) => r.stepId === 'design-review')?.by
        ?.agentId,
    ).toBe('codex')

    // Pin design to codex and send back so Round 2 of design runs on codex.
    await hFollow.engine.pinStep(followTask.id, 'design', {
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })
    await hFollow.engine.report(hFollow.sessionOf(followTask.id, 'design-review'), {
      outcome: 'Fix',
      note: 'Revise',
      artifactId: null,
    })
    await hFollow.settle()
    expect(
      hFollow.engine.get(followTask.id).rounds.findLast((r) => r.stepId === 'design')?.by,
    ).toMatchObject({ agentId: 'codex', model: 'gpt' })

    await hFollow.engine.report(hFollow.sessionOf(followTask.id, 'design'), {
      outcome: 'Done',
      note: 'v2',
      artifactId: null,
    })
    await hFollow.settle()
    const followReviewR2 = hFollow.engine
      .get(followTask.id)
      .rounds.findLast((r) => r.stepId === 'design-review')!
    expect(followReviewR2.by?.agentId).toBe('claude-code')
    expect(followReviewR2.reason).toContain('Cross-review switched')
    hFollow.engine.close()
  })

  it('does not stop/re-run send_back_limit stuck rounds or unchanged-pick stuck rounds in pinStep (#11424)', async () => {
    const LIMIT_ONE_FLOW = `format: 2
name: Limit One Review
steps:
  - id: build
    name: Build
    prompt: Build it.
    next: review
  - id: review
    name: Review
    prompt: Review it.
    branches:
      - label: Pass
        end: done
      - label: Fix
        to: build
        limit: 1
`
    const h = await harness({
      workflows: { flow: LIMIT_ONE_FLOW },
      useRealDefault: true,
      agents: [agent('claude-code', ['opus', 'sonnet']), agent('codex', ['gpt'])],
    })
    const task = await h.start('flow', { agentId: 'claude-code', model: 'opus' })
    await h.engine.report(h.sessionOf(task.id, 'build'), {
      outcome: 'Done',
      note: 'v1',
      artifactId: null,
    })
    await h.settle()
    // First Fix succeeds (count 1 of limit 1).
    await h.engine.report(h.sessionOf(task.id, 'review'), {
      outcome: 'Fix',
      note: 'fix 1',
      artifactId: null,
    })
    await h.settle()
    await h.engine.report(h.sessionOf(task.id, 'build'), {
      outcome: 'Done',
      note: 'v2',
      artifactId: null,
    })
    await h.settle()
    // Second Fix hits send_back_limit -> completed review enters stuck(send_back_limit).
    await h.engine.report(h.sessionOf(task.id, 'review'), {
      outcome: 'Fix',
      note: 'fix 2',
      artifactId: null,
    })
    await h.settle()
    const beforePin = h.engine.get(task.id)
    const reviewStuck = beforePin.rounds.findLast((r) => r.stepId === 'review')!
    expect(reviewStuck).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'send_back_limit' },
    })

    // 1. Pinning a send_back_limit stuck step (same or different model) must keep the completed
    // stuck round intact and only record the pin for future runs.
    const createdBefore = h.created.length
    const roundsBefore = beforePin.rounds.length
    await h.engine.pinStep(task.id, 'review', {
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })
    await h.settle()
    const afterPinDifferent = h.engine.get(task.id)
    expect(afterPinDifferent.pins.review).toEqual({
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })
    expect(afterPinDifferent.rounds).toHaveLength(roundsBefore)
    expect(afterPinDifferent.rounds.findLast((r) => r.stepId === 'review')).toMatchObject({
      id: reviewStuck.id,
      state: 'stuck',
      stuck: { reason: 'send_back_limit' },
    })
    expect(h.created).toHaveLength(createdBefore)

    // 2. For a recoverable stuck round (no_report), re-applying the exact same pick must NOT
    // stop and re-run it; switching to a different pick still takes over cleanly.
    const task2 = await h.start('flow', { agentId: 'claude-code', model: 'opus' })
    const buildSid = h.sessionOf(task2.id, 'build')
    h.engine.turnEnded(buildSid, { byUser: false })
    await h.settle()
    h.engine.turnEnded(buildSid, { byUser: false })
    await h.settle()
    const stuckBuild = h.engine.get(task2.id).rounds[0]!
    expect(stuckBuild).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
      by: { agentId: 'claude-code', model: 'opus', effort: null },
    })

    const createdBeforeSame = h.created.length
    await h.engine.pinStep(task2.id, 'build', {
      agentId: 'claude-code',
      model: 'opus',
      effort: null,
    })
    await h.settle()
    expect(h.engine.get(task2.id).rounds).toHaveLength(1)
    expect(h.engine.get(task2.id).rounds[0]).toMatchObject({
      id: stuckBuild.id,
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })
    expect(h.created).toHaveLength(createdBeforeSame)

    // Switching to a different model DOES take over the recoverable stuck round.
    await h.engine.pinStep(task2.id, 'build', {
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })
    await h.settle()
    expect(h.engine.get(task2.id).rounds.map((r) => r.state)).toEqual(['stopped', 'working'])
    h.engine.close()
  })

  it('excludes never-started stopped rounds from max_rounds and reports effective vs stopped counts (#11425)', async () => {
    const CAPPED_FLOW = `format: 2
name: Capped Flow
limits:
  max_rounds: 2
steps:
  - id: build
    name: Build
    prompt: Build it.
    next: review
  - id: review
    name: Review
    prompt: Review it.
    branches:
      - label: Pass
        end: done
      - label: Fix
        to: build
`
    // 1. A round that failed before starting (start_failed -> retried -> stopped with startedAt=null)
    // must NOT consume a max_rounds slot.
    let failFirstStart = true
    const hUnstarted = await harness({
      workflows: { capped: CAPPED_FLOW },
      useRealDefault: true,
      starting: async () => {
        if (failFirstStart) {
          failFirstStart = false
          throw new Error('transient launch failure')
        }
      },
    })
    const t1 = await hUnstarted.start('capped', { agentId: 'claude-code', model: 'opus' })
    await hUnstarted.settle()
    expect(hUnstarted.engine.get(t1.id).rounds[0]).toMatchObject({
      state: 'stuck',
      startedAt: null,
      stuck: { reason: 'start_failed' },
    })
    await hUnstarted.engine.retry(t1.id, 'build', null)
    await hUnstarted.settle()
    expect(hUnstarted.engine.get(t1.id).rounds.map((r) => r.state)).toEqual(['stopped', 'working'])
    expect(hUnstarted.engine.get(t1.id).rounds[0]?.startedAt).toBeNull()

    // Completing build should start review (2 effective rounds + 1 never-started stopped = 2 counted <= 2).
    await hUnstarted.engine.report(hUnstarted.sessionOf(t1.id, 'build'), {
      outcome: 'Done',
      note: 'Built',
      artifactId: null,
    })
    await hUnstarted.settle()
    const afterBuild = hUnstarted.engine.get(t1.id)
    expect(afterBuild.circuitBreaker?.tripped).toBeNull()
    expect(afterBuild.rounds.findLast((r) => r.stepId === 'review')?.state).toBe('working')
    hUnstarted.engine.close()

    // 2. A round that DID start before being stopped still counts toward max_rounds to cap spend,
    // and tripping reports both effective and stopped counts in state, needs, and logs.
    const hStarted = await harness({
      workflows: { capped: CAPPED_FLOW },
      useRealDefault: true,
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
    })
    const t2 = await hStarted.start('capped', { agentId: 'claude-code', model: 'opus' })
    const firstBuildSid = hStarted.sessionOf(t2.id, 'build')
    hStarted.engine.turnEnded(firstBuildSid, { byUser: false })
    await hStarted.settle()
    hStarted.engine.turnEnded(firstBuildSid, { byUser: false })
    await hStarted.settle()
    // Switch model -> first started round becomes stopped (startedAt !== null), second starts.
    await hStarted.engine.pinStep(t2.id, 'build', {
      agentId: 'codex',
      model: 'gpt',
      effort: null,
    })
    await hStarted.settle()
    expect(hStarted.engine.get(t2.id).rounds[0]?.startedAt).not.toBeNull()

    // Finishing the second round hands off to review -> trips max_rounds (1 effective + 1 stopped = 2).
    await hStarted.engine.report(hStarted.sessionOf(t2.id, 'build'), {
      outcome: 'Done',
      note: 'Built',
      artifactId: null,
    })
    await hStarted.settle()
    const trippedView = hStarted.engine.get(t2.id)
    expect(trippedView.circuitBreaker?.tripped).toMatchObject({
      kind: 'max_rounds',
      rounds: 2,
      effectiveRounds: 1,
      stoppedRounds: 1,
      limit: 2,
    })
    expect(trippedView.needs).toContainEqual(
      expect.objectContaining({
        kind: 'circuit_breaker',
        reason: 'max_rounds',
        rounds: 2,
        effectiveRounds: 1,
        stoppedRounds: 1,
        limit: 2,
      }),
    )
    expect(
      hStarted.logs.some(
        (entry) =>
          entry.message.includes('tripped circuit breaker') &&
          entry.message.includes('effective=1') &&
          entry.message.includes('stopped=1'),
      ),
    ).toBe(true)
    hStarted.engine.close()
  })

  it('#11569: completeStep defers session cancellation and endedAt on merge conflict, exposes end_merge, handles remote steps, and recovers stranded tasks on restart', async () => {
    const COLLAB_PARALLEL = `format: 2
name: Collab Parallel
steps:
  - id: split
    name: Split
    mode: auto
    prompt: Split work.
    branches:
      - label: Done
        to: [a, b]
  - id: a
    name: Collab A
    mode: collab
    prompt: Collaborate on branch A.
    branches:
      - label: Ship
        end: done
  - id: b
    name: Branch B
    mode: auto
    prompt: Work on branch B.
    branches:
      - label: Done
        end: done
`
    // 1. Local collab step hitting a merge conflict keeps session alive, leaves endedAt null,
    // exposes end_merge without byAgent: true, and finishes cleanly once resolved.
    let conflicting = true
    let inMerge = false
    const h = await harness({
      workflows: { collabParallel: COLLAB_PARALLEL },
      useRealDefault: true,
      git: {
        merging: async () => inMerge,
        conflicts: async () => (inMerge && conflicting ? ['shared.txt'] : []),
      },
      merge: async () => {
        if (conflicting) {
          inMerge = true
          return { merged: false, conflicts: ['shared.txt'], error: null }
        }
        return { merged: true, conflicts: [], error: null }
      },
    })

    const task = await h.start('collabParallel')
    await h.settle()
    await h.engine.report(h.sessionOf(task.id, 'split'), {
      outcome: 'Done',
      note: 'Split done',
      artifactId: null,
    })
    await h.settle()

    const sidA = h.sessionOf(task.id, 'a')
    h.engine.turnEnded(sidA, { byUser: false })
    await h.settle()
    expect(h.store.get(task.id)!.rounds.find((r) => r.stepId === 'a')?.awaitingUser).toBe(true)

    const afterConflict = await h.engine.completeStep(task.id, {
      stepId: 'a',
      outcome: 'Ship',
      note: 'Ready to ship',
    })
    await h.settle()

    expect(h.cancelled).not.toContain(sidA)
    const storedAfterConflict = h.store.get(task.id)!
    const roundA = storedAfterConflict.rounds.find((r) => r.stepId === 'a')!
    expect(roundA.state).toBe('working')
    expect(roundA.endedAt).toBeNull()
    expect(roundA.awaitingUser).toBe(true)
    expect(storedAfterConflict.ending).toMatchObject({
      roundId: roundA.id,
      end: 'done',
      conflicts: ['shared.txt'],
      error: null,
    })
    expect(storedAfterConflict.ending?.byAgent).toBeUndefined()
    expect(afterConflict.status).toBe('running')
    expect(afterConflict.needs).toEqual([
      { kind: 'end_merge', stepId: 'a', conflicts: ['shared.txt'], error: null },
    ])
    expect(afterConflict.steps.find((s) => s.id === 'a')?.state).toBe('error')

    // Retrying while conflict remains unresolved keeps end_merge without faking byAgent: true.
    const stillConflicted = await h.engine.retry(task.id, 'a', null)
    expect(stillConflicted.status).toBe('running')
    expect(h.store.get(task.id)!.ending?.byAgent).toBeUndefined()
    expect(stillConflicted.needs).toEqual([
      { kind: 'end_merge', stepId: 'a', conflicts: ['shared.txt'], error: null },
    ])

    // Once resolved, retry finishes the task cleanly.
    conflicting = false
    inMerge = false
    const finished = await h.engine.retry(task.id, 'a', null)
    await h.settle()
    expect(finished.status).toBe('done')
    const doneRoundA = h.store.get(task.id)!.rounds.find((r) => r.stepId === 'a')!
    expect(doneRoundA.state).toBe('done')
    expect(doneRoundA.endedAt).not.toBeNull()
    h.engine.close()

    // 2. Normal completeStep (no conflict) still cancels the step session and sets endedAt.
    const hOk = await harness({
      workflows: { collabParallel: COLLAB_PARALLEL },
      useRealDefault: true,
    })
    const okTask = await hOk.start('collabParallel')
    await hOk.settle()
    await hOk.engine.report(hOk.sessionOf(okTask.id, 'split'), {
      outcome: 'Done',
      note: 'Split done',
      artifactId: null,
    })
    await hOk.settle()
    const okSidA = hOk.sessionOf(okTask.id, 'a')
    const completedOk = await hOk.engine.completeStep(okTask.id, {
      stepId: 'a',
      outcome: 'Ship',
      note: 'Clean finish',
    })
    await hOk.settle()
    expect(completedOk.status).toBe('done')
    expect(hOk.cancelled).toContain(okSidA)
    expect(hOk.store.get(okTask.id)!.rounds.find((r) => r.stepId === 'a')?.endedAt).not.toBeNull()
    hOk.engine.close()

    // 3. Remote collab step hitting a merge conflict does not send stop_session until merge succeeds.
    const remoteCalls: HostBridgeCall[] = []
    let remoteConflict = true
    let remoteMerging = false
    const remoteBase = await harness({
      workflows: { collabParallel: COLLAB_PARALLEL },
      useRealDefault: true,
    })
    const seededRemoteTask = await remoteBase.start('collabParallel')
    await remoteBase.settle()
    await remoteBase.engine.report(remoteBase.sessionOf(seededRemoteTask.id, 'split'), {
      outcome: 'Done',
      note: 'Split',
      artifactId: null,
    })
    await remoteBase.settle()
    const remoteRecord = structuredClone(remoteBase.store.get(seededRemoteTask.id)!)
    remoteBase.engine.close()
    const remoteRoundA = remoteRecord.rounds.find((r) => r.stepId === 'a')!
    remoteRoundA.hostId = 'remote-host'
    remoteRoundA.hostName = 'Remote Host'
    remoteRoundA.sessionId = 'remote-sid-a'
    remoteRoundA.awaitingUser = true
    const remoteRoundB = remoteRecord.rounds.find((r) => r.stepId === 'b')!
    remoteRoundB.state = 'done'
    remoteRoundB.endedAt = Date.now()

    const hRemote = await harness({
      workflows: { collabParallel: COLLAB_PARALLEL },
      stored: [remoteRecord],
      useRealDefault: true,
      git: {
        merging: async () => remoteMerging,
        conflicts: async () => (remoteMerging && remoteConflict ? ['shared.txt'] : []),
      },
      merge: async () => {
        if (remoteConflict) {
          remoteMerging = true
          return { merged: false, conflicts: ['shared.txt'], error: null }
        }
        return { merged: true, conflicts: [], error: null }
      },
      remote: {
        selfHostId: () => 'local-host',
        selfHostName: () => 'Local Host',
        call: async (call): Promise<HostBridgeAnswer> => {
          remoteCalls.push(call)
          if (call.kind === 'inspect_session') {
            return {
              ok: true,
              data: {
                summary: {
                  id: call.sessionId,
                  status: 'idle',
                  permissionCount: 0,
                  lastTurn: { endedAt: 100, reason: 'end_turn' },
                },
                lastReply: 'Waiting for your review',
              },
            }
          }
          return { ok: true, data: {} }
        },
      },
    })
    await hRemote.settle()
    remoteCalls.length = 0

    const remoteConflictView = await hRemote.engine.completeStep(remoteRecord.id, {
      stepId: 'a',
      outcome: 'Ship',
    })
    await hRemote.settle()
    expect(remoteCalls.some((c) => c.kind === 'stop_session')).toBe(false)
    expect(hRemote.store.get(remoteRecord.id)!.ending?.byAgent).toBeUndefined()
    expect(
      hRemote.store.get(remoteRecord.id)!.rounds.find((r) => r.stepId === 'a')?.endedAt,
    ).toBeNull()
    expect(remoteConflictView.needs).toEqual([
      { kind: 'end_merge', stepId: 'a', conflicts: ['shared.txt'], error: null },
    ])

    remoteConflict = false
    remoteMerging = false
    const remoteDoneView = await hRemote.engine.completeStep(remoteRecord.id, {
      stepId: 'a',
      outcome: 'Ship',
    })
    await hRemote.settle()
    expect(remoteDoneView.status).toBe('done')
    expect(remoteCalls.some((c) => c.kind === 'stop_session')).toBe(true)
    hRemote.engine.close()

    // 4. Restart recovery repairs tasks already persisted in the broken working + endedAt + byAgent state.
    const strandedLocal = structuredClone(remoteRecord)
    strandedLocal.id = 't-strandedlocal'
    const sLocalRound = strandedLocal.rounds.find((r) => r.stepId === 'a')!
    delete sLocalRound.hostId
    delete sLocalRound.hostName
    sLocalRound.sessionId = 's-stranded-local'
    sLocalRound.state = 'working'
    sLocalRound.endedAt = 5000
    delete sLocalRound.awaitingUser
    sLocalRound.outcome = 'Ship'
    strandedLocal.ending = {
      roundId: sLocalRound.id,
      end: 'done',
      lane: sLocalRound.lane,
      conflicts: ['shared.txt'],
      error: null,
      byAgent: true,
    }

    const strandedRemote = structuredClone(remoteRecord)
    strandedRemote.id = 't-strandedremot'
    const sRemoteRound = strandedRemote.rounds.find((r) => r.stepId === 'a')!
    sRemoteRound.state = 'working'
    sRemoteRound.endedAt = 5000
    delete sRemoteRound.awaitingUser
    sRemoteRound.outcome = 'Ship'
    strandedRemote.ending = {
      roundId: sRemoteRound.id,
      end: 'done',
      lane: sRemoteRound.lane,
      conflicts: ['shared.txt'],
      error: null,
      byAgent: true,
    }

    const hRecovered = await harness({
      workflows: { collabParallel: COLLAB_PARALLEL },
      stored: [strandedLocal, strandedRemote],
      live: ['s-stranded-local'],
      useRealDefault: true,
      remote: {
        selfHostId: () => 'local-host',
        selfHostName: () => 'Local Host',
        call: async () => ({ ok: true, data: {} }),
      },
    })
    await hRecovered.settle()

    for (const id of [strandedLocal.id, strandedRemote.id]) {
      const view = hRecovered.engine.get(id)
      const persisted = hRecovered.store.get(id)!
      const round = persisted.rounds.find((r) => r.stepId === 'a')!
      expect(persisted.ending?.byAgent).toBeUndefined()
      expect(round.endedAt).toBeNull()
      expect(round.awaitingUser).toBe(true)
      expect(view.running).toBe(false)
      expect(view.needs).toEqual([
        { kind: 'end_merge', stepId: 'a', conflicts: ['shared.txt'], error: null },
      ])
    }
    expect(hRecovered.sent.filter((m) => m.sessionId === 's-stranded-local')).toHaveLength(0)

    // User can resolve conflicts and retry to complete recovered tasks cleanly.
    const retriedLocal = await hRecovered.engine.retry(strandedLocal.id, 'a', null)
    const retriedRemote = await hRecovered.engine.retry(strandedRemote.id, 'a', null)
    expect(retriedLocal.status).toBe('done')
    expect(retriedRemote.status).toBe('done')
    hRecovered.engine.close()
  })

  it('#11570: excludes ended, cancelled, and breaker-tripped idle time from circuitBreaker.pausedMs across retriggerStep and cancel', async () => {
    const SIMPLE_BREAKER_FLOW = `format: 2
name: Simple Breaker
limits:
  max_duration_minutes: 15
steps:
  - id: build
    name: Build
    mode: auto
    prompt: Build it.
    branches:
      - label: Done
        end: done
`
    let clock = 10_000_000
    const hs = await harness({
      workflows: { simple: SIMPLE_BREAKER_FLOW },
      useRealDefault: true,
      now: () => clock,
    })

    // 1. Completed task left idle past maxDurationMinutes retriggers without tripping max_duration.
    const doneTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.simple!,
      text: 'Done then retrigger',
      agentId: 'claude-code',
      options: { model: 'opus' },
      maxRounds: null,
      maxDurationMinutes: 15,
    })
    await hs.settle()
    clock += 3 * 60_000
    await hs.engine.report(hs.sessionOf(doneTask.id, 'build'), {
      outcome: 'Done',
      note: 'Finished fast',
      artifactId: null,
    })
    await hs.settle()
    expect(hs.engine.get(doneTask.id).status).toBe('done')

    // Idle for 60 minutes (> 15m cap), then retrigger.
    clock += 60 * 60_000
    const retriggeredDone = await hs.engine.retriggerStep(doneTask.id, {
      stepId: 'build',
      text: 'Run another pass',
    })
    await hs.settle()
    expect(retriggeredDone.status).toBe('running')
    expect(retriggeredDone.circuitBreaker?.tripped).toBeNull()
    expect(retriggeredDone.circuitBreaker?.pausedMs).toBe(60 * 60_000)
    expect(hs.engine.get(doneTask.id).rounds.at(-1)?.state).toBe('working')

    // 11 more active minutes (14m active total < 15m cap) does not trip; 1 more minute (15m) trips.
    clock += 11 * 60_000
    hs.engine.checkCircuitBreakers()
    await hs.settle()
    expect(hs.engine.get(doneTask.id).circuitBreaker?.tripped).toBeNull()

    clock += 1 * 60_000
    hs.engine.checkCircuitBreakers()
    await hs.settle()
    expect(hs.engine.get(doneTask.id).circuitBreaker?.tripped?.kind).toBe('max_duration')

    // 2. Cancelling a breaker-tripped task records tripped pause time in pausedMs,
    // and retriggering later also excludes the cancelled idle period.
    const trippedTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.simple!,
      text: 'Trip max_rounds, cancel, then retrigger',
      agentId: 'claude-code',
      options: { model: 'opus' },
      maxRounds: 1,
      maxDurationMinutes: 15,
    })
    await hs.settle()
    clock += 2 * 60_000
    await hs.engine.report(hs.sessionOf(trippedTask.id, 'build'), {
      outcome: 'Done',
      note: 'Round 1',
      artifactId: null,
    })
    await hs.settle()

    // Retrigger on an ended task after 20m idle -> creates round 2 -> trips max_rounds (cap 1).
    clock += 20 * 60_000
    await hs.engine.retriggerStep(trippedTask.id, { stepId: 'build', text: 'Trip rounds' })
    await hs.settle()
    expect(hs.engine.get(trippedTask.id).circuitBreaker?.tripped?.kind).toBe('max_rounds')

    // Stay tripped for 40m, then cancel -> pausedMs must accumulate the 40m tripped duration (20 + 40 = 60m).
    clock += 40 * 60_000
    const cancelled = await hs.engine.cancel(trippedTask.id)
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.circuitBreaker?.tripped).toBeNull()
    expect(cancelled.circuitBreaker?.pausedMs).toBe(60 * 60_000)

    // 3. Cancelling a normally running task and retriggering after > maxDurationMinutes works too.
    const cancelTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.simple!,
      text: 'Cancel then retrigger',
      agentId: 'claude-code',
      options: { model: 'opus' },
      maxRounds: null,
      maxDurationMinutes: 15,
    })
    await hs.settle()
    clock += 4 * 60_000
    await hs.engine.cancel(cancelTask.id)
    clock += 45 * 60_000
    const reopened = await hs.engine.retriggerStep(cancelTask.id, {
      stepId: 'build',
      text: 'Resume after cancel',
    })
    await hs.settle()
    expect(reopened.status).toBe('running')
    expect(reopened.circuitBreaker?.tripped).toBeNull()
    expect(reopened.circuitBreaker?.pausedMs).toBe(45 * 60_000)
    expect(hs.engine.get(cancelTask.id).rounds.at(-1)?.state).toBe('working')
    hs.engine.close()
  })

  it('#11571: enforces locked, follow, autoPick, and default-model cross-review rules in allowsAutoFallback', async () => {
    const CROSS_REVIEW_FLOW = `format: 1
name: Cross Review
steps:
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        to: review
  - id: review
    name: Review
    review_of: [build]
    prompt: Review it.
    outcomes:
      - name: Pass
        end: done
`
    const hs = await harness({
      workflows: { rev: CROSS_REVIEW_FLOW },
      agents: [
        agent('codex', ['gpt-5.4', 'gpt-5.2'], {
          harness: 'codex',
          name: 'Codex 1',
          defaultModel: 'gpt-5.4',
        }),
        agent('codex~2' as AgentId, ['gpt-5.4', 'gpt-5.2'], {
          harness: 'codex',
          name: 'Codex 2',
          defaultModel: 'gpt-5.4',
        }),
        agent('codex~3' as AgentId, ['gpt-5.4', 'gpt-5.2'], {
          harness: 'codex',
          name: 'Codex 3',
          defaultModel: null,
        }),
        agent('codex~excl' as AgentId, ['gpt-5.4'], {
          harness: 'codex',
          name: 'Codex Excluded',
          defaultModel: 'gpt-5.4',
        }),
        agent('codex~key' as AgentId, ['gpt-5.4'], {
          harness: 'codex',
          name: 'Codex API Key',
          apiKey: true,
          defaultModel: 'gpt-5.4',
        }),
        agent('claude-code', ['opus'], {
          harness: 'claude-code',
          name: 'Claude',
          defaultModel: 'opus',
        }),
      ],
      defaultStepAgent: () => ({ mode: 'auto' }),
    })
    hs.library.setSettings({
      autoPick: { ['codex~excl' as AgentId]: false },
    })

    // 1. Locked task never permits automatic account fallback.
    const lockedTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.rev!,
      text: 'Locked task',
      agentId: 'codex',
      options: { model: 'gpt-5.4' },
      stepModel: {
        mode: 'locked',
        pick: { agentId: 'codex', model: 'gpt-5.4', effort: null },
      },
    })
    await hs.settle()
    const lockedSid = hs.sessionOf(lockedTask.id, 'build')
    expect(hs.engine.allowsAutoFallback(lockedSid, 'codex~2' as AgentId, 'gpt-5.4')).toBe(false)

    // 2. Follow task enforces autoPick exclusions, API-key billing policy, and cross-review.
    const followTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.rev!,
      text: 'Follow task',
      agentId: 'codex',
      options: { model: 'gpt-5.4' },
      stepModel: { mode: 'follow' },
    })
    await hs.settle()
    const followBuildSid = hs.sessionOf(followTask.id, 'build')
    expect(hs.engine.allowsAutoFallback(followBuildSid, 'codex~excl' as AgentId, 'gpt-5.4')).toBe(
      false,
    )
    expect(hs.engine.allowsAutoFallback(followBuildSid, 'codex~key' as AgentId, 'gpt-5.4')).toBe(
      false,
    )
    expect(hs.engine.allowsAutoFallback(followBuildSid, 'codex~2' as AgentId, 'gpt-5.4')).toBe(true)

    await hs.engine.report(followBuildSid, {
      outcome: 'Done',
      note: 'Built on codex',
      artifactId: null,
    })
    await hs.settle()
    const followReviewSid = hs.sessionOf(followTask.id, 'review')
    expect(hs.engine.allowsAutoFallback(followReviewSid, 'codex', 'gpt-5.4')).toBe(false)
    expect(hs.engine.allowsAutoFallback(followReviewSid, 'codex~excl' as AgentId, 'gpt-5.4')).toBe(
      false,
    )
    expect(hs.engine.allowsAutoFallback(followReviewSid, 'codex~2' as AgentId, 'gpt-5.4')).toBe(
      true,
    )

    // Follow task with a Settings autoModelPool also enforces that pool on cross-review steps.
    hs.library.setSettings({
      autoModelPool: [
        { agentId: 'claude-code', model: 'opus' },
        { agentId: 'codex~2' as AgentId, model: 'gpt-5.4' },
      ],
    })
    const pooledFollowTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.rev!,
      text: 'Follow task with settings pool',
      agentId: 'codex',
      options: { model: 'gpt-5.4' },
      stepModel: { mode: 'follow' },
    })
    await hs.settle()
    await hs.engine.report(hs.sessionOf(pooledFollowTask.id, 'build'), {
      outcome: 'Done',
      note: 'Built on codex',
      artifactId: null,
    })
    await hs.settle()
    const pooledFollowReviewSid = hs.sessionOf(pooledFollowTask.id, 'review')
    expect(
      hs.engine.allowsAutoFallback(pooledFollowReviewSid, 'codex~3' as AgentId, 'gpt-5.4'),
    ).toBe(false)
    expect(
      hs.engine.allowsAutoFallback(pooledFollowReviewSid, 'codex~2' as AgentId, 'gpt-5.4'),
    ).toBe(true)
    hs.library.setSettings({ autoModelPool: null })

    // 3. Auto task with prior round.model === null resolves defaultModel and conservatively rejects unknown defaults.
    const autoTask = await hs.engine.start({
      projectPath: '/repo',
      workflowId: hs.workflowIds.rev!,
      text: 'Auto null-model cross-review',
      agentId: 'codex~2' as AgentId,
      options: {},
      stepModel: { mode: 'auto', pool: null },
    })
    await hs.settle()
    const storedAuto = hs.store.get(autoTask.id)!
    const autoBuildRound = storedAuto.rounds.find((r) => r.stepId === 'build')!
    // Simulate build round running on codex~2 with default model recorded as null.
    const liveTask = (hs.engine as unknown as { tasks: Map<string, TaskRecord> }).tasks.get(
      autoTask.id,
    )!
    liveTask.rounds.find((r) => r.id === autoBuildRound.id)!.by = {
      agentId: 'codex~2' as AgentId,
      model: null,
      effort: null,
    }
    const autoBuildSid = hs.sessionOf(autoTask.id, 'build')
    await hs.engine.report(autoBuildSid, {
      outcome: 'Done',
      note: 'Built with default model',
      artifactId: null,
    })
    await hs.engine.pick(autoBuildSid, [
      { step: 'review', agent: 'codex', model: 'gpt-5.4', effort: null, reason: 'cross-review' },
    ])
    await hs.settle()
    const autoReviewSid = hs.sessionOf(autoTask.id, 'review')
    // codex~2 defaultModel is gpt-5.4 -> fallback to (codex~2, gpt-5.4) rejected; (codex~2, gpt-5.2) allowed.
    expect(hs.engine.allowsAutoFallback(autoReviewSid, 'codex~2' as AgentId, 'gpt-5.4')).toBe(false)
    expect(hs.engine.allowsAutoFallback(autoReviewSid, 'codex~2' as AgentId, 'gpt-5.2')).toBe(true)
    // Normal different account on auto task remains allowed.
    expect(hs.engine.allowsAutoFallback(autoReviewSid, 'codex~3' as AgentId, 'gpt-5.4')).toBe(true)

    // When prior round ran with model: null on an agent whose defaultModel cannot be resolved (codex~3),
    // fallback to codex~3 is conservatively rejected while other accounts remain allowed.
    liveTask.rounds.find((r) => r.id === autoBuildRound.id)!.by = {
      agentId: 'codex~3' as AgentId,
      model: null,
      effort: null,
    }
    expect(hs.engine.allowsAutoFallback(autoReviewSid, 'codex~3' as AgentId, 'gpt-5.4')).toBe(false)
    expect(hs.engine.allowsAutoFallback(autoReviewSid, 'codex~2' as AgentId, 'gpt-5.4')).toBe(true)
    hs.engine.close()
  })

  it('resolves effective base permission before applying step options.permission ceiling without widening (#12171)', async () => {
    const cappedWorkflow = [
      'format: 2',
      'name: Capped Steps',
      'steps:',
      '  - id: ask-cap',
      '    name: Ask Cap',
      '    prompt: Plan carefully',
      '    next: auto-cap',
      '    options:',
      '      permission: ask',
      '  - id: auto-cap',
      '    name: Auto Cap',
      '    prompt: Execute within ceiling',
      '    next: done',
      '    options:',
      '      permission: auto',
    ].join('\n')

    const claudeAskDefault: TaskPermissionPolicy = {
      source: 'inherited',
      level: 'ask',
      agentId: 'claude-code',
      mode: 'default',
    }
    const codexFullDefault: TaskPermissionPolicy = {
      source: 'inherited',
      level: 'full-access',
      agentId: 'codex',
      mode: 'agent-full-access',
    }

    // 1. Task started from unranked OpenCode plan mode:
    //    - Step 1 (opencode, permission: ask) preserves opencode/plan with ceiling: 'ask'.
    //    - Step 2 (pinned to claude-code, permission: auto) resolves claude-code's Ask default
    //      first and keeps Ask instead of widening to Auto.
    const h = await harness({
      workflows: { capped: cappedWorkflow },
      agents: [
        agent('opencode', ['default'], { harness: 'opencode' }),
        agent('claude-code', ['opus']),
        agent('codex', ['gpt']),
      ],
      defaultPermission: (agentId) =>
        agentId === 'claude-code'
          ? claudeAskDefault
          : agentId === 'codex'
            ? codexFullDefault
            : null,
    })
    const [wf] = await h.library.list()
    const wfId = wf!.id

    const unrankedTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: wfId,
      text: 'Unranked plan task',
      pace: 'balanced',
      agentId: 'opencode',
      options: { model: 'default', mode: 'plan' },
      pins: {
        'ask-cap': { agentId: 'opencode', model: 'default', effort: null },
        'auto-cap': { agentId: 'claude-code', model: 'opus', effort: null },
      },
    })
    await h.settle()
    expect(unrankedTask.permission).toEqual({
      source: 'explicit',
      level: null,
      agentId: 'opencode',
      mode: 'plan',
    })
    expect(h.created[0]!.agentId).toBe('opencode')
    expect(h.created[0]!.permission).toEqual({
      source: 'explicit',
      level: null,
      agentId: 'opencode',
      mode: 'plan',
      ceiling: 'ask',
    })

    await h.engine.report(h.sessionOf(unrankedTask.id, 'ask-cap'), {
      outcome: 'Done',
      note: 'Plan ready',
      artifactId: null,
    })
    await h.settle()
    expect(h.created[1]!.agentId).toBe('claude-code')
    expect(h.created[1]!.permission).toEqual(claudeAskDefault)

    // 2. Task with null policy (unranked starter without mode, no default for opencode):
    //    - Step 1 (opencode, permission: ask) gets ceiling-only policy without granting a level.
    //    - Step 2 pinned to claude-code (default Ask) with permission: auto stays Ask.
    const nullTaskClaude = await h.engine.start({
      projectPath: '/repo',
      workflowId: wfId,
      text: 'Null policy task to Claude Ask',
      pace: 'balanced',
      agentId: 'opencode',
      options: { model: 'default' },
      pins: {
        'ask-cap': { agentId: 'opencode', model: 'default', effort: null },
        'auto-cap': { agentId: 'claude-code', model: 'opus', effort: null },
      },
    })
    await h.settle()
    expect(nullTaskClaude.permission).toBeUndefined()
    expect(h.created[2]!.permission).toEqual({ source: 'explicit', level: null, ceiling: 'ask' })

    await h.engine.report(h.sessionOf(nullTaskClaude.id, 'ask-cap'), {
      outcome: 'Done',
      note: 'Proceed to Claude',
      artifactId: null,
    })
    await h.settle()
    expect(h.created[3]!.agentId).toBe('claude-code')
    expect(h.created[3]!.permission).toEqual(claudeAskDefault)

    // 3. Task with null policy stepping onto codex (configured default Full access) with
    //    permission: auto narrows Full access down to Auto.
    const nullTaskCodex = await h.engine.start({
      projectPath: '/repo',
      workflowId: wfId,
      text: 'Null policy task to Codex Full',
      pace: 'balanced',
      agentId: 'opencode',
      options: { model: 'default' },
      pins: {
        'ask-cap': { agentId: 'opencode', model: 'default', effort: null },
        'auto-cap': { agentId: 'codex', model: 'gpt', effort: null },
      },
    })
    await h.settle()
    expect(nullTaskCodex.permission).toBeUndefined()
    await h.engine.report(h.sessionOf(nullTaskCodex.id, 'ask-cap'), {
      outcome: 'Done',
      note: 'Proceed to Codex',
      artifactId: null,
    })
    await h.settle()
    expect(h.created[5]!.agentId).toBe('codex')
    expect(h.created[5]!.permission).toEqual({ source: 'explicit', level: 'auto' })

    // 4. Ranked task policy (ask) + wider step ceiling (auto) stays ask; ranked policy
    //    (full-access) + narrower step ceilings narrow to ask and auto respectively.
    const claudePins = {
      'ask-cap': { agentId: 'claude-code' as const, model: 'opus', effort: null },
      'auto-cap': { agentId: 'claude-code' as const, model: 'opus', effort: null },
    }
    const rankedAskTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: wfId,
      text: 'Ranked ask task',
      pace: 'balanced',
      agentId: 'claude-code',
      options: { model: 'opus' },
      permissionMode: 'ask',
      pins: claudePins,
    })
    await h.settle()
    expect(h.created[6]!.permission).toEqual({ source: 'explicit', level: 'ask' })
    await h.engine.report(h.sessionOf(rankedAskTask.id, 'ask-cap'), {
      outcome: 'Done',
      note: 'Next',
      artifactId: null,
    })
    await h.settle()
    expect(h.created[7]!.permission).toEqual({ source: 'explicit', level: 'ask' })

    const rankedFullTask = await h.engine.start({
      projectPath: '/repo',
      workflowId: wfId,
      text: 'Ranked full-access task',
      pace: 'balanced',
      agentId: 'claude-code',
      options: { model: 'opus' },
      permissionMode: 'full-access',
      pins: claudePins,
    })
    await h.settle()
    expect(h.created[8]!.permission).toEqual({ source: 'explicit', level: 'ask' })
    await h.engine.report(h.sessionOf(rankedFullTask.id, 'ask-cap'), {
      outcome: 'Done',
      note: 'Next',
      artifactId: null,
    })
    await h.settle()
    expect(h.created[9]!.permission).toEqual({ source: 'explicit', level: 'auto' })
    h.engine.close()
  })
})

describe('a step whose model may not be used (#12814)', () => {
  const FLOW = (role: string): string => `format: 1
name: Build and check
steps:
  - id: build
    name: Build
    prompt: Build it.
    outcomes:
      - name: Done
        to: check
  - id: check
    name: Check${role}
    prompt: Check it.
    outcomes:
      - name: Done
        end: done
`
  const PIN: StepPick = { agentId: 'codex', model: 'gpt', effort: null }

  async function pinnedCheck(options: {
    role?: boolean
    mode: 'auto' | 'session'
    pool: { agentId: AgentId; model: string }[]
    agents?: WorkflowAgent[]
    pin?: StepPick
    stepModel?: { mode: 'locked'; pick: StepPick }
  }) {
    const h = await harness({
      workflows: { flow: FLOW(options.role ? '\n    role: reviewer' : '') },
      agents: options.agents ?? [
        agent('claude-code', ['sonnet', 'opus']),
        agent('codex', ['gpt', 'mini']),
      ],
      defaultStepAgent: () => ({ mode: options.mode }),
    })
    h.library.setSettings({ autoModelPool: options.pool })
    const task = await h.engine.start({
      projectPath: '/repo',
      workflowId: h.workflowIds.flow!,
      text: 'Add an export button',
      agentId: 'claude-code',
      options: { model: 'sonnet' },
      ...(options.stepModel ? { stepModel: options.stepModel } : {}),
    })
    await h.settle()
    if (options.pin) await h.engine.pinStep(task.id, 'check', options.pin)
    const finishBuild = async () => {
      await h.engine.report(h.sessionOf(task.id, 'build'), {
        outcome: 'Done',
        note: 'Built',
        artifactId: null,
      })
      await h.settle()
    }
    return { h, task, finishBuild }
  }

  it('waits with a reason when the agent no longer offers the pinned model, and starts once it does', async () => {
    const agents = [agent('claude-code', ['sonnet']), agent('codex', ['gpt'])]
    const { h, task, finishBuild } = await pinnedCheck({
      mode: 'auto',
      pool: [
        { agentId: 'claude-code', model: 'sonnet' },
        { agentId: 'codex', model: 'gpt' },
      ],
      agents,
      pin: PIN,
    })
    const offered = agents[1]!.models
    agents[1]!.models = agent('codex', ['mini']).models
    await finishBuild()
    const waits = h.store.get(task.id)!
    expect(waits.rounds.map((r) => r.stepId)).toEqual(['build'])
    expect(waits.waiting[0]?.blocked).toEqual({
      kind: 'unusable',
      agentId: 'codex',
      why: 'model',
    })

    agents[1]!.models = offered
    h.engine.recheck()
    await h.settle()
    expect(h.engine.get(task.id).rounds.at(-1)).toMatchObject({ stepId: 'check', state: 'working' })
    expect(h.created.at(-1)).toMatchObject({ agentId: 'codex' })
    h.engine.close()
  })

  it.each([
    ['its pin', { pin: PIN }],
    ['the model the task is locked to', { stepModel: { mode: 'locked' as const, pick: PIN } }],
  ])('runs a step with a role on %s outside Auto mode, whatever the pool', async (_name, fixed) => {
    const { h, task, finishBuild } = await pinnedCheck({
      role: true,
      mode: 'session',
      pool: [{ agentId: 'claude-code', model: 'sonnet' }],
      ...fixed,
    })
    await finishBuild()
    const { rounds } = h.store.get(task.id)!
    expect(rounds.map((r) => [r.stepId, r.state])).toEqual([
      ['build', 'done'],
      ['check', 'working'],
    ])
    expect(rounds[1]!.by).toMatchObject({ agentId: 'codex', model: 'gpt' })
    h.engine.close()
  })

  it('stops when choosing again gives the choice that was just refused', async () => {
    const pool = [{ agentId: 'claude-code' as AgentId, model: 'sonnet' }]
    const { h, task, finishBuild } = await pinnedCheck({ mode: 'session', pool, pin: PIN })
    // The choice and the start disagree about the pool, as they did before they shared one rule.
    let asked = 0
    vi.spyOn(
      h.engine as unknown as { poolFor: () => typeof pool | null },
      'poolFor',
    ).mockImplementation(() => (asked++ % 2 === 0 ? null : pool))
    await finishBuild()
    const { rounds } = h.store.get(task.id)!
    expect(rounds.map((r) => [r.stepId, r.state])).toEqual([
      ['build', 'done'],
      ['check', 'stopped'],
      ['check', 'stuck'],
    ])
    expect(rounds[2]!.stuck).toMatchObject({ reason: 'start_failed' })
    h.engine.close()
  })

  it('cleans a record the endless queueing filled, and carries the task on', async () => {
    const { h, task, finishBuild } = await pinnedCheck({
      role: true,
      mode: 'session',
      pool: [{ agentId: 'claude-code', model: 'sonnet' }],
      pin: PIN,
    })
    await finishBuild()
    h.engine.close()
    const stored = structuredClone(h.store.get(task.id)!)
    const last = stored.rounds.pop()!
    for (let n = 1; n <= 2_000; n++) {
      stored.rounds.push({
        ...structuredClone(last),
        id: `r${n + 1}-0000`,
        n,
        sessionId: null,
        startedAt: null,
        ...(n < 2_000 ? { state: 'stopped' as const, endedAt: 1_000 } : { state: 'starting' }),
      })
    }

    const again = await harness({
      stored: [stored],
      live: [h.sessionOf(task.id, 'build')],
      agents: [agent('claude-code', ['sonnet', 'opus']), agent('codex', ['gpt', 'mini'])],
      defaultStepAgent: () => ({ mode: 'session' }),
    })
    await again.settle()
    expect(again.store.get(task.id)!.rounds.map((r) => [r.stepId, r.n, r.state])).toEqual([
      ['build', 1, 'done'],
      ['check', 1, 'stopped'],
      ['check', 2, 'working'],
    ])
    expect(again.created).toHaveLength(1)
    again.engine.close()
  })
})

describe('a start that leaves the running tasks paused (#12815)', () => {
  it('starts and resumes nothing, and carries a step on in its session on Retry', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const working = h.sessionOf(task.id, 'split')
    h.engine.close()
    const stored = [...h.store.values()][0]!
    const queued = structuredClone(stored)
    queued.id = `${task.id.slice(0, -1)}${task.id.endsWith('0') ? '1' : '0'}`
    Object.assign(queued.rounds[0]!, { state: 'starting', sessionId: null, startedAt: null })

    const again = await harness({ stored: [stored, queued], live: [working], hold: true })
    await again.settle()
    expect(again.created).toEqual([])
    expect(again.sent).toEqual([])
    const round = (id: string) => again.store.get(id)!.rounds[0]!
    expect(round(task.id)).toMatchObject({
      state: 'stuck',
      sessionId: working,
      stuck: { reason: 'no_report', detail: expect.stringContaining('Retry') },
    })
    expect(round(queued.id)).toMatchObject({ state: 'stuck', stuck: { reason: 'start_failed' } })

    await again.engine.retry(task.id, 'split', null)
    await again.engine.retry(queued.id, 'split', null)
    await again.settle()
    expect(again.sent.map((s) => s.sessionId)).toEqual([working])
    expect(again.created).toHaveLength(1)
    again.engine.close()
  })

  it('maps sessionless or missing-session rounds to start_failed/session_gone on hold and opens a fresh round on Retry (#12914)', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const liveSid = h.sessionOf(task.id, 'split')
    h.engine.close()

    const base = [...h.store.values()][0]!
    const noSession = structuredClone(base)
    noSession.id = 't-000000000001'
    Object.assign(noSession.rounds[0]!, { state: 'working', sessionId: null })

    const missingSession = structuredClone(base)
    missingSession.id = 't-000000000002'
    Object.assign(missingSession.rounds[0]!, { state: 'working', sessionId: 'gone-session-id' })

    const legacyZombie = structuredClone(base)
    legacyZombie.id = 't-000000000003'
    Object.assign(legacyZombie.rounds[0]!, {
      state: 'stuck',
      sessionId: null,
      stuck: { reason: 'no_report', detail: 'Paused while Kettu recovered.' },
    })

    const userEndMerge = structuredClone(base)
    userEndMerge.id = 't-000000000004'
    userEndMerge.ending = {
      roundId: userEndMerge.rounds[0]!.id,
      end: 'done',
      lane: 'main',
      conflicts: ['src/app.ts'],
      error: null,
    }

    const again = await harness({
      stored: [noSession, missingSession, legacyZombie, userEndMerge],
      live: [liveSid],
      hold: true,
    })
    await again.settle()
    expect(again.created).toEqual([])
    expect(again.sent).toEqual([])

    expect(again.store.get(noSession.id)!.rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'start_failed' },
    })
    expect(again.store.get(missingSession.id)!.rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'session_gone' },
    })
    // User-owned end-merge must NOT be overwritten as no_report by hold: true.
    expect(again.store.get(userEndMerge.id)!.rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
    })

    // Retrying sessionless, missing-session, and legacy sessionless no_report rounds opens fresh rounds instead of zombifying.
    await again.engine.retry(noSession.id, 'split', null)
    await again.engine.retry(missingSession.id, 'split', null)
    await again.engine.retry(legacyZombie.id, 'split', null)
    await again.settle()
    expect(again.created).toHaveLength(3)
    for (const id of [noSession.id, missingSession.id, legacyZombie.id]) {
      const rounds = again.store.get(id)!.rounds
      expect(rounds).toHaveLength(2)
      expect(rounds[1]!.state).toBe('working')
      expect(rounds[1]!.sessionId).not.toBeNull()
    }
    again.engine.close()
  })

  it('holds remote rounds and task.waiting entries across startRemote and recheck until Retry (#12914)', async () => {
    const remoteFlow = `format: 1
name: Remote Hold Flow
steps:
  - id: remote-step
    name: Remote Step
    host: mac-mini
    project: /remote/repo
    prompt: Run remotely.
    outcomes:
      - name: Done
        end: done
`
    const inspectCalls: string[] = []
    const createCalls: string[] = []
    const sendCalls: string[] = []
    const remoteTarget = {
      hostId: 'host-mini',
      name: 'mac-mini',
      platform: 'darwin' as const,
      online: true,
      self: false,
      projects: [{ path: '/remote/repo', name: 'repo' }],
      agents: [
        {
          id: 'codex' as const,
          name: 'Codex',
          harnessId: 'codex' as const,
          harnessName: 'Codex',
          ready: true,
          status: 'ready' as const,
          mcp: true,
        },
      ],
      load: null,
    }
    const makeRemote = () => ({
      selfHostId: () => 'host-local',
      selfHostName: () => 'Local',
      call: async (call: { kind: string }): Promise<HostBridgeAnswer> => {
        if (call.kind === 'list_targets') return { ok: true, data: [remoteTarget] }
        if (call.kind === 'list_agents') {
          return {
            ok: true,
            data: {
              agents: [
                {
                  id: 'codex',
                  name: 'Codex',
                  harnessId: 'codex',
                  harnessName: 'Codex',
                  status: 'ready',
                  offersFullAccess: true,
                  models: [{ id: 'gpt', name: 'GPT', efforts: null }],
                  efforts: null,
                },
              ],
              roles: [],
            },
          }
        }
        if (call.kind === 'create_session') {
          createCalls.push('create')
          return {
            ok: true,
            data: {
              id: 'remote-new-s1',
              status: 'running',
              permissionCount: 0,
              projectPath: '/remote/repo',
            },
          }
        }
        if (call.kind === 'inspect_session') {
          inspectCalls.push('inspect')
          return {
            ok: true,
            data: {
              summary: {
                id: 'remote-s1',
                status: 'running',
                permissionCount: 0,
                projectPath: '/remote/repo',
              },
              lastReply: null,
              mode: null,
              choices: [],
            },
          }
        }
        if (call.kind === 'send_session') {
          sendCalls.push('send')
          return { ok: true, data: { delivered: 'sent' } }
        }
        return { ok: true, data: null }
      },
    })

    const h1 = await harness({
      workflows: { remoteFlow },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
      remote: makeRemote(),
    })
    const remoteRunningTask = await h1.start('remoteFlow')
    await h1.settle()
    const persistedRemote = structuredClone(h1.store.get(remoteRunningTask.id)!)
    persistedRemote.rounds[0]!.sessionId = 'remote-s1'
    h1.engine.close()

    const persistedWaiting = structuredClone(persistedRemote)
    persistedWaiting.id = 't-000000000099'
    persistedWaiting.rounds = []
    persistedWaiting.waiting = [
      {
        stepId: 'remote-step',
        since: 1_000,
        arrivals: ['main'],
        sentBack: null,
        retryNote: null,
        blocked: { kind: 'host_offline', host: 'mac-mini', hostId: 'host-mini' },
        picker: null,
      },
    ]

    inspectCalls.length = 0
    createCalls.length = 0
    sendCalls.length = 0

    const h2 = await harness({
      workflows: { remoteFlow },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
      stored: [persistedRemote, persistedWaiting],
      remote: makeRemote(),
      deferRemote: true,
      hold: true,
    })
    h2.engine.startRemote()
    await h2.settle()
    h2.engine.recheck()
    await h2.settle()

    // Neither remote reconciliation nor task.waiting advance may run while held.
    expect(inspectCalls).toEqual([])
    expect(createCalls).toEqual([])
    expect(h2.store.get(persistedRemote.id)!.rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })
    expect(h2.store.get(persistedWaiting.id)!.rounds).toEqual([])
    expect(h2.store.get(persistedWaiting.id)!.waiting).toHaveLength(1)

    // Explicit Retry resumes both the held remote round and the held waiting step.
    await h2.engine.retry(persistedRemote.id, 'remote-step', null)
    await h2.engine.retry(persistedWaiting.id, 'remote-step', null)
    await h2.settle()
    expect(sendCalls).toEqual(['send'])
    expect(createCalls).toEqual(['create'])
    expect(h2.store.get(persistedWaiting.id)!.rounds[0]).toMatchObject({ state: 'working' })
    h2.engine.close()
  })
})

describe('workflow user-held steps (#14446)', () => {
  it('holds as stopped when the user steers a running step to stop, without reminder or stuck', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const sid = h.sessionOf(task.id, 'split')
    const sentBefore = h.sent.length
    h.events.attention.length = 0

    h.engine.userJoined(sid, '停止')
    h.engine.turnEnded(sid, { byUser: false, userText: '停止' })
    await h.settle()

    const view = h.engine.get(task.id)
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.events.attention).toEqual([])
    expect(view.status).toBe('running')
    expect(view.running).toBe(false)
    expect(view.needsYou).toBe(false)
    expect(view.needKinds).toEqual([])
    expect(view.error).toBe(false)
    expect(view.needs).toEqual([])
    expect(view.steps[0]).toMatchObject({ state: 'waiting', heldByUser: 'stopped' })
    expect(view.rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    expect(view.rounds[0]!.awaitingUser).toBeUndefined()
    expect(h.engine.working(sid)).toBe(false)
    expect(h.engine.isActiveStepSession(sid)).toBe(false)
    h.engine.close()
  })

  it('holds immediately on user Stop (working & picking) while keeping non-user cancel stuck', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const sid = h.sessionOf(task.id, 'split')

    // User Stop while working (even with asking still set) -> heldByUser: 'stopped'.
    h.engine.waiting(sid, true)
    await h.settle()
    const sentBefore = h.sent.length
    h.engine.turnEnded(sid, { byUser: false, cancelled: true, cancelledByUser: true })
    await h.settle()
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      asking: false,
      stuck: null,
      heldByUser: 'stopped',
    })

    // User Stop while picking -> heldByUser: 'stopped' in picking state.
    await h.engine.report(sid, done)
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({ state: 'picking', stuck: null })
    expect(h.engine.get(task.id).rounds[0]!.heldByUser).toBeUndefined()

    h.engine.turnEnded(sid, { byUser: false, cancelled: true, cancelledByUser: true })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'picking',
      stuck: null,
      heldByUser: 'stopped',
    })
    expect(h.engine.get(task.id).steps[0]).toMatchObject({
      state: 'waiting',
      heldByUser: 'stopped',
    })

    // Non-user cancel (host shutdown / system abort without cancelledByUser) still sticks.
    await h.engine.retry(task.id, 'split', null)
    await h.settle()
    h.engine.turnEnded(sid, { byUser: false, cancelled: true })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_pick' },
    })
    expect(h.engine.get(task.id).rounds[0]!.heldByUser).toBeUndefined()
    h.engine.close()
  })

  it('holds as stopped when user interrupts then sends stop, or says stop again while already held', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const sid = h.sessionOf(task.id, 'split')
    const sentBefore = h.sent.length
    h.events.attention.length = 0

    // Interrupt then send "stop" (user-initiated turn).
    h.engine.turnStarted(sid, { byUser: true, text: 'stop' })
    h.engine.turnEnded(sid, { byUser: true, userText: 'stop' })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })

    // Saying "停止" again while already held keeps the same state with no reminder or alert.
    h.engine.turnStarted(sid, { byUser: true, text: '停止' })
    h.engine.turnEnded(sid, { byUser: true, userText: '停止' })
    await h.settle()
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.events.attention).toEqual([])
    expect(h.engine.get(task.id).needs).toEqual([])
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    h.engine.close()
  })

  it('turns stuck rounds into heldByUser: stopped when the user says stop, and talking for other text', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const sid = h.sessionOf(task.id, 'split')

    // Drive into stuck(no_report).
    h.engine.turnEnded(sid, { byUser: false })
    h.engine.turnEnded(sid, { byUser: false })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })

    // User says "停止" in stuck session -> heldByUser: 'stopped', does not return to stuck.
    const sentBefore = h.sent.length
    h.engine.turnStarted(sid, { byUser: true, text: '停止' })
    h.engine.turnEnded(sid, { byUser: true, userText: '停止' })
    await h.settle()
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })

    // Non-stop steer mentioning "停止" classifies as talking, not stopped.
    await h.engine.retry(task.id, 'split', null)
    await h.settle()
    h.engine.userJoined(sid, '把停止按钮改成蓝色')
    h.engine.turnEnded(sid, { byUser: false, userText: '把停止按钮改成蓝色' })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'talking',
    })
    h.engine.close()
  })

  it('resumes user-held rounds via tasks.retry in the same session with a calm continuation prompt and re-owes report', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const sid = h.sessionOf(task.id, 'split')

    h.engine.turnEnded(sid, { byUser: false, cancelled: true, cancelledByUser: true })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]!.heldByUser).toBe('stopped')

    const createdBefore = h.created.length
    const resumed = await h.engine.retry(task.id, 'split', 'Start from the parser')
    await h.settle()

    expect(h.created).toHaveLength(createdBefore)
    expect(resumed.rounds).toHaveLength(1)
    expect(resumed.rounds[0]).toMatchObject({
      n: 1,
      state: 'working',
      stuck: null,
      sessionId: sid,
    })
    expect(resumed.rounds[0]!.heldByUser).toBeUndefined()
    expect(resumed.running).toBe(true)

    const sentMsg = h.sent.at(-1)!
    expect(sentMsg.sessionId).toBe(sid)
    expect(sentMsg.text).toContain('Start from the parser')
    expect(sentMsg.text).toContain('keep going')
    expect(sentMsg.text).toContain('where you stopped')
    expect(sentMsg.text).not.toContain('not reported')

    // Subsequent autonomous unreported turn reminds once, then sticks.
    h.engine.turnEnded(sid, { byUser: false })
    await h.settle()
    expect(h.sent.at(-1)!.text).toContain('report_step')
    expect(h.engine.get(task.id).rounds[0]!.state).toBe('working')

    h.engine.turnEnded(sid, { byUser: false })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })

    // Also works for picking rounds held by user.
    h.engine.turnStarted(sid, { byUser: true })
    await h.engine.report(sid, done)
    h.engine.turnEnded(sid, { byUser: true, userText: '停止' })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'picking',
      heldByUser: 'stopped',
    })
    await h.engine.retry(task.id, 'split', 'Use codex for backend')
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]!.heldByUser).toBeUndefined()
    expect(h.sent.at(-1)!.text).toContain('Use codex for backend')
    expect(h.sent.at(-1)!.text).toContain('pick_step_agents')
    h.engine.close()
  })

  it('accepts report_step and pick_step_agents while held and keeps question/interactive flows intact', async () => {
    // 1. Agent still calls report_step and pick_step_agents while held -> accepted and clears heldByUser.
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const sid = h.sessionOf(task.id, 'split')
    h.engine.turnEnded(sid, { byUser: false, cancelled: true, cancelledByUser: true })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]!.heldByUser).toBe('stopped')

    const rep = await h.engine.report(sid, done)
    expect(rep.accepted).toBe(true)
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({ state: 'picking' })
    expect(h.engine.get(task.id).rounds[0]!.heldByUser).toBeUndefined()

    h.engine.turnEnded(sid, { byUser: true, userText: '看看再选' })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]!.heldByUser).toBe('talking')

    const picked = await h.engine.pick(sid, [
      { step: 'front', agent: 'claude-code', model: 'sonnet', effort: null, reason: 'UI' },
      { step: 'back', agent: 'codex', model: 'gpt', effort: null, reason: 'API' },
    ])
    expect(picked.accepted).toBe(true)
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]!.state).toBe('done')
    expect(h.engine.get(task.id).rounds[0]!.heldByUser).toBeUndefined()

    // 2. Question flow: normal answer still owes report; answering "停止" holds as stopped.
    const frontSid = h.sessionOf(task.id, 'front')
    await h.engine.report(frontSid, {
      outcome: null,
      note: null,
      artifactId: null,
      question: 'Which theme?',
    })
    h.engine.turnEnded(frontSid, { byUser: false })
    await h.settle()
    expect(h.engine.get(task.id).needs).toContainEqual(
      expect.objectContaining({ kind: 'asking', stepId: 'front', question: 'Which theme?' }),
    )

    h.engine.turnStarted(frontSid, { byUser: true, text: 'Dark theme' })
    h.engine.turnEnded(frontSid, { byUser: true, userText: 'Dark theme' })
    await h.settle()
    // Agent answered normal question without reporting -> reminded (not held).
    expect(h.sent.at(-1)!.text).toContain('report_step')
    expect(
      h.engine.get(task.id).rounds.find((r) => r.stepId === 'front')!.heldByUser,
    ).toBeUndefined()

    await h.engine.report(frontSid, {
      outcome: null,
      note: null,
      artifactId: null,
      question: 'Confirm color?',
    })
    h.engine.turnEnded(frontSid, { byUser: false })
    await h.settle()
    const sentBeforeStopAnswer = h.sent.length
    h.engine.turnStarted(frontSid, { byUser: true, text: '停止' })
    h.engine.turnEnded(frontSid, { byUser: true, userText: '停止' })
    await h.settle()
    expect(h.sent).toHaveLength(sentBeforeStopAnswer)
    expect(h.engine.get(task.id).rounds.find((r) => r.stepId === 'front')).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    h.engine.close()

    // 3. Interactive step keeps awaitingUser normally, and holds as stopped on Stop or stop text.
    const INTERACTIVE_SIMPLE = `format: 1
name: Interactive Stop
steps:
  - id: chat
    name: Chat
    interactive: true
    prompt: Discuss.
    outcomes:
      - name: Done
        end: done
`
    const hi = await harness({ workflows: { flow: INTERACTIVE_SIMPLE } })
    const iTask = await hi.start('flow')
    const iSid = hi.sessionOf(iTask.id, 'chat')
    hi.engine.turnEnded(iSid, { byUser: false })
    await hi.settle()
    expect(hi.engine.get(iTask.id).rounds[0]).toMatchObject({
      state: 'working',
      awaitingUser: true,
    })
    expect(hi.engine.get(iTask.id).rounds[0]!.heldByUser).toBeUndefined()

    // Saying a normal message in an interactive step keeps awaitingUser (not heldByUser).
    hi.engine.turnStarted(iSid, { byUser: true, text: '把第二段改短一点' })
    hi.engine.turnEnded(iSid, { byUser: true, userText: '把第二段改短一点' })
    await hi.settle()
    expect(hi.engine.get(iTask.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      awaitingUser: true,
    })
    expect(hi.engine.get(iTask.id).rounds[0]!.heldByUser).toBeUndefined()

    // Saying stop on the first try holds as stopped immediately (just like pressing Stop).
    hi.engine.turnStarted(iSid, { byUser: true, text: '太复杂了，停止' })
    hi.engine.turnEnded(iSid, { byUser: true, userText: '太复杂了，停止' })
    await hi.settle()
    expect(hi.engine.get(iTask.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    expect(hi.engine.get(iTask.id).rounds[0]!.awaitingUser).toBeUndefined()

    // Speaking normally again returns to interactive awaitingUser; steering stop holds stopped.
    hi.engine.turnStarted(iSid, { byUser: true, text: '换个思路讨论' })
    hi.engine.turnEnded(iSid, { byUser: true, userText: '换个思路讨论' })
    await hi.settle()
    expect(hi.engine.get(iTask.id).rounds[0]).toMatchObject({
      state: 'working',
      awaitingUser: true,
    })
    expect(hi.engine.get(iTask.id).rounds[0]!.heldByUser).toBeUndefined()

    hi.engine.userJoined(iSid, '停止')
    hi.engine.turnEnded(iSid, { byUser: false, userText: '停止' })
    await hi.settle()
    expect(hi.engine.get(iTask.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    expect(hi.engine.get(iTask.id).rounds[0]!.awaitingUser).toBeUndefined()

    // Pressing Stop in an interactive step also holds as stopped.
    await hi.engine.retry(iTask.id, 'chat', null)
    await hi.settle()
    hi.engine.turnStarted(iSid, { byUser: true, text: 'Working on it' })
    hi.engine.turnEnded(iSid, { byUser: true, cancelled: true, cancelledByUser: true })
    await hi.settle()
    expect(hi.engine.get(iTask.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    expect(hi.engine.get(iTask.id).rounds[0]!.awaitingUser).toBeUndefined()
    hi.engine.close()
  })

  it('preserves heldByUser across normal and hold restarts without sending resume prompts or sticking', async () => {
    const h1 = await harness({ workflows: { parallel: PARALLEL } })
    const tWorking = await h1.start('parallel')
    const sWorking = h1.sessionOf(tWorking.id, 'split')
    h1.engine.turnEnded(sWorking, { byUser: false, cancelled: true, cancelledByUser: true })

    const tPicking = await h1.start('parallel')
    const sPicking = h1.sessionOf(tPicking.id, 'split')
    await h1.engine.report(sPicking, done)
    h1.engine.turnEnded(sPicking, { byUser: true, userText: '等我确认一下' })
    await h1.settle()

    const persisted = structuredClone([...h1.store.values()])
    h1.engine.close()

    for (const hold of [false, true]) {
      const restarted = await harness({
        workflows: { parallel: PARALLEL },
        stored: structuredClone(persisted),
        live: [sWorking, sPicking],
        hold,
      })
      await restarted.settle()
      expect(restarted.sent).toEqual([])
      expect(restarted.engine.get(tWorking.id).rounds[0]).toMatchObject({
        state: 'working',
        stuck: null,
        heldByUser: 'stopped',
      })
      expect(restarted.engine.get(tPicking.id).rounds[0]).toMatchObject({
        state: 'picking',
        stuck: null,
        heldByUser: 'talking',
      })
      restarted.engine.close()
    }
  })

  it('allows pinStep model switch on user-held rounds and keeps parallel join waiting (#4408)', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL }, useRealDefault: true })
    const task = await h.start('parallel', { model: 'opus' })
    const splitSid = h.sessionOf(task.id, 'split')

    // User stops split -> pinStep switches model without conflict.
    h.engine.turnEnded(splitSid, { byUser: false, cancelled: true, cancelledByUser: true })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    await h.engine.pinStep(task.id, 'split', { agentId: 'codex', model: 'gpt', effort: null })
    await h.settle()
    const split2 = h.sessionOf(task.id, 'split')
    expect(split2).not.toBe(splitSid)
    await h.engine.report(split2, done)
    await h.settle()

    // Parallel branches: user stops front, back finishes -> join waits for front until pinStep finishes.
    const frontSid = h.sessionOf(task.id, 'front')
    const backSid = h.sessionOf(task.id, 'back')
    h.engine.turnEnded(frontSid, { byUser: false, cancelled: true, cancelledByUser: true })
    await h.settle()
    await h.engine.report(backSid, done)
    await h.settle()

    expect(h.engine.get(task.id).rounds.some((r) => r.stepId === 'join')).toBe(false)
    await h.engine.pinStep(task.id, 'front', { agentId: 'codex', model: 'gpt', effort: null })
    await h.settle()
    const newFront = h.sessionOf(task.id, 'front')
    expect(newFront).not.toBe(frontSid)
    await h.engine.report(newFront, done)
    await h.settle()
    expect(h.engine.get(task.id).rounds.find((r) => r.stepId === 'join')?.state).toBe('working')
    h.engine.close()
  })

  it('holds remote steps on paired-computer user stop or chat, resumes cleanly on retry, and preserves across restart', async () => {
    const remoteFlow = `format: 1
name: Remote User Hold Flow
steps:
  - id: remote-work
    name: Remote Work
    host: mac-mini
    project: /remote/repo
    prompt: Work on the paired host.
    outcomes:
      - name: Done
        end: done
`
    let inspectSummary: Record<string, unknown> = {
      id: 'remote-s-1',
      status: 'ready',
      permissionCount: 0,
      projectPath: '/remote/repo',
      userTurnAt: null,
      lastTurn: { reason: 'end_turn', endedAt: 1_000 },
    }
    let inspectLastUserText: string | undefined
    const remoteSends: string[] = []

    const makeRemote = async (stored?: TaskRecord[]) =>
      harness({
        workflows: { remoteFlow },
        agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
        ...(stored ? { stored } : {}),
        remote: {
          selfHostId: () => 'host-local',
          selfHostName: () => 'Local',
          call: async (call): Promise<HostBridgeAnswer> => {
            if (call.kind === 'list_targets') {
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
                        id: 'codex',
                        name: 'Codex',
                        harnessId: 'codex',
                        harnessName: 'Codex',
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
            if (call.kind === 'list_agents') {
              return {
                ok: true,
                data: {
                  agents: [
                    {
                      id: 'codex',
                      name: 'Codex',
                      harnessId: 'codex',
                      harnessName: 'Codex',
                      status: 'ready',
                      offersFullAccess: true,
                      models: [{ id: 'gpt', name: 'GPT', efforts: null }],
                      efforts: null,
                    },
                  ],
                  roles: [],
                },
              }
            }
            if (call.kind === 'create_session') {
              return {
                ok: true,
                data: {
                  id: 'remote-s-1',
                  status: 'running',
                  permissionCount: 0,
                  projectPath: '/remote/repo',
                  userTurnAt: null,
                },
              }
            }
            if (call.kind === 'send_session') {
              remoteSends.push(call.text)
              return { ok: true, data: { queued: false } }
            }
            if (call.kind === 'inspect_session') {
              return {
                ok: true,
                data: {
                  summary: inspectSummary,
                  lastReply: 'Okay, stopping now.',
                  ...(inspectLastUserText ? { lastUserText: inspectLastUserText } : {}),
                  mode: null,
                  choices: [],
                },
              }
            }
            return { ok: true, data: null }
          },
        },
      })

    const h = await makeRemote()
    const task = await h.start('remoteFlow')
    await h.settle()

    // 1. User presses Stop on the paired computer -> heldByUser: 'stopped', no reminder.
    inspectSummary = {
      id: 'remote-s-1',
      status: 'ready',
      permissionCount: 0,
      projectPath: '/remote/repo',
      userTurnAt: null,
      lastTurn: { reason: 'cancelled', cancelledByUser: true, endedAt: 2_000 },
    }
    h.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: inspectSummary as unknown as SessionSummary,
    })
    await h.settle()
    expect(remoteSends).toEqual([])
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })

    // 2. Restart preserves remote heldByUser without waking or marking stuck on host_online.
    const persisted = structuredClone([...h.store.values()])
    h.engine.close()
    const h2 = await makeRemote(persisted)
    h2.engine.onRemoteEvent({ kind: 'host_online', hostId: 'host-mini', hostName: 'mac-mini' })
    await h2.settle()
    expect(remoteSends).toEqual([])
    expect(h2.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })

    // 3. Remote user sends a non-stop message -> heldByUser: 'talking'.
    inspectLastUserText = '把停止按钮改成蓝色'
    inspectSummary = {
      id: 'remote-s-1',
      status: 'ready',
      permissionCount: 0,
      projectPath: '/remote/repo',
      userTurnAt: 3_000,
      lastTurn: { reason: 'end_turn', endedAt: 3_100 },
    }
    h2.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: inspectSummary as unknown as SessionSummary,
    })
    await h2.settle()
    expect(h2.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'talking',
    })

    // 4. tasks.retry resumes remote round with calm prompt and updates user-turn watermark.
    await h2.engine.retry(task.id, 'remote-work', 'Continue from here')
    await h2.settle()
    expect(remoteSends.at(-1)).toContain('Continue from here')
    expect(remoteSends.at(-1)).toContain('keep going')
    expect(h2.engine.get(task.id).rounds[0]!.heldByUser).toBeUndefined()

    // 5. Next autonomous unreported turn (same old userTurnAt=3_000) reminds once, then sticks.
    inspectSummary = {
      id: 'remote-s-1',
      status: 'ready',
      permissionCount: 0,
      projectPath: '/remote/repo',
      userTurnAt: 3_000,
      lastTurn: { reason: 'end_turn', endedAt: 4_000 },
    }
    h2.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: inspectSummary as unknown as SessionSummary,
    })
    await h2.settle()
    expect(remoteSends).toHaveLength(2)
    expect(remoteSends.at(-1)).toContain('kettu-step-report')

    inspectSummary = {
      ...inspectSummary,
      lastTurn: { reason: 'end_turn', endedAt: 5_000 },
    }
    h2.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: inspectSummary as unknown as SessionSummary,
    })
    await h2.settle()
    expect(h2.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })

    // 6. Stuck remote round woken by remote user saying "停止" -> heldByUser: 'stopped'.
    inspectLastUserText = '停止'
    inspectSummary = {
      id: 'remote-s-1',
      status: 'ready',
      permissionCount: 0,
      projectPath: '/remote/repo',
      userTurnAt: 6_000,
      lastTurn: { reason: 'end_turn', endedAt: 6_100 },
    }
    h2.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: inspectSummary as unknown as SessionSummary,
    })
    await h2.settle()
    expect(h2.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    h2.engine.close()
  })

  it('keeps an already-held local round quiet on non-user turns (normal end, error, system cancel, limit)', async () => {
    const h = await harness({ workflows: { parallel: PARALLEL } })
    const task = await h.start('parallel')
    const sid = h.sessionOf(task.id, 'split')

    // User stops the step -> heldByUser: 'stopped'.
    h.engine.turnEnded(sid, { byUser: false, cancelled: true, cancelledByUser: true })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    const sentBefore = h.sent.length

    // 1. Background command / inter-session turn wakes the agent and finishes normally without reporting.
    h.engine.turnStarted(sid, { byUser: false })
    h.engine.turnEnded(sid, { byUser: false })
    await h.settle()
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })

    // 2. Another non-user turn ends with an error -> stays held, not stuck.
    h.engine.turnStarted(sid, { byUser: false })
    h.engine.turnEnded(sid, { byUser: false, error: 'Background command failed' })
    await h.settle()
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })

    // 3. Another non-user turn ends with a system cancel -> stays held, not stuck.
    h.engine.turnStarted(sid, { byUser: false })
    h.engine.turnEnded(sid, { byUser: false, cancelled: true })
    await h.settle()
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })

    // 4. Plan limit on a background turn also preserves heldByUser without replacing it with limited.
    const resetsAt = Date.now() + 60_000
    h.engine.turnEnded(sid, {
      byUser: false,
      limit: { continuesAt: resetsAt, limitResetsAt: resetsAt },
    })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    expect(h.engine.get(task.id).needs).toEqual([])

    // 5. Same preservation when held as 'talking' in picking state.
    await h.engine.report(sid, done)
    h.engine.turnEnded(sid, { byUser: true, userText: '等我看看' })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'picking',
      stuck: null,
      heldByUser: 'talking',
    })
    const sentBeforePickBg = h.sent.length
    h.engine.turnStarted(sid, { byUser: false })
    h.engine.turnEnded(sid, { byUser: false })
    h.engine.turnStarted(sid, { byUser: false })
    h.engine.turnEnded(sid, { byUser: false, error: 'Transient error' })
    h.engine.turnStarted(sid, { byUser: false })
    h.engine.turnEnded(sid, { byUser: false, cancelled: true })
    await h.settle()
    expect(h.sent).toHaveLength(sentBeforePickBg)
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'picking',
      stuck: null,
      heldByUser: 'talking',
    })
    h.engine.close()
  })

  it('keeps an already-held remote round quiet on non-user turns (normal end, failure, system cancel)', async () => {
    const remoteFlow = `format: 1
name: Remote Held Non-User Flow
steps:
  - id: remote-work
    name: Remote Work
    host: mac-mini
    project: /remote/repo
    prompt: Work on the paired host.
    outcomes:
      - name: Done
        end: done
`
    let inspectSummary: Record<string, unknown> = {
      id: 'remote-s-bg',
      status: 'ready',
      permissionCount: 0,
      projectPath: '/remote/repo',
      userTurnAt: null,
      lastTurn: { reason: 'cancelled', cancelledByUser: true, endedAt: 1_000 },
    }
    let inspectReply = 'Okay, stopped.'
    const remoteSends: string[] = []

    const h = await harness({
      workflows: { remoteFlow },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
      remote: {
        selfHostId: () => 'host-local',
        selfHostName: () => 'Local',
        call: async (call): Promise<HostBridgeAnswer> => {
          if (call.kind === 'list_targets') {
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
                      id: 'codex',
                      name: 'Codex',
                      harnessId: 'codex',
                      harnessName: 'Codex',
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
          if (call.kind === 'list_agents') {
            return {
              ok: true,
              data: {
                agents: [
                  {
                    id: 'codex',
                    name: 'Codex',
                    harnessId: 'codex',
                    harnessName: 'Codex',
                    status: 'ready',
                    offersFullAccess: true,
                    models: [{ id: 'gpt', name: 'GPT', efforts: null }],
                    efforts: null,
                  },
                ],
                roles: [],
              },
            }
          }
          if (call.kind === 'create_session') {
            return {
              ok: true,
              data: {
                id: 'remote-s-bg',
                status: 'running',
                permissionCount: 0,
                projectPath: '/remote/repo',
                userTurnAt: null,
              },
            }
          }
          if (call.kind === 'send_session') {
            remoteSends.push(call.text)
            return { ok: true, data: { queued: false } }
          }
          if (call.kind === 'inspect_session') {
            return {
              ok: true,
              data: {
                summary: inspectSummary,
                lastReply: inspectReply,
                mode: null,
                choices: [],
              },
            }
          }
          return { ok: true, data: null }
        },
      },
    })

    const task = await h.start('remoteFlow')
    await h.settle()

    // User stops the remote round -> heldByUser: 'stopped'.
    h.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: inspectSummary as unknown as SessionSummary,
    })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })

    // 1. Background non-user turn fails on paired host -> stays heldByUser: 'stopped', not stuck.
    inspectSummary = {
      id: 'remote-s-bg',
      status: 'failed',
      permissionCount: 0,
      projectPath: '/remote/repo',
      userTurnAt: null,
      lastTurn: { reason: 'failed', endedAt: 2_000, error: 'Background failure' },
    }
    h.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: inspectSummary as unknown as SessionSummary,
    })
    await h.settle()
    expect(remoteSends).toEqual([])
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })

    // 2. Background non-user turn is system-cancelled on paired host -> stays heldByUser: 'stopped'.
    inspectSummary = {
      id: 'remote-s-bg',
      status: 'ready',
      permissionCount: 0,
      projectPath: '/remote/repo',
      userTurnAt: null,
      lastTurn: { reason: 'cancelled', endedAt: 3_000 },
    }
    h.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: inspectSummary as unknown as SessionSummary,
    })
    await h.settle()
    expect(remoteSends).toEqual([])
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })

    // 3. Background non-user turn ends normally without reporting -> stays heldByUser: 'stopped'.
    inspectSummary = {
      id: 'remote-s-bg',
      status: 'ready',
      permissionCount: 0,
      projectPath: '/remote/repo',
      userTurnAt: null,
      lastTurn: { reason: 'end_turn', endedAt: 4_000 },
    }
    inspectReply = 'Background command finished.'
    h.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: inspectSummary as unknown as SessionSummary,
    })
    await h.settle()
    expect(remoteSends).toEqual([])
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })

    // 4. Remote session deleted while held -> leaves held and marks session_gone.
    h.engine.onRemoteEvent({
      kind: 'session_removed',
      hostId: 'host-mini',
      sessionId: 'remote-s-bg',
    })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'session_gone' },
    })
    h.engine.close()
  })

  it('holds a remote interactive step as stopped on stop text and awaitingUser on normal chat', async () => {
    const remoteInteractiveFlow = `format: 1
name: Remote Interactive Flow
steps:
  - id: remote-chat
    name: Remote Chat
    host: mac-mini
    project: /remote/repo
    interactive: true
    prompt: Discuss on the paired host.
    outcomes:
      - name: Done
        end: done
`
    let inspectSummary: Record<string, unknown> = {
      id: 'remote-s-chat',
      status: 'ready',
      permissionCount: 0,
      projectPath: '/remote/repo',
      userTurnAt: null,
      lastTurn: { reason: 'end_turn', endedAt: 1_000 },
    }
    let inspectLastUserText: string | undefined

    const h = await harness({
      workflows: { remoteInteractiveFlow },
      agents: [agent('claude-code', ['opus']), agent('codex', ['gpt'])],
      remote: {
        selfHostId: () => 'host-local',
        selfHostName: () => 'Local',
        call: async (call): Promise<HostBridgeAnswer> => {
          if (call.kind === 'list_targets') {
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
                      id: 'codex',
                      name: 'Codex',
                      harnessId: 'codex',
                      harnessName: 'Codex',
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
          if (call.kind === 'list_agents') {
            return {
              ok: true,
              data: {
                agents: [
                  {
                    id: 'codex',
                    name: 'Codex',
                    harnessId: 'codex',
                    harnessName: 'Codex',
                    status: 'ready',
                    offersFullAccess: true,
                    models: [{ id: 'gpt', name: 'GPT', efforts: null }],
                    efforts: null,
                  },
                ],
                roles: [],
              },
            }
          }
          if (call.kind === 'create_session') {
            return {
              ok: true,
              data: {
                id: 'remote-s-chat',
                status: 'running',
                permissionCount: 0,
                projectPath: '/remote/repo',
                userTurnAt: null,
              },
            }
          }
          if (call.kind === 'inspect_session') {
            return {
              ok: true,
              data: {
                summary: inspectSummary,
                lastReply: 'Sure, let us discuss.',
                ...(inspectLastUserText ? { lastUserText: inspectLastUserText } : {}),
                mode: null,
                choices: [],
              },
            }
          }
          return { ok: true, data: null }
        },
      },
    })

    const task = await h.start('remoteInteractiveFlow')
    await h.settle()

    // Normal user chat -> awaitingUser: true, no heldByUser.
    inspectLastUserText = '帮我细化一下第二步'
    inspectSummary = {
      ...inspectSummary,
      userTurnAt: 2_000,
      lastTurn: { reason: 'end_turn', endedAt: 2_100 },
    }
    h.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: inspectSummary as unknown as SessionSummary,
    })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      awaitingUser: true,
    })
    expect(h.engine.get(task.id).rounds[0]!.heldByUser).toBeUndefined()

    // First time saying stop -> heldByUser: 'stopped', awaitingUser cleared.
    inspectLastUserText = '太复杂了，停止'
    inspectSummary = {
      ...inspectSummary,
      userTurnAt: 3_000,
      lastTurn: { reason: 'end_turn', endedAt: 3_100 },
    }
    h.engine.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-mini',
      summary: inspectSummary as unknown as SessionSummary,
    })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    expect(h.engine.get(task.id).rounds[0]!.awaitingUser).toBeUndefined()
    h.engine.close()
  })
})
