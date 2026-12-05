// Consolidated plugin channels, hooks, hot reload, and tools integration tests.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AgentId } from '@shared/agents'
import { FakeAppServer, turn } from '../../testing/fake-app-server'
import {
  startTestHost,
  type TestHost,
  type TestHostOptions,
  type TestPort,
} from '../../testing/harness'
import { tempFolder } from '../../testing/temp'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'

vi.setConfig({ testTimeout: 60_000 })

describe('plugin-channels', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'

  /**
   * A chat bridge: it logs each notice it is told of, remembers the request the last one named and
   * relays the answer it is given as the setting `reply`, saying what the host made of it.
   */
  const BRIDGE = `
  let last = null
  kettu.on('channel.notice', (notice) => {
    console.log('NOTICE ' + JSON.stringify(notice))
    if (notice.request) last = notice.request.id
  })
  kettu.on('settings.changed', async ({ key, value }) => {
    if (key !== 'reply') return
    const [decision, request] = value.split(' ')
    try {
      const out = await kettu.call('requests.answer', {
        request: request || last,
        decision,
        from: 'Team chat',
      })
      console.log('ANSWERED ' + JSON.stringify(out))
    } catch (error) {
      console.log('REFUSED ' + error.message)
    }
  })
  `

  const SETTINGS = [{ key: 'reply', type: 'string', title: 'Reply' }]
  const CHANNELS = [{ id: 'chat', title: { en: 'Chat' } }]

  async function writePlugin(
    dir: string,
    name: string,
    permissions: string[],
    script = BRIDGE,
  ): Promise<string> {
    const folder = path.join(dir, name)
    await mkdir(path.join(folder, 'sh.kettu'), { recursive: true })
    await writeFile(
      path.join(folder, 'plugin.json'),
      JSON.stringify({
        $schema: SCHEMA,
        name,
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            script: './sh.kettu/main.js',
            api: 1,
            permissions,
            channels: CHANNELS,
            settings: SETTINGS,
          },
        },
      }),
    )
    await writeFile(path.join(folder, 'sh.kettu', 'main.js'), script)
    return folder
  }

  async function started(options: TestHostOptions = {}) {
    const host = await startTestHost({ pluginHost: true, ...options })
    hosts.push(host)
    const window = host.connect()
    const install = async (folder: string): Promise<string> => {
      const plan = await window.request('plugins.inspect', {
        source: { kind: 'local', path: folder },
      })
      return (await window.request('plugins.install', { token: plan.token })).id
    }
    const logged = (pluginId: string, word: string): string[] =>
      host.pluginLogs
        .filter((line) => line.startsWith(`${pluginId} info ${word} `))
        .map((line) => line.slice(`${pluginId} info ${word} `.length))
    const notices = (pluginId: string): Record<string, unknown>[] =>
      logged(pluginId, 'NOTICE').map((line) => JSON.parse(line) as Record<string, unknown>)
    const reply = (pluginId: string, value: string): Promise<unknown> =>
      window.request('plugins.setSetting', { pluginId, key: 'reply', value })
    return { host, window, install, logged, notices, reply }
  }

  async function ready(window: TestPort, agentId: AgentId, project: string): Promise<string> {
    const { id } = await window.request('sessions.create', { agentId, projectPath: project })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    return id
  }

  it('tells a channel only the notices the user picked, and lets a relayed answer lead an ACP session on', async () => {
    const { host, window, install, logged, notices, reply } = await started()
    const dir = await tempFolder('kettu-plugin-channels-')
    const bridge = await install(
      await writePlugin(dir, 'bridge', ['requests.answer', 'sessions.content']),
    )
    // One that reads the conversation but may not answer, one that may answer but not read the
    // conversation, and one with neither.
    const watcher = await install(await writePlugin(dir, 'watcher', ['sessions.content']))
    const shown = await install(await writePlugin(dir, 'shown', ['requests.answer']))
    const bare = await install(await writePlugin(dir, 'bare', []))
    // May answer, but is sent no permission request, so it is never told of one.
    const deaf = await install(await writePlugin(dir, 'deaf', ['requests.answer']))
    const kinds = (pluginId: string, picked: string[]) =>
      window.request('plugins.setChannelKinds', {
        pluginId,
        channel: 'chat',
        kinds: picked as never,
      })

    // Its turn's end wakes the plugin, which is all the notices it is sent.
    await kinds(deaf, ['turnEnded'])

    const id = await ready(window, 'fake-agent', host.project)
    // None by default: a request that waits reaches no channel.
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: '/permission' }],
    })
    await window.until(() => window.summary(id)?.permissionCount === 1)
    expect(host.pluginLogs.filter((line) => line.includes('NOTICE'))).toEqual([])
    const first = await window.request('sessions.requests', { sessionId: id })
    const firstRequest = first.entries[0]
    if (firstRequest?.kind !== 'tool' || !firstRequest.permission) throw new Error('No request')
    await window.request('permissions.respond', {
      sessionId: id,
      requestId: firstRequest.permission.requestId,
      optionId: 'reject-once',
    })
    await window.untilStatus(id, 'ready')
    await vi.waitFor(() => expect(notices(deaf)).toHaveLength(1))

    expect(await kinds(bridge, ['permission'])).toMatchObject({
      channelKinds: { chat: ['permission'] },
    })
    await kinds(watcher, ['permission', 'turnEnded'])
    await kinds(shown, ['permission'])
    await kinds(bare, ['permission'])
    await expect(kinds(bridge, ['updates'])).rejects.toThrow()
    await expect(
      window.request('plugins.setChannelKinds', {
        pluginId: bridge,
        channel: 'nowhere',
        kinds: [],
      }),
    ).rejects.toThrow(/no channel/)

    // The next request reaches the channels that were picked, each with what it may read.
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: '/permission' }],
    })
    await window.until(() => window.summary(id)?.permissionCount === 1)
    await vi.waitFor(() => expect(notices(bridge)).toHaveLength(1))
    const waiting = await window.request('sessions.requests', { sessionId: id })
    const asked = waiting.entries[0]
    if (asked?.kind !== 'tool' || !asked.permission) throw new Error('No request')
    const requestId = asked.permission.requestId
    expect(notices(bridge)[0]).toMatchObject({
      channel: 'chat',
      kind: 'permission',
      text: expect.stringContaining('pnpm test --filter login'),
      request: { id: requestId },
    })
    await vi.waitFor(() => expect(notices(watcher)).toHaveLength(1))
    expect(notices(watcher)[0]).toMatchObject({ kind: 'permission', channel: 'chat' })
    expect(notices(watcher)[0]).not.toHaveProperty('request')
    // With the right to answer, what is asked and the session's title come without the
    // conversation's text, so nobody allows what they were not shown.
    await vi.waitFor(() => expect(notices(shown)).toHaveLength(1))
    expect(notices(shown)[0]).toEqual({
      channel: 'chat',
      kind: 'permission',
      title: window.summary(id)?.title,
      request: {
        id: requestId,
        tool: 'Run pnpm test --filter login',
        kind: 'execute',
        command: 'pnpm test --filter login',
        paths: [],
      },
    })
    expect(notices(shown)[0]).not.toHaveProperty('text')
    // Neither permission: the kind and nothing else.
    await vi.waitFor(() => expect(notices(bare)).toHaveLength(1))
    expect(notices(bare)[0]).toEqual({
      channel: 'chat',
      kind: 'permission',
      title: 'A request needs your answer',
    })

    // Always allow is not a thing a relay can give, and a plugin that was never told of the
    // request cannot answer it.
    await reply(bridge, 'allow_always')
    await vi.waitFor(() => expect(logged(bridge, 'REFUSED')).toHaveLength(1))
    expect(logged(bridge, 'REFUSED')[0]).toContain('allow_once or deny')
    await reply(watcher, `allow_once ${requestId}`)
    await vi.waitFor(() => expect(logged(watcher, 'REFUSED')).toHaveLength(1))
    expect(logged(watcher, 'REFUSED')[0]).toContain('needs the permission')
    await reply(deaf, `allow_once ${requestId}`)
    await vi.waitFor(() => expect(logged(deaf, 'REFUSED')).toHaveLength(1))
    expect(logged(deaf, 'REFUSED')[0]).toContain('was not told of that request')
    expect(window.summary(id)?.permissionCount).toBe(1)

    // Allow once, from the channel: the session goes on as if the user had clicked.
    await reply(bridge, 'allow_once')
    await vi.waitFor(() => expect(logged(bridge, 'ANSWERED')).toHaveLength(1))
    await window.untilStatus(id, 'ready')
    expect(window.summary(id)?.permissionCount).toBe(0)
    expect(
      window
        .entries(id)
        .some((entry) => entry.kind === 'agent' && entry.markdown.includes('`allow-once`')),
    ).toBe(true)
    const tool = window.entries(id).find((entry) => entry.kind === 'tool' && entry.id === asked.id)
    expect(tool).toMatchObject({
      permissionResult: {
        optionId: 'allow-once',
        kind: 'allow_once',
        relayed: { plugin: 'bridge', from: 'Team chat' },
      },
    })

    // The request is settled, so it is stale for the one that was told of it.
    await reply(bridge, `deny ${requestId}`)
    await vi.waitFor(() => expect(logged(bridge, 'REFUSED')).toHaveLength(2))
    expect(logged(bridge, 'REFUSED')[1]).toContain('was not told of that request')

    // A command of several steps needs more than a yes, so no notice offers it for an answer.
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: '/approvals' }],
    })
    await window.until(() => window.summary(id)?.permissionCount === 1)
    await vi.waitFor(() => expect(notices(bridge)).toHaveLength(2))
    expect(notices(bridge)[1]).toMatchObject({ kind: 'permission' })
    expect(notices(bridge)[1]).not.toHaveProperty('request')
    const several = (await window.request('sessions.requests', { sessionId: id })).entries.find(
      (entry) => entry.kind === 'tool' && entry.permission,
    )
    if (several?.kind !== 'tool' || !several.permission) throw new Error('No request')
    await reply(bridge, `allow_once ${several.permission.requestId}`)
    await vi.waitFor(() => expect(logged(bridge, 'REFUSED')).toHaveLength(3))
    expect(logged(bridge, 'REFUSED')[2]).toContain('was not told of that request')
    expect(window.summary(id)?.permissionCount).toBe(1)
  })

  it('relays a deny to Codex as the user answering it would', async () => {
    const server = new FakeAppServer()
    let approval: Promise<unknown> | null = null
    let asked = false
    server.on('turn/start', (_params, self) => {
      const started = turn(self.nextTurnId())
      // Only the user's message asks, not the title the host asks for after it.
      if (asked) return { turn: started }
      asked = true
      const at = { threadId: 'thread-1', turnId: started.id }
      setTimeout(() => {
        self.notify('turn/started', { threadId: 'thread-1', turn: started })
        const command = {
          type: 'commandExecution',
          id: 'exec-1',
          command: "/bin/zsh -lc 'touch a'",
          cwd: '/project',
          status: 'inProgress',
          commandActions: [{ type: 'unknown', command: 'touch a' }],
          aggregatedOutput: null,
          exitCode: null,
        }
        self.notify('item/started', { ...at, item: command })
        approval = self.request('item/commandExecution/requestApproval', {
          ...at,
          itemId: 'exec-1',
          command: command.command,
          cwd: '/project',
          commandActions: command.commandActions,
          availableDecisions: ['accept', 'decline'],
        }).answer
        void approval.then(() => {
          self.notify('item/completed', {
            ...at,
            item: { ...command, status: 'completed', aggregatedOutput: '', exitCode: 0 },
          })
          self.notify('turn/completed', {
            threadId: 'thread-1',
            turn: turn(started.id, 'completed'),
          })
        })
      }, 0)
      return { turn: started }
    })
    const { host, window, install, logged, notices, reply } = await started({
      fakeAppServer: server,
    })
    const dir = await tempFolder('kettu-plugin-channels-')
    const bridge = await install(
      await writePlugin(dir, 'bridge', ['requests.answer', 'sessions.content']),
    )
    await window.request('plugins.setChannelKinds', {
      pluginId: bridge,
      channel: 'chat',
      kinds: ['permission'],
    })

    const id = await ready(window, 'codex', host.project)
    void window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Touch a' }],
    })
    await vi.waitFor(() => expect(notices(bridge)).toHaveLength(1))
    expect(notices(bridge)[0]).toMatchObject({
      kind: 'permission',
      text: expect.stringContaining('touch a'),
      request: { id: expect.any(String) },
    })
    await reply(bridge, 'deny')
    await vi.waitFor(() => expect(logged(bridge, 'ANSWERED')).toHaveLength(1))
    await expect(approval).resolves.toEqual({ decision: 'decline' })
    await window.until(() => window.summary(id)?.permissionCount === 0)
    const tool = window
      .entries(id)
      .find((entry) => entry.kind === 'tool' && entry.permissionResult !== null)
    expect(tool).toMatchObject({
      permissionResult: { kind: 'reject_once', relayed: { plugin: 'bridge', from: 'Team chat' } },
    })
  })

  it('never lets a notice wait for a stuck channel', async () => {
    const { host, window, install, notices } = await started()
    const dir = await tempFolder('kettu-plugin-channels-')
    const stuck = await install(
      await writePlugin(
        dir,
        'stuck',
        ['sessions.content'],
        `kettu.on('channel.notice', () => { for (;;) {} })`,
      ),
    )
    const fine = await install(await writePlugin(dir, 'fine', ['sessions.content']))
    for (const pluginId of [stuck, fine]) {
      await window.request('plugins.setChannelKinds', {
        pluginId,
        channel: 'chat',
        kinds: ['turnEnded'],
      })
    }
    const id = await ready(window, 'fake-agent', host.project)
    const before = host.sent.length
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: 'Fix the clock' }],
    })
    await window.untilStatus(id, 'running')
    await window.untilStatus(id, 'ready')
    // Kettu's own notice went out without waiting for the plugin that never answers.
    expect(
      host.sent
        .slice(before)
        .filter((message) => message.type === 'host:attention' && message.kind === 'turn-ended'),
    ).toHaveLength(1)
    // The plugin host runs in this process, so the stuck loop holds every timer until it is stopped
    // at its deadline; wait for the notice itself, not for a second of wall time.
    await vi.waitFor(() => expect(notices(fine)).toHaveLength(1), { timeout: 15_000 })
    expect(notices(fine)[0]).toMatchObject({ kind: 'turnEnded' })
  })
})

