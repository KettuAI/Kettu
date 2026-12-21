// How Kettu reads OpenCode's server: its address, its errors and its event stream.

import { EventEmitter } from 'node:events'
import http from 'node:http'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { OPENCODE } from '../agents/opencode'
import type { HostedSpawnOptions } from '../driver'
import { ServerError, SseParser, httpApi, listeningUrl, locationQuery, startServer } from './server'
import type { ServerEvent } from './protocol'

describe('the event stream', () => {
  it('reads events whole however the chunks fall, and skips heartbeats', () => {
    const parser = new SseParser()
    expect(parser.push(': heartbeat\n\ndata: {"type":"a"')).toEqual([])
    expect(parser.push('}\n\ndata: {"type":"b"}\n')).toEqual(['{"type":"a"}'])
    expect(parser.push('\n')).toEqual(['{"type":"b"}'])
  })

  it('takes Windows line ends and data over several lines', () => {
    const parser = new SseParser()
    expect(parser.push('data: one\r\ndata: two\r\n\r\n')).toEqual(['one\ntwo'])
  })

  it('flushes a trailing buffered event at EOF without a final blank line', () => {
    const parser = new SseParser()
    expect(parser.push('data: {"type":"session.text.delta","data":{"delta":"last"}}')).toEqual([])
    expect(parser.flush()).toEqual(['{"type":"session.text.delta","data":{"delta":"last"}}'])
    expect(parser.flush()).toEqual([])
  })
})

describe('the server address', () => {
  it('is the loopback address the server prints as JSON, and nothing else', () => {
    expect(listeningUrl('{"url":"http://127.0.0.1:56654"}')).toBe('http://127.0.0.1:56654')
    expect(listeningUrl('{"url":"http://0.0.0.0:4096"}')).toBeNull()
    expect(listeningUrl('{"url":"http://127.0.0.1:1/x"}')).toBeNull()
    expect(listeningUrl('server listening on http://127.0.0.1:4096')).toBeNull()
  })

  it('names a folder as the location parameter takes it', () => {
    expect(locationQuery('/work/my app')).toBe('location%5Bdirectory%5D=%2Fwork%2Fmy%20app')
  })
})

describe('requests', () => {
  const answer = (status: number, body: string): typeof fetch =>
    (async () => new Response(body === '' ? null : body, { status })) as typeof fetch

  it('signs in with the password over HTTP Basic, as the user OpenCode fixes', async () => {
    let seen: RequestInit | undefined
    const api = httpApi('http://127.0.0.1:1', 'secret', (async (_url, init) => {
      seen = init
      return new Response('{"data":1}')
    }) as typeof fetch)
    expect(await api.request('POST', '/api/session', { a: 1 })).toEqual({ data: 1 })
    expect(seen?.headers).toMatchObject({
      authorization: `Basic ${Buffer.from('opencode:secret').toString('base64')}`,
      'content-type': 'application/json',
    })
    expect(seen?.body).toBe('{"a":1}')
  })

  it('answers nothing for an empty response', async () => {
    const api = httpApi('http://127.0.0.1:1', 'p', answer(204, ''))
    expect(await api.request('DELETE', '/api/session/ses_1')).toBeUndefined()
  })

  it("rejects with the server's own error", async () => {
    const api = httpApi(
      'http://127.0.0.1:1',
      'p',
      answer(404, '{"_tag":"SessionNotFoundError","message":"Session not found: ses_1"}'),
    )
    const error = await api.request('GET', '/api/session/ses_1').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ServerError)
    expect(error).toMatchObject({
      status: 404,
      tag: 'SessionNotFoundError',
      message: 'Session not found: ses_1',
    })
  })

  it('hands each event of the stream to its reader until the stream ends', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (text: string): void => controller.enqueue(new TextEncoder().encode(text))
        send('data: {"type":"server.connected","data":{}}\n\n: heartbeat\n\n')
        send('data: {"type":"session.renamed","data":{"sessionID":"ses_1","title":"T"}}\n\n')
        send('data: not json\n\n')
        controller.close()
      },
    })
    const api = httpApi('http://127.0.0.1:1', 'p', (async () => new Response(body)) as typeof fetch)
    const events: ServerEvent[] = []
    await api.events((event) => events.push(event), new AbortController().signal)
    expect(events.map((event) => event.type)).toEqual(['server.connected', 'session.renamed'])
  })

  it('flushes a trailing SSE event and split UTF-8 bytes when the stream hits abrupt EOF', async () => {
    const payload = new TextEncoder().encode(
      'data: {"type":"session.text.delta","data":{"sessionID":"ses_1","assistantMessageID":"m1","ordinal":0,"delta":"你好世界"}}',
    )
    const splitAt = payload.length - 4
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('data: {"type":"server.connected","data":{}}\n\n'),
        )
        controller.enqueue(payload.subarray(0, splitAt))
        controller.enqueue(payload.subarray(splitAt))
        controller.close()
      },
    })
    const api = httpApi('http://127.0.0.1:1', 'p', (async () => new Response(body)) as typeof fetch)
    const events: ServerEvent[] = []
    await api.events((event) => events.push(event), new AbortController().signal)
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({
      type: 'session.text.delta',
      data: { delta: '你好世界' },
    })
  })
})

