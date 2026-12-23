// Where a Bot's Routine sends its results: only to the chat its owner picked, as long as the Bot may
// still write there, and nothing but the owner's own call sets or changes that chat.

import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { botChannelKey, PLUGIN_BOT_CHANNEL_EVENTS } from '@shared/plugin-bot-channels'
import type { RoutineDelivery } from '@shared/routine-delivery'
import type { RoutineDraft } from '@shared/routines'
import { sanitizeRoutineTemplate, type PortableRoutineItem } from '../../main/sync/provider'
import type { ArtifactService } from '../artifacts/service'
import type { BotManager } from '../bots/manager'
import type { PluginHostClient } from '../plugin-runtime/client'
import type { InstalledBotChannel } from '../plugins/service'
import type { RoutinesManager } from '../routines/manager'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const PLUGIN = 'p111111111111'
const CHANNEL = botChannelKey(PLUGIN, 'telegram')
const TELEGRAM: InstalledBotChannel = {
  channelKey: CHANNEL,
  pluginId: PLUGIN,
  pluginName: 'telegram-bot',
  pluginTitle: 'Telegram',
  pluginIcon: null,
  channel: {
    id: 'telegram',
    title: { en: 'Telegram' },
    capabilities: { direct: true, group: true, pairing: true, proactiveSend: true },
    connection: {
      fields: [{ key: 'botToken', type: 'secret', title: 'Bot token', required: true }],
      ownerIdentity: 'platform',
    },
  },
  permissions: ['bots.bridge'],
  missingRequiredSettings: [],
}

/** As the log's masking knows it; each test host has a home folder of its own. */
const HOME = os.homedir()
const RESULT = '## Today\n\n- Task 1 is late\n- Task 2 is done'
const GROUP = { channelKey: CHANNEL, chatId: 'g-1' }
const PRIVATE = { channelKey: CHANNEL, chatId: 'dm-1' }

interface Inside {
  channelSecretsPushed(held: Record<string, Record<string, string>>): void
  plugins: { botChannels(): InstalledBotChannel[] }
  pluginHost: PluginHostClient
  routines: RoutinesManager
  artifactService: ArtifactService
  bots: BotManager
}
interface Sent {
  chatId: string
  payload: { title?: string; body: string }
}

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

