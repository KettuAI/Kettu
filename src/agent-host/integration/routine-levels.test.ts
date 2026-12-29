// A Routine keeps the origin and the level of the turn that made, changed or ran it, with a whole
// host, a scripted agent and a clock a test sets on.

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '@shared/bots'
import { EXTERNAL_MCP_CONN_PREFIX, EXTERNAL_MCP_STARTER } from '@shared/external-mcp'
import { pluginCallerId } from '@shared/plugin-caller'
import type { Routine } from '@shared/routines'
import { isHeldBack, routineHoldOf } from '@shared/routine-hold'
import { sanitizeRoutineTemplate, type PortableRoutineItem } from '../../main/sync/provider'
import type { ChannelInboundMessage } from '../bots/channels/types'
import type { InboundAnswer } from '../bots/channel-inbound'
import { signWebhookBody } from '../bots/webhooks'
import type { InstalledBotChannel } from '../plugins/service'
import type { RoutinesManager } from '../routines/manager'
import type { RoutineClock } from '../routines/scheduler'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import { startTestHost, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const HOUR = 3_600_000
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
    capabilities: { direct: true, group: true, pairing: true },
    roles: [
      { id: 'member', title: { en: 'Member' }, default: 'ask' },
      { id: 'lead', title: { en: 'Lead' }, default: 'act' },
    ],
  },
  permissions: ['bots.bridge'],
  missingRequiredSettings: [],
}

