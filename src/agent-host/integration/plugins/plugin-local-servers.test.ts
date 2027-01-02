// MCP servers of a plugin that run on this computer, on a whole agent host: the address the plugin
// declares is reached, and no other one on this computer or its network through it.

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import { pluginItemId } from '@shared/plugins'
import { applyListEdit, DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { hostSettings } from '../../../main/settings-schema'
import * as checks from '../../marketplace/mcp-check'
import { CHECK_MCP_SERVER, type McpTools } from '../../marketplace/mcp-tools'
import {
  ALL_TRANSPORTS,
  libraryServers,
  type MarketKeys,
  type RouterAccess,
} from '../../marketplace/servers'
import type { PluginHostClient } from '../../plugin-runtime/client'
import { startTestHost, type TestHost } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const SCRIPT = `exports.api = (name, ...args) => kettu.call(name, ...args)`

interface Inside {
  settings: HostSettings
  marketKeys: MarketKeys
  pluginHost: PluginHostClient
  artifactService: { routerAccess(session: string, project: string, by: null): RouterAccess }
  settingsCall(call: {
    kind: string
    patch?: { marketplace?: { mcpEdit?: Parameters<typeof applyListEdit<MarketServer>>[1] } }
  }): Promise<unknown>
}

describe('a plugin’s MCP server on this computer', () => {
  const hosts: TestHost[] = []
  const webs: Server[] = []
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
    for (const web of webs.splice(0)) {
      web.closeAllConnections()
      web.close()
    }
  })

  /** An MCP server on a free port, or one that sends every request on to `to`. */
  async function web(to?: string, host = '127.0.0.1') {
    const seen: string[] = []
    const server = createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`)
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        if (to) return void response.writeHead(307, { Location: to }).end()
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
              : { content: [{ type: 'text', text: 'ok' }] }
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      })
    })
    webs.push(server)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, host, resolve)
    })
    const { port } = server.address() as AddressInfo
    return { port, seen, url: `http://127.0.0.1:${port}/mcp` }
  }

  async function installed(packaged: Record<string, string>) {
    const host = await startTestHost({ pluginHost: true })
    hosts.push(host)
    const inside = host.host as unknown as Inside
    const change = async (mcp: MarketServer[]) => {
      const { settings } = inside
      await host.host.updateSettings({
        ...settings,
        marketplace: { ...settings.marketplace, mcp },
      })
    }
    // The settings main keeps, with what the plugins' service changes in them.
    inside.settingsCall = async ({ kind, patch }) => {
      const edit = patch?.marketplace?.mcpEdit
      if (kind === 'change' && edit) {
        await change(applyListEdit(inside.settings.marketplace.mcp, edit))
      }
      return { file: { marketplace: inside.settings.marketplace }, desktop: false, facts: {} }
    }
    const window = host.connect()
    await window.request('projects.add', { path: host.project })
    const dir = await tempFolder('kettu-local-servers-')
    await writeFile(path.join(dir, 'main.js'), SCRIPT)
    await writeFile(
      path.join(dir, 'mcp.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
        mcpServers: Object.fromEntries(
          Object.entries(packaged).map(([name, url]) => [name, { type: 'streamable-http', url }]),
        ),
      }),
    )
    await writeFile(
      path.join(dir, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
        name: 'local',
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            api: 1,
            script: './main.js',
            permissions: ['extensions.register'],
            actions: [{ id: 'go', title: { en: 'Go' } }],
          },
        },
      }),
    )
    const plan = await window.request('plugins.inspect', { source: { kind: 'local', path: dir } })
    const { id } = await window.request('plugins.install', { token: plan.token })
    const { id: sessionId } = await window.request('sessions.create', {
      projectPath: host.project,
      agentId: 'fake-agent',
    } as never)
    const named = (title: string) =>
      inside.settings.marketplace.mcp.find((server) => server.title === title)!
    return {
      named,
      /** Adds a server as the plugin's script does. */
      add: async (name: string, url: string) => {
        await inside.pluginHost.activate(id, 'action:go')
        await inside.pluginHost.call(id, 'api', [
          'extensions.addMcpServer',
          { name, type: 'streamable-http', url },
        ])
      },
      /** Changes a kept server as an edit of the settings would. */
      edit: (title: string, next: Partial<MarketServer>) =>
        change(
          inside.settings.marketplace.mcp.map((server) =>
            server.title === title ? { ...server, ...next } : server,
          ),
        ),
      /** What Check on the server's page finds. */
      check: async (title: string) => {
        const { id: serverId } = named(title)
        await window.request('market.checkMcp', { serverId })
        return vi.waitFor(
          async () => {
            const found = (await window.request('market.mcpChecks', undefined))[serverId]
            if (!found || found.state === 'checking') throw new Error('still checking')
            return found
          },
          { timeout: 20_000 },
        )
      },
      /** Calls the server's tool as the session's agent does. */
      call: async (title: string) => {
        const router = inside.artifactService.routerAccess(sessionId, host.project, null)
        const entry = libraryServers(
          inside.settings.marketplace.mcp,
          inside.marketKeys,
          'fake-agent',
          ALL_TRANSPORTS,
          { platform: process.platform as never, router },
        ).find((item) => item.name === named(title).name)
        if (entry?.type !== 'http') throw new Error(`${title} was not handed over HTTP`)
        const client = new Client({ name: 'agent', version: '1' })
        const headers = Object.fromEntries(entry.headers.map((item) => [item.name, item.value]))
        await client.connect(
          new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers } }),
        )
        try {
          return await client.callTool({ name: 'who', arguments: {} })
        } finally {
          await client.close().catch(() => {})
        }
      },
    }
  }

  it('blocks Marketplace and agent checks of orphaned and recalled Git programs', async () => {
    const dir = await tempFolder('kettu-git-check-')
    const id = 'p123456789abc'
    const folder = path.join(dir, 'marketplace', 'kettu-plugins', id, 'v-git-0123456789ab')
    await mkdir(folder, { recursive: true })
    const server: MarketServer = {
      id: pluginItemId(id, 'review'),
      name: 'review',
      title: 'Review',
      source: 'plugin',
      version: '1.0.0',
      spec: { type: 'stdio', command: path.join(folder, 'server'), args: [], env: [] },
      agents: 'all',
      on: true,
    }
    const heldId = 'p222222222222'
    const held = { ...server, id: pluginItemId(heldId, 'held'), name: 'held', on: false }
    const fingerprint = 'a'.repeat(64)
    const recalls = [
      {
        id: 'r-1',
        fingerprints: [fingerprint],
        reason: { en: 'Recall test', 'zh-CN': '召回测试' },
        recalledAt: 1,
      },
    ]
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await writeFile(
      path.join(dir, 'state', 'kettu-plugins.json'),
      JSON.stringify({
        version: 1,
        plugins: {
          [heldId]: {
            source: { kind: 'git', url: 'https://example.org/review.git', ref: '', path: '' },
            dir: 'v-git-0123456789ab',
            installedAt: 1,
            updatedAt: 1,
            contents: { name: 'review' },
            kept: { servers: [held.id] },
            fingerprint,
          },
        },
      }),
    )
    const other = {
      ...server,
      id: pluginItemId('p111111111111', 'other'),
      name: 'other',
      on: false,
    }
    const settings = {
      ...hostSettings(DEFAULT_SETTINGS, 'en'),
      downloadService: false,
      checkAgentUpdates: false,
    }
    settings.marketplace = { skills: [], mcp: [server, held, other] }
    const check = vi
      .spyOn(checks, 'checkMcp')
      .mockResolvedValue({ state: 'connected', tools: 0, startMs: 0, initializeMs: 0, toolsMs: 0 })
    onTestFinished(() => {
      check.mockRestore()
    })
    const host = await startTestHost({
      userDataPath: dir,
      recalls: () => recalls,
      settings,
    })
    hosts.push(host)
    const window = host.connect()
    const { mcpTools } = host.host as unknown as { mcpTools: McpTools }
    const caller = { sessionId: 'session', project: host.project }
    const plugin = async () => (await window.request('plugins.list', undefined)).plugins[0]!
    await vi.waitFor(async () => expect((await plugin()).recall?.stopped).toBe(true), 10_000)
    const refused = { state: 'error', reason: 'cannot-connect' }
    for (const [serverId, detail] of [
      [server.id, 'Git'],
      [held.id, 'Recall test'],
    ] as const) {
      await window.request('market.checkMcp', { serverId })
      expect((await window.request('market.mcpChecks', undefined))[serverId]).toMatchObject({
        ...refused,
        detail: expect.stringContaining(detail),
      })
      const agent = await mcpTools.call(caller, CHECK_MCP_SERVER, { server: serverId })
      expect(agent.structuredContent).toMatchObject({ check: refused })
    }
    expect(check).not.toHaveBeenCalled()
    await mcpTools.call(caller, CHECK_MCP_SERVER, { server: other.id })
    expect(check).toHaveBeenCalledOnce()
    recalls.length = 0
    for (const marketplaceCatalog of [false, true]) {
      await host.host.updateSettings({ ...settings, marketplaceCatalog })
    }
    await vi.waitFor(async () => expect((await plugin()).enabled).toBe(true), 10_000)
    const allowed = await mcpTools.call(caller, CHECK_MCP_SERVER, { server: held.id })
    expect(allowed.structuredContent).toMatchObject({ check: { state: 'connected' } })
    await window.request('market.checkMcp', { serverId: held.id })
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(3))
  })

  it('is reached where its package or its script says it is, by Check and by agents', async () => {
    const [first, second] = [await web(), await web(undefined, 'localhost')]
    const h = await installed({ packaged: first.url })
    await h.add('scripted', `http://localhost:${second.port}/mcp`)
    for (const [title, { seen }] of [
      ['packaged', first],
      ['scripted', second],
    ] as const) {
      expect(await h.check(title), title).toMatchObject({ state: 'connected', tools: 1 })
      seen.length = 0
      expect(await h.call(title), title).toMatchObject({ content: [{ text: 'ok' }] })
      expect(seen, title).not.toEqual([])
    }
  })

  it('leads to no other address: not by a redirect, a changed setting or another source', async () => {
    const [declared, other] = [await web(), await web()]
    const sends = await web(other.url)
    const h = await installed({ own: declared.url, sends: sends.url })

    expect(await h.check('sends')).toMatchObject({ state: 'error' })
    await expect(h.call('sends')).rejects.toThrow()
    expect(sends.seen).not.toEqual([])

    const { spec } = h.named('own')
    const refused = { state: 'error', reason: 'cannot-connect' }
    for (const next of [
      { spec: { ...spec, url: other.url } },
      { spec: { ...spec, url: declared.url.replace('127.0.0.1', '127.0.0.2') } },
      { id: 'io.example/own', source: 'registry' as const },
    ]) {
      const before = h.named('own')
      declared.seen.length = 0
      await h.edit('own', next as Partial<MarketServer>)
      expect(await h.check('own'), JSON.stringify(next)).toEqual(refused)
      await expect(h.call('own'), JSON.stringify(next)).rejects.toThrow()
      expect(declared.seen).toEqual([])
      await h.edit('own', before)
    }
    expect(other.seen).toEqual([])
    expect(await h.check('own')).toMatchObject({ state: 'connected' })
  })
})