/** A host whose agent answers every turn with `answer`, or fails it when that is null. */
async function startHost(answer: string | null = RESULT) {
  const server = new FakeAppServer()
  server.on('turn/start', ({ threadId }, self) => {
    const turnId = self.nextTurnId()
    setTimeout(() => {
      if (answer !== null) {
        const item = { type: 'agentMessage', id: `reply-${turnId}`, text: answer }
        self.notify('item/completed', { threadId, turnId, item })
      }
      const ended = turn(turnId, answer === null ? 'failed' : 'completed')
      self.notify('turn/completed', {
        threadId,
        turn: answer === null ? { ...ended, error: { message: 'Upstream 500' } } : ended,
      })
    }, 20)
    return { turn: turn(turnId) }
  })
  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const inside = host.host as unknown as Inside
  const sent: Sent[] = []
  const answerSend = (event: string, payload: unknown) => {
    if (event === PLUGIN_BOT_CHANNEL_EVENTS.send) {
      sent.push(payload as Sent)
      return [{ ok: true, messageId: `out-${sent.length}` }]
    }
    return [{ ok: true, identity: { id: '111', label: 'Dev bot' } }]
  }
  vi.spyOn(inside.plugins, 'botChannels').mockReturnValue([TELEGRAM])
  vi.spyOn(inside.pluginHost, 'activate').mockResolvedValue(undefined)
  vi.spyOn(inside.pluginHost, 'deliverEvent').mockResolvedValue(undefined)
  vi.spyOn(inside.pluginHost, 'hook').mockImplementation(async (_id, event, payload) =>
    answerSend(event, payload),
  )
  vi.spyOn(inside.pluginHost, 'hookReply').mockImplementation(async (_id, event, payload) => ({
    answers: answerSend(event, payload),
    errors: [],
  }))
  inside.channelSecretsPushed({})
  const window = host.connect()
  await window.request('projects.add', { path: host.project })

  const { id: botId } = await window.request('bots.create', {
    name: 'Ops',
    handle: 'ops',
    agentId: 'codex',
    grants: [{ kind: 'project', hostId: null, path: host.project, level: 'full' }],
  })
  const { bots } = inside
  const connecting = bots.connectChannel(botId, CHANNEL, { botToken: '111:aaa' })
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
    .connections!.find((item) => item.botId === botId)!.id
  let count = 0
  const say = (text: string, over: Record<string, unknown> = {}) =>
    bots.channels.handlePluginInbound(PLUGIN, {
      channel: 'telegram',
      connection,
      dedupId: `m-${++count}`,
      messageId: `m-${count}`,
      chatId: 'dm-1',
      senderId: 'owner',
      senderLabel: 'Wang',
      isDirect: true,
      text,
      ...over,
    })
  const inGroup = (text: string, over: Record<string, unknown> = {}) =>
    say(text, { isDirect: false, chatId: 'g-1', chatTitle: 'Dev group', ...over })
  const { code } = bots.channels.startPairing(CHANNEL, botId)
  expect(await say(`/pair ${code}`)).toMatchObject({ action: 'paired' })
  await inGroup('hello')
  await bots.answerChannelGroup(botId, CHANNEL, 'g-1', true)
  await vi.waitFor(async () => {
    const { targets } = await window.request('routines.deliveryTargets', { botId })
    expect(targets).toHaveLength(2)
  })

  const makeRoutine = (over: Partial<RoutineDraft> = {}) =>
    window.request('routines.create', { ...draft(host), botId, ...over })
  /** Runs the Routine and answers its run once it says what became of its result. */
  const run = async (routineId: string) => {
    sent.length = 0
    await window.request('routines.runNow', { routineId })
    return vi.waitFor(
      async () => {
        const { runs } = await window.request('routines.runs', { routineId })
        if (!runs[0]?.delivery) throw new Error(`No delivery yet: ${JSON.stringify(runs[0])}`)
        return runs[0]
      },
      { timeout: 20_000 },
    )
  }
  const notices = () => host.sent.filter((message) => message.type === 'host:attention')
  /** The prompt of the turn that holds `text`, as the agent got it. */
  const promptWith = (text: string) =>
    vi.waitFor(
      () => {
        const params = server.sent('turn/start').find((each) => JSON.stringify(each).includes(text))
        if (!params) throw new Error(`No turn has ${text}`)
        return { text: JSON.stringify(params.input), sandbox: params.sandboxPolicy }
      },
      { timeout: 10_000 },
    )
  return {
    host,
    window,
    inside,
    bots,
    botId,
    sent,
    say,
    inGroup,
    makeRoutine,
    run,
    notices,
    promptWith,
  }
}

function draft(host: TestHost): RoutineDraft {
  return {
    name: 'Morning check',
    prompt: 'What is due?',
    agentId: 'codex',
    projectPath: host.project,
    options: [],
    trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } },
    scope: { level: 'read', web: false },
    timeLimitMinutes: 60,
    keptRunSessions: 10,
  }
}

