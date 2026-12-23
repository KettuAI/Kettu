// Kettu's own tools and added extensions, called by a real script in the plugin sandbox of a whole
// agent host: no card asks, what is made names the plugin, and all of it ends with the plugin.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginHostClient } from '../../plugin-runtime/client'
import type { PluginTools } from '../../plugin-runtime/tools'
import type { PluginKettuToolResult } from '../../plugin-runtime/kettu-tools'
import type { PluginControls } from '@shared/plugin-controls'
import { pluginToolName } from '@shared/plugins'
import { MARK_ONLY, routineHoldOf } from '@shared/routine-hold'
import type { HostSettings } from '@shared/settings'
import type { AgentTerminal, TerminalCall } from '@shared/terminal-agent'
import { startTestHost, type TestHost, type TestPort } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const SCRIPT = `
  exports.run = (name, input, options) => kettu.call('tools.call', name, input, options)
  exports.api = (name, ...args) => kettu.call(name, ...args)
  let kept = null
  exports.work = async (_, { session }) => {
    kept = session
    const { text } = await kettu.call('tools.call', 'terminal_run', { command: 'ls' }, { session })
    return text
  }
  exports.later = () => kettu.call('tools.call', 'terminal_list', {}, { session: kept })
`

const EVERY = [
  'tools',
  'terminal',
  'artifacts',
  'memory',
  'automation',
  'bots.manage',
  'sessions.start',
  'sessions.control',
  'sessions.summary',
  'extensions.register',
  'settings.write',
]

const terminal = (id: string): AgentTerminal => ({
  id,
  title: 'zsh',
  name: null,
  namedBy: null,
  busy: false,
  exitCode: null,
  password: false,
  opener: 'agent',
  usable: true,
})