const hosts: TestHost[] = []
const folders: string[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  for (const folder of folders.splice(0)) {
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

async function keptFolder(): Promise<string> {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-routine-levels-')))
  folders.push(folder)
  return folder
}

/** The system's time, `skew` ahead; `forward` sets it on and wakes what waits for it. */
function movableClock(skew = 0) {
  const waiting = new Map<number, () => void>()
  let next = 0
  const clock: RoutineClock = {
    now: () => Date.now() + skew,
    setTimeout: (callback) => {
      waiting.set(++next, callback)
      return next
    },
    clearTimeout: (handle) => void waiting.delete(handle as number),
  }
  const forward = (ms: number) => {
    skew += ms
    const due = [...waiting.values()]
    waiting.clear()
    for (const callback of due) callback()
  }
  return { clock, forward }
}

interface ToolAnswer {
  content: { text?: string }[]
  isError?: boolean
}
type Tool = (
  caller: { sessionId: string; project: string },
  name: string,
  input: unknown,
) => Promise<ToolAnswer>
interface Inside {
  sessions: { findByAcp(agentId: string, acpSessionId: string): object | undefined }
  plugins: { botChannels(): InstalledBotChannel[] }
  pluginHost: {
    activate(pluginId: string, trigger: string): Promise<void>
    deliverEvent(pluginId: string, event: string, payload: unknown): Promise<void>
    hook(pluginId: string, event: string, payload: unknown): Promise<unknown[]>
  }
  routineTools: { call: Tool }
  artifactService: { sessionTools: { call: Tool } }
}
interface InsideBots {
  deps: { webhooks: object }
  channels: { roleLevel(bot: Bot, channelKey: string, chatId: string, role: string): string }
  channelInbound: { take(message: ChannelInboundMessage): Promise<InboundAnswer> }
}

async function startHost(userDataPath?: string, skew = 0) {
  const server = new FakeAppServer()
  server.on('turn/start', (_params, self) => ({ turn: turn(self.nextTurnId()) }))
  server.on('turn/interrupt', ({ threadId, turnId }, self) => {
    self.notify('turn/completed', { threadId, turn: turn(String(turnId), 'interrupted') })
    return {}
  })
  const { clock, forward } = movableClock(skew)
  const host = await startTestHost({
    fakeAppServer: server,
    routineClock: clock,
    ...(userDataPath ? { userDataPath } : {}),
  })
  hosts.push(host)
  const inside = host.host as unknown as Inside
  vi.spyOn(inside.plugins, 'botChannels').mockReturnValue([CHAT_CHANNEL])
  vi.spyOn(inside.pluginHost, 'activate').mockResolvedValue(undefined)
  vi.spyOn(inside.pluginHost, 'deliverEvent').mockResolvedValue(undefined)
  vi.spyOn(inside.pluginHost, 'hook').mockResolvedValue([])
  const secrets = new Map<string, string>()
  const { bots, sessions } = host.host
  const insideBots = bots as unknown as InsideBots
  insideBots.deps.webhooks = {
    secret: (id: string) => secrets.get(id) ?? 'whsec_test',
    setSecret: async (id: string, secret: string | null) => {
      if (secret !== null) secrets.set(id, secret)
    },
    baseUrl: () => 'https://hooks.example.test/',
    changed: () => {},
    fetch: async () => new Response(null, { status: 200 }),
  }
  const window = host.connect()
  await window.request('projects.add', { path: host.project })

  let count = 0
  /** A message from a channel: a group of the Bot's own, a comment thread, or a private chat. */
  const say = (
    bot: Bot,
    text: string,
    place: 'group' | 'thread' | 'private',
    role: string,
    access?: 'ask' | 'act',
  ) => {
    const level = insideBots.channels.roleLevel(bot, CHANNEL, 'room-1', role)
    const n = `${Date.now()}-${++count}`
    return insideBots.channelInbound.take({
      botId: bot.id,
      channelKey: CHANNEL,
      connectionId: place === 'thread' ? null : 'conn-1',
      channelTitle: 'Chat',
      channelShortLabel: 'CH',
      capabilities: { direct: true, group: true },
      dedupId: n,
      chatId: place === 'private' ? 'dm-1' : 'room-1',
      threadId: place === 'thread' ? 'topic-1' : null,
      messageId: n,
      deliveryId: n,
      senderId: 'someone',
      senderLabel: 'Someone',
      role,
      access: access ?? (level === 'full' ? 'act' : 'ask'),
      isDirect: place === 'private',
      text,
      ...(place === 'thread' ? { scope: 'team/app' } : {}),
    })
  }
  const call = (webhookId: string, text: string) => {
    const body = Buffer.from(JSON.stringify({ text }))
    const at = Math.floor(Date.now() / 1000)
    return bots.handleWebhookCall({
      deliveryId: `wh_${++count}`,
      entryId: webhookId,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-kettu-timestamp': String(at),
        'x-kettu-signature': signWebhookBody(secrets.get(webhookId) ?? 'whsec_test', at, body),
      },
      body,
      receivedAt: Date.now(),
    })
  }

  /** What Codex was told it may do in the turn whose prompt holds `text`. */
  const sandboxOf = async (text: string): Promise<string> => {
    const found = await vi.waitFor(
      () => {
        // The small model that titles a session gets the text too, in a thread of its own.
        const params = server.sent('turn/start').find((item) => {
          const { threadId } = item as { threadId: string }
          return inside.sessions.findByAcp('codex', threadId) && JSON.stringify(item).includes(text)
        })
        if (!params) throw new Error(`No turn has ${text}`)
        return params
      },
      { timeout: 8000 },
    )
    return (found.sandboxPolicy as { type: string }).type
  }

  /**
   * Calls a Routine tool as the agent of `sessionId` would; the owner answers its card with yes.
   * `asked` tells whether there was one.
   */
  const routine = async (sessionId: string, name: string, input: object) => {
    let asked = false
    let over = false
    const answer = inside.routineTools
      .call({ sessionId, project: host.project }, name, input)
      .finally(() => (over = true))
    while (!over) {
      const { entries } = await sessions.snapshot(sessionId)
      const card = entries.find((entry) => entry.kind === 'routine_change' && !entry.outcome)
      if (card && !asked) {
        asked = true
        await window.request('routines.answerChange', {
          sessionId,
          entryId: card.id,
          decision: 'confirm',
        })
      }
      await new Promise((done) => setTimeout(done, 5))
    }
    const { content, isError } = await answer
    if (isError) throw new Error(content[0]?.text)
    return { asked }
  }
  const routines = async () => (await window.request('routines.list', undefined)).routines

  /** The session of the Routine's latest run, once its prompt reached the agent. */
  const runOf = async (routineId: string, text: string) => {
    await sandboxOf(text)
    return vi.waitFor(async () => {
      const { runs } = await window.request('routines.runs', { routineId })
      const id = runs[0]?.sessionId
      if (!id) throw new Error('The run has no session yet')
      return { sessionId: id, trigger: runs[0]!.trigger }
    })
  }

  /** What Kettu and the agent go by for the session whose turn holds `text`. */
  const facts = async (sessionId: string, text: string) => ({
    came: sessions.cameThroughChannel(sessionId),
    origin: sessions.turnOrigin(sessionId),
    tier: sessions.accessTier(sessionId),
    sandbox: await sandboxOf(text),
  })
  const stop = async () => {
    hosts.splice(hosts.indexOf(host), 1)
    await host.stop()
  }
  return {
    host,
    window,
    bots,
    sessions,
    inside,
    forward,
    say,
    call,
    routine,
    routines,
    runOf,
    facts,
    sandboxOf,
    stop,
  }
}

type Host = Awaited<ReturnType<typeof startHost>>

async function makeBot(h: Host, level: 'read' | 'full') {
  const { id } = await h.bots.create({
    name: 'Ops',
    handle: 'ops',
    agentId: 'codex',
    grants: [{ kind: 'project', hostId: null, path: h.host.project, level: 'full' }],
  })
  await h.bots.bindChannel(id, CHANNEL, {
    enabled: true,
    access: { member: level === 'full' ? 'act' : 'ask' },
  })
  return id
}

const chatSession = (h: Host, botId: string) =>
  vi.waitFor(async () => {
    const chat = (await h.bots.get(botId)).chats?.find((item) => item.kind === 'channel')
    if (!chat?.sessionId) throw new Error('The chat has no session yet')
    return chat.sessionId
  })
const workSession = (h: Host, botId: string) =>
  vi.waitFor(async () => {
    const [work] = await h.bots.workOf(botId)
    if (!work?.sessionId) throw new Error(work?.error ?? 'No work yet')
    return work.sessionId
  })

/** Each way a turn from outside starts, with the session it runs in while it runs. */
const OUTSIDE = {
  'a group': async (h: Host, level: 'read' | 'full' = 'read') => {
    const botId = await makeBot(h, level)
    await h.say(await h.bots.get(botId), 'asked outside', 'group', 'member')
    await h.sandboxOf('asked outside')
    return chatSession(h, botId)
  },
  'a comment': async (h: Host, level: 'read' | 'full' = 'read') => {
    const botId = await makeBot(h, level)
    await h.say(await h.bots.get(botId), 'asked outside', 'thread', 'member')
    await h.sandboxOf('asked outside')
    return workSession(h, botId)
  },
  'a webhook': async (h: Host, level: 'read' | 'full' = 'read') => {
    const botId = await makeBot(h, level)
    const { webhookId } = await h.bots.createWebhook(botId, {
      name: 'CI',
      instruction: 'Look into it.',
      maxLevel: level,
      project: { hostId: null, path: h.host.project, name: 'project' },
    })
    if ((await h.bots.get(botId)).grantHolds?.length) {
      await h.bots.confirmGrant(botId, { kind: 'webhook', webhookId })
    }
    expect(await h.call(webhookId, 'asked outside')).toEqual({ status: 'accepted' })
    await h.sandboxOf('asked outside')
    return workSession(h, botId)
  },
} as const
const SOURCES = Object.keys(OUTSIDE) as (keyof typeof OUTSIDE)[]

/** The owner's private chat on a paired device, in the turn their message set off. */
async function privateChat(h: Host, access: 'ask' | 'act') {
  const botId = await makeBot(h, 'read')
  await h.say(await h.bots.get(botId), 'asked in private', 'private', 'owner', access)
  await h.sandboxOf('asked in private')
  return chatSession(h, botId)
}

/** A session of the owner's in full access, in a turn of their own. */
async function ownSession(h: Host) {
  const { id } = await h.window.request('sessions.create', {
    agentId: 'codex',
    projectPath: h.host.project,
    options: { mode: 'agent-full-access' },
    prompt: [{ type: 'text', text: 'my own words' }],
  })
  expect(await h.sandboxOf('my own words')).toBe('dangerFullAccess')
  return id
}

const everyHour = { kind: 'every', minutes: 60 }
const wide = (h: Host) => ({
  name: 'Check',
  prompt: 'run this later',
  agent: 'codex',
  bot: null,
  project: h.host.project,
  schedule: everyHour,
  permissionMode: 'full-access',
})

/** A Routine the owner made in Kettu, which runs in full access. */
const ownRoutine = async (h: Host, changes: object = {}) =>
  (
    await h.window.request('routines.create', {
      name: 'Mine',
      prompt: 'my own routine',
      agentId: 'codex',
      projectPath: h.host.project,
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: Date.now() } },
      scope: { level: 'commands', web: false },
      permissionMode: 'full-access',
      timeLimitMinutes: 60,
      keptRunSessions: 100,
      ...changes,
    } as never)
  ).id

