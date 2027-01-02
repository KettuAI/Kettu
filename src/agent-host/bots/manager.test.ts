// Unit tests for BotManager sibling conversation splitting (`open_bot_chat`),
// anti-loop / anti-spam guardrails, brief seeding, work routing isolation, and
// SessionManager.isUserBotMainTurn gating.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentOptions, AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import {
  BOT_MAX_IGNORED_REMOTE_SESSIONS,
  botChatOfSession,
  botChats,
  botRequestChatSession,
  type Bot,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
  type BotSessionRef,
} from '@shared/bots'
import { botChannelKey } from '@shared/plugin-bot-channels'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { FromChannel, FromSession, ToolEntry, UserContent } from '@shared/thread'
import type { Routine, RoutineReportPolicy, RoutineRun } from '@shared/routines'
import type { InstalledBotChannel } from '../plugins/service'
import { HostError } from '../errors'
import { SessionManager } from '../sessions'
import type { BotWorkPermissionSnapshot } from '../sessions/deps'
import { BotManager } from './manager'
import { DELIVERY_CLEANUP_MAX_RETRIES, isPermanentDeliveryCleanupError } from './delivery-cleanup'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'
import { tagVis } from './work-lifecycle'
import {
  BotStorage,
  type BotHandoffRecord,
  STORED_TERMINAL_ASKED_CHARS,
  STORED_TERMINAL_ERROR_CHARS,
  STORED_TERMINAL_PROMPT_CHARS,
  STORED_TERMINAL_SUMMARY_CHARS,
} from './storage'

const TG_PLUGIN = 'p111111111111'
const TG_KEY = botChannelKey(TG_PLUGIN, 'telegram')

const telegramChannel: InstalledBotChannel = {
  channelKey: TG_KEY,
  pluginId: TG_PLUGIN,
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
    defaultAgent: 'claude-code',
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

interface FakeSession {
  botId: string
  nonEmpty: boolean
  archived: boolean
  title: string
  createdAt: number
}

function createHarness(tmpDir: string) {
  let seq = 0
  const sessions = new Map<string, FakeSession>()
  const createdMain: Array<{
    sessionId: string
    botId: string
    chatId: string | undefined
    workspaceDir: string
    title: string
    level: string | undefined
    inheritAgentMode: boolean | undefined
    autoTitle: boolean | undefined
    outside: boolean | undefined
  }> = []
  const sentMessages: Array<{
    sessionId: string
    text: string
    options?: { kettu?: true; from?: FromSession; channel?: FromChannel }
  }> = []
  const notices: Array<{
    sessionId: string
    severity: 'info' | 'warning' | 'error'
    title: string
    description?: string
  }> = []
  const workReports: Array<{ sessionId: string; text: string; from: FromSession }> = []
  const dispatchCards: Array<{ sessionId: string; requestId: string; status: string }> = []
  let failNextCreateMain = false

  const bridge: BotSessionBridge = {
    createMainSession: vi.fn(
      async ({ bot, chatId, workspaceDir, title, level, inheritAgentMode, autoTitle, outside }) => {
        if (failNextCreateMain) {
          failNextCreateMain = false
          throw new Error('simulated createMainSession failure')
        }
        const sessionId = `main-${++seq}`
        sessions.set(sessionId, {
          botId: bot.id,
          nonEmpty: false,
          archived: false,
          title,
          createdAt: seq,
        })
        createdMain.push({
          sessionId,
          botId: bot.id,
          chatId,
          workspaceDir,
          title,
          level,
          inheritAgentMode,
          autoTitle,
          outside,
        })
        return { sessionId }
      },
    ),
    createWorkSession: vi.fn(async () => ({ sessionId: `work-${++seq}`, branch: null })),
    sendMessage: vi.fn(async (sessionId, content, options) => {
      const text = content.map((c: UserContent) => (c.type === 'text' ? c.text : '')).join('\n')
      sentMessages.push({ sessionId, text, options })
      const session = sessions.get(sessionId)
      if (session) session.nonEmpty = true
    }),
    deliverReport: vi.fn(async (sessionId, text, from) => {
      workReports.push({ sessionId, text, from })
      return true
    }),
    addNotice: vi.fn((sessionId, notice) => {
      notices.push({
        sessionId,
        severity: notice.severity,
        title: notice.title,
        description: notice.description,
      })
    }),
    readLatestReply: vi.fn(async () => 'Completed work cleanly.'),
    archiveSession: vi.fn(async (sessionId) => {
      const session = sessions.get(sessionId)
      if (session) session.archived = true
    }),
    deleteSession: vi.fn(async (sessionId) => {
      sessions.delete(sessionId)
    }),
    renameSession: vi.fn((sessionId, title) => {
      const session = sessions.get(sessionId)
      if (session) session.title = title ?? ''
    }),
    countBotWorkSessions: () => 0,
    isBotMainNonEmpty: (sessionId) => sessions.get(sessionId)?.nonEmpty ?? false,
    hasActiveMainSession: (sessionId, botId) => {
      const session = sessions.get(sessionId)
      return session !== undefined && session.botId === botId && !session.archived
    },
    botMainSessions: (botId) =>
      [...sessions.entries()]
        .filter(([, session]) => session.botId === botId)
        .map(([id, session]) => ({
          id,
          title: session.title,
          archivedAt: session.archived ? 1 : null,
          createdAt: session.createdAt,
          updatedAt: session.createdAt,
          nonEmpty: session.nonEmpty,
        })),
    chatSessionState: (sessionId, botId) => {
      const session = sessions.get(sessionId)
      if (!session || session.botId !== botId) return 'missing'
      return session.archived ? 'archived' : 'active'
    },
    sessionTitle: (sessionId) => sessions.get(sessionId)?.title ?? null,
    isSessionRunning: () => false,
    upsertReceiptJob: vi.fn((sessionId, _botId, entry) => {
      dispatchCards.push({ sessionId, requestId: entry.requestId, status: entry.status })
    }),
    addHandoffEntry: () => null,
    updateHandoffEntry: () => {},
  }

  const managers: BotManager[] = []

  function makeManager(extraDeps?: Partial<BotManagerDeps>): BotManager {
    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      homeDir: tmpDir,
      hostName: () => 'Test Mac',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [],
      sessions: bridge,
      emit: () => {},
      log: () => {},
      reportDebounceMs: 5,
      channelPlugins: {
        installedChannels: () => [telegramChannel],
        deliver: async () => {},
        hook: async () => [{ ok: true, identity: { id: '111', label: 'Bot B' } }],
      },
      ...extraDeps,
    })
    managers.push(manager)
    return manager
  }

  return {
    bridge,
    sessions,
    createdMain,
    sentMessages,
    notices,
    workReports,
    dispatchCards,
    setFailNextCreateMain: (v: boolean) => {
      failNextCreateMain = v
    },
    makeManager,
    disposeAll: async () => {
      for (const manager of managers.splice(0)) await manager.dispose()
    },
  }
}

describe('BotManager openSiblingChat (open_bot_chat)', () => {
  let tmpDir: string
  let h: ReturnType<typeof createHarness>

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-open-sibling-'))
    h = createHarness(tmpDir)
  })

  afterEach(async () => {
    await h.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('creates a sibling bot_main chat with start_turn: false reusing + path, seeding notice and context preamble across reloads', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Ops Bot',
      handle: 'ops',
      agentId: 'claude-code',
      roleMarkdown: '# Ops Bot\nKeep deploys healthy.',
      grants: [
        {
          kind: 'project',
          hostId: null,
          path: '/Users/dev/app',
          name: 'app',
          level: 'commands',
        },
      ],
    })
    const { sessionId: mainSessionId } = await manager.sendMain({
      botId: bot.id,
      text: 'Let us split release prep into its own thread.',
    })
    const sentBefore = h.sentMessages.length

    expect(manager.canOpenSiblingChat(mainSessionId)).toBe(true)

    const result = await manager.openSiblingChat({
      callerSessionId: mainSessionId,
      title: 'Release prep v2.1',
      brief: 'Track v2.1 rollout checklist and canary metrics.',
      startTurn: false,
    })

    expect(result).toMatchObject({
      botId: bot.id,
      title: 'Release prep v2.1',
      started: false,
    })
    expect(result.sessionId).not.toBe(mainSessionId)
    // No agent turn was burned when startTurn is false.
    expect(h.sentMessages.length).toBe(sentBefore)

    // Exact `+` path metadata: manual title (no autoTitle overwrite), same workspace, personal chat level, not outside.
    const createdMeta = h.createdMain.find((item) => item.sessionId === result.sessionId)
    const mainMeta = h.createdMain.find((item) => item.sessionId === mainSessionId)
    expect(createdMeta).toBeDefined()
    expect(createdMeta?.chatId).toBe(result.chatId)
    expect(createdMeta?.workspaceDir).toBe(mainMeta?.workspaceDir)
    expect(createdMeta?.title).toBe('Release prep v2.1')
    expect(createdMeta?.autoTitle).toBeUndefined()
    expect(createdMeta?.outside).toBeUndefined()
    expect(createdMeta?.level).toBe(mainMeta?.level)
    expect(createdMeta?.inheritAgentMode).toBe(mainMeta?.inheritAgentMode)

    const updatedBot = await manager.get(bot.id)
    const siblingChat = botChatOfSession(updatedBot, result.sessionId)
    expect(siblingChat).toMatchObject({
      id: result.chatId,
      kind: 'user',
      title: 'Release prep v2.1',
      titleManuallySet: true,
      archived: false,
    })

    // Visible handoff notice seeded in the new sibling chat without waking the agent.
    expect(h.notices).toContainEqual(
      expect.objectContaining({
        sessionId: result.sessionId,
        severity: 'info',
        description: 'Track v2.1 rollout checklist and canary metrics.',
      }),
    )

    // Preamble includes the Bot's shared ROLE.md AND the seeded handoff brief.
    const preamble = await manager.mainContextPreamble(bot.id, result.sessionId)
    expect(preamble).toContain('Keep deploys healthy.')
    expect(preamble).toContain('Handoff brief from sibling chat')
    expect(preamble).toContain('Track v2.1 rollout checklist and canary metrics.')

    // Persists across BotManager reload.
    await manager.dispose()
    const reloaded = h.makeManager()
    const reloadedPreamble = await reloaded.mainContextPreamble(bot.id, result.sessionId)
    expect(reloadedPreamble).toContain('Track v2.1 rollout checklist and canary metrics.')
  })

  it('starts the first turn when start_turn: true and blocks recursive open_bot_chat until that opening turn ends', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev Bot',
      handle: 'dev',
      agentId: 'claude-code',
      roleMarkdown: '# Dev Bot',
    })
    const { sessionId: mainSessionId } = await manager.sendMain({
      botId: bot.id,
      text: 'Split CI debugging into a sibling chat and start immediately.',
    })

    const result = await manager.openSiblingChat({
      callerSessionId: mainSessionId,
      title: 'CI failure triage',
      brief: 'Inspect the failing macOS test logs and summarize the root cause.',
      startTurn: true,
    })

    expect(result.started).toBe(true)
    const openingSend = h.sentMessages.find((item) => item.sessionId === result.sessionId)
    expect(openingSend).toBeDefined()
    expect(openingSend?.text).toBe(
      'Inspect the failing macOS test logs and summarize the root cause.',
    )
    // Sent with `from` and `report: false` so SessionManager marks userTurn=false and never reports back.
    expect(openingSend?.options?.from).toMatchObject({
      sessionId: mainSessionId,
      report: false,
    })

    // Anti-recursion: during its auto-started opening turn, the sibling chat CANNOT call open_bot_chat again.
    expect(manager.isSiblingOpeningTurn(result.sessionId)).toBe(true)
    expect(manager.canOpenSiblingChat(result.sessionId)).toBe(false)
    await expect(
      manager.openSiblingChat({
        callerSessionId: result.sessionId,
        title: 'Recursive loop',
        brief: 'Must be blocked',
      }),
    ).rejects.toThrow(/only allowed during a user-initiated turn/i)

    // Once the auto-started opening turn finishes, the user's later turn in that sibling chat is allowed.
    await manager.onLocalSessionUpdate({
      sessionId: result.sessionId,
      status: 'ready',
      permissionCount: 0,
    })
    expect(manager.isSiblingOpeningTurn(result.sessionId)).toBe(false)
    expect(manager.canOpenSiblingChat(result.sessionId)).toBe(true)
  })

  it('routes future bot_work dispatched from the new sibling chat back to that sibling chat, never the original main chat', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Build Bot',
      handle: 'build',
      agentId: 'claude-code',
      grants: [
        {
          kind: 'project',
          hostId: null,
          path: '/Users/dev/app',
          name: 'app',
          level: 'commands',
        },
      ],
    })
    const { sessionId: mainSessionId } = await manager.sendMain({
      botId: bot.id,
      text: 'Open a sibling thread for release checks.',
    })
    const sibling = await manager.openSiblingChat({
      callerSessionId: mainSessionId,
      title: 'Release checks',
      brief: 'Run smoke checks for app.',
      startTurn: false,
    })

    const request = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      title: 'Smoke test',
      prompt: 'Run smoke tests in app.',
      projectPath: '/Users/dev/app',
      source: { kind: 'main', sessionId: sibling.sessionId },
    })

    const storedBot = await manager.get(bot.id)
    expect(botRequestChatSession(storedBot, request)).toBe(sibling.sessionId)
    expect(request.source).toEqual({ kind: 'main', sessionId: sibling.sessionId })

    const sentBeforeReport = h.sentMessages.length
    // Complete the work session and wait for debounced report delivery.
    await manager.onLocalSessionUpdate({
      sessionId: request.sessionId!,
      status: 'running',
      permissionCount: 0,
    })
    await manager.onLocalSessionUpdate({
      sessionId: request.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await new Promise((resolve) => setTimeout(resolve, 40))

    const reportMessages = h.sentMessages.slice(sentBeforeReport)
    expect(
      reportMessages.some((m) => m.sessionId === sibling.sessionId && m.options?.kettu === true),
    ).toBe(true)
    expect(reportMessages.some((m) => m.sessionId === mainSessionId)).toBe(false)
  })

  it('rejects bot_work, non-Bot/routine, archived chat, handoff_to_bot turn, and external channel DM & group chats', async () => {
    const manager = h.makeManager()
    const botA = await manager.create({
      name: 'Bot A',
      handle: 'bota',
      agentId: 'claude-code',
      grants: [
        {
          kind: 'project',
          hostId: null,
          path: '/Users/dev/app',
          name: 'app',
          level: 'commands',
        },
      ],
    })
    const botB = await manager.create({
      name: 'Bot B',
      handle: 'botb',
      agentId: 'claude-code',
    })

    const { sessionId: mainA } = await manager.sendMain({ botId: botA.id, text: 'Hello' })
    const { sessionId: mainB } = await manager.sendMain({ botId: botB.id, text: 'Hello B' })

    // 1. Non-Bot / routine / unknown session
    expect(manager.canOpenSiblingChat('routine-session-1')).toBe(false)
    expect(manager.canOpenSiblingChat('user-session-1')).toBe(false)
    await expect(
      manager.openSiblingChat({
        callerSessionId: 'routine-session-1',
        title: 'Nope',
        brief: 'Not a Bot chat',
      }),
    ).rejects.toThrow(/only allowed during a user-initiated turn/i)

    // 2. bot_work session (both main-dispatched and webhook-triggered)
    const work = await manager.dispatch({
      botId: botA.id,
      targetHostId: null,
      title: 'Work task',
      prompt: 'Do work',
      projectPath: '/Users/dev/app',
      source: { kind: 'main', sessionId: mainA },
    })
    expect(manager.canOpenSiblingChat(work.sessionId!)).toBe(false)
    const webhookWork = await manager.dispatch({
      botId: botA.id,
      targetHostId: null,
      title: 'Webhook task',
      prompt: 'Handle CI webhook',
      projectPath: '/Users/dev/app',
      source: { kind: 'webhook' },
    })
    expect(manager.canOpenSiblingChat(webhookWork.sessionId!)).toBe(false)

    // 3a. Agent-initiated handoff_to_bot runs in an isolated handoff work session -> blocked.
    const peerHandoff = await manager.handoff({
      botId: botB.id,
      sessionId: mainA,
      text: 'Please handle this peer ticket.',
    })
    expect(peerHandoff.botSessionId).toBeTruthy()
    expect(manager.canOpenSiblingChat(peerHandoff.botSessionId!)).toBe(false)

    // 3b. Main-chat handoff turn on Bot B's main chat -> blocked while answering handoff.
    const mainHandoff = await manager.handoff({
      botId: botB.id,
      sessionId: mainA,
      text: 'Please handle this main-chat handoff.',
      byUser: true,
    })
    expect(mainHandoff.botSessionId).toBe(mainB)
    expect(manager.isHandoffMainTurn(mainB)).toBe(true)
    expect(manager.canOpenSiblingChat(mainB)).toBe(false)
    // Once the handoff turn finishes, normal user turns on mainB are eligible again.
    await manager.onLocalSessionUpdate({
      sessionId: mainB,
      status: 'ready',
      permissionCount: 0,
    })
    expect(manager.isHandoffMainTurn(mainB)).toBe(false)
    expect(manager.canOpenSiblingChat(mainB)).toBe(true)

    // 4. External channel DM & Group chats (both kind === 'channel' must be rejected!)
    await manager.connectChannel(botB.id, TG_KEY, { botToken: '111:aaa' })
    const conn = manager.channels
      .listChannels()
      .find((c) => c.channelKey === TG_KEY)!
      .connections!.find((c) => c.botId === botB.id)!
    const { code } = manager.channels.startPairing(TG_KEY, botB.id)
    await manager.channels.handlePluginInbound(TG_PLUGIN, {
      channel: 'telegram',
      connection: conn.id,
      dedupId: 'pair-1',
      chatId: 'dm-1',
      senderId: 'owner-1',
      senderLabel: 'Owner',
      isDirect: true,
      text: `/pair ${code}`,
    })
    await manager.channels.handlePluginInbound(TG_PLUGIN, {
      channel: 'telegram',
      connection: conn.id,
      dedupId: 'm-dm-1',
      chatId: 'dm-1',
      senderId: 'owner-1',
      senderLabel: 'Owner',
      isDirect: true,
      messageId: 'msg-dm-1',
      text: 'DM from Telegram',
    })
    await manager.channels.handlePluginInbound(TG_PLUGIN, {
      channel: 'telegram',
      connection: conn.id,
      dedupId: 'm-grp-1',
      chatId: 'grp-1',
      chatTitle: 'Team Group',
      senderId: 'owner-1',
      senderLabel: 'Owner',
      isDirect: false,
      mentioned: true,
      messageId: 'msg-grp-1',
      text: 'Group message from Telegram',
    })
    await manager.answerChannelGroup(botB.id, TG_KEY, 'grp-1', true)

    const chatsB = botChats(await manager.get(botB.id))
    const dmChat = chatsB.find((c) => c.kind === 'channel' && c.channel?.direct === true)
    const groupChat = chatsB.find((c) => c.kind === 'channel' && c.channel?.direct !== true)
    expect(dmChat?.sessionId).toBeTruthy()
    expect(groupChat?.sessionId).toBeTruthy()
    expect(manager.canOpenSiblingChat(dmChat!.sessionId!)).toBe(false)
    expect(manager.canOpenSiblingChat(groupChat!.sessionId!)).toBe(false)

    // 5. Archived sibling chat cannot open further sibling chats.
    const sibling = await manager.openSiblingChat({
      callerSessionId: mainA,
      title: 'Archive test',
      brief: 'Will be archived',
    })
    await manager.sendChat({ botId: botA.id, chatId: sibling.chatId, text: 'Make non-empty' })
    await manager.archiveChat(botA.id, sibling.chatId)
    expect(manager.canOpenSiblingChat(sibling.sessionId)).toBe(false)
  })

  it('rolls back the chat entry if createMainSession fails', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Rollback Bot',
      handle: 'rollback',
      agentId: 'claude-code',
    })
    const { sessionId: mainSessionId } = await manager.sendMain({ botId: bot.id, text: 'Hi' })
    const chatsBefore = botChats(await manager.get(bot.id)).length

    h.setFailNextCreateMain(true)
    await expect(
      manager.openSiblingChat({
        callerSessionId: mainSessionId,
        title: 'Should roll back',
        brief: 'Brief',
      }),
    ).rejects.toThrow(/simulated createMainSession failure/)

    expect(botChats(await manager.get(bot.id)).length).toBe(chatsBefore)
  })
})

describe('SessionManager.isUserBotMainTurn', () => {
  function check(liveEntry: {
    userTurn: boolean
    channelTurn: boolean
    origin: string
    sourceKind?: 'channel' | 'webhook'
  }): boolean {
    const fake = {
      live: new Map([
        [
          'sess-1',
          {
            userTurn: liveEntry.userTurn,
            channelTurn: liveEntry.channelTurn,
            record: {
              origin: liveEntry.origin,
              ...(liveEntry.sourceKind ? { bot: { sourceKind: liveEntry.sourceKind } } : {}),
            },
          },
        ],
      ]),
    }
    return SessionManager.prototype.isUserBotMainTurn.call(fake, 'sess-1')
  }

  it('allows only personal bot_main turns initiated directly by the user', () => {
    expect(check({ userTurn: true, channelTurn: false, origin: 'bot_main' })).toBe(true)

    // Blocked: external channel DM (channelTurn: true even when sourceKind is not 'channel')
    expect(check({ userTurn: true, channelTurn: true, origin: 'bot_main' })).toBe(false)
    // Blocked: external channel group (sourceKind: 'channel')
    expect(
      check({ userTurn: true, channelTurn: false, origin: 'bot_main', sourceKind: 'channel' }),
    ).toBe(false)
    // Blocked: auto-started / from / kettu / handoff / webhook turns (userTurn: false)
    expect(check({ userTurn: false, channelTurn: false, origin: 'bot_main' })).toBe(false)
    expect(
      check({ userTurn: false, channelTurn: false, origin: 'bot_main', sourceKind: 'webhook' }),
    ).toBe(false)
    // Blocked: non-bot_main origins (user, bot_work, routine, task, subagent)
    for (const origin of ['user', 'bot_work', 'routine', 'task', 'subagent']) {
      expect(check({ userTurn: true, channelTurn: false, origin })).toBe(false)
    }
  })
})

