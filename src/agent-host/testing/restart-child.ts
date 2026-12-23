// A whole agent host in a process of its own, which a test ends at a moment it chooses. The fake
// agent runs inside it: every prompt is told to the test and answered only when the test says so.
// Bundled and started by ./restart-host.ts.

import type { BotGrantLevel, BotRequest } from '@shared/bots'
import type { HostMethod, HostParams } from '@shared/agent-host'
import { BotManager } from '../bots/manager'
import type { ChannelInboundMessage } from '../bots/channels/types'
import { PluginsService, type InstalledBotChannel } from '../plugins/service'
import type { SessionManager } from '../sessions'
import type { Live } from '../sessions/live'
import { JsonFile } from '../storage'
import type { ChildCall, ChildNews, HoldPoint } from './restart-host'
import { inProcessLauncher, loadFakeAgent, startTestHost, type InProcessLauncher } from './harness'

const CHANNEL = 'plugin:chat:main'
const CHAT_CHANNEL: InstalledBotChannel = {
  channelKey: CHANNEL,
  pluginId: 'chat',
  pluginName: 'chat-bot',
  pluginTitle: 'Chat',
  pluginIcon: null,
  channel: {
    id: 'main',
    title: { en: 'Chat' },
    capabilities: { sharedApp: true, direct: true, group: true, pairing: true },
    roles: [{ id: 'member', title: { en: 'Member' }, default: 'act' }],
  },
  permissions: ['bots.bridge'],
  missingRequiredSettings: [],
}

const dir = process.argv[2]!
const tell = (news: ChildNews): void => void process.send!(news)
/** Where the process stops and waits to be ended. */
const holds = new Set<HoldPoint>(JSON.parse(process.argv[3]!) as HoldPoint[])

/** What a session took is on disk, which a busy computer may take a while for. */
let kept = async (): Promise<void> => {}

function stopAt(point: HoldPoint): Promise<never> | null {
  if (!holds.has(point)) return null
  tell({ type: 'held', point })
  return new Promise<never>(() => {})
}

interface AgentMessage {
  id?: unknown
  method?: string
  params?: Record<string, unknown>
}

const held: { text: string; send: () => void; speak: () => void }[] = []

/** Notes what reaches the agent, and lets a prompt through only once its turn may end. */
function watched(base: InProcessLauncher): InProcessLauncher {
  const settings = new Map<string, Record<string, string>>()
  return {
    ...base,
    launch: (...args) => {
      const launched = base.launch(...args)
      const { transport } = launched
      if (!('stream' in transport)) return launched
      let said!: TransformStreamDefaultController<AgentMessage>
      const voice = new TransformStream<AgentMessage, AgentMessage>({
        start: (controller) => void (said = controller),
      })
      void transport.stream.readable.pipeTo(voice.writable as never).catch(() => {})
      const speak = (sessionId: string): void => {
        const content = { type: 'text', text: 'On it.' }
        const update = { sessionUpdate: 'agent_message_chunk', content }
        const message = { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }
        said.enqueue(message)
      }
      const tap = new TransformStream<AgentMessage, AgentMessage>({
        async transform(message, controller) {
          const params = message.params ?? {}
          const session = String(params.sessionId)
          if (message.method === 'session/new' && holds.has('session opens')) {
            await kept()
            await stopAt('session opens')
          }
          if (message.method === 'session/resume' || message.method === 'session/load') {
            settings.set(session, {})
            if (holds.has('session resumes')) await kept()
            await stopAt('session resumes')
          }
          if (message.method === 'session/set_config_option') {
            if (holds.has('options are set')) await kept()
            await stopAt('options are set')
            const own = settings.get(session) ?? {}
            settings.set(session, { ...own, [String(params.configId)]: String(params.value) })
          }
          if (message.method === 'session/prompt') {
            const blocks = params.prompt as { type: string; text?: string }[]
            const text = blocks.map((block) => block.text ?? '').join('')
            const kinds = blocks.map((block) => block.type)
            held.push({
              text,
              send: () => controller.enqueue(message),
              speak: () => speak(session),
            })
            tell({ type: 'prompt', session, text, kinds, settings: settings.get(session) ?? {} })
            return
          }
          controller.enqueue(message)
        },
      })
      void tap.readable.pipeTo(transport.stream.writable as never).catch(() => {})
      const stream = { readable: voice.readable, writable: tap.writable }
      return { ...launched, transport: { ...transport, stream } as typeof transport }
    },
  }
}

PluginsService.prototype.botChannels = () => [CHAT_CHANNEL]