/** The Routine a session makes with `input`, run once its time comes. */
async function made(h: Host, sessionId: string, input: object) {
  const { asked } = await h.routine(sessionId, 'create_routine', input)
  const [routine] = await h.routines()
  h.forward(HOUR + 60_000)
  const run = await h.runOf(routine!.id, 'run this later')
  return { asked, routineId: routine!.id, ...run }
}

describe.each(SOURCES)('a Routine made from %s that may only read', (source) => {
  it('waits for the owner, and its run knows it came through a channel', async () => {
    const h = await startHost()
    const run = await made(h, await OUTSIDE[source](h), wide(h))
    expect(run).toMatchObject({ asked: true, trigger: 'schedule' })
    expect(h.sessions.cameThroughChannel(run.sessionId)).toBe(true)
  })

  it('runs as a turn from outside', async () => {
    const h = await startHost()
    const run = await made(h, await OUTSIDE[source](h), wide(h))
    const { origin, tier } = await h.facts(run.sessionId, 'run this later')
    expect({ origin, full: tier === 'full' }).toEqual({ origin: 'outside', full: false })
  })

  it('runs at the level of that turn', async () => {
    const h = await startHost()
    const from = await OUTSIDE[source](h)
    expect(await h.sandboxOf('asked outside')).toBe('readOnly')
    await made(h, from, wide(h))
    expect(await h.sandboxOf('run this later')).toBe('readOnly')
  })

  it('runs at that level too when it names no mode', async () => {
    const h = await startHost()
    const plain = { ...wide(h), permissionMode: null, scope: 'commands' }
    await made(h, await OUTSIDE[source](h), plain)
    expect(await h.sandboxOf('run this later')).toBe('readOnly')
  })
})