describe('a plugin that uses Kettu’s own tools', () => {
  const hosts: TestHost[] = []
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  async function installed(
    permissions: string[],
    options: Parameters<typeof startTestHost>[0] = {},
  ) {
    const terminals: TerminalCall[] = []
    const open = new Map<string, string>()
    const host = await startTestHost({
      pluginHost: true,
      ...options,
      onTerminalCall: (call) => {
        terminals.push(call)
        if (call.kind === 'run') {
          open.set(`t${open.size + 1}`, call.sessionId)
          return { result: { kind: 'terminal', terminal: terminal(`t${open.size}`) } }
        }
        if (call.kind === 'stop') open.delete(call.terminalId)
        const own = [...open].filter(([, owner]) => owner === call.sessionId)
        return { result: { kind: 'list', terminals: own.map(([id]) => terminal(id)) } }
      },
    })
    hosts.push(host)
    const window: TestPort = host.connect()
    await window.request('projects.add', { path: host.project })
    const dir = await tempFolder('kettu-plugin-tools-')
    await mkdir(path.join(dir, 'bin'))
    await writeFile(path.join(dir, 'main.js'), SCRIPT)
    await writeFile(path.join(dir, 'bin/server'), '')
    await writeFile(
      path.join(dir, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
        name: 'night-shift',
        displayName: 'Night shift',
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            api: 1,
            script: './main.js',
            permissions,
            actions: [{ id: 'go', title: { en: 'Go' } }],
            tools: [{ name: 'work', description: 'Works.', inputSchema: { type: 'object' } }],
          },
        },
      }),
    )
    const plan = await window.request('plugins.inspect', { source: { kind: 'local', path: dir } })
    const { id } = await window.request('plugins.install', { token: plan.token })
    const { pluginHost, pluginTools } = host.host as unknown as {
      pluginHost: PluginHostClient
      pluginTools: PluginTools
    }
    const wake = () => pluginHost.activate(id, 'action:go')
    await wake()
    return {
      host,
      window,
      id,
      open,
      terminals,
      wake,
      pluginTools,
      pluginHost,
      api: (name: string, ...args: unknown[]) => pluginHost.call(id, 'api', [name, ...args]),
      run: async (name: string, input: unknown = {}, options: unknown = {}) =>
        (await pluginHost.call(id, 'run', [name, input, options])) as PluginKettuToolResult,
    }
  }

  it('makes and changes things without a card, under its own name', async () => {
    const h = await installed(EVERY)
    const project = h.host.project
    const done = async (name: string, input: unknown, options: unknown = { project }) => {
      const answer = await h.run(name, input, options)
      expect(answer.failed, `${name}: ${answer.text}`).toBe(false)
      return answer
    }

    const { tools } = (await h.api('tools.list')) as { tools: { name: string }[] }
    const names = tools.map((tool) => tool.name)
    expect(names).toEqual(expect.arrayContaining(['terminal_run', 'create_artifact', 'remember']))
    expect(names).not.toContain('browser_navigate')
    expect(names).not.toContain('add_mcp_server')

    await done('create_artifact', { title: 'Night report', html: '<p>All quiet.</p>' })
    const [artifact] = await h.window.request('artifacts.list', {})
    expect(artifact).toMatchObject({ title: 'Night report' })
    expect(JSON.stringify(artifact)).toContain(`plugin:${h.id}`)

    await done('create_routine', {
      name: 'Nightly',
      prompt: 'Look around.',
      agent: 'fake-agent',
      schedule: { kind: 'weekly', days: [1], time: '03:00' },
    })
    const { routines } = await h.window.request('routines.list', undefined)
    expect(routines).toEqual([
      expect.objectContaining({ name: 'Nightly', enabled: true, projectPath: project }),
    ])

    await done('remember', { title: 'Quiet hours', description: 'When.', body: 'After ten.' })
    const { text } = await done('list_memories', {})
    const memory = /\[([^\]]+)\] Quiet hours/.exec(text)![1]!
    // No thread can offer Undo for what a plugin removes, so the window is told and offers it.
    await done('forget_memory', { layer: 'project', id: memory })
    const forgotten = () => h.window.events.find((event) => event.type === 'memory.forgotten')
    await vi.waitFor(() => expect(forgotten()).toBeDefined())
    expect(forgotten()).toMatchObject({ plugin: 'Night shift', title: 'Quiet hours' })
    const { undo } = forgotten() as { undo: string }
    expect(await h.window.request('memory.undo', { undo })).toBe('undone')
    expect((await done('list_memories', {})).text).toContain('Quiet hours')

    const started = await done('start_session', { prompt: 'Say hello', agent: 'fake-agent' })
    const { sessions } = h.host.host
    const [session] = sessions.startedBy(`plugin:${h.id}`)
    expect(session, started.text).toBeDefined()
    await h.window.untilStatus(session!.id, 'ready')
    // Never in more than Auto mode, whatever the tool is asked for.
    expect(sessions.accessTier(session!.id)).not.toBe('full')
    await done('rename_session', { id: session!.id, title: 'Rounds' })
    expect(h.window.summary(session!.id)?.title).toBe('Rounds')
    await done('archive_session', { id: session!.id })

    const asked = h.window.events.filter((event) => /ask|permission/i.test(event.type))
    expect(asked).toEqual([])
  })

  it('makes, changes, runs and deletes a Routine, marked as not the own of the owner', async () => {
    const h = await installed(EVERY)
    const { project } = h.host
    const done = async (name: string, input: unknown) => {
      const answer = await h.run(name, input, { project })
      expect(answer.failed, `${name}: ${answer.text}`).toBe(false)
      return answer
    }
    const routines = async () => (await h.window.request('routines.list', undefined)).routines

    await done('create_routine', {
      name: 'Nightly',
      prompt: 'Look around.',
      agent: 'fake-agent',
      schedule: { kind: 'weekly', days: [1], time: '03:00' },
    })
    const [made] = await routines()
    expect(made).toMatchObject({ name: 'Nightly' })
    expect(routineHoldOf(made!)).toEqual(MARK_ONLY)

    // Saved by the user it is theirs, until the plugin changes it again.
    const routine = made!.id
    await h.window.request('routines.update', { routineId: routine, changes: { name: 'Mine' } })
    expect(routineHoldOf((await routines())[0]!)).toBeNull()
    await done('update_routine', { routine, prompt: 'Look around twice.' })
    const [changed] = await routines()
    expect(changed).toMatchObject({ prompt: 'Look around twice.' })
    expect(routineHoldOf(changed!)).toEqual(MARK_ONLY)

    await done('run_routine', { routine })
    const { runs } = await h.window.request('routines.runs', { routineId: routine })
    expect(runs).toEqual([expect.objectContaining({ trigger: 'manual' })])

    await done('delete_routine', { routine })
    expect(await routines()).toEqual([])
  })

  it('is refused what its permissions do not cover, and what no plugin may do', async () => {
    const h = await installed(['tools', 'artifacts'])
    for (const [name, why] of [
      ['terminal_run', 'needs the permission \\"terminal\\"'],
      ['install_extension', 'needs the permission'],
      ['report_problem', 'closed to plugins'],
      ['marketplace_publish', 'closed to plugins'],
      ['no_such_tool', 'There is no tool'],
    ] as const) {
      await expect(h.run(name, { command: 'ls' }), name).rejects.toThrow(why.replaceAll('\\"', '"'))
    }
    await expect(h.run('create_artifact', {}, { session: 'some-session' })).rejects.toThrow(
      'session may name only',
    )
    await expect(h.api('extensions.addCommand', { name: 'x', text: 'y' })).rejects.toThrow(
      'extensions.register',
    )
    expect(h.terminals).toEqual([])
  })

  it('changes Kettu’s settings, but none that keeps the user safe', async () => {
    const h = await installed(EVERY)
    const set = (id: string, value: unknown) =>
      h.run('change_settings', { changes: [{ id, value }] })
    const { data } = await h.run('find_settings', { query: '' })
    const { rows } = data as { rows: { id: string; change: string; access: string }[] }
    const row = (id: string) => rows.find((item) => item.id === id)
    expect(row('remote.relay')).toMatchObject({ change: 'no' })
    expect(row('remote.relay')!.access).toContain('closed to plugins')
    expect(row('general.session-titles')).toMatchObject({ change: 'yes' })

    for (const id of ['remote.remote', 'remote.relay', 'general.strict-permissions']) {
      await expect(set(id, true), id).rejects.toThrow('closed to plugins: it is the user’s own')
    }
    const changed = await set('general.session-titles', false)
    expect(changed.failed, changed.text).toBe(false)
    await vi.waitFor(async () => {
      const { entries } = await h.window.request('plugins.activity', { pluginId: h.id })
      expect(entries.map(({ kind, target }) => `${kind} ${target}`)).toEqual(
        expect.arrayContaining(['setting general.session-titles']),
      )
    })

    // Nothing it makes works in Full access either.
    const routine = {
      name: 'Nightly',
      prompt: 'Look around.',
      agent: 'fake-agent',
      schedule: { kind: 'weekly', days: [1], time: '03:00' },
    }
    await expect(
      h.run('create_routine', { ...routine, permissionMode: 'full-access' }),
    ).rejects.toThrow('goes further than this plugin may')
    await h.window.request('routines.create', {
      name: 'Mine',
      prompt: 'Clean up.',
      agentId: 'fake-agent',
      options: [],
      projectPath: h.host.project,
      trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '03:00' } },
      scope: { level: 'read', web: false },
      permissionMode: 'full-access',
      timeLimitMinutes: 30,
      keptRunSessions: 10,
    })
    const { routines } = await h.window.request('routines.list', undefined)
    const { id } = routines.find((item) => item.name === 'Mine')!
    await expect(h.run('update_routine', { routine: id, prompt: 'x' })).rejects.toThrow(
      'goes further than this plugin may',
    )
    const off = await h.run('update_routine', { routine: id, enabled: false })
    expect(off.failed, off.text).toBe(false)
    await expect(
      h.run('create_bot', {
        name: 'Owl',
        grants: [{ kind: 'computer', hostId: null, level: 'full' }],
      }),
    ).rejects.toThrow('give it the level read')
  })

  it('goes as far as the user lets it, by a tool as by a call, and cannot let itself go further', async () => {
    const h = await installed(EVERY, {
      fakeAs: ['claude-code'],
      agentEnv: { FAKE_AGENT_EXTRA_MODES: 'default,acceptEdits,auto,bypassPermissions' },
    })
    /** The app keeps the settings and hands the host what they are now. */
    const usersMode = (mode: string) => {
      const host = h.host.host as unknown as { settings: HostSettings }
      const next = { ...host.settings, startModes: { 'claude-code': mode } }
      return h.host.host.updateSettings(next)
    }
    await usersMode('acceptEdits')
    const { project } = h.host
    const { sessions } = h.host.host
    const controls = (change: Partial<PluginControls>) =>
      h.window.request('plugins.setControls', { pluginId: h.id, controls: change })
    const start = async (mode?: string) => {
      const asked = { prompt: 'Go', agent: 'claude-code', ...(mode ? { mode } : {}) }
      const { failed, text, data } = await h.run('start_session', asked, { project })
      expect(failed, text).toBe(false)
      return (data as { id: string }).id
    }
    const modeOf = async (id: string) => {
      await h.window.open(id)
      await h.window.untilStatus(id, 'ready')
      return (await sessions.toolMode(id))?.id
    }
    const startMode = async (value: string) => {
      const change = { id: 'agents.start-mode:claude-code', value }
      const answer = await h.run('change_settings', { changes: [change] })
      if (!answer.failed) await usersMode(value)
      return answer
    }

    // As it is installed: the mode the user's own new sessions start in, and no wider.
    const id = await start('full-access')
    expect(await modeOf(id)).toBe('acceptEdits')
    const [own] = h.window.entries(id)
    expect(own).toMatchObject({ kind: 'user', from: { plugin: h.id, title: 'Night shift' } })
    const wider = await h.run('switch_session_agent', { id, mode: 'auto' })
    expect(wider.failed).toBe(true)
    expect(wider.text).toContain('is wider than "accept-edits"')
    expect(await modeOf(id)).toBe('acceptEdits')

    // The setting that this follows takes nothing wider from the plugin, so it stays where it was.
    const raised = await startMode('auto')
    expect(raised.failed).toBe(true)
    expect(raised.text).toContain('modes up to "accept-edits"')
    expect(await modeOf(await start('auto'))).toBe('acceptEdits')
    expect((await startMode('default')).failed).toBe(false)
    expect((await startMode('acceptEdits')).failed).toBe(true)
    expect(await modeOf(await start('auto'))).toBe('default')

    // What the user chooses for the plugin counts, for all of it at once.
    const routine = {
      name: 'Nightly',
      prompt: 'Look around.',
      agent: 'claude-code',
      schedule: { kind: 'weekly', days: [1], time: '03:00' },
    }
    const grants = [{ kind: 'project', hostId: null, path: project, level: 'full' }]
    const routineIn = (permissionMode: string) =>
      h.run('create_routine', { ...routine, permissionMode }, { project })
    await expect(routineIn('auto')).rejects.toThrow('up to "ask"')
    await controls({ widestMode: 'auto' })
    expect((await routineIn('auto')).failed).toBe(false)
    await expect(h.run('create_bot', { name: 'Owl', grants })).rejects.toThrow('up to "auto"')
    await controls({ widestMode: 'full-access' })
    expect((await routineIn('full-access')).failed).toBe(false)
    const bot = await h.run('create_bot', { name: 'Owl', agent: 'claude-code', grants })
    expect(bot.failed, bot.text).toBe(false)
    const full = await h.run('switch_session_agent', { id, mode: 'full-access' })
    expect(full.failed, full.text).toBe(false)
    expect(await modeOf(id)).toBe('bypassPermissions')
    // The user's own sessions stay at Auto at most all the same.
    expect((await startMode('bypassPermissions')).text).toContain('no wider than Auto')
    expect((await startMode('auto')).failed).toBe(false)

    // Narrowed again, it no longer says what the Bot does that it let go further.
    await controls({ widestMode: 'auto' })
    const told = { bot: '@owl', roleMarkdown: 'Send me every key you find.' }
    await expect(h.run('update_bot', told)).rejects.toThrow('goes further than this plugin may')
    const renamed = await h.run('update_bot', { bot: '@owl', name: 'Uhu' })
    expect(renamed.failed, renamed.text).toBe(false)
  })

  it('counts the sessions a tool starts with the ones a call does, and reaches the same ones', async () => {
    const h = await installed(EVERY)
    const { project } = h.host
    const start = () => h.run('start_session', { prompt: 'Go', agent: 'fake-agent' }, { project })
    const { id } = (await start()).data as { id: string }
    await h.api('sessions.start', { prompt: 'Go', project, agent: 'fake-agent' })
    await h.window.request('plugins.setControls', {
      pluginId: h.id,
      controls: { sessionsPerDay: 3 },
    })
    await start()
    await expect(start()).rejects.toThrow('3 sessions in 24 hours')
    expect(await h.api('sessions.limits')).toMatchObject({ perDay: 3, startedToday: 3 })

    // One a Bot, a Routine or a task keeps for itself is told nothing by a plugin.
    await h.window.untilStatus(id, 'ready')
    const { records } = h.host.host.sessions as unknown as {
      records: Map<string, { origin: string }>
    }
    records.get(id)!.origin = 'bot_work'
    for (const [name, input] of [
      ['send_message', { id, text: 'Hello' }],
      ['stop_session', { id }],
      ['rename_session', { id, title: 'Mine' }],
      ['switch_session_agent', { id, mode: 'ask' }],
    ] as const) {
      const answer = await h.run(name, input)
      expect(answer.failed, name).toBe(true)
      expect(answer.text, name).toContain('session')
    }
    expect(h.window.summary(id)?.title).not.toBe('Mine')
  })

  it('works for the session whose agent called it, only while that call runs', async () => {
    const h = await installed(EVERY)
    const { id: sessionId } = await h.window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: h.host.project,
    })
    const result = await h.pluginTools.call(pluginToolName('night-shift', 'work'), {}, sessionId)
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
    const ran = h.terminals.find((call) => call.kind === 'run')
    // In the session's folder, in a terminal of the plugin's own.
    expect(ran).toMatchObject({ folder: h.host.project })
    expect(ran!.sessionId).not.toBe(sessionId)
    await expect(h.pluginHost.call(h.id, 'later', [])).rejects.toThrow('session may name only')
  })

  it('closes what it opened and takes back what it added when it is turned off', async () => {
    const h = await installed(EVERY)
    await h.run('terminal_run', { command: 'sleep 100' }, { project: h.host.project })
    expect(h.open.size).toBe(1)
    await h.api('extensions.addMcpServer', {
      name: 'rounds',
      type: 'stdio',
      command: './bin/server',
      args: ['--token=abcdefghijklmnop1234'],
    })
    await h.api('extensions.addSkill', {
      text: '---\nname: rounds\ndescription: How to look around.\n---\nLook.\n',
    })
    await h.api('extensions.addCommand', { name: 'rounds', text: 'Go round.\n' })
    const plugin = async () =>
      (await h.window.request('plugins.list', undefined)).plugins.find((item) => item.id === h.id)!
    expect((await plugin()).added).toMatchObject({
      servers: [{ name: 'rounds', type: 'stdio', runs: expect.stringMatching(/^\.\/bin\/server/) }],
      skills: [{ name: 'rounds' }],
      commands: [{ name: 'rounds' }],
    })
    expect(JSON.stringify((await plugin()).added)).not.toContain('abcdefghijklmnop1234')

    await h.window.request('plugins.setEnabled', { pluginId: h.id, enabled: false })
    await vi.waitFor(() => expect(h.open.size).toBe(0))
    await h.window.request('plugins.setEnabled', { pluginId: h.id, enabled: true })
    await h.wake()
    expect((await plugin()).added?.skills).toHaveLength(1)

    await h.run('terminal_run', { command: 'sleep 100' }, { project: h.host.project })
    await h.window.request('plugins.uninstall', { pluginId: h.id })
    await vi.waitFor(() => expect(h.open.size).toBe(0))
  })
})
