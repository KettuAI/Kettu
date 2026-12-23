// Real plugins that steer sessions, change messages and answer requests, each in its own engine
// against a whole host: what each permission opens, and what the user's settings hold back.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectiveModeOf } from '@shared/permission-modes'
import type { PluginControls, PluginWidestMode } from '@shared/plugin-controls'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ThreadEntry, UserContent } from '@shared/thread'
import { startTestHost, type TestHost, type TestPort } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

/** Runs the calls its setting holds, one after another, and says what became of each. */
const CALLER = `
  kettu.on('action.run', async () => {
    const calls = JSON.parse(await kettu.call('settings.get', 'do'))
    const said = []
    for (const [name, options] of calls) {
      try {
        said.push({ ok: await kettu.call(name, options) })
      } catch (error) {
        said.push({ refused: String(error.message) })
      }
    }
    console.log('SAID ' + JSON.stringify(said))
  })
`

/** Changes, holds, ignores or breaks on a message, by the words in it. */
const EDITOR = (word: string) => `
  kettu.on('session.beforeSend', ({ text, command, attachments }) => {
    console.log('ASKED ' + JSON.stringify({ text, command, attachments }))
    if (text.includes('hold')) return { hold: { reason: 'Not on a Friday' } }
    if (text.includes('late')) return new Promise((resolve) => setTimeout(resolve, 1500))
    if (text.includes('broken')) throw new Error('broken')
    if (text.includes('one')) return { rewrite: { text: text + ' ${word}' } }
  })
`

const APPROVER = `
  kettu.on('session.permissionRequested', ({ request, canApprove }) => {
    console.log('ASKED ' + JSON.stringify({ command: request.command, canApprove }))
    return { allow: 'once' }
  })
`

const GUARD = `
  kettu.on('session.permissionRequested', () => ({ deny: 'Not here' }))
`

const TEST_SETTINGS: HostSettings = {
  locale: 'en',
  agents: { 'fake-agent': { enabled: true }, 'claude-code': { enabled: true } },
  addedAgents: DEFAULT_SETTINGS.addedAgents,
  disabledAgents: DEFAULT_SETTINGS.disabledAgents,
  proxy: DEFAULT_SETTINGS.proxy,
  git: DEFAULT_SETTINGS.git,
  mcp: DEFAULT_SETTINGS.mcp,
  marketplace: DEFAULT_SETTINGS.marketplace,
  startModes: {},
  idleSessions: DEFAULT_SETTINGS.idleSessions,
  workflow: DEFAULT_SETTINGS.workflow,
  startedSessions: DEFAULT_SETTINGS.startedSessions,
  usage: { fromComputer: false },
  sessionTitles: true,
  promptSuggestions: true,
  continueAfterLimit: true,
  agentPasswords: false,
  lightModel: { mode: 'small' },
  localizeUpstreamTitles: true,
  sessionTitleConstraints: '',
  thinkingTranslationModel: { mode: 'follow' },
  initialSetupDone: true,
  defaultAgent: null,
  computerUse: DEFAULT_SETTINGS.computerUse,
  downloadService: false,
}

type Reply = { ok?: any; refused?: string } // eslint-disable-line @typescript-eslint/no-explicit-any