it('the run of a Routine made from a group asks before it makes another, as that group does', async () => {
  const h = await startHost()
  const run = await made(h, await OUTSIDE['a group'](h), wide(h))
  expect(run.asked).toBe(true)
  const next = { ...wide(h), name: 'Next', prompt: 'one more' }
  expect(await h.routine(run.sessionId, 'create_routine', next)).toEqual({ asked: true })
})

it('a Routine made from a group that may act runs as a turn from outside', async () => {
  const h = await startHost()
  const run = await made(h, await OUTSIDE['a group'](h, 'full'), wide(h))
  expect(run.asked).toBe(true)
  const { origin, tier } = await h.facts(run.sessionId, 'run this later')
  expect({ origin, full: tier === 'full' }).toEqual({ origin: 'outside', full: false })
})

describe("a Routine made from the owner's private chat", () => {
  it('knows it came through a channel, and is still the own work of the owner', async () => {
    const h = await startHost()
    const run = await made(h, await privateChat(h, 'act'), wide(h))
    expect(await h.facts(run.sessionId, 'run this later')).toEqual({
      came: true,
      origin: 'unattended',
      tier: 'full',
      sandbox: 'dangerFullAccess',
    })
  })

  it('waits for the owner where that chat may only ask, and runs at its level', async () => {
    const h = await startHost()
    const from = await privateChat(h, 'ask')
    expect(await h.sandboxOf('asked in private')).toBe('readOnly')
    const run = await made(h, from, wide(h))
    expect(run.asked).toBe(true)
    expect(await h.sandboxOf('run this later')).toBe('readOnly')
  })
})

