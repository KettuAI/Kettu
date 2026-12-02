// Core unit tests for Bots: persistent CRUD, arbitrary MCP Harness selection, 6-step cross-computer
// dispatch pipeline, offline pending queue & online notice, merged reports & unattended limits,
// controlled MCP mandatory confirmation cards, and Layer 3 Bot memory.

import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, HostEvent, Project } from '@shared/agent-host'
import {
  BOT_WORKSPACE_READ_MAX_BYTES,
  type BotHostTarget,
  type BotRemoteAnswer,
  type BotRemoteCall,
} from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { BotHandoffDispatchRef } from '@shared/thread'
import { MemoryService } from '../memory/service'
import { BotManager, type BotSessionBridge } from './manager'
import {
  BotTools,
  CREATE_BOT,
  DELETE_BOT,
  DISPATCH_BOT_SESSION,
  HANDOFF_TO_BOT,
  LIST_BOT_TARGETS,
  LIST_BOTS,
  READ_BOT_WORK,
  REQUEST_BOT_TARGET_ACCESS,
  UPDATE_BOT,
  type BotAnswer,
  type BotAsk,
  type BotTargetAccessAnswer,
  type BotTargetAccessAsk,
} from './tools'

function makeHostSettings(overrides: Partial<HostSettings> = {}): HostSettings {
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
    ...overrides,
  }
}

function fakeAgent(
  id: AgentStatus['id'],
  name: string,
  mcpHttp: boolean | null = true,
): AgentStatus {
  return {
    id,
    name,
    harnessId: id as AgentStatus['harnessId'],
    harnessName: name,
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
    launchCommand: id,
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
      mcpHttp,
      prompt: null,
    },
  }
}

function makeFakeSessionBridge() {
  let seq = 1
  const sent: { sessionId: string; text: string; kettu?: true }[] = []
  const dispatches: Array<{ sessionId: string; requestId: string; status: string }> = []
  const archived: string[] = []
  const deleted: string[] = []
  const dirtyMainSessions: string[] = []
  const notices: Array<{
    sessionId: string
    severity: string
    title: string
    description?: string
    cause?: string
  }> = []
  const refreshReleases: string[] = []
  const detachedBots: string[] = []
  const deletedBots: string[] = []
  const createdMainTitles: Array<{ sessionId: string; title: string }> = []
  const handoffs: Array<{
    sessionId: string
    entryId: string
    status: string
    summary: string | null
    dispatches?: BotHandoffDispatchRef[]
  }> = []
  const workCount = new Map<string, number>()
  const mainSessions = new Map<string, { botId: string; nonEmpty: boolean }>()
  const repliesBySession = new Map<string, string | null>()
  const runningSessions = new Set<string>()
  const inFrontSessions = new Set<string>()
  const markedRead: string[] = []
  const handoffUpdateErrors = new Set<string>()

  const bridge: BotSessionBridge = {
    createMainSession: vi.fn(async ({ bot, title }) => {
      const sessionId = `main-${seq++}`
      mainSessions.set(sessionId, { botId: bot.id, nonEmpty: false })
      createdMainTitles.push({ sessionId, title })
      return { sessionId }
    }),
    createWorkSession: vi.fn(async ({ bot }) => {
      workCount.set(bot.botId, (workCount.get(bot.botId) ?? 0) + 1)
      return { sessionId: `work-${seq++}`, branch: 'feat/demo' }
    }),
    sendMessage: vi.fn(async (sessionId, content, options) => {
      const text = content
        .map((c: { type: string; text?: string }) => (c.type === 'text' ? (c.text ?? '') : ''))
        .join('\n')
      sent.push({ sessionId, text, kettu: options?.kettu })
      const main = mainSessions.get(sessionId)
      if (main) main.nonEmpty = true
    }),
    markBotContextDirty: vi.fn((sessionId) => {
      dirtyMainSessions.push(sessionId)
    }),
    addNotice: vi.fn((sessionId, notice) => {
      notices.push({ sessionId, ...notice })
    }),
    refreshRelease: vi.fn((sessionId) => {
      refreshReleases.push(sessionId)
    }),
    readLatestReply: vi.fn(async (sessionId) =>
      repliesBySession.has(sessionId)
        ? (repliesBySession.get(sessionId) ?? null)
        : `Done reply from ${sessionId}`,
    ),
    archiveSession: vi.fn(async (sessionId) => {
      archived.push(sessionId)
    }),
    deleteSession: vi.fn(async (sessionId) => {
      deleted.push(sessionId)
      mainSessions.delete(sessionId)
    }),
    detachBotSessions: vi.fn(async (botId) => {
      detachedBots.push(botId)
      let mainKept = 0
      for (const [sid, meta] of [...mainSessions.entries()]) {
        if (meta.botId !== botId) continue
        if (meta.nonEmpty) mainKept++
        else deleted.push(sid)
        mainSessions.delete(sid)
      }
      return (workCount.get(botId) ?? 0) + mainKept
    }),
    deleteBotSessions: vi.fn(async (botId) => {
      deletedBots.push(botId)
      const removed: string[] = []
      for (const [sid, meta] of [...mainSessions.entries()]) {
        if (meta.botId === botId) {
          mainSessions.delete(sid)
          deleted.push(sid)
          removed.push(sid)
        }
      }
      return removed
    }),
    countBotWorkSessions: (botId) => workCount.get(botId) ?? 0,
    countBotMainSessions: (botId) =>
      [...mainSessions.values()].filter((m) => m.botId === botId && m.nonEmpty).length,
    isBotMainNonEmpty: (sessionId) => mainSessions.get(sessionId)?.nonEmpty ?? false,
    isSessionRunning: (sessionId) => runningSessions.has(sessionId),
    isSessionInFront: (sessionId) => inFrontSessions.has(sessionId),
    markRead: vi.fn((sessionId) => {
      markedRead.push(sessionId)
    }),
    upsertDispatchEntry: vi.fn((sessionId, entry) => {
      dispatches.push({ sessionId, requestId: entry.requestId, status: entry.status })
    }),
    addHandoffEntry: vi.fn((sessionId) => {
      const entryId = `handoff-${seq++}`
      handoffs.push({ sessionId, entryId, status: 'sent', summary: null })
      return entryId
    }),
    updateHandoffEntry: vi.fn((sessionId, entryId, changes) => {
      if (handoffUpdateErrors.has(sessionId)) {
        throw new Error(`Source session ${sessionId} is gone`)
      }
      const row = handoffs.find((h) => h.sessionId === sessionId && h.entryId === entryId)
      if (row) {
        row.status = changes.status
        row.summary = changes.summary
        if (changes.dispatches !== undefined) {
          row.dispatches = changes.dispatches
        }
      }
    }),
  }
  return {
    bridge,
    sent,
    dispatches,
    archived,
    deleted,
    dirtyMainSessions,
    notices,
    refreshReleases,
    detachedBots,
    deletedBots,
    createdMainTitles,
    handoffs,
    repliesBySession,
    runningSessions,
    inFrontSessions,
    markedRead,
    handoffUpdateErrors,
  }
}

