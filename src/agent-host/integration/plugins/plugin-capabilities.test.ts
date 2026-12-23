// Consolidated plugin sessions, templates, mentions, and network proxy integration tests.

import dns from 'node:dns'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginRecall } from '@shared/plugin-recalls'
import { pluginStarter } from '@shared/plugins'
import { startTestHost, type TestHost, type TestPort } from '../../testing/harness'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tempFolder } from '../../testing/temp'
import type { AgentId } from '@shared/agents'
import type { UserContent } from '@shared/thread'
import { FakeAppServer, turn } from '../../testing/fake-app-server'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'

vi.setConfig({ testTimeout: 60_000 })

function baseHostSettings(): HostSettings {
  return {
    locale: 'en',
    agents: { 'fake-agent': { enabled: true } },
    addedAgents: DEFAULT_SETTINGS.addedAgents,
    disabledAgents: DEFAULT_SETTINGS.disabledAgents,
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    initialSetupDone: true,
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

describe('plugin-sessions', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  const PLUGIN = 'p0123456789ab'
  const OWN = { any: false, now: false }

  async function started() {
    const host = await startTestHost()
    hosts.push(host)
    const window = host.connect()
    const id = await host.host.sessions.steering.start(PLUGIN, {
      prompt: 'Look at it',
      projectPath: host.project,
      agentId: 'fake-agent',
      title: 'Looking',
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    return { host, window, id }
  }

  it("marks a session a plugin starts as the plugin's, in the plugin's own count", async () => {
    const { host, id } = await started()
    const sessions = host.host.sessions
    expect(sessions.startedBy(pluginStarter(PLUGIN)).map((session) => session.id)).toEqual([id])
    expect(sessions.startedBy(pluginStarter('p00000000000a'))).toEqual([])
    expect(sessions.startedBy(PLUGIN)).toEqual([])
  })

  it('lets a plugin message the sessions it started and no other', async () => {
    const { host, window, id } = await started()
    const sessions = host.host.sessions
    await expect(sessions.steering.send(PLUGIN, id, 'And the tests?', OWN)).resolves.toMatchObject({
      delivered: 'sent',
    })
    await window.untilStatus(id, 'running')
    await window.untilStatus(id, 'ready')

    // Another plugin's session, one the user made and one that does not exist are all out of reach.
    await expect(sessions.steering.send('p00000000000a', id, 'x', OWN)).rejects.toMatchObject({
      code: 'restricted',
    })
    const user = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.open(user.id)
    await window.untilStatus(user.id, 'ready')
    await expect(sessions.steering.send(PLUGIN, user.id, 'x', OWN)).rejects.toMatchObject({
      code: 'restricted',
    })
    await expect(sessions.steering.send(PLUGIN, 'ghost', 'x', OWN)).rejects.toThrow()
    expect(window.entries(user.id).some((entry) => entry.kind === 'user')).toBe(false)
  })
})

describe('plugin-templates', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'

  type Files = Record<string, string>

  /** A plugin with no script that holds only the files it is given under `sh.kettu/templates`. */
  async function writePlugin(dir: string, name: string, files: Files): Promise<string> {
    const folder = path.join(dir, name)
    await mkdir(folder, { recursive: true })
    await writeFile(
      path.join(folder, 'plugin.json'),
      JSON.stringify({
        $schema: SCHEMA,
        name,
        version: '1.0.0',
        extensions: { 'sh.kettu': { format: 1 } },
      }),
    )
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(folder, file)), { recursive: true })
      await writeFile(path.join(folder, file), text)
    }
    return folder
  }

  const WEEKLY = {
    'sh.kettu/templates/weekly/template.json': JSON.stringify({
      name: 'Weekly report',
      description: 'A weekly status report',
      type: 'document',
      guidance: 'Fill each heading with what happened this week.',
    }),
    'sh.kettu/templates/weekly/document.md': '# Weekly report\n\n## Done\n\n## Next\n',
    // A deck outline is only a description: the agent writes its files.
    'sh.kettu/templates/outline.json': JSON.stringify({
      name: 'Outline',
      description: 'A short deck outline',
      type: 'slides',
    }),
  }

  const SNEAKY = {
    // Code beside the content, a type of its own and a link out of the folder are all refused.
    'sh.kettu/templates/with-code/template.json': JSON.stringify({
      name: 'Code',
      type: 'document',
    }),
    'sh.kettu/templates/with-code/document.md': '# Code\n',
    'sh.kettu/templates/with-code/viewer.js': 'alert(1)',
    'sh.kettu/templates/own-type/template.json': JSON.stringify({ name: 'Own', type: 'viewer' }),
    'sh.kettu/templates/own-type/document.md': '# Own\n',
  }

  async function started() {
    const host = await startTestHost({ pluginHost: true })
    hosts.push(host)
    const window = host.connect()
    const install = async (folder: string): Promise<string> => {
      const plan = await window.request('plugins.inspect', {
        source: { kind: 'local', path: folder },
      })
      return (await window.request('plugins.install', { token: plan.token })).id
    }
    return { host, window, install }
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
    const last = window
      .entries(id)
      .filter((entry) => entry.kind === 'agent')
      .at(-1)
    return last?.kind === 'agent' ? last.markdown : ''
  }

  it("lists a plugin's templates beside the types, reads one and makes an artifact from it", async () => {
    const { host, window, install } = await started()
    const dir = await tempFolder('kettu-plugin-templates-')
    const plugin = await install(await writePlugin(dir, 'acme', { ...WEEKLY, ...SNEAKY }))
    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')

    // Host RPC exposes the enabled plugin's valid templates with type and starter files.
    expect(await window.request('plugins.templates', undefined)).toEqual({
      templates: [
        {
          id: 'acme:outline',
          pluginId: plugin,
          name: 'outline',
          title: 'Outline',
          summary: 'A short deck outline',
          type: 'slides',
          files: [],
        },
        {
          id: 'acme:weekly',
          pluginId: plugin,
          name: 'weekly',
          title: 'Weekly report',
          summary: 'A weekly status report',
          type: 'document',
          files: ['document.md'],
        },
      ],
    })

    // Marked with the plugin, beside the built-in types; the ones that add code or a type are left out.
    const listed = await viaAgent(window, id, 'list_artifact_types')
    expect(listed).toContain('document:')
    expect(listed).toContain('Template acme:weekly of the plugin acme, a document')
    expect(listed).toContain('Template acme:outline of the plugin acme, a slides')
    expect(listed).not.toContain('with-code')
    expect(listed).not.toContain('own-type')

    const read = await viaAgent(window, id, 'read_artifact_type', {
      type: 'document',
      template: 'acme:weekly',
    })
    expect(read).toContain('Fill each heading with what happened this week.')
    expect(read).toContain('It begins from document.md')
    expect(
      await viaAgent(window, id, 'read_artifact_type', { type: 'slides', template: 'acme:weekly' }),
    ).toContain('makes a document')

    // From its starter files alone, and from them with one replaced.
    const made = await viaAgent(window, id, 'create_artifact_from_type', {
      type: 'document',
      template: 'acme:weekly',
      title: 'Week 12',
    })
    expect(made).toContain('from the document type and the template acme:weekly')
    const first = /art_[0-9A-Z]{26}/.exec(made)?.[0]
    if (!first) throw new Error(`No artifact in: ${made}`)
    const text = async (artifact: string): Promise<string> => {
      const { bytes } = await window.request('artifacts.file', {
        id: artifact,
        version: 1,
        path: 'document.md',
      })
      return new TextDecoder().decode(bytes)
    }
    expect(await text(first)).toBe('# Weekly report\n\n## Done\n\n## Next\n')
    expect((await window.request('artifacts.read', { id: first })).type).toEqual({
      name: 'document',
      format: 1,
    })

    const changed = await viaAgent(window, id, 'create_artifact_from_type', {
      type: 'document',
      template: 'acme:weekly',
      title: 'Week 13',
      files: [{ path: 'document.md', content: '# Week 13\n\n## Done\n\nShipped it.\n' }],
    })
    const second = /art_[0-9A-Z]{26}/.exec(changed)?.[0]
    if (!second) throw new Error(`No artifact in: ${changed}`)
    expect(await text(second)).toBe('# Week 13\n\n## Done\n\nShipped it.\n')

    // A template that has no files of its own still wants the content from the agent.
    expect(
      await viaAgent(window, id, 'create_artifact_from_type', {
        type: 'slides',
        template: 'acme:outline',
        title: 'Deck',
      }),
    ).toContain('slides.json is missing')
    expect(
      await viaAgent(window, id, 'create_artifact_from_type', {
        type: 'document',
        template: 'acme:with-code',
        title: 'Nope',
      }),
    ).toContain('There is no template')

    // A plugin turned off takes its templates with it, and back on they return.
    await window.request('plugins.setEnabled', { pluginId: plugin, enabled: false })
    expect(await window.request('plugins.templates', undefined)).toEqual({ templates: [] })
    expect(await viaAgent(window, id, 'list_artifact_types')).not.toContain('acme:weekly')
    expect(
      await viaAgent(window, id, 'create_artifact_from_type', {
        type: 'document',
        template: 'acme:weekly',
        title: 'Week 14',
      }),
    ).toContain('There is no template')
    await window.request('plugins.setEnabled', { pluginId: plugin, enabled: true })
    expect(await viaAgent(window, id, 'list_artifact_types')).toContain('acme:weekly')
  })
})

