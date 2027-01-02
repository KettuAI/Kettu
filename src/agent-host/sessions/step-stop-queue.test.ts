// Integration tests for immediate stop handling when the user sends a stop message via
// `sessions.queue` into a running local workflow step (with and without steering support).

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, StopReason, UserContent } from '@shared/thread'
import type { RoundState } from '@shared/workflow'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import { setLocale } from '../i18n'
import type { Projects } from '../projects'
import { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'
import { TaskEngine, type TaskSessionHooksRef } from '../workflow/engine'
import { emptyWorkflowsFile, WorkflowLibrary } from '../workflow/library'
import type { TaskRecord } from '../workflow/model'
import type { WorkflowAgent } from '../workflow/picks'

const dirs: string[] = []
const managers: SessionManager[] = []
const engines: TaskEngine[] = []

afterEach(async () => {
  for (const engine of engines.splice(0)) engine.close()
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  setLocale('en')
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const SINGLE_STEP_WORKFLOW = `format: 1
name: Step Stop Queue Flow
steps:
  - id: edit
    name: Edit
    prompt: Make the requested edits and call report_step.
    outcomes:
      - name: Done
        end: done
`

interface PromptDeferred {
  text: string
  resolve: (result: { stopReason: StopReason; tokens: null; models: [] }) => void
}

async function createStepQueueHarness(options: {
  steering: boolean
  cancelStopReason?: StopReason
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-step-stop-queue-'))
  dirs.push(dir)
  const repo = path.join(dir, 'repo')
  await mkdir(repo, { recursive: true })

  const platform = process.platform === 'win32' ? 'win32' : 'darwin'
  const agentId: AgentId = options.steering ? 'codex' : 'claude-code'
  const prompts: string[] = []
  const steers: string[] = []
  const cancelAcpIds: string[] = []
  const turnStoppedSessions: string[] = []
  let cancelCalls = 0
  let activePrompt: PromptDeferred | null = null
  let acpSeq = 0

  const sessionConfig: ConfigOption[] = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'default',
      choices: [{ value: 'default', name: 'Default' }],
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: options.steering ? 'agent' : 'acceptEdits',
      choices: options.steering
        ? [
            { value: 'read-only', name: 'Read-only' },
            { value: 'agent', name: 'Agent' },
          ]
        : [
            { value: 'plan', name: 'Plan' },
            { value: 'default', name: 'Ask' },
            { value: 'acceptEdits', name: 'Accept Edits' },
          ],
    },
  ]

  const conn = {
    newSession: async () => ({ sessionId: `acp-step-${++acpSeq}`, config: sessionConfig }),
    loadSession: async () => ({ config: sessionConfig }),
    resumeSession: async () => ({ config: sessionConfig }),
    closeSession: async () => {},
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    rootOf: (id: string) => id,
    prompt: async (_acpId: string, blocks: Array<{ type: string; text?: string }>) => {
      const text = blocks.map((b) => b.text ?? '').join('')
      prompts.push(text)
      return new Promise<{ stopReason: StopReason; tokens: null; models: [] }>((resolve) => {
        activePrompt = { text, resolve }
      })
    },
    collect: async () => [],
    ...(options.steering
      ? {
          steer: async (_acpId: string, blocks: Array<{ type: string; text?: string }>) => {
            steers.push(blocks.map((b) => b.text ?? '').join(''))
            return 'steered' as const
          },
        }
      : {}),
    cancel: async (acpId: string) => {
      cancelCalls++
      cancelAcpIds.push(acpId)
      const current = activePrompt
      activePrompt = null
      current?.resolve({
        stopReason: options.cancelStopReason ?? 'cancelled',
        tokens: null,
        models: [],
      })
    },
    setMode: async () => {},
    setConfigOption: async () => sessionConfig,
    hiddenSessions: false,
    unpromptedSessions: false,
    removeHidden: async () => {},
  }

  const capabilities = {
    resumeSession: true,
    loadSession: false,
    closeSession: true,
    steering: options.steering,
    mcpHttp: true,
    prompt: { image: true, audio: false, embeddedContext: false },
  }
  const runtime = {
    agentId,
    kettu: true,
    init: { capabilities, agentInfo: null },
    connection: conn,
  }

  const taskHooks: TaskSessionHooksRef = { current: null }
  let engineRef: TaskEngine | null = null

  const sessions = new SessionManager({
    platform,
    agents: {
      has: (id: AgentId) => id === agentId,
      name: () => (options.steering ? 'Codex' : 'Claude Code'),
      hasContext: () => false,
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => ({ folder: null, chosen: null }),
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: AgentId, config: unknown[]) => config,
      status: () => ({
        id: agentId,
        name: options.steering ? 'Codex' : 'Claude Code',
        state: 'ready',
        capabilities,
        signIn: 'signed-in',
        limits: [],
      }),
      whileOpening: (_agentId: AgentId, start: Promise<unknown>) => start,
      runtime: (id: AgentId) => (id === agentId ? runtime : undefined),
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: new ScratchFolders(path.join(dir, 'scratch'), platform),
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    task: taskHooks,
    workflowStepActive: (sessionId) => engineRef?.isActiveStepSession(sessionId) ?? false,
    turnStopped: (sessionId) => {
      turnStoppedSessions.push(sessionId)
    },
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  const library = new WorkflowLibrary({
    dir,
    file: { load: async () => emptyWorkflowsFile(), save: () => {}, flush: async () => {} },
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log: () => {},
  })
  await library.load()
  const wfEntry = await library.add({
    kind: 'file',
    name: 'step-stop.yaml',
    text: SINGLE_STEP_WORKFLOW,
  })
  await library.approve(wfEntry.id, wfEntry.hash)

  const store = new Map<string, TaskRecord>()
  const observedRoundStates: RoundState[] = []
  let ids = 0
  const wfAgent: WorkflowAgent = {
    id: agentId,
    name: options.steering ? 'Codex' : 'Claude Code',
    harness: options.steering ? 'codex' : 'claude-code',
    disabled: false,
    missing: false,
    account: { kind: 'account', label: 'Signed in' },
    apiKey: false,
    kettu: true,
    models: [{ value: 'default', name: 'Default', note: null, efforts: [] }],
    efforts: null,
    limits: () => [],
    skills: new Set(),
    mcp: new Set(),
  }

  const engine = new TaskEngine({
    store: {
      all: async () => [...store.values()].map((t) => structuredClone(t)),
      put: async (task) => {
        store.set(task.id, structuredClone(task))
        for (const r of task.rounds) observedRoundStates.push(r.state)
        return null
      },
      remove: async (id) => {
        store.delete(id)
        return null
      },
    },
    library,
    sessions: {
      createStep: (params) => sessions.createStep(params),
      send: (sessionId, text, due, opts) => sessions.sendFromKettu(sessionId, text, due, opts),
      cancel: (sessionId) => sessions.cancel(sessionId),
      withdrawPending: (sessionId) => sessions.withdrawPending(sessionId),
      delete: (sessionId) => sessions.delete(sessionId),
      has: (sessionId) => sessions.has(sessionId),
      summary: (sessionId) => sessions.summary(sessionId),
      usesStructuredReport: (sessionId) => sessions.usesStructuredReport(sessionId),
    },
    worktrees: null,
    titleTask: async () => null,
    git: {
      isRepo: async () => false,
      head: async () => null,
      uncommitted: async () => [],
      merging: async () => false,
      conflicts: async () => [],
      merge: async () => ({ merged: true, conflicts: [], error: null }),
      abortMerge: async () => {},
      contains: async () => false,
      snapshot: async () => '',
      changedSince: async () => [],
    },
    resolveProject: async (p) => p,
    agents: () => [wfAgent],
    optionsOf: (pick): Record<string, string | boolean> =>
      pick.model ? { model: pick.model } : {},
    pickOf: (id, values) => ({
      agentId: id,
      model: typeof values?.model === 'string' ? values.model : 'default',
      effort: null,
    }),
    documents: {
      written: async () => ({ ok: false, why: 'not_written' }),
      openComments: async () => [],
    },
    events: {
      changed: (task) => {
        const stored = store.get(task.id)
        if (stored) {
          for (const r of stored.rounds) observedRoundStates.push(r.state)
        }
      },
      removed: () => {},
      attention: () => {},
      ended: () => {},
    },
    defaultStepAgent: () => ({
      mode: 'pinned',
      agentId,
      model: 'default',
      effort: null,
    }),
    roleHint: async () => null,
    exists: async () => true,
    log: () => {},
    now: () => 1_000,
    random: () => (++ids).toString(16).padStart(12, '0'),
  })
  engines.push(engine)
  engineRef = engine
  taskHooks.current = engine
  await engine.load()

  const resolveActiveTurn = (stopReason: StopReason = 'end_turn') => {
    const current = activePrompt
    activePrompt = null
    current?.resolve({ stopReason, tokens: null, models: [] })
  }

  return {
    repo,
    agentId,
    sessions,
    engine,
    wfEntry,
    prompts,
    steers,
    cancelAcpIds,
    turnStoppedSessions,
    observedRoundStates,
    get cancelCalls() {
      return cancelCalls
    },
    get activePrompt() {
      return activePrompt
    },
    resolveActiveTurn,
  }
}

describe('sessions.queue immediate stop for running workflow steps (#14446)', () => {
  it('interrupts instead of steering on a steering-capable agent, sends stop next, never flashes stuck, holds as stopped, and keeps trailing queue paused', async () => {
    const h = await createStepQueueHarness({ steering: true })
    const task = await h.engine.start({
      workflowId: h.wfEntry.id,
      projectPath: h.repo,
      text: 'Refactor module',
      agentId: h.agentId,
      options: {},
    })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    const sid = h.engine.get(task.id).rounds[0]!.sessionId!

    // Queue an earlier ordinary follow-up message first.
    const earlier = await h.sessions.queue(sid, [{ type: 'text', text: '顺便把注释补一下' }])
    expect(earlier.itemId).not.toBeNull()
    expect(h.steers).toEqual([])
    expect(h.cancelCalls).toBe(0)

    // Send a stop message via sessions.queue: must interrupt (never steer) and send stop next.
    await h.sessions.queue(sid, [{ type: 'text', text: '太复杂了，停止' }])
    expect(h.steers).toEqual([])
    expect(h.cancelCalls).toBe(1)
    expect(h.cancelAcpIds).toEqual(['acp-step-1'])
    expect(h.turnStoppedSessions).toEqual([sid])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    expect(h.prompts[1]).toBe('太复杂了，停止')

    // Turn 1's cancellation must NOT have flashed stuck or unpaused the earlier queued item.
    expect(h.observedRoundStates).not.toContain('stuck')
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({ state: 'working', stuck: null })
    const midSession = (await h.sessions.open(sid)).session
    expect(midSession.queue.map((q) => q.id)).toEqual([earlier.itemId])
    expect(midSession.queuePaused).toBe(true)

    // Finish Turn 2 (the stop reply turn) without calling report_step.
    h.resolveActiveTurn('end_turn')
    await vi.waitFor(() => expect(h.engine.get(task.id).rounds[0]?.heldByUser).toBe('stopped'))

    const view = h.engine.get(task.id)
    expect(view.rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    expect(h.observedRoundStates).not.toContain('stuck')
    // Only the initial step prompt + stop prompt ran — no steer, no reminder, no auto-drain.
    expect(h.steers).toEqual([])
    expect(h.prompts).toHaveLength(2)
    const afterSession = (await h.sessions.open(sid)).session
    expect(afterSession.queue.map((q) => q.id)).toEqual([earlier.itemId])
    expect(afterSession.queuePaused).toBe(true)
  })

  it('interrupts immediately on a non-steering agent, sends stop next without flashing stuck, holds as stopped, and keeps trailing queue paused', async () => {
    const h = await createStepQueueHarness({ steering: false })
    const task = await h.engine.start({
      workflowId: h.wfEntry.id,
      projectPath: h.repo,
      text: 'Refactor module',
      agentId: h.agentId,
      options: {},
    })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    const sid = h.engine.get(task.id).rounds[0]!.sessionId!

    // Queue an earlier ordinary follow-up message first.
    const earlier = await h.sessions.queue(sid, [{ type: 'text', text: '顺便把注释补一下' }])
    expect(earlier.itemId).not.toBeNull()
    expect(h.cancelCalls).toBe(0)

    // Send stop text via sessions.queue: interrupts Turn 1 and starts Turn 2 with the stop message.
    await h.sessions.queue(sid, [{ type: 'text', text: '太复杂了，停止' }])
    expect(h.cancelCalls).toBe(1)
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    expect(h.prompts[1]).toBe('太复杂了，停止')

    // Turn 1's cancellation must NOT have flashed stuck or sent a reminder.
    expect(h.observedRoundStates).not.toContain('stuck')
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({ state: 'working', stuck: null })

    // Finish Turn 2 (the stop reply turn) without calling report_step.
    h.resolveActiveTurn('end_turn')
    await vi.waitFor(() => expect(h.engine.get(task.id).rounds[0]?.heldByUser).toBe('stopped'))

    const view = h.engine.get(task.id)
    expect(view.rounds[0]).toMatchObject({
      state: 'working',
      stuck: null,
      heldByUser: 'stopped',
    })
    expect(h.observedRoundStates).not.toContain('stuck')
    // Only the initial step prompt + stop prompt ran; no reminder and earlier item stayed paused.
    expect(h.prompts).toHaveLength(2)
    const afterSession = (await h.sessions.open(sid)).session
    expect(afterSession.queue.map((q) => q.id)).toEqual([earlier.itemId])
    expect(afterSession.queuePaused).toBe(true)
  })

  it('does not flash stuck or send a reminder when a non-steering turn races to end_turn during stop cancel', async () => {
    const h = await createStepQueueHarness({ steering: false, cancelStopReason: 'end_turn' })
    const task = await h.engine.start({
      workflowId: h.wfEntry.id,
      projectPath: h.repo,
      text: 'Race test',
      agentId: h.agentId,
      options: {},
    })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    const sid = h.engine.get(task.id).rounds[0]!.sessionId!

    const earlier = await h.sessions.queue(sid, [{ type: 'text', text: '补个单测' }])
    await h.sessions.queue(sid, [{ type: 'text', text: '停止' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    expect(h.prompts[1]).toBe('停止')

    h.resolveActiveTurn('end_turn')
    await vi.waitFor(() => expect(h.engine.get(task.id).rounds[0]?.heldByUser).toBe('stopped'))
    expect(h.observedRoundStates).not.toContain('stuck')
    expect(h.prompts).toHaveLength(2)
    const afterSession = (await h.sessions.open(sid)).session
    expect(afterSession.queue.map((q) => q.id)).toEqual([earlier.itemId])
    expect(afterSession.queuePaused).toBe(true)
  })

  it('still queues non-stop messages and stop messages with attachments in a running workflow step', async () => {
    const h = await createStepQueueHarness({ steering: true })
    const task = await h.engine.start({
      workflowId: h.wfEntry.id,
      projectPath: h.repo,
      text: 'Normal queue behavior',
      agentId: h.agentId,
      options: {},
    })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    const sid = h.engine.get(task.id).rounds[0]!.sessionId!

    const chatRes = await h.sessions.queue(sid, [{ type: 'text', text: '把停止按钮改成蓝色' }])
    expect(chatRes.itemId).not.toBeNull()

    const withAttachment: UserContent[] = [
      { type: 'text', text: '停止' },
      { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: 'AAAA' } },
    ]
    const attachRes = await h.sessions.queue(sid, withAttachment)
    expect(attachRes.itemId).not.toBeNull()

    const instructionIds: string[] = []
    for (const text of ['先把日志保存好，停止', 'save first, stop']) {
      const queued = await h.sessions.queue(sid, [{ type: 'text', text }])
      expect(queued.itemId).not.toBeNull()
      instructionIds.push(queued.itemId!)
    }

    expect(h.prompts).toHaveLength(1)
    expect(h.steers).toEqual([])
    expect(h.cancelCalls).toBe(0)
    const open = (await h.sessions.open(sid)).session
    expect(open.queue.map((q) => q.id)).toEqual([
      chatRes.itemId,
      attachRes.itemId,
      ...instructionIds,
    ])
    expect(open.queuePaused).toBe(false)
  })

  it('still queues a stop message normally in an ordinary non-workflow session', async () => {
    const h = await createStepQueueHarness({ steering: true })
    const created = await h.sessions.create({ agentId: h.agentId, projectPath: h.repo })
    await h.sessions.open(created.id)
    void h.sessions.prompt(created.id, [{ type: 'text', text: 'Do some work' }])
    await vi.waitFor(() => expect(h.prompts).toEqual(['Do some work']))

    const queued = await h.sessions.queue(created.id, [{ type: 'text', text: '太复杂了，停止' }])
    expect(queued.itemId).not.toBeNull()
    expect(h.steers).toEqual([])
    expect(h.cancelCalls).toBe(0)

    const open = (await h.sessions.open(created.id)).session
    expect(open.queue.map((q) => q.id)).toEqual([queued.itemId])
    expect(open.queuePaused).toBe(false)
  })

  it('still steers an ordinary queued prompt via sessions.sendNow on a steering-capable agent', async () => {
    const h = await createStepQueueHarness({ steering: true })
    const task = await h.engine.start({
      workflowId: h.wfEntry.id,
      projectPath: h.repo,
      text: 'Refactor module',
      agentId: h.agentId,
      options: {},
    })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    const sid = h.engine.get(task.id).rounds[0]!.sessionId!

    const chatRes = await h.sessions.queue(sid, [{ type: 'text', text: '把停止按钮改成蓝色' }])
    expect(chatRes.itemId).not.toBeNull()
    await h.sessions.sendNow(sid, chatRes.itemId!)

    expect(h.steers).toEqual(['把停止按钮改成蓝色'])
    expect(h.cancelCalls).toBe(0)
  })
})
