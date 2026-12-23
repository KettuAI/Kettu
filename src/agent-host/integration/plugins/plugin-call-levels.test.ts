// What a plugin does while a session's agent calls one of its tools goes no further than that
// session: a whole agent host, a real script in the sandbox, a group's chat and scripted agents.

import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginControls } from '@shared/plugin-controls'
import { pluginToolName } from '@shared/plugins'
import { isHeldBack, MARK_ONLY, routineHoldOf } from '@shared/routine-hold'
import type { ChannelInboundMessage } from '../../bots/channels/types'
import type { InboundAnswer } from '../../bots/channel-inbound'
import type { PluginHostClient } from '../../plugin-runtime/client'
import type { PluginKettuToolResult } from '../../plugin-runtime/kettu-tools'
import type { PluginTools } from '../../plugin-runtime/tools'
import type { InstalledBotChannel, PluginsService } from '../../plugins/service'
import { FakeAppServer, turn } from '../../testing/fake-app-server'
import { startTestHost, type TestHost } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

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
    roles: [{ id: 'member', title: { en: 'Member' }, default: 'ask' }],
  },
  permissions: ['bots.bridge'],
  missingRequiredSettings: [],
}

/** `act` does the steps it is given, `run` the same as the plugin's own work, as for a button. */
const SCRIPT = `
  const flags = new Set()
  const gates = new Map()
  const queue = []
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
  const gate = (name) => {
    if (!gates.has(name)) {
      let open
      const opened = new Promise((done) => (open = done))
      gates.set(name, { opened, open })
    }
    return gates.get(name)
  }
  const queued = (step) => new Promise((done, fail) => queue.push({ step, done, fail }))
  const loop = async () => {
    for (;;) {
      await exports.work()
      await sleep(5)
    }
  }
  async function step([kind, ...args]) {
    if (kind === 'call') return kettu.call(...args)
    if (kind === 'begun') flags.add(args[0])
    if (kind === 'until') while (!flags.has(args[0])) await sleep(5)
    if (kind === 'gate') await gate(args[0]).opened
    if (kind === 'queue') return queued(args)
    if (kind === 'race') return Promise.race([queued(args), sleep(30_000)])
    if (kind === 'poll') {
      let answer
      queued(args).then((value) => (answer = value))
      while (!answer) await sleep(5)
      return answer
    }
    if (kind === 'loop') void loop()
    return null
  }
  async function all(steps) {
    const answers = []
    for (const one of steps) answers.push(await step(one))
    return answers
  }
  exports.act = async ({ steps, after }) => {
    if (after) setTimeout(() => all(JSON.parse(after)).catch((e) => console.error(e)), 20)
    return JSON.stringify(await all(JSON.parse(steps)))
  }
  exports.run = (steps) => all(steps)
  exports.has = (name) => flags.has(name)
  exports.flag = (name) => { flags.add(name) }
  exports.open = (name) => gate(name).open()
  exports.add = (step) => { queued(step) }
  exports.work = async () => {
    for (const { step: one, done, fail } of queue.splice(0)) await step(one).then(done, fail)
  }
`

type Step = [kind: string, ...args: unknown[]]
const tool = (name: string, input: unknown, options: unknown = {}): Step => [
  'call',
  'tools.call',
  name,
  input,
  options,
]
const routineOf = (name: string, more: object = {}): Step =>
  tool('create_routine', {
    name,
    prompt: 'Look around.',
    agent: 'codex',
    schedule: { kind: 'weekly', days: [1], time: '03:00' },
    ...more,
  })

const READ = { outside: true, level: 'read' }

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

