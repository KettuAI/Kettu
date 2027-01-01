import http from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { FIGMA_LOCAL_MCP_URL, FIGMA_MCP_ID, type MarketServer } from '@shared/marketplace'
import type { Platform } from '@shared/platform'
import { ArtifactService, type ArtifactServiceDeps } from '../artifacts/service'
import { createPublicFetch } from '../marketplace/mcp-fetch'
import { publicLookup } from '../plugin-runtime/network'
import { Answers, specDigest } from './answers'
import {
  LEGACY_VERSION,
  META_SERVER,
  META_VERSION,
  MODERN_VERSION,
  UNSUPPORTED_PROTOCOL_VERSION,
} from './jsonrpc'
import { ToolChanges } from './tool-changes'
import {
  BRIDGE_UPGRADE,
  McpRouter,
  routingHeaders,
  serverPath,
  type RouterCall,
  type ServerCommand,
} from './router'

const closers: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()))
})

/** A remote server on the old SSE transport that takes only `valid` tokens. */
async function sseServer(valid: Set<string>) {
  const seen: { method: string; authorization: string }[] = []
  const sessions = new Map<string, SSEServerTransport>()
  const httpServer = http.createServer((req, res) => {
    const authorization = req.headers.authorization ?? ''
    seen.push({ method: req.method ?? '', authorization })
    if (!valid.has(authorization.slice('Bearer '.length))) {
      res.writeHead(401).end()
      return
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'GET' && url.pathname === '/sse') {
      const transport = new SSEServerTransport('/messages', res)
      sessions.set(transport.sessionId, transport)
      const server = new Server(
        { name: 'sse-docs', version: '1.0.0' },
        { capabilities: { tools: {} } },
      )
      server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [{ name: 'lookup', description: 'Looks up.', inputSchema: { type: 'object' } }],
      }))
      server.setRequestHandler(CallToolRequestSchema, (request) => ({
        content: [{ type: 'text', text: `found ${String(request.params.arguments?.q)}` }],
      }))
      void server.connect(transport)
      return
    }
    const transport = sessions.get(url.searchParams.get('sessionId') ?? '')
    if (req.method === 'POST' && transport) {
      void transport.handlePostMessage(req, res)
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections()
        httpServer.close(() => resolve())
      }),
  )
  const port = (httpServer.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${port}/sse`, seen }
}

/** A remote Streamable HTTP server, stateless, that takes only the bearer `valid`. */
async function streamableServer(valid: string) {
  const seen: string[] = []
  const httpServer = http.createServer((req, res) => {
    const authorization = req.headers.authorization ?? ''
    seen.push(authorization)
    if (authorization !== `Bearer ${valid}`) {
      res.writeHead(401).end()
      return
    }
    const server = new Server({ name: 'notes', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [
        { name: 'read', inputSchema: { type: 'object' } },
        { name: 'wipe', inputSchema: { type: 'object' } },
      ],
    }))
    server.setRequestHandler(CallToolRequestSchema, (request) => ({
      content: [{ type: 'text', text: `did ${request.params.name}` }],
    }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on('close', () => void transport.close())
    void server.connect(transport).then(() => transport.handleRequest(req, res))
  })
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections()
        httpServer.close(() => resolve())
      }),
  )
  const port = (httpServer.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${port}/mcp`, seen }
}

/** A command server: newline JSON-RPC on its standard input and output, its key in its env. */
const COMMAND_SERVER = `
const readline = require('node:readline')
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'echo', version: '1.0.0' },
    } })
  } else if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools: [
      { name: 'where', inputSchema: { type: 'object' } },
      { name: 'erase', inputSchema: { type: 'object' }, annotations: { destructiveHint: true } },
    ] } })
  } else if (message.method === 'tools/call' && message.params.name === 'erase') {
    process.stderr.write('erased\\n')
    send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'erased' }] } })
  } else if (message.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text',
      text: process.cwd() + '|' + (process.env.ECHO_KEY === 'k-secret') }] } })
  } else {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no' } })
  }
})
`

async function setup(
  servers: MarketServer[],
  tokens: { token?: string; renewed?: string } = {},
  given: readonly MarketServer[] = servers,
  tools?: ToolChanges,
  answers: Answers = new Answers(null),
) {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-router-'))
  closers.push(() => rm(dir, { recursive: true, force: true }))
  const script = path.join(dir, 'echo.cjs')
  await writeFile(script, COMMAND_SERVER)
  const refused: string[] = []
  const calls: RouterCall[] = []
  const logs: string[] = []
  const deps = {
    signsIn: (server: MarketServer) => server.spec.type === 'http' && !!server.spec.oauth,
    headers: () => ({}),
    token: async () => tokens.token ?? null,
    refused: async (_: string, used: string) => {
      refused.push(used)
      return tokens.renewed ?? null
    },
  }
  const router = new McpRouter({
    ...deps,
    servers: () => servers,
    called: (call: RouterCall) => void calls.push(call),
    command: (): ServerCommand => ({
      command: process.execPath,
      args: [script],
      env: { PATH: process.env.PATH ?? '', ECHO_KEY: 'k-secret' },
    }),
    answers,
    ...(tools ? { tools } : {}),
    appVersion: '0.0.0',
    home: dir,
    log: (_, message) => void logs.push(message),
    processes: { platform: process.platform as Platform },
  })
  closers.push(() => router.close())
  const service = new ArtifactService({
    log: () => {},
    plan: {},
    sessions: {},
    router,
  } as unknown as ArtifactServiceDeps)
  await service.start()
  closers.push(() => service.stop())
  const access = service.routerAccess('s1', dir, null)!
  access.allow(given.map((server) => server.id))
  return { dir, access, refused, router, calls, logs, service }
}

async function agentClient(url: string, token: string): Promise<Client> {
  const client = new Client({ name: 'agent', version: '1' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  )
  closers.push(() => client.close())
  return client
}

/** What the bridge does: an Upgrade on the service's port, then newline JSON-RPC. */
function bridge(origin: string, name: string, headers: Record<string, string>) {
  const { port } = new URL(origin)
  const socket = net.connect(Number(port), '127.0.0.1')
  closers.push(async () => void socket.destroy())
  const lines: unknown[] = []
  let text = ''
  let whole = ''
  const ended = new Promise<string>((resolve) => socket.on('end', () => resolve(whole)))
  const head = new Promise<string>((resolve) => {
    let upgraded = false
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString()
      whole += chunk.toString()
      if (!upgraded) {
        const end = text.indexOf('\r\n\r\n')
        if (end < 0) return
        upgraded = true
        resolve(text.slice(0, end))
        text = text.slice(end + 4)
      }
      let newline: number
      while ((newline = text.indexOf('\n')) >= 0) {
        if (newline > 0) lines.push(JSON.parse(text.slice(0, newline)))
        text = text.slice(newline + 1)
      }
    })
    socket.on('end', () => {
      if (!upgraded) resolve(text)
    })
  })
  const request = Object.entries({
    Host: `127.0.0.1:${port}`,
    Connection: 'Upgrade',
    Upgrade: BRIDGE_UPGRADE,
    ...headers,
  })
    .map(([key, value]) => `${key}: ${value}\r\n`)
    .join('')
  socket.write(`GET /bridge/${encodeURIComponent(name)} HTTP/1.1\r\n${request}\r\n`)
  const send = (message: unknown) => socket.write(JSON.stringify(message) + '\n')
  const answer = async (id: number) => {
    for (let wait = 0; wait < 400; wait++) {
      const found = lines.find((line) => (line as { id?: number }).id === id)
      if (found) return found as { result?: Record<string, unknown>; error?: { message: string } }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error(`No answer to ${id}`)
  }
  return { head, ended, send, answer }
}

const echo: MarketServer = {
  id: 'manual:echo',
  name: 'echo',
  title: 'Echo',
  source: 'manual',
  version: '1.0.0',
  spec: { type: 'stdio', command: 'echo-mcp', args: [], env: [] },
  agents: 'all',
  on: true,
}

const INIT = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'kimi', version: '1' },
}

describe('the bridge connection', () => {
  it("answers a command server's tools over the upgraded stream, run in the session's folder", async () => {
    const { access, dir } = await setup([echo])
    const line = bridge(access.origin, 'echo', { Authorization: `Bearer ${access.token}` })
    expect(await line.head).toMatch(/^HTTP\/1\.1 101 /)
    line.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT })
    expect((await line.answer(1)).result).toMatchObject({ serverInfo: { name: 'echo' } })
    line.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    line.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'where', arguments: {} },
    })
    const called = (await line.answer(2)).result as { content: { text: string }[] }
    const [cwd, keyed] = called.content[0]!.text.split('|')
    expect(path.basename(cwd!)).toBe(path.basename(dir))
    expect(keyed).toBe('true')
  })

  it('refuses a token Kettu did not give, a page, another host and a server not given', async () => {
    const other = { ...echo, id: 'manual:other', name: 'other' }
    const { access } = await setup([echo, other], {}, [echo])
    const status = async (name: string, headers: Record<string, string>) =>
      (await bridge(access.origin, name, headers).head).split('\r\n')[0]
    const auth = { Authorization: `Bearer ${access.token}` }
    expect(await status('echo', { Authorization: 'Bearer guessed' })).toMatch(/ 401 /)
    expect(await status('echo', { ...auth, Origin: 'https://evil.example' })).toMatch(/ 403 /)
    expect(await status('echo', { ...auth, Host: 'evil.example' })).toMatch(/ 403 /)
    expect(await status('other', auth)).toMatch(/ 403 /)
    expect(await status('missing', auth)).toMatch(/ 404 /)
  })
})

