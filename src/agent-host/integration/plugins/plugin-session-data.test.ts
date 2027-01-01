// What two real plugins learn of the same sessions: one that may see what sessions are about, and
// one that may read them, know where projects are and see what they used.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestHost, type TestHost } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const EVENTS = [
  'session.created',
  'session.renamed',
  'session.archived',
  'session.unarchived',
  'session.activityChanged',
  'session.turnEnded',
  'session.output',
  'workspace.changed',
]

// Lines of the log are cut, so what is long goes in parts.
const SCRIPT = `
  let line = 0
  const tell = (name, value) => {
    const text = JSON.stringify(value)
    const id = ++line
    for (let at = 0; at < text.length; at += 6000) {
      console.log('SEEN ' + JSON.stringify({ id, name, part: text.slice(at, at + 6000) }))
    }
  }
  for (const event of ${JSON.stringify(EVENTS)}) kettu.on(event, (payload) => tell(event, payload))
  const ask = async (name, ...args) => {
    try {
      tell(name, await kettu.call(name, ...args))
    } catch (error) {
      tell(name, { refused: String(error.message) })
    }
  }
  kettu.on('session.unarchived', ({ session }) => ask('sessions.plan', session.id))
  kettu.on('action.run', async () => {
    const { sessions } = await kettu.call('sessions.list')
    tell('sessions.list', { sessions })
    const id = sessions[0].id
    await ask('sessions.get', id)
    await ask('sessions.plan', id)
    await ask('sessions.plan', 'nowhere')
    await ask('sessions.read', { id, tools: true })
    await ask('sessions.search', { id, text: 'secret word' })
    await ask('usage.buckets.list', { from: 0, to: Date.now() + 3600000 })
    for (const list of ['projects', 'tasks', 'workflows', 'routines', 'artifacts', 'agents',
      'mcpServers', 'commands', 'roles', 'bots']) await ask('workspace.' + list)
    tell('done', null)
  })
`

