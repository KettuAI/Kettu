// How Kettu reads OpenCode's server: its address, its errors and its event stream.

import { EventEmitter } from 'node:events'
import http from 'node:http'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { logSecrets } from '@shared/log/process-log'
import { OPENCODE } from '../agents/opencode'
import type { HostedContext, HostedSpawnOptions } from '../driver'
import {
  ServerError,
  SseParser,
  httpApi,
  listeningUrl,
  locationQuery,
  startAccountServer,
  startServer,
} from './server'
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

  it('does not split CRLF across chunk boundaries into fake event breaks', () => {
    const parser = new SseParser()
    expect(parser.push('data: {"type":"session.text.delta",\r')).toEqual([])
    expect(parser.push('\ndata: "data":{"delta":"hi"}}\r\n\r\n')).toEqual([
      '{"type":"session.text.delta",\n"data":{"delta":"hi"}}',
    ])
    expect(parser.flush()).toEqual([])
  })

  it('handles split CRLF around event boundaries, empty chunks, and headers', () => {
    // Split in the second CRLF of \r\n\r\n: \r\n\r | \n
    const splitSecond = new SseParser()
    expect(splitSecond.push('data: first\r\n\r')).toEqual(['first'])
    expect(splitSecond.push('\ndata: second\r\n\r\n')).toEqual(['second'])
    expect(splitSecond.flush()).toEqual([])

    // Split across both CRLFs: \r | \n\r | \n
    const splitBoth = new SseParser()
    expect(splitBoth.push('data: first\r')).toEqual([])
    expect(splitBoth.push('\n\r')).toEqual(['first'])
    expect(splitBoth.push('\ndata: second\r\n\r\n')).toEqual(['second'])
    expect(splitBoth.flush()).toEqual([])

    // Empty chunk between \r and \n does not drop the pending CR state
    const emptyBetween = new SseParser()
    expect(emptyBetween.push('data: line1\r')).toEqual([])
    expect(emptyBetween.push('')).toEqual([])
    expect(emptyBetween.push('\ndata: line2\r\n\r\n')).toEqual(['line1\nline2'])
    expect(emptyBetween.flush()).toEqual([])

    // Comment or header line ending with split CRLF stays in the same event block
    const withHeaders = new SseParser()
    expect(withHeaders.push('event: message\r')).toEqual([])
    expect(withHeaders.push('\nid: 7\r')).toEqual([])
    expect(withHeaders.push('\n: keepalive\r')).toEqual([])
    expect(withHeaders.push('\ndata: a\r')).toEqual([])
    expect(withHeaders.push('\n: mid-comment\r')).toEqual([])
    expect(withHeaders.push('\ndata: b\r\n\r\n')).toEqual(['a\nb'])
    expect(withHeaders.flush()).toEqual([])
  })

  it('distinguishes bare CR, LF, CRLF, and mixed line endings per EventSource rules', () => {
    // Bare CR line endings and event boundary (\r\r)
    const bareCr = new SseParser()
    expect(bareCr.push('data: a\rdata: b\r\rdata: c\r')).toEqual(['a\nb'])
    expect(bareCr.push('\rdata: d\r\r')).toEqual(['c', 'd'])
    expect(bareCr.flush()).toEqual([])

    // Bare CR followed by CRLF (\r | \r\n)
    const crThenCrlf = new SseParser()
    expect(crThenCrlf.push('data: a\r')).toEqual([])
    expect(crThenCrlf.push('\r\ndata: b\r\n\r\n')).toEqual(['a', 'b'])
    expect(crThenCrlf.flush()).toEqual([])

    // LF followed by CR (\n\r) is two line endings, so it ends the event
    const lfThenCr = new SseParser()
    expect(lfThenCr.push('data: a\n\rdata: b\n\n')).toEqual(['a', 'b'])
    expect(lfThenCr.flush()).toEqual([])

    // Field value formatting: single leading space stripped, extra spaces and tabs preserved
    const formatting = new SseParser()
    expect(
      formatting.push(
        '\uFEFFdata:no-space\r\ndata:  two-spaces\r\ndata:\ttab\r\ndata:\r\ndata\r\n\r\n',
      ),
    ).toEqual(['no-space\n two-spaces\n\ttab\n\n'])
    expect(formatting.flush()).toEqual([])
  })

  it('produces identical events for every single-char, 2-way, and boundary split', () => {
    const stream = [
      ': heartbeat\r\n\r\n',
      'event: delta\r\n',
      'data: {"type":"a",\r\n',
      'data: "v":1}\r\n\r\n',
      'data: lf-1\ndata: lf-2\n\n',
      'data: cr-1\rdata: cr-2\r\r',
      'data: mixed-1\r\n: ignored\r\ndata: mixed-2\r\n\n',
      'data: trailing-1\r\ndata: trailing-2',
    ].join('')

    const parseAll = (chunks: readonly string[]): string[] => {
      const parser = new SseParser()
      const out: string[] = []
      for (const chunk of chunks) out.push(...parser.push(chunk))
      out.push(...parser.flush())
      return out
    }

    const expected = parseAll([stream])
    expect(expected).toEqual([
      '{"type":"a",\n"v":1}',
      'lf-1\nlf-2',
      'cr-1\ncr-2',
      'mixed-1\nmixed-2',
      'trailing-1\ntrailing-2',
    ])

    // Character-by-character (1 char per push)
    expect(parseAll([...stream])).toEqual(expected)

    // Every possible 2-chunk split point
    for (let i = 0; i <= stream.length; i++) {
      expect(parseAll([stream.slice(0, i), stream.slice(i)])).toEqual(expected)
      expect(parseAll([stream.slice(0, i), '', stream.slice(i)])).toEqual(expected)
    }

    // Every 3-chunk split centered around CR/LF characters
    const newlinePositions: number[] = []
    for (let i = 0; i < stream.length; i++) {
      if (stream[i] === '\r' || stream[i] === '\n') newlinePositions.push(i)
    }
    for (const pos of newlinePositions) {
      for (const delta of [1, 2]) {
        const second = Math.min(stream.length, pos + delta)
        expect(
          parseAll([stream.slice(0, pos + 1), stream.slice(pos + 1, second), stream.slice(second)]),
        ).toEqual(expected)
      }
    }
  })

  it('flushes a trailing buffered event at EOF without a final blank line', () => {
    const parser = new SseParser()
    expect(parser.push('data: {"type":"session.text.delta","data":{"delta":"last"}}')).toEqual([])
    expect(parser.flush()).toEqual(['{"type":"session.text.delta","data":{"delta":"last"}}'])
    expect(parser.flush()).toEqual([])

    // Trailing split CRLF across chunks before EOF without a final blank line
    const splitTail = new SseParser()
    expect(splitTail.push('data: one\r')).toEqual([])
    expect(splitTail.push('\ndata: two\r')).toEqual([])
    expect(splitTail.flush()).toEqual(['one\ntwo'])
    expect(splitTail.flush()).toEqual([])

    // Already terminated by \r\n\r before EOF should not emit twice on flush
    const alreadyEnded = new SseParser()
    expect(alreadyEnded.push('data: done\r\n\r')).toEqual(['done'])
    expect(alreadyEnded.flush()).toEqual([])

    // Comments-only tail emits nothing on flush
    const commentOnly = new SseParser()
    expect(commentOnly.push(': heartbeat\r')).toEqual([])
    expect(commentOnly.flush()).toEqual([])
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

  it('keeps multi-line JSON events intact when CRLF is split across HTTP stream chunks', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"type":"session.text.delta",\r'))
        controller.enqueue(
          encoder.encode(
            '\ndata: "data":{"sessionID":"ses_1","assistantMessageID":"m1","ordinal":0,"delta":"hi"}}\r\n\r',
          ),
        )
        controller.enqueue(encoder.encode('\ndata: {"type":"server.connected","data":{}}\r\n\r\n'))
        controller.close()
      },
    })
    const api = httpApi('http://127.0.0.1:1', 'p', (async () => new Response(body)) as typeof fetch)
    const events: ServerEvent[] = []
    await api.events((event) => events.push(event), new AbortController().signal)
    expect(events).toEqual([
      {
        type: 'session.text.delta',
        data: {
          sessionID: 'ses_1',
          assistantMessageID: 'm1',
          ordinal: 0,
          delta: 'hi',
        },
      },
      { type: 'server.connected', data: {} },
    ])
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

