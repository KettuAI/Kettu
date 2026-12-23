// Messages of one channel conversation that arrive together: one chat or work holds them all, in the
// order they came, whatever becomes of the Bot or of the message before while they wait.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { botChats } from '@shared/bots'
import { botChannelKey } from '@shared/plugin-bot-channels'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { FromChannel, UserContent } from '@shared/thread'
import type { InstalledBotChannel } from '../plugins/service'
import { BotManager } from './manager'
import { CHANNEL_TURN_MS } from './channel-order'
import { BotStorage } from './storage'

const TG = 'p111111111111'
const TG_KEY = botChannelKey(TG, 'telegram')
const GH = 'p222222222222'
const GH_KEY = botChannelKey(GH, 'github')

const plugin = {
  pluginIcon: null,
  permissions: ['bots.bridge'],
  missingRequiredSettings: [],
} satisfies Partial<InstalledBotChannel>

const telegram: InstalledBotChannel = {
  ...plugin,
  channelKey: TG_KEY,
  pluginId: TG,
  pluginName: 'telegram-bot',
  pluginTitle: 'Telegram',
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
}

const github: InstalledBotChannel = {
  ...plugin,
  channelKey: GH_KEY,
  pluginId: GH,
  pluginName: 'github-bot',
  pluginTitle: 'GitHub',
  channel: {
    id: 'github',
    title: { en: 'GitHub' },
    shortLabel: 'GH',
    capabilities: { sharedApp: true, direct: false, group: false, pairing: false, scopes: true },
  },
}

const settings = (): HostSettings =>
  ({
    ...DEFAULT_SETTINGS,
    locale: 'en',
    agents: {},
    bots: { maxConcurrent: 6, allowAgentHandoff: true },
    startModes: {},
    usage: { fromComputer: false },
  }) as unknown as HostSettings

function gate() {
  let open!: () => void
  const passed = new Promise<void>((resolve) => (open = resolve))
  return { passed, open }
}

const file = (name: string) => ({
  files: [{ name, base64: Buffer.from(name).toString('base64') }],
})