describe('a Routine of the owner changed from a group that may only read', () => {
  const CHANGES = [
    ['its prompt', async () => ({ prompt: 'run this later' })],
    [
      'its mode',
      async () => ({ prompt: 'run this later', permissionMode: 'full-access' }),
      { permissionMode: null, scope: { level: 'read', web: false } },
    ],
    [
      'its agent',
      async () => ({ prompt: 'run this later', agent: 'codex' }),
      { agentId: 'fake-agent' },
    ],
    [
      'its project',
      async (h: Host) => {
        const other = path.join(h.host.dir, 'other')
        await mkdir(other)
        await h.window.request('projects.add', { path: other })
        return { prompt: 'run this later', project: other }
      },
    ],
  ] as const

  async function changed(
    h: Host,
    input: (h: Host) => Promise<object>,
    before: object | undefined,
  ): Promise<string> {
    const routineId = await ownRoutine(h, before)
    const from = await OUTSIDE['a group'](h)
    const change = { routine: routineId, ...(await input(h)) }
    expect(await h.routine(from, 'update_routine', change)).toEqual({ asked: true })
    h.forward(HOUR + 60_000)
    return (await h.runOf(routineId, 'run this later')).sessionId
  }

  it.each(CHANGES)('knows it came through a channel: %s', async (_what, input, before?) => {
    const h = await startHost()
    expect(h.sessions.cameThroughChannel(await changed(h, input, before))).toBe(true)
  })

  it.each(CHANGES)('runs as a turn from outside: %s', async (_what, input, before?) => {
    const h = await startHost()
    const { origin, tier } = await h.facts(await changed(h, input, before), 'run this later')
    expect({ origin, full: tier === 'full' }).toEqual({ origin: 'outside', full: false })
  })

  it.each(CHANGES)('runs at the level of that turn: %s', async (_what, input, before?) => {
    const h = await startHost()
    await changed(h, input, before)
    expect(await h.sandboxOf('run this later')).toBe('readOnly')
  })
})

describe('a Routine of the owner run from a group that may only read', () => {
  async function ranNow(h: Host) {
    const routineId = await ownRoutine(h)
    const from = await OUTSIDE['a group'](h)
    expect(await h.routine(from, 'run_routine', { routine: routineId })).toEqual({ asked: true })
    return { routineId, ...(await h.runOf(routineId, 'my own routine')) }
  }

  it('knows that run came through a channel, and only that run', async () => {
    const h = await startHost()
    const run = await ranNow(h)
    expect(run.trigger).toBe('manual')
    expect(h.sessions.cameThroughChannel(run.sessionId)).toBe(true)
    await h.sessions.cancel(run.sessionId)
    await vi.waitFor(async () => expect((await h.routines())[0]!.activeRun).toBeNull())
    h.forward(HOUR + 60_000)
    const later = await vi.waitFor(async () => {
      const { runs } = await h.window.request('routines.runs', { routineId: run.routineId })
      if (runs.length < 2 || !runs[0]!.sessionId) throw new Error('Not run again yet')
      return runs[0]!.sessionId
    })
    expect(h.sessions.cameThroughChannel(later)).toBe(false)
  })

  it('runs as a turn from outside', async () => {
    const h = await startHost()
    const { origin, tier } = await h.facts((await ranNow(h)).sessionId, 'my own routine')
    expect({ origin, full: tier === 'full' }).toEqual({ origin: 'outside', full: false })
  })

  it('runs at the level of that turn', async () => {
    const h = await startHost()
    await ranNow(h)
    expect(await h.sandboxOf('my own routine')).toBe('readOnly')
  })
})