describe('BotManager.update agent switching model/effort preservation', () => {
  let tmpDir: string
  let h: ReturnType<typeof createHarness>

  function makeAgentStatus(id: AgentId, name: string): AgentStatus {
    return {
      id,
      name,
      harnessId: id.includes('~') ? id.slice(0, id.indexOf('~')) : id,
      installed: true,
      registered: true,
      disabled: false,
      capabilities: { mcpHttp: true },
    } as unknown as AgentStatus
  }

  function makeOptions(
    agentId: AgentId,
    models: string[],
    levels: Record<string, string[]>,
    noLevels?: string[],
  ): AgentOptions {
    const firstModel = models[0] ?? 'default'
    const firstLevels = levels[firstModel]
    return {
      agentId,
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: firstModel,
          choices: models.map((value) => ({ value, name: value })),
        },
        ...(firstLevels
          ? [
              {
                id: 'thought_level',
                name: 'Effort',
                category: 'thought_level' as const,
                type: 'select' as const,
                value: firstLevels[0]!,
                choices: firstLevels.map((value) => ({ value, name: value })),
              },
            ]
          : []),
      ],
      levels: Object.fromEntries(
        Object.entries(levels).map(([model, values]) => [
          model,
          {
            id: 'thought_level',
            name: 'Effort',
            category: 'thought_level' as const,
            type: 'select' as const,
            value: values[0]!,
            choices: values.map((value) => ({ value, name: value })),
          },
        ]),
      ),
      ...(noLevels ? { noLevels } : {}),
      remembered: {},
      observedAt: 1,
    }
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-switch-test-'))
    h = createHarness(tmpDir)
  })

  afterEach(async () => {
    await h.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('preserves compatible model and effort on same-harness account switch and clears on explicit null or cross-harness switch', async () => {
    const optionsByAgent = new Map<AgentId, AgentOptions>([
      [
        'antigravity~account-a',
        makeOptions('antigravity~account-a', ['gemini-4-neon', 'legacy-only'], {
          'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
          'legacy-only': ['low', 'high'],
        }),
      ],
      [
        'antigravity~account-b',
        makeOptions(
          'antigravity~account-b',
          ['gemini-4-neon', 'flash-lite'],
          {
            'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
          },
          ['flash-lite'],
        ),
      ],
      [
        'antigravity~account-c',
        makeOptions('antigravity~account-c', ['gemini-4-neon'], {
          'gemini-4-neon': ['low', 'medium', 'high'],
        }),
      ],
      [
        'codex',
        makeOptions('codex', ['gpt-5.4'], {
          'gpt-5.4': ['low', 'medium', 'high', 'xhigh'],
        }),
      ],
    ])
    const providerBindings = new Map<AgentId, string[]>([
      ['antigravity~account-a', ['proxy-1']],
      ['antigravity~account-b', ['proxy-1']],
      ['antigravity~account-c', []],
    ])
    const manager = h.makeManager({
      agents: () => [
        makeAgentStatus('antigravity', 'Antigravity'),
        makeAgentStatus('antigravity~account-a', 'Antigravity A'),
        makeAgentStatus('antigravity~account-b', 'Antigravity B'),
        makeAgentStatus('antigravity~account-c', 'Antigravity C'),
        makeAgentStatus('antigravity~uncached', 'Antigravity Uncached'),
        makeAgentStatus('codex', 'Codex'),
      ],
      agentOptions: (agentId) => optionsByAgent.get(agentId) ?? null,
      hasProviderBinding: (agentId, providerId) =>
        (providerBindings.get(agentId) ?? []).includes(providerId),
    })

    const bot = await manager.create({
      name: 'Quota Bot',
      handle: 'quota',
      agentId: 'antigravity~account-a',
      model: 'gemini-4-neon',
      effort: 'xhigh',
    })

    // 1. Same-harness switch with compatible model + effort preserves both.
    const switchedSame = await manager.update(bot.id, { agentId: 'antigravity~account-b' })
    expect(switchedSame.agentId).toBe('antigravity~account-b')
    expect(switchedSame.model).toBe('gemini-4-neon')
    expect(switchedSame.effort).toBe('xhigh')

    // 2. Same-harness switch to an account without cached options yet preserves both.
    const switchedUncached = await manager.update(bot.id, { agentId: 'antigravity~uncached' })
    expect(switchedUncached.agentId).toBe('antigravity~uncached')
    expect(switchedUncached.model).toBe('gemini-4-neon')
    expect(switchedUncached.effort).toBe('xhigh')

    // 3. Same-harness switch when model is compatible but effort is unsupported preserves model and clears effort.
    const switchedLowerEffort = await manager.update(bot.id, { agentId: 'antigravity~account-c' })
    expect(switchedLowerEffort.agentId).toBe('antigravity~account-c')
    expect(switchedLowerEffort.model).toBe('gemini-4-neon')
    expect(switchedLowerEffort.effort).toBeNull()

    // 4. Same-harness switch when model itself is unsupported on target clears both model and effort.
    await manager.update(bot.id, {
      agentId: 'antigravity~account-a',
      model: 'legacy-only',
      effort: 'high',
    })
    const switchedUnsupportedModel = await manager.update(bot.id, {
      agentId: 'antigravity~account-b',
    })
    expect(switchedUnsupportedModel.agentId).toBe('antigravity~account-b')
    expect(switchedUnsupportedModel.model).toBeNull()
    expect(switchedUnsupportedModel.effort).toBeNull()

    // 5. Same-harness switch when target marks the model in noLevels keeps model and clears effort.
    await manager.update(bot.id, {
      agentId: 'antigravity~account-a',
      model: 'flash-lite',
      effort: 'high',
    })
    const switchedNoLevels = await manager.update(bot.id, { agentId: 'antigravity~account-b' })
    expect(switchedNoLevels.model).toBe('flash-lite')
    expect(switchedNoLevels.effort).toBeNull()

    // 6. Explicit null still clears model/effort on same-harness switch.
    await manager.update(bot.id, {
      agentId: 'antigravity~account-a',
      model: 'gemini-4-neon',
      effort: 'xhigh',
    })
    const clearedEffort = await manager.update(bot.id, {
      agentId: 'antigravity~account-b',
      effort: null,
    })
    expect(clearedEffort.model).toBe('gemini-4-neon')
    expect(clearedEffort.effort).toBeNull()

    const clearedModel = await manager.update(bot.id, {
      agentId: 'antigravity~account-a',
      model: null,
      effort: 'high',
    })
    expect(clearedModel.model).toBeNull()
    expect(clearedModel.effort).toBe('high')

    // 7. Custom provider model follows target account provider binding on same-harness switch.
    await manager.update(bot.id, {
      agentId: 'antigravity~account-a',
      model: 'kettu-provider:proxy-1/custom-m',
      effort: 'high',
    })
    const providerKept = await manager.update(bot.id, { agentId: 'antigravity~account-b' })
    expect(providerKept.model).toBe('kettu-provider:proxy-1/custom-m')
    expect(providerKept.effort).toBe('high')
    const providerDropped = await manager.update(bot.id, { agentId: 'antigravity~account-c' })
    expect(providerDropped.model).toBeNull()
    expect(providerDropped.effort).toBeNull()

    // 8. Cross-harness switch still clears omitted model and effort to null.
    await manager.update(bot.id, {
      agentId: 'antigravity~account-a',
      model: 'gemini-4-neon',
      effort: 'xhigh',
    })
    const switchedCrossHarness = await manager.update(bot.id, { agentId: 'codex' })
    expect(switchedCrossHarness.agentId).toBe('codex')
    expect(switchedCrossHarness.model).toBeNull()
    expect(switchedCrossHarness.effort).toBeNull()

    // 9. Cross-harness switch with explicit model/effort keeps explicit values.
    const switchedCrossExplicit = await manager.update(bot.id, {
      agentId: 'antigravity~account-b',
      model: 'gemini-4-neon',
      effort: 'high',
    })
    expect(switchedCrossExplicit.agentId).toBe('antigravity~account-b')
    expect(switchedCrossExplicit.model).toBe('gemini-4-neon')
    expect(switchedCrossExplicit.effort).toBe('high')
  })
})

describe('BotManager retry_of on work that has not ended (#9777)', () => {
  let tmpDir = ''
  let h: ReturnType<typeof createHarness>

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-replaced-'))
    h = createHarness(tmpDir)
  })

  afterEach(async () => {
    await h.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  const app = { targetHostId: null, projectPath: '/Users/dev/app' }

  async function writerAndQueued() {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Retry Bot',
      handle: 'retry',
      agentId: 'claude-code',
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', name: 'app', level: 'commands' },
      ],
    })
    const writer = await manager.dispatch({ botId: bot.id, title: 'A', prompt: 'A', ...app })
    expect(writer.status).toBe('running')
    const queued = await manager.dispatch({ botId: bot.id, title: 'B', prompt: 'B', ...app })
    expect(queued.status).toBe('queued')
    const find = async (id: string, from = manager): Promise<BotRequest> =>
      (await from.workOf(bot.id)).find((request) => request.id === id)!
    return { manager, bot, writer, queued, find }
  }

  function finish(manager: BotManager, request: BotRequest) {
    return manager.onLocalSessionUpdate({
      sessionId: request.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: Date.now(),
      lastTurnReason: 'end_turn',
    })
  }

  it('cancels queued work in the step that replaces it, so the write lock never starts it', async () => {
    const { manager, bot, writer, queued, find } = await writerAndQueued()

    const next = await manager.dispatch({
      botId: bot.id,
      title: 'C',
      prompt: 'C',
      retryOf: queued.id,
      ...app,
    })
    expect(next.status).toBe('queued')
    expect(await find(queued.id)).toMatchObject({ status: 'cancelled', supersededBy: next.id })

    await finish(manager, writer)
    await vi.waitFor(async () => expect((await find(next.id)).status).toBe('running'))
    const replaced = await find(queued.id)
    expect(replaced.status).toBe('cancelled')
    expect(replaced.sessionId).toBeNull()
  })

  it('refuses to replace running work and names its session, until that has ended', async () => {
    const { manager, bot, writer, queued, find } = await writerAndQueued()
    await finish(manager, writer)
    await vi.waitFor(async () => expect((await find(queued.id)).status).toBe('running'))
    const running = await find(queued.id)
    const retry = { botId: bot.id, title: 'C', prompt: 'C', retryOf: queued.id, ...app }

    const before = (await manager.workOf(bot.id)).length
    await expect(manager.dispatch(retry)).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringContaining(running.sessionId!),
    })
    expect(await manager.workOf(bot.id)).toHaveLength(before)
    expect((await find(queued.id)).supersededBy).toBeUndefined()

    await finish(manager, running)
    const next = await manager.dispatch(retry)
    expect(next.status).toBe('running')
    expect((await find(queued.id)).supersededBy).toBe(next.id)
  })

  it('never starts replaced work an earlier version stored as queued', async () => {
    const { manager, bot, writer, queued } = await writerAndQueued()
    const next = await manager.dispatch({ botId: bot.id, title: 'C', prompt: 'C', ...app })
    type Internal = { requests: Map<string, BotRequest> }
    const stored = (manager as unknown as Internal).requests.get(queued.id)!
    stored.supersededBy = next.id
    await finish(manager, writer)
    await manager.dispose()

    const reloaded = h.makeManager()
    await reloaded.load()
    await vi.waitFor(async () => {
      const work = await reloaded.workOf(bot.id)
      expect(work.find((request) => request.id === queued.id)).toMatchObject({
        status: 'cancelled',
        sessionId: null,
      })
    })
  })
})

describe('BotManager circular dependency protection for retry_of + after (#6335)', () => {
  let tmpDir = ''
  let h: ReturnType<typeof createHarness>

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-cycle-'))
    h = createHarness(tmpDir)
  })

  afterEach(async () => {
    await h.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  async function createBot(manager: BotManager) {
    return manager.create({
      name: 'Cycle Bot',
      handle: 'cycle',
      agentId: 'claude-code',
      grants: [
        {
          kind: 'project',
          hostId: null,
          path: '/Users/dev/app',
          name: 'app',
          level: 'commands',
        },
        {
          kind: 'project',
          hostId: null,
          path: '/Users/dev/api',
          name: 'api',
          level: 'commands',
        },
      ],
    })
  }

  it('rejects direct self-dependencies, older superseded attempts, and transitive cycles across project and workspace dispatch without mutating state', async () => {
    const manager = h.makeManager()
    const bot = await createBot(manager)

    for (const mode of ['project', 'workspace'] as const) {
      const target =
        mode === 'project'
          ? { targetHostId: null, projectPath: '/Users/dev/app' }
          : { targetHostId: null, projectPath: '', workspace: true as const }

      const a0 = await manager.dispatch({
        botId: bot.id,
        title: `${mode}-A0`,
        prompt: 'task A0',
        ...target,
      })
      expect(a0.status).toBe('running')

      // 1. Direct self-dependency { retryOf: A0, after: A0 }.
      const countBeforeDirect = (await manager.workOf(bot.id)).length
      await expect(
        manager.dispatch({
          botId: bot.id,
          title: `${mode}-self`,
          prompt: 'self cycle',
          retryOf: a0.id,
          after: a0.id,
          ...target,
        }),
      ).rejects.toThrow(/Circular dependency/i)
      const afterDirect = await manager.workOf(bot.id)
      expect(afterDirect).toHaveLength(countBeforeDirect)
      expect(afterDirect.find((r) => r.id === a0.id)?.supersededBy).toBeUndefined()

      await manager.onLocalSessionUpdate({
        sessionId: a0.sessionId!,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: Date.now(),
        lastTurnReason: 'end_turn',
      })
      // 2. Older superseded attempts of the same logical task (A0 -> A1).
      const a1 = await manager.dispatch({
        botId: bot.id,
        title: `${mode}-A1`,
        prompt: 'task A1',
        retryOf: a0.id,
        ...target,
      })
      expect(['running', 'queued']).toContain(a1.status)
      expect((await manager.workOf(bot.id)).find((r) => r.id === a0.id)?.supersededBy).toBe(a1.id)

      const countBeforeSuperseded = (await manager.workOf(bot.id)).length
      for (const pair of [
        { retryOf: a1.id, after: a0.id },
        { retryOf: a0.id, after: a1.id },
        { retryOf: a0.id, after: a0.id },
      ]) {
        await expect(
          manager.dispatch({
            botId: bot.id,
            title: `${mode}-superseded-cycle`,
            prompt: 'cycle on superseded attempt',
            ...pair,
            ...target,
          }),
        ).rejects.toThrow(/Circular dependency/i)
      }
      const afterSuperseded = await manager.workOf(bot.id)
      expect(afterSuperseded).toHaveLength(countBeforeSuperseded)
      expect(afterSuperseded.find((r) => r.id === a0.id)?.supersededBy).toBe(a1.id)
      expect(afterSuperseded.find((r) => r.id === a1.id)?.supersededBy).toBeUndefined()

      // 3. 2-node and 3-node transitive cycles (including waiting on older attempt A0).
      const b = await manager.dispatch({
        botId: bot.id,
        title: `${mode}-B`,
        prompt: 'task B after A0',
        after: a0.id,
        ...target,
      })
      expect(b.status).toBe('queued')
      expect(b.waitsFor).toBe(a1.id)

      const c = await manager.dispatch({
        botId: bot.id,
        title: `${mode}-C`,
        prompt: 'task C after B',
        after: b.id,
        ...target,
      })
      expect(c.status).toBe('queued')
      expect(c.waitsFor).toBe(b.id)

      const countBeforeTransitive = (await manager.workOf(bot.id)).length
      // 2-node cycle: retryOf A1, after B.
      await expect(
        manager.dispatch({
          botId: bot.id,
          title: `${mode}-cycle-2`,
          prompt: '2-node cycle',
          retryOf: a1.id,
          after: b.id,
          ...target,
        }),
      ).rejects.toThrow(/Circular dependency/i)
      // 3-node cycle through older attempt: retryOf A0, after C.
      await expect(
        manager.dispatch({
          botId: bot.id,
          title: `${mode}-cycle-3`,
          prompt: '3-node cycle',
          retryOf: a0.id,
          after: c.id,
          ...target,
        }),
      ).rejects.toThrow(/Circular dependency/i)

      const afterTransitive = await manager.workOf(bot.id)
      expect(afterTransitive).toHaveLength(countBeforeTransitive)
      expect(afterTransitive.find((r) => r.id === a1.id)?.supersededBy).toBeUndefined()
      expect(afterTransitive.find((r) => r.id === b.id)?.status).toBe('queued')
      expect(afterTransitive.find((r) => r.id === b.id)?.waitsFor).toBe(a1.id)
      expect(afterTransitive.find((r) => r.id === c.id)?.status).toBe('queued')
      expect(afterTransitive.find((r) => r.id === c.id)?.waitsFor).toBe(b.id)
    }
  })

  it('catches concurrent cross-dependent retry_of + after dispatches after async setup before committing', async () => {
    const manager = h.makeManager()
    const bot = await createBot(manager)

    const holder = await manager.dispatch({
      botId: bot.id,
      title: 'Holder',
      prompt: 'keeps A and B in line',
      targetHostId: null,
      projectPath: '',
      workspace: true,
    })
    const a = await manager.dispatch({
      botId: bot.id,
      title: 'Concurrent A',
      prompt: 'run A',
      after: holder.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
    })
    const b = await manager.dispatch({
      botId: bot.id,
      title: 'Concurrent B',
      prompt: 'run B',
      after: holder.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
    })

    type InternalStorage = {
      storage: { ensureWorkspace: (botId: string) => Promise<string> }
    }
    const storage = (manager as unknown as InternalStorage).storage
    const origEnsureWorkspace = storage.ensureWorkspace.bind(storage)
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let calls = 0
    const spy = vi.spyOn(storage, 'ensureWorkspace').mockImplementation(async (botId) => {
      const idx = ++calls
      if (idx === 1) await firstGate
      return await origEnsureWorkspace(botId)
    })

    try {
      // First dispatch pauses in ensureWorkspace; second dispatch commits B2 -> A first.
      const p1 = manager.dispatch({
        botId: bot.id,
        title: 'Retry A after B',
        prompt: 'retry A',
        retryOf: a.id,
        after: b.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
      })
      const p2 = manager.dispatch({
        botId: bot.id,
        title: 'Retry B after A',
        prompt: 'retry B',
        retryOf: b.id,
        after: a.id,
        targetHostId: null,
        projectPath: '',
        workspace: true,
      })

      const b2 = await p2
      expect(b2.status).toBe('queued')
      expect(b2.waitsFor).toBe(a.id)

      releaseFirst()
      await expect(p1).rejects.toThrow(/Circular dependency/i)

      const requests = await manager.workOf(bot.id)
      expect(requests.find((r) => r.id === a.id)?.supersededBy).toBeUndefined()
      expect(requests.find((r) => r.id === b.id)?.supersededBy).toBe(b2.id)
    } finally {
      spy.mockRestore()
    }
  })

  it('preserves valid retry_of + after across independent tasks, waitsForWriter locks, and fails persisted cycles on drain', async () => {
    const manager = h.makeManager({
      projects: () => [
        { path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 },
        { path: '/Users/dev/api', name: 'api', missing: false, lastOpenedAt: 2 },
      ],
    })
    const bot = await createBot(manager)

    // 1. Valid retry_of + after across independent tasks starts once awaited task delivers.
    const taskA = await manager.dispatch({
      botId: bot.id,
      title: 'Independent A',
      prompt: 'run A',
      targetHostId: null,
      projectPath: '/Users/dev/app',
    })
    const taskB = await manager.dispatch({
      botId: bot.id,
      title: 'Independent B',
      prompt: 'run B',
      targetHostId: null,
      projectPath: '/Users/dev/api',
    })
    expect(taskA.status).toBe('running')
    expect(taskB.status).toBe('running')
    expect(taskB.sessionId).toBeTruthy()

    // Deliver taskA first so the `/Users/dev/app` folder lock is free when retryA drains after taskB.
    await manager.onLocalSessionUpdate({
      sessionId: taskA.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: Date.now(),
      lastTurnReason: 'end_turn',
    })

    const retryA = await manager.dispatch({
      botId: bot.id,
      title: 'Retry A after B',
      prompt: 'retry A once B finishes',
      retryOf: taskA.id,
      after: taskB.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
    })
    expect(retryA.status).toBe('queued')
    expect(retryA.waitsFor).toBe(taskB.id)
    expect((await manager.workOf(bot.id)).find((r) => r.id === taskA.id)?.supersededBy).toBe(
      retryA.id,
    )

    // Deliver B -> retryA drains and starts automatically.
    await manager.onLocalSessionUpdate({
      sessionId: taskB.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: Date.now(),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(async () => {
      const updated = (await manager.workOf(bot.id)).find((r) => r.id === retryA.id)
      expect(updated?.status).toBe('running')
      expect(updated?.sessionId).toBeTruthy()
      expect(updated?.waitsFor).toBeUndefined()
    })

    // 2. Folder-lock waits (`waitsForWriter: true`) are not treated as logical `after` cycles.
    type InternalManager = {
      requests: Map<
        string,
        {
          id: string
          status: string
          waitsFor?: string
          waitsForWriter?: boolean
          supersededBy?: string
          error: string | null
        }
      >
      drainQueue: (botId: string) => Promise<void>
    }
    const internal = manager as unknown as InternalManager

    const writerA = await manager.dispatch({
      botId: bot.id,
      title: 'Writer A',
      prompt: 'write folder',
      targetHostId: null,
      projectPath: '',
      workspace: true,
    })
    const writerWaiter = await manager.dispatch({
      botId: bot.id,
      title: 'Writer Waiter B',
      prompt: 'wait on folder lock',
      targetHostId: null,
      projectPath: '',
      workspace: true,
    })
    await manager.onLocalSessionUpdate({
      sessionId: writerA.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: Date.now(),
      lastTurnReason: 'end_turn',
    })
    const waiterRec = internal.requests.get(writerWaiter.id)!
    waiterRec.status = 'queued'
    waiterRec.waitsFor = writerA.id
    waiterRec.waitsForWriter = true

    const retryWriterA = await manager.dispatch({
      botId: bot.id,
      title: 'Retry Writer A after Waiter B',
      prompt: 'valid retry after folder-lock waiter',
      retryOf: writerA.id,
      after: writerWaiter.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
    })
    expect(retryWriterA.status).toBe('queued')
    expect(retryWriterA.waitsFor).toBe(writerWaiter.id)

    // 3. Defensive cycle detection on queue drain fails already-persisted cyclic entries cleanly.
    const x = await manager.dispatch({
      botId: bot.id,
      title: 'Persisted Cycle X',
      prompt: 'x',
      targetHostId: null,
      projectPath: '',
      workspace: true,
    })
    const y = await manager.dispatch({
      botId: bot.id,
      title: 'Persisted Cycle Y',
      prompt: 'y',
      targetHostId: null,
      projectPath: '',
      workspace: true,
    })
    const xRec = internal.requests.get(x.id)!
    const yRec = internal.requests.get(y.id)!
    xRec.status = 'queued'
    xRec.waitsFor = y.id
    delete xRec.waitsForWriter
    yRec.status = 'queued'
    yRec.waitsFor = x.id
    delete yRec.waitsForWriter

    await internal.drainQueue(bot.id)
    expect(xRec.status).toBe('failed')
    expect(xRec.error).toMatch(/Circular dependency/i)
    expect(yRec.status).toBe('failed')
  })
})

describe('Bot persistence coalescing and terminal compaction (#6503)', () => {
  let tmpDir: string
  let h: ReturnType<typeof createHarness>

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-persist-'))
    h = createHarness(tmpDir)
  })

  afterEach(async () => {
    await h.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('coalesces concurrent persistRequests and persistHandoffs writes into one in-flight + one trailing write', async () => {
    const manager = h.makeManager()
    await manager.load()
    type InternalPersist = {
      storage: BotStorage
      requests: Map<string, BotRequest>
      persistRequests: () => Promise<void>
      persistHandoffs: () => Promise<void>
    }
    const internal = manager as unknown as InternalPersist
    const origSaveRequests = internal.storage.saveRequests.bind(internal.storage)
    const origSaveHandoffs = internal.storage.saveHandoffs.bind(internal.storage)

    let releaseFirstReq!: () => void
    const firstReqGate = new Promise<void>((resolve) => {
      releaseFirstReq = resolve
    })
    let reqWrites = 0
    const reqSpy = vi
      .spyOn(internal.storage, 'saveRequests')
      .mockImplementation(async (requests, pinned) => {
        reqWrites += 1
        if (reqWrites === 1) await firstReqGate
        return origSaveRequests(requests, pinned)
      })

    let releaseFirstHo!: () => void
    const firstHoGate = new Promise<void>((resolve) => {
      releaseFirstHo = resolve
    })
    let hoWrites = 0
    const hoSpy = vi
      .spyOn(internal.storage, 'saveHandoffs')
      .mockImplementation(async (handoffs, history) => {
        hoWrites += 1
        if (hoWrites === 1) await firstHoGate
        return origSaveHandoffs(handoffs, history)
      })

    try {
      // Trigger first request write so it enters the in-flight gate.
      const firstReq = internal.persistRequests()
      await vi.waitFor(() => expect(reqWrites).toBe(1))

      // Queue 8 rapid mutations while write #1 is in flight -> all share ONE trailing write.
      const burstReqs = Array.from({ length: 8 }, () => internal.persistRequests())
      releaseFirstReq()
      await Promise.all([firstReq, ...burstReqs])
      expect(reqWrites).toBe(2)

      // Same coalescing guarantee for persistHandoffs.
      const firstHo = internal.persistHandoffs()
      await vi.waitFor(() => expect(hoWrites).toBe(1))
      const burstHos = Array.from({ length: 8 }, () => internal.persistHandoffs())
      releaseFirstHo()
      await Promise.all([firstHo, ...burstHos])
      expect(hoWrites).toBe(2)
    } finally {
      reqSpy.mockRestore()
      hoSpy.mockRestore()
    }
  })

  it('keeps every text whole, trimming settled ones only in the file for older versions', async () => {
    const storage = new BotStorage(tmpDir, () => {})
    const bigPrompt = 'P'.repeat(5_000)
    const bigSummary = 'S'.repeat(3_000)
    const bigError = 'E'.repeat(3_000)
    const bigAsked = 'A'.repeat(1_500)
    const base = (id: string, overrides: Partial<BotRequest>): BotRequest => ({
      id,
      botId: 'bot-persist1',
      title: id,
      prompt: bigPrompt,
      source: { kind: 'channel', asked: bigAsked },
      targetHostId: null,
      targetHostName: 'Test Mac',
      targetPlatform: 'darwin',
      projectPath: '/Users/dev/app',
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'edit', web: true },
      worktree: false,
      branch: null,
      sessionId: `sess-${id}`,
      status: 'delivered',
      summary: bigSummary,
      error: bigError,
      dedupKey: null,
      createdAt: 1_000,
      updatedAt: 2_000,
      startedAt: 1_100,
      endedAt: 2_000,
      archivedAt: null,
      ...overrides,
    })

    const records: BotRequest[] = [
      base('req-running', { status: 'running', endedAt: null }),
      base('req-queued', { status: 'queued', startedAt: null, endedAt: null }),
      base('req-failed-retryable', { status: 'failed' }),
      base('req-expired-retryable', { status: 'expired' }),
      base('req-cancelled-unarchived', { status: 'cancelled', archivedAt: null }),
      base('req-cancelled-archived', { status: 'cancelled', archivedAt: 2_500 }),
      base('req-failed-superseded', { status: 'failed', supersededBy: 'req-running' }),
      base('req-delivered', { status: 'delivered' }),
      base('req-delivered-pinned', { status: 'delivered' }),
    ]

    await storage.saveRequests(records)
    await storage.leaveForOlder([], records, new Set(['req-delivered-pinned']))
    await storage.close()

    // Raw JSON must be compact (no 2-space pretty-printing).
    const raw = await readFile(path.join(tmpDir, 'state', 'bots-requests.json'), 'utf8')
    expect(raw.includes('\n  ')).toBe(false)

    // In-memory request objects must never be mutated by what is written.
    for (const r of records) {
      expect(r.prompt.length).toBe(5_000)
      expect(r.summary?.length).toBe(3_000)
    }

    const loaded = new Map(
      (JSON.parse(raw) as { requests: BotRequest[] }).requests.map((r) => [r.id, r]),
    )

    // Active, queued, pinned, and retryable records keep full prompts.
    for (const id of [
      'req-running',
      'req-queued',
      'req-failed-retryable',
      'req-expired-retryable',
      'req-cancelled-unarchived',
      'req-delivered-pinned',
    ]) {
      expect(loaded.get(id)?.prompt).toBe(bigPrompt)
    }
    // Pinned handoff records also preserve full summary.
    expect(loaded.get('req-delivered-pinned')?.summary).toBe(bigSummary)

    // Non-retryable terminal records trim prompt, summary, error, and source.asked.
    for (const id of ['req-delivered', 'req-failed-superseded', 'req-cancelled-archived']) {
      const item = loaded.get(id)!
      expect(item.prompt.length).toBe(STORED_TERMINAL_PROMPT_CHARS)
      expect(item.prompt.endsWith('…')).toBe(true)
      expect(item.summary?.length).toBe(STORED_TERMINAL_SUMMARY_CHARS)
      expect(item.error?.length).toBe(STORED_TERMINAL_ERROR_CHARS)
      expect(item.source.asked?.length).toBe(STORED_TERMINAL_ASKED_CHARS)
    }

    // Retryable terminal records keep full prompt/asked while capping display-only summary/error.
    expect(loaded.get('req-failed-retryable')?.source.asked).toBe(bigAsked)
    expect(loaded.get('req-failed-retryable')?.summary?.length).toBe(STORED_TERMINAL_SUMMARY_CHARS)
    expect(loaded.get('req-failed-retryable')?.error?.length).toBe(STORED_TERMINAL_ERROR_CHARS)

    // The next start reads the file back and keeps the whole texts, even of one changed since.
    const changed = (JSON.parse(raw) as { requests: BotRequest[] }).requests.map((r) =>
      r.id === 'req-delivered' ? { ...r, archivedAt: 3_000, updatedAt: 3_000 } : r,
    )
    await writeFile(
      path.join(tmpDir, 'state', 'bots-requests.json'),
      JSON.stringify({ version: 1, requests: changed }),
    )
    const again = new BotStorage(tmpDir, () => {})
    const whole = await again.loadRequests()
    expect(whole).toHaveLength(records.length)
    for (const r of whole) {
      expect([r.prompt, r.summary, r.error, r.source.asked]).toEqual([
        bigPrompt,
        bigSummary,
        bigError,
        bigAsked,
      ])
    }
    expect(whole.find((r) => r.id === 'req-delivered')?.archivedAt).toBe(3_000)
    await again.close()
  })

  it('sanitizes, deduplicates, bounds, and backward-compatibly loads ignoredRemoteSessionIds (#8157)', async () => {
    const storage = new BotStorage(tmpDir, () => {})
    const stateDir = path.join(tmpDir, 'state')
    await mkdir(stateDir, { recursive: true })
    const makeRaw = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      botId: 'bot-persist1',
      title: id,
      prompt: 'Run task',
      source: { kind: 'main' },
      targetHostId: 'win11-31',
      targetHostName: 'win11-31',
      targetPlatform: 'win32',
      projectPath: 'C:\\work\\app',
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'commands', web: true },
      worktree: true,
      branch: null,
      sessionId: null,
      status: 'waiting_host',
      summary: null,
      error: null,
      dedupKey: null,
      createdAt: 1_000,
      updatedAt: 2_000,
      startedAt: null,
      endedAt: null,
      archivedAt: null,
      ...extra,
    })

    const oversizedList = Array.from(
      { length: BOT_MAX_IGNORED_REMOTE_SESSIONS + 16 },
      (_, idx) => `sess-${idx + 1}`,
    )

    await writeFile(
      path.join(stateDir, 'bots-requests.json'),
      JSON.stringify({
        version: 1,
        requests: [
          makeRaw('req-legacy'),
          makeRaw('req-empty', {
            ignoredRemoteSessionIds: ['', '   ', 42, null, 'x'.repeat(300)],
          }),
          makeRaw('req-dedup', {
            ignoredRemoteSessionIds: ['sess-a', ' sess-b ', '', 'sess-a', 'sess-c'],
          }),
          makeRaw('req-capped', {
            ignoredRemoteSessionIds: oversizedList,
          }),
          makeRaw('req-failed-retry', {
            status: 'failed',
            ignoredRemoteSessionIds: ['sess-prev-1', 'sess-prev-2'],
          }),
        ],
      }),
    )

    const loaded = new Map((await storage.loadRequests()).map((r) => [r.id, r]))

    // Legacy entries without the field and entries with only invalid items omit it cleanly.
    expect(loaded.get('req-legacy')).toBeDefined()
    expect('ignoredRemoteSessionIds' in loaded.get('req-legacy')!).toBe(false)
    expect('ignoredRemoteSessionIds' in loaded.get('req-empty')!).toBe(false)

    // Duplicates keep latest-occurrence order and trim whitespace.
    expect(loaded.get('req-dedup')?.ignoredRemoteSessionIds).toEqual(['sess-b', 'sess-a', 'sess-c'])

    // Oversized lists retain only the newest BOT_MAX_IGNORED_REMOTE_SESSIONS entries.
    expect(loaded.get('req-capped')?.ignoredRemoteSessionIds).toEqual(
      oversizedList.slice(-BOT_MAX_IGNORED_REMOTE_SESSIONS),
    )

    // Persisting loaded requests back preserves ignoredRemoteSessionIds on retryable records and
    // omits the property on records without excluded sessions.
    await storage.saveRequests([...loaded.values()])
    const savedById = new Map((await storage.loadRequests()).map((r) => [r.id, r]))
    expect('ignoredRemoteSessionIds' in savedById.get('req-legacy')!).toBe(false)
    expect(savedById.get('req-failed-retry')?.ignoredRemoteSessionIds).toEqual([
      'sess-prev-1',
      'sess-prev-2',
    ])
  })
})