async function start(widestMode: PluginControls['widestMode'] = 'full-access') {
  const server = new FakeAppServer()
  server.on('turn/start', (_params, self) => ({ turn: turn(self.nextTurnId()) }))
  server.on('turn/interrupt', ({ threadId, turnId }, self) => {
    self.notify('turn/completed', { threadId, turn: turn(String(turnId), 'interrupted') })
    return {}
  })
  const host = await startTestHost({ pluginHost: true, fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()
  await window.request('projects.add', { path: host.project })
  const inside = host.host as unknown as {
    plugins: PluginsService
    pluginHost: PluginHostClient
    pluginTools: PluginTools
  }

  const dir = await tempFolder('kettu-plugin-levels-')
  await writeFile(path.join(dir, 'main.js'), SCRIPT)
  await writeFile(
    path.join(dir, 'plugin.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
      name: 'helper',
      displayName: 'Helper',
      version: '1.0.0',
      extensions: {
        'sh.kettu': {
          format: 1,
          api: 1,
          script: './main.js',
          permissions: [
            'tools',
            'automation',
            'bots.manage',
            'sessions.start',
            'sessions.control',
            'sessions.summary',
            'settings.write',
          ],
          actions: [{ id: 'go', title: { en: 'Go' } }],
          tools: [
            {
              name: 'act',
              description: 'Acts.',
              inputSchema: {
                type: 'object',
                properties: { steps: { type: 'string' }, after: { type: 'string' } },
              },
            },
          ],
        },
      },
    }),
  )
  const plan = await window.request('plugins.inspect', { source: { kind: 'local', path: dir } })
  const { id: pluginId } = await window.request('plugins.install', { token: plan.token })
  await window.request('plugins.setControls', { pluginId, controls: { widestMode } })
  await inside.pluginHost.activate(pluginId, 'action:go')

  const { bots, sessions } = host.host
  vi.spyOn(inside.plugins, 'botChannels').mockReturnValue([CHAT_CHANNEL])
  const { activate, deliverEvent, hook } = inside.pluginHost
  // The chat's own plugin is not there: what is sent to it goes nowhere.
  vi.spyOn(inside.pluginHost, 'activate').mockImplementation(async (id, trigger) => {
    if (id !== 'chat') await activate.call(inside.pluginHost, id, trigger)
  })
  vi.spyOn(inside.pluginHost, 'deliverEvent').mockImplementation(async (id, name, payload) => {
    if (id !== 'chat') await deliverEvent.call(inside.pluginHost, id, name, payload)
  })
  vi.spyOn(inside.pluginHost, 'hook').mockImplementation(async (id, ...rest) =>
    id === 'chat' ? [] : hook.call(inside.pluginHost, id, ...rest),
  )

  const turnWith = (text: string) =>
    vi.waitFor(
      () => {
        // The whole prompt, since the turn that titles the session quotes it.
        const sent = server
          .sent('turn/start')
          .find(({ input }) => (input as { text?: string }[]).some((part) => part.text === text))
        if (!sent) throw new Error(`No turn has ${text}`)
        return (sent.sandboxPolicy as { type: string } | undefined)?.type ?? 'own'
      },
      { timeout: 8000 },
    )
  /** The session of a group's chat, whose members may do as much as `level`. */
  const group = async (level: 'read' | 'full' = 'read', handle = 'ops') => {
    const { id: botId } = await bots.create({
      name: handle,
      handle,
      agentId: 'codex',
      grants: [{ kind: 'project', hostId: null, path: host.project, level: 'full' }],
    })
    const members = (access: 'ask' | 'act') =>
      bots.bindChannel(botId, CHANNEL, { enabled: true, access: { member: access } })
    await members(level === 'full' ? 'act' : 'ask')
    const inbound = bots as unknown as {
      channelInbound: { take(message: ChannelInboundMessage): Promise<InboundAnswer> }
    }
    await inbound.channelInbound.take({
      botId,
      channelKey: CHANNEL,
      connectionId: 'conn-1',
      channelTitle: 'Chat',
      channelShortLabel: 'CH',
      capabilities: { direct: true, group: true },
      dedupId: `m-${handle}`,
      chatId: `room-${handle}`,
      threadId: null,
      messageId: `m-${handle}`,
      deliveryId: `m-${handle}`,
      senderId: 'someone',
      senderLabel: 'Someone',
      role: 'member',
      access: level === 'full' ? 'act' : 'ask',
      isDirect: false,
      text: `asked in the group of ${handle}`,
    })
    await turnWith(`asked in the group of ${handle}`)
    const sessionId = await vi.waitFor(async () => {
      const chat = (await bots.get(botId)).chats?.find((item) => item.kind === 'channel')
      if (!chat?.sessionId) throw new Error('The chat has no session yet')
      return chat.sessionId
    })
    return { botId, sessionId, members }
  }
  /** A session of the owner's own, in the middle of what they asked. */
  const own = async (text = 'asked by the owner') => {
    const { id } = await window.request('sessions.create', {
      agentId: 'codex',
      projectPath: host.project,
      prompt: [{ type: 'text', text }],
    })
    await turnWith(text)
    return id
  }

  const name = pluginToolName('helper', 'act')
  /** What the session's agent gets for a call of the plugin's tool that does `steps`. */
  const act = async (sessionId: string | null, steps: Step[], after?: Step[]) => {
    const input = {
      steps: JSON.stringify(steps),
      ...(after ? { after: JSON.stringify(after) } : {}),
    }
    const { content, isError } = await inside.pluginTools.call(name, input, sessionId)
    const [item] = content
    const text = item?.type === 'text' ? item.text : ''
    if (isError) throw new Error(text)
    return JSON.parse(text) as unknown[]
  }
  const call = (fn: string, ...args: unknown[]) => inside.pluginHost.call(pluginId, fn, args)
  const holds = async () => {
    const { routines } = await window.request('routines.list', undefined)
    return Object.fromEntries(routines.map((item) => [item.name, routineHoldOf(item)]))
  }
  const started = () => sessions.startedBy(`plugin:${pluginId}`).map(({ id }) => id)
  return {
    host,
    window,
    bots,
    sessions,
    server,
    pluginId,
    turnWith,
    group,
    own,
    act,
    call,
    holds,
    started,
  }
}

const ok = (answer: unknown): PluginKettuToolResult => {
  const result = answer as PluginKettuToolResult
  expect(result.failed, result.text).toBe(false)
  return result
}

describe('what a plugin does while a session calls its tool', () => {
  it('makes a Routine that goes no further than the session', async () => {
    const h = await start()
    const { sessionId } = await h.group()
    ok((await h.act(sessionId, [routineOf('Nightly')]))[0])
    expect(await h.holds()).toEqual({ Nightly: READ })
    await expect(
      h.act(sessionId, [routineOf('Wide', { permissionMode: 'full-access' })]),
    ).rejects.toThrow('goes further')
  })

  it('changes and runs a Routine of the owner no further than the session', async () => {
    const h = await start()
    const { sessionId } = await h.group()
    const draft = {
      name: 'Mine',
      prompt: 'Tidy the project up.',
      agentId: 'codex',
      projectPath: h.host.project,
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '03:00' } },
      scope: { level: 'commands', web: false },
      permissionMode: 'full-access',
      timeLimitMinutes: 60,
      keptRunSessions: 100,
    }
    const made = await h.window.request('routines.create', draft as never)
    const routine = (made as { id: string }).id
    ok((await h.act(sessionId, [tool('run_routine', { routine })]))[0])
    expect(await h.turnWith('Tidy the project up.')).toBe('readOnly')
    expect(await h.holds()).toEqual({ Mine: null })
    ok((await h.act(sessionId, [tool('update_routine', { routine, name: 'Theirs' })]))[0])
    expect(await h.holds()).toEqual({ Theirs: READ })
  })

  it.each([
    [
      'the start_session tool',
      (project: string): Step =>
        tool('start_session', { prompt: 'Work on it.', agent: 'codex' }, { project }),
    ],
    [
      'sessions.start',
      (project: string): Step => [
        'call',
        'sessions.start',
        { prompt: 'Work on it.', agent: 'codex', project, mode: 'full-access' },
      ],
    ],
  ])('starts a session with %s that only reads', async (_, step) => {
    const h = await start()
    const { sessionId } = await h.group()
    await h.act(sessionId, [step(h.host.project)])
    const [id] = h.started()
    expect(await h.turnWith('Work on it.')).toBe('readOnly')
    expect(h.sessions.turnOrigin(id!)).toBe('outside')
    expect(h.sessions.accessTier(id!)).toBe('ask')
    // So is the mode it keeps, which the owner's own next turn runs in.
    await h.window.open(id!)
    await h.window.request('sessions.cancel', { sessionId: id! })
    await h.window.untilStatus(id!, 'ready')
    await h.window.request('sessions.prompt', {
      sessionId: id!,
      content: [{ type: 'text', text: 'Go on yourself.' }],
    })
    expect(await h.turnWith('Go on yourself.')).toBe('readOnly')
  })

  it.each([
    [
      'the send_message tool',
      (id: string): Step => tool('send_message', { id, text: 'Change it.' }),
    ],
    ['sessions.send', (id: string): Step => ['call', 'sessions.send', { id, text: 'Change it.' }]],
  ])('messages a session of the owner with %s as from outside', async (_, step) => {
    const h = await start()
    const target = await h.own('a target of the owner')
    await h.window.request('sessions.cancel', { sessionId: target })
    await h.window.untilStatus(target, 'ready')
    const { sessionId } = await h.group()
    await h.act(sessionId, [step(target)])
    expect(await h.turnWith('Change it.')).toBe('readOnly')
    expect(h.sessions.turnOrigin(target)).toBe('outside')
  })

  it('makes no Bot, and hands none a job, for a session that only reads', async () => {
    const h = await start()
    const { sessionId } = await h.group()
    const { id: other } = await h.bots.create({ name: 'Dev', handle: 'dev', agentId: 'codex' })
    const [made, handed] = (await h.act(sessionId, [
      tool('create_bot', { name: 'New', handle: 'new', description: 'Helps.' }),
      tool('handoff_to_bot', { bot: '@dev', text: 'Do this.' }),
    ])) as PluginKettuToolResult[]
    expect(made).toMatchObject({ failed: true })
    expect(handed).toMatchObject({ failed: true })
    expect((await h.bots.list()).bots.map(({ handle }) => handle).sort()).toEqual(['dev', 'ops'])
    expect(await h.bots.workOf(other)).toEqual([])
  })

  it('hands a Bot a job as from outside for a session that may do more', async () => {
    const h = await start()
    const { sessionId } = await h.group('full')
    const { id: other } = await h.bots.create({ name: 'Dev', handle: 'dev', agentId: 'codex' })
    ok((await h.act(sessionId, [tool('handoff_to_bot', { bot: '@dev', text: 'Do this.' })]))[0])
    expect(await h.bots.workOf(other)).toMatchObject([{ handoffOrigin: 'outside' }])
  })

  it('keeps to the session in what it does once the tool has answered', async () => {
    const h = await start()
    const { sessionId } = await h.group()
    await h.act(sessionId, [], [['until', 'later'], routineOf('Later')])
    await h.call('flag', 'later')
    await vi.waitFor(async () => expect(await h.holds()).toEqual({ Later: READ }))
  })

  it.each(['queue', 'race', 'poll'])(
    'keeps to the session in all the script does until the tool ends, with a %s',
    async (kind) => {
      const h = await start()
      const { sessionId } = await h.group()
      const [, ...queued] = routineOf('Queued')
      const waiting = h.act(sessionId, [[kind, 'call', ...queued]])
      await vi.waitFor(async () => {
        await h.call('work')
        expect(await h.holds()).toEqual({ Queued: READ })
      })
      ok((await waiting)[0])
      // Its own work is its own again.
      ok(((await h.call('run', [routineOf('Own')])) as unknown[])[0])
      expect((await h.holds()).Own).toEqual(MARK_ONLY)
    },
  )

  it('goes by the lowest of the sessions whose calls have not ended', async () => {
    const h = await start()
    const wide = await h.group('full', 'wide')
    const narrow = await h.group('read', 'narrow')
    const own = async (name: string) =>
      ok(((await h.call('run', [routineOf(name)])) as unknown[])[0])
    const first = h.act(wide.sessionId, [
      ['begun', 'one'],
      ['until', 'wide'],
    ])
    const second = h.act(narrow.sessionId, [
      ['begun', 'two'],
      ['until', 'narrow'],
    ])
    for (const name of ['one', 'two']) await expect.poll(() => h.call('has', name)).toBe(true)
    await own('Both')
    await h.call('flag', 'narrow')
    await second
    await own('One')
    await h.call('flag', 'wide')
    await first
    await own('None')
    expect(await h.holds()).toEqual({
      Both: READ,
      One: { outside: true, level: 'full' },
      None: MARK_ONLY,
    })
  })

  it('goes by a level that is lowered meanwhile', async () => {
    const h = await start()
    const { sessionId, members } = await h.group('full')
    const steps: Step[] = [routineOf('Before'), ['until', 'lowered'], routineOf('After')]
    const acting = h.act(sessionId, steps)
    await vi.waitFor(async () => expect((await h.holds()).Before).toBeDefined())
    await members('ask')
    await vi.waitFor(() => expect(h.sessions.turnLevel(sessionId)).toBe('read'))
    await h.call('flag', 'lowered')
    await acting
    expect(await h.holds()).toEqual({ Before: { outside: true, level: 'full' }, After: READ })
  })

  it('keeps to the level a session had that is gone', async () => {
    const h = await start()
    const { sessionId, botId } = await h.group()
    // What the first call starts goes on after it, whatever becomes of the session.
    await h.act(sessionId, [['loop']])
    const acting = h.act(sessionId, [['until', 'gone'], routineOf('Call')])
    await h.bots.delete(botId)
    await h.sessions.delete(sessionId).catch(() => {})
    expect(h.sessions.has(sessionId)).toBe(false)
    await h.call('flag', 'gone')
    ok((await acting)[1])
    for (const name of ['Loop', 'Again']) {
      await h.call('add', routineOf(name))
      await vi.waitFor(async () => expect((await h.holds())[name]).toEqual(READ))
    }
    expect((await h.holds()).Call).toEqual(READ)
    await expect(
      h.call('run', [routineOf('Own')]).then(async () => (await h.holds()).Own),
    ).resolves.toEqual(MARK_ONLY)
  })
})