describe('a Routine made from a group whose time comes after a restart', () => {
  async function restarted() {
    const folder = await keptFolder()
    const first = await startHost(folder)
    await first.routine(await OUTSIDE['a group'](first), 'create_routine', wide(first))
    const [routine] = await first.routines()
    await first.stop()
    const h = await startHost(folder, HOUR + 60_000)
    h.forward(60_000)
    return { h, ...(await h.runOf(routine!.id, 'run this later')) }
  }

  it('knows it came through a channel', async () => {
    const { h, sessionId } = await restarted()
    expect(h.sessions.cameThroughChannel(sessionId)).toBe(true)
  })

  it('runs as a turn from outside', async () => {
    const { h, sessionId } = await restarted()
    const { origin, tier } = await h.facts(sessionId, 'run this later')
    expect({ origin, full: tier === 'full' }).toEqual({ origin: 'outside', full: false })
  })

  it('runs at the level of that turn', async () => {
    const { h } = await restarted()
    expect(await h.sandboxOf('run this later')).toBe('readOnly')
  })
})

describe('what the run of a Routine made from a group starts', () => {
  const start = async (h: Host, sessionId: string) => {
    const answer = await h.inside.artifactService.sessionTools.call(
      { sessionId, project: h.host.project },
      'start_session',
      { prompt: 'passed on', project: h.host.project, agent: 'codex', report: false },
    )
    expect(answer.isError, answer.content[0]?.text).toBeFalsy()
    await h.sandboxOf('passed on')
  }

  async function session(h: Host) {
    const from = await OUTSIDE['a group'](h)
    const run = await made(h, from, { ...wide(h), allowSubsessions: true })
    const before = new Set(h.sessions.list().map((item) => item.id))
    await start(h, run.sessionId)
    return h.sessions.list().find((item) => !before.has(item.id))!.id
  }

  /** The Routine is the Bot's and runs in its own folder, so what it starts is the Bot's work. */
  async function botWork(h: Host) {
    const from = await OUTSIDE['a group'](h)
    const [bot] = (await h.bots.list()).bots
    const input = { ...wide(h), bot: bot!.id, project: null, allowSubsessions: true }
    await made(h, from, input)
    const run = (await h.bots.workOf(bot!.id)).find((item) => item.source.kind === 'routine')!
    await start(h, run.sessionId!)
    return vi.waitFor(async () => {
      const work = (await h.bots.workOf(bot!.id)).find((item) => item.prompt.includes('passed on'))
      if (!work?.sessionId) throw new Error(work?.error ?? 'No work yet')
      return work.sessionId
    })
  }

  describe.each([
    ['a session', session],
    ["a Bot's work", botWork],
  ] as const)('%s', (_what, open) => {
    it('knows it came through a channel', async () => {
      const h = await startHost()
      expect(h.sessions.cameThroughChannel(await open(h))).toBe(true)
    })

    it('runs as a turn from outside', async () => {
      const h = await startHost()
      const { origin, tier } = await h.facts(await open(h), 'passed on')
      expect({ origin, full: tier === 'full' }).toEqual({ origin: 'outside', full: false })
    })

    it('runs at the level of that turn', async () => {
      const h = await startHost()
      await open(h)
      expect(await h.sandboxOf('passed on')).toBe('readOnly')
    })
  })
})