describe('the chat a Routine sends its results to', () => {
  it('is one the owner may pick: their private chat or a group the Bot is in', async () => {
    const h = await startHost()
    const { targets } = await h.window.request('routines.deliveryTargets', { botId: h.botId })
    expect(targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ...PRIVATE, direct: true, channelTitle: 'Telegram' }),
        expect.objectContaining({ ...GROUP, direct: false, chatTitle: 'Dev group' }),
      ]),
    )
    const { id: routineId } = await h.makeRoutine()
    const set = (to: { botId: string; channelKey: string; chatId: string }) =>
      h.window.request('routines.setDelivery', { routineId, to })
    await expect(set({ ...GROUP, chatId: 'g-2', botId: h.botId })).rejects.toThrow('no longer')
    await expect(set({ ...GROUP, botId: 'another' })).rejects.toThrow()
    expect(await set({ ...GROUP, botId: h.botId })).toMatchObject({ deliverTo: GROUP })
    // Another Bot has other chats.
    const { id: other } = await h.window.request('bots.create', {
      name: 'Two',
      handle: 'two',
      agentId: 'codex',
    })
    const moved = await h.window.request('routines.update', {
      routineId,
      changes: { botId: other },
    })
    expect(moved.deliverTo).toBeUndefined()
    await expect(set({ ...GROUP, botId: h.botId })).rejects.toThrow('no longer')
  })

  it('gets all of the result, and only that chat does', async () => {
    const h = await startHost()
    const { id: routineId } = await h.makeRoutine()
    const to = { ...GROUP, botId: h.botId }
    await h.window.request('routines.setDelivery', { routineId, to })
    const run = await h.run(routineId)
    expect(run.delivery).toMatchObject({ state: 'sent', chatTitle: 'Dev group', direct: false })
    expect(h.sent).toEqual([
      expect.objectContaining({
        chatId: 'g-1',
        payload: expect.objectContaining({ title: 'Morning check', body: RESULT }),
      }),
    ])
    await vi.waitFor(() =>
      expect(
        h.notices().filter((n) => n.type === 'host:attention' && n.kind === 'routine-ended'),
      ).toHaveLength(1),
    )

    // Its run may send nothing to any chat by itself.
    const answer = await (
      h.inside.artifactService as unknown as {
        sessionTools: { call(caller: object, name: string, input: object): Promise<object> }
      }
    ).sessionTools
      .call({ sessionId: run.sessionId!, project: h.host.project }, 'send_bot_channel_message', {
        channelKey: CHANNEL,
        chatId: 'dm-1',
        body: 'psst',
      })
      .catch(() => ({ isError: true }))
    expect(answer).toMatchObject({ isError: true })
    expect(h.sent).toHaveLength(1)
  })

  it('hears of a failed run too, and the owner’s private chat then does not', async () => {
    const h = await startHost(null)
    const { id: routineId } = await h.makeRoutine()
    const to = { ...GROUP, botId: h.botId }
    await h.window.request('routines.setDelivery', { routineId, to })
    expect((await h.run(routineId)).delivery).toMatchObject({ state: 'sent' })
    expect(h.sent.map(({ chatId, payload }) => [chatId, payload.title])).toEqual([
      ['g-1', 'Morning check failed'],
    ])
    expect(h.sent[0]!.payload.body).toContain('Upstream 500')
    // Nor does an alert of the failure reach the owner's private chat by the way replies go.
    await new Promise((done) => setTimeout(done, 100))
    const { hook, hookReply, deliverEvent } = h.inside.pluginHost
    const out = [hook, hookReply, deliverEvent].flatMap((each) => vi.mocked(each).mock.calls)
    expect(JSON.stringify(out)).toContain('Morning check failed')
    expect(JSON.stringify(out)).not.toContain('Routine failed')
  })

  it('hears of a run that could not start, without secrets or the home folder', async () => {
    const h = await startHost()
    const { id: routineId } = await h.makeRoutine()
    await h.window.request('routines.setDelivery', { routineId, to: { ...GROUP, botId: h.botId } })
    const { sessions } = (h.inside.routines as unknown as { deps: { sessions: object } }).deps
    const key = `sk-ant-api03-${'a1B2'.repeat(12)}`
    vi.spyOn(sessions as { createRun(): Promise<never> }, 'createRun').mockRejectedValue(
      new Error(`No agent at ${path.join(HOME, 'work')} with ${key}`),
    )
    const run = await h.run(routineId)
    expect(run).toMatchObject({ status: 'failed', sessionId: null, delivery: { state: 'sent' } })
    expect(h.sent).toHaveLength(1)
    const { title, body } = h.sent[0]!.payload
    expect(title).toBe('Morning check failed')
    expect(body).toMatch(/^Run of .+\n\nNo agent at ~/)
    expect(body).not.toContain(key)
    expect(body).not.toContain(HOME)
  })

  it.each([
    ['a group the Bot left', GROUP],
    ['a private chat no longer paired', PRIVATE],
  ])(
    'sends nothing anywhere for %s, says so on the run, and still tells Kettu',
    async (_, chat) => {
      const h = await startHost()
      const { id: routineId } = await h.makeRoutine()
      const to = { ...chat, botId: h.botId }
      await h.window.request('routines.setDelivery', { routineId, to })
      if (chat === GROUP) await h.bots.answerChannelGroup(h.botId, CHANNEL, 'g-1', false)
      else await h.bots.unbindChannelOwner(h.botId, CHANNEL, 'owner')
      const run = await h.run(routineId)
      expect(run).toMatchObject({ status: 'succeeded', delivery: { state: 'gone' } })
      expect(h.sent).toEqual([])
      expect(h.notices()).toContainEqual(expect.objectContaining({ kind: 'routine-ended' }))
    },
  )

  it('goes on from there: an answer gets the result as data, at its own chat’s level', async () => {
    const h = await startHost()
    const { id: routineId } = await h.makeRoutine()
    // In the group even the owner may only ask, whatever their Routine may do.
    await h.bots.bindChannel(h.botId, CHANNEL, { access: { owner: 'ask' } })
    for (const chat of [GROUP, PRIVATE]) {
      const to = { ...chat, botId: h.botId }
      await h.window.request('routines.setDelivery', { routineId, to })
      await h.run(routineId)
      const text = `why is ${chat.chatId} late`
      await (chat === GROUP ? h.inGroup(text) : h.say(text))
      const prompt = await h.promptWith(text)
      expect(prompt.text).toContain('<kettu-routine-result routine=\\"Morning check\\">')
      expect(prompt.text).toContain('Task 1 is late')
      // The group's own level, though the owner's Routine sent the result.
      if (chat === GROUP) expect(prompt.sandbox).toMatchObject({ type: 'readOnly' })
      const next = `and then ${chat.chatId}`
      await (chat === GROUP ? h.inGroup(next) : h.say(next))
      expect((await h.promptWith(next)).text).not.toContain('kettu-routine-result')
    }
  })
})