describe('BotManager & BotTools', () => {
  let tmpDir: string
  let events: HostEvent[]
  let remoteTargets: BotHostTarget[]
  let remoteCalls: BotRemoteCall[]
  let manager: BotManager
  let sessions: ReturnType<typeof makeFakeSessionBridge>
  let settings: HostSettings
  let revealed: Array<{ targetPath: string; isDirectory: boolean }>

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-test-'))
    events = []
    remoteCalls = []
    revealed = []
    remoteTargets = [
      {
        hostId: 'host-linux',
        name: 'Linux Build Box',
        platform: 'linux',
        online: false,
        self: false,
        projects: [{ path: '/srv/api', name: 'api' }],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: null,
      },
    ]
    sessions = makeFakeSessionBridge()
    settings = makeHostSettings()
    const projects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ]
    const agents: AgentStatus[] = [
      fakeAgent('claude-code', 'Claude Code', true),
      fakeAgent('codex', 'Codex', true),
      fakeAgent('opencode', 'OpenCode', true),
      fakeAgent('gemini', 'Gemini CLI', false),
    ]
    manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => agents,
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') return { ok: true, data: remoteTargets }
        if (call.kind === 'dispatch_session') {
          const target = remoteTargets.find((t) => t.hostId === call.hostId)
          if (!target?.online) return { ok: false, code: 'offline', message: 'offline' }
          return {
            ok: true,
            data: { sessionId: `remote-sess-${remoteCalls.length}`, branch: 'main' },
          }
        }
        if (call.kind === 'read_session_reply') return { ok: true, data: 'Remote build green' }
        return { ok: true, data: null }
      },
      emit: (event) => events.push(event),
      revealPath: async (targetPath, isDirectory) => {
        revealed.push({ targetPath, isDirectory })
        return true
      },
      log: () => {},
      reportDebounceMs: 10,
    })
    await manager.load()
  })

  afterEach(async () => {
    manager.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('支持自由选择任意启用且支持 MCP 的 Harness，并拒绝重复 handle 与无 MCP 的 Harness', async () => {
    const bot = await manager.create({
      name: '研发管家',
      handle: 'dev',
      agentId: 'opencode',
      description: '跨电脑协调项目',
      roleMarkdown: '# Role\n管项目',
    })
    expect(bot.handle).toBe('dev')
    expect(bot.agentId).toBe('opencode')
    expect(bot.roleMarkdown).toContain('管项目')

    // Reject duplicate handle.
    await expect(
      manager.create({ name: '另一个', handle: 'dev', agentId: 'claude-code' }),
    ).rejects.toThrow(/already exists/i)

    // Reject Harness without HTTP MCP support.
    await expect(
      manager.create({ name: '无 MCP', handle: 'nomcp', agentId: 'gemini' }),
    ).rejects.toThrow(/MCP/i)

    // Custom avatar upload (valid PNG) and read-back.
    const tinyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')
    const updated = await manager.uploadAvatar(bot.id, 'image/png', tinyPng)
    expect(updated.avatar.kind).toBe('image')
    const dataUrl = await manager.readAvatar(bot.id)
    expect(dataUrl?.dataUrl).toMatch(/^data:image\/png;base64,/)
  })

  it('实现 6 步管线：去重、并发排队、离线待办落盘、上线提醒、确认重派与合并回报', async () => {
    const bot = await manager.create({
      name: '管家',
      handle: 'mgr',
      agentId: 'claude-code',
      targetMode: 'all',
      limits: { maxConcurrent: 1, maxDaily: 5, timeLimitMinutes: 30, maxUnattendedRounds: 2 },
    })
    await manager.sendMain({ botId: bot.id, text: '帮我看下两个项目' })
    expect(sessions.bridge.createMainSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceScoped: true,
        title: '帮我看下两个项目',
      }),
    )
    expect(sessions.sent[0]?.text).toBe('帮我看下两个项目')
    expect(sessions.sent[0]?.text).not.toContain('<kettu-bot-context>')
    const preamble = await manager.mainContextPreamble(bot.id)
    expect(preamble).toContain('<kettu-bot-context>')
    expect(preamble).toContain('dedicated scratch workspace')
    expect(preamble).toContain('list_targets')
    expect(preamble).toContain('start_session')
    expect(preamble).toContain('read_bot_work')

    // Updating role instructions marks the existing main session dirty for hidden wire refresh.
    await manager.update(bot.id, { roleMarkdown: 'Focus on P0 bugs first.' })
    expect(sessions.dirtyMainSessions).toContain(sessions.sent[0]?.sessionId)

    // 1. Local dispatch + idempotent dedupKey.
    const r1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '修复登录',
      prompt: 'Fix login bug',
      dedupKey: 'pr-42',
    })
    expect(r1.status).toBe('running')
    const r1Dup = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '修复登录重复',
      prompt: 'Fix login bug again',
      dedupKey: 'pr-42',
    })
    expect(r1Dup.id).toBe(r1.id)

    // 2. Per-Bot concurrency cap (1) queues subsequent work.
    const r2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '补充单测',
      prompt: 'Add unit tests',
    })
    expect(r2.status).toBe('queued')

    // 3. Offline remote host holds work locally as waiting_host.
    const rOffline = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/api',
      title: '跑集成测试',
      prompt: 'Run integration tests',
    })
    expect(rOffline.status).toBe('waiting_host')

    // 4. Remote host reconnect emits bot.hostOnline without blind auto-dispatch.
    remoteTargets[0]!.online = true
    await manager.onRemoteEvent({
      kind: 'host_online',
      hostId: 'host-linux',
      hostName: 'Linux Build Box',
    })
    const onlineEvt = events.find((e) => e.type === 'bot.hostOnline')
    expect(onlineEvt).toMatchObject({
      type: 'bot.hostOnline',
      hostId: 'host-linux',
      pendingCount: 1,
    })

    // 5. waiting_user marks needs_you without waking the main conversation.
    const sentBeforeWait = sessions.sent.length
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    expect((await manager.get(bot.id)).status).toBe('needs_you')
    await new Promise((r) => setTimeout(r, 30))
    expect(sessions.sent.length).toBe(sentBeforeWait)

    // 6. Completing r1 drains queued r2 and coalesces the completion report into main.
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await new Promise((r) => setTimeout(r, 30))
    const work = await manager.workOf(bot.id)
    expect(work.find((w) => w.id === r1.id)?.status).toBe('delivered')
    expect(work.find((w) => w.id === r2.id)?.status).toBe('running')
    expect(sessions.sent.some((s) => s.kettu && s.text.includes('Bot work report'))).toBe(true)

    // 7. After r2 finishes, manually confirming retries rOffline on the remote host.
    await manager.onLocalSessionUpdate({
      sessionId: work.find((w) => w.id === r2.id)!.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    const retried = await manager.retryPending(rOffline.id)
    expect(retried.status).toBe('running')
    expect(retried.sessionId).toMatch(/^remote-sess-/)

    // 8. One-click archive of completed sessions.
    const arch = await manager.archiveDone(bot.id)
    expect(arch.archived).toBe(2)

    // 9. Deleting a Bot defaults to keeping historical work sessions as regular sessions.
    await manager.delete(bot.id, true)
    expect(sessions.detachedBots).toContain(bot.id)
    expect(sessions.deleted).toHaveLength(0)
  })

  it('受控 MCP 工具 create_bot / update_bot / delete_bot 强制弹出确认卡片且单次限提议 1 个', async () => {
    let pendingResolve: ((answer: BotAnswer) => void) | null = null
    const asks: BotAsk[] = []
    const settled: Array<{ entryId: string; kind: string }> = []

    const tools = new BotTools({
      list: () => manager.list(),
      get: (id) => manager.get(id),
      findByHandle: (handle) => {
        const b = manager.findByHandle(handle)
        return b
          ? {
              ...b,
              roleMarkdown: '',
              status: 'idle',
              unread: b.unread === true,
              activeCount: 0,
              needsYouCount: 0,
              pendingHostCount: 0,
              todayCount: 0,
              memoryCount: 0,
              lastActivityAt: null,
            }
          : null
      },
      create: (d) => manager.create(d),
      update: (id, c) => manager.update(id, c),
      delete: (id, keep) => manager.delete(id, keep),
      listTargets: (botId) => manager.listTargets(botId),
      dispatch: (p) => manager.dispatch(p),
      workOf: (id) => manager.workOf(id),
      sendToWorkSession: (id, text) => manager.sendToWorkSession(id, text),
      archiveRequest: (id) => manager.archiveRequest(id),
      handoff: (p) => manager.handoff(p),
      countSessions: (id) => manager.countSessions(id),
      allowAgentHandoff: () => settings.bots?.allowAgentHandoff !== false,
      botIdOfSession: (sid) => manager.botIdOfMainSession(sid),
      sessionAgent: () => 'claude-code',
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      ask: (_sid, ask) => {
        asks.push(ask)
        const entryId = `card-${asks.length}`
        const answer = new Promise<BotAnswer>((resolve) => {
          pendingResolve = resolve
        })
        return { entryId, answer }
      },
      settle: (_sid, entryId, outcome) => settled.push({ entryId, kind: outcome.kind }),
    })

    const caller = { sessionId: 'user-sess-1', project: '/Users/dev/app' }

    // Proposing create_bot shows a confirmation card and rejects concurrent proposals.
    const createPromise = tools.call(caller, CREATE_BOT, {
      name: 'PR 审查官',
      handle: 'reviewer',
      scope: 'read',
    })
    expect(asks).toHaveLength(1)
    expect(asks[0]?.action).toBe('create')

    const secondTry = await tools.call(caller, CREATE_BOT, { name: '第二个', handle: 'second' })
    expect(secondTry.isError).toBe(true)

    pendingResolve!({ decision: 'confirm' })
    const createdRes = await createPromise
    expect(createdRes.isError).toBeUndefined()
    expect(settled.at(-1)?.kind).toBe('done')

    // list_bots returns the newly created Bot.
    const listRes = await tools.call(caller, LIST_BOTS, {})
    expect((listRes.content[0] as { text: string }).text).toContain('@reviewer')

    // Declined update_bot leaves the Bot unchanged.
    const updPromise = tools.call(caller, UPDATE_BOT, { bot: '@reviewer', name: '改名失败' })
    await new Promise((r) => setTimeout(r, 0))
    pendingResolve!({ decision: 'decline' })
    const updRes = await updPromise
    expect((updRes.content[0] as { text: string }).text).toContain('declined')
    expect(manager.findByHandle('reviewer')?.name).toBe('PR 审查官')

    // dispatch_bot_session dispatches when botId is specified explicitly.
    const botId = manager.findByHandle('reviewer')!.id
    const dispRes = await tools.call(caller, DISPATCH_BOT_SESSION, {
      botId,
      projectPath: '/Users/dev/app',
      title: '审查 PR #10',
      prompt: 'Review PR #10',
    })
    expect(dispRes.isError).toBeUndefined()

    // handoff_to_bot honors the allowAgentHandoff setting.
    settings.bots = { maxConcurrent: 6, allowAgentHandoff: false }
    const deniedHandoff = await tools.call(caller, HANDOFF_TO_BOT, {
      bot: 'reviewer',
      text: '帮看下这段 diff',
    })
    expect(deniedHandoff.isError).toBe(true)

    // delete_bot defaults keepSessions=true and removes the Bot upon confirmation.
    const delPromise = tools.call(caller, DELETE_BOT, { bot: 'reviewer' })
    await new Promise((r) => setTimeout(r, 0))
    expect(asks.at(-1)?.action).toBe('delete')
    expect(asks.at(-1)?.bot.keepSessions).toBe(true)
    pendingResolve!({ decision: 'confirm', keepSessions: true })
    const delRes = await delPromise
    expect(delRes.isError).toBeUndefined()
    expect(manager.findByHandle('reviewer')).toBeNull()
  })

  it('支持第 3 层 Bot 记忆读写、索引生成与撤销回滚', async () => {
    const memory = new MemoryService({
      root: path.join(tmpDir, 'memory'),
      log: () => {},
      projects: () => [],
      claudeAgents: () => [],
    })
    await memory.load()
    const scope = { layer: 'bot' as const, botId: 'bot-aabbcc112233' }
    const saved = await memory.save(
      scope,
      null,
      {
        title: '优先跑 Mac Studio',
        description: 'iOS 编译和模拟器任务默认路由到 Mac Studio',
        body: 'Mac Studio 已安装 Xcode 16 与所有模拟器镜像。',
      },
      { agentId: 'claude-code', sessionId: 'main-1' },
    )
    const entries = await memory.list(scope)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.title).toBe('优先跑 Mac Studio')

    const idx = await memory.botIndex(scope.botId)
    expect(idx).toContain('优先跑 Mac Studio')

    // Undo removes the entry cleanly.
    expect(await memory.undo(saved.undo)).toBe('undone')
    expect(await memory.list(scope)).toHaveLength(0)
  })

  it('tracks non-empty main threads across resetMain, delete(keepSessions=true/false), and countSessions (#3116)', async () => {
    const bot = await manager.create({
      name: 'Release Lead',
      handle: 'rel',
      agentId: 'claude-code',
    })

    // Fresh Bot with no main thread or untouched empty main thread counts as 0 sessions.
    expect(manager.countSessions(bot.id)).toBe(0)
    const emptyMainId = await manager.ensureMainSession(bot.id)
    expect(manager.countSessions(bot.id)).toBe(0)

    // Resetting an untouched empty main thread deletes it rather than archiving an empty orphan.
    await manager.resetMain(bot.id)
    expect(sessions.deleted).toContain(emptyMainId)
    expect(sessions.archived).not.toContain(emptyMainId)

    // Sending a message makes main non-empty and derives a concise title from the first line.
    const first = await manager.sendMain({
      botId: bot.id,
      text: 'Prepare release checklist\nInclude changelog verification',
    })
    expect(sessions.createdMainTitles.at(-1)).toEqual({
      sessionId: first.sessionId,
      title: 'Prepare release checklist',
    })
    expect(manager.countSessions(bot.id)).toBe(1)

    // Resetting a non-empty main thread archives it while keeping it counted as a historical session.
    await manager.resetMain(bot.id)
    expect(sessions.archived).toContain(first.sessionId)
    expect(manager.countSessions(bot.id)).toBe(1)

    // Starting a second main thread + dispatching a local work session counts all 3.
    const second = await manager.sendMain({ botId: bot.id, text: 'Audit CI failures' })
    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Check flaky tests',
      prompt: 'Inspect CI logs',
    })
    expect(manager.countSessions(bot.id)).toBe(3)

    // Deleting with keepSessions=true delegates detaching without force-archiving active main first.
    const archivedBeforeDelete = [...sessions.archived]
    await manager.delete(bot.id, true)
    expect(sessions.archived).toEqual(archivedBeforeDelete)
    expect(sessions.archived).not.toContain(second.sessionId)
    expect(sessions.detachedBots).toContain(bot.id)

    // Deleting another Bot with keepSessions=false removes both current and reset-archived main sessions.
    const bot2 = await manager.create({
      name: 'Temp Bot',
      handle: 'temp',
      agentId: 'claude-code',
    })
    const m1 = await manager.sendMain({ botId: bot2.id, text: 'First main turn' })
    await manager.resetMain(bot2.id)
    const m2 = await manager.sendMain({ botId: bot2.id, text: 'Second main turn' })
    await manager.delete(bot2.id, false)
    expect(sessions.deletedBots).toContain(bot2.id)
    expect(sessions.deleted).toContain(m1.sessionId)
    expect(sessions.deleted).toContain(m2.sessionId)
  })

  it('enforces safe targetMode defaults, legacy migration, and strict authorization on dispatch, preamble, external routing, and MCP list_bot_targets', async () => {
    // 1. Default targetMode is 'local'; explicit non-empty targets default to 'selected'.
    const localBot = await manager.create({
      name: 'Local Bot',
      handle: 'localbot',
      agentId: 'claude-code',
    })
    expect(localBot.targetMode).toBe('local')

    const inferredSelected = await manager.create({
      name: 'Selected Bot',
      handle: 'selbot',
      agentId: 'claude-code',
      targets: [{ hostId: 'host-linux', projectPath: '/srv/api', projectName: 'api' }],
    })
    expect(inferredSelected.targetMode).toBe('selected')

    const emptySelected = await manager.create({
      name: 'Empty Selected',
      handle: 'emptysel',
      agentId: 'claude-code',
      targetMode: 'selected',
      targets: [],
    })
    expect(emptySelected.targetMode).toBe('selected')

    // 2. Legacy bot.json migration: missing targetMode with empty targets -> 'local'; non-empty -> 'selected'.
    const legacyEmptyDir = path.join(tmpDir, 'bots', 'bot-legacy0001')
    const legacyListDir = path.join(tmpDir, 'bots', 'bot-legacy0002')
    await mkdir(legacyEmptyDir, { recursive: true })
    await mkdir(legacyListDir, { recursive: true })
    const baseLegacy = {
      description: '',
      avatar: { kind: 'preset', preset: 'architect', palette: 'fox' },
      agentId: 'claude-code',
      model: null,
      effort: null,
      scope: { level: 'edit', web: true },
      limits: { maxConcurrent: 2, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 5 },
      paused: false,
      mainSessionId: null,
      createdAt: 100,
      updatedAt: 100,
    }
    await writeFile(
      path.join(legacyEmptyDir, 'bot.json'),
      JSON.stringify({
        ...baseLegacy,
        id: 'bot-legacy0001',
        name: 'Legacy Empty',
        handle: 'legacyempty',
        targets: [],
      }),
    )
    await writeFile(
      path.join(legacyListDir, 'bot.json'),
      JSON.stringify({
        ...baseLegacy,
        id: 'bot-legacy0002',
        name: 'Legacy List',
        handle: 'legacylist',
        targets: [{ hostId: null, projectPath: '/Users/dev/app', projectName: 'app' }],
      }),
    )

    // Reload a fresh BotManager against the same userDataPath to verify migration.
    remoteTargets = [
      {
        hostId: 'host-linux',
        name: 'Linux Build Box',
        platform: 'linux',
        online: true,
        self: false,
        projects: [
          { path: '/srv/api', name: 'api' },
          { path: '/srv/secret', name: 'secret' },
        ],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: null,
      },
      {
        hostId: 'host-win',
        name: 'Windows GPU Box',
        platform: 'win32',
        online: true,
        self: false,
        projects: [{ path: 'C:\\Work\\Model', name: 'Model' }],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: null,
      },
    ]
    const projects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
      { path: '/Users/dev/other', name: 'other', missing: false, lastOpenedAt: 1000 },
    ]
    const reloaded = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => [
        fakeAgent('claude-code', 'Claude Code', true),
        fakeAgent('codex', 'Codex', true),
      ],
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') return { ok: true, data: remoteTargets }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: `remote-${remoteCalls.length}`, branch: null } }
        }
        return { ok: true, data: null }
      },
      emit: (event) => events.push(event),
      log: () => {},
      reportDebounceMs: 10,
    })
    await reloaded.load()
    try {
      const migratedEmpty = await reloaded.get('bot-legacy0001')
      const migratedList = await reloaded.get('bot-legacy0002')
      expect(migratedEmpty.targetMode).toBe('local')
      expect(migratedList.targetMode).toBe('selected')

      // 3. 'local' mode allows local registered projects (including normalized paths),
      //    rejects remote hosts, and rejects arbitrary unregistered paths.
      const okLocal = await reloaded.dispatch({
        botId: localBot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app/',
        title: 'Local task',
        prompt: 'Inspect app',
      })
      expect(okLocal.projectPath).toBe('/Users/dev/app')
      expect(okLocal.status).toBe('running')

      await expect(
        reloaded.dispatch({
          botId: localBot.id,
          targetHostId: 'host-linux',
          projectPath: '/srv/api',
          title: 'Cross host denied',
          prompt: 'Should fail',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })

      await expect(
        reloaded.dispatch({
          botId: localBot.id,
          targetHostId: null,
          projectPath: '/etc',
          title: 'Arbitrary path denied',
          prompt: 'Should fail',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })

      // 4. 'selected' mode with empty targets fails closed even on local registered projects.
      await expect(
        reloaded.dispatch({
          botId: emptySelected.id,
          targetHostId: null,
          projectPath: '/Users/dev/app',
          title: 'Fail closed',
          prompt: 'Should fail',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })

      // 5. 'selected' mode allows only explicit entries, respects platform path rules (Windows CI vs POSIX CS),
      //    and rejects unauthorized hosts/projects/unregistered paths.
      const winSelected = await reloaded.create({
        name: 'Win Bot',
        handle: 'winbot',
        agentId: 'claude-code',
        targetMode: 'selected',
        targets: [
          { hostId: 'host-win', projectPath: 'C:\\Work\\Model', projectName: 'Model' },
          { hostId: 'host-linux', projectPath: '/srv/api', projectName: 'api' },
        ],
      })
      // Windows path normalization matches slashes and casing.
      const winReq = await reloaded.dispatch({
        botId: winSelected.id,
        targetHostId: 'host-win',
        projectPath: 'c:/work/model/',
        title: 'Win task',
        prompt: 'Train',
      })
      expect(winReq.status).toBe('running')
      expect(winReq.projectPath).toBe('C:\\Work\\Model')

      // POSIX path comparison stays case-sensitive.
      await expect(
        reloaded.dispatch({
          botId: winSelected.id,
          targetHostId: 'host-linux',
          projectPath: '/SRV/API',
          title: 'Case mismatch',
          prompt: 'Should fail',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })

      // Non-allowlisted project on an allowlisted host is rejected.
      await expect(
        reloaded.dispatch({
          botId: winSelected.id,
          targetHostId: 'host-linux',
          projectPath: '/srv/secret',
          title: 'Unauthorized project',
          prompt: 'Should fail',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })

      // 6. 'all' mode allows registered projects across paired computers, still rejects arbitrary paths.
      const allBot = await reloaded.create({
        name: 'All Bot',
        handle: 'allbot',
        agentId: 'claude-code',
        targetMode: 'all',
      })
      const remoteOk = await reloaded.dispatch({
        botId: allBot.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/secret',
        title: 'All mode remote',
        prompt: 'Check secret',
      })
      expect(remoteOk.status).toBe('running')
      await expect(
        reloaded.dispatch({
          botId: allBot.id,
          targetHostId: 'host-linux',
          projectPath: '/var/log',
          title: 'Unregistered remote path',
          prompt: 'Should fail',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })

      // 7. mainContextPreamble only injects authorized targets for that Bot, and sendMain keeps user text clean.
      const sentBefore = sessions.sent.length
      await reloaded.sendMain({ botId: localBot.id, text: 'Hello local bot' })
      expect(sessions.sent[sentBefore]?.text).toBe('Hello local bot')
      const localPreamble = (await reloaded.mainContextPreamble(localBot.id)) ?? ''
      expect(localPreamble).toContain('/Users/dev/app')
      expect(localPreamble).not.toContain('Linux Build Box')
      expect(localPreamble).not.toContain('/srv/api')

      const sentBeforeSel = sessions.sent.length
      await reloaded.sendMain({ botId: migratedList.id, text: 'Hello selected bot' })
      expect(sessions.sent[sentBeforeSel]?.text).toBe('Hello selected bot')
      const selPreamble = (await reloaded.mainContextPreamble(migratedList.id)) ?? ''
      expect(selPreamble).toContain('/Users/dev/app')
      expect(selPreamble).not.toContain('/Users/dev/other')
      expect(selPreamble).not.toContain('Linux Build Box')

      // 8. resolveExternalTarget never scans unauthorized hosts or falls back outside authorized scope.
      const resolveExternal = reloaded as unknown as {
        resolveExternalTarget(
          bot: unknown,
          msg: { scope?: string | null },
        ): Promise<{ targetHostId: string | null; projectPath: string; projectName: string } | null>
      }
      // Local bot asked for scope 'org/api' (only on remote Linux host) must NOT resolve to Linux host.
      const localExt = await resolveExternal.resolveExternalTarget(
        await reloaded.get(localBot.id),
        { scope: 'org/api' },
      )
      expect(localExt?.targetHostId).toBeNull()
      expect(localExt?.projectPath).toBe('/Users/dev/app')

      // Selected bot with empty targets must return null (never fall back to local host project).
      const emptyExt = await resolveExternal.resolveExternalTarget(
        await reloaded.get(emptySelected.id),
        { scope: 'org/app' },
      )
      expect(emptyExt).toBeNull()

      // Selected bot with only '/Users/dev/app' must NOT match '/Users/dev/other' or remote '/srv/api'.
      const selExt = await resolveExternal.resolveExternalTarget(migratedList, {
        scope: 'org/other',
      })
      expect(selExt).toEqual({
        targetHostId: null,
        projectPath: '/Users/dev/app',
        projectName: 'app',
      })

      // 9. Revoking a Bot's target authorization after queueing an offline request blocks retryPending.
      remoteTargets[0]!.online = false
      const offlinePending = await reloaded.dispatch({
        botId: winSelected.id,
        targetHostId: 'host-linux',
        projectPath: '/srv/api',
        title: 'Offline task',
        prompt: 'Wait for host',
      })
      expect(offlinePending.status).toBe('waiting_host')
      // Revoke remote host access by switching the Bot to local mode.
      await reloaded.update(winSelected.id, { targetMode: 'local', targets: [] })
      remoteTargets[0]!.online = true
      await expect(reloaded.retryPending(offlinePending.id)).rejects.toMatchObject({
        code: 'forbidden',
      })

      // 10. MCP list_bot_targets scopes automatically to the calling Bot session and rejects cross-Bot probing.
      const localMainSessionId = (await reloaded.get(localBot.id)).mainSessionId!
      const tools = new BotTools({
        list: () => reloaded.list(),
        get: (id) => reloaded.get(id),
        findByHandle: (handle) => {
          const b = reloaded.findByHandle(handle)
          return b
            ? {
                ...b,
                roleMarkdown: '',
                status: 'idle',
                unread: b.unread === true,
                activeCount: 0,
                needsYouCount: 0,
                pendingHostCount: 0,
                todayCount: 0,
                memoryCount: 0,
                lastActivityAt: null,
              }
            : null
        },
        create: (d) => reloaded.create(d),
        update: (id, c) => reloaded.update(id, c),
        delete: (id, keep) => reloaded.delete(id, keep),
        listTargets: (botId) => reloaded.listTargets(botId),
        dispatch: (p) => reloaded.dispatch(p),
        workOf: (id) => reloaded.workOf(id),
        sendToWorkSession: (id, text) => reloaded.sendToWorkSession(id, text),
        archiveRequest: (id) => reloaded.archiveRequest(id),
        handoff: (p) => reloaded.handoff(p),
        countSessions: (id) => reloaded.countSessions(id),
        allowAgentHandoff: () => true,
        botIdOfSession: (sid) =>
          sid === localMainSessionId || sid === 'work-of-local' ? localBot.id : null,
        sessionAgent: () => 'claude-code',
        agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
        ask: () => null,
        settle: () => {},
      })

      // Bot main session sees only local Home Host.
      const mainList = await tools.call(
        { sessionId: localMainSessionId, project: '/tmp' },
        LIST_BOT_TARGETS,
        {},
      )
      expect(mainList.isError).toBeUndefined()
      const mainTargets = (mainList.structuredContent as { targets: BotHostTarget[] }).targets
      expect(mainTargets).toHaveLength(1)
      expect(mainTargets[0]?.hostId).toBeNull()

      // Bot work session is also automatically scoped to its owning Bot.
      const workList = await tools.call(
        { sessionId: 'work-of-local', project: '/Users/dev/app' },
        LIST_BOT_TARGETS,
        {},
      )
      const workTargets = (workList.structuredContent as { targets: BotHostTarget[] }).targets
      expect(workTargets).toHaveLength(1)
      expect(workTargets[0]?.hostId).toBeNull()

      // Bot session cannot inspect another Bot's targets or dispatch as another Bot.
      const crossInspect = await tools.call(
        { sessionId: localMainSessionId, project: '/tmp' },
        LIST_BOT_TARGETS,
        { botId: allBot.id },
      )
      expect(crossInspect.isError).toBe(true)

      const crossDispatch = await tools.call(
        { sessionId: localMainSessionId, project: '/tmp' },
        DISPATCH_BOT_SESSION,
        {
          botId: allBot.id,
          hostId: 'host-linux',
          projectPath: '/srv/api',
          title: 'Impersonate',
          prompt: 'No',
        },
      )
      expect(crossDispatch.isError).toBe(true)

      // Regular user session can inspect all targets or filter by explicit botId.
      const userAll = await tools.call(
        { sessionId: 'regular-user-sess', project: '/Users/dev/app' },
        LIST_BOT_TARGETS,
        {},
      )
      expect((userAll.structuredContent as { targets: BotHostTarget[] }).targets).toHaveLength(3)

      const userFiltered = await tools.call(
        { sessionId: 'regular-user-sess', project: '/Users/dev/app' },
        LIST_BOT_TARGETS,
        { botId: migratedList.id },
      )
      const filteredTargets = (userFiltered.structuredContent as { targets: BotHostTarget[] })
        .targets
      expect(filteredTargets).toHaveLength(1)
      expect(filteredTargets[0]?.projects.map((p) => p.path)).toEqual(['/Users/dev/app'])
    } finally {
      await reloaded.dispose()
    }
  })

  it('支持 Bot 专属 workspace 的列举、文本/二进制/截断读取、清理、定位及防穿越与防软链接逃逸', async () => {
    const bot = await manager.create({
      name: '文件管家',
      handle: 'filer',
      agentId: 'claude-code',
    })
    const workspaceRoot = path.join(tmpDir, 'bots', bot.id, 'workspace')
    const outsideDir = path.join(tmpDir, 'outside-project')
    await mkdir(path.join(workspaceRoot, 'inbox', 'sub'), { recursive: true })
    await mkdir(outsideDir, { recursive: true })
    await writeFile(path.join(workspaceRoot, 'notes.md'), '# 周报草稿\n\n第一段', 'utf8')
    await writeFile(path.join(workspaceRoot, 'inbox', 'todo.txt'), 'task-1\ntask-2', 'utf8')
    await writeFile(path.join(workspaceRoot, 'inbox', 'sub', 'deep.txt'), '12345', 'utf8')
    await writeFile(path.join(workspaceRoot, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await writeFile(path.join(workspaceRoot, 'nul.dat'), Buffer.from([0x61, 0x00, 0x62]))
    await writeFile(
      path.join(workspaceRoot, 'large.log'),
      'x'.repeat(BOT_WORKSPACE_READ_MAX_BYTES + 256),
      'utf8',
    )
    await writeFile(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8')
    // 构造指向工作域外部文件和外部目录的软链接
    await symlink(path.join(outsideDir, 'secret.txt'), path.join(workspaceRoot, 'escape-file.txt'))
    await symlink(outsideDir, path.join(workspaceRoot, 'escape-dir'))

    // 1. workspaceList：文件夹优先、忽略逃逸软链接、递归总字节数准确
    const rootList = await manager.listWorkspace(bot.id)
    expect(rootList.botId).toBe(bot.id)
    expect(rootList.displayPath).toBe('bots/filer/workspace')
    expect(rootList.currentPath).toBe('')
    expect(rootList.entries.map((e) => `${e.kind}:${e.name}`)).toEqual([
      'folder:inbox',
      'file:large.log',
      'file:notes.md',
      'file:nul.dat',
      'file:photo.png',
    ])
    expect(rootList.entries[0]?.itemCount).toBe(2)
    expect(rootList.entries[0]?.size).toBe(0)
    expect(rootList.totalBytes).toBeGreaterThan(BOT_WORKSPACE_READ_MAX_BYTES)

    // 子目录列出
    const subList = await manager.listWorkspace(bot.id, 'inbox')
    expect(subList.currentPath).toBe('inbox')
    expect(subList.entries.map((e) => `${e.kind}:${e.path}`)).toEqual([
      'folder:inbox/sub',
      'file:inbox/todo.txt',
    ])

    // 2. workspaceRead：普通 UTF-8 文本、超 512KB 截断、二进制后缀、NUL 字节
    const note = await manager.readWorkspaceFile(bot.id, 'notes.md')
    expect(note).toMatchObject({
      path: 'notes.md',
      content: '# 周报草稿\n\n第一段',
      truncated: false,
      binary: false,
    })
    const large = await manager.readWorkspaceFile(bot.id, 'large.log')
    expect(large.truncated).toBe(true)
    expect(large.binary).toBe(false)
    expect(Buffer.byteLength(large.content, 'utf8')).toBe(BOT_WORKSPACE_READ_MAX_BYTES)
    expect(large.size).toBe(BOT_WORKSPACE_READ_MAX_BYTES + 256)

    const png = await manager.readWorkspaceFile(bot.id, 'photo.png')
    expect(png).toMatchObject({ path: 'photo.png', content: '', binary: true, truncated: false })

    const nul = await manager.readWorkspaceFile(bot.id, 'nul.dat')
    expect(nul).toMatchObject({ path: 'nul.dat', content: '', binary: true, truncated: false })

    // 3. 路径穿越与软链接逃逸全部被严密拒绝
    await expect(manager.listWorkspace(bot.id, '..')).rejects.toThrow(/workspace|"\.\."/i)
    await expect(manager.readWorkspaceFile(bot.id, '../bot.json')).rejects.toThrow(
      /workspace|"\.\."/i,
    )
    await expect(manager.readWorkspaceFile(bot.id, '/etc/passwd')).rejects.toThrow(/relative/i)
    await expect(manager.readWorkspaceFile(bot.id, 'escape-file.txt')).rejects.toThrow(/symlink/i)
    await expect(manager.listWorkspace(bot.id, 'escape-dir')).rejects.toThrow(/symlink/i)
    await expect(manager.cleanWorkspace(bot.id, 'escape-dir/secret.txt')).rejects.toThrow(
      /symlink/i,
    )
    expect(await readFile(path.join(outsideDir, 'secret.txt'), 'utf8')).toBe('TOP_SECRET')

    // 4. workspaceReveal：目录与文件分别传参；无回调时安全返回 { ok: false }
    expect(await manager.revealWorkspace(bot.id)).toEqual({ ok: true })
    expect(revealed.at(-1)?.isDirectory).toBe(true)
    expect(await manager.revealWorkspace(bot.id, 'notes.md')).toEqual({ ok: true })
    expect(revealed.at(-1)?.isDirectory).toBe(false)
    expect(revealed.at(-1)?.targetPath).toMatch(/notes\.md$/)

    const headlessManager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'Headless',
      settings: () => settings,
      projects: () => [],
      agents: () => [],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
    })
    expect(await headlessManager.revealWorkspace(bot.id)).toEqual({ ok: false })
    await headlessManager.dispose()

    // 5. workspaceClean：删除单条软链接只删链接本身绝不伤及外部文件；删除单文件与清空根目录保留 workspace/ 本身
    expect(await manager.cleanWorkspace(bot.id, 'escape-dir')).toEqual({ removed: 1 })
    expect(await readFile(path.join(outsideDir, 'secret.txt'), 'utf8')).toBe('TOP_SECRET')

    expect(await manager.cleanWorkspace(bot.id, 'notes.md')).toEqual({ removed: 1 })
    const cleanedAll = await manager.cleanWorkspace(bot.id)
    expect(cleanedAll.removed).toBeGreaterThanOrEqual(4)
    expect((await stat(workspaceRoot)).isDirectory()).toBe(true)
    const afterClean = await manager.listWorkspace(bot.id)
    expect(afterClean.entries).toEqual([])
    expect(afterClean.totalBytes).toBe(0)
  })

  it('signals onRemoteEventsNeeded only while unarchived or active cross-host Bot requests exist', async () => {
    const isolatedDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-remote-flag-'))
    const isolatedSessions = makeFakeSessionBridge()
    const remoteTarget: BotHostTarget = {
      hostId: 'host-remote',
      name: 'Remote Mac',
      platform: 'darwin',
      online: true,
      self: false,
      projects: [{ path: '/remote/repo', name: 'repo' }],
      agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
      load: null,
    }
    const localProjects: Project[] = [
      { path: '/local/repo', name: 'local-repo', missing: false, lastOpenedAt: 1000 },
    ]
    const neededChanges: boolean[] = []
    const localManager = new BotManager({
      userDataPath: isolatedDir,
      platform: 'darwin',
      hostName: () => 'Local Mac',
      settings: () => settings,
      projects: () => localProjects,
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: isolatedSessions.bridge,
      remote: async (call: BotRemoteCall): Promise<BotRemoteAnswer> => {
        if (call.kind === 'list_targets') return { ok: true, data: [remoteTarget] }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: 'remote-sess-1', branch: 'main' } }
        }
        return { ok: true, data: null }
      },
      onRemoteEventsNeeded: (needed) => neededChanges.push(needed),
      emit: () => {},
      log: () => {},
    })
    let reloaded: BotManager | null = null
    try {
      await localManager.load()
      // Idle with no Bots: never wakes main's remote event forwarding.
      expect(neededChanges).toEqual([])

      const bot = await localManager.create({
        name: 'Ops Bot',
        agentId: 'claude-code',
        scope: { level: 'commands', web: true },
        targets: [
          { hostId: null, projectPath: '/local/repo' },
          { hostId: 'host-remote', projectPath: '/remote/repo' },
        ],
      })
      // Local-only work still does not need remote events.
      await localManager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/local/repo',
        title: 'Local task',
        prompt: 'Run local tests',
      })
      expect(neededChanges).toEqual([])

      // Dispatching to a remote host flips needed -> true synchronously before remote completion.
      const remoteReq = await localManager.dispatch({
        botId: bot.id,
        targetHostId: 'host-remote',
        projectPath: '/remote/repo',
        title: 'Remote task',
        prompt: 'Run remote build',
      })
      expect(neededChanges).toEqual([true])

      // Reloading persisted state in a fresh manager immediately reports needed = true.
      await localManager.dispose()
      const reloadedNeeded: boolean[] = []
      reloaded = new BotManager({
        userDataPath: isolatedDir,
        platform: 'darwin',
        hostName: () => 'Local Mac',
        settings: () => settings,
        projects: () => localProjects,
        agents: () => [fakeAgent('claude-code', 'Claude Code')],
        sessions: isolatedSessions.bridge,
        remote: async () => ({ ok: true, data: null }),
        onRemoteEventsNeeded: (needed) => reloadedNeeded.push(needed),
        emit: () => {},
        log: () => {},
      })
      await reloaded.load()
      expect(reloadedNeeded).toEqual([true])

      // Cancelling and archiving the remote request turns remote forwarding back off.
      await reloaded.cancelRequest(remoteReq.id)
      await reloaded.archiveRequest(remoteReq.id)
      expect(reloadedNeeded).toEqual([true, false])
    } finally {
      await localManager.dispose()
      await reloaded?.dispose()
      await rm(isolatedDir, { recursive: true, force: true })
    }
  })

  it('settles direct-reply handoffs on first main turn and cleans up persisted tracking (#3214)', async () => {
    const bot = await manager.create({
      name: 'Direct Bot',
      handle: 'direct',
      agentId: 'claude-code',
    })
    const { botSessionId, entryId } = await manager.handoff({
      botId: bot.id,
      sessionId: 'user-sess-direct',
      text: 'Explain how retry backoff works',
    })
    sessions.repliesBySession.set(botSessionId, 'Exponential backoff starts at 1s and caps at 30s.')
    await manager.onLocalSessionUpdate({
      sessionId: botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    const card = sessions.handoffs.find((h) => h.entryId === entryId)
    expect(card).toMatchObject({
      sessionId: 'user-sess-direct',
      status: 'completed',
      summary: 'Exponential backoff starts at 1s and caps at 30s.',
    })
    expect(card?.dispatches).toBeUndefined()

    const persisted = JSON.parse(
      await readFile(path.join(tmpDir, 'state', 'bots-handoffs.json'), 'utf8'),
    ) as { handoffs: unknown[] }
    expect(persisted.handoffs).toEqual([])
  })

  it('keeps handoff in progress when main dispatches a work session and settles with the final conclusion (#3214)', async () => {
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
    })
    const { botSessionId, entryId } = await manager.handoff({
      botId: bot.id,
      sessionId: 'user-sess-1',
      text: 'Fix flaky auth tests in app',
    })

    // Main turn dispatches a work request and replies with an interim acknowledgment.
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fix flaky auth tests',
      prompt: 'Investigate and fix flaky auth tests',
      source: { kind: 'main', sessionId: botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(botSessionId, 'Dispatched a work session to fix the tests.')
    await manager.onLocalSessionUpdate({
      sessionId: botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    // Handoff must NOT prematurely complete with the "Dispatched..." acknowledgment.
    const midCard = sessions.handoffs.find((h) => h.entryId === entryId)
    expect(midCard?.status).toBe('sent')
    expect(midCard?.summary).toBeNull()
    expect(midCard?.dispatches).toEqual([
      expect.objectContaining({
        requestId: req.id,
        title: 'Fix flaky auth tests',
        status: 'running',
        sessionId: req.sessionId,
      }),
    ])

    // Work session completes and triggers the coalesced main report.
    const sentBeforeReport = sessions.sent.length
    sessions.repliesBySession.set(
      req.sessionId!,
      'Fixed race in token refresh lock; all 42 auth tests now pass.',
    )
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeReport))

    // Main summarizes the real work outcome on its follow-up report turn.
    sessions.repliesBySession.set(
      botSessionId,
      'Final conclusion: removed the token refresh race condition and verified all 42 auth tests pass.',
    )
    await manager.onLocalSessionUpdate({
      sessionId: botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    const finalCard = sessions.handoffs.find((h) => h.entryId === entryId)
    expect(finalCard).toMatchObject({
      sessionId: 'user-sess-1',
      status: 'completed',
      summary:
        'Final conclusion: removed the token refresh race condition and verified all 42 auth tests pass.',
    })
    expect(finalCard?.dispatches?.[0]?.status).toBe('delivered')
  })

  it('waits for all dispatched requests in a multi-dispatch handoff before settling (#3214)', async () => {
    const bot = await manager.create({
      name: 'Release Bot',
      handle: 'relmulti',
      agentId: 'claude-code',
      limits: { maxConcurrent: 3, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 10 },
    })
    const { botSessionId, entryId } = await manager.handoff({
      botId: bot.id,
      sessionId: 'user-sess-multi',
      text: 'Update API and CLI docs',
    })

    const r1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Update API',
      prompt: 'Update API',
      source: { kind: 'main', sessionId: botSessionId, hostId: null },
    })
    const r2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Update CLI docs',
      prompt: 'Update CLI docs',
      source: { kind: 'main', sessionId: botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(botSessionId, 'Dispatched two parallel tasks.')
    await manager.onLocalSessionUpdate({
      sessionId: botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    expect(sessions.handoffs.find((h) => h.entryId === entryId)?.status).toBe('sent')
    expect(sessions.handoffs.find((h) => h.entryId === entryId)?.dispatches).toHaveLength(2)

    // First task finishes and wakes main while second task is still running.
    const sentBeforeR1 = sessions.sent.length
    sessions.repliesBySession.set(r1.sessionId!, 'API endpoints updated.')
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeR1))
    sessions.repliesBySession.set(botSessionId, 'API is done; still waiting on CLI docs.')
    await manager.onLocalSessionUpdate({
      sessionId: botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    // Handoff must stay in progress until r2 also finishes.
    const partialCard = sessions.handoffs.find((h) => h.entryId === entryId)
    expect(partialCard?.status).toBe('sent')
    expect(partialCard?.summary).toBeNull()
    expect(partialCard?.dispatches?.map((d) => d.status)).toEqual(['delivered', 'running'])

    // Second task finishes -> main summarizes both -> handoff completes.
    const sentBeforeR2 = sessions.sent.length
    sessions.repliesBySession.set(r2.sessionId!, 'CLI docs updated.')
    await manager.onLocalSessionUpdate({
      sessionId: r2.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeR2))
    sessions.repliesBySession.set(botSessionId, 'Both API and CLI docs are now updated.')
    await manager.onLocalSessionUpdate({
      sessionId: botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    const doneCard = sessions.handoffs.find((h) => h.entryId === entryId)
    expect(doneCard?.status).toBe('completed')
    expect(doneCard?.summary).toBe('Both API and CLI docs are now updated.')
    expect(doneCard?.dispatches?.map((d) => d.status)).toEqual(['delivered', 'delivered'])
  })

  it('marks handoffs as failed when all dispatched work fails or is cancelled (#3214)', async () => {
    const bot = await manager.create({
      name: 'Fail Bot',
      handle: 'failbot',
      agentId: 'claude-code',
    })

    // Case 1: dispatched work session fails.
    const hFail = await manager.handoff({
      botId: bot.id,
      sessionId: 'user-sess-fail',
      text: 'Run broken migration',
    })
    const reqFail = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Run migration',
      prompt: 'Run migration',
      source: { kind: 'main', sessionId: hFail.botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(hFail.botSessionId, 'Dispatched migration task.')
    await manager.onLocalSessionUpdate({
      sessionId: hFail.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })
    expect(sessions.handoffs.find((h) => h.entryId === hFail.entryId)?.status).toBe('sent')

    const sentBeforeFailReport = sessions.sent.length
    await manager.onLocalSessionUpdate({
      sessionId: reqFail.sessionId!,
      status: 'failed',
      permissionCount: 0,
      error: 'Database migration failed with exit code 1',
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeFailReport))
    sessions.repliesBySession.set(
      hFail.botSessionId,
      'Migration could not complete: Database migration failed with exit code 1.',
    )
    await manager.onLocalSessionUpdate({
      sessionId: hFail.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    const failCard = sessions.handoffs.find((h) => h.entryId === hFail.entryId)
    expect(failCard?.status).toBe('failed')
    expect(failCard?.summary).toContain('Database migration failed with exit code 1')

    // Case 2: dispatched work session is cancelled by user (no main report scheduled).
    const hCancel = await manager.handoff({
      botId: bot.id,
      sessionId: 'user-sess-cancel',
      text: 'Long running refactor',
    })
    const reqCancel = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Refactor core',
      prompt: 'Refactor core',
      source: { kind: 'main', sessionId: hCancel.botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(hCancel.botSessionId, 'Dispatched refactor.')
    await manager.onLocalSessionUpdate({
      sessionId: hCancel.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    await manager.cancelRequest(reqCancel.id)
    const cancelCard = sessions.handoffs.find((h) => h.entryId === hCancel.entryId)
    expect(cancelCard?.status).toBe('failed')
    expect(cancelCard?.summary).toContain('cancelled')
    expect(cancelCard?.dispatches?.[0]?.status).toBe('cancelled')
  })

  it('tracks concurrent handoffs to the same Bot independently without overwriting or cross-leaking (#3214)', async () => {
    const bot = await manager.create({
      name: 'Shared Bot',
      handle: 'shared',
      agentId: 'claude-code',
      limits: { maxConcurrent: 4, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 10 },
    })

    // Case 1: H1 (dispatches R1) and H2 (direct reply) arrive back-to-back while main is busy.
    const h1 = await manager.handoff({
      botId: bot.id,
      sessionId: 'sess-alpha',
      text: 'Deploy staging',
    })
    const h2 = await manager.handoff({
      botId: bot.id,
      sessionId: 'sess-beta',
      text: 'What is our Node version?',
    })

    // Turn 1 handles H1 and dispatches R1.
    const r1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Deploy staging',
      prompt: 'Deploy staging',
      source: { kind: 'main', sessionId: h1.botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(h1.botSessionId, 'Dispatched staging deployment.')
    await manager.onLocalSessionUpdate({
      sessionId: h1.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    expect(sessions.handoffs.find((h) => h.entryId === h1.entryId)?.status).toBe('sent')
    expect(sessions.handoffs.find((h) => h.entryId === h2.entryId)?.status).toBe('sent')

    // Turn 2 handles H2 directly without dispatching.
    sessions.repliesBySession.set(h1.botSessionId, 'We run Node 22.13.')
    await manager.onLocalSessionUpdate({
      sessionId: h1.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    expect(sessions.handoffs.find((h) => h.entryId === h2.entryId)).toMatchObject({
      sessionId: 'sess-beta',
      status: 'completed',
      summary: 'We run Node 22.13.',
    })
    expect(sessions.handoffs.find((h) => h.entryId === h1.entryId)?.status).toBe('sent')

    // Now R1 finishes and settles H1 in sess-alpha.
    const sentBeforeR1Report = sessions.sent.length
    sessions.repliesBySession.set(r1.sessionId!, 'Staging deployed at commit abc1234.')
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeR1Report))
    sessions.repliesBySession.set(h1.botSessionId, 'Staging deployment succeeded (abc1234).')
    await manager.onLocalSessionUpdate({
      sessionId: h1.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    expect(sessions.handoffs.find((h) => h.entryId === h1.entryId)).toMatchObject({
      sessionId: 'sess-alpha',
      status: 'completed',
      summary: 'Staging deployment succeeded (abc1234).',
    })

    // Case 2: two concurrent dispatched handoffs whose work finishes in the same debounce window
    // settle independently from their own work requests without leaking summaries across sessions.
    const batchDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bots-batch-'))
    const batchSessions = makeFakeSessionBridge()
    const batchProjects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ]
    const batchManager = new BotManager({
      userDataPath: batchDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => batchProjects,
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      sessions: batchSessions.bridge,
      emit: () => {},
      log: () => {},
      reportDebounceMs: 120,
    })
    try {
      await batchManager.load()
      const batchBot = await batchManager.create({
        name: 'Batch Bot',
        handle: 'batchbot',
        agentId: 'claude-code',
        limits: { maxConcurrent: 4, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 10 },
      })
      const hA = await batchManager.handoff({
        botId: batchBot.id,
        sessionId: 'sess-concurrent-a',
        text: 'Audit billing',
      })
      const hB = await batchManager.handoff({
        botId: batchBot.id,
        sessionId: 'sess-concurrent-b',
        text: 'Audit search',
      })
      const reqA = await batchManager.dispatch({
        botId: batchBot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Audit billing',
        prompt: 'Audit billing',
        source: { kind: 'main', sessionId: hA.botSessionId, hostId: null },
      })
      batchSessions.repliesBySession.set(hA.botSessionId, 'Dispatched billing audit.')
      await batchManager.onLocalSessionUpdate({
        sessionId: hA.botSessionId,
        status: 'ready',
        permissionCount: 0,
      })

      const reqB = await batchManager.dispatch({
        botId: batchBot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Audit search',
        prompt: 'Audit search',
        source: { kind: 'main', sessionId: hB.botSessionId, hostId: null },
      })
      batchSessions.repliesBySession.set(hB.botSessionId, 'Dispatched search audit.')
      await batchManager.onLocalSessionUpdate({
        sessionId: hB.botSessionId,
        status: 'ready',
        permissionCount: 0,
      })

      const sentBeforeBatchReport = batchSessions.sent.length
      batchSessions.repliesBySession.set(reqA.sessionId!, 'Billing audit clean: zero leaks.')
      batchSessions.repliesBySession.set(reqB.sessionId!, 'Search index rebuilt cleanly.')
      await Promise.all([
        batchManager.onLocalSessionUpdate({
          sessionId: reqA.sessionId!,
          status: 'ready',
          permissionCount: 0,
        }),
        batchManager.onLocalSessionUpdate({
          sessionId: reqB.sessionId!,
          status: 'ready',
          permissionCount: 0,
        }),
      ])
      await vi.waitFor(() =>
        expect(batchSessions.sent.length).toBeGreaterThan(sentBeforeBatchReport),
      )

      expect(batchSessions.handoffs.find((h) => h.entryId === hA.entryId)).toMatchObject({
        sessionId: 'sess-concurrent-a',
        status: 'completed',
        summary: 'Billing audit clean: zero leaks.',
      })
      expect(batchSessions.handoffs.find((h) => h.entryId === hB.entryId)).toMatchObject({
        sessionId: 'sess-concurrent-b',
        status: 'completed',
        summary: 'Search index rebuilt cleanly.',
      })
    } finally {
      await batchManager.dispose()
      await rm(batchDir, { recursive: true, force: true })
    }
  })

  it('handles follow-up dispatch during summary turn and skips busy non-handoff turns (#3214)', async () => {
    const bot = await manager.create({
      name: 'Iterative Bot',
      handle: 'iter',
      agentId: 'claude-code',
    })
    const mainSessionId = await manager.ensureMainSession(bot.id)

    // Main is busy with an unrelated user turn when handoff arrives.
    sessions.runningSessions.add(mainSessionId)
    const { entryId } = await manager.handoff({
      botId: bot.id,
      sessionId: 'sess-busy-main',
      text: 'Fix build and verify',
    })
    sessions.runningSessions.delete(mainSessionId)

    // Unrelated user turn finishes first: must NOT settle the queued handoff.
    sessions.repliesBySession.set(mainSessionId, 'Unrelated chat reply.')
    await manager.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
    })
    expect(sessions.handoffs.find((h) => h.entryId === entryId)?.status).toBe('sent')

    // Now handoff initial turn runs and dispatches r1.
    const r1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fix build',
      prompt: 'Fix build',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    sessions.repliesBySession.set(mainSessionId, 'Dispatched build fix.')
    await manager.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    // r1 completes, wakes main summary turn, and main dispatches a follow-up verification r2.
    const sentBeforeFollowUpReport = sessions.sent.length
    sessions.repliesBySession.set(r1.sessionId!, 'Build fixed.')
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeFollowUpReport))

    const r2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Verify build',
      prompt: 'Run smoke tests',
      source: { kind: 'main', sessionId: mainSessionId, hostId: null },
    })
    sessions.repliesBySession.set(mainSessionId, 'Dispatched follow-up verification.')
    await manager.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
    })
    expect(sessions.handoffs.find((h) => h.entryId === entryId)?.status).toBe('sent')
    expect(sessions.handoffs.find((h) => h.entryId === entryId)?.dispatches).toHaveLength(2)

    // r2 completes -> main gives final summary -> handoff settles.
    const sentBeforeFinalReport = sessions.sent.length
    sessions.repliesBySession.set(r2.sessionId!, 'Smoke tests passed.')
    await manager.onLocalSessionUpdate({
      sessionId: r2.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeFinalReport))
    sessions.repliesBySession.set(mainSessionId, 'Build fixed and smoke tests passed.')
    await manager.onLocalSessionUpdate({
      sessionId: mainSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    expect(sessions.handoffs.find((h) => h.entryId === entryId)).toMatchObject({
      status: 'completed',
      summary: 'Build fixed and smoke tests passed.',
    })
  })

  it('recovers persisted handoffs across host restart and tolerates deleted source sessions (#3214)', async () => {
    const bot = await manager.create({
      name: 'Persistent Bot',
      handle: 'persist',
      agentId: 'claude-code',
      limits: { maxConcurrent: 4, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 10 },
    })

    // H1 stays active across restart (work session finishes after restart).
    const h1 = await manager.handoff({
      botId: bot.id,
      sessionId: 'sess-restart-live',
      text: 'Run nightly benchmark',
    })
    const r1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Run benchmark',
      prompt: 'Run benchmark',
      source: { kind: 'main', sessionId: h1.botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(h1.botSessionId, 'Dispatched benchmark.')
    await manager.onLocalSessionUpdate({
      sessionId: h1.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    // H2 points to a source session whose update throws (simulating a deleted source session).
    const h2 = await manager.handoff({
      botId: bot.id,
      sessionId: 'sess-deleted',
      text: 'Inspect logs',
    })
    const r2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Inspect logs',
      prompt: 'Inspect logs',
      source: { kind: 'main', sessionId: h2.botSessionId, hostId: null },
    })
    sessions.repliesBySession.set(h2.botSessionId, 'Dispatched log inspection.')
    await manager.onLocalSessionUpdate({
      sessionId: h2.botSessionId,
      status: 'ready',
      permissionCount: 0,
    })

    // Simulate host restart before r1 or r2 finishes.
    await manager.dispose()
    sessions.handoffUpdateErrors.add('sess-deleted')

    const projects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ]
    const agents: AgentStatus[] = [fakeAgent('claude-code', 'Claude Code', true)]
    const restarted = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => agents,
      sessions: sessions.bridge,
      emit: (event) => events.push(event),
      log: () => {},
      reportDebounceMs: 10,
    })
    try {
      await restarted.load()

      // H2 finishes first: source session error is swallowed cleanly and does not block H1.
      const sentBeforeH2Report = sessions.sent.length
      sessions.repliesBySession.set(r2.sessionId!, 'No critical errors in logs.')
      await restarted.onLocalSessionUpdate({
        sessionId: r2.sessionId!,
        status: 'ready',
        permissionCount: 0,
      })
      await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeH2Report))
      sessions.repliesBySession.set(h2.botSessionId, 'Log inspection found no issues.')
      await restarted.onLocalSessionUpdate({
        sessionId: h2.botSessionId,
        status: 'ready',
        permissionCount: 0,
      })

      // H1 finishes after restart -> main summarizes -> source session card updates cleanly.
      const sentBeforeH1Report = sessions.sent.length
      sessions.repliesBySession.set(r1.sessionId!, 'Throughput improved by 18%.')
      await restarted.onLocalSessionUpdate({
        sessionId: r1.sessionId!,
        status: 'ready',
        permissionCount: 0,
      })
      await vi.waitFor(() => expect(sessions.sent.length).toBeGreaterThan(sentBeforeH1Report))
      sessions.repliesBySession.set(h1.botSessionId, 'Benchmark finished: +18% throughput.')
      await restarted.onLocalSessionUpdate({
        sessionId: h1.botSessionId,
        status: 'ready',
        permissionCount: 0,
      })

      expect(sessions.handoffs.find((h) => h.entryId === h1.entryId)).toMatchObject({
        sessionId: 'sess-restart-live',
        status: 'completed',
        summary: 'Benchmark finished: +18% throughput.',
      })

      // Also verify restart recovery when a work request already reached terminal state before restart
      // (e.g. crash occurred during the debounce window before main summary ran).
      const h3 = await restarted.handoff({
        botId: bot.id,
        sessionId: 'sess-restart-terminal',
        text: 'Generate changelog',
      })
      const r3 = await restarted.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Generate changelog',
        prompt: 'Generate changelog',
        source: { kind: 'main', sessionId: h3.botSessionId, hostId: null },
      })
      sessions.repliesBySession.set(h3.botSessionId, 'Dispatched changelog generation.')
      await restarted.onLocalSessionUpdate({
        sessionId: h3.botSessionId,
        status: 'ready',
        permissionCount: 0,
      })
      sessions.repliesBySession.set(r3.sessionId!, 'Changelog generated for v0.2.0.')
      await restarted.onLocalSessionUpdate({
        sessionId: r3.sessionId!,
        status: 'ready',
        permissionCount: 0,
      })
      // Dispose immediately before the debounce timer fires to simulate a mid-report restart.
      await restarted.dispose()

      const restartedAgain = new BotManager({
        userDataPath: tmpDir,
        platform: 'darwin',
        hostName: () => 'MacBook Pro',
        settings: () => settings,
        projects: () => projects,
        agents: () => agents,
        sessions: sessions.bridge,
        emit: (event) => events.push(event),
        log: () => {},
        reportDebounceMs: 10,
      })
      try {
        await restartedAgain.load()
        expect(sessions.handoffs.find((h) => h.entryId === h3.entryId)).toMatchObject({
          sessionId: 'sess-restart-terminal',
          status: 'completed',
          summary: 'Changelog generated for v0.2.0.',
        })
      } finally {
        await restartedAgain.dispose()
      }
    } finally {
      await restarted.dispose()
    }
  })

  it('migrates legacy targetMode=local/selected/all once without auto-authorizing newly paired future hosts', async () => {
    const legacyLocalDir = path.join(tmpDir, 'bots', 'bot-migloc001')
    const legacySelDir = path.join(tmpDir, 'bots', 'bot-migsel001')
    const legacyAllDir = path.join(tmpDir, 'bots', 'bot-migall001')
    await Promise.all([
      mkdir(legacyLocalDir, { recursive: true }),
      mkdir(legacySelDir, { recursive: true }),
      mkdir(legacyAllDir, { recursive: true }),
    ])
    const base = {
      description: '',
      avatar: { kind: 'preset', preset: 'architect', palette: 'fox' },
      agentId: 'claude-code',
      model: null,
      effort: null,
      scope: { level: 'edit', web: true },
      limits: { maxConcurrent: 2, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 5 },
      paused: false,
      mainSessionId: null,
      createdAt: 100,
      updatedAt: 100,
    }
    await writeFile(
      path.join(legacyLocalDir, 'bot.json'),
      JSON.stringify({
        ...base,
        id: 'bot-migloc001',
        name: 'Legacy Local',
        handle: 'migloc',
        targetMode: 'local',
        targets: [],
      }),
    )
    await writeFile(
      path.join(legacySelDir, 'bot.json'),
      JSON.stringify({
        ...base,
        id: 'bot-migsel001',
        name: 'Legacy Selected',
        handle: 'migsel',
        targetMode: 'selected',
        targets: [
          { hostId: null, projectPath: '/Users/dev/app', projectName: 'app' },
          { hostId: 'host-linux', projectPath: '/srv/api', projectName: 'api' },
        ],
      }),
    )
    await writeFile(
      path.join(legacyAllDir, 'bot.json'),
      JSON.stringify({
        ...base,
        id: 'bot-migall001',
        name: 'Legacy All',
        handle: 'migall',
        targetMode: 'all',
        targets: [],
      }),
    )

    let remoteOnline = false
    const pairedRemotes: BotHostTarget[] = [
      {
        hostId: 'host-linux',
        name: 'Linux Build Box',
        platform: 'linux',
        online: true,
        self: false,
        projects: [{ path: '/srv/api', name: 'api' }],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: null,
      },
    ]

    const projects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ]
    const migratedMgr = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => [
        fakeAgent('claude-code', 'Claude Code', true),
        fakeAgent('codex', 'Codex', true),
      ],
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        if (call.kind === 'list_targets') {
          if (!remoteOnline) return { ok: false, code: 'offline', message: 'Bridge not ready' }
          return { ok: true, data: pairedRemotes }
        }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: 'remote-mig-1', branch: null } }
        }
        return { ok: true, data: null }
      },
      emit: (event) => events.push(event),
      log: () => {},
      reportDebounceMs: 10,
    })

    try {
      await migratedMgr.load()

      // 1. Legacy 'local' -> explicit local all_projects.
      const loc = await migratedMgr.get('bot-migloc001')
      expect(loc.authorizedHosts).toEqual([
        { hostId: null, projectMode: 'all_projects', projects: [] },
      ])
      expect(loc.unassignedTargetPolicy).toBe('ask')

      // 2. Legacy 'selected' -> grouped per hostId as selected_projects.
      const sel = await migratedMgr.get('bot-migsel001')
      expect(sel.authorizedHosts).toEqual([
        {
          hostId: null,
          projectMode: 'selected_projects',
          projects: [{ path: '/Users/dev/app', name: 'app' }],
        },
        {
          hostId: 'host-linux',
          projectMode: 'selected_projects',
          projects: [{ path: '/srv/api', name: 'api' }],
        },
      ])

      // 3. Legacy 'all' while remote bridge is offline preserves local host and keeps pending flag.
      const allOffline = await migratedMgr.get('bot-migall001')
      expect(allOffline.authorizedHosts).toEqual([
        { hostId: null, projectMode: 'all_projects', projects: [] },
      ])
      expect(allOffline.legacyExpandAllPending).toBe(true)
      const localTargetsBeforeDiscovery = await migratedMgr.listTargets('bot-migall001')
      expect(localTargetsBeforeDiscovery.map((h) => h.hostId)).toEqual([null])

      // 4. First successful remote discovery expands legacy 'all' once to currently known paired hosts.
      remoteOnline = true
      const expandedTargets = await migratedMgr.listTargets('bot-migall001')
      expect(expandedTargets.map((h) => h.hostId)).toEqual([null, 'host-linux'])
      const allAfterExpand = await migratedMgr.get('bot-migall001')
      expect(allAfterExpand.legacyExpandAllPending).toBeUndefined()
      expect(allAfterExpand.authorizedHosts.map((h) => h.hostId)).toEqual([null, 'host-linux'])

      // Verify persisted bot.json no longer carries legacyExpandAllPending.
      const persistedAll = JSON.parse(
        await readFile(path.join(legacyAllDir, 'bot.json'), 'utf8'),
      ) as Record<string, unknown>
      expect(persistedAll.legacyExpandAllPending).toBeUndefined()
      expect(Array.isArray(persistedAll.authorizedHosts)).toBe(true)

      // 5. A newly paired future computer MUST NOT be auto-authorized for the migrated Bot!
      pairedRemotes.push({
        hostId: 'host-future',
        name: 'Future Mac Studio',
        platform: 'darwin',
        online: true,
        self: false,
        projects: [{ path: '/Users/studio/secret-repo', name: 'secret-repo' }],
        agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
        load: { cpuPct: 12, memPct: 40, workingSessions: 0 },
      })
      const afterFuture = await migratedMgr.listTargets('bot-migall001')
      expect(afterFuture.map((h) => h.hostId)).toEqual([null, 'host-linux'])
      await expect(
        migratedMgr.dispatch({
          botId: 'bot-migall001',
          targetHostId: 'host-future',
          projectPath: '/Users/studio/secret-repo',
          title: 'Should block future host',
          prompt: 'Try accessing newly paired host',
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })
    } finally {
      await migratedMgr.dispose()
    }
  })

  it('enforces zero-leakage unassigned hosts in list_bot_targets, request_bot_target_access (permanent/once/decline/deny), and dispatch_bot_session auto-interception', async () => {
    const remotes: BotHostTarget[] = [
      {
        hostId: 'host-linux',
        name: 'Linux Build Box',
        platform: 'linux',
        online: true,
        self: false,
        projects: [
          { path: '/srv/api', name: 'api' },
          { path: '/srv/billing', name: 'billing' },
        ],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: { cpuPct: 55, memPct: 68, workingSessions: 2 },
      },
      {
        hostId: 'host-gpu',
        name: 'GPU Workstation',
        platform: 'linux',
        online: true,
        self: false,
        projects: [{ path: '/srv/models', name: 'models' }],
        agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
        load: { cpuPct: 90, memPct: 80, workingSessions: 3 },
      },
    ]
    const projects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
      { path: '/Users/dev/private', name: 'private', missing: false, lastOpenedAt: 1000 },
    ]
    const isolatedMgr = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => projects,
      agents: () => [
        fakeAgent('claude-code', 'Claude Code', true),
        fakeAgent('codex', 'Codex', true),
      ],
      sessions: sessions.bridge,
      remote: async (call): Promise<BotRemoteAnswer> => {
        remoteCalls.push(call)
        if (call.kind === 'list_targets') return { ok: true, data: remotes }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: `remote-jit-${remoteCalls.length}`, branch: null } }
        }
        return { ok: true, data: null }
      },
      emit: (event) => events.push(event),
      log: () => {},
      reportDebounceMs: 10,
    })

    try {
      await isolatedMgr.load()
      // Create a Bot authorized only for local '/Users/dev/app' (selected_projects), ask policy.
      const bot = await isolatedMgr.create({
        name: 'JIT Bot',
        handle: 'jitbot',
        agentId: 'claude-code',
        authorizedHosts: [
          {
            hostId: null,
            projectMode: 'selected_projects',
            projects: [{ path: '/Users/dev/app', name: 'app' }],
          },
        ],
        unassignedTargetPolicy: 'ask',
      })
      const mainSessionId = await isolatedMgr.ensureMainSession(bot.id)

      const askedTargetCards: BotTargetAccessAsk[] = []
      let nextTargetAnswer: BotTargetAccessAnswer = { decision: 'decline' }
      const tools = new BotTools({
        list: () => isolatedMgr.list(),
        get: (id) => isolatedMgr.get(id),
        findByHandle: (h) => {
          const found = isolatedMgr.findByHandle(h)
          return found
            ? {
                ...found,
                roleMarkdown: '',
                status: 'idle',
                unread: found.unread === true,
                activeCount: 0,
                needsYouCount: 0,
                pendingHostCount: 0,
                todayCount: 0,
                memoryCount: 0,
                lastActivityAt: null,
              }
            : null
        },
        create: (d) => isolatedMgr.create(d),
        update: (id, c) => isolatedMgr.update(id, c),
        delete: (id, keep) => isolatedMgr.delete(id, keep),
        listTargets: (botId, sessionId) => isolatedMgr.listTargets(botId, sessionId),
        listTargetsForBot: (botId, sessionId) => isolatedMgr.listTargetsForBot(botId, sessionId),
        inspectTargetAccess: (p) => isolatedMgr.inspectTargetAccess(p),
        checkDispatchTarget: (p) => isolatedMgr.checkDispatchTarget(p),
        applyTargetAccessGrant: (p) => isolatedMgr.applyTargetAccessGrant(p),
        dispatch: (p) => isolatedMgr.dispatch(p),
        workOf: (id) => isolatedMgr.workOf(id),
        sendToWorkSession: (id, text) => isolatedMgr.sendToWorkSession(id, text),
        archiveRequest: (id) => isolatedMgr.archiveRequest(id),
        handoff: (p) => isolatedMgr.handoff(p),
        countSessions: (id) => isolatedMgr.countSessions(id),
        allowAgentHandoff: () => true,
        botIdOfSession: (sid) =>
          sid === mainSessionId || sid === 'other-bot-sess' ? bot.id : null,
        sessionAgent: () => 'claude-code',
        agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
        ask: () => null,
        settle: () => {},
        askTargetAccess: (_sessionId, ask) => {
          askedTargetCards.push(ask)
          return {
            entryId: `card-${askedTargetCards.length}`,
            answer: Promise.resolve(nextTargetAnswer),
          }
        },
      })

      // 1. list_bot_targets exposes ONLY authorized project on MacBook Pro and name-only unassignedHosts.
      const listed = await tools.call(
        { sessionId: mainSessionId, project: '/tmp' },
        LIST_BOT_TARGETS,
        {},
      )
      expect(listed.isError).toBeUndefined()
      const listedData = listed.structuredContent as {
        targets: BotHostTarget[]
        unassignedHosts: Array<Record<string, unknown>>
      }
      expect(listedData.targets).toHaveLength(1)
      expect(listedData.targets[0]?.projects.map((p) => p.path)).toEqual(['/Users/dev/app'])
      expect(listedData.unassignedHosts).toEqual([
        {
          hostId: 'host-linux',
          name: 'Linux Build Box',
          platform: 'linux',
          online: true,
          authorized: false,
        },
        {
          hostId: 'host-gpu',
          name: 'GPU Workstation',
          platform: 'linux',
          online: true,
          authorized: false,
        },
      ])
      // Verify zero leakage of projects, agents, or load for unassigned hosts or hidden local projects.
      const serialized = JSON.stringify(listed)
      expect(serialized).not.toContain('/srv/api')
      expect(serialized).not.toContain('/srv/billing')
      expect(serialized).not.toContain('/srv/models')
      expect(serialized).not.toContain('/Users/dev/private')
      expect(listedData.unassignedHosts[0]).not.toHaveProperty('projects')
      expect(listedData.unassignedHosts[0]).not.toHaveProperty('agents')
      expect(listedData.unassignedHosts[0]).not.toHaveProperty('load')

      // 2. request_bot_target_access with allow_once grants ephemeral access without modifying bot.json.
      nextTargetAnswer = {
        decision: 'allow_once',
        projectMode: 'selected_projects',
        projectPaths: ['/srv/api'],
      }
      const onceRes = await tools.call(
        { sessionId: mainSessionId, project: '/tmp' },
        REQUEST_BOT_TARGET_ACCESS,
        {
          hostId: 'host-linux',
          reason: 'Inspect Linux API build failure',
        },
      )
      expect(onceRes.isError).toBeUndefined()
      expect(askedTargetCards).toHaveLength(1)
      expect(askedTargetCards[0]?.availableProjects.map((p) => p.path)).toEqual([
        '/srv/api',
        '/srv/billing',
      ])
      expect(onceRes.structuredContent).toMatchObject({
        outcome: 'allow_once',
        hostId: 'host-linux',
        projectMode: 'selected_projects',
        unlockedProjects: [{ path: '/srv/api', name: 'api' }],
      })
      // Confirm bot.json was NOT modified by allow_once.
      const diskAfterOnce = JSON.parse(
        await readFile(path.join(tmpDir, 'bots', bot.id, 'bot.json'), 'utf8'),
      ) as { authorizedHosts: Array<{ hostId: string | null }> }
      expect(diskAfterOnce.authorizedHosts.map((h) => h.hostId)).toEqual([null])

      // Same session can now dispatch to '/srv/api' without another card.
      const onceDispatch = await tools.call(
        { sessionId: mainSessionId, project: '/tmp' },
        DISPATCH_BOT_SESSION,
        {
          hostId: 'host-linux',
          projectPath: '/srv/api',
          title: 'Run tests',
          prompt: 'Run API tests',
        },
      )
      expect(onceDispatch.isError).toBeUndefined()
      expect(askedTargetCards).toHaveLength(1)

      // Different session does NOT inherit the ephemeral allow_once grant.
      nextTargetAnswer = { decision: 'decline' }
      const otherSessionDispatch = await tools.call(
        { sessionId: 'other-bot-sess', project: '/tmp' },
        DISPATCH_BOT_SESSION,
        {
          hostId: 'host-linux',
          projectPath: '/srv/api',
          title: 'Other session denied',
          prompt: 'Should ask and be declined',
        },
      )
      expect(otherSessionDispatch.isError).toBe(true)
      expect(askedTargetCards).toHaveLength(2)

      // 3. dispatch_bot_session auto-intercepts an unauthorized project and seamlessly completes on allow_permanent.
      nextTargetAnswer = {
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: ['/srv/models'],
      }
      const interceptedDispatch = await tools.call(
        { sessionId: mainSessionId, project: '/tmp' },
        DISPATCH_BOT_SESSION,
        {
          hostId: 'host-gpu',
          projectPath: '/srv/models',
          title: 'Train checkpoint',
          prompt: 'Verify GPU model checkpoint',
        },
      )
      expect(interceptedDispatch.isError).toBeUndefined()
      expect(askedTargetCards).toHaveLength(3)
      expect(askedTargetCards[2]?.requestedProjectPath).toBe('/srv/models')
      expect(
        (interceptedDispatch.structuredContent as { request: { status: string } }).request.status,
      ).toBe('running')
      // Verify allow_permanent persisted to bot.json.
      const diskAfterPerm = JSON.parse(
        await readFile(path.join(tmpDir, 'bots', bot.id, 'bot.json'), 'utf8'),
      ) as { authorizedHosts: Array<{ hostId: string | null; projects: Array<{ path: string }> }> }
      expect(diskAfterPerm.authorizedHosts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            hostId: 'host-gpu',
            projects: [{ path: '/srv/models', name: 'models' }],
          }),
        ]),
      )

      // 4. Unregistered arbitrary directory path on an authorized host MUST be refused without popping a card.
      const cardsBeforeUnreg = askedTargetCards.length
      const unregDispatch = await tools.call(
        { sessionId: mainSessionId, project: '/tmp' },
        DISPATCH_BOT_SESSION,
        {
          hostId: null,
          projectPath: '/etc',
          title: 'Arbitrary path',
          prompt: 'Try /etc',
        },
      )
      expect(unregDispatch.isError).toBe(true)
      expect(askedTargetCards.length).toBe(cardsBeforeUnreg)

      // 5. unassignedTargetPolicy === 'deny' refuses request_bot_target_access and dispatch without popping a card.
      await isolatedMgr.update(bot.id, { unassignedTargetPolicy: 'deny' })
      const cardsBeforeDeny = askedTargetCards.length
      const deniedReq = await tools.call(
        { sessionId: mainSessionId, project: '/tmp' },
        REQUEST_BOT_TARGET_ACCESS,
        {
          hostId: 'host-linux',
          projectPath: '/srv/billing',
          reason: 'Check billing service',
        },
      )
      expect(deniedReq.isError).toBe(true)
      expect(askedTargetCards.length).toBe(cardsBeforeDeny)

      const deniedDispatch = await tools.call(
        { sessionId: mainSessionId, project: '/tmp' },
        DISPATCH_BOT_SESSION,
        {
          hostId: 'host-linux',
          projectPath: '/srv/billing',
          title: 'Billing check',
          prompt: 'Inspect billing',
        },
      )
      expect(deniedDispatch.isError).toBe(true)
      expect(askedTargetCards.length).toBe(cardsBeforeDeny)
    } finally {
      await isolatedMgr.dispose()
    }
  })

  it('resets unattendedRounds on real user main messages, posts one pause notice at limit, and resumes reports', async () => {
    const bot = await manager.create({
      name: 'Coord Bot',
      handle: 'coord',
      agentId: 'claude-code',
      targetMode: 'local',
      limits: { maxConcurrent: 4, maxDaily: 50, timeLimitMinutes: 30, maxUnattendedRounds: 2 },
    })
    const { sessionId: mainSessionId } = await manager.sendMain({
      botId: bot.id,
      text: 'Kick off coordination',
    })

    const finishOne = async (n: number) => {
      const req = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: `Task ${n}`,
        prompt: `Run task ${n}`,
      })
      await manager.onLocalSessionUpdate({
        sessionId: req.sessionId!,
        status: 'ready',
        permissionCount: 0,
      })
      await new Promise((r) => setTimeout(r, 30))
    }

    const reportCount = () =>
      sessions.sent.filter((s) => s.sessionId === mainSessionId && s.kettu).length

    // Rounds 1 and 2 deliver automatic reports normally.
    await finishOne(1)
    expect(reportCount()).toBe(1)
    await finishOne(2)
    expect(reportCount()).toBe(2)
    expect(sessions.notices).toHaveLength(0)

    // Round 3 hits maxUnattendedRounds: report is held and a single visible notice is posted.
    await finishOne(3)
    expect(reportCount()).toBe(2)
    expect(sessions.notices).toHaveLength(1)
    expect(sessions.notices[0]).toMatchObject({
      sessionId: mainSessionId,
      severity: 'info',
      cause: 'reports_paused',
    })

    // Round 4 does not spam duplicate pause notices while still waiting for user input.
    await finishOne(4)
    expect(reportCount()).toBe(2)
    expect(sessions.notices).toHaveLength(1)

    // A real user follow-up via normal session input resets unattendedRounds and the pause flag.
    manager.onMainUserMessage(mainSessionId)

    // Subsequent completion resumes automatic reports cleanly.
    await finishOne(5)
    expect(reportCount()).toBe(3)
  })

  it('supports read_bot_work by requestId with get_session-aligned pagination and strict bot isolation', async () => {
    const botA = await manager.create({
      name: 'Bot Alpha',
      handle: 'alpha',
      agentId: 'claude-code',
      targetMode: 'local',
    })
    const botB = await manager.create({
      name: 'Bot Beta',
      handle: 'beta',
      agentId: 'claude-code',
      targetMode: 'local',
    })
    const { sessionId: mainA } = await manager.sendMain({ botId: botA.id, text: 'Start A' })
    await manager.sendMain({ botId: botB.id, text: 'Start B' })

    const longReply = `${'Line of detailed analysis with emoji 🚀 and 中文.\n'.repeat(280)}FINAL_MARKER`
    const reqA = await manager.dispatch({
      botId: botA.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Deep audit',
      prompt: 'Audit everything',
    })
    sessions.repliesBySession.set(reqA.sessionId!, longReply)
    await manager.onLocalSessionUpdate({
      sessionId: reqA.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })

    const reqB = await manager.dispatch({
      botId: botB.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Private task',
      prompt: 'Secret',
    })
    sessions.repliesBySession.set(reqB.sessionId!, 'Top secret beta reply')
    await manager.onLocalSessionUpdate({
      sessionId: reqB.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })

    const tools = new BotTools({
      list: () => manager.list(),
      get: (id) => manager.get(id),
      findByHandle: () => null,
      create: (d) => manager.create(d),
      update: (id, c) => manager.update(id, c),
      delete: (id, keep) => manager.delete(id, keep),
      listTargets: (botId) => manager.listTargets(botId),
      dispatch: (p) => manager.dispatch(p),
      workOf: (id) => manager.workOf(id),
      readWorkReply: (botId, requestId) => manager.readRequestReply(botId, requestId),
      sendToWorkSession: (id, text) => manager.sendToWorkSession(id, text),
      archiveRequest: (id) => manager.archiveRequest(id),
      handoff: (p) => manager.handoff(p),
      countSessions: (id) => manager.countSessions(id),
      allowAgentHandoff: () => true,
      botIdOfSession: (sid) => manager.botIdOfMainSession(sid),
      sessionAgent: () => 'claude-code',
      agents: () => [fakeAgent('claude-code', 'Claude Code', true)],
      ask: () => null,
      settle: () => {},
    })

    const callerA = { sessionId: mainA, project: '/tmp' }

    // Default ledger mode remains concise (140-char preview).
    const listRes = await tools.call(callerA, READ_BOT_WORK, {})
    expect(listRes.isError).toBeUndefined()
    const listText = (listRes.content[0] as { text: string }).text
    expect(listText).toContain(reqA.id)
    expect(listText).not.toContain('FINAL_MARKER')

    // Paging with requestId and default 8 KB UTF-8 page size reassembles the full reply losslessly.
    let offset = 0
    let assembled = ''
    let pages = 0
    while (true) {
      const page = await tools.call(
        callerA,
        READ_BOT_WORK,
        offset === 0 ? { requestId: reqA.id } : { requestId: reqA.id, reply_offset: offset },
      )
      expect(page.isError).toBeUndefined()
      const data = page.structuredContent as {
        reply: string | null
        reply_offset: number
        next_reply_offset: number | null
        reply_length: number
        reply_cut?: boolean
      }
      expect(data.reply_offset).toBe(offset)
      expect(data.reply_length).toBe(longReply.length)
      assembled += data.reply ?? ''
      pages++
      if (data.next_reply_offset === null) {
        expect(data.reply_cut).toBeUndefined()
        break
      }
      expect(data.reply_cut).toBe(true)
      expect((page.content[0] as { text: string }).text).toContain(
        `reply_offset ${data.next_reply_offset}`,
      )
      offset = data.next_reply_offset
      expect(pages).toBeLessThan(10)
    }
    expect(pages).toBeGreaterThan(1)
    expect(assembled).toBe(longReply)

    // Custom reply_limit and past-end reply_offset match get_session semantics.
    const custom = await tools.call(callerA, READ_BOT_WORK, {
      requestId: reqA.id,
      reply_offset: 0,
      reply_limit: 500,
    })
    expect(custom.isError).toBeUndefined()
    const customData = custom.structuredContent as {
      reply: string
      next_reply_offset: number | null
    }
    expect(customData.reply.length).toBeLessThanOrEqual(500)
    expect(customData.next_reply_offset).toBe(customData.reply.length)

    const pastEnd = await tools.call(callerA, READ_BOT_WORK, {
      requestId: reqA.id,
      reply_offset: longReply.length,
    })
    expect(pastEnd.isError).toBeUndefined()
    expect((pastEnd.structuredContent as { reply: string | null }).reply).toBeNull()
    expect(
      (pastEnd.structuredContent as { next_reply_offset: number | null }).next_reply_offset,
    ).toBeNull()

    // Invalid bounds and paging without requestId are rejected.
    for (const bad of [
      { reply_offset: 0 },
      { reply_limit: 100 },
      { requestId: reqA.id, reply_offset: -1 },
      { requestId: reqA.id, reply_offset: 1.5 },
      { requestId: reqA.id, reply_limit: 0 },
      { requestId: reqA.id, reply_limit: 40_000 },
      { requestId: '' },
    ]) {
      const res = await tools.call(callerA, READ_BOT_WORK, bad)
      expect(res.isError).toBe(true)
    }

    // Strict isolation: Bot A cannot read Bot B's work request by requestId.
    const crossBot = await tools.call(callerA, READ_BOT_WORK, { requestId: reqB.id })
    expect(crossBot.isError).toBe(true)
    expect((crossBot.content[0] as { text: string }).text).not.toContain('Top secret beta reply')
  })

  it('tracks active dispatched work for Bot main session hold and refreshes release on state changes', async () => {
    const bot = await manager.create({
      name: 'Hold Bot',
      handle: 'holdbot',
      agentId: 'claude-code',
      targetMode: 'all',
      limits: { maxConcurrent: 1, maxDaily: 20, timeLimitMinutes: 30, maxUnattendedRounds: 10 },
    })
    const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Start work' })

    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(false)

    // Offline waiting_host does not hold the main session indefinitely.
    await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/api',
      title: 'Offline task',
      prompt: 'Wait for linux host',
    })
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(false)

    // Local running + queued dispatches keep the main session held.
    const r1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Running task',
      prompt: 'Do work 1',
    })
    const r2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Queued task',
      prompt: 'Do work 2',
    })
    expect(r1.status).toBe('running')
    expect(r2.status).toBe('queued')
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(true)

    // waiting_user also keeps the main session held.
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(true)

    // Cancel r2 and complete r1: held while coalesced report timer is pending, then released.
    await manager.cancelRequest(r2.id)
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(true)

    sessions.refreshReleases.length = 0
    await manager.onLocalSessionUpdate({
      sessionId: r1.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(true)

    await new Promise((r) => setTimeout(r, 30))
    expect(manager.hasActiveWorkForMainSession(mainId)).toBe(false)
    expect(sessions.refreshReleases).toContain(mainId)
  })

  it('refreshes bot.memoryCount and emits bot.changed when Bot-scoped memory changes or is undone (#3306)', async () => {
    const memory = new MemoryService({
      root: path.join(tmpDir, 'bot-memory-sync'),
      log: () => {},
      projects: () => [],
      claudeAgents: () => [],
    })
    await memory.load()

    const localEvents: HostEvent[] = []
    const localSessions = makeFakeSessionBridge()
    const localManager = new BotManager({
      userDataPath: path.join(tmpDir, 'bot-memory-sync-data'),
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [],
      sessions: localSessions.bridge,
      memoryCount: async (botId) => (await memory.list({ layer: 'bot', botId })).length,
      memoryIndex: (botId) => memory.botIndex(botId),
      emit: (event) => localEvents.push(event),
      log: () => {},
    })
    memory.onChange((scope) => {
      if (scope?.layer === 'bot') {
        void localManager.onBotMemoryChanged(scope.botId)
      }
    })

    const bot = await localManager.create({
      name: 'Memory Bot',
      handle: 'membot',
      agentId: 'claude-code',
    })
    const { sessionId: mainId } = await localManager.sendMain({ botId: bot.id, text: 'Hello' })
    expect(bot.memoryCount).toBe(0)

    const waitForBotEventCount = async (minCount: number) => {
      for (let i = 0; i < 40; i++) {
        const count = localEvents.filter(
          (e) => e.type === 'bot.changed' && e.bot.id === bot.id,
        ).length
        if (count >= minCount) return
        await new Promise((r) => setTimeout(r, 5))
      }
    }

    localEvents.length = 0
    localSessions.dirtyMainSessions.length = 0

    // Adding a Bot-scoped memory updates bot.memoryCount and emits bot.changed immediately.
    const saved = await memory.save(
      { layer: 'bot', botId: bot.id },
      null,
      { title: 'Build host', description: 'Prefer Linux box', body: 'Use Linux Build Box for CI.' },
      { agentId: 'claude-code', sessionId: mainId },
    )
    await waitForBotEventCount(1)
    const afterSave = localEvents
      .filter((e): e is Extract<HostEvent, { type: 'bot.changed' }> => e.type === 'bot.changed')
      .at(-1)
    expect(afterSave?.bot.memoryCount).toBe(1)
    expect(localSessions.dirtyMainSessions).toContain(mainId)

    // Undoing outside a turn end also recomputes bot.memoryCount back to 0 and emits bot.changed.
    localEvents.length = 0
    expect(await memory.undo(saved.undo)).toBe('undone')
    await waitForBotEventCount(1)
    const afterUndo = localEvents
      .filter((e): e is Extract<HostEvent, { type: 'bot.changed' }> => e.type === 'bot.changed')
      .at(-1)
    expect(afterUndo?.bot.memoryCount).toBe(0)

    // Removing a Bot memory directly also decrements bot.memoryCount.
    const saved2 = await memory.save(
      { layer: 'bot', botId: bot.id },
      null,
      { title: 'Release note style', description: 'Keep concise', body: 'Two sentences max.' },
      { agentId: null, sessionId: null },
    )
    await waitForBotEventCount(2)
    localEvents.length = 0
    await memory.remove({ layer: 'bot', botId: bot.id }, saved2.entry.id, {
      agentId: null,
      sessionId: null,
    })
    await waitForBotEventCount(1)
    const afterRemove = localEvents
      .filter((e): e is Extract<HostEvent, { type: 'bot.changed' }> => e.type === 'bot.changed')
      .at(-1)
    expect(afterRemove?.bot.memoryCount).toBe(0)

    // Non-Bot memory changes must not trigger bot.changed for this Bot.
    localEvents.length = 0
    await memory.save(
      { layer: 'global' },
      null,
      { title: 'Global note', description: 'User preference', body: 'Short answers.' },
      { agentId: null, sessionId: null },
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(localEvents.filter((e) => e.type === 'bot.changed')).toHaveLength(0)
  })

  it('computes local BotHostTarget.load.workingSessions from host-wide active sessions (#3272)', async () => {
    let hostWorkingCount = 0
    const localSessions = makeFakeSessionBridge()
    localSessions.bridge.countWorkingSessions = () => hostWorkingCount

    const localManager = new BotManager({
      userDataPath: path.join(tmpDir, 'bot-working-count-data'),
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [],
      sessions: localSessions.bridge,
      emit: () => {},
      log: () => {},
    })

    // With no dispatched Bot requests, an active Bot main thread or regular session still reports workingSessions.
    hostWorkingCount = 2
    const targetsRunning = await localManager.listTargets()
    const selfRunning = targetsRunning.find((t) => t.self)
    expect(selfRunning?.load?.workingSessions).toBe(2)

    hostWorkingCount = 0
    const targetsIdle = await localManager.listTargets()
    const selfIdle = targetsIdle.find((t) => t.self)
    expect(selfIdle?.load?.workingSessions).toBe(0)
  })

  it('forwards structured image and file attachments on the initial sendMain turn and rejects empty prompts (#3221)', async () => {
    const bot = await manager.create({
      name: 'Triage Bot',
      handle: 'triage',
      agentId: 'claude-code',
    })

    // Empty text with no content must fail before creating a main session.
    await expect(manager.sendMain({ botId: bot.id, text: '   ' })).rejects.toThrow()
    expect(sessions.createdMainTitles).toHaveLength(0)

    const imageAttachment = {
      id: 'att-img-1',
      type: 'image' as const,
      name: 'Image 1',
      uri: null,
      mimeType: 'image/png',
      size: 2048,
      sent: null,
      thumb: 'data:image/png;base64,AAAA',
      blob: null,
    }
    const fileAttachment = {
      id: 'att-file-1',
      type: 'file' as const,
      name: 'crash.log',
      uri: 'file:///tmp/crash.log',
      mimeType: 'text/plain',
      size: 512,
      sent: null,
      thumb: null,
      blob: null,
    }

    // Attachment-only first message creates the main session using the first attachment's name and forwards the attachment ref.
    const first = await manager.sendMain({
      botId: bot.id,
      text: '',
      content: [{ type: 'ref', ref: { kind: 'attachment', attachment: imageAttachment } }],
    })
    expect(first.bot.mainSessionId).toBe(first.sessionId)
    expect(sessions.createdMainTitles.at(-1)).toEqual({
      sessionId: first.sessionId,
      title: 'Image 1',
    })
    expect(sessions.bridge.sendMessage).toHaveBeenLastCalledWith(first.sessionId, [
      { type: 'ref', ref: { kind: 'attachment', attachment: imageAttachment } },
    ])

    // Text + multiple attachments on a fresh main thread preserves the full UserContent block array.
    await manager.resetMain(bot.id)
    const second = await manager.sendMain({
      botId: bot.id,
      text: 'Analyze this screenshot and log',
      content: [
        { type: 'text', text: 'Analyze this screenshot and log' },
        { type: 'ref', ref: { kind: 'attachment', attachment: imageAttachment } },
        { type: 'ref', ref: { kind: 'attachment', attachment: fileAttachment } },
      ],
    })
    expect(sessions.createdMainTitles.at(-1)).toEqual({
      sessionId: second.sessionId,
      title: 'Analyze this screenshot and log',
    })
    expect(sessions.bridge.sendMessage).toHaveBeenLastCalledWith(second.sessionId, [
      { type: 'text', text: 'Analyze this screenshot and log' },
      { type: 'ref', ref: { kind: 'attachment', attachment: imageAttachment } },
      { type: 'ref', ref: { kind: 'attachment', attachment: fileAttachment } },
    ])
  })

  it('marks a Bot unread when its main conversation finishes in background, clears on open, and persists across reload (#3473)', async () => {
    const bot = await manager.create({
      name: 'Release Bot',
      handle: 'release',
      agentId: 'claude-code',
    })
    expect(bot.unread).toBe(false)

    // User triggers a main turn and is NOT viewing the Bot (e.g. switched to another session).
    const { sessionId } = await manager.sendMain({ botId: bot.id, text: 'Draft release notes' })
    sessions.runningSessions.add(sessionId)
    await manager.onLocalSessionUpdate({
      sessionId,
      status: 'running',
      permissionCount: 0,
    })
    expect((await manager.get(bot.id)).unread).toBe(false)

    // Main turn finishes while the user is elsewhere -> Bot becomes unread and persists to disk.
    sessions.runningSessions.delete(sessionId)
    await manager.onLocalSessionUpdate({
      sessionId,
      status: 'ready',
      permissionCount: 0,
    })
    const unreadView = await manager.get(bot.id)
    expect(unreadView.unread).toBe(true)
    const botEvents = events.filter(
      (e): e is Extract<HostEvent, { type: 'bot.changed' }> =>
        e.type === 'bot.changed' && e.bot.id === bot.id,
    )
    expect(botEvents.at(-1)?.bot.unread).toBe(true)

    // Persists across a fresh BotManager reload.
    const reloadedUnread = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
    })
    expect((await reloadedUnread.get(bot.id)).unread).toBe(true)
    await reloadedUnread.dispose()

    // User opens the Bot -> unread clears, main session is marked read, and cleared state persists.
    await manager.show(bot.id, 'port-1')
    expect((await manager.get(bot.id)).unread).toBe(false)
    expect(sessions.markedRead).toContain(sessionId)

    const reloadedCleared = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => settings,
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      sessions: sessions.bridge,
      emit: () => {},
      log: () => {},
    })
    expect((await reloadedCleared.get(bot.id)).unread).toBe(false)
    await reloadedCleared.dispose()

    // Leaving the Bot followed by an unarmed idle summary update must NOT re-mark it unread.
    await manager.show(null, 'port-1')
    await manager.onLocalSessionUpdate({
      sessionId,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await manager.get(bot.id)).unread).toBe(false)
  })

  it('marks a Bot unread when dispatched work (local, remote, or Routine) finishes in background and clears on open (#3473)', async () => {
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      authorizedHosts: [
        { hostId: null, projectMode: 'all_projects', projects: [] },
        { hostId: 'host-linux', projectMode: 'all_projects', projects: [] },
      ],
    })

    // 1. Local dispatched work finishes while user is NOT viewing this Bot (even without a main session).
    const localReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Run tests',
      prompt: 'Run unit tests',
    })
    await manager.onLocalSessionUpdate({
      sessionId: localReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await manager.get(bot.id)).unread).toBe(true)

    // Opening the Bot clears unread.
    await manager.show(bot.id, 'port-1')
    expect((await manager.get(bot.id)).unread).toBe(false)

    // Leave Bot view before remote dispatched work finishes.
    await manager.show(null, 'port-1')
    remoteTargets[0]!.online = true
    const remoteReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-linux',
      projectPath: '/srv/api',
      title: 'Check API logs',
      prompt: 'Inspect production logs',
    })
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-linux',
      sessionId: remoteReq.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await manager.get(bot.id)).unread).toBe(true)

    // Opening clears again; leaving and completing a Routine run marks unread.
    await manager.show(bot.id, 'port-1')
    expect((await manager.get(bot.id)).unread).toBe(false)
    await manager.show(null, 'port-1')

    const routine = {
      id: 'rt-1',
      name: 'Nightly audit',
      prompt: 'Audit dependencies',
      options: [],
    } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['routine']
    const run = {
      id: 'run-1',
      status: 'succeeded',
      output: 'All checks passed',
      endedAt: Date.now(),
    } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['run']
    await manager.recordRoutineRun({
      botId: bot.id,
      routine,
      run,
      sessionId: 'sess-routine-1',
      projectPath: '/Users/dev/app',
      scope: { level: 'read', web: false },
      agentId: 'claude-code',
    })
    await manager.notifyRoutineRunEnded(bot.id, routine, run)
    expect((await manager.get(bot.id)).unread).toBe(true)
  })

  it('does NOT mark a Bot unread when work finishes while the user is already viewing it, and resumes tracking after portClosed (#3473)', async () => {
    const bot = await manager.create({
      name: 'Live Bot',
      handle: 'live',
      agentId: 'claude-code',
    })

    // User is actively viewing the Bot workbench on port-1.
    await manager.show(bot.id, 'port-1')

    // Main turn finishes while viewing -> stays read.
    const { sessionId } = await manager.sendMain({ botId: bot.id, text: 'Summarize status' })
    sessions.runningSessions.add(sessionId)
    await manager.onLocalSessionUpdate({ sessionId, status: 'running', permissionCount: 0 })
    sessions.runningSessions.delete(sessionId)
    await manager.onLocalSessionUpdate({ sessionId, status: 'ready', permissionCount: 0 })
    expect((await manager.get(bot.id)).unread).toBe(false)

    // Dispatched work finishes while viewing -> stays read.
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Lint check',
      prompt: 'Run eslint',
    })
    await manager.onLocalSessionUpdate({
      sessionId: req.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    expect((await manager.get(bot.id)).unread).toBe(false)

    // Also respects sessions.show directly on the Bot main session (e.g. mobile/legacy client).
    manager.portClosed('port-1')
    sessions.inFrontSessions.add(sessionId)
    await manager.sendMain({ botId: bot.id, text: 'Follow up' })
    sessions.runningSessions.add(sessionId)
    await manager.onLocalSessionUpdate({ sessionId, status: 'running', permissionCount: 0 })
    sessions.runningSessions.delete(sessionId)
    await manager.onLocalSessionUpdate({ sessionId, status: 'ready', permissionCount: 0 })
    expect((await manager.get(bot.id)).unread).toBe(false)

    // Once no client views either the Bot or its main session, background completion marks unread.
    sessions.inFrontSessions.delete(sessionId)
    await manager.sendMain({ botId: bot.id, text: 'Background follow up' })
    sessions.runningSessions.add(sessionId)
    await manager.onLocalSessionUpdate({ sessionId, status: 'running', permissionCount: 0 })
    sessions.runningSessions.delete(sessionId)
    await manager.onLocalSessionUpdate({ sessionId, status: 'ready', permissionCount: 0 })
    expect((await manager.get(bot.id)).unread).toBe(true)

    // Seeing the main session directly via SessionManager clears unread as well.
    await manager.onSessionSeen(sessionId)
    expect((await manager.get(bot.id)).unread).toBe(false)
  })

  it('persists ownerPermissionMode, forwards mode/serviceTier for owner dispatches, and keeps external channels locked to Bot scope', async () => {
    const bot = await manager.create({
      name: 'Owner Ops Bot',
      handle: 'ownerops',
      agentId: 'codex',
      scope: { level: 'edit', web: false },
      ownerPermissionMode: 'full-access',
    })
    expect(bot.ownerPermissionMode).toBe('full-access')
    expect((await manager.get(bot.id)).ownerPermissionMode).toBe('full-access')

    // Local owner dispatch (default source.kind = 'main') forwards permissionMode, mode, and serviceTier.
    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Owner local full-access',
      prompt: 'Run full migration',
      agentId: 'codex',
      mode: 'agent-full-access',
      serviceTier: 'fast',
    })
    expect(sessions.bridge.createWorkSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        permissionMode: 'full-access',
        mode: 'agent-full-access',
        options: { service_tier: 'fast' },
      }),
    )

    // External channel dispatch MUST ignore ownerPermissionMode and requested mode, staying locked to scope.
    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Channel external task',
      prompt: 'Answer user question',
      agentId: 'codex',
      mode: 'full-access',
      serviceTier: 'fast',
      source: {
        kind: 'channel',
        sessionId: 'chan-thread-1',
        channelKey: 'plugin:tg:chat-99',
        channelTitle: 'Telegram',
      },
    })
    const lastWorkCall = vi.mocked(sessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]
    expect(lastWorkCall?.permissionMode).toBeUndefined()
    expect(lastWorkCall?.mode).toBeUndefined()
    expect(lastWorkCall?.options).toEqual({ service_tier: 'fast' })

    // Updating ownerPermissionMode back to null clears it cleanly.
    const cleared = await manager.update(bot.id, { ownerPermissionMode: null })
    expect(cleared.ownerPermissionMode).toBeUndefined()
  })

  it('persists extra authorized folders, guards dangerous paths, enforces read-only dispatch clamping, and skips project registration (#3472)', async () => {
    const fakeHome = path.join(tmpDir, 'fake-home')
    const docsDir = path.join(fakeHome, 'Documents', 'notes')
    const dataDir = path.join(fakeHome, 'Work', 'datasets')
    const sshDir = path.join(fakeHome, '.ssh')
    const sampleFile = path.join(fakeHome, 'readme.txt')
    const symlinkToSsh = path.join(fakeHome, 'innocent-link')
    await mkdir(docsDir, { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await mkdir(sshDir, { recursive: true })
    await writeFile(sampleFile, 'hello', 'utf8')
    await symlink(sshDir, symlinkToSsh)
    const { realpath } = await import('node:fs/promises')
    const canonicalDocsDir = await realpath(docsDir)
    const canonicalDataDir = await realpath(dataDir)

    const extraUserData = path.join(tmpDir, 'extra-userdata')
    await mkdir(extraUserData, { recursive: true })

    const localSessions = makeFakeSessionBridge()
    const localRemoteCalls: BotRemoteCall[] = []
    const localRemoteTargets: BotHostTarget[] = [
      {
        hostId: 'host-linux',
        name: 'Linux Build Box',
        platform: 'linux',
        online: true,
        self: false,
        projects: [{ path: '/srv/api', name: 'api' }],
        agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
        load: null,
      },
    ]
    const projects: Project[] = [
      { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ]
    const agents: AgentStatus[] = [
      fakeAgent('claude-code', 'Claude Code', true),
      fakeAgent('codex', 'Codex', true),
    ]

    const makeExtraManager = () =>
      new BotManager({
        userDataPath: extraUserData,
        homeDir: fakeHome,
        platform: 'darwin',
        hostName: () => 'MacBook Pro',
        settings: () => settings,
        projects: () => projects,
        agents: () => agents,
        sessions: localSessions.bridge,
        remote: async (call): Promise<BotRemoteAnswer> => {
          localRemoteCalls.push(call)
          if (call.kind === 'list_targets') return { ok: true, data: localRemoteTargets }
          if (call.kind === 'check_folder') {
            if (call.path === '/data/logs') {
              return {
                ok: true,
                data: {
                  ok: true,
                  path: '/data/logs',
                  name: 'logs',
                },
              }
            }
            return {
              ok: true,
              data: {
                ok: false,
                code: 'not_found',
                reason: 'Folder does not exist on remote computer',
              },
            }
          }
          if (call.kind === 'dispatch_session') {
            const target = localRemoteTargets.find((t) => t.hostId === call.hostId)
            if (!target?.online) return { ok: false, code: 'offline', message: 'offline' }
            return {
              ok: true,
              data: { sessionId: `remote-extra-${localRemoteCalls.length}`, branch: null },
            }
          }
          if (call.kind === 'read_session_reply') return { ok: true, data: 'Remote done' }
          return { ok: true, data: null }
        },
        emit: () => {},
        log: () => {},
        reportDebounceMs: 10,
      })

    const extraMgr = makeExtraManager()
    await extraMgr.load()
    try {
      // 1. Local checkFolder verifies real folders, rejects missing/files, expands ~, and blocks symlink escapes.
      const okLocal = await extraMgr.checkFolder({ hostId: null, path: '~/Documents/notes' })
      expect(okLocal).toMatchObject({
        ok: true,
        name: 'notes',
      })
      if (!okLocal.ok) throw new Error('Expected okLocal to succeed')
      expect(okLocal.path).toBe(await import('node:fs/promises').then((fs) => fs.realpath(docsDir)))

      const missingRes = await extraMgr.checkFolder({
        hostId: null,
        path: path.join(fakeHome, 'no-such-folder'),
      })
      expect(missingRes).toMatchObject({ ok: false, code: 'not_found' })

      const fileRes = await extraMgr.checkFolder({ hostId: null, path: sampleFile })
      expect(fileRes).toMatchObject({
        ok: false,
        code: 'not_directory',
      })

      const symlinkRes = await extraMgr.checkFolder({ hostId: null, path: symlinkToSsh })
      expect(symlinkRes).toMatchObject({ ok: false, code: 'secret_directory' })

      const homeRootRes = await extraMgr.checkFolder({ hostId: null, path: '~' })
      expect(homeRootRes).toMatchObject({ ok: false, code: 'home_directory' })

      const userDataRes = await extraMgr.checkFolder({ hostId: null, path: extraUserData })
      expect(userDataRes).toMatchObject({ ok: false, code: 'kettu_data_directory' })

      // 2. Remote checkFolder calls remote host when online, blocks dangerous paths before RPC, and checks offline/unknown hosts.
      const okRemote = await extraMgr.checkFolder({ hostId: 'host-linux', path: '/data/logs' })
      expect(okRemote).toEqual({
        ok: true,
        path: '/data/logs',
        name: 'logs',
      })

      const checkCallsBeforeDangerous = localRemoteCalls.filter(
        (c) => c.kind === 'check_folder',
      ).length
      const dangerousRemote = await extraMgr.checkFolder({ hostId: 'host-linux', path: '/etc' })
      expect(dangerousRemote).toMatchObject({ ok: false, code: 'system_directory' })
      expect(localRemoteCalls.filter((c) => c.kind === 'check_folder').length).toBe(
        checkCallsBeforeDangerous,
      )

      const unknownHost = await extraMgr.checkFolder({ hostId: 'host-ghost', path: '/data/logs' })
      expect(unknownHost).toMatchObject({ ok: false, code: 'host_not_found' })

      localRemoteTargets[0]!.online = false
      const offlineHost = await extraMgr.checkFolder({ hostId: 'host-linux', path: '/data/logs' })
      expect(offlineHost).toMatchObject({ ok: false, code: 'host_offline' })
      localRemoteTargets[0]!.online = true

      // 3. Rejects creating or updating a Bot with dangerous extra folders.
      await expect(
        extraMgr.create({
          name: 'Unsafe Bot',
          handle: 'unsafe',
          agentId: 'codex',
          authorizedHosts: [
            {
              hostId: null,
              projectMode: 'selected_projects',
              projects: [],
              extraFolders: [{ path: sshDir, name: '.ssh', access: 'read' }],
            },
          ],
        }),
      ).rejects.toThrow(/cannot authorize/i)

      // 4. Create Bot with local read-only + read-write extra folders and remote read-only extra folder.
      const bot = await extraMgr.create({
        name: 'Archive Analyst',
        handle: 'analyst',
        agentId: 'codex',
        scope: { level: 'commands', web: true },
        ownerPermissionMode: 'full-access',
        limits: {
          maxConcurrent: 6,
          maxDaily: 50,
          timeLimitMinutes: 60,
          maxUnattendedRounds: 10,
        },
        authorizedHosts: [
          {
            hostId: null,
            projectMode: 'selected_projects',
            projects: [{ path: '/Users/dev/app', name: 'app' }],
            extraFolders: [
              { path: docsDir, name: 'notes', access: 'read' },
              { path: dataDir, name: 'datasets', access: 'write' },
            ],
          },
          {
            hostId: 'host-linux',
            hostName: 'Linux Build Box',
            projectMode: 'selected_projects',
            projects: [],
            extraFolders: [{ path: '/data/logs', name: 'logs', access: 'read' }],
          },
        ],
      })

      // Reject updating with dangerous folder as well.
      await expect(
        extraMgr.update(bot.id, {
          authorizedHosts: [
            {
              hostId: null,
              projectMode: 'selected_projects',
              projects: [],
              extraFolders: [{ path: '/etc', name: 'etc', access: 'read' }],
            },
          ],
        }),
      ).rejects.toThrow(/cannot authorize/i)

      // 5. Read-only extra folder dispatch MUST clamp scope to read, clear permissionMode & mode, and skip sidebar registration.
      const roReq = await extraMgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: docsDir,
        title: 'Summarize notes',
        prompt: 'Read meeting notes',
        agentId: 'codex',
        mode: 'agent-full-access',
      })
      expect(roReq.extraFolder).toBe(true)
      expect(roReq.folderAccess).toBe('read')
      const roWorkCall = vi.mocked(localSessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]
      expect(roWorkCall).toMatchObject({
        projectPath: canonicalDocsDir,
        scope: { level: 'read', web: true },
        registerProject: false,
      })
      expect(roWorkCall?.permissionMode).toBeUndefined()
      expect(roWorkCall?.mode).toBeUndefined()

      // 6. Read-write extra folder dispatch respects Bot scope & ownerPermissionMode while still skipping sidebar registration.
      const rwReq = await extraMgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: dataDir,
        title: 'Clean dataset',
        prompt: 'Normalize CSV columns',
        agentId: 'codex',
        mode: 'agent-full-access',
      })
      expect(rwReq.extraFolder).toBe(true)
      expect(rwReq.folderAccess).toBe('write')
      const rwWorkCall = vi.mocked(localSessions.bridge.createWorkSession).mock.calls.at(-1)?.[0]
      expect(rwWorkCall).toMatchObject({
        projectPath: canonicalDataDir,
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        mode: 'agent-full-access',
        registerProject: false,
      })

      // 7. Regular project dispatch does NOT set registerProject: false.
      await extraMgr.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Normal repo task',
        prompt: 'Run tests',
      })
      const normalWorkCall = vi
        .mocked(localSessions.bridge.createWorkSession)
        .mock.calls.at(-1)?.[0]
      expect(normalWorkCall?.registerProject).toBeUndefined()

      // 8. Remote read-only extra folder dispatch forwards extraFolder: true and clamps scope/permissionMode/mode.
      const remoteRoReq = await extraMgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/data/logs',
        title: 'Inspect remote logs',
        prompt: 'Check errors',
        mode: 'agent-full-access',
      })
      expect(remoteRoReq.extraFolder).toBe(true)
      expect(remoteRoReq.folderAccess).toBe('read')
      const remoteDispatchCall = localRemoteCalls.find(
        (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
          c.kind === 'dispatch_session' && c.projectPath === '/data/logs',
      )
      expect(remoteDispatchCall).toBeDefined()
      expect(remoteDispatchCall?.extraFolder).toBe(true)
      expect(remoteDispatchCall?.scope).toEqual({ level: 'read', web: true })
      expect(remoteDispatchCall?.permissionMode).toBeUndefined()
      expect(remoteDispatchCall?.mode).toBeUndefined()

      // 9. Recompute access clamping when a queued remote extra-folder task drains after downgrade from write -> read.
      await extraMgr.update(bot.id, {
        authorizedHosts: [
          ...bot.authorizedHosts!.filter((h) => h.hostId !== 'host-linux'),
          {
            hostId: 'host-linux',
            hostName: 'Linux Build Box',
            projectMode: 'selected_projects',
            projects: [],
            extraFolders: [{ path: '/data/logs', name: 'logs', access: 'write' }],
          },
        ],
      })
      localRemoteTargets[0]!.online = false
      const queuedReq = await extraMgr.dispatch({
        botId: bot.id,
        targetHostId: 'host-linux',
        projectPath: '/data/logs',
        title: 'Queued log cleanup',
        prompt: 'Rotate logs',
        mode: 'agent-full-access',
      })
      expect(queuedReq.status).toBe('waiting_host')

      // Downgrade access to read-only before the remote host comes back online.
      await extraMgr.update(bot.id, {
        authorizedHosts: [
          ...bot.authorizedHosts!.filter((h) => h.hostId !== 'host-linux'),
          {
            hostId: 'host-linux',
            hostName: 'Linux Build Box',
            projectMode: 'selected_projects',
            projects: [],
            extraFolders: [{ path: '/data/logs', name: 'logs', access: 'read' }],
          },
        ],
      })
      localRemoteTargets[0]!.online = true
      await extraMgr.retryPending(queuedReq.id)
      const retriedCall = [...localRemoteCalls]
        .reverse()
        .find(
          (c): c is Extract<BotRemoteCall, { kind: 'dispatch_session' }> =>
            c.kind === 'dispatch_session' && c.bot.requestId === queuedReq.id,
        )
      expect(retriedCall).toBeDefined()
      expect(retriedCall?.extraFolder).toBe(true)
      expect(retriedCall?.scope).toEqual({ level: 'read', web: true })
      expect(retriedCall?.permissionMode).toBeUndefined()
      expect(retriedCall?.mode).toBeUndefined()

      // 10. Main context preamble & BotTools list_bot_targets include extra_folders with access labels.
      const preamble = await extraMgr.mainContextPreamble(bot.id)
      expect(preamble).toContain('Extra folders listed under a computer')
      expect(preamble).toContain(`extra_folders=notes [${docsDir}, read-only]`)
      expect(preamble).toContain(`datasets [${dataDir}, read-write]`)
      expect(preamble).toContain('extra_folders=logs [/data/logs, read-only]')

      const botTools = new BotTools({
        list: () => extraMgr.list(),
        get: (id) => extraMgr.get(id),
        findByHandle: () => null,
        create: (d) => extraMgr.create(d),
        update: (id, c) => extraMgr.update(id, c),
        delete: (id, keep) => extraMgr.delete(id, keep),
        listTargets: (botId) => extraMgr.listTargets(botId),
        dispatch: (p) => extraMgr.dispatch(p),
        workOf: (id) => extraMgr.workOf(id),
        sendToWorkSession: (id, text) => extraMgr.sendToWorkSession(id, text),
        archiveRequest: (id) => extraMgr.archiveRequest(id),
        handoff: (p) => extraMgr.handoff(p),
        countSessions: (id) => extraMgr.countSessions(id),
        allowAgentHandoff: () => true,
        botIdOfSession: () => bot.id,
        sessionAgent: () => 'codex',
        agents: () => agents,
        ask: () => null,
        settle: () => {},
      })
      const listedTargets = await botTools.call(
        { sessionId: 'main-x', project: '/tmp' },
        LIST_BOT_TARGETS,
        {},
      )
      expect(listedTargets.isError).toBeUndefined()
      const listedHosts = (
        listedTargets.structuredContent as { targets: Array<Record<string, unknown>> }
      ).targets
      const linuxTarget = listedHosts.find((h) => h.hostId === 'host-linux')
      expect(linuxTarget).toMatchObject({
        extraFolders: [{ path: '/data/logs', name: 'logs', access: 'read' }],
      })

      // 11. Persistence reload keeps extraFolders and strips tampered dangerous paths from disk.
      const botJsonPath = path.join(extraUserData, 'bots', bot.id, 'bot.json')
      const rawBot = JSON.parse(await readFile(botJsonPath, 'utf8')) as {
        authorizedHosts: Array<{
          hostId: string | null
          extraFolders?: Array<{ path: string; name?: string; access: string }>
        }>
      }
      rawBot.authorizedHosts[0]!.extraFolders!.push({
        path: '/etc',
        name: 'etc',
        access: 'write',
      })
      await writeFile(botJsonPath, JSON.stringify(rawBot, null, 2), 'utf8')

      const reloadedMgr = makeExtraManager()
      await reloadedMgr.load()
      try {
        const reloaded = await reloadedMgr.get(bot.id)
        const localAuth = reloaded.authorizedHosts?.find((h) => h.hostId === null)
        expect(localAuth?.extraFolders?.map((f) => ({ path: f.path, access: f.access }))).toEqual([
          { path: docsDir, access: 'read' },
          { path: dataDir, access: 'write' },
        ])
      } finally {
        reloadedMgr.dispose()
      }
    } finally {
      extraMgr.dispose()
    }
  })
})