describe('a Routine of the owner', () => {
  const OWN = {
    came: false,
    origin: 'unattended',
    tier: 'full',
    sandbox: 'dangerFullAccess',
  }

  it('stays off when created disabled through the host (#12253)', async () => {
    const h = await startHost()
    const id = await ownRoutine(h, { enabled: false })
    expect(await h.routines()).toMatchObject([
      { id, enabled: false, state: 'off', nextRunAt: null },
    ])
  })

  it('runs as they set it when their session made it, without a card', async () => {
    const h = await startHost()
    const run = await made(h, await ownSession(h), wide(h))
    expect(run.asked).toBe(false)
    expect(await h.facts(run.sessionId, 'run this later')).toEqual(OWN)
  })

  it('runs as they set it when they made it on its page', async () => {
    const h = await startHost()
    const routineId = await ownRoutine(h)
    h.forward(HOUR + 60_000)
    const { sessionId } = await h.runOf(routineId, 'my own routine')
    expect(await h.facts(sessionId, 'my own routine')).toEqual(OWN)
  })
})

describe('what a caller without a session makes', () => {
  it('is marked as not the own of the owner, and a session that is gone may make nothing', async () => {
    const { sessions } = (await startHost()).host.host
    for (const caller of [
      pluginCallerId('night-shift', 0),
      EXTERNAL_MCP_STARTER,
      `${EXTERNAL_MCP_CONN_PREFIX}1`,
    ]) {
      expect(sessions.routineHold(caller), caller).toEqual({ outside: false, level: 'full' })
    }
    expect(() => sessions.routineHold('gone')).toThrow('no longer exists')
  })
})

describe('a Routine changed from a group, synced to another computer that has it on', () => {
  it('still knows there that it came through a channel', async () => {
    const h = await startHost()
    const routineId = await ownRoutine(h)
    const { routines } = h.host.host as unknown as {
      routines: {
        listRawForSync(): Promise<Routine[]>
        syncUpsertTemplate(item: object): Promise<{ status: string }>
      }
    }
    const from = await OUTSIDE['a group'](h)
    await h.routine(from, 'update_routine', { routine: routineId, prompt: 'run this later' })
    const item = sanitizeRoutineTemplate((await routines.listRawForSync())[0]!)

    const there = await startHost()
    const far = there.host.host as unknown as { routines: typeof routines }
    const theirs = await ownRoutine(there)
    expect(await far.routines.syncUpsertTemplate({ ...item, id: theirs })).toEqual({
      status: 'updated',
    })
    there.forward(HOUR + 60_000)
    const run = await there.runOf(theirs, 'run this later')
    expect(there.sessions.cameThroughChannel(run.sessionId)).toBe(true)
  })
})

describe('a Routine changed from a group, once the owner acts on its page', () => {
  async function changed(h: Host) {
    const routineId = await ownRoutine(h)
    const from = await OUTSIDE['a group'](h)
    await h.routine(from, 'update_routine', { routine: routineId, prompt: 'run this later' })
    return routineId
  }

  it('runs as they set it after they save a change', async () => {
    const h = await startHost()
    const routineId = await changed(h)
    await h.window.request('routines.update', { routineId, changes: { name: 'Checked' } })
    h.forward(HOUR + 60_000)
    const { sessionId } = await h.runOf(routineId, 'run this later')
    expect(await h.facts(sessionId, 'run this later')).toEqual({
      came: false,
      origin: 'unattended',
      tier: 'full',
      sandbox: 'dangerFullAccess',
    })
  })

  it('keeps its level when they only turn it off and on, or run it now', async () => {
    const h = await startHost()
    const routineId = await changed(h)
    for (const enabled of [false, true]) {
      await h.window.request('routines.update', { routineId, changes: { enabled } })
    }
    await h.window.request('routines.runNow', { routineId })
    const { sessionId } = await h.runOf(routineId, 'run this later')
    const { origin, sandbox } = await h.facts(sessionId, 'run this later')
    expect({ origin, sandbox }).toEqual({ origin: 'outside', sandbox: 'readOnly' })
  })
})

