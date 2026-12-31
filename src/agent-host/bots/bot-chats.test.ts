// A Bot's chats: the stored record and its migration from topics, and work a chat hands out
// reporting, asking and delivering in that chat until it is archived.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  botChats,
  botDefaultChat,
  botRequestChatSession,
  normalizeBotChats,
  parseBotChat,
  type BotChat,
} from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { UserContent } from '@shared/thread'
import { HostError, notFound } from '../errors'
import type { BotWorkPermissionSnapshot } from '../sessions/deps'
import { BotManager } from './manager'
import type { BotSessionBridge } from './manager-deps'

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

function makeHarness(tmpDir: string) {
  let seq = 0
  const sessions = new Map<string, FakeSession>()
  const sent: { sessionId: string; text: string; kettu: boolean }[] = []
  const cards: { sessionId: string; entryId: string; requestId: string }[] = []
  const settled: { sessionId: string; requestId: string; result: unknown }[] = []
  const dispatchCards: { sessionId: string; requestId: string; status: string }[] = []
  const levels: { sessionId: string; level: string }[] = []
  const created: {
    sessionId: string
    agentId: string
    level: string | undefined
    mode?: string | null
  }[] = []
  const createdAutoTitles = new Map<string, boolean | undefined>()
  const createdInheritAgentModes = new Map<string, boolean | undefined>()
  const createdHoldOpenings = new Map<string, boolean | undefined>()
  const holdOrder: string[] = []
  const restored: string[] = []
  const emitted: Array<{ type: string; bot?: unknown }> = []
  const shownChangedIds: string[] = []
  const sshAccess = { changed: () => {} }

  const bridge: BotSessionBridge = {
    createMainSession: vi.fn(
      async ({ bot, title, level, inheritAgentMode, mode, autoTitle, holdOpening }) => {
        const sessionId = `chat-${++seq}`
        sessions.set(sessionId, {
          botId: bot.id,
          nonEmpty: false,
          archived: false,
          title,
          createdAt: seq,
        })
        created.push({
          sessionId,
          agentId: bot.agentId,
          level,
          ...(mode !== undefined ? { mode } : {}),
        })
        createdAutoTitles.set(sessionId, autoTitle)
        createdInheritAgentModes.set(sessionId, inheritAgentMode)
        createdHoldOpenings.set(sessionId, holdOpening)
        if (holdOpening) holdOrder.push(`create-hold:${sessionId}`)
        return { sessionId }
      },
    ),
    holdOpening: vi.fn((sessionId) => {
      holdOrder.push(`hold:${sessionId}`)
      return true
    }),
    releaseOpeningHold: vi.fn((sessionId) => {
      holdOrder.push(`release:${sessionId}`)
    }),
    createWorkSession: vi.fn(async () => ({ sessionId: `work-${++seq}`, branch: null })),
    sendMessage: vi.fn(async (sessionId, content, options) => {
      holdOrder.push(`send:${sessionId}`)
      const text = content.map((c: UserContent) => (c.type === 'text' ? c.text : '')).join('\n')
      sent.push({ sessionId, text, kettu: options?.kettu === true })
      const session = sessions.get(sessionId)
      if (session) session.nonEmpty = true
    }),
    readLatestReply: vi.fn(async () => 'Done.'),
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
    restoreBotChat: vi.fn(async (sessionId) => {
      restored.push(sessionId)
      const session = sessions.get(sessionId)
      if (session) session.archived = false
    }),
    setBotChatLevel: vi.fn(async (sessionId, level) => {
      levels.push({ sessionId, level })
    }),
    sessionTitle: (sessionId) => sessions.get(sessionId)?.title ?? null,
    isSessionRunning: () => false,
    upsertReceiptJob: vi.fn((sessionId, _botId, entry) => {
      dispatchCards.push({ sessionId, requestId: entry.requestId, status: entry.status })
    }),
    addHandoffEntry: () => null,
    updateHandoffEntry: () => {},
    addBotWorkRequestEntry: vi.fn(async (sessionId, entry) => {
      const entryId = `card-${++seq}`
      cards.push({ sessionId, entryId, requestId: entry.permission.requestId })
      return entryId
    }),
    settleBotWorkRequestEntry: vi.fn((sessionId, requestId, result) => {
      settled.push({ sessionId, requestId, result })
      return true
    }),
    respondWorkPermission: vi.fn(async (_sessionId, _requestId, answer) =>
      'optionId' in answer
        ? { optionId: answer.optionId, kind: 'allow_once' as const }
        : ('cancelled' as const),
    ),
    shownChanged: vi.fn((sessionId) => {
      shownChangedIds.push(sessionId)
    }),
  }

  const managers: BotManager[] = []
  function makeManager(settingsOverride?: Partial<HostSettings>): BotManager {
    const manager = new BotManager({
      userDataPath: tmpDir,
      platform: 'darwin',
      homeDir: tmpDir,
      hostName: () => 'Test Mac',
      settings: () => ({ ...makeHostSettings(), ...settingsOverride }),
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [],
      sessions: bridge,
      emit: (event) => {
        emitted.push(event as { type: string; bot?: unknown })
      },
      log: () => {},
      sshAccessChanged: () => sshAccess.changed(),
      reportDebounceMs: 5,
    })
    managers.push(manager)
    return manager
  }

  return {
    bridge,
    sessions,
    sent,
    cards,
    settled,
    dispatchCards,
    levels,
    created,
    createdAutoTitles,
    createdInheritAgentModes,
    createdHoldOpenings,
    holdOrder,
    restored,
    emitted,
    shownChangedIds,
    sshAccess,
    makeManager,
    disposeAll: async () => {
      for (const manager of managers.splice(0)) await manager.dispose()
    },
  }
}