describe('plugin-hooks', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'

  /** Every event a plugin may hear, which the script writes down as it comes. */
  const TOLD = [
    'session.started',
    'session.toolFinished',
    'session.turnEnded',
    'session.needsUser',
    'session.pullRequestChanged',
    'task.stepStarted',
    'task.stepEnded',
  ]

  /**
   * A plugin whose script logs every event it is sent, attaches a ticket to each message, and
   * denies the first request that runs `pnpm test` or `touch`, passing the rest to the user.
   */
  const SCRIPT = `
  console.log('LOADED')
  const tell = (name) => (payload) => console.log('EVENT ' + name + ' ' + JSON.stringify(payload))
  for (const name of ${JSON.stringify(TOLD)}) kettu.on(name, tell(name))
  kettu.on('session.beforeSend', (payload) => {
    tell('session.beforeSend')(payload)
    return { attach: [{ title: 'Ticket', text: 'ABC-1 is open' }] }
  })
  let denied = false
  kettu.on('session.permissionRequested', (payload) => {
    tell('session.permissionRequested')(payload)
    if (denied) return
    denied = true
    return { deny: 'Not now' }
  })
  `

  async function writePlugin(
    dir: string,
    name: string,
    script: string,
    permissions: string[],
    events: string[],
  ): Promise<string> {
    const folder = path.join(dir, name)
    await mkdir(path.join(folder, 'sh.kettu'), { recursive: true })
    await writeFile(
      path.join(folder, 'plugin.json'),
      JSON.stringify({
        $schema: SCHEMA,
        name,
        version: '1.0.0',
        extensions: {
          'sh.kettu': { format: 1, script: './sh.kettu/main.js', api: 1, permissions, events },
        },
      }),
    )
    await writeFile(path.join(folder, 'sh.kettu', 'main.js'), script)
    return folder
  }

  async function started(options: TestHostOptions = {}) {
    const host = await startTestHost({ pluginHost: true, ...options })
    hosts.push(host)
    const window = host.connect()
    const install = async (folder: string): Promise<string> => {
      const plan = await window.request('plugins.inspect', {
        source: { kind: 'local', path: folder },
      })
      return (await window.request('plugins.install', { token: plan.token })).id
    }
    // What the scripts logged for an event, by plugin.
    const told = (pluginId: string, event: string): unknown[] =>
      host.pluginLogs
        .filter((line) => line.startsWith(`${pluginId} info EVENT ${event} `))
        .map((line) => JSON.parse(line.slice(`${pluginId} info EVENT ${event} `.length)) as unknown)
    return { host, window, install, told }
  }

  const EVERYTHING = ['sessions.summary', 'sessions.content', 'prompt.attach', 'requests.check']
  const ALL_EVENTS = [...TOLD, 'session.beforeSend', 'session.permissionRequested']

  async function ready(window: TestPort, agentId: AgentId, project: string): Promise<string> {
    const { id } = await window.request('sessions.create', { agentId, projectPath: project })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    return id
  }

  it('fires each event once for an ACP agent, sends a plugin only what its permissions allow, and loads it only for its events', async () => {
    const { host, window, install, told } = await started()
    const dir = await tempFolder('kettu-plugins-hooks-')
    const full = await install(await writePlugin(dir, 'hooks', SCRIPT, EVERYTHING, ALL_EVENTS))
    // Asks for the events but for the permissions of the first two only, so most never reach it.
    const narrow = await install(
      await writePlugin(dir, 'narrow', SCRIPT, ['sessions.summary'], ALL_EVENTS),
    )
    const quiet = await install(await writePlugin(dir, 'quiet', SCRIPT, EVERYTHING, []))
    expect(host.pluginLogs).toEqual([])

    const id = await ready(window, 'fake-agent', host.project)
    await vi.waitFor(() => expect(told(full, 'session.started')).toHaveLength(1))
    expect(told(full, 'session.started')[0]).toMatchObject({
      session: { id, agent: 'fake-agent', project: host.project },
    })

    // A message: the hook is asked once, with the text, and what it attaches shows under it.
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: 'Fix the clock' }],
    })
    await window.untilStatus(id, 'running')
    await window.untilStatus(id, 'ready')
    expect(told(full, 'session.beforeSend')).toEqual([
      { sessionId: id, session: expect.objectContaining({ id }), text: 'Fix the clock' },
    ])
    expect(window.entries(id).find((entry) => entry.kind === 'user')).toMatchObject({
      content: [{ type: 'text', text: 'Fix the clock' }],
      attached: [
        { pluginId: full, plugin: 'hooks', items: [{ title: 'Ticket', text: 'ABC-1 is open' }] },
      ],
    })
    // The fake agent's three reads, two edits and a test run.
    await vi.waitFor(() => expect(told(full, 'session.toolFinished')).toHaveLength(6))
    expect(told(full, 'session.toolFinished')[3]).toMatchObject({
      kind: 'edit',
      status: 'completed',
      title: 'Edit src/clock.ts',
    })
    await vi.waitFor(() => expect(told(full, 'session.turnEnded')).toHaveLength(1))
    expect(told(full, 'session.turnEnded')[0]).toMatchObject({
      session: { id, state: 'ready' },
      outcome: 'end_turn',
    })

    // A request the plugin denies never reaches the user, and the agent is told it was refused.
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: '/permission' }],
    })
    await vi.waitFor(() => expect(told(full, 'session.permissionRequested')).toHaveLength(1))
    expect(told(full, 'session.permissionRequested')[0]).toMatchObject({
      request: {
        tool: 'Run pnpm test --filter login',
        kind: 'execute',
        command: 'pnpm test --filter login',
      },
    })
    await window.until(() => window.entries(id).some((entry) => entry.kind === 'plugin_denial'))
    expect(window.entries(id).find((entry) => entry.kind === 'plugin_denial')).toMatchObject({
      plugin: 'hooks',
      request: 'pnpm test --filter login',
      reason: 'Not now',
    })
    await window.untilStatus(id, 'ready')
    expect(window.summary(id)?.permissionCount).toBe(0)
    expect(
      window
        .entries(id)
        .some((entry) => entry.kind === 'agent' && entry.markdown.includes('`reject-once`')),
    ).toBe(true)
    expect(told(full, 'session.needsUser')).toHaveLength(0)

    // The next one the plugin lets through, so the user is asked, which needs them.
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: '/permission' }],
    })
    await window.until(() => window.summary(id)?.permissionCount === 1)
    await vi.waitFor(() => expect(told(full, 'session.needsUser')).toHaveLength(1))
    expect(told(full, 'session.needsUser')[0]).toMatchObject({
      session: { id },
      reason: 'permission',
    })
    expect(told(full, 'session.permissionRequested')).toHaveLength(2)
    const { entries } = await window.request('sessions.requests', { sessionId: id })
    const asked = entries[0]
    if (asked?.kind !== 'tool' || !asked.permission) throw new Error('No request')
    await window.request('permissions.respond', {
      sessionId: id,
      requestId: asked.permission.requestId,
      optionId: 'allow-once',
    })
    await window.untilStatus(id, 'ready')

    // Each event once per thing that happened, and no more.
    expect(told(full, 'session.started')).toHaveLength(1)
    // A command of the agent's own is not a message to attach to.
    expect(told(full, 'session.beforeSend')).toHaveLength(1)
    await vi.waitFor(() => expect(told(full, 'session.turnEnded')).toHaveLength(3))

    // Without the permissions for them, the narrow plugin hears what sessions.summary shows and
    // nothing of the message or the request, and the one that names no event is never loaded.
    await vi.waitFor(() => expect(told(narrow, 'session.turnEnded')).toHaveLength(3))
    expect(told(narrow, 'session.beforeSend')).toEqual([])
    expect(told(narrow, 'session.permissionRequested')).toEqual([])
    expect(told(narrow, 'session.toolFinished')[0]).not.toHaveProperty('title')
    expect(host.pluginLogs.some((line) => line.startsWith(`${quiet} `))).toBe(false)
    for (const entry of window.entries(id)) {
      if (entry.kind !== 'user') continue
      for (const item of entry.attached ?? []) expect(item.pluginId).toBe(full)
    }
  })

  it('fires the same hooks for Codex, and puts what a plugin attached in the message it sends', async () => {
    const server = new FakeAppServer()
    const inputs: string[] = []
    let approval: Promise<unknown> | null = null
    let asked = false
    server.on('turn/start', (params, self) => {
      for (const item of params.input as { text?: string }[]) inputs.push(item.text ?? '')
      const started = turn(self.nextTurnId())
      // Only the user's message asks for an approval, not the title the host asks for after it.
      if (asked) return { turn: started }
      asked = true
      const at = { threadId: 'thread-1', turnId: started.id }
      setTimeout(() => {
        self.notify('turn/started', { threadId: 'thread-1', turn: started })
        const command = {
          type: 'commandExecution',
          id: 'exec-1',
          command: "/bin/zsh -lc 'touch a'",
          cwd: '/project',
          status: 'inProgress',
          commandActions: [{ type: 'unknown', command: 'touch a' }],
          aggregatedOutput: null,
          exitCode: null,
        }
        self.notify('item/started', { ...at, item: command })
        approval = self.request('item/commandExecution/requestApproval', {
          ...at,
          itemId: 'exec-1',
          command: command.command,
          cwd: '/project',
          commandActions: command.commandActions,
          availableDecisions: ['accept', 'cancel'],
        }).answer
        void approval.then(() => {
          self.notify('item/completed', {
            ...at,
            item: { ...command, status: 'completed', aggregatedOutput: '', exitCode: 0 },
          })
          self.notify('turn/completed', {
            threadId: 'thread-1',
            turn: turn(started.id, 'completed'),
          })
        })
      }, 0)
      return { turn: started }
    })
    const { host, window, install, told } = await started({ fakeAppServer: server })
    const dir = await tempFolder('kettu-plugins-hooks-')
    const plugin = await install(await writePlugin(dir, 'hooks', SCRIPT, EVERYTHING, ALL_EVENTS))

    const id = await ready(window, 'codex', host.project)
    await vi.waitFor(() => expect(told(plugin, 'session.started')).toHaveLength(1))
    void window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'Fix the clock' }],
    })
    await vi.waitFor(() => expect(told(plugin, 'session.permissionRequested')).toHaveLength(1))
    expect(told(plugin, 'session.beforeSend')).toHaveLength(1)
    expect(told(plugin, 'session.permissionRequested')[0]).toMatchObject({
      request: { kind: 'execute', command: 'touch a' },
    })
    // The agent got the message as written, then the plugin's attachment as a block of its own.
    expect(inputs).toContain('Fix the clock')
    expect(inputs).toContain('[Added by the plugin "hooks": Ticket]\nABC-1 is open')
    expect(inputs.indexOf('Fix the clock')).toBeLessThan(
      inputs.indexOf('[Added by the plugin "hooks": Ticket]\nABC-1 is open'),
    )
    // Denied before the user was asked: Codex got its own decision for a refusal.
    await expect(approval).resolves.toEqual({ decision: 'cancel' })
    await window.until(() => window.entries(id).some((entry) => entry.kind === 'plugin_denial'))
    expect(window.entries(id).find((entry) => entry.kind === 'plugin_denial')).toMatchObject({
      plugin: 'hooks',
      request: 'touch a',
      reason: 'Not now',
    })
    expect(window.summary(id)?.permissionCount).toBe(0)
    await vi.waitFor(() => expect(told(plugin, 'session.turnEnded')).toHaveLength(1))
    expect(told(plugin, 'session.toolFinished')).toHaveLength(1)
    expect(told(plugin, 'session.needsUser')).toHaveLength(0)
  })
})

