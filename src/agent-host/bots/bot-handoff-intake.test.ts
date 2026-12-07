// Work a session or another Bot hands to a Bot through the tools: each job runs in a session of its
// own in the receiving Bot's space, never in its main chat, keeps the chain and level rules, and
// only its result goes back. Also covers how Kettu marks the messages it sends to a Bot's sessions
// on its own: the wake for a work session's request and the resume prompts.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { BotWorkSessionState } from '@shared/bots'
import type { ModeRank } from '@shared/permission-modes'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { FromSession, UserContent } from '@shared/thread'
import type { BotWorkPermissionSnapshot } from '../sessions'
import { BotManager, type BotSessionBridge } from './manager'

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

interface Sent {
  sessionId: string
  text: string
  kettu?: true
  from?: FromSession
}

describe('Hand-offs a Bot takes through the tools', () => {
  let tmpDir: string
  const managers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-handoff-intake-'))
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  function harness() {
    let seq = 1
    const sent: Sent[] = []
    const reports: { sessionId: string; text: string; from: FromSession }[] = []
    const replies = new Map<string, string>()
    const workStates = new Map<string, BotWorkSessionState>()
    const ranks = new Map<string, ModeRank | null>()
    const cards: { sessionId: string; entryId: string; status: string; summary: string | null }[] =
      []
    const textOf = (content: UserContent[]) =>
      content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
    const bridge: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: `main-${seq++}` })),
      createWorkSession: vi.fn(async () => ({ sessionId: `work-${seq++}`, branch: null })),
      sendMessage: vi.fn(async (sessionId, content, options) => {
        sent.push({
          sessionId,
          text: textOf(content),
          ...(options?.kettu ? { kettu: options.kettu } : {}),
          ...(options?.from ? { from: options.from } : {}),
        })
      }),
      deliverReport: vi.fn(async (sessionId, text, from) => {
        reports.push({ sessionId, text, from })
      }),
      readLatestReply: vi.fn(async (sessionId) => replies.get(sessionId) ?? null),
      workState: (sessionId) => workStates.get(sessionId) ?? null,
      starterRank: (sessionId) => ranks.get(sessionId) ?? null,
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      stopSession: vi.fn(async () => {}),
      countBotWorkSessions: () => 0,
      countBotMainSessions: () => 1,
      isBotMainNonEmpty: () => true,
      isSessionRunning: () => false,
      isSessionInFront: () => false,
      markRead: vi.fn(),
      upsertReceiptJob: vi.fn(),
      addHandoffEntry: vi.fn((sessionId: string) => {
        const entryId = `handoff-${seq++}`
        cards.push({ sessionId, entryId, status: 'sent', summary: null })
        return entryId
      }),
      updateHandoffEntry: vi.fn((sessionId: string, entryId: string, changes) => {
        const card = cards.find((c) => c.sessionId === sessionId && c.entryId === entryId)
        if (card) {
          card.status = changes.status
          card.summary = changes.summary
        }
      }),
    }
    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent()],
      sessions: bridge,
      emit: () => {},
      reportDebounceMs: 10,
      log: () => {},
    })
    managers.push(manager)

    async function setup() {
      await manager.load()
      const grants = [
        {
          kind: 'project' as const,
          hostId: null,
          path: '/Users/dev/app',
          level: 'commands' as const,
        },
      ]
      const dev = await manager.create({
        name: 'Dev',
        handle: 'dev',
        agentId: 'claude-code',
        grants,
      })
      const reviewer = await manager.create({
        name: 'Reviewer',
        handle: 'reviewer',
        agentId: 'claude-code',
        grants,
      })
      const devMain = await manager.ensureMainSession(dev.id)
      const reviewerMain = await manager.ensureMainSession(reviewer.id)
      return { dev, reviewer, devMain, reviewerMain }
    }

    async function endTurn(sessionId: string, reply: string) {
      replies.set(sessionId, reply)
      await manager.onLocalSessionUpdate({ sessionId, status: 'ready', permissionCount: 0 })
    }

    return { manager, bridge, sent, reports, replies, workStates, ranks, cards, setup, endTurn }
  }

  it('runs each hand-off in a session of its own, never the receiving main chat', async () => {
    const h = harness()
    const { dev, reviewer, devMain, reviewerMain } = await h.setup()

    const job = await h.manager.handoff({
      botId: reviewer.id,
      sessionId: devMain,
      text: 'Review the add strings change in app and say if it is safe to merge.',
      title: 'Review add strings',
    })

    // Its own work session in Reviewer's space, started for this job and titled for it.
    expect(h.bridge.createWorkSession).toHaveBeenCalledTimes(1)
    const created = vi.mocked(h.bridge.createWorkSession).mock.calls[0]![0]
    expect(created).toMatchObject({
      title: 'Review add strings',
      registerProject: false,
      bot: { botId: reviewer.id, role: 'work', sourceKind: 'handoff' },
    })
    expect(created.prompt).toContain('[Handed to you by Bot "Dev" (@dev)')
    expect(created.prompt).toContain('Review the add strings change')
    expect(job.botSessionId).not.toBe(reviewerMain)

    // Reviewer's main chat is neither sent the job nor answering a hand-off.
    expect(h.sent.filter((m) => m.sessionId === reviewerMain)).toEqual([])
    expect(h.manager.isHandoffMainTurn(reviewerMain)).toBe(false)

    // Reviewer's Tasks list it as work handed in by Dev.
    const [request] = await h.manager.workOf(reviewer.id)
    expect(request).toMatchObject({
      title: 'Review add strings',
      status: 'running',
      workspace: true,
      sessionId: job.botSessionId,
      source: { kind: 'handoff', sessionId: devMain },
      handoffChain: [dev.id, reviewer.id],
    })
    expect(h.manager.handoffTrailOf(job.botSessionId!)).toEqual({
      origin: 'owner',
      chain: [dev.id, reviewer.id],
      botId: reviewer.id,
    })

    // Dev keeps its ticket; the result comes back to Dev's chat, never to Reviewer's main chat.
    expect(h.cards).toEqual([
      expect.objectContaining({ sessionId: devMain, entryId: job.entryId, status: 'sent' }),
    ])
    await h.endTurn(job.botSessionId!, 'Safe to merge.')
    await vi.waitFor(() =>
      expect(h.cards[0]).toMatchObject({ status: 'completed', summary: 'Safe to merge.' }),
    )
    const report = h.reports.find((r) => r.sessionId === devMain)
    expect(report?.from.handoff).toMatchObject({
      botId: reviewer.id,
      title: 'Review add strings',
      status: 'completed',
      result: 'Safe to merge.',
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(h.sent.filter((m) => m.sessionId === reviewerMain)).toEqual([])
    expect(h.reports.filter((r) => r.sessionId === reviewerMain)).toEqual([])
    expect((await h.manager.workOf(reviewer.id))[0]?.status).toBe('delivered')
    const done = (await h.manager.get(dev.id)).handoffs?.[0]
    expect(done).toMatchObject({ fromBotId: dev.id, toBotId: reviewer.id, status: 'completed' })

    // A second hand-off opens a second session.
    const again = await h.manager.handoff({
      botId: reviewer.id,
      sessionId: devMain,
      text: 'Review the retry change too.',
      title: 'Review retry',
    })
    expect(again.botSessionId).not.toBe(job.botSessionId)
    expect(h.bridge.createWorkSession).toHaveBeenCalledTimes(2)
    expect(h.sent.filter((m) => m.sessionId === reviewerMain)).toEqual([])
  })

  it('sends follow-ups for a job to its session while it works, from its sender only', async () => {
    const h = harness()
    const { reviewer, devMain } = await h.setup()
    const job = await h.manager.handoff({
      botId: reviewer.id,
      sessionId: devMain,
      text: 'Review the add strings change.',
      title: 'Review add strings',
    })
    const work = job.botSessionId!

    await expect(h.manager.handoffFollowUp('user-sess-1', work, 'Look at tests')).resolves.toBe(
      null,
    )
    await expect(h.manager.handoffFollowUp(devMain, work, 'Also check the tests.')).resolves.toBe(
      true,
    )
    const followUp = h.sent.find((m) => m.sessionId === work)
    expect(followUp?.text).toBe('Also check the tests.')
    expect(followUp?.from).toMatchObject({ sessionId: devMain, report: false })

    // Once the job came back, a follow-up is a new hand-off.
    await h.endTurn(work, 'Safe to merge.')
    await vi.waitFor(async () =>
      expect((await h.manager.workOf(reviewer.id))[0]?.status).toBe('delivered'),
    )
    await expect(h.manager.handoffFollowUp(devMain, work, 'One more thing')).rejects.toThrow(
      /hand it off again/,
    )
  })

  it('keeps the chain, the caller’s level and the receiving Bot’s switches', async () => {
    const h = harness()
    const { dev, reviewer, devMain } = await h.setup()
    const job = await h.manager.handoff({
      botId: reviewer.id,
      sessionId: devMain,
      text: 'Review it',
    })
    // 默认配置下 Dev 与 Reviewer 主对话均处于 commands 级别，交接工作会话运行在 commands。
    expect((await h.manager.workOf(reviewer.id))[0]?.level).toBe('commands')

    // Never back along the chain, from the hand-off's session.
    await expect(
      h.manager.handoff({ botId: dev.id, sessionId: job.botSessionId!, text: 'Back to Dev' }),
    ).rejects.toThrow("Dev is already on this job's chain (Dev → Reviewer)")

    // A user session that asks before every change hands over read-only work.
    const fromUser = await h.manager.handoff({
      botId: dev.id,
      sessionId: 'user-sess-1',
      text: 'Look into the failing build',
    })
    const userJob = (await h.manager.workOf(dev.id)).find(
      (r) => r.sessionId === fromUser.botSessionId,
    )
    expect(userJob).toMatchObject({ level: 'read', source: { kind: 'handoff' } })

    // A paused Bot takes no hand-off and leaves no work behind.
    await h.manager.setPaused(reviewer.id, true)
    await expect(
      h.manager.handoff({ botId: reviewer.id, sessionId: devMain, text: 'Another review' }),
    ).rejects.toThrow(/paused/)
    expect(await h.manager.workOf(reviewer.id)).toHaveLength(1)
  })

  it('tells the sender when the work could not start, leaving no job open', async () => {
    const h = harness()
    const { reviewer, devMain } = await h.setup()
    vi.mocked(h.bridge.createWorkSession).mockRejectedValueOnce(new Error('agent missing'))
    await expect(
      h.manager.handoff({ botId: reviewer.id, sessionId: devMain, text: 'Review it' }),
    ).rejects.toThrow('agent missing')
    expect(h.cards[0]).toMatchObject({ status: 'failed' })
    expect(h.reports).toEqual([])
    expect((await h.manager.get(reviewer.id)).handoffs?.[0]).toMatchObject({ status: 'failed' })
  })

  it('在发起方与目标 Bot 均允许 Full access 时继承 full，不再截断为 commands (#4327)', async () => {
    const h = harness()
    await h.manager.load()
    const fullProjectGrants = [
      { kind: 'project' as const, hostId: null, path: '/Users/dev/app', level: 'full' as const },
    ]
    const dev = await h.manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: fullProjectGrants,
    })
    const ops = await h.manager.create({
      name: 'Ops',
      handle: 'ops',
      agentId: 'claude-code',
      grants: fullProjectGrants,
    })
    const configFullBot = await h.manager.create({
      name: 'Release',
      handle: 'release',
      agentId: 'claude-code',
      chatLevel: 'full',
      grants: fullProjectGrants,
    })
    const devMain = await h.manager.ensureMainSession(dev.id)
    const opsMain = await h.manager.ensureMainSession(ops.id)

    // 1. 普通用户会话 Full access (rank 4) -> 目标 Bot 主对话原生 Full access (rank 4，未显式设置 chatLevel)。
    h.ranks.set('user-full', 4)
    h.ranks.set(opsMain, 4)
    const fromUser = await h.manager.handoff({
      botId: ops.id,
      sessionId: 'user-full',
      text: 'Inspect PRs with gh api in workspace',
      title: 'Inspect PRs',
    })
    const userWork = (await h.manager.workOf(ops.id)).find((r) => r.id === fromUser.requestId)
    expect(userWork).toMatchObject({ workspace: true, level: 'full' })
    expect(vi.mocked(h.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
      level: 'full',
      worktree: false,
    })

    // 由该 Full access 工作区会话继续派发到具有 full 授权的项目，也应保留 full。
    const projectChild = await h.manager.dispatch({
      botId: ops.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Run release script',
      prompt: 'Run release script',
      parentSessionId: fromUser.botSessionId!,
    })
    expect(projectChild.level).toBe('full')

    // 2. Bot 主对话 Full access (rank 4) -> 另一 Bot 主对话 Full access (rank 4)。
    h.ranks.set(devMain, 4)
    const fromBot = await h.manager.handoff({
      botId: ops.id,
      sessionId: devMain,
      text: 'Coordinate deploy',
      title: 'Coordinate deploy',
    })
    const botWork = (await h.manager.workOf(ops.id)).find((r) => r.id === fromBot.requestId)
    expect(botWork).toMatchObject({ workspace: true, level: 'full' })

    // 3. 普通会话 Full access (rank 4) -> 目标 Bot 尚未打开主对话但配置了 chatLevel: full。
    const toConfigFull = await h.manager.handoff({
      botId: configFullBot.id,
      sessionId: 'user-full',
      text: 'Prepare changelog',
      title: 'Prepare changelog',
    })
    const configWork = (await h.manager.workOf(configFullBot.id)).find(
      (r) => r.id === toConfigFull.requestId,
    )
    expect(configWork).toMatchObject({ workspace: true, level: 'full' })
  })

  it('对低权限调用方与低级别目标 Bot 严格维持 minGrantLevel 安全边界 (#4327)', async () => {
    const h = harness()
    await h.manager.load()
    const fullTarget = await h.manager.create({
      name: 'FullOps',
      handle: 'full-ops',
      agentId: 'claude-code',
    })
    const callerBot = await h.manager.create({
      name: 'Caller',
      handle: 'caller',
      agentId: 'claude-code',
    })
    const narrowedTarget = await h.manager.create({
      name: 'NarrowOps',
      handle: 'narrow-ops',
      agentId: 'claude-code',
      chatLevel: 'write',
    })
    const fullTargetMain = await h.manager.ensureMainSession(fullTarget.id)
    const callerMain = await h.manager.ensureMainSession(callerBot.id)
    const narrowedMain = await h.manager.ensureMainSession(narrowedTarget.id)

    h.ranks.set(fullTargetMain, 4)
    h.ranks.set('user-full', 4)
    h.ranks.set('user-auto', 3)
    h.ranks.set('user-ask', 1)

    // 1. 低权限普通会话（Ask / Auto）handoff 到 Full access 目标 Bot：严格受限于发起方上限。
    const fromAsk = await h.manager.handoff({
      botId: fullTarget.id,
      sessionId: 'user-ask',
      text: 'Check status',
    })
    const fromAuto = await h.manager.handoff({
      botId: fullTarget.id,
      sessionId: 'user-auto',
      text: 'Run diagnostics',
    })
    expect(
      (await h.manager.workOf(fullTarget.id)).find((r) => r.id === fromAsk.requestId)?.level,
    ).toBe('read')
    expect(
      (await h.manager.workOf(fullTarget.id)).find((r) => r.id === fromAuto.requestId)?.level,
    ).toBe('commands')
    await h.endTurn(fromAsk.botSessionId!, 'done')
    await h.endTurn(fromAuto.botSessionId!, 'done')

    // 2. 低权限 Bot 主对话（Auto / Accept edits / Ask）handoff 到 Full access 目标 Bot：不放宽权限。
    for (const [rank, expected] of [
      [3, 'commands'],
      [2, 'write'],
      [1, 'read'],
    ] as const) {
      h.ranks.set(callerMain, rank)
      const job = await h.manager.handoff({
        botId: fullTarget.id,
        sessionId: callerMain,
        text: `Handoff at rank ${rank}`,
      })
      expect(
        (await h.manager.workOf(fullTarget.id)).find((r) => r.id === job.requestId)?.level,
      ).toBe(expected)
      await h.endTurn(job.botSessionId!, 'done')
    }

    // 3. 低权限 Bot 工作会话（write）交接给 Full access 目标 Bot：保持 write，不提权。
    h.ranks.set(callerMain, 4)
    const writeWork = await h.manager.dispatch({
      botId: callerBot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      level: 'write',
      title: 'Edit notes',
      prompt: 'Edit notes',
      source: { kind: 'main', sessionId: callerMain, hostId: null },
    })
    expect(writeWork.level).toBe('write')
    const fromWriteWork = await h.manager.handoff({
      botId: fullTarget.id,
      sessionId: writeWork.sessionId!,
      text: 'Continue editing',
    })
    expect(
      (await h.manager.workOf(fullTarget.id)).find((r) => r.id === fromWriteWork.requestId)?.level,
    ).toBe('write')

    // 4. Full access 发起方 handoff 到低级别目标 Bot（chatLevel: write 或原生 Auto/Ask）：按目标 Bot 级别收窄。
    const toWriteConfig = await h.manager.handoff({
      botId: narrowedTarget.id,
      sessionId: 'user-full',
      text: 'Target configured as write',
    })
    expect(
      (await h.manager.workOf(narrowedTarget.id)).find((r) => r.id === toWriteConfig.requestId)
        ?.level,
    ).toBe('write')

    h.ranks.set(narrowedMain, 3)
    const toAutoLive = await h.manager.handoff({
      botId: narrowedTarget.id,
      sessionId: 'user-full',
      text: 'Target live at auto',
    })
    expect(
      (await h.manager.workOf(narrowedTarget.id)).find((r) => r.id === toAutoLive.requestId)?.level,
    ).toBe('commands')

    h.ranks.set(narrowedMain, 1)
    const toAskLive = await h.manager.handoff({
      botId: narrowedTarget.id,
      sessionId: 'user-full',
      text: 'Target live at ask',
    })
    expect(
      (await h.manager.workOf(narrowedTarget.id)).find((r) => r.id === toAskLive.requestId)?.level,
    ).toBe('read')
  })

  it('主对话派发自身工作区按权限继承并遵循显式降级 level/mode，外部渠道严格受限于入口上限 (#4327)', async () => {
    const h = harness()
    await h.manager.load()
    const bot = await h.manager.create({
      name: 'FullOps',
      handle: 'full-ops',
      agentId: 'claude-code',
      channels: {
        'plugin:tg:default': { enabled: true },
        'plugin:tg:write': { enabled: true, maxLevel: 'write' },
        'plugin:tg:cmd': { enabled: true, maxLevel: 'commands' },
      },
    })
    const mainId = await h.manager.ensureMainSession(bot.id)
    h.ranks.set(mainId, 4)

    // 1. 主对话在 Full access 下直接派发自身工作区，继承 full。
    const mainFullWork = await h.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'Full workspace task',
      prompt: 'Do full work',
      source: { kind: 'main', sessionId: mainId, hostId: null },
    })
    expect(mainFullWork).toMatchObject({ status: 'running', level: 'full' })
    expect(vi.mocked(h.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
      level: 'full',
    })

    // 2. 主对话显式降级 level 与原生 mode 时，严格按较小值与更窄模式启动。
    const mainLoweredLevel = await h.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      level: 'write',
      title: 'Narrowed level task',
      prompt: 'Only edit workspace notes',
      source: { kind: 'main', sessionId: mainId, hostId: null },
    })
    expect(mainLoweredLevel).toMatchObject({ status: 'running', level: 'write' })

    const mainLoweredMode = await h.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      mode: 'auto',
      title: 'Narrowed mode task',
      prompt: 'Run in auto',
      source: { kind: 'main', sessionId: mainId, hostId: null },
    })
    expect(mainLoweredMode).toMatchObject({
      status: 'running',
      level: 'full',
      requestedMode: 'auto',
    })
    expect(vi.mocked(h.bridge.createWorkSession).mock.calls.at(-1)?.[0]).toMatchObject({
      level: 'full',
      mode: 'auto',
    })

    // 3. 主对话自身降级为 Auto (rank 3) 后，派发工作区同步受限于 commands。
    h.ranks.set(mainId, 3)
    const mainAutoWork = await h.manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'Auto workspace task',
      prompt: 'Run in commands',
      source: { kind: 'main', sessionId: mainId, hostId: null },
    })
    expect(mainAutoWork).toMatchObject({ status: 'running', level: 'commands' })

    // 4. 即使主对话切回 Full access，受限外部渠道派发工作区仍严格遵守渠道 maxLevel。
    h.ranks.set(mainId, 4)
    for (const [channelKey, expected] of [
      ['plugin:tg:default', 'read'],
      ['plugin:tg:write', 'write'],
      ['plugin:tg:cmd', 'commands'],
    ] as const) {
      const extWork = await h.manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        title: `Ext ${expected}`,
        prompt: 'Handle external message',
        source: {
          kind: 'channel',
          channelKey,
          channelTitle: 'Telegram',
        },
      })
      expect(extWork.level).toBe(expected)
    }
  })
})