describe('plugin-mentions', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'

  const SCRIPT = `
  const issues = [
    { id: 'T-1', title: 'Sync drops', subtitle: 'T-1', end: 'open', word: 'T-1' },
    { id: 'T-2', title: 'Slow start', subtitle: 'T-2', end: 'closed', word: 'T-2' },
    { id: 'T-9', title: 'Gone', subtitle: 'T-9', word: 'T-9' },
  ]
  kettu.on('mention.search', ({ query }) => ({
    items: issues.filter((item) => item.title.toLowerCase().includes(query.toLowerCase())),
  }))
  kettu.on('mention.content', ({ item }) => {
    if (item === 'T-9') throw new Error('The tracker has no T-9')
    if (item.startsWith('big')) return { text: 'y'.repeat(16000) }
    return { title: 'Issue ' + item, text: 'Body of ' + item }
  })
  kettu.on('link.card', ({ match }) => ({
    label: match.key,
    title: 'Issue ' + match.key,
    badges: [{ text: 'open', tone: 'success' }],
  }))
  `

  async function writeTracker(dir: string): Promise<string> {
    const folder = path.join(dir, 'tracker')
    await mkdir(path.join(folder, 'sh.kettu'), { recursive: true })
    await writeFile(
      path.join(folder, 'plugin.json'),
      JSON.stringify({
        $schema: SCHEMA,
        name: 'tracker',
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            script: './sh.kettu/main.js',
            api: 1,
            permissions: ['prompt.attach', 'network:tracker.example.com'],
            mentions: [{ id: 'issues', title: { en: 'Issues' }, icon: 'bug' }],
            links: [{ id: 'issue', patterns: ['https://tracker.example.com/issues/{key}'] }],
          },
        },
      }),
    )
    await writeFile(path.join(folder, 'sh.kettu', 'main.js'), SCRIPT)
    return folder
  }

  async function started(options: { fakeAppServer?: FakeAppServer } = {}) {
    const host = await startTestHost({ pluginHost: true, ...options })
    hosts.push(host)
    const window = host.connect()
    const dir = await tempFolder('kettu-plugins-mentions-')
    const folder = await writeTracker(dir)
    const plan = await window.request('plugins.inspect', {
      source: { kind: 'local', path: folder },
    })
    const { id: pluginId } = await window.request('plugins.install', { token: plan.token })
    return { host, window, pluginId }
  }

  async function ready(window: TestPort, agentId: AgentId, project: string): Promise<string> {
    const { id } = await window.request('sessions.create', { agentId, projectPath: project })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    return id
  }

  const mention = (pluginId: string, item: string, word: string, name: string): UserContent => ({
    type: 'ref',
    ref: { kind: 'plugin', pluginId, source: 'issues', item, word, name },
  })

  it('offers a plugin’s sources and cards to a window, and checks what it asks', async () => {
    const { window, pluginId } = await started()
    const { plugins } = await window.request('plugins.refs', undefined)
    expect(plugins).toEqual([
      expect.objectContaining({
        pluginId,
        title: 'tracker',
        mentions: [{ id: 'issues', title: { en: 'Issues' }, icon: 'bug' }],
        links: [{ id: 'issue', patterns: ['https://tracker.example.com/issues/{key}'] }],
      }),
    ])
    expect(
      await window.request('plugins.mentionSearch', { pluginId, source: 'issues', query: 'sync' }),
    ).toEqual({
      ok: true,
      items: [{ id: 'T-1', title: 'Sync drops', subtitle: 'T-1', end: 'open', word: 'T-1' }],
    })
    expect(
      await window.request('plugins.mentionSearch', { pluginId, source: 'nowhere', query: '' }),
    ).toEqual({ ok: false, error: { code: 'not_found' } })
    expect(
      await window.request('plugins.linkCard', {
        pluginId,
        link: 'issue',
        url: 'https://tracker.example.com/issues/T-7',
      }),
    ).toEqual({
      ok: true,
      card: { label: 'T-7', title: 'Issue T-7', badges: [{ text: 'open', tone: 'success' }] },
    })
    // An address the pattern does not name is never put to the script, whatever a window asks.
    expect(
      await window.request('plugins.linkCard', {
        pluginId,
        link: 'issue',
        url: 'https://evil.example.net/issues/T-7',
      }),
    ).toEqual({ ok: false, error: { code: 'not_found' } })
    await expect(
      window.request('plugins.mentionSearch', { pluginId, source: 'Not An Id', query: '' }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('gives the agent what a mentioned item adds, and says in the thread what was added and what was not', async () => {
    const { host, window, pluginId } = await started()
    const id = await ready(window, 'fake-agent', host.project)
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [
        { type: 'text', text: 'Look at @T-1 and @T-9' },
        mention(pluginId, 'T-1', 'T-1', 'Sync drops'),
        mention(pluginId, 'T-9', 'T-9', 'Gone'),
      ],
    })
    await window.untilStatus(id, 'running')
    await window.untilStatus(id, 'ready')
    expect(window.entries(id).find((entry) => entry.kind === 'user')).toMatchObject({
      content: [
        { type: 'text', text: 'Look at @T-1 and @T-9' },
        { type: 'ref', ref: { kind: 'plugin', item: 'T-1' } },
        { type: 'ref', ref: { kind: 'plugin', item: 'T-9' } },
      ],
      attached: [
        {
          pluginId,
          plugin: 'tracker',
          items: [
            { title: 'Issue T-1', text: 'Body of T-1' },
            { title: 'Gone', text: '', failed: 'failed', detail: 'The tracker has no T-9' },
          ],
        },
      ],
    })

    // The fake agent recalls what it was sent: the text, then a block for each item.
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: '/recall' }],
    })
    await window.untilStatus(id, 'running')
    await window.untilStatus(id, 'ready')
    const recalled = window
      .entries(id)
      .flatMap((entry) => (entry.kind === 'agent' ? [entry.markdown] : []))
      .find((markdown) => markdown.startsWith('Your last message was:'))
    expect(recalled).toContain('Look at @T-1 and @T-9')
    expect(recalled).toContain('[Added by the plugin "tracker": Issue T-1]\nBody of T-1')
    expect(recalled).toContain(
      '[The plugin "tracker" could not add Gone the user mentioned: it could not give it.]',
    )
  })

  it('adds no more than a message may hold, and says so for what was left out', async () => {
    const { host, window, pluginId } = await started()
    const id = await ready(window, 'fake-agent', host.project)
    const items = ['big-1', 'big-2', 'big-3', 'big-4']
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [
        { type: 'text', text: items.map((item) => `@${item}`).join(' ') },
        ...items.map((item) => mention(pluginId, item, item, item)),
      ],
    })
    await window.untilStatus(id, 'running')
    await window.untilStatus(id, 'ready')
    const user = window.entries(id).find((entry) => entry.kind === 'user')
    if (user?.kind !== 'user') throw new Error('No message')
    const added = user.attached?.[0]?.items ?? []
    expect(added.map((item) => item.failed)).toEqual([undefined, undefined, undefined, 'too_large'])
    expect(added.reduce((sum, item) => sum + item.text.length, 0)).toBe(48_000)
  })

  it('refuses a message with more mentions than it may hold', async () => {
    const { host, window, pluginId } = await started()
    const id = await ready(window, 'fake-agent', host.project)
    const many = Array.from({ length: 11 }, (_, i) =>
      mention(pluginId, `T-${i}`, `T-${i}`, `T-${i}`),
    )
    await expect(
      window.request('sessions.prompt', {
        sessionId: id,
        content: [{ type: 'text', text: 'All of them' }, ...many],
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('sends Codex what a mentioned item adds as a block after the message', async () => {
    const server = new FakeAppServer()
    const inputs: string[] = []
    server.on('turn/start', (params, self) => {
      for (const item of params.input as { text?: string }[]) inputs.push(item.text ?? '')
      const started = turn(self.nextTurnId())
      setTimeout(() => {
        self.notify('turn/started', { threadId: 'thread-1', turn: started })
        self.notify('turn/completed', { threadId: 'thread-1', turn: turn(started.id, 'completed') })
      }, 0)
      return { turn: started }
    })
    const { host, window, pluginId } = await started({ fakeAppServer: server })
    const id = await ready(window, 'codex', host.project)
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: 'Fix @T-2' }, mention(pluginId, 'T-2', 'T-2', 'Slow start')],
    })
    await vi.waitFor(() =>
      expect(inputs).toContain('[Added by the plugin "tracker": Issue T-2]\nBody of T-2'),
    )
    expect(inputs).toContain('Fix @T-2')
    expect(inputs.indexOf('Fix @T-2')).toBeLessThan(
      inputs.indexOf('[Added by the plugin "tracker": Issue T-2]\nBody of T-2'),
    )
    await vi.waitFor(() =>
      expect(window.entries(id).find((entry) => entry.kind === 'user')).toMatchObject({
        attached: [{ pluginId, items: [{ title: 'Issue T-2', text: 'Body of T-2' }] }],
      }),
    )
  })
})