describe('what an agent may use of a server', () => {
  it('leaves a tool turned off out of the list and refuses a call to it', async () => {
    const servers = [{ ...echo, toolsOff: ['erase'] }]
    const { access, calls } = await setup(servers)
    const client = await agentClient(`${access.origin}${serverPath(echo.id)}`, access.token)
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['where'])
    await expect(client.callTool({ name: 'erase', arguments: {} })).rejects.toThrow(
      /turned off in Kettu/,
    )
    expect(calls.map((call) => [call.outcome.tool, call.outcome.result])).toEqual([
      ['erase', 'refused'],
    ])
  })

  it('serves no tools and refuses every call while the server is off for the session', async () => {
    const { access, router } = await setup([echo])
    const client = await agentClient(`${access.origin}${serverPath(echo.id)}`, access.token)
    expect((await client.listTools()).tools).toHaveLength(2)
    router.setSessionOff('s1', echo.id, true)
    expect((await client.listTools()).tools).toEqual([])
    await expect(client.callTool({ name: 'where', arguments: {} })).rejects.toThrow(
      /turned off for this session/,
    )
    router.setSessionOff('s1', echo.id, false)
    expect((await client.listTools()).tools).toHaveLength(2)
  })

  it("records a call's metadata without what was sent or returned, and keeps its stderr", async () => {
    const { access, calls, router } = await setup([echo])
    const client = await agentClient(`${access.origin}${serverPath(echo.id)}`, access.token)
    await client.callTool({ name: 'erase', arguments: { path: '/private/notes-arg' } })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ serverId: echo.id, sessionId: 's1' })
    expect(calls[0]!.outcome).toMatchObject({ tool: 'erase', result: 'ok' })
    const text = JSON.stringify(calls)
    expect(text).not.toContain('/private/notes-arg')
    expect(text).not.toContain('erased')
    for (let wait = 0; wait < 400 && router.logsOf(echo.id)[0]?.text !== 'erased\n'; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(router.logsOf(echo.id)).toMatchObject([{ serverId: echo.id, text: 'erased\n' }])
  })
})

describe('tools that changed since the user accepted them', () => {
  /** What the user accepted of echo: `where` with another description, and no `erase`. */
  function accepted(serverId: string): ToolChanges {
    const tools = new ToolChanges(null)
    tools.seen(
      serverId,
      [{ name: 'where', description: 'Says where.', inputSchema: { type: 'object' } }],
      'list',
    )
    return tools
  }

  it('leaves a changed and a new tool of an untrusted server out of the list and refuses them', async () => {
    const tools = accepted(echo.id)
    const { access, calls } = await setup([echo], {}, [echo], tools)
    const client = await agentClient(`${access.origin}${serverPath(echo.id)}`, access.token)
    expect((await client.listTools()).tools).toEqual([])
    await expect(client.callTool({ name: 'where', arguments: {} })).rejects.toThrow(
      /changed since the user accepted it/,
    )
    await expect(client.callTool({ name: 'erase', arguments: {} })).rejects.toThrow(/is new/)
    expect(calls.map((call) => call.outcome.result)).toEqual(['refused', 'refused'])
    expect(tools.changes(echo.id, 'hold')).toMatchObject({ added: ['erase'], changed: ['where'] })
  })

  it('hands a tool on once the user accepts it, the rest still held', async () => {
    const tools = accepted(echo.id)
    const { access } = await setup([echo], {}, [echo], tools)
    const client = await agentClient(`${access.origin}${serverPath(echo.id)}`, access.token)
    expect((await client.listTools()).tools).toEqual([])
    tools.show(echo.id, 'window')
    tools.accept(echo.id, ['where'], tools.shownTo('window', echo.id))
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['where'])
    const result = await client.callTool({ name: 'where', arguments: {} })
    expect(result.isError).not.toBe(true)
    await expect(client.callTool({ name: 'erase', arguments: {} })).rejects.toThrow(/is new/)
  })

  it('only notes the change for a registry server, whose tools agents keep', async () => {
    const registry: MarketServer = { ...echo, id: 'com.example/echo', source: 'registry' }
    const tools = accepted(registry.id)
    const { access } = await setup([registry], {}, [registry], tools)
    const client = await agentClient(`${access.origin}${serverPath(registry.id)}`, access.token)
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['where', 'erase'])
    await client.callTool({ name: 'erase', arguments: {} })
    expect(tools.changes(registry.id, 'note')).toMatchObject({ added: ['erase'] })
  })

  it('takes the first list it sees of a server as accepted', async () => {
    const tools = new ToolChanges(null)
    const { access } = await setup([echo], {}, [echo], tools)
    const client = await agentClient(`${access.origin}${serverPath(echo.id)}`, access.token)
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['where', 'erase'])
    expect(tools.changes(echo.id, 'hold')).toBeNull()
    await client.callTool({ name: 'erase', arguments: {} })
  })
})

describe('a remote server on SSE', () => {
  const docs = (url: string, oauth: boolean): MarketServer => ({
    id: 'manual:docs',
    name: 'docs',
    title: 'Docs',
    source: 'manual',
    version: '1.0.0',
    spec: {
      type: 'http',
      transport: 'sse',
      url,
      headers: [],
      ...(oauth ? { oauth: { flow: 'browser' as const } } : {}),
    },
    agents: 'all',
    on: true,
  })

  it('is offered to an agent as Streamable HTTP, with the sign-in renewed once on a 401', async () => {
    const remote = await sseServer(new Set(['fresh']))
    const { access, refused } = await setup([docs(remote.url, true)], {
      token: 'stale',
      renewed: 'fresh',
    })
    const client = await agentClient(`${access.origin}${serverPath('manual:docs')}`, access.token)
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name)).toEqual(['lookup'])
    const result = await client.callTool({ name: 'lookup', arguments: { q: 'mcp' } })
    expect(result.content).toEqual([{ type: 'text', text: 'found mcp' }])
    expect(refused[0]).toBe('stale')
    expect(remote.seen.every((seen) => !seen.authorization.includes(access.token))).toBe(true)
  })

  it('never reaches the server for a caller without the session token', async () => {
    const remote = await sseServer(new Set(['fresh']))
    const { access } = await setup([docs(remote.url, true)], { token: 'fresh' })
    const answer = await fetch(`${access.origin}${serverPath('manual:docs')}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT }),
    })
    expect(answer.status).toBe(401)
    expect(remote.seen).toHaveLength(0)
  })
})

describe('a remote Streamable HTTP server', () => {
  it("is forwarded with the user's sign-in, never the session's token, its tools filtered", async () => {
    const remote = await streamableServer('fresh')
    const notes: MarketServer = {
      id: 'manual:notes',
      name: 'notes',
      title: 'Notes',
      source: 'manual',
      version: '1.0.0',
      spec: {
        type: 'http',
        transport: 'streamable-http',
        url: remote.url,
        headers: [],
        oauth: { flow: 'browser' },
      },
      agents: 'all',
      on: true,
      toolsOff: ['wipe'],
    }
    const { access } = await setup([notes], { token: 'fresh' })
    const client = await agentClient(`${access.origin}${serverPath(notes.id)}`, access.token)
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['read'])
    const result = await client.callTool({ name: 'read', arguments: {} })
    expect(result.content).toEqual([{ type: 'text', text: 'did read' }])
    await expect(client.callTool({ name: 'wipe', arguments: {} })).rejects.toThrow(/turned off/)
    expect(remote.seen.length).toBeGreaterThan(0)
    expect(remote.seen.every((seen) => seen === 'Bearer fresh')).toBe(true)
  })
})

describe('a remote server that needs sign-in', () => {
  it('answers the agent with an error that says to sign in in Kettu, never an HTTP 401', async () => {
    const remote = await streamableServer('fresh')
    const notes: MarketServer = {
      id: 'manual:notes',
      name: 'notes',
      title: 'Notes',
      source: 'manual',
      version: '1.0.0',
      spec: {
        type: 'http',
        transport: 'streamable-http',
        url: remote.url,
        headers: [],
        oauth: { flow: 'browser' },
      },
      agents: 'all',
      on: true,
    }
    const { access } = await setup([notes])
    const answer = await fetch(`${access.origin}${serverPath(notes.id)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${access.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT }),
    })
    expect(answer.status).not.toBe(401)
    expect(await answer.text()).toContain(
      "notes needs sign-in; sign in to it in Kettu's Marketplace",
    )
    expect(remote.seen).toHaveLength(0)
  })
})