describe('plugin-hot-reload', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'

  async function writePlugin(
    folder: string,
    options: {
      name?: string
      script: string
      tools?: { name: string; description: string }[]
      views?: { id: string; kind: string; title: string; page?: boolean; pane?: boolean }[]
      links?: { id: string; patterns: string[] }[]
      settings?: Record<string, unknown>[]
      permissions?: string[]
    },
  ): Promise<string> {
    await mkdir(path.join(folder, 'sh.kettu'), { recursive: true })
    await writeFile(
      path.join(folder, 'plugin.json'),
      JSON.stringify({
        $schema: SCHEMA,
        name: options.name ?? 'acme',
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            script: './sh.kettu/main.js',
            api: 1,
            permissions: options.permissions ?? ['tools', 'network:tracker.example.com'],
            ...(options.tools ? { tools: options.tools } : {}),
            ...(options.views ? { views: options.views } : {}),
            ...(options.links ? { links: options.links } : {}),
            ...(options.settings ? { settings: options.settings } : {}),
          },
        },
      }),
    )
    await writeFile(path.join(folder, 'sh.kettu', 'main.js'), options.script)
    return folder
  }

  async function startHost(options: TestHostOptions = {}) {
    const host = await startTestHost({ pluginHost: true, ...options })
    hosts.push(host)
    const window = host.connect()
    const install = async (folder: string) => {
      const plan = await window.request('plugins.inspect', {
        source: { kind: 'local', path: folder },
      })
      return window.request('plugins.install', { token: plan.token })
    }
    return { host, window, install }
  }

  async function readySession(
    window: TestPort,
    agentId: AgentId,
    project: string,
  ): Promise<string> {
    const { id } = await window.request('sessions.create', { agentId, projectPath: project })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    return id
  }

  function countChangedEvents(window: TestPort): number {
    return window.events.filter((event) => event.type === 'plugins.changed').length
  }

  it('reloads an active development plugin without an Unknown plugin race window on plugins.changed', async () => {
    const { window, install } = await startHost()
    const dir = await tempFolder('kettu-plugin-reload-race-')
    const folder = path.join(dir, 'tracker')
    const manifest = {
      name: 'tracker',
      permissions: ['network:tracker.example.com'],
      views: [{ id: 'status', kind: 'detail', title: 'Status', page: true }],
      links: [{ id: 'issue', patterns: ['https://tracker.example.com/issues/{key}'] }],
    }
    const makeScript = (tag: string) => `
      kettu.on('view.data', () => ({ title: 'Status ${tag}' }))
      kettu.on('link.card', ({ match }) => ({ label: match.key, title: 'Card ${tag}:' + match.key }))
    `
    await writePlugin(folder, { ...manifest, script: makeScript('v1') })
    const installed = await install(folder)

    // Wake the plugin so reload must deactivate the running QuickJS instance before re-registering.
    expect(
      await window.request('plugins.viewData', { pluginId: installed.id, viewId: 'status' }),
    ).toMatchObject({ ok: true, view: { kind: 'detail', title: 'Status v1' } })
    expect(
      await window.request('plugins.linkCard', {
        pluginId: installed.id,
        link: 'issue',
        url: 'https://tracker.example.com/issues/T-42',
      }),
    ).toMatchObject({ ok: true, card: { label: 'T-42', title: 'Card v1:T-42' } })
    const beforeRefs = await window.request('plugins.refs', undefined)
    const beforeRev = beforeRefs.plugins[0]?.revision
    expect(beforeRev).toBeTruthy()

    // Update the script on disk and reload. Immediately read viewData and linkCard when
    // plugins.changed arrives; neither may fail with not_found / Unknown plugin.
    await writePlugin(folder, { ...manifest, script: makeScript('v2') })
    const eventsBefore = countChangedEvents(window)
    const reloadPromise = window.request('plugins.reload', { pluginId: installed.id })

    await window.until(() => countChangedEvents(window) > eventsBefore)
    const [refsAfter, viewAfter, cardAfter, reloaded] = await Promise.all([
      window.request('plugins.refs', undefined),
      window.request('plugins.viewData', { pluginId: installed.id, viewId: 'status' }),
      window.request('plugins.linkCard', {
        pluginId: installed.id,
        link: 'issue',
        url: 'https://tracker.example.com/issues/T-42',
      }),
      reloadPromise,
    ])

    expect(reloaded.updatedAt).toBeGreaterThan(installed.updatedAt)
    expect(refsAfter.plugins[0]?.revision).not.toBe(beforeRev)
    expect(viewAfter).toMatchObject({ ok: true, view: { kind: 'detail', title: 'Status v2' } })
    expect(cardAfter).toMatchObject({ ok: true, card: { label: 'T-42', title: 'Card v2:T-42' } })
  })

  it('refreshes views, link cards, updatedAt and ref revisions when settings or secrets change or clear', async () => {
    const { window, install } = await startHost()
    const dir = await tempFolder('kettu-plugin-settings-refresh-')
    const folder = path.join(dir, 'creds')
    const script = `
      let settingsEvents = 0
      kettu.on('settings.changed', () => { settingsEvents++ })
      kettu.on('view.data', async () => {
        const appId = await kettu.call('settings.get', 'appId')
        const secret = await kettu.call('settings.secret', 'appSecret')
        const ready = Boolean(appId && secret)
        return {
          title: ready ? 'Ready:' + appId + ':' + secret.length : 'Missing credentials',
          subtitle: 'events=' + settingsEvents,
          actions: [{ id: 'test', label: 'Test connection', disabled: !ready }],
        }
      })
      kettu.on('link.card', async ({ match }) => {
        const appId = await kettu.call('settings.get', 'appId')
        const secret = await kettu.call('settings.secret', 'appSecret')
        if (!appId || !secret) throw new Error('Credentials not configured')
        return { label: match.key, title: appId + ':' + secret.length + ':' + match.key }
      })
    `
    await writePlugin(folder, {
      name: 'creds',
      permissions: ['network:tracker.example.com'],
      settings: [
        { key: 'appId', type: 'string', title: 'App ID', required: true },
        { key: 'appSecret', type: 'secret', title: 'App Secret', required: true },
      ],
      views: [{ id: 'status', kind: 'detail', title: 'Status', page: true }],
      links: [{ id: 'issue', patterns: ['https://tracker.example.com/issues/{key}'] }],
      script,
    })
    const installed = await install(folder)

    // Initial state: missing settings keep the action button disabled and the link card failed.
    const initialView = await window.request('plugins.viewData', {
      pluginId: installed.id,
      viewId: 'status',
    })
    expect(initialView).toMatchObject({
      ok: true,
      view: {
        title: 'Missing credentials',
        actions: [{ id: 'test', disabled: true }],
      },
    })
    const initialCard = await window.request('plugins.linkCard', {
      pluginId: installed.id,
      link: 'issue',
      url: 'https://tracker.example.com/issues/K-1',
    })
    expect(initialCard).toEqual({
      ok: false,
      error: { code: 'failed', detail: 'Credentials not configured' },
    })
    const rev0 = (await window.request('plugins.refs', undefined)).plugins[0]!.revision

    // Setting appId bumps updatedAt, updates ref revision, delivers settings.changed and broadcasts.
    const events1 = countChangedEvents(window)
    const afterId = await window.request('plugins.setSetting', {
      pluginId: installed.id,
      key: 'appId',
      value: 'app-1',
    })
    await window.until(() => countChangedEvents(window) > events1)
    expect(afterId.updatedAt).toBeGreaterThan(installed.updatedAt)
    const rev1 = (await window.request('plugins.refs', undefined)).plugins[0]!.revision
    expect(rev1).not.toBe(rev0)

    // Setting appSecret unlocks the action button and lets the link card succeed without restarting.
    const events2 = countChangedEvents(window)
    const afterSecret = await window.request('plugins.setSecret', {
      pluginId: installed.id,
      key: 'appSecret',
      value: 'sec-1111',
    })
    await window.until(() => countChangedEvents(window) > events2)
    expect(afterSecret.updatedAt).toBeGreaterThan(afterId.updatedAt)
    expect(afterSecret.secretsSet).toEqual(['appSecret'])
    const rev2 = (await window.request('plugins.refs', undefined)).plugins[0]!.revision
    expect(rev2).not.toBe(rev1)
    expect(
      await window.request('plugins.viewData', { pluginId: installed.id, viewId: 'status' }),
    ).toMatchObject({
      ok: true,
      view: {
        title: 'Ready:app-1:8',
        subtitle: 'events=2',
        actions: [{ id: 'test' }],
      },
    })
    const unlockedView = await window.request('plugins.viewData', {
      pluginId: installed.id,
      viewId: 'status',
    })
    expect(unlockedView.ok && unlockedView.view.actions?.[0]?.disabled).toBeFalsy()
    expect(
      await window.request('plugins.linkCard', {
        pluginId: installed.id,
        link: 'issue',
        url: 'https://tracker.example.com/issues/K-1',
      }),
    ).toMatchObject({ ok: true, card: { title: 'app-1:8:K-1' } })

    // Rotating appSecret to a different value still bumps updatedAt and ref revision.
    const events3 = countChangedEvents(window)
    const afterRotate = await window.request('plugins.setSecret', {
      pluginId: installed.id,
      key: 'appSecret',
      value: 'sec-22222222',
    })
    await window.until(() => countChangedEvents(window) > events3)
    expect(afterRotate.updatedAt).toBeGreaterThan(afterSecret.updatedAt)
    const rev3 = (await window.request('plugins.refs', undefined)).plugins[0]!.revision
    expect(rev3).not.toBe(rev2)
    expect(
      await window.request('plugins.linkCard', {
        pluginId: installed.id,
        link: 'issue',
        url: 'https://tracker.example.com/issues/K-1',
      }),
    ).toMatchObject({ ok: true, card: { title: 'app-1:12:K-1' } })

    // Clearing appSecret bumps updatedAt and ref revision again and disables the action button.
    const events4 = countChangedEvents(window)
    const afterClear = await window.request('plugins.setSecret', {
      pluginId: installed.id,
      key: 'appSecret',
      value: null,
    })
    await window.until(() => countChangedEvents(window) > events4)
    expect(afterClear.updatedAt).toBeGreaterThan(afterRotate.updatedAt)
    expect(afterClear.secretsSet).toEqual([])
    const rev4 = (await window.request('plugins.refs', undefined)).plugins[0]!.revision
    expect(rev4).not.toBe(rev3)
    expect(
      await window.request('plugins.viewData', { pluginId: installed.id, viewId: 'status' }),
    ).toMatchObject({
      ok: true,
      view: {
        title: 'Missing credentials',
        subtitle: 'events=4',
        actions: [{ id: 'test', disabled: true }],
      },
    })
  })

  it('notifies running MCP sessions when plugin tools change via install, toolAgents, toggle, reload and uninstall', async () => {
    const server = new FakeAppServer()
    const { host, window, install } = await startHost({ fakeAppServer: server })
    await readySession(window, 'codex', host.project)

    const kettu = (
      server.sent('thread/start')[0]!.config as {
        mcp_servers: Record<string, { url: string; http_headers: Record<string, string> }>
      }
    ).mcp_servers.kettu!

    let listChangedCount = 0
    const client = new Client({ name: 'codex', version: '1' })
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChangedCount++
    })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(kettu.url), {
        requestInit: { headers: kettu.http_headers },
      }),
    )

    const waitForNotification = async (after: number) => {
      await vi.waitFor(() => expect(listChangedCount).toBeGreaterThan(after))
    }
    const toolNames = async () => (await client.listTools()).tools.map((tool) => tool.name)

    try {
      expect(await toolNames()).not.toContain('acme__lookup')

      // 1. Install a plugin with a tool while the session is already running.
      const dir = await tempFolder('kettu-plugin-mcp-hot-')
      const folder = path.join(dir, 'acme')
      await writePlugin(folder, {
        name: 'acme',
        permissions: ['tools'],
        tools: [{ name: 'lookup', description: 'Looks up an item.' }],
        script: `exports.lookup = () => 'found-v1'`,
      })
      let seen = listChangedCount
      const plugin = await install(folder)
      await waitForNotification(seen)
      expect(await toolNames()).toContain('acme__lookup')
      expect(await client.callTool({ name: 'acme__lookup', arguments: {} })).toMatchObject({
        content: [{ type: 'text', text: 'found-v1' }],
      })

      // 2. Restrict toolAgents away from codex, then grant back to all agents.
      seen = listChangedCount
      await window.request('plugins.setToolAgents', {
        pluginId: plugin.id,
        agents: ['claude-code'],
      })
      await waitForNotification(seen)
      expect(await toolNames()).not.toContain('acme__lookup')

      seen = listChangedCount
      await window.request('plugins.setToolAgents', { pluginId: plugin.id, agents: 'all' })
      await waitForNotification(seen)
      expect(await toolNames()).toContain('acme__lookup')

      // 3. Disable and re-enable the plugin.
      seen = listChangedCount
      await window.request('plugins.setEnabled', { pluginId: plugin.id, enabled: false })
      await waitForNotification(seen)
      expect(await toolNames()).not.toContain('acme__lookup')

      seen = listChangedCount
      await window.request('plugins.setEnabled', { pluginId: plugin.id, enabled: true })
      await waitForNotification(seen)
      expect(await toolNames()).toContain('acme__lookup')

      // 4. Reload with an additional tool declared.
      await writePlugin(folder, {
        name: 'acme',
        permissions: ['tools'],
        tools: [
          { name: 'lookup', description: 'Looks up an item.' },
          { name: 'ping', description: 'Pings the plugin.' },
        ],
        script: `
          exports.lookup = () => 'found-v2'
          exports.ping = () => 'pong'
        `,
      })
      seen = listChangedCount
      await window.request('plugins.reload', { pluginId: plugin.id })
      await waitForNotification(seen)
      const afterReload = await toolNames()
      expect(afterReload).toContain('acme__lookup')
      expect(afterReload).toContain('acme__ping')
      expect(await client.callTool({ name: 'acme__ping', arguments: {} })).toMatchObject({
        content: [{ type: 'text', text: 'pong' }],
      })

      // 5. Uninstall the plugin.
      seen = listChangedCount
      await window.request('plugins.uninstall', { pluginId: plugin.id })
      await waitForNotification(seen)
      const afterUninstall = await toolNames()
      expect(afterUninstall).not.toContain('acme__lookup')
      expect(afterUninstall).not.toContain('acme__ping')
    } finally {
      await client.close()
    }
  })
})

