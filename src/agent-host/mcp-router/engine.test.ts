import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { Answers } from './answers'
import { Instance, Link, type LinkPolicy, type Sharing } from './engine'
import {
  LEGACY_VERSION,
  META_CAPABILITIES,
  META_CLIENT,
  META_LOG_LEVEL,
  META_SERVER,
  META_VERSION,
  MODERN_VERSION,
  UNSUPPORTED_PROTOCOL_VERSION,
  type Message,
  type Request,
} from './jsonrpc'

type Handler = (message: Message, server: FakeServer) => void

/** The server end: what the instance sent, and a handler that answers it. */
class FakeServer implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  readonly seen: Message[] = []
  readonly protocolVersions: string[] = []
  closed = false
  constructor(private readonly handler: Handler) {}
  async start(): Promise<void> {}
  setProtocolVersion(version: string): void {
    this.protocolVersions.push(version)
  }
  async send(message: JSONRPCMessage): Promise<void> {
    this.seen.push(message as Message)
    queueMicrotask(() => this.handler(message as Message, this))
  }
  emit(message: Message): void {
    this.onmessage?.(message as JSONRPCMessage)
  }
  async close(): Promise<void> {
    this.closed = true
    this.onclose?.()
  }
  requests(method: string): Request[] {
    return this.seen.filter((m): m is Request => 'method' in m && m.method === method && 'id' in m)
  }
}

/** The agent end: what it was sent. */
class FakeClient implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  readonly got: Message[] = []
  async start(): Promise<void> {}
  async send(message: JSONRPCMessage): Promise<void> {
    this.got.push(message as Message)
  }
  async close(): Promise<void> {}
  deliver(message: Message): void {
    this.onmessage?.(message as JSONRPCMessage)
  }
  answer(id: string | number): Message | undefined {
    return this.got.find((m) => 'id' in m && m.id === id && !('method' in m))
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

/** A server of the old protocol: initialize, tools, and whatever `extra` answers. */
function legacyServer(extra?: (message: Message, server: FakeServer) => boolean): Handler {
  return (message, server) => {
    if (extra?.(message, server)) return
    if (!('id' in message) || !('method' in message)) return
    const reply = (result: Record<string, unknown>) =>
      server.emit({ jsonrpc: '2.0', id: message.id, result })
    switch (message.method) {
      case 'initialize':
        return reply({
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'fake', version: '1' },
        })
      case 'tools/list':
        return reply({ tools: [{ name: 'live', inputSchema: { type: 'object' } }] })
      case 'tools/call':
        return reply({
          content: [{ type: 'text', text: `called ${String(message.params?.name)}` }],
        })
      default:
        server.emit({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: 'Method not found' },
        })
    }
  }
}

const SPEC = 'a'.repeat(32)
const instances: Instance[] = []
afterEach(async () => {
  await Promise.all(instances.splice(0).map((instance) => instance.stop('removed')))
  vi.useRealTimers()
})

function setup(options: {
  handler: Handler
  sharing?: Sharing
  answers?: Answers
  idleMs?: number | null
  startMs?: number
  stderr?: string
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}) {
  const answers = options.answers ?? new Answers(null)
  const opened: FakeServer[] = []
  const instance = new Instance({
    serverId: 'srv',
    serverName: 'fake',
    spec: SPEC,
    sharing: options.sharing ?? 'session',
    lazy: true,
    idleMs: options.idleMs ?? null,
    startMs: options.startMs ?? 2000,
    open: async () => {
      const server = new FakeServer(options.handler)
      opened.push(server)
      return { transport: server, stderr: () => options.stderr ?? '' }
    },
    answers,
    client: { name: 'kettu', version: '0.0.0' },
    log: options.log ?? (() => {}),
    ended: () => {},
  })
  instances.push(instance)
  const link = (policy?: LinkPolicy) => {
    const client = new FakeClient()
    return { client, link: new Link(instance, client, () => {}, policy) }
  }
  return { instance, opened, answers, link }
}

const initialize = (id: number | string = 1): Message => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: { elicitation: {} },
    clientInfo: { name: 'claude-code', version: '2.1' },
  },
})
const call = (
  id: number | string,
  name = 'live',
  extra: Record<string, unknown> = {},
): Message => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: {}, ...extra },
})