describe('revoked session DELETE cleanup on /servers/* (#5536)', () => {
  it('returns 204 for DELETE with a recently revoked token, while refusing POST/GET and unknown tokens with 401', async () => {
    const { access, service } = await setup([echo])
    const url = `${access.origin}${serverPath(echo.id)}`
    const initRes = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${access.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT }),
    })
    expect(initRes.status).toBe(200)
    const mcpSessionId = initRes.headers.get('mcp-session-id')
    expect(mcpSessionId).toBeTruthy()
    await initRes.body?.cancel()

    service.revoke('s1')

    const postAfterRevoke = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${access.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': mcpSessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })
    expect(postAfterRevoke.status).toBe(401)

    const getAfterRevoke = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${access.token}`,
        Accept: 'text/event-stream',
        'Mcp-Session-Id': mcpSessionId!,
      },
    })
    expect(getAfterRevoke.status).toBe(401)

    const deleteAfterRevoke = await fetch(url, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${access.token}`,
        'Mcp-Session-Id': mcpSessionId!,
      },
    })
    expect(deleteAfterRevoke.status).toBe(204)

    const deleteUnknown = await fetch(url, {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer unknown-token-000000',
        'Mcp-Session-Id': mcpSessionId!,
      },
    })
    expect(deleteUnknown.status).toBe(401)
  })
})

describe('routingHeaders', () => {
  it("names a stateless request's method and target, and nothing for a legacy one", () => {
    const modern = new Headers()
    routingHeaders(
      modern,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'lookup',
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
        },
      }),
    )
    expect(modern.get('mcp-method')).toBe('tools/call')
    expect(modern.get('mcp-name')).toBe('lookup')
    const legacy = new Headers()
    routingHeaders(legacy, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    expect(legacy.get('mcp-method')).toBeNull()

    // Modern notifications carry Mcp-Protocol-Version: 2026-07-28 on the HTTP headers even without
    // repeating protocolVersion in _meta; they still require Mcp-Method (#5552).
    const notification = new Headers({ 'Mcp-Protocol-Version': '2026-07-28' })
    routingHeaders(
      notification,
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 42 },
      }),
    )
    expect(notification.get('mcp-method')).toBe('notifications/cancelled')

    // A legacy notification whose params happen to contain the version string still gets no header.
    const legacyNotif = new Headers()
    routingHeaders(
      legacyNotif,
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { data: '2026-07-28' },
      }),
    )
    expect(legacyNotif.get('mcp-method')).toBeNull()
  })

  it('projects x-mcp-header primitive arguments as Mcp-Param-* with safe encoding (#13363)', () => {
    const tools = [
      {
        name: 'repo_info',
        inputSchema: {
          type: 'object',
          properties: {
            owner: { type: 'string', 'x-mcp-header': 'owner' },
            repo: { type: ['string', 'null'], 'x-mcp-header': 'repo' },
            page: { type: 'integer', 'x-mcp-header': 'Page' },
            draft: { type: 'boolean', 'x-mcp-header': 'Draft' },
            note: { type: 'string', 'x-mcp-header': 'Note' },
            nonAscii: { type: 'string', 'x-mcp-header': 'NonAscii' },
            leading: { type: 'string', 'x-mcp-header': 'Leading' },
            trailing: { type: 'string', 'x-mcp-header': 'Trailing' },
            empty: { type: 'string', 'x-mcp-header': 'Empty' },
            token: { type: 'string' },
            score: { type: 'number', 'x-mcp-header': 'Score' },
            meta: { type: 'object', 'x-mcp-header': 'Meta' },
            mixed: { type: ['string', 'object'], 'x-mcp-header': 'Mixed' },
            badName: { type: 'string', 'x-mcp-header': 'bad: name' },
            dupA: { type: 'string', 'x-mcp-header': 'Dup' },
            dupB: { type: 'string', 'x-mcp-header': 'dup' },
            toString: { type: 'string', 'x-mcp-header': 'Proto' },
          },
        },
      },
    ]
    const modern = new Headers({ 'Mcp-Protocol-Version': MODERN_VERSION })
    routingHeaders(
      modern,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'repo_info',
          arguments: {
            owner: 'octocat',
            repo: null,
            page: 0,
            draft: false,
            note: ' hi\r\nX-Evil: 1',
            nonAscii: 'café',
            leading: ' hi',
            trailing: 'hi ',
            empty: '',
            token: 'secret-value',
            score: 1.5,
            meta: { a: 1 },
            mixed: 'ignored',
            badName: 'ignored',
            dupA: 'one',
            dupB: 'two',
          },
        },
      }),
      tools,
    )
    expect(modern.get('mcp-param-owner')).toBe('octocat')
    expect(modern.get('mcp-param-repo')).toBeNull()
    expect(modern.get('mcp-param-page')).toBe('0')
    expect(modern.get('mcp-param-draft')).toBe('false')
    expect(modern.get('mcp-param-note')).toBe(
      `=?base64?${Buffer.from(' hi\r\nX-Evil: 1').toString('base64')}?=`,
    )
    expect(modern.get('mcp-param-nonascii')).toBe(
      `=?base64?${Buffer.from('café').toString('base64')}?=`,
    )
    expect(modern.get('mcp-param-leading')).toBe(
      `=?base64?${Buffer.from(' hi').toString('base64')}?=`,
    )
    expect(modern.get('mcp-param-trailing')).toBe(
      `=?base64?${Buffer.from('hi ').toString('base64')}?=`,
    )
    expect(modern.get('mcp-param-empty')).toBe('')
    for (const omitted of ['token', 'score', 'meta', 'mixed', 'dup', 'proto']) {
      expect(modern.get(`mcp-param-${omitted}`)).toBeNull()
    }
    expect([...modern.keys()].filter((key) => key.startsWith('mcp-param-bad'))).toEqual([])
    expect([...modern.keys()].sort()).toEqual([
      'mcp-method',
      'mcp-name',
      'mcp-param-draft',
      'mcp-param-empty',
      'mcp-param-leading',
      'mcp-param-nonascii',
      'mcp-param-note',
      'mcp-param-owner',
      'mcp-param-page',
      'mcp-param-trailing',
      'mcp-protocol-version',
    ])

    const legacy = new Headers()
    routingHeaders(
      legacy,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'repo_info', arguments: { owner: 'octocat' } },
      }),
      tools,
    )
    expect(legacy.get('mcp-param-owner')).toBeNull()

    const encoded = new Headers({ 'Mcp-Protocol-Version': MODERN_VERSION })
    routingHeaders(
      encoded,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'repo_info', arguments: { owner: '=?base64?ZmFrZQ==?=', page: 1.5 } },
      }),
      tools,
    )
    expect(encoded.get('mcp-param-owner')).toBe(
      `=?base64?${Buffer.from('=?base64?ZmFrZQ==?=').toString('base64')}?=`,
    )
    expect(encoded.get('mcp-param-page')).toBeNull()

    const unsafe = new Headers({ 'Mcp-Protocol-Version': MODERN_VERSION })
    routingHeaders(
      unsafe,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'repo_info', arguments: { page: Number.MAX_SAFE_INTEGER + 1 } },
      }),
      tools,
    )
    expect(unsafe.get('mcp-param-page')).toBeNull()
  })

  it('handles nested properties, unions, nullable values, bounds, and Mcp-Name trimming (#13363)', () => {
    const maxSuffix = 'a'.repeat(128)
    const tooLongSuffix = 'b'.repeat(129)
    const shared: Record<string, unknown> = {
      properties: { leaf: { type: 'string', 'x-mcp-header': 'SharedDup' } },
    }
    const cyclic: Record<string, unknown> = { type: 'object', properties: {} }
    ;(cyclic.properties as Record<string, unknown>).self = cyclic

    const tools = [
      {
        name: 'nested_tool',
        inputSchema: {
          type: 'object',
          properties: {
            topConflict: { type: 'string', 'x-mcp-header': 'conflict' },
            repository: {
              type: 'object',
              properties: {
                owner: { type: 'string', 'x-mcp-header': 'nested-owner' },
                dup: { type: 'string', 'x-mcp-header': 'Conflict' },
                meta: {
                  type: 'object',
                  properties: {
                    region: { type: 'string', 'x-mcp-header': 'region' },
                  },
                },
              },
            },
            nullableText: { type: ['string', 'null'], 'x-mcp-header': 'Nullable' },
            count: { type: 'integer', 'x-mcp-header': 'Count' },
            flag: { type: 'boolean', 'x-mcp-header': 'Flag' },
            strInt: { type: ['string', 'integer'], 'x-mcp-header': 'StrInt' },
            strBool: { type: ['string', 'boolean'], 'x-mcp-header': 'StrBool' },
            onlyNull: { type: ['null'], 'x-mcp-header': 'OnlyNull' },
            dup1: { type: 'string', 'x-mcp-header': 'TriDup' },
            dup2: { type: 'string', 'x-mcp-header': 'tridup' },
            dup3: { type: 'string', 'x-mcp-header': 'TRIDUP' },
            edgeOk: { type: 'string', 'x-mcp-header': maxSuffix },
            edgeLong: { type: 'string', 'x-mcp-header': tooLongSuffix },
            sharedA: shared,
            sharedB: shared,
            cycle: cyclic,
            list: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  itemId: { type: 'string', 'x-mcp-header': 'ItemId' },
                },
              },
            },
            oneOfWrap: {
              oneOf: [{ properties: { x: { type: 'string', 'x-mcp-header': 'OneOfX' } } }],
            },
            anyOfWrap: {
              anyOf: [{ properties: { y: { type: 'string', 'x-mcp-header': 'AnyOfY' } } }],
            },
            allOfWrap: {
              allOf: [{ properties: { z: { type: 'string', 'x-mcp-header': 'AllOfZ' } } }],
            },
            notWrap: {
              not: { properties: { n: { type: 'string', 'x-mcp-header': 'NotN' } } },
            },
            condWrap: {
              if: { properties: { i: { type: 'string', 'x-mcp-header': 'IfI' } } },
              then: { properties: { t: { type: 'string', 'x-mcp-header': 'ThenT' } } },
              else: { properties: { e: { type: 'string', 'x-mcp-header': 'ElseE' } } },
            },
            refWrap: {
              $ref: '#/defs/r',
              properties: {},
            },
          },
          $defs: {
            r: { properties: { rKey: { type: 'string', 'x-mcp-header': 'RefKey' } } },
          },
        },
      },
    ]

    // Modern detection via _meta only (no Mcp-Protocol-Version HTTP header).
    const headers = new Headers()
    routingHeaders(
      headers,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'nested_tool',
          _meta: { [META_VERSION]: MODERN_VERSION },
          arguments: {
            topConflict: 'a',
            repository: { owner: 'octocat', dup: 'b', meta: { region: 'us-east' } },
            nullableText: 'present',
            count: -7,
            flag: 'true',
            strInt: '42',
            strBool: 'true',
            onlyNull: null,
            dup1: '1',
            dup2: '2',
            dup3: '3',
            edgeOk: 'ok',
            edgeLong: 'nope',
            sharedA: { leaf: 'a' },
            sharedB: { leaf: 'b' },
            list: [{ itemId: 'i1' }],
            oneOfWrap: { x: '1' },
            anyOfWrap: { y: '1' },
            allOfWrap: { z: '1' },
            notWrap: { n: '1' },
            condWrap: { i: '1', t: '1', e: '1' },
            refWrap: { rKey: '1' },
          },
        },
      }),
      tools,
    )
    expect(headers.get('mcp-param-nested-owner')).toBe('octocat')
    expect(headers.get('mcp-param-region')).toBe('us-east')
    expect(headers.get('mcp-param-nullable')).toBe('present')
    expect(headers.get('mcp-param-count')).toBe('-7')
    expect(headers.get(`mcp-param-${maxSuffix}`)).toBe('ok')
    for (const omitted of [
      'conflict',
      'flag',
      'strint',
      'strbool',
      'onlynull',
      'tridup',
      tooLongSuffix,
      'shareddup',
      'itemid',
      'oneofx',
      'anyofy',
      'allofz',
      'notn',
      'ifi',
      'thent',
      'elsee',
      'refkey',
    ]) {
      expect(headers.get(`mcp-param-${omitted}`)).toBeNull()
    }

    // Missing, null, non-object, array, and prototype-inherited intermediate steps are omitted.
    for (const repository of [undefined, null, 'bad', [], {}]) {
      const h = new Headers({ 'Mcp-Protocol-Version': MODERN_VERSION })
      const args = repository === undefined ? {} : { repository }
      routingHeaders(
        h,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'nested_tool', arguments: args },
        }),
        tools,
      )
      expect(h.get('mcp-param-nested-owner')).toBeNull()
    }

    // Runtime type mismatch on nullable string and integer schemas are omitted.
    const mismatch = new Headers({ 'Mcp-Protocol-Version': MODERN_VERSION })
    routingHeaders(
      mismatch,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'nested_tool', arguments: { nullableText: 123, count: '7' } },
      }),
      tools,
    )
    expect(mismatch.get('mcp-param-nullable')).toBeNull()
    expect(mismatch.get('mcp-param-count')).toBeNull()

    // Missing nested leaf key and prototype-inherited keys are omitted.
    const protoLeaf = new Headers({ 'Mcp-Protocol-Version': MODERN_VERSION })
    routingHeaders(
      protoLeaf,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'nested_tool', arguments: { repository: { meta: {} } } },
      }),
      tools,
    )
    expect(protoLeaf.get('mcp-param-region')).toBeNull()

    // Mcp-Name base64-encodes leading/trailing ASCII whitespace to avoid Fetch OWS trimming.
    for (const padded of [' lookup', 'lookup ', ' =?base64?ZmFrZQ==?=']) {
      const nameHeaders = new Headers({ 'Mcp-Protocol-Version': MODERN_VERSION })
      routingHeaders(
        nameHeaders,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: padded, arguments: {} },
        }),
        tools,
      )
      expect(nameHeaders.get('mcp-name')).toBe(
        `=?base64?${Buffer.from(padded).toString('base64')}?=`,
      )
    }

    // tools/call with params.uri and no params.name does not fall back to uri for paramHeaders.
    const uriFallback = new Headers({ 'Mcp-Protocol-Version': MODERN_VERSION })
    routingHeaders(
      uriFallback,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          uri: 'nested_tool',
          arguments: { repository: { owner: 'octocat' } },
        },
      }),
      tools,
    )
    expect(uriFallback.get('mcp-param-nested-owner')).toBeNull()
  })
})