describe('plugin-network-proxy', () => {
  const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
  const TARGET_HOST = 'api.proxy-only.example'

  const SCRIPT = `
  kettu.on('action.run', async ({ action }) => {
    const urls = {
      allowed: 'https://${TARGET_HOST}/v1/ping',
      undeclared: 'https://evil.example.net/v1/ping',
      loopback: 'https://127.0.0.1/admin',
      internal: 'https://metadata.google.internal/computeMetadata/v1/',
      reserved: 'https://service.test/private',
    }
    try {
      const res = await kettu.call('network.fetch', urls[action])
      return { notice: 'status ' + res.status }
    } catch (error) {
      return { error: error && error.message ? error.message : String(error) }
    }
  })
  `

  async function writePlugin(dir: string): Promise<string> {
    const folder = path.join(dir, 'proxy-probe')
    await mkdir(path.join(folder, 'sh.kettu'), { recursive: true })
    await writeFile(
      path.join(folder, 'plugin.json'),
      JSON.stringify({
        $schema: SCHEMA,
        name: 'proxy-probe',
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            script: './sh.kettu/main.js',
            api: 1,
            permissions: [
              `network:${TARGET_HOST}`,
              'network:metadata.google.internal',
              'network:service.test',
            ],
            actions: [
              { id: 'allowed', title: { en: 'Allowed' } },
              { id: 'undeclared', title: { en: 'Undeclared' } },
              { id: 'loopback', title: { en: 'Loopback' } },
              { id: 'internal', title: { en: 'Internal' } },
              { id: 'reserved', title: { en: 'Reserved' } },
            ],
          },
        },
      }),
    )
    await writeFile(path.join(folder, 'sh.kettu', 'main.js'), SCRIPT)
    return folder
  }

  describe('plugin network.fetch proxy wiring in AgentHost', () => {
    const hosts: TestHost[] = []
    const servers: Server[] = []
    const sockets = new Set<Duplex>()

    // A request that passes the proxies by looks the host up itself, and finds nothing.
    beforeEach(() => {
      const lookup = dns.lookup as (...args: unknown[]) => void
      const missing = (hostname: string, ...rest: unknown[]): void => {
        if (hostname !== TARGET_HOST) return lookup(hostname, ...rest)
        const callback = rest.at(-1) as (error: Error) => void
        const error = new Error(`getaddrinfo ENOTFOUND ${hostname}`)
        process.nextTick(callback, Object.assign(error, { code: 'ENOTFOUND' }))
      }
      vi.spyOn(dns, 'lookup').mockImplementation(missing as unknown as typeof dns.lookup)
    })

    afterEach(async () => {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await Promise.all(
        servers
          .splice(0)
          .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
      )
      for (const host of hosts.splice(0)) await host.stop()
      vi.restoreAllMocks()
    })

    async function startRefusingProxy(): Promise<{ url: string; tunnels: string[] }> {
      const tunnels: string[] = []
      const server = createServer((_req, res) => {
        res.writeHead(405)
        res.end()
      })
      server.on('connect', (req: IncomingMessage, socket: Duplex) => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
        tunnels.push(req.url ?? '')
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      })
      servers.push(server)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      return { url: `http://127.0.0.1:${port}`, tunnels }
    }

    it('uses the environment proxy, applies live Settings › Advanced updates, honors NO_PROXY, and guards hosts', async () => {
      const envProxy = await startRefusingProxy()
      const customProxy = await startRefusingProxy()
      const settings = baseHostSettings()
      const testHost = await startTestHost({
        pluginHost: true,
        settings,
        agentEnv: { HTTPS_PROXY: envProxy.url, https_proxy: envProxy.url },
      })
      hosts.push(testHost)

      const window = testHost.connect()
      const folder = await writePlugin(await tempFolder('kettu-plugin-proxy-'))
      const plan = await window.request('plugins.inspect', {
        source: { kind: 'local', path: folder },
      })
      const { id: pluginId } = await window.request('plugins.install', { token: plan.token })

      const runError = async (actionId: string): Promise<string> => {
        const answer = await window.request('plugins.actionRun', { pluginId, actionId })
        expect(answer.ok, actionId).toBe(false)
        return answer.ok ? '' : (answer.error.detail ?? answer.error.code)
      }

      // 1. Uses the environment proxy initially.
      expect(await runError('allowed')).toMatch(/tunnel|403/i)
      expect(envProxy.tunnels).toEqual([`${TARGET_HOST}:443`])
      expect(customProxy.tunnels).toEqual([])

      // 2. Live Settings › Advanced proxy update takes effect immediately for the next call.
      await testHost.host.updateSettings({
        ...settings,
        proxy: { mode: 'custom', url: customProxy.url, noProxy: '' },
      })
      expect(await runError('allowed')).toMatch(/tunnel|403/i)
      expect(envProxy.tunnels).toEqual([`${TARGET_HOST}:443`])
      expect(customProxy.tunnels).toEqual([`${TARGET_HOST}:443`])

      // 3. Undeclared domains, loopback IPs, internal, and reserved .test hosts never reach the proxy.
      for (const actionId of ['undeclared', 'loopback', 'internal', 'reserved']) {
        expect(await runError(actionId), actionId).toBeTruthy()
      }
      expect(customProxy.tunnels).toEqual([`${TARGET_HOST}:443`])

      // 4. Adding the target host to NO_PROXY bypasses the proxy completely.
      await testHost.host.updateSettings({
        ...settings,
        proxy: { mode: 'custom', url: customProxy.url, noProxy: TARGET_HOST },
      })
      const bypassed = await runError('allowed')
      expect(bypassed).toBeTruthy()
      expect(bypassed).not.toMatch(/tunnel/i)
      expect(customProxy.tunnels).toEqual([`${TARGET_HOST}:443`])
    })

    it('routes plugin network.fetch through the OS system proxy when env has no proxy vars', async () => {
      const systemProxy = await startRefusingProxy()
      const customProxy = await startRefusingProxy()
      let systemPac: string | null = `PROXY ${new URL(systemProxy.url).host}; DIRECT`
      const settings = baseHostSettings()
      const testHost = await startTestHost({
        pluginHost: true,
        settings,
        agentEnv: {
          HTTP_PROXY: '',
          HTTPS_PROXY: '',
          ALL_PROXY: '',
          http_proxy: '',
          https_proxy: '',
          all_proxy: '',
        },
        resolveSystemProxy: async () => systemPac,
      })
      hosts.push(testHost)

      const window = testHost.connect()
      const folder = await writePlugin(await tempFolder('kettu-plugin-sysproxy-'))
      const plan = await window.request('plugins.inspect', {
        source: { kind: 'local', path: folder },
      })
      const { id: pluginId } = await window.request('plugins.install', { token: plan.token })

      const runError = async (actionId: string): Promise<string> => {
        const answer = await window.request('plugins.actionRun', { pluginId, actionId })
        expect(answer.ok, actionId).toBe(false)
        return answer.ok ? '' : (answer.error.detail ?? answer.error.code)
      }

      // 1. With no proxy env vars, plugin requests automatically use the OS system proxy.
      const sysErr = await runError('allowed')
      expect(sysErr).toMatch(/Proxy http:\/\/127\.0\.0\.1:\d+ could not reach/i)
      expect(sysErr).toMatch(/tunnel|403/i)
      expect(systemProxy.tunnels).toEqual([`${TARGET_HOST}:443`])
      expect(customProxy.tunnels).toEqual([])

      // 2. Switching to Settings › Advanced custom proxy overrides the OS system proxy.
      await testHost.host.updateSettings({
        ...settings,
        proxy: { mode: 'custom', url: customProxy.url, noProxy: '' },
      })
      expect(await runError('allowed')).toMatch(/tunnel|403/i)
      expect(systemProxy.tunnels).toEqual([`${TARGET_HOST}:443`])
      expect(customProxy.tunnels).toEqual([`${TARGET_HOST}:443`])

      // 3. Switching back to environment mode with DIRECT system proxy bypasses both proxies.
      systemPac = 'DIRECT'
      await testHost.host.updateSettings({
        ...settings,
        proxy: { mode: 'environment' },
      })
      const directErr = await runError('allowed')
      expect(directErr).toContain(TARGET_HOST)
      expect(directErr).toContain('Settings › Advanced')
      expect(directErr).not.toMatch(/tunnel/i)
      expect(systemProxy.tunnels).toEqual([`${TARGET_HOST}:443`])
      expect(customProxy.tunnels).toEqual([`${TARGET_HOST}:443`])
    })
  })
})