describe('a command that waits for its first call', () => {
  it('opens and lists from its last answers, and starts only for a real call', async () => {
    const answers = new Answers(null)
    answers.opened('srv', SPEC, 'legacy', {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'fake', version: '1' },
    })
    answers.listed('srv', SPEC, 'tools/list', { tools: [{ name: 'kept' }] })
    const { opened, link } = setup({ handler: legacyServer(), answers })
    const { client } = link()
    client.deliver(initialize())
    client.deliver({ jsonrpc: '2.0', method: 'notifications/initialized' })
    client.deliver({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    await settle()
    expect(opened).toHaveLength(0)
    expect(client.answer(1)).toMatchObject({ result: { protocolVersion: '2025-06-18' } })
    expect(client.answer(2)).toMatchObject({ result: { tools: [{ name: 'kept' }] } })
    client.deliver(call(3))
    await settle()
    expect(opened).toHaveLength(1)
    const [init] = opened[0]!.requests('initialize')
    // The process opens as the agent asked to, with its own name and capabilities.
    expect(init!.params).toMatchObject({
      protocolVersion: '2025-11-25',
      capabilities: { elicitation: {} },
      clientInfo: { name: 'claude-code' },
    })
    expect(
      opened[0]!.seen.some((m) => 'method' in m && m.method === 'notifications/initialized'),
    ).toBe(true)
    expect(client.answer(3)).toMatchObject({ result: { content: [{ text: 'called live' }] } })
  })

  it('starts at once when it has never answered, and keeps what it answers', async () => {
    const { opened, answers, link } = setup({ handler: legacyServer() })
    const { client } = link()
    client.deliver(initialize())
    await settle()
    expect(opened).toHaveLength(1)
    client.deliver({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    await settle()
    expect(answers.get('srv', SPEC)?.lists['tools/list']).toEqual({
      tools: [{ name: 'live', inputSchema: { type: 'object' } }],
    })
    expect(answers.get('srv', 'b'.repeat(32))).toBeNull()
  })

  it('stops when idle and starts again on the next call', async () => {
    const { opened, link } = setup({ handler: legacyServer(), idleMs: 30 })
    const { client } = link()
    client.deliver(initialize())
    await settle()
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(opened[0]!.closed).toBe(true)
    client.deliver(call(5))
    await settle()
    expect(opened).toHaveLength(2)
    expect(client.answer(5)).toMatchObject({ result: { content: [{ text: 'called live' }] } })
  })

  it('answers what was waiting with the last stderr line when the process exits', async () => {
    const { opened, link } = setup({
      handler: legacyServer((message, server) => {
        if ('method' in message && message.method === 'tools/call') {
          void server.close()
          return true
        }
        return false
      }),
      stderr: 'warming up\nError: DATABASE_URI is not set\n',
    })
    const { client } = link()
    client.deliver(initialize())
    client.deliver(call(7))
    await settle()
    expect(client.answer(7)).toMatchObject({
      error: { message: 'The server exited: Error: DATABASE_URI is not set' },
    })
    expect(opened).toHaveLength(1)
  })
})

describe('ids and requests between links', () => {
  it('renumbers every request, so two links with the same ids get their own answers', async () => {
    const { opened, link } = setup({ handler: legacyServer(), sharing: 'folder' })
    const a = link()
    const b = link()
    a.client.deliver(initialize())
    b.client.deliver(initialize())
    a.client.deliver(call(9, 'first'))
    b.client.deliver(call(9, 'second'))
    await settle()
    expect(a.client.answer(9)).toMatchObject({ result: { content: [{ text: 'called first' }] } })
    expect(b.client.answer(9)).toMatchObject({ result: { content: [{ text: 'called second' }] } })
    const ids = opened[0]!.requests('tools/call').map((request) => request.id)
    expect(new Set(ids).size).toBe(2)
    // A shared process opens as Kettu, never as one session's agent.
    expect(opened[0]!.requests('initialize')[0]!.params).toMatchObject({
      clientInfo: { name: 'kettu' },
      capabilities: {},
    })
  })

  it('gives each link its own progress back under the token it chose', async () => {
    const { link } = setup({
      handler: legacyServer((message, server) => {
        if (!('method' in message) || message.method !== 'tools/call' || !('id' in message)) {
          return false
        }
        const token = (message.params?._meta as { progressToken: string }).progressToken
        server.emit({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken: token, progress: 1 },
        })
        server.emit({ jsonrpc: '2.0', id: message.id, result: { content: [] } })
        return true
      }),
    })
    const { client } = link()
    client.deliver(initialize())
    client.deliver(call(4, 'live', { _meta: { progressToken: 'mine' } }))
    await settle()
    expect(client.got).toContainEqual({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 'mine', progress: 1 },
    })
  })

  it("passes a server's request to the one link that waits on it, and refuses it when unclear", async () => {
    let pending: (() => void) | null = null
    const { opened, link } = setup({
      sharing: 'all',
      handler: legacyServer((message, server) => {
        if ('method' in message && message.method === 'tools/call' && 'id' in message) {
          pending = () => server.emit({ jsonrpc: '2.0', id: message.id, result: { content: [] } })
          server.emit({
            jsonrpc: '2.0',
            id: 'srv-ask',
            method: 'elicitation/create',
            params: { message: 'Which one?' },
          })
          return true
        }
        return false
      }),
    })
    const a = link()
    const b = link()
    a.client.deliver(initialize())
    b.client.deliver(initialize())
    a.client.deliver(call(10))
    await settle()
    const ask = a.client.got.find((m) => 'method' in m && m.method === 'elicitation/create')
    expect(ask).toBeDefined()
    expect(b.client.got.some((m) => 'method' in m && m.method === 'elicitation/create')).toBe(false)
    a.client.deliver({
      jsonrpc: '2.0',
      id: (ask as Request).id,
      result: { action: 'accept', content: { pick: 'a' } },
    })
    await settle()
    expect(opened[0]!.seen).toContainEqual({
      jsonrpc: '2.0',
      id: 'srv-ask',
      result: { action: 'accept', content: { pick: 'a' } },
    })
    pending!()
    // Two links waiting: the server's request belongs to neither for sure.
    a.client.deliver(call(2))
    b.client.deliver(call(2))
    await settle()
    expect(opened[0]!.seen.some((m) => 'error' in m && m.id === 'srv-ask')).toBe(true)
    const asks = (client: FakeClient) =>
      client.got.filter((m) => 'method' in m && m.method === 'elicitation/create').length
    expect([asks(a.client), asks(b.client)]).toEqual([1, 0])
  })

  it('keeps a shared process to what it offers, answering the rest itself', async () => {
    const { opened, link } = setup({ handler: legacyServer(), sharing: 'all' })
    const { client } = link()
    client.deliver(initialize())
    client.deliver({
      jsonrpc: '2.0',
      id: 2,
      method: 'logging/setLevel',
      params: { level: 'debug' },
    })
    client.deliver({ jsonrpc: '2.0', id: 3, method: 'sampling/createMessage' })
    client.deliver({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' })
    await settle()
    expect(client.answer(2)).toMatchObject({ result: {} })
    expect(client.answer(3)).toMatchObject({ error: { code: -32601 } })
    const sent = opened[0]!.seen.map((m) => ('method' in m ? m.method : null))
    expect(sent).not.toContain('logging/setLevel')
    expect(sent).not.toContain('notifications/roots/list_changed')
  })
})

describe('the two eras of the protocol', () => {
  /** A server of the stateless protocol only, which asks for input once before it answers. */
  const modernServer: Handler = (message, server) => {
    if (!('id' in message) || !('method' in message)) return
    const reply = (result: Record<string, unknown>) =>
      server.emit({ jsonrpc: '2.0', id: message.id, result })
    if (message.method === 'initialize') {
      server.emit({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: -32022,
          message: 'Unsupported protocol version',
          data: { supported: [MODERN_VERSION] },
        },
      })
      return
    }
    if (message.method === 'server/discover') {
      return reply({
        resultType: 'complete',
        supportedVersions: [MODERN_VERSION],
        capabilities: { tools: {} },
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'new', version: '2' } },
      })
    }
    if (message.method === 'tools/call') {
      if (message.params?.inputResponses === undefined) {
        return reply({
          resultType: 'input_required',
          inputRequests: {
            login: { method: 'elicitation/create', params: { message: 'Your name?' } },
          },
          requestState: 'sealed',
        })
      }
      return reply({ resultType: 'complete', content: [{ type: 'text', text: 'hello' }] })
    }
  }

  it('lets an old agent use a server of the stateless protocol, input requests included', async () => {
    const { opened, link } = setup({ handler: modernServer })
    const { client } = link()
    client.deliver(initialize())
    await settle()
    expect(client.answer(1)).toMatchObject({
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'new', version: '2' },
      },
    })
    client.deliver(call(2))
    await settle()
    const ask = client.got.find((m) => 'method' in m && m.method === 'elicitation/create')
    expect(ask).toMatchObject({ params: { message: 'Your name?' } })
    client.deliver({
      jsonrpc: '2.0',
      id: (ask as Request).id,
      result: { action: 'accept', content: { name: 'octo' } },
    })
    await settle()
    const [first, retry] = opened[0]!.requests('tools/call')
    expect(first!.params?._meta).toMatchObject({
      [META_VERSION]: MODERN_VERSION,
      [META_CAPABILITIES]: { elicitation: {} },
      [META_CLIENT]: { name: 'claude-code' },
    })
    expect(retry!.params).toMatchObject({
      inputResponses: { login: { action: 'accept', content: { name: 'octo' } } },
      requestState: 'sealed',
    })
    expect(retry!.id).not.toBe(first!.id)
    expect(client.answer(2)).toMatchObject({ result: { content: [{ text: 'hello' }] } })
  })

  it('lets a new agent discover and call a server of the old protocol', async () => {
    const { opened, link } = setup({ handler: legacyServer() })
    const { client } = link()
    const meta = {
      [META_VERSION]: MODERN_VERSION,
      [META_CAPABILITIES]: { elicitation: {} },
      [META_CLIENT]: { name: 'new-agent', version: '1' },
    }
    client.deliver({ jsonrpc: '2.0', id: 'd', method: 'server/discover', params: { _meta: meta } })
    await settle()
    // It tried the stateless protocol first, as the agent speaks it, then opened the old way.
    expect(opened[0]!.requests('server/discover')).toHaveLength(1)
    expect(opened[0]!.requests('initialize')[0]!.params).toMatchObject({
      clientInfo: { name: 'new-agent' },
      capabilities: { elicitation: {} },
    })
    expect(client.answer('d')).toMatchObject({
      result: {
        resultType: 'complete',
        supportedVersions: [MODERN_VERSION],
        capabilities: { tools: { listChanged: true } },
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fake' } },
      },
    })
    client.deliver(call('c', 'live', { _meta: meta }))
    await settle()
    expect(client.answer('c')).toMatchObject({
      result: {
        content: [{ text: 'called live' }],
        resultType: 'complete',
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fake' } },
      },
    })
    // Modern per-request envelope keys must be stripped before forwarding to a legacy upstream.
    expect(opened[0]!.requests('tools/call')[0]!.params?._meta).toBeUndefined()
  })

  /**
   * Simulates a dual-era stdio server whose first request permanently locks the connection era:
   * a modern-enveloped request locks 2026-07-28 and rejects later `initialize` with -32022; an
   * `initialize` locks the legacy handshake era and rejects later modern-enveloped requests.
   */
  function dualEraServer(
    options: {
      delayMs?: number
      failFirstDiscover?: boolean
      onQueued?: (server: FakeServer, flush: () => void) => void
    } = {},
  ): { handler: Handler; flush: () => void; era: () => 'legacy' | 'modern' | null } {
    let locked: 'legacy' | 'modern' | null = null
    let failedDiscover = false
    let ready = options.delayMs === undefined && options.onQueued === undefined
    const queue: Array<{ message: Message; server: FakeServer }> = []
    const processOne = (message: Message, server: FakeServer): void => {
      if (!('id' in message) || !('method' in message)) return
      const meta = (message.params?._meta ?? {}) as Record<string, unknown>
      const hasEnvelope = META_VERSION in meta
      if (locked === null) {
        locked = message.method !== 'initialize' && hasEnvelope ? 'modern' : 'legacy'
      }
      const reply = (result: Record<string, unknown>) =>
        server.emit({ jsonrpc: '2.0', id: message.id, result })
      if (locked === 'modern') {
        if (message.method === 'initialize') {
          server.emit({
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: -32022,
              message:
                'connection is serving the 2026-07-28 protocol; the initialize handshake is not accepted',
              data: { supported: [MODERN_VERSION], requested: message.params?.protocolVersion },
            },
          })
          return
        }
        if (message.method === 'server/discover') {
          if (options.failFirstDiscover && !failedDiscover) {
            failedDiscover = true
            server.emit({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32000, message: 'Temporary discover failure' },
            })
            return
          }
          return reply({
            resultType: 'complete',
            supportedVersions: [MODERN_VERSION],
            capabilities: { tools: {} },
            _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'dual', version: '2.3' } },
          })
        }
        if (message.method === 'tools/call') {
          return reply({
            resultType: 'complete',
            content: [{ type: 'text', text: `modern ${String(message.params?.name)}` }],
          })
        }
      } else {
        if (message.method !== 'initialize' && hasEnvelope) {
          server.emit({
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: -32600,
              message:
                'this connection serves the handshake protocol era; requests carrying the 2026-07-28 envelope are not accepted on it',
            },
          })
          return
        }
        if (message.method === 'initialize') {
          return reply({
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'dual', version: '2.3' },
          })
        }
        if (message.method === 'tools/call') {
          return reply({
            content: [{ type: 'text', text: `legacy ${String(message.params?.name)}` }],
          })
        }
      }
      server.emit({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: 'Method not found' },
      })
    }
    const flush = (): void => {
      if (ready) return
      ready = true
      for (const item of queue.splice(0)) processOne(item.message, item.server)
    }
    let scheduled = false
    const handler: Handler = (message, server) => {
      if (!ready) {
        queue.push({ message, server })
        if (options.delayMs !== undefined && !scheduled) {
          scheduled = true
          setTimeout(flush, options.delayMs)
        }
        options.onQueued?.(server, flush)
        return
      }
      processOne(message, server)
    }
    return { handler, flush, era: () => locked }
  }

  it('keeps slow dual-era servers in 2026-07-28 mode when initialize is pipelined after probe wait', async () => {
    vi.useFakeTimers()
    const answers = new Answers(null)
    // Simulate cached tools from a previous legacy session so tools/call triggers cold start.
    answers.opened('srv', SPEC, 'legacy', {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'dual', version: '2.3' },
    })
    answers.listed('srv', SPEC, 'tools/list', {
      tools: [{ name: 'search_notes', inputSchema: { type: 'object' } }],
    })
    const dual = dualEraServer({
      onQueued: (server, flush) => {
        // Boot completes only after Kettu has sent both server/discover and fallback initialize.
        if (server.requests('initialize').length === 1) flush()
      },
    })
    const { opened, link } = setup({ handler: dual.handler, answers, startMs: 30_000 })
    const { client } = link()
    const meta = {
      [META_VERSION]: MODERN_VERSION,
      [META_CAPABILITIES]: {},
      [META_CLIENT]: { name: 'modern-agent', version: '1' },
    }
    client.deliver(call('c1', 'search_notes', { _meta: meta }))
    await vi.advanceTimersByTimeAsync(5_100)
    expect(opened).toHaveLength(1)
    expect(dual.era()).toBe('modern')
    expect(opened[0]!.requests('server/discover')).toHaveLength(1)
    expect(opened[0]!.requests('initialize')).toHaveLength(1)
    // HTTP protocol version was cleared for fallback initialize, then restored on modern accept.
    expect(opened[0]!.protocolVersions).toEqual([MODERN_VERSION, '', MODERN_VERSION])
    expect(client.answer('c1')).toMatchObject({
      result: { content: [{ text: 'modern search_notes' }] },
    })
    expect(answers.get('srv', SPEC)?.era).toBe('modern')
  })

  it('recovers into 2026-07-28 mode when fallback initialize receives -32022 after a failed discover', async () => {
    const dual = dualEraServer({ failFirstDiscover: true })
    const { opened, link } = setup({ handler: dual.handler })
    const { client } = link()
    const meta = {
      [META_VERSION]: MODERN_VERSION,
      [META_CAPABILITIES]: {},
      [META_CLIENT]: { name: 'modern-agent', version: '1' },
    }
    client.deliver(call('c2', 'read_note', { _meta: meta }))
    await settle()
    expect(dual.era()).toBe('modern')
    expect(opened[0]!.requests('server/discover')).toHaveLength(2)
    expect(opened[0]!.requests('initialize')).toHaveLength(1)
    expect(client.answer('c2')).toMatchObject({
      result: { content: [{ text: 'modern read_note' }] },
    })
  })

  it('opens a server that turned the new protocol down in the old one, and asks again a day later', async () => {
    let now = 1_000
    const answers = new Answers(null, () => now)
    const tries = async (): Promise<number> => {
      const { opened, link } = setup({ handler: legacyServer(), answers })
      const { client } = link()
      client.deliver(call('c1', 'live', { _meta: { [META_VERSION]: MODERN_VERSION } }))
      await settle()
      expect(client.answer('c1')).toMatchObject({ result: { content: [{ text: 'called live' }] } })
      return opened[0]!.requests('server/discover').length
    }
    expect(await tries()).toBe(1)
    expect(await tries()).toBe(0)
    now += 24 * 60 * 60 * 1000
    expect(await tries()).toBe(1)
  })

  it('falls back to legacy and strips modern _meta when a slow legacy server ignores server/discover', async () => {
    vi.useFakeTimers()
    const { opened, link } = setup({
      startMs: 30_000,
      handler: (message, server) => {
        if (!('id' in message) || !('method' in message)) return
        // Silently ignore server/discover, as an older server may do before initialize.
        if (message.method === 'server/discover') return
        if (message.method === 'initialize') {
          server.emit({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'silent-old', version: '1' },
            },
          })
          return
        }
        if (message.method === 'tools/call') {
          server.emit({
            jsonrpc: '2.0',
            id: message.id,
            result: { content: [{ text: 'ok', type: 'text' }] },
          })
        }
      },
    })
    const { client } = link()
    const meta = {
      [META_VERSION]: MODERN_VERSION,
      [META_CAPABILITIES]: {},
      [META_CLIENT]: { name: 'modern-agent', version: '1' },
      [META_LOG_LEVEL]: 'info',
      progressToken: 'tok-1',
    }
    client.deliver(call('c3', 'live', { _meta: meta }))
    await vi.advanceTimersByTimeAsync(5_100)
    expect(opened[0]!.requests('server/discover')).toHaveLength(1)
    expect(opened[0]!.requests('initialize')).toHaveLength(1)
    expect(opened[0]!.protocolVersions).toEqual([MODERN_VERSION, '', '2025-11-25'])
    const forwarded = opened[0]!.requests('tools/call')[0]!
    expect(forwarded.params?._meta).toEqual({ progressToken: 'p1' })
    expect(client.answer('c3')).toMatchObject({ result: { content: [{ text: 'ok' }] } })
  })

  it('strips 2026-07-28 _meta when a modern link calls a shared dual-era server opened in legacy mode', async () => {
    const dual = dualEraServer()
    const { opened, link } = setup({ handler: dual.handler, sharing: 'folder' })
    const { client } = link()
    const meta = {
      [META_VERSION]: MODERN_VERSION,
      [META_CAPABILITIES]: {},
      [META_CLIENT]: { name: 'modern-agent', version: '1' },
    }
    client.deliver(call('c4', 'recent_notes', { _meta: meta }))
    await settle()
    expect(dual.era()).toBe('legacy')
    expect(opened[0]!.requests('tools/call')[0]!.params?._meta).toBeUndefined()
    expect(client.answer('c4')).toMatchObject({
      result: { content: [{ text: 'legacy recent_notes' }] },
    })
  })

  it('waits past PROBE_MS without sending initialize when answers already cached modern era', async () => {
    vi.useFakeTimers()
    const answers = new Answers(null)
    answers.opened('srv', SPEC, 'modern', {
      resultType: 'complete',
      supportedVersions: [MODERN_VERSION],
      capabilities: { tools: {} },
    })
    const dual = dualEraServer({ delayMs: 8_000 })
    const { opened, link } = setup({ handler: dual.handler, answers, startMs: 30_000 })
    const { client } = link()
    const meta = {
      [META_VERSION]: MODERN_VERSION,
      [META_CAPABILITIES]: {},
      [META_CLIENT]: { name: 'modern-agent', version: '1' },
    }
    client.deliver(call('c5', 'ask_knowledge_base', { _meta: meta }))
    await vi.advanceTimersByTimeAsync(6_000)
    // Past 5s PROBE_MS, still waiting for the known-modern server without sending initialize.
    expect(opened[0]!.requests('initialize')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(2_100)
    expect(opened[0]!.requests('initialize')).toHaveLength(0)
    expect(client.answer('c5')).toMatchObject({
      result: { content: [{ text: 'modern ask_knowledge_base' }] },
    })
  })

  it('fails open when the server exits during the modern probe', async () => {
    const { link } = setup({
      stderr: 'Traceback\nModuleNotFoundError: No module named mcp\n',
      handler: (message, server) => {
        if ('method' in message && message.method === 'server/discover') {
          void server.close()
        }
      },
    })
    const { client } = link()
    client.deliver(
      call('c6', 'search_notes', {
        _meta: {
          [META_VERSION]: MODERN_VERSION,
          [META_CAPABILITIES]: {},
          [META_CLIENT]: { name: 'modern-agent', version: '1' },
        },
      }),
    )
    await settle()
    expect(client.answer('c6')).toMatchObject({
      error: { message: expect.stringContaining('ModuleNotFoundError: No module named mcp') },
    })
  })
})

