import http from 'node:http'
import net from 'node:net'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { Answers } from './answers'
import { Instance, Link } from './engine'
import {
  isRequest,
  META_VERSION,
  MODERN_VERSION,
  readMessage,
  type Message,
  type Request,
} from './jsonrpc'
import { LineTransport, MAX_LINE_BYTES, StatelessTransport } from './transports'

describe('LineTransport', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((fn) => fn()))
  })

  async function halfOpenPair() {
    const server = net.createServer({ allowHalfOpen: true })
    const accepted = new Promise<net.Socket>((resolve) => server.once('connection', resolve))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as net.AddressInfo
    const client = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true })
    const serverSocket = await accepted
    cleanups.push(async () => {
      client.destroy()
      serverSocket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    return { client, serverSocket }
  }

  function collectLines(socket: net.Socket): Promise<Record<string, unknown>[]> {
    return new Promise((resolve, reject) => {
      let data = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => {
        data += chunk
      })
      socket.on('error', reject)
      socket.on('end', () => {
        const lines = data
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== '')
          .map((line) => JSON.parse(line) as Record<string, unknown>)
        resolve(lines)
      })
    })
  }

  it('ends the stream once the client has ended its side', async () => {
    // Upgraded HTTP sockets are half-open: the client's end alone closes nothing.
    const { client, serverSocket } = await halfOpenPair()
    const transport = new LineTransport(serverSocket)
    let closed = false
    transport.onclose = () => (closed = true)
    await transport.start()
    const ended = new Promise<boolean>((resolve) => {
      client.once('end', () => resolve(true))
      setTimeout(() => resolve(false), 10_000)
    })
    client.resume()
    client.end()
    expect(await ended).toBe(true)
    expect(closed).toBe(true)
  })

  it('flushes a trailing unterminated line on half-open EOF and waits for in-flight responses before closing (#11745)', async () => {
    const { client, serverSocket } = await halfOpenPair()
    const transport = new LineTransport(serverSocket)
    const upstreamSeen: Message[] = []
    let upstreamTransport: Transport | null = null

    const instance = new Instance({
      serverId: 'srv',
      serverName: 'fake',
      spec: 'b'.repeat(32),
      sharing: 'link',
      lazy: false,
      idleMs: null,
      startMs: 2_000,
      open: async () => {
        const up: Transport = {
          async start() {},
          async close() {},
          async send(raw) {
            const msg = raw as Message
            upstreamSeen.push(msg)
            if ('id' in msg && 'method' in msg) {
              if (msg.method === 'initialize') {
                setTimeout(() => {
                  up.onmessage?.({
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: {
                      protocolVersion: '2025-11-25',
                      capabilities: { tools: {} },
                      serverInfo: { name: 'fake', version: '1' },
                    },
                  } as JSONRPCMessage)
                }, 15)
              } else if (msg.method === 'tools/list') {
                setTimeout(() => {
                  up.onmessage?.({
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] },
                  } as JSONRPCMessage)
                }, 30)
              }
            }
          },
        }
        upstreamTransport = up
        return { transport: up }
      },
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      ended: () => {},
    })
    cleanups.push(() => instance.stop('removed'))

    let linkClosed = false
    const link = new Link(instance, transport, () => {
      linkClosed = true
    })
    cleanups.push(() => link.close())
    await transport.start()

    const repliesPromise = collectLines(client)
    // Send initialize + trailing tools/list WITHOUT a final newline, then immediately half-close.
    client.end(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'cli', version: '1' },
        },
      })}\n${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      })}`,
    )

    const replies = await repliesPromise
    expect(replies).toHaveLength(2)
    expect(replies.find((r) => r.id === 1)).toMatchObject({
      id: 1,
      result: { serverInfo: { name: 'fake', version: '1' } },
    })
    expect(replies.find((r) => r.id === 2)).toMatchObject({
      id: 2,
      result: { tools: [{ name: 'echo' }] },
    })
    expect(linkClosed).toBe(true)
    expect(upstreamSeen.some((m) => 'method' in m && m.method === 'notifications/cancelled')).toBe(
      false,
    )
    expect(upstreamTransport).not.toBeNull()
  })

  it('fails server-to-client requests immediately as disconnected after half-open EOF so tool calls do not stall (#11745)', async () => {
    const { client, serverSocket } = await halfOpenPair()
    const transport = new LineTransport(serverSocket)
    const serverAskReplies: Message[] = []
    let upstreamTransport: Transport | null = null

    const instance = new Instance({
      serverId: 'srv',
      serverName: 'fake',
      spec: 'c'.repeat(32),
      sharing: 'link',
      lazy: false,
      idleMs: null,
      startMs: 2_000,
      open: async () => {
        const up: Transport = {
          async start() {},
          async close() {},
          async send(raw) {
            const msg = raw as Message
            if (!('method' in msg)) {
              serverAskReplies.push(msg)
              if (msg.id === 'srv-ask-after-eof') {
                // Once the server receives the disconnect error for sampling, finish the tool call.
                const toolReqId = pendingToolId
                if (toolReqId !== null) {
                  queueMicrotask(() => {
                    up.onmessage?.({
                      jsonrpc: '2.0',
                      id: toolReqId,
                      result: { content: [{ type: 'text', text: 'fallback-after-ask-error' }] },
                    } as JSONRPCMessage)
                  })
                }
              }
              return
            }
            if ('id' in msg && msg.method === 'initialize') {
              queueMicrotask(() => {
                up.onmessage?.({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: '2025-11-25',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'fake', version: '1' },
                  },
                } as JSONRPCMessage)
              })
            } else if ('id' in msg && msg.method === 'tools/call') {
              pendingToolId = msg.id
              // First ask the client before EOF (in-flight ask) and another after EOF.
              setTimeout(() => {
                up.onmessage?.({
                  jsonrpc: '2.0',
                  id: 'srv-ask-after-eof',
                  method: 'sampling/createMessage',
                  params: { messages: [] },
                } as JSONRPCMessage)
              }, 20)
            }
          },
        }
        upstreamTransport = up
        return { transport: up }
      },
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      ended: () => {},
    })
    let pendingToolId: string | number | null = null
    cleanups.push(() => instance.stop('removed'))

    const link = new Link(instance, transport, () => {})
    cleanups.push(() => link.close())
    await transport.start()

    const repliesPromise = collectLines(client)
    client.end(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ask_tool', arguments: {} },
      })}\n`,
    )

    const replies = await repliesPromise
    expect(replies).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: 'fallback-after-ask-error' }] },
      },
    ])
    expect(serverAskReplies).toEqual([
      {
        jsonrpc: '2.0',
        id: 'srv-ask-after-eof',
        error: { code: -32603, message: 'The client disconnected' },
      },
    ])
    expect(upstreamTransport).not.toBeNull()
  })

  it('fails already in-flight server-to-client asks as soon as half-open EOF arrives (#11745)', async () => {
    const { client, serverSocket } = await halfOpenPair()
    const transport = new LineTransport(serverSocket)
    const serverAskReplies: Message[] = []
    let pendingToolId: string | number | null = null
    let askSentResolve: (() => void) | null = null
    const askSent = new Promise<void>((resolve) => {
      askSentResolve = resolve
    })

    const instance = new Instance({
      serverId: 'srv',
      serverName: 'fake',
      spec: 'd'.repeat(32),
      sharing: 'link',
      lazy: false,
      idleMs: null,
      startMs: 2_000,
      open: async () => {
        const up: Transport = {
          async start() {},
          async close() {},
          async send(raw) {
            const msg = raw as Message
            if (!('method' in msg)) {
              serverAskReplies.push(msg)
              if (msg.id === 'srv-ask-before-eof' && pendingToolId !== null) {
                queueMicrotask(() => {
                  up.onmessage?.({
                    jsonrpc: '2.0',
                    id: pendingToolId!,
                    result: {
                      content: [{ type: 'text', text: 'finished-after-inflight-ask-fail' }],
                    },
                  } as JSONRPCMessage)
                })
              }
              return
            }
            if ('id' in msg && msg.method === 'initialize') {
              queueMicrotask(() => {
                up.onmessage?.({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: '2025-11-25',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'fake', version: '1' },
                  },
                } as JSONRPCMessage)
              })
            } else if ('id' in msg && msg.method === 'tools/call') {
              pendingToolId = msg.id
              queueMicrotask(() => {
                up.onmessage?.({
                  jsonrpc: '2.0',
                  id: 'srv-ask-before-eof',
                  method: 'elicitation/create',
                  params: { message: 'confirm?' },
                } as JSONRPCMessage)
                askSentResolve?.()
              })
            }
          },
        }
        return { transport: up }
      },
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      ended: () => {},
    })
    cleanups.push(() => instance.stop('removed'))

    const link = new Link(instance, transport, () => {})
    cleanups.push(() => link.close())
    await transport.start()

    const repliesPromise = collectLines(client)
    client.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ask_tool', arguments: {} },
      })}\n`,
    )
    await askSent
    // Half-close while the elicitation request is already in flight waiting for the client.
    client.end()

    const replies = await repliesPromise
    expect(replies).toContainEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'finished-after-inflight-ask-fail' }] },
    })
    expect(serverAskReplies).toEqual([
      {
        jsonrpc: '2.0',
        id: 'srv-ask-before-eof',
        error: { code: -32603, message: 'The client disconnected' },
      },
    ])
  })

  it('cancels in-flight requests as disconnected when drain timeout expires (#11745)', async () => {
    const { client, serverSocket } = await halfOpenPair()
    const transport = new LineTransport(serverSocket, { drainTimeoutMs: 40 })
    const upstreamSeen: Message[] = []

    const instance = new Instance({
      serverId: 'srv',
      serverName: 'fake',
      spec: 'e'.repeat(32),
      sharing: 'link',
      lazy: false,
      idleMs: null,
      startMs: 2_000,
      open: async () => {
        const up: Transport = {
          async start() {},
          async close() {},
          async send(raw) {
            const msg = raw as Message
            upstreamSeen.push(msg)
            if (isRequest(msg) && msg.method === 'initialize') {
              queueMicrotask(() => {
                up.onmessage?.({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: '2025-11-25',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'fake', version: '1' },
                  },
                } as JSONRPCMessage)
              })
            }
            // Deliberately never answer tools/call.
          },
        }
        return { transport: up }
      },
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      ended: () => {},
    })
    cleanups.push(() => instance.stop('removed'))

    let linkClosed = false
    const link = new Link(instance, transport, () => {
      linkClosed = true
    })
    cleanups.push(() => link.close())
    await transport.start()

    const ended = new Promise<void>((resolve) => client.once('end', resolve))
    client.resume()
    client.end(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'hang_tool', arguments: {} },
      })}\n`,
    )

    await ended
    expect(linkClosed).toBe(true)
    expect(
      upstreamSeen.some(
        (m) =>
          'method' in m &&
          m.method === 'notifications/cancelled' &&
          m.params?.reason === 'The client disconnected',
      ),
    ).toBe(true)
  })

  it('cancels immediately on hard socket close or error while draining (#11745)', async () => {
    const { client, serverSocket } = await halfOpenPair()
    const transport = new LineTransport(serverSocket, { drainTimeoutMs: 60_000 })
    const upstreamSeen: Message[] = []
    let toolSeenResolve: (() => void) | null = null
    const toolSeen = new Promise<void>((resolve) => {
      toolSeenResolve = resolve
    })

    const instance = new Instance({
      serverId: 'srv',
      serverName: 'fake',
      spec: 'f'.repeat(32),
      sharing: 'link',
      lazy: false,
      idleMs: null,
      startMs: 2_000,
      open: async () => {
        const up: Transport = {
          async start() {},
          async close() {},
          async send(raw) {
            const msg = raw as Message
            upstreamSeen.push(msg)
            if (isRequest(msg) && msg.method === 'initialize') {
              queueMicrotask(() => {
                up.onmessage?.({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: '2025-11-25',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'fake', version: '1' },
                  },
                } as JSONRPCMessage)
              })
            } else if (isRequest(msg) && msg.method === 'tools/call') {
              toolSeenResolve?.()
            }
          },
        }
        return { transport: up }
      },
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      ended: () => {},
    })
    cleanups.push(() => instance.stop('removed'))

    let closedResolve: (() => void) | null = null
    const linkClosed = new Promise<void>((resolve) => {
      closedResolve = resolve
    })
    const link = new Link(instance, transport, () => closedResolve?.())
    cleanups.push(() => link.close())
    await transport.start()

    client.end(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'slow_tool', arguments: {} },
      })}\n`,
    )
    await toolSeen
    // Forcefully tear down the connection while draining (much sooner than 60s timeout).
    serverSocket.emit('error', new Error('ECONNRESET'))
    await linkClosed
    expect(
      upstreamSeen.some(
        (m) =>
          'method' in m &&
          m.method === 'notifications/cancelled' &&
          m.params?.reason === 'The client disconnected',
      ),
    ).toBe(true)
  })

  it('closes immediately on half-open EOF when only notifications or cancelled requests were sent (#11745)', async () => {
    const { client, serverSocket } = await halfOpenPair()
    const transport = new LineTransport(serverSocket, { drainTimeoutMs: 60_000 })
    const received: Message[] = []
    let closed = false
    transport.onmessage = (msg) => received.push(msg as Message)
    transport.onclose = () => {
      closed = true
    }
    await transport.start()

    const ended = new Promise<void>((resolve) => client.once('end', resolve))
    client.resume()
    client.end(
      `${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'x' } })}\n${JSON.stringify(
        {
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 7 },
        },
      )}\n${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}`,
    )

    await ended
    expect(closed).toBe(true)
    expect(received).toHaveLength(3)
  })

  function fakeSocket() {
    return new PassThrough()
  }

  function jsonLineOfBytes(targetBytes: number, fillChar = 'a'): string {
    const prefix = '{"jsonrpc":"2.0","method":"notify","params":{"s":"'
    const suffix = '"}}'
    const overhead = Buffer.byteLength(prefix, 'utf8') + Buffer.byteLength(suffix, 'utf8')
    const charBytes = Buffer.byteLength(fillChar, 'utf8')
    const fillCount = Math.floor((targetBytes - overhead) / charBytes)
    const padBytes = targetBytes - overhead - fillCount * charBytes
    const line = `${prefix}${fillChar.repeat(fillCount)}${'x'.repeat(padBytes)}${suffix}`
    expect(Buffer.byteLength(line, 'utf8')).toBe(targetBytes)
    return line
  }

  it('rejects an over-limit line even when the newline arrives in the same chunk', async () => {
    const socket = fakeSocket()
    const transport = new LineTransport(socket)
    const received: Message[] = []
    const errors: Error[] = []
    transport.onmessage = (msg) => received.push(msg as Message)
    transport.onerror = (err) => errors.push(err)
    await transport.start()

    const over = jsonLineOfBytes(MAX_LINE_BYTES + 1)
    socket.emit('data', Buffer.from(`${over}\n`, 'utf8'))

    expect(received).toHaveLength(0)
    expect(errors.map((e) => e.message)).toEqual(['A message is too large'])
    expect(socket.destroyed).toBe(true)
  })

  it('enforces MAX_LINE_BYTES by UTF-8 bytes rather than UTF-16 code units', async () => {
    // 3-byte UTF-8 character: string length is ~1/3 of byte length, well below MAX_LINE_BYTES chars.
    const overMultibyte = jsonLineOfBytes(MAX_LINE_BYTES + 1, '\u4e2d')
    expect(overMultibyte.length).toBeLessThan(MAX_LINE_BYTES)

    // Case 1: complete line with newline in one chunk.
    const socket1 = fakeSocket()
    const t1 = new LineTransport(socket1)
    const received1: Message[] = []
    const errors1: Error[] = []
    t1.onmessage = (msg) => received1.push(msg as Message)
    t1.onerror = (err) => errors1.push(err)
    await t1.start()
    socket1.emit('data', Buffer.from(`${overMultibyte}\n`, 'utf8'))
    expect(received1).toHaveLength(0)
    expect(errors1.map((e) => e.message)).toEqual(['A message is too large'])
    expect(socket1.destroyed).toBe(true)

    // Case 2: partial line without newline yet.
    const socket2 = fakeSocket()
    const t2 = new LineTransport(socket2)
    const errors2: Error[] = []
    t2.onerror = (err) => errors2.push(err)
    await t2.start()
    socket2.emit('data', Buffer.from(overMultibyte, 'utf8'))
    expect(errors2.map((e) => e.message)).toEqual(['A message is too large'])
    expect(socket2.destroyed).toBe(true)

    // Case 3: trailing unterminated multibyte line on half-open EOF.
    const socket3 = fakeSocket()
    const t3 = new LineTransport(socket3)
    const received3: Message[] = []
    const errors3: Error[] = []
    t3.onmessage = (msg) => received3.push(msg as Message)
    t3.onerror = (err) => errors3.push(err)
    await t3.start()
    const exactHalf = Buffer.from(overMultibyte, 'utf8')
    const split = Math.floor(exactHalf.length / 2)
    socket3.emit('data', exactHalf.subarray(0, split))
    socket3.emit('data', exactHalf.subarray(split))
    socket3.emit('end')
    expect(received3).toHaveLength(0)
    expect(errors3.map((e) => e.message)).toEqual(['A message is too large'])
    expect(socket3.destroyed).toBe(true)
  })

  it('delivers a line whose UTF-8 byte length is exactly MAX_LINE_BYTES (including CRLF and multibyte)', async () => {
    for (const [fill, eol] of [
      ['a', '\n'],
      ['a', '\r\n'],
      ['\u4e2d', '\n'],
    ] as const) {
      const socket = fakeSocket()
      const transport = new LineTransport(socket)
      const received: Message[] = []
      const errors: Error[] = []
      transport.onmessage = (msg) => received.push(msg as Message)
      transport.onerror = (err) => errors.push(err)
      await transport.start()

      const exact = jsonLineOfBytes(MAX_LINE_BYTES, fill)
      socket.emit('data', Buffer.from(`${exact}${eol}`, 'utf8'))

      expect(errors).toEqual([])
      expect(socket.destroyed).toBe(false)
      expect(received).toHaveLength(1)
    }
  })

  it('stops delivering later lines in the same chunk after an over-limit line', async () => {
    const socket = fakeSocket()
    const transport = new LineTransport(socket)
    const received: Message[] = []
    const errors: Error[] = []
    transport.onmessage = (msg) => received.push(msg as Message)
    transport.onerror = (err) => errors.push(err)
    await transport.start()

    const first = JSON.stringify({ jsonrpc: '2.0', method: 'first' })
    const over = jsonLineOfBytes(MAX_LINE_BYTES + 1)
    const third = JSON.stringify({ jsonrpc: '2.0', method: 'third' })
    socket.emit('data', Buffer.from(`${first}\n${over}\n${third}\n`, 'utf8'))

    expect(received).toHaveLength(1)
    expect((received[0] as { method?: string }).method).toBe('first')
    expect(errors.map((e) => e.message)).toEqual(['A message is too large'])
    expect(socket.destroyed).toBe(true)
  })

  it('handles many small chunks assembling one large line in near-linear time and preserves split UTF-8', async () => {
    const socket = fakeSocket()
    const transport = new LineTransport(socket)
    const received: Message[] = []
    const errors: Error[] = []
    transport.onmessage = (msg) => received.push(msg as Message)
    transport.onerror = (err) => errors.push(err)
    await transport.start()

    // ~6 MiB JSON line containing 3-byte UTF-8 characters split into 60,000 tiny chunks so
    // multi-byte sequences cross chunk boundaries repeatedly.
    const payload = jsonLineOfBytes(6 * 1024 * 1024, '\u4e2d')
    const raw = Buffer.from(`${payload}\n`, 'utf8')
    const chunkSize = 100
    const start = performance.now()
    for (let offset = 0; offset < raw.length; offset += chunkSize) {
      socket.emit('data', raw.subarray(offset, Math.min(raw.length, offset + chunkSize)))
    }
    const elapsedMs = performance.now() - start

    expect(errors).toEqual([])
    expect(received).toHaveLength(1)
    expect(
      ((received[0] as { params?: { s?: string } }).params?.s ?? '').startsWith('\u4e2d\u4e2d'),
    ).toBe(true)
    // Quadratic re-counting over ~60k chunks would take tens of seconds; linear buffering takes <1s.
    expect(elapsedMs).toBeLessThan(5_000)
  })
})

describe('StatelessTransport (#6881)', () => {
  const closers: Array<() => Promise<void>> = []
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()))
  })

  async function createHarness() {
    const transport = new StatelessTransport()
    const received: Message[] = []
    const waiters: Array<() => void> = []
    transport.onmessage = (message) => {
      received.push(message as Message)
      for (const wake of waiters.splice(0)) wake()
    }
    await transport.start()

    const server = http.createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk: string) => {
        body += chunk
      })
      req.on('end', () => {
        const message = readMessage(JSON.parse(body))
        if (!message) {
          res.writeHead(400).end()
          return
        }
        transport.deliver(res, message)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    closers.push(async () => {
      await transport.close()
      await new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
    })
    const { port } = server.address() as net.AddressInfo
    const url = `http://127.0.0.1:${port}/mcp`

    const waitFor = async (predicate: () => boolean, timeoutMs = 10_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (!predicate()) {
        if (Date.now() >= deadline) throw new Error('Timed out waiting for message')
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 25)
          waiters.push(() => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
    }

    const post = (message: Message) =>
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(message),
      })

    return { transport, port, url, received, waitFor, post }
  }

  it('isolates concurrent POSTs reusing the same id regardless of response order and preserves id type', async () => {
    const { transport, received, waitFor, post } = await createHarness()

    // B replies before A, both using numeric id: 1.
    const reqA = post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a' } })
    const reqB = post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'b' } })
    await waitFor(() => received.length === 2)

    const msgA = received.find((m): m is Request => isRequest(m) && m.params?.name === 'a')!
    const msgB = received.find((m): m is Request => isRequest(m) && m.params?.name === 'b')!
    expect(msgA.id).not.toBe(msgB.id)

    await transport.send({ jsonrpc: '2.0', id: msgB.id, result: { from: 'b' } } as JSONRPCMessage)
    await transport.send({ jsonrpc: '2.0', id: msgA.id, result: { from: 'a' } } as JSONRPCMessage)

    const [resA, resB] = await Promise.all([reqA, reqB])
    expect(resA.status).toBe(200)
    expect(resB.status).toBe(200)
    expect(await resA.json()).toEqual({ jsonrpc: '2.0', id: 1, result: { from: 'a' } })
    expect(await resB.json()).toEqual({ jsonrpc: '2.0', id: 1, result: { from: 'b' } })

    // A replies before B, checking string ids and falsy numeric id 0.
    received.length = 0
    const reqStr1 = post({
      jsonrpc: '2.0',
      id: 'same',
      method: 'tools/call',
      params: { name: 's1' },
    })
    const reqStr2 = post({
      jsonrpc: '2.0',
      id: 'same',
      method: 'tools/call',
      params: { name: 's2' },
    })
    const reqZero = post({ jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'z' } })
    await waitFor(() => received.length === 3)

    const s1 = received.find((m): m is Request => isRequest(m) && m.params?.name === 's1')!
    const s2 = received.find((m): m is Request => isRequest(m) && m.params?.name === 's2')!
    const z = received.find((m): m is Request => isRequest(m) && m.params?.name === 'z')!

    await transport.send({ jsonrpc: '2.0', id: s1.id, result: { from: 's1' } } as JSONRPCMessage)
    await transport.send({ jsonrpc: '2.0', id: s2.id, result: { from: 's2' } } as JSONRPCMessage)
    await transport.send({ jsonrpc: '2.0', id: z.id, result: { from: 'z' } } as JSONRPCMessage)

    expect(await (await reqStr1).json()).toEqual({
      jsonrpc: '2.0',
      id: 'same',
      result: { from: 's1' },
    })
    expect(await (await reqStr2).json()).toEqual({
      jsonrpc: '2.0',
      id: 'same',
      result: { from: 's2' },
    })
    expect(await (await reqZero).json()).toEqual({ jsonrpc: '2.0', id: 0, result: { from: 'z' } })
  })

  it('cancels only the closed request when two concurrent POSTs share id: 1', async () => {
    const { transport, port, received, waitFor, post } = await createHarness()

    const reqA = http.request({
      host: '127.0.0.1',
      port,
      path: '/mcp',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
    reqA.on('error', () => {})
    reqA.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a' } }))

    const reqB = post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'b' } })
    await waitFor(() => received.length === 2)

    const msgA = received.find((m): m is Request => isRequest(m) && m.params?.name === 'a')!
    const msgB = received.find((m): m is Request => isRequest(m) && m.params?.name === 'b')!

    // Abort A's socket; only A's wire id must be cancelled.
    reqA.destroy()
    await waitFor(() =>
      received.some((m) => 'method' in m && m.method === 'notifications/cancelled'),
    )
    const cancels = received.filter((m) => 'method' in m && m.method === 'notifications/cancelled')
    expect(cancels).toEqual([
      {
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: msgA.id, reason: 'The request was closed' },
      },
    ])

    // B still completes normally with its original id: 1.
    await transport.send({ jsonrpc: '2.0', id: msgB.id, result: { ok: 'b' } } as JSONRPCMessage)
    const resB = await reqB
    expect(resB.status).toBe(200)
    expect(await resB.json()).toEqual({ jsonrpc: '2.0', id: 1, result: { ok: 'b' } })
  })

  it('routes SSE progress to the matching request and restores original ids on concurrent streams', async () => {
    const { transport, post } = await createHarness()
    const upstreamSeen: Request[] = []
    let upstreamTransport: Transport | null = null
    const instance = new Instance({
      serverId: 'srv',
      serverName: 'fake',
      spec: 'a'.repeat(32),
      sharing: 'folder',
      lazy: false,
      idleMs: null,
      startMs: 2000,
      open: async () => {
        const up: Transport = {
          async start() {},
          async close() {},
          async send(raw) {
            const msg = raw as Message
            if (!('id' in msg) || !('method' in msg)) return
            upstreamSeen.push(msg)
            if (msg.method === 'initialize') {
              queueMicrotask(() =>
                up.onmessage?.({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: '2025-11-25',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'fake', version: '1' },
                  },
                } as JSONRPCMessage),
              )
            }
          },
        }
        upstreamTransport = up
        return { transport: up }
      },
      answers: new Answers(null),
      client: { name: 'kettu', version: '0.0.0' },
      log: () => {},
      ended: () => {},
    })
    closers.push(() => instance.stop('removed'))
    const link = new Link(instance, transport, () => {})
    closers.push(async () => link.close())

    // Fire two concurrent modern stateless POSTs both with id: 1 and distinct progressTokens.
    const meta = (progressToken: string) => ({
      [META_VERSION]: MODERN_VERSION,
      progressToken,
    })
    const reqA = post({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'first', _meta: meta('tok-a') },
    })
    const reqB = post({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'second', _meta: meta('tok-b') },
    })

    for (let wait = 0; wait < 1_000; wait++) {
      if (upstreamSeen.filter((m) => m.method === 'tools/call').length === 2) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const callA = upstreamSeen.find((m) => m.method === 'tools/call' && m.params?.name === 'first')!
    const callB = upstreamSeen.find(
      (m) => m.method === 'tools/call' && m.params?.name === 'second',
    )!
    const tokA = (callA.params?._meta as { progressToken: string }).progressToken
    const tokB = (callB.params?._meta as { progressToken: string }).progressToken

    // Emit progress for A (first open request) and B, then finish B before A.
    upstreamTransport!.onmessage?.({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: tokA, progress: 10 },
    } as JSONRPCMessage)
    upstreamTransport!.onmessage?.({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: tokB, progress: 20 },
    } as JSONRPCMessage)
    upstreamTransport!.onmessage?.({
      jsonrpc: '2.0',
      id: callB.id,
      result: { content: [{ type: 'text', text: 'B' }] },
    } as JSONRPCMessage)
    upstreamTransport!.onmessage?.({
      jsonrpc: '2.0',
      id: callA.id,
      result: { content: [{ type: 'text', text: 'A' }] },
    } as JSONRPCMessage)

    const [resA, resB] = await Promise.all([reqA, reqB])
    expect(resA.headers.get('content-type')).toBe('text/event-stream')
    expect(resB.headers.get('content-type')).toBe('text/event-stream')

    const parseSse = (body: string) =>
      body
        .split('\n\n')
        .filter((chunk) => chunk.includes('data: '))
        .map((chunk) => JSON.parse(chunk.split('data: ')[1]!) as Record<string, unknown>)

    const eventsA = parseSse(await resA.text())
    const eventsB = parseSse(await resB.text())
    expect(eventsA[0]).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 'tok-a', progress: 10 },
    })
    expect(eventsA[1]).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'A' }] },
    })
    expect(eventsB[0]).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 'tok-b', progress: 20 },
    })
    expect(eventsB[1]).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'B' }] },
    })
    expect((instance as unknown as { tokens: Map<string, unknown> }).tokens.size).toBe(0)
  })

  it('translates explicit POST notifications/cancelled only when the original id is unambiguous', async () => {
    const { transport, received, waitFor, post } = await createHarness()

    const req1 = post({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'one' } })
    await waitFor(() => received.length === 1)
    const msg1 = received[0] as Request

    // Forged synthetic wireId must not match or cancel the request.
    const forged = await post({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: msg1.id },
    })
    expect(forged.status).toBe(202)
    expect(received.filter((m) => 'method' in m && m.method === 'notifications/cancelled')).toEqual(
      [],
    )

    // Unambiguous client id translates to the synthetic wireId.
    const cancel = await post({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 7 },
    })
    expect(cancel.status).toBe(202)
    expect(received.filter((m) => 'method' in m && m.method === 'notifications/cancelled')).toEqual(
      [{ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: msg1.id } }],
    )
    await transport.send({ jsonrpc: '2.0', id: msg1.id, result: {} } as JSONRPCMessage)
    await req1

    // Ambiguous concurrent requests with the same original id must not forward cancel blindly.
    received.length = 0
    const reqA = post({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'a' } })
    const reqB = post({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'b' } })
    await waitFor(() => received.length === 2)
    const msgA = received.find((m): m is Request => isRequest(m) && m.params?.name === 'a')!
    const msgB = received.find((m): m is Request => isRequest(m) && m.params?.name === 'b')!

    const ambiguous = await post({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 9 },
    })
    expect(ambiguous.status).toBe(202)
    expect(received.filter((m) => 'method' in m && m.method === 'notifications/cancelled')).toEqual(
      [],
    )
    await transport.send({ jsonrpc: '2.0', id: msgA.id, result: { ok: 'a' } } as JSONRPCMessage)
    await transport.send({ jsonrpc: '2.0', id: msgB.id, result: { ok: 'b' } } as JSONRPCMessage)
    await Promise.all([reqA, reqB])
  })
})