describe('sweepDeliveries backoff, retry cap, and permanent-error handling (#6522)', () => {
  let tmpDir: string
  let h: ReturnType<typeof createHarness>

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-sweep-'))
    h = createHarness(tmpDir)
  })

  afterEach(async () => {
    await h.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('classifies permanent vs transient worktree cleanup errors accurately', () => {
    const eperm = Object.assign(new Error('permission issue'), { code: 'EPERM' })
    const enoent = Object.assign(new Error('missing dir'), { code: 'ENOENT' })
    expect(isPermanentDeliveryCleanupError(eperm)).toBe(true)
    expect(isPermanentDeliveryCleanupError(enoent)).toBe(true)
    expect(
      isPermanentDeliveryCleanupError(
        new Error(
          'git worktree list: fatal: Unable to read current working directory: Operation not permitted',
        ),
      ),
    ).toBe(true)
    expect(isPermanentDeliveryCleanupError(new Error('fatal: not a git repository: .git'))).toBe(
      true,
    )
    expect(
      isPermanentDeliveryCleanupError(new Error("fatal: '/tmp/wt' is not a working tree")),
    ).toBe(true)
    expect(isPermanentDeliveryCleanupError(new Error('git status: timed out'))).toBe(false)
    expect(
      isPermanentDeliveryCleanupError(new Error("Unable to create '.git/index.lock': File exists")),
    ).toBe(false)
  })

  it('backs off exponentially on transient errors, caps retries, and skips fetchProject while backed off or stopped', async () => {
    let clock = 1_000_000_000
    const fetched: string[] = []
    const removeCalls: string[] = []
    h.bridge.removeBotWorktree = vi.fn(async (sessionId: string) => {
      removeCalls.push(sessionId)
      throw new Error('git status: timed out')
    })
    const manager = h.makeManager({
      now: () => clock,
      fetchProject: async (projectPath) => {
        fetched.push(projectPath)
      },
    })
    const bot = await manager.create({ name: 'Sweeper', handle: 'sweeper', agentId: 'claude-code' })
    type InternalSweep = {
      requests: Map<string, BotRequest>
      deliveryActions: { sweepDeliveries: () => Promise<void> }
    }
    const internal = manager as unknown as InternalSweep
    internal.requests.set('req-timeout', {
      id: 'req-timeout',
      botId: bot.id,
      title: 'Timeout worktree',
      prompt: 'test',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'Test Mac',
      targetPlatform: 'darwin',
      projectPath: '/Users/dev/slow-repo',
      projectName: 'slow-repo',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'edit', web: true },
      worktree: true,
      branch: 'bot/timeout',
      sessionId: 'sess-timeout',
      status: 'delivered',
      summary: 'done',
      error: null,
      dedupKey: null,
      createdAt: clock - 10_000,
      updatedAt: clock - 5_000,
      startedAt: clock - 9_000,
      endedAt: clock - 5_000,
      archivedAt: null,
      delivery: {
        summary: 'done',
        checks: [],
        checksMs: null,
        rule: null,
        steps: [],
        base: 'main',
        added: 1,
        removed: 0,
        files: 1,
        reportedAt: clock - 5_000,
      },
    })

    const MIN = 60_000
    // Attempt 1 fails -> next retry in 30m (15m * 2^1).
    await internal.deliveryActions.sweepDeliveries()
    expect(removeCalls).toHaveLength(1)
    expect(fetched).toHaveLength(1)

    // 15m later: backed off -> neither fetchProject nor removeBotWorktree runs.
    clock += 15 * MIN
    await internal.deliveryActions.sweepDeliveries()
    expect(removeCalls).toHaveLength(1)
    expect(fetched).toHaveLength(1)

    // +15m (30m total): attempt 2 runs and fails -> next retry in 60m.
    clock += 15 * MIN
    await internal.deliveryActions.sweepDeliveries()
    expect(removeCalls).toHaveLength(2)
    expect(fetched).toHaveLength(2)

    // +30m (< 60m): still backed off.
    clock += 30 * MIN
    await internal.deliveryActions.sweepDeliveries()
    expect(removeCalls).toHaveLength(2)
    expect(fetched).toHaveLength(2)

    // Run remaining transient retries up to DELIVERY_CLEANUP_MAX_RETRIES.
    for (let attempt = 3; attempt <= DELIVERY_CLEANUP_MAX_RETRIES; attempt++) {
      clock += 24 * 60 * MIN
      await internal.deliveryActions.sweepDeliveries()
      expect(removeCalls).toHaveLength(attempt)
    }

    // Once DELIVERY_CLEANUP_MAX_RETRIES is reached, automatic sweeps stop completely.
    clock += 24 * 60 * MIN
    await internal.deliveryActions.sweepDeliveries()
    expect(removeCalls).toHaveLength(DELIVERY_CLEANUP_MAX_RETRIES)
    expect(fetched).toHaveLength(DELIVERY_CLEANUP_MAX_RETRIES)

    // An explicit user delivery action clears the failure state so cleanup can proceed.
    h.bridge.removeBotWorktree = vi.fn(async () => 'removed' as const)
    await manager.deliveryAction('req-timeout', 'merge')
    expect(internal.requests.get('req-timeout')?.delivery?.cleanedAt).toBe(clock)
  })

  it('runs one recheck per project at a time, with one more pass for those asked meanwhile (#8965)', async () => {
    const clock = 1_500_000_000
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const removeCalls: string[] = []
    h.bridge.removeBotWorktree = vi.fn(async (sessionId: string) => {
      removeCalls.push(sessionId)
      await gate
      return 'kept' as const
    })
    const manager = h.makeManager({ now: () => clock })
    const bot = await manager.create({ name: 'Recheck', handle: 'recheck', agentId: 'claude-code' })
    const internal = manager as unknown as {
      requests: Map<string, BotRequest>
      recheckProjectDeliveries: (
        projectPath: string,
        targetHostId: string | null,
        excludeRequestId?: string,
      ) => Promise<void>
    }
    for (const id of ['one', 'two']) {
      internal.requests.set(id, {
        id,
        botId: bot.id,
        title: id,
        prompt: 'test',
        source: { kind: 'main' },
        targetHostId: null,
        targetHostName: 'Test Mac',
        targetPlatform: 'darwin',
        projectPath: '/Users/dev/busy-repo',
        projectName: 'busy-repo',
        agentId: 'claude-code',
        model: null,
        scope: { level: 'edit', web: true },
        worktree: true,
        branch: `bot/${id}`,
        sessionId: `sess-${id}`,
        status: 'delivered',
        summary: 'done',
        error: null,
        dedupKey: null,
        createdAt: clock - 10_000,
        updatedAt: clock - 5_000,
        startedAt: clock - 9_000,
        endedAt: clock - 5_000,
        archivedAt: null,
        delivery: {
          summary: 'done',
          checks: [],
          checksMs: null,
          rule: null,
          steps: [],
          base: 'main',
          added: 1,
          removed: 0,
          files: 1,
          reportedAt: clock - 5_000,
        },
      })
    }
    const recheck = () => internal.recheckProjectDeliveries('/Users/dev/busy-repo', null)
    const passes = [recheck(), recheck(), recheck()]
    await vi.waitFor(() => expect(removeCalls.length).toBeGreaterThan(0))
    expect(removeCalls).toEqual(['sess-one'])
    release()
    await Promise.all(passes)
    expect(removeCalls).toEqual(['sess-one', 'sess-two', 'sess-one', 'sess-two'])
  })

  it('stops retrying immediately on permanent errors while healthy projects continue sweeping', async () => {
    let clock = 2_000_000_000
    const fetched: string[] = []
    const removed: string[] = []
    h.bridge.removeBotWorktree = vi.fn(async (sessionId: string) => {
      if (sessionId === 'sess-eperm') {
        throw new Error(
          'git worktree list: fatal: Unable to read current working directory: Operation not permitted',
        )
      }
      removed.push(sessionId)
      return 'removed' as const
    })
    const manager = h.makeManager({
      now: () => clock,
      fetchProject: async (projectPath) => {
        fetched.push(projectPath)
      },
    })
    const bot = await manager.create({ name: 'PermBot', handle: 'permbot', agentId: 'claude-code' })
    type InternalSweep = {
      requests: Map<string, BotRequest>
      deliveryActions: { sweepDeliveries: () => Promise<void> }
    }
    const internal = manager as unknown as InternalSweep
    const makeDelivered = (id: string, projectPath: string, sessionId: string): BotRequest => ({
      id,
      botId: bot.id,
      title: id,
      prompt: 'test',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'Test Mac',
      targetPlatform: 'darwin',
      projectPath,
      projectName: path.basename(projectPath),
      agentId: 'claude-code',
      model: null,
      scope: { level: 'edit', web: true },
      worktree: true,
      branch: `bot/${id}`,
      sessionId,
      status: 'delivered',
      summary: 'done',
      error: null,
      dedupKey: null,
      createdAt: clock - 10_000,
      updatedAt: clock - 5_000,
      startedAt: clock - 9_000,
      endedAt: clock - 5_000,
      archivedAt: null,
      delivery: {
        summary: 'done',
        checks: [],
        checksMs: null,
        rule: null,
        steps: [],
        base: 'main',
        added: 1,
        removed: 0,
        files: 1,
        reportedAt: clock - 5_000,
      },
    })
    internal.requests.set(
      'req-eperm',
      makeDelivered('req-eperm', '/Users/dev/tcc-blocked', 'sess-eperm'),
    )
    internal.requests.set('req-ok', makeDelivered('req-ok', '/Users/dev/healthy-repo', 'sess-ok'))

    await internal.deliveryActions.sweepDeliveries()
    expect(removed).toEqual(['sess-ok'])
    expect(fetched).toEqual(['/Users/dev/tcc-blocked', '/Users/dev/healthy-repo'])

    // Even days later, the permanently failed project is never fetched or retried again.
    clock += 24 * 60 * 60_000
    await internal.deliveryActions.sweepDeliveries()
    expect(fetched).toEqual(['/Users/dev/tcc-blocked', '/Users/dev/healthy-repo'])
    expect(h.bridge.removeBotWorktree).toHaveBeenCalledTimes(2)
  })

  it('builds authoritative FromSession metadata in workFrom and launchRequest for local and remote dispatches', async () => {
    const remoteCalls: Array<{ kind: string; from?: FromSession; hostId?: string }> = []
    const manager = h.makeManager({
      hostName: () => 'Studio Mac',
      remote: async (call) => {
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'remote-dev',
                name: 'Remote Dev',
                platform: 'linux',
                online: true,
                self: false,
                projects: [{ path: '/srv/repo', name: 'repo' }],
                agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
                load: { cpuPct: 10, memPct: 20, workingSessions: 0 },
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          remoteCalls.push({ kind: call.kind, from: call.from, hostId: call.hostId })
          return { ok: true, data: { sessionId: 'remote-work-1', branch: null } }
        }
        return { ok: true, data: null }
      },
    })
    const bot = await manager.create({
      name: 'Github Issue',
      handle: 'github-issue',
      agentId: 'claude-code',
      avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
      grants: [
        {
          kind: 'project',
          hostId: null,
          path: '/Users/dev/app',
          name: 'app',
          level: 'commands',
        },
        {
          kind: 'project',
          hostId: 'remote-dev',
          hostName: 'Remote Dev',
          path: '/srv/repo',
          name: 'repo',
          level: 'write',
        },
      ],
    })
    const { sessionId: mainId } = await manager.sendMain({
      botId: bot.id,
      text: 'Start triage',
    })
    const sibling = await manager.openSiblingChat({
      callerSessionId: mainId,
      title: 'Issue #6594 Triage',
      brief: 'Fix Bot attribution',
      startTurn: false,
    })

    // 1. Local dispatch from sibling chat carries avatar, sibling sessionId, title, and level.
    const localReq = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      title: 'Local fix',
      prompt: 'Fix local bug',
      projectPath: '/Users/dev/app',
      source: { kind: 'main', sessionId: sibling.sessionId },
    })
    const lastLocalCall = vi.mocked(h.bridge.createWorkSession).mock.calls.at(-1)?.[0]
    expect(lastLocalCall?.from).toEqual({
      sessionId: sibling.sessionId,
      title: 'Issue #6594 Triage',
      report: false,
      bot: {
        id: bot.id,
        name: 'Github Issue',
        avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
        level: 'full',
      },
    })

    // 2. workFrom resolves live Bot avatar, originating chat sessionId/title, and falls back cleanly.
    expect(
      manager.workFrom(
        { botId: bot.id, role: 'work', requestId: localReq.id, homeHostId: null },
        'read',
      ),
    ).toEqual({
      sessionId: sibling.sessionId,
      title: 'Issue #6594 Triage',
      report: false,
      bot: {
        id: bot.id,
        name: 'Github Issue',
        avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
        level: 'read',
      },
    })
    expect(manager.workFrom({ botId: bot.id, role: 'work', homeHostId: null })).toEqual({
      sessionId: mainId,
      title: 'Start triage',
      report: false,
      bot: {
        id: bot.id,
        name: 'Github Issue',
        avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
        level: 'commands',
      },
    })
    // Bot without any main session or chat title falls back to bot.name.
    const freshBot = await manager.create({
      name: 'Fresh Bot',
      handle: 'fresh-bot',
      agentId: 'claude-code',
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    })
    expect(manager.workFrom({ botId: freshBot.id, role: 'work', homeHostId: null })).toEqual({
      sessionId: '',
      title: 'Fresh Bot',
      report: false,
      bot: {
        id: freshBot.id,
        name: 'Fresh Bot',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        level: 'commands',
      },
    })

    // 3. Cross-host dispatch forwards full `from` including origin hostName on dispatch_session.
    await manager.dispatch({
      botId: bot.id,
      targetHostId: 'remote-dev',
      title: 'Remote fix',
      prompt: 'Fix remote bug',
      projectPath: '/srv/repo',
      source: { kind: 'main', sessionId: sibling.sessionId },
    })
    expect(remoteCalls).toEqual([
      {
        kind: 'dispatch_session',
        hostId: 'remote-dev',
        from: {
          sessionId: sibling.sessionId,
          title: 'Issue #6594 Triage',
          hostName: 'Studio Mac',
          report: false,
          bot: {
            id: bot.id,
            name: 'Github Issue',
            avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
            level: 'full',
          },
        },
      },
    ])
  })

  it('never targets target Bot main or promoted sibling chat in handoff workFrom and reports only to caller (#7976)', async () => {
    const deliveredReports: Array<{ sessionId: string; text: string; from?: FromSession }> = []
    h.bridge.deliverReport = vi.fn(async (sessionId, text, from) => {
      deliveredReports.push({ sessionId, text, from })
      return true
    })
    const repliesBySession = new Map<string, string>()
    h.bridge.readLatestReply = vi.fn(async (sessionId) => repliesBySession.get(sessionId) ?? null)

    const manager = h.makeManager()
    const botA = await manager.create({
      name: 'Bot A',
      handle: 'bot-a',
      agentId: 'claude-code',
      grants: [],
    })
    const botB = await manager.create({
      name: 'Bot B',
      handle: 'bot-b',
      agentId: 'claude-code',
      grants: [],
    })
    const { sessionId: botAMainId } = await manager.sendMain({
      botId: botA.id,
      text: 'Coordinate with Bot B',
    })
    const { sessionId: botBMainId } = await manager.sendMain({
      botId: botB.id,
      text: 'Original Bot B main chat',
    })
    const botBSibling = await manager.openSiblingChat({
      callerSessionId: botBMainId,
      title: 'Unrelated Sibling Chat',
      brief: 'Separate personal topic',
      startTurn: false,
    })

    // Case 1: Bot B has active mainSessionId.
    const handoff1 = await manager.handoff({
      botId: botB.id,
      sessionId: botAMainId,
      title: 'Check status 1',
      text: 'Run isolated check 1',
    })
    const call1 = vi.mocked(h.bridge.createWorkSession).mock.calls.at(-1)?.[0]
    expect(call1?.from).toEqual({
      sessionId: '',
      title: 'Bot B',
      report: false,
      bot: {
        id: botB.id,
        name: 'Bot B',
        avatar: botB.avatar,
        level: expect.any(String),
      },
    })
    expect(
      manager.workFrom({
        botId: botB.id,
        role: 'work',
        requestId: handoff1.requestId!,
        sourceKind: 'handoff',
        homeHostId: null,
      }),
    ).toMatchObject({ sessionId: '', title: 'Bot B', report: false })
    // Even if the request record is absent, sourceKind: 'handoff' must not fall back to mainSessionId.
    expect(
      manager.workFrom({
        botId: botB.id,
        role: 'work',
        sourceKind: 'handoff',
        homeHostId: null,
      }),
    ).toMatchObject({ sessionId: '', title: 'Bot B', report: false })

    const storedBotB = await manager.get(botB.id)
    const req1 = (await manager.workOf(botB.id)).find((r) => r.id === handoff1.requestId)!
    expect(botRequestChatSession(storedBotB, req1)).toBeNull()

    repliesBySession.set(handoff1.botSessionId!, 'Handoff 1 answer')
    await manager.onLocalSessionUpdate({
      sessionId: handoff1.botSessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: Date.now(),
    })
    expect(deliveredReports).toHaveLength(1)
    expect(deliveredReports[0]?.sessionId).toBe(botAMainId)
    expect(deliveredReports[0]?.from?.handoff?.status).toBe('completed')
    expect(deliveredReports[0]?.text).toContain('Handoff 1 answer')

    // Case 2: Archive Bot B's original main chat so syncDefaultChat() promotes the sibling chat.
    const originalMainChat = storedBotB.chats!.find((c) => c.sessionId === botBMainId)!
    await manager.archiveChat(botB.id, originalMainChat.id)
    const promotedBotB = await manager.get(botB.id)
    expect(promotedBotB.mainSessionId).toBe(botBSibling.sessionId)

    const handoff2 = await manager.handoff({
      botId: botB.id,
      sessionId: botAMainId,
      title: 'Check status 2',
      text: 'Run isolated check 2',
    })
    const call2 = vi.mocked(h.bridge.createWorkSession).mock.calls.at(-1)?.[0]
    expect(call2?.from).toEqual({
      sessionId: '',
      title: 'Bot B',
      report: false,
      bot: {
        id: botB.id,
        name: 'Bot B',
        avatar: botB.avatar,
        level: expect.any(String),
      },
    })
    const req2 = (await manager.workOf(botB.id)).find((r) => r.id === handoff2.requestId)!
    expect(botRequestChatSession(promotedBotB, req2)).toBeNull()

    repliesBySession.set(handoff2.botSessionId!, 'Handoff 2 answer')
    await manager.onLocalSessionUpdate({
      sessionId: handoff2.botSessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: Date.now() + 1000,
    })
    expect(deliveredReports).toHaveLength(2)
    expect(deliveredReports[1]?.sessionId).toBe(botAMainId)
    expect(deliveredReports[1]?.from?.handoff?.status).toBe('completed')
    expect(deliveredReports[1]?.text).toContain('Handoff 2 answer')
    expect(
      deliveredReports.some(
        (item) => item.sessionId === botBMainId || item.sessionId === botBSibling.sessionId,
      ),
    ).toBe(false)
  })
})