describe('dynamic tool list changes', () => {
  it('advertises tools.listChanged whenever the server offers tools', async () => {
    const { link } = setup({
      handler: legacyServer((message, server) => {
        if (!('id' in message) || !('method' in message) || message.method !== 'initialize') {
          return false
        }
        server.emit({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'plain', version: '1' },
          },
        })
        return true
      }),
    })
    const { client } = link()
    client.deliver(initialize())
    await settle()
    expect(client.answer(1)).toMatchObject({
      result: { capabilities: { tools: { listChanged: true } } },
    })
  })

  it('does not invent a tools capability when the upstream server declares none', async () => {
    const { link } = setup({
      handler: legacyServer((message, server) => {
        if (!('id' in message) || !('method' in message) || message.method !== 'initialize') {
          return false
        }
        server.emit({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { resources: {} },
            serverInfo: { name: 'resources-only', version: '1' },
          },
        })
        return true
      }),
    })
    const { client } = link()
    client.deliver(initialize())
    await settle()
    const answer = client.answer(1)
    expect(answer).toMatchObject({
      result: { capabilities: { resources: {} } },
    })
    const capabilities =
      answer && 'result' in answer ? (answer.result?.capabilities as Record<string, unknown>) : {}
    expect(capabilities).not.toHaveProperty('tools')
  })

  it('invalidates cached tools/list and forwards notifications/tools/list_changed during a call', async () => {
    let loaded = false
    const answers = new Answers(null)
    answers.opened('srv', SPEC, 'legacy', {
      protocolVersion: '2025-06-18',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'dynamic', version: '1' },
    })
    answers.listed('srv', SPEC, 'tools/list', {
      tools: [{ name: 'load_tools', inputSchema: { type: 'object' } }],
    })
    const { link } = setup({
      answers,
      handler: legacyServer((message, server) => {
        if (!('id' in message) || !('method' in message)) return false
        if (message.method === 'tools/list') {
          const tools = [
            { name: 'load_tools', inputSchema: { type: 'object' } },
            ...(loaded ? [{ name: 'extra_tool', inputSchema: { type: 'object' } }] : []),
          ]
          server.emit({ jsonrpc: '2.0', id: message.id, result: { tools } })
          return true
        }
        if (message.method === 'tools/call' && message.params?.name === 'load_tools') {
          loaded = true
          server.emit({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
          server.emit({
            jsonrpc: '2.0',
            id: message.id,
            result: { content: [{ type: 'text', text: 'loaded' }] },
          })
          return true
        }
        return false
      }),
    })
    const { client } = link()
    client.deliver(initialize(1))
    client.deliver({ jsonrpc: '2.0', method: 'notifications/initialized' })
    client.deliver({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    await settle()
    expect(client.answer(2)).toMatchObject({
      result: { tools: [{ name: 'load_tools' }] },
    })

    client.deliver(call(3, 'load_tools'))
    await settle()
    expect(client.got).toContainEqual({
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed',
    })
    expect(answers.get('srv', SPEC)?.lists['tools/list']).toBeUndefined()

    client.deliver({ jsonrpc: '2.0', id: 4, method: 'tools/list' })
    await settle()
    expect(client.answer(4)).toMatchObject({
      result: { tools: [{ name: 'load_tools' }, { name: 'extra_tool' }] },
    })
    expect(answers.get('srv', SPEC)?.lists['tools/list']).toMatchObject({
      tools: [{ name: 'load_tools' }, { name: 'extra_tool' }],
    })
  })
})

describe('subscriptions capability gating and error deduplication (#5552)', () => {
  it('answers subscriptions/listen locally with -32601 when upstream lacks subscription capabilities', async () => {
    const { opened, link } = setup({
      handler: (message, server) => {
        if (!('id' in message) || !('method' in message)) return
        if (message.method === 'server/discover') {
          server.emit({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              resultType: 'complete',
              supportedVersions: [MODERN_VERSION],
              capabilities: { tools: {} },
            },
          })
        }
      },
    })
    const { client } = link()
    const meta = { [META_VERSION]: MODERN_VERSION }
    client.deliver({ jsonrpc: '2.0', id: 'd1', method: 'server/discover', params: { _meta: meta } })
    await settle()
    expect(client.answer('d1')).toMatchObject({ result: { resultType: 'complete' } })

    client.deliver({
      jsonrpc: '2.0',
      id: 'sub1',
      method: 'subscriptions/listen',
      params: { _meta: meta },
    })
    await settle()
    expect(client.answer('sub1')).toMatchObject({
      error: { code: -32601, message: expect.stringContaining('subscriptions/listen') },
    })
    // Upstream never received the unsupported subscriptions/listen request.
    expect(opened[0]!.requests('subscriptions/listen')).toEqual([])
  })

  it('answers subscriptions/listen locally with -32601 for legacy upstreams even if they advertise listChanged', async () => {
    const { opened, link } = setup({
      handler: (message, server) => {
        if (!('id' in message) || !('method' in message)) return
        if (message.method === 'server/discover') {
          server.emit({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: 'Method not found' },
          })
          return
        }
        if (message.method === 'initialize') {
          server.emit({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: LEGACY_VERSION,
              capabilities: { tools: { listChanged: true } },
              serverInfo: { name: 'legacy-srv', version: '1.0' },
            },
          })
        }
      },
    })
    const { client } = link()
    const meta = { [META_VERSION]: MODERN_VERSION }
    client.deliver({ jsonrpc: '2.0', id: 'd1', method: 'server/discover', params: { _meta: meta } })
    await settle()
    expect(client.answer('d1')).toMatchObject({ result: { resultType: 'complete' } })

    client.deliver({
      jsonrpc: '2.0',
      id: 'sub1',
      method: 'subscriptions/listen',
      params: { _meta: meta },
    })
    await settle()
    expect(client.answer('sub1')).toMatchObject({
      error: { code: -32601, message: expect.stringContaining('subscriptions/listen') },
    })
    expect(opened[0]!.requests('subscriptions/listen')).toEqual([])
  })

  it('caches subscriptionsUnsupported after an upstream -32601 and does not double-log onerror + send rejection', async () => {
    const logs: string[] = []
    const { opened, link } = setup({
      log: (_level, message) => logs.push(message),
      handler: (message, server) => {
        if (!('id' in message) || !('method' in message)) return
        if (message.method === 'server/discover') {
          server.emit({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              resultType: 'complete',
              supportedVersions: [MODERN_VERSION],
              capabilities: { tools: { listChanged: true } },
            },
          })
        }
      },
    })
    const { client } = link()
    const meta = { [META_VERSION]: MODERN_VERSION }
    client.deliver({ jsonrpc: '2.0', id: 'd1', method: 'server/discover', params: { _meta: meta } })
    await settle()

    // Simulate StreamableHTTPClientTransport reporting the same Error via onerror and send() rejection.
    const server = opened[0]!
    const origSend = server.send.bind(server)
    server.send = async (message: JSONRPCMessage) => {
      if ('method' in message && message.method === 'subscriptions/listen') {
        server.seen.push(message as Message)
        const err = new Error(
          'Streamable HTTP error: Error POSTing to endpoint: {"jsonrpc":"2.0","id":2,"error":{"code":-32601,"message":"method not found: \\"subscriptions/listen\\""}}',
        )
        server.onerror?.(err)
        throw err
      }
      return origSend(message)
    }

    client.deliver({
      jsonrpc: '2.0',
      id: 'sub1',
      method: 'subscriptions/listen',
      params: { _meta: meta },
    })
    await settle()
    expect(opened[0]!.requests('subscriptions/listen')).toHaveLength(1)
    expect(client.answer('sub1')).toMatchObject({ error: { code: -32601 } })
    // Error was logged once (via onerror), NOT duplicated by send().catch().
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('Streamable HTTP error')

    // A second retry is answered locally without hitting upstream or logging again.
    client.deliver({
      jsonrpc: '2.0',
      id: 'sub2',
      method: 'subscriptions/listen',
      params: { _meta: meta },
    })
    await settle()
    expect(opened[0]!.requests('subscriptions/listen')).toHaveLength(1)
    expect(client.answer('sub2')).toMatchObject({ error: { code: -32601 } })
    expect(logs).toHaveLength(1)
  })
})