describe('Messages Kettu sends to a Bot’s sessions on its own', () => {
  let tmpDir: string
  const managers: BotManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-kettu-msgs-'))
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  function harness() {
    let seq = 1
    const sent: Sent[] = []
    const reports: { sessionId: string; text: string; from: FromSession }[] = []
    const workStates = new Map<string, BotWorkSessionState>()
    const bridge: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: `main-${seq++}` })),
      createWorkSession: vi.fn(async () => ({ sessionId: `work-${seq++}`, branch: 'kettu/x' })),
      sendMessage: vi.fn(async (sessionId, content, options) => {
        sent.push({
          sessionId,
          text: content.map((c: UserContent) => (c.type === 'text' ? c.text : '')).join('\n'),
          ...(options?.kettu ? { kettu: options.kettu } : {}),
          ...(options?.from ? { from: options.from } : {}),
        })
      }),
      deliverReport: vi.fn(async (sessionId, text, from) => {
        reports.push({ sessionId, text, from })
      }),
      readLatestReply: vi.fn(async () => 'Done'),
      workState: (sessionId) => workStates.get(sessionId) ?? null,
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      stopSession: vi.fn(async () => {}),
      countBotWorkSessions: () => 0,
      countBotMainSessions: () => 1,
      isBotMainNonEmpty: () => true,
      isSessionRunning: () => false,
      isSessionInFront: () => false,
      markRead: vi.fn(),
      upsertReceiptJob: vi.fn(),
      addHandoffEntry: vi.fn(() => `handoff-${seq++}`),
      updateHandoffEntry: vi.fn(),
    }
    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'MacBook Pro',
      settings: () => makeSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [fakeAgent()],
      sessions: bridge,
      emit: () => {},
      reportDebounceMs: 10,
      log: () => {},
    })
    managers.push(manager)
    async function setup() {
      await manager.load()
      const bot = await manager.create({
        name: 'Dev',
        handle: 'dev',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      })
      const { sessionId: mainId } = await manager.sendMain({ botId: bot.id, text: 'Start' })
      const work = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Fix login retry',
        prompt: 'Fix login retry',
        source: { kind: 'main', sessionId: mainId, hostId: null },
      })
      return { bot, mainId, work }
    }
    return { manager, sent, reports, workStates, setup }
  }

  it('wakes the chat for a work session’s request with an event, not a message from it', async () => {
    const h = harness()
    const { bot, mainId, work } = await h.setup()
    const snapshot: BotWorkPermissionSnapshot = {
      workSessionId: work.sessionId!,
      botId: bot.id,
      requestId: 'perm-1',
      toolEntryId: 'tool-1',
      toolTitle: 'Run pnpm test auth',
      toolKind: 'execute',
      agentId: 'claude-code',
      hostId: null,
      hostName: null,
      projectPath: '/Users/dev/app',
      locations: [],
      permission: {
        requestId: 'perm-1',
        options: [
          { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { id: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
      reason: 'other',
      requiresUser: false,
    }
    await h.manager.onWorkPermissionRequested(snapshot)
    const wake = h.reports.find((r) => r.sessionId === mainId)
    // The agent still gets the whole request.
    expect(wake?.text).toContain('[Work session request] "Fix login retry"')
    expect(wake?.from).toMatchObject({
      sessionId: work.sessionId,
      title: 'Fix login retry',
      report: false,
      event: { kind: 'work_asks', ask: 'permission', label: 'Run pnpm test auth' },
    })
  })

  it('marks the prompt that resumes cut-off work as Kettu’s, never the user’s', async () => {
    const h = harness()
    const { work } = await h.setup()
    await h.manager.power('suspend')
    h.workStates.set(work.sessionId!, {
      status: 'closed',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      workPending: false,
    })
    await h.manager.power('resume')
    const resumed = h.sent.filter((m) => m.sessionId === work.sessionId)
    expect(resumed).toHaveLength(1)
    expect(resumed[0]!.text).toContain('continue the task from where you left off')
    expect(resumed[0]).toMatchObject({
      kettu: true,
      from: { report: false, event: { kind: 'resumed', reason: 'cut' } },
    })
  })
})