describe('BotManager auto-archive finished Bot work (#7038)', () => {
  let tmpDir: string
  let h: ReturnType<typeof createHarness>

  function makeAgentStatus(id: AgentId, name: string): AgentStatus {
    return {
      id,
      name,
      harnessId: id,
      state: 'ready',
      installed: true,
      registered: true,
      disabled: false,
      kettuServer: { runs: true },
      capabilities: { mcpHttp: true },
    } as unknown as AgentStatus
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-auto-archive-'))
    h = createHarness(tmpDir)
  })

  afterEach(async () => {
    await h.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('auto-archives finished read-only Bot work after delivering the completion report, and leaves it unarchived when disabled', async () => {
    let autoArchive = false
    let clock = 1_700_000_000_000
    const archivedIds: string[] = []
    h.bridge.archiveSession = vi.fn(async (sessionId: string) => {
      archivedIds.push(sessionId)
    })

    const manager = h.makeManager({
      now: () => clock,
      reportDebounceMs: 25,
      settings: () => ({ ...makeHostSettings(), autoArchiveFinishedBotWork: autoArchive }),
      agents: () => [makeAgentStatus('claude-code', 'Claude Code')],
    })
    await manager.load()
    const bot = await manager.create({
      name: 'Ops',
      handle: 'ops-auto-archive',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' }],
    })
    const mainSessionId = await manager.ensureMainSession(bot.id)

    // 1. Disabled by default: finished read-only work reports back and stays unarchived.
    const reqOff = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Read-only check (off)',
      prompt: 'Inspect status',
      source: { kind: 'main', sessionId: mainSessionId },
    })
    await manager.onLocalSessionUpdate({
      sessionId: reqOff.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() =>
      expect(
        h.sentMessages.some(
          (m) => m.sessionId === mainSessionId && m.text.includes('Read-only check (off)'),
        ),
      ).toBe(true),
    )
    expect(archivedIds).toEqual([])
    expect((await manager.workOf(bot.id)).find((r) => r.id === reqOff.id)?.archivedAt).toBeNull()

    // 2. Enabled: does NOT archive before the debounced report is delivered, then archives immediately after.
    autoArchive = true
    const reqOn = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Read-only check (on)',
      prompt: 'Inspect logs',
      source: { kind: 'main', sessionId: mainSessionId },
    })
    await manager.onLocalSessionUpdate({
      sessionId: reqOn.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    // Before debounce flushes, work session is NOT archived yet so report delivery cannot be dropped.
    expect(archivedIds).toEqual([])
    expect((await manager.workOf(bot.id)).find((r) => r.id === reqOn.id)?.archivedAt).toBeNull()

    await vi.waitFor(() => expect(archivedIds).toEqual([reqOn.sessionId!]))
    expect(
      h.sentMessages.some(
        (m) => m.sessionId === mainSessionId && m.text.includes('Read-only check (on)'),
      ),
    ).toBe(true)
    expect((await manager.workOf(bot.id)).find((r) => r.id === reqOn.id)?.archivedAt).not.toBeNull()

    // 3. Failed or cancelled Bot work stays unarchived even when the setting is enabled.
    const reqFailed = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Failing check',
      prompt: 'Run failing check',
      source: { kind: 'main', sessionId: mainSessionId },
    })
    await manager.onLocalSessionUpdate({
      sessionId: reqFailed.sessionId!,
      status: 'failed',
      permissionCount: 0,
      error: 'Command failed',
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'failed',
    })
    await vi.waitFor(() =>
      expect(
        h.sentMessages.some(
          (m) => m.sessionId === mainSessionId && m.text.includes('Failing check'),
        ),
      ).toBe(true),
    )
    expect(archivedIds).toEqual([reqOn.sessionId!])
    expect((await manager.workOf(bot.id)).find((r) => r.id === reqFailed.id)?.archivedAt).toBeNull()

    // 4. Manual unarchive does not re-trigger auto-archive on subsequent idle updates.
    await manager.unarchiveRequests([reqOn.id])
    await manager.onLocalSessionUpdate({
      sessionId: reqOn.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    expect(archivedIds).toEqual([reqOn.sessionId!])
    expect((await manager.workOf(bot.id)).find((r) => r.id === reqOn.id)?.archivedAt).toBeNull()
  })

  it.each([
    ['while their report waits', true],
    ['as the first of them is archived', false],
  ])(
    'auto-archives work that ended two days ago when memory lets old work go %s',
    async (_, early) => {
      let clock = 1_700_000_000_000
      const manager = h.makeManager({
        now: () => clock,
        reportDebounceMs: 60_000,
        settings: () => ({ ...makeHostSettings(), autoArchiveFinishedBotWork: true }),
        agents: () => [makeAgentStatus('claude-code', 'Claude Code')],
      })
      await manager.load()
      const bot = await manager.create({
        name: 'Ops',
        handle: 'ops-late-report',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' }],
      })
      const mainSessionId = await manager.ensureMainSession(bot.id)
      const ended: string[] = []
      for (const title of ['First check', 'Second check']) {
        const work = await manager.dispatch({
          botId: bot.id,
          targetHostId: null,
          projectPath: '/Users/dev/app',
          title,
          prompt: 'Inspect status',
          source: { kind: 'main', sessionId: mainSessionId },
        })
        await manager.onLocalSessionUpdate({
          sessionId: work.sessionId!,
          status: 'ready',
          permissionCount: 0,
          lastTurnEndedAt: (clock += 1000),
          lastTurnReason: 'end_turn',
        })
        ended.push(work.id)
      }

      const inside = manager as unknown as {
        requests: Map<string, BotRequest>
        persistRequests(): Promise<void>
        flushMainReports(botId: string): Promise<void>
      }
      clock += 49 * 60 * 60_000
      const done = inside.requests.get(ended[0]!)!
      for (let n = 0; n < 700; n++) {
        const id = `req_newer_${n}`
        inside.requests.set(id, {
          ...done,
          id,
          sessionId: `newer-${n}`,
          createdAt: clock - 700 + n,
          updatedAt: clock,
          archivedAt: clock,
        })
      }
      if (early) await inside.persistRequests()
      await inside.flushMainReports(bot.id)

      const work = await manager.workOf(bot.id)
      for (const id of ended) {
        expect(work.find((item) => item.id === id)?.archivedAt).toBe(clock)
      }
    },
  )

  it('waits for worktree merge/cleanup before auto-archiving delivered work and preserves pending review or unmerged worktrees', async () => {
    let clock = 1_700_000_100_000
    const archivedIds: string[] = []
    const worktreeOutcomes = new Map<string, 'removed' | 'merged_kept' | 'kept' | 'gone'>()
    const worktreeStates = new Map<string, 'active' | 'removed' | 'none'>()
    let releaseSlowCleanup: (() => void) | null = null

    h.bridge.archiveSession = vi.fn(async (sessionId: string) => {
      archivedIds.push(sessionId)
    })
    h.bridge.createWorkSession = vi.fn(async (params) => {
      const sessionId = `wt-work-${archivedIds.length + worktreeStates.size + 1}`
      worktreeStates.set(sessionId, params.worktree ? 'active' : 'none')
      return {
        sessionId,
        branch: params.worktree ? `kettu/${sessionId}` : null,
        worktree: params.worktree,
      }
    })
    h.bridge.worktreeState = (sessionId) => worktreeStates.get(sessionId) ?? null
    h.bridge.botWorkChange = vi.fn(async () => ({
      base: 'dev',
      added: 10,
      removed: 2,
      files: 1,
      uncommitted: 0,
    }))
    h.bridge.removeBotWorktree = vi.fn(async (sessionId: string) => {
      if (releaseSlowCleanup) {
        await new Promise<void>((resolve) => {
          const prev = releaseSlowCleanup
          releaseSlowCleanup = () => {
            prev?.()
            resolve()
          }
        })
      }
      const outcome = worktreeOutcomes.get(sessionId) ?? 'kept'
      if (outcome === 'removed' || outcome === 'gone') {
        worktreeStates.set(sessionId, 'removed')
      }
      return outcome
    })

    const manager = h.makeManager({
      now: () => clock,
      reportDebounceMs: 10,
      settings: () => ({ ...makeHostSettings(), autoArchiveFinishedBotWork: true }),
      agents: () => [makeAgentStatus('claude-code', 'Claude Code')],
    })
    await manager.load()
    const bot = await manager.create({
      name: 'Builder',
      handle: 'builder-auto-archive',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })
    const mainSessionId = await manager.ensureMainSession(bot.id)

    // Case A: Pending delivery card (rule: null) stays unarchived until merged & cleaned or discarded.
    const reqPending = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Pending review fix',
      prompt: 'Fix issue',
      worktree: true,
      source: { kind: 'main', sessionId: mainSessionId },
    })
    const pendingSid = reqPending.sessionId!
    worktreeOutcomes.set(pendingSid, 'kept')
    await manager.reportDelivery(pendingSid, {
      summary: 'Prepared fix',
      checks: [{ name: 'Tests', ok: true }],
      checksMs: 500,
      rule: null,
      steps: [],
    })
    await manager.onLocalSessionUpdate({
      sessionId: pendingSid,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() =>
      expect(
        h.sentMessages.some(
          (m) => m.sessionId === mainSessionId && m.text.includes('Pending review fix'),
        ),
      ).toBe(true),
    )
    expect(archivedIds).not.toContain(pendingSid)
    expect(
      (await manager.workOf(bot.id)).find((r) => r.id === reqPending.id)?.archivedAt,
    ).toBeNull()

    // Once merged and worktree removed via sweepDeliveries, it auto-archives automatically.
    worktreeOutcomes.set(pendingSid, 'removed')
    await (
      manager as unknown as { deliveryActions: { sweepDeliveries: () => Promise<void> } }
    ).deliveryActions.sweepDeliveries()
    expect(archivedIds).toContain(pendingSid)
    expect(
      (await manager.workOf(bot.id)).find((r) => r.id === reqPending.id)?.archivedAt,
    ).not.toBeNull()

    // Case B: User discards a pending delivery card -> worktree removed -> auto-archives.
    const reqDiscard = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Discardable fix',
      prompt: 'Draft change',
      worktree: true,
      source: { kind: 'main', sessionId: mainSessionId },
    })
    const discardSid = reqDiscard.sessionId!
    worktreeOutcomes.set(discardSid, 'kept')
    await manager.reportDelivery(discardSid, {
      summary: 'Draft change',
      checks: [{ name: 'Tests', ok: true }],
      checksMs: 200,
      rule: null,
      steps: [],
    })
    await manager.onLocalSessionUpdate({
      sessionId: discardSid,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() =>
      expect(
        h.sentMessages.some(
          (m) => m.sessionId === mainSessionId && m.text.includes('Discardable fix'),
        ),
      ).toBe(true),
    )
    expect(archivedIds).not.toContain(discardSid)

    worktreeOutcomes.set(discardSid, 'removed')
    await manager.deliveryAction(reqDiscard.id, 'discard')
    expect(archivedIds).toContain(discardSid)

    // Case C: Undelivered worktree with NO changes -> cleanUpUndelivered removes it (even if slower than report flush) -> auto-archives.
    const reqNoChange = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Read-only in git repo',
      prompt: 'Analyze repo without edits',
      worktree: true,
      source: { kind: 'main', sessionId: mainSessionId },
    })
    const noChangeSid = reqNoChange.sessionId!
    worktreeOutcomes.set(noChangeSid, 'removed')
    let release!: () => void
    releaseSlowCleanup = () => {
      release()
    }
    const slowGate = new Promise<void>((resolve) => {
      release = resolve
    })
    await manager.onLocalSessionUpdate({
      sessionId: noChangeSid,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    // Report flushes while worktree cleanup is still running -> must NOT archive yet.
    await vi.waitFor(() =>
      expect(
        h.sentMessages.some(
          (m) => m.sessionId === mainSessionId && m.text.includes('Read-only in git repo'),
        ),
      ).toBe(true),
    )
    expect(archivedIds).not.toContain(noChangeSid)
    // Now finish worktree cleanup -> auto-archives right away.
    const triggerRelease = releaseSlowCleanup
    releaseSlowCleanup = null
    triggerRelease?.()
    await slowGate
    await vi.waitFor(() => expect(archivedIds).toContain(noChangeSid))

    // Case D: Undelivered worktree that STILL holds unmerged changes ('kept') stays unarchived.
    const reqDirty = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Unreported dirty worktree',
      prompt: 'Edit without report_delivery',
      worktree: true,
      source: { kind: 'main', sessionId: mainSessionId },
    })
    const dirtySid = reqDirty.sessionId!
    worktreeOutcomes.set(dirtySid, 'kept')
    await manager.onLocalSessionUpdate({
      sessionId: dirtySid,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() =>
      expect(
        h.sentMessages.some(
          (m) => m.sessionId === mainSessionId && m.text.includes('Unreported dirty worktree'),
        ),
      ).toBe(true),
    )
    expect(archivedIds).not.toContain(dirtySid)
    expect((await manager.workOf(bot.id)).find((r) => r.id === reqDirty.id)?.archivedAt).toBeNull()

    // Case E: Fast worktree cleanup finishing BEFORE report debounce must NOT drop the Bot main report,
    // and auto-archives immediately once the report flushes.
    const reqMergedFast = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fast merged delivery',
      prompt: 'Fix and merge',
      worktree: true,
      source: { kind: 'main', sessionId: mainSessionId },
    })
    const mergedFastSid = reqMergedFast.sessionId!
    worktreeOutcomes.set(mergedFastSid, 'removed')
    await manager.reportDelivery(mergedFastSid, {
      summary: 'Merged cleanly',
      checks: [{ name: 'Tests', ok: true }],
      checksMs: 300,
      rule: 'merge to dev',
      steps: [{ kind: 'merge', state: 'done', into: 'dev' }],
    })
    await manager.onLocalSessionUpdate({
      sessionId: mergedFastSid,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    // Wait for both completion report AND auto-archive.
    await vi.waitFor(() => expect(archivedIds).toContain(mergedFastSid))
    expect(
      h.sentMessages.some(
        (m) => m.sessionId === mainSessionId && m.text.includes('Fast merged delivery'),
      ),
    ).toBe(true)
    expect(
      (await manager.workOf(bot.id)).find((r) => r.id === reqMergedFast.id)?.archivedAt,
    ).not.toBeNull()
  })

  it('respects running work, pinned/detached guards, transient context holds, routine exclusion, and remote archive results', async () => {
    let clock = 1_700_000_200_000
    const archivedIds: string[] = []
    const remoteArchived: Array<{ hostId: string; sessionId: string }> = []
    let remoteArchiveAllowed = true
    const runningWorkIds = new Set<string>()
    const pinnedIds = new Set<string>()
    const holdReasons = new Map<string, string>()

    h.bridge.archiveSession = vi.fn(async (sessionId: string) => {
      archivedIds.push(sessionId)
    })
    h.bridge.hasRunningWork = (sessionId) => runningWorkIds.has(sessionId)
    h.bridge.sessionHoldReason = (sessionId) => holdReasons.get(sessionId) ?? null
    h.bridge.workState = (sessionId) => ({
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: clock,
      workPending: false,
      ...(pinnedIds.has(sessionId) ? { pinnedAt: clock - 500 } : {}),
    })

    const manager = h.makeManager({
      now: () => clock,
      reportDebounceMs: 5,
      settings: () => ({ ...makeHostSettings(), autoArchiveFinishedBotWork: true }),
      agents: () => [makeAgentStatus('claude-code', 'Claude Code')],
      remote: async (call) => {
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'remote-box',
                name: 'Remote Box',
                platform: 'linux',
                online: true,
                self: false,
                projects: [{ path: '/srv/app', name: 'app' }],
                agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: `remote-work-${++clock}`, branch: null } }
        }
        if (call.kind === 'read_session_reply') {
          return { ok: true, data: 'Remote done.' }
        }
        if (call.kind === 'archive_session') {
          if (!remoteArchiveAllowed) {
            return { ok: false, code: 'failed', message: 'bot_work_disabled on remote host' }
          }
          remoteArchived.push({ hostId: call.hostId, sessionId: call.sessionId })
          return { ok: true, data: null }
        }
        return { ok: true, data: null }
      },
    })
    await manager.load()
    const bot = await manager.create({
      name: 'GuardBot',
      handle: 'guard-bot',
      agentId: 'claude-code',
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' },
        { kind: 'project', hostId: 'remote-box', path: '/srv/app', level: 'read' },
      ],
    })
    const mainSessionId = await manager.ensureMainSession(bot.id)

    // 1. Busy descendant/terminal (`hasRunningWork`) prevents auto-archive.
    const reqBusy = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Running bg terminal',
      prompt: 'Check',
      source: { kind: 'main', sessionId: mainSessionId },
    })
    runningWorkIds.add(reqBusy.sessionId!)
    await manager.onLocalSessionUpdate({
      sessionId: reqBusy.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() =>
      expect(h.sentMessages.some((m) => m.text.includes('Running bg terminal'))).toBe(true),
    )
    expect(archivedIds).not.toContain(reqBusy.sessionId!)

    // 2. Pinned work session stays unarchived.
    const reqPinned = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Pinned check',
      prompt: 'Check',
      source: { kind: 'main', sessionId: mainSessionId },
    })
    pinnedIds.add(reqPinned.sessionId!)
    await manager.onLocalSessionUpdate({
      sessionId: reqPinned.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() =>
      expect(h.sentMessages.some((m) => m.text.includes('Pinned check'))).toBe(true),
    )
    expect(archivedIds).not.toContain(reqPinned.sessionId!)

    // 3. Transient `/context` hold does NOT block auto-archive of finished idle work.
    const reqContext = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Context probe check',
      prompt: 'Check',
      source: { kind: 'main', sessionId: mainSessionId },
    })
    holdReasons.set(reqContext.sessionId!, 'context')
    await manager.onLocalSessionUpdate({
      sessionId: reqContext.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() => expect(archivedIds).toContain(reqContext.sessionId!))

    // 4. Remote Bot work: auto-archives when remote host allows it; stays unarchived when remote host refuses.
    remoteArchiveAllowed = true
    const reqRemoteOk = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Remote ok',
      prompt: 'Inspect remote',
      source: { kind: 'main', sessionId: mainSessionId },
    })
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: reqRemoteOk.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() =>
      expect(remoteArchived).toContainEqual({
        hostId: 'remote-box',
        sessionId: reqRemoteOk.sessionId!,
      }),
    )
    expect(
      (await manager.workOf(bot.id)).find((r) => r.id === reqRemoteOk.id)?.archivedAt,
    ).not.toBeNull()

    remoteArchiveAllowed = false
    const reqRemoteRefused = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Remote refused',
      prompt: 'Inspect remote',
      source: { kind: 'main', sessionId: mainSessionId },
    })
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: reqRemoteRefused.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() =>
      expect(h.sentMessages.some((m) => m.text.includes('Remote refused'))).toBe(true),
    )
    expect(
      (await manager.workOf(bot.id)).find((r) => r.id === reqRemoteRefused.id)?.archivedAt,
    ).toBeNull()

    // 5. Direct handoff (`scheduled === false`) auto-archives right after finishRequest without waiting on main report.
    const reqHandoff = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Direct handoff read-only',
      prompt: 'Inspect for caller',
      source: { kind: 'handoff', sessionId: 'caller-session-1' },
    })
    await manager.onLocalSessionUpdate({
      sessionId: reqHandoff.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    expect(archivedIds).toContain(reqHandoff.sessionId!)
    expect(
      (await manager.workOf(bot.id)).find((r) => r.id === reqHandoff.id)?.archivedAt,
    ).not.toBeNull()

    // 6. Routine runs (`source.kind === 'routine'`) are excluded from bot_work auto-archive.
    const routine = {
      id: 'rt-1',
      name: 'Nightly audit',
      prompt: 'Audit repo',
      projectPath: '/Users/dev/app',
      options: [],
    } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['routine']
    const run = {
      id: 'run-1',
      status: 'succeeded',
      output: 'All green',
      endedAt: (clock += 1000),
    } as unknown as Parameters<BotManager['recordRoutineRun']>[0]['run']
    await manager.recordRoutineRun({
      botId: bot.id,
      routine,
      run,
      sessionId: 'routine-sess-1',
      projectPath: '/Users/dev/app',
      agentId: 'claude-code',
      scope: { level: 'read', web: false },
    })
    await manager.notifyRoutineRunEnded(bot.id, routine, run)
    await manager.onLocalSessionUpdate({
      sessionId: 'routine-sess-1',
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    expect(archivedIds).not.toContain('routine-sess-1')
  })
})

