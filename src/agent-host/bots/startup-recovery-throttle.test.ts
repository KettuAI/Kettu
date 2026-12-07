// 验证 BotManager 启动自动恢复中断 bot_work 任务的并发上限与有序排队节流（KettuAI/Kettu#4488 子项 C）。

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { UserContent } from '@shared/thread'
import {
  DEFAULT_BOT_LIMITS,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
  type BotWorkSessionState,
} from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import {
  BotManager,
  DEFAULT_STARTUP_AUTO_RESUME_CONCURRENCY,
  type BotManagerDeps,
  type BotSessionBridge,
} from './manager'

const APP = '/Users/dev/app'

function makeSettings(globalMaxConcurrent: number | null = null): HostSettings {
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
    bots: { maxConcurrent: globalMaxConcurrent, allowAgentHandoff: true },
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: 'claude-code',
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

function fakeAgent(): AgentStatus {
  return {
    id: 'claude-code',
    name: 'Claude Code',
    harnessId: 'claude-code',
    harnessName: 'Claude Code',
    isDefault: true,
    hidden: false,
    disabled: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: 'claude',
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: true },
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      forkSession: false,
      forkAtMessage: false,
      steering: true,
      reports: false,
      context: false,
      liveContext: false,
      account: false,
      mcpHttp: true,
      prompt: null,
    },
  }
}

interface HarnessOptions {
  globalMaxConcurrent?: number | null
  startupAutoResumeConcurrency?: number
  remoteHostOnline?: boolean
}