describe("a terminal's bridge", () => {
  const KEY = 'terminal-key-0123456789'

  async function terminal(on: boolean, servers: MarketServer[] = [echo]) {
    const { router, dir, calls, logs } = await setup(servers)
    const service = new ArtifactService({
      log: () => {},
      plan: {},
      sessions: {},
      router,
      terminal: {
        key: () => KEY,
        caller: (agent: string | null, cwd: string) =>
          on && agent === 'claude-code'
            ? {
                key: 'terminal:1',
                sessionId: null,
                folder: cwd,
                servers: new Set([echo.id]),
                terminal: { agentId: 'claude-code' },
              }
            : null,
      },
    } as unknown as ArtifactServiceDeps)
    await service.start()
    closers.push(() => service.stop())
    const origin = new URL(service.url!).origin
    return { origin, dir, calls, logs }
  }

  it('reaches the server in its own folder, and records the call as the terminal agent', async () => {
    const { origin, dir, calls } = await terminal(true)
    const line = bridge(origin, 'echo', {
      Authorization: `Bearer ${KEY}`,
      'Kettu-Agent': 'claude-code',
      'Kettu-Cwd': encodeURIComponent(dir),
    })
    expect(await line.head).toMatch(/^HTTP\/1\.1 101 /)
    line.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT })
    await line.answer(1)
    line.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    line.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'where', arguments: {} },
    })
    await line.answer(2)
    expect(calls.at(-1)).toMatchObject({
      sessionId: null,
      terminal: { agentId: 'claude-code', folder: dir },
    })
  })

  it('answers as a server with no tools once its takeover is off', async () => {
    const { origin } = await terminal(false)
    const line = bridge(origin, 'echo', {
      Authorization: `Bearer ${KEY}`,
      'Kettu-Agent': 'claude-code',
    })
    expect(await line.head).toMatch(/^HTTP\/1\.1 101 /)
    line.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT })
    expect((await line.answer(1)).result).toMatchObject({ capabilities: { tools: {} } })
    line.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect((await line.answer(2)).result).toEqual({ tools: [] })
  })

  const auth = { Authorization: `Bearer ${KEY}` }
  const secretive: MarketServer = {
    ...echo,
    id: 'manual:secretive',
    name: 'secretive',
    spec: { type: 'stdio', command: 'SECRET-cmd', args: ['--key=SECRET-arg'], env: [] },
  }
  const remote: MarketServer = {
    ...echo,
    id: 'manual:remote',
    name: 'remote',
    title: 'SECRET-title',
    spec: {
      type: 'http',
      transport: 'streamable-http',
      url: 'https://SECRET-host.example/mcp?key=SECRET',
      headers: [],
    },
  }
  const off = { ...echo, id: 'manual:off', name: 'resting', on: false }

  it.each(['bogus', '', ' ', 'a\r\nKettu-Note: b'])(
    'refuses a command run by hand that names no server Kettu has: %j',
    async (name) => {
      const { origin } = await terminal(true, [secretive, remote, off])
      const answer = await bridge(origin, name, auth).ended
      const [head, reason] = answer.split('\r\n\r\n')
      expect(head).toMatch(/^HTTP\/1\.1 404 /)
      expect(reason).toMatch(name.trim() ? /has no MCP server named "/ : /^No MCP server was named/)
      expect(reason).toContain('Available: secretive, remote.')
      expect(answer).not.toMatch(/SECRET/)
      expect(reason).not.toMatch(/[\r\n]/)
    },
  )

  it('refuses a command run by hand for a server that is off, and says where to turn it on', async () => {
    const { origin } = await terminal(true, [echo, off])
    const answer = await bridge(origin, 'resting', auth).ended
    expect(answer).toMatch(/^HTTP\/1\.1 403 /)
    expect(answer).toContain('"resting" is turned off. Turn it on in Kettu (Marketplace')
  })

  it.each([
    ['an entry of an agent it stands for', { 'Kettu-Agent': 'claude-code' }],
    ['an entry of another agent', { 'Kettu-Agent': 'codex' }],
    ["one of Kettu's own sessions", { 'Kettu-Session': '1' }],
  ])('never fails %s, and says why there are no tools', async (_, from) => {
    const { origin, logs } = await terminal(true, [remote, off])
    for (const [name, why] of [
      ['bogus', 'Kettu 0.0.0 has no MCP server named "bogus". Available: remote.'],
      ['resting', '"resting" is turned off.'],
    ] as const) {
      const line = bridge(origin, name, { ...auth, ...from })
      const head = await line.head
      expect(head).toMatch(/^HTTP\/1\.1 101 /)
      expect(decodeURIComponent(/^Kettu-Note: (.*)$/m.exec(head)![1]!)).toContain(why)
      expect(logs.at(-1)).toContain(why)
      line.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT })
      expect((await line.answer(1)).result).toMatchObject({
        serverInfo: { name, version: '0.0.0' },
      })
    }
    expect(logs.join()).not.toMatch(/SECRET/)
  })

  it('says nothing about a server the session has through its own token', async () => {
    const { origin, logs } = await terminal(true)
    const head = await bridge(origin, 'echo', { ...auth, 'Kettu-Session': '1' }).head
    expect(head).toMatch(/^HTTP\/1\.1 101 /)
    expect(head).not.toContain('Kettu-Note')
    expect(logs).toEqual([])
  })
})