describe('2026-07-28 payload conformance and version negotiation (#6820)', () => {
  const modernMeta = {
    [META_VERSION]: MODERN_VERSION,
    [META_CAPABILITIES]: {},
    [META_CLIENT]: { name: 'qoder', version: '1.1.114' },
  }

  it('adds resultType, ttlMs and cacheScope on live cacheable responses from a legacy upstream', async () => {
    const { link } = setup({
      handler: legacyServer((message, server) => {
        if (!('id' in message) || !('method' in message)) return false
        const reply = (result: Record<string, unknown>) =>
          server.emit({ jsonrpc: '2.0', id: message.id, result })
        switch (message.method) {
          case 'prompts/list':
            reply({ prompts: [{ name: 'review' }] })
            return true
          case 'resources/list':
            reply({ resources: [{ uri: 'file:///a.txt', name: 'a.txt' }] })
            return true
          case 'resources/templates/list':
            reply({ resourceTemplates: [{ uriTemplate: 'file:///{name}', name: 'file' }] })
            return true
          case 'resources/read':
            reply({ contents: [{ uri: 'file:///a.txt', text: 'hello' }] })
            return true
          default:
            return false
        }
      }),
    })
    const { client } = link()
    client.deliver({
      jsonrpc: '2.0',
      id: 'd',
      method: 'server/discover',
      params: { _meta: modernMeta },
    })
    client.deliver({
      jsonrpc: '2.0',
      id: 't',
      method: 'tools/list',
      params: { _meta: modernMeta },
    })
    client.deliver({
      jsonrpc: '2.0',
      id: 'p',
      method: 'prompts/list',
      params: { _meta: modernMeta },
    })
    client.deliver({
      jsonrpc: '2.0',
      id: 'r',
      method: 'resources/list',
      params: { _meta: modernMeta },
    })
    client.deliver({
      jsonrpc: '2.0',
      id: 'rt',
      method: 'resources/templates/list',
      params: { _meta: modernMeta },
    })
    client.deliver({
      jsonrpc: '2.0',
      id: 'rr',
      method: 'resources/read',
      params: { uri: 'file:///a.txt', _meta: modernMeta },
    })
    client.deliver(call('c', 'live', { _meta: modernMeta }))
    await settle()

    for (const id of ['d', 't', 'p', 'r', 'rt', 'rr']) {
      const answer = client.answer(id)
      expect(answer).toMatchObject({
        result: {
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private',
          _meta: { [META_SERVER]: { name: 'fake', version: '1' } },
        },
      })
    }
    expect(client.answer('d')).toMatchObject({
      result: { supportedVersions: [MODERN_VERSION] },
    })
    expect(client.answer('t')).toMatchObject({
      result: { tools: [{ name: 'live', inputSchema: { type: 'object' } }] },
    })
    // Non-cacheable methods receive resultType without spurious ttlMs / cacheScope.
    const called = client.answer('c')
    expect(called).toMatchObject({
      result: {
        resultType: 'complete',
        content: [{ type: 'text', text: 'called live' }],
        _meta: { [META_SERVER]: { name: 'fake', version: '1' } },
      },
    })
    const callResult = called && 'result' in called ? called.result : undefined
    expect(callResult).not.toHaveProperty('ttlMs')
    expect(callResult).not.toHaveProperty('cacheScope')
  })

  it('shapes cached lazy legacy lists, serverOff empty lists and ping for modern 2026-07-28 clients', async () => {
    const answers = new Answers(null)
    answers.opened('srv', SPEC, 'legacy', {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'cached-srv', version: '2.0' },
    })
    answers.listed('srv', SPEC, 'tools/list', {
      tools: [
        { name: 'kept', inputSchema: { type: 'object' } },
        { name: 'hidden', inputSchema: { type: 'object' } },
      ],
    })
    let off = false
    const { opened, link } = setup({ handler: legacyServer(), answers })
    const { client } = link({
      toolOff: (name) => name === 'hidden',
      serverOff: () => off,
    })

    client.deliver({
      jsonrpc: '2.0',
      id: 'd',
      method: 'server/discover',
      params: { _meta: modernMeta },
    })
    client.deliver({
      jsonrpc: '2.0',
      id: 't1',
      method: 'tools/list',
      params: { _meta: modernMeta },
    })
    client.deliver({
      jsonrpc: '2.0',
      id: 'ping',
      method: 'ping',
      params: { _meta: modernMeta },
    })
    await settle()

    expect(opened).toHaveLength(0)
    expect(client.answer('d')).toMatchObject({
      result: {
        resultType: 'complete',
        supportedVersions: [MODERN_VERSION],
        ttlMs: 0,
        cacheScope: 'private',
        _meta: { [META_SERVER]: { name: 'cached-srv', version: '2.0' } },
      },
    })
    expect(client.answer('t1')).toMatchObject({
      result: {
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        tools: [{ name: 'kept', inputSchema: { type: 'object' } }],
        _meta: { [META_SERVER]: { name: 'cached-srv', version: '2.0' } },
      },
    })
    expect(client.answer('ping')).toMatchObject({
      result: {
        resultType: 'complete',
        _meta: { [META_SERVER]: { name: 'cached-srv', version: '2.0' } },
      },
    })

    off = true
    client.deliver({
      jsonrpc: '2.0',
      id: 't2',
      method: 'tools/list',
      params: { _meta: modernMeta },
    })
    await settle()
    expect(client.answer('t2')).toMatchObject({
      result: {
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        tools: [],
        _meta: { [META_SERVER]: { name: 'cached-srv', version: '2.0' } },
      },
    })
  })

  it('normalizes incomplete modern upstreams, preserves valid cache hints when unfiltered, and leaves input_required untouched', async () => {
    let mode: 'valid' | 'incomplete' | 'invalid' = 'valid'
    const { link } = setup({
      handler: (message, server) => {
        if (!('id' in message) || !('method' in message)) return
        const reply = (result: Record<string, unknown>) =>
          server.emit({ jsonrpc: '2.0', id: message.id, result })
        if (message.method === 'server/discover') {
          return reply({
            resultType: 'complete',
            supportedVersions: ['2027-01-01', MODERN_VERSION],
            capabilities: { tools: {} },
            ttlMs: 60_000,
            cacheScope: 'public',
            _meta: { [META_SERVER]: { name: 'modern-srv', version: '3.0' } },
          })
        }
        if (message.method === 'tools/list') {
          if (mode === 'valid') {
            return reply({
              resultType: 'complete',
              ttlMs: 30_000,
              cacheScope: 'public',
              tools: [
                { name: 'a', inputSchema: { type: 'object' } },
                { name: 'b', inputSchema: { type: 'object' } },
              ],
            })
          }
          if (mode === 'incomplete') {
            return reply({
              tools: [{ name: 'a', inputSchema: { type: 'object' } }],
            })
          }
          return reply({
            resultType: 'complete',
            ttlMs: -5,
            cacheScope: 'shared',
            tools: [{ name: 'a', inputSchema: { type: 'object' } }],
          })
        }
        if (message.method === 'resources/read') {
          return reply({
            resultType: 'input_required',
            inputRequests: {
              auth: { method: 'elicitation/create', params: { message: 'token?' } },
            },
            requestState: 's1',
          })
        }
      },
    })

    let hideB = false
    const { client } = link({
      toolOff: (name) => hideB && name === 'b',
      serverOff: () => false,
    })

    client.deliver({
      jsonrpc: '2.0',
      id: 'd',
      method: 'server/discover',
      params: { _meta: modernMeta },
    })
    await settle()
    // Caps advertised versions to what the proxy actually implements while keeping valid cache hints.
    expect(client.answer('d')).toMatchObject({
      result: {
        resultType: 'complete',
        supportedVersions: [MODERN_VERSION],
        ttlMs: 60_000,
        cacheScope: 'public',
      },
    })

    // Unfiltered modern list preserves valid upstream ttlMs and cacheScope.
    client.deliver({
      jsonrpc: '2.0',
      id: 't-valid',
      method: 'tools/list',
      params: { _meta: modernMeta },
    })
    await settle()
    expect(client.answer('t-valid')).toMatchObject({
      result: { resultType: 'complete', ttlMs: 30_000, cacheScope: 'public' },
    })

    // Filtered modern list forces conservative private no-cache hints.
    hideB = true
    client.deliver({
      jsonrpc: '2.0',
      id: 't-filtered',
      method: 'tools/list',
      params: { _meta: modernMeta },
    })
    await settle()
    expect(client.answer('t-filtered')).toMatchObject({
      result: {
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        tools: [{ name: 'a', inputSchema: { type: 'object' } }],
      },
    })

    // Incomplete and invalid upstream cacheable payloads are normalized to valid defaults.
    hideB = false
    mode = 'incomplete'
    client.deliver({
      jsonrpc: '2.0',
      id: 't-incomplete',
      method: 'tools/list',
      params: { _meta: modernMeta },
    })
    await settle()
    expect(client.answer('t-incomplete')).toMatchObject({
      result: { resultType: 'complete', ttlMs: 0, cacheScope: 'private' },
    })

    mode = 'invalid'
    client.deliver({
      jsonrpc: '2.0',
      id: 't-invalid',
      method: 'tools/list',
      params: { _meta: modernMeta },
    })
    await settle()
    expect(client.answer('t-invalid')).toMatchObject({
      result: { resultType: 'complete', ttlMs: 0, cacheScope: 'private' },
    })

    // InputRequiredResult on a cacheable method does NOT receive ttlMs / cacheScope.
    client.deliver({
      jsonrpc: '2.0',
      id: 'rr',
      method: 'resources/read',
      params: { uri: 'file:///secret', _meta: modernMeta },
    })
    await settle()
    const readRes = client.answer('rr')
    expect(readRes).toMatchObject({
      result: { resultType: 'input_required', requestState: 's1' },
    })
    const readResult = readRes && 'result' in readRes ? readRes.result : undefined
    expect(readResult).not.toHaveProperty('ttlMs')
    expect(readResult).not.toHaveProperty('cacheScope')
  })

  it('caps legacy initialize at LEGACY_VERSION and strips modern fields from modern caches for legacy clients', async () => {
    const { opened, link } = setup({
      handler: (message, server) => {
        if (!('id' in message) || !('method' in message)) return
        if (message.method === 'initialize') {
          // Echoes requested protocolVersion, like many simple MCP servers do.
          server.emit({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'echo-ver', version: '1' },
            },
          })
        }
      },
    })
    const { client } = link()
    client.deliver({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MODERN_VERSION,
        capabilities: {},
        clientInfo: { name: 'agent', version: '1' },
      },
    })
    await settle()
    expect(opened[0]!.requests('initialize')[0]!.params).toMatchObject({
      protocolVersion: LEGACY_VERSION,
    })
    expect(client.answer(1)).toMatchObject({
      result: { protocolVersion: LEGACY_VERSION },
    })

    // Legacy client reading cached tools from a modern server does not receive 2026-07-28 fields.
    const modernAnswers = new Answers(null)
    modernAnswers.opened('srv', SPEC, 'modern', {
      resultType: 'complete',
      supportedVersions: [MODERN_VERSION],
      capabilities: { tools: {} },
      ttlMs: 60_000,
      cacheScope: 'public',
      _meta: { [META_SERVER]: { name: 'modern-cached', version: '1' } },
    })
    modernAnswers.listed('srv', SPEC, 'tools/list', {
      resultType: 'complete',
      ttlMs: 60_000,
      cacheScope: 'public',
      tools: [{ name: 't1', inputSchema: { type: 'object' } }],
    })
    const legacySetup = setup({ handler: legacyServer(), answers: modernAnswers })
    const legacyLink = legacySetup.link()
    legacyLink.client.deliver(initialize(1))
    legacyLink.client.deliver({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    await settle()
    const listAns = legacyLink.client.answer(2)
    expect(listAns).toMatchObject({
      result: { tools: [{ name: 't1', inputSchema: { type: 'object' } }] },
    })
    const listResult = listAns && 'result' in listAns ? listAns.result : undefined
    expect(listResult).not.toHaveProperty('resultType')
    expect(listResult).not.toHaveProperty('ttlMs')
    expect(listResult).not.toHaveProperty('cacheScope')
  })

  it('rejects unsupported modern protocol versions with -32022 without locking the link era', async () => {
    const { link } = setup({ handler: legacyServer() })
    const { client } = link()
    client.deliver({
      jsonrpc: '2.0',
      id: 'bad',
      method: 'server/discover',
      params: { _meta: { [META_VERSION]: '2027-01-01' } },
    })
    await settle()
    expect(client.answer('bad')).toEqual({
      jsonrpc: '2.0',
      id: 'bad',
      error: {
        code: UNSUPPORTED_PROTOCOL_VERSION,
        message: 'Unsupported protocol version',
        data: { supported: [MODERN_VERSION, LEGACY_VERSION], requested: '2027-01-01' },
      },
    })

    // Client can downgrade to 2026-07-28 on the same link.
    client.deliver({
      jsonrpc: '2.0',
      id: 'ok',
      method: 'server/discover',
      params: { _meta: modernMeta },
    })
    await settle()
    expect(client.answer('ok')).toMatchObject({
      result: {
        resultType: 'complete',
        supportedVersions: [MODERN_VERSION],
        ttlMs: 0,
        cacheScope: 'private',
      },
    })
  })
})