describe('startServer', () => {
  it('preserves a Node script runner prefix before serve when spec wraps a .cjs/.mjs entry (#7495)', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ version: '2.5.0' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') {
      server.close()
      throw new Error('Expected TCP loopback address')
    }
    const url = `http://127.0.0.1:${address.port}`
    try {
      const calls: HostedSpawnOptions[] = []
      const makeSpawn = () => (options: HostedSpawnOptions) => {
        calls.push(options)
        const child = new EventEmitter() as ChildProcess
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        Object.assign(child, { stdin, stdout, stderr, pid: 1234 })
        queueMicrotask(() => {
          stdout.write(`${JSON.stringify({ url })}\n`)
        })
        return child
      }

      const wrapped = await startServer({
        def: OPENCODE,
        hooks: {
          traffic: () => {},
          account: () => {},
          authState: () => {},
          ignored: () => {},
          log: () => {},
        },
        spec: {
          command: 'C:\\Program Files\\nodejs\\node.exe',
          args: ['D:\\Tools\\opencode\\opencode.cjs', 'acp'],
          env: {},
          shell: false,
          display: {
            command: 'C:\\Program Files\\nodejs\\node.exe',
            args: ['D:\\Tools\\opencode\\opencode.cjs', 'acp'],
            env: {},
          },
        },
        env: {},
        platform: 'win32',
        spawn: makeSpawn(),
      })
      wrapped.stop()
      expect(wrapped.version).toBe('2.5.0')
      expect(calls[0]?.command).toBe('C:\\Program Files\\nodejs\\node.exe')
      expect(calls[0]?.args).toEqual([
        'D:\\Tools\\opencode\\opencode.cjs',
        'serve',
        '--stdio',
        '--hostname',
        '127.0.0.1',
        '--port',
        '0',
      ])

      const direct = await startServer({
        def: OPENCODE,
        hooks: {
          traffic: () => {},
          account: () => {},
          authState: () => {},
          ignored: () => {},
          log: () => {},
        },
        spec: {
          command: 'C:\\Tools\\opencode.exe',
          args: ['acp'],
          env: {},
          shell: false,
          display: { command: 'C:\\Tools\\opencode.exe', args: ['acp'], env: {} },
        },
        env: {},
        platform: 'win32',
        spawn: makeSpawn(),
      })
      direct.stop()
      expect(direct.version).toBe('2.5.0')
      expect(calls[1]?.command).toBe('C:\\Tools\\opencode.exe')
      expect(calls[1]?.args).toEqual(['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