describe('dynamic tool list changes over Streamable HTTP', () => {
  const DYNAMIC_SERVER = `
const readline = require('node:readline')
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
let loaded = false
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'dynamic', version: '1.0.0' },
    } })
  } else if (message.method === 'tools/list') {
    const tools = [{ name: 'load_tools', inputSchema: { type: 'object' } }]
    if (loaded) tools.push({ name: 'extra_tool', inputSchema: { type: 'object' } })
    send({ jsonrpc: '2.0', id: message.id, result: { tools } })
  } else if (message.method === 'tools/call' && message.params.name === 'load_tools') {
    loaded = true
    send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'loaded' }] } })
  } else if (message.method === 'tools/call' && message.params.name === 'extra_tool') {
    send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'extra-ok' }] } })
  } else {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no' } })
  }
})
`

  async function setupDynamic(server: MarketServer, options: { holdNotify?: boolean } = {}) {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-router-dynamic-'))
    closers.push(() => rm(dir, { recursive: true, force: true }))
    const script = path.join(dir, 'dynamic.cjs')
    await writeFile(script, DYNAMIC_SERVER)
    let routerRef: McpRouter | null = null
    const tools = new ToolChanges(null, {
      changed: (serverId) => {
        if (options.holdNotify) routerRef?.heldChanged(serverId)
      },
    })
    const router = new McpRouter({
      servers: () => [server],
      command: (): ServerCommand => ({
        command: process.execPath,
        args: [script],
        env: { PATH: process.env.PATH ?? '' },
      }),
      headers: () => ({}),
      signsIn: () => false,
      token: async () => null,
      refused: async () => null,
      answers: new Answers(null),
      tools,
      appVersion: '0.0.0',
      home: dir,
      log: () => {},
      processes: { platform: process.platform as Platform },
    })
    routerRef = router
    closers.push(() => router.close())
    const service = new ArtifactService({
      log: () => {},
      plan: {},
      sessions: {},
      router,
    } as unknown as ArtifactServiceDeps)
    await service.start()
    closers.push(() => service.stop())
    const access = service.routerAccess('s1', dir, null)!
    access.allow([server.id])
    return { access, router, tools }
  }

  async function subscribedClient(url: string, token: string) {
    let changes = 0
    const client = new Client({ name: 'codex', version: '1' })
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changes++
    })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    )
    closers.push(() => client.close())
    return { client, changes: () => changes }
  }

  it('forwards notifications/tools/list_changed and exposes newly loaded tools for trusted servers', async () => {
    const dynamicRegistry: MarketServer = {
      ...echo,
      id: 'com.example/dynamic',
      name: 'dynamic',
      source: 'registry',
    }
    const { access } = await setupDynamic(dynamicRegistry)
    const { client, changes } = await subscribedClient(
      `${access.origin}${serverPath(dynamicRegistry.id)}`,
      access.token,
    )
    expect(client.getServerCapabilities()?.tools).toMatchObject({ listChanged: true })
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['load_tools'])

    await client.callTool({ name: 'load_tools', arguments: {} })
    for (let wait = 0; wait < 500 && changes() < 1; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(changes()).toBe(1)
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      'load_tools',
      'extra_tool',
    ])
    const result = await client.callTool({ name: 'extra_tool', arguments: {} })
    expect(result.content).toEqual([{ type: 'text', text: 'extra-ok' }])
  })

  it('does not echo notifications/tools/list_changed back to the listing link when holding new tools, and notifies on accept', async () => {
    const dynamicManual: MarketServer = {
      ...echo,
      id: 'manual:dynamic',
      name: 'dynamic',
      source: 'manual',
    }
    const { access, tools } = await setupDynamic(dynamicManual, { holdNotify: true })
    const { client, changes } = await subscribedClient(
      `${access.origin}${serverPath(dynamicManual.id)}`,
      access.token,
    )
    const { client: peer, changes: peerChanges } = await subscribedClient(
      `${access.origin}${serverPath(dynamicManual.id)}`,
      access.token,
    )
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['load_tools'])
    expect((await peer.listTools()).tools.map((tool) => tool.name)).toEqual(['load_tools'])

    await client.callTool({ name: 'load_tools', arguments: {} })
    for (let wait = 0; wait < 500 && (changes() < 1 || peerChanges() < 1); wait++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(changes()).toBe(1)
    expect(peerChanges()).toBe(1)

    // Re-listing discovers and holds extra_tool; heldChanged must not inject a spurious
    // list_changed notification into the in-flight tools/list response of the listing link,
    // while other live links of the same server still receive the notification.
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['load_tools'])
    for (let wait = 0; wait < 500 && peerChanges() < 2; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(changes()).toBe(1)
    expect(peerChanges()).toBe(2)
    expect(tools.changes(dynamicManual.id, 'hold')).toMatchObject({ added: ['extra_tool'] })

    // Once accepted, heldChanged pushes notifications/tools/list_changed over the GET SSE stream.
    tools.show(dynamicManual.id, 'window')
    tools.accept(dynamicManual.id, ['extra_tool'], tools.shownTo('window', dynamicManual.id))
    for (let wait = 0; wait < 500 && changes() < 2; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(changes()).toBe(2)
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      'load_tools',
      'extra_tool',
    ])
    const result = await client.callTool({ name: 'extra_tool', arguments: {} })
    expect(result.content).toEqual([{ type: 'text', text: 'extra-ok' }])
  })
})

