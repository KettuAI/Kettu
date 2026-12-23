// A Bot channel from end to end: the whole host with the fake agent, a channel plugin installed as
// a user installs it, whose script runs in its sandbox, and a chat service the test plays.

import { EventEmitter } from 'node:events'
import WebSocket from 'ws'
import type { BotChannelBindingPatch, BotView } from '@shared/bots'
import type { HttpRequest, HttpResponse, HttpTransport } from '../plugin-runtime/network'
import type { PluginTransports } from '../plugin-runtime/transports'
import {
  inProcessLauncher,
  loadFakeAgent,
  startTestHost,
  type InProcessLauncher,
  type TestHost,
  type TestPort,
} from './harness'

/** What a plugin asks of the service, its body as the JSON it is when it is that. */
export interface ServiceRequest {
  method: string
  url: string
  headers: Record<string, string>
  body: Record<string, unknown> | string | null
}

export interface ServiceAnswer {
  status?: number
  headers?: Record<string, string>
  /** Text as it is, anything else as JSON. */
  body?: unknown
}

/** A prompt as the agent got it, with the mode it was in. */
export interface AgentPrompt {
  text: string
  mode: string
}

/** A socket a plugin opened, whose other end the test plays. */
export class ServiceSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING
  readonly sent: string[] = []

  constructor(readonly url: string) {
    super()
  }

  send(data: string | Uint8Array, ...rest: unknown[]): void {
    this.sent.push(typeof data === 'string' ? data : Buffer.from(data).toString('base64'))
    const done = rest.at(-1)
    if (typeof done === 'function') done()
  }

  open(): void {
    this.readyState = WebSocket.OPEN
    this.emit('open')
  }

  /** What the service says: an object as JSON text, bytes as a binary frame. */
  say(data: object | Buffer): void {
    if (Buffer.isBuffer(data)) this.emit('message', data, true)
    else this.emit('message', Buffer.from(JSON.stringify(data)), false)
  }

  close(): void {
    this.readyState = WebSocket.CLOSED
    this.emit('close', 1000, Buffer.alloc(0))
  }

  terminate(): void {
    this.close()
  }
}

/** The fake agent, with every prompt and mode that reaches it noted on the way. */
function watched(base: InProcessLauncher, prompts: AgentPrompt[]): InProcessLauncher {
  const modes = new Map<string, string>()
  return {
    ...base,
    launch: (...args) => {
      const launched = base.launch(...args)
      const { transport } = launched
      if (!('stream' in transport)) return launched
      const tap = new TransformStream({
        transform(message: { method?: string; params?: Record<string, unknown> }, controller) {
          const params = message.params ?? {}
          const session = String(params.sessionId)
          if (message.method === 'session/set_config_option' && params.configId === 'mode') {
            modes.set(session, String(params.value))
          }
          if (message.method === 'session/prompt') {
            const blocks = params.prompt as { text?: string }[]
            const text = blocks.map((block) => block.text ?? '').join('')
            prompts.push({ text, mode: modes.get(session) ?? 'default' })
          }
          controller.enqueue(message)
        },
      })
      void tap.readable.pipeTo(transport.stream.writable as never).catch(() => {})
      const stream = { readable: transport.stream.readable, writable: tap.writable }
      return { ...launched, transport: { ...transport, stream } as typeof transport }
    },
  }
}

export interface ChannelHost {
  host: TestHost
  window: TestPort
  channelKey: string
  requests: ServiceRequest[]
  sockets: ServiceSocket[]
  prompts: AgentPrompt[]
  /** The prompt that holds `text`, once the agent got it. */
  prompted(text: string): Promise<AgentPrompt>
  addBot(handle: string, credentials: Record<string, string>): Promise<ChannelBot>
}

export interface ChannelBot {
  id: string
  view(): Promise<BotView>
  /** The open channel chats: the key or place each is about, and its session. */
  chats(): Promise<{ key: string | null; title: string; sessionId: string | null }[]>
  bind(binding: BotChannelBindingPatch): Promise<BotView>
  pairingCode(): Promise<string>
  /** Lets a group in, once the Bot was mentioned there. */
  join(chatId: string): Promise<void>
}

