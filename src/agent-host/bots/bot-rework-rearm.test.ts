// 覆盖 Bot 工作会话通过 send_message 显式返工时的重新武装（rearmForRework）、失败回滚、并发防护与 #3681 终态保护。

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, HostEvent } from '@shared/agent-host'
import type { BotDelivery } from '@shared/bot-delivery'
import type { BotRemoteAnswer, BotRequest, BotSessionRef } from '@shared/bots'
import type { HostBridgeTarget } from '@shared/host-dispatch'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { BotDeliveryEntry, BotNoticeEntry, BotReceiptJob, UserContent } from '@shared/thread'
import type { SessionDispatcher } from '../session-dispatcher'
import { SessionTools, type SessionToolsDeps, type ToolSession } from '../session-tools'
import { HostError } from '../errors'
import { BotManager, type BotSessionBridge } from './manager'
import { BotStorage } from './storage'

function makeSettings(): HostSettings {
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

function makeRequest(botId: string, overrides: Partial<BotRequest> = {}): BotRequest {
  return {
    id: 'req-1',
    botId,
    title: 'Fix login redirect',
    prompt: 'Fix login redirect',
    source: { kind: 'main' },
    targetHostId: null,
    targetHostName: 'Studio Mac',
    targetPlatform: 'darwin',
    projectPath: '/tmp/app',
    projectName: 'app',
    agentId: 'claude-code',
    model: null,
    scope: { level: 'commands', web: true },
    worktree: false,
    branch: null,
    sessionId: 'work-1',
    status: 'delivered',
    summary: 'Initial fix done',
    error: null,
    dedupKey: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    startedAt: 1_100,
    endedAt: 2_000,
    archivedAt: null,
    ...overrides,
  }
}

function makeDelivery(overrides: Partial<BotDelivery> = {}): BotDelivery {
  return {
    summary: 'Implemented redirect fix',
    checks: [{ name: 'test', ok: true }],
    checksMs: 120,
    rule: null,
    steps: [],
    base: 'dev',
    added: 4,
    removed: 1,
    files: 1,
    reportedAt: 1_900,
    stoppedAt: 2_000,
    ...overrides,
  }
}

interface Harness {
  manager: BotManager
  botId: string
  mainSessionId: string
  events: HostEvent[]
  receiptJobs: { sessionId: string; botId: string; job: BotReceiptJob }[]
  requestCards: {
    sessionId: string
    draft: Omit<BotNoticeEntry, 'id' | 'after'> | Omit<BotDeliveryEntry, 'id' | 'after'>
  }[]
  deliveredReports: { sessionId: string; text: string }[]
  repliesBySession: Map<string, string>
  remoteRepliesBySession: Map<string, string>
  botRefs: Map<string, BotSessionRef>
  remoteEventsNeededHistory: boolean[]
}

describe('BotManager rearmForRework & send_message rework flow', () => {
  let root: string
  let clock: number
  const managers: BotManager[] = []

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'kettu-bot-rework-rearm-'))
    clock = 1_700_000_000_000
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
    await rm(root, { recursive: true, force: true })
  })

  async function setup(
    options: {
      seedRequests?: (botId: string) => BotRequest[]
      seedRefs?: (botId: string) => [string, BotSessionRef][]
      reportDebounceMs?: number
    } = {},
  ): Promise<Harness> {
    const events: HostEvent[] = []
    const receiptJobs: Harness['receiptJobs'] = []
    const requestCards: Harness['requestCards'] = []
    const deliveredReports: Harness['deliveredReports'] = []
    const repliesBySession = new Map<string, string>()
    const remoteRepliesBySession = new Map<string, string>()
    const botRefs = new Map<string, BotSessionRef>()
    const remoteEventsNeededHistory: boolean[] = []
    const mainSessionId = 'main-1'

    const sessions: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: mainSessionId })),
      createWorkSession: vi.fn(async (params) => {
        const sid = `work-${botRefs.size + 1}`
        botRefs.set(sid, params.bot)
        return { sessionId: sid, branch: null }
      }),
      sendMessage: vi.fn(
        async (sessionId: string, content: UserContent[], opts?: { kettu?: true }) => {
          if (opts?.kettu) {
            const text = content
              .map((part: UserContent) => (part.type === 'text' ? part.text : ''))
              .join('\n')
            deliveredReports.push({ sessionId, text })
          }
        },
      ),
      readLatestReply: vi.fn(
        async (sessionId) => repliesBySession.get(sessionId) ?? 'Updated reply',
      ),
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      stopSession: vi.fn(async () => {}),
      deliverReport: vi.fn(async (sessionId, text) => {
        deliveredReports.push({ sessionId, text })
        return true
      }),
      detachSession: vi.fn(async (sessionId) => {
        botRefs.delete(sessionId)
        return true
      }),
      botRefOf: (sessionId) => botRefs.get(sessionId) ?? null,
      countBotWorkSessions: () => 0,
      isSessionRunning: () => false,
      upsertReceiptJob: (sessionId, botId, job) => {
        receiptJobs.push({ sessionId, botId, job })
      },
      upsertRequestCard: async (sessionId, draft) => {
        requestCards.push({ sessionId, draft })
      },
      addHandoffEntry: () => null,
      updateHandoffEntry: () => {},
    }

    const makeMgr = () => {
      const m = new BotManager({
        userDataPath: root,
        platform: 'darwin',
        hostName: () => 'Studio Mac',
        settings: makeSettings,
        projects: () => [{ path: '/tmp/app', name: 'app', missing: false, lastOpenedAt: clock }],
        agents: () => [fakeAgent()],
        sessions,
        remote: async (call): Promise<BotRemoteAnswer> => {
          if (call.kind === 'read_session_reply') {
            return {
              ok: true,
              data: remoteRepliesBySession.get(call.sessionId) ?? 'Remote rework done',
            }
          }
          return { ok: true, data: null }
        },
        onRemoteEventsNeeded: (needed) => {
          remoteEventsNeededHistory.push(needed)
        },
        emit: (event) => events.push(event),
        log: () => {},
        now: () => clock,
        reportDebounceMs: options.reportDebounceMs ?? 10,
      })
      managers.push(m)
      return m
    }

    const bootstrap = makeMgr()
    const bot = await bootstrap.create({
      name: 'Dev Bot',
      handle: 'dev-bot',
      agentId: 'claude-code',
    })
    await bootstrap.sendMain({ botId: bot.id, text: 'Hello' })
    await bootstrap.dispose()
    managers.pop()

    const storage = new BotStorage(root, () => {})
    if (options.seedRequests) {
      await storage.saveRequests(options.seedRequests(bot.id))
    }
    if (options.seedRefs) {
      for (const [sid, ref] of options.seedRefs(bot.id)) {
        botRefs.set(sid, ref)
      }
    }

    events.length = 0
    receiptJobs.length = 0
    requestCards.length = 0
    deliveredReports.length = 0
    remoteEventsNeededHistory.length = 0

    const manager = makeMgr()
    await manager.load()
    return {
      manager,
      botId: bot.id,
      mainSessionId,
      events,
      receiptJobs,
      requestCards,
      deliveredReports,
      repliesBySession,
      remoteRepliesBySession,
      botRefs,
      remoteEventsNeededHistory,
    }
  }

  function makeSessionTools(params: {
    manager: BotManager
    botId: string
    mainSessionId: string
    localSessions: ToolSession[]
    sendImpl?: SessionToolsDeps['send']
    remoteHost?: HostBridgeTarget
    remoteSendImpl?: SessionDispatcher['sendRemoteFromTool']
    remoteInspectImpl?: SessionDispatcher['inspectRemoteSession']
  }): SessionTools {
    const byId = new Map(params.localSessions.map((s) => [s.id, s]))
    const dispatcher = params.remoteHost
      ? ({
          resolveHost: async (ref: string) =>
            ref === params.remoteHost!.hostId || ref === params.remoteHost!.name
              ? params.remoteHost!
              : null,
          inspectRemoteSession:
            params.remoteInspectImpl ??
            (async (_hostId: string, sessionId: string) => ({
              summary: {
                id: sessionId,
                title: 'Remote work',
                agentId: 'claude-code' as const,
                status: 'ready' as const,
                attention: 'none' as const,
                permissionCount: 0,
                createdAt: 1_000,
                updatedAt: 2_000,
                parentId: null,
                origin: 'bot_work' as const,
                routine: null,
                bot: {
                  botId: params.botId,
                  role: 'work' as const,
                  requestId: 'req-remote',
                  homeHostId: null,
                },
                description: null,
                missing: false,
                projectPath: '/srv/app',
                archivedAt: null,
                worktree: null,
              },
              mode: null,
              choices: { model: null, effort: null },
            })),
          isRemoteStartedBy: () => false,
          sendRemoteFromTool:
            params.remoteSendImpl ?? (async () => ({ delivered: 'sent' as const })),
        } as unknown as SessionDispatcher)
      : undefined

    return new SessionTools({
      info: (id: string) => byId.get(id) ?? null,
      list: () => params.localSessions,
      name: (id: string) => byId.get(id)?.title ?? id,
      send: params.sendImpl ?? (async () => ({ delivered: 'sent' })),
      starterRank: () => null,
      botIdOfSession: (id: string) =>
        id === params.mainSessionId ? params.botId : (byId.get(id)?.botId ?? null),
      rearmBotWork: (targetHostId: string | null, sessionId: string) =>
        params.manager.rearmForRework(targetHostId, sessionId),
      ...(dispatcher ? { dispatcher } : {}),
    } as unknown as SessionToolsDeps)
  }

  function makeLocalSession(
    id: string,
    botId: string,
    overrides: Partial<ToolSession> = {},
  ): ToolSession {
    return {
      id,
      title: `Session ${id}`,
      agentId: 'claude-code',
      status: 'ready',
      updatedAt: 2_000,
      createdAt: 1_000,
      parentId: null,
      startedBy: null,
      archived: false,
      projectPath: '/tmp/app',
      botId,
      origin: 'bot_work',
      ...overrides,
    }
  }

  it('本地 delivered/failed/cancelled 与已归档 bot_work 经 send_message 返工时切回 running 并重新推进至 delivered', async () => {
    const h = await setup({
      seedRequests: (botId) => [
        makeRequest(botId, {
          id: 'req-delivered',
          sessionId: 'work-delivered',
          status: 'delivered',
          worktree: true,
          delivery: makeDelivery({ stoppedAt: 2_000 }),
          endedAt: 2_000,
          updatedAt: 2_000,
        }),
        makeRequest(botId, {
          id: 'req-failed',
          sessionId: 'work-failed',
          status: 'failed',
          error: 'Build failed',
          endedAt: 2_100,
          updatedAt: 2_100,
        }),
        makeRequest(botId, {
          id: 'req-cancelled',
          sessionId: 'work-cancelled',
          status: 'cancelled',
          endedAt: 2_200,
          updatedAt: 2_200,
        }),
        makeRequest(botId, {
          id: 'req-archived',
          sessionId: 'work-archived',
          status: 'delivered',
          endedAt: 2_300,
          archivedAt: 2_400,
          updatedAt: 2_400,
        }),
      ],
      seedRefs: (botId) => [
        ['work-delivered', { botId, role: 'work', requestId: 'req-delivered', homeHostId: null }],
        ['work-failed', { botId, role: 'work', requestId: 'req-failed', homeHostId: null }],
        ['work-cancelled', { botId, role: 'work', requestId: 'req-cancelled', homeHostId: null }],
        ['work-archived', { botId, role: 'work', requestId: 'req-archived', homeHostId: null }],
      ],
    })

    const localSessions: ToolSession[] = [
      makeLocalSession(h.mainSessionId, h.botId, { origin: 'bot_main' }),
      makeLocalSession('work-delivered', h.botId),
      makeLocalSession('work-failed', h.botId),
      makeLocalSession('work-cancelled', h.botId),
      makeLocalSession('work-archived', h.botId, { archived: true }),
    ]

    const statusDuringSend = new Map<string, BotRequest>()
    const tools = makeSessionTools({
      manager: h.manager,
      botId: h.botId,
      mainSessionId: h.mainSessionId,
      localSessions,
      sendImpl: async (sessionId) => {
        const req = (await h.manager.workOf(h.botId)).find((r) => r.sessionId === sessionId)!
        statusDuringSend.set(sessionId, structuredClone(req))
        return { delivered: 'sent' }
      },
    })

    const caller = { sessionId: h.mainSessionId, project: '/tmp/app' }
    const storage = new BotStorage(root, () => {})

    for (const [sessionId, requestId, replyText] of [
      ['work-delivered', 'req-delivered', 'Delivered rework done'],
      ['work-failed', 'req-failed', 'Failed rework fixed'],
      ['work-cancelled', 'req-cancelled', 'Cancelled rework finished'],
      ['work-archived', 'req-archived', 'Archived rework resumed'],
    ] as const) {
      clock += 1_000
      const out = await tools.call(caller, 'send_message', {
        id: sessionId,
        text: `Please rework ${sessionId}`,
      })
      expect(out.isError).toBeUndefined()

      // 发送前即已重新武装为 running，并清空终态/错误/归档/stoppedAt。
      const during = statusDuringSend.get(sessionId)!
      expect(during.status).toBe('running')
      expect(during.endedAt).toBeNull()
      expect(during.error).toBeNull()
      expect(during.archivedAt).toBeNull()
      expect(during.delivery?.stoppedAt).toBeUndefined()

      // 已落盘、已刷新主对话回执卡片并广播 bot.request。
      const persisted = (await storage.loadRequests()).find((r) => r.id === requestId)!
      expect(persisted.status).toBe('running')
      expect(persisted.endedAt).toBeNull()
      expect(persisted.error).toBeNull()
      expect(persisted.archivedAt).toBeNull()
      expect(persisted.delivery?.stoppedAt).toBeUndefined()
      expect(
        h.receiptJobs.some(
          (entry) => entry.job.requestId === requestId && entry.job.status === 'running',
        ),
      ).toBe(true)
      expect(
        h.events.some(
          (ev) =>
            ev.type === 'bot.request' &&
            ev.request.id === requestId &&
            ev.request.status === 'running',
        ),
      ).toBe(true)
      if (requestId === 'req-delivered') {
        expect(
          h.requestCards.some(
            (card) =>
              card.draft.kind === 'bot_delivery' &&
              card.draft.requestId === 'req-delivered' &&
              card.draft.delivery.stoppedAt === undefined,
          ),
        ).toBe(true)
      }

      // 随后被动 session_update(running) -> session_update(ready) 正常推进直至重新 delivered。
      h.repliesBySession.set(sessionId, replyText)
      clock += 500
      await h.manager.onLocalSessionUpdate({
        sessionId,
        status: 'running',
        permissionCount: 0,
      })
      clock += 500
      await h.manager.onLocalSessionUpdate({
        sessionId,
        status: 'ready',
        permissionCount: 0,
      })

      const finished = (await h.manager.workOf(h.botId)).find((r) => r.id === requestId)!
      expect(finished.status).toBe('delivered')
      expect(finished.summary).toBe(replyText)
      expect(finished.endedAt).toBe(clock)
      expect(finished.archivedAt).toBeNull()
    }

    await vi.waitFor(() => {
      expect(h.deliveredReports.length).toBeGreaterThanOrEqual(1)
      const joined = h.deliveredReports.map((r) => r.text).join('\n')
      expect(joined).toContain('Delivered rework done')
      expect(joined).toContain('Archived rework resumed')
    })
  })

  it('跨主机终态与已归档 bot_work 经 send_message 返工时正确重新武装并随远端事件推进，失败时完整回滚', async () => {
    const h = await setup({
      seedRequests: (botId) => [
        makeRequest(botId, {
          id: 'req-remote',
          targetHostId: 'devbox',
          targetHostName: 'DevBox',
          targetPlatform: 'linux',
          projectPath: '/srv/app',
          projectName: 'app',
          sessionId: 'remote-work-1',
          status: 'delivered',
          endedAt: 3_000,
          archivedAt: 3_500,
          updatedAt: 3_500,
          worktree: true,
          delivery: makeDelivery({ stoppedAt: 3_000 }),
        }),
      ],
    })

    const remoteHost: HostBridgeTarget = {
      hostId: 'devbox',
      name: 'DevBox',
      platform: 'linux',
      online: true,
      self: false,
      projects: [{ path: '/srv/app', name: 'app' }],
      agents: [],
      load: { cpuPct: 10, memPct: 20, workingSessions: 0 },
    }
    const localSessions: ToolSession[] = [
      makeLocalSession(h.mainSessionId, h.botId, { origin: 'bot_main' }),
    ]

    let shouldFailRemoteSend = true
    const tools = makeSessionTools({
      manager: h.manager,
      botId: h.botId,
      mainSessionId: h.mainSessionId,
      localSessions,
      remoteHost,
      remoteSendImpl: async () => {
        if (shouldFailRemoteSend) {
          throw new HostError('unavailable', 'DevBox went offline')
        }
        return { delivered: 'sent' }
      },
    })
    const caller = { sessionId: h.mainSessionId, project: '/tmp/app' }
    const storage = new BotStorage(root, () => {})

    // 1. 远端投递失败：完整回滚终态、archivedAt、delivery.stoppedAt、落盘与卡片。
    clock += 1_000
    const failedOut = await tools.call(caller, 'send_message', {
      host: 'devbox',
      id: 'remote-work-1',
      text: 'Retry remote',
    })
    expect(failedOut.isError).toBe(true)

    const afterFail = (await h.manager.workOf(h.botId)).find((r) => r.id === 'req-remote')!
    expect(afterFail.status).toBe('delivered')
    expect(afterFail.endedAt).toBe(3_000)
    expect(afterFail.archivedAt).toBe(3_500)
    expect(afterFail.updatedAt).toBe(3_500)
    expect(afterFail.delivery?.stoppedAt).toBe(3_000)

    const persistedAfterFail = (await storage.loadRequests()).find((r) => r.id === 'req-remote')!
    expect(persistedAfterFail.status).toBe('delivered')
    expect(persistedAfterFail.archivedAt).toBe(3_500)
    expect(persistedAfterFail.delivery?.stoppedAt).toBe(3_000)
    expect(h.receiptJobs.at(-1)?.job.status).toBe('delivered')

    // 2. 远端投递成功：切回 running、恢复远端事件订阅并随 onRemoteEvent 完成新一轮交付。
    shouldFailRemoteSend = false
    clock += 1_000
    const okOut = await tools.call(caller, 'send_message', {
      host: 'devbox',
      id: 'remote-work-1',
      text: 'Rework remote task',
    })
    expect(okOut.isError).toBeUndefined()

    const runningRemote = (await h.manager.workOf(h.botId)).find((r) => r.id === 'req-remote')!
    expect(runningRemote.status).toBe('running')
    expect(runningRemote.endedAt).toBeNull()
    expect(runningRemote.archivedAt).toBeNull()
    expect(runningRemote.delivery?.stoppedAt).toBeUndefined()
    expect(h.remoteEventsNeededHistory.at(-1)).toBe(true)

    h.remoteRepliesBySession.set('remote-work-1', 'Remote rework finished')
    clock += 1_000
    await h.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'devbox',
      sessionId: 'remote-work-1',
      status: 'running',
      permissionCount: 0,
    })
    clock += 1_000
    await h.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'devbox',
      sessionId: 'remote-work-1',
      status: 'ready',
      permissionCount: 0,
    })

    const finishedRemote = (await h.manager.workOf(h.botId)).find((r) => r.id === 'req-remote')!
    expect(finishedRemote.status).toBe('delivered')
    expect(finishedRemote.summary).toBe('Remote rework finished')
    expect(finishedRemote.endedAt).toBe(clock)
    expect(finishedRemote.archivedAt).toBeNull()
  })

  it('本地 send_message 投递失败时完整回滚原终态、归档态、卡片与待汇报队列，且 rollback 严格幂等', async () => {
    const h = await setup({
      seedRequests: (botId) => [
        makeRequest(botId, {
          id: 'req-fail-rb',
          sessionId: 'work-fail-rb',
          status: 'failed',
          error: 'Original error',
          endedAt: 4_000,
          archivedAt: 4_500,
          updatedAt: 4_500,
          worktree: true,
          delivery: makeDelivery({ stoppedAt: 4_000 }),
        }),
      ],
      seedRefs: (botId) => [
        ['work-fail-rb', { botId, role: 'work', requestId: 'req-fail-rb', homeHostId: null }],
      ],
    })

    const localSessions: ToolSession[] = [
      makeLocalSession(h.mainSessionId, h.botId, { origin: 'bot_main' }),
      makeLocalSession('work-fail-rb', h.botId, { archived: true }),
    ]
    const tools = makeSessionTools({
      manager: h.manager,
      botId: h.botId,
      mainSessionId: h.mainSessionId,
      localSessions,
      sendImpl: async () => {
        throw new Error('Session transport broken')
      },
    })

    clock += 1_000
    await expect(
      tools.call({ sessionId: h.mainSessionId, project: '/tmp/app' }, 'send_message', {
        id: 'work-fail-rb',
        text: 'Try again',
      }),
    ).rejects.toThrow('Session transport broken')

    const restored = (await h.manager.workOf(h.botId)).find((r) => r.id === 'req-fail-rb')!
    expect(restored.status).toBe('failed')
    expect(restored.error).toBe('Original error')
    expect(restored.endedAt).toBe(4_000)
    expect(restored.archivedAt).toBe(4_500)
    expect(restored.updatedAt).toBe(4_500)
    expect(restored.delivery?.stoppedAt).toBe(4_000)

    const storage = new BotStorage(root, () => {})
    const persisted = (await storage.loadRequests()).find((r) => r.id === 'req-fail-rb')!
    expect(persisted.status).toBe('failed')
    expect(persisted.archivedAt).toBe(4_500)
    expect(persisted.error).toBe('Original error')
    expect(h.receiptJobs.at(-1)?.job.status).toBe('failed')

    // 验证直接调用 handle.rollback() 的幂等性。
    clock += 1_000
    const handle = await h.manager.rearmForRework(null, 'work-fail-rb')
    expect(handle).not.toBeNull()
    const beforeRollbackEvents = h.events.length
    await handle!.rollback()
    const afterFirstRollbackEvents = h.events.length
    expect(afterFirstRollbackEvents).toBeGreaterThan(beforeRollbackEvents)
    await handle!.rollback()
    expect(h.events.length).toBe(afterFirstRollbackEvents)
  })

  it('刚完成尚在防抖汇报窗口内的任务返工失败回滚后，原有完成报告仍会恢复投递', async () => {
    const h = await setup({
      reportDebounceMs: 60,
      seedRequests: (botId) => [
        makeRequest(botId, {
          id: 'req-debounce',
          sessionId: 'work-debounce',
          status: 'running',
          endedAt: null,
          summary: null,
          updatedAt: 2_000,
        }),
      ],
      seedRefs: (botId) => [
        ['work-debounce', { botId, role: 'work', requestId: 'req-debounce', homeHostId: null }],
      ],
    })

    h.repliesBySession.set('work-debounce', 'Pending report summary')
    clock += 1_000
    await h.manager.onLocalSessionUpdate({
      sessionId: 'work-debounce',
      status: 'ready',
      permissionCount: 0,
    })
    // 防抖窗口尚未触发，此时尚未投递报告。
    expect(h.deliveredReports).toHaveLength(0)

    // 返工 rearm 先移除旧的 pendingReport，随后模拟发送失败立即回滚。
    clock += 10
    const handle = await h.manager.rearmForRework(null, 'work-debounce')
    expect(handle).not.toBeNull()
    await handle!.rollback()

    await vi.waitFor(() => {
      expect(h.deliveredReports).toHaveLength(1)
      expect(h.deliveredReports[0]!.text).toContain('Pending report summary')
    })
  })

  it('rollback 在并发状态已被其他合法路径推进时安全跳过，绝不覆盖新状态', async () => {
    const h = await setup({
      seedRequests: (botId) => [
        makeRequest(botId, {
          id: 'req-race',
          sessionId: 'work-race',
          status: 'delivered',
          endedAt: 5_000,
          updatedAt: 5_000,
        }),
      ],
      seedRefs: (botId) => [
        ['work-race', { botId, role: 'work', requestId: 'req-race', homeHostId: null }],
      ],
    })

    // 场景 A：rearm 后快速完成推进至新一轮 delivered，旧 rollback 不能把新结果覆盖回旧终态。
    clock += 1_000
    const handleA = await h.manager.rearmForRework(null, 'work-race')
    expect(handleA).not.toBeNull()

    h.repliesBySession.set('work-race', 'Fast completion reply')
    clock += 200
    await h.manager.onLocalSessionUpdate({
      sessionId: 'work-race',
      status: 'ready',
      permissionCount: 0,
    })
    const fastDoneAt = clock
    await handleA!.rollback()

    const afterRaceA = (await h.manager.workOf(h.botId)).find((r) => r.id === 'req-race')!
    expect(afterRaceA.status).toBe('delivered')
    expect(afterRaceA.summary).toBe('Fast completion reply')
    expect(afterRaceA.endedAt).toBe(fastDoneAt)

    // 场景 B：rearm 后被用户取消，旧 rollback 不能把 cancelled 覆盖回旧 delivered。
    clock += 1_000
    const handleB = await h.manager.rearmForRework(null, 'work-race')
    expect(handleB).not.toBeNull()
    clock += 100
    await h.manager.cancelRequest('req-race')
    await handleB!.rollback()

    const afterRaceB = (await h.manager.workOf(h.botId)).find((r) => r.id === 'req-race')!
    expect(afterRaceB.status).toBe('cancelled')

    // 场景 C：无推进但中途发生新的归档，旧 rollback 不能覆盖归档时间戳。
    clock += 1_000
    const handleC = await h.manager.rearmForRework(null, 'work-race')
    expect(handleC).not.toBeNull()
    clock += 100
    await h.manager.archiveRequest('req-race')
    const archivedAt = clock
    await handleC!.rollback()

    const afterRaceC = (await h.manager.workOf(h.botId)).find((r) => r.id === 'req-race')!
    expect(afterRaceC.archivedAt).toBe(archivedAt)
  })

  it('严格保留 #3681 被动 session_update 终态与归档保护，且忽略已 detach 或已活跃的任务', async () => {
    const h = await setup({
      seedRequests: (botId) => [
        makeRequest(botId, {
          id: 'req-passive-local',
          sessionId: 'work-passive-local',
          status: 'delivered',
          endedAt: 6_000,
          updatedAt: 6_000,
        }),
        makeRequest(botId, {
          id: 'req-passive-remote',
          targetHostId: 'devbox',
          targetHostName: 'DevBox',
          targetPlatform: 'linux',
          sessionId: 'work-passive-remote',
          status: 'delivered',
          endedAt: 6_100,
          updatedAt: 6_100,
        }),
        makeRequest(botId, {
          id: 'req-running',
          sessionId: 'work-running',
          status: 'running',
          endedAt: null,
          updatedAt: 6_200,
        }),
        makeRequest(botId, {
          id: 'req-detached',
          sessionId: 'work-detached',
          status: 'delivered',
          endedAt: 6_300,
          archivedAt: 6_400,
          updatedAt: 6_400,
        }),
      ],
      seedRefs: (botId) => [
        [
          'work-passive-local',
          { botId, role: 'work', requestId: 'req-passive-local', homeHostId: null },
        ],
        ['work-running', { botId, role: 'work', requestId: 'req-running', homeHostId: null }],
        // work-detached 不在 botRefs 中（模拟 detachSession 后 record.bot 已清空）。
      ],
    })

    // 未显式返工时，本机与远端被动 running 更新均不得复活已完成任务。
    clock += 1_000
    await h.manager.onLocalSessionUpdate({
      sessionId: 'work-passive-local',
      status: 'running',
      permissionCount: 0,
    })
    await h.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'devbox',
      sessionId: 'work-passive-remote',
      status: 'running',
      permissionCount: 0,
    })
    const list = await h.manager.workOf(h.botId)
    expect(list.find((r) => r.id === 'req-passive-local')!.status).toBe('delivered')
    expect(list.find((r) => r.id === 'req-passive-remote')!.status).toBe('delivered')

    // 已处于活跃未归档状态的任务不需要重新武装，返回 null 且不产生多余广播。
    const eventsBefore = h.events.length
    expect(await h.manager.rearmForRework(null, 'work-running')).toBeNull()
    expect(h.events.length).toBe(eventsBefore)

    // 已 detach 转为普通用户会话的历史任务不触发重新武装。
    expect(await h.manager.rearmForRework(null, 'work-detached')).toBeNull()
    expect((await h.manager.workOf(h.botId)).find((r) => r.id === 'req-detached')!.archivedAt).toBe(
      6_400,
    )
  })
})