describe('server startup and cleanup', () => {
  const URL_LINE = '{"url":"http://127.0.0.1:4096"}\n'

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** A child that ignores the end of its stdin and only ends once its spawn signal aborts. */
  function stuckServer(): {
    context: HostedContext
    child: ChildProcess
    stopped: () => boolean
    passwordMasked: () => boolean
  } {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: 1234,
    }) as unknown as ChildProcess
    let stopped = false
    let password: string | undefined
    const context: HostedContext = {
      def: OPENCODE,
      hooks: {
        traffic: () => {},
        account: () => {},
        authState: () => {},
        ignored: () => {},
        log: () => {},
      },
      spec: {
        command: 'opencode',
        args: ['acp'],
        env: {},
        shell: false,
        display: { command: 'opencode', args: ['acp'], env: {} },
      },
      env: {},
      spawn: ({ signal, env }) => {
        password = env.OPENCODE_PASSWORD
        signal?.addEventListener('abort', () => {
          stopped = true
          child.emit('exit', null, 'SIGTERM')
        })
        return child
      },
    }
    // A full log mask list can evict an unrelated value when this password is added.
    const passwordMasked = () => !!password && new Set(logSecrets()).has(password)
    return { context, child, stopped: () => stopped, passwordMasked }
  }

  it('stops the process and its output reader when the address never comes', async () => {
    vi.useFakeTimers()
    const { context, child, stopped } = stuckServer()
    const failed = startServer(context).catch((error: unknown) => error)
    expect(child.stdout!.listenerCount('data')).toBe(1)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await failed).toMatchObject({ message: 'OpenCode did not start its server' })
    expect(child.stdout!.listenerCount('data')).toBe(0)
    expect(child.stdin!.writableEnded).toBe(true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(stopped()).toBe(true)
  })

  it.each([
    ['fails', () => new Response('{}', { status: 500 })],
    ['names no version', () => new Response('{}')],
  ])('stops a process that ignores EOF when its info %s', async (_case, answer) => {
    vi.useFakeTimers()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer())
    const { context, child, stopped } = stuckServer()
    const failed = startServer(context).catch((error: unknown) => error)
    child.stdout!.emit('data', URL_LINE)
    expect(await failed).toBeInstanceOf(Error)
    expect(child.stdin!.writableEnded).toBe(true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(stopped()).toBe(true)
  })

  it('leaves a process that exits by itself to report its own exit', async () => {
    vi.useFakeTimers()
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('refused'))
    const { context, child, stopped } = stuckServer()
    const failed = startServer(context).catch((error: unknown) => error)
    child.stdout!.emit('data', URL_LINE)
    expect(await failed).toMatchObject({ message: 'refused' })
    child.emit('exit', 1, null)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(stopped()).toBe(false)
  })

  it.each([false, true])(
    'keeps a temporary password masked only while stderr can drain (spawned: %s)',
    async (spawned) => {
      vi.useFakeTimers()
      const { context, child, passwordMasked } = stuckServer()
      if (!spawned) Object.assign(child, { pid: undefined })
      const starting = startAccountServer(context)
      expect(passwordMasked()).toBe(true)
      child.emit('error', new Error('process error'))
      await expect(starting).rejects.toThrow('process error')
      expect(passwordMasked()).toBe(spawned)
      child.emit('close', -1, null)
      expect(passwordMasked()).toBe(false)
    },
  )

  it('stops waiting for the account server address on cancellation', async () => {
    vi.useFakeTimers()
    const { context, child, stopped } = stuckServer()
    const cancel = new AbortController()
    const starting = startAccountServer(context, cancel.signal).catch((error: unknown) => error)
    expect(child.stdout!.listenerCount('data')).toBe(1)
    cancel.abort()
    await vi.advanceTimersByTimeAsync(0)
    expect(child.stdout!.listenerCount('data')).toBe(0)
    expect(await starting).toBe(cancel.signal.reason)
    expect(child.stdin!.writableEnded).toBe(true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(stopped()).toBe(true)
    child.emit('close', null, 'SIGTERM')
  })

  it('aborts the account server version request during shutdown', async () => {
    vi.useFakeTimers()
    const { context, child, stopped } = stuckServer()
    const quit = new AbortController()
    const requested = Promise.withResolvers<AbortSignal>()
    const reply = Promise.withResolvers<Response>()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      requested.resolve(init!.signal!)
      return reply.promise
    })
    const starting = startAccountServer(context, quit.signal)
    child.stdout!.emit('data', URL_LINE)
    const signal = await requested.promise
    quit.abort()
    reply.reject(quit.signal.reason)
    await expect(starting).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(1_000)
    child.emit('close', null, 'SIGTERM')
    expect(signal.aborted).toBe(true)
    expect(stopped()).toBe(true)
  })

  it('stops a temporary account server even if it ignores EOF after a successful start', async () => {
    vi.useFakeTimers()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"version":"2.6.7"}'))
    const { context, child, stopped, passwordMasked } = stuckServer()
    const starting = startAccountServer(context)
    child.stdout!.emit('data', URL_LINE)
    const server = await starting
    expect(passwordMasked()).toBe(true)
    server.stop()
    expect(child.stdin!.writableEnded).toBe(true)
    expect(stopped()).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(stopped()).toBe(true)
    await server.exited
    expect(passwordMasked()).toBe(true)
    child.emit('close', null, 'SIGTERM')
    expect(passwordMasked()).toBe(false)
  })

  it('keeps a server that started running', async () => {
    vi.useFakeTimers()
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('{"version":"2.5.0"}'),
    )
    const { context, child, stopped } = stuckServer()
    const starting = startServer(context)
    child.stdout!.emit('data', URL_LINE)
    expect((await starting).version).toBe('2.5.0')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(stopped()).toBe(false)
    expect(child.stdin!.writableEnded).toBe(false)
  })
})