describe('server cancellation, inputRequired disconnect and progressToken cleanup (#6880)', () => {
  const tokenCount = (instance: Instance): number =>
    (instance as unknown as { tokens: Map<string, unknown> }).tokens.size
  const forwardedCount = (instance: Instance): number =>
    (instance as unknown as { forwarded: Map<unknown, unknown> }).forwarded.size

  it('forwards server notifications/cancelled to the link, settles the pending ask, and ignores late client replies', async () => {
    const { opened, link } = setup({
      handler: legacyServer((message, server) => {
        if ('method' in message && message.method === 'tools/call' && 'id' in message) {
          server.emit({
            jsonrpc: '2.0',
            id: 'srv-sampling-1',
            method: 'sampling/createMessage',
            params: { messages: [] },
          })
          return true
        }
        return false
      }),
    })
    const { client, link: clientLink } = link()
    client.deliver(initialize())
    client.deliver(call(10))
    await settle()

    const ask = client.got.find(
      (m): m is Request => 'method' in m && m.method === 'sampling/createMessage',
    )
    expect(ask).toBeDefined()
    expect(clientLink.asking()).toBe(1)

    opened[0]!.emit({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'srv-sampling-1', reason: 'Timed out' },
    })
    await settle()

    expect(clientLink.asking()).toBe(0)
    expect(client.got).toContainEqual({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: ask!.id, reason: 'Timed out' },
    })
    expect(
      opened[0]!.seen.some((m) => !('method' in m) && 'id' in m && m.id === 'srv-sampling-1'),
    ).toBe(false)

    // A late client response arriving after cancellation must not be forwarded upstream.
    client.deliver({
      jsonrpc: '2.0',
      id: ask!.id,
      result: { model: 'late', role: 'assistant', content: { type: 'text', text: 'late' } },
    })
    await settle()
    expect(
      opened[0]!.seen.some((m) => !('method' in m) && 'id' in m && m.id === 'srv-sampling-1'),
    ).toBe(false)
  })

  it('aborts inputRequired without continuing or re-forwarding when the client disconnects', async () => {
    const { instance, opened, link } = setup({
      sharing: 'folder',
      handler: (message, server) => {
        if (!('id' in message) || !('method' in message)) return
        const reply = (result: Record<string, unknown>) =>
          server.emit({ jsonrpc: '2.0', id: message.id, result })
        if (message.method === 'initialize') {
          server.emit({
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: -32022,
              message: 'Unsupported protocol version',
              data: { supported: [MODERN_VERSION] },
            },
          })
          return
        }
        if (message.method === 'server/discover') {
          return reply({
            resultType: 'complete',
            supportedVersions: [MODERN_VERSION],
            capabilities: { tools: {} },
          })
        }
        if (message.method === 'tools/call') {
          if (
            message.params?.name === 'needs-input' &&
            message.params?.inputResponses === undefined
          ) {
            return reply({
              resultType: 'input_required',
              inputRequests: {
                first: { method: 'elicitation/create', params: { message: 'Step 1?' } },
                second: { method: 'elicitation/create', params: { message: 'Step 2?' } },
              },
              requestState: 'state-1',
            })
          }
          return reply({ resultType: 'complete', content: [{ type: 'text', text: 'ok' }] })
        }
      },
    })
    const a = link()
    const b = link()
    a.client.deliver(initialize(1))
    b.client.deliver(initialize(1))
    await settle()

    a.client.deliver(call(2, 'needs-input', { _meta: { progressToken: 'tok-a' } }))
    await settle()

    const asksBeforeClose = a.client.got.filter(
      (m) => 'method' in m && m.method === 'elicitation/create',
    )
    expect(asksBeforeClose).toHaveLength(1)
    expect(asksBeforeClose[0]).toMatchObject({ params: { message: 'Step 1?' } })

    // Disconnect client `a` while the shared instance stays running for peer `b`.
    a.link.close()
    await settle()

    expect(instance.running).toBe(true)
    expect(
      a.client.got.filter((m) => 'method' in m && m.method === 'elicitation/create'),
    ).toHaveLength(1)
    expect(opened[0]!.requests('tools/call')).toHaveLength(1)
    expect(forwardedCount(instance)).toBe(0)
    expect(tokenCount(instance)).toBe(0)

    // Peer `b` continues working normally on the shared instance.
    b.client.deliver(call(3, 'other'))
    await settle()
    expect(b.client.answer(3)).toMatchObject({ result: { content: [{ text: 'ok' }] } })
  })

  it('aborts inputRequired when the client cancels the parent request', async () => {
    const { instance, opened, link } = setup({
      handler: (message, server) => {
        if (!('id' in message) || !('method' in message)) return
        const reply = (result: Record<string, unknown>) =>
          server.emit({ jsonrpc: '2.0', id: message.id, result })
        if (message.method === 'initialize') {
          server.emit({
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: -32022,
              message: 'Unsupported protocol version',
              data: { supported: [MODERN_VERSION] },
            },
          })
          return
        }
        if (message.method === 'server/discover') {
          return reply({
            resultType: 'complete',
            supportedVersions: [MODERN_VERSION],
            capabilities: { tools: {} },
          })
        }
        if (message.method === 'tools/call') {
          return reply({
            resultType: 'input_required',
            inputRequests: {
              first: { method: 'elicitation/create', params: { message: 'Step 1?' } },
              second: { method: 'elicitation/create', params: { message: 'Step 2?' } },
            },
            requestState: 'state-cancel',
          })
        }
      },
    })
    const { client, link: clientLink } = link()
    client.deliver(initialize(1))
    await settle()
    client.deliver(call(2, 'needs-input'))
    await settle()

    const ask = client.got.find(
      (m): m is Request => 'method' in m && m.method === 'elicitation/create',
    )
    expect(ask).toBeDefined()
    expect(clientLink.asking()).toBe(1)

    client.deliver({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 2 },
    })
    await settle()

    expect(clientLink.asking()).toBe(0)
    expect(client.got).toContainEqual({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: ask!.id, reason: 'The parent request was cancelled' },
    })
    expect(
      client.got.filter((m) => 'method' in m && m.method === 'elicitation/create'),
    ).toHaveLength(1)
    expect(opened[0]!.requests('tools/call')).toHaveLength(1)
    expect(forwardedCount(instance)).toBe(0)
  })

  it('releases progressToken entries on completion, send failure, cancellation and inputRequired retry', async () => {
    const upstreamTokens: string[] = []
    let holdCall = false
    const { instance, opened, link } = setup({
      handler: legacyServer((message, server) => {
        if (!('id' in message) || !('method' in message) || message.method !== 'tools/call') {
          return false
        }
        const token = (message.params?._meta as { progressToken?: string } | undefined)
          ?.progressToken
        if (token) upstreamTokens.push(token)
        if (holdCall) return true
        if (token) {
          server.emit({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken: token, progress: 1 },
          })
        }
        server.emit({ jsonrpc: '2.0', id: message.id, result: { content: [] } })
        return true
      }),
    })
    const { client } = link()
    client.deliver(initialize(1))
    await settle()

    // 100 consecutive requests with progressToken should leave zero leaked tokens.
    for (let i = 0; i < 100; i++) {
      client.deliver(call(100 + i, 'live', { _meta: { progressToken: `tok-${i}` } }))
    }
    await settle()
    expect(upstreamTokens).toHaveLength(100)
    expect(tokenCount(instance)).toBe(0)

    const beforeLate = client.got.filter(
      (m) => 'method' in m && m.method === 'notifications/progress',
    ).length
    expect(beforeLate).toBe(100)

    // Late progress notifications for completed requests must be dropped.
    for (const token of upstreamTokens.slice(0, 5)) {
      opened[0]!.emit({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken: token, progress: 2 },
      })
    }
    await settle()
    expect(
      client.got.filter((m) => 'method' in m && m.method === 'notifications/progress'),
    ).toHaveLength(100)

    // Client cancellation must also delete the progress token.
    holdCall = true
    client.deliver(call(500, 'live', { _meta: { progressToken: 'cancel-tok' } }))
    await settle()
    expect(tokenCount(instance)).toBe(1)
    const cancelledToken = upstreamTokens.at(-1)!
    client.deliver({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 500 },
    })
    await settle()
    expect(tokenCount(instance)).toBe(0)
    opened[0]!.emit({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: cancelledToken, progress: 9 },
    })
    await settle()
    expect(
      client.got.filter((m) => 'method' in m && m.method === 'notifications/progress'),
    ).toHaveLength(100)

    // Transport send failure must release the progress token.
    const server = opened[0]!
    const origSend = server.send.bind(server)
    server.send = async (message: JSONRPCMessage) => {
      if ('method' in message && message.method === 'tools/call') {
        throw new Error('broken pipe')
      }
      return origSend(message)
    }
    client.deliver(call(501, 'live', { _meta: { progressToken: 'fail-tok' } }))
    await settle()
    expect(client.answer(501)).toMatchObject({ error: { message: 'broken pipe' } })
    expect(tokenCount(instance)).toBe(0)
  })

  it('replaces and cleans up progressToken across an inputRequired retry', async () => {
    const seenTokens: string[] = []
    const { instance, link } = setup({
      handler: (message, server) => {
        if (!('id' in message) || !('method' in message)) return
        const reply = (result: Record<string, unknown>) =>
          server.emit({ jsonrpc: '2.0', id: message.id, result })
        if (message.method === 'initialize') {
          server.emit({
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: -32022,
              message: 'Unsupported protocol version',
              data: { supported: [MODERN_VERSION] },
            },
          })
          return
        }
        if (message.method === 'server/discover') {
          return reply({
            resultType: 'complete',
            supportedVersions: [MODERN_VERSION],
            capabilities: { tools: {} },
          })
        }
        if (message.method === 'tools/call') {
          const token = (message.params?._meta as { progressToken?: string } | undefined)
            ?.progressToken
          if (token) seenTokens.push(token)
          if (message.params?.inputResponses === undefined) {
            return reply({
              resultType: 'input_required',
              inputRequests: {
                confirm: { method: 'elicitation/create', params: { message: 'Proceed?' } },
              },
              requestState: 'r1',
            })
          }
          if (token) {
            server.emit({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken: token, progress: 50 },
            })
          }
          return reply({ resultType: 'complete', content: [{ type: 'text', text: 'done' }] })
        }
      },
    })
    const { client } = link()
    client.deliver(initialize(1))
    await settle()
    client.deliver(call(2, 'live', { _meta: { progressToken: 'retry-tok' } }))
    await settle()

    // First round completed with input_required, so its progress token is already released.
    expect(seenTokens).toHaveLength(1)
    expect(tokenCount(instance)).toBe(0)

    const ask = client.got.find(
      (m): m is Request => 'method' in m && m.method === 'elicitation/create',
    )
    expect(ask).toBeDefined()
    client.deliver({ jsonrpc: '2.0', id: ask!.id, result: { action: 'accept' } })
    await settle()

    expect(seenTokens).toHaveLength(2)
    expect(seenTokens[1]).not.toBe(seenTokens[0])
    expect(client.got).toContainEqual({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 'retry-tok', progress: 50 },
    })
    expect(client.answer(2)).toMatchObject({ result: { content: [{ text: 'done' }] } })
    expect(tokenCount(instance)).toBe(0)
  })
})

