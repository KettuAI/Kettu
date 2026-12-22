// Which workflow steps `list_agents` shows plan limits to, by the session that started the task.

import { afterEach, expect, it, vi } from 'vitest'
import { botChannelKey } from '@shared/plugin-bot-channels'
import type { InstalledBotChannel } from '../plugins/service'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const REFUSED = 'Plan limits are not available to this session.'
const PLUGIN = 'p111111111111'
const CHANNEL = botChannelKey(PLUGIN, 'telegram')

const telegram: InstalledBotChannel = {
  channelKey: CHANNEL,
  pluginId: PLUGIN,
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

const WORKFLOW = `format: 1
name: Fix a bug
steps:
  - id: fix
    name: Fix
    prompt: Fix it.
    outcomes:
      - name: Fixed
        end: done
`

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

/** The parts of the host a test reaches past its ports for. */
interface Inside {
  channelSecretsPushed(held: Record<string, Record<string, string>>): void
  plugins: { botChannels(): InstalledBotChannel[] }
  pluginHost: {
    activate(pluginId: string, trigger: string): Promise<void>
    deliverEvent(pluginId: string, event: string, payload: unknown): Promise<void>
    hook(pluginId: string, event: string, payload: unknown): Promise<unknown[]>
  }
  artifactService: {
    sessionTools: {
      call(
        caller: { sessionId: string; project: string },
        name: string,
        input: unknown,
      ): Promise<{ content: { type: string; text?: string }[]; isError?: boolean }>
    }
  }
}

async function startHost() {
  const server = new FakeAppServer()
  server.on('turn/start', (_params, self) => ({ turn: turn(self.nextTurnId()) }))
  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const inside = host.host as unknown as Inside
  vi.spyOn(inside.plugins, 'botChannels').mockReturnValue([telegram])
  vi.spyOn(inside.pluginHost, 'activate').mockResolvedValue(undefined)
  vi.spyOn(inside.pluginHost, 'deliverEvent').mockResolvedValue(undefined)
  vi.spyOn(inside.pluginHost, 'hook').mockResolvedValue([
    { ok: true, identity: { id: '111', label: 'Dev bot' } },
  ])
  inside.channelSecretsPushed({})
  const window = host.connect()
  await window.request('projects.add', { path: host.project })
  host.host.agents.setLimit('codex', {
    window: 'five_hour',
    label: '5-hour',
    usedPercent: 37,
    resetsAt: Date.now() + 3_600_000,
    state: 'ok',
    observedAt: Date.now(),
  })

  const readLimits = async (sessionId: string): Promise<string> => {
    const answer = await inside.artifactService.sessionTools.call(
      { sessionId, project: host.project },
      'list_agents',
      { limits: true },
    )
    expect(answer.isError).toBeFalsy()
    return answer.content.map((part) => part.text ?? '').join('\n')
  }
  return { host, window, readLimits }
}

/** The owner's paired private chat with a Bot, in the turn their message set off. */
async function privateChat({ host, window }: { host: TestHost; window: TestPort }) {
  const bot = await window.request('bots.create', {
    name: 'Ops',
    handle: 'ops',
    agentId: 'codex',
    grants: [],
  })
  const { bots } = host.host
  const connecting = bots.connectChannel(bot.id, CHANNEL, { botToken: '111:aaa' })
  // Main keeps the credentials and says so.
  const asked = await vi.waitFor(() => {
    const message = host.sent.find((item) => item.type === 'host:bot-channel-secret')
    if (message?.type !== 'host:bot-channel-secret') throw new Error('Not asked yet')
    return message
  })
  host.host.botChannelSecretResult(asked.callId, null)
  await connecting
  const connection = bots.channels
    .listChannels()
    .find((item) => item.channelKey === CHANNEL)!
    .connections!.find((item) => item.botId === bot.id)!.id
  const say = (messageId: string, text: string) =>
    bots.channels.handlePluginInbound(PLUGIN, {
      channel: 'telegram',
      connection,
      dedupId: messageId,
      messageId,
      chatId: 'dm-1',
      senderId: 'owner',
      senderLabel: 'Wang',
      isDirect: true,
      text,
    })
  const { code } = bots.channels.startPairing(CHANNEL, bot.id)
  expect(await say('m-1', `/pair ${code}`)).toMatchObject({ action: 'paired' })
  expect(await say('m-2', 'fix the login bug')).toMatchObject({ action: 'routed' })
  let sessionId = ''
  await vi.waitFor(async () => {
    const chats = (await bots.get(bot.id)).chats ?? []
    sessionId = chats.find((chat) => chat.kind === 'channel')?.sessionId ?? ''
    expect(host.host.sessions.turnOrigin(sessionId)).toBe('owner_channel')
  })
  return sessionId
}

/** Starts the workflow the session suggested and answers its first step's session. */
async function stepFrom(host: TestHost, window: TestPort, sessionId: string): Promise<string> {
  const cards = host.host.workflowSuggestions
  const draft = await cards.draft(sessionId, WORKFLOW)
  if (!('draftId' in draft)) throw new Error('The workflow did not read')
  const card = await cards.suggest(sessionId, {
    workflowId: draft.draftId,
    task: 'Fix the login bug',
    title: 'Login bug',
    pace: 'balanced',
    paceReason: null,
  })
  await window.request('workflows.answerSuggestion', {
    id: card.id,
    answer: 'start',
    agentId: 'codex',
    worktree: false,
  })
  return stepOf(window, sessionId)
}

async function stepOf(window: TestPort, from: string | null): Promise<string> {
  let step = ''
  await vi.waitFor(
    async () => {
      const [task] = await window.request('tasks.list', undefined)
      const view = await window.request('tasks.get', { taskId: task!.id })
      expect(view.from?.sessionId ?? null).toBe(from)
      step = view.rounds[0]?.sessionId ?? ''
      expect(step).not.toBe('')
    },
    { timeout: 5_000 },
  )
  return step
}

it('keeps plan limits from a step of a workflow started in a private chat', async () => {
  const h = await startHost()
  const chat = await privateChat(h)
  expect(await h.readLimits(chat)).toContain(REFUSED)
  const step = await stepFrom(h.host, h.window, chat)
  const answer = await h.readLimits(step)
  expect(answer).toContain(REFUSED)
  expect(answer).not.toContain('63% left')

  // The same goes for a session that step starts.
  const child = await h.host.host.sessions.startFromTool(step, {
    prompt: 'Check the fix',
    agentId: 'codex',
    projectPath: h.host.project,
    options: {},
    report: false,
  })
  expect(await h.readLimits(child)).toContain(REFUSED)
})

it('shows plan limits to a step of a workflow started in a session of the owner', async () => {
  const h = await startHost()
  const { id } = await h.window.request('sessions.create', {
    agentId: 'codex',
    projectPath: h.host.project,
  })
  expect(await h.readLimits(id)).toContain('63% left')
  const answer = await h.readLimits(await stepFrom(h.host, h.window, id))
  expect(answer).not.toContain(REFUSED)
  expect(answer).toContain('63% left')
})

it('shows plan limits to a step of a workflow no session started', async () => {
  const h = await startHost()
  const { entry } = await h.window.request('workflows.save', { text: WORKFLOW, approve: true })
  await h.window.request('tasks.start', {
    projectPath: h.host.project,
    workflowId: entry.id,
    text: 'Fix the login bug',
    title: 'Login bug',
    agentId: 'codex',
    options: {},
    worktree: false,
  })
  expect(await h.readLimits(await stepOf(h.window, null))).toContain('63% left')
})