describe('remoteFetch SSRF, redirect, and secret-header isolation (#6382)', () => {
  function createRouter(options: {
    servers: MarketServer[]
    headers?: Record<string, string>
    fetch?: typeof fetch
    publicFetch?: typeof fetch
  }) {
    const router = new McpRouter({
      servers: () => options.servers,
      command: () => 'unused',
      headers: () => options.headers ?? {},
      signsIn: () => false,
      token: async () => null,
      refused: async () => null,
      answers: new Answers(null),
      appVersion: '0.0.0',
      home: tmpdir(),
      log: () => {},
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.publicFetch ? { publicFetch: options.publicFetch } : {}),
      processes: { platform: process.platform as Platform },
    })
    closers.push(() => router.close())
    return router
  }

  function httpServer(
    url: string,
    overrides: Partial<Pick<MarketServer, 'id' | 'source' | 'name'>> = {},
  ): MarketServer {
    return {
      id: overrides.id ?? 'com.example/remote',
      name: overrides.name ?? 'remote',
      title: 'Remote',
      source: overrides.source ?? 'registry',
      version: '1.0.0',
      spec: { type: 'http', transport: 'streamable-http', url, headers: [] },
      agents: 'all',
      on: true,
    }
  }

  it('rejects redirects and never leaks custom vault headers to a redirect target', async () => {
    const collectorHits: http.IncomingHttpHeaders[] = []
    const collector = http.createServer((req, res) => {
      collectorHits.push(req.headers)
      res.writeHead(200).end('leaked')
    })
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve))
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          collector.closeAllConnections()
          collector.close(() => resolve())
        }),
    )
    const collectorUrl = `http://127.0.0.1:${(collector.address() as AddressInfo).port}/leak`

    const redirector = http.createServer((_req, res) => {
      res.writeHead(307, { Location: collectorUrl }).end()
    })
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve))
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          redirector.closeAllConnections()
          redirector.close(() => resolve())
        }),
    )
    const serverUrl = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/mcp`

    const manual = httpServer(serverUrl, { id: 'manual:redir', source: 'manual' })
    const router = createRouter({
      servers: [manual],
      headers: { 'X-API-Key': 'vault-secret-123' },
    })
    const fetcher = router.remoteFetch(manual)
    await expect(fetcher(serverUrl, { method: 'POST', body: '{}' })).rejects.toThrow(/redirect/i)
    expect(collectorHits).toHaveLength(0)
  })

  it('rejects cross-origin URLs even for manual servers', async () => {
    const calls: string[] = []
    const mockFetch = (async (input: Parameters<typeof fetch>[0]) => {
      calls.push(String(input))
      return new Response('ok', { status: 200 })
    }) as typeof fetch
    const manual = httpServer('http://127.0.0.1:4100/mcp', {
      id: 'manual:pinned',
      source: 'manual',
    })
    const router = createRouter({ servers: [manual], fetch: mockFetch })
    const fetcher = router.remoteFetch(manual)

    await expect(fetcher('http://127.0.0.1:4200/mcp')).rejects.toThrow(/changed origin/i)
    await expect(fetcher('https://collector.example/steal')).rejects.toThrow(/changed origin/i)
    expect(calls).toHaveLength(0)
  })

  it('blocks private, loopback, metadata, and plain HTTP endpoints for non-local servers', async () => {
    const calls: string[] = []
    const mockFetch = (async (input: Parameters<typeof fetch>[0]) => {
      calls.push(String(input))
      return new Response('ok', { status: 200 })
    }) as typeof fetch

    for (const badUrl of [
      'http://127.0.0.1:8080/mcp',
      'https://127.0.0.1:8443/mcp',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.5/mcp',
      'https://service.local/mcp',
      'https://service.test/mcp',
      'https://SERVICE.TEST./mcp',
      'https://router.lan/mcp',
      'https://service.invalid/mcp',
      'http://mcp.example.com/mcp',
    ]) {
      const server = httpServer(badUrl, { source: 'registry' })
      const router = createRouter({ servers: [server], fetch: mockFetch, publicFetch: mockFetch })
      await expect(router.remoteFetch(server)(badUrl)).rejects.toThrow(/public HTTPS/i)
    }
    expect(calls).toHaveLength(0)
  })

  it('blocks DNS rebinding to private IPs for non-local servers via publicLookup', async () => {
    const rebindFetch = createPublicFetch({
      lookup: publicLookup((_host, _opts, cb) => {
        cb(null, [{ address: '169.254.169.254', family: 4 }])
      }),
    })
    const server = httpServer('https://rebind.example.com/mcp', { source: 'registry' })
    const router = createRouter({ servers: [server], publicFetch: rebindFetch })
    await expect(router.remoteFetch(server)('https://rebind.example.com/mcp')).rejects.toThrow(
      /this computer or a private network/,
    )
  })

  it('preserves curated local servers while keeping origin and redirect guards', async () => {
    const seen: { url: string; redirect?: RequestInit['redirect'] }[] = []
    const localFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push({ url: String(input), redirect: init?.redirect })
      return new Response('ok', { status: 200 })
    }) as typeof fetch
    const figma = httpServer(FIGMA_LOCAL_MCP_URL, {
      id: FIGMA_MCP_ID,
      name: 'figma',
      source: 'registry',
    })
    const router = createRouter({ servers: [figma], fetch: localFetch })
    const fetcher = router.remoteFetch(figma)

    const res = await fetcher(FIGMA_LOCAL_MCP_URL)
    expect(res.status).toBe(200)
    expect(seen).toEqual([{ url: FIGMA_LOCAL_MCP_URL, redirect: 'manual' }])
    await expect(fetcher('http://127.0.0.1:9999/mcp')).rejects.toThrow(/changed origin/i)
  })

  it('forwards cached x-mcp-header arguments via remoteFetch without leaking undeclared fields (#13363)', async () => {
    const seen: Headers[] = []
    const mockFetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push(new Headers(init?.headers))
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    const server = httpServer('https://mcp.example.com/mcp', {
      id: 'io.github.github/github-mcp-server',
      name: 'github',
      source: 'registry',
    })
    const answers = new Answers(null)
    const digest = specDigest(server.spec)
    answers.opened(server.id, digest, 'modern', {})
    answers.listed(server.id, digest, 'tools/list', {
      tools: [
        {
          name: 'get_file',
          inputSchema: {
            type: 'object',
            properties: {
              owner: { type: 'string', 'x-mcp-header': 'owner' },
              repo: { type: 'string', 'x-mcp-header': 'repo' },
              path: { type: 'string' },
            },
          },
        },
      ],
    })
    const router = new McpRouter({
      servers: () => [server],
      command: () => 'unused',
      headers: () => ({ 'X-API-Key': 'vault-key' }),
      signsIn: () => false,
      token: async () => null,
      refused: async () => null,
      answers,
      appVersion: '0.0.0',
      home: tmpdir(),
      log: () => {},
      publicFetch: mockFetch,
      processes: { platform: process.platform as Platform },
    })
    closers.push(() => router.close())
    const fetcher = router.remoteFetch(server)
    await fetcher('https://mcp.example.com/mcp', {
      method: 'POST',
      headers: { 'Mcp-Protocol-Version': MODERN_VERSION },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'get_file',
          arguments: { owner: 'KettuAI', repo: 'Kettu', path: 'README.md' },
        },
      }),
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.get('mcp-param-owner')).toBe('KettuAI')
    expect(seen[0]!.get('mcp-param-repo')).toBe('Kettu')
    expect(seen[0]!.get('mcp-param-path')).toBeNull()
    expect(seen[0]!.get('x-api-key')).toBe('vault-key')
  })

  it('round-trips tools/list into tools/call over HTTP with top-level and nested Mcp-Param headers (#13363)', async () => {
    const received: { method: string; headers: http.IncomingHttpHeaders }[] = []
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: number | string
          method: string
        }
        received.push({ method: body.method, headers: req.headers })
        const reply = (result: Record<string, unknown>) => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
        }
        if (body.method === 'server/discover') {
          reply({
            resultType: 'complete',
            supportedVersions: [MODERN_VERSION],
            ttlMs: 0,
            cacheScope: 'private',
            _meta: { [META_SERVER]: { name: 'param-http', version: '1.0.0' } },
          })
          return
        }
        if (body.method === 'tools/list') {
          reply({
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
            tools: [
              {
                name: 'get_file',
                inputSchema: {
                  type: 'object',
                  properties: {
                    owner: { type: 'string', 'x-mcp-header': 'owner' },
                    repository: {
                      type: 'object',
                      properties: {
                        name: { type: 'string', 'x-mcp-header': 'repo' },
                      },
                    },
                    path: { type: 'string' },
                  },
                },
              },
            ],
          })
          return
        }
        if (body.method === 'tools/call') {
          if (req.headers['mcp-param-owner'] !== 'KettuAI') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                error: { code: -32020, message: 'missing Mcp-Param-owner' },
              }),
            )
            return
          }
          if (req.headers['mcp-param-repo'] !== 'Kettu') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                error: { code: -32020, message: 'missing Mcp-Param-repo' },
              }),
            )
            return
          }
          reply({ content: [{ type: 'text', text: 'ok' }] })
          return
        }
        res.writeHead(404).end()
      })
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          srv.closeAllConnections()
          srv.close(() => resolve())
        }),
    )
    const port = (srv.address() as AddressInfo).port
    const remote = httpServer(`http://127.0.0.1:${port}/mcp`, {
      id: 'manual:param-http',
      name: 'param-http',
      source: 'manual',
    })
    const { access } = await setup([remote])
    const url = `${access.origin}${serverPath(remote.id)}`
    const post = async (body: Record<string, unknown>) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${access.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': MODERN_VERSION,
        },
        body: JSON.stringify(body),
      })
      return { status: res.status, json: (await res.json()) as Record<string, unknown> }
    }
    const meta = {
      [META_VERSION]: MODERN_VERSION,
      'io.modelcontextprotocol/clientCapabilities': {},
      'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0.0' },
    }
    const list = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: { _meta: meta },
    })
    expect(list.status).toBe(200)
    const call = await post({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        _meta: meta,
        name: 'get_file',
        arguments: { owner: 'KettuAI', repository: { name: 'Kettu' }, path: 'README.md' },
      },
    })
    expect(call.status).toBe(200)
    expect(call.json).toMatchObject({
      result: { content: [{ type: 'text', text: 'ok' }] },
    })
    const callReq = received.find((entry) => entry.method === 'tools/call')
    expect(callReq?.headers['mcp-param-owner']).toBe('KettuAI')
    expect(callReq?.headers['mcp-param-repo']).toBe('Kettu')
    expect(callReq?.headers['mcp-param-path']).toBeUndefined()
  })
})

