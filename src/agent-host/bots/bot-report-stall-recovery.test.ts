// Bot 主会话工作汇报静默超时探测与自动唤醒重试回归测试：
// - 有流式文本、思考增量、工具调用/输出或权限审批等待时，绝不误触发静默超时；
// - 收到工作汇报后彻底静默触发超时，取消并清理僵死连接后自动执行最多 1 次安全唤醒重试（不重复刷屏）；
// - 重试后仍静默、空返回或报错时，显式收敛为可重试失败态（解除永久 running 卡死）；
// - 手动取消、用户新消息打断、steer 接管、后台等待唤醒及 shutdown 时正确清理计时器无竞态；
// - 验证 BotManager 异步汇报投递保活、失败回滚与渠道失败回执同步。

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent } from '@shared/agent-host'
import { botChats, type Bot } from '@shared/bots'
import { botChannelKey, PLUGIN_BOT_CHANNEL_EVENTS } from '@shared/plugin-bot-channels'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { retryableTurn, type FromSession, type ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type {
  PermissionAnswer,
  PromptBlock,
  PromptResult,
  SessionOptions,
  SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import type { InstalledBotChannel } from '../plugins/service'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { StoredThread, ThreadWrite } from '../threads/model'
import type { ThreadStore } from '../threads/store'
import { BotManager, type BotSessionBridge } from './manager'

function makeMemoryThreadStore() {
  const bySession = new Map<
    string,
    {
      head: StoredThread['head']
      session: StoredThread['session']
      entries: Map<string, { pos: number; entry: ThreadEntry }>
    }
  >()

  const store: Partial<ThreadStore> = {
    load: vi.fn(async (sessionId: string): Promise<StoredThread | null> => {
      const bucket = bySession.get(sessionId)
      if (!bucket) return null
      const entries = [...bucket.entries.values()]
        .sort((a, b) => a.pos - b.pos)
        .map((item) => ({ pos: item.pos, entry: structuredClone(item.entry) }))
      return {
        head: bucket.head,
        entries,
        session: bucket.session,
        setAside: [],
      }
    }),
    write: vi.fn(async (sessionId: string, change: ThreadWrite) => {
      const existing = bySession.get(sessionId)
      const bucket =
        !existing || change.replace
          ? {
              head: change.head,
              session: change.session ?? {
                title: null,
                config: [],
                commands: [],
                usage: null,
                subagent: null,
                context: null,
                sideChat: null,
                speed: null,
                lastRequest: null,
              },
              entries: new Map<string, { pos: number; entry: ThreadEntry }>(),
            }
          : existing
      if (!existing || change.replace) {
        bySession.set(sessionId, bucket)
      } else {
        bucket.head = change.head
        if (change.session) bucket.session = change.session
      }
      for (const item of change.entries) {
        bucket.entries.set(item.entry.id, {
          pos: item.pos,
          entry: structuredClone(item.entry),
        })
      }
    }),
    page: vi.fn(async () => null),
    origins: vi.fn(async () => []),
    putOrigin: vi.fn(async () => {}),
    remove: vi.fn(async (ids: string[]) => {
      for (const id of ids) bySession.delete(id)
    }),
  }

  return { store: store as ThreadStore, bySession }
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-stall-112233',
    name: 'Coordinator',
    handle: 'coord',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'antigravity',
    model: null,
    effort: null,
    grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
    limits: {
      maxConcurrent: 3,
      maxDaily: 50,
      timeLimitMinutes: 60,
      maxUnattendedRounds: 10,
    },
    paused: false,
    mainSessionId: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

function makeReportFrom(overrides: Partial<FromSession> = {}): FromSession {
  return {
    sessionId: 'work-session-1',
    title: 'Build feature',
    ended: { agent: 'Antigravity', stopReason: 'end_turn', completedAt: 5000 },
    ...overrides,
  }
}

function makeHostSettings(): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: {},
    addedAgents: [],
    disabledAgents: [],
    proxy: { mode: 'environment' },
    git: { ...DEFAULT_SETTINGS.git },
    mcp: { kettu: { off: [] } },
    marketplace: { mcp: [], skills: [] },
    startModes: {},
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    bots: { maxConcurrent: 6, allowAgentHandoff: true },
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: 'antigravity',
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

interface PromptInvocation {
  index: number
  sessionId: string
  blocks: readonly PromptBlock[]
  target: SessionTarget | null
  resolve: (result: PromptResult) => void
  reject: (error: unknown) => void
}

describe('Bot main report silent stall detection and recovery', () => {
  let tmpDir: string
  let workspaceDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-stall-'))
    workspaceDir = path.join(tmpDir, 'bots', 'bot-stall-112233', 'workspace')
    await mkdir(workspaceDir, { recursive: true })
  })

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      manager.shutdown()
      await manager.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  function createHarness(options?: {
    botReportSilentStallMs?: number
    cancelFallbackMs?: number
    releaseHiddenMs?: number
    botMainHasActiveWork?: (sessionId: string) => boolean
    closeSession?: boolean
    steering?: boolean
    onPrompt?: (invocation: PromptInvocation) => void
    onCancel?: (sessionId: string, latest: PromptInvocation | undefined) => void | Promise<void>
    onSteer?: (
      sessionId: string,
      blocks: readonly PromptBlock[],
      target: SessionTarget | null,
    ) => Promise<'injected' | 'promptRequired'> | 'injected' | 'promptRequired'
  }) {
    const closeCalls: string[] = []
    const resumeCalls: Array<{ sessionId: string; options?: SessionOptions }> = []
    const cancelCalls: string[] = []
    const promptCalls: PromptInvocation[] = []
    const promptWaiters: Array<{ count: number; resolve: () => void }> = []
    const summaryStatuses: string[] = []
    const attentionCalls: Array<{ sessionId: string; kind: string; title: string; body: string }> =
      []
    let target: SessionTarget | null = null
    const diagnostics = new Diagnostics()
    const memoryThreads = makeMemoryThreadStore()

    const waitForPromptCount = (count: number): Promise<void> => {
      if (promptCalls.length >= count) return Promise.resolve()
      return new Promise<void>((resolve) => {
        promptWaiters.push({ count, resolve })
      })
    }

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_acpId: string, nextTarget: SessionTarget) => {
        target = nextTarget
      },
      unregister: () => {
        target = null
      },
      reopen: () => {},
      newSession: async () => ({
        sessionId: 'acp-bot-main',
        config: [],
      }),
      loadSession: async () => ({ config: [] }),
      resumeSession: vi.fn(async (sessionId: string, _cwd: string, opts?: SessionOptions) => {
        resumeCalls.push({ sessionId, options: opts })
        return { config: [] }
      }),
      closeSession: vi.fn(async (sessionId: string) => {
        closeCalls.push(sessionId)
      }),
      prompt: vi.fn((sessionId: string, blocks: readonly PromptBlock[]) => {
        let resolve!: (result: PromptResult) => void
        let reject!: (error: unknown) => void
        const promise = new Promise<PromptResult>((res, rej) => {
          resolve = res
          reject = rej
        })
        const invocation: PromptInvocation = {
          index: promptCalls.length,
          sessionId,
          blocks,
          target,
          resolve,
          reject,
        }
        promptCalls.push(invocation)
        for (let i = promptWaiters.length - 1; i >= 0; i--) {
          if (promptCalls.length >= promptWaiters[i]!.count) {
            const waiter = promptWaiters.splice(i, 1)[0]!
            waiter.resolve()
          }
        }
        options?.onPrompt?.(invocation)
        return promise
      }),
      steer: vi.fn(async (sessionId: string, blocks: readonly PromptBlock[]) => {
        if (options?.onSteer) return await options.onSteer(sessionId, blocks, target)
        return 'injected' as const
      }),
      cancel: vi.fn(async (sessionId: string) => {
        cancelCalls.push(sessionId)
        await options?.onCancel?.(sessionId, promptCalls.at(-1))
      }),
    }

    const runtime = {
      agentId: 'antigravity' as const,
      init: {
        capabilities: {
          loadSession: true,
          resumeSession: true,
          closeSession: options?.closeSession ?? true,
          steering: options?.steering ?? false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }

    const events = new Proxy({} as SessionEvents, {
      get: (_obj, prop) => {
        if (prop === 'summary') {
          return (summary: { status: string }) => {
            summaryStatuses.push(summary.status)
          }
        }
        if (prop === 'attention') {
          return (sessionId: string, kind: string, title: string, body: string) => {
            attentionCalls.push({ sessionId, kind, title, body })
          }
        }
        return () => {}
      },
    })

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Antigravity',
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
      threads: memoryThreads.store,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics,
      git: () => null,
      events,
      settings: () => makeHostSettings(),
      timings: {
        botReportSilentStallMs: options?.botReportSilentStallMs ?? 45,
        cancelFallbackMs: options?.cancelFallbackMs ?? 25,
        releaseHiddenMs: options?.releaseHiddenMs ?? 60_000,
        releaseShownMs: 60_000,
        releaseUnusedMs: 60_000,
      },
      ...(options?.botMainHasActiveWork
        ? { botMainHasActiveWork: options.botMainHasActiveWork }
        : {}),
    })
    managers.push(sessions)

    return {
      sessions,
      closeCalls,
      resumeCalls,
      cancelCalls,
      promptCalls,
      summaryStatuses,
      attentionCalls,
      diagnostics,
      waitForPromptCount,
      getTarget: () => target,
    }
  }

  async function openBotMain(sessions: SessionManager) {
    await sessions.load()
    const bot = makeBot()
    const { sessionId } = await sessions.createBotMainSession({
      bot,
      workspaceDir,
      workspaceScoped: false,
      title: bot.name,
    })
    return sessionId
  }

  it('recovers silently stalled Bot report turn after idle resume via at most one clean wakeup retry without duplicating report entries', async () => {
    let allowIdleRelease = true
    const harness = createHarness({
      botReportSilentStallMs: 40,
      cancelFallbackMs: 20,
      releaseHiddenMs: 30,
      botMainHasActiveWork: () => !allowIdleRelease,
      onPrompt: (inv) => {
        // 第 0 次（初始用户对话）正常响应；第 1 次（idle resume 后的工作汇报）彻底静默（连 cancel 也不回应）；
        // 第 2 次（静默超时后的自动唤醒重试）输出正常汇总并完成。
        if (inv.index === 0) {
          inv.target?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: 'a-init',
                  markdown: 'Dispatched work.',
                  streaming: false,
                  attachments: [],
                },
              },
            ],
            effects: [],
          })
          inv.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
          return
        }
        if (inv.index === 2) {
          inv.target?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: 'a-summary',
                  markdown: 'All subtasks are done.',
                  streaming: false,
                  attachments: [],
                },
              },
            ],
            effects: [],
          })
          inv.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
        }
      },
    })
    const sessionId = await openBotMain(harness.sessions)

    // 先完成一轮普通用户对话并等待空闲释放连接，模拟真实复现的 resume 场景。
    await harness.sessions.queue(sessionId, [{ type: 'text', text: 'Run the build tasks' }])
    await vi.waitFor(() => expect(harness.closeCalls).toEqual(['acp-bot-main']), {
      timeout: 1000,
      interval: 5,
    })
    expect(harness.sessions.summary(sessionId).status).toBe('closed')

    // 锁定空闲释放，避免恢复完成后立刻被 30ms 空闲释放切回 closed 影响终态断言。
    allowIdleRelease = false
    harness.summaryStatuses.length = 0
    harness.attentionCalls.length = 0

    // 投递工作完成汇报，触发 resume 并进入第 1 次彻底静默的 prompt。
    await harness.sessions.queue(
      sessionId,
      [{ type: 'text', text: 'Work completed: Build feature' }],
      undefined,
      undefined,
      undefined,
      { kettu: true, from: makeReportFrom() },
    )

    await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'), {
      timeout: 2000,
      interval: 5,
    })

    // 精确调用：初次 resume + 清理僵死连接后再次 resume；cancel 仅 1 次；prompt 共 3 次（初始 + 静默 + 1 次重试）。
    expect(harness.promptCalls).toHaveLength(3)
    expect(harness.cancelCalls).toEqual(['acp-bot-main'])
    expect(harness.closeCalls).toEqual(['acp-bot-main', 'acp-bot-main'])
    expect(harness.resumeCalls).toHaveLength(2)

    // 历史中仅有 1 条汇报 user 条目（绝不重复刷屏），且中间没有虚假的 cancelled turn_end 或错误卡。
    const snap = await harness.sessions.snapshot(sessionId)
    const reportEntries = snap.entries.filter(
      (entry): entry is Extract<ThreadEntry, { kind: 'user' }> =>
        entry.kind === 'user' && entry.kettu === true,
    )
    expect(reportEntries).toHaveLength(1)
    expect(
      snap.entries.some((entry) => entry.kind === 'notice' && entry.severity === 'error'),
    ).toBe(false)
    const cancelledEnds = snap.entries.filter(
      (entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled',
    )
    expect(cancelledEnds).toHaveLength(0)

    // 静默重试期间未对外暴露中间 ready 态（状态一直连贯保持 running 直到最终成功 ready）。
    expect(harness.summaryStatuses.filter((status) => status === 'ready')).toHaveLength(1)
    expect(harness.attentionCalls.some((item) => item.kind === 'error')).toBe(false)
    expect(harness.sessions.summary(sessionId).lastTurn?.reason).toBe('end_turn')
  })

  it('does not disarm silent stall monitoring on non-output metadata updates alone', async () => {
    const harness = createHarness({
      botReportSilentStallMs: 40,
      cancelFallbackMs: 20,
      onPrompt: (inv) => {
        if (inv.index === 0) {
          // 仅推送会话元信息（命令列表/用量），无任何流式文本、思考或工具调用，随后彻底静默。
          inv.target?.apply({
            patches: [
              {
                op: 'session.update',
                changes: {
                  commands: [{ name: 'status', description: 'Show status' }],
                },
              },
            ],
            effects: [],
          })
          return
        }
        if (inv.index === 1) {
          inv.target?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: 'a-recovered',
                  markdown: 'Recovered after metadata-only stall.',
                  streaming: false,
                  attachments: [],
                },
              },
            ],
            effects: [],
          })
          inv.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
        }
      },
    })
    const sessionId = await openBotMain(harness.sessions)

    await harness.sessions.queue(
      sessionId,
      [{ type: 'text', text: 'Work completed: lint' }],
      undefined,
      undefined,
      undefined,
      { kettu: true, from: makeReportFrom() },
    )

    await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'), {
      timeout: 2000,
    })
    expect(harness.promptCalls).toHaveLength(2)
    expect(harness.sessions.summary(sessionId).lastTurn?.reason).toBe('end_turn')
  })

  it('converges to explicit retryable failure after wakeup retry also stalls, stops retrying, and allows manual retry', async () => {
    const harness = createHarness({
      botReportSilentStallMs: 35,
      cancelFallbackMs: 15,
      onPrompt: (inv) => {
        // 第 0 次（初次）与第 1 次（自动唤醒重试）全部彻底静默；第 2 次（用户手动点击 Retry）正常输出完成。
        if (inv.index === 2) {
          inv.target?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: 'a-manual-retry',
                  markdown: 'Completed on manual retry.',
                  streaming: false,
                  attachments: [],
                },
              },
            ],
            effects: [],
          })
          inv.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
        }
      },
    })
    const sessionId = await openBotMain(harness.sessions)

    await harness.sessions.queue(
      sessionId,
      [{ type: 'text', text: 'Work completed: deploy' }],
      undefined,
      undefined,
      undefined,
      { kettu: true, from: makeReportFrom() },
    )

    await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'), {
      timeout: 2000,
    })

    // 仅自动尝试初次 + 最多 1 次重试，绝不继续循环。
    expect(harness.promptCalls).toHaveLength(2)
    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(harness.promptCalls).toHaveLength(2)

    const summary = harness.sessions.summary(sessionId)
    expect(summary.status).toBe('ready')
    expect(summary.lastTurn?.reason).toBe('failed')
    expect(summary.lastTurn?.error).toContain('Antigravity')

    const snap = await harness.sessions.snapshot(sessionId)
    const notices = snap.entries.filter(
      (entry): entry is Extract<ThreadEntry, { kind: 'notice' }> =>
        entry.kind === 'notice' && entry.severity === 'error',
    )
    expect(notices).toHaveLength(1)
    expect(notices[0]!.cause).toBe('turn_failed')
    expect(notices[0]!.description).toBeTruthy()
    expect(
      retryableTurn({
        order: snap.entries.map((e) => e.id),
        byId: Object.fromEntries(snap.entries.map((e) => [e.id, e])),
      }),
    ).not.toBeNull()
    expect(harness.attentionCalls.some((item) => item.kind === 'error')).toBe(true)

    // 用户点击重试按钮后，在原汇报条目下恢复执行，不新增重复汇报条目。
    await harness.sessions.retry(sessionId)
    await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'), {
      timeout: 2000,
    })
    expect(harness.promptCalls).toHaveLength(3)
    expect(harness.sessions.summary(sessionId).lastTurn?.reason).toBe('end_turn')
    const afterRetry = await harness.sessions.snapshot(sessionId)
    const reportUsers = afterRetry.entries.filter(
      (entry): entry is Extract<ThreadEntry, { kind: 'user' }> =>
        entry.kind === 'user' && entry.kettu === true,
    )
    expect(reportUsers).toHaveLength(1)
  })

  it('converges to explicit retryable failure when wakeup retry resolves empty without any output or activity', async () => {
    const harness = createHarness({
      botReportSilentStallMs: 35,
      cancelFallbackMs: 15,
      onPrompt: (inv) => {
        // 第 0 次彻底静默；第 1 次唤醒重试直接空返回 end_turn（无任何输出/思考/工具）。
        if (inv.index === 1) {
          inv.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
        }
      },
    })
    const sessionId = await openBotMain(harness.sessions)

    await harness.sessions.queue(
      sessionId,
      [{ type: 'text', text: 'Work completed: empty retry' }],
      undefined,
      undefined,
      undefined,
      { kettu: true, from: makeReportFrom() },
    )

    await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'), {
      timeout: 2000,
    })

    expect(harness.promptCalls).toHaveLength(2)
    expect(harness.sessions.summary(sessionId).lastTurn?.reason).toBe('failed')
    const snap = await harness.sessions.snapshot(sessionId)
    expect(
      snap.entries.some(
        (entry) =>
          entry.kind === 'notice' && entry.severity === 'error' && entry.cause === 'turn_failed',
      ),
    ).toBe(true)
  })

  it('converges to explicit failure without further retries when wakeup retry throws an error', async () => {
    const harness = createHarness({
      botReportSilentStallMs: 35,
      cancelFallbackMs: 15,
      onPrompt: (inv) => {
        if (inv.index === 1) {
          inv.reject(new Error('Upstream provider failed'))
        }
      },
    })
    const sessionId = await openBotMain(harness.sessions)

    await harness.sessions.queue(
      sessionId,
      [{ type: 'text', text: 'Work completed: error retry' }],
      undefined,
      undefined,
      undefined,
      { kettu: true, from: makeReportFrom() },
    )

    await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'), {
      timeout: 2000,
    })

    expect(harness.promptCalls).toHaveLength(2)
    expect(harness.sessions.summary(sessionId).lastTurn?.reason).toBe('failed')
    expect(harness.sessions.summary(sessionId).lastTurn?.error).toContain(
      'Upstream provider failed',
    )
  })

  it('never triggers silent stall when streaming text, thought, tool execution, or permission wait is active', async () => {
    const scenarios = ['text', 'thought', 'tool', 'permission'] as const

    for (const kind of scenarios) {
      let answerPermission: ((answer: PermissionAnswer) => void) | null = null
      let pendingPrompt: PromptInvocation | null = null

      const harness = createHarness({
        botReportSilentStallMs: 35,
        cancelFallbackMs: 15,
        onPrompt: (inv) => {
          pendingPrompt = inv
          if (kind === 'text') {
            inv.target?.apply({
              patches: [
                {
                  op: 'entry.add',
                  entry: {
                    kind: 'agent',
                    id: 'a-stream',
                    markdown: 'Working...',
                    streaming: true,
                    attachments: [],
                  },
                },
              ],
              effects: [],
            })
          } else if (kind === 'thought') {
            inv.target?.apply({
              patches: [
                {
                  op: 'entry.add',
                  entry: {
                    kind: 'thought',
                    id: 'th-long',
                    markdown: 'Analyzing report...',
                    streaming: true,
                  },
                },
              ],
              effects: [],
            })
          } else if (kind === 'tool') {
            inv.target?.apply({
              patches: [
                {
                  op: 'entry.add',
                  entry: {
                    kind: 'tool',
                    id: 't-long',
                    title: 'Run checks',
                    toolKind: 'execute',
                    status: 'in_progress',
                    content: [],
                    locations: [],
                    permission: null,
                    permissionResult: null,
                  },
                },
              ],
              effects: [
                {
                  kind: 'tool',
                  phase: 'started',
                  toolCallId: 't-long',
                  entryId: 't-long',
                  toolKind: 'execute',
                  output: '',
                },
              ],
            })
          } else if (kind === 'permission') {
            const ac = new AbortController()
            void inv.target
              ?.requestPermission(
                {
                  toolCallId: 't-perm',
                  toolEntryId: 't-perm',
                  output: {
                    patches: [
                      {
                        op: 'entry.add',
                        entry: {
                          kind: 'tool',
                          id: 't-perm',
                          title: 'Approve command',
                          toolKind: 'execute',
                          status: 'pending',
                          content: [],
                          locations: [],
                          permission: null,
                          permissionResult: null,
                        },
                      },
                    ],
                    effects: [],
                  },
                  options: [{ id: 'allow', kind: 'allow_once', name: 'Allow' }],
                },
                ac.signal,
              )
              .then((answer) => answerPermission?.(answer))
          }
        },
      })
      const sessionId = await openBotMain(harness.sessions)

      await harness.sessions.queue(
        sessionId,
        [{ type: 'text', text: `Work completed (${kind})` }],
        undefined,
        undefined,
        undefined,
        { kettu: true, from: makeReportFrom() },
      )

      await harness.waitForPromptCount(1)

      // 超过 3 倍静默超时阈值，期间绝不应触发取消或重试。
      await new Promise((resolve) => setTimeout(resolve, 110))
      expect(harness.promptCalls).toHaveLength(1)
      expect(harness.cancelCalls).toHaveLength(0)

      if (kind === 'permission') {
        const snap = await harness.sessions.snapshot(sessionId)
        const tool = snap.entries.find((e) => e.kind === 'tool' && e.permission !== null)
        expect(tool?.kind === 'tool' && tool.permission).toBeTruthy()
        const resolved = new Promise<PermissionAnswer>((resolve) => {
          answerPermission = resolve
        })
        if (tool?.kind === 'tool' && tool.permission) {
          harness.sessions.respond(sessionId, tool.permission.requestId, { optionId: 'allow' })
        }
        await resolved
      }

      pendingPrompt!.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
      await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'))
      expect(harness.promptCalls).toHaveLength(1)
      expect(harness.sessions.summary(sessionId).lastTurn?.reason).toBe('end_turn')
    }
  })

  it('never applies Bot report silent stall detection to normal user prompts', async () => {
    let pending: PromptInvocation | null = null
    const harness = createHarness({
      botReportSilentStallMs: 35,
      cancelFallbackMs: 15,
      onPrompt: (inv) => {
        pending = inv
      },
    })
    const sessionId = await openBotMain(harness.sessions)

    await harness.sessions.queue(sessionId, [{ type: 'text', text: 'Regular user question' }])
    await harness.waitForPromptCount(1)

    // 普通用户消息静默超过阈值不会触发 Bot 汇报静默重试。
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(harness.promptCalls).toHaveLength(1)
    expect(harness.cancelCalls).toHaveLength(0)
    expect(harness.sessions.summary(sessionId).status).toBe('running')

    pending!.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'))
  })

  it('cleans up stall timer without retrying when manually cancelled, interrupted by user sendNow, steered by user, or shut down', async () => {
    // 1. 手动取消：立即清理计时器，不触发自动重试。
    {
      const harness = createHarness({
        botReportSilentStallMs: 80,
        cancelFallbackMs: 15,
        onCancel: (_sid, latest) => {
          latest?.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
        },
      })
      const sessionId = await openBotMain(harness.sessions)
      await harness.sessions.queue(
        sessionId,
        [{ type: 'text', text: 'Work completed: manual cancel' }],
        undefined,
        undefined,
        undefined,
        { kettu: true, from: makeReportFrom() },
      )
      await harness.waitForPromptCount(1)
      await harness.sessions.cancel(sessionId)
      await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'), {
        interval: 5,
      })
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(harness.promptCalls).toHaveLength(1)
      expect(harness.sessions.summary(sessionId).lastTurn?.reason).toBe('cancelled')
    }

    // 2. 用户新消息通过 sendNow 打断：取消静默汇报回合，绝不自动重试，直接执行用户消息。
    {
      const harness = createHarness({
        botReportSilentStallMs: 80,
        cancelFallbackMs: 15,
        onCancel: (_sid, latest) => {
          latest?.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
        },
        onPrompt: (inv) => {
          if (inv.index === 1) {
            inv.target?.apply({
              patches: [
                {
                  op: 'entry.add',
                  entry: {
                    kind: 'agent',
                    id: 'a-user-override',
                    markdown: 'Handled user message.',
                    streaming: false,
                    attachments: [],
                  },
                },
              ],
              effects: [],
            })
            inv.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
          }
        },
      })
      const sessionId = await openBotMain(harness.sessions)
      await harness.sessions.queue(
        sessionId,
        [{ type: 'text', text: 'Work completed: interrupted' }],
        undefined,
        undefined,
        undefined,
        { kettu: true, from: makeReportFrom() },
      )
      await harness.waitForPromptCount(1)
      const queued = await harness.sessions.queue(sessionId, [
        { type: 'text', text: 'Stop that and do this instead' },
      ])
      expect(queued.itemId).not.toBeNull()
      await harness.sessions.sendNow(sessionId, queued.itemId!)
      await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'), {
        interval: 5,
      })
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(harness.promptCalls).toHaveLength(2)
      expect(harness.sessions.summary(sessionId).lastTurn?.reason).toBe('end_turn')
    }

    // 3. 支持 steering 的会话被用户消息 steer 接管时，立即撤防静默超时。
    {
      let pending: PromptInvocation | null = null
      const harness = createHarness({
        botReportSilentStallMs: 80,
        cancelFallbackMs: 15,
        steering: true,
        onPrompt: (inv) => {
          pending = inv
        },
      })
      const sessionId = await openBotMain(harness.sessions)
      await harness.sessions.queue(
        sessionId,
        [{ type: 'text', text: 'Work completed: steered' }],
        undefined,
        undefined,
        undefined,
        { kettu: true, from: makeReportFrom() },
      )
      await harness.waitForPromptCount(1)
      const queued = await harness.sessions.queue(sessionId, [
        { type: 'text', text: 'User takes over' },
      ])
      await harness.sessions.steer(sessionId, queued.itemId!)
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(harness.promptCalls).toHaveLength(1)
      expect(harness.cancelCalls).toHaveLength(0)
      pending!.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
      await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'), {
        interval: 5,
      })
    }

    // 4. shutdown 期间清理静默计时器，不再触发任何后续调用。
    {
      const harness = createHarness({
        botReportSilentStallMs: 60,
        cancelFallbackMs: 15,
      })
      const sessionId = await openBotMain(harness.sessions)
      await harness.sessions.queue(
        sessionId,
        [{ type: 'text', text: 'Work completed: shutdown' }],
        undefined,
        undefined,
        undefined,
        { kettu: true, from: makeReportFrom() },
      )
      await harness.waitForPromptCount(1)
      harness.sessions.shutdown()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(harness.promptCalls).toHaveLength(1)
      expect(harness.cancelCalls).toHaveLength(0)
    }
  })

  it('recovers when a Bot report wakes a waitingBackground turn via tryAutoSteer and stalls silently', async () => {
    const harness = createHarness({
      botReportSilentStallMs: 40,
      cancelFallbackMs: 15,
      steering: true,
      closeSession: false,
      onCancel: (_sid, latest) => {
        latest?.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
      },
      onPrompt: (inv) => {
        if (inv.index === 0) {
          // 初始用户回合回复一段后进入后台等待态（模拟 agy holding prompt open）。
          inv.target?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: 'a-first',
                  markdown: 'Started background work.',
                  streaming: false,
                  attachments: [],
                },
              },
            ],
            effects: [
              { kind: 'backgroundRunning', running: true, listed: false },
              { kind: 'waitingBackground', waiting: true },
            ],
          })
          return
        }
        if (inv.index === 1) {
          // 静默超时后的自动唤醒重试收到新汇报内容并正常答复。
          const text = inv.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
          expect(text).toContain('Work completed: background report')
          inv.target?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: 'a-bg-recovered',
                  markdown: 'Summarized background report.',
                  streaming: false,
                  attachments: [],
                },
              },
            ],
            effects: [{ kind: 'backgroundRunning', running: false, listed: false }],
          })
          inv.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
        }
      },
    })
    const sessionId = await openBotMain(harness.sessions)

    await harness.sessions.queue(sessionId, [{ type: 'text', text: 'Kick off tasks' }])
    await vi.waitFor(
      async () =>
        expect((await harness.sessions.snapshot(sessionId)).session.waitingBackground).toBe(true),
      { timeout: 1000 },
    )

    // 汇报经 tryAutoSteer 注入运行中的回合，但底层彻底静默不吐任何流式事件。
    await harness.sessions.queue(
      sessionId,
      [{ type: 'text', text: 'Work completed: background report' }],
      undefined,
      undefined,
      undefined,
      { kettu: true, from: makeReportFrom() },
    )

    await vi.waitFor(() => expect(harness.sessions.summary(sessionId).status).toBe('ready'), {
      timeout: 2000,
    })

    expect(harness.cancelCalls).toEqual(['acp-bot-main'])
    expect(harness.promptCalls).toHaveLength(2)
    expect(harness.sessions.summary(sessionId).lastTurn?.reason).toBe('end_turn')
  })

  it('keeps main session held during async flushMainReports and propagates failTurn errors to channel chats', async () => {
    const events: HostEvent[] = []
    let releaseSend!: () => void
    const sendStarted = new Promise<void>((resolve) => {
      releaseSend = resolve
    })
    let allowSendFinish!: () => void
    const finishSend = new Promise<void>((resolve) => {
      allowSendFinish = resolve
    })
    let refreshCount = 0
    let mainSessionId = ''

    const bridge: BotSessionBridge = {
      createMainSession: async () => {
        mainSessionId = 'main-bot-1'
        return { sessionId: mainSessionId }
      },
      createWorkSession: async () => ({ sessionId: 'work-1', branch: null }),
      sendMessage: async (sid) => {
        if (sid === mainSessionId) {
          releaseSend()
          await finishSend
        }
      },
      readLatestReply: async () => 'done',
      archiveSession: async () => {},
      deleteSession: async () => {},
      countBotWorkSessions: () => 0,
      isBotMainNonEmpty: () => true,
      hasActiveMainSession: (sid) => sid === mainSessionId,
      isSessionRunning: () => false,
      refreshRelease: () => {
        refreshCount++
      },
      upsertReceiptJob: () => {},
      addHandoffEntry: () => null,
      updateHandoffEntry: () => {},
    }

    const botManager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      homeDir: tmpDir,
      hostName: () => 'Test Mac',
      settings: () => makeHostSettings(),
      projects: () => [
        { path: workspaceDir, name: 'Workspace', missing: false, lastOpenedAt: 1000 },
      ],
      agents: () => [],
      sessions: bridge,
      reportDebounceMs: 10,
      emit: (event) => {
        events.push(event)
      },
      log: () => {},
    })
    await botManager.load()

    const bot = await botManager.create({
      name: 'Coordinator',
      agentId: 'antigravity',
      grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
    })
    const openedMain = await botManager.ensureMainSession(bot.id)
    expect(openedMain).toBe('main-bot-1')

    await botManager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: workspaceDir,
      title: 'Subtask A',
      prompt: 'Run subtask A',
      source: { kind: 'main' },
    })

    // 子工作完成后触发异步 flushMainReports，投递期间主会话必须保持活跃不被误释放。
    await botManager.onLocalSessionUpdate({
      sessionId: 'work-1',
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: Date.now(),
      lastTurnReason: 'end_turn',
    })

    await sendStarted
    expect(botManager.hasActiveWorkForMainSession(mainSessionId)).toBe(true)

    allowSendFinish()
    await vi.waitFor(() =>
      expect(botManager.hasActiveWorkForMainSession(mainSessionId)).toBe(false),
    )
    expect(refreshCount).toBeGreaterThan(0)

    await botManager.dispose()
  })

  it('reports failed status to channel chats when a report turn converges via failTurn (ready + error)', async () => {
    const pluginId = 'p111111111111'
    const channelKey = botChannelKey(pluginId, 'telegram')
    const telegramChannel: InstalledBotChannel = {
      channelKey,
      pluginId,
      pluginName: 'telegram-bot',
      pluginTitle: 'Telegram',
      pluginIcon: null,
      channel: {
        id: 'telegram',
        title: { en: 'Telegram' },
        shortLabel: 'TG',
        capabilities: { direct: true, group: true, pairing: true },
        connection: {
          fields: [{ key: 'botToken', type: 'secret', title: 'Bot token', required: true }],
          ownerIdentity: 'platform',
        },
      },
      permissions: ['bots.bridge'],
      missingRequiredSettings: [],
    }

    const delivered: Record<string, unknown>[] = []
    let created = 0
    let chatSessionId = ''

    const bridge: BotSessionBridge = {
      createMainSession: async () => {
        const id = `bot-chat-${++created}`
        chatSessionId = id
        return { sessionId: id }
      },
      createWorkSession: async () => ({ sessionId: 'work-1', branch: null }),
      sendMessage: async () => {},
      readLatestReply: async () => null,
      chatTurn: (sid) =>
        sid === chatSessionId ? { origin: { kind: 'report', at: Date.now() }, reply: null } : null,
      archiveSession: async () => {},
      deleteSession: async () => {},
      countBotWorkSessions: () => 0,
      isBotMainNonEmpty: () => true,
      isSessionRunning: () => false,
      upsertReceiptJob: () => {},
      addHandoffEntry: () => null,
      updateHandoffEntry: () => {},
    }

    const botManager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      homeDir: tmpDir,
      hostName: () => 'Test Mac',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [],
      sessions: bridge,
      channelPlugins: {
        installedChannels: () => [telegramChannel],
        deliver: async (_pid, _trigger, event, payload) => {
          if (event === PLUGIN_BOT_CHANNEL_EVENTS.reply) {
            delivered.push(payload as Record<string, unknown>)
          }
        },
        hook: async () => [{ ok: true, identity: { id: '111', label: 'ChannelBot' } }],
      },
      emit: () => {},
      log: () => {},
    })
    await botManager.load()

    const bot = await botManager.create({
      name: 'ChannelBot',
      agentId: 'antigravity',
    })
    await botManager.connectChannel(bot.id, channelKey, { botToken: '111:aaa' })
    const conn = botManager.channels
      .listChannels()
      .find((c) => c.channelKey === channelKey)!
      .connections!.find((c) => c.botId === bot.id)!
    const { code } = botManager.channels.startPairing(channelKey, bot.id)
    await botManager.channels.handlePluginInbound(pluginId, {
      channel: 'telegram',
      connection: conn.id,
      dedupId: 'pair',
      chatId: 'dm-1',
      senderId: 'owner',
      senderLabel: 'Owner',
      isDirect: true,
      text: `/pair ${code}`,
    })
    delivered.length = 0

    await botManager.channels.handlePluginInbound(pluginId, {
      channel: 'telegram',
      connection: conn.id,
      dedupId: 'm-1',
      chatId: 'dm-1',
      senderId: 'owner',
      senderLabel: 'Owner',
      isDirect: true,
      messageId: 'msg-1',
      text: 'Status?',
    })

    const channelChat = botChats(await botManager.get(bot.id)).find((c) => c.kind === 'channel')!
    chatSessionId = channelChat.sessionId!

    await botManager.onLocalSessionUpdate({
      sessionId: chatSessionId,
      status: 'running',
      permissionCount: 0,
      origin: 'bot_main',
    })
    await botManager.onLocalSessionUpdate({
      sessionId: chatSessionId,
      status: 'ready',
      permissionCount: 0,
      error: 'Antigravity did not respond to the work report',
      lastTurnEndedAt: Date.now(),
      lastTurnReason: 'failed',
      origin: 'bot_main',
    })

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({
      payload: { status: 'failed' },
    })
    await botManager.dispose()
  })
})