describe('BotManager 启动自动恢复并发节流', () => {
  let tmpDir: string
  const managers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-startup-throttle-'))
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  function createHarness(initial: HarnessOptions = {}) {
    let clock = 2_000_000
    let seq = 1
    let globalMaxConcurrent = initial.globalMaxConcurrent ?? null
    let remoteOnline = initial.remoteHostOnline ?? true
    const localStates = new Map<string, BotWorkSessionState>()
    const remoteStates = new Map<string, BotWorkSessionState>()
    const sentLocal: { sessionId: string; text: string }[] = []
    const remoteCalls: BotRemoteCall[] = []
    const createdWorkSessions: string[] = []

    const bridge: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: `main-${seq++}` })),
      createWorkSession: vi.fn(async () => {
        const sessionId = `work-${seq++}`
        createdWorkSessions.push(sessionId)
        localStates.set(sessionId, {
          status: 'running',
          permissionCount: 0,
          error: null,
          lastTurnEndedAt: null,
          workPending: false,
        })
        return { sessionId, branch: `kettu/${sessionId}` }
      }),
      sendMessage: vi.fn(async (sessionId: string, content: UserContent[]) => {
        const text = content
          .map((item) => (item.type === 'text' ? item.text : ''))
          .join('\n')
          .trim()
        sentLocal.push({ sessionId, text })
        const current = localStates.get(sessionId)
        if (current) {
          localStates.set(sessionId, {
            ...current,
            status: 'running',
            error: null,
            interrupted: null,
          })
        }
      }),
      readLatestReply: vi.fn(async () => 'Completed'),
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      stopSession: vi.fn(async (sessionId) => {
        const current = localStates.get(sessionId)
        if (current) {
          localStates.set(sessionId, {
            ...current,
            status: 'ready',
            lastTurnReason: 'cancelled',
            interrupted: null,
          })
        }
      }),
      workState: (sessionId) => localStates.get(sessionId) ?? null,
      countBotWorkSessions: () => 0,
      countBotMainSessions: () => 1,
      isBotMainNonEmpty: () => true,
      isSessionRunning: () => false,
      isSessionInFront: () => false,
      markRead: vi.fn(),
      upsertReceiptJob: vi.fn(),
      addHandoffEntry: vi.fn(() => `ho-${seq++}`),
      updateHandoffEntry: vi.fn(),
    }

    const remote = async (call: BotRemoteCall): Promise<BotRemoteAnswer> => {
      remoteCalls.push(call)
      if (call.kind === 'list_targets') {
        return {
          ok: true,
          data: [
            {
              hostId: 'devbox',
              name: 'DevBox',
              platform: 'linux',
              online: remoteOnline,
              projects: [{ path: '/srv/app', name: 'srv-app' }],
              agents: [fakeAgent()],
            },
          ],
        }
      }
      if (call.kind === 'dispatch_session') {
        const sessionId = `remote-work-${seq++}`
        remoteStates.set(sessionId, {
          status: 'running',
          permissionCount: 0,
          error: null,
          lastTurnEndedAt: null,
          workPending: false,
        })
        return { ok: true, data: { sessionId, branch: `kettu/${sessionId}` } }
      }
      if (call.kind === 'session_state') {
        if (!remoteOnline) return { ok: false, code: 'offline', message: 'DevBox is offline' }
        const state = remoteStates.get(call.sessionId)
        if (!state) return { ok: false, code: 'not_found', message: 'Session not found' }
        return { ok: true, data: state }
      }
      if (call.kind === 'send_session') {
        if (!remoteOnline) return { ok: false, code: 'offline', message: 'DevBox is offline' }
        const state = remoteStates.get(call.sessionId)
        if (state) {
          remoteStates.set(call.sessionId, {
            ...state,
            status: 'running',
            error: null,
            interrupted: null,
          })
        }
        return { ok: true, data: {} }
      }
      if (call.kind === 'read_session_reply') {
        return { ok: true, data: 'Remote done' }
      }
      return { ok: true, data: {} }
    }

    const makeManager = (overrides: Partial<BotManagerDeps> = {}) => {
      const m = new BotManager({
        userDataPath: tmpDir,
        platform: 'darwin',
        hostName: () => 'Mac',
        settings: () => makeSettings(globalMaxConcurrent),
        projects: () => [{ path: APP, name: 'app', missing: false, lastOpenedAt: 1 }],
        agents: () => [fakeAgent()],
        sessions: bridge,
        remote,
        emit: () => {},
        log: () => {},
        now: () => clock,
        reportDebounceMs: 5,
        ...(initial.startupAutoResumeConcurrency !== undefined
          ? { startupAutoResumeConcurrency: initial.startupAutoResumeConcurrency }
          : {}),
        ...overrides,
      })
      managers.push(m)
      return m
    }

    const createBot = async (
      manager: BotManager,
      name: string,
      handle: string,
      options: { maxConcurrent?: number | null; withRemote?: boolean } = {},
    ) => {
      const bot = await manager.create({
        name,
        handle,
        agentId: 'claude-code',
        grants: [
          { kind: 'project', hostId: null, path: APP, level: 'commands' },
          ...(options.withRemote
            ? [
                {
                  kind: 'project' as const,
                  hostId: 'devbox',
                  path: '/srv/app',
                  level: 'commands' as const,
                },
              ]
            : []),
        ],
        limits: {
          ...DEFAULT_BOT_LIMITS,
          maxConcurrent: options.maxConcurrent ?? null,
        },
      })
      return bot
    }

    const dispatchLocal = async (manager: BotManager, botId: string, title: string) => {
      clock += 1_000
      return manager.dispatch({
        botId,
        targetHostId: null,
        projectPath: APP,
        title,
        prompt: `Do ${title}`,
      })
    }

    const dispatchRemote = async (manager: BotManager, botId: string, title: string) => {
      clock += 1_000
      return manager.dispatch({
        botId,
        targetHostId: 'devbox',
        projectPath: '/srv/app',
        title,
        prompt: `Remote ${title}`,
      })
    }

    const markAllLocalInterrupted = (
      sessionIds: readonly string[],
      extra: {
        waitingBackground?: boolean
        lastTurnEndedAt?: number | null
        omitInterrupted?: boolean
      } = {},
    ) => {
      for (const sessionId of sessionIds) {
        localStates.set(sessionId, {
          status: 'closed',
          permissionCount: 0,
          error: null,
          lastTurnEndedAt: extra.lastTurnEndedAt ?? null,
          workPending: false,
          interrupted: extra.omitInterrupted
            ? null
            : {
                at: clock - 500,
                reason: 'restart',
                ...(extra.waitingBackground ? { waitingBackground: true } : {}),
              },
        })
      }
    }

    const completeLocal = async (manager: BotManager, sessionId: string) => {
      clock += 1_000
      const next: BotWorkSessionState = {
        status: 'ready',
        permissionCount: 0,
        error: null,
        lastTurnEndedAt: clock,
        workPending: false,
        interrupted: null,
      }
      localStates.set(sessionId, next)
      await manager.onLocalSessionUpdate({
        sessionId,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: clock,
        interrupted: null,
      })
    }

    const completeRemote = async (manager: BotManager, sessionId: string) => {
      clock += 1_000
      remoteStates.set(sessionId, {
        status: 'ready',
        permissionCount: 0,
        error: null,
        lastTurnEndedAt: clock,
        workPending: false,
        interrupted: null,
      })
      await manager.onRemoteEvent({
        kind: 'session_update',
        hostId: 'devbox',
        sessionId,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: clock,
        interrupted: null,
      })
    }

    const listAllRequests = async (manager: BotManager, botIds: readonly string[]) => {
      const lists = await Promise.all(botIds.map((id) => manager.workOf(id)))
      return lists.flat()
    }

    const findReq = async (
      manager: BotManager,
      botIds: readonly string[],
      requestId: string,
    ): Promise<BotRequest> => {
      const all = await listAllRequests(manager, botIds)
      const hit = all.find((r) => r.id === requestId)
      if (!hit) throw new Error(`Request ${requestId} not found`)
      return hit
    }

    return {
      bridge,
      localStates,
      remoteStates,
      sentLocal,
      remoteCalls,
      createdWorkSessions,
      makeManager,
      createBot,
      dispatchLocal,
      dispatchRemote,
      markAllLocalInterrupted,
      completeLocal,
      completeRemote,
      listAllRequests,
      findReq,
      advanceClock: (ms: number) => {
        clock += ms
        return clock
      },
      getClock: () => clock,
      setGlobalMaxConcurrent: (limit: number | null) => {
        globalMaxConcurrent = limit
      },
      setRemoteOnline: (value: boolean) => {
        remoteOnline = value
      },
    }
  }

  it('启动时存在 5 个跨 Bot 中断任务，默认仅并发恢复最近活跃的 2 个，其余 3 个有序排队并按序补位至全部完成', async () => {
    expect(DEFAULT_STARTUP_AUTO_RESUME_CONCURRENCY).toBe(2)
    const h = createHarness()
    const first = h.makeManager()
    await first.load()

    const botA = await h.createBot(first, 'Bot A', 'bota')
    const botB = await h.createBot(first, 'Bot B', 'botb')
    const botC = await h.createBot(first, 'Bot C', 'botc')
    const botIds = [botA.id, botB.id, botC.id]

    // 依次创建 5 个本机任务，updatedAt 递增：r5 最新，r1 最早。
    const r1 = await h.dispatchLocal(first, botA.id, 'Job 1')
    const r2 = await h.dispatchLocal(first, botB.id, 'Job 2')
    const r3 = await h.dispatchLocal(first, botC.id, 'Job 3')
    const r4 = await h.dispatchLocal(first, botA.id, 'Job 4')
    const r5 = await h.dispatchLocal(first, botB.id, 'Job 5')
    const allIds = [r1, r2, r3, r4, r5].map((r) => r.sessionId!)
    await first.dispose()

    // 模拟崩溃重启：5 个本机工作会话均处于中断态；给 r3 标记 waitingBackground 验证队列保留后台恢复提示。
    h.advanceClock(5_000)
    h.markAllLocalInterrupted(allIds)
    h.localStates.set(r3.sessionId!, {
      status: 'closed',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      workPending: false,
      interrupted: { at: h.getClock() - 500, reason: 'restart', waitingBackground: true },
    })

    const second = h.makeManager()
    await second.load()

    // 等待启动恢复落地：仅最近活跃的 r5、r4 立即恢复，r3、r2、r1 按倒序排入待恢复队列。
    await vi.waitFor(async () => {
      const all = await h.listAllRequests(second, botIds)
      const running = all.filter((r) => r.status === 'running')
      const queued = all.filter((r) => r.status === 'queued')
      expect(running.map((r) => r.id).sort()).toEqual([r4.id, r5.id].sort())
      expect(queued.map((r) => r.id).sort()).toEqual([r1.id, r2.id, r3.id].sort())
    })

    expect(h.sentLocal.map((s) => s.sessionId)).toEqual([r5.sessionId, r4.sessionId])
    // 排队任务保留 cutAt 且绝不提前递增 interruptions。
    const queuedAfterStart = await Promise.all([
      h.findReq(second, botIds, r3.id),
      h.findReq(second, botIds, r2.id),
      h.findReq(second, botIds, r1.id),
    ])
    for (const q of queuedAfterStart) {
      expect(q.status).toBe('queued')
      expect(q.cutAt).toBeDefined()
      expect(q.interruptions).toBeUndefined()
    }

    // r5 完成 -> 跨 Bot 自动补位拉起排第 1 的 r3（Bot C），且使用后台等待恢复提示。
    await h.completeLocal(second, r5.sessionId!)
    await vi.waitFor(async () => {
      expect((await h.findReq(second, botIds, r3.id)).status).toBe('running')
    })
    expect((await h.findReq(second, botIds, r2.id)).status).toBe('queued')
    expect((await h.findReq(second, botIds, r1.id)).status).toBe('queued')
    const r3Sent = h.sentLocal.find((s) => s.sessionId === r3.sessionId)
    expect(r3Sent?.text).toContain('waiting on background tasks or subagents')

    // r4 完成 -> 自动补位拉起排第 2 的 r2（Bot B）。
    await h.completeLocal(second, r4.sessionId!)
    await vi.waitFor(async () => {
      expect((await h.findReq(second, botIds, r2.id)).status).toBe('running')
    })
    expect((await h.findReq(second, botIds, r1.id)).status).toBe('queued')

    // r3 完成 -> 自动补位拉起最后 1 个 r1（Bot A）。
    await h.completeLocal(second, r3.sessionId!)
    await vi.waitFor(async () => {
      expect((await h.findReq(second, botIds, r1.id)).status).toBe('running')
    })

    // 全部完成，确认未新建任何多余工作会话，且顺序严格为 r5 -> r4 -> r3 -> r2 -> r1。
    await h.completeLocal(second, r2.sessionId!)
    await h.completeLocal(second, r1.sessionId!)
    await vi.waitFor(async () => {
      const all = await h.listAllRequests(second, botIds)
      expect(all.every((r) => r.status === 'delivered')).toBe(true)
    })
    expect(h.sentLocal.map((s) => s.sessionId)).toEqual([
      r5.sessionId,
      r4.sessionId,
      r3.sessionId,
      r2.sessionId,
      r1.sessionId,
    ])
    expect(h.createdWorkSessions).toHaveLength(5)
  })

  it('排队尚未拉起的任务在二次重启时不被误判为二次中断，而已拉起再崩溃的任务正确进入 waiting_user', async () => {
    const h = createHarness({ startupAutoResumeConcurrency: 2 })
    const first = h.makeManager()
    await first.load()
    const botA = await h.createBot(first, 'Bot A', 'bota')
    const botB = await h.createBot(first, 'Bot B', 'botb')
    const botIds = [botA.id, botB.id]

    const r1 = await h.dispatchLocal(first, botA.id, 'Job 1')
    const r2 = await h.dispatchLocal(first, botB.id, 'Job 2')
    const r3 = await h.dispatchLocal(first, botA.id, 'Job 3')
    const r4 = await h.dispatchLocal(first, botB.id, 'Job 4')
    const r5 = await h.dispatchLocal(first, botA.id, 'Job 5')
    const prevTurnEnd = h.getClock() - 10_000
    await first.dispose()

    // 第一次重启：r5、r4 被拉起（interruptions=1），r3、r2、r1 排队未拉起（interruptions=undefined）。
    // 故意让 r3 不带 interrupted 字段、仅凭 lastTurnEndedAt < cutAt 判定中断，验证队列态同样能识别。
    h.advanceClock(5_000)
    h.markAllLocalInterrupted([r1, r2, r4, r5].map((r) => r.sessionId!))
    h.markAllLocalInterrupted([r3.sessionId!], {
      lastTurnEndedAt: prevTurnEnd,
      omitInterrupted: true,
    })

    const second = h.makeManager()
    await second.load()
    await vi.waitFor(async () => {
      expect((await h.findReq(second, botIds, r5.id)).interruptions).toBe(1)
      expect((await h.findReq(second, botIds, r4.id)).interruptions).toBe(1)
      expect((await h.findReq(second, botIds, r3.id)).status).toBe('queued')
      expect((await h.findReq(second, botIds, r2.id)).status).toBe('queued')
      expect((await h.findReq(second, botIds, r1.id)).status).toBe('queued')
    })
    await second.dispose()

    // 第二次崩溃重启：r5、r4 再次中断；r3、r2、r1 仍处于未拉起中断态。
    h.advanceClock(5_000)
    h.markAllLocalInterrupted([r1, r2, r4, r5].map((r) => r.sessionId!))
    h.markAllLocalInterrupted([r3.sessionId!], {
      lastTurnEndedAt: prevTurnEnd,
      omitInterrupted: true,
    })

    const sentBeforeThird = h.sentLocal.length
    const third = h.makeManager()
    await third.load()

    await vi.waitFor(async () => {
      // r5、r4 已拉起过一次再次崩溃 -> 正确进入 waiting_user（二次中断保护）。
      expect((await h.findReq(third, botIds, r5.id)).status).toBe('waiting_user')
      expect((await h.findReq(third, botIds, r5.id)).interruptions).toBe(2)
      expect((await h.findReq(third, botIds, r4.id)).status).toBe('waiting_user')
      expect((await h.findReq(third, botIds, r4.id)).interruptions).toBe(2)
      // r3、r2 之前仅在排队从未拉起 -> 这次正常自动恢复（interruptions=1），绝不误入 waiting_user。
      expect((await h.findReq(third, botIds, r3.id)).status).toBe('running')
      expect((await h.findReq(third, botIds, r3.id)).interruptions).toBe(1)
      expect((await h.findReq(third, botIds, r2.id)).status).toBe('running')
      expect((await h.findReq(third, botIds, r2.id)).interruptions).toBe(1)
      // r1 仍超出配额 -> 继续排队且 interruptions 仍为 undefined。
      expect((await h.findReq(third, botIds, r1.id)).status).toBe('queued')
      expect((await h.findReq(third, botIds, r1.id)).interruptions).toBeUndefined()
    })

    const thirdSent = h.sentLocal.slice(sentBeforeThird).map((s) => s.sessionId)
    expect(thirdSent).toEqual([r3.sessionId, r2.sessionId])

    // r3 完成后，r1 自动补位拉起。
    await h.completeLocal(third, r3.sessionId!)
    await vi.waitFor(async () => {
      expect((await h.findReq(third, botIds, r1.id)).status).toBe('running')
      expect((await h.findReq(third, botIds, r1.id)).interruptions).toBe(1)
    })
  })

  it('排队中的待恢复任务支持手动取消、置顶与优先启动，且取消恢复中任务不会泄露启动槽位', async () => {
    const h = createHarness({ startupAutoResumeConcurrency: 2 })
    const first = h.makeManager()
    await first.load()
    const botA = await h.createBot(first, 'Bot A', 'bota')
    const botB = await h.createBot(first, 'Bot B', 'botb')
    const botIds = [botA.id, botB.id]

    const r1 = await h.dispatchLocal(first, botA.id, 'Job 1')
    const r2 = await h.dispatchLocal(first, botB.id, 'Job 2')
    const r3 = await h.dispatchLocal(first, botA.id, 'Job 3')
    const r4 = await h.dispatchLocal(first, botB.id, 'Job 4')
    const r5 = await h.dispatchLocal(first, botA.id, 'Job 5')
    await first.dispose()

    h.advanceClock(5_000)
    h.markAllLocalInterrupted([r1, r2, r3, r4, r5].map((r) => r.sessionId!))

    const second = h.makeManager()
    await second.load()
    await vi.waitFor(async () => {
      expect((await h.findReq(second, botIds, r5.id)).status).toBe('running')
      expect((await h.findReq(second, botIds, r4.id)).status).toBe('running')
      expect((await h.findReq(second, botIds, r3.id)).status).toBe('queued')
      expect((await h.findReq(second, botIds, r2.id)).status).toBe('queued')
      expect((await h.findReq(second, botIds, r1.id)).status).toBe('queued')
    })

    // 1. 手动取消排队中的 r3 -> 立即变为 cancelled 且不占槽位。
    const cancelledQueued = await second.cancelRequest(r3.id)
    expect(cancelledQueued.status).toBe('cancelled')
    expect(cancelledQueued.cutAt).toBeUndefined()

    // 2. 将排在最后的 r1（Bot A）置顶到 r2（Bot B）之前。
    await second.moveToFront(r1.id)

    // 3. 取消正在恢复中的 r5 -> 必须立即释放启动槽位并跨 Bot 拉起置顶的 r1（跳过已取消的 r3）。
    await second.cancelRequest(r5.id)
    await vi.waitFor(async () => {
      expect((await h.findReq(second, botIds, r1.id)).status).toBe('running')
    })
    expect((await h.findReq(second, botIds, r2.id)).status).toBe('queued')

    // 4. 用户对仍在排队的 r2 显式手动优先启动（retryPending）-> 直接续跑原会话，不重建新会话。
    const sessionsBeforeManual = h.createdWorkSessions.length
    const manualResumed = await second.retryPending(r2.id)
    expect(manualResumed.status).toBe('running')
    expect(manualResumed.sessionId).toBe(r2.sessionId)
    expect(h.createdWorkSessions).toHaveLength(sessionsBeforeManual)
    expect(h.sentLocal.some((s) => s.sessionId === r2.sessionId)).toBe(true)
  })

  it('启动并发上限与单 Bot 并发上限、全局并发上限同时生效（始终取更严者）', async () => {
    // 场景 A：单 Bot 上限（Bot A maxConcurrent=1）比启动上限（2）更严。
    const h = createHarness({ startupAutoResumeConcurrency: 2 })
    const first = h.makeManager()
    await first.load()
    const botA = await h.createBot(first, 'Bot A', 'bota', { maxConcurrent: 4 })
    const botB = await h.createBot(first, 'Bot B', 'botb', { maxConcurrent: null })
    const botIds = [botA.id, botB.id]

    const b1 = await h.dispatchLocal(first, botB.id, 'B1')
    const a2 = await h.dispatchLocal(first, botA.id, 'A2')
    const a1 = await h.dispatchLocal(first, botA.id, 'A1')
    // 重启前收紧 Bot A 并发上限为 1。
    await first.update(botA.id, { limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 1 } })
    await first.dispose()

    h.advanceClock(5_000)
    h.markAllLocalInterrupted([b1, a2, a1].map((r) => r.sessionId!))

    const second = h.makeManager()
    await second.load()
    // 优先级顺序为 a1 > a2 > b1，但 Bot A 上限为 1，因此仅拉起 a1 与 b1，a2 排队等待 Bot A 槽位。
    await vi.waitFor(async () => {
      expect((await h.findReq(second, botIds, a1.id)).status).toBe('running')
      expect((await h.findReq(second, botIds, b1.id)).status).toBe('running')
      expect((await h.findReq(second, botIds, a2.id)).status).toBe('queued')
    })

    // b1 完成释放启动槽位，但 Bot A 仍占满 1/1，a2 必须继续等待。
    await h.completeLocal(second, b1.sessionId!)
    await new Promise((r) => setTimeout(r, 30))
    expect((await h.findReq(second, botIds, a2.id)).status).toBe('queued')

    // a1 完成释放 Bot A 槽位后，a2 立即补位拉起。
    await h.completeLocal(second, a1.sessionId!)
    await vi.waitFor(async () => {
      expect((await h.findReq(second, botIds, a2.id)).status).toBe('running')
    })
    await h.completeLocal(second, a2.sessionId!)

    // 场景 B：全局并发上限（1）比启动上限（3）更严。
    await second.dispose()
    const thirdPrep = h.makeManager({ startupAutoResumeConcurrency: 3 })
    await thirdPrep.load()
    await thirdPrep.update(botA.id, { limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: null } })
    const g1 = await h.dispatchLocal(thirdPrep, botA.id, 'G1')
    const g2 = await h.dispatchLocal(thirdPrep, botB.id, 'G2')
    const g3 = await h.dispatchLocal(thirdPrep, botA.id, 'G3')
    await thirdPrep.dispose()

    h.setGlobalMaxConcurrent(1)
    h.advanceClock(5_000)
    h.markAllLocalInterrupted([g1, g2, g3].map((r) => r.sessionId!))

    const fourth = h.makeManager({ startupAutoResumeConcurrency: 3 })
    await fourth.load()
    await vi.waitFor(async () => {
      expect((await h.findReq(fourth, botIds, g3.id)).status).toBe('running')
      expect((await h.findReq(fourth, botIds, g2.id)).status).toBe('queued')
      expect((await h.findReq(fourth, botIds, g1.id)).status).toBe('queued')
    })

    // g3 完成 -> 跨 Bot 拉起 g2（Bot B）。
    await h.completeLocal(fourth, g3.sessionId!)
    await vi.waitFor(async () => {
      expect((await h.findReq(fourth, botIds, g2.id)).status).toBe('running')
      expect((await h.findReq(fourth, botIds, g1.id)).status).toBe('queued')
    })

    // g2 完成 -> 跨 Bot 拉起 g1（Bot A）。
    await h.completeLocal(fourth, g2.sessionId!)
    await vi.waitFor(async () => {
      expect((await h.findReq(fourth, botIds, g1.id)).status).toBe('running')
    })
  })

  it('仍在远端运行的跨主机任务不消耗本机启动冷拉起配额，但受全局并发上限共同约束', async () => {
    const h = createHarness({ startupAutoResumeConcurrency: 2, globalMaxConcurrent: null })
    const first = h.makeManager()
    await first.load()
    const bot = await h.createBot(first, 'Hybrid Bot', 'hybrid', { withRemote: true })
    const botIds = [bot.id]

    const rem1 = await h.dispatchRemote(first, bot.id, 'Remote 1')
    const rem2 = await h.dispatchRemote(first, bot.id, 'Remote 2')
    const loc1 = await h.dispatchLocal(first, bot.id, 'Local 1')
    const loc2 = await h.dispatchLocal(first, bot.id, 'Local 2')
    const loc3 = await h.dispatchLocal(first, bot.id, 'Local 3')
    await first.dispose()

    // 重启后：2 个远端任务依然在远端继续运行（无需 send_session），3 个本机任务中断。
    h.advanceClock(5_000)
    h.markAllLocalInterrupted([loc1, loc2, loc3].map((r) => r.sessionId!))

    // 子场景 1：全局无限制时，远端仍在运行的 2 个任务不占本机冷拉起配额，本机可立刻恢复 2 个（loc3、loc2），loc1 排队。
    const second = h.makeManager()
    await second.load()
    await vi.waitFor(async () => {
      expect((await h.findReq(second, botIds, rem1.id)).status).toBe('running')
      expect((await h.findReq(second, botIds, rem2.id)).status).toBe('running')
      expect((await h.findReq(second, botIds, loc3.id)).status).toBe('running')
      expect((await h.findReq(second, botIds, loc2.id)).status).toBe('running')
      expect((await h.findReq(second, botIds, loc1.id)).status).toBe('queued')
    })
    // 仍在远端运行的任务没有被重复 send_session。
    expect(h.remoteCalls.filter((c) => c.kind === 'send_session')).toHaveLength(0)

    // 清理并验证子场景 2：全局上限 = 3 时，2 个运行中的远端任务占用 2 个全局槽位，本机仅能先恢复 1 个，远端完成后本机自动补位。
    await h.completeLocal(second, loc3.sessionId!)
    await h.completeLocal(second, loc2.sessionId!)
    await vi.waitFor(async () => {
      expect((await h.findReq(second, botIds, loc1.id)).status).toBe('running')
    })
    await h.completeLocal(second, loc1.sessionId!)

    const locA = await h.dispatchLocal(second, bot.id, 'Local A')
    const locB = await h.dispatchLocal(second, bot.id, 'Local B')
    await second.dispose()

    h.setGlobalMaxConcurrent(3)
    h.advanceClock(5_000)
    h.markAllLocalInterrupted([locA, locB].map((r) => r.sessionId!))

    const third = h.makeManager()
    await third.load()
    await vi.waitFor(async () => {
      expect((await h.findReq(third, botIds, rem1.id)).status).toBe('running')
      expect((await h.findReq(third, botIds, rem2.id)).status).toBe('running')
      expect((await h.findReq(third, botIds, locB.id)).status).toBe('running')
      expect((await h.findReq(third, botIds, locA.id)).status).toBe('queued')
    })

    // rem1 在远端完成后释放全局槽位 -> 排队的本机任务 locA 自动补位拉起。
    await h.completeRemote(third, rem1.sessionId!)
    await vi.waitFor(async () => {
      expect((await h.findReq(third, botIds, locA.id)).status).toBe('running')
    })
  })

  it('远端中断恢复不占用本机冷拉起配额，且恢复发送失败时立即释放启动槽位补位下一个', async () => {
    const h = createHarness({ startupAutoResumeConcurrency: 2, globalMaxConcurrent: null })
    const first = h.makeManager()
    await first.load()
    const botA = await h.createBot(first, 'Bot A', 'bota', { withRemote: true })
    const botB = await h.createBot(first, 'Bot B', 'botb')
    const botIds = [botA.id, botB.id]

    const loc1 = await h.dispatchLocal(first, botB.id, 'Local 1')
    const loc2 = await h.dispatchLocal(first, botA.id, 'Local 2')
    const loc3 = await h.dispatchLocal(first, botB.id, 'Local 3')
    const remCut = await h.dispatchRemote(first, botA.id, 'Remote Cut')
    await first.dispose()

    h.advanceClock(5_000)
    h.markAllLocalInterrupted([loc1, loc2, loc3].map((r) => r.sessionId!))
    // 远端任务同样中断，需要通过 send_session 恢复。
    h.remoteStates.set(remCut.sessionId!, {
      status: 'closed',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      workPending: false,
      interrupted: { at: h.getClock() - 500, reason: 'restart' },
    })

    // 让最新本机任务 loc3 在 sendMessage 时失败，验证槽位不泄露并立刻补位拉起排队的 loc1。
    const origSend = h.bridge.sendMessage
    h.bridge.sendMessage = vi.fn(async (sessionId, content, options) => {
      if (sessionId === loc3.sessionId) {
        throw new Error('local session broken')
      }
      return origSend(sessionId, content, options)
    })

    const second = h.makeManager()
    await second.load()

    await vi.waitFor(async () => {
      // 远端中断任务正常恢复且不占本机配额；loc3 恢复失败后自动释放启动槽位补位拉起 loc1，loc2 与 loc1 占满本机配额 2。
      expect((await h.findReq(second, botIds, remCut.id)).status).toBe('running')
      expect((await h.findReq(second, botIds, loc3.id)).status).toBe('failed')
      expect((await h.findReq(second, botIds, loc2.id)).status).toBe('running')
      expect((await h.findReq(second, botIds, loc1.id)).status).toBe('running')
    })
    expect(
      h.remoteCalls.filter((c) => c.kind === 'send_session' && c.sessionId === remCut.sessionId),
    ).toHaveLength(1)

    // 启动恢复之外的新派发任务不受启动恢复并发上限 2 限制（在无单 Bot/全局限制时可正常并发启动）。
    const fresh1 = await h.dispatchLocal(second, botA.id, 'Fresh 1')
    const fresh2 = await h.dispatchLocal(second, botB.id, 'Fresh 2')
    expect(fresh1.status).toBe('running')
    expect(fresh2.status).toBe('running')
  })
})