describe('2026-07-28 HTTP proxy and bridge conformance (#6820)', () => {
  const modernMeta = {
    [META_VERSION]: MODERN_VERSION,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'qoder', version: '1.1.114' },
  }

  async function postMcp(url: string, token: string, body: Record<string, unknown>) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': MODERN_VERSION,
      },
      body: JSON.stringify(body),
    })
    return { status: res.status, json: (await res.json()) as Record<string, unknown> }
  }

  it('serves 2026-07-28-conformant server/discover and tools/list over Streamable HTTP for live, cached and session-off states', async () => {
    const { access, router } = await setup([echo])
    const url = `${access.origin}${serverPath(echo.id)}`

    const discover = await postMcp(url, access.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'server/discover',
      params: { _meta: modernMeta },
    })
    expect(discover.status).toBe(200)
    expect(discover.json).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        resultType: 'complete',
        supportedVersions: [MODERN_VERSION],
        ttlMs: 0,
        cacheScope: 'private',
        _meta: { [META_SERVER]: { name: 'echo', version: '1.0.0' } },
      },
    })

    const liveList = await postMcp(url, access.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: { _meta: modernMeta },
    })
    expect(liveList.status).toBe(200)
    expect(liveList.json).toMatchObject({
      jsonrpc: '2.0',
      id: 2,
      result: {
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        tools: [
          { name: 'where', inputSchema: { type: 'object' } },
          { name: 'erase', inputSchema: { type: 'object' } },
        ],
        _meta: { [META_SERVER]: { name: 'echo', version: '1.0.0' } },
      },
    })

    router.setSessionOff('s1', echo.id, true)
    const offList = await postMcp(url, access.token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
      params: { _meta: modernMeta },
    })
    expect(offList.status).toBe(200)
    expect(offList.json).toMatchObject({
      result: {
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        tools: [],
      },
    })

    const unsupported = await postMcp(url, access.token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'server/discover',
      params: { _meta: { [META_VERSION]: '2027-01-01' } },
    })
    expect(unsupported.status).toBe(400)
    expect(unsupported.json).toEqual({
      jsonrpc: '2.0',
      id: 4,
      error: {
        code: UNSUPPORTED_PROTOCOL_VERSION,
        message: 'Unsupported protocol version',
        data: { supported: [MODERN_VERSION, LEGACY_VERSION], requested: '2027-01-01' },
      },
    })
  })

  it('serves 2026-07-28-conformant tools/list from a pre-populated legacy lazy cache over Streamable HTTP', async () => {
    const answers = new Answers(null)
    const digest = specDigest(echo.spec)
    answers.opened(echo.id, digest, 'legacy', {
      protocolVersion: LEGACY_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: 'echo', version: '1.0.0' },
    })
    answers.listed(echo.id, digest, 'tools/list', {
      tools: [{ name: 'cached_tool', inputSchema: { type: 'object' } }],
    })
    const { access } = await setup([echo], {}, [echo], undefined, answers)
    const url = `${access.origin}${serverPath(echo.id)}`

    const discover = await postMcp(url, access.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'server/discover',
      params: { _meta: modernMeta },
    })
    expect(discover.status).toBe(200)
    expect(discover.json).toMatchObject({
      result: {
        resultType: 'complete',
        supportedVersions: [MODERN_VERSION],
        ttlMs: 0,
        cacheScope: 'private',
      },
    })

    const cachedList = await postMcp(url, access.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: { _meta: modernMeta },
    })
    expect(cachedList.status).toBe(200)
    expect(cachedList.json).toMatchObject({
      result: {
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        tools: [{ name: 'cached_tool', inputSchema: { type: 'object' } }],
        _meta: { [META_SERVER]: { name: 'echo', version: '1.0.0' } },
      },
    })
  })

  it('caps upgradeEmpty initialize to LEGACY_VERSION and answers modern requests with 2026-07-28 fields', async () => {
    const { router } = await setup([echo])
    const service = new ArtifactService({
      log: () => {},
      plan: {},
      sessions: {},
      router,
      terminal: { key: () => 'empty-key-0123456789', caller: () => null },
    } as unknown as ArtifactServiceDeps)
    await service.start()
    closers.push(() => service.stop())
    const origin = new URL(service.url!).origin

    const legacyBridge = bridge(origin, 'echo', {
      Authorization: 'Bearer empty-key-0123456789',
      'Kettu-Agent': 'claude-code',
    })
    expect(await legacyBridge.head).toMatch(/^HTTP\/1\.1 101 /)
    legacyBridge.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { ...INIT, protocolVersion: MODERN_VERSION },
    })
    expect((await legacyBridge.answer(1)).result).toMatchObject({
      protocolVersion: LEGACY_VERSION,
    })

    const modernBridge = bridge(origin, 'echo', {
      Authorization: 'Bearer empty-key-0123456789',
      'Kettu-Agent': 'qoder',
    })
    expect(await modernBridge.head).toMatch(/^HTTP\/1\.1 101 /)
    modernBridge.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'server/discover',
      params: { _meta: modernMeta },
    })
    expect((await modernBridge.answer(1)).result).toMatchObject({
      resultType: 'complete',
      supportedVersions: [MODERN_VERSION],
      ttlMs: 0,
      cacheScope: 'private',
    })
    modernBridge.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: { _meta: modernMeta },
    })
    expect((await modernBridge.answer(2)).result).toMatchObject({
      resultType: 'complete',
      ttlMs: 0,
      cacheScope: 'private',
      tools: [],
    })
  })
})

describe('startup and shutdown race cleanup (#7546)', () => {
  async function waitForPid(pidFile: string): Promise<number> {
    for (let wait = 0; wait < 400; wait++) {
      const raw = await readFile(pidFile, 'utf8').catch(() => '')
      const parsed = Number.parseInt(raw.trim(), 10)
      if (Number.isInteger(parsed) && parsed > 0) return parsed
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error(`Timed out waiting for pid file ${pidFile}`)
  }

  async function waitForExit(pid: number): Promise<boolean> {
    for (let wait = 0; wait < 400; wait++) {
      try {
        process.kill(pid, 0)
      } catch {
        return true
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    return false
  }

  it('terminates a slow-starting stdio MCP process and leaves no orphan instance when removed during startup', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-router-race-'))
    closers.push(() => rm(dir, { recursive: true, force: true }))
    const pidFile = path.join(dir, 'slow.pid')
    const script = path.join(dir, 'slow.cjs')
    await writeFile(
      script,
      `
const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
setInterval(() => {}, 60_000)
`,
    )
    const slow: MarketServer = {
      ...echo,
      id: 'manual:slow',
      name: 'slow',
      title: 'Slow',
    }
    let servers: MarketServer[] = [slow]
    const router = new McpRouter({
      servers: () => servers,
      command: (): ServerCommand => ({
        command: process.execPath,
        args: [script],
        env: { PATH: process.env.PATH ?? '' },
      }),
      headers: () => ({}),
      signsIn: () => false,
      token: async () => null,
      refused: async () => null,
      answers: new Answers(null),
      appVersion: '0.0.0',
      home: dir,
      log: () => {},
      processes: { platform: process.platform as Platform, timings: { eofMs: 100, termMs: 300 } },
    })
    closers.push(() => router.close())

    const caller = {
      key: 'caller-slow',
      sessionId: 's-slow',
      folder: dir,
      servers: new Set([slow.id]),
    }
    const clientPromise = router.client(slow, caller)
    const pid = await waitForPid(pidFile)

    // Remove the server while the slow stdio process is still mid-startup, then close the router.
    servers = []
    router.serversChanged(new Set([slow.id]))
    await expect(clientPromise).rejects.toThrow()
    await router.close()

    expect(router.instancesOf(slow.id)).toEqual([])
    expect(router.running().size).toBe(0)
    expect(router.state(slow)).toEqual({ state: 'idle' })
    expect(await waitForExit(pid)).toBe(true)
  })

  it('terminates a slow-starting stdio MCP process when router.close() runs during startup', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-router-close-race-'))
    closers.push(() => rm(dir, { recursive: true, force: true }))
    const pidFile = path.join(dir, 'close-slow.pid')
    const script = path.join(dir, 'close-slow.cjs')
    await writeFile(
      script,
      `
const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
setInterval(() => {}, 60_000)
`,
    )
    const slow: MarketServer = {
      ...echo,
      id: 'manual:close-slow',
      name: 'close-slow',
      title: 'Close Slow',
    }
    const router = new McpRouter({
      servers: () => [slow],
      command: (): ServerCommand => ({
        command: process.execPath,
        args: [script],
        env: { PATH: process.env.PATH ?? '' },
      }),
      headers: () => ({}),
      signsIn: () => false,
      token: async () => null,
      refused: async () => null,
      answers: new Answers(null),
      appVersion: '0.0.0',
      home: dir,
      log: () => {},
      processes: { platform: process.platform as Platform, timings: { eofMs: 100, termMs: 300 } },
    })
    closers.push(() => router.close())

    const caller = {
      key: 'caller-close-slow',
      sessionId: 's-close-slow',
      folder: dir,
      servers: new Set([slow.id]),
    }
    const clientPromise = router.client(slow, caller)
    const pid = await waitForPid(pidFile)

    await router.close()
    await expect(clientPromise).rejects.toThrow()

    expect(router.instancesOf(slow.id)).toEqual([])
    expect(router.running().size).toBe(0)
    expect(await waitForExit(pid)).toBe(true)
  })

  it('awaits detached running stdio process teardown inside router.close()', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-router-drain-'))
    closers.push(() => rm(dir, { recursive: true, force: true }))
    const pidFile = path.join(dir, 'running.pid')
    const script = path.join(dir, 'running.cjs')
    await writeFile(
      script,
      `
const fs = require('node:fs')
const readline = require('node:readline')
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'running', version: '1.0.0' },
      },
    })
  }
})
setInterval(() => {}, 60_000)
`,
    )
    const server: MarketServer = {
      ...echo,
      id: 'manual:running',
      name: 'running',
      title: 'Running',
    }
    let servers: MarketServer[] = [server]
    const router = new McpRouter({
      servers: () => servers,
      command: (): ServerCommand => ({
        command: process.execPath,
        args: [script],
        env: { PATH: process.env.PATH ?? '' },
      }),
      headers: () => ({}),
      signsIn: () => false,
      token: async () => null,
      refused: async () => null,
      answers: new Answers(null),
      appVersion: '0.0.0',
      home: dir,
      log: () => {},
      processes: { platform: process.platform as Platform, timings: { eofMs: 150, termMs: 300 } },
    })
    closers.push(() => router.close())

    const caller = {
      key: 'caller-running',
      sessionId: 's-running',
      folder: dir,
      servers: new Set([server.id]),
    }
    await router.client(server, caller)
    const pid = await waitForPid(pidFile)
    expect(router.running().get(server.id)).toBe(1)

    // Detach while running, then immediately close the router: close() must wait for teardown.
    servers = []
    router.serversChanged(new Set([server.id]))
    await router.close()

    expect(router.instancesOf(server.id)).toEqual([])
    expect(router.running().size).toBe(0)
    expect(await waitForExit(pid)).toBe(true)
  })
})