describe('plugin-projects-add', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  it('requires user confirmation via card to add a project with custom name and handles decline and already_registered', async () => {
    const testHost = await startTestHost({ pluginHost: true })
    hosts.push(testHost)
    const window = testHost.connect()

    const rawMirrorDir = await tempFolder('kettu-plugin-mirror-')
    const mirrorDir = await realpath(rawMirrorDir)
    const pluginDir = await tempFolder('kettu-plugin-projects-add-')
    await mkdir(path.join(pluginDir, 'sh.kettu'), { recursive: true })
    await writeFile(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'mirror-helper',
        version: '0.1.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            title: 'Mirror Helper',
            script: './sh.kettu/main.js',
            api: 1,
            permissions: ['projects.add'],
            actions: [{ id: 'add-mirror', title: { en: 'Add mirror' } }],
          },
        },
      }),
    )
    await writeFile(
      path.join(pluginDir, 'sh.kettu/main.js'),
      `
        kettu.on('action.run', async () => {
          const res = await kettu.call('projects.add', {
            path: ${JSON.stringify(mirrorDir)},
            name: 'Remote Mirror',
            reason: 'Mirror of paired host repository',
          })
          return { notice: JSON.stringify(res) }
        })
      `,
    )

    const plan = await window.request('plugins.inspect', {
      source: { kind: 'local', path: pluginDir },
    })
    const { id: pluginId } = await window.request('plugins.install', { token: plan.token })

    const askedEvents = () =>
      window.events.filter((event) => event.type === 'plugins.projectAddAsked')

    // 1. Declining the confirmation card does not register the folder.
    const declinedRun = window.request('plugins.actionRun', { pluginId, actionId: 'add-mirror' })
    await vi.waitFor(() => expect(askedEvents()).toHaveLength(1))
    const firstAsk = askedEvents()[0]!.ask
    expect(firstAsk).toMatchObject({
      pluginId,
      pluginName: 'mirror-helper',
      pluginTitle: 'Mirror Helper',
      path: mirrorDir,
      name: 'Remote Mirror',
      customName: true,
      reason: 'Mirror of paired host repository',
    })
    expect((await window.request('plugins.pendingProjectAdds', undefined)).asks).toHaveLength(1)

    await window.request('plugins.answerProjectAdd', {
      requestId: firstAsk.requestId,
      allow: false,
    })
    const declinedAnswer = await declinedRun
    expect(declinedAnswer.ok).toBe(true)
    if (declinedAnswer.ok) {
      expect(JSON.parse(declinedAnswer.notice!)).toEqual({
        outcome: 'declined',
        added: false,
        project: null,
      })
    }
    expect((await window.request('plugins.pendingProjectAdds', undefined)).asks).toHaveLength(0)
    expect(
      (await window.request('projects.list', undefined)).some((p) => p.path === mirrorDir),
    ).toBe(false)

    // 2. Confirming registers the folder with the confirmed custom name.
    const confirmedRun = window.request('plugins.actionRun', { pluginId, actionId: 'add-mirror' })
    await vi.waitFor(() => expect(askedEvents()).toHaveLength(2))
    const secondAsk = askedEvents()[1]!.ask
    await window.request('plugins.answerProjectAdd', {
      requestId: secondAsk.requestId,
      allow: true,
    })
    const confirmedAnswer = await confirmedRun
    expect(confirmedAnswer.ok).toBe(true)
    if (confirmedAnswer.ok) {
      expect(JSON.parse(confirmedAnswer.notice!)).toEqual({
        outcome: 'added',
        added: true,
        project: {
          path: mirrorDir,
          name: 'Remote Mirror',
          projectKey: expect.any(String),
          projectName: 'Remote Mirror',
        },
      })
    }
    const projectsAfter = await window.request('projects.list', undefined)
    expect(projectsAfter.find((p) => p.path === mirrorDir)).toMatchObject({
      path: mirrorDir,
      name: 'Remote Mirror',
      customName: true,
    })

    // 3. Repeating on an already-registered project returns immediately with no new card.
    const repeatAnswer = await window.request('plugins.actionRun', {
      pluginId,
      actionId: 'add-mirror',
    })
    expect(repeatAnswer.ok).toBe(true)
    if (repeatAnswer.ok) {
      expect(JSON.parse(repeatAnswer.notice!)).toEqual({
        outcome: 'already_registered',
        added: false,
        project: {
          path: mirrorDir,
          name: 'Remote Mirror',
          projectKey: expect.any(String),
          projectName: 'Remote Mirror',
        },
      })
    }
    expect(askedEvents()).toHaveLength(2)
  })
})

