// A message written in a Bot's blank first chat once another chat is the default (#10217): it and its
// reply stay in that chat, sent through the page's own Bot store to a real host with the fake agent.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOST_METHODS, type HostEvent } from '@shared/agent-host'
import { botChats, botDefaultChat, type BotView } from '@shared/bots'
import type { FromPort } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import type { ThreadEntry } from '@shared/thread'
import { PortClient, type ClientPort } from '../../preload/port-client'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

interface Start {
  agentId: string
  model: string | null
  effort: string | null
  mode: string | null
}

/** The parts of the page's Bot store used here, whose module the Node.js project cannot type. */
interface BotsModule {
  botEmptyStartKey(botId: string, chatId: string): string
  useBotsStore: {
    getState(): {
      byId: Record<string, BotView | undefined>
      emptyStart: Record<string, Start | undefined>
      receiveBot(bot: BotView, hostId: string | null): void
      newChat(botId: string): Promise<string>
      setDefaultChat(botId: string, chatId: string): Promise<BotView>
      setEmptyStart(key: string, start: Start): void
      pendingChat: Record<string, unknown>
      sendChat(botId: string, chatId: string, text: string): Promise<{ sessionId: string }>
    }
  }
}

// Named by a variable, so the Node.js project does not check the page's module.
const BOTS_MODULE = '@renderer/stores/bots'
const DEVICE: PortDevice = { id: 'b'.repeat(32), name: 'Browser', toolDigests: true }

type Via = 'window' | 'web client'

const hosts: TestHost[] = []

beforeEach(() => {
  vi.resetModules()
})
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const host of hosts.splice(0)) await host.stop()
})

async function start(userDataPath: string): Promise<TestHost> {
  const host = await startTestHost({ userDataPath, sessionTimings: { checkpointMs: 10 } })
  hosts.push(host)
  return host
}

async function openPage(via: Via) {
  let onPort: (port: ClientPort) => void = () => {}
  const client = new PortClient<HostEvent>({
    label: 'agent host',
    methods: HOST_METHODS,
    lazy: false,
    transport: {
      requestPort: () => {},
      onPort: (listener) => (onPort = listener),
      onReset: () => {},
    },
  })
  const kettu = { client: via === 'web client' ? 'web' : 'desktop', agents: client }
  vi.stubGlobal('window', { kettu })
  const bots = (await import(/* @vite-ignore */ BOTS_MODULE)) as BotsModule
  let hearsBots = true
  client.onEvent((event) => {
    if (hearsBots && event.type === 'bot.changed')
      bots.useBotsStore.getState().receiveBot(event.bot, null)
  })
  return {
    bots,
    store: () => bots.useBotsStore.getState(),
    /** Stops the news of Bots, as on a page that has not caught up yet. */
    fallBehind: () => void (hearsBots = false),
    connect: (host: TestHost) => {
      const port: ClientPort = {
        onmessage: null,
        start: () => {},
        close: () => {},
        postMessage: (data) => server.post(data),
      }
      const server = host.connect(via === 'window' ? undefined : DEVICE)
      server.send = (message: FromPort<HostEvent>) => {
        const data = structuredClone(message)
        setTimeout(() => port.onmessage?.({ data }), 0)
      }
      onPort(port)
    },
  }
}