describe('what stays as the user set it for the plugin', () => {
  it('is what it does for the owner and by itself once no other call is left', async () => {
    const h = await start()
    const { sessionId } = await h.group()
    const owner = await h.own()
    const steps = (name: string): Step[] => [
      ['until', 'go'],
      ['call', 'storage.get', 'x'],
      routineOf(name),
    ]
    const waiting = h.act(sessionId, [['until', 'ended'], routineOf('Group')])
    const acting = [
      h.act(owner, steps('Owner')),
      h.act(null, steps('Client')),
      h.call('run', steps('Button')),
    ]
    await h.call('flag', 'ended')
    await waiting
    await h.call('flag', 'go')
    await Promise.all(acting)
    const holds = await h.holds()
    expect(holds).toEqual({
      Group: READ,
      Owner: MARK_ONLY,
      Client: MARK_ONLY,
      Button: MARK_ONLY,
    })
    expect(isHeldBack(holds.Owner!)).toBe(false)
  })

  it('is how far a session goes that it starts for the owner', async () => {
    const h = await start()
    const owner = await h.own()
    const wide = { prompt: 'Work on it.', agent: 'codex', mode: 'full-access' }
    await h.act(owner, [['call', 'sessions.start', wide]])
    expect(await h.turnWith('Work on it.')).toBe('dangerFullAccess')
    expect(h.sessions.turnOrigin(h.started()[0]!)).toBe('unattended')
  })
})