export async function startChannelHost(options: {
  /** The plugin's folder. */
  plugin: string
  answer(request: ServiceRequest): ServiceAnswer | Promise<ServiceAnswer>
  dir?: string
  onSocket?(socket: ServiceSocket): void
}): Promise<ChannelHost> {
  const prompts: AgentPrompt[] = []
  const requests: ServiceRequest[] = []
  const sockets: ServiceSocket[] = []
  const base = inProcessLauncher(await loadFakeAgent(), {
    FAKE_AGENT_EXTRA_MODES: 'default,acceptEdits,bypassPermissions',
  })
  const host = await startTestHost({
    pluginHost: true,
    fakeAs: ['claude-code'],
    launcher: watched(base, prompts),
    ...(options.dir ? { userDataPath: options.dir } : {}),
  })
  const transport: HttpTransport = async (request: HttpRequest): Promise<HttpResponse> => {
    const raw = request.body === null ? null : Buffer.from(request.body as string).toString()
    let body: ServiceRequest['body'] = raw
    try {
      if (raw !== null) body = JSON.parse(raw) as Record<string, unknown>
    } catch {
      // A form or plain text stays as it is.
    }
    const asked = { method: request.method, url: request.url.href, headers: request.headers, body }
    requests.push(asked)
    const { status = 200, headers = {}, body: answer = '' } = await options.answer(asked)
    const text = typeof answer === 'string' ? answer : JSON.stringify(answer)
    return { status, headers, body: text }
  }
  const { pluginNet, pluginWebSockets } = host.host as unknown as {
    pluginNet: PluginTransports
    pluginWebSockets: { deps: { createSocket?: (url: string) => WebSocket } }
  }
  pluginNet.text = transport
  pluginNet.customText = transport
  pluginWebSockets.deps.createSocket = (url) => {
    const socket = new ServiceSocket(url)
    sockets.push(socket)
    options.onSocket?.(socket)
    return socket as unknown as WebSocket
  }

  // Main has read its key store, which holds nothing yet.
  host.host.setMarketKeys({}, {}, {}, {}, undefined, {}, {})

  const window = host.connect()
  const source = { kind: 'local' as const, path: options.plugin }
  if ((await window.request('bots.channelsList', undefined)).length === 0) {
    const plan = await window.request('plugins.inspect', { source })
    await window.request('plugins.install', { token: plan.token })
  }
  const [channel] = await window.request('bots.channelsList', undefined)
  if (!channel) throw new Error('The plugin brings no Bot channel')
  const { channelKey } = channel

  const until = async <T>(what: string, look: () => T | undefined | Promise<T | undefined>) => {
    const end = Date.now() + 15_000
    for (;;) {
      const found = await look()
      if (found !== undefined) return found
      if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  const botOf = (id: string): ChannelBot => {
    const view = () => window.request('bots.get', { botId: id })
    return {
      id,
      view,
      chats: async () =>
        ((await view()).chats ?? [])
          .filter((chat) => chat.kind === 'channel' && !chat.archived)
          .map(({ title, sessionId, channel: place }) => ({
            key: place?.key ?? null,
            title,
            sessionId,
          })),
      bind: (binding) => window.request('bots.channelBind', { botId: id, channelKey, binding }),
      pairingCode: async () =>
        (await window.request('bots.channelPairStart', { botId: id, channelKey })).code,
      join: async (chatId) => {
        await until(`a mention in ${chatId}`, async () => {
          const [listed] = await window.request('bots.channelsList', undefined)
          const connection = listed?.connections?.find((item) => item.botId === id)
          return connection?.groups?.find((group) => group.chatId === chatId)
        })
        await window.request('bots.channelGroupAnswer', {
          botId: id,
          channelKey,
          chatId,
          join: true,
        })
      },
    }
  }

  return {
    host,
    window,
    channelKey,
    requests,
    sockets,
    prompts,
    prompted: (text) =>
      until(`the agent to get "${text}"`, () => prompts.find((item) => item.text.includes(text))),
    addBot: async (handle, credentials) => {
      const { id } = await window.request('bots.create', {
        name: handle,
        handle,
        agentId: 'claude-code',
        grants: [],
      })
      await window.request('bots.channelConnect', { botId: id, channelKey, credentials })
      return botOf(id)
    },
  }
}