describe('plugin-safety', () => {
  const hosts: TestHost[] = []
  const servers: Server[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
    for (const server of servers.splice(0)) server.close()
  })

  const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
  // It asks a server each time the user searches.
  const SCRIPT = `
  kettu.on('mention.search', async ({ query }) => {
    const server = await kettu.call('settings.get', 'server')
    const answer = await kettu.call('network.fetch', server + '/search?token=hunter2', {
      method: 'POST',
      body: query,
    })
    return { items: [{ id: 'a', title: answer.body, word: 'a' }] }
  })
  `

  async function writeLookup(): Promise<string> {
    const folder = path.join(await tempFolder('kettu-plugin-safety-'), 'lookup')
    await mkdir(path.join(folder, 'sh.kettu'), { recursive: true })
    await writeFile(
      path.join(folder, 'plugin.json'),
      JSON.stringify({
        $schema: SCHEMA,
        name: 'lookup',
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            script: './sh.kettu/main.js',
            api: 1,
            permissions: ['prompt.attach', 'network.custom'],
            settings: [{ key: 'server', type: 'url', title: { en: 'Server' } }],
            mentions: [{ id: 'items', title: { en: 'Items' } }],
          },
        },
      }),
    )
    await writeFile(path.join(folder, 'sh.kettu', 'main.js'), SCRIPT)
    return folder
  }

  it('reads the kept recalls before any plugin of the last run is on', async () => {
    const userDataPath = await tempFolder('kettu-plugin-kept-host-')
    const recalled: PluginRecall[] = []
    const start = async () => {
      const host = await startTestHost({
        pluginHost: true,
        userDataPath,
        recalls: () => recalled,
      })
      hosts.push(host)
      return host
    }
    const first = await start()
    const window = first.connect()
    const plan = await window.request('plugins.inspect', {
      source: { kind: 'local', path: await writeLookup() },
    })
    const { id, fingerprint } = await window.request('plugins.install', { token: plan.token })
    await first.stop()
    hosts.splice(0)

    recalled.push({
      id: 'r-1',
      fingerprints: [fingerprint!],
      reason: { en: 'Off.', 'zh-CN': '关。' },
      recalledAt: 1,
    })
    await writeFile(
      path.join(userDataPath, 'state', 'plugin-recalls.json'),
      JSON.stringify({
        version: 1,
        etag: null,
        list: { version: 1, updatedAt: 1, recalls: recalled },
      }),
    )
    const second = await start()
    const [plugin] = (await second.connect().request('plugins.list', undefined)).plugins
    expect(plugin).toMatchObject({ id, enabled: false, recall: { stopped: true } })
    const told = second.sent.filter((message) => message.type === 'host:plugin-state')
    expect(told.length).toBeGreaterThan(0)
    // Not even for a moment: whatever is on by then may start its script and its program.
    for (const { permissions } of told) expect(permissions).not.toHaveProperty(id)
  })

  it('keeps what a script did over a restart, and a recall stops it until it is withdrawn', async () => {
    let asked = 0
    const server = createServer((request, response) => {
      asked += 1
      request.resume().on('end', () => response.end('found'))
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `127.0.0.1:${(server.address() as AddressInfo).port}`

    const recalled: PluginRecall[] = []
    const userDataPath = await tempFolder('kettu-plugin-safety-host-')
    const start = async () => {
      const host = await startTestHost({
        pluginHost: true,
        userDataPath,
        recalls: () => recalled,
      })
      hosts.push(host)
      return host
    }
    const folder = await writeLookup()
    let host = await start()
    let window = host.connect()
    const plan = await window.request('plugins.inspect', {
      source: { kind: 'local', path: folder },
    })
    const { id: pluginId } = await window.request('plugins.install', { token: plan.token })
    await window.request('plugins.setSetting', {
      pluginId,
      key: 'server',
      value: `http://${origin}`,
    })
    const search = () =>
      window.request('plugins.mentionSearch', { pluginId, source: 'items', query: 'word' })
    const plugin = async () => (await window.request('plugins.list', undefined)).plugins[0]!
    const activity = async () =>
      (await window.request('plugins.activity', { pluginId })).entries.map(
        ({ kind, target, count, received }) => ({ kind, target, count, received }),
      )
    expect(await search()).toMatchObject({ ok: true, items: [{ title: 'found' }] })
    await search()
    // The host and how often: neither the path nor the token in it.
    const did = [{ kind: 'network', target: origin, count: 2, received: 10 }]
    expect(await activity()).toEqual(did)

    // A report names the package by its files, and goes out only as an account.
    const { fingerprint } = await plugin()
    const report = {
      pluginId,
      category: 'steals_data' as const,
      reason: 'It sends what I type away.',
      activity: [{ kind: 'network' as const, target: origin, count: 2, firstAt: 1, lastAt: 2 }],
    }
    await expect(window.request('plugins.report', report)).rejects.toMatchObject({
      code: 'auth_required',
    })
    host.host.setMarketAccount({ email: 'a@example.com', name: null })
    const reported = window.request('plugins.report', report)
    const call = await vi.waitFor(() => {
      const found = host.sent.find(
        (message) => message.type === 'host:market-call' && message.call.kind === 'plugin-report',
      )
      if (found?.type !== 'host:market-call') throw new Error('not sent yet')
      return found
    })
    host.host.marketResult(call.callId, { result: null })
    await reported
    expect(call.call).toEqual({
      kind: 'plugin-report',
      report: {
        source: 'local',
        fingerprint,
        name: 'lookup',
        version: '1.0.0',
        category: 'steals_data',
        reason: 'It sends what I type away.',
        activity: report.activity,
      },
    })

    // The list the next start reads names the plugin by its files.
    recalled.push({
      id: 'r-1',
      fingerprints: [fingerprint!],
      reason: { en: 'It sent what you typed away.', 'zh-CN': '它把你输入的内容发了出去。' },
      recalledAt: 1,
    })
    await host.stop()
    hosts.splice(0)
    host = await start()
    window = host.connect()
    await vi.waitFor(async () => expect((await plugin()).recall?.stopped).toBe(true), 10_000)
    expect(await search()).toMatchObject({ ok: false })
    expect(asked).toBe(2)
    expect(await activity()).toEqual(did)
    await expect(
      window.request('plugins.setEnabled', { pluginId, enabled: true }),
    ).rejects.toMatchObject({ code: 'conflict' })

    // The catalog turned off and on reads the list again, which no longer names it.
    recalled.length = 0
    for (const marketplaceCatalog of [false, true]) {
      await host.host.updateSettings({ ...baseHostSettings(), marketplaceCatalog })
    }
    await vi.waitFor(async () => expect((await plugin()).enabled).toBe(true), 10_000)
    expect(await search()).toMatchObject({ ok: true })
    expect(asked).toBe(3)

    await window.request('plugins.clearActivity', { pluginId })
    expect(await activity()).toEqual([])
  })
})