describe('plugin-tools', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
  const SECRET = 'sk-test-SECRET-0123456789'

  const TOOLS = [
    {
      name: 'lookup',
      description: 'Looks a word up.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
    {
      name: 'remember',
      description: 'Keeps a note.',
      inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
    },
    { name: 'recall', description: 'Gives the note back.' },
    { name: 'token', description: 'Tells whether the secret reached it.' },
    { name: 'boom', description: 'Always fails.' },
    { name: 'spin', description: 'Never ends.' },
  ]

  const SETTINGS = [
    {
      key: 'mode',
      type: 'select',
      title: 'Mode',
      options: [
        { value: 'fast', title: 'Fast' },
        { value: 'deep', title: 'Deep' },
      ],
    },
    { key: 'verbose', type: 'boolean', title: 'Verbose logging' },
    { key: 'token', type: 'secret', title: 'Access token' },
  ]

  /** A plugin whose tools use its settings, its secret and its storage, and one that fails. */
  const SCRIPT = `
  kettu.on('settings.changed', (payload) => console.log('EVENT settings.changed ' + JSON.stringify(payload)))
  exports.lookup = async ({ query }) => 'Found ' + query + ' in ' + (await kettu.call('settings.get', 'mode')) + ' mode'
  exports.remember = async ({ note }) => { await kettu.call('storage.set', 'note', note); return 'kept' }
  exports.recall = async () => (await kettu.call('storage.get', 'note')) ?? 'nothing'
  exports.token = async () => {
    const token = await kettu.call('settings.secret', 'token')
    return token === null ? 'no secret' : 'secret of ' + token.length + ' characters'
  }
  exports.boom = () => { throw new Error('the script broke') }
  exports.spin = () => { for (;;) {} }
  `

  async function writePlugin(dir: string, name: string, permissions = ['tools']): Promise<string> {
    const folder = path.join(dir, name)
    await mkdir(path.join(folder, 'sh.kettu'), { recursive: true })
    await writeFile(
      path.join(folder, 'plugin.json'),
      JSON.stringify({
        $schema: SCHEMA,
        name,
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            script: './sh.kettu/main.js',
            api: 1,
            permissions,
            tools: TOOLS,
            settings: SETTINGS,
          },
        },
      }),
    )
    await writeFile(path.join(folder, 'sh.kettu', 'main.js'), SCRIPT)
    return folder
  }

  async function started(options: TestHostOptions = {}) {
    const host = await startTestHost({ pluginHost: true, ...options })
    hosts.push(host)
    const window = host.connect()
    const install = async (folder: string): Promise<string> => {
      const plan = await window.request('plugins.inspect', {
        source: { kind: 'local', path: folder },
      })
      return (await window.request('plugins.install', { token: plan.token })).id
    }
    const told = (pluginId: string): unknown[] =>
      host.pluginLogs
        .filter((line) => line.startsWith(`${pluginId} info EVENT settings.changed `))
        .map((line) => JSON.parse(line.slice(`${pluginId} info EVENT settings.changed `.length)))
    return { host, window, install, told }
  }

  async function ready(window: TestPort, agentId: AgentId, project: string): Promise<string> {
    const { id } = await window.request('sessions.create', { agentId, projectPath: project })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    return id
  }

  /** What the fake agent's last reply said, after it called one of Kettu's tools as an agent does. */
  async function viaAgent(
    window: TestPort,
    id: string,
    tool: string,
    args: Record<string, unknown> = {},
  ): Promise<string> {
    const before = window.entries(id).filter((entry) => entry.kind === 'agent').length
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: `/device ${tool} ${JSON.stringify(args)}` }],
    })
    await window.until(
      () => window.entries(id).filter((entry) => entry.kind === 'agent').length > before,
    )
    await window.untilStatus(id, 'ready')
    const replies = window.entries(id).filter((entry) => entry.kind === 'agent')
    const last = replies.at(-1)
    return last?.kind === 'agent' ? last.markdown : ''
  }

  it("gives an ACP agent a plugin's tools, which use the plugin's settings, secret and storage", async () => {
    const { host, window, install, told } = await started()
    const dir = await tempFolder('kettu-plugin-tools-')
    const plugin = await install(await writePlugin(dir, 'acme'))
    const id = await ready(window, 'fake-agent', host.project)

    // The tool is on Kettu's service under the plugin's name, and the script is woken for the call.
    expect(host.pluginLogs).toEqual([])
    expect(await viaAgent(window, id, 'acme__lookup', { query: 'clock' })).toContain(
      'Found clock in fast mode',
    )
    // A setting changed in Settings reaches the script, which is told of it and reads it afresh.
    await window.request('plugins.setSetting', { pluginId: plugin, key: 'mode', value: 'deep' })
    await vi.waitFor(() =>
      expect(told(plugin)).toEqual([{ key: 'mode', secret: false, value: 'deep' }]),
    )
    expect(await viaAgent(window, id, 'acme__lookup', { query: 'clock' })).toContain(
      'Found clock in deep mode',
    )

    // Storage is the plugin's own and lasts between calls.
    expect(await viaAgent(window, id, 'acme__recall')).toContain('nothing')
    expect(await viaAgent(window, id, 'acme__remember', { note: 'buy milk' })).toContain('kept')
    expect(await viaAgent(window, id, 'acme__recall')).toContain('buy milk')

    // A secret is stored with the key store, is read by the script alone, and shows only as set.
    expect(await viaAgent(window, id, 'acme__token')).toContain('no secret')
    const set = await window.request('plugins.setSecret', {
      pluginId: plugin,
      key: 'token',
      value: SECRET,
    })
    expect(set.secretsSet).toEqual(['token'])
    expect(host.sent).toContainEqual(
      expect.objectContaining({ type: 'host:plugin-secret', pluginId: plugin, key: 'token' }),
    )
    expect(await viaAgent(window, id, 'acme__token')).toContain(
      `secret of ${SECRET.length} characters`,
    )
    const { plugins } = await window.request('plugins.list', undefined)
    expect(plugins[0]?.secretsSet).toEqual(['token'])
    expect(JSON.stringify(plugins)).not.toContain(SECRET)

    // Agents find the settings, with a secret only as set, and never see its value.
    const found = await viaAgent(window, id, 'find_settings', { query: 'acme' })
    expect(found).toContain('Verbose logging')
    expect(found).toContain('Access token')
    expect(found).not.toContain(SECRET)
    expect(JSON.stringify(window.entries(id))).not.toContain(SECRET)
    expect(host.pluginLogs.join('\n')).not.toContain(SECRET)
  })

  it('answers a failing, a never-ending and a missing tool with an error, and a tool of a plugin that is off or removed', async () => {
    const { host, window, install } = await started()
    const dir = await tempFolder('kettu-plugin-tools-')
    const plugin = await install(await writePlugin(dir, 'acme'))
    const id = await ready(window, 'fake-agent', host.project)

    // The script's own message, with neither a code nor the name of a plain Error.
    expect(await viaAgent(window, id, 'acme__boom')).toContain(
      'acme__boom failed: the script broke',
    )
    // The call ends at its deadline, with the plugin stopped, instead of leaving the agent waiting.
    expect(await viaAgent(window, id, 'acme__spin')).toContain(
      'acme__spin failed: the plugin was stopped for using too much time or memory',
    )
    // Arguments the manifest does not take are refused before the script runs.
    expect(await viaAgent(window, id, 'acme__lookup', { query: 3 })).toContain(
      'The argument "query" must be a string',
    )

    await window.request('plugins.setEnabled', { pluginId: plugin, enabled: false })
    expect(await viaAgent(window, id, 'acme__lookup', { query: 'x' })).toContain('off or removed')
    await window.request('plugins.setEnabled', { pluginId: plugin, enabled: true })
    expect(await viaAgent(window, id, 'acme__lookup', { query: 'x' })).toContain('Found x')
    // Removing the plugin takes its secrets with it.
    await window.request('plugins.setSecret', { pluginId: plugin, key: 'token', value: SECRET })
    await window.request('plugins.uninstall', { pluginId: plugin })
    expect(await viaAgent(window, id, 'acme__lookup', { query: 'x' })).toContain('off or removed')
    expect(host.sent).toContainEqual(
      expect.objectContaining({ type: 'host:plugin-secret', pluginId: plugin, key: null }),
    )
  })

  it('refuses a setting or a secret the plugin does not declare, a value it does not take, and a tool without the permission', async () => {
    const { window, install } = await started()
    const dir = await tempFolder('kettu-plugin-tools-')
    const plugin = await install(await writePlugin(dir, 'acme'))
    const bare = await install(await writePlugin(dir, 'bare', []))
    const bad = (method: 'plugins.setSetting' | 'plugins.setSecret', params: object) =>
      expect(
        (window.request as (m: string, p: object) => Promise<unknown>)(method, params),
      ).rejects.toMatchObject({ code: 'invalid_params' })
    await bad('plugins.setSetting', { pluginId: plugin, key: 'nothing', value: 'x' })
    await bad('plugins.setSetting', { pluginId: plugin, key: 'mode', value: 'slow' })
    await bad('plugins.setSetting', { pluginId: plugin, key: 'verbose', value: 'yes' })
    // A secret goes to the key store alone.
    await bad('plugins.setSetting', { pluginId: plugin, key: 'token', value: SECRET })
    await bad('plugins.setSecret', { pluginId: plugin, key: 'mode', value: SECRET })
    await bad('plugins.setSecret', { pluginId: plugin, key: 'token', value: '' })
    // The tools of a plugin that never asked for the permission are not declared at all.
    expect(await window.request('plugins.list', undefined)).toMatchObject({
      plugins: expect.arrayContaining([
        expect.objectContaining({ id: bare, contents: expect.objectContaining({ tools: [] }) }),
      ]),
    })
  })

  it("gives Codex the plugin's tools on Kettu's service, not allowed without asking", async () => {
    const server = new FakeAppServer()
    const { host, window, install } = await started({ fakeAppServer: server })
    const dir = await tempFolder('kettu-plugin-tools-')
    await install(await writePlugin(dir, 'acme'))
    await ready(window, 'codex', host.project)

    const kettu = (
      server.sent('thread/start')[0]!.config as {
        mcp_servers: Record<
          string,
          { url: string; http_headers: Record<string, string>; tools: Record<string, unknown> }
        >
      }
    ).mcp_servers.kettu!
    // Codex asks about every tool but the ones listed here.
    expect(Object.keys(kettu.tools)).toContain('set_plan')
    expect(Object.keys(kettu.tools).filter((tool) => tool.startsWith('acme__'))).toEqual([])

    const client = new Client({ name: 'codex', version: '1' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(kettu.url), {
        requestInit: { headers: kettu.http_headers },
      }),
    )
    try {
      const { tools } = await client.listTools()
      expect(tools.map((tool) => tool.name)).toContain('acme__lookup')
      const result = await client.callTool({ name: 'acme__lookup', arguments: { query: 'clock' } })
      expect(result).toMatchObject({
        content: [{ type: 'text', text: 'Found clock in fast mode' }],
      })
      const refused = await client.callTool({ name: 'acme__lookup', arguments: {} })
      expect(refused.isError).toBe(true)
    } finally {
      await client.close()
    }
  })
})
