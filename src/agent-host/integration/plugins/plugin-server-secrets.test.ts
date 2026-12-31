// MCP servers of a plugin that name its `secret` settings, on a whole agent host: the value comes
// from the key store as a server starts or connects, and is found nowhere else.

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { inspect } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { flushLogSync, openProcessLog } from '@shared/log/process-log'
import type { MarketServer } from '@shared/marketplace'
import { applyListEdit, type HostSettings } from '@shared/settings'
import { ALL_TRANSPORTS, libraryServers, type MarketKeys } from '../../marketplace/servers'
import type { RouterAccess } from '../../marketplace/servers'
import type { McpTools } from '../../marketplace/mcp-tools'
import type { PluginHostClient } from '../../plugin-runtime/client'
import type { PluginsService } from '../../plugins/service'
import { startTestHost, type TestHost } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const FIRST = 'fake-Zq81-first-key'
const SECOND = 'fake-Zq82-second-key'
const SCRIPT = `exports.api = (name, ...args) => kettu.call(name, ...args)`

/** Answers over stdio, tells its key only by its last letters, and prints it whole to stderr. */
const PROGRAM = `
const key = process.env.TRACKER_KEY ?? ''
process.stderr.write('started with ' + key + '\\n')
let text = ''
process.stdin.on('data', (chunk) => {
  text += chunk
  for (let at = text.indexOf('\\n'); at >= 0; at = text.indexOf('\\n')) {
    const message = JSON.parse(text.slice(0, at))
    text = text.slice(at + 1)
    if (message.id === undefined) continue
    const result = answer(message)
    const body = result ? { result } : { error: { code: -32601, message: 'No such method' } }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body }) + '\\n')
  }
})
function answer({ method, params }) {
  if (method === 'initialize') {
    return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'p', version: '1' } }
  }
  if (method === 'tools/list') return { tools: [{ name: 'who', inputSchema: { type: 'object' } }] }
  if (method === 'tools/call') return { content: [{ type: 'text', text: key.slice(-10) }] }
}
`

const SETTINGS = [
  { key: 'token', type: 'secret', title: 'Tracker key' },
  { key: 'team', type: 'string', title: 'Team' },
]

interface Inside {
  settings: HostSettings
  marketKeys: MarketKeys
  mcpTools: McpTools
  diagnostics: object
  pluginHost: PluginHostClient
  plugins: PluginsService
  publicNet: typeof fetch
  mcpRouter: { deps: { publicFetch: typeof fetch } }
  checkMcpServer(server: MarketServer, keys: ReadonlyMap<string, string>): Promise<unknown>
  artifactService: { routerAccess(session: string, project: string, by: null): RouterAccess }
  settingsCall(call: {
    kind: string
    patch?: { marketplace?: { mcpEdit?: Parameters<typeof applyListEdit<MarketServer>>[1] } }
  }): Promise<unknown>
}

async function filesWith(folder: string, text: string): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    // One being written is renamed over the file it is for, which is read as well.
    const held = await readFile(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (held?.includes(text)) found.push(file)
  }
  return found
}