describe('BotManager auto-archive visibility and race guards (#13808)', () => {
  let tmpDir: string
  let h: ReturnType<typeof createHarness>

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-auto-archive-vis-'))
    h = createHarness(tmpDir)
  })

  afterEach(async () => {
    await h.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  function makeAgentStatus(id: AgentId, name: string): AgentStatus {
    return {
      id,
      name,
      harnessId: id,
      state: 'ready',
      installed: true,
      registered: true,
      disabled: false,
      kettuServer: { runs: true },
      capabilities: { mcpHttp: true },
    } as unknown as AgentStatus
  }

  async function setup(options?: {
    onArchiveSession?: (sessionId: string) => Promise<void>
    onWorkDelivery?: (call: Extract<BotRemoteCall, { kind: 'work_delivery' }>) => Promise<unknown>
    onFindRequestSession?: (
      call: Extract<BotRemoteCall, { kind: 'find_request_session' }>,
    ) => Promise<unknown>
    rejectRemoteArchive?: boolean
  }) {
    let clock = 1_700_000_300_000
    let seq = 0
    let failNextDispatch = false
    let rejectRemoteArchive = options?.rejectRemoteArchive === true
    let localArchiveAttempts = 0
    let remoteArchiveAttempts = 0
    const archivedIds: string[] = []
    const remoteArchived: Array<{ hostId: string; sessionId: string }> = []
    const botRefs = new Map<string, BotSessionRef>()
    const worktreeStates = new Map<string, 'active' | 'removed' | 'none'>()

    h.bridge.archiveSession = vi.fn(async (sessionId: string) => {
      localArchiveAttempts += 1
      if (options?.onArchiveSession) await options.onArchiveSession(sessionId)
      archivedIds.push(sessionId)
    })
    h.bridge.createWorkSession = vi.fn(async (params) => {
      const sessionId = `vis-work-${++seq}`
      botRefs.set(sessionId, { ...params.bot })
      worktreeStates.set(sessionId, params.worktree ? 'active' : 'none')
      return {
        sessionId,
        branch: params.worktree ? `kettu/${sessionId}` : null,
        worktree: params.worktree,
      }
    })
    h.bridge.botRefOf = (sessionId) => botRefs.get(sessionId) ?? null
    h.bridge.worktreeState = (sessionId) => worktreeStates.get(sessionId) ?? null
    h.bridge.botWorkChange = vi.fn(async () => ({
      base: 'dev',
      added: 4,
      removed: 1,
      files: 1,
      uncommitted: 0,
    }))
    h.bridge.removeBotWorktree = vi.fn(async (sessionId: string) => {
      worktreeStates.set(sessionId, 'removed')
      return 'removed' as const
    })

    const manager = h.makeManager({
      now: () => clock,
      reportDebounceMs: 5,
      settings: () => ({ ...makeHostSettings(), autoArchiveFinishedBotWork: true }),
      agents: () => [makeAgentStatus('claude-code', 'Claude Code')],
      remote: async (call) => {
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'remote-box',
                name: 'Remote Box',
                platform: 'linux',
                online: true,
                self: false,
                projects: [{ path: '/srv/app', name: 'app' }],
                agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          if (failNextDispatch) {
            failNextDispatch = false
            return { ok: false, code: 'timeout', message: 'timed out' }
          }
          return {
            ok: true,
            data: {
              sessionId: `remote-vis-${++seq}`,
              branch: call.worktree ? 'kettu/remote' : null,
              worktree: Boolean(call.worktree),
            },
          }
        }
        if (call.kind === 'find_request_session' && options?.onFindRequestSession) {
          return { ok: true, data: await options.onFindRequestSession(call) }
        }
        if (call.kind === 'work_delivery' && options?.onWorkDelivery) {
          return { ok: true, data: await options.onWorkDelivery(call) }
        }
        if (call.kind === 'read_session_reply') {
          return { ok: true, data: 'Remote done.' }
        }
        if (call.kind === 'archive_session') {
          remoteArchiveAttempts += 1
          if (rejectRemoteArchive) {
            return { ok: false, code: 'failed', message: 'conflict' }
          }
          remoteArchived.push({ hostId: call.hostId, sessionId: call.sessionId })
          return { ok: true, data: null }
        }
        return { ok: true, data: null }
      },
    })
    await manager.load()

    const internal = manager as unknown as {
      flushingReports: Map<string, number>
      reportTimers: Map<string, ReturnType<typeof setTimeout>>
      autoArchivingWork: Set<string>
      deliveryActions: {
        sweepDeliveries: () => Promise<void>
        maybeAutoArchiveFinishedWork: (request: BotRequest) => Promise<boolean>
      }
      applySessionState: (request: BotRequest, update: unknown) => Promise<void>
      requests: Map<string, BotRequest>
    }
    const finishLocal = (sessionId: string) =>
      manager.onLocalSessionUpdate({
        sessionId,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: (clock += 1000),
        lastTurnReason: 'end_turn',
      })
    const finishRemote = (sessionId: string, visibility?: 'bot_private' | 'project') =>
      manager.onRemoteEvent({
        kind: 'session_update',
        hostId: 'remote-box',
        sessionId,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: (clock += 1000),
        lastTurnReason: 'end_turn',
        ...(visibility ? { visibility } : {}),
      })
    const waitReportsSettled = async (title: string) => {
      await vi.waitFor(() => {
        expect(h.sentMessages.some((m) => m.text.includes(title))).toBe(true)
        expect(internal.reportTimers.size).toBe(0)
        expect(internal.flushingReports.size).toBe(0)
      })
    }
    const requestOf = async (botId: string, requestId: string) =>
      (await manager.workOf(botId)).find((r) => r.id === requestId)

    const privateBot = await manager.create({
      name: 'PrivateBot',
      handle: 'private-bot-vis',
      agentId: 'claude-code',
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' },
        { kind: 'project', hostId: 'remote-box', path: '/srv/app', level: 'read' },
      ],
    })
    const privateMain = await manager.ensureMainSession(privateBot.id)

    const projectBot = await manager.create({
      name: 'ProjectBot',
      handle: 'project-bot-vis',
      agentId: 'claude-code',
      showWorkInProjects: true,
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' },
        { kind: 'project', hostId: 'remote-box', path: '/srv/app', level: 'read' },
      ],
    })
    const projectMain = await manager.ensureMainSession(projectBot.id)

    return {
      manager,
      internal,
      privateBot,
      privateMain,
      projectBot,
      projectMain,
      botRefs,
      localArchiveAttempts: () => localArchiveAttempts,
      remoteArchiveAttempts: () => remoteArchiveAttempts,
      setRejectRemoteArchive: (value: boolean) => {
        rejectRemoteArchive = value
      },
      failNextDispatch: () => {
        failNextDispatch = true
      },
      archivedIds,
      remoteArchived,
      setClock: (ms: number) => {
        clock = ms
      },
      finishLocal,
      finishRemote,
      waitReportsSettled,
      requestOf,
    }
  }

  it('auto-archives bot_private work (with or without worktree) and skips explicit project work (including worktree: false and report: false)', async () => {
    const fx = await setup()
    const mergedDelivery = {
      summary: 'Merged fix',
      checks: [{ name: 'Tests', ok: true }],
      checksMs: 100,
      rule: 'merge to dev',
      steps: [{ kind: 'merge' as const, state: 'done' as const, into: 'dev' }],
    }

    const reqPrivateRead = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Private read-only',
      prompt: 'Inspect',
      level: 'read',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    await fx.finishLocal(reqPrivateRead.sessionId!)
    await vi.waitFor(() => expect(fx.archivedIds).toContain(reqPrivateRead.sessionId!))

    const reqPrivateWt = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Private cleaned worktree',
      prompt: 'Fix bug',
      worktree: true,
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    await fx.manager.reportDelivery(reqPrivateWt.sessionId!, mergedDelivery)
    await fx.finishLocal(reqPrivateWt.sessionId!)
    await vi.waitFor(() => expect(fx.archivedIds).toContain(reqPrivateWt.sessionId!))

    const reqProjectQuiet = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Project explicit quiet',
      prompt: 'Audit',
      level: 'read',
      worktree: false,
      report: false,
      visibility: 'project',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    await fx.finishLocal(reqProjectQuiet.sessionId!)
    await fx.internal.deliveryActions.sweepDeliveries()
    expect(fx.archivedIds).not.toContain(reqProjectQuiet.sessionId!)
    expect((await fx.requestOf(fx.privateBot.id, reqProjectQuiet.id))?.status).toBe('delivered')
    expect((await fx.requestOf(fx.privateBot.id, reqProjectQuiet.id))?.archivedAt).toBeNull()

    const reqProjectWt = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Project cleaned worktree',
      prompt: 'Fix collaboratively',
      worktree: true,
      visibility: 'project',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    await fx.manager.reportDelivery(reqProjectWt.sessionId!, mergedDelivery)
    await fx.finishLocal(reqProjectWt.sessionId!)
    await fx.waitReportsSettled('Project cleaned worktree')
    await fx.internal.deliveryActions.sweepDeliveries()
    expect(fx.archivedIds).not.toContain(reqProjectWt.sessionId!)
    expect((await fx.requestOf(fx.privateBot.id, reqProjectWt.id))?.archivedAt).toBeNull()
  })

  it('inherits project visibility from showWorkInProjects while keeping workspace tasks bot_private', async () => {
    const fx = await setup()

    const reqInherited = await fx.manager.dispatch({
      botId: fx.projectBot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Inherited project visibility',
      prompt: 'Inspect project',
      source: { kind: 'main', sessionId: fx.projectMain },
    })
    await fx.finishLocal(reqInherited.sessionId!)
    await fx.waitReportsSettled('Inherited project visibility')
    expect(fx.archivedIds).not.toContain(reqInherited.sessionId!)
    expect((await fx.requestOf(fx.projectBot.id, reqInherited.id))?.archivedAt).toBeNull()

    const reqWorkspace = await fx.manager.dispatch({
      botId: fx.projectBot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'Workspace private task',
      prompt: 'Run private scratch task',
      source: { kind: 'main', sessionId: fx.projectMain },
    })
    await fx.finishLocal(reqWorkspace.sessionId!)
    await vi.waitFor(() => expect(fx.archivedIds).toContain(reqWorkspace.sessionId!))
    expect((await fx.requestOf(fx.projectBot.id, reqWorkspace.id))?.archivedAt).not.toBeNull()
  })

  it('skips auto-archive when switched in place to project without immediately archiving when switched back to bot_private', async () => {
    const fx = await setup()

    const reqToggled = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Toggled to project',
      prompt: 'Check',
      level: 'read',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    fx.botRefs.set(reqToggled.sessionId!, {
      ...fx.botRefs.get(reqToggled.sessionId!)!,
      visibility: 'project',
    })
    fx.manager.onWorkVisibilityChanged(reqToggled.sessionId!, 'project')
    await fx.finishLocal(reqToggled.sessionId!)
    await fx.waitReportsSettled('Toggled to project')
    expect(fx.archivedIds).not.toContain(reqToggled.sessionId!)
    expect((await fx.requestOf(fx.privateBot.id, reqToggled.id))?.archivedAt).toBeNull()

    fx.botRefs.set(reqToggled.sessionId!, {
      ...fx.botRefs.get(reqToggled.sessionId!)!,
      visibility: 'bot_private',
    })
    fx.manager.onWorkVisibilityChanged(reqToggled.sessionId!, 'bot_private')
    await fx.internal.deliveryActions.sweepDeliveries()
    expect(fx.archivedIds).not.toContain(reqToggled.sessionId!)
    expect((await fx.requestOf(fx.privateBot.id, reqToggled.id))?.archivedAt).toBeNull()

    const reqLiveRefOnly = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Live ref project only',
      prompt: 'Check',
      level: 'read',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    fx.botRefs.set(reqLiveRefOnly.sessionId!, {
      ...fx.botRefs.get(reqLiveRefOnly.sessionId!)!,
      visibility: 'project',
    })
    await fx.finishLocal(reqLiveRefOnly.sessionId!)
    await fx.waitReportsSettled('Live ref project only')
    expect(fx.archivedIds).not.toContain(reqLiveRefOnly.sessionId!)
  })

  it('syncs remote visibility toggles via onWorkVisibilityChanged and remote session_update events', async () => {
    const fx = await setup()

    // Explicit and inherited remote project sessions stay unarchived.
    const reqExplicit = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Remote explicit project',
      prompt: 'Inspect remote',
      visibility: 'project',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    await fx.finishRemote(reqExplicit.sessionId!)
    await fx.waitReportsSettled('Remote explicit project')
    expect(fx.remoteArchived).not.toContainEqual({
      hostId: 'remote-box',
      sessionId: reqExplicit.sessionId!,
    })

    const reqInherited = await fx.manager.dispatch({
      botId: fx.projectBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Remote inherited project',
      prompt: 'Inspect remote',
      source: { kind: 'main', sessionId: fx.projectMain },
    })
    await fx.finishRemote(reqInherited.sessionId!)
    await fx.waitReportsSettled('Remote inherited project')
    expect(fx.remoteArchived).not.toContainEqual({
      hostId: 'remote-box',
      sessionId: reqInherited.sessionId!,
    })

    // Remote bot_private -> project via onWorkVisibilityChanged stays unarchived.
    const reqRemoteHookToggle = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Remote toggled via hook',
      prompt: 'Inspect remote',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    fx.manager.onWorkVisibilityChanged(reqRemoteHookToggle.sessionId!, 'project', 'remote-box')
    await fx.finishRemote(reqRemoteHookToggle.sessionId!)
    await fx.waitReportsSettled('Remote toggled via hook')
    expect(fx.remoteArchived).not.toContainEqual({
      hostId: 'remote-box',
      sessionId: reqRemoteHookToggle.sessionId!,
    })
    expect((await fx.requestOf(fx.privateBot.id, reqRemoteHookToggle.id))?.visibility).toBe(
      'project',
    )

    // Remote bot_private -> project via session_update stays unarchived.
    const reqRemoteEventToggle = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Remote toggled via event',
      prompt: 'Inspect remote',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    await fx.finishRemote(reqRemoteEventToggle.sessionId!, 'project')
    await fx.waitReportsSettled('Remote toggled via event')
    expect(fx.remoteArchived).not.toContainEqual({
      hostId: 'remote-box',
      sessionId: reqRemoteEventToggle.sessionId!,
    })
    expect((await fx.requestOf(fx.privateBot.id, reqRemoteEventToggle.id))?.visibility).toBe(
      'project',
    )

    // Remote project -> bot_private via session_update before turn end auto-archives.
    const reqRemoteBackPrivate = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Remote switched back private',
      prompt: 'Inspect remote',
      visibility: 'project',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    await fx.finishRemote(reqRemoteBackPrivate.sessionId!, 'bot_private')
    await vi.waitFor(() =>
      expect(fx.remoteArchived).toContainEqual({
        hostId: 'remote-box',
        sessionId: reqRemoteBackPrivate.sessionId!,
      }),
    )
    expect(
      (await fx.requestOf(fx.privateBot.id, reqRemoteBackPrivate.id))?.archivedAt,
    ).not.toBeNull()
  })

  it('does not mark request archived on rejection, clears autoArchivingWork, and succeeds on retry', async () => {
    let rejectLocal = true
    const fx = await setup({
      onArchiveSession: async () => {
        if (rejectLocal) {
          throw new Error('Only idle private Bot work sessions can be auto-archived.')
        }
      },
      rejectRemoteArchive: true,
    })

    const reqLocalReject = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Local archive rejected',
      prompt: 'Check',
      level: 'read',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    await fx.finishLocal(reqLocalReject.sessionId!)
    await fx.waitReportsSettled('Local archive rejected')
    expect(fx.localArchiveAttempts()).toBe(1)
    expect(fx.internal.autoArchivingWork.size).toBe(0)
    expect(fx.archivedIds).toEqual([])
    expect((await fx.requestOf(fx.privateBot.id, reqLocalReject.id))?.archivedAt).toBeNull()

    const reqRemoteReject = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Remote archive rejected',
      prompt: 'Check',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    await fx.finishRemote(reqRemoteReject.sessionId!)
    await fx.waitReportsSettled('Remote archive rejected')
    expect(fx.remoteArchiveAttempts()).toBe(1)
    expect(fx.internal.autoArchivingWork.size).toBe(0)
    expect(fx.remoteArchived).toEqual([])
    expect((await fx.requestOf(fx.privateBot.id, reqRemoteReject.id))?.archivedAt).toBeNull()

    rejectLocal = false
    fx.setRejectRemoteArchive(false)
    expect(
      await fx.internal.deliveryActions.maybeAutoArchiveFinishedWork(
        fx.internal.requests.get(reqLocalReject.id)!,
      ),
    ).toBe(true)
    expect(
      await fx.internal.deliveryActions.maybeAutoArchiveFinishedWork(
        fx.internal.requests.get(reqRemoteReject.id)!,
      ),
    ).toBe(true)
    expect(fx.localArchiveAttempts()).toBe(2)
    expect(fx.remoteArchiveAttempts()).toBe(2)
    expect(fx.archivedIds).toContain(reqLocalReject.sessionId!)
    expect(fx.remoteArchived).toContainEqual({
      hostId: 'remote-box',
      sessionId: reqRemoteReject.sessionId!,
    })
    expect((await fx.requestOf(fx.privateBot.id, reqLocalReject.id))?.archivedAt).not.toBeNull()
    expect((await fx.requestOf(fx.privateBot.id, reqRemoteReject.id))?.archivedAt).not.toBeNull()
  })

  it('preserves newer remote visibility across out-of-order session_update deliveries in both directions', async () => {
    let entered = Promise.withResolvers<void>()
    let release = Promise.withResolvers<void>()
    const fx = await setup({
      onWorkDelivery: async (call) => {
        if (call.op !== 'read') return { result: 'gone' }
        entered.resolve()
        await release.promise
        return { delivery: null }
      },
    })

    const wtBot = await fx.manager.create({
      name: 'WtBot',
      handle: 'wt-bot-vis',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: 'remote-box', path: '/srv/app', level: 'commands' }],
    })
    const wtMain = await fx.manager.ensureMainSession(wtBot.id)

    // Case A: slow project update waits on pullRemoteDelivery; newer bot_private wins.
    const reqA = await fx.manager.dispatch({
      botId: wtBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Out-of-order A',
      prompt: 'Check',
      level: 'commands',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: wtMain },
    })
    const slowA = fx.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: reqA.sessionId!,
      status: 'running',
      permissionCount: 0,
      deliveryAt: 1000,
      visibility: 'project',
    })
    await entered.promise
    await fx.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: reqA.sessionId!,
      status: 'running',
      permissionCount: 0,
      visibility: 'bot_private',
    })
    release.resolve()
    await slowA
    expect((await fx.requestOf(wtBot.id, reqA.id))?.visibility).toBe('bot_private')

    // Case B: slow bot_private ready update waits on pullRemoteDelivery; newer project wins and skips auto-archive.
    entered = Promise.withResolvers<void>()
    release = Promise.withResolvers<void>()
    const reqB = await fx.manager.dispatch({
      botId: wtBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Out-of-order B',
      prompt: 'Check',
      level: 'commands',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: wtMain },
    })
    const slowB = fx.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: reqB.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: 2000,
      lastTurnReason: 'end_turn',
      deliveryAt: 2000,
      visibility: 'bot_private',
    })
    await entered.promise
    await fx.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: reqB.sessionId!,
      status: 'running',
      permissionCount: 0,
      visibility: 'project',
    })
    release.resolve()
    await slowB
    await fx.waitReportsSettled('Out-of-order B')
    expect((await fx.requestOf(wtBot.id, reqB.id))?.visibility).toBe('project')
    expect(fx.remoteArchived).not.toContainEqual({
      hostId: 'remote-box',
      sessionId: reqB.sessionId!,
    })

    // Case C: slow project ready update waits on pullRemoteDelivery; newer bot_private wins and auto-archives.
    entered = Promise.withResolvers<void>()
    release = Promise.withResolvers<void>()
    const reqC = await fx.manager.dispatch({
      botId: wtBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Out-of-order C',
      prompt: 'Check',
      level: 'commands',
      visibility: 'project',
      source: { kind: 'main', sessionId: wtMain },
    })
    const slowC = fx.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: reqC.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: 3000,
      lastTurnReason: 'end_turn',
      deliveryAt: 3000,
      visibility: 'project',
    })
    await entered.promise
    await fx.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: reqC.sessionId!,
      status: 'running',
      permissionCount: 0,
      visibility: 'bot_private',
    })
    release.resolve()
    await slowC
    expect((await fx.requestOf(wtBot.id, reqC.id))?.visibility).toBe('bot_private')
    await vi.waitFor(() =>
      expect(fx.remoteArchived).toContainEqual({
        hostId: 'remote-box',
        sessionId: reqC.sessionId!,
      }),
    )
  })

  it('does not settle BotManager.detachSession as archived when teardown throws conflict', async () => {
    const fx = await setup()
    h.bridge.detachSession = vi
      .fn()
      .mockRejectedValueOnce(new HostError('conflict', 'Session is archiving.'))
      .mockResolvedValueOnce(true)

    const req = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Detach during teardown',
      prompt: 'Inspect',
      level: 'read',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })

    await expect(fx.manager.detachSession(req.sessionId!)).rejects.toMatchObject({
      code: 'conflict',
    })
    expect((await fx.requestOf(fx.privateBot.id, req.id))?.archivedAt).toBeNull()

    await expect(fx.manager.detachSession(req.sessionId!)).resolves.toEqual({ ok: true })
    expect((await fx.requestOf(fx.privateBot.id, req.id))?.archivedAt).not.toBeNull()
  })

  it('preserves newer remote visibility interleaved during find_request_session recovery', async () => {
    let entered = Promise.withResolvers<void>()
    let release = Promise.withResolvers<void>()
    let nextMatch: unknown = null
    const fx = await setup({
      onFindRequestSession: async () => nextMatch,
      onWorkDelivery: async (call) => {
        if (call.op !== 'read') return { result: 'gone' }
        entered.resolve()
        await release.promise
        return { delivery: null }
      },
    })

    const wtBot = await fx.manager.create({
      name: 'RecoverWtBot',
      handle: 'recover-wt-bot-vis',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: 'remote-box', path: '/srv/app', level: 'commands' }],
    })
    const wtMain = await fx.manager.ensureMainSession(wtBot.id)

    // Direction 1: stale bot_private snapshot with archivedAt vs newer interleaved project event.
    fx.failNextDispatch()
    const req1 = await fx.manager.dispatch({
      botId: wtBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Recover 1',
      prompt: 'Check',
      level: 'commands',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: wtMain },
    })
    expect(req1.status).toBe('waiting_host')
    expect(req1.sessionId).toBeNull()
    nextMatch = {
      sessionId: 'recovered-1',
      branch: 'kettu/recovered-1',
      worktree: true,
      createdAt: 1,
      deliveryAt: 1000,
      state: {
        status: 'ready',
        permissionCount: 0,
        error: null,
        lastTurnEndedAt: 1000,
        lastTurnReason: 'end_turn',
        workPending: false,
        archivedAt: 1500,
        visibility: 'bot_private',
      },
    }
    const resuming1 = fx.manager.retryPending(req1.id)
    await entered.promise
    await fx.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: 'recovered-1',
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: 1000,
      lastTurnReason: 'end_turn',
      archivedAt: 1500,
      visibility: 'project',
    })
    release.resolve()
    await resuming1
    const after1 = await fx.requestOf(wtBot.id, req1.id)
    expect(after1?.visibility).toBe('project')
    expect(after1?.archivedAt).toBe(1500)

    // Direction 2: stale project snapshot with archivedAt vs newer interleaved bot_private event.
    entered = Promise.withResolvers<void>()
    release = Promise.withResolvers<void>()
    nextMatch = null
    fx.failNextDispatch()
    const req2 = await fx.manager.dispatch({
      botId: wtBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Recover 2',
      prompt: 'Check',
      level: 'commands',
      visibility: 'project',
      source: { kind: 'main', sessionId: wtMain },
    })
    expect(req2.status).toBe('waiting_host')
    expect(req2.sessionId).toBeNull()
    nextMatch = {
      sessionId: 'recovered-2',
      branch: 'kettu/recovered-2',
      worktree: true,
      createdAt: 1,
      deliveryAt: 2000,
      state: {
        status: 'ready',
        permissionCount: 0,
        error: null,
        lastTurnEndedAt: 2000,
        lastTurnReason: 'end_turn',
        workPending: false,
        archivedAt: 1500,
        visibility: 'project',
      },
    }
    const resuming2 = fx.manager.retryPending(req2.id)
    await entered.promise
    await fx.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: 'recovered-2',
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: 2000,
      lastTurnReason: 'end_turn',
      archivedAt: 1500,
      visibility: 'bot_private',
    })
    release.resolve()
    await resuming2
    expect((await fx.requestOf(wtBot.id, req2.id))?.visibility).toBe('bot_private')
  })

  it('applies remote onWorkVisibilityChanged after an in-flight pre-change session_update and ignores older session_state probes', async () => {
    const fx = await setup()

    const reqPrivate = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Remote toggle after pre-change event',
      prompt: 'Check',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    const olderProbeState = tagVis({
      status: 'running',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      workPending: false,
      visibility: 'bot_private' as const,
    })
    await fx.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: reqPrivate.sessionId!,
      status: 'running',
      permissionCount: 0,
      visibility: 'bot_private',
    })
    fx.manager.onWorkVisibilityChanged(reqPrivate.sessionId!, 'project', 'remote-box')
    expect((await fx.requestOf(fx.privateBot.id, reqPrivate.id))?.visibility).toBe('project')

    // An older session_state probe sampled before the toggle must not revert visibility.
    await fx.internal.applySessionState(fx.internal.requests.get(reqPrivate.id)!, olderProbeState)
    expect((await fx.requestOf(fx.privateBot.id, reqPrivate.id))?.visibility).toBe('project')
    await fx.finishRemote(reqPrivate.sessionId!)
    await fx.waitReportsSettled('Remote toggle after pre-change event')
    expect(fx.remoteArchived).not.toContainEqual({
      hostId: 'remote-box',
      sessionId: reqPrivate.sessionId!,
    })

    const reqProject = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Remote private toggle after pre-change event',
      prompt: 'Check',
      visibility: 'project',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    const olderProjectProbe = tagVis({
      status: 'running',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: null,
      workPending: false,
      visibility: 'project' as const,
    })
    await fx.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: reqProject.sessionId!,
      status: 'running',
      permissionCount: 0,
      visibility: 'project',
    })
    fx.manager.onWorkVisibilityChanged(reqProject.sessionId!, 'bot_private', 'remote-box')
    expect((await fx.requestOf(fx.privateBot.id, reqProject.id))?.visibility).toBe('bot_private')
    await fx.internal.applySessionState(fx.internal.requests.get(reqProject.id)!, olderProjectProbe)
    expect((await fx.requestOf(fx.privateBot.id, reqProject.id))?.visibility).toBe('bot_private')
    await fx.finishRemote(reqProject.sessionId!)
    await vi.waitFor(() =>
      expect(fx.remoteArchived).toContainEqual({
        hostId: 'remote-box',
        sessionId: reqProject.sessionId!,
      }),
    )
  })

  it('delivers left-to-user waiting_user work when a ready update also changes visibility', async () => {
    const fx = await setup()

    // 1. Remote onRemoteEvent path (manager.ts:15364 -> 16924): bot_private -> project.
    fx.setClock(100)
    const reqRemoteProject = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Waiting remote project flip',
      prompt: 'Check',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    const liveRemoteProject = fx.internal.requests.get(reqRemoteProject.id)!
    liveRemoteProject.status = 'waiting_user'
    liveRemoteProject.interruptions = 4
    liveRemoteProject.updatedAt = 100

    fx.setClock(300)
    await fx.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: reqRemoteProject.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: 200,
      lastTurnReason: 'end_turn',
      visibility: 'project',
    })
    await fx.waitReportsSettled('Waiting remote project flip')
    const afterRemoteProject = await fx.requestOf(fx.privateBot.id, reqRemoteProject.id)
    expect(afterRemoteProject?.status).toBe('delivered')
    expect(afterRemoteProject?.visibility).toBe('project')
    expect(afterRemoteProject?.updatedAt).toBe(300)
    expect(fx.remoteArchived).not.toContainEqual({
      hostId: 'remote-box',
      sessionId: reqRemoteProject.sessionId!,
    })

    // 2. Direct recordSessionState path (manager.ts:16924): project -> bot_private.
    fx.setClock(100)
    const reqStatePrivate = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Waiting state private flip',
      prompt: 'Check',
      visibility: 'project',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    const liveStatePrivate = fx.internal.requests.get(reqStatePrivate.id)!
    liveStatePrivate.status = 'waiting_user'
    liveStatePrivate.interruptions = 4
    liveStatePrivate.updatedAt = 100

    fx.setClock(300)
    await fx.internal.applySessionState(liveStatePrivate, {
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: 200,
      lastTurnReason: 'end_turn',
      workPending: false,
      visibility: 'bot_private',
    })
    const afterStatePrivate = await fx.requestOf(fx.privateBot.id, reqStatePrivate.id)
    expect(afterStatePrivate?.status).toBe('delivered')
    expect(afterStatePrivate?.visibility).toBe('bot_private')
    expect(afterStatePrivate?.updatedAt).toBe(300)
    await vi.waitFor(() =>
      expect(fx.remoteArchived).toContainEqual({
        hostId: 'remote-box',
        sessionId: reqStatePrivate.sessionId!,
      }),
    )

    // 3. Explicit local and remote toggle calls still stamp updatedAt to now().
    fx.setClock(100)
    const reqToggle = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Explicit toggle timestamp',
      prompt: 'Check',
      level: 'read',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    fx.internal.requests.get(reqToggle.id)!.updatedAt = 100

    fx.setClock(400)
    fx.manager.onWorkVisibilityChanged(reqToggle.sessionId!, 'project')
    expect((await fx.requestOf(fx.privateBot.id, reqToggle.id))?.updatedAt).toBe(400)

    fx.setClock(100)
    const reqRemoteToggle = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Explicit remote toggle timestamp',
      prompt: 'Check',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    fx.internal.requests.get(reqRemoteToggle.id)!.updatedAt = 100

    fx.setClock(500)
    fx.manager.onWorkVisibilityChanged(reqRemoteToggle.sessionId!, 'project', 'remote-box')
    expect((await fx.requestOf(fx.privateBot.id, reqRemoteToggle.id))?.updatedAt).toBe(500)
  })

  it('stamps onRemoteEvent before awaiting load() so synchronous onWorkVisibilityChanged wins', async () => {
    const fx = await setup()

    // Case 1: stale bot_private ready event yields at load(); sync project toggle wins and skips archive.
    const reqProject = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Microtask race project',
      prompt: 'Check',
      visibility: 'bot_private',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    const stalePrivateEvent = fx.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: reqProject.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: 2_000,
      lastTurnReason: 'end_turn',
      visibility: 'bot_private',
    })
    fx.manager.onWorkVisibilityChanged(reqProject.sessionId!, 'project', 'remote-box')
    await stalePrivateEvent
    await fx.waitReportsSettled('Microtask race project')
    expect((await fx.requestOf(fx.privateBot.id, reqProject.id))?.visibility).toBe('project')
    expect(fx.remoteArchived).not.toContainEqual({
      hostId: 'remote-box',
      sessionId: reqProject.sessionId!,
    })

    // Case 2: stale project ready event yields at load(); sync bot_private toggle wins and auto-archives.
    const reqPrivate = await fx.manager.dispatch({
      botId: fx.privateBot.id,
      targetHostId: 'remote-box',
      projectPath: '/srv/app',
      title: 'Microtask race private',
      prompt: 'Check',
      visibility: 'project',
      source: { kind: 'main', sessionId: fx.privateMain },
    })
    const staleProjectEvent = fx.manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'remote-box',
      sessionId: reqPrivate.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: 3_000,
      lastTurnReason: 'end_turn',
      visibility: 'project',
    })
    fx.manager.onWorkVisibilityChanged(reqPrivate.sessionId!, 'bot_private', 'remote-box')
    await staleProjectEvent
    expect((await fx.requestOf(fx.privateBot.id, reqPrivate.id))?.visibility).toBe('bot_private')
    await vi.waitFor(() =>
      expect(fx.remoteArchived).toContainEqual({
        hostId: 'remote-box',
        sessionId: reqPrivate.sessionId!,
      }),
    )
  })
})

