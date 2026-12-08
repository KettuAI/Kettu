// Per-Bot channel connections: each Bot's own bot or app routes only to that Bot, pairing codes
// are per connection and expire or wear out, Telegram owners are known on every bot, a bot used
// by one Bot is refused for another, the shared credential of older plugins moves to one Bot, and
// a connection's endpoint and the files its plugin downloads serve that plugin alone.

import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { DEFAULT_BOT_LIMITS, type Bot } from '@shared/bots'
import {
  botChannelKey,
  PLUGIN_BOT_CHANNEL_EVENTS,
  type PluginBotChannelDecl,
} from '@shared/plugin-bot-channels'
import type { PluginSetting } from '@shared/plugins'
import type { InstalledBotChannel } from '../../plugins/service'
import { PluginFiles } from '../../plugin-runtime/files'
import { createPluginApi, type PluginApiDeps } from '../../plugin-runtime/functions'
import { PluginWebSockets } from '../../plugin-runtime/ws'
import {
  BotChannelManager,
  PAIRING_TRIES,
  PAIRING_TTL_MS,
  type ChannelCommandPlace,
} from './manager'
import type { ChannelInboundMessage } from './types'

const TG = 'p111111111111'
const FS = 'p333333333333'
const TG_KEY = botChannelKey(TG, 'telegram')
const FS_KEY = botChannelKey(FS, 'feishu')

const tokenField: PluginSetting = {
  key: 'botToken',
  type: 'secret',
  title: 'Bot token',
  required: true,
}

