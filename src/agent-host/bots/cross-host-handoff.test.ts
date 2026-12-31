// Tests for cross-host `list_bots` / `handoff_to_bot` discovery, disambiguation, approval-card
// boundaries, end-to-end two-host handoff routing, and explicit ROLE.md work rules propagation
// (#12766, #11661).

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus, HostEvent } from '@shared/agent-host'
import {
  buildBotMentionGuidance,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotView,
} from '@shared/bots'
import type { RemoteHostBots } from '@shared/bot-remote-handoff'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { FromSession } from '@shared/thread'
import type { ToolMessage } from '@shared/host-dispatch'
import { Attachments } from '../attachments'
import { SessionToolFiles } from '../session-tools/attachments'
import { createValidators } from '../validate'
import { BotManager } from './manager'
import type { BotSessionBridge } from './manager-deps'
import { botToolsCrossHostDeps } from './remote-handoffs'
import {
  BotTools,
  DELETE_BOT,
  GET_BOT,
  HANDOFF_TO_BOT,
  LIST_BOT_CHANNEL_TARGETS,
  LIST_BOTS,
  SEND_BOT_CHANNEL_MESSAGE,
  UPDATE_BOT,
  type BotAnswer,
  type BotTargetAccessAnswer,
  type BotTargetAccessAsk,
  type BotToolsDeps,
} from './tools'

function fakeAgent(id: 'codex' | 'claude-code', name: string): AgentStatus {
  return {
    id,
    name,
    state: 'ready',
    disabled: false,
    uninstalled: false,
    kettuServer: { runs: true },
    capabilities: { mcpHttp: true },
  } as unknown as AgentStatus
}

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

function makeBotView(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-local-1',
    name: 'Local Helper',
    handle: 'helper-bot',
    description: 'Local helper Bot',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'codex',
    model: 'gpt-5.4',
    effort: null,
    grants: [],
    limits: {
      maxConcurrent: null,
      maxDaily: null,
      timeLimitMinutes: null,
      maxUnattendedRounds: null,
    },
    paused: false,
    mainSessionId: null,
    chats: [],
    unread: false,
    createdAt: 1,
    updatedAt: 2,
    roleMarkdown: '',
    authorizedHosts: [],
    unassignedTargetPolicy: 'ask',
    targetMode: 'selected',
    targets: [],
    scope: { level: 'read', web: true },
    status: 'idle',
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: null,
    ...overrides,
  }
}

function makeFakeSessionBridge() {
  let seq = 1
  const createdWork: Array<{ sessionId: string; title: string; prompt: string; bot: unknown }> = []
  const deliveredReports: Array<{ sessionId: string; text: string; from: FromSession }> = []
  const handoffEntries: Array<{ sessionId: string; entry: unknown }> = []
  const handoffUpdates: Array<{ sessionId: string; entryId: string; changes: unknown }> = []
  const workReplies = new Map<string, string>()
  const sentFollowUps: Array<{ sessionId: string; text: ToolMessage; now?: boolean }> = []
  const worktreeStates = new Map<string, 'active' | 'none'>()
  const botRefs = new Map<string, { botId: string; role: 'work'; requestId: string }>()

  const bridge: BotSessionBridge = {
    createMainSession: async () => ({ sessionId: `main-${seq++}` }),
    createWorkSession: async (params) => {
      const sessionId = `work-${seq++}`
      botRefs.set(sessionId, {
        botId: params.bot.botId,
        role: 'work',
        requestId: params.bot.requestId ?? '',
      })
      worktreeStates.set(sessionId, params.worktree ? 'active' : 'none')
      if (typeof params.prompt !== 'string') throw new Error('Expected a text-only handoff')
      createdWork.push({
        sessionId,
        title: params.title,
        prompt: params.prompt,
        bot: params.bot,
      })
      return {
        sessionId,
        branch: params.worktree ? `kettu/work-${seq}` : null,
        worktree: params.worktree,
      }
    },
    sendMessage: async () => {},
    sendFromTool: async (sessionId, text, _from, now) => {
      sentFollowUps.push({ sessionId, text, now })
      return { delivered: 'sent' }
    },
    deliverReport: async (sessionId, text, from) => {
      deliveredReports.push({ sessionId, text, from })
      return true
    },
    stopSession: async () => {},
    archiveSession: async () => {},
    deleteSession: async () => {},
    isSessionRunning: () => false,
    readLatestReply: async (sessionId) => workReplies.get(sessionId) ?? null,
    worktreeState: (sessionId) => worktreeStates.get(sessionId) ?? null,
    botRefOf: (sessionId) => {
      const ref = botRefs.get(sessionId)
      if (!ref) return null
      return {
        ...ref,
        homeHostId: null,
        botName: 'Bot',
        botHandle: 'bot',
        sourceKind: 'handoff',
      }
    },
    addHandoffEntry: (sessionId, entry) => {
      handoffEntries.push({ sessionId, entry })
      return `ho-entry-${seq++}`
    },
    updateHandoffEntry: (sessionId, entryId, changes) => {
      handoffUpdates.push({ sessionId, entryId, changes })
    },
    starterRank: () => 4,
    sessionTitle: () => 'Host A Project Session',
    countBotWorkSessions: () => 0,
    upsertReceiptJob: () => {},
  }

  return {
    bridge,
    createdWork,
    deliveredReports,
    handoffEntries,
    handoffUpdates,
    workReplies,
    sentFollowUps,
  }
}

function resultText(res: { content: Array<{ type: string; text?: string }> }): string {
  return res.content.map((item) => item.text ?? '').join('\n')
}