const inside = BotManager.prototype as unknown as {
  load(): Promise<void>
  saveRuntimeNow(options?: object): Promise<void>
  dispatch(params: object): Promise<BotRequest>
  channelInbound: { take(m: ChannelInboundMessage): Promise<unknown>; waiting: Waiting }
  channels: { roleLevel(bot: object, key: string, chat: string, role: string): BotGrantLevel }
  deps: { channelPlugins?: object }
}
interface Waiting {
  snapshot(): Record<string, unknown[]>
}
const lineLength = (bots: typeof inside): number =>
  Object.values(bots.channelInbound.waiting.snapshot()).flat().length

const load = inside.load
inside.load = function (this: typeof inside) {
  // The channels hold this same object since they were made.
  Object.assign(this.deps.channelPlugins!, {
    installedChannels: () => [CHAT_CHANNEL],
    deliver: async (_plugin: string, _trigger: string, _event: string, payload: unknown) => {
      const { messageId, payload: said } = payload as {
        messageId: string | null
        payload: { body: string }
      }
      tell({ type: 'answer', messageId, body: said.body })
    },
    hook: async () => [],
  })
  return load.call(this)
}

let line = 0
const saveRuntimeNow = inside.saveRuntimeNow
inside.saveRuntimeNow = async function (this: typeof inside, options) {
  const now = lineLength(this)
  const shorter = now < line
  line = now
  if (shorter) await stopAt('message leaves the line')
  return saveRuntimeNow.call(this, options)
}

// What a session's agent is about to get is on disk before it goes.
const flushWritten = JsonFile.prototype.flushWritten
JsonFile.prototype.flushWritten = async function (this: JsonFile<unknown>) {
  const written = await flushWritten.call(this)
  if (this.file.endsWith('running-sessions.json')) await stopAt('turn is saved')
  return written
}

async function main(): Promise<void> {
  const fake = await loadFakeAgent()
  const env = { FAKE_AGENT_EXTRA_MODES: 'default,acceptEdits,bypassPermissions' }
  const host = await startTestHost({
    userDataPath: dir,
    fakeAs: ['claude-code'],
    launcher: watched(inProcessLauncher(fake, env)),
  })
  host.host.setMarketKeys({}, {}, {}, {}, undefined, {}, {})
  const { sessions } = host.host as unknown as { sessions: SessionManager }
  kept = () => sessions.runningTurns.kept()
  const window = host.connect()
  const bots = (host.host as unknown as { bots: typeof inside }).bots
  line = lineLength(bots)

  async function answer(call: ChildCall): Promise<unknown> {
    if (call.kind === 'request') {
      return window.request(call.method as HostMethod, call.params as HostParams<HostMethod>)
    }
    if (call.kind === 'finish') {
      const at = held.findIndex((item) => item.text.includes(call.text))
      if (at < 0) throw new Error(`The agent has no prompt with "${call.text}"`)
      held.splice(at, 1)[0]!.send()
      return null
    }
    if (call.kind === 'speak') {
      const item = held.find((other) => other.text.includes(call.text))
      if (!item) throw new Error(`The agent has no prompt with "${call.text}"`)
      item.speak()
      const { live } = sessions as unknown as { live: Map<string, Live> }
      const heard = () => [...live.values()].some(({ turn }) => turn?.handover === 'given')
      while (!heard()) await new Promise((resolve) => setTimeout(resolve, 5))
      await kept()
      return null
    }
    if (call.kind === 'hold') {
      holds.add(call.point)
      return null
    }
    if (call.kind === 'quit') {
      await host.stop()
      setImmediate(() => process.exit(0))
      return null
    }
    if (call.kind === 'dispatch') {
      const { botId, source, title } = call
      return bots.dispatch({
        botId,
        targetHostId: null,
        projectPath: '',
        workspace: true,
        title,
        prompt: title,
        source,
      })
    }
    const { botId, id, text, access } = call
    return bots.channelInbound.take({
      botId,
      channelKey: CHANNEL,
      connectionId: null,
      channelTitle: 'Chat',
      channelShortLabel: 'CH',
      capabilities: { direct: true, group: true },
      dedupId: id,
      chatId: 'room-1',
      threadId: 'topic-1',
      messageId: id,
      deliveryId: id,
      senderId: 'someone',
      senderLabel: 'Someone',
      role: 'member',
      access,
      isDirect: false,
      text,
    } as ChannelInboundMessage)
  }

  process.on('message', ({ n, call }: { n: number; call: ChildCall }) => {
    answer(call).then(
      (result) => tell({ type: 'result', n, result: result ?? null }),
      (error: unknown) =>
        tell({ type: 'result', n, error: String((error as Error).stack ?? error) }),
    )
  })
  process.on('disconnect', () => process.exit(0))
  tell({ type: 'ready', project: host.project })
}

void main()