describe('nothing but the owner’s own call sets or changes that chat', () => {
  const PICKED: RoutineDelivery = {
    botId: 'bot-1',
    ...PRIVATE,
    direct: true,
    channelTitle: 'Telegram',
    chatTitle: 'Wang',
  }
  const OTHER = { ...PICKED, ...GROUP, direct: false, chatTitle: 'Dev group' }
  const NEW = {
    name: 'Nightly',
    prompt: 'Look around.',
    agent: 'fake-agent',
    schedule: { kind: 'weekly', days: [1], time: '03:00' },
  }

  /** A host with a Routine whose chat is picked, and what its Routines send to by name. */
  async function picked(options: Parameters<typeof startTestHost>[0] = {}) {
    const host = await startTestHost(options)
    hosts.push(host)
    const inside = host.host as unknown as Inside
    const window = host.connect()
    await window.request('projects.add', { path: host.project })
    const { id } = await window.request('routines.create', {
      ...draft(host),
      agentId: 'fake-agent',
      botId: PICKED.botId,
    })
    await inside.routines.setDelivery(id, PICKED)
    const chats = async () => {
      const { routines } = await window.request('routines.list', undefined)
      return Object.fromEntries(routines.map((each) => [each.name, each.deliverTo ?? null]))
    }
    return { host, inside, window, id, chats }
  }

  /** The tools as an agent's own session calls them; the owner says yes to each card. */
  async function byAgent(
    { host, inside, window }: Awaited<ReturnType<typeof picked>>,
    name: string,
    input: object,
  ) {
    const session = await startSession(window, host)
    const tools = inside as unknown as {
      artifactService: {
        sessionTools: {
          call(caller: object, name: string, input: object): Promise<{ isError?: boolean }>
        }
      }
      routineTools: {
        deps: { gate?: () => 'allow' }
        call(caller: object, name: string, input: object): Promise<{ isError?: boolean }>
      }
    }
    tools.routineTools.deps.gate = () => 'allow'
    return tools.routineTools.call({ sessionId: session, project: host.project }, name, input)
  }

  async function startSession(window: TestPort, host: TestHost): Promise<string> {
    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    } as never)
    return id
  }

  it('create_routine', async () => {
    const h = await picked()
    for (const key of ['deliverTo', 'delivery', 'to']) {
      expect(await byAgent(h, 'create_routine', { ...NEW, [key]: OTHER })).toMatchObject({
        isError: true,
      })
    }
    expect(await byAgent(h, 'create_routine', NEW)).not.toMatchObject({ isError: true })
    expect(await h.chats()).toEqual({ 'Morning check': PICKED, Nightly: null })
  })

  it('update_routine', async () => {
    const h = await picked()
    for (const key of ['deliverTo', 'delivery', 'to']) {
      const input = { routine: h.id, prompt: 'x', [key]: OTHER }
      expect(await byAgent(h, 'update_routine', input)).toMatchObject({ isError: true })
    }
    const changed = await byAgent(h, 'update_routine', { routine: h.id, prompt: 'y' })
    expect(changed).not.toMatchObject({ isError: true })
    expect(await h.chats()).toEqual({ 'Morning check': PICKED })
  })

  it('an agent, by any tool of its session', async () => {
    const h = await picked()
    const { artifactService } = h.inside as unknown as {
      artifactService: {
        hostTools(): { name: string; inputSchema: unknown }[]
        sessionTools: { call(caller: object, name: string, input: object): Promise<object> }
      }
    }
    const tools = artifactService.hostTools()
    expect(tools.map((tool) => tool.name)).toContain('update_routine')
    expect(JSON.stringify(tools)).not.toMatch(/deliverTo|setDelivery|deliveryTargets/)
    const caller = { sessionId: await startSession(h.window, h.host), project: h.host.project }
    const answer = await artifactService.sessionTools
      .call(caller, 'routines.setDelivery', { routineId: h.id, to: OTHER })
      .catch(() => ({ isError: true }))
    expect(answer).toMatchObject({ isError: true })
    expect(await h.chats()).toEqual({ 'Morning check': PICKED })
  })

  it('a plugin', async () => {
    const h = await picked({ pluginHost: true })
    const folder = await tempFolder('kettu-routine-delivery-')
    await mkdir(folder, { recursive: true })
    await writeFile(
      path.join(folder, 'main.js'),
      `exports.api = (name, ...args) => kettu.call(name, ...args)`,
    )
    await writeFile(
      path.join(folder, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
        name: 'night-shift',
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            api: 1,
            script: './main.js',
            permissions: ['tools', 'automation', 'bots.manage'],
            actions: [{ id: 'go', title: { en: 'Go' } }],
          },
        },
      }),
    )
    const source = { kind: 'local' as const, path: folder }
    const { token } = await h.window.request('plugins.inspect', { source })
    const { id: plugin } = await h.window.request('plugins.install', { token })
    await h.inside.pluginHost.activate(plugin, 'action:go')
    const api = (name: string, ...args: unknown[]) =>
      h.inside.pluginHost.call(plugin, 'api', [name, ...args]) as Promise<{ failed?: boolean }>
    const where = { project: h.host.project }

    const refused = async (call: Promise<{ failed?: boolean }>) =>
      expect(await call.catch(() => ({ failed: true }))).toMatchObject({ failed: true })
    await refused(api('routines.setDelivery', { routineId: h.id, to: OTHER }))
    await refused(api('tools.call', 'create_routine', { ...NEW, deliverTo: OTHER }, where))
    const change = { routine: h.id, prompt: 'x' }
    await refused(api('tools.call', 'update_routine', { ...change, deliverTo: OTHER }, where))
    expect(await api('tools.call', 'update_routine', change, where)).toMatchObject({
      failed: false,
    })
    expect(await h.chats()).toEqual({ 'Morning check': PICKED })
  })

  it('an external MCP client', async () => {
    const h = await picked()
    const token = 'kettu_mcp_delivery_test_token_0123456789'
    const { artifactService } = h.inside
    const set = { enabled: true, httpEnabled: true, port: 0 }
    expect((await artifactService.configureExternal(set, token)).error).toBeNull()
    const client = new Client({ name: 'outside', version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(artifactService.externalHttpUrl!), {
        requestInit: {
          headers: { Authorization: `Bearer ${token}`, 'X-Kettu-Project': h.host.project },
        },
      }),
    )
    try {
      const call = (name: string, args: Record<string, unknown>) =>
        client.callTool({ name, arguments: args }).catch(() => ({ isError: true }))
      for (const answer of [
        await call('create_routine', { ...NEW, deliverTo: OTHER }),
        await call('update_routine', { routine: h.id, prompt: 'x', deliverTo: OTHER }),
        await call('routines.setDelivery', { routineId: h.id, to: OTHER }),
      ]) {
        expect(answer).toMatchObject({ isError: true })
      }
    } finally {
      await client.close()
    }
    expect(await h.chats()).toEqual({ 'Morning check': PICKED })
  })

  it('a draft or a change that holds one, from a window or another device', async () => {
    const h = await picked()
    const { window, id: routineId } = h
    const changes = { prompt: 'x', deliverTo: OTHER } as never
    await expect(window.request('routines.update', { routineId, changes })).rejects.toThrow(
      'deliverTo',
    )
    const made = { ...draft(h.host), agentId: 'fake-agent', name: 'Two', deliverTo: OTHER }
    await window.request('routines.create', made as never)
    expect(await h.chats()).toEqual({ 'Morning check': PICKED, Two: null })
    // The same past the check of the request, as an importer makes one.
    await h.inside.routines.create({ ...made, name: 'Three' } as RoutineDraft)
    await h.inside.routines.update(routineId, changes)
    expect(await h.chats()).toEqual({ 'Morning check': PICKED, Two: null, Three: null })
  })

  it('sync, which neither carries the chat nor takes one', async () => {
    const h = await picked()
    const [raw] = await h.inside.routines.listRawForSync()
    const item = sanitizeRoutineTemplate(raw!) as PortableRoutineItem
    expect(JSON.stringify(item)).not.toContain('dm-1')
    const upsert = (over: object) =>
      h.inside.routines.syncUpsertTemplate({ ...item, ...over, deliverTo: OTHER } as never)
    await upsert({ prompt: 'Changed there.' })
    await upsert({ id: 'r-0123456789ab', name: 'From there' })
    expect(await h.chats()).toEqual({ 'Morning check': PICKED, 'From there': null })
  })
})