describe('BotManager per-routine reportPolicy completion filtering (#7835)', () => {
  let tmpDir: string
  let h: ReturnType<typeof createHarness>

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-routine-report-policy-'))
    h = createHarness(tmpDir)
  })

  afterEach(async () => {
    await h.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  function makeRoutineStub(id: string, name: string, reportPolicy?: RoutineReportPolicy): Routine {
    return {
      id,
      name,
      prompt: `Run ${name}`,
      agentId: 'claude-code',
      projectPath: '/Users/dev/app',
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: 1 } },
      scope: { level: 'read', web: false },
      ...(reportPolicy !== undefined ? { reportPolicy } : {}),
      timeLimitMinutes: 60,
      keptRunSessions: 100,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
      checkedThrough: 1,
    }
  }

  function makeRunStub(id: string, routineId: string): RoutineRun {
    return {
      id,
      routineId,
      trigger: 'schedule',
      scheduledFor: 1,
      count: 1,
      status: 'running',
      reason: null,
      sessionId: null,
      startedAt: 1,
      endedAt: null,
      workingMs: 0,
      stopReason: null,
      error: null,
      output: null,
      usage: null,
      changedFiles: [],
      seen: false,
    }
  }

  async function waitForDebounce(ms = 40): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms))
  }

  describe('Routine timeout reports (#14229)', () => {
    async function start(
      policy: RoutineReportPolicy,
      routineReportPolicy?: BotManagerDeps['routineReportPolicy'],
    ) {
      const manager = h.makeManager({ reportDebounceMs: 60_000, routineReportPolicy })
      const bot = await manager.create({ name: 'Timer', handle: 'timer', agentId: 'claude-code' })
      const main = await manager.ensureMainSession(bot.id)
      const routine = makeRoutineStub('r-000000000050', 'Daily', policy)
      const sessionId = 'daily-session'
      const run = { ...makeRunStub('run-daily', routine.id), sessionId }
      await manager.recordRoutineRun({
        botId: bot.id,
        routine,
        run,
        sessionId,
        projectPath: routine.projectPath!,
        agentId: routine.agentId,
        scope: routine.scope,
      })
      const inside = manager as unknown as {
        bots: Map<string, Bot>
        requests: Map<string, BotRequest>
        flushMainReports(botId: string): Promise<void>
        persistRequests(): Promise<void>
        pendingReports: Map<string, BotRequest[]>
        reportTimers: Map<string, ReturnType<typeof setTimeout>>
        handoffs: Map<string, BotHandoffRecord>
        supersede(retried: BotRequest, next: BotRequest): void
        deliveryTriage: { markPending(id: string): void; hasPending(id: string): boolean }
        isStoppingSession(hostId: string | null, sessionId: string): boolean
      }
      const turn = (lastTurnReason: 'end_turn' | 'cancelled') =>
        manager.onLocalSessionUpdate({
          sessionId,
          origin: 'routine',
          status: 'ready',
          permissionCount: 0,
          lastTurnEndedAt: Date.now(),
          lastTurnReason,
        })
      const finish = (status: RoutineRun['status'] = 'timed_out') =>
        manager.notifyRoutineRunEnded(bot.id, routine, { ...run, status, endedAt: Date.now() })
      const flush = () => inside.flushMainReports(bot.id)
      return { manager, inside, bot, main, routine, turn, finish, flush }
    }

    it.each([
      ['always', 'timed_out', 1],
      ['on_error', 'timed_out', 1],
      ['never', 'timed_out', 0],
      ['always', 'cancelled', 0],
    ] as const)('%s: %s after cancellation sends %i reports', async (policy, status, count) => {
      const { main, turn, finish, flush } = await start(policy)
      await turn('cancelled')
      await finish(status)
      await flush()
      expect(h.sentMessages.map((m) => m.sessionId)).toEqual(count ? [main] : [])
      if (count) expect(h.sentMessages[0]!.text).toContain('timed_out')
    })

    it.each(['always', 'on_error'] as const)('%s: timeout before end_turn', async (policy) => {
      const { main, turn, finish, flush } = await start(policy)
      await finish()
      await flush()
      await turn('end_turn')
      await flush()
      expect(h.sentMessages).toMatchObject([
        { sessionId: main, text: expect.stringContaining('timed_out') },
      ])
    })

    it.each([
      ['always', 'flush during read'],
      ['on_error', 'flush during read'],
      ['always', 'timeout first'],
      ['always', 'reply first'],
      ['on_error', 'timeout first'],
      ['on_error', 'reply first'],
    ] as const)('%s: racing reply and timeout (%s)', async (policy, order) => {
      const { inside, main, turn, finish, flush } = await start(policy)
      const reading = Promise.withResolvers<void>()
      const reply = Promise.withResolvers<string>()
      vi.mocked(h.bridge.readLatestReply).mockImplementationOnce(() => {
        reading.resolve()
        return reply.promise
      })
      const update = turn('end_turn')
      await reading.promise
      if (order !== 'reply first') await finish()
      if (order === 'flush during read') await flush()
      reply.resolve('Done')
      await update
      if (order === 'reply first') await finish()
      expect([...inside.requests.values()][0]!.status).toBe('failed')
      if (order !== 'flush during read') expect(h.sentMessages).toHaveLength(0)
      await flush()
      expect(h.sentMessages).toMatchObject([
        { sessionId: main, text: expect.stringContaining('timed_out') },
      ])
    })

    it.each([
      ['always', 'timed_out'],
      ['on_error', 'timed_out'],
      ['always', 'succeeded'],
    ] as const)('%s: %s after end_turn has finished', async (policy, status) => {
      const { main, turn, finish, flush } = await start(policy)
      await turn('end_turn')
      await flush()
      expect(h.sentMessages).toHaveLength(policy === 'always' ? 1 : 0)
      await finish(status)
      await flush()
      expect(h.sentMessages.map((m) => m.sessionId)).toEqual([main])
      if (policy === 'on_error') expect(h.sentMessages[0]!.text).toContain('timed_out')
    })

    it.each(['paused', 'inactive', 'limit', 'rejected'] as const)(
      'reports a timeout after the success dispatch was %s',
      async (reason) => {
        const { inside, bot, main, turn, finish, flush } = await start('always')
        await turn('end_turn')
        const current = inside.bots.get(bot.id)!
        if (reason === 'paused') inside.bots.set(bot.id, { ...current, paused: true })
        if (reason === 'inactive') h.sessions.get(main)!.archived = true
        if (reason === 'limit') {
          inside.bots.set(bot.id, {
            ...current,
            limits: { ...current.limits, maxUnattendedRounds: 0 },
          })
        }
        if (reason === 'rejected')
          vi.mocked(h.bridge.sendMessage).mockRejectedValueOnce(new Error('Offline'))
        await flush()
        expect(h.sentMessages).toHaveLength(0)
        inside.bots.set(bot.id, current)
        h.sessions.get(main)!.archived = false
        await finish()
        await flush()
        expect(h.sentMessages).toMatchObject([
          { sessionId: main, text: expect.stringContaining('timed_out') },
        ])
      },
    )

    it.each(['timeout', 'rework'] as const)(
      'does not dispatch an old batch after a %s while a sibling chat is sending',
      async (event) => {
        const { manager, inside, bot, main, turn, finish, flush } = await start('always')
        const sibling = await manager.openSiblingChat({
          callerSessionId: main,
          title: 'Checks',
          brief: 'Check the build.',
          startTurn: false,
        })
        await turn('end_turn')
        const batch = inside.pendingReports.get(bot.id)!
        const request = batch[0]!
        const other: BotRequest = {
          ...request,
          id: 'other',
          sessionId: 'other-session',
          source: { kind: 'main', sessionId: sibling.sessionId },
        }
        inside.requests.set(other.id, other)
        batch.push(other)
        const sending = Promise.withResolvers<string>()
        const sent = Promise.withResolvers<void>()
        vi.mocked(h.bridge.sendMessage).mockImplementationOnce((sessionId) => {
          sending.resolve(sessionId)
          return sent.promise
        })
        const first = flush()
        expect(await sending.promise).toBe(sibling.sessionId)
        if (event === 'timeout') {
          await finish()
          await flush()
        } else {
          await manager.rearmForRework(null, request.sessionId!)
          expect(request.status).toBe('running')
        }
        sent.resolve()
        await first
        if (event === 'rework') expect(h.sentMessages).toHaveLength(0)
        else
          expect(h.sentMessages).toMatchObject([
            { sessionId: main, text: expect.stringContaining('timed_out') },
          ])
      },
    )

    it.each(['rejected', 'sent', 'archived', 'policy changed'] as const)(
      'settles a timeout arriving during a success send: %s',
      async (result) => {
        let policy: RoutineReportPolicy = 'always'
        const { inside, bot, main, turn, finish, flush } = await start(policy, () => policy)
        const sending = Promise.withResolvers<void>()
        const sent = Promise.withResolvers<void>()
        const send = vi.mocked(h.bridge.sendMessage)
        const original = send.getMockImplementation()!
        send.mockImplementationOnce(async (...args) => {
          sending.resolve()
          await sent.promise
          await original(...args)
        })
        await turn('end_turn')
        const request = inside.pendingReports.get(bot.id)![0]!
        const first = flush()
        await sending.promise
        await finish()
        expect(inside.pendingReports.has(bot.id)).toBe(false)
        if (result === 'archived') request.archivedAt = Date.now()
        if (result === 'policy changed') policy = 'never'
        if (result === 'sent') sent.resolve()
        else sent.reject(new Error('Offline'))
        await first
        expect(inside.pendingReports.has(bot.id)).toBe(result === 'rejected')
        await flush()
        expect(send).toHaveBeenCalledTimes(result === 'rejected' ? 2 : 1)
        if (result === 'rejected') {
          expect(h.sentMessages).toMatchObject([
            { sessionId: main, text: expect.stringContaining('timed_out') },
          ])
        } else expect(h.sentMessages).toHaveLength(result === 'sent' ? 1 : 0)
      },
    )

    it.each([
      'claimed',
      'superseded',
      'replaced',
      'stale during sibling send',
      'silenced during triage',
    ] as const)('keeps the exclusive handoff summary when a Routine is %s', async (reason) => {
      let policy: RoutineReportPolicy = 'always'
      const { manager, inside, bot, main, turn, flush } = await start(policy, () => policy)
      await turn('end_turn')
      const request = inside.pendingReports.get(bot.id)![0]!
      if (reason === 'claimed') await flush()
      const work: BotRequest = {
        ...request,
        id: 'work',
        sessionId: 'work-session',
        title: 'Review',
        source: { kind: 'main', sessionId: main },
      }
      if (reason === 'superseded') request.supersededBy = 'next'
      if (reason === 'replaced') inside.requests.set(request.id, { ...request })
      inside.requests.set(work.id, work)
      inside.handoffs.set('handoff', {
        id: 'handoff',
        botId: bot.id,
        sourceSessionId: 'caller',
        entryId: 'entry',
        prompt: 'Review',
        phase: 'waiting_requests',
        requestIds: [work.id],
        fromBotId: null,
        title: 'Review',
        chain: [bot.id],
        origin: 'owner',
        createdAt: 1,
        updatedAt: 1,
      })
      const batch = [work, request]
      if (reason === 'stale during sibling send' || reason === 'silenced during triage') {
        const sibling = await manager.openSiblingChat({
          callerSessionId: main,
          title: 'Checks',
          brief: 'Check the build.',
          startTurn: false,
        })
        request.delivery = {
          summary: 'Review',
          checks: [],
          checksMs: null,
          rule: null,
          steps: [],
          base: 'main',
          added: 1,
          removed: 0,
          files: 1,
          reportedAt: Date.now(),
          triaging: true,
        }
        inside.deliveryTriage.markPending(request.id)
        const other: BotRequest = {
          ...work,
          id: 'other',
          sessionId: 'other-session',
          source: { kind: 'main', sessionId: sibling.sessionId },
        }
        inside.requests.set(other.id, other)
        batch.push(other)
        vi.mocked(h.bridge.sendMessage).mockImplementationOnce(async () => {
          if (reason === 'silenced during triage') policy = 'never'
          else inside.supersede(request, { ...work, id: 'next', sessionId: 'retry-session' })
        })
      }
      inside.pendingReports.set(bot.id, batch)
      h.sentMessages.length = 0
      await flush()
      expect(inside.deliveryTriage.hasPending(request.id)).toBe(false)
      expect(request.delivery?.triaging).toBeUndefined()
      expect(inside.handoffs.get('handoff')?.phase).toBe('awaiting_summary')
      expect(h.sentMessages).toMatchObject([
        { sessionId: main, text: expect.stringContaining('Review') },
      ])
      expect(h.sentMessages[0]!.text).not.toContain('Daily')
    })

    it('purges a queued copy of an already sent Routine report', async () => {
      const { manager, inside, bot, turn, flush } = await start('always')
      await turn('end_turn')
      const queued = inside.pendingReports.get(bot.id)!
      await flush()
      inside.pendingReports.set(bot.id, queued)
      await manager.list()
      expect(inside.pendingReports.has(bot.id)).toBe(false)
    })

    it('re-arms the timer for a timeout after a deferred success', async () => {
      const { inside, bot, main, turn, finish, flush } = await start('always')
      await turn('end_turn')
      // A real timer removes itself before flushing the pending reports.
      clearTimeout(inside.reportTimers.get(bot.id))
      inside.reportTimers.delete(bot.id)
      vi.spyOn(inside, 'isStoppingSession').mockReturnValueOnce(true)
      await flush()
      expect(inside.pendingReports.get(bot.id)).toHaveLength(1)
      expect(h.sentMessages).toHaveLength(0)
      await finish()
      expect(inside.reportTimers.has(bot.id)).toBe(true)
      expect(inside.pendingReports.get(bot.id)).toHaveLength(1)
      await flush()
      expect(h.sentMessages).toMatchObject([
        { sessionId: main, text: expect.stringContaining('timed_out') },
      ])
    })

    it.each(['flush', 'reconciliation'] as const)(
      'reports a timeout after %s drops a queued success on switching to on_error',
      async (discard) => {
        let policy: RoutineReportPolicy = 'always'
        const { manager, inside, bot, main, turn, finish, flush } = await start(
          policy,
          () => policy,
        )
        await turn('end_turn')
        expect(inside.pendingReports.get(bot.id)).toHaveLength(1)
        policy = 'on_error'
        if (discard === 'flush') await flush()
        else await manager.list()
        expect(inside.pendingReports.has(bot.id)).toBe(false)
        expect(h.sentMessages).toHaveLength(0)
        await finish()
        await flush()
        expect(h.sentMessages).toMatchObject([
          { sessionId: main, text: expect.stringContaining('timed_out') },
        ])
      },
    )

    it('reports to main chat independently of the external destination', async () => {
      const { bot, routine, main, finish, flush } = await start('on_error')
      routine.deliverTo = {
        botId: bot.id,
        channelKey: TG_KEY,
        chatId: 'group',
        direct: false,
        channelTitle: 'Telegram',
        chatTitle: 'Daily',
      }
      await finish()
      await flush()
      expect(h.sentMessages.map((m) => m.sessionId)).toEqual([main])
    })

    it.each(['paused', 'removed', 'archived', 'superseded', 'replaced', 'restarted'] as const)(
      'does not queue a stale report when %s during persistence',
      async (change) => {
        const { inside, bot, finish } = await start('always')
        const req = [...inside.requests.values()][0]!
        const current = inside.bots.get(bot.id)!
        const persist = inside.persistRequests.bind(inside)
        vi.spyOn(inside, 'persistRequests').mockImplementationOnce(async () => {
          await persist()
          if (change === 'paused') inside.bots.set(bot.id, { ...current, paused: true })
          if (change === 'removed') inside.bots.delete(bot.id)
          if (change === 'archived') req.archivedAt = Date.now()
          if (change === 'superseded') req.supersededBy = 'next'
          if (change === 'replaced') inside.requests.set(req.id, { ...req })
          if (change === 'restarted') req.status = 'running'
        })
        await finish()
        expect(inside.pendingReports.has(bot.id)).toBe(false)
      },
    )
  })

  it('filters routine completion reports for always, on_error (success vs failure/expiry), and never while preserving run records', async () => {
    let clock = 1_700_000_000_000
    const livePolicies = new Map<string, RoutineReportPolicy>()
    let nextReply = 'Routine note saved.'
    const manager = h.makeManager({
      now: () => clock,
      reportDebounceMs: 10,
      routineReportPolicy: (routineId) => livePolicies.get(routineId) ?? null,
      sessions: {
        ...h.bridge,
        readLatestReply: vi.fn(async () => nextReply),
      },
    })
    await manager.load()
    const bot = await manager.create({
      name: 'Notes Bot',
      handle: 'notes-bot-7835',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })
    const mainSessionId = await manager.ensureMainSession(bot.id)
    h.sentMessages.length = 0

    // 1. Default omitted policy ('always') reports succeeded runs to main chat.
    const defaultRoutine = makeRoutineStub('r-000000000001', 'Default Sync')
    await manager.recordRoutineRun({
      botId: bot.id,
      routine: defaultRoutine,
      run: makeRunStub('run-default-ok', defaultRoutine.id),
      sessionId: 'sess-default-ok',
      projectPath: '/Users/dev/app',
      agentId: 'claude-code',
      scope: { level: 'read', web: false },
    })
    // Its session tells of itself as it starts, which must not count as taken from the Bot (#13697).
    await manager.onLocalSessionUpdate({
      sessionId: 'sess-default-ok',
      status: 'running',
      permissionCount: 0,
      origin: 'routine',
    })
    expect((await manager.workOf(bot.id))[0]?.archivedAt).toBeNull()
    await manager.onLocalSessionUpdate({
      sessionId: 'sess-default-ok',
      status: 'ready',
      permissionCount: 0,
      origin: 'routine',
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() => {
      expect(h.sentMessages).toHaveLength(1)
    })
    expect(h.sentMessages[0]!.sessionId).toBe(mainSessionId)
    expect(h.sentMessages[0]!.text).toContain('[Bot work report')
    expect(h.sentMessages[0]!.text).toContain('Default Sync')
    h.sentMessages.length = 0

    // 2. 'on_error' suppresses successful completion reports while preserving run record & summary.
    const onErrorRoutine = makeRoutineStub('r-000000000002', 'OnError Sync', 'on_error')
    livePolicies.set(onErrorRoutine.id, 'on_error')
    nextReply = 'Wrote daily note cleanly.'
    await manager.recordRoutineRun({
      botId: bot.id,
      routine: onErrorRoutine,
      run: makeRunStub('run-onerror-ok', onErrorRoutine.id),
      sessionId: 'sess-onerror-ok',
      projectPath: '/Users/dev/app',
      agentId: 'claude-code',
      scope: { level: 'read', web: false },
    })
    await manager.onLocalSessionUpdate({
      sessionId: 'sess-onerror-ok',
      status: 'ready',
      permissionCount: 0,
      origin: 'routine',
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    await waitForDebounce()
    expect(h.sentMessages).toHaveLength(0)
    const onErrorOkReq = (await manager.workOf(bot.id)).find(
      (r) => r.sessionId === 'sess-onerror-ok',
    )
    expect(onErrorOkReq?.status).toBe('delivered')
    expect(onErrorOkReq?.summary).toBe('Wrote daily note cleanly.')

    // 3. 'on_error' DOES report failed runs to main chat.
    await manager.recordRoutineRun({
      botId: bot.id,
      routine: onErrorRoutine,
      run: makeRunStub('run-onerror-fail', onErrorRoutine.id),
      sessionId: 'sess-onerror-fail',
      projectPath: '/Users/dev/app',
      agentId: 'claude-code',
      scope: { level: 'read', web: false },
    })
    await manager.onLocalSessionUpdate({
      sessionId: 'sess-onerror-fail',
      status: 'failed',
      permissionCount: 0,
      origin: 'routine',
      error: 'Database unreachable',
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: null,
    })
    await vi.waitFor(() => {
      expect(h.sentMessages).toHaveLength(1)
    })
    expect(h.sentMessages[0]!.sessionId).toBe(mainSessionId)
    expect(h.sentMessages[0]!.text).toContain('OnError Sync')
    expect(h.sentMessages[0]!.text).toContain('Database unreachable')
    h.sentMessages.length = 0

    // 4. 'never' suppresses both succeeded AND failed runs, while preserving history and errors.
    const neverRoutine = makeRoutineStub('r-000000000003', 'Silent Note Job', 'never')
    livePolicies.set(neverRoutine.id, 'never')
    nextReply = 'Appended silent entry.'
    await manager.recordRoutineRun({
      botId: bot.id,
      routine: neverRoutine,
      run: makeRunStub('run-never-ok', neverRoutine.id),
      sessionId: 'sess-never-ok',
      projectPath: '/Users/dev/app',
      agentId: 'claude-code',
      scope: { level: 'read', web: false },
    })
    await manager.onLocalSessionUpdate({
      sessionId: 'sess-never-ok',
      status: 'ready',
      permissionCount: 0,
      origin: 'routine',
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    await manager.recordRoutineRun({
      botId: bot.id,
      routine: neverRoutine,
      run: makeRunStub('run-never-fail', neverRoutine.id),
      sessionId: 'sess-never-fail',
      projectPath: '/Users/dev/app',
      agentId: 'claude-code',
      scope: { level: 'read', web: false },
    })
    await manager.onLocalSessionUpdate({
      sessionId: 'sess-never-fail',
      status: 'failed',
      permissionCount: 0,
      origin: 'routine',
      error: 'Silent job timeout',
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: null,
    })
    await waitForDebounce()
    expect(h.sentMessages).toHaveLength(0)

    const work = await manager.workOf(bot.id)
    const neverOkReq = work.find((r) => r.sessionId === 'sess-never-ok')
    const neverFailReq = work.find((r) => r.sessionId === 'sess-never-fail')
    expect(neverOkReq?.status).toBe('delivered')
    expect(neverOkReq?.summary).toBe('Appended silent entry.')
    expect(neverFailReq?.status).toBe('failed')
    expect(neverFailReq?.error).toBe('Silent job timeout')
  })

  it('coalesces mixed batches with only tasks requiring reports and honors live policy updates before flush', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let clock = 1_700_000_000_000
      const livePolicies = new Map<string, RoutineReportPolicy>()
      const manager = h.makeManager({
        now: () => clock,
        reportDebounceMs: 30,
        routineReportPolicy: (routineId) => livePolicies.get(routineId) ?? null,
      })
      await manager.load()
      const bot = await manager.create({
        name: 'Batch Bot',
        handle: 'batch-bot-7835',
        agentId: 'claude-code',
        grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      })
      const mainSessionId = await manager.ensureMainSession(bot.id)
      h.sentMessages.length = 0

      // Prepare 4 routine runs + 1 regular main-chat task finishing within the same debounce window.
      const rNever = makeRoutineStub('r-000000000010', 'Quiet Never', 'never')
      const rOnErrorOk = makeRoutineStub('r-000000000011', 'Quiet OnError OK', 'on_error')
      const rOnErrorFail = makeRoutineStub('r-000000000012', 'Loud OnError Fail', 'on_error')
      const rAlways = makeRoutineStub('r-000000000013', 'Loud Always', 'always')
      livePolicies.set(rNever.id, 'never')
      livePolicies.set(rOnErrorOk.id, 'on_error')
      livePolicies.set(rOnErrorFail.id, 'on_error')
      livePolicies.set(rAlways.id, 'always')

      await manager.recordRoutineRun({
        botId: bot.id,
        routine: rNever,
        run: makeRunStub('run-b1', rNever.id),
        sessionId: 'sess-b1',
        projectPath: '/Users/dev/app',
        agentId: 'claude-code',
        scope: { level: 'read', web: false },
      })
      await manager.recordRoutineRun({
        botId: bot.id,
        routine: rOnErrorOk,
        run: makeRunStub('run-b2', rOnErrorOk.id),
        sessionId: 'sess-b2',
        projectPath: '/Users/dev/app',
        agentId: 'claude-code',
        scope: { level: 'read', web: false },
      })
      await manager.recordRoutineRun({
        botId: bot.id,
        routine: rOnErrorFail,
        run: makeRunStub('run-b3', rOnErrorFail.id),
        sessionId: 'sess-b3',
        projectPath: '/Users/dev/app',
        agentId: 'claude-code',
        scope: { level: 'read', web: false },
      })
      await manager.recordRoutineRun({
        botId: bot.id,
        routine: rAlways,
        run: makeRunStub('run-b4', rAlways.id),
        sessionId: 'sess-b4',
        projectPath: '/Users/dev/app',
        agentId: 'claude-code',
        scope: { level: 'read', web: false },
      })
      const regularWork = await manager.dispatch({
        botId: bot.id,
        targetHostId: null,
        projectPath: '/Users/dev/app',
        title: 'Regular Main Task',
        prompt: 'Do regular work',
        source: { kind: 'main', sessionId: mainSessionId },
      })

      // Finish all five near-simultaneously; fake timers prevent disk I/O from splitting the batch.
      await manager.onLocalSessionUpdate({
        sessionId: 'sess-b1',
        status: 'ready',
        permissionCount: 0,
        origin: 'routine',
        lastTurnEndedAt: (clock += 1000),
        lastTurnReason: 'end_turn',
      })
      await manager.onLocalSessionUpdate({
        sessionId: 'sess-b2',
        status: 'ready',
        permissionCount: 0,
        origin: 'routine',
        lastTurnEndedAt: (clock += 1000),
        lastTurnReason: 'end_turn',
      })
      await manager.onLocalSessionUpdate({
        sessionId: 'sess-b3',
        status: 'failed',
        permissionCount: 0,
        origin: 'routine',
        error: 'API 503',
        lastTurnEndedAt: (clock += 1000),
        lastTurnReason: null,
      })
      await manager.onLocalSessionUpdate({
        sessionId: 'sess-b4',
        status: 'ready',
        permissionCount: 0,
        origin: 'routine',
        lastTurnEndedAt: (clock += 1000),
        lastTurnReason: 'end_turn',
      })
      await manager.onLocalSessionUpdate({
        sessionId: regularWork.sessionId!,
        status: 'ready',
        permissionCount: 0,
        origin: 'routine',
        lastTurnEndedAt: (clock += 1000),
        lastTurnReason: 'end_turn',
      })

      expect(h.sentMessages).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(30)
      expect(h.sentMessages).toHaveLength(1)
      const batchText = h.sentMessages[0]!.text
      expect(batchText).toContain('[Bot work report — 3 items finished]')
      expect(batchText).toContain('Loud OnError Fail')
      expect(batchText).toContain('Loud Always')
      expect(batchText).toContain('Regular Main Task')
      expect(batchText).not.toContain('Quiet Never')
      expect(batchText).not.toContain('Quiet OnError OK')
      h.sentMessages.length = 0

      // Live policy switch to 'never' while already queued in debounce window suppresses flush completely.
      const rDynamic = makeRoutineStub('r-000000000014', 'Dynamic Quiet')
      livePolicies.set(rDynamic.id, 'always')
      await manager.recordRoutineRun({
        botId: bot.id,
        routine: rDynamic,
        run: makeRunStub('run-dyn', rDynamic.id),
        sessionId: 'sess-dyn',
        projectPath: '/Users/dev/app',
        agentId: 'claude-code',
        scope: { level: 'read', web: false },
      })
      await manager.onLocalSessionUpdate({
        sessionId: 'sess-dyn',
        status: 'ready',
        permissionCount: 0,
        origin: 'routine',
        lastTurnEndedAt: (clock += 1000),
        lastTurnReason: 'end_turn',
      })
      // Policy updated to 'never' before the 30ms debounce fires.
      livePolicies.set(rDynamic.id, 'never')
      await vi.advanceTimersByTimeAsync(80)
      expect(h.sentMessages).toHaveLength(0)
    } finally {
      await h.disposeAll()
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('preserves interactive permission prompts and escalations for silent routines without waking main chat on completion', async () => {
    let clock = 1_700_000_000_000
    const escalatedCards: Array<{ mainSessionId: string; requestId: string; title: string }> = []
    const settledCards: Array<{ mainSessionId: string; requestId: string }> = []
    const answeredPermissions: Array<{ workSessionId: string; requestId: string }> = []

    const manager = h.makeManager({
      now: () => clock,
      reportDebounceMs: 10,
      sessions: {
        ...h.bridge,
        addBotWorkRequestEntry: vi.fn(async (mainSessionId, entry) => {
          escalatedCards.push({
            mainSessionId,
            requestId: entry.permission?.requestId ?? '',
            title: entry.workSessionTitle,
          })
          return `esc-entry-${escalatedCards.length}`
        }),
        settleBotWorkRequestEntry: vi.fn((mainSessionId, requestId) => {
          settledCards.push({ mainSessionId, requestId })
          return true
        }),
        respondWorkPermission: vi.fn(async (workSessionId, requestId) => {
          answeredPermissions.push({ workSessionId, requestId })
          return { optionId: 'allow', kind: 'allow_once' as const }
        }),
      },
    })
    await manager.load()
    const bot = await manager.create({
      name: 'Guarded Bot',
      handle: 'guarded-bot-7835',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' }],
    })
    const mainSessionId = await manager.ensureMainSession(bot.id)
    h.sentMessages.length = 0
    h.workReports.length = 0

    const silentRoutine = makeRoutineStub('r-000000000020', 'Silent Guarded Routine', 'never')
    await manager.recordRoutineRun({
      botId: bot.id,
      routine: silentRoutine,
      run: makeRunStub('run-perm-1', silentRoutine.id),
      sessionId: 'sess-perm-1',
      projectPath: '/Users/dev/app',
      agentId: 'claude-code',
      scope: { level: 'read', web: false },
    })

    // 1. Permission request from the silent routine still wakes/escalates normally.
    const snapshot: BotWorkPermissionSnapshot = {
      workSessionId: 'sess-perm-1',
      botId: bot.id,
      requestId: 'perm-req-1',
      toolEntryId: 'tool-1',
      toolTitle: 'Write notes.md',
      toolKind: 'edit',
      agentId: 'claude-code',
      hostId: null,
      hostName: 'Test Mac',
      projectPath: '/Users/dev/app',
      locations: [],
      permission: {
        requestId: 'perm-req-1',
        options: [
          { id: 'allow', name: 'Allow once', kind: 'allow_once' },
          { id: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
      reason: 'outside_scope',
      requiresUser: true,
    }
    await manager.onWorkPermissionRequested(snapshot)
    expect(h.workReports).toHaveLength(1)
    expect(h.workReports[0]!.sessionId).toBe(mainSessionId)

    const escalated = await manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId: 'sess-perm-1',
      requestId: 'perm-req-1',
      reason: 'Needs user confirmation to write notes',
    })
    expect(escalated.entryId).toBe('esc-entry-1')
    expect(escalatedCards).toEqual([
      { mainSessionId, requestId: 'perm-req-1', title: 'Silent Guarded Routine' },
    ])
    const waitingReq = (await manager.workOf(bot.id)).find((r) => r.sessionId === 'sess-perm-1')
    expect(waitingReq?.status).toBe('waiting_user')
    expect(waitingReq?.escalatedEntryId).toBe('esc-entry-1')

    // 2. User answers the escalated card -> permission settles and routine finishes silently.
    await manager.answerEscalatedWorkRequest(mainSessionId, 'perm-req-1', { optionId: 'allow' })
    expect(answeredPermissions).toEqual([{ workSessionId: 'sess-perm-1', requestId: 'perm-req-1' }])
    expect(settledCards).toEqual([{ mainSessionId, requestId: 'perm-req-1' }])

    await manager.onLocalSessionUpdate({
      sessionId: 'sess-perm-1',
      status: 'ready',
      permissionCount: 0,
      origin: 'routine',
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: 'end_turn',
    })
    await waitForDebounce()

    // Completion report is still suppressed while the finished request record stays intact.
    expect(h.sentMessages).toHaveLength(0)
    const finishedReq = (await manager.workOf(bot.id)).find((r) => r.sessionId === 'sess-perm-1')
    expect(finishedReq?.status).toBe('delivered')
    expect(finishedReq?.summary).toBe('Completed work cleanly.')
  })

  it('persists valid source.reportPolicy in BotStorage and strips malformed values on reload', async () => {
    const storage = new BotStorage(tmpDir, () => {})
    const baseReq: BotRequest = {
      id: 'req-rp-1',
      botId: 'bot-abc12345',
      title: 'Silent Job',
      prompt: 'Write note',
      source: {
        kind: 'routine',
        routineId: 'r-000000000030',
        runId: 'run-rp-1',
        reportPolicy: 'never',
      },
      targetHostId: null,
      targetHostName: 'Test Mac',
      targetPlatform: 'darwin',
      projectPath: '/Users/dev/app',
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'read', web: false },
      worktree: false,
      branch: null,
      sessionId: 'sess-rp-1',
      status: 'delivered',
      summary: 'Saved',
      error: null,
      dedupKey: 'routine:run-rp-1',
      createdAt: 1,
      updatedAt: 2,
      startedAt: 1,
      endedAt: 2,
      archivedAt: null,
    }
    const malformedReq = {
      ...baseReq,
      id: 'req-rp-2',
      source: {
        kind: 'routine',
        routineId: 'r-000000000031',
        runId: 'run-rp-2',
        reportPolicy: 'invalid_value',
      },
    } as unknown as BotRequest
    await storage.saveRequests([baseReq, malformedReq])
    const loaded = await storage.loadRequests()
    expect(loaded.find((r) => r.id === 'req-rp-1')?.source.reportPolicy).toBe('never')
    expect(loaded.find((r) => r.id === 'req-rp-2')?.source.reportPolicy).toBeUndefined()
  })

  it('reports expired on_error routine runs and drops persisted silent pendingReports on reload', async () => {
    const manager = h.makeManager({
      reportDebounceMs: 10,
      approvalReleaseMs: 10,
      approvalExpireMs: 25,
      sessions: {
        ...h.bridge,
        addBotWorkRequestEntry: vi.fn(async () => 'esc-exp-1'),
        settleBotWorkRequestEntry: vi.fn(() => true),
        stopSession: vi.fn(async () => {}),
      },
    })
    await manager.load()
    const bot = await manager.create({
      name: 'Expiry Bot',
      handle: 'expiry-bot-7835',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' }],
    })
    const mainSessionId = await manager.ensureMainSession(bot.id)
    h.sentMessages.length = 0

    // 1. An 'on_error' routine whose escalated approval expires reports the expiry to main chat.
    const onErrorRoutine = makeRoutineStub('r-000000000040', 'OnError Expiring', 'on_error')
    await manager.recordRoutineRun({
      botId: bot.id,
      routine: onErrorRoutine,
      run: makeRunStub('run-exp-1', onErrorRoutine.id),
      sessionId: 'sess-exp-1',
      projectPath: '/Users/dev/app',
      agentId: 'claude-code',
      scope: { level: 'read', web: false },
    })
    await manager.onWorkPermissionRequested({
      workSessionId: 'sess-exp-1',
      botId: bot.id,
      requestId: 'perm-exp-1',
      toolEntryId: 'tool-exp-1',
      toolTitle: 'Run migration',
      toolKind: 'execute',
      agentId: 'claude-code',
      hostId: null,
      hostName: 'Test Mac',
      projectPath: '/Users/dev/app',
      locations: [],
      permission: {
        requestId: 'perm-exp-1',
        options: [{ id: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
      reason: 'outside_scope',
      requiresUser: true,
    })
    await manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId: 'sess-exp-1',
      requestId: 'perm-exp-1',
      reason: 'Need owner decision',
    })
    await vi.waitFor(
      () => {
        expect(h.sentMessages).toHaveLength(1)
      },
      { timeout: 10_000 },
    )
    expect(h.sentMessages[0]!.sessionId).toBe(mainSessionId)
    expect(h.sentMessages[0]!.text).toContain('OnError Expiring')
    expect(h.sentMessages[0]!.text).toContain('No one answered within 24 hours')
    await manager.dispose()

    // 2. Restarting with a persisted silent routine request in runtime pendingReports never wakes main chat.
    const storage = new BotStorage(tmpDir, () => {})
    const existingReqs = await storage.loadRequests()
    const now = Date.now()
    const silentReq: BotRequest = {
      id: 'req-persisted-silent',
      botId: bot.id,
      title: 'Persisted Silent Routine',
      prompt: 'Quietly write notes',
      source: {
        kind: 'routine',
        routineId: 'r-000000000041',
        runId: 'run-persisted-silent',
        reportPolicy: 'never',
      },
      targetHostId: null,
      targetHostName: 'Test Mac',
      targetPlatform: 'darwin',
      projectPath: '/Users/dev/app',
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'read', web: false },
      worktree: false,
      branch: null,
      sessionId: 'sess-persisted-silent',
      status: 'delivered',
      summary: 'Quietly done.',
      error: null,
      dedupKey: 'routine:run-persisted-silent',
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      endedAt: now,
      archivedAt: null,
    }
    await storage.saveRequests([...existingReqs, silentReq])
    const runtime = await storage.loadRuntime()
    await storage.saveRuntime({
      ...runtime,
      pendingReports: { [bot.id]: [silentReq.id] },
    })

    h.sentMessages.length = 0
    const reloaded = h.makeManager({
      reportDebounceMs: 10,
    })
    await reloaded.load()
    await waitForDebounce(60)
    expect(h.sentMessages).toHaveLength(0)
  })
})

describe('BotManager ZCode usability checks (#8132)', () => {
  let tmpDir: string
  let h: ReturnType<typeof createHarness>

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-zcode-usable-'))
    h = createHarness(tmpDir)
  })

  afterEach(async () => {
    await h.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('accepts ZCode as a Bot main agent when mcpHttp is supported and rejects older CLI versions with mcpHttp: false', async () => {
    const makeStatus = (mcpHttp: boolean): AgentStatus =>
      ({
        id: 'zcode',
        name: 'ZCode',
        harnessId: 'zcode',
        installed: true,
        registered: true,
        disabled: false,
        capabilities: { mcpHttp },
      }) as unknown as AgentStatus

    let currentStatus = makeStatus(true)
    const manager = h.makeManager({
      agents: () => [currentStatus],
    })
    await manager.load()

    const created = await manager.create({
      name: 'ZCode Bot',
      handle: 'zcode-bot',
      agentId: 'zcode',
      description: 'Assist with repository tasks.',
    })
    expect(created.agentId).toBe('zcode')

    currentStatus = makeStatus(false)
    await expect(
      manager.create({
        name: 'Legacy ZCode Bot',
        handle: 'legacy-zcode-bot',
        agentId: 'zcode',
        description: 'Should be rejected when mcpHttp is false.',
      }),
    ).rejects.toMatchObject({
      data: { reason: 'agent_unusable' },
    })
  })
})

describe('BotManager remote work permission answer race (#8140)', () => {
  let tmpDir: string
  let h: ReturnType<typeof createHarness>

  function makeAgentStatus(id: AgentId, name: string): AgentStatus {
    return {
      id,
      name,
      harnessId: id,
      state: 'ready',
      installed: true,
      registered: true,
      disabled: false,
      kettuServer: { runs: true },
      capabilities: { mcpHttp: true },
    } as unknown as AgentStatus
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-remote-perm-8140-'))
    h = createHarness(tmpDir)
  })

  afterEach(async () => {
    await h.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('withdraws a card in the chat whose request is gone when it is answered (#10216)', async () => {
    const settle = vi.fn(() => true)
    const manager = h.makeManager({
      sessions: { ...h.bridge, settleBotWorkRequestEntry: settle },
    })
    await manager.load()
    await expect(
      manager.answerEscalatedWorkRequest('chat-1', 'perm-gone', { optionId: 'allow' }),
    ).rejects.toMatchObject({ code: 'not_found' })
    expect(settle.mock.calls).toEqual([['chat-1', 'perm-gone', 'withdrawn']])
  })

  it('guards in-flight remote answerEscalatedWorkRequest against out-of-order session_update and read_work_requests (#8140)', async () => {
    let clock = 5_000_000
    const settledCards: {
      mainSessionId: string
      requestId: string
      result: NonNullable<ToolEntry['permissionResult']>
    }[] = []
    let readWorkRequestsCount = 0
    let remotePendingEntries: ToolEntry[] = [
      {
        kind: 'tool',
        id: 'tool-remote-1',
        title: 'Run shell command',
        toolKind: 'execute',
        status: 'pending',
        content: [],
        locations: [],
        permission: {
          requestId: 'perm-remote-8140',
          options: [
            { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
          ],
        },
        permissionResult: null,
      },
    ]
    let resolveRespondPermission: ((answer: BotRemoteAnswer) => void) | null = null

    const manager = h.makeManager({
      now: () => clock,
      reportDebounceMs: 5,
      agents: () => [makeAgentStatus('codex', 'Codex')],
      sessions: {
        ...h.bridge,
        addBotWorkRequestEntry: vi.fn(async () => 'card-entry-8140'),
        settleBotWorkRequestEntry: vi.fn((mainSessionId, requestId, result) => {
          settledCards.push({ mainSessionId, requestId, result })
          return true
        }),
      },
      remote: async (call) => {
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'host-remote',
                name: 'Remote Mac',
                platform: 'darwin',
                online: true,
                self: false,
                projects: [{ path: '/Users/dev/app', name: 'app' }],
                agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
                load: { cpuPct: null, memPct: null, workingSessions: 0 },
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: 'work-remote-8140', branch: null } }
        }
        if (call.kind === 'read_work_requests') {
          readWorkRequestsCount++
          return { ok: true, data: remotePendingEntries }
        }
        if (call.kind === 'respond_permission') {
          return new Promise<BotRemoteAnswer>((resolve) => {
            resolveRespondPermission = resolve
          })
        }
        return { ok: true, data: null }
      },
    })
    await manager.load()

    const bot = await manager.create({
      name: 'Remote Ops',
      handle: 'remote-ops-8140',
      agentId: 'codex',
      grants: [{ kind: 'computer', hostId: 'host-remote', level: 'read' }],
    })
    const mainId = await manager.ensureMainSession(bot.id)
    const req = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-remote',
      projectPath: '/Users/dev/app',
      title: 'Run remote command',
      prompt: 'Run remote command',
    })

    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: 'work-remote-8140',
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    await vi.waitFor(() => expect(readWorkRequestsCount).toBe(1))
    await vi.waitFor(() => expect(h.workReports.length).toBe(1))

    await manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId: 'work-remote-8140',
      requestId: 'perm-remote-8140',
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)).toMatchObject({
      status: 'waiting_user',
      escalatedEntryId: 'card-entry-8140',
      escalatedSessionId: mainId,
    })

    // User clicks Allow once -> respond_permission RPC is now in flight.
    const answerPromise = manager.answerEscalatedWorkRequest(mainId, 'perm-remote-8140', {
      optionId: 'allow-once',
    })
    await vi.waitFor(() => expect(resolveRespondPermission).not.toBeNull())

    // 1. Out-of-order session_update (running, permissionCount: 0) arrives before RPC response.
    clock += 100
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: 'work-remote-8140',
      status: 'running',
      permissionCount: 0,
    })
    expect(settledCards).toEqual([])
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)).toMatchObject({
      status: 'waiting_user',
      escalatedEntryId: 'card-entry-8140',
      escalatedSessionId: mainId,
    })

    // 2. Concurrent read_work_requests([]) poll while respond_permission is still pending.
    remotePendingEntries = []
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: 'work-remote-8140',
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    await vi.waitFor(() => expect(readWorkRequestsCount).toBe(2))
    expect(settledCards).toEqual([])

    // 3. Real RPC response resolves -> card settles with allow_once, never 'withdrawn'.
    resolveRespondPermission!({
      ok: true,
      data: { permissionResult: { optionId: 'allow-once', kind: 'allow_once' } },
    })
    await expect(answerPromise).resolves.toEqual({ optionId: 'allow-once', kind: 'allow_once' })
    expect(settledCards).toEqual([
      {
        mainSessionId: mainId,
        requestId: 'perm-remote-8140',
        result: { optionId: 'allow-once', kind: 'allow_once' },
      },
    ])
    expect((await manager.workOf(bot.id)).find((r) => r.id === req.id)).toMatchObject({
      status: 'running',
      waitingTitle: null,
      escalatedEntryId: null,
      escalatedSessionId: null,
    })
  })

  it('settles positively when remote turn finishes before respond_permission resolves and polls follow-up permissions (#8140)', async () => {
    let clock = 5_100_000
    const settledCards: {
      mainSessionId: string
      requestId: string
      result: NonNullable<ToolEntry['permissionResult']>
    }[] = []
    let readCount = 0
    const pendingBySession = new Map<string, ToolEntry[]>()
    const respondResolvers = new Map<string, (answer: BotRemoteAnswer) => void>()

    const makeToolEntry = (requestId: string, title: string): ToolEntry => ({
      kind: 'tool',
      id: `tool-${requestId}`,
      title,
      toolKind: 'execute',
      status: 'pending',
      content: [],
      locations: [],
      permission: {
        requestId,
        options: [
          { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
        ],
      },
      permissionResult: null,
    })

    let dispatchSeq = 0
    const manager = h.makeManager({
      now: () => clock,
      reportDebounceMs: 5,
      agents: () => [makeAgentStatus('codex', 'Codex')],
      sessions: {
        ...h.bridge,
        addBotWorkRequestEntry: vi.fn(
          async (_chatId, card) => `card-${card.permission?.requestId}`,
        ),
        settleBotWorkRequestEntry: vi.fn((mainSessionId, requestId, result) => {
          settledCards.push({ mainSessionId, requestId, result })
          return true
        }),
      },
      remote: async (call) => {
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'host-remote',
                name: 'Remote Mac',
                platform: 'darwin',
                online: true,
                self: false,
                projects: [{ path: '/Users/dev/app', name: 'app' }],
                agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
                load: { cpuPct: null, memPct: null, workingSessions: 0 },
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: `work-remote-seq-${++dispatchSeq}`, branch: null } }
        }
        if (call.kind === 'read_work_requests') {
          readCount++
          return { ok: true, data: pendingBySession.get(call.sessionId) ?? [] }
        }
        if (call.kind === 'read_session_reply') {
          return { ok: true, data: 'All checks passed.' }
        }
        if (call.kind === 'respond_permission') {
          return new Promise<BotRemoteAnswer>((resolve) => {
            respondResolvers.set(call.requestId, resolve)
          })
        }
        return { ok: true, data: null }
      },
    })
    await manager.load()

    const bot = await manager.create({
      name: 'Fast Turn Bot',
      handle: 'fast-turn-8140',
      agentId: 'codex',
      grants: [{ kind: 'computer', hostId: 'host-remote', level: 'read' }],
    })
    const mainId = await manager.ensureMainSession(bot.id)

    // Case A: Remote finishes the entire turn (ready, permissionCount: 0) before RPC resolves.
    const reqA = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-remote',
      projectPath: '/Users/dev/app',
      title: 'Quick command',
      prompt: 'Quick command',
    })
    const wsA = reqA.sessionId!
    pendingBySession.set(wsA, [makeToolEntry('perm-fast-1', 'Run echo')])
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: wsA,
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    await vi.waitFor(() => expect(readCount).toBe(1))
    await manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId: wsA,
      requestId: 'perm-fast-1',
    })

    const ansA = manager.answerEscalatedWorkRequest(mainId, 'perm-fast-1', {
      optionId: 'allow-once',
    })
    await vi.waitFor(() => expect(respondResolvers.has('perm-fast-1')).toBe(true))

    clock += 1000
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: wsA,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
    })
    expect(settledCards).toEqual([])
    expect((await manager.workOf(bot.id)).find((r) => r.id === reqA.id)?.status).toBe('delivered')

    respondResolvers.get('perm-fast-1')!({
      ok: true,
      data: { permissionResult: { optionId: 'allow-once', kind: 'allow_once' } },
    })
    await expect(ansA).resolves.toEqual({ optionId: 'allow-once', kind: 'allow_once' })
    expect(settledCards).toEqual([
      {
        mainSessionId: mainId,
        requestId: 'perm-fast-1',
        result: { optionId: 'allow-once', kind: 'allow_once' },
      },
    ])
    expect((await manager.workOf(bot.id)).find((r) => r.id === reqA.id)?.status).toBe('delivered')

    // Case B: A second remote permission arrives while perm-1's respond_permission is still in flight.
    const reqB = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-remote',
      projectPath: '/Users/dev/app',
      title: 'Two-step command',
      prompt: 'Two-step command',
    })
    const wsB = reqB.sessionId!
    pendingBySession.set(wsB, [makeToolEntry('perm-step-1', 'Step 1')])
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: wsB,
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    await vi.waitFor(() => expect(readCount).toBe(2))
    await manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId: wsB,
      requestId: 'perm-step-1',
    })

    const ansB1 = manager.answerEscalatedWorkRequest(mainId, 'perm-step-1', {
      optionId: 'allow-once',
    })
    await vi.waitFor(() => expect(respondResolvers.has('perm-step-1')).toBe(true))

    // Remote emits running(0), then immediately hits a second permission perm-step-2.
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: wsB,
      status: 'running',
      permissionCount: 0,
    })
    pendingBySession.set(wsB, [makeToolEntry('perm-step-2', 'Step 2')])
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: wsB,
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    await vi.waitFor(() => expect(readCount).toBe(3))

    // Escalate perm-step-2 and confirm perm-step-1 was never prematurely withdrawn.
    await manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId: wsB,
      requestId: 'perm-step-2',
    })
    expect(settledCards.filter((c) => c.requestId === 'perm-step-1')).toEqual([])

    // Resolve perm-step-1 -> perm-step-1 settles as allow_once while request stays waiting on perm-step-2.
    respondResolvers.get('perm-step-1')!({
      ok: true,
      data: { permissionResult: { optionId: 'allow-once', kind: 'allow_once' } },
    })
    await expect(ansB1).resolves.toEqual({ optionId: 'allow-once', kind: 'allow_once' })
    expect(settledCards.filter((c) => c.requestId === 'perm-step-1')).toEqual([
      {
        mainSessionId: mainId,
        requestId: 'perm-step-1',
        result: { optionId: 'allow-once', kind: 'allow_once' },
      },
    ])
    expect((await manager.workOf(bot.id)).find((r) => r.id === reqB.id)).toMatchObject({
      status: 'waiting_user',
      escalatedEntryId: 'card-perm-step-2',
    })
  })

  it('reconciles failed/rejected remote answer RPCs and preserves genuine remote withdrawals (#8140)', async () => {
    let clock = 5_200_000
    const settledCards: {
      mainSessionId: string
      requestId: string
      result: NonNullable<ToolEntry['permissionResult']>
    }[] = []
    let readCount = 0
    const pendingBySession = new Map<string, ToolEntry[]>()
    const respondResolvers = new Map<string, (answer: BotRemoteAnswer) => void>()

    const makeToolEntry = (requestId: string): ToolEntry => ({
      kind: 'tool',
      id: `tool-${requestId}`,
      title: `Run ${requestId}`,
      toolKind: 'execute',
      status: 'pending',
      content: [],
      locations: [],
      permission: {
        requestId,
        options: [
          { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
        ],
      },
      permissionResult: null,
    })

    let dispatchSeq = 0
    const manager = h.makeManager({
      now: () => clock,
      reportDebounceMs: 5,
      agents: () => [makeAgentStatus('codex', 'Codex')],
      sessions: {
        ...h.bridge,
        addBotWorkRequestEntry: vi.fn(
          async (_chatId, card) => `card-${card.permission?.requestId}`,
        ),
        settleBotWorkRequestEntry: vi.fn((mainSessionId, requestId, result) => {
          settledCards.push({ mainSessionId, requestId, result })
          return true
        }),
      },
      remote: async (call) => {
        if (call.kind === 'list_targets') {
          return {
            ok: true,
            data: [
              {
                hostId: 'host-remote',
                name: 'Remote Mac',
                platform: 'darwin',
                online: true,
                self: false,
                projects: [{ path: '/Users/dev/app', name: 'app' }],
                agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
                load: { cpuPct: null, memPct: null, workingSessions: 0 },
              },
            ],
          }
        }
        if (call.kind === 'dispatch_session') {
          return { ok: true, data: { sessionId: `work-fail-${++dispatchSeq}`, branch: null } }
        }
        if (call.kind === 'read_work_requests') {
          readCount++
          return { ok: true, data: pendingBySession.get(call.sessionId) ?? [] }
        }
        if (call.kind === 'read_session_reply') {
          return { ok: true, data: 'Done.' }
        }
        if (call.kind === 'respond_permission') {
          return new Promise<BotRemoteAnswer>((resolve) => {
            respondResolvers.set(call.requestId, resolve)
          })
        }
        return { ok: true, data: null }
      },
    })
    await manager.load()

    const bot = await manager.create({
      name: 'Reconcile Bot',
      handle: 'reconcile-8140',
      agentId: 'codex',
      grants: [{ kind: 'computer', hostId: 'host-remote', level: 'read' }],
    })
    const mainId = await manager.ensureMainSession(bot.id)

    const spawnAndEscalate = async (requestId: string) => {
      const req = await manager.dispatch({
        botId: bot.id,
        targetHostId: 'host-remote',
        projectPath: '/Users/dev/app',
        title: `Task ${requestId}`,
        prompt: `Task ${requestId}`,
      })
      const ws = req.sessionId!
      const beforeReads = readCount
      pendingBySession.set(ws, [makeToolEntry(requestId)])
      await manager.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-remote',
        sessionId: ws,
        status: 'awaiting_permission',
        permissionCount: 1,
      })
      await vi.waitFor(() => expect(readCount).toBe(beforeReads + 1))
      await manager.escalateWorkRequestFromBot({
        botId: bot.id,
        workSessionId: ws,
        requestId,
      })
      return { req, ws }
    }

    const finishWork = async (ws: string) => {
      clock += 1000
      await manager.onRemoteEvent({
        kind: 'session_update',
        hostId: 'host-remote',
        sessionId: ws,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: clock,
        lastTurnReason: 'end_turn',
      })
    }

    // 1. Deferred withdrawal + remote not_found -> settles cleanly as 'withdrawn' (never stuck).
    const c1 = await spawnAndEscalate('perm-gone-deferred')
    const p1 = manager.answerEscalatedWorkRequest(mainId, 'perm-gone-deferred', {
      optionId: 'allow-once',
    })
    await vi.waitFor(() => expect(respondResolvers.has('perm-gone-deferred')).toBe(true))
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: c1.ws,
      status: 'running',
      permissionCount: 0,
    })
    expect(settledCards).toEqual([])
    respondResolvers.get('perm-gone-deferred')!({
      ok: false,
      code: 'not_found',
      message: 'That request is no longer waiting.',
    })
    await expect(p1).rejects.toMatchObject({ code: 'not_found' })
    expect(settledCards).toContainEqual({
      mainSessionId: mainId,
      requestId: 'perm-gone-deferred',
      result: 'withdrawn',
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === c1.req.id)).toMatchObject({
      status: 'running',
      escalatedEntryId: null,
      waitingTitle: null,
    })
    await finishWork(c1.ws)

    // 2. Remote not_found WITHOUT any prior session_update -> settles immediately as 'withdrawn'.
    const c2 = await spawnAndEscalate('perm-gone-direct')
    const p2 = manager.answerEscalatedWorkRequest(mainId, 'perm-gone-direct', {
      optionId: 'allow-once',
    })
    await vi.waitFor(() => expect(respondResolvers.has('perm-gone-direct')).toBe(true))
    respondResolvers.get('perm-gone-direct')!({
      ok: false,
      code: 'not_found',
      message: 'That request is no longer waiting.',
    })
    await expect(p2).rejects.toMatchObject({ code: 'not_found' })
    expect(settledCards).toContainEqual({
      mainSessionId: mainId,
      requestId: 'perm-gone-direct',
      result: 'withdrawn',
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === c2.req.id)).toMatchObject({
      status: 'running',
      escalatedEntryId: null,
    })
    await finishWork(c2.ws)

    // 3. Session failed while RPC in flight + RPC fails offline -> reconciles to deferred 'cancelled'.
    const c3 = await spawnAndEscalate('perm-failed-offline')
    const p3 = manager.answerEscalatedWorkRequest(mainId, 'perm-failed-offline', {
      optionId: 'allow-once',
    })
    await vi.waitFor(() => expect(respondResolvers.has('perm-failed-offline')).toBe(true))
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: c3.ws,
      status: 'failed',
      permissionCount: 0,
      error: 'Remote process crashed',
    })
    expect(settledCards.filter((c) => c.requestId === 'perm-failed-offline')).toEqual([])
    respondResolvers.get('perm-failed-offline')!({
      ok: false,
      code: 'offline',
      message: 'Host host-remote is offline.',
    })
    await expect(p3).rejects.toMatchObject({ code: 'unavailable' })
    expect(settledCards).toContainEqual({
      mainSessionId: mainId,
      requestId: 'perm-failed-offline',
      result: 'cancelled',
    })
    expect((await manager.workOf(bot.id)).find((r) => r.id === c3.req.id)?.status).toBe('failed')

    // 4. Transient offline error WITHOUT session_update -> stays pending so user can retry cleanly.
    const c4 = await spawnAndEscalate('perm-transient-retry')
    const p4First = manager.answerEscalatedWorkRequest(mainId, 'perm-transient-retry', {
      optionId: 'allow-once',
    })
    await vi.waitFor(() => expect(respondResolvers.has('perm-transient-retry')).toBe(true))
    respondResolvers.get('perm-transient-retry')!({
      ok: false,
      code: 'offline',
      message: 'Temporary disconnect',
    })
    respondResolvers.delete('perm-transient-retry')
    await expect(p4First).rejects.toMatchObject({ code: 'unavailable' })
    expect(settledCards.filter((c) => c.requestId === 'perm-transient-retry')).toEqual([])
    expect((await manager.workOf(bot.id)).find((r) => r.id === c4.req.id)).toMatchObject({
      status: 'waiting_user',
      escalatedEntryId: 'card-perm-transient-retry',
    })

    // Retrying succeeds and settles positively.
    const p4Retry = manager.answerEscalatedWorkRequest(mainId, 'perm-transient-retry', {
      optionId: 'allow-once',
    })
    await vi.waitFor(() => expect(respondResolvers.has('perm-transient-retry')).toBe(true))
    respondResolvers.get('perm-transient-retry')!({
      ok: true,
      data: { permissionResult: { optionId: 'allow-once', kind: 'allow_once' } },
    })
    await expect(p4Retry).resolves.toEqual({ optionId: 'allow-once', kind: 'allow_once' })
    expect(settledCards.filter((c) => c.requestId === 'perm-transient-retry')).toEqual([
      {
        mainSessionId: mainId,
        requestId: 'perm-transient-retry',
        result: { optionId: 'allow-once', kind: 'allow_once' },
      },
    ])
    await finishWork(c4.ws)

    // 5. Genuine remote withdrawal when NOT answering -> settles immediately as 'withdrawn'.
    const c5 = await spawnAndEscalate('perm-genuine-withdraw')
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: c5.ws,
      status: 'running',
      permissionCount: 0,
    })
    expect(settledCards.filter((c) => c.requestId === 'perm-genuine-withdraw')).toEqual([
      {
        mainSessionId: mainId,
        requestId: 'perm-genuine-withdraw',
        result: 'withdrawn',
      },
    ])
    expect((await manager.workOf(bot.id)).find((r) => r.id === c5.req.id)).toMatchObject({
      status: 'running',
      escalatedEntryId: null,
      waitingTitle: null,
    })
    await finishWork(c5.ws)

    // 6. Selective syncRemoteWorkPermissions withdrawal: when perm-a is in flight and perm-b is
    // not, read_work_requests([]) withdraws perm-b immediately while protecting perm-a until its
    // RPC resolves positively.
    const c6Req = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-remote',
      projectPath: '/Users/dev/app',
      title: 'Two concurrent permissions',
      prompt: 'Two concurrent permissions',
    })
    const ws6 = c6Req.sessionId!
    const readsBeforeC6 = readCount
    pendingBySession.set(ws6, [
      makeToolEntry('perm-in-flight-a'),
      makeToolEntry('perm-unanswered-b'),
    ])
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: ws6,
      status: 'awaiting_permission',
      permissionCount: 2,
    })
    await vi.waitFor(() => expect(readCount).toBe(readsBeforeC6 + 1))
    await manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId: ws6,
      requestId: 'perm-in-flight-a',
    })
    await manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId: ws6,
      requestId: 'perm-unanswered-b',
    })

    const p6 = manager.answerEscalatedWorkRequest(mainId, 'perm-in-flight-a', {
      optionId: 'allow-once',
    })
    await vi.waitFor(() => expect(respondResolvers.has('perm-in-flight-a')).toBe(true))

    pendingBySession.set(ws6, [])
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: ws6,
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    await vi.waitFor(() => expect(readCount).toBe(readsBeforeC6 + 2))
    await vi.waitFor(() =>
      expect(settledCards.filter((c) => c.requestId === 'perm-unanswered-b')).toEqual([
        {
          mainSessionId: mainId,
          requestId: 'perm-unanswered-b',
          result: 'withdrawn',
        },
      ]),
    )
    expect(settledCards.filter((c) => c.requestId === 'perm-in-flight-a')).toEqual([])

    respondResolvers.get('perm-in-flight-a')!({
      ok: true,
      data: { permissionResult: { optionId: 'allow-once', kind: 'allow_once' } },
    })
    await expect(p6).resolves.toEqual({ optionId: 'allow-once', kind: 'allow_once' })
    expect(settledCards.filter((c) => c.requestId === 'perm-in-flight-a')).toEqual([
      {
        mainSessionId: mainId,
        requestId: 'perm-in-flight-a',
        result: { optionId: 'allow-once', kind: 'allow_once' },
      },
    ])
    await finishWork(ws6)

    // 7. answerWorkRequestFromBot is also guarded against out-of-order session_update(running, 0)
    // and main-turn-end auto-escalation while respond_permission is in flight.
    const c7Req = await manager.dispatch({
      botId: bot.id,
      targetHostId: 'host-remote',
      projectPath: '/Users/dev/app',
      title: 'Bot-answered task',
      prompt: 'Bot-answered task',
    })
    const ws7 = c7Req.sessionId!
    const readsBefore7 = readCount
    pendingBySession.set(ws7, [makeToolEntry('perm-bot-answer-1')])
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: ws7,
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    await vi.waitFor(() => expect(readCount).toBe(readsBefore7 + 1))

    const botAnswerPromise = manager.answerWorkRequestFromBot({
      botId: bot.id,
      workSessionId: ws7,
      requestId: 'perm-bot-answer-1',
      answer: { optionId: 'reject-once' },
    })
    await vi.waitFor(() => expect(respondResolvers.has('perm-bot-answer-1')).toBe(true))

    // Out-of-order running(0) + main turn end while respond_permission is in flight:
    // must NOT auto-escalate a phantom card and must settle cleanly on RPC response.
    await manager.onRemoteEvent({
      kind: 'session_update',
      hostId: 'host-remote',
      sessionId: ws7,
      status: 'running',
      permissionCount: 0,
    })
    await manager.onLocalSessionUpdate({
      sessionId: mainId,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: (clock += 500),
      lastTurnReason: 'end_turn',
    })
    respondResolvers.get('perm-bot-answer-1')!({
      ok: true,
      data: { permissionResult: { optionId: 'reject-once', kind: 'reject_once' } },
    })
    await expect(botAnswerPromise).resolves.toMatchObject({
      data: { sessionId: ws7, requestId: 'perm-bot-answer-1' },
    })
    expect(settledCards.filter((c) => c.requestId === 'perm-bot-answer-1')).toEqual([])
  })
})

