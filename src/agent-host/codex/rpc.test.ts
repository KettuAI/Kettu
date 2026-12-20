// RpcPeer and direct stdio messageStream tests: framing, backpressure, broken/synchronous-throwing
// writers, and clean RpcClosed teardown without surfacing internal stream TypeErrors.

import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { messageStream, RpcClosed, RpcPeer, type MessageStream, type RpcHandlers } from './rpc'

function noopHandlers(overrides: Partial<RpcHandlers> = {}): RpcHandlers {
  return {
    notification: () => {},
    request: () => Promise.reject(new Error('unused')),
    traffic: () => {},
    log: () => {},
    ...overrides,
  }
}

describe('RpcPeer and messageStream', () => {
  it('round-trips JSON-RPC over direct stdio streams, handles split UTF-8 chunks, CRLF, and ignores garbage lines', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const written: string[] = []
    stdin.setEncoding('utf8')
    stdin.on('data', (chunk: string) => written.push(chunk))

    const notifications: Array<{ method: string; params: unknown }> = []
    const { stream, close } = messageStream({ kind: 'stdio', stdin, stdout })
    const peer = new RpcPeer(
      stream,
      noopHandlers({
        notification: (method, params) => notifications.push({ method, params }),
      }),
      close,
    )

    const answer = peer.request<{ label: string }>('account/read', { refreshToken: false })
    await new Promise((resolve) => setImmediate(resolve))
    const sent = JSON.parse(written.join('').trim()) as { id: number; method: string }
    expect(sent.method).toBe('account/read')

    // Non-JSON lines, CRLF, and multi-byte UTF-8 split across chunks are handled cleanly.
    stdout.write('warning: stray startup line\r\n')
    const payload = Buffer.from(
      `${JSON.stringify({ id: sent.id, result: { label: 'ChatGPT Pro \u2713' } })}\r\n`,
      'utf8',
    )
    const splitAt = payload.indexOf(0xe2) + 1
    stdout.write(payload.subarray(0, splitAt))
    stdout.write(payload.subarray(splitAt))
    await expect(answer).resolves.toEqual({ label: 'ChatGPT Pro \u2713' })

    // Trailing JSON message at EOF without a final newline is still delivered before closing.
    stdout.end(JSON.stringify({ method: 'account/updated', params: { ok: true } }))
    await peer.closed
    expect(peer.isClosed).toBe(true)
    expect(notifications).toEqual([{ method: 'account/updated', params: { ok: true } }])
  })

  it('handles stdio backpressure and EPIPE / destroyed stdin without throwing undefined-promise errors', async () => {
    let releaseBackpressure!: () => void
    let markFirstWrite!: () => void
    const firstWriteStarted = new Promise<void>((resolve) => {
      markFirstWrite = resolve
    })
    let calls = 0
    const stdin = new Writable({
      highWaterMark: 1,
      write(_chunk, _enc, cb) {
        calls++
        if (calls === 1) {
          releaseBackpressure = () => cb()
          markFirstWrite()
          return
        }
        cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
      },
    })
    const stdout = new PassThrough()
    const { stream, close } = messageStream({ kind: 'stdio', stdin, stdout })
    const peer = new RpcPeer(stream, noopHandlers(), close)

    const first = peer.request('account/read', { refreshToken: true })
    await firstWriteStarted
    releaseBackpressure()
    await new Promise((resolve) => setImmediate(resolve))

    const second = peer.request('config/read', {})
    await expect(first).rejects.toBeInstanceOf(RpcClosed)
    await expect(second).rejects.toBeInstanceOf(RpcClosed)
    await peer.closed
    expect(peer.isClosed).toBe(true)

    // Subsequent calls after close immediately reject with RpcClosed.
    await expect(peer.request('config/read', {})).rejects.toBeInstanceOf(RpcClosed)
  })

  it('closes cleanly with RpcClosed when a WebStream writer throws synchronously reading promise', async () => {
    let onCloseCalls = 0
    let writeCalls = 0
    const fakeStream = {
      readable: new ReadableStream({ start() {} }),
      writable: {
        getWriter() {
          return {
            write() {
              writeCalls++
              throw new TypeError("Cannot read properties of undefined (reading 'promise')")
            },
            close() {
              return Promise.resolve()
            },
          } as unknown as WritableStreamDefaultWriter<unknown>
        },
      } as unknown as WritableStream<unknown>,
    } satisfies MessageStream

    const peer = new RpcPeer(fakeStream, noopHandlers(), () => {
      onCloseCalls++
    })

    await expect(peer.request('config/read', {})).rejects.toBeInstanceOf(RpcClosed)
    expect(peer.isClosed).toBe(true)
    await peer.closed
    expect(onCloseCalls).toBe(1)
    expect(writeCalls).toBe(1)

    // Subsequent requests and notifications never touch the broken writer again.
    await expect(peer.request('account/read', { refreshToken: false })).rejects.toBeInstanceOf(
      RpcClosed,
    )
    expect(() => peer.notify('initialized')).not.toThrow()
    expect(writeCalls).toBe(1)
  })

  it('closes cleanly when stream writer acquisition throws synchronously or stdio streams are null', async () => {
    const lockedStream = {
      readable: new ReadableStream({ start() {} }),
      writable: {
        getWriter() {
          throw new TypeError("Cannot read properties of undefined (reading 'promise')")
        },
      } as unknown as WritableStream<unknown>,
    } satisfies MessageStream

    const lockedPeer = new RpcPeer(lockedStream, noopHandlers())
    expect(lockedPeer.isClosed).toBe(true)
    await expect(lockedPeer.request('config/read', {})).rejects.toBeInstanceOf(RpcClosed)

    const nullStdio = messageStream({
      kind: 'stdio',
      stdin: null as unknown as NodeJS.WritableStream,
      stdout: null as unknown as NodeJS.ReadableStream,
    })
    const nullPeer = new RpcPeer(nullStdio.stream, noopHandlers(), nullStdio.close)
    expect(nullPeer.isClosed).toBe(true)
    await expect(nullPeer.request('account/read', { refreshToken: false })).rejects.toBeInstanceOf(
      RpcClosed,
    )
  })
})
