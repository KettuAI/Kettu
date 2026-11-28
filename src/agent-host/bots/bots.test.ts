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
  UPDATE_BOT,
  type BotAnswer,
  type BotAsk,
} from './tools'

function makeHostSettings(overrides: Partial<HostSettings> = {}): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: {},
    addedAgents: [],
    disabledAgents: [],
    proxy: { mode: 'environment' },
    git: { backgroundFetch: false, worktreeRoot: null },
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
  const detachedBots: string[] = []
  const deletedBots: string[] = []
  const createdMainTitles: Array<{ sessionId: string; title: string }> = []
  const handoffs: Array<{
    sessionId: string
    entryId: string
    status: string
    summary: string | null
  }> = []
  const workCount = new Map<string, number>()
  const mainSessions = new Map<string, { botId: string; nonEmpty: boolean }>()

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
    readLatestReply: vi.fn(async (sessionId) => `Done reply from ${sessionId}`),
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
    isSessionRunning: () => false,
    upsertDispatchEntry: vi.fn((sessionId, entry) => {
      dispatches.push({ sessionId, requestId: entry.requestId, status: entry.status })
    }),
    addHandoffEntry: vi.fn((sessionId) => {
      const entryId = `handoff-${seq++}`
      handoffs.push({ sessionId, entryId, status: 'sent', summary: null })
      return entryId
    }),
    updateHandoffEntry: vi.fn((sessionId, entryId, changes) => {
      const row = handoffs.find((h) => h.sessionId === sessionId && h.entryId === entryId)
      if (row) {
        row.status = changes.status
        row.summary = changes.summary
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
    detachedBots,
    deletedBots,
    createdMainTitles,
    handoffs,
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
    expect(preamble).toContain('dispatch_bot_session')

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
})