describe('plugin-session-control', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  async function started(options: Parameters<typeof startTestHost>[0] = {}) {
    const host = await startTestHost({ pluginHost: true, ...options })
    hosts.push(host)
    const window = host.connect()

    // A plugin installed again comes from the folder it came from before.
    const folders = new Map<string, string>()
    const install = async (
      name: string,
      script: string,
      permissions: string[],
      events: string[] = [],
      version = '1.0.0',
    ): Promise<string> => {
      const folder = folders.get(name) ?? path.join(await tempFolder('kettu-plugin-control-'), name)
      folders.set(name, folder)
      await mkdir(path.join(folder, 'sh.kettu'), { recursive: true })
      await writeFile(
        path.join(folder, 'plugin.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
          name,
          version,
          extensions: {
            'sh.kettu': {
              format: 1,
              script: './sh.kettu/main.js',
              api: 1,
              permissions,
              events,
              actions: [{ id: 'go', title: { en: 'Go' } }],
              settings: [{ key: 'do', type: 'string', title: { en: 'Do' } }],
            },
          },
        }),
      )
      await writeFile(path.join(folder, 'sh.kettu', 'main.js'), script)
      const plan = await window.request('plugins.inspect', {
        source: { kind: 'local', path: folder },
      })
      return (await window.request('plugins.install', { token: plan.token })).id
    }

    const said = (pluginId: string, mark: string): unknown[] =>
      host.pluginLogs.flatMap((line) => {
        const at = line.indexOf(` ${mark} `)
        return at >= 0 && line.startsWith(`${pluginId} `)
          ? [JSON.parse(line.slice(at + mark.length + 2))]
          : []
      })

    /** What the caller plugin's calls came to. */
    const run = async (
      pluginId: string,
      calls: [string, Record<string, unknown>][],
    ): Promise<Reply[]> => {
      const before = said(pluginId, 'SAID').length
      await window.request('plugins.setSetting', {
        pluginId,
        key: 'do',
        value: JSON.stringify(calls),
      })
      await window.request('plugins.actionRun', { pluginId, actionId: 'go' })
      await vi.waitFor(() => expect(said(pluginId, 'SAID').length).toBe(before + 1))
      return said(pluginId, 'SAID').at(-1) as Reply[]
    }

    const open = async (): Promise<string> => {
      const { id } = await window.request('sessions.create', {
        agentId: 'fake-agent',
        projectPath: host.project,
      })
      await window.open(id)
      await window.untilStatus(id, 'ready')
      return id
    }

    return { host, window, install, run, said, open }
  }

  const users = (window: TestPort, id: string) =>
    window
      .entries(id)
      .filter((entry): entry is Extract<ThreadEntry, { kind: 'user' }> => entry.kind === 'user')

  const texts = (content: readonly UserContent[]): string =>
    content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')

  async function send(window: TestPort, id: string, text: string): Promise<void> {
    const ended = window.entries(id).filter((entry) => entry.kind === 'turn_end').length
    await window.request('sessions.prompt', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => window.entries(id).filter((entry) => entry.kind === 'turn_end').length > ended,
    )
    await window.untilStatus(id, 'ready')
  }

  it('steers any session of the user’s with sessions.control, and says who wrote to it', async () => {
    const { host, window, install, run, open } = await started()
    const id = await open()
    const pilot = await install('pilot', CALLER, ['sessions.control'])
    const [renamed, pinned, sent] = await run(pilot, [
      ['sessions.rename', { id, title: 'Steered' }],
      ['sessions.pin', { id }],
      ['sessions.send', { id, text: 'Carry on' }],
    ])
    expect(renamed!.ok.title).toBe('Steered')
    expect(pinned!.ok.id).toBe(id)
    expect(sent!.ok).toEqual({ id, delivered: 'sent' })
    await window.untilEntry(id, (entry) => entry.kind === 'turn_end')
    await window.untilStatus(id, 'ready')
    expect(users(window, id)[0]).toMatchObject({ from: { plugin: pilot, title: 'pilot' } })

    const [forked, archived, back] = await run(pilot, [
      ['sessions.fork', { id }],
      ['sessions.archive', { id }],
      ['sessions.unarchive', { id }],
    ])
    expect(forked!.ok.id).not.toBe(id)
    expect([archived!.ok.archived, back!.ok.archived]).toEqual([true, false])
    // What it did is in its activity by the project, without the title and what was said.
    const activity = await (
      host.host as unknown as { pluginActivity: { list(pluginId: string): Promise<unknown[]> } }
    ).pluginActivity.list(pilot)
    expect(JSON.stringify(activity)).not.toMatch(/Carry on|Steered/)
    expect(activity).toContainEqual(
      expect.objectContaining({ kind: 'session', target: path.basename(host.project) }),
    )
  })

  it('reaches nothing without the permission, and never a session that is not the user’s', async () => {
    const { host, window, install, run, open } = await started()
    const id = await open()
    const hidden = await open()
    // As a Bot, a Routine or a task keeps one of its own, and what such a session started.
    const records = (
      host.host.sessions as unknown as {
        records: Map<string, { origin: string; parentId: string | null }>
      }
    ).records
    records.get(hidden)!.origin = 'bot_work'
    const child = await open()
    records.get(child)!.parentId = hidden

    const starter = await install('starter', CALLER, ['sessions.start'])
    const denied = await run(starter, [
      ['sessions.send', { id, text: 'Hello' }],
      ['sessions.stop', { id }],
      ['sessions.setAgent', { id, mode: 'ask' }],
      ['sessions.queue', { id }],
    ])
    expect(denied[0]!.refused).toContain('"sessions.control"')
    for (const { refused } of denied.slice(1)) {
      expect(refused).toContain('needs the permission "sessions.control"')
    }

    const pilot = await install('pilot', CALLER, ['sessions.control', 'sessions.start'])
    for (const target of [hidden, child, 'ghost']) {
      const replies = await run(pilot, [
        ['sessions.send', { id: target, text: 'Hello', now: true }],
        ['sessions.stop', { id: target }],
        ['sessions.resume', { id: target }],
        ['sessions.archive', { id: target }],
        ['sessions.unarchive', { id: target }],
        ['sessions.rename', { id: target, title: 'Mine' }],
        ['sessions.pin', { id: target }],
        ['sessions.setAgent', { id: target, mode: 'ask' }],
        ['sessions.fork', { id: target }],
        ['sessions.queue', { id: target }],
        ['sessions.clearQueue', { id: target }],
      ])
      expect(replies.map(({ refused }) => refused)).toEqual(
        replies.map(() => `No session ${target}`),
      )
    }
    expect(window.entries(hidden)).toEqual([])
  })

  it('never answers what a session asks, and hands back what it takes from the queue', async () => {
    const { window, install, run, open } = await started()
    const id = await open()
    const pilot = await install('pilot', CALLER, ['sessions.control'])
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: '/permission' }],
    })
    await window.untilStatus(id, 'awaiting_permission')
    const [sent, queue] = await run(pilot, [
      ['sessions.send', { id, text: 'Yes, go on', now: true }],
      ['sessions.queue', { id }],
    ])
    expect(sent!.ok).toEqual({ id, delivered: 'queued' })
    expect(window.summary(id)?.status).toBe('awaiting_permission')
    expect(queue!.ok.items).toEqual([
      expect.objectContaining({ from: 'plugin', own: true, text: null }),
    ])
    const [cleared, stopped] = await run(pilot, [
      ['sessions.clearQueue', { id }],
      ['sessions.stop', { id }],
    ])
    expect(cleared!.ok).toEqual({ id, cleared: 1 })
    expect(stopped!.ok).toEqual({ id, stopped: true })
    await window.untilStatus(id, 'ready')
    expect(users(window, id)).toHaveLength(1)
  })

  it('starts sessions without a limit until the user sets one', async () => {
    const { window, host, install, run } = await started()
    await window.request('projects.add', { path: host.project })
    const starter = await install('starter', CALLER, ['sessions.start'])
    const start = (n: number): [string, Record<string, unknown>][] =>
      Array.from({ length: n }, () => [
        'sessions.start',
        { prompt: 'Go', project: host.project, agent: 'fake-agent' },
      ])
    const many = await run(starter, start(12))
    expect(many.filter(({ refused }) => refused)).toEqual([])
    await window.request('plugins.setControls', {
      pluginId: starter,
      controls: { sessionsPerDay: 13 },
    })
    const [one, two, limits] = await run(starter, [...start(2), ['sessions.limits', {}]])
    expect(one!.ok).toBeTruthy()
    expect(two!.refused).toContain('13 sessions in 24 hours')
    expect(limits!.ok).toMatchObject({ atOnce: null, perDay: 13, startedToday: 13 })
    const [set] = await run(starter, [['plugins.setControls', { sessionsPerDay: null }]])
    expect(set!.refused).toContain('No host function')
  })

  /** A host whose user starts sessions in `mode`, and what a plugin of it does with modes. */
  async function withModes(mode: string, userDataPath?: string) {
    const kit = await started({
      fakeAs: ['claude-code'],
      agentEnv: { FAKE_AGENT_EXTRA_MODES: 'default,acceptEdits,auto,bypassPermissions' },
      settings: { ...TEST_SETTINGS, startModes: { 'claude-code': mode } },
      ...(userDataPath ? { userDataPath } : {}),
    })
    const { host, window, run } = kit
    await window.request('projects.add', { path: host.project })
    const startIn = async (plugin: string, mode?: string): Promise<string> => {
      const [reply] = await run(plugin, [
        [
          'sessions.start',
          { prompt: 'Go', project: host.project, agent: 'claude-code', ...(mode ? { mode } : {}) },
        ],
      ])
      return reply!.ok.id as string
    }
    const modeOf = async (id: string): Promise<string | undefined> => {
      await window.open(id)
      await window.untilStatus(id, 'ready')
      return effectiveModeOf('claude-code', window.thread(id).session.config)?.value
    }
    return { ...kit, startIn, modeOf }
  }

  it('holds the sessions it starts and changes to the widest mode the user lets it have', async () => {
    const kit = await withModes('acceptEdits')
    const { window, install, run, modeOf } = kit
    const plugin = await install('modes', CALLER, ['sessions.start', 'sessions.control'])
    const startIn = (mode?: string) => kit.startIn(plugin, mode)
    const widest = (widestMode: PluginWidestMode) =>
      window.request('plugins.setControls', { pluginId: plugin, controls: { widestMode } })

    // By default, the mode the user's own new sessions start in.
    expect(await modeOf(await startIn())).toBe('acceptEdits')
    expect(await modeOf(await startIn('full-access'))).toBe('acceptEdits')
    expect(await modeOf(await startIn('ask'))).toBe('default')

    await widest('ask')
    const asking = await startIn('auto')
    expect(await modeOf(asking)).toBe('default')
    const [wider] = await run(plugin, [['sessions.setAgent', { id: asking, mode: 'auto' }]])
    expect(wider!.refused).toContain('modes up to "ask"')
    expect(await modeOf(asking)).toBe('default')

    await widest('full-access')
    expect(await modeOf(await startIn('full-access'))).toBe('bypassPermissions')
    const [set] = await run(plugin, [['sessions.setAgent', { id: asking, mode: 'full-access' }]])
    expect(set!.ok).toMatchObject({ id: asking, mode: 'bypassPermissions' })
  })

  it('keeps a plugin from before there was a choice at Auto until the user makes one', async () => {
    const userDataPath = await tempFolder('kettu-plugin-control-')
    const first = await started({ userDataPath })
    const plugin = await first.install('older', CALLER, ['sessions.start', 'sessions.control'])
    await first.host.stop()
    hosts.splice(hosts.indexOf(first.host), 1)
    // As a version of Kettu that knew no controls left it.
    const file = path.join(userDataPath, 'state', 'kettu-plugins.json')
    const stored = JSON.parse(await readFile(file, 'utf8')) as {
      plugins: Record<string, { controls?: PluginControls }>
    }
    expect(stored.plugins[plugin]!.controls).toMatchObject({ widestMode: 'default' })
    delete stored.plugins[plugin]!.controls
    await writeFile(file, JSON.stringify(stored))

    const asking = await withModes('default', userDataPath)
    // Auto is the most it may have, and the user's own mode is still what it is held to.
    expect(await asking.modeOf(await asking.startIn(plugin, 'auto'))).toBe('default')
    await asking.host.stop()
    hosts.splice(hosts.indexOf(asking.host), 1)

    const { window, run, startIn, modeOf } = await withModes('bypassPermissions', userDataPath)
    expect(await modeOf(await startIn(plugin))).toBe('auto')
    const id = await startIn(plugin, 'full-access')
    expect(await modeOf(id)).toBe('auto')
    const [wider, limits] = await run(plugin, [
      ['sessions.setAgent', { id, mode: 'full-access' }],
      ['sessions.limits', {}],
    ])
    expect(wider!.refused).toContain('modes up to "auto"')
    expect(await modeOf(id)).toBe('auto')
    expect(limits!.ok.widestMode).toBe('default-to-auto')

    // Setting something else is no choice of a mode; choosing one is.
    const set = (controls: Partial<PluginControls>) =>
      window.request('plugins.setControls', { pluginId: plugin, controls })
    expect((await set({ sessionsPerDay: 50 })).controls!.widestMode).toBe('default-to-auto')
    await set({ widestMode: 'default' })
    expect(await modeOf(await startIn(plugin))).toBe('bypassPermissions')
  })

  it('shows a changed message with the user’s own words, which one press sends again', async () => {
    const { window, install, said, open } = await started()
    const first = await install('first', EDITOR('two'), ['prompt.rewrite'], ['session.beforeSend'])
    const second = await install(
      'second',
      EDITOR('three'),
      ['prompt.rewrite'],
      ['session.beforeSend'],
    )
    const id = await open()
    await send(window, id, 'one')
    const [entry] = users(window, id)
    expect(texts(entry!.content)).toBe('one two three')
    expect(entry!.rewritten).toEqual({
      original: 'one',
      by: [
        { pluginId: first, plugin: 'first' },
        { pluginId: second, plugin: 'second' },
      ],
    })
    expect(said(second, 'ASKED')).toEqual([{ text: 'one two', command: null, attachments: [] }])
    // The agent got the new text, and says so. A command of the agent's own is shown to no plugin.
    await send(window, id, '/recall')
    expect(JSON.stringify(window.entries(id).slice(-3))).toContain('one two three')

    await window.request('sessions.sendOriginal', { sessionId: id, entryId: entry!.id })
    await window.until(() => users(window, id).length === 3)
    await window.untilStatus(id, 'ready')
    expect(texts(users(window, id)[2]!.content)).toBe('one')
    expect(users(window, id)[2]!.rewritten).toBeUndefined()
    expect(said(first, 'ASKED')).toHaveLength(1)
  })

  it('sends a message as it was when a plugin is slow or fails, and gives a held one back', async () => {
    const { window, install, open } = await started()
    await install('editor', EDITOR('two'), ['prompt.rewrite'], ['session.beforeSend'])
    const id = await open()
    await send(window, id, 'a late one')
    await send(window, id, 'a broken one')
    expect(users(window, id).map(({ content }) => texts(content))).toEqual([
      'a late one',
      'a broken one',
    ])
    expect(users(window, id).every(({ rewritten }) => rewritten === undefined)).toBe(true)

    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: 'hold this' }],
    })
    await window.untilEntry(id, (entry) => entry.kind === 'notice')
    await window.untilStatus(id, 'ready')
    expect(users(window, id)).toHaveLength(2)
    const notice = window.entries(id).find((entry) => entry.kind === 'notice')
    expect(JSON.stringify(notice)).toContain('editor held your message')
    expect(JSON.stringify(notice)).toContain('Not on a Friday')
    expect(JSON.stringify(window.events)).toContain('hold this')
  })

  it('takes only settings that make sense, and turns approvals off when the permissions change', async () => {
    const { window, install } = await started()
    const permissions = ['requests.decide']
    const events = ['session.permissionRequested']
    const pluginId = await install('approver', APPROVER, permissions, events)
    const plugin = async () => {
      const { plugins } = await window.request('plugins.list', undefined)
      return plugins.find((item) => item.id === pluginId)!
    }
    expect((await plugin()).controls).toEqual({
      sessionsAtOnce: null,
      sessionsPerDay: null,
      widestMode: 'default',
      approves: false,
    })
    for (const controls of [
      { sessionsAtOnce: 0 },
      { sessionsPerDay: 1.5 },
      { sessionsPerDay: '3' },
      { widestMode: 'root' },
      { approves: 'yes' },
      { limitless: true },
    ]) {
      await expect(
        window.request('plugins.setControls', { pluginId, controls } as never),
        JSON.stringify(controls),
      ).rejects.toMatchObject({ code: 'invalid_params' })
    }
    await window.request('plugins.setControls', {
      pluginId,
      controls: { approves: true, sessionsAtOnce: 2 },
    })
    // The same permissions again leave the switch as it is; other ones turn it off.
    await install('approver', APPROVER, permissions, events, '1.0.1')
    expect((await plugin()).controls).toMatchObject({ approves: true, sessionsAtOnce: 2 })
    await install('approver', APPROVER, [...permissions, 'sessions.start'], events, '1.0.2')
    expect((await plugin()).controls).toMatchObject({ approves: false, sessionsAtOnce: 2 })
  })

  it('approves only once the user let it, and never against a refusal', async () => {
    const { window, install, said, open } = await started()
    const approver = await install(
      'approver',
      APPROVER,
      ['requests.decide'],
      ['session.permissionRequested'],
    )
    const id = await open()
    const ask = async (): Promise<void> => {
      await window.request('sessions.prompt', {
        sessionId: id,
        content: [{ type: 'text', text: '/permission' }],
      })
    }
    const approvals = () =>
      window.entries(id).filter((entry) => entry.kind === 'plugin_approval').length

    // Off after the install: it is not even asked.
    await ask()
    await window.untilStatus(id, 'awaiting_permission')
    expect(said(approver, 'ASKED')).toEqual([])
    await window.request('sessions.cancel', { sessionId: id })
    await window.untilStatus(id, 'ready')

    await window.request('plugins.setControls', {
      pluginId: approver,
      controls: { approves: true },
    })
    await ask()
    await window.untilEntry(id, (entry) => entry.kind === 'plugin_approval')
    await window.untilStatus(id, 'ready')
    expect(approvals()).toBe(1)
    expect(said(approver, 'ASKED')).toEqual([
      { command: 'pnpm test --filter login', canApprove: true },
    ])
    expect(JSON.stringify(window.entries(id))).toContain('You chose `allow-once`')

    await install('guard', GUARD, ['requests.check'], ['session.permissionRequested'])
    await ask()
    await window.untilEntry(id, (entry) => entry.kind === 'plugin_denial')
    await window.untilStatus(id, 'ready')
    expect(approvals()).toBe(1)
  })
})