describe('messages of one channel conversation', () => {
  let dir: string
  let manager: BotManager
  let sent: { sessionId: string; text: string; channel: FromChannel | undefined }[]
  let running: Set<string>
  let cancelled: string[]
  let works: number
  let opensFailing: number
  /** What holds a file's save, by its name; a save that is held up has begun. */
  let holds: Map<string, Promise<void>>
  let saving: string[]

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-channel-order-'))
    let seq = 0
    sent = []
    running = new Set()
    cancelled = []
    works = 0
    opensFailing = 0
    holds = new Map()
    saving = []
    const addToSpace = BotStorage.prototype.addToSpace
    vi.spyOn(BotStorage.prototype, 'addToSpace').mockImplementation(async function (
      this: BotStorage,
      ...args: Parameters<BotStorage['addToSpace']>
    ) {
      saving.push(args[1])
      await holds.get(args[1])
      return addToSpace.apply(this, args)
    })
    manager = new BotManager({
      userDataPath: dir,
      platform: 'darwin',
      homeDir: dir,
      hostName: () => 'Test Mac',
      settings,
      projects: () => [],
      agents: () => [],
      sessions: {
        createMainSession: async () => {
          if (opensFailing-- > 0) throw new Error('The agent did not start')
          return { sessionId: `chat-${++seq}` }
        },
        createWorkSession: async () => {
          works++
          return { sessionId: `work-${++seq}`, branch: null }
        },
        sendMessage: async (sessionId, content, options) => {
          const text = content.map((c: UserContent) => (c.type === 'text' ? c.text : '')).join('\n')
          sent.push({ sessionId, text, channel: options?.channel })
        },
        readLatestReply: async () => null,
        cancelSession: async (sessionId) => {
          cancelled.push(sessionId)
        },
        archiveSession: async () => {},
        deleteSession: async () => {},
        countBotWorkSessions: () => 0,
        isSessionRunning: (sessionId) => running.has(sessionId),
        upsertReceiptJob: () => {},
        addHandoffEntry: () => null,
        updateHandoffEntry: () => {},
      },
      channelPlugins: {
        installedChannels: () => [telegram, github],
        lendFiles: () => {
          throw new Error('No files are sent here')
        },
        deliver: async () => {},
        hook: async () => [{ ok: true, identity: { id: '111', label: 'Dev bot' } }],
        hookReply: async () => ({
          answers: [{ ok: true, identity: { id: '111', label: 'Dev bot' } }],
          errors: [],
        }),
      },
      emit: () => {},
      log: () => {},
      reportDebounceMs: 5,
    })
    await manager.load()
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    await manager.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  async function onTelegram() {
    const bot = await manager.create({ name: 'Dev', handle: 'dev', agentId: 'claude-code' })
    await manager.connectChannel(bot.id, TG_KEY, { botToken: '111:aaa' })
    const conn = manager.channels
      .listChannels()
      .find((c) => c.channelKey === TG_KEY)!
      .connections!.find((c) => c.botId === bot.id)!
    let n = 0
    const say = (text: string, over: Record<string, unknown> = {}) =>
      manager.channels.handlePluginInbound(TG, {
        channel: 'telegram',
        connection: conn.id,
        dedupId: `m-${++n}`,
        chatId: 'dm-1',
        senderId: 'owner',
        senderLabel: 'Wang',
        isDirect: true,
        messageId: `msg-${n}`,
        text,
        ...over,
      })
    await say(`/pair ${manager.channels.startPairing(TG_KEY, bot.id).code}`)
    return { botId: bot.id, say }
  }

  async function onGitHub() {
    const bot = await manager.create({
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [{ kind: 'computer', hostId: null, level: 'full' }],
    })
    await manager.configureChannel(GH_KEY, { enabled: true, defaultBotId: bot.id })
    await manager.bindChannel(bot.id, GH_KEY, { enabled: true, maxLevel: 'full' })
    let n = 0
    const comment = (text: string, over: Record<string, unknown> = {}) =>
      manager.channels.handlePluginInbound(GH, {
        channel: 'github',
        dedupId: `gh-${++n}`,
        chatId: 'KettuAI/Kettu',
        threadId: 'pr-12',
        messageId: `comment-${n}`,
        senderId: 'octo',
        senderLabel: 'octo',
        isDirect: false,
        text,
        ...over,
      })
    return { botId: bot.id, comment }
  }

  const channelChats = async (botId: string) =>
    botChats(await manager.get(botId)).filter((chat) => chat.kind === 'channel')
  const holdSave = (name: string) => {
    const held = gate()
    holds.set(name, held.passed)
    return held
  }
  const saveBegan = (name: string) => vi.waitFor(() => expect(saving).toContain(name))

  it('opens one chat for them, and takes them in the order they came', async () => {
    const { botId, say } = await onTelegram()
    const held = holdSave('a.txt')
    const first = say('first', file('a.txt'))
    await saveBegan('a.txt')
    const second = say('second')
    const third = say('third')
    held.open()
    expect(await Promise.all([first, second, third])).toMatchObject([
      { accepted: true },
      { accepted: true },
      { accepted: true },
    ])
    const chats = await channelChats(botId)
    expect(chats).toHaveLength(1)
    expect(sent.map((item) => item.sessionId)).toEqual(Array(3).fill(chats[0]!.sessionId))
    expect(sent.map((item) => item.text.split('\n')[0])).toEqual(['first', 'second', 'third'])
  })

  it("opens one work for a shared app's thread", async () => {
    const { botId, comment } = await onGitHub()
    const held = holdSave('a.txt')
    const first = comment('first', file('a.txt'))
    await saveBegan('a.txt')
    const second = comment('second')
    held.open()
    await Promise.all([first, second])
    expect(works).toBe(1)
    const work = await manager.workOf(botId)
    expect(work).toHaveLength(1)
    // The second goes on in it once the first is done.
    expect(sent).toEqual([])
    const turn = { sessionId: work[0]!.sessionId!, permissionCount: 0 }
    await manager.onLocalSessionUpdate({ ...turn, status: 'running' })
    await manager.onLocalSessionUpdate({
      ...turn,
      status: 'ready',
      lastTurnEndedAt: Date.now(),
      lastTurnReason: 'end_turn',
    })
    await vi.waitFor(() => expect(sent).toMatchObject([{ sessionId: work[0]!.sessionId }]))
    expect(sent[0]!.text).toContain('second')
  })

  it('lets other conversations and /stop through while one waits', async () => {
    const { botId, say } = await onTelegram()
    await say('long job')
    const [chat] = await channelChats(botId)
    running.add(chat!.sessionId!)
    const held = holdSave('a.txt')
    const stuck = say('stuck', file('a.txt'))
    await saveBegan('a.txt')
    const behind = say('behind')
    expect(await say('elsewhere', { chatId: 'dm-2' })).toMatchObject({ accepted: true })
    expect(await say('/stop')).toMatchObject({ accepted: true, action: 'command' })
    expect(cancelled).toEqual([chat!.sessionId])
    expect(sent.map((item) => item.text)).toEqual(['long job', 'elsewhere'])
    held.open()
    await Promise.all([stuck, behind])
    expect(sent).toHaveLength(4)
  })

  it('goes on after a message that failed', async () => {
    const { botId, say } = await onTelegram()
    const held = holdSave('a.txt')
    opensFailing = 1
    const first = say('first', file('a.txt'))
    await saveBegan('a.txt')
    const second = say('second')
    held.open()
    expect(await first).toMatchObject({ accepted: false, reason: 'The agent did not start' })
    expect(await second).toMatchObject({ accepted: true })
    expect(await channelChats(botId)).toHaveLength(1)
    expect(sent.map((item) => item.text)).toEqual(['second'])
  })

  it('goes on after a message that hangs, which still joins the same chat in the end', async () => {
    const { botId, say } = await onTelegram()
    const held = holdSave('a.txt')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const first = say('first', file('a.txt'))
    while (!saving.includes('a.txt')) await new Promise((resolve) => setImmediate(resolve))
    const second = say('second')
    await vi.advanceTimersByTimeAsync(CHANNEL_TURN_MS - 1)
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    vi.useRealTimers()
    expect(await second).toMatchObject({ accepted: true })
    held.open()
    expect(await first).toMatchObject({ accepted: true })
    expect(await channelChats(botId)).toHaveLength(1)
    expect(new Set(sent.map((item) => item.sessionId)).size).toBe(1)
  })

  it('keeps what changed on the Bot while a file was saved', async () => {
    const { botId, say } = await onTelegram()
    const held = holdSave('a.txt')
    const first = say('first', file('a.txt'))
    await saveBegan('a.txt')
    await manager.update(botId, { name: 'Renamed' })
    const { chatId } = await manager.newChat(botId)
    held.open()
    expect(await first).toMatchObject({ accepted: true })
    const bot = await manager.get(botId)
    expect(bot.name).toBe('Renamed')
    expect(botChats(bot).map((chat) => chat.id)).toContain(chatId)
    expect(await channelChats(botId)).toHaveLength(1)
  })

  it('works on nothing for a Bot paused while they waited', async () => {
    const { botId, say } = await onTelegram()
    const held = holdSave('a.txt')
    const first = say('first', file('a.txt'))
    await saveBegan('a.txt')
    const second = say('second')
    await manager.setPaused(botId, true)
    held.open()
    expect(await Promise.all([first, second])).toMatchObject([
      { accepted: false, reason: 'paused' },
      { accepted: false, reason: 'paused' },
    ])
    expect(sent).toEqual([])
    expect(await channelChats(botId)).toEqual([])
    const kept = (await manager.get(botId)).pausedCalls?.map((item) => item.text)
    expect(kept).toEqual(['second', 'first'])
  })

  it('brings no deleted Bot back', async () => {
    const { botId, say } = await onTelegram()
    const held = holdSave('a.txt')
    const first = say('first', file('a.txt'))
    await saveBegan('a.txt')
    const second = say('second', file('b.txt'))
    await manager.delete(botId)
    held.open()
    expect(await Promise.all([first, second])).toMatchObject([
      { accepted: false, reason: 'bot_not_found' },
      { accepted: false, reason: 'bot_not_found' },
    ])
    expect(saving).toEqual(['a.txt'])
    expect(sent).toEqual([])
    expect((await manager.list()).bots).toEqual([])
  })

  it('holds a waiting message to what its sender may do by then', async () => {
    const { botId, comment } = await onGitHub()
    const access = (level: 'act' | 'ask' | 'ignore') =>
      manager.bindChannel(botId, GH_KEY, { access: { owner: level } })
    await access('act')
    const held = holdSave('a.txt')
    const first = comment('first', { ...file('a.txt'), threadId: 'pr-1' })
    await saveBegan('a.txt')
    await access('ask')
    held.open()
    await first
    expect((await manager.workOf(botId))[0]?.source.access).toBe('ask')

    const again = holdSave('b.txt')
    const second = comment('second', { ...file('b.txt'), threadId: 'pr-2' })
    await saveBegan('b.txt')
    await manager.bindChannel(botId, GH_KEY, { enabled: false })
    again.open()
    expect(await second).toMatchObject({ accepted: false, reason: 'not_allowed' })
    expect(works).toBe(1)
  })
})