type Seen = { name: string; value: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any

describe('plugin-session-data', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  async function install(host: TestHost, name: string, permissions: string[]): Promise<string> {
    const folder = path.join(await tempFolder('kettu-plugin-data-'), name)
    await mkdir(path.join(folder, 'sh.kettu'), { recursive: true })
    await writeFile(
      path.join(folder, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name,
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            script: './sh.kettu/main.js',
            api: 1,
            permissions,
            events: EVENTS,
            actions: [{ id: 'look', title: { en: 'Look' } }],
          },
        },
      }),
    )
    await writeFile(path.join(folder, 'sh.kettu', 'main.js'), SCRIPT)
    const window = host.connect()
    const plan = await window.request('plugins.inspect', {
      source: { kind: 'local', path: folder },
    })
    return (await window.request('plugins.install', { token: plan.token })).id
  }

  function seenBy(host: TestHost, pluginId: string): Seen[] {
    const parts = new Map<number, { name: string; text: string }>()
    for (const line of host.pluginLogs) {
      const at = line.indexOf(' SEEN ')
      if (at < 0 || !line.startsWith(`${pluginId} `)) continue
      const { id, name, part } = JSON.parse(line.slice(at + 6)) as {
        id: number
        name: string
        part: string
      }
      parts.set(id, { name, text: (parts.get(id)?.text ?? '') + part })
    }
    return [...parts.values()].map(({ name, text }) => ({ name, value: JSON.parse(text) }))
  }

  it('tells a plugin of a role the user saves or deletes', async () => {
    const host = await startTestHost({ pluginHost: true })
    hosts.push(host)
    const pluginId = await install(host, 'roles', ['workspace.read'])
    const window = host.connect()
    const told = () =>
      seenBy(host, pluginId).filter(
        (item) => item.name === 'workspace.changed' && item.value.lists.includes('roles'),
      ).length
    // Installing the plugin is a change of its own, told within a second.
    await new Promise((done) => setTimeout(done, 2_500))
    for (const change of [
      () => window.request('roles.save', { slug: 'writer', title: 'Writer', body: 'Write.' }),
      () => window.request('roles.delete', { slug: 'writer' }),
    ]) {
      const before = told()
      await change()
      await vi.waitFor(() => expect(told()).toBe(before + 1), { timeout: 10_000, interval: 100 })
    }
  })

  it('shows each plugin what its permissions say and nothing more', async () => {
    const host = await startTestHost({ pluginHost: true })
    hosts.push(host)
    const little = await install(host, 'little', ['sessions.summary', 'workspace.read'])
    const all = await install(host, 'all', [
      'sessions.summary',
      'sessions.content',
      'projects.paths',
      'usage.read',
      'workspace.read',
    ])
    const window = host.connect()
    await window.request('projects.add', { path: host.project })
    await window.request('routines.create', {
      name: 'Morning check',
      prompt: 'The routine secret',
      agentId: 'fake-agent',
      projectPath: host.project,
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } },
      scope: { level: 'read', web: false },
      timeLimitMinutes: 60,
    } as never)

    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: '/plan Remember the secret word: aardvark' }],
    })
    await window.untilStatus(id, 'running')
    await window.untilStatus(id, 'ready')
    await window.request('sessions.rename', { sessionId: id, title: 'Named by hand' })
    for (const pluginId of [little, all]) {
      await window.request('plugins.actionRun', { pluginId, actionId: 'look' })
    }
    await window.request('sessions.archive', { sessionId: id })
    await window.request('sessions.unarchive', { sessionId: id })
    const names = (pluginId: string) => new Set(seenBy(host, pluginId).map((item) => item.name))
    for (const pluginId of [little, all]) {
      await vi.waitFor(
        () => {
          const seen = names(pluginId)
          for (const name of ['done', 'session.unarchived', 'workspace.changed']) {
            expect(seen, name).toContain(name)
          }
        },
        { timeout: 20_000, interval: 100 },
      )
    }

    const seenLittle = seenBy(host, little)
    const seenAll = seenBy(host, all)
    const of = (seen: Seen[], name: string) =>
      seen.filter((item) => item.name === name).map((item) => item.value)

    // Both hear of the session's life, in the order it had.
    for (const seen of [seenLittle, seenAll]) {
      const life = seen.map((item) => item.name).filter((name) => name.startsWith('session.'))
      const first = (name: string) => life.indexOf(name)
      expect(first('session.created')).toBe(0)
      expect(first('session.activityChanged')).toBeGreaterThan(0)
      expect(first('session.turnEnded')).toBeGreaterThan(first('session.activityChanged'))
      expect(first('session.archived')).toBeGreaterThan(first('session.turnEnded'))
      expect(first('session.unarchived')).toBeGreaterThan(first('session.archived'))
      expect(of(seen, 'session.renamed').at(-1)).toMatchObject({
        session: { id, title: 'Named by hand' },
      })
      expect(of(seen, 'sessions.get')[0]).toMatchObject({
        id,
        projectName: path.basename(host.project),
        lastTurn: { outcome: 'end_turn' },
      })
      expect(of(seen, 'workspace.routines')[0]).toMatchObject({
        routines: [{ name: 'Morning check', projectName: path.basename(host.project) }],
      })
      expect(of(seen, 'workspace.changed').flatMap((value) => value.lists)).toContain('routines')
      expect(JSON.stringify(seen)).not.toContain('The routine secret')
    }

    // The one that may not read sessions was sent nothing that was written, run or printed.
    expect(of(seenLittle, 'session.output')).toEqual([])
    for (const name of [
      'sessions.plan',
      'sessions.read',
      'sessions.search',
      'usage.buckets.list',
    ]) {
      expect(of(seenLittle, name)[0]!.refused, name).toMatch(/permission/)
    }
    const activities = of(seenLittle, 'session.activityChanged').flatMap((value) =>
      value.session.activity ? [value.session.activity] : [],
    )
    for (const activity of activities) {
      expect(Object.keys(activity).sort()).toEqual(['entry', 'kind', 'startedAt'])
    }
    for (const value of of(seenLittle, 'session.turnEnded'))
      expect(value).not.toHaveProperty('usage')
    // The old `project` field stays for the plugins made before; no other place names the folder.
    const withoutProject = JSON.stringify(seenLittle, (key, value: unknown) =>
      key === 'project' ? undefined : value,
    )
    expect(withoutProject).not.toContain(host.dir)

    // The one that may gets all of the reply and the output as they were made, and can go back.
    const chunks = of(seenAll, 'session.output').flatMap((value) => value.chunks)
    const written = new Map<string, string>()
    for (const chunk of chunks) {
      written.set(
        chunk.entry,
        chunk.replace ? chunk.text : (written.get(chunk.entry) ?? '') + chunk.text,
      )
    }
    const entries = window.entries(id)
    const replies = entries.filter((entry) => entry.kind === 'agent')
    expect(replies.length).toBeGreaterThan(0)
    for (const reply of replies) expect(written.get(reply.id)).toBe(reply.markdown)
    const [page] = of(seenAll, 'sessions.read')
    const tools = entries.filter((entry) => entry.kind === 'tool')
    expect(page!.turns[0].tools.map((tool: { id: string }) => tool.id)).toEqual(
      tools.map((tool) => tool.id),
    )
    expect(of(seenAll, 'sessions.search')[0]).toMatchObject({
      matches: expect.arrayContaining([
        expect.objectContaining({
          turn: 1,
          role: 'user',
          excerpt: expect.stringContaining('aardvark'),
        }),
      ]),
      more: false,
    })
    expect(of(seenAll, 'sessions.get')[0]).toMatchObject({ projectPath: host.project })
    // The plan is there whole once its turn ended, and again once the archive closed the session,
    // when only the store has it.
    const whole = {
      steps: [
        { text: 'Read the failing test', status: 'completed' },
        { text: 'Find the second clock read', status: 'completed' },
        { text: 'Thread one timestamp through', status: 'completed' },
        { text: 'Add a fake-timer regression test', status: 'completed' },
      ],
    }
    expect(of(seenAll, 'session.unarchived')[0]!.session).toMatchObject({
      state: 'closed',
      plan: null,
    })
    await vi.waitFor(
      () => {
        const plans = of(seenBy(host, all), 'sessions.plan')
        expect(plans.filter((plan) => plan.steps)).toEqual([whole, whole])
        expect(plans.filter((plan) => plan.refused)).toEqual([
          { refused: expect.stringContaining('No session nowhere') },
        ])
      },
      { timeout: 10_000, interval: 100 },
    )
    expect(of(seenAll, 'usage.buckets.list')[0]).toMatchObject({ buckets: expect.any(Array) })
    expect(of(seenAll, 'session.turnEnded')[0]).toHaveProperty('usage')
  })
})