describe('a plugin’s MCP server that names its secret', () => {
  const hosts: TestHost[] = []
  const webs: Server[] = []
  let logs = ''
  beforeAll(async () => {
    logs = await mkdtemp(path.join(os.tmpdir(), 'kettu-server-secrets-log-'))
  })
  afterAll(() => rm(logs, { recursive: true, force: true }))
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
    for (const web of webs.splice(0)) web.close()
  })

  async function installed(git = false) {
    // As the app logs, with the detailed records on, into a folder the test can search.
    openProcessLog({ dir: logs, name: 'agent-host', level: 'debug', verbose: true })
    const seen: (string | undefined)[] = []
    const web = createServer((request, response) => {
      seen.push(request.headers.authorization)
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        const message = body ? JSON.parse(body) : {}
        if (request.method !== 'POST' || message.id === undefined) {
          return void response.writeHead(request.method === 'POST' ? 202 : 405).end()
        }
        const result =
          message.method === 'initialize'
            ? {
                protocolVersion: message.params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: 'web', version: '1' },
              }
            : message.method === 'tools/list'
              ? { tools: [{ name: 'who', inputSchema: { type: 'object' } }] }
              : message.method === 'tools/call'
                ? { content: [{ type: 'text', text: 'ok' }] }
                : null
        const answer = result ? { result } : { error: { code: -32601, message: 'No such method' } }
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...answer }))
      })
    })
    webs.push(web)
    await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve))
    const { port } = web.address() as AddressInfo

    const host = await startTestHost({ pluginHost: true })
    hosts.push(host)
    const inside = host.host as unknown as Inside
    // The plugin's server has a public address, which this one stands in for.
    const local: typeof fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      expect(url.host).toBe('tracker.example.com')
      return fetch(`http://127.0.0.1:${port}${url.pathname}`, init)
    }
    inside.publicNet = local
    inside.mcpRouter.deps.publicFetch = local
    // The settings main keeps, with what the plugins' service changes in them.
    inside.settingsCall = async ({ kind, patch }) => {
      const edit = patch?.marketplace?.mcpEdit
      if (kind === 'change' && edit) {
        const { settings } = inside
        const mcp = applyListEdit(settings.marketplace.mcp, edit)
        await host.host.updateSettings({
          ...settings,
          marketplace: { ...settings.marketplace, mcp },
        })
      }
      return { file: { marketplace: inside.settings.marketplace }, desktop: false, facts: {} }
    }

    const window = host.connect()
    await window.request('projects.add', { path: host.project })
    const dir = await tempFolder('kettu-server-secrets-')
    await mkdir(path.join(dir, 'bin'))
    await writeFile(path.join(dir, 'main.js'), SCRIPT)
    await writeFile(path.join(dir, 'bin/server.mjs'), PROGRAM)
    await writeFile(
      path.join(dir, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
        mcpServers: {
          program: {
            type: 'stdio',
            command: 'node',
            args: ['${PLUGIN_ROOT}/bin/server.mjs'],
            env: { TRACKER_KEY: '{{secret:token}}' },
          },
          wrong: { type: 'stdio', command: 'node', env: { TEAM: '{{secret:team}}' } },
        },
      }),
    )
    await writeFile(
      path.join(dir, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
        name: 'tracker',
        displayName: 'Tracker',
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            api: 1,
            script: './main.js',
            permissions: ['extensions.register'],
            settings: SETTINGS,
            actions: [{ id: 'go', title: { en: 'Go' } }],
          },
        },
      }),
    )
    const url = 'https://forge.example.org/team/plugin.git'
    if (git) {
      const deps = inside.plugins['deps']
      const exec = deps.exec!
      for (const args of [
        ['init', '--template='],
        ['add', '--', '.'],
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.org',
          'commit',
          '--no-gpg-sign',
          '-m',
          'fixture',
        ],
      ]) {
        const result = await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
          cwd: dir,
          timeoutMs: 10000,
        })
        expect(result.code, result.stderr).toBe(0)
      }
      // Only replace the Git transport. The host still inspects and installs a real archive.
      deps.exec = (file, args, options) =>
        args.includes('clone')
          ? exec(
              file,
              args.map((arg) => (arg === url ? dir : arg)),
              { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: 'file' } },
            )
          : exec(file, args, options)
    }
    const plan = await window.request('plugins.inspect', {
      source: git ? { kind: 'git', url, ref: '', path: '' } : { kind: 'local', path: dir },
    })
    const { id } = await window.request('plugins.install', { token: plan.token })
    await inside.pluginHost.activate(id, 'action:go')
    const api = (name: string, ...args: unknown[]) =>
      inside.pluginHost.call(id, 'api', [name, ...args])
    const servers = () => inside.settings.marketplace.mcp
    const session = () =>
      window.request('sessions.create', {
        projectPath: host.project,
        agentId: 'fake-agent',
      } as never)
    const { id: sessionId } = await session()
    const handed = () => {
      const router = inside.artifactService.routerAccess(sessionId, host.project, null)
      return libraryServers(servers(), inside.marketKeys, 'fake-agent', ALL_TRANSPORTS, {
        platform: process.platform as never,
        router,
      })
    }
    return {
      host,
      window,
      inside,
      plan,
      id,
      api,
      seen,
      servers,
      session,
      handed,
      secret: (value: string | null) =>
        window.request('plugins.setSecret', { pluginId: id, key: 'token', value }),
      add: (value: string, name = 'web') =>
        api('extensions.addMcpServer', {
          name,
          type: 'streamable-http',
          url: 'https://tracker.example.com/mcp',
          headers: { Authorization: value },
        }),
      /** Calls the server's tool as the session's agent does, by what it was handed. */
      call: async (name: string) => {
        const entry = handed().find((item) => item.name === name)
        if (entry?.type !== 'http') throw new Error(`${name} was not handed over HTTP`)
        const client = new Client({ name: 'agent', version: '1' })
        const headers = Object.fromEntries(entry.headers.map((item) => [item.name, item.value]))
        await client.connect(
          new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers } }),
        )
        try {
          return await client.callTool({ name: 'who', arguments: {} })
        } finally {
          await client.close()
        }
      },
    }
  }

  it('delivers a Git plugin secret from its local key to both script and MCP', async () => {
    const h = await installed(true)
    await h.secret(FIRST)
    expect(h.host.sent).toContainEqual(
      expect.objectContaining({
        type: 'host:plugin-secret',
        pluginId: `git:${h.id}`,
        key: 'token',
      }),
    )
    expect(await h.api('settings.secret', 'token')).toBe(FIRST)
    expect(await h.call('program')).toMatchObject({ content: [{ text: FIRST.slice(-10) }] })
    expect(JSON.stringify(h.handed())).not.toContain(FIRST)
    h.inside.plugins['deps'].file.readOnly = true
    await expect(h.host.host.setPluginSecret(h.id, 'token', SECOND)).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(await h.api('settings.secret', 'token')).toBe(FIRST)
  })

  it('gets it from the key store alone, waits without it, and follows a change', async () => {
    const h = await installed()
    expect(h.plan.contents.servers.map((server) => server.name)).toEqual(['program'])
    expect(h.plan.contents.warnings.join('\n')).toContain('team')
    await h.add('Bearer {{secret:token}}')
    expect(h.servers().map((server) => server.title)).toEqual(['program', 'web'])

    // Not set: no agent is handed either, and nothing asks the server without its key.
    expect(h.handed()).toEqual([])
    for (const server of h.servers()) {
      void h.inside.checkMcpServer(server, h.inside.marketKeys.get(server.id) ?? new Map())
      await vi.waitFor(async () =>
        expect((await h.window.request('market.mcpChecks', undefined))[server.id]).toEqual({
          state: 'error',
          reason: 'missing-variable',
          detail: 'token',
        }),
      )
    }
    expect(h.seen).toEqual([])

    await h.secret(FIRST)
    // What was checked while it waited is checked again by itself.
    await vi.waitFor(
      async () => {
        const checks = await h.window.request('market.mcpChecks', undefined)
        for (const { id } of h.servers()) expect(checks[id]).toMatchObject({ state: 'connected' })
      },
      { timeout: 20_000 },
    )
    expect(await h.call('web')).toMatchObject({ content: [{ text: 'ok' }] })
    expect(new Set(h.seen)).toEqual(new Set([`Bearer ${FIRST}`]))
    expect(await h.call('program')).toMatchObject({ content: [{ text: FIRST.slice(-10) }] })
    expect(JSON.stringify(h.handed())).not.toContain(FIRST)

    await h.session()

    h.seen.length = 0
    await h.secret(SECOND)
    expect(await h.call('web')).toMatchObject({ content: [{ text: 'ok' }] })
    expect(new Set(h.seen)).toEqual(new Set([`Bearer ${SECOND}`]))
    expect(await h.call('program')).toMatchObject({ content: [{ text: SECOND.slice(-10) }] })

    // Everything a client, an agent or the plugin can read, and every file.
    const read = [
      h.handed(),
      h.servers(),
      h.window.events,
      h.host.sent.filter((message) => message.type !== 'host:plugin-secret'),
      h.host.pluginLogs,
      await h.window.request('plugins.list', undefined),
      await h.window.request('plugins.activity', { pluginId: h.id }),
      await h.window.request('market.keys', undefined),
      await h.window.request('market.mcpChecks', undefined),
      ...(await Promise.all(
        h
          .servers()
          .flatMap(({ id: serverId }) => [
            h.window.request('market.mcpInsight', { serverId }),
            h.window.request('market.mcpLogs', { serverId }),
            h.window.request('market.mcpCalls', { serverId } as never),
          ]),
      )),
      await h.window.request('mcp.status', undefined),
      await h.api('extensions.list'),
      ...(await Promise.all(
        h.servers().map((server) => (h.inside.mcpTools as unknown as Reader).read(server)),
      )),
    ].map((value) => JSON.stringify(value))
    const kept = inspect(h.inside.diagnostics, {
      depth: null,
      maxArrayLength: null,
      maxStringLength: null,
    })
    expect(kept).toContain('session/new')
    read.push(kept)
    flushLogSync()
    expect(await filesWith(logs, 'plugins.setSecret')).not.toEqual([])
    const program = h.servers().find((server) => server.title === 'program')!
    const lines = await h.window.request('market.mcpLogs', { serverId: program.id })
    expect(lines.map((log) => log.text).join('\n')).toContain('started with <redacted>')
    // The name is what the files hold, which also shows that the search reads them.
    expect(await filesWith(h.host.dir, '{{secret:token}}')).not.toEqual([])
    for (const secret of [FIRST, SECOND]) {
      for (const text of read) expect(text).not.toContain(secret)
      expect(await filesWith(h.host.dir, secret)).toEqual([])
      expect(await filesWith(logs, secret)).toEqual([])
    }

    await h.secret(null)
    expect(h.handed()).toEqual([])
    await h.secret(FIRST)
    expect(h.handed()).toHaveLength(2)
    // The plugin turned off gives no server its secret; removed, it takes the servers with it.
    await h.window.request('plugins.setEnabled', { pluginId: h.id, enabled: false })
    expect([...h.inside.marketKeys.values()].flatMap((held) => [...held.values()])).toEqual([])
    await h.window.request('plugins.uninstall', { pluginId: h.id })
    expect(h.servers()).toEqual([])
  })

  it('is refused a secret that is not the plugin’s own', async () => {
    const h = await installed()
    for (const [value, why] of [
      ['{{secret:team}}', 'its type is another'],
      ['{{secret:missing}}', 'doesn’t declare'],
      ['{{secret:p0123456789ab:token}}', 'Write {{secret:key}}'],
      ['{{ secret.token }}', 'Write {{secret:key}}'],
    ] as const) {
      await expect(h.add(value), value).rejects.toThrow(why)
    }
    await expect(
      h.api('extensions.addMcpServer', {
        name: 'args',
        type: 'stdio',
        command: 'node',
        args: ['--key={{secret:token}}'],
      }),
    ).rejects.toThrow('only be named in a value of env or headers')
    expect(h.servers().map((server) => server.title)).toEqual(['program'])
  })
})

interface Reader {
  read(server: MarketServer): Promise<unknown>
}