describe('Cross-host list_bots and handoff_to_bot tools (#12766)', () => {
  function makeToolsHarness(options: {
    localBots?: BotView[]
    remoteHosts?: RemoteHostBots[]
    allowAgentHandoff?: boolean
    remoteHandoffAsk?: BotToolsDeps['remoteHandoffAsk']
    remoteHandoff?: BotToolsDeps['remoteHandoff']
    canSeeBot?: BotToolsDeps['canSeeBot']
    canSeeRemoteBot?: BotToolsDeps['canSeeRemoteBot']
    listBotChannelTargets?: BotToolsDeps['listBotChannelTargets']
    canSendBotChannelMessage?: BotToolsDeps['canSendBotChannelMessage']
    sendBotChannelMessage?: BotToolsDeps['sendBotChannelMessage']
    botIdOfSession?: BotToolsDeps['botIdOfSession']
    listImpl?: BotToolsDeps['list']
    gate?: BotToolsDeps['gate']
    ask?: BotToolsDeps['ask']
  }) {
    const localBots = options.localBots ?? []
    const remoteHosts = options.remoteHosts ?? []
    const localHandoffs: unknown[] = []
    const remoteHandoffs: unknown[] = []
    const updates: Array<{ id: string; changes: unknown }> = []
    const deletes: string[] = []
    const asks: BotTargetAccessAsk[] = []
    let pendingResolver: ((answer: BotTargetAccessAnswer) => void) | null = null

    const deps: BotToolsDeps = {
      list: options.listImpl ?? (async () => ({ bots: localBots, requests: [], channels: [] })),
      get: async (id) => {
        const found = localBots.find((b) => b.id === id)
        if (!found) throw new Error(`Bot ${id} not found`)
        return found
      },
      findByHandle: async (handle) =>
        localBots.find((b) => b.handle.toLowerCase() === handle.toLowerCase()) ?? null,
      create: async () => {
        throw new Error('unused')
      },
      update: async (id, changes) => {
        updates.push({ id, changes })
        const found = localBots.find((b) => b.id === id)
        if (!found) throw new Error(`Bot ${id} not found`)
        return found
      },
      delete: async (id) => {
        deletes.push(id)
      },
      gate: options.gate,
      canSendBotChannelMessage: options.canSendBotChannelMessage,
      listBotChannelTargets: options.listBotChannelTargets,
      sendBotChannelMessage: options.sendBotChannelMessage,
      workOf: async () => [],
      handoff: async (params) => {
        localHandoffs.push(params)
        return { botSessionId: 'local-ho-1', entryId: 'entry-local-1' }
      },
      canSeeBot: options.canSeeBot,
      listRemoteBots: async () => remoteHosts,
      localHostRef: () => ({ hostId: 'host-a', hostName: 'Host A' }),
      canSeeRemoteBot: options.canSeeRemoteBot,
      remoteHandoffAsk: options.remoteHandoffAsk,
      remoteHandoff:
        options.remoteHandoff ??
        (async (params) => {
          remoteHandoffs.push(params)
          return {
            botSessionId: 'remote-ho-sess-1',
            entryId: 'entry-remote-1',
            requestId: 'req-remote-1',
            hostId: params.target.hostId,
            hostName: params.target.hostName,
          }
        }),
      countSessions: () => 0,
      allowAgentHandoff: () => options.allowAgentHandoff !== false,
      botIdOfSession: options.botIdOfSession ?? (() => null),
      sessionAgent: () => null,
      agents: () => [],
      ask: options.ask ?? (() => null),
      askTargetAccess: (_sid, ask) => {
        asks.push(ask)
        return {
          entryId: `target-ask-${asks.length}`,
          answer: new Promise((resolve) => {
            pendingResolver = resolve
          }),
        }
      },
      settle: () => {},
    }

    return {
      tools: new BotTools(deps),
      caller: { sessionId: 'sess-a', project: '/proj' },
      localHandoffs,
      remoteHandoffs,
      updates,
      deletes,
      asks,
      resolveCard: (answer: BotTargetAccessAnswer) => {
        pendingResolver?.(answer)
      },
    }
  }

  it('lists local and paired online remote Bots while hiding private remote Bots and supporting optional host filter', async () => {
    const localBot = makeBotView({ id: 'bot-a', name: 'Alpha', handle: 'alpha' })
    const remoteBot = makeBotView({ id: 'bot-b', name: 'Helper', handle: 'helper-bot' })
    const privateRemote = makeBotView({
      id: 'bot-secret',
      name: 'Secret',
      handle: 'secret-bot',
      collab: { acceptHandoffs: true, private: true, exceptions: [] },
    })

    const h = makeToolsHarness({
      localBots: [localBot],
      remoteHosts: [
        {
          hostId: 'host-b',
          hostName: 'Host B',
          platform: 'darwin',
          online: true,
          bots: [remoteBot, privateRemote],
        },
        {
          hostId: 'host-c',
          hostName: 'Host C',
          platform: 'linux',
          online: false,
          bots: [],
        },
      ],
      canSeeRemoteBot: (_sid, bot) => bot.collab?.private !== true,
    })

    const all = await h.tools.call(h.caller, LIST_BOTS, {})
    expect(all.isError).toBeUndefined()
    const text = resultText(all)
    expect(text).toContain('- Alpha (@alpha, id=bot-a, agent=codex')
    expect(text).toContain('- Helper (@helper-bot, id=bot-b, host=host-b (Host B), agent=codex')
    expect(text).not.toContain('secret-bot')

    const onlyB = await h.tools.call(h.caller, LIST_BOTS, { host: 'Host B' })
    expect(onlyB.isError).toBeUndefined()
    expect(resultText(onlyB)).toContain('@helper-bot')
    expect(resultText(onlyB)).not.toContain('@alpha')

    const onlyLocal = await h.tools.call(h.caller, LIST_BOTS, { host: 'local' })
    expect(onlyLocal.isError).toBeUndefined()
    expect(resultText(onlyLocal)).toContain('@alpha')
    expect(resultText(onlyLocal)).not.toContain('@helper-bot')

    const offline = await h.tools.call(h.caller, LIST_BOTS, { host: 'Host C' })
    expect(offline.isError).toBe(true)
    expect(resultText(offline)).toContain('currently offline')
  })

  it('skips relocated former-host stubs across MCP Bot tools, host filters, offline hosts, and shadowing (#14116)', async () => {
    const relocatedTo = { hostId: 'host-b', hostName: 'Host B', at: 5 }
    const active = makeBotView({ id: 'bot-1', name: 'Helper', handle: 'helper-bot' })
    const stub = makeBotView({
      ...active,
      paused: true,
      status: 'paused',
      relocatedTo,
    })
    const sendChannelSpy = vi.fn()
    const h = makeToolsHarness({
      localBots: [stub],
      remoteHosts: [
        { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', online: true, bots: [active] },
        { hostId: 'host-c', hostName: 'Host C', platform: 'linux', online: true, bots: [stub] },
      ],
      gate: () => 'allow',
      canSendBotChannelMessage: () => true,
      sendBotChannelMessage: sendChannelSpy,
      listBotChannelTargets: async (botId) => [
        {
          botId,
          channelKey: 'plugin:tg:main',
          channelId: 'main',
          channelTitle: 'Telegram',
          channelShortLabel: 'TG',
          connectionId: null,
          sendAs: '@bot',
          chatId: `chat-${botId}`,
          threadId: null,
          chatTitle: 'DM',
          isDirect: true,
          active: true,
          proactiveSend: true,
        },
      ],
    })

    // 1. list_bots omits both local and remote relocated stubs.
    const listedRes = await h.tools.call(h.caller, LIST_BOTS, {})
    expect(listedRes.isError).toBeUndefined()
    const listedLines = resultText(listedRes).trim().split('\n')
    expect(listedLines).toHaveLength(1)
    expect(listedLines[0]).toContain('host=host-b (Host B)')
    expect(resultText(listedRes)).not.toContain('host-c')

    const localList = await h.tools.call(h.caller, LIST_BOTS, { host: 'local' })
    expect(localList.isError).toBeUndefined()
    expect(resultText(localList)).toBe('No Bots configured yet.')

    const hostCList = await h.tools.call(h.caller, LIST_BOTS, { host: 'Host C' })
    expect(hostCList.isError).toBeUndefined()
    expect(resultText(hostCList)).toContain('No visible Bots configured on "Host C" (host-c).')

    // 2. handoff_to_bot routes both @handle and Bot id to Host B without hitting local/remote stubs.
    const byHandle = await h.tools.call(h.caller, HANDOFF_TO_BOT, {
      bot: '@helper-bot',
      text: 'Go by handle',
    })
    expect(byHandle.isError).toBeUndefined()
    expect(h.localHandoffs).toHaveLength(0)
    expect(h.remoteHandoffs).toHaveLength(1)
    expect((h.remoteHandoffs[0] as { target: { hostId: string } }).target.hostId).toBe('host-b')

    const byId = await h.tools.call(h.caller, HANDOFF_TO_BOT, {
      bot: 'bot-1',
      text: 'Go by id',
    })
    expect(byId.isError).toBeUndefined()
    expect(h.localHandoffs).toHaveLength(0)
    expect(h.remoteHandoffs).toHaveLength(2)
    expect((h.remoteHandoffs[1] as { target: { hostId: string } }).target.hostId).toBe('host-b')

    // 3. Explicit `host: 'Host C'` and `host: 'local'` reject relocated stubs as not found.
    const onHostC = await h.tools.call(h.caller, HANDOFF_TO_BOT, {
      bot: '@helper-bot',
      host: 'Host C',
      text: 'Should not match relocated stub on Host C',
    })
    expect(onHostC.isError).toBe(true)
    expect(resultText(onHostC)).toContain('Bot helper-bot not found on "Host C" (host-c)')
    expect(h.localHandoffs).toHaveLength(0)
    expect(h.remoteHandoffs).toHaveLength(2)

    const onLocal = await h.tools.call(h.caller, HANDOFF_TO_BOT, {
      bot: '@helper-bot',
      host: 'local',
      text: 'Should not match relocated stub locally',
    })
    expect(onLocal.isError).toBe(true)
    expect(resultText(onLocal)).toContain('Bot helper-bot not found on this host')
    expect(h.localHandoffs).toHaveLength(0)

    // 4. Sibling local MCP Bot tools refuse relocated stubs (get/update/delete/channel tools).
    for (const ref of ['@helper-bot', 'bot-1']) {
      const got = await h.tools.call(h.caller, GET_BOT, { bot: ref })
      expect(got.isError).toBe(true)
      expect(resultText(got)).toContain('not found')
    }
    const updated = await h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@helper-bot',
      description: 'Should not mutate relocated stub',
    })
    expect(updated.isError).toBe(true)
    expect(h.updates).toHaveLength(0)

    const deleted = await h.tools.call(h.caller, DELETE_BOT, { bot: 'bot-1' })
    expect(deleted.isError).toBe(true)
    expect(h.deletes).toHaveLength(0)

    const sent = await h.tools.call(h.caller, SEND_BOT_CHANNEL_MESSAGE, {
      bot: '@helper-bot',
      channelKey: 'plugin:tg:main',
      chatId: 'chat-bot-1',
      body: 'Should not send from stub',
    })
    expect(sent.isError).toBe(true)
    expect(sendChannelSpy).not.toHaveBeenCalled()

    const explicitTargets = await h.tools.call(h.caller, LIST_BOT_CHANNEL_TARGETS, {
      bot: '@helper-bot',
    })
    expect(explicitTargets.isError).toBe(true)
    const allTargets = await h.tools.call(h.caller, LIST_BOT_CHANNEL_TARGETS, {})
    expect(allTargets.isError).toBeUndefined()
    expect(resultText(allTargets)).toContain('No paired or allowlisted external Bot channel')

    // 5. When Host B is offline, handoff_to_bot does NOT fall back to the local relocated stub.
    const offlineH = makeToolsHarness({
      localBots: [stub],
      remoteHosts: [
        { hostId: 'host-b', hostName: 'Host B', platform: 'darwin', online: false, bots: [active] },
      ],
    })
    for (const ref of ['@helper-bot', 'bot-1']) {
      const res = await offlineH.tools.call(offlineH.caller, HANDOFF_TO_BOT, {
        bot: ref,
        text: 'Offline home host',
      })
      expect(res.isError).toBe(true)
      expect(resultText(res)).toContain('not found')
    }
    expect(offlineH.localHandoffs).toHaveLength(0)
    expect(offlineH.remoteHandoffs).toHaveLength(0)

    // 6. A relocated stub ahead of a live local Bot with the same handle never shadows the live Bot.
    const liveLocal = makeBotView({ id: 'bot-live-2', name: 'Live Helper', handle: 'helper-bot' })
    const shadowH = makeToolsHarness({
      localBots: [stub, liveLocal],
      listBotChannelTargets: async (botId) => [
        {
          botId,
          channelKey: 'plugin:tg:main',
          channelId: 'main',
          channelTitle: 'Telegram',
          channelShortLabel: 'TG',
          connectionId: null,
          sendAs: '@bot',
          chatId: `chat-${botId}`,
          threadId: null,
          chatTitle: 'DM',
          isDirect: true,
          active: true,
          proactiveSend: true,
        },
      ],
      canSendBotChannelMessage: () => true,
    })
    const gotLive = await shadowH.tools.call(shadowH.caller, GET_BOT, { bot: '@helper-bot' })
    expect(gotLive.isError).toBeUndefined()
    expect(resultText(gotLive)).toContain('id=bot-live-2')

    const localHand = await shadowH.tools.call(shadowH.caller, HANDOFF_TO_BOT, {
      bot: '@helper-bot',
      host: 'local',
      text: 'Route to live local Bot',
    })
    expect(localHand.isError).toBeUndefined()
    expect(shadowH.localHandoffs).toHaveLength(1)
    expect((shadowH.localHandoffs[0] as { botId: string }).botId).toBe('bot-live-2')

    const shadowTargets = await shadowH.tools.call(shadowH.caller, LIST_BOT_CHANNEL_TARGETS, {})
    expect(shadowTargets.isError).toBeUndefined()
    expect(resultText(shadowTargets)).toContain('chatId=chat-bot-live-2')
    expect(resultText(shadowTargets)).not.toContain('chat-bot-1')

    // 7. A running chat turn of a Bot relocated mid-turn contributes no channel targets and cannot send,
    //    while an active Bot's own turn looks up `ownBotId` by exact ID (unaffected by a private Bot whose handle equals `ownBotId`).
    const handleCollisionPrivate = makeBotView({
      id: 'bot-private-col',
      name: 'Collision',
      handle: liveLocal.id,
      collab: { acceptHandoffs: true, private: true, exceptions: [] },
    })
    let currentOwnId = stub.id
    const ownSendSpy = vi.fn(async () => ({
      ok: true,
      messageId: 'msg-1',
      recordedInChannelChat: false,
      channelChatSessionId: null,
    }))
    const ownTurnH = makeToolsHarness({
      localBots: [handleCollisionPrivate, stub, liveLocal],
      botIdOfSession: () => currentOwnId,
      canSeeBot: (_sid, id) => id !== handleCollisionPrivate.id,
      canSendBotChannelMessage: () => true,
      sendBotChannelMessage: ownSendSpy,
      listBotChannelTargets: async (botId) => [
        {
          botId,
          channelKey: 'plugin:tg:main',
          channelId: 'main',
          channelTitle: 'Telegram',
          channelShortLabel: 'TG',
          connectionId: null,
          sendAs: '@bot',
          chatId: `chat-${botId}`,
          threadId: null,
          chatTitle: 'DM',
          isDirect: true,
          active: true,
          proactiveSend: true,
        },
      ],
    })
    const ownStubTargets = await ownTurnH.tools.call(ownTurnH.caller, LIST_BOT_CHANNEL_TARGETS, {})
    expect(ownStubTargets.isError).toBeUndefined()
    expect(resultText(ownStubTargets)).toContain('No paired or allowlisted external Bot channel')
    const ownStubSend = await ownTurnH.tools.call(ownTurnH.caller, SEND_BOT_CHANNEL_MESSAGE, {
      channelKey: 'plugin:tg:main',
      chatId: 'chat-bot-1',
      body: 'Should not send from relocated own turn',
    })
    expect(ownStubSend.isError).toBe(true)
    expect(ownSendSpy).not.toHaveBeenCalled()

    currentOwnId = liveLocal.id
    const ownLiveTargets = await ownTurnH.tools.call(ownTurnH.caller, LIST_BOT_CHANNEL_TARGETS, {})
    expect(ownLiveTargets.isError).toBeUndefined()
    expect(resultText(ownLiveTargets)).toContain('chatId=chat-bot-live-2')
    const ownLiveSend = await ownTurnH.tools.call(ownTurnH.caller, SEND_BOT_CHANNEL_MESSAGE, {
      channelKey: 'plugin:tg:main',
      chatId: 'chat-bot-live-2',
      body: 'Exact ID lookup ignores private Bot sharing handle === ownBotId',
    })
    expect(ownLiveSend.isError).toBeUndefined()
    expect(ownSendSpy).toHaveBeenCalledTimes(1)

    // 8. When no local handle matches, handoff_to_bot and get_bot do not depend on deps.list().
    const listBroken = vi.fn(async () => {
      throw new Error('EACCES reading unrelated ROLE.md')
    })
    const remoteBot2 = makeBotView({ id: 'bot-remote-only', name: 'Remote', handle: 'remote-only' })
    const noListH = makeToolsHarness({
      localBots: [liveLocal],
      remoteHosts: [
        {
          hostId: 'host-b',
          hostName: 'Host B',
          platform: 'darwin',
          online: true,
          bots: [remoteBot2],
        },
      ],
      listImpl: listBroken,
    })
    const remoteRes = await noListH.tools.call(noListH.caller, HANDOFF_TO_BOT, {
      bot: '@remote-only',
      text: 'Still succeeds when unrelated local list() fails',
    })
    expect(remoteRes.isError).toBeUndefined()
    expect(listBroken).not.toHaveBeenCalled()
    const byIdRes = await noListH.tools.call(noListH.caller, GET_BOT, {
      bot: 'bot-live-2',
    })
    expect(byIdRes.isError).toBeUndefined()
    expect(listBroken).not.toHaveBeenCalled()

    // 9. Confirmation-card `apply` callbacks re-check `relocatedTo` before updating or deleting.
    let cardBot = makeBotView({ id: 'bot-card-1', name: 'Card Bot', handle: 'card-bot' })
    let resolveBotCard: ((answer: BotAnswer) => void) | null = null
    const cardBots = [cardBot]
    const cardH = makeToolsHarness({
      localBots: cardBots,
      ask: () => ({
        entryId: 'bot-card-entry',
        answer: new Promise((resolve) => {
          resolveBotCard = resolve
        }),
      }),
    })
    const pendingUpdate = cardH.tools.call(cardH.caller, UPDATE_BOT, {
      bot: '@card-bot',
      description: 'Mutated while relocated',
    })
    await vi.waitFor(() => expect(resolveBotCard).not.toBeNull())
    cardBots[0] = makeBotView({ ...cardBot, paused: true, status: 'paused', relocatedTo })
    resolveBotCard!({ decision: 'confirm' })
    const settledUpdate = await pendingUpdate
    expect(settledUpdate.isError).toBe(true)
    expect(cardH.updates).toHaveLength(0)

    cardH.tools.turnEnded(cardH.caller.sessionId)
    cardBot = makeBotView({ id: 'bot-card-1', name: 'Card Bot', handle: 'card-bot' })
    cardBots[0] = cardBot
    resolveBotCard = null
    const pendingDelete = cardH.tools.call(cardH.caller, DELETE_BOT, { bot: '@card-bot' })
    await vi.waitFor(() => expect(resolveBotCard).not.toBeNull())
    cardBots[0] = makeBotView({ ...cardBot, paused: true, status: 'paused', relocatedTo })
    resolveBotCard!({ decision: 'confirm' })
    const settledDelete = await pendingDelete
    expect(settledDelete.isError).toBe(true)
    expect(cardH.deletes).toHaveLength(0)
  })

  it('routes unique remote @handle directly, requires host when ambiguous, and disambiguates with host parameter', async () => {
    const remoteHelper = makeBotView({ id: 'bot-b', name: 'Helper B', handle: 'helper-bot' })
    const localHelper = makeBotView({ id: 'bot-a', name: 'Helper A', handle: 'helper-bot' })

    // 1. Unique remote handle succeeds without passing `host`.
    const unique = makeToolsHarness({
      localBots: [],
      remoteHosts: [
        {
          hostId: 'host-b',
          hostName: 'Host B',
          platform: 'darwin',
          online: true,
          bots: [remoteHelper],
        },
      ],
    })
    const okUnique = await unique.tools.call(unique.caller, HANDOFF_TO_BOT, {
      bot: '@helper-bot',
      text: 'Take over my work',
    })
    expect(okUnique.isError).toBeUndefined()
    expect(resultText(okUnique)).toContain('on "Host B" (host-b)')
    expect(unique.remoteHandoffs).toHaveLength(1)

    // 2. Duplicate handle across local + Host B refuses with disambiguation guidance.
    const dup = makeToolsHarness({
      localBots: [localHelper],
      remoteHosts: [
        {
          hostId: 'host-b',
          hostName: 'Host B',
          platform: 'darwin',
          online: true,
          bots: [remoteHelper],
        },
      ],
    })
    const ambiguous = await dup.tools.call(dup.caller, HANDOFF_TO_BOT, {
      bot: '@helper-bot',
      text: 'Take over my work',
    })
    expect(ambiguous.isError).toBe(true)
    expect(resultText(ambiguous)).toContain('matches multiple hosts')
    expect(resultText(ambiguous)).toContain('host-b')
    expect(dup.localHandoffs).toHaveLength(0)
    expect(dup.remoteHandoffs).toHaveLength(0)

    // 3. Explicit `host` parameter selects Host B cleanly.
    const disambiguated = await dup.tools.call(dup.caller, HANDOFF_TO_BOT, {
      bot: '@helper-bot',
      host: 'Host B',
      text: 'Take over on Host B',
    })
    expect(disambiguated.isError).toBeUndefined()
    expect(dup.remoteHandoffs).toHaveLength(1)
    expect(dup.localHandoffs).toHaveLength(0)

    // 4. Explicit `host: "local"` selects local Bot cleanly.
    const localPick = await dup.tools.call(dup.caller, HANDOFF_TO_BOT, {
      bot: '@helper-bot',
      host: 'local',
      text: 'Take over locally',
    })
    expect(localPick.isError).toBeUndefined()
    expect(dup.localHandoffs).toHaveLength(1)
  })

  it('preserves approval-card boundary for remote handoffs before calling remote host', async () => {
    const remoteBot = makeBotView({ id: 'bot-b', name: 'Helper B', handle: 'helper-bot' })
    const h = makeToolsHarness({
      remoteHosts: [
        {
          hostId: 'host-b',
          hostName: 'Host B',
          platform: 'darwin',
          online: true,
          bots: [remoteBot],
        },
      ],
      remoteHandoffAsk: async () => ({
        botId: 'bot-src',
        botName: 'Source Bot',
        botHandle: 'source',
        hostId: 'host-b',
        hostName: '@helper-bot (Host B)',
        platform: 'darwin',
        online: true,
        alreadyAuthorizedHost: false,
        requestedProjectPath: null,
        requestedProjectName: null,
        availableProjects: [],
        existingProjects: [],
        reason: 'Needs approval',
        level: 'read',
        handoff: {
          botId: remoteBot.id,
          name: remoteBot.name,
          handle: remoteBot.handle,
          text: 'Sensitive outside task',
        },
      }),
    })

    // Declined approval card never invokes remoteHandoff.
    const pendingDecline = h.tools.call(h.caller, HANDOFF_TO_BOT, {
      bot: '@helper-bot',
      text: 'Sensitive outside task',
    })
    await vi.waitFor(() => expect(h.asks).toHaveLength(1))
    expect(h.remoteHandoffs).toHaveLength(0)
    h.resolveCard({ decision: 'decline' })
    const declined = await pendingDecline
    expect(declined.isError).toBe(true)
    expect(h.remoteHandoffs).toHaveLength(0)

    // Approved card in next turn forwards allowedByOwner: true to remoteHandoff.
    h.tools.turnEnded(h.caller.sessionId)
    const pendingAllow = h.tools.call(h.caller, HANDOFF_TO_BOT, {
      bot: '@helper-bot',
      text: 'Sensitive outside task',
    })
    await vi.waitFor(() => expect(h.asks).toHaveLength(2))
    h.resolveCard({
      decision: 'allow_once',
      level: 'read',
      projectMode: 'selected_projects',
      projectPaths: [],
    })
    const allowed = await pendingAllow
    expect(allowed.isError).toBeUndefined()
    expect(h.remoteHandoffs).toHaveLength(1)
    expect((h.remoteHandoffs[0] as { allowedByOwner?: true }).allowedByOwner).toBe(true)
  })
})