describe('Instance.start() and stop() race conditions (#7546)', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  it('immediately closes a late-resolved transport when stop("removed") runs while open() is pending', async () => {
    const opening = deferred<{ transport: FakeServer; stderr: () => string }>()
    const signals: AbortSignal[] = []
    const statuses: Array<string | null> = []
    let endedCount = 0
    let openCalls = 0
    const instance = new Instance({
      serverId: 'srv',
      serverName: 'slow-stdio',
      spec: SPEC,
      sharing: 'session',
      lazy: true,
      idleMs: 1_000,
      startMs: 5_000,
      open: (signal) => {
        openCalls++
        if (signal) signals.push(signal)
        return opening.promise
      },
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      status: (error) => statuses.push(error),
      ended: () => {
        endedCount++
      },
    })
    instances.push(instance)
    const client = new FakeClient()
    const link = new Link(instance, client, () => {})

    const ensurePromise = instance.ensure(link)
    expect(instance.isStarting).toBe(true)
    expect(signals).toHaveLength(1)
    expect(signals[0]!.aborted).toBe(false)

    let stopResolved = false
    const stopPromise = instance.stop('removed').then(() => {
      stopResolved = true
    })

    // Stop synchronously aborts the start attempt, clears starting state, and detaches the instance.
    expect(signals[0]!.aborted).toBe(true)
    expect(instance.isStarting).toBe(false)
    expect(instance.running).toBe(false)
    expect(endedCount).toBe(1)

    await Promise.resolve()
    expect(stopResolved).toBe(false)

    const server = new FakeServer(legacyServer())
    const startSpy = vi.spyOn(server, 'start')
    const closeGate = deferred<void>()
    const closeSpy = vi.spyOn(server, 'close').mockImplementation(async () => {
      await closeGate.promise
      server.closed = true
      server.onclose?.()
    })

    opening.resolve({ transport: server, stderr: () => '' })
    await Promise.resolve()
    await Promise.resolve()

    // Transport was closed immediately without ever calling start(), and stop() awaits close().
    expect(startSpy).not.toHaveBeenCalled()
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(stopResolved).toBe(false)

    closeGate.resolve()
    await expect(ensurePromise).rejects.toThrow('The server stopped')
    await stopPromise
    expect(stopResolved).toBe(true)
    expect(server.closed).toBe(true)
    expect(instance.running).toBe(false)
    expect(instance.startedAt).toBeNull()
    expect(instance.error).toBeNull()
    expect(statuses).toEqual([])

    // Disposed instances never start again.
    await expect(instance.ensure(link)).rejects.toThrow('The server stopped')
    expect(openCalls).toBe(1)
  })

  it('closes late-resolved transport and avoids bogus status errors when the last link disconnects during open()', async () => {
    const opening = deferred<{ transport: FakeServer; stderr: () => string }>()
    const statuses: Array<string | null> = []
    let endedCount = 0
    const instance = new Instance({
      serverId: 'srv',
      serverName: 'slow-stdio',
      spec: SPEC,
      sharing: 'session',
      lazy: true,
      idleMs: 1_000,
      startMs: 5_000,
      open: () => opening.promise,
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      status: (error) => statuses.push(error),
      ended: () => {
        endedCount++
      },
    })
    instances.push(instance)
    const client = new FakeClient()
    const clientLink = new Link(instance, client, () => {})

    client.deliver(initialize(1))
    await Promise.resolve()
    expect(instance.isStarting).toBe(true)

    // Client disconnects before open() finishes.
    clientLink.close()
    expect(instance.isStarting).toBe(false)
    expect(endedCount).toBe(1)

    const server = new FakeServer(legacyServer())
    const startSpy = vi.spyOn(server, 'start')
    const closeSpy = vi.spyOn(server, 'close')
    opening.resolve({ transport: server, stderr: () => '' })
    await instance.drain()

    expect(startSpy).not.toHaveBeenCalled()
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(server.closed).toBe(true)
    expect(instance.running).toBe(false)
    expect(instance.startedAt).toBeNull()
    expect(instance.error).toBeNull()
    expect(statuses).toEqual([])
  })

  it('ignores late open() rejections after stop() without recording a failure status', async () => {
    const opening = deferred<{ transport: FakeServer; stderr: () => string }>()
    const statuses: Array<string | null> = []
    const instance = new Instance({
      serverId: 'srv',
      serverName: 'slow-stdio',
      spec: SPEC,
      sharing: 'session',
      lazy: true,
      idleMs: null,
      startMs: 5_000,
      open: () => opening.promise,
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      status: (error) => statuses.push(error),
      ended: () => {},
    })
    instances.push(instance)
    const client = new FakeClient()
    const link = new Link(instance, client, () => {})

    const ensurePromise = instance.ensure(link)
    const stopPromise = instance.stop('removed')
    opening.reject(new Error('spawn aborted'))

    await expect(ensurePromise).rejects.toThrow('The server stopped')
    await stopPromise
    expect(instance.error).toBeNull()
    expect(statuses).toEqual([])
  })

  it('aborts startup cleanly during transport.start() and handshake without leaking state', async () => {
    const startGate = deferred<void>()
    const server = new FakeServer(legacyServer())
    vi.spyOn(server, 'start').mockImplementation(() => startGate.promise)
    const closeSpy = vi.spyOn(server, 'close')
    const statuses: Array<string | null> = []
    const answers = new Answers(null)

    const instance = new Instance({
      serverId: 'srv',
      serverName: 'slow-start',
      spec: SPEC,
      sharing: 'session',
      lazy: true,
      idleMs: 1_000,
      startMs: 30_000,
      open: async () => ({ transport: server, stderr: () => '' }),
      answers,
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      status: (error) => statuses.push(error),
      ended: () => {},
    })
    instances.push(instance)
    const client = new FakeClient()
    const link = new Link(instance, client, () => {})

    const ensurePromise = instance.ensure(link)
    await Promise.resolve()
    await Promise.resolve()

    const stopPromise = instance.stop('removed')
    await expect(ensurePromise).rejects.toThrow('The server stopped')
    await stopPromise

    // Even if transport.start() settles later, no handshake runs and state stays stopped.
    startGate.resolve()
    await settle()

    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(server.closed).toBe(true)
    expect(server.seen).toEqual([])
    expect(instance.running).toBe(false)
    expect(instance.startedAt).toBeNull()
    expect(instance.error).toBeNull()
    expect(statuses).toEqual([])
    expect(answers.get('srv', SPEC)).toBeNull()

    // Also cover stop() during a pending initialize handshake.
    const handshakeAnswers = new Answers(null)
    const handshakeStatuses: Array<string | null> = []
    const replyInitialize: Array<() => void> = []
    const handshakeServer = new FakeServer((message, srv) => {
      if ('id' in message && 'method' in message && message.method === 'initialize') {
        replyInitialize.push(() =>
          srv.emit({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: LEGACY_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: 'late', version: '1' },
            },
          }),
        )
      }
    })
    const handshakeCloseSpy = vi.spyOn(handshakeServer, 'close')
    const handshakeInstance = new Instance({
      serverId: 'srv2',
      serverName: 'slow-handshake',
      spec: SPEC,
      sharing: 'session',
      lazy: true,
      idleMs: 1_000,
      startMs: 30_000,
      open: async () => ({ transport: handshakeServer, stderr: () => '' }),
      answers: handshakeAnswers,
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      status: (error) => handshakeStatuses.push(error),
      ended: () => {},
    })
    instances.push(handshakeInstance)
    const client2 = new FakeClient()
    const link2 = new Link(handshakeInstance, client2, () => {})

    const ensure2 = handshakeInstance.ensure(link2)
    await settle()
    expect(replyInitialize).toHaveLength(1)

    await handshakeInstance.stop('removed')
    await expect(ensure2).rejects.toThrow('The server stopped')

    // Late initialize reply arriving after stop() must not mutate state or cache.
    replyInitialize[0]!()
    await settle()

    expect(handshakeCloseSpy).toHaveBeenCalledTimes(1)
    expect(handshakeServer.closed).toBe(true)
    expect(handshakeInstance.running).toBe(false)
    expect(handshakeInstance.startedAt).toBeNull()
    expect(handshakeInstance.error).toBeNull()
    expect(handshakeStatuses).toEqual([])
    expect(handshakeAnswers.get('srv2', SPEC)).toBeNull()
  })

  it('closes the stale generation transport on stop("idle") without disrupting a restarted generation', async () => {
    const firstOpen = deferred<{ transport: FakeServer; stderr: () => string }>()
    const secondServer = new FakeServer(legacyServer())
    let calls = 0
    let endedCount = 0
    const instance = new Instance({
      serverId: 'srv',
      serverName: 'restartable',
      spec: SPEC,
      sharing: 'session',
      lazy: true,
      idleMs: null,
      startMs: 5_000,
      open: async () => {
        calls++
        if (calls === 1) return firstOpen.promise
        return { transport: secondServer, stderr: () => '' }
      },
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      ended: () => {
        endedCount++
      },
    })
    instances.push(instance)
    const client = new FakeClient()
    new Link(instance, client, () => {})

    client.deliver(initialize(1))
    await Promise.resolve()
    expect(instance.isStarting).toBe(true)

    // Stop while idle keeps the link attached, aborts generation 1, and lets generation 2 start.
    const stopIdle = instance.stop('idle')
    expect(endedCount).toBe(0)
    expect(instance.isStarting).toBe(false)

    client.deliver(initialize(2))
    client.deliver(call(3))
    await settle()
    expect(client.answer(2)).toMatchObject({ result: { serverInfo: { name: 'fake' } } })
    expect(client.answer(3)).toMatchObject({ result: { content: [{ text: 'called live' }] } })
    expect(instance.running).toBe(true)

    // Generation 1's slow open() now resolves late: only its transport is closed.
    const staleServer = new FakeServer(legacyServer())
    const staleStartSpy = vi.spyOn(staleServer, 'start')
    const staleCloseSpy = vi.spyOn(staleServer, 'close')
    firstOpen.resolve({ transport: staleServer, stderr: () => '' })

    await stopIdle
    await settle()

    expect(staleStartSpy).not.toHaveBeenCalled()
    expect(staleCloseSpy).toHaveBeenCalledTimes(1)
    expect(staleServer.closed).toBe(true)
    expect(secondServer.closed).toBe(false)
    expect(instance.running).toBe(true)
    expect(client.answer(1)).toMatchObject({
      error: { message: 'The server stopped after being idle' },
    })

    // The active generation 2 continues handling requests normally.
    client.deliver(call(4))
    await settle()
    expect(client.answer(4)).toMatchObject({ result: { content: [{ text: 'called live' }] } })
  })

  it('closes every transport across consecutive start/stop cycles and preserves per-generation stop reasons', async () => {
    const opens = [
      deferred<{ transport: FakeServer; stderr: () => string }>(),
      deferred<{ transport: FakeServer; stderr: () => string }>(),
    ]
    const liveServer = new FakeServer(legacyServer())
    const liveCloseSpy = vi.spyOn(liveServer, 'close')
    let calls = 0
    const instance = new Instance({
      serverId: 'srv',
      serverName: 'churn',
      spec: SPEC,
      sharing: 'session',
      lazy: true,
      idleMs: null,
      startMs: 5_000,
      open: async () => {
        calls++
        if (calls <= 2) return opens[calls - 1]!.promise
        return { transport: liveServer, stderr: () => '' }
      },
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      ended: () => {},
    })
    instances.push(instance)
    const client = new FakeClient()
    const link = new Link(instance, client, () => {})

    const gen0 = instance.ensure(link)
    const stopIdle0 = instance.stop('idle')

    const gen1 = instance.ensure(link)
    const stopIdle1 = instance.stop('idle')

    const gen2 = instance.ensure(link)
    await gen2
    expect(instance.running).toBe(true)

    const stopRemoved = instance.stop('removed')
    expect(liveCloseSpy).toHaveBeenCalledTimes(1)
    expect(liveServer.closed).toBe(true)

    // Both earlier generations settle out of order after stop('removed') has changed stopReason.
    const stale1 = new FakeServer(legacyServer())
    const stale0 = new FakeServer(legacyServer())
    const stale1Close = vi.spyOn(stale1, 'close')
    const stale0Close = vi.spyOn(stale0, 'close')
    opens[1]!.resolve({ transport: stale1, stderr: () => '' })
    opens[0]!.resolve({ transport: stale0, stderr: () => '' })

    await expect(gen0).rejects.toThrow('The server stopped after being idle')
    await expect(gen1).rejects.toThrow('The server stopped after being idle')
    await Promise.all([stopIdle0, stopIdle1, stopRemoved])

    expect(stale0Close).toHaveBeenCalledTimes(1)
    expect(stale1Close).toHaveBeenCalledTimes(1)
    expect(stale0.closed).toBe(true)
    expect(stale1.closed).toBe(true)
    expect(instance.running).toBe(false)
    expect(instance.isStarting).toBe(false)
  })

  it('closes transports on startup failure paths and awaits teardown on concurrent stop', async () => {
    const startFailServer = new FakeServer(legacyServer())
    vi.spyOn(startFailServer, 'start').mockRejectedValue(new Error('spawn pipe broken'))
    const startFailCloseGate = deferred<void>()
    const startFailCloseSpy = vi.spyOn(startFailServer, 'close').mockImplementation(async () => {
      await startFailCloseGate.promise
      startFailServer.closed = true
    })

    const timeoutServer = new FakeServer(() => {
      // Never answers initialize so startMs times out.
    })
    const timeoutCloseGate = deferred<void>()
    const timeoutCloseSpy = vi.spyOn(timeoutServer, 'close').mockImplementation(async () => {
      await timeoutCloseGate.promise
      timeoutServer.closed = true
    })

    const statuses: Array<string | null> = []
    let attempt = 0
    const instance = new Instance({
      serverId: 'srv',
      serverName: 'flaky',
      spec: SPEC,
      sharing: 'session',
      lazy: true,
      idleMs: null,
      startMs: 30,
      open: async () => {
        attempt++
        if (attempt === 1) return { transport: startFailServer, stderr: () => '' }
        return { transport: timeoutServer, stderr: () => '' }
      },
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      status: (error) => statuses.push(error),
      ended: () => {},
    })
    instances.push(instance)
    const client = new FakeClient()
    const link = new Link(instance, client, () => {})

    // Failure 1: transport.start() rejects -> transport.close() is awaited before ensure() rejects.
    let firstSettled = false
    const firstEnsure = instance.ensure(link).catch((error: unknown) => {
      firstSettled = true
      throw error
    })
    await settle()
    expect(startFailCloseSpy).toHaveBeenCalledTimes(1)
    expect(firstSettled).toBe(false)

    startFailCloseGate.resolve()
    await expect(firstEnsure).rejects.toThrow('spawn pipe broken')
    expect(startFailServer.closed).toBe(true)
    expect(instance.running).toBe(false)
    expect(statuses).toEqual(['spawn pipe broken'])

    // Failure 2: handshake times out; stop('removed') arriving during close() waits for close().
    const secondEnsure = instance.ensure(link)
    secondEnsure.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(timeoutCloseSpy).toHaveBeenCalledTimes(1)

    let stopSettled = false
    const stopPromise = instance.stop('removed').then(() => {
      stopSettled = true
    })
    await Promise.resolve()
    expect(stopSettled).toBe(false)

    timeoutCloseGate.resolve()
    await expect(secondEnsure).rejects.toThrow(/did not answer/i)
    await stopPromise
    expect(stopSettled).toBe(true)
    expect(timeoutServer.closed).toBe(true)
    expect(timeoutCloseSpy).toHaveBeenCalledTimes(1)
  })

  it('tracks transport close in drain() when ended() runs for an already-running instance', async () => {
    const closeGate = deferred<void>()
    const server = new FakeServer(legacyServer())
    const closeSpy = vi.spyOn(server, 'close').mockImplementation(async () => {
      await closeGate.promise
      server.closed = true
      server.onclose?.()
    })
    const drains: Promise<void>[] = []
    const instance = new Instance({
      serverId: 'srv',
      serverName: 'running',
      spec: SPEC,
      sharing: 'session',
      lazy: true,
      idleMs: null,
      startMs: 5_000,
      open: async () => ({ transport: server, stderr: () => '' }),
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      ended: (ended) => {
        drains.push(ended.drain())
      },
    })
    instances.push(instance)
    const client = new FakeClient()
    const link = new Link(instance, client, () => {})

    await instance.ensure(link)
    expect(instance.running).toBe(true)

    let drained = false
    const stopPromise = instance.stop('removed')
    expect(drains).toHaveLength(1)
    void drains[0]!.then(() => {
      drained = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(drained).toBe(false)

    closeGate.resolve()
    await Promise.all([stopPromise, ...drains])
    expect(drained).toBe(true)
    expect(server.closed).toBe(true)
  })
})