describe('Global bots.maxConcurrent wake-ups and overshoot guard', () => {
  let tmpDir: string
  let manager: BotManager

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-global-cap-'))
  })

  afterEach(async () => {
    await manager?.dispose()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('wakes queued work on other Bots when one Bot finishes or global maxConcurrent rises without overshooting', async () => {
    let globalMax: number | null = 1
    let seq = 0
    let activeCreates = 0
    let maxConcurrentSeen = 0
    const runningSessions = new Set<string>()
    const pendingCreates: Array<() => void> = []

    const bridge: BotSessionBridge = {
      createMainSession: vi.fn(async () => ({ sessionId: `main-${++seq}` })),
      createWorkSession: vi.fn(async () => {
        activeCreates++
        maxConcurrentSeen = Math.max(maxConcurrentSeen, runningSessions.size + activeCreates)
        await new Promise<void>((resolve) => {
          pendingCreates.push(resolve)
        })
        activeCreates--
        const sessionId = `work-${++seq}`
        runningSessions.add(sessionId)
        maxConcurrentSeen = Math.max(maxConcurrentSeen, runningSessions.size + activeCreates)
        return { sessionId, branch: null }
      }),
      sendMessage: vi.fn(async () => {}),
      readLatestReply: vi.fn(async () => 'done'),
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      countBotWorkSessions: () => runningSessions.size,
      workState: (sid) =>
        runningSessions.has(sid)
          ? {
              status: 'running',
              permissionCount: 0,
              error: null,
              lastTurnEndedAt: null,
              workPending: true,
            }
          : null,
      isSessionRunning: (sid) => runningSessions.has(sid),
      upsertReceiptJob: vi.fn(),
      upsertRequestCard: vi.fn(async () => {}),
      addBotWorkRequestEntry: vi.fn(async () => `ask-${++seq}`),
      addHandoffEntry: vi.fn(() => `handoff-${++seq}`),
      updateHandoffEntry: vi.fn(),
      addBotEvent: vi.fn(),
    }

    const flushCreates = async () => {
      await new Promise((r) => setTimeout(r, 15))
      while (pendingCreates.length > 0) {
        pendingCreates.shift()!()
        await new Promise((r) => setTimeout(r, 10))
      }
    }

    let now = 1_000
    manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      hostName: () => 'Test Mac',
      settings: () => ({
        ...makeHostSettings(),
        bots: { maxConcurrent: globalMax, allowAgentHandoff: true },
      }),
      projects: () => [],
      agents: () => [],
      sessions: bridge,
      now: () => (now += 10),
      emit: () => {},
      log: () => {},
      reportDebounceMs: 5,
    })
    await manager.load()

    const botA = await manager.create({ name: 'Bot A', handle: 'bota', agentId: 'claude-code' })
    const botB = await manager.create({ name: 'Bot B', handle: 'botb', agentId: 'claude-code' })
    const botC = await manager.create({ name: 'Bot C', handle: 'botc', agentId: 'claude-code' })
    await manager.update(botA.id, { limits: { maxConcurrent: null, maxDaily: null } })
    await manager.update(botB.id, { limits: { maxConcurrent: null, maxDaily: null } })
    await manager.update(botC.id, { limits: { maxConcurrent: null, maxDaily: null } })

    const pA = manager.dispatch({
      botId: botA.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'A1',
      prompt: 'A1',
    })
    await vi.waitFor(() => expect(pendingCreates.length).toBe(1))
    await flushCreates()
    const reqA = await pA
    expect(reqA.status).toBe('running')

    // Queue work on Bot B (older) and Bot C (newer) under globalMax = 1.
    const reqB = await manager.dispatch({
      botId: botB.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'B1',
      prompt: 'B1',
    })
    const reqC = await manager.dispatch({
      botId: botC.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'C1',
      prompt: 'C1',
    })
    expect(reqB.status).toBe('queued')
    expect(reqC.status).toBe('queued')

    // 1. Finishing Bot A's work must wake Bot B (oldest queued) and MUST NOT wake Bot C (cap = 1).
    runningSessions.delete(reqA.sessionId!)
    await manager.onLocalSessionUpdate({
      sessionId: reqA.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: now,
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() => expect(pendingCreates.length).toBe(1))
    expect(maxConcurrentSeen).toBe(1)
    await flushCreates()
    await vi.waitFor(async () => {
      const bWork = (await manager.workOf(botB.id)).find((r) => r.id === reqB.id)
      const cWork = (await manager.workOf(botC.id)).find((r) => r.id === reqC.id)
      expect(bWork?.status).toBe('running')
      expect(cWork?.status).toBe('queued')
    })
    expect(maxConcurrentSeen).toBe(1)

    // 2. Raising global maxConcurrent from 1 -> 2 must wake Bot C immediately (and stay <= 2).
    const reqD = await manager.dispatch({
      botId: botA.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'A2',
      prompt: 'A2',
    })
    expect(reqD.status).toBe('queued')

    globalMax = 2
    manager.concurrencyLimitChanged()
    await vi.waitFor(() => expect(pendingCreates.length).toBe(1))
    expect(maxConcurrentSeen).toBe(2)
    await flushCreates()
    await vi.waitFor(async () => {
      const cWork = (await manager.workOf(botC.id)).find((r) => r.id === reqC.id)
      const dWork = (await manager.workOf(botA.id)).find((r) => r.id === reqD.id)
      expect(cWork?.status).toBe('running')
      expect(dWork?.status).toBe('queued')
    })
    expect(maxConcurrentSeen).toBe(2)

    // 3. Clearing global maxConcurrent to null wakes remaining queued work.
    globalMax = null
    manager.concurrencyLimitChanged()
    await vi.waitFor(() => expect(pendingCreates.length).toBe(1))
    await flushCreates()
    await vi.waitFor(async () => {
      const dWork = (await manager.workOf(botA.id)).find((r) => r.id === reqD.id)
      expect(dWork?.status).toBe('running')
    })

    // 4. Completing a routine run on Bot A wakes queued work on Bot B under globalMax = 1.
    for (const req of [
      ...(await manager.workOf(botA.id)),
      ...(await manager.workOf(botB.id)),
      ...(await manager.workOf(botC.id)),
    ]) {
      if (req.status === 'running' && req.sessionId) {
        runningSessions.delete(req.sessionId)
        await manager.onLocalSessionUpdate({
          sessionId: req.sessionId,
          status: 'ready',
          permissionCount: 0,
          lastTurnEndedAt: now,
          lastTurnReason: 'end_turn',
        })
      }
    }
    globalMax = 1
    maxConcurrentSeen = 0
    const routine = {
      id: 'rt-1',
      name: 'Nightly',
      prompt: 'check',
      agentId: 'claude-code',
      options: [],
      projectPath: '',
      schedule: { kind: 'interval', minutes: 60 },
      enabled: true,
      createdAt: now,
      updatedAt: now,
    } as unknown as Routine
    const run = {
      id: 'run-1',
      routineId: routine.id,
      status: 'running',
      startedAt: now,
      endedAt: null,
      sessionId: 'routine-sess-1',
    } as unknown as RoutineRun
    await manager.recordRoutineRun({
      botId: botA.id,
      routine,
      run,
      sessionId: 'routine-sess-1',
      agentId: 'claude-code',
      projectPath: '',
      scope: { level: 'read', web: false },
      workspace: true,
    })
    const reqB2 = await manager.dispatch({
      botId: botB.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'B2 after routine',
      prompt: 'B2',
    })
    expect(reqB2.status).toBe('queued')
    await manager.notifyRoutineRunEnded(botA.id, routine, {
      ...run,
      status: 'succeeded',
      endedAt: now,
      output: 'ok',
    })
    await vi.waitFor(() => expect(pendingCreates.length).toBe(1))
    await flushCreates()
    await vi.waitFor(async () => {
      const b2Work = (await manager.workOf(botB.id)).find((r) => r.id === reqB2.id)
      expect(b2Work?.status).toBe('running')
    })
  })
})

