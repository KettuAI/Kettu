import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { PermissionOption, StopReason, ToolEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { PermissionRequest, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { TaskSessionHooksRef } from '../workflow/engine'

const QUESTION_OPTIONS: PermissionOption[] = [
  { id: 'answer:0', name: 'Option A', kind: 'allow_once' },
  { id: 'other', name: 'Other', kind: 'reject_once' },
]

/** 构造 Codex `request_user_input_async` 对应的非阻塞异步确认卡请求。 */
function asyncQuestionRequest(id: string, title: string): PermissionRequest {
  const entry: ToolEntry = {
    kind: 'tool',
    id,
    title,
    toolKind: 'other',
    status: 'completed',
    question: title,
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
  }
  return {
    toolCallId: `call-${id}`,
    toolEntryId: id,
    options: QUESTION_OPTIONS,
    questions: [
      {
        header: '',
        question: title,
        multiSelect: false,
        options: [{ label: 'Option A' }],
        allowsText: true,
        secret: false,
      },
    ],
    nonBlocking: true,
    output: { patches: [{ op: 'entry.add', entry }], effects: [] },
  }
}

describe('Workflow async question card settlement (#4270)', () => {
  let tmpDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-async-q-'))
    projectDir = path.join(tmpDir, 'project')
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      m.shutdown()
      await m.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  function createHarness() {
    let target: SessionTarget | null = null
    const waitingCalls: Array<{ sessionId: string; waiting: boolean }> = []
    let releasePrompt: (() => void) | null = null
    let promptCount = 0
    const steered: string[] = []
    const taskRef: TaskSessionHooksRef = {
      current: {
        sessionCreated: () => {},
        turnStarted: () => {},
        turnEnded: () => {},
        turnLimit: () => {},
        waiting: (sessionId, waiting) => {
          waitingCalls.push({ sessionId, waiting })
        },
        sessionGone: () => {},
        working: () => true,
      },
    }
    const modeConfig = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode' as const,
        type: 'select' as const,
        value: 'agent',
        choices: [{ value: 'agent', name: 'Agent' }],
      },
    ]
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_acpId: string, t: SessionTarget) => {
        target = t
      },
      unregister: () => {},
      newSession: async () => ({ sessionId: 'acp-codex-step', config: modeConfig, commands: [] }),
      loadSession: async () => ({ config: modeConfig, commands: [] }),
      setConfigOption: async () => modeConfig,
      prompt: async () => {
        promptCount++
        await new Promise<void>((resolve) => {
          releasePrompt = resolve
        })
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      steer: async (_acpId: string, content: unknown) => {
        steered.push(JSON.stringify(content))
        return 'steered' as const
      },
      cancel: async () => {},
      closeSession: async () => {},
    }
    const runtime = {
      agentId: 'codex' as const,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          steering: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Codex',
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(tmpDir, () => {}),
      returned: returnedFile(tmpDir, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, {
        get: () => () => {},
      }),
      settings: () => ({ startModes: {} }) as never,
      task: taskRef,
    })
    managers.push(sessions)
    return {
      sessions,
      getTarget: () => target,
      getPromptCount: () => promptCount,
      waitingCalls,
      steered,
      finishTurn: () => {
        const done = releasePrompt
        releasePrompt = null
        done?.()
      },
    }
  }

  async function startTaskStep(h: ReturnType<typeof createHarness>): Promise<{
    summary: SessionSummary
    target: SessionTarget
  }> {
    await h.sessions.load()
    const summary = await h.sessions.createStep({
      agentId: 'codex',
      projectPath: projectDir,
      worktree: null,
      prepare: false,
      title: 'Spec step',
      prompt: 'Draft the specification',
      options: {},
      task: { taskId: 'task-1', stepId: 'spec', roundId: 'r-1' },
    })
    await vi.waitFor(() => expect(h.getTarget()).not.toBeNull())
    await vi.waitFor(() => expect(h.getPromptCount()).toBeGreaterThan(0))
    return { summary, target: h.getTarget()! }
  }

  it('空闲态下用户发送文字消息后，自动结案遗留的多张非阻塞异步确认卡并通知工作流解除等待', async () => {
    const h = createHarness()
    const { summary, target } = await startTaskStep(h)

    // Codex 连续发出两张 request_user_input_async 确认卡，随后当前回合结束。
    const p1 = target.requestPermission(
      asyncQuestionRequest('q-1', 'Confirm runtime?'),
      new AbortController().signal,
    )
    const p2 = target.requestPermission(
      asyncQuestionRequest('q-2', 'Confirm examples?'),
      new AbortController().signal,
    )
    await vi.waitFor(() => expect(h.sessions.hasPending(summary.id)).toBe(true))
    expect(h.waitingCalls.at(-1)).toEqual({ sessionId: summary.id, waiting: true })

    // 结束当前回合：非阻塞异步卡按预期跨越回合保留。
    h.finishTurn()
    await vi.waitFor(() => expect(h.sessions.summary(summary.id).status).toBe('ready'))
    expect(h.sessions.hasPending(summary.id)).toBe(true)

    // 用户直接发送文字消息回复并要求继续提交规格，应结案两张挂起的异步确认卡并通知工作流不再等待。
    await h.sessions.queue(summary.id, [{ type: 'text', text: '按仓库基线编写，继续提交规格' }])
    await expect(p1).resolves.toEqual({ answers: [] })
    await expect(p2).resolves.toEqual({ answers: [] })
    expect(h.sessions.hasPending(summary.id)).toBe(false)
    expect(h.waitingCalls.at(-1)).toEqual({ sessionId: summary.id, waiting: false })

    h.finishTurn()
  })

  it('同回合 steer 与审批卡片 approval 回传均保留未答异步卡，回合结束后用户新消息才结案遗留异步卡', async () => {
    const h = createHarness()
    const { summary, target } = await startTaskStep(h)

    const p1 = target.requestPermission(
      asyncQuestionRequest('q-a', 'First async question?'),
      new AbortController().signal,
    )
    const p2 = target.requestPermission(
      asyncQuestionRequest('q-b', 'Second async question?'),
      new AbortController().signal,
    )
    await vi.waitFor(() => expect(h.sessions.hasPending(summary.id)).toBe(true))

    const snap = await h.sessions.snapshot(summary.id)
    const req1 = (snap.entries.find((e) => e.id === 'q-a') as ToolEntry | undefined)?.permission
      ?.requestId
    expect(req1).toBeTruthy()

    // 提交第一张确认卡，并像 codex/connection.ts 一样以 approval: true 注入回答到当前回合。
    h.sessions.respond(summary.id, req1!, { answers: [{ question: 0, choices: [0] }] })
    await expect(p1).resolves.toEqual({ answers: [{ question: 0, choices: [0] }] })
    target.send('<send_user_message_question_reply>A</send_user_message_question_reply>', {
      approval: true,
      now: true,
    })
    await vi.waitFor(() => expect(h.steered).toHaveLength(1))

    // 第二张确认卡尚未回答，不应被第一张卡的 approval 自动回传误清。
    expect(h.sessions.hasPending(summary.id)).toBe(true)

    // 同一运行回合内用户 steer 插话也保持既有契约，不强行跳过当前回合的非阻塞异步卡。
    const queued = await h.sessions.queue(summary.id, [{ type: 'text', text: '补充一句说明' }])
    if (queued.itemId) await h.sessions.sendNow(summary.id, queued.itemId)
    await vi.waitFor(() => expect(h.steered).toHaveLength(2))
    expect(h.sessions.hasPending(summary.id)).toBe(true)

    // 回合结束进入空闲态后，由卡片触发的 approval 新回合消息仍不应误清剩余异步卡。
    h.finishTurn()
    await vi.waitFor(() => expect(h.sessions.summary(summary.id).status).toBe('ready'))
    target.send('<send_user_message_question_reply>late</send_user_message_question_reply>', {
      approval: true,
    })
    await vi.waitFor(() => expect(h.getPromptCount()).toBe(2))
    expect(h.sessions.hasPending(summary.id)).toBe(true)

    // 再次进入空闲态后，用户亲自发文字消息开启新回合，才结案遗留的第二张确认卡并解除工作流等待。
    h.finishTurn()
    await vi.waitFor(() => expect(h.sessions.summary(summary.id).status).toBe('ready'))
    await h.sessions.queue(summary.id, [{ type: 'text', text: '其余按默认继续提交规格' }])
    await expect(p2).resolves.toEqual({ answers: [] })
    expect(h.sessions.hasPending(summary.id)).toBe(false)
    expect(h.waitingCalls.at(-1)).toEqual({ sessionId: summary.id, waiting: false })

    h.finishTurn()
  })
})