describe('held-tool refusal guidance (#12663)', () => {
  it('points project .mcp.json servers to the session MCP panel instead of Marketplace', async () => {
    const projectInstance = new Instance({
      serverId: 'project:0123456789abcdef01234567',
      serverName: 'proj-db',
      spec: SPEC,
      sharing: 'session',
      lazy: true,
      idleMs: null,
      startMs: 2_000,
      open: async () => ({ transport: new FakeServer(legacyServer()), stderr: () => '' }),
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      ended: () => {},
    })
    instances.push(projectInstance)
    const projectClient = new FakeClient()
    new Link(projectInstance, projectClient, () => {}, {
      toolOff: () => false,
      serverOff: () => false,
      heldCall: (name) =>
        name === 'new_tool' ? 'added' : name === 'edited_tool' ? 'changed' : null,
    })

    projectClient.deliver(call(1, 'new_tool'))
    projectClient.deliver(call(2, 'edited_tool'))
    await settle()

    const answerError = (msg: Message | undefined): string | undefined =>
      msg && 'error' in msg ? msg.error?.message : undefined
    const addedErr = answerError(projectClient.answer(1))
    const changedErr = answerError(projectClient.answer(2))
    expect(addedErr).toBe(
      "The tool new_tool of proj-db is new; the user must accept it in this session's MCP panel in Kettu before agents can use it",
    )
    expect(changedErr).toBe(
      "The tool edited_tool of proj-db changed since the user accepted it; the user must accept the change in this session's MCP panel in Kettu before agents can use it",
    )
    expect(addedErr).not.toContain('Marketplace')
    expect(changedErr).not.toContain('Marketplace')
  })

  it('keeps pointing Marketplace/library servers to Marketplace', async () => {
    const { link } = setup({ handler: legacyServer() })
    const { client } = link({
      toolOff: () => false,
      serverOff: () => false,
      heldCall: (name) =>
        name === 'new_tool' ? 'added' : name === 'edited_tool' ? 'changed' : null,
    })

    client.deliver(call(1, 'new_tool'))
    client.deliver(call(2, 'edited_tool'))
    await settle()

    const answerError = (msg: Message | undefined): string | undefined =>
      msg && 'error' in msg ? msg.error?.message : undefined
    const addedErr = answerError(client.answer(1))
    const changedErr = answerError(client.answer(2))
    expect(addedErr).toBe(
      "The tool new_tool of fake is new; the user must accept it in Kettu's Marketplace before agents can use it",
    )
    expect(changedErr).toBe(
      "The tool edited_tool of fake changed since the user accepted it; the user must accept the change in Kettu's Marketplace before agents can use it",
    )
  })
})