describe('folder question Bot request state', () => {
  let tmpDir = ''
  let h: ReturnType<typeof createHarness>

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-folder-state-'))
    h = createHarness(tmpDir)
  })

  afterEach(async () => {
    await h.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  const storedRequest = (
    n: number,
    sessionId: string,
    over: Partial<BotRequest> = {},
  ): BotRequest =>
    ({
      id: `req-old-${n}`,
      botId: 'bot-old123',
      title: `Old ${n}`,
      prompt: 'Do it',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'Test Mac',
      targetPlatform: 'darwin',
      projectPath: '/work/app',
      projectName: 'app',
      agentId: 'codex',
      model: null,
      scope: { level: 'edit', web: true },
      worktree: false,
      branch: null,
      sessionId,
      status: 'delivered',
      summary: 'done',
      error: null,
      dedupKey: null,
      createdAt: 1_000 + n,
      updatedAt: 1_000 + n,
      startedAt: 1_000 + n,
      endedAt: 1_100 + n,
      archivedAt: null,
      ...over,
    }) as BotRequest

  const stateRequest = (sessionId: string, over: Partial<BotRequest> = {}): BotRequest =>
    ({
      id: `req-state-${sessionId}`,
      sessionId,
      targetHostId: null,
      status: 'delivered',
      archivedAt: null,
      ...over,
    }) as BotRequest

  it('recalls historical requests only for unknown sessions and keeps failed lookups unknown', async () => {
    const records = Array.from({ length: 105 }, (_, index) =>
      storedRequest(index + 1, `recent-${index + 1}`),
    )
    records[0] = storedRequest(1, 'old-archived-session', { archivedAt: 2_000 })
    records[1] = storedRequest(2, 'old-superseded-session', {
      status: 'failed',
      supersededBy: 'req-replacement',
    })
    const storage = new BotStorage(tmpDir, () => {})
    await storage.saveRequests(records)
    await storage.close()

    const manager = h.makeManager()
    await manager.load()
    const internal = manager as unknown as {
      requests: Map<string, BotRequest> & { recallSession(id: string): Promise<void> }
    }
    internal.requests.set('req-known', stateRequest('known-session', { status: 'running' }))

    expect(manager.botWorkRequestStateForSession('old-archived-session')).toBe('unknown')
    expect(manager.botWorkRequestStateForSession('old-superseded-session')).toBe('unknown')

    const recall = vi.spyOn(internal.requests, 'recallSession')
    await manager.recallBotWorkRequestsForSessions([
      'known-session',
      'old-archived-session',
      'old-superseded-session',
      'missing-session',
    ])
    expect(recall.mock.calls.map(([sessionId]) => sessionId)).toEqual([
      'old-archived-session',
      'old-superseded-session',
      'missing-session',
    ])
    expect(manager.botWorkRequestStateForSession('known-session')).toBe('active')
    expect(manager.botWorkRequestStateForSession('old-archived-session')).toBe('terminal')
    expect(manager.botWorkRequestStateForSession('old-superseded-session')).toBe('terminal')
    expect(manager.botWorkRequestStateForSession('missing-session')).toBe('unknown')

    recall.mockRejectedValueOnce(new Error('storage unavailable'))
    await manager.recallBotWorkRequestsForSessions(['broken-session'])
    expect(manager.botWorkRequestStateForSession('broken-session')).toBe('unknown')

    const fresh = h.makeManager()
    expect(fresh.botWorkRequestStateForSession('old-archived-session')).toBe('unknown')
    await fresh.recallBotWorkRequestsForSessions(['old-archived-session'])
    expect(fresh.botWorkRequestStateForSession('old-archived-session')).toBe('unknown')
  })

  it('counts archived and superseded requests while active limit and delivery protection win', async () => {
    const manager = h.makeManager()
    await manager.load()
    const internal = manager as unknown as { requests: Map<string, BotRequest> }
    internal.requests.set('req-archived', stateRequest('archived-only', { archivedAt: 10 }))
    internal.requests.set(
      'req-superseded',
      stateRequest('superseded-only', { status: 'failed', supersededBy: 'next' }),
    )
    internal.requests.set('req-mixed-ended', stateRequest('mixed'))
    internal.requests.set(
      'req-mixed-active',
      stateRequest('mixed', { status: 'running', continuesAt: Date.now() + 60_000 }),
    )
    internal.requests.set(
      'req-delivering',
      stateRequest('delivering', {
        status: 'delivered',
        delivery: {
          summary: 'done',
          checks: [],
          checksMs: null,
          rule: null,
          steps: [{ kind: 'pr', state: 'running' }],
          base: 'main',
          added: 1,
          removed: 0,
          files: 1,
          reportedAt: Date.now(),
        },
      }),
    )
    internal.requests.set(
      'req-limit',
      stateRequest('limit', { status: 'running', continuesAt: Date.now() + 60_000 }),
    )
    internal.requests.set(
      'req-remote',
      stateRequest('remote-only', { status: 'running', targetHostId: 'host-2' }),
    )
    internal.requests.set(
      'req-superseded-waiting',
      stateRequest('superseded-waiting', {
        status: 'running',
        continuesAt: Date.now() + 60_000,
        supersededBy: 'next',
      }),
    )

    expect(manager.botWorkRequestStateForSession('archived-only')).toBe('terminal')
    expect(manager.botWorkRequestStateForSession('superseded-only')).toBe('terminal')
    expect(manager.botWorkRequestStateForSession('superseded-waiting')).toBe('terminal')
    expect(manager.botWorkRequestStateForSession('remote-only')).toBe('unknown')
    expect(manager.botWorkRequestStateForSession('mixed')).toBe('active')
    expect(manager.botWorkRequestStateForSession('delivering')).toBe('active')
    expect(manager.botWorkRequestStateForSession('limit')).toBe('active')
    expect(manager.botWorkRequestStateForSession('unknown-session')).toBe('unknown')
  })

  it('refreshes the work session when a request is cancelled so stale folder questions clear', async () => {
    const refreshRelease = vi.fn()
    const manager = h.makeManager({ sessions: { ...h.bridge, refreshRelease } })
    const bot = await manager.create({
      name: 'Refresh Bot',
      handle: 'refresh',
      agentId: 'claude-code',
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', name: 'app', level: 'commands' },
      ],
    })
    const request = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Work',
      prompt: 'Work',
    })
    expect(request.sessionId).toBeTruthy()
    refreshRelease.mockClear()

    await manager.cancelRequest(request.id)
    expect(refreshRelease).toHaveBeenCalledWith(request.sessionId)
  })
})
