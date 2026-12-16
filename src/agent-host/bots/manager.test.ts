// Unit tests for BotManager sibling conversation splitting (`open_bot_chat`),
// anti-loop / anti-spam guardrails, brief seeding, work routing isolation, and
// SessionManager.isUserBotMainTurn gating.

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentOptions, AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import { botChatOfSession, botChats, botRequestChatSession, type BotRequest } from '@shared/bots'
import { botChannelKey } from '@shared/plugin-bot-channels'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { FromChannel, FromSession, UserContent } from '@shared/thread'
import type { InstalledBotChannel } from '../plugins/service'
import { SessionManager } from '../sessions'
import {
  BotManager,
  DELIVERY_CLEANUP_MAX_RETRIES,
  isPermanentDeliveryCleanupError,
  type BotManagerDeps,
  type BotSessionBridge,
} from './manager'
import {
  BotStorage,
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
      async ({ bot, workspaceDir, title, level, inheritAgentMode, autoTitle, outside }) => {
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

    const a = await manager.dispatch({
      botId: bot.id,
      title: 'Concurrent A',
      prompt: 'run A',
      targetHostId: null,
      projectPath: '',
      workspace: true,
    })
    const b = await manager.dispatch({
      botId: bot.id,
      title: 'Concurrent B',
      prompt: 'run B',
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

  it('writes compact JSON and trims prompts only on non-retryable terminal records while preserving retryable prompts', async () => {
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

    await storage.saveRequests(records, new Set(['req-delivered-pinned']))

    // Raw JSON must be compact (no 2-space pretty-printing).
    const raw = await readFile(path.join(tmpDir, 'state', 'bots-requests.json'), 'utf8')
    expect(raw.includes('\n  ')).toBe(false)

    // In-memory request objects must never be mutated by saveRequests.
    for (const r of records) {
      expect(r.prompt.length).toBe(5_000)
      expect(r.summary?.length).toBe(3_000)
    }

    const loaded = new Map((await storage.loadRequests()).map((r) => [r.id, r]))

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
      sweepDeliveries: () => Promise<void>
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
    await internal.sweepDeliveries()
    expect(removeCalls).toHaveLength(1)
    expect(fetched).toHaveLength(1)

    // 15m later: backed off -> neither fetchProject nor removeBotWorktree runs.
    clock += 15 * MIN
    await internal.sweepDeliveries()
    expect(removeCalls).toHaveLength(1)
    expect(fetched).toHaveLength(1)

    // +15m (30m total): attempt 2 runs and fails -> next retry in 60m.
    clock += 15 * MIN
    await internal.sweepDeliveries()
    expect(removeCalls).toHaveLength(2)
    expect(fetched).toHaveLength(2)

    // +30m (< 60m): still backed off.
    clock += 30 * MIN
    await internal.sweepDeliveries()
    expect(removeCalls).toHaveLength(2)
    expect(fetched).toHaveLength(2)

    // Run remaining transient retries up to DELIVERY_CLEANUP_MAX_RETRIES.
    for (let attempt = 3; attempt <= DELIVERY_CLEANUP_MAX_RETRIES; attempt++) {
      clock += 24 * 60 * MIN
      await internal.sweepDeliveries()
      expect(removeCalls).toHaveLength(attempt)
    }

    // Once DELIVERY_CLEANUP_MAX_RETRIES is reached, automatic sweeps stop completely.
    clock += 24 * 60 * MIN
    await internal.sweepDeliveries()
    expect(removeCalls).toHaveLength(DELIVERY_CLEANUP_MAX_RETRIES)
    expect(fetched).toHaveLength(DELIVERY_CLEANUP_MAX_RETRIES)

    // An explicit user delivery action clears the failure state so cleanup can proceed.
    h.bridge.removeBotWorktree = vi.fn(async () => 'removed' as const)
    await manager.deliveryAction('req-timeout', 'merge')
    expect(internal.requests.get('req-timeout')?.delivery?.cleanedAt).toBe(clock)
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
      sweepDeliveries: () => Promise<void>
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

    await internal.sweepDeliveries()
    expect(removed).toEqual(['sess-ok'])
    expect(fetched).toEqual(['/Users/dev/tcc-blocked', '/Users/dev/healthy-repo'])

    // Even days later, the permanently failed project is never fetched or retried again.
    clock += 24 * 60 * 60_000
    await internal.sweepDeliveries()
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
      bot: {
        id: bot.id,
        name: 'Github Issue',
        avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
        level: 'commands',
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
          bot: {
            id: bot.id,
            name: 'Github Issue',
            avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
            level: 'write',
          },
        },
      },
    ])
  })
})