function makeBot(id: string, handle: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id,
    name: handle.toUpperCase(),
    handle,
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'fake-agent',
    model: null,
    effort: null,
    grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function channel(pluginId: string, decl: PluginBotChannelDecl): InstalledBotChannel {
  return {
    channelKey: botChannelKey(pluginId, decl.id),
    pluginId,
    pluginName: `${decl.id}-bot`,
    pluginTitle: decl.id,
    pluginIcon: null,
    channel: decl,
    permissions: ['bots.bridge'],
    missingRequiredSettings: [],
  }
}

const telegram = channel(TG, {
  id: 'telegram',
  title: { en: 'Telegram' },
  shortLabel: 'TG',
  capabilities: { direct: true, group: true, pairing: true },
  connection: { fields: [tokenField], ownerIdentity: 'platform' },
})

const feishu = channel(FS, {
  id: 'feishu',
  title: { en: 'Feishu' },
  shortLabel: 'FS',
  capabilities: { direct: true, group: true, pairing: true },
  connection: {
    fields: [
      { key: 'appId', type: 'string', title: 'App ID', required: true },
      { key: 'appSecret', type: 'secret', title: 'App Secret', required: true },
    ],
    ownerIdentity: 'connection',
  },
})

interface Delivered {
  pluginId: string
  event: string
  payload: Record<string, unknown>
}

describe('Per-Bot channel connections', () => {
  let tmpDir = ''
  let now = 1_000_000
  let installed: InstalledBotChannel[]
  let bots: Bot[]
  let delivered: Delivered[]
  let inbound: ChannelInboundMessage[]
  let stops: ChannelCommandPlace[]
  let store: Map<string, Readonly<Record<string, string>>>
  let legacy: Record<string, Record<string, string>>
  let cleared: string[]
  let keysLoaded: boolean
  let logs: { level: string; message: string }[]
  let onAuthorizedImpl: (
    msg: ChannelInboundMessage,
  ) => Promise<{ accepted: boolean; reply?: string; reason?: string }>
  let onDeliverReplyImpl: ((payload: Record<string, unknown>) => Promise<void>) | null
  let manager: BotChannelManager

  /** The identity the fake plugin reports for a token or app id it reads through bots.credentials. */
  const identityOf = (values: Record<string, string>) =>
    values.botToken
      ? { id: values.botToken.split(':')[0]!, label: `@bot_${values.botToken.split(':')[0]}` }
      : { id: values.appId!, label: `App ${values.appId}` }

  function makeManager(): BotChannelManager {
    const m: BotChannelManager = new BotChannelManager({
      userDataPath: tmpDir,
      locale: () => 'en',
      bots: () => bots,
      botById: (id) => bots.find((b) => b.id === id),
      plugins: {
        installedChannels: () => installed,
        deliver: async (pluginId, _trigger, event, payload) => {
          const rec = payload as Record<string, unknown>
          if (event === PLUGIN_BOT_CHANNEL_EVENTS.reply && onDeliverReplyImpl) {
            await onDeliverReplyImpl(rec)
          }
          delivered.push({ pluginId, event, payload: rec })
        },
        hook: async (pluginId, _trigger, _event, payload) => {
          const p = payload as { channel: string; connection?: { id: string } }
          if (!p.connection) return [{ ok: true, label: 'shared' }]
          // The plugin reads the credentials under test the way a real one does.
          const values = m.handlePluginCredentials(pluginId, {
            channel: p.channel,
            connection: p.connection.id,
          })
          return [{ ok: true, identity: identityOf(values) }]
        },
      },
      credentials: {
        loaded: () => keysLoaded,
        get: (id) => store.get(id) ?? null,
        set: async (id, values) => {
          if (values) store.set(id, values)
          else store.delete(id)
        },
      },
      legacy: {
        read: (pluginId) => (keysLoaded ? { ...(legacy[pluginId] ?? {}) } : null),
        clear: async (pluginId) => {
          cleared.push(pluginId)
          delete legacy[pluginId]
        },
      },
      enableChannel: async (botId, key) => {
        bots = bots.map((b) =>
          b.id === botId ? { ...b, channels: { ...b.channels, [key]: { enabled: true } } } : b,
        )
      },
      onAuthorizedMessage: (msg) => onAuthorizedImpl(msg),
      onStatusCommand: (botId) => `status:${botId}`,
      onStopCommand: async (botId, where) => {
        stops.push(where)
        return `stopped:${botId}`
      },
      onChannelsChanged: () => {},
      log: (level, message) => {
        logs.push({ level, message })
      },
      now: () => now,
    })
    return m
  }

  const on = { enabled: true }

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-channel-connections-'))
    now = 1_000_000
    installed = [telegram, feishu]
    bots = [
      makeBot('bot-dev', 'dev', { channels: { [TG_KEY]: on, [FS_KEY]: on } }),
      makeBot('bot-life', 'life', { channels: { [TG_KEY]: on, [FS_KEY]: on } }),
    ]
    delivered = []
    inbound = []
    stops = []
    store = new Map()
    legacy = {}
    cleared = []
    keysLoaded = true
    logs = []
    onDeliverReplyImpl = null
    onAuthorizedImpl = async (msg) => {
      inbound.push(msg)
      return { accepted: true }
    }
    manager = makeManager()
    await manager.load()
  })

  afterEach(async () => {
    await manager.dispose()
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const connectionOf = (key: string, botId: string) =>
    manager
      .listChannels()
      .find((c) => c.channelKey === key)
      ?.connections?.find((c) => c.botId === botId)

  const message = (connection: string, over: Record<string, unknown>) => ({
    channel: 'telegram',
    connection,
    chatId: 'dm-1',
    senderId: 'tg-user-7',
    senderLabel: 'Wang',
    isDirect: true,
    ...over,
  })

  async function pairOwner(botId: string, key = TG_KEY, plugin = TG, channelId = 'telegram') {
    const conn = connectionOf(key, botId)!
    const { code } = manager.startPairing(key, botId)
    return manager.handlePluginInbound(plugin, {
      ...message(conn.id, { channel: channelId }),
      dedupId: `pair-${code}`,
      text: `/pair ${code}`,
    })
  }

  it('starts one connection per Bot and routes a message to the Bot whose bot received it', async () => {
    const devId = await manager.connect('bot-dev', TG_KEY, { botToken: '111:aaa' })
    const lifeId = await manager.connect('bot-life', TG_KEY, { botToken: '222:bbb' })
    expect(store.get(devId)).toEqual({ botToken: '111:aaa' })
    const starts = delivered.filter((e) => e.event === PLUGIN_BOT_CHANNEL_EVENTS.start)
    expect(starts.map((e) => (e.payload.connection as { id: string }).id).sort()).toEqual(
      [devId, lifeId].sort(),
    )
    expect(connectionOf(TG_KEY, 'bot-dev')?.identity).toEqual({ id: '111', label: '@bot_111' })

    await pairOwner('bot-life')
    // A handle at the start no longer picks another Bot: the connection decides.
    const res = await manager.handlePluginInbound(TG, {
      ...message(lifeId, {}),
      dedupId: 'm-1',
      text: '@dev fix the build',
      chatTitle: 'ignored for a private chat',
      quoted: { authorLabel: 'Li', text: 'staging is down' },
    })
    expect(res).toEqual({ accepted: true, action: 'routed', botId: 'bot-life' })
    expect(inbound[0]).toMatchObject({
      botId: 'bot-life',
      connectionId: lifeId,
      text: '@dev fix the build',
      quoted: { authorLabel: 'Li', text: 'staging is down' },
    })
    expect(inbound[0]?.chatTitle).toBeUndefined()

    // A message naming another plugin's or an unknown connection goes nowhere.
    const unknown = await manager.handlePluginInbound(TG, {
      ...message('bcc_unknownconnection', {}),
      dedupId: 'm-2',
      text: 'hi',
    })
    expect(unknown).toMatchObject({ accepted: false, action: 'ignored' })
    expect(() =>
      manager.handlePluginCredentials(FS, { channel: 'feishu', connection: devId }),
    ).toThrow(/Unknown connection/)
  })

  it('keeps a private Bot’s own bot for private chats and turns its groups away', async () => {
    const lifeId = await manager.connect('bot-life', TG_KEY, { botToken: '222:bbb' })
    await pairOwner('bot-life')
    let n = 0
    const send = (text: string, over: Record<string, unknown> = {}) =>
      manager.handlePluginInbound(TG, {
        ...message(lifeId, {}),
        dedupId: `private-${++n}`,
        messageId: `msg-${n}`,
        text,
        ...over,
      })
    const inGroup = (chatId: string) => ({ isDirect: false, chatId, chatTitle: `Group ${chatId}` })
    const replies = () =>
      delivered.filter((e) => e.event === PLUGIN_BOT_CHANNEL_EVENTS.reply).map((e) => e.payload)
    const groupsOf = () => connectionOf(TG_KEY, 'bot-life')?.groups ?? []
    await send('look at this', inGroup('g-1'))
    await manager.answerGroup('bot-life', TG_KEY, 'g-1', true)
    const setPrivate = async (on: boolean) => {
      bots = bots.map((b) =>
        b.id !== 'bot-life'
          ? b
          : {
              ...b,
              collab: on ? { acceptHandoffs: true, private: true, exceptions: [] } : undefined,
            },
      )
      await manager.syncAll()
    }

    delivered = []
    inbound = []
    await setPrivate(true)
    expect(delivered.filter((e) => e.event === PLUGIN_BOT_CHANNEL_EVENTS.stop)).toHaveLength(0)
    expect(connectionOf(TG_KEY, 'bot-life')?.active).toBe(true)

    // The owner's private chat takes work as before, and pairing there still works.
    expect(await send('add the dinner receipt')).toEqual({
      accepted: true,
      action: 'routed',
      botId: 'bot-life',
    })
    const { code } = manager.startPairing(TG_KEY, 'bot-life')
    expect(
      await send(`/pair ${code}`, { senderId: 'tg-user-8', senderLabel: 'Li', chatId: 'dm-2' }),
    ).toMatchObject({ accepted: true, action: 'paired' })
    // Someone not paired is still refused in a private chat.
    expect(await send('hi', { senderId: 'tg-user-9', chatId: 'dm-3' })).toMatchObject({
      accepted: false,
      reason: 'Sender is not a paired owner',
    })

    // A group it joined and a new one each hear that it only takes private chats, and nothing asks.
    const before = replies().length
    const joinedAt = groupsOf().find((g) => g.chatId === 'g-1')?.lastAt
    expect(await send('look again', inGroup('g-1'))).toMatchObject({
      accepted: false,
      action: 'ignored',
      reason: 'Bot only takes private chats',
    })
    expect(await send('hello', inGroup('g-2'))).toMatchObject({ accepted: false })
    expect(await send('/status', inGroup('g-1'))).toMatchObject({ accepted: false })
    expect(replies().slice(before)).toEqual([
      expect.objectContaining({
        chatId: 'g-1',
        payload: expect.objectContaining({ body: 'LIFE only takes private chats.' }),
      }),
      expect.objectContaining({
        chatId: 'g-2',
        payload: expect.objectContaining({ body: 'LIFE only takes private chats.' }),
      }),
      expect.objectContaining({
        chatId: 'g-1',
        payload: expect.objectContaining({ body: 'LIFE only takes private chats.' }),
      }),
    ])
    expect(inbound.map((m) => m.text)).toEqual(['add the dinner receipt'])
    expect(groupsOf().map((g) => [g.chatId, g.state])).toEqual([['g-1', 'joined']])
    expect(groupsOf()[0]?.lastAt).toBe(joinedAt)
    expect(manager.askingGroups('bot-life')).toBe(0)

    await setPrivate(false)
    expect(await send('back again', inGroup('g-1'))).toEqual({
      accepted: true,
      action: 'routed',
      botId: 'bot-life',
    })
  })

  it('refuses a bot another Bot already uses and names that Bot', async () => {
    await manager.connect('bot-dev', TG_KEY, { botToken: '111:aaa' })
    await expect(
      manager.connect('bot-life', TG_KEY, { botToken: '111:other' }),
    ).rejects.toMatchObject({
      code: 'duplicate',
      message: expect.stringContaining('DEV'),
    })
    expect(connectionOf(TG_KEY, 'bot-life')).toBeUndefined()
    // The same Bot may connect the same bot again, as when its token is replaced.
    await expect(manager.connect('bot-dev', TG_KEY, { botToken: '111:new' })).resolves.toMatch(
      /^bcc_/,
    )
  })

  it('takes a pairing code once, voids it after five wrong tries and after five minutes', async () => {
    const id = await manager.connect('bot-dev', TG_KEY, { botToken: '111:aaa' })
    const send = (dedupId: string, text: string, over: Record<string, unknown> = {}) =>
      manager.handlePluginInbound(TG, { ...message(id, over), dedupId, text })

    const { code } = manager.startPairing(TG_KEY, 'bot-dev')
    const wrong = code === '123456' ? '654321' : '123456'
    for (let i = 0; i < PAIRING_TRIES - 1; i++) {
      expect(await send(`w-${i}`, `/pair ${wrong}`)).toMatchObject({
        action: 'command',
        accepted: false,
      })
      expect(connectionOf(TG_KEY, 'bot-dev')?.pairingCode?.code).toBe(code)
    }
    await send('w-last', `/pair ${wrong}`)
    expect(connectionOf(TG_KEY, 'bot-dev')?.pairingCode).toBeNull()
    expect(await send('right-after-void', `/pair ${code}`)).toMatchObject({ accepted: false })

    // A code from a group is never taken.
    const next = manager.startPairing(TG_KEY, 'bot-dev')
    expect(
      await send('g-1', `/pair ${next.code}`, { isDirect: false, chatId: 'group-1' }),
    ).toMatchObject({
      accepted: false,
    })
    now += PAIRING_TTL_MS + 1
    expect(await send('late', `/pair ${next.code}`)).toMatchObject({ accepted: false })

    const fresh = manager.startPairing(TG_KEY, 'bot-dev')
    expect(await send('ok', `/pair ${fresh.code}`)).toEqual({
      accepted: true,
      action: 'paired',
      botId: 'bot-dev',
    })
    expect(await send('again', `/pair ${fresh.code}`)).toMatchObject({ accepted: false })
    expect(connectionOf(TG_KEY, 'bot-dev')?.owners.map((o) => o.id)).toEqual(['tg-user-7'])
  })

  it("knows a Telegram owner on the user's other bots, but pairs each Feishu app on its own", async () => {
    const devTg = await manager.connect('bot-dev', TG_KEY, { botToken: '111:aaa' })
    const lifeTg = await manager.connect('bot-life', TG_KEY, { botToken: '222:bbb' })
    await pairOwner('bot-dev')
    const onLife = await manager.handlePluginInbound(TG, {
      ...message(lifeTg, {}),
      dedupId: 'tg-life-1',
      text: 'book a table',
    })
    expect(onLife).toEqual({ accepted: true, action: 'routed', botId: 'bot-life' })
    expect(connectionOf(TG_KEY, 'bot-life')?.owners.map((o) => o.id)).toEqual(['tg-user-7'])

    // Unbinding a platform owner unbinds it from every bot.
    await manager.unbindOwner('bot-life', TG_KEY, 'tg-user-7')
    const afterUnbind = await manager.handlePluginInbound(TG, {
      ...message(devTg, {}),
      dedupId: 'tg-dev-2',
      text: 'hello',
    })
    expect(afterUnbind).toMatchObject({ accepted: false, reason: 'Sender is not a paired owner' })

    const devFs = await manager.connect('bot-dev', FS_KEY, { appId: 'cli_dev', appSecret: 's1' })
    const lifeFs = await manager.connect('bot-life', FS_KEY, { appId: 'cli_life', appSecret: 's2' })
    await pairOwner('bot-dev', FS_KEY, FS, 'feishu')
    const fsMessage = (connection: string, dedupId: string) =>
      manager.handlePluginInbound(FS, {
        ...message(connection, { channel: 'feishu' }),
        dedupId,
        text: 'hi',
      })
    expect(await fsMessage(devFs, 'fs-1')).toMatchObject({ accepted: true, botId: 'bot-dev' })
    expect(await fsMessage(lifeFs, 'fs-2')).toMatchObject({
      accepted: false,
      reason: 'Sender is not a paired owner',
    })
    // A non-secret credential shows; the secret only as set.
    expect(connectionOf(FS_KEY, 'bot-dev')).toMatchObject({
      fields: { appId: 'cli_dev' },
      set: ['appId', 'appSecret'],
    })
  })

  it('keeps kept secrets when only the other credentials change, and forgets them on disconnect', async () => {
    const id = await manager.connect('bot-dev', FS_KEY, { appId: 'cli_dev', appSecret: 's1' })
    await manager.connect('bot-dev', FS_KEY, { appId: 'cli_dev' })
    expect(store.get(id)).toEqual({ appId: 'cli_dev', appSecret: 's1' })
    await expect(manager.connect('bot-life', FS_KEY, { appId: 'cli_life' })).rejects.toMatchObject({
      code: 'invalid',
    })
    await manager.disconnect('bot-dev', FS_KEY)
    expect(store.has(id)).toBe(false)
    expect(connectionOf(FS_KEY, 'bot-dev')).toBeUndefined()
    expect(
      delivered.some(
        (e) =>
          e.event === PLUGIN_BOT_CHANNEL_EVENTS.stop &&
          (e.payload as { connection?: string }).connection === id,
      ),
    ).toBe(true)
  })

  it('asks the owner before a group takes work, then takes the mention that asked', async () => {
    const id = await manager.connect('bot-dev', TG_KEY, { botToken: '111:aaa' })
    await pairOwner('bot-dev')
    delivered = []
    let n = 0
    const mention = (text: string, chatId = 'group-1') =>
      manager.handlePluginInbound(TG, {
        ...message(id, {}),
        dedupId: `g-${++n}`,
        isDirect: false,
        chatId,
        chatTitle: 'Dev group',
        messageId: `msg-${n}`,
        text,
      })
    const replies = () =>
      delivered.filter((e) => e.event === PLUGIN_BOT_CHANNEL_EVENTS.reply).map((e) => e.payload)
    const groupOf = (chatId = 'group-1') =>
      connectionOf(TG_KEY, 'bot-dev')?.groups?.find((g) => g.chatId === chatId)

    expect(await mention('look at staging')).toMatchObject({ accepted: false, action: 'ignored' })
    expect(inbound).toHaveLength(0)
    expect(groupOf()).toMatchObject({
      title: 'Dev group',
      state: 'asking',
      ask: { senderLabel: 'Wang', text: 'look at staging' },
    })
    expect(manager.askingGroups('bot-dev')).toBe(1)
    expect(replies()).toHaveLength(1)
    expect(replies()[0]).toMatchObject({
      chatId: 'group-1',
      payload: { status: 'waiting_user', body: 'Waiting for my owner to agree in Kettu.' },
    })
    // The group is told once; a later mention waits in place of the first.
    await mention('and the logs')
    expect(replies()).toHaveLength(1)
    expect(groupOf()?.ask?.text).toBe('and the logs')

    await manager.answerGroup('bot-dev', TG_KEY, 'group-1', true)
    expect(inbound.map((m) => m.text)).toEqual(['and the logs'])
    expect(inbound[0]).toMatchObject({
      isDirect: false,
      chatTitle: 'Dev group',
      messageId: 'msg-2',
    })
    expect(groupOf()).toMatchObject({ state: 'joined', ask: null })
    expect(manager.askingGroups('bot-dev')).toBe(0)
    expect(await mention('thanks')).toMatchObject({ accepted: true, action: 'routed' })

    // A declined group is ignored without a word; taking it off asks again.
    await mention('hi', 'group-2')
    await manager.answerGroup('bot-dev', TG_KEY, 'group-2', false)
    const before = replies().length
    expect(await mention('hello?', 'group-2')).toMatchObject({ accepted: false })
    expect(replies()).toHaveLength(before)
    expect(groupOf('group-2')?.state).toBe('declined')
    await manager.removeGroup('bot-dev', TG_KEY, 'group-2')
    expect(groupOf('group-2')).toBeUndefined()
    await mention('again', 'group-2')
    expect(groupOf('group-2')?.state).toBe('asking')

    // Groups and their answers outlive a restart.
    await manager.dispose()
    manager = makeManager()
    await manager.load()
    expect(groupOf()?.state).toBe('joined')
    expect(groupOf('group-2')?.state).toBe('asking')
  })

  it('tells /stop which chat it came from', async () => {
    const id = await manager.connect('bot-dev', TG_KEY, { botToken: '111:aaa' })
    await pairOwner('bot-dev')
    const send = (dedupId: string, text: string, over: Record<string, unknown> = {}) =>
      manager.handlePluginInbound(TG, { ...message(id, over), dedupId, text })
    await send('dm-stop', '/stop')
    const inGroup = { isDirect: false, chatId: 'group-1', threadId: 'topic-3' }
    // A group not let in yet runs no command either.
    await send('g-stop-1', '/stop', inGroup)
    await manager.answerGroup('bot-dev', TG_KEY, 'group-1', true)
    await send('g-stop-2', '/stop', inGroup)
    expect(stops).toEqual([
      { channelKey: TG_KEY, chatId: 'dm-1', threadId: null, isDirect: true },
      // Joining takes the held /stop too.
      { channelKey: TG_KEY, chatId: 'group-1', threadId: 'topic-3', isDirect: false },
      { channelKey: TG_KEY, chatId: 'group-1', threadId: 'topic-3', isDirect: false },
    ])
  })

  it('does not start a legacy chat plugin and asks for an update', async () => {
    const old = channel('p444444444444', {
      id: 'telegram',
      title: { en: 'Telegram' },
      capabilities: { direct: true, group: true, pairing: true },
    })
    installed = [old]
    bots = [makeBot('bot-dev', 'dev', { channels: { [old.channelKey]: on } })]
    await manager.syncAll()
    expect(manager.listChannels()[0]?.mode).toBe('legacy')
    expect(delivered.some((e) => e.event === PLUGIN_BOT_CHANNEL_EVENTS.start)).toBe(false)
    await expect(
      manager.connect('bot-dev', old.channelKey, { botToken: '1:a' }),
    ).rejects.toMatchObject({ code: 'needs_update' })
    expect(
      await manager.handlePluginInbound('p444444444444', {
        channel: 'telegram',
        dedupId: 'x',
        chatId: 'c',
        senderId: 's',
        senderLabel: 'S',
        isDirect: true,
        text: 'hi',
      }),
    ).toMatchObject({ accepted: false, reason: 'The plugin must be updated' })
  })

  describe('moving the shared credential of an older plugin', () => {
    async function writeV2(configs: Record<string, unknown>) {
      await mkdir(path.join(tmpDir, 'state'), { recursive: true })
      await writeFile(
        path.join(tmpDir, 'state', 'bots-channels.json'),
        JSON.stringify({
          version: 2,
          configs,
          dedup: {},
          ownerDmChats: { [TG_KEY]: { channelKey: TG_KEY, chatId: 'dm-old' } },
        }),
      )
    }

    async function reload() {
      await manager.dispose()
      delivered = []
      manager = makeManager()
      await manager.load()
    }

    it('moves it to the default Bot, carries Telegram owners and leaves the others to connect', async () => {
      await writeV2({
        [TG_KEY]: {
          enabled: true,
          defaultBotId: 'bot-life',
          ownerIds: ['tg-user-7'],
          allowGroupMention: true,
          allowedChatIds: ['group-1'],
        },
      })
      legacy[TG] = { botToken: '999:legacy' }
      await reload()

      const moved = connectionOf(TG_KEY, 'bot-life')!
      expect(moved).toBeDefined()
      expect(store.get(moved.id)).toEqual({ botToken: '999:legacy' })
      expect(cleared).toEqual([TG])
      expect(connectionOf(TG_KEY, 'bot-dev')).toBeUndefined()
      expect(moved.active).toBe(true)
      expect(
        delivered.some(
          (e) =>
            e.event === PLUGIN_BOT_CHANNEL_EVENTS.start &&
            (e.payload.connection as { id: string }).id === moved.id,
        ),
      ).toBe(true)

      // The paired account counts as the owner on the moved bot, and on the next bot connected.
      expect(moved.owners.map((o) => o.id)).toEqual(['tg-user-7'])
      // The groups it was allowed in are joined; any other group asks the owner first.
      expect(moved.groups).toEqual([
        expect.objectContaining({ chatId: 'group-1', state: 'joined', ask: null }),
      ])
      const devId = await manager.connect('bot-dev', TG_KEY, { botToken: '111:aaa' })
      expect(
        await manager.handlePluginInbound(TG, {
          ...message(devId, {}),
          dedupId: 'dev-1',
          text: 'hello',
        }),
      ).toMatchObject({ accepted: true, botId: 'bot-dev' })

      // It happens once: a later start finds it done.
      legacy[TG] = { botToken: '999:again' }
      await reload()
      expect(store.get(moved.id)).toEqual({ botToken: '999:legacy' })
      const saved = JSON.parse(
        await readFile(path.join(tmpDir, 'state', 'bots-channels.json'), 'utf8'),
      ) as { version: number; migrated: Record<string, { botId: string }> }
      expect(saved.version).toBe(3)
      expect(saved.migrated[TG_KEY]?.botId).toBe('bot-life')
    })

    it('moves it to the only Bot with the channel on when there is no default', async () => {
      bots = [
        makeBot('bot-dev', 'dev', { channels: { [FS_KEY]: on } }),
        makeBot('bot-life', 'life'),
      ]
      await writeV2({ [FS_KEY]: { enabled: true, defaultBotId: null, ownerIds: ['ou_1'] } })
      legacy[FS] = { appId: 'cli_old', appSecret: 'sec' }
      await reload()
      const moved = connectionOf(FS_KEY, 'bot-dev')!
      expect(store.get(moved.id)).toEqual({ appId: 'cli_old', appSecret: 'sec' })
      // Feishu ids are per app, and the app moved with its owner.
      expect(moved.owners.map((o) => o.id)).toEqual(['ou_1'])
    })

    it('moves nothing when several Bots have the channel on and none is the default', async () => {
      await writeV2({ [TG_KEY]: { enabled: true, defaultBotId: null, ownerIds: ['tg-user-7'] } })
      legacy[TG] = { botToken: '999:legacy' }
      await reload()
      expect(connectionOf(TG_KEY, 'bot-dev')).toBeUndefined()
      expect(connectionOf(TG_KEY, 'bot-life')).toBeUndefined()
      expect(cleared).toEqual([])
      expect(store.size).toBe(0)
      // Paired Telegram owners still carry over to the bots connected later.
      const devId = await manager.connect('bot-dev', TG_KEY, { botToken: '111:aaa' })
      expect(connectionOf(TG_KEY, 'bot-dev')?.owners.map((o) => o.id)).toEqual(['tg-user-7'])
      expect(devId).toMatch(/^bcc_/)
    })

    it('waits for the key store before deciding', async () => {
      keysLoaded = false
      await writeV2({ [TG_KEY]: { enabled: true, defaultBotId: 'bot-dev', ownerIds: [] } })
      legacy[TG] = { botToken: '999:legacy' }
      await reload()
      expect(connectionOf(TG_KEY, 'bot-dev')).toBeUndefined()
      keysLoaded = true
      await manager.syncAll()
      expect(store.get(connectionOf(TG_KEY, 'bot-dev')!.id)).toEqual({ botToken: '999:legacy' })
    })
  })

  describe('what a connection lets its plugin reach and bring', () => {
    const BR = 'p555555555555'
    const BR_KEY = botChannelKey(BR, 'custom')
    const bridge = channel(BR, {
      id: 'custom',
      title: { en: 'Bridge' },
      shortLabel: 'API',
      capabilities: { direct: true, group: true, pairing: true },
      connection: {
        fields: [
          { key: 'appId', type: 'string', title: 'Bridge id', required: true },
          { key: 'endpoint', type: 'url', title: 'Endpoint', required: true },
        ],
        ownerIdentity: 'connection',
      },
    })

    class FakeSocket extends EventEmitter {
      readyState: number = WebSocket.CONNECTING
      send() {}
      close() {}
      terminate() {}
    }

    it("opens WebSockets to its own connections' endpoints and nowhere else", async () => {
      installed = [telegram, feishu, bridge]
      bots = bots.map((b) => ({ ...b, channels: { ...b.channels, [BR_KEY]: on } }))
      await manager.connect('bot-dev', BR_KEY, {
        appId: 'one',
        endpoint: 'http://127.0.0.1:8787/base',
      })
      expect(manager.connectionOrigins(BR)).toEqual(['http://127.0.0.1:8787'])
      expect(manager.connectionOrigins(TG)).toEqual([])

      const sockets = new PluginWebSockets({
        deliver: () => {},
        customOrigins: (id) => manager.connectionOrigins(id),
        env: () => ({}),
        createSocket: () => new FakeSocket() as unknown as WebSocket,
      })
      const open = (
        pluginId: string,
        url: string,
        permissions = ['bots.bridge', 'network.custom'],
      ) => sockets.open(pluginId, permissions, { url })

      expect(open(BR, 'ws://127.0.0.1:8787/ws').id).toMatch(/^ws_/)
      expect(() => open(BR, 'ws://127.0.0.1:8788/ws')).toThrow()
      expect(() => open(BR, 'ws://localhost:8787/ws')).toThrow()
      // The origin needs network.custom, and belongs to this plugin's connections alone.
      expect(() => open(BR, 'ws://127.0.0.1:8787/ws', ['bots.bridge'])).toThrow()
      expect(() => open(TG, 'ws://127.0.0.1:8787/ws')).toThrow()

      await manager.disconnect('bot-dev', BR_KEY)
      expect(() => open(BR, 'ws://127.0.0.1:8787/ws')).toThrow()
      sockets.dispose()
    })

    it("brings a file the plugin downloaded into the Bot's chat by its handle", async () => {
      const files = new PluginFiles()
      const photo = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
      const calls = createPluginApi({
        locale: () => 'en',
        colorMode: () => null,
        sessions: {} as PluginApiDeps['sessions'],
        own: {} as PluginApiDeps['own'],
        channels: { answer: async () => ({ request: '', decision: 'deny' }) },
        files,
        binaryTransport: async () => ({
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
          body: Buffer.from(photo),
        }),
        bots: {
          list: (id, options) => manager.handlePluginList(id, options),
          inbound: (id, raw) => manager.handlePluginInbound(id, raw),
          channelStatus: (id, options) => manager.handlePluginStatus(id, options),
          credentials: (id, options) => manager.handlePluginCredentials(id, options),
        },
      })
      const call = async (name: string, permissions: string[], args: unknown[]) =>
        calls[name]!.run({ pluginId: TG, permissions }, args)

      const devId = await manager.connect('bot-dev', TG_KEY, { botToken: '111:aaa' })
      await pairOwner('bot-dev')
      const downloaded = (await call(
        'network.download',
        ['network:api.telegram.org'],
        ['https://api.telegram.org/file/bot111:aaa/photos/file_1.jpg'],
      )) as { file: { handle: string; size: number } }
      expect(downloaded.file.size).toBe(4)

      const res = await call(
        'bots.inbound',
        ['bots.bridge'],
        [
          {
            ...message(devId, {}),
            dedupId: 'm-photo',
            text: '',
            files: [
              { name: 'photo.jpg', handle: downloaded.file.handle },
              { name: 'note.txt', base64: 'aGk=' },
            ],
          },
        ],
      )
      expect(res).toEqual({ accepted: true, action: 'routed', botId: 'bot-dev' })
      expect(inbound.at(-1)?.files).toEqual([
        { name: 'photo.jpg', bytes: photo },
        { name: 'note.txt', bytes: new Uint8Array([0x68, 0x69]) },
      ])
      files.dispose()
    })
  })

  describe('deferred 24h dedup, in-flight guard and outbound reply failure visibility', () => {
    it('does not persist 24h dedup when routing fails or throws, allowing retries to succeed', async () => {
      const devId = await manager.connect('bot-dev', TG_KEY, { botToken: '111:aaa' })
      await pairOwner('bot-dev')

      // 场景 1：onAuthorizedMessage 返回未接受（如会话唤醒瞬断），不应落盘 24h 去重。
      let attempt = 0
      onAuthorizedImpl = async (msg) => {
        attempt++
        if (attempt === 1) {
          return { accepted: false, reply: 'Temporarily unreachable', reason: 'proxy ECONNRESET' }
        }
        inbound.push(msg)
        return { accepted: true, reply: 'Received' }
      }

      const first = await manager.handlePluginInbound(TG, {
        ...message(devId, {}),
        dedupId: 'retry-soft-1',
        text: 'check production',
      })
      expect(first).toEqual({
        accepted: false,
        action: 'routed',
        botId: 'bot-dev',
        reason: 'proxy ECONNRESET',
      })
      expect(inbound).toHaveLength(0)

      // 重推同一 dedupId 应能重新进入路由并成功受理。
      const second = await manager.handlePluginInbound(TG, {
        ...message(devId, {}),
        dedupId: 'retry-soft-1',
        text: 'check production',
      })
      expect(second).toEqual({ accepted: true, action: 'routed', botId: 'bot-dev' })
      expect(inbound).toHaveLength(1)

      // 成功受理后再重推，才命中 24h 持久去重。
      const third = await manager.handlePluginInbound(TG, {
        ...message(devId, {}),
        dedupId: 'retry-soft-1',
        text: 'check production',
      })
      expect(third).toEqual({ accepted: false, action: 'deduped', reason: 'Duplicate delivery' })

      // 场景 2：onAuthorizedMessage 直接抛出异常时，同样不落盘去重且允许重试恢复。
      let throwOnce = true
      onAuthorizedImpl = async (msg) => {
        if (throwOnce) {
          throwOnce = false
          throw new Error('session wake crashed')
        }
        inbound.push(msg)
        return { accepted: true }
      }

      await expect(
        manager.handlePluginInbound(TG, {
          ...message(devId, {}),
          dedupId: 'retry-throw-1',
          text: 'run tests',
        }),
      ).rejects.toThrow('session wake crashed')

      const recovered = await manager.handlePluginInbound(TG, {
        ...message(devId, {}),
        dedupId: 'retry-throw-1',
        text: 'run tests',
      })
      expect(recovered).toEqual({ accepted: true, action: 'routed', botId: 'bot-dev' })
      expect(inbound).toHaveLength(2)

      // 场景 3：明确按策略忽略的消息（如 Bot 已暂停或未配对）仍应落盘去重。
      const unpaired = await manager.handlePluginInbound(TG, {
        ...message(devId, { senderId: 'stranger-99' }),
        dedupId: 'policy-ignore-1',
        text: 'hello',
      })
      expect(unpaired).toMatchObject({ accepted: false, action: 'ignored' })
      const unpairedDup = await manager.handlePluginInbound(TG, {
        ...message(devId, { senderId: 'stranger-99' }),
        dedupId: 'policy-ignore-1',
        text: 'hello',
      })
      expect(unpairedDup).toEqual({
        accepted: false,
        action: 'deduped',
        reason: 'Duplicate delivery',
      })
    })

    it('blocks concurrent duplicate deliveries via in-flight guard and releases on failure', async () => {
      const devId = await manager.connect('bot-dev', TG_KEY, { botToken: '111:aaa' })
      await pairOwner('bot-dev')

      let releaseFirst!: (res: { accepted: boolean; reason?: string }) => void
      let calls = 0
      onAuthorizedImpl = async (msg) => {
        calls++
        if (calls === 1) {
          return new Promise((resolve) => {
            releaseFirst = resolve
          })
        }
        inbound.push(msg)
        return { accepted: true }
      }

      const p1 = manager.handlePluginInbound(TG, {
        ...message(devId, {}),
        dedupId: 'inflight-1',
        text: 'slow wake',
      })
      // 首次请求尚在异步路由中，并发重推必须被进程内 in-flight 去重拦截。
      const concurrent = await manager.handlePluginInbound(TG, {
        ...message(devId, {}),
        dedupId: 'inflight-1',
        text: 'slow wake',
      })
      expect(concurrent).toEqual({
        accepted: false,
        action: 'deduped',
        reason: 'Duplicate delivery',
      })
      expect(calls).toBe(1)

      // 首次请求最终路由失败并释放 in-flight 锁，后续重推可以恢复成功。
      releaseFirst({ accepted: false, reason: 'wake timeout' })
      expect(await p1).toEqual({
        accepted: false,
        action: 'routed',
        botId: 'bot-dev',
        reason: 'wake timeout',
      })

      const retried = await manager.handlePluginInbound(TG, {
        ...message(devId, {}),
        dedupId: 'inflight-1',
        text: 'slow wake',
      })
      expect(retried).toEqual({ accepted: true, action: 'routed', botId: 'bot-dev' })
      expect(calls).toBe(2)
      expect(inbound).toHaveLength(1)
    })

    it('logs actionable warnings and surfaces errors when outbound replies or acks fail', async () => {
      const devId = await manager.connect('bot-dev', TG_KEY, { botToken: '111:aaa' })
      await pairOwner('bot-dev')
      logs = []

      // 出站插件投递遇到网络/代理断开异常。
      onDeliverReplyImpl = async () => {
        throw new Error('proxy socket hang up')
      }
      onAuthorizedImpl = async (msg) => {
        inbound.push(msg)
        return { accepted: true, reply: 'Received' }
      }

      // 路由已成功但入站 ack 发送失败：仍应落盘去重防止重复执行，同时输出明确告警。
      const routed = await manager.handlePluginInbound(TG, {
        ...message(devId, {}),
        dedupId: 'ack-fail-1',
        text: 'deploy',
      })
      expect(routed).toEqual({ accepted: true, action: 'routed', botId: 'bot-dev' })
      expect(manager.lastReplyError(TG_KEY, 'bot-dev')).toBe('proxy socket hang up')
      expect(
        logs.some(
          (entry) =>
            entry.level === 'warn' &&
            entry.message.includes('Outbound channel reply failed') &&
            entry.message.includes('proxy socket hang up') &&
            entry.message.includes('chat=dm-1'),
        ),
      ).toBe(true)
      expect(
        logs.some(
          (entry) =>
            entry.level === 'warn' &&
            entry.message.includes('Inbound ack reply was not delivered') &&
            entry.message.includes('dedupId=ack-fail-1'),
        ),
      ).toBe(true)

      // 同一 dedupId 重推仍被去重（不会因为 ack 失败导致任务被执行两遍）。
      expect(
        await manager.handlePluginInbound(TG, {
          ...message(devId, {}),
          dedupId: 'ack-fail-1',
          text: 'deploy',
        }),
      ).toEqual({ accepted: false, action: 'deduped', reason: 'Duplicate delivery' })

      // 未安装通道的出站回复也不应静默吞掉，必须记录可诊断告警。
      logs = []
      const missingSent = await manager.sendReply(
        { botId: 'bot-dev', channelKey: 'plugin:missing:tg', chatId: 'chat-x' },
        { body: 'hi', status: 'done' },
      )
      expect(missingSent).toBe(false)
      expect(manager.lastReplyError('plugin:missing:tg', 'bot-dev')).toContain('not installed')
      expect(
        logs.some(
          (entry) =>
            entry.level === 'warn' &&
            entry.message.includes('plugin:missing:tg') &&
            entry.message.includes('not installed'),
        ),
      ).toBe(true)

      // 通道恢复后再次成功投递应清除上次失败摘要。
      onDeliverReplyImpl = null
      const okSent = await manager.sendReply(
        { botId: 'bot-dev', channelKey: TG_KEY, chatId: 'dm-1' },
        { body: 'recovered', status: 'done' },
      )
      expect(okSent).toBe(true)
      expect(manager.lastReplyError(TG_KEY, 'bot-dev')).toBeNull()
    })
  })
})