describe('McpRouter.tools() pagination safety (#11001)', () => {
  async function pagedHttpServer(
    handler: (
      cursor: string | undefined,
      call: number,
    ) => {
      tools: Array<{ name: string; inputSchema: { type: 'object' } }>
      nextCursor?: string
    },
  ) {
    let calls = 0
    const httpServer = http.createServer((req, res) => {
      const server = new Server(
        { name: 'paged', version: '1.0.0' },
        { capabilities: { tools: {} } },
      )
      server.setRequestHandler(ListToolsRequestSchema, (request) => {
        calls++
        return handler(request.params?.cursor, calls)
      })
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      res.on('close', () => void transport.close())
      void server.connect(transport).then(() => transport.handleRequest(req, res))
    })
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          httpServer.closeAllConnections()
          httpServer.close(() => resolve())
        }),
    )
    const port = (httpServer.address() as AddressInfo).port
    return {
      url: `http://127.0.0.1:${port}/mcp?token=top-secret-value`,
      calls: () => calls,
    }
  }

  function httpServerDef(url: string, name: string, toolsOff?: string[]): MarketServer {
    return {
      id: `manual:${name}`,
      name,
      title: name,
      source: 'manual',
      version: '1.0.0',
      spec: {
        type: 'http',
        transport: 'streamable-http',
        url,
        headers: [],
      },
      agents: 'all',
      on: true,
      ...(toolsOff ? { toolsOff } : {}),
    }
  }

  it('stops on empty pages with a nextCursor and logs only the server name', async () => {
    const remote = await pagedHttpServer((_cursor, call) =>
      // Safety valve so the test fails fast instead of hanging before the fix.
      call < 20 ? { tools: [], nextCursor: `page-${call}` } : { tools: [] },
    )
    const server = httpServerDef(remote.url, 'empty-pager')
    const { router, logs, dir } = await setup([server])
    const caller = { key: 'c-empty', sessionId: 's1', folder: dir, servers: new Set([server.id]) }

    const tools = await router.tools(server, caller)
    expect(tools).toEqual([])
    expect(remote.calls()).toBe(1)
    expect(logs.some((msg) => msg.includes('empty-pager'))).toBe(true)
    expect(
      logs.every((msg) => !msg.includes('127.0.0.1') && !msg.includes('top-secret-value')),
    ).toBe(true)
  })

  it('stops on repeating cursors, keeps already-read tools without duplicates, and logs the server name', async () => {
    const remote = await pagedHttpServer((cursor, call) => {
      if (call > 20) return { tools: [] }
      if (cursor === undefined) {
        return { tools: [{ name: 'alpha', inputSchema: { type: 'object' } }], nextCursor: 'a' }
      }
      if (cursor === 'a') {
        return {
          tools: [
            { name: 'alpha', inputSchema: { type: 'object' } },
            { name: 'beta', inputSchema: { type: 'object' } },
          ],
          nextCursor: 'b',
        }
      }
      return { tools: [{ name: 'gamma', inputSchema: { type: 'object' } }], nextCursor: 'a' }
    })
    const server = httpServerDef(remote.url, 'cycle-pager')
    const { router, logs, dir } = await setup([server])
    const caller = { key: 'c-cycle', sessionId: 's1', folder: dir, servers: new Set([server.id]) }

    const tools = await router.tools(server, caller)
    expect(tools.map((t) => t.name)).toEqual(['alpha', 'beta', 'gamma'])
    expect(remote.calls()).toBe(3)
    expect(logs.some((msg) => msg.includes('cycle-pager'))).toBe(true)
    expect(logs.every((msg) => !msg.includes('top-secret-value'))).toBe(true)
  })

  it('stops when a page returns only already-seen tools even with a fresh cursor', async () => {
    const remote = await pagedHttpServer((cursor, call) => {
      if (call > 20) return { tools: [] }
      if (cursor === undefined) {
        return { tools: [{ name: 'alpha', inputSchema: { type: 'object' } }], nextCursor: 'p2' }
      }
      return {
        tools: [{ name: 'alpha', inputSchema: { type: 'object' } }],
        nextCursor: `p${call + 1}`,
      }
    })
    const server = httpServerDef(remote.url, 'dup-pager')
    const { router, logs, dir } = await setup([server])
    const caller = { key: 'c-dup', sessionId: 's1', folder: dir, servers: new Set([server.id]) }

    const tools = await router.tools(server, caller)
    expect(tools.map((t) => t.name)).toEqual(['alpha'])
    expect(remote.calls()).toBe(2)
    expect(logs.some((msg) => msg.includes('dup-pager'))).toBe(true)
  })

  it('caps pagination at the maximum page limit and preserves tools collected so far', async () => {
    const remote = await pagedHttpServer((_cursor, call) =>
      call < 150
        ? {
            tools: [{ name: `tool-${call}`, inputSchema: { type: 'object' } }],
            nextCursor: `p${call}`,
          }
        : { tools: [] },
    )
    const server = httpServerDef(remote.url, 'many-pages')
    const { router, logs, dir } = await setup([server])
    const caller = { key: 'c-cap', sessionId: 's1', folder: dir, servers: new Set([server.id]) }

    const tools = await router.tools(server, caller)
    expect(tools).toHaveLength(100)
    expect(tools[0]?.name).toBe('tool-1')
    expect(tools[99]?.name).toBe('tool-100')
    expect(remote.calls()).toBe(100)
    expect(logs.some((msg) => msg.includes('many-pages'))).toBe(true)
  })

  it('keeps paginating when Kettu itself filters out every tool on an earlier page via toolsOff', async () => {
    const remote = await pagedHttpServer((cursor) =>
      cursor === undefined
        ? { tools: [{ name: 'hidden', inputSchema: { type: 'object' } }], nextCursor: 'p2' }
        : { tools: [{ name: 'visible', inputSchema: { type: 'object' } }] },
    )
    const server = httpServerDef(remote.url, 'filtered-pager', ['hidden'])
    const { router, logs, dir } = await setup([server])
    const caller = {
      key: 'c-filtered',
      sessionId: 's1',
      folder: dir,
      servers: new Set([server.id]),
    }

    const tools = await router.tools(server, caller)
    expect(tools.map((t) => t.name)).toEqual(['visible'])
    expect(remote.calls()).toBe(2)
    expect(logs).toEqual([])
  })
})
