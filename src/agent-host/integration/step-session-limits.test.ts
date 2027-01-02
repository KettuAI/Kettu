// Which sessions `list_agents` shows plan limits to, by where they were started: workflow steps, and
// sessions that keep no link to the one they came from.

import { mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { BotGrant } from '@shared/bots'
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
const folders: string[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  for (const folder of folders.splice(0)) {
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

/** A data folder that outlives a host, so a second one on it is a restart. */
async function keptFolder(): Promise<string> {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-limits-')))
  folders.push(folder)
  return folder
}

/** The parts of the host a test reaches past its ports for. */
interface Inside {
  channelSecretsPushed(held: Record<string, Record<string, string>>): void
  plugins: { botChannels(): InstalledBotChannel[] }
  pluginHost: {
    activate(pluginId: string, trigger: string): Promise<void>
    deliverEvent(pluginId: string, event: string, payload: unknown): Promise<void>
    hook(pluginId: string, event: string, payload: unknown): Promise<unknown[]>
  }
  routineTools: {
    deps: { gate?: () => 'allow' }
    call(
      caller: { sessionId: string; project: string },
      name: string,
      input: unknown,
    ): Promise<{ content: { text?: string }[]; isError?: boolean }>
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

async function startHost(userDataPath?: string) {
  const server = new FakeAppServer()
  server.on('turn/start', (_params, self) => ({ turn: turn(self.nextTurnId()) }))
  server.on('turn/interrupt', ({ threadId, turnId }, self) => {
    self.notify('turn/completed', { threadId, turn: turn(String(turnId), 'interrupted') })
    return {}
  })
  const host = await startTestHost({
    fakeAppServer: server,
    ...(userDataPath ? { userDataPath } : {}),
  })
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
  return { host, window, readLimits, inside, server }
}

const readGrant = (host: TestHost): BotGrant => ({
  kind: 'project',
  hostId: null,
  path: host.project,
  level: 'read',
})

/** The owner's paired private chat with a Bot, in the turn their message set off. */
async function privateChat({ host, window }: { host: TestHost; window: TestPort }) {
  const bot = await window.request('bots.create', {
    name: 'Ops',
    handle: 'ops',
    agentId: 'codex',
    grants: [readGrant(host)],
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
    { timeout: 10_000 },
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

it('stops a Codex step after one turn without Kettu MCP and logs only discovery data', async () => {
  const { window, server, host } = await startHost()
  const { entry } = await window.request('workflows.save', { text: WORKFLOW, approve: true })
  const task = await window.request('tasks.start', {
    projectPath: host.project,
    workflowId: entry.id,
    text: 'Fix the login bug',
    title: 'Login bug',
    agentId: 'codex',
    options: {},
    worktree: false,
  })
  const step = await stepOf(window, null)
  await vi.waitFor(() => expect(server.sent('turn/start')).toHaveLength(1))
  const { threadId } = server.sent('turn/start')[0]!
  server.notify('turn/completed', { threadId, turn: turn('turn-1', 'completed') })
  await vi.waitFor(async () => {
    const view = await window.request('tasks.get', { taskId: task.id })
    expect(view.rounds[0]?.stuck).toMatchObject({
      reason: 'start_failed',
      detail: expect.stringContaining('did not connect to Kettu MCP'),
    })
    expect(view.rounds[0]?.stuck?.detail).not.toContain('stdio')
  })
  expect(server.sent('turn/start')).toHaveLength(1)
  const log = host.host.diagnostics
    .logEntries()
    .find((entry) => entry.message === `Session ${step}: workflow step MCP tools`)
  expect(log?.data).toEqual({ connected: false, listed: false, tools: [] })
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

type Started = Awaited<ReturnType<typeof startHost>>

const ownSession = async (h: Started): Promise<string> =>
  (await h.window.request('sessions.create', { agentId: 'codex', projectPath: h.host.project })).id

const startFrom = (h: Started, sessionId: string, detach: boolean): Promise<string> =>
  h.host.host.sessions.startFromTool(sessionId, {
    prompt: 'Check the fix',
    agentId: 'codex',
    projectPath: h.host.project,
    options: {},
    report: false,
    detach,
  })

/** Both starts, with what a session begun there reads. */
const STARTS = [
  ['a private chat', (h: Started) => privateChat(h), REFUSED],
  ['a session of the owner', ownSession, '63% left'],
] as const

it.each(STARTS)('keeps to where a detached session began: %s', async (_name, start, expected) => {
  const folder = await keptFolder()
  const h = await startHost(folder)
  const detached = await startFrom(h, await start(h), true)
  expect(await h.readLimits(detached)).toContain(expected)
  expect(await h.readLimits(await startFrom(h, detached, false))).toContain(expected)
  expect(await h.readLimits(await startFrom(h, detached, true))).toContain(expected)

  hosts.splice(hosts.indexOf(h.host), 1)
  await h.host.stop()
  const again = await startHost(folder)
  expect(await again.readLimits(detached)).toContain(expected)
  expect(await again.readLimits(await startFrom(again, detached, true))).toContain(expected)
})

it('keeps plan limits from a session another computer started and let go', async () => {
  const h = await startHost()
  const { id } = await h.host.host.sessions.create({
    agentId: 'codex',
    projectPath: h.host.project,
    prompt: [{ type: 'text', text: 'Check the fix' }],
    from: { hostId: 'host-other', sessionId: 'far-1', title: 'Far', report: false },
  })
  expect(await h.readLimits(id)).toContain(REFUSED)
})

it.each(STARTS)('keeps to where a forked session began: %s', async (_name, start, expected) => {
  const h = await startHost()
  const source = await startFrom(h, await start(h), false)
  await vi.waitFor(() => expect(h.host.host.sessions.summary(source).status).not.toBe('starting'))
  await h.host.host.sessions.cancel(source)
  await vi.waitFor(() => expect(h.host.host.sessions.isSessionWorking(source)).toBe(false))
  // A session kept from before the mark has only its link to the one that started it.
  const kept = h.host.host.sessions as unknown as {
    recordOf(id: string): { startedOutside?: boolean }
  }
  delete kept.recordOf(source).startedOutside
  const fork = await h.window.request('sessions.fork', { sessionId: source })
  expect(await h.readLimits(fork.id)).toContain(expected)
})

it.each(STARTS)('keeps to where Bot work let go began: %s', async (_name, start, expected) => {
  const h = await startHost()
  const { bots, sessions } = h.host.host
  const from = await start(h)
  const botId =
    (await bots.list()).bots[0]?.id ??
    (
      await h.window.request('bots.create', {
        name: 'Ops',
        handle: 'ops',
        agentId: 'codex',
        grants: [readGrant(h.host)],
      })
    ).id
  const { id } = await bots.dispatch({
    botId,
    targetHostId: null,
    projectPath: h.host.project,
    title: 'Look',
    prompt: 'Look into it',
    source: { kind: 'main', sessionId: from },
  })
  let work = ''
  await vi.waitFor(async () => {
    work = (await bots.workOf(botId)).find((item) => item.id === id)?.sessionId ?? ''
    expect(work).not.toBe('')
  })
  expect(await h.readLimits(work)).toContain(expected)

  // Deleting the Bot hands the work to the user and forgets where it came from.
  const asked = h.host.sent.length
  const deleting = bots.delete(botId)
  const answering = setInterval(() => {
    for (const message of h.host.sent.slice(asked)) {
      if (message.type !== 'host:bot-channel-secret') continue
      h.host.host.botChannelSecretResult(message.callId, null)
    }
  }, 10)
  await deleting.finally(() => clearInterval(answering))
  expect(sessions.botRefOf(work)).toBeNull()
  expect(await h.readLimits(work)).toContain(expected)
})

it.each(STARTS)('keeps to where a Routine was made: %s', async (_name, start, expected) => {
  const h = await startHost()
  const from = await start(h)
  h.inside.routineTools.deps.gate = () => 'allow'
  const made = await h.inside.routineTools.call(
    { sessionId: from, project: h.host.project },
    'create_routine',
    {
      name: 'Check',
      prompt: 'Check the build',
      agent: 'codex',
      bot: null,
      project: h.host.project,
      schedule: { kind: 'every', minutes: 60 },
    },
  )
  expect(made.content[0]?.text).toContain('is created')
  const [routine] = (await h.window.request('routines.list', undefined)).routines
  const run = await h.window.request('routines.runNow', { routineId: routine!.id })
  let sessionId = ''
  await vi.waitFor(async () => {
    const { runs } = await h.window.request('routines.runs', { routineId: routine!.id })
    sessionId = runs.find((item) => item.id === run.id)?.sessionId ?? ''
    expect(sessionId).not.toBe('')
  })
  expect(await h.readLimits(sessionId)).toContain(expected)
})