describe('End-to-end two-host BotManager cross-host handoff and explicit work rules (#12766, #11661)', () => {
  it('routes handoff from Host A to Host B, supports follow-up, settles via event/reconcile, blocks chain cycles, and surfaces remote @mentions', async () => {
    const tmpA = await mkdtemp(path.join(os.tmpdir(), 'kettu-host-a-'))
    const tmpB = await mkdtemp(path.join(os.tmpdir(), 'kettu-host-b-'))
    const sessionsA = makeFakeSessionBridge()
    const sessionsB = makeFakeSessionBridge()
    const filesA = new Attachments({ userDataPath: tmpA, log: () => {} })
    const filesB = new Attachments({ userDataPath: tmpB, log: () => {} })
    const validate = createValidators('darwin')
    const upload = vi.fn(async (source: Parameters<Attachments['add']>[0]) =>
      filesB.add(source, null),
    )
    const eventsB: HostEvent[] = []
    const mgrB = new BotManager({
      userDataPath: tmpB,
      platform: 'darwin',
      hostId: () => 'host-b',
      hostName: () => 'Host B',
      settings: () => makeHostSettings(),
      projects: () => [],
      agents: () => [fakeAgent('codex', 'Codex')],
      sessions: sessionsB.bridge,
      emit: (event) => eventsB.push(event),
      log: () => {},
    })

    let followUpFailure: BotRemoteAnswer | undefined
    const remoteBridgeA = async (call: BotRemoteCall): Promise<BotRemoteAnswer> => {
      if (call.kind === 'list_remote_bots') {
        const list = await mgrB.list()
        return {
          ok: true,
          data: [
            {
              hostId: 'host-b',
              hostName: 'Host B',
              platform: 'darwin',
              online: true,
              bots: list.bots,
            } satisfies RemoteHostBots,
          ],
        }
      }
      if (call.kind === 'agent_handoff' && call.hostId === 'host-b') {
        return { ok: true, data: await mgrB.acceptRemoteAgentHandoff(call.payload) }
      }
      if (call.kind === 'read_remote_handoff' && call.hostId === 'host-b') {
        return { ok: true, data: await mgrB.readRemoteAgentHandoffResult(call.handoffId) }
      }
      if (call.kind === 'agent_handoff_follow_up' && call.hostId === 'host-b') {
        if (followUpFailure) return followUpFailure
        const params = validate['bots.agentHandoffFollowUp'](call.payload)
        return { ok: true, data: await mgrB.followUpRemoteAgentHandoff(params) }
      }
      return { ok: true, data: [] }
    }

    const mgrA = new BotManager({
      userDataPath: tmpA,
      toolFiles: new SessionToolFiles(
        filesA,
        'darwin',
        () => null,
        async (call) => {
          if (call.kind === 'remove_attachments') {
            await filesB.release(call.ids)
            return { ok: true, data: null }
          }
          if (call.kind !== 'upload_attachment' || call.hostId !== 'host-b')
            throw new Error(call.kind)
          const { name, mimeType, dataBase64 } = call.source
          const bytes = Uint8Array.from(Buffer.from(dataBase64, 'base64')).buffer
          return { ok: true, data: await upload({ name, mimeType, bytes }) }
        },
      ),
      platform: 'darwin',
      hostId: () => 'host-a',
      hostName: () => 'Host A',
      settings: () => makeHostSettings(),
      projects: () => [{ path: '/proj/app', name: 'app', missing: false, lastOpenedAt: 0 }],
      agents: () => [fakeAgent('codex', 'Codex')],
      sessions: sessionsA.bridge,
      remote: remoteBridgeA,
      emit: () => {},
      log: () => {},
    })

    try {
      // Seed an archived relocated stub ahead of a live Bot sharing the same handle on Host A
      // before `mgrA.load()` to verify `BotManager.mentionTargetsForSession` does not let stubs shadow live Bots,
      // and seed an unpaused relocated stub on Host B to verify `RemoteBotHandoffs.mentionTargetsForSession`
      // and `admitInboundRemoteHandoff` reject relocated stubs directly.
      const seedBotJson = async (
        root: string,
        record: Record<string, unknown> & { id: string },
      ): Promise<void> => {
        const dir = path.join(root, 'bots', record.id)
        await mkdir(dir, { recursive: true })
        await writeFile(
          path.join(dir, 'bot.json'),
          JSON.stringify({
            name: 'Seed',
            handle: 'seed',
            description: '',
            avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
            agentId: 'codex',
            model: null,
            effort: null,
            grants: [],
            limits: {
              maxConcurrent: null,
              maxDaily: null,
              timeLimitMinutes: null,
              maxUnattendedRounds: null,
            },
            paused: false,
            mainSessionId: null,
            chats: [],
            unread: false,
            createdAt: 1,
            updatedAt: 2,
            ...record,
          }),
        )
      }
      await seedBotJson(tmpA, {
        id: 'bot-000000000001',
        name: 'Old Local',
        handle: 'local-peer',
        paused: true,
        createdAt: 1,
        relocatedTo: { hostId: 'host-b', hostName: 'Host B', at: 4 },
      })
      await seedBotJson(tmpA, {
        id: 'bot-000000000002',
        name: 'Live Local',
        handle: 'local-peer',
        createdAt: 2,
      })
      await seedBotJson(tmpB, {
        id: 'bot-000000000003',
        name: 'Moved To C',
        handle: 'moved-away',
        paused: false,
        createdAt: 1,
        relocatedTo: { hostId: 'host-c', hostName: 'Host C', at: 6 },
      })

      await Promise.all([mgrA.load(), mgrB.load()])
      expect(mgrA.findByHandle('local-peer')?.id).toBe('bot-000000000001')
      expect(mgrA.findByHandle('local-peer', true)?.id).toBe('bot-000000000002')
      expect((await mgrB.list()).bots.some((b) => b.id === 'bot-000000000003')).toBe(true)
      const remoteHelper = await mgrB.create({
        name: 'Helper Bot',
        handle: 'helper-bot',
        agentId: 'codex',
        roleMarkdown: [
          '# Helper Coordinator',
          '只负责统筹调度。',
          '',
          '## Work Rules',
          '- Never drop error context when reporting back.',
        ].join('\n'),
      })

      const avatar = { kind: 'preset', preset: 'fox', palette: 'fox' } as const
      const p = { ...remoteHelper, kind: 'bot_persona', agentId: 'codex', avatar } as const
      await mgrA.syncUpsertPersona(p)
      await mgrA.syncUpsertPersona({
        ...p,
        relocatedTo: { hostId: 'host-b', hostName: 'Host B', at: 5 },
      })

      // 0. Direct local and inbound remote handoff admission reject relocated stubs as not found
      //    (even when `byUser: true` or when a stub on disk is unpaused).
      await expect(
        mgrA.handoff({
          botId: remoteHelper.id,
          sessionId: 'user-sess-1',
          text: 'Should not run on Host A relocated stub',
          byUser: true,
        }),
      ).rejects.toThrow(`Bot ${remoteHelper.id} not found`)
      await expect(
        mgrB.acceptRemoteAgentHandoff({
          botId: 'bot-000000000003',
          sourceSessionId: 'user-sess-1',
          sourceHostId: 'host-a',
          text: 'Should not run on Host B unpaused relocated stub',
          callerLevel: 'commands',
          origin: 'owner',
          chain: [],
          fromBotId: null,
        }),
      ).rejects.toThrow('Bot bot-000000000003 not found')
      await expect(
        mgrA.remoteHandoffs.startRemoteHandoff({
          sessionId: 'user-sess-1',
          target: {
            hostId: 'host-b',
            hostName: 'Host B',
            platform: 'darwin',
            bot: makeBotView({
              id: 'bot-000000000003',
              relocatedTo: { hostId: 'host-c', hostName: 'Host C', at: 6 },
            }),
          },
          text: 'Should fail outbound admission immediately',
        }),
      ).rejects.toThrow('Bot bot-000000000003 not found')
      expect(await mgrA.listPairedChannelTargets(remoteHelper.id)).toEqual([])
      await expect(
        mgrA.sendProactiveChannelMessage({
          callerSessionId: 'user-sess-1',
          botId: remoteHelper.id,
          channelKey: 'plugin:tg:main',
          chatId: 'chat-1',
          body: 'Should not send from BotManager relocated stub',
        }),
      ).rejects.toThrow(`Bot ${remoteHelper.id} not found`)
      expect(sessionsA.createdWork).toHaveLength(0)
      expect(sessionsB.createdWork).toHaveLength(0)

      // 1. Mid-sentence mention lookup on Host A skips Host A's relocated stub, skips Host B's
      //    relocated `@moved-away` stub (`remote-handoffs.ts:786`), finds `@helper-bot` on Host B,
      //    and resolves `@local-peer` to the live Bot rather than the shadowing stub.
      const mentions = await mgrA.mentionTargetsForSession('user-sess-1', [
        'helper-bot',
        'moved-away',
      ])
      expect(mentions).toEqual([
        {
          id: remoteHelper.id,
          name: 'Helper Bot',
          handle: 'helper-bot',
          hostId: 'host-b',
          hostName: 'Host B',
        },
      ])
      const guidance = buildBotMentionGuidance(mentions, 'enabled')
      expect(guidance).toContain('host: Host B [host-b]')
      expect(guidance).toContain('bot: "@helper-bot", host: "host-b"')
      expect(guidance).not.toContain('moved-away')
      expect(await mgrA.mentionTargetsForSession('user-sess-1', ['local-peer'])).toEqual([
        {
          id: 'bot-000000000002',
          name: 'Live Local',
          handle: 'local-peer',
        },
      ])

      // 2. Host A calls BotTools list_bots + handoff_to_bot targeting @helper-bot on Host B.
      const toolsA = new BotTools({
        list: () => mgrA.list(),
        get: (id) => mgrA.get(id),
        findByHandle: async (handle) => {
          const found = mgrA.findByHandle(handle, true)
          return found ? mgrA.get(found.id) : null
        },
        create: (d) => mgrA.create(d),
        update: (id, c) => mgrA.update(id, c),
        delete: (id) => mgrA.delete(id),
        workOf: (id) => mgrA.workOf(id),
        handoff: (p) => mgrA.handoff(p),
        handoffAsk: (p) => mgrA.handoffAsk(p),
        canSeeBot: (sid, id) => mgrA.canSeeBot(sid, id),
        ...botToolsCrossHostDeps(
          () => mgrA.remoteHandoffs,
          () => ({
            hostId: 'host-a',
            hostName: 'Host A',
          }),
        ),
        countSessions: () => 0,
        allowAgentHandoff: () => true,
        botIdOfSession: () => null,
        sessionAgent: () => null,
        agents: () => [],
        ask: () => null,
        settle: () => {},
      })

      const listed = await toolsA.call(
        { sessionId: 'user-sess-1', project: '/proj/app' },
        LIST_BOTS,
        {},
      )
      expect(listed.isError).toBeUndefined()
      const listedLines = resultText(listed).trim().split('\n')
      expect(listedLines).toHaveLength(2)
      expect(resultText(listed)).toContain('Live Local (@local-peer, id=bot-000000000002')
      expect(resultText(listed)).toContain('Helper Bot (@helper-bot, id=')
      expect(resultText(listed)).toContain('host=host-b (Host B)')
      expect(resultText(listed)).not.toContain('moved-away')

      const listSpyA = vi.spyOn(mgrA, 'list')
      const handed = await toolsA.call(
        { sessionId: 'user-sess-1', project: '/proj/app' },
        HANDOFF_TO_BOT,
        { bot: '@helper-bot', text: 'Continue fixing PR checks' },
      )
      expect(handed.isError).toBeUndefined()
      expect(listSpyA).not.toHaveBeenCalled()
      listSpyA.mockRestore()
      expect(sessionsA.createdWork).toHaveLength(0)
      expect(sessionsA.handoffEntries).toHaveLength(1)
      expect(sessionsB.handoffEntries).toHaveLength(0) // Host B does not write local handoff entries for Host A's session.
      expect(sessionsB.createdWork).toHaveLength(1)
      const workSessionB = sessionsB.createdWork[0]!.sessionId
      expect(sessionsB.createdWork[0]!.prompt).toContain('on "Host A"')

      // 2b. Verify explicit ## Work Rules on Host B's non-worktree handoff workspace session (#11661).
      const workRulesB = await mgrB.workContext(remoteHelper.id, workSessionB)
      expect(workRulesB).toContain('<kettu-bot-work-rules>')
      expect(workRulesB).toContain('Never drop error context when reporting back.')
      expect(workRulesB).not.toContain('只负责统筹调度')
      expect(workRulesB).not.toContain('report_delivery')

      // 3. Follow-up from Host A reaches Host B's handed-off session cleanly.
      const followUp = await mgrA.remoteHandoffs.followUpOutbound(
        'user-sess-1',
        'host-b',
        workSessionB,
        'Also check lint warnings',
        false,
      )
      expect(followUp).toEqual({ delivered: 'sent' })
      expect(sessionsB.sentFollowUps).toHaveLength(1)
      expect(sessionsB.sentFollowUps[0]!.text).toBe('Also check lint warnings')

      const source = { name: 'log.txt', mimeType: 'text/plain', bytes: new Uint8Array([65]).buffer }
      const { id } = await filesA.add(source, null)
      const followWithFile = (caller: string) =>
        mgrA.remoteHandoffs.followUpOutbound(caller, 'host-b', workSessionB, 'See log', true, [id])
      expect(await followWithFile('other')).toBeNull()
      expect(upload).not.toHaveBeenCalled()
      expect(await followWithFile('user-sess-1')).toEqual({ delivered: 'sent' })
      expect(upload).toHaveBeenCalledOnce()
      const { text } = sessionsB.sentFollowUps[1]!
      const file = Array.isArray(text) && text[1]
      if (!file || file.type !== 'ref' || file.ref.kind !== 'attachment') {
        throw new Error('Missing follow-up attachment')
      }
      expect(file.ref.attachment.id).not.toBe(id)
      expect(await filesB.read(file.ref.attachment.id)).toMatchObject({ bytes: source.bytes })

      for (const code of ['offline', 'timeout', 'not_found'] as const) {
        followUpFailure = { ok: false, code, message: 'Follow-up failed' }
        await expect(followWithFile('user-sess-1')).rejects.toThrow()
        const copy = await upload.mock.results.at(-1)!.value
        if (code === 'not_found') expect(() => filesB.get(copy.id)).toThrow()
        else expect(await filesB.read(copy.id)).toMatchObject({ bytes: source.bytes })
      }
      followUpFailure = undefined

      // 4. Chain cycle rejection: passing helper-bot in chain back to Host B is forbidden.
      await expect(
        mgrB.acceptRemoteAgentHandoff({
          botId: remoteHelper.id,
          sourceSessionId: 'sess-cycle',
          sourceHostId: 'host-a',
          text: 'Loop back',
          callerLevel: 'commands',
          origin: 'owner',
          chain: [remoteHelper.id],
          fromBotId: 'bot-other',
        }),
      ).rejects.toThrow(/already on this job's chain/i)

      // 5. Host B finishes work -> emits bot.handoffSettled -> Host A settles entry and wakes user-sess-1.
      sessionsB.workReplies.set(workSessionB, 'All checks fixed and verified.')
      await mgrB.onLocalSessionUpdate({
        sessionId: workSessionB,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: Date.now() + 1_000,
      })

      const settledEvent = eventsB.find(
        (event): event is Extract<HostEvent, { type: 'bot.handoffSettled' }> =>
          event.type === 'bot.handoffSettled',
      )
      expect(settledEvent).toBeDefined()
      expect(settledEvent?.status).toBe('completed')
      expect(settledEvent?.summary).toContain('All checks fixed and verified.')

      await mgrA.onRemoteEvent({
        kind: 'handoff_settled',
        hostId: 'host-b',
        handoffId: settledEvent!.handoffId,
        botId: settledEvent!.botId,
        botName: settledEvent!.botName,
        botHandle: settledEvent!.botHandle,
        status: settledEvent!.status,
        summary: settledEvent!.summary,
        endedAt: settledEvent!.endedAt,
        ...(settledEvent!.files ? { files: settledEvent!.files } : {}),
      })

      expect(sessionsA.handoffUpdates).toHaveLength(1)
      expect(sessionsA.handoffUpdates[0]!.changes).toMatchObject({
        status: 'completed',
        summary: 'All checks fixed and verified.',
      })
      expect(sessionsA.deliveredReports).toHaveLength(1)
      expect(sessionsA.deliveredReports[0]!.sessionId).toBe('user-sess-1')
      expect(sessionsA.deliveredReports[0]!.text).toContain('<bot-result>')
      expect(sessionsA.deliveredReports[0]!.text).toContain('All checks fixed and verified.')
      expect(sessionsA.deliveredReports[0]!.from.hostId).toBe('host-b')

      // 6. Follow-up after settlement is rejected with the standard conflict message.
      await expect(
        mgrA.remoteHandoffs.followUpOutbound('user-sess-1', 'host-b', workSessionB, 'Too late'),
      ).rejects.toThrow(/already sent this job's answer back/i)

      // 7. Reconnect reconciliation: if a bot.handoffSettled event was missed while offline,
      //    host_online polls bots.agentHandoffResult and delivers the report cleanly.
      const handed2 = await toolsA.call(
        { sessionId: 'user-sess-1', project: '/proj/app' },
        HANDOFF_TO_BOT,
        { bot: '@helper-bot', text: 'Second task across disconnect' },
      )
      expect(handed2.isError).toBeUndefined()
      const workSessionB2 = sessionsB.createdWork[1]!.sessionId
      sessionsB.workReplies.set(workSessionB2, 'Recovered after reconnect.')
      await mgrB.onLocalSessionUpdate({
        sessionId: workSessionB2,
        status: 'ready',
        permissionCount: 0,
        lastTurnEndedAt: Date.now() + 2_000,
      })
      // Deliberately drop the bot.handoffSettled event and trigger host_online instead.
      await mgrA.onRemoteEvent({ kind: 'host_online', hostId: 'host-b', hostName: 'Host B' })
      expect(sessionsA.deliveredReports).toHaveLength(2)
      expect(sessionsA.deliveredReports[1]!.text).toContain('Recovered after reconnect.')
    } finally {
      await Promise.all([mgrA.dispose(), mgrB.dispose()])
      await Promise.all([filesA.flush(), filesB.flush()])
      await Promise.all([
        rm(tmpA, { recursive: true, force: true }),
        rm(tmpB, { recursive: true, force: true }),
      ])
    }
  })
})