function snapshot(
  workSessionId: string,
  botId: string,
  requestId: string,
): BotWorkPermissionSnapshot {
  return {
    workSessionId,
    botId,
    requestId,
    toolEntryId: `tool-${requestId}`,
    toolTitle: 'git push',
    toolKind: 'execute',
    agentId: 'claude-code',
    hostId: null,
    hostName: null,
    projectPath: '/Users/dev/app',
    locations: [],
    rawInput: 'git push',
    permission: {
      requestId,
      options: [
        { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
      ],
      risky: true,
      risk: 'risky',
    },
    reason: 'risky',
    requiresUser: true,
  }
}

describe('stored Bot chats', () => {
  it('reads a Bot saved before chats as its main chat alone', () => {
    const chats = normalizeBotChats(undefined, { mainSessionId: 'm-1', createdAt: 5 })
    expect(chats).toEqual([
      {
        id: 'main',
        kind: 'main',
        sessionId: 'm-1',
        title: '',
        archived: false,
        createdAt: 5,
        updatedAt: 5,
      },
    ])
  })

  it('keeps one main chat first, never archived, and drops broken or repeated chats', () => {
    const raw = [
      {
        id: 'c1',
        kind: 'user',
        sessionId: 's1',
        title: 'A',
        archived: true,
        createdAt: 1,
        updatedAt: 2,
      },
      {
        id: 'main',
        kind: 'main',
        sessionId: 'stale',
        title: '',
        archived: true,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'c1',
        kind: 'user',
        sessionId: 's9',
        title: 'dup id',
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'c2',
        kind: 'user',
        sessionId: 's1',
        title: 'dup session',
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'c3',
        kind: 'channel',
        sessionId: null,
        title: 'no channel',
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'c4',
        kind: 'bogus',
        sessionId: null,
        title: '',
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'c5',
        kind: 'user',
        sessionId: null,
        title: 'Empty',
        archived: false,
        createdAt: 3,
        updatedAt: 3,
        level: 'full',
      },
    ]
    const chats = normalizeBotChats(raw, { mainSessionId: 'm-1', createdAt: 1 })
    expect(chats.map((chat) => chat.id)).toEqual(['main', 'c1', 'c5'])
    expect(chats[0]).toMatchObject({ kind: 'main', sessionId: 'm-1', archived: false })
    expect(chats[1]).toMatchObject({ sessionId: 's1', archived: true })
    expect(chats[2]?.level).toBe('full')
    expect(parseBotChat({ id: '', kind: 'user', sessionId: 's' })).toBeNull()
    expect(parseBotChat({ id: 'x', kind: 'user', sessionId: 1 })?.sessionId).toBeNull()
    expect(
      parseBotChat({ id: 'm1', kind: 'user', sessionId: 's1', titleManuallySet: true }),
    ).toMatchObject({ titleManuallySet: true })
    expect(
      parseBotChat({ id: 'm2', kind: 'user', sessionId: 's2', titleManuallySet: 'yes' })
        ?.titleManuallySet,
    ).toBeUndefined()
    expect(
      parseBotChat({
        id: 'm3',
        kind: 'user',
        sessionId: 's3',
        title: 'Opening line',
        titlePlaceholder: true,
      }),
    ).toMatchObject({ title: 'Opening line', titlePlaceholder: true })
    expect(
      parseBotChat({
        id: 'm4',
        kind: 'user',
        sessionId: 's4',
        title: 'Manual',
        titleManuallySet: true,
        titlePlaceholder: true,
      })?.titlePlaceholder,
    ).toBeUndefined()
    expect(
      parseBotChat({ id: 'm5', kind: 'user', sessionId: 's5', title: '', titlePlaceholder: true })
        ?.titlePlaceholder,
    ).toBeUndefined()
  })

  it('routes a request to the open chat it came from, else to the main chat', () => {
    const bot = {
      mainSessionId: 'm-1',
      createdAt: 1,
      chats: normalizeBotChats(
        [
          {
            id: 'c1',
            kind: 'user',
            sessionId: 's1',
            title: '',
            archived: false,
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: 'c2',
            kind: 'user',
            sessionId: 's2',
            title: '',
            archived: true,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        { mainSessionId: 'm-1', createdAt: 1 },
      ),
    }
    expect(botChats(bot).map((chat) => chat.sessionId)).toEqual(['m-1', 's1', 's2'])
    const from = (sessionId?: string) => ({
      source: { kind: 'main' as const, ...(sessionId ? { sessionId } : {}), hostId: null },
    })
    expect(botRequestChatSession(bot, from('s1'))).toBe('s1')
    expect(botRequestChatSession(bot, from('s2'))).toBe('m-1')
    expect(botRequestChatSession(bot, from())).toBe('m-1')
    expect(botRequestChatSession(bot, { source: { kind: 'webhook', sessionId: 's1' } })).toBeNull()
    expect(
      botRequestChatSession(bot, { source: { kind: 'handoff', sessionId: 'bot-a-session' } }),
    ).toBeNull()
    expect(botRequestChatSession(bot, { source: { kind: 'handoff', sessionId: 's1' } })).toBeNull()
  })
})

describe('BotManager chats', () => {
  let tmpDir: string
  let h: ReturnType<typeof makeHarness>

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-chats-'))
    h = makeHarness(tmpDir)
  })

  afterEach(async () => {
    await h.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('moves earlier topics into chats that carry on, once', async () => {
    const first = h.makeManager()
    const bot = await first.create({ name: 'Dev', handle: 'dev', agentId: 'claude-code' })
    const topic = await first.sendMain({ botId: bot.id, text: 'Old topic' })
    await first.resetMain(bot.id)
    const main = await first.sendMain({ botId: bot.id, text: 'Current' })
    await first.dispose()

    // As saved before chats existed: one main session, earlier topics archived beside it.
    const file = path.join(tmpDir, 'bots', bot.id, 'bot.json')
    const saved = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    delete saved.chats
    await writeFile(file, JSON.stringify(saved))
    await rm(path.join(tmpDir, 'state', 'bots.db'), { force: true })
    h.sessions.get(topic.sessionId)!.archived = true
    h.sessions.set('empty-topic', {
      botId: bot.id,
      nonEmpty: false,
      archived: true,
      title: 'Nothing said',
      createdAt: 0,
    })

    const second = h.makeManager()
    await second.load()
    const loaded = await second.get(bot.id)
    expect(loaded.mainSessionId).toBe(main.sessionId)
    expect(botChats(loaded).map((chat) => [chat.kind, chat.sessionId, chat.archived])).toEqual([
      ['main', main.sessionId, false],
      ['user', topic.sessionId, false],
    ])
    expect(h.restored).toEqual([topic.sessionId])
    await second.dispose()

    const third = h.makeManager()
    await third.load()
    expect(botChats(await third.get(bot.id))).toHaveLength(2)
    expect(h.restored).toEqual([topic.sessionId])
  })

  it('keeps the chats whose sessions did not read, archived, with their sessions', async () => {
    const first = h.makeManager()
    const bot = await first.create({ name: 'Dev', handle: 'dev', agentId: 'claude-code' })
    const main = await first.sendMain({ botId: bot.id, text: 'Main' })
    const side = await first.sendChat({
      botId: bot.id,
      text: 'Side',
      chatId: (await first.newChat(bot.id)).chatId,
    })
    await first.dispose()

    const stateOf = h.bridge.chatSessionState!
    const unread = new Set([main.sessionId, side.sessionId])
    h.bridge.chatSessionState = (sessionId, botId) =>
      unread.has(sessionId) ? 'unreadable' : stateOf(sessionId, botId)
    h.bridge.hasActiveMainSession = (sessionId) => !unread.has(sessionId)
    const second = h.makeManager()
    await second.load()
    const loaded = await second.get(bot.id)
    const kept = botChats(loaded).filter((chat) => chat.sessionId !== null)
    expect(kept.map((chat) => [chat.sessionId, chat.archived]).sort()).toEqual(
      [...unread].sort().map((id) => [id, true]),
    )
    expect(loaded.mainSessionId).toBeNull()
    // What is written next never takes the place of either.
    const next = await second.sendMain({ botId: bot.id, text: 'Next' })
    expect(unread.has(next.sessionId)).toBe(false)
    const ids = botChats(await second.get(bot.id)).map((chat) => chat.sessionId)
    expect(ids).toEqual(expect.arrayContaining([...unread, next.sessionId]))
  })

  it('keeps thousands of chats, sends the latest and gives the others by page', async () => {
    const first = h.makeManager()
    const bot = await first.create({ name: 'Dev', handle: 'dev', agentId: 'claude-code' })
    await first.dispose()

    // As a version from before the database saved it, which wrote every chat into bot.json.
    const file = path.join(tmpDir, 'bots', bot.id, 'bot.json')
    const saved = JSON.parse(await readFile(file, 'utf8')) as { chats: BotChat[] }
    const older = Array.from({ length: 5_000 }, (_, n): BotChat => ({
      id: `chat-${n}`,
      kind: 'user',
      sessionId: `s-${n}`,
      title: `Chat ${n}`,
      archived: n % 2 === 1,
      createdAt: n + 1,
      updatedAt: n + 1,
    }))
    saved.chats.push(...older)
    await writeFile(file, JSON.stringify(saved))
    for (const { sessionId, title, archived, createdAt } of older) {
      h.sessions.set(sessionId!, { botId: bot.id, nonEmpty: true, archived, title, createdAt })
    }

    const manager = h.makeManager()
    await manager.load()
    const view = await manager.get(bot.id)
    expect(view.chats!.length).toBeLessThan(100)
    expect(view.chatPage!.open.total).toBe(2_501)
    expect(view.chatPage!.archived.total).toBe(2_500)

    const seen = new Set(view.chats!.map((chat) => chat.id))
    for (const list of ['open', 'archived'] as const) {
      let before = view.chatPage![list].before
      while (before) {
        const page = await manager.pages.chats({
          botId: bot.id,
          archived: list === 'archived',
          before,
          limit: 100,
        })
        for (const chat of page.chats) seen.add(chat.id)
        before = page.before
      }
    }
    expect(seen.size).toBe(5_001)
    const byId = { botId: bot.id, chatId: 'chat-10' }
    expect((await manager.pages.chats({ botId: bot.id, sessionId: 's-10' })).chats[0]!.id).toBe(
      byId.chatId,
    )

    // One more is taken, and an old chat that changes comes with the view again.
    const { chatId } = await manager.newChat(bot.id)
    const changed = await manager.renameChat(bot.id, byId.chatId, 'Again')
    expect(changed.chatPage!.open.total).toBe(2_502)
    expect(changed.chats!.map((chat) => chat.id)).toEqual(
      expect.arrayContaining([chatId, byId.chatId]),
    )
    await manager.dispose()

    const again = h.makeManager()
    await again.load()
    expect((await again.get(bot.id)).chatPage!.open.total).toBe(2_502)
    const [renamed] = (await again.pages.chats(byId)).chats
    expect(renamed!.title).toBe('Again')
  })

  it('opens a new chat on its first message with its own agent and the default level', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      chatLevel: 'write',
    })
    const { chatId } = await manager.newChat(bot.id)
    // An empty chat is reused rather than adding another.
    expect((await manager.newChat(bot.id)).chatId).toBe(chatId)
    const sent = await manager.sendChat({
      botId: bot.id,
      chatId,
      text: 'Look at the logs',
      start: { agentId: 'codex' },
    })
    expect(h.created.at(-1)).toEqual({
      sessionId: sent.sessionId,
      agentId: 'codex',
      level: 'write',
    })
    const view = await manager.get(bot.id)
    expect(view.agentId).toBe('claude-code')
    expect(botChats(view).find((chat) => chat.id === chatId)?.sessionId).toBe(sent.sessionId)
    expect(view.mainSessionId).toBeNull()

    await manager.setChatLevel(bot.id, chatId, 'full')
    expect(h.levels).toEqual([{ sessionId: sent.sessionId, level: 'full' }])
    expect(manager.mainSessionScope(bot.id, 'claude-code', sent.sessionId)).toBeNull()
    expect((await manager.get(bot.id)).chatLevel).toBe('write')
  })

  it("uses SSH servers at each chat's own level, and tells a new agent that level", async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      chatLevel: 'read',
      grants: [{ kind: 'ssh', serverId: 'srv-1', name: 'prod-1', level: 'exec' }],
    })
    const main = await manager.sendMain({ botId: bot.id, text: 'Check the box' })
    const ref = { botId: bot.id, botName: 'Dev', role: 'main' as const }
    expect(manager.chatLevel(bot.id, main.sessionId)).toBe('read')
    expect(manager.sshGrantsFor(ref, main.sessionId).servers).toEqual([
      { serverId: 'srv-1', level: 'read' },
    ])

    await manager.setChatLevel(bot.id, botChats(await manager.get(bot.id))[0]!.id, 'commands')
    expect(manager.chatLevel(bot.id, main.sessionId)).toBe('commands')
    expect(manager.sshGrantsFor(ref, main.sessionId).servers).toEqual([
      { serverId: 'srv-1', level: 'exec' },
    ])
    expect(manager.chatLevel(bot.id, 'not-a-chat')).toBeNull()
  })

  it('keeps a one-time SSH answer to its session and adds a lasting one to the grants', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      chatLevel: 'commands',
    })
    const main = await manager.sendMain({ botId: bot.id, text: 'Restart the relay' })
    const ref = { botId: bot.id, botName: 'Dev', role: 'main' as const }

    // A one-time answer lasts for its session only, and a granted server is always full access.
    await manager.grantSsh(ref, main.sessionId, {
      serverId: 'srv-1',
      level: 'read',
      name: 'prod-1',
      permanent: false,
    })
    expect(manager.sshGrantsFor(ref, main.sessionId).servers).toEqual([
      { serverId: 'srv-1', level: 'exec' },
    ])
    expect(manager.sshGrantsFor(ref, 'another-session').servers).toEqual([])
    expect((await manager.get(bot.id)).grants.filter((g) => g.kind === 'ssh')).toEqual([])

    await manager.grantSsh(ref, main.sessionId, {
      serverId: 'srv-2',
      level: 'read',
      name: 'staging',
      permanent: true,
    })
    expect((await manager.get(bot.id)).grants).toContainEqual({
      kind: 'ssh',
      serverId: 'srv-2',
      name: 'staging',
      level: 'exec',
    })
    manager.clearTemporaryGrantsForSession(main.sessionId)
    expect(manager.sshGrantsFor(ref, main.sessionId).servers).toEqual([
      { serverId: 'srv-2', level: 'exec' },
    ])
  })

  it('keeps a one-time SSH answer to the turns it was given for, across a restart', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      chatLevel: 'commands',
      grants: [{ kind: 'ssh', serverId: 'srv-0', name: 'dev-0', level: 'exec' }],
    })
    const main = await manager.sendMain({ botId: bot.id, text: 'Restart the relay' })
    const ref = { botId: bot.id, botName: 'Dev', role: 'main' as const }
    const once = { level: 'exec' as const, name: 'prod', permanent: false }
    await manager.grantSsh(ref, main.sessionId, { ...once, serverId: 'srv-1' })
    await manager.grantSsh(ref, main.sessionId, { ...once, serverId: 'srv-2', outside: true })
    const usable = (of: BotManager, outside: boolean) =>
      of.sshGrantsFor(ref, main.sessionId, outside).servers.map((server) => server.serverId)
    expect(usable(manager, false)).toEqual(['srv-0', 'srv-1', 'srv-2'])
    expect(usable(manager, true)).toEqual(['srv-0', 'srv-2'])
    expect(usable(manager, false)).toEqual(['srv-0', 'srv-1', 'srv-2'])
    await manager.dispose()

    const again = h.makeManager()
    await again.load()
    expect(usable(again, false)).toEqual(['srv-0', 'srv-1', 'srv-2'])
    expect(usable(again, true)).toEqual(['srv-0', 'srv-2'])
  })

  it('says when what a session may use over SSH shrinks, before a deleted Bot is taken down', async () => {
    const manager = h.makeManager()
    const ssh = (serverId: string) =>
      ({ kind: 'ssh', serverId, name: serverId, level: 'exec' }) as const
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      chatLevel: 'commands',
      grants: [ssh('srv-1'), ssh('srv-2')],
    })
    const { sessionId } = await manager.sendMain({ botId: bot.id, text: 'Restart the relay' })
    const ref = { botId: bot.id, botName: 'Dev', role: 'main' as const }
    await manager.grantSsh(ref, sessionId, {
      serverId: 'srv-3',
      level: 'exec',
      name: 'srv-3',
      permanent: false,
    })
    let told: string[] = []
    h.sshAccess.changed = () => {
      const { servers } = manager.sshGrantsFor(ref, sessionId, false, true)
      told = servers.map((server) => `${server.serverId}:${server.level}`)
    }

    await manager.update(bot.id, { grants: [ssh('srv-2')] })
    expect(told).toEqual(['srv-2:exec', 'srv-3:exec'])
    manager.clearTemporaryGrantsForSession(sessionId)
    expect(told).toEqual(['srv-2:exec'])
    await manager.setChatLevel(bot.id, botChats(await manager.get(bot.id))[0]!.id, 'read')
    expect(told).toEqual(['srv-2:read'])

    let whenTakenDown: string[] | null = null
    vi.mocked(h.bridge.deleteSession).mockImplementationOnce(async () => {
      whenTakenDown = told
    })
    await manager.delete(bot.id)
    expect(whenTakenDown).toEqual([])
    expect(told).toEqual([])
  })

  it('reports, asks and shows work in the chat that handed it out', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' }],
    })
    const main = await manager.sendMain({ botId: bot.id, text: 'Hello' })
    const { chatId } = await manager.newChat(bot.id)
    const chat = await manager.sendChat({ botId: bot.id, chatId, text: 'Fix the build' })
    const work = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Fix build',
      prompt: 'Fix the build',
      source: { kind: 'main', sessionId: chat.sessionId, hostId: null },
    })
    const cardSessions = new Set(
      h.dispatchCards.filter((card) => card.requestId === work.id).map((c) => c.sessionId),
    )
    expect([...cardSessions]).toEqual([chat.sessionId])

    await manager.onWorkPermissionRequested(snapshot(work.sessionId!, bot.id, 'perm-1'))
    // The chat is woken, never the main chat.
    expect(h.sent.some((m) => m.sessionId === chat.sessionId && m.text.includes('perm-1'))).toBe(
      true,
    )
    expect(h.sent.some((m) => m.sessionId === main.sessionId && m.text.includes('perm-1'))).toBe(
      false,
    )
    await manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId: work.sessionId!,
      requestId: 'perm-1',
    })
    expect(h.cards).toEqual([
      expect.objectContaining({ sessionId: chat.sessionId, requestId: 'perm-1' }),
    ])
    expect((await manager.workOf(bot.id))[0]?.escalatedSessionId).toBe(chat.sessionId)
    await expect(
      manager.answerEscalatedWorkRequest(main.sessionId, 'perm-1', { optionId: 'allow-once' }),
    ).rejects.toBeTruthy()
    await manager.answerEscalatedWorkRequest(chat.sessionId, 'perm-1', {
      optionId: 'allow-once',
    })
    expect(h.settled.at(-1)).toMatchObject({ sessionId: chat.sessionId, requestId: 'perm-1' })

    await manager.onLocalSessionUpdate({
      sessionId: work.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => {
      expect(
        h.sent.some((m) => m.kettu && m.sessionId === chat.sessionId && m.text.includes(work.id)),
      ).toBe(true)
    })
    expect(
      h.sent.some((m) => m.kettu && m.sessionId === main.sessionId && m.text.includes(work.id)),
    ).toBe(false)
  })

  it('moves an archived chat’s cards and reports to the main chat while its work carries on', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' }],
    })
    const main = await manager.sendMain({ botId: bot.id, text: 'Hello' })
    const { chatId } = await manager.newChat(bot.id)
    const chat = await manager.sendChat({ botId: bot.id, chatId, text: 'Ship it' })
    const work = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Ship',
      prompt: 'Ship it',
      source: { kind: 'main', sessionId: chat.sessionId, hostId: null },
    })
    await manager.onWorkPermissionRequested(snapshot(work.sessionId!, bot.id, 'perm-2'))
    await manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId: work.sessionId!,
      requestId: 'perm-2',
    })
    expect(h.cards.at(-1)?.sessionId).toBe(chat.sessionId)

    const archived = await manager.archiveChat(bot.id, chatId)
    expect(botChats(archived).find((c) => c.id === chatId)?.archived).toBe(true)
    expect(h.sessions.get(chat.sessionId)?.archived).toBe(true)
    // The card waits in the main chat now, and is answered there.
    expect(h.settled).toContainEqual(
      expect.objectContaining({ sessionId: chat.sessionId, requestId: 'perm-2' }),
    )
    expect(h.cards.at(-1)?.sessionId).toBe(main.sessionId)
    await manager.answerEscalatedWorkRequest(main.sessionId, 'perm-2', {
      optionId: 'allow-once',
    })

    await manager.onLocalSessionUpdate({
      sessionId: work.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => {
      expect(
        h.sent.some((m) => m.kettu && m.sessionId === main.sessionId && m.text.includes(work.id)),
      ).toBe(true)
    })

    // Restored, it carries on; a chat nothing was said in is removed instead of archived.
    await manager.restoreChat(bot.id, chatId)
    expect(h.sessions.get(chat.sessionId)?.archived).toBe(false)
    const empty = await manager.newChat(bot.id)
    const afterEmpty = await manager.archiveChat(bot.id, empty.chatId)
    expect(botChats(afterEmpty).some((c) => c.id === empty.chatId)).toBe(false)
  })

  it('starts the main chat again and keeps what was said as a chat', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({ name: 'Dev', handle: 'dev', agentId: 'claude-code' })
    const first = await manager.sendMain({ botId: bot.id, text: 'First topic' })
    await manager.setChatLevel(bot.id, 'main', 'read')
    const reset = await manager.resetMain(bot.id)
    expect(reset.mainSessionId).toBeNull()
    const kept = botChats(reset).find((chat) => chat.sessionId === first.sessionId)
    expect(kept).toMatchObject({
      kind: 'user',
      archived: false,
      title: 'First topic',
      level: 'read',
    })
    const next = await manager.sendMain({ botId: bot.id, text: 'Fresh' })
    expect(next.sessionId).not.toBe(first.sessionId)
    expect(h.created.at(-1)?.level).toBe('read')
  })

  it('gives a chat that opens while another becomes the default its own session (#10217)', async () => {
    for (const used of [false, true]) {
      const manager = h.makeManager()
      const bot = await manager.create({
        name: 'Dev',
        handle: used ? 'dev-used' : 'dev',
        agentId: 'claude-code',
      })
      const oldChat = botDefaultChat(bot)!.id
      const { chatId } = await manager.newChat(bot.id)
      const before = used
        ? (await manager.sendChat({ botId: bot.id, chatId, text: 'Said before' })).sessionId
        : null
      await manager.setDefaultChat(bot.id, oldChat)

      // The old default's session is still opening when the other chat takes over.
      let open!: () => void
      const opening = new Promise<void>((resolve) => (open = resolve))
      const create = vi.mocked(h.bridge.createMainSession).getMockImplementation()!
      vi.mocked(h.bridge.createMainSession).mockImplementationOnce(async (params) => {
        await opening
        return create(params)
      })
      const calls = vi.mocked(h.bridge.createMainSession).mock.calls.length
      const old = manager.sendMain({ botId: bot.id, text: 'For the old chat' })
      await vi.waitFor(() =>
        expect(vi.mocked(h.bridge.createMainSession).mock.calls.length).toBe(calls + 1),
      )
      await manager.setDefaultChat(bot.id, chatId)
      const fresh = await manager.sendMain({ botId: bot.id, text: 'For the new chat' })
      open()
      const oldSession = (await old).sessionId

      expect(fresh.sessionId).not.toBe(oldSession)
      if (before) expect(fresh.sessionId).toBe(before)
      const after = await manager.get(bot.id)
      expect(after.mainSessionId).toBe(fresh.sessionId)
      expect(botDefaultChat(after)?.id).toBe(chatId)
      const sessionOf = (id: string) => botChats(after).find((c) => c.id === id)?.sessionId
      expect(sessionOf(chatId)).toBe(fresh.sessionId)
      expect(sessionOf(oldChat)).toBe(oldSession)
      expect(
        h.sent.filter((m) => m.sessionId === fresh.sessionId).map((m) => m.text),
      ).not.toContainEqual(expect.stringContaining('For the old chat'))
    }
  })

  it('replaces the lost session of the default chat in that chat (#10217)', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({ name: 'Dev', handle: 'dev', agentId: 'claude-code' })
    const first = await manager.sendMain({ botId: bot.id, text: 'Hello' })
    h.sessions.delete(first.sessionId)
    const again = await manager.sendMain({ botId: bot.id, text: 'Hello again' })
    expect(again.sessionId).not.toBe(first.sessionId)
    expect(botChats(await manager.get(bot.id)).map((chat) => chat.sessionId)).toEqual([
      again.sessionId,
    ])
  })

  it('fails a hand-off whose chat was closed before it got there, and sends it nowhere else', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({ name: 'Dev', handle: 'dev', agentId: 'claude-code' })
    await manager.sendMain({ botId: bot.id, text: 'First thread' })
    const { chatId } = await manager.newChat(bot.id)
    await manager.sendChat({ botId: bot.id, chatId, text: 'Second thread' })
    const updates = vi.spyOn(h.bridge, 'updateHandoffEntry')
    const hand = () =>
      manager.handoff({ botId: bot.id, sessionId: 'mine', text: 'Ship it', byUser: true })
    const before = h.sent.length
    const opened = h.sessions.size

    const inside = manager as unknown as { emitHandoffBots(record: unknown): Promise<void> }
    const emit = inside.emitHandoffBots.bind(manager)
    vi.spyOn(inside, 'emitHandoffBots').mockImplementationOnce(async (record) => {
      await manager.archiveChat(bot.id, 'main')
      await emit(record)
    })
    await expect(hand()).rejects.toThrow('nothing was sent')
    expect(h.sent).toHaveLength(before)
    expect(h.sessions.size).toBe(opened)
    expect(updates).toHaveBeenCalled()
    expect(JSON.stringify(updates.mock.calls.at(-1))).toContain('"status":"failed"')

    // The next one goes to the chat that is the main one by now, as any other message does.
    const { botSessionId } = await hand()
    expect(h.sent.at(-1)).toMatchObject({ sessionId: botSessionId })
    expect(h.sent.at(-1)!.text).toContain('Ship it')
  })

  it('支持归档默认对话并由最近活跃个人对话自动接任，归档最后一个对话后回空白页并在恢复时接任', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({ name: 'Dev', handle: 'dev', agentId: 'claude-code' })
    const first = await manager.sendMain({ botId: bot.id, text: 'First thread' })
    h.sessions.get(first.sessionId)!.title = 'Release checklist'

    const { chatId: secondId } = await manager.newChat(bot.id)
    const second = await manager.sendChat({
      botId: bot.id,
      chatId: secondId,
      text: 'Second thread',
    })
    h.sessions.get(second.sessionId)!.title = 'Investigate flaky CI'

    // 归档当前默认对话：secondId 自动接任默认，mainSessionId 镜像更新，旧默认保留已有标题并归档。
    const afterArchiveFirst = await manager.archiveChat(bot.id, 'main')
    expect(afterArchiveFirst.defaultChatId).toBe(secondId)
    expect(afterArchiveFirst.mainSessionId).toBe(second.sessionId)
    expect(botDefaultChat(afterArchiveFirst)?.id).toBe(secondId)
    const archivedFirst = botChats(afterArchiveFirst).find((c) => c.id === 'main')
    expect(archivedFirst).toMatchObject({
      kind: 'user',
      archived: true,
      title: 'First thread',
    })
    expect(h.sessions.get(first.sessionId)?.archived).toBe(true)

    // 继续归档最后一个未归档对话：回到空白默认槽位，mainSessionId 归零。
    const afterArchiveAll = await manager.archiveChat(bot.id, secondId)
    expect(afterArchiveAll.mainSessionId).toBeNull()
    const openAfterAll = botChats(afterArchiveAll).filter((c) => !c.archived)
    expect(openAfterAll).toHaveLength(1)
    expect(openAfterAll[0]?.sessionId).toBeNull()

    // 恢复已归档对话：自动接任默认对话并清掉空白占位。
    const afterRestore = await manager.restoreChat(bot.id, 'main')
    expect(afterRestore.defaultChatId).toBe('main')
    expect(afterRestore.mainSessionId).toBe(first.sessionId)
    expect(
      botChats(afterRestore)
        .filter((c) => !c.archived)
        .map((c) => c.id),
    ).toEqual(['main'])
  })

  it('支持重命名对话、手动切换默认对话、永久删除对话并透传显式原生权限模式', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({ name: 'Dev', handle: 'dev', agentId: 'antigravity' })
    const first = await manager.sendMain({ botId: bot.id, text: 'Alpha' })
    const { chatId: secondId } = await manager.newChat(bot.id)
    const second = await manager.sendChat({
      botId: bot.id,
      chatId: secondId,
      text: 'Beta',
      start: { agentId: 'antigravity', mode: 'full-access' },
    })
    expect(h.created.at(-1)).toMatchObject({
      sessionId: second.sessionId,
      agentId: 'antigravity',
      mode: 'full-access',
    })

    // 重命名同时更新 chat.title 与底层 session 标题。
    const renamed = await manager.renameChat(bot.id, secondId, 'API 架构评审')
    expect(botChats(renamed).find((c) => c.id === secondId)?.title).toBe('API 架构评审')
    expect(h.sessions.get(second.sessionId)?.title).toBe('API 架构评审')

    // 手动将 secondId 设为默认对话，mainSessionId 同步切换。
    const switched = await manager.setDefaultChat(bot.id, secondId)
    expect(switched.defaultChatId).toBe(secondId)
    expect(switched.mainSessionId).toBe(second.sessionId)

    // 永久删除当前默认对话：底层会话删除，first（main）自动接任默认。
    const afterDelete = await manager.deleteChat(bot.id, secondId)
    expect(h.sessions.has(second.sessionId)).toBe(false)
    expect(botChats(afterDelete).some((c) => c.id === secondId)).toBe(false)
    expect(afterDelete.defaultChatId).toBe('main')
    expect(afterDelete.mainSessionId).toBe(first.sessionId)

    // 归档后也支持永久删除已归档对话，并禁止将已归档对话设为默认。
    await manager.archiveChat(bot.id, 'main')
    await expect(manager.setDefaultChat(bot.id, 'main')).rejects.toThrow()
    const afterDeleteArchived = await manager.deleteChat(bot.id, 'main')
    expect(h.sessions.has(first.sessionId)).toBe(false)
    expect(botChats(afterDeleteArchived).some((c) => c.id === 'main' && c.archived)).toBe(false)
  })

  it('仅在个人对话尚无标题或仍为占位名时用首个任务起名，后续派发与返工不再覆盖，并在失败时安全回滚', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })
    const main = await manager.sendMain({ botId: bot.id, text: '你好' })
    const { chatId: secondId } = await manager.newChat(bot.id)
    const second = await manager.sendChat({ botId: bot.id, chatId: secondId, text: '先随便聊两句' })

    // 1. 在 second 占位对话派发首个项目任务：仅更新 second 的标题与底层会话标题，不影响 main。
    const firstWork = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '  接入鸿蒙\n模拟器  ',
      prompt: '实现鸿蒙模拟器支持',
      source: { kind: 'main', sessionId: second.sessionId, hostId: null },
    })
    let view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === secondId)?.title).toBe('接入鸿蒙 模拟器')
    expect(botChats(view).find((c) => c.id === secondId)?.titleManuallySet).toBeUndefined()
    expect(botChats(view).find((c) => c.id === secondId)?.titlePlaceholder).toBeUndefined()
    expect(h.sessions.get(second.sessionId)?.title).toBe('接入鸿蒙 模拟器')
    expect(botChats(view).find((c) => c.sessionId === main.sessionId)?.title).toBe('你好')

    // 2. 同一对话已有首个任务起的名字后，再派发工作区任务及派生子项目任务均不再覆盖标题。
    const workspaceWork = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: '整理实车验收报告',
      prompt: '整理测试数据并输出报告',
      source: { kind: 'main', sessionId: second.sessionId, hostId: null },
    })
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === secondId)?.title).toBe('接入鸿蒙 模拟器')
    expect(h.sessions.get(second.sessionId)?.title).toBe('接入鸿蒙 模拟器')

    const childWork = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '补齐压测图表脚本',
      prompt: '生成图表脚本',
      parentSessionId: workspaceWork.sessionId!,
    })
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === secondId)?.title).toBe('接入鸿蒙 模拟器')
    expect(h.sessions.get(second.sessionId)?.title).toBe('接入鸿蒙 模拟器')

    // 3. 占位对话派发启动失败时（项目任务与工作区任务），标题与占位状态均安全回滚，后续任务仍可起名。
    const { chatId: rollbackId } = await manager.newChat(bot.id)
    const rollbackChat = await manager.sendChat({
      botId: bot.id,
      chatId: rollbackId,
      text: '待起名占位对话',
    })
    vi.mocked(h.bridge.createWorkSession).mockRejectedValueOnce(new Error('worktree failed'))
    const failedProject = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      level: 'read',
      title: '会失败的项目任务',
      prompt: '触发启动失败',
      source: { kind: 'main', sessionId: rollbackChat.sessionId, hostId: null },
    })
    expect(failedProject.status).toBe('failed')
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === rollbackId)).toMatchObject({
      title: '待起名占位对话',
      titlePlaceholder: true,
    })
    expect(h.sessions.get(rollbackChat.sessionId)?.title).toBe('待起名占位对话')

    vi.mocked(h.bridge.createWorkSession).mockRejectedValueOnce(new Error('workspace failed'))
    const failedWorkspace = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: '会失败的工作区任务',
      prompt: '触发工作区失败',
      source: { kind: 'main', sessionId: rollbackChat.sessionId, hostId: null },
    })
    expect(failedWorkspace.status).toBe('failed')
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === rollbackId)).toMatchObject({
      title: '待起名占位对话',
      titlePlaceholder: true,
    })
    expect(h.sessions.get(rollbackChat.sessionId)?.title).toBe('待起名占位对话')

    // 4. 已有名字的对话通过 rearmForRework 返工不再覆盖；清空标题后返工可起名并在 rollback() 时安全回滚。
    await manager.onLocalSessionUpdate({
      sessionId: childWork.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await manager.onLocalSessionUpdate({
      sessionId: workspaceWork.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await manager.onLocalSessionUpdate({
      sessionId: firstWork.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(async () => {
      const works = await manager.workOf(bot.id)
      expect(works.find((r) => r.id === firstWork.id)?.status).toBe('delivered')
      expect(works.find((r) => r.id === workspaceWork.id)?.status).toBe('delivered')
    })
    const rearmedSettled = await manager.rearmForRework(null, workspaceWork.sessionId!)
    expect(rearmedSettled).not.toBeNull()
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === secondId)?.title).toBe('接入鸿蒙 模拟器')
    await rearmedSettled!.rollback()

    await manager.renameChat(bot.id, secondId, '')
    const rearmedUntitled = await manager.rearmForRework(null, firstWork.sessionId!)
    expect(rearmedUntitled).not.toBeNull()
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === secondId)?.title).toBe('接入鸿蒙 模拟器')
    expect(h.sessions.get(second.sessionId)?.title).toBe('接入鸿蒙 模拟器')

    await rearmedUntitled!.rollback()
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === secondId)?.title).toBe('')
    expect(h.sessions.get(second.sessionId)?.title).toBe('')

    // 5. 清空标题后通过 sendToWorkSession 返工：失败不改名，成功后仅起名一次，后续返工不再覆盖。
    vi.mocked(h.bridge.sendMessage).mockRejectedValueOnce(new Error('session unreachable'))
    await expect(manager.sendToWorkSession(firstWork.id, '补充断言')).rejects.toThrow(
      'session unreachable',
    )
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === secondId)?.title).toBe('')
    expect(h.sessions.get(second.sessionId)?.title).toBe('')

    await manager.sendToWorkSession(firstWork.id, '再补一条边界测试')
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === secondId)?.title).toBe('接入鸿蒙 模拟器')
    expect(h.sessions.get(second.sessionId)?.title).toBe('接入鸿蒙 模拟器')

    await manager.sendToWorkSession(workspaceWork.id, '返工另一任务不应覆盖')
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === secondId)?.title).toBe('接入鸿蒙 模拟器')
    expect(h.sessions.get(second.sessionId)?.title).toBe('接入鸿蒙 模拟器')

    // 6. 默认主对话处于占位名且派发任务时，绝不被任务标题覆写，避免主对话与工作会话撞名 (#12797)。
    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '修复登录跳转',
      prompt: '检查重定向逻辑',
      source: { kind: 'main' },
    })
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.sessionId === main.sessionId)?.title).toBe('你好')
    expect(h.sessions.get(main.sessionId)?.title).toBe('你好')

    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '第二项主对话任务',
      prompt: '不应覆盖主对话标题',
      source: { kind: 'main' },
    })
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.sessionId === main.sessionId)?.title).toBe('你好')
    expect(h.sessions.get(main.sessionId)?.title).toBe('你好')
  })

  it('手动重命名记录防覆盖标记，持久生效且在返工回滚、恢复归档与重置时行为安全', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })
    const main = await manager.sendMain({ botId: bot.id, text: '初始问题' })
    const { chatId: secondId } = await manager.newChat(bot.id)
    const second = await manager.sendChat({ botId: bot.id, chatId: secondId, text: '随便聊聊' })

    const firstWork = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '第一项任务',
      prompt: '执行第一项任务',
      source: { kind: 'main', sessionId: second.sessionId, hostId: null },
    })
    await manager.onLocalSessionUpdate({
      sessionId: firstWork.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(async () => {
      expect((await manager.workOf(bot.id)).find((r) => r.id === firstWork.id)?.status).toBe(
        'delivered',
      )
    })

    // 1. 返工期间若用户手动改名，旧返工失败 rollback() 绝不覆盖用户手动起的名字。
    const rearmedBeforeRename = await manager.rearmForRework(null, firstWork.sessionId!)
    expect(rearmedBeforeRename).not.toBeNull()
    const renamed = await manager.renameChat(bot.id, secondId, '架构专题讨论')
    expect(botChats(renamed).find((c) => c.id === secondId)).toMatchObject({
      title: '架构专题讨论',
      titleManuallySet: true,
    })
    await rearmedBeforeRename!.rollback()
    let view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === secondId)).toMatchObject({
      title: '架构专题讨论',
      titleManuallySet: true,
    })
    expect(h.sessions.get(second.sessionId)?.title).toBe('架构专题讨论')

    // 2. 手动改名后派发新项目任务、工作区任务以及返工均绝不覆盖用户自定义名称。
    const secondWork = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '第二项项目任务',
      prompt: '执行第二项项目任务',
      source: { kind: 'main', sessionId: second.sessionId, hostId: null },
    })
    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: '第三项工作区任务',
      prompt: '执行第三项工作区任务',
      source: { kind: 'main', sessionId: second.sessionId, hostId: null },
    })
    // Both change the same folder, so the earlier work goes on once this one has ended.
    await manager.onLocalSessionUpdate({
      sessionId: secondWork.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(async () => {
      expect((await manager.workOf(bot.id)).find((r) => r.id === secondWork.id)?.status).toBe(
        'delivered',
      )
    })
    await manager.sendToWorkSession(firstWork.id, '补充验证')
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === secondId)).toMatchObject({
      title: '架构专题讨论',
      titleManuallySet: true,
    })
    expect(h.sessions.get(second.sessionId)?.title).toBe('架构专题讨论')

    // 3. 归档再恢复，以及重启重新加载磁盘配置后，手动改名标记依然持久化生效。
    await manager.archiveChat(bot.id, secondId)
    await manager.restoreChat(bot.id, secondId)
    const reloaded = h.makeManager()
    const reloadedView = await reloaded.get(bot.id)
    expect(botChats(reloadedView).find((c) => c.id === secondId)).toMatchObject({
      title: '架构专题讨论',
      titleManuallySet: true,
    })
    await reloaded.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '重启后的新任务',
      prompt: '验证重启后不覆盖',
      source: { kind: 'main', sessionId: second.sessionId, hostId: null },
    })
    expect(botChats(await reloaded.get(bot.id)).find((c) => c.id === secondId)?.title).toBe(
      '架构专题讨论',
    )

    // 4. 清空手动标题后清除标记，恢复自动命名；经 sessions.rename 改名同样记录防覆盖标记。
    await reloaded.renameChat(bot.id, secondId, '')
    expect(
      botChats(await reloaded.get(bot.id)).find((c) => c.id === secondId)?.titleManuallySet,
    ).toBeUndefined()
    await reloaded.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '恢复自动命名后的任务',
      prompt: '验证恢复自动命名',
      source: { kind: 'main', sessionId: second.sessionId, hostId: null },
    })
    expect(botChats(await reloaded.get(bot.id)).find((c) => c.id === secondId)?.title).toBe(
      '恢复自动命名后的任务',
    )

    await reloaded.syncChatRenamedFromSession(main.sessionId, '主线手工名称')
    await reloaded.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '不应覆盖主线手工名',
      prompt: '验证 sessions.rename 同步',
      source: { kind: 'main', sessionId: main.sessionId, hostId: null },
    })
    expect(
      botChats(await reloaded.get(bot.id)).find((c) => c.sessionId === main.sessionId),
    ).toMatchObject({
      title: '主线手工名称',
      titleManuallySet: true,
    })

    // 5. resetMain 后旧内容沉淀出的历史对话保留手动名与标记，新空白默认对话恢复自动命名能力。
    const afterReset = await reloaded.resetMain(bot.id)
    const archivedHistory = botChats(afterReset).find((c) => c.sessionId === main.sessionId)
    expect(archivedHistory).toMatchObject({
      title: '主线手工名称',
      titleManuallySet: true,
    })
    const freshDefault = botDefaultChat(afterReset)
    expect(freshDefault?.sessionId).toBeNull()
    expect(freshDefault?.titleManuallySet).toBeUndefined()
  })

  it('严格排除外部渠道、定时任务、Webhook 与已归档对话，不覆盖历史标题也不误改默认对话', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })
    const main = await manager.sendMain({ botId: bot.id, text: '默认个人对话' })
    const { chatId: secondId } = await manager.newChat(bot.id)
    const second = await manager.sendChat({ botId: bot.id, chatId: secondId, text: '待归档对话' })

    // 在 second 派发任务后归档 second，确保后续对该历史任务返工既不改已归档对话，也不回落误改默认个人对话。
    const archivedChatWork = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: '旧对话的调研任务',
      prompt: '执行旧对话任务',
      source: { kind: 'main', sessionId: second.sessionId, hostId: null },
    })
    expect(botChats(await manager.get(bot.id)).find((c) => c.id === secondId)?.title).toBe(
      '旧对话的调研任务',
    )
    await manager.onLocalSessionUpdate({
      sessionId: archivedChatWork.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(async () => {
      expect((await manager.workOf(bot.id)).find((r) => r.id === archivedChatWork.id)?.status).toBe(
        'delivered',
      )
    })
    await manager.archiveChat(bot.id, secondId)

    // 向已归档对话的工作区任务派生子项目任务与发起返工，均不得改写已归档对话或默认主对话。
    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '来自已归档对话的子任务',
      prompt: '子任务不应改名',
      parentSessionId: archivedChatWork.sessionId!,
    })
    const rearmedArchived = await manager.rearmForRework(null, archivedChatWork.sessionId!)
    expect(rearmedArchived).not.toBeNull()
    await rearmedArchived!.rollback()
    await manager.sendToWorkSession(archivedChatWork.id, '对已归档对话任务追问')

    let view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.id === secondId)).toMatchObject({
      archived: true,
      title: '旧对话的调研任务',
    })
    expect(botChats(view).find((c) => c.sessionId === main.sessionId)?.title).toBe('默认个人对话')
    expect(h.sessions.get(main.sessionId)?.title).toBe('默认个人对话')

    // 定时任务（routine）、Webhook（webhook）与外部渠道 thread（channel）派发及派生子任务、返工均不覆盖个人对话。
    const routineWorkspace = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: '凌晨自动巡检',
      prompt: '检查日志',
      source: { kind: 'routine', routineId: 'rt-1' },
    })
    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '巡检派生的修复任务',
      prompt: '自动修复',
      parentSessionId: routineWorkspace.sessionId!,
    })
    const webhookWork = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'CI 告警 Webhook',
      prompt: '排查 CI 失败',
      source: { kind: 'webhook', webhookId: 'wh-1' },
    })
    await manager.sendToWorkSession(webhookWork.id, '补充新的 Webhook 载荷')
    const channelThreadWork = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'GitHub PR 评审',
      prompt: '检查 PR',
      source: { kind: 'channel', channelKey: 'plugin:gh:github', channelTitle: 'GitHub' },
    })
    await manager.sendToWorkSession(channelThreadWork.id, '补充 PR 评论')

    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.sessionId === main.sessionId)?.title).toBe('默认个人对话')
    expect(h.sessions.get(main.sessionId)?.title).toBe('默认个人对话')

    // 构造外部渠道群聊与私聊对话（kind: 'channel'），通过工具派发与归档后返工均不覆盖渠道名也不误改默认个人对话。
    const botJsonPath = path.join(tmpDir, 'bots', bot.id, 'bot.json')
    const stored = JSON.parse(await readFile(botJsonPath, 'utf8')) as {
      chats: Record<string, unknown>[]
    }
    const groupSessionId = 'chat-ext-group'
    const directSessionId = 'chat-ext-direct'
    h.sessions.set(groupSessionId, {
      botId: bot.id,
      nonEmpty: true,
      archived: false,
      title: '研发群',
      createdAt: 100,
    })
    h.sessions.set(directSessionId, {
      botId: bot.id,
      nonEmpty: true,
      archived: false,
      title: 'Telegram 私聊',
      createdAt: 101,
    })
    stored.chats.push(
      {
        id: 'chat-group',
        kind: 'channel',
        sessionId: groupSessionId,
        title: '研发群',
        archived: false,
        createdAt: 100,
        updatedAt: 100,
        channel: { channelKey: 'plugin:tg:telegram', chatId: 'g-1', chatTitle: '研发群' },
      },
      {
        id: 'chat-direct',
        kind: 'channel',
        sessionId: directSessionId,
        title: 'Telegram 私聊',
        archived: false,
        createdAt: 101,
        updatedAt: 101,
        channel: { channelKey: 'plugin:tg:telegram', chatId: 'd-1', direct: true },
      },
    )
    await writeFile(botJsonPath, JSON.stringify(stored, null, 2), 'utf8')

    const freshManager = h.makeManager()
    const groupWork = await freshManager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '群聊里触发的查询任务',
      prompt: '检查状态',
      source: { kind: 'main', sessionId: groupSessionId, hostId: null },
    })
    await freshManager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '私聊里触发的查询任务',
      prompt: '检查状态',
      source: { kind: 'main', sessionId: directSessionId, hostId: null },
    })
    view = await freshManager.get(bot.id)
    expect(botChats(view).find((c) => c.id === 'chat-group')?.title).toBe('研发群')
    expect(h.sessions.get(groupSessionId)?.title).toBe('研发群')
    expect(botChats(view).find((c) => c.id === 'chat-direct')?.title).toBe('Telegram 私聊')
    expect(h.sessions.get(directSessionId)?.title).toBe('Telegram 私聊')
    expect(botChats(view).find((c) => c.sessionId === main.sessionId)?.title).toBe('默认个人对话')

    // 将外部渠道群聊归档后，对其历史任务返工同样不得回落误改默认个人对话名称。
    await freshManager.onLocalSessionUpdate({
      sessionId: groupWork.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(async () => {
      expect((await freshManager.workOf(bot.id)).find((r) => r.id === groupWork.id)?.status).toBe(
        'delivered',
      )
    })
    await freshManager.archiveChat(bot.id, 'chat-group')
    const rearmedGroup = await freshManager.rearmForRework(null, groupWork.sessionId!)
    expect(rearmedGroup).not.toBeNull()
    await freshManager.sendToWorkSession(groupWork.id, '继续处理')
    view = await freshManager.get(bot.id)
    expect(botChats(view).find((c) => c.id === 'chat-group')?.title).toBe('研发群')
    expect(botChats(view).find((c) => c.sessionId === main.sessionId)?.title).toBe('默认个人对话')
    expect(h.sessions.get(main.sessionId)?.title).toBe('默认个人对话')
  })

  it('个人对话首轮自动生成标题回写 chat.title，与任务派发互补并严守手动改名、渠道、归档与开关边界 (#4736)', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })

    // 1. 默认主对话与新建个人对话创建底层会话时开启 autoTitle，允许同步自动生成的短标题且不写入 titleManuallySet。
    const main = await manager.sendMain({
      botId: bot.id,
      text: '请帮我详细分析一下当前系统里为什么会出现缓存雪崩和数据库连接池耗尽的问题',
    })
    const { chatId: secondId } = await manager.newChat(bot.id)
    const second = await manager.sendChat({
      botId: bot.id,
      chatId: secondId,
      text: '顺便帮我整理一份前端首屏加载性能优化的详细排查步骤',
    })
    expect(h.createdAutoTitles.get(main.sessionId)).toBe(true)
    expect(h.createdAutoTitles.get(second.sessionId)).toBe(true)
    expect(manager.canAutoTitleChatSession(main.sessionId, bot.id)).toBe(true)
    expect(manager.canAutoTitleChatSession(second.sessionId, bot.id)).toBe(true)

    expect(await manager.syncChatTitleFromSession(main.sessionId, '排查缓存雪崩与连接池耗尽')).toBe(
      true,
    )
    expect(await manager.syncChatTitleFromSession(second.sessionId, '前端首屏性能优化清单')).toBe(
      true,
    )
    let view = await manager.get(bot.id)
    const mainChatAfterAuto = botChats(view).find((c) => c.sessionId === main.sessionId)
    const secondChatAfterAuto = botChats(view).find((c) => c.id === secondId)
    expect(mainChatAfterAuto?.title).toBe('排查缓存雪崩与连接池耗尽')
    expect(mainChatAfterAuto?.titleManuallySet).toBeUndefined()
    expect(secondChatAfterAuto?.title).toBe('前端首屏性能优化清单')
    expect(secondChatAfterAuto?.titleManuallySet).toBeUndefined()

    // 2. 自动标题落定后不再被后续派发任务覆盖；而在占位对话上首个任务先起名后，晚到的自动标题与后续任务均不覆盖。
    const task1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '修复连接池泄漏',
      prompt: '修复连接池泄漏问题',
      source: { kind: 'main', sessionId: main.sessionId, hostId: null },
    })
    view = await manager.get(bot.id)
    expect(botChats(view).find((c) => c.sessionId === main.sessionId)?.title).toBe(
      '排查缓存雪崩与连接池耗尽',
    )

    await manager.onLocalSessionUpdate({
      sessionId: task1.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(async () => {
      expect((await manager.workOf(bot.id)).find((r) => r.id === task1.id)?.status).toBe(
        'delivered',
      )
    })
    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '补齐压测基准',
      prompt: '补齐压测',
      source: { kind: 'main', sessionId: main.sessionId, hostId: null },
    })
    expect(
      botChats(await manager.get(bot.id)).find((c) => c.sessionId === main.sessionId)?.title,
    ).toBe('排查缓存雪崩与连接池耗尽')

    const { chatId: taskFirstId } = await manager.newChat(bot.id)
    const taskFirst = await manager.sendChat({
      botId: bot.id,
      chatId: taskFirstId,
      text: '先直接派个任务处理连接池泄漏',
    })
    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: '修复连接池泄漏',
      prompt: '修复连接池泄漏问题',
      source: { kind: 'main', sessionId: taskFirst.sessionId, hostId: null },
    })
    expect(botChats(await manager.get(bot.id)).find((c) => c.id === taskFirstId)?.title).toBe(
      '修复连接池泄漏',
    )
    expect(manager.canAutoTitleChatSession(taskFirst.sessionId, bot.id)).toBe(false)
    expect(await manager.syncChatTitleFromSession(taskFirst.sessionId, '晚到的首轮自动标题')).toBe(
      false,
    )
    expect(botChats(await manager.get(bot.id)).find((c) => c.id === taskFirstId)?.title).toBe(
      '修复连接池泄漏',
    )

    // 3. 手动重命名保护：对已有对话 renameChat、对空白对话预先 renameChat、以及经 sessions.rename 改名均锁定不覆盖。
    await manager.renameChat(bot.id, secondId, '前端专项笔记')
    expect(manager.canAutoTitleChatSession(second.sessionId, bot.id)).toBe(false)
    expect(await manager.syncChatTitleFromSession(second.sessionId, '不应覆盖手动标题')).toBe(false)
    expect(botChats(await manager.get(bot.id)).find((c) => c.id === secondId)).toMatchObject({
      title: '前端专项笔记',
      titleManuallySet: true,
    })

    const { chatId: preNamedId } = await manager.newChat(bot.id)
    await manager.renameChat(bot.id, preNamedId, '预先手写名称')
    const preNamed = await manager.sendChat({
      botId: bot.id,
      chatId: preNamedId,
      text: '在预先手写名称的空对话里发第一条消息',
    })
    expect(h.createdAutoTitles.get(preNamed.sessionId)).toBeUndefined()
    expect(manager.canAutoTitleChatSession(preNamed.sessionId, bot.id)).toBe(false)
    expect(await manager.syncChatTitleFromSession(preNamed.sessionId, '自动标题不应覆盖')).toBe(
      false,
    )
    expect(botChats(await manager.get(bot.id)).find((c) => c.id === preNamedId)).toMatchObject({
      title: '预先手写名称',
      titleManuallySet: true,
    })

    // 4. 用户主动触发 sessions.regenerateTitle（source === 'regenerate'）可更新未归档个人对话并清除旧手动标记。
    expect(
      await manager.syncChatTitleFromSession(second.sessionId, '重新生成的专项标题', 'regenerate'),
    ).toBe(true)
    const regeneratedChat = botChats(await manager.get(bot.id)).find((c) => c.id === secondId)
    expect(regeneratedChat?.title).toBe('重新生成的专项标题')
    expect(regeneratedChat?.titleManuallySet).toBeUndefined()

    // 5. 已归档对话、外部渠道群聊、外部渠道私聊、以及全局关闭 sessionTitles 均绝不覆盖。
    await manager.archiveChat(bot.id, secondId)
    expect(manager.canAutoTitleChatSession(second.sessionId, bot.id)).toBe(false)
    expect(await manager.syncChatTitleFromSession(second.sessionId, '已归档不应改名')).toBe(false)
    expect(
      await manager.syncChatTitleFromSession(
        second.sessionId,
        '已归档重新生成也不应改名',
        'regenerate',
      ),
    ).toBe(false)
    expect(botChats(await manager.get(bot.id)).find((c) => c.id === secondId)?.title).toBe(
      '重新生成的专项标题',
    )

    const botJsonPath = path.join(tmpDir, 'bots', bot.id, 'bot.json')
    const stored = JSON.parse(await readFile(botJsonPath, 'utf8')) as {
      chats: Record<string, unknown>[]
    }
    const groupSessionId = 'chat-auto-ext-group'
    const directSessionId = 'chat-auto-ext-direct'
    h.sessions.set(groupSessionId, {
      botId: bot.id,
      nonEmpty: true,
      archived: false,
      title: '研发讨论群',
      createdAt: 200,
    })
    h.sessions.set(directSessionId, {
      botId: bot.id,
      nonEmpty: true,
      archived: false,
      title: '飞书私聊',
      createdAt: 201,
    })
    stored.chats.push(
      {
        id: 'chat-ext-group',
        kind: 'channel',
        sessionId: groupSessionId,
        title: '研发讨论群',
        archived: false,
        createdAt: 200,
        updatedAt: 200,
        channel: { channelKey: 'plugin:lark:feishu', chatId: 'g-1', chatTitle: '研发讨论群' },
      },
      {
        id: 'chat-ext-direct',
        kind: 'channel',
        sessionId: directSessionId,
        title: '飞书私聊',
        archived: false,
        createdAt: 201,
        updatedAt: 201,
        channel: { channelKey: 'plugin:lark:feishu', chatId: 'd-1', direct: true },
      },
      {
        id: 'chat-ext-direct-unopened',
        kind: 'channel',
        sessionId: null,
        title: 'Telegram 私聊',
        archived: false,
        createdAt: 202,
        updatedAt: 202,
        channel: { channelKey: 'plugin:tg:telegram', chatId: 'd-2', direct: true },
      },
    )
    await writeFile(botJsonPath, JSON.stringify(stored, null, 2), 'utf8')

    const reloaded = h.makeManager()
    // 外部渠道私聊首次发送创建底层会话时也不传 autoTitle: true。
    const directOpened = await reloaded.sendChat({
      botId: bot.id,
      chatId: 'chat-ext-direct-unopened',
      text: '来自外部私聊的首条长消息',
    })
    expect(h.createdAutoTitles.get(directOpened.sessionId)).toBeUndefined()
    expect(reloaded.canAutoTitleChatSession(groupSessionId, bot.id)).toBe(false)
    expect(reloaded.canAutoTitleChatSession(directSessionId, bot.id)).toBe(false)
    expect(await reloaded.syncChatTitleFromSession(groupSessionId, '不应改群名')).toBe(false)
    expect(await reloaded.syncChatTitleFromSession(directSessionId, '不应改私聊名')).toBe(false)
    const afterExtView = await reloaded.get(bot.id)
    expect(botChats(afterExtView).find((c) => c.id === 'chat-ext-group')?.title).toBe('研发讨论群')
    expect(botChats(afterExtView).find((c) => c.id === 'chat-ext-direct')?.title).toBe('飞书私聊')

    // 6. handoff({ byUser: true }) 使用显式工作名打开主对话时，不开启 autoTitle。
    const handoffBot = await reloaded.create({
      name: 'Reviewer',
      handle: 'reviewer',
      agentId: 'claude-code',
      grants: [],
    })
    const handed = await reloaded.handoff({
      botId: handoffBot.id,
      sessionId: 'user-origin-session',
      text: '帮我审查支付模块的并发锁',
      title: '支付并发锁审查',
      byUser: true,
    })
    expect(h.createdAutoTitles.get(handed.botSessionId)).toBeUndefined()

    // 关闭全局「为新会话生成标题」开关时，自动同步直接拒绝。
    const disabledManager = h.makeManager({ sessionTitles: false })
    const { chatId: offChatId } = await disabledManager.newChat(bot.id)
    const offChat = await disabledManager.sendChat({
      botId: bot.id,
      chatId: offChatId,
      text: '开关关闭时的首条消息原文',
    })
    expect(
      await disabledManager.syncChatTitleFromSession(offChat.sessionId, '开关关闭不应覆盖'),
    ).toBe(false)
    expect(botChats(await disabledManager.get(bot.id)).find((c) => c.id === offChatId)?.title).toBe(
      '开关关闭时的首条消息原文',
    )
  })

  it('forwards start options on bots.sendMain to createMainSession with full parity to bots.sendChat (#4807)', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Ops',
      handle: 'ops',
      agentId: 'claude-code',
      chatLevel: 'full',
      grants: [],
    })

    const res = await manager.sendMain({
      botId: bot.id,
      text: 'Start with explicit agent and mode',
      start: {
        agentId: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        mode: 'always-approve',
      },
    })
    expect(res.sessionId).toBeTruthy()
    expect(h.created).toHaveLength(1)
    expect(h.created[0]).toMatchObject({
      sessionId: res.sessionId,
      agentId: 'antigravity',
      level: 'full',
      mode: 'always-approve',
    })
  })

  it('passes inheritAgentMode only for unpinned personal chats and supports clearing bot.chatLevel via null', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Ops',
      handle: 'ops-inherit',
      agentId: 'claude-code',
      grants: [],
    })

    // 1. Personal main & user chats with unset bot.chatLevel inherit agent default start mode.
    const main = await manager.sendMain({ botId: bot.id, text: 'Personal main chat' })
    expect(h.createdInheritAgentModes.get(main.sessionId)).toBe(true)

    const { chatId: personalId } = await manager.newChat(bot.id)
    const personal = await manager.sendChat({
      botId: bot.id,
      chatId: personalId,
      text: 'Personal extra chat',
    })
    expect(h.createdInheritAgentModes.get(personal.sessionId)).toBe(true)

    // 2. Pinning bot.chatLevel disables agent default inheritance on new personal chats.
    const pinned = await manager.update(bot.id, { chatLevel: 'commands' })
    expect(pinned.chatLevel).toBe('commands')
    const { chatId: pinnedChatId } = await manager.newChat(bot.id)
    const pinnedChat = await manager.sendChat({
      botId: bot.id,
      chatId: pinnedChatId,
      text: 'Pinned bot chat',
    })
    expect(h.createdInheritAgentModes.get(pinnedChat.sessionId)).toBe(false)

    // 3. Clearing bot.chatLevel with null deletes bot.chatLevel and restores inheritance (including after reload).
    const cleared = await manager.update(bot.id, { chatLevel: null })
    expect(cleared.chatLevel).toBeUndefined()
    await manager.dispose()

    const reloaded = h.makeManager()
    const reloadedView = await reloaded.get(bot.id)
    expect(reloadedView.chatLevel).toBeUndefined()

    const { chatId: restoredId } = await reloaded.newChat(bot.id)
    const restored = await reloaded.sendChat({
      botId: bot.id,
      chatId: restoredId,
      text: 'Restored inheritance chat',
    })
    expect(h.createdInheritAgentModes.get(restored.sessionId)).toBe(true)

    // 4. External channel DMs and external group chats NEVER inherit agent start mode even when bot.chatLevel is unset.
    await reloaded.dispose()
    const botFile = path.join(tmpDir, 'bots', bot.id, 'bot.json')
    const disk = JSON.parse(await readFile(botFile, 'utf8')) as { chats?: unknown[] }
    disk.chats = [
      ...(disk.chats ?? []),
      {
        id: 'chat-channel-dm',
        kind: 'channel',
        sessionId: null,
        title: 'Telegram DM',
        archived: false,
        createdAt: 10,
        updatedAt: 10,
        channel: { channelKey: 'plugin:tg:bot', chatId: 'dm-1', direct: true },
      },
      {
        id: 'chat-channel-group',
        kind: 'channel',
        sessionId: null,
        title: 'Telegram Group',
        archived: false,
        createdAt: 11,
        updatedAt: 11,
        channel: { channelKey: 'plugin:tg:bot', chatId: 'grp-1' },
      },
    ]
    await writeFile(botFile, JSON.stringify(disk))

    const withChannels = h.makeManager()
    const dm = await withChannels.sendChat({
      botId: bot.id,
      chatId: 'chat-channel-dm',
      text: 'Hello from DM',
    })
    const grp = await withChannels.sendChat({
      botId: bot.id,
      chatId: 'chat-channel-group',
      text: 'Hello from group',
    })
    expect(h.createdInheritAgentModes.get(dm.sessionId)).toBe(false)
    expect(h.createdInheritAgentModes.get(grp.sessionId)).toBe(false)
  })

  it('holds newly opened Bot chats across persistence until sendMessage finishes or throws (#5539)', async () => {
    const h = makeHarness(tmpDir)
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Race Bot',
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })

    // 1. First send on default chat holds from createMainSession through sendMessage, then releases.
    const main = await manager.sendMain({ botId: bot.id, text: 'First main prompt' })
    expect(h.createdHoldOpenings.get(main.sessionId)).toBe(true)
    expect(h.holdOrder).toEqual([
      `create-hold:${main.sessionId}`,
      `send:${main.sessionId}`,
      `release:${main.sessionId}`,
    ])

    // 2. First send on a new parallel chat also holds from createMainSession through sendMessage.
    h.holdOrder.length = 0
    const { chatId: sideChatId } = await manager.newChat(bot.id)
    const sent = await manager.sendChat({
      botId: bot.id,
      chatId: sideChatId,
      text: 'First side prompt',
    })
    expect(h.createdHoldOpenings.get(sent.sessionId)).toBe(true)
    expect(h.holdOrder).toEqual([
      `create-hold:${sent.sessionId}`,
      `send:${sent.sessionId}`,
      `release:${sent.sessionId}`,
    ])

    // 3. Subsequent send on an existing chat acquires and releases the hold even when sendMessage throws.
    h.holdOrder.length = 0
    vi.mocked(h.bridge.sendMessage).mockRejectedValueOnce(new Error('send boom'))
    await expect(
      manager.sendChat({ botId: bot.id, chatId: sideChatId, text: 'Failing prompt' }),
    ).rejects.toThrow('send boom')
    expect(h.holdOrder).toEqual([`hold:${sent.sessionId}`, `release:${sent.sessionId}`])
  })

  it('redirects completion reports from archived or removed sibling chats to the active default chat with a clear note (#7853)', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Ops',
      handle: 'ops-fallback',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { maxConcurrent: 4, maxDaily: 50, timeLimitMinutes: 30, maxUnattendedRounds: 2 },
    })
    const main = await manager.sendMain({ botId: bot.id, text: 'Main thread' })

    // 1. Pre-check fallback: sibling session is archived in SessionManager before bot.chats syncs.
    const { chatId: sib1Id } = await manager.newChat(bot.id)
    const sib1 = await manager.sendChat({
      botId: bot.id,
      chatId: sib1Id,
      text: 'Refactor billing pipeline',
    })
    await manager.renameChat(bot.id, sib1Id, 'Billing topic')
    const work1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Billing refactor',
      prompt: 'Refactor billing',
      source: { kind: 'main', sessionId: sib1.sessionId, hostId: null },
    })
    // Simulate out-of-band archival in SessionManager before onLocalSessionUpdate updates bot.chats.
    h.sessions.get(sib1.sessionId)!.archived = true
    const originalSend = h.bridge.sendMessage
    h.bridge.sendMessage = vi.fn(async (sessionId, content, options) => {
      if (h.sessions.get(sessionId)?.archived) {
        throw new HostError('restricted', 'This session is archived', { archived: true })
      }
      return originalSend(sessionId, content, options)
    })

    await manager.onLocalSessionUpdate({
      sessionId: work1.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => {
      expect(
        h.sent.some((m) => m.kettu && m.sessionId === main.sessionId && m.text.includes(work1.id)),
      ).toBe(true)
    })
    const redirected1 = h.sent.find(
      (m) => m.kettu && m.sessionId === main.sessionId && m.text.includes(work1.id),
    )!
    expect(redirected1.text).toContain('was archived')
    expect(redirected1.text).toContain('redirected to the default chat')
    expect(redirected1.text).toContain('The original chat "Billing topic"')
    // Pre-check avoided calling sendMessage on the archived sibling session at all.
    expect(
      vi
        .mocked(h.bridge.sendMessage)
        .mock.calls.some(([sid, , opts]) => sid === sib1.sessionId && opts?.kettu === true),
    ).toBe(false)

    // 2. Catch fallback (TOCTOU race): sendMessage hits archived error even when pre-check passed.
    const { chatId: sib2Id } = await manager.newChat(bot.id)
    const sib2 = await manager.sendChat({
      botId: bot.id,
      chatId: sib2Id,
      text: 'Inspect auth race',
    })
    await manager.renameChat(bot.id, sib2Id, 'Auth topic')
    const work2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Auth race fix',
      prompt: 'Fix auth race',
      source: { kind: 'main', sessionId: sib2.sessionId, hostId: null },
    })
    // Simulate a TOCTOU race: session appears active to pre-check, then rejects as archived on send.
    h.bridge.sendMessage = vi.fn(async (sessionId, content, options) => {
      if (sessionId === sib2.sessionId && options?.kettu) {
        throw new HostError('restricted', 'This session is archived', { archived: true })
      }
      return originalSend(sessionId, content, options)
    })

    await manager.onLocalSessionUpdate({
      sessionId: work2.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => {
      expect(
        h.sent.some((m) => m.kettu && m.sessionId === main.sessionId && m.text.includes(work2.id)),
      ).toBe(true)
    })
    const redirected2 = h.sent.find(
      (m) => m.kettu && m.sessionId === main.sessionId && m.text.includes(work2.id),
    )!
    expect(redirected2.text).toContain('was archived')
    expect(redirected2.text).toContain('redirected to the default chat')
    expect(redirected2.text).toContain('The original chat "Auth topic"')

    // Fallback consumed only 1 unattended round (not 2), so a second report still delivers under maxUnattendedRounds=2.
    const work3 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Follow-up check',
      prompt: 'Check follow-up',
      source: { kind: 'main', sessionId: main.sessionId, hostId: null },
    })
    await manager.onLocalSessionUpdate({
      sessionId: work3.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => {
      expect(
        h.sent.some((m) => m.kettu && m.sessionId === main.sessionId && m.text.includes(work3.id)),
      ).toBe(true)
    })

    // 3. Removed sibling chat (missing in SessionManager) falls back with a removal note.
    manager.onMainUserMessage(main.sessionId)
    const { chatId: sib3Id } = await manager.newChat(bot.id)
    const sib3 = await manager.sendChat({
      botId: bot.id,
      chatId: sib3Id,
      text: 'Temporary topic',
    })
    const work4 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Temp task',
      prompt: 'Run temp task',
      source: { kind: 'main', sessionId: sib3.sessionId, hostId: null },
    })
    h.sessions.delete(sib3.sessionId)
    h.bridge.sendMessage = vi.fn(async (sessionId, content, options) => {
      if (!h.sessions.has(sessionId)) throw notFound('Session not found')
      return originalSend(sessionId, content, options)
    })

    await manager.onLocalSessionUpdate({
      sessionId: work4.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => {
      expect(
        h.sent.some((m) => m.kettu && m.sessionId === main.sessionId && m.text.includes(work4.id)),
      ).toBe(true)
    })
    const redirected4 = h.sent.find(
      (m) => m.kettu && m.sessionId === main.sessionId && m.text.includes(work4.id),
    )!
    expect(redirected4.text).toContain('was removed')
    expect(redirected4.text).toContain('redirected to the default chat')

    // 4. Standard archiveChat() before work finishes also annotates the redirected report in default chat.
    manager.onMainUserMessage(main.sessionId)
    const { chatId: sib4Id } = await manager.newChat(bot.id)
    const sib4 = await manager.sendChat({
      botId: bot.id,
      chatId: sib4Id,
      text: 'Release prep',
    })
    await manager.renameChat(bot.id, sib4Id, 'Release topic')
    const work5 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Release check',
      prompt: 'Verify release',
      source: { kind: 'main', sessionId: sib4.sessionId, hostId: null },
    })
    await manager.archiveChat(bot.id, sib4Id)
    await manager.onLocalSessionUpdate({
      sessionId: work5.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => {
      expect(
        h.sent.some((m) => m.kettu && m.sessionId === main.sessionId && m.text.includes(work5.id)),
      ).toBe(true)
    })
    const redirected5 = h.sent.find(
      (m) => m.kettu && m.sessionId === main.sessionId && m.text.includes(work5.id),
    )!
    expect(redirected5.text).toContain('was archived')
    expect(redirected5.text).toContain('redirected to the default chat')
    expect(redirected5.text).toContain('The original chat "Release topic"')
  })

  it('rolls back unattendedRounds when sibling or fallback report delivery fails (#7853)', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'QuotaBot',
      handle: 'quota-bot',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { maxConcurrent: 4, maxDaily: 50, timeLimitMinutes: 30, maxUnattendedRounds: 1 },
    })
    const main = await manager.sendMain({ botId: bot.id, text: 'Main' })
    const { chatId: sibId } = await manager.newChat(bot.id)
    const sib = await manager.sendChat({ botId: bot.id, chatId: sibId, text: 'Side topic' })

    const originalSend = h.bridge.sendMessage
    let failMode: 'none' | 'sib-archived-and-main-fail' | 'sib-transient' | 'sib-archived-no-main' =
      'sib-archived-and-main-fail'
    h.bridge.sendMessage = vi.fn(async (sessionId, content, options) => {
      if (options?.kettu) {
        if (failMode === 'sib-archived-and-main-fail') {
          if (sessionId === sib.sessionId) {
            throw new HostError('restricted', 'This session is archived', { archived: true })
          }
          if (sessionId === main.sessionId) {
            throw new Error('main send temporarily unavailable')
          }
        } else if (failMode === 'sib-transient' && sessionId === sib.sessionId) {
          throw new Error('transient sibling send failure')
        } else if (failMode === 'sib-archived-no-main' && sessionId === sib.sessionId) {
          throw new HostError('restricted', 'This session is archived', { archived: true })
        }
      }
      return originalSend(sessionId, content, options)
    })

    // 1. Sibling hits archived error and fallback to main also fails -> unattendedRounds rolled back to 0.
    const work1 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Work 1',
      prompt: 'Run 1',
      source: { kind: 'main', sessionId: sib.sessionId, hostId: null },
    })
    await manager.onLocalSessionUpdate({
      sessionId: work1.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => {
      expect(
        vi
          .mocked(h.bridge.sendMessage)
          .mock.calls.some(([sid, , opts]) => sid === main.sessionId && opts?.kettu === true),
      ).toBe(true)
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.sent.filter((m) => m.kettu)).toHaveLength(0)

    // 2. Active sibling hits a non-archive transient error -> does not redirect, rolls back unattendedRounds.
    failMode = 'sib-transient'
    const work2 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Work 2',
      prompt: 'Run 2',
      source: { kind: 'main', sessionId: sib.sessionId, hostId: null },
    })
    await manager.onLocalSessionUpdate({
      sessionId: work2.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => {
      expect(
        vi
          .mocked(h.bridge.sendMessage)
          .mock.calls.filter(([sid, , opts]) => sid === sib.sessionId && opts?.kettu === true)
          .length,
      ).toBeGreaterThanOrEqual(2)
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.sent.filter((m) => m.kettu)).toHaveLength(0)

    // 3. Sibling hits archived error when default main chat is also archived -> no fallback, rolls back unattendedRounds.
    failMode = 'sib-archived-no-main'
    h.sessions.get(main.sessionId)!.archived = true
    const work3 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Work 3',
      prompt: 'Run 3',
      source: { kind: 'main', sessionId: sib.sessionId, hostId: null },
    })
    await manager.onLocalSessionUpdate({
      sessionId: work3.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(h.sent.filter((m) => m.kettu)).toHaveLength(0)

    // 4. Because all 3 failed deliveries rolled back unattendedRounds, the single allowed round
    // (maxUnattendedRounds=1) is still intact and delivers cleanly once transport recovers.
    h.sessions.get(main.sessionId)!.archived = false
    failMode = 'none'
    const work4 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Work 4',
      prompt: 'Run 4',
      source: { kind: 'main', sessionId: sib.sessionId, hostId: null },
    })
    await manager.onLocalSessionUpdate({
      sessionId: work4.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => {
      expect(
        h.sent.some((m) => m.kettu && m.sessionId === sib.sessionId && m.text.includes(work4.id)),
      ).toBe(true)
    })

    // 5. After that 1 real delivery, maxUnattendedRounds=1 is reached and blocks further reports.
    const work5 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Work 5',
      prompt: 'Run 5',
      source: { kind: 'main', sessionId: sib.sessionId, hostId: null },
    })
    await manager.onLocalSessionUpdate({
      sessionId: work5.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(h.sent.some((m) => m.kettu && m.text.includes(work5.id))).toBe(false)

    // 6. A failing sibling report whose await crosses a user reset must not roll back rounds earned after the reset.
    manager.onMainUserMessage(main.sessionId)
    let rejectSlowSibling!: (error: Error) => void
    let slowSiblingStarted!: () => void
    const slowStartedPromise = new Promise<void>((resolve) => {
      slowSiblingStarted = resolve
    })
    h.bridge.sendMessage = vi.fn(async (sessionId, content, options) => {
      if (options?.kettu && sessionId === sib.sessionId) {
        slowSiblingStarted()
        return new Promise<void>((_, reject) => {
          rejectSlowSibling = reject
        })
      }
      return originalSend(sessionId, content, options)
    })
    const work6 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Work 6',
      prompt: 'Run 6',
      source: { kind: 'main', sessionId: sib.sessionId, hostId: null },
    })
    await manager.onLocalSessionUpdate({
      sessionId: work6.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await slowStartedPromise

    // User resets unattendedRounds and a fresh main-chat report consumes the 1 allowed round.
    manager.onMainUserMessage(main.sessionId)
    const work7 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Work 7',
      prompt: 'Run 7',
      source: { kind: 'main', sessionId: main.sessionId, hostId: null },
    })
    await manager.onLocalSessionUpdate({
      sessionId: work7.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(() => {
      expect(
        h.sent.some((m) => m.kettu && m.sessionId === main.sessionId && m.text.includes(work7.id)),
      ).toBe(true)
    })

    // Now the stale sibling send fails: rollback must NOT undo work7's round.
    rejectSlowSibling(new Error('stale sibling failure'))
    await new Promise((resolve) => setTimeout(resolve, 25))
    const work8 = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Work 8',
      prompt: 'Run 8',
      source: { kind: 'main', sessionId: main.sessionId, hostId: null },
    })
    await manager.onLocalSessionUpdate({
      sessionId: work8.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(h.sent.some((m) => m.kettu && m.text.includes(work8.id))).toBe(false)
  })

  it('waits for archived-sibling fallback report delivery before auto-archiving finished Bot work (#7853, #7038)', async () => {
    const archivedWorkIds: string[] = []
    const originalArchive = h.bridge.archiveSession
    h.bridge.archiveSession = vi.fn(async (sessionId: string) => {
      archivedWorkIds.push(sessionId)
      await originalArchive(sessionId)
    })

    let releaseFallbackSend: (() => void) | null = null
    let fallbackSendStarted!: () => void
    const fallbackStartedPromise = new Promise<void>((resolve) => {
      fallbackSendStarted = resolve
    })
    const originalSend = h.bridge.sendMessage
    const manager = h.makeManager({ autoArchiveFinishedBotWork: true })
    const bot = await manager.create({
      name: 'AutoArchiveBot',
      handle: 'auto-archive-fallback',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' }],
    })
    const main = await manager.sendMain({ botId: bot.id, text: 'Main' })
    const { chatId: sibId } = await manager.newChat(bot.id)
    const sib = await manager.sendChat({ botId: bot.id, chatId: sibId, text: 'Audit branch' })

    const work = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Read-only audit',
      prompt: 'Audit repo',
      source: { kind: 'main', sessionId: sib.sessionId, hostId: null },
    })

    // Archive sibling session in SessionManager while work is in-flight, and pause fallback send.
    h.sessions.get(sib.sessionId)!.archived = true
    h.bridge.sendMessage = vi.fn(async (sessionId, content, options) => {
      if (sessionId === main.sessionId && options?.kettu) {
        fallbackSendStarted()
        await new Promise<void>((resolve) => {
          releaseFallbackSend = resolve
        })
      }
      return originalSend(sessionId, content, options)
    })

    await manager.onLocalSessionUpdate({
      sessionId: work.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnReason: 'end_turn',
    })

    await fallbackStartedPromise
    // While fallback delivery to default main chat is still awaiting, work must NOT auto-archive yet.
    expect(archivedWorkIds).not.toContain(work.sessionId!)
    expect((await manager.workOf(bot.id)).find((r) => r.id === work.id)?.archivedAt).toBeNull()

    // Release fallback delivery: redirected report lands in main chat, then work auto-archives cleanly.
    releaseFallbackSend!()
    await vi.waitFor(() => {
      expect(archivedWorkIds).toContain(work.sessionId!)
    })
    const redirected = h.sent.find(
      (m) => m.kettu && m.sessionId === main.sessionId && m.text.includes(work.id),
    )
    expect(redirected?.text).toContain('was archived')
    expect(redirected?.text).toContain('redirected to the default chat')
    expect((await manager.workOf(bot.id)).find((r) => r.id === work.id)?.archivedAt).not.toBeNull()
  })

  it('syncs chat.archived, shownChats, default succession, card migration, persistence, and bot.changed when a bot_main session is archived outside archiveChat (#7860)', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'SyncBot',
      handle: 'sync-bot',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'read' }],
    })
    const first = await manager.sendMain({ botId: bot.id, text: 'Default thread' })
    const { chatId: secondId } = await manager.newChat(bot.id)
    const second = await manager.sendChat({
      botId: bot.id,
      chatId: secondId,
      text: 'Second thread',
    })

    // Port 1 explicitly views the default chat; port 2 views the second chat.
    await manager.show(bot.id, 'port-1', first.sessionId)
    await manager.show(bot.id, 'port-2', second.sessionId)
    expect(manager.showingPortsForMainSession(first.sessionId)).toEqual(['port-1'])
    expect(manager.showingPortsForMainSession(second.sessionId)).toEqual(['port-2'])

    // Escalate a work permission card into the default chat before external archival.
    const work = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Deploy',
      prompt: 'Run deploy',
      source: { kind: 'main', sessionId: first.sessionId, hostId: null },
    })
    await manager.onWorkPermissionRequested(snapshot(work.sessionId!, bot.id, 'perm-7860'))
    await manager.escalateWorkRequestFromBot({
      botId: bot.id,
      workSessionId: work.sessionId!,
      requestId: 'perm-7860',
    })
    expect(h.cards.at(-1)?.sessionId).toBe(first.sessionId)

    h.emitted.length = 0
    h.shownChangedIds.length = 0
    h.sessions.get(first.sessionId)!.archived = true

    // Simulate concurrent notifications from SessionManager (events.summary + onBotChatArchived):
    // must coalesce cleanly with zero archiveSession re-entrancy.
    const archiveCallsBefore = vi.mocked(h.bridge.archiveSession).mock.calls.length
    const [syncedFromUpdate, syncedDirect] = await Promise.all([
      manager.onLocalSessionUpdate({
        sessionId: first.sessionId,
        status: 'closed',
        permissionCount: 0,
        archivedAt: Date.now(),
        origin: 'bot_main',
      }),
      manager.syncChatArchivedFromSession(first.sessionId),
    ])
    void syncedFromUpdate
    expect(syncedDirect).toBe(true)

    expect(vi.mocked(h.bridge.archiveSession).mock.calls.length).toBe(archiveCallsBefore)
    const changedEvents = h.emitted.filter((e) => e.type === 'bot.changed')
    expect(changedEvents.length).toBeGreaterThanOrEqual(1)

    const updated = await manager.get(bot.id)
    expect(updated.defaultChatId).toBe(secondId)
    expect(updated.mainSessionId).toBe(second.sessionId)
    expect(botDefaultChat(updated)?.id).toBe(secondId)
    expect(botChats(updated).find((c) => c.id === 'main')).toMatchObject({
      kind: 'user',
      archived: true,
      title: 'Default thread',
    })

    // shownChats cleaned for port-1 (now falls back to successor default chat); port-2 unchanged.
    expect(manager.showingPortsForMainSession(first.sessionId)).toEqual([])
    expect(manager.showingPortsForMainSession(second.sessionId).sort()).toEqual([
      'port-1',
      'port-2',
    ])
    expect(h.shownChangedIds).toContain(first.sessionId)
    expect(h.shownChangedIds).toContain(second.sessionId)

    // Escalated card moved to the new default chat.
    expect(h.settled).toContainEqual(
      expect.objectContaining({ sessionId: first.sessionId, requestId: 'perm-7860' }),
    )
    expect(h.cards.at(-1)?.sessionId).toBe(second.sessionId)

    // Persisted bot.json already reflects archived=true and successor default without restart reconciliation.
    const rawSaved = JSON.parse(
      await readFile(path.join(tmpDir, 'bots', bot.id, 'bot.json'), 'utf8'),
    ) as {
      mainSessionId: string | null
      defaultChatId?: string
      chats: Array<{ id: string; archived: boolean }>
    }
    expect(rawSaved.mainSessionId).toBe(second.sessionId)
    expect(rawSaved.defaultChatId).toBe(secondId)
    expect(rawSaved.chats.find((c) => c.id === 'main')?.archived).toBe(true)

    // Now archive a non-default chat externally too and verify shownChats cleanup + archive sync.
    const { chatId: thirdId } = await manager.newChat(bot.id)
    const third = await manager.sendChat({ botId: bot.id, chatId: thirdId, text: 'Side thread' })
    await manager.show(bot.id, 'port-2', third.sessionId)
    expect(manager.showingPortsForMainSession(third.sessionId)).toEqual(['port-2'])

    h.emitted.length = 0
    h.sessions.get(third.sessionId)!.archived = true
    await Promise.all([
      manager.onLocalSessionUpdate({
        sessionId: third.sessionId,
        status: 'closed',
        permissionCount: 0,
        archivedAt: Date.now(),
        origin: 'bot_main',
      }),
      manager.syncChatArchivedFromSession(third.sessionId),
    ])
    const afterThird = await manager.get(bot.id)
    expect(botChats(afterThird).find((c) => c.id === thirdId)?.archived).toBe(true)
    expect(afterThird.defaultChatId).toBe(secondId)
    expect(afterThird.mainSessionId).toBe(second.sessionId)
    expect(manager.showingPortsForMainSession(third.sessionId)).toEqual([])
    expect(manager.showingPortsForMainSession(second.sessionId).sort()).toEqual([
      'port-1',
      'port-2',
    ])
    expect(h.emitted.filter((e) => e.type === 'bot.changed')).toHaveLength(1)
  })

  it('prevents re-entrancy or duplicate bot.changed when UI archiveChat triggers SessionManager.archive callbacks (#7860)', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'UiArchiveBot',
      handle: 'ui-arch',
      agentId: 'claude-code',
    })
    await manager.sendMain({ botId: bot.id, text: 'First' })
    const { chatId: secondId } = await manager.newChat(bot.id)
    const second = await manager.sendChat({ botId: bot.id, chatId: secondId, text: 'Second' })

    // Simulate SessionManager.archive emitting summary + calling onBotChatArchived while retireMainSession runs.
    let archiveInvocations = 0
    h.bridge.archiveSession = vi.fn(async (sessionId) => {
      archiveInvocations++
      const session = h.sessions.get(sessionId)
      if (session) session.archived = true
      await manager.onLocalSessionUpdate({
        sessionId,
        status: 'closed',
        permissionCount: 0,
        archivedAt: Date.now(),
        origin: 'bot_main',
      })
      await manager.syncChatArchivedFromSession(sessionId)
    })

    h.emitted.length = 0
    const result = await manager.archiveChat(bot.id, 'main')
    expect(archiveInvocations).toBe(1)
    expect(h.emitted.filter((e) => e.type === 'bot.changed')).toHaveLength(1)
    expect(result.defaultChatId).toBe(secondId)
    expect(result.mainSessionId).toBe(second.sessionId)
    expect(botChats(result).find((c) => c.id === 'main')?.archived).toBe(true)
  })

  it('removes chat and succeeds default cleanly on external session deletion or detach (#7860)', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'RemoveBot',
      handle: 'remove-bot',
      agentId: 'claude-code',
    })
    const first = await manager.sendMain({ botId: bot.id, text: 'First' })
    const { chatId: secondId } = await manager.newChat(bot.id)
    const second = await manager.sendChat({ botId: bot.id, chatId: secondId, text: 'Second' })
    await manager.show(bot.id, 'port-1', first.sessionId)

    // External deletion of the default chat session promotes secondId and removes the deleted chat.
    h.sessions.delete(first.sessionId)
    await manager.onMainSessionRemoved(first.sessionId)

    const afterDelete = await manager.get(bot.id)
    expect(botChats(afterDelete).some((c) => c.id === 'main')).toBe(false)
    expect(afterDelete.defaultChatId).toBe(secondId)
    expect(afterDelete.mainSessionId).toBe(second.sessionId)
    expect(manager.showingPortsForMainSession(first.sessionId)).toEqual([])
    expect(manager.showingPortsForMainSession(second.sessionId)).toEqual(['port-1'])

    // External detach (origin changed to 'user') of the remaining chat clears mainSessionId and removes it.
    await manager.onLocalSessionUpdate({
      sessionId: second.sessionId,
      status: 'closed',
      permissionCount: 0,
      origin: 'user',
    })
    const afterDetach = await manager.get(bot.id)
    expect(botChats(afterDetach).some((c) => c.id === secondId)).toBe(false)
    expect(afterDetach.mainSessionId).toBeNull()
  })

  it('lists agent commands and skills in the Bot workspace before the first message and honors draft agent overrides (#7486)', async () => {
    const h = makeHarness(tmpDir)
    const listCommands = vi.fn(async () => [
      { name: 'compact', description: 'Compact context' },
      { name: 'repo-skill', description: 'Workspace skill', kind: 'skill' as const },
    ])
    h.bridge.listCommands = listCommands
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Ops Bot',
      agentId: 'claude-code',
      model: 'claude-opus-4-6',
    })

    // Default call uses the Bot's configured agent, model, and isolated workspace directory.
    const defaultResult = await manager.listCommands(bot.id)
    expect(defaultResult.commands).toEqual([
      { name: 'compact', description: 'Compact context' },
      { name: 'repo-skill', description: 'Workspace skill', kind: 'skill' },
    ])
    expect(listCommands).toHaveBeenCalledTimes(1)
    expect(listCommands).toHaveBeenLastCalledWith({
      agentId: 'claude-code',
      projectPath: path.join(tmpDir, 'bots', bot.id, 'workspace'),
      model: 'claude-opus-4-6',
      bot: {
        botId: bot.id,
        role: 'main',
        homeHostId: null,
        botName: bot.name,
        botHandle: bot.handle,
      },
    })

    // Switching to another agent in the blank chat drops the Bot's previous agent model unless overridden.
    await manager.listCommands(bot.id, { agentId: 'codex' })
    expect(listCommands).toHaveBeenLastCalledWith({
      agentId: 'codex',
      projectPath: path.join(tmpDir, 'bots', bot.id, 'workspace'),
      model: null,
      bot: {
        botId: bot.id,
        role: 'main',
        homeHostId: null,
        botName: bot.name,
        botHandle: bot.handle,
      },
    })

    // Explicit draft model override is forwarded for the selected agent.
    await manager.listCommands(bot.id, { agentId: 'codex', model: 'gpt-5.4' })
    expect(listCommands).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentId: 'codex', model: 'gpt-5.4' }),
    )

    // Unknown Bot IDs fail with not_found.
    await expect(manager.listCommands('bot-missing')).rejects.toMatchObject({ code: 'not_found' })
  })

  it('pre-warms blank main and sibling chats, forwards portId/preparedId on send, and drops prepared sessions on pause/update/reset/delete (#7744)', async () => {
    const h = makeHarness(tmpDir)
    let prepSeq = 0
    const prepareMainSession = vi.fn(async (params) => ({
      id: `prep-${++prepSeq}`,
      agentId: params.bot.agentId,
      projectPath: params.workspaceDir,
      title: null,
      status: 'ready' as const,
      origin: 'bot_main' as const,
      createdAt: 1,
      updatedAt: 1,
      lastViewedAt: 1,
      parentId: null,
      bot: {
        botId: params.bot.id,
        role: 'main' as const,
        homeHostId: null,
        botName: params.bot.name,
        botHandle: params.bot.handle,
      },
      permissionCount: 0,
      unread: false,
      prepared: {
        config: [],
        commands: [{ name: 'bot-skill', description: 'Bot skill', kind: 'skill' as const }],
        notices: [],
        openedAt: 1,
      },
    }))
    const discardPreparedBotSession = vi.fn(async () => {})
    const dropPreparedForBot = vi.fn(async () => {})
    h.bridge.prepareMainSession =
      prepareMainSession as unknown as BotSessionBridge['prepareMainSession']
    h.bridge.discardPreparedBotSession = discardPreparedBotSession
    h.bridge.dropPreparedForBot = dropPreparedForBot

    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'WarmBot',
      handle: 'warm-bot',
      agentId: 'antigravity',
      model: 'gemini-4-carbon',
      effort: 'high',
      grants: [],
    })

    // 1. Blank main chat pre-warms and returns preparedId + commands.
    const mainPrep = await manager.prepareChat({ botId: bot.id }, 'port-1')
    expect(mainPrep).toEqual({
      preparedId: 'prep-1',
      commands: [{ name: 'bot-skill', description: 'Bot skill', kind: 'skill' }],
    })
    expect(prepareMainSession).toHaveBeenCalledWith(
      expect.objectContaining({
        bot: expect.objectContaining({
          id: bot.id,
          agentId: 'antigravity',
          model: 'gemini-4-carbon',
          effort: 'high',
        }),
        workspaceDir: path.join(tmpDir, 'bots', bot.id, 'workspace'),
        autoTitle: true,
      }),
      'port-1',
    )

    // 2. Sending on main chat forwards portId and preparedId to createMainSession.
    await manager.sendMain(
      { botId: bot.id, text: 'Hello main', preparedId: 'prep-1' },
      { portId: 'port-1' },
    )
    expect(h.bridge.createMainSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        portId: 'port-1',
        preparedId: 'prep-1',
      }),
    )

    // 3. Once main chat has a sessionId, prepareChat without chatId skips warm-up cleanly.
    const skippedMain = await manager.prepareChat({ botId: bot.id }, 'port-1')
    expect(skippedMain).toEqual({ preparedId: null })
    expect(prepareMainSession).toHaveBeenCalledTimes(1)

    // 4. `+ New chat` blank sibling chat warms up and forwards portId/preparedId on sendChat.
    const { chatId: siblingChatId } = await manager.newChat(bot.id)
    const siblingPrep = await manager.prepareChat(
      {
        botId: bot.id,
        chatId: siblingChatId,
        start: { agentId: 'claude-code', model: 'claude-opus-4-6', effort: 'high', mode: 'auto' },
      },
      'port-1',
    )
    expect(siblingPrep.preparedId).toBe('prep-2')
    expect(prepareMainSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        bot: expect.objectContaining({
          id: bot.id,
          agentId: 'claude-code',
          model: 'claude-opus-4-6',
          effort: 'high',
        }),
        mode: 'auto',
      }),
      'port-1',
    )
    await manager.sendChat(
      {
        botId: bot.id,
        chatId: siblingChatId,
        text: 'Hello sibling',
        start: { agentId: 'claude-code', model: 'claude-opus-4-6', effort: 'high', mode: 'auto' },
        preparedId: 'prep-2',
      },
      { portId: 'port-1' },
    )
    expect(h.bridge.createMainSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        portId: 'port-1',
        preparedId: 'prep-2',
        mode: 'auto',
      }),
    )

    // 5. Explicit discardPrepared forwards botId, portId, and optional preparedId.
    await manager.discardPrepared({ botId: bot.id, preparedId: 'prep-2' }, 'port-1')
    expect(discardPreparedBotSession).toHaveBeenCalledWith(bot.id, 'port-1', 'prep-2')

    // 6. Paused Bot drops prepared sessions and skips prepareChat.
    dropPreparedForBot.mockClear()
    await manager.setPaused(bot.id, true)
    expect(dropPreparedForBot).toHaveBeenCalledWith(bot.id)
    const { chatId: pausedChatId } = await manager.newChat(bot.id)
    expect(await manager.prepareChat({ botId: bot.id, chatId: pausedChatId }, 'port-1')).toEqual({
      preparedId: null,
    })

    // 7. Role/identity/level/reset/delete mutations drop prepared sessions cleanly.
    await manager.setPaused(bot.id, false)
    dropPreparedForBot.mockClear()
    await manager.update(bot.id, { roleMarkdown: '# Updated role' })
    expect(dropPreparedForBot).toHaveBeenCalledWith(bot.id)

    dropPreparedForBot.mockClear()
    await manager.setChatLevel(bot.id, pausedChatId, 'read')
    expect(dropPreparedForBot).toHaveBeenCalledWith(bot.id)

    dropPreparedForBot.mockClear()
    await manager.resetMain(bot.id)
    expect(dropPreparedForBot).toHaveBeenCalledWith(bot.id)

    dropPreparedForBot.mockClear()
    await manager.delete(bot.id, false)
    expect(dropPreparedForBot).toHaveBeenCalledWith(bot.id)
  })

  it('keeps settled personal chat titles across later dispatches and reworks while still naming placeholder chats once', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })

    // 1. Auto-generated title is not overwritten by subsequent dispatches or reworks (including after reload).
    const main = await manager.sendMain({
      botId: bot.id,
      text: 'Long-running architecture discussion about cache invalidation',
    })
    expect(await manager.syncChatTitleFromSession(main.sessionId, 'Cache invalidation topic')).toBe(
      true,
    )
    h.sessions.get(main.sessionId)!.title = 'Cache invalidation topic'

    const mainWork = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      level: 'read',
      title: '[Step0] Read-only check',
      prompt: 'Inspect cache code',
      source: { kind: 'main', sessionId: main.sessionId, hostId: null },
    })
    expect(
      botChats(await manager.get(bot.id)).find((c) => c.sessionId === main.sessionId)?.title,
    ).toBe('Cache invalidation topic')
    expect(h.sessions.get(main.sessionId)?.title).toBe('Cache invalidation topic')

    await manager.onLocalSessionUpdate({
      sessionId: mainWork.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(async () => {
      expect((await manager.workOf(bot.id)).find((r) => r.id === mainWork.id)?.status).toBe(
        'delivered',
      )
    })
    const rearmedMain = await manager.rearmForRework(null, mainWork.sessionId!)
    expect(rearmedMain).not.toBeNull()
    expect(
      botChats(await manager.get(bot.id)).find((c) => c.sessionId === main.sessionId)?.title,
    ).toBe('Cache invalidation topic')
    await rearmedMain!.rollback()
    await manager.sendToWorkSession(mainWork.id, 'Follow up on cache check')
    expect(
      botChats(await manager.get(bot.id)).find((c) => c.sessionId === main.sessionId)?.title,
    ).toBe('Cache invalidation topic')
    expect(h.sessions.get(main.sessionId)?.title).toBe('Cache invalidation topic')

    // 2. A fresh placeholder chat is named once by its first successful task, and not overwritten by later tasks or reworks.
    const { chatId: secondId } = await manager.newChat(bot.id)
    const second = await manager.sendChat({
      botId: bot.id,
      chatId: secondId,
      text: 'Opening placeholder message',
    })

    // Failed first dispatch rolls back to placeholder so a retry can still name it.
    vi.mocked(h.bridge.createWorkSession).mockRejectedValueOnce(new Error('worktree failed'))
    const failedFirst = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      level: 'read',
      title: 'Failed first task',
      prompt: 'Fail once',
      source: { kind: 'main', sessionId: second.sessionId, hostId: null },
    })
    expect(failedFirst.status).toBe('failed')
    expect(botChats(await manager.get(bot.id)).find((c) => c.id === secondId)?.title).toBe(
      'Opening placeholder message',
    )

    const firstTask = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'First task title',
      prompt: 'Run first task',
      source: { kind: 'main', sessionId: second.sessionId, hostId: null },
    })
    expect(botChats(await manager.get(bot.id)).find((c) => c.id === secondId)?.title).toBe(
      'First task title',
    )
    expect(h.sessions.get(second.sessionId)?.title).toBe('First task title')

    // Second dispatch, nested child dispatch, and rework all leave the first task title intact.
    const secondTask = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '',
      workspace: true,
      title: 'Second task title',
      prompt: 'Run second task',
      source: { kind: 'main', sessionId: second.sessionId, hostId: null },
    })
    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Child task title',
      prompt: 'Run child task',
      parentSessionId: secondTask.sessionId!,
    })
    expect(botChats(await manager.get(bot.id)).find((c) => c.id === secondId)?.title).toBe(
      'First task title',
    )
    expect(h.sessions.get(second.sessionId)?.title).toBe('First task title')

    await manager.onLocalSessionUpdate({
      sessionId: firstTask.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(async () => {
      expect((await manager.workOf(bot.id)).find((r) => r.id === firstTask.id)?.status).toBe(
        'delivered',
      )
    })
    await manager.sendToWorkSession(secondTask.id, 'Rework second task')
    expect(botChats(await manager.get(bot.id)).find((c) => c.id === secondId)?.title).toBe(
      'First task title',
    )

    // Reloading from disk preserves settled state for both auto-titled and first-task-titled chats.
    const reloaded = h.makeManager()
    await reloaded.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'After reload on auto chat',
      prompt: 'Should not overwrite',
      source: { kind: 'main', sessionId: main.sessionId, hostId: null },
    })
    await reloaded.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'After reload on task chat',
      prompt: 'Should not overwrite',
      source: { kind: 'main', sessionId: second.sessionId, hostId: null },
    })
    const reloadedView = await reloaded.get(bot.id)
    expect(botChats(reloadedView).find((c) => c.sessionId === main.sessionId)?.title).toBe(
      'Cache invalidation topic',
    )
    expect(botChats(reloadedView).find((c) => c.id === secondId)?.title).toBe('First task title')

    // 3. Auto-title producing the same text as the opening placeholder still settles it against later tasks.
    const { chatId: sameTextId } = await reloaded.newChat(bot.id)
    const sameText = await reloaded.sendChat({
      botId: bot.id,
      chatId: sameTextId,
      text: 'Cache audit',
    })
    expect(await reloaded.syncChatTitleFromSession(sameText.sessionId, 'Cache audit', 'auto')).toBe(
      true,
    )
    await reloaded.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      level: 'read',
      title: 'Should not overwrite same-text auto title',
      prompt: 'Verify settled flag',
      source: { kind: 'main', sessionId: sameText.sessionId, hostId: null },
    })
    expect(botChats(await reloaded.get(bot.id)).find((c) => c.id === sameTextId)?.title).toBe(
      'Cache audit',
    )

    // 4. Default main chat keeps its fallback title rather than being overwritten by dispatched tasks (#12797).
    const fallbackBot = await reloaded.create({
      name: 'Ops',
      handle: 'ops',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })
    const fallbackSessionId = await reloaded.ensureMainSession(fallbackBot.id)
    expect(
      botChats(await reloaded.get(fallbackBot.id)).find((c) => c.sessionId === fallbackSessionId),
    ).toMatchObject({ title: 'Ops', titlePlaceholder: true })
    await reloaded.dispatch({
      botId: fallbackBot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      level: 'read',
      title: 'Initial fallback task',
      prompt: 'First task',
      source: { kind: 'main', sessionId: fallbackSessionId, hostId: null },
    })
    await reloaded.dispatch({
      botId: fallbackBot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      level: 'read',
      title: 'Second fallback task',
      prompt: 'Second task',
      source: { kind: 'main', sessionId: fallbackSessionId, hostId: null },
    })
    expect(
      botChats(await reloaded.get(fallbackBot.id)).find((c) => c.sessionId === fallbackSessionId)
        ?.title,
    ).toBe('Ops')
  })

  it('preserves a manual rename made while opening a personal chat session', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })

    // 1. ensureChatSessionCore: manual rename during createMainSession survives and syncs session title.
    const { chatId: secondId } = await manager.newChat(bot.id)
    let releaseChatOpen!: () => void
    const chatOpenGate = new Promise<void>((resolve) => {
      releaseChatOpen = resolve
    })
    const baseCreate = vi.mocked(h.bridge.createMainSession).getMockImplementation()!
    vi.mocked(h.bridge.createMainSession).mockImplementationOnce(async (params) => {
      await chatOpenGate
      return baseCreate(params)
    })

    const sendChatPromise = manager.sendChat({
      botId: bot.id,
      chatId: secondId,
      text: 'Opening message that should not clobber rename',
    })
    await vi.waitFor(() => expect(vi.mocked(h.bridge.createMainSession)).toHaveBeenCalledTimes(1))
    await manager.renameChat(bot.id, secondId, 'Renamed while opening chat')
    releaseChatOpen()

    const sentChat = await sendChatPromise
    const chatAfterOpen = botChats(await manager.get(bot.id)).find((c) => c.id === secondId)
    expect(chatAfterOpen).toMatchObject({
      title: 'Renamed while opening chat',
      titleManuallySet: true,
    })
    expect(h.sessions.get(sentChat.sessionId)?.title).toBe('Renamed while opening chat')

    await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Task should not overwrite raced rename',
      prompt: 'Check persistence',
      source: { kind: 'main', sessionId: sentChat.sessionId, hostId: null },
    })
    expect(botChats(await manager.get(bot.id)).find((c) => c.id === secondId)).toMatchObject({
      title: 'Renamed while opening chat',
      titleManuallySet: true,
    })

    // 2. ensureMainSessionCore: manual rename during main open also syncs the underlying session title.
    let releaseMainOpen!: () => void
    const mainOpenGate = new Promise<void>((resolve) => {
      releaseMainOpen = resolve
    })
    vi.mocked(h.bridge.createMainSession).mockImplementationOnce(async (params) => {
      await mainOpenGate
      return baseCreate(params)
    })

    const sendMainPromise = manager.sendMain({
      botId: bot.id,
      text: 'Opening main message',
    })
    await vi.waitFor(() => expect(vi.mocked(h.bridge.createMainSession)).toHaveBeenCalledTimes(2))
    await manager.renameChat(bot.id, 'main', 'Renamed while opening main')
    releaseMainOpen()

    const sentMain = await sendMainPromise
    const mainAfterOpen = botChats(await manager.get(bot.id)).find((c) => c.id === 'main')
    expect(mainAfterOpen).toMatchObject({
      title: 'Renamed while opening main',
      titleManuallySet: true,
    })
    expect(h.sessions.get(sentMain.sessionId)?.title).toBe('Renamed while opening main')
  })

  it('keeps a regenerated personal chat title protected from later task dispatches and reworks', async () => {
    const manager = h.makeManager()
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })
    const { chatId } = await manager.newChat(bot.id)
    const chat = await manager.sendChat({
      botId: bot.id,
      chatId,
      text: 'Initial message before manual rename',
    })
    await manager.renameChat(bot.id, chatId, 'Original manual title')

    const priorWork = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Earlier work item',
      prompt: 'Do earlier work',
      source: { kind: 'main', sessionId: chat.sessionId, hostId: null },
    })
    await manager.onLocalSessionUpdate({
      sessionId: priorWork.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(async () => {
      expect((await manager.workOf(bot.id)).find((r) => r.id === priorWork.id)?.status).toBe(
        'delivered',
      )
    })

    // Regenerate title via AI, then dispatch and rework tasks: regenerated title must stay intact.
    expect(
      await manager.syncChatTitleFromSession(
        chat.sessionId,
        'Regenerated topic title',
        'regenerate',
      ),
    ).toBe(true)
    h.sessions.get(chat.sessionId)!.title = 'Regenerated topic title'

    const newWork = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'New task after regenerate',
      prompt: 'Should not overwrite regenerated title',
      source: { kind: 'main', sessionId: chat.sessionId, hostId: null },
    })
    // Both change the same folder, so the earlier work goes on once this one has ended.
    await manager.onLocalSessionUpdate({
      sessionId: newWork.sessionId!,
      status: 'ready',
      permissionCount: 0,
    })
    await vi.waitFor(async () => {
      expect((await manager.workOf(bot.id)).find((r) => r.id === newWork.id)?.status).toBe(
        'delivered',
      )
    })
    const rearmed = await manager.rearmForRework(null, priorWork.sessionId!)
    expect(rearmed).not.toBeNull()
    await rearmed!.rollback()
    await manager.sendToWorkSession(priorWork.id, 'Rework after regenerate')

    expect(botChats(await manager.get(bot.id)).find((c) => c.id === chatId)?.title).toBe(
      'Regenerated topic title',
    )
    expect(h.sessions.get(chat.sessionId)?.title).toBe('Regenerated topic title')

    // Reloading and dispatching again still keeps the regenerated title, while explicit regenerate works again.
    const reloaded = h.makeManager()
    await reloaded.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Task after reload',
      prompt: 'Still should not overwrite',
      source: { kind: 'main', sessionId: chat.sessionId, hostId: null },
    })
    expect(botChats(await reloaded.get(bot.id)).find((c) => c.id === chatId)?.title).toBe(
      'Regenerated topic title',
    )
    expect(
      await reloaded.syncChatTitleFromSession(
        chat.sessionId,
        'Regenerated topic title v2',
        'regenerate',
      ),
    ).toBe(true)
    expect(botChats(await reloaded.get(bot.id)).find((c) => c.id === chatId)?.title).toBe(
      'Regenerated topic title v2',
    )
  })
})