it('a Routine changed at several levels keeps the lowest', async () => {
  const h = await startHost()
  const { routines } = h.host.host as unknown as { routines: RoutinesManager }
  const id = await ownRoutine(h)
  await routines.update(id, { prompt: 'one' }, { outside: false, level: 'read' })
  await routines.update(id, { prompt: 'two' }, { outside: true, level: 'full' })
  await routines.update(id, { prompt: 'three' }, null)
  expect((await h.routines())[0]!.hold).toEqual({ outside: true, level: 'read' })
})

it('a Routine marked before levels were kept runs as it is set, and nothing is said of it', async () => {
  const folder = await keptFolder()
  const first = await startHost(folder)
  const routineId = await ownRoutine(first)
  await first.stop()
  const file = path.join(folder, 'state', 'routines.json')
  const stored = JSON.parse(await readFile(file, 'utf8')) as { routines: Routine[] }
  expect(stored.routines).toHaveLength(1)
  stored.routines[0]!.startedOutside = true
  await writeFile(file, JSON.stringify(stored))

  const h = await startHost(folder, HOUR + 60_000)
  const [routine] = await h.routines()
  expect(routine).toMatchObject({ startedOutside: true })
  expect(isHeldBack(routineHoldOf(routine!)!)).toBe(false)
  h.forward(60_000)
  const { sessionId } = await h.runOf(routineId, 'my own routine')
  expect(await h.facts(sessionId, 'my own routine')).toEqual({
    came: true,
    origin: 'unattended',
    tier: 'full',
    sandbox: 'dangerFullAccess',
  })
})

it('refuses a session that is gone, rather than take it for one without a limit', async () => {
  const h = await startHost()
  const routineId = await ownRoutine(h)
  const before = await h.routines()
  const caller = { sessionId: 'gone-session', project: h.host.project }
  for (const [name, input] of [
    ['create_routine', wide(h)],
    ['update_routine', { routine: routineId, prompt: 'another' }],
    ['delete_routine', { routine: routineId }],
    ['run_routine', { routine: routineId }],
  ] as const) {
    await expect(h.inside.routineTools.call(caller, name, input), name).rejects.toThrow(
      'This session no longer exists',
    )
  }
  expect(await h.routines()).toEqual(before)
})

describe('a synced Routine', () => {
  async function synced(change: (item: PortableRoutineItem) => object) {
    const h = await startHost()
    const { routines } = h.host.host as unknown as { routines: RoutinesManager }
    const id = await ownRoutine(h)
    const item = sanitizeRoutineTemplate((await routines.listRawForSync())[0]!)
    expect(item.hold).toBeNull()
    await routines.syncUpsertTemplate({ ...item, ...change(item) } as PortableRoutineItem)
    const all = await routines.listRawForSync()
    return { h, id, routines, item, hold: (at: number) => all[at]!.hold ?? null }
  }
  const READS = { outside: true, level: 'read' }

  it('gets no level from a computer that sends none', async () => {
    const changed = await synced(() => ({ hold: undefined, prompt: 'another' }))
    expect(changed.hold(0)).toBeNull()
    const made = await synced(() => ({ hold: undefined, id: 'r-0123456789ab' }))
    expect(made.hold(1)).toBeNull()
  })

  it('keeps the level it has when such a computer changes it', async () => {
    const { routines, item } = await synced(() => ({ hold: READS }))
    const older = { ...item, hold: undefined, prompt: 'another' }
    await routines.syncUpsertTemplate(older as unknown as PortableRoutineItem)
    expect((await routines.listRawForSync())[0]).toMatchObject({ prompt: 'another', hold: READS })
  })

  it("is the owner's own again once they saved it on another computer", async () => {
    const { routines, item, id } = await synced(() => ({ hold: READS }))
    expect((await routines.listRawForSync())[0]!.hold).toEqual(READS)
    await routines.syncUpsertTemplate(item)
    const [routine] = await routines.listRawForSync()
    expect(routine).toMatchObject({ id })
    expect(routine!.hold).toBeUndefined()
  })
})