describe.each<Via>(['window', 'web client'])('a blank old main chat (%s)', (via) => {
  async function blankOldMain() {
    const folder = await tempFolder('kettu-old-main-')
    const host = await start(folder)
    const page = await openPage(via)
    page.connect(host)
    const bot = await host
      .connect()
      .request('bots.create', { name: 'Ops', handle: 'ops', agentId: 'fake-agent' })
    page.store().receiveBot(bot, null)
    return { folder, host, page, botId: bot.id, oldChat: botDefaultChat(bot)!.id }
  }

  const entries = async (host: TestHost, sessionId: string): Promise<ThreadEntry[]> =>
    (await host.connect().request('sessions.open', { sessionId })).entries

  /** The thread once its `turns` turns ended. */
  async function settled(host: TestHost, sessionId: string, turns = 1): Promise<ThreadEntry[]> {
    let list: ThreadEntry[] = []
    await expect
      .poll(
        async () => {
          list = await entries(host, sessionId)
          return list.filter((entry) => entry.kind === 'turn_end').length
        },
        { timeout: 30_000 },
      )
      .toBe(turns)
    return list
  }

  const asked = (list: ThreadEntry[]): string[] =>
    list.flatMap((entry) =>
      entry.kind === 'user'
        ? entry.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
        : [],
    )

  /** The old chat has its message and the reply, and the new default nothing more than before. */
  async function staysApart(
    host: TestHost,
    ids: { botId: string; oldChat: string; oldSession: string; newChat: string },
    newSession: string,
    before: ThreadEntry[],
  ): Promise<void> {
    const old = await settled(host, ids.oldSession)
    expect(asked(old)).toEqual(['for the old chat'])
    expect(old.some((entry) => entry.kind === 'agent' && entry.markdown.length > 0)).toBe(true)
    expect(await entries(host, newSession)).toEqual(before)
    const bot = await host.connect().request('bots.get', { botId: ids.botId })
    const sessionOf = (id: string) => botChats(bot).find((chat) => chat.id === id)?.sessionId
    expect(sessionOf(ids.oldChat)).toBe(ids.oldSession)
    expect(sessionOf(ids.newChat)).toBe(newSession)
    expect(bot.mainSessionId).toBe(newSession)
  }

  it.each([false, true])(
    'keeps its message and reply (host restarted first: %s)',
    async (again) => {
      const { folder, host: first, page, botId, oldChat } = await blankOldMain()
      let host = first
      const newChat = await page.store().newChat(botId)
      await page.store().setDefaultChat(botId, newChat)
      const { sessionId: newSession } = await page
        .store()
        .sendChat(botId, newChat, 'for the new chat')
      await settled(host, newSession)
      if (again) {
        await host.stop()
        host = await start(folder)
        page.connect(host)
        page.store().receiveBot(await host.connect().request('bots.get', { botId }), null)
      }
      const before = await entries(host, newSession)

      const sending = page.store().sendChat(botId, oldChat, 'for the old chat')
      const waiting = Object.keys(page.store().pendingChat)
      const { sessionId } = await sending
      const ids = { botId, oldChat, oldSession: sessionId, newChat }
      await staysApart(host, ids, newSession, before)

      await host.stop()
      host = await start(folder)
      await staysApart(host, ids, newSession, before)
      // Every Bot's first chat has the same ID, so what waits is kept by the Bot as well.
      expect(waiting).toEqual([`${botId}:${oldChat}`])
    },
  )

  it('keeps its message while the page does not know of the new default yet', async () => {
    const { host, page, botId, oldChat } = await blankOldMain()
    page.fallBehind()
    const other = host.connect()
    const { chatId: newChat } = await other.request('bots.newChat', { botId })
    await other.request('bots.setDefaultChat', { botId, chatId: newChat })
    const { sessionId: newSession } = await other.request('bots.sendChat', {
      botId,
      chatId: newChat,
      text: 'for the new chat',
    })
    const before = await settled(host, newSession)
    expect(botDefaultChat(page.store().byId[botId]!)?.id).toBe(oldChat)

    const { sessionId } = await page.store().sendChat(botId, oldChat, 'for the old chat')
    await staysApart(host, { botId, oldChat, oldSession: sessionId, newChat }, newSession, before)
  })

  it('keeps the agent picked for it once the new default has a session', async () => {
    const { host, page, botId, oldChat } = await blankOldMain()
    const key = page.bots.botEmptyStartKey(botId, oldChat)
    const picked = { agentId: 'fake-agent', model: 'fake-fast', effort: null, mode: null }
    page.store().setEmptyStart(key, picked)
    const newChat = await page.store().newChat(botId)
    await page.store().setDefaultChat(botId, newChat)
    const { sessionId } = await page.store().sendChat(botId, newChat, 'for the new chat')
    await settled(host, sessionId)
    expect(page.store().emptyStart[key]).toEqual(picked)
  })
})
