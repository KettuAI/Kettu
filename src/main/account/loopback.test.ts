import http from 'node:http'
import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { listenLoopback, type Loopback } from './loopback'

function connectSocket(redirectUri: string): Promise<net.Socket> {
  const { hostname, port } = new URL(redirectUri)
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: hostname, port: Number(port) })
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

function waitClose(emitter: {
  once(event: 'close', listener: () => void): unknown
}): Promise<void> {
  return new Promise((resolve) => {
    emitter.once('close', () => resolve())
  })
}

describe('listenLoopback', () => {
  const active: Loopback[] = []
  const sockets: net.Socket[] = []

  const open = async (options: Parameters<typeof listenLoopback>[0]): Promise<Loopback> => {
    const loopback = await listenLoopback(options)
    active.push(loopback)
    return loopback
  }

  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy()
    for (const loopback of active.splice(0)) loopback.close()
  })

  it('closes the listening port immediately when the browser disconnects before answer()', async () => {
    const instances: Loopback[] = []

    // Repeat across multiple sign-ins with both TCP RST (http.get.destroy) and TCP FIN (socket.end).
    for (let i = 0; i < 3; i++) {
      const state = `state-disconnect-${i}`
      const loopback = await open({ state, timeoutMs: 5_000 })
      instances.push(loopback)
      expect(loopback.listening).toBe(true)

      if (i % 2 === 0) {
        const req = http.get(`${loopback.redirectUri}?code=code-${i}&state=${state}`)
        req.on('error', () => {})
        expect(await loopback.result).toEqual({ kind: 'code', code: `code-${i}` })
        const closed = waitClose(req)
        req.destroy()
        await closed
      } else {
        const sock = await connectSocket(loopback.redirectUri)
        sockets.push(sock)
        const closed = waitClose(sock)
        sock.write(
          `GET /callback?code=code-${i}&state=${state} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`,
        )
        expect(await loopback.result).toEqual({ kind: 'code', code: `code-${i}` })
        sock.end()
        await closed
      }

      // Let the server observe socket close before answering, just as after an async token exchange.
      await new Promise((resolve) => setTimeout(resolve, 20))
      loopback.answer({ location: 'https://www.kettu.sh/signin/app/?done=1' })
      expect(loopback.listening).toBe(false)
      await loopback.closed
    }

    expect(instances.filter((lb) => lb.listening)).toHaveLength(0)
  })

  it('preserves the 302 redirect and closes idle and lingering connections on answer()', async () => {
    const loopback = await open({ state: 'state-ok', timeoutMs: 5_000 })

    // Simulate a browser speculative idle TCP socket and a socket with an incomplete request.
    const idleSocket = await connectSocket(loopback.redirectUri)
    sockets.push(idleSocket)
    idleSocket.on('error', () => {})
    idleSocket.resume()
    const idleClosed = waitClose(idleSocket)

    const partialSocket = await connectSocket(loopback.redirectUri)
    sockets.push(partialSocket)
    partialSocket.on('error', () => {})
    partialSocket.resume()
    partialSocket.write('GET /incomplete')
    const partialClosed = waitClose(partialSocket)

    const responsePromise = fetch(`${loopback.redirectUri}?code=auth-1&state=state-ok`, {
      redirect: 'manual',
    })
    expect(await loopback.result).toEqual({ kind: 'code', code: 'auth-1' })

    loopback.answer({ location: 'https://www.kettu.sh/signin/app/?done=1' })
    expect(loopback.listening).toBe(false)

    const response = await responsePromise
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('https://www.kettu.sh/signin/app/?done=1')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('connection')).toBe('close')

    await Promise.all([idleClosed, partialClosed, loopback.closed])
  })

  it('stops accepting new connections immediately on answer() and force-closes a stalled client', async () => {
    const loopback = await open({ state: 'state-stalled', timeoutMs: 5_000, flushTimeoutMs: 80 })

    // A non-idle socket with incomplete headers stays open until closeAllConnections() runs.
    const partial = await connectSocket(loopback.redirectUri)
    sockets.push(partial)
    partial.on('error', () => {})
    partial.resume()
    partial.write('GET /incomplete')
    const partialClosed = waitClose(partial)

    const stalled = await connectSocket(loopback.redirectUri)
    sockets.push(stalled)
    stalled.on('error', () => {})
    stalled.pause()
    stalled.write(
      'GET /callback?code=slow-1&state=state-stalled HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n',
    )
    expect(await loopback.result).toEqual({ kind: 'code', code: 'slow-1' })

    // Oversized body fills the loopback send buffer while the paused peer never reads.
    loopback.answer({ status: 200, text: 'x'.repeat(8 * 1024 * 1024) })

    // The listening handle stops accepting new connections synchronously before flushTimeoutMs fires.
    expect(loopback.listening).toBe(false)
    // Once flushTimeoutMs elapses, closeAllConnections() tears down all remaining sockets.
    await Promise.all([partialClosed, loopback.closed])

    const stalledClosed = waitClose(stalled)
    stalled.resume()
    await stalledClosed
  })

  it('closes immediately when close() preempts a stalled answer() or runs after client disconnect', async () => {
    const first = await open({ state: 'state-preempt', timeoutMs: 5_000, flushTimeoutMs: 5_000 })
    const partial = await connectSocket(first.redirectUri)
    sockets.push(partial)
    partial.on('error', () => {})
    partial.resume()
    partial.write('GET /incomplete')
    const partialClosed = waitClose(partial)

    const stalled = await connectSocket(first.redirectUri)
    sockets.push(stalled)
    stalled.on('error', () => {})
    stalled.pause()
    stalled.write(
      'GET /callback?code=preempt-1&state=state-preempt HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n',
    )
    expect(await first.result).toEqual({ kind: 'code', code: 'preempt-1' })

    const startedAt = Date.now()
    first.answer({ status: 200, text: 'x'.repeat(8 * 1024 * 1024) })
    first.close()
    expect(first.listening).toBe(false)
    await Promise.all([partialClosed, first.closed])
    expect(Date.now() - startedAt).toBeLessThan(2_000)

    const stalledClosed = waitClose(stalled)
    stalled.resume()
    await stalledClosed

    const second = await open({ state: 'state-cancel-waiting', timeoutMs: 5_000 })
    const waitingResponse = fetch(
      `${second.redirectUri}?code=cancel-1&state=state-cancel-waiting`,
      { redirect: 'manual' },
    )
    expect(await second.result).toEqual({ kind: 'code', code: 'cancel-1' })
    second.close()
    expect(second.listening).toBe(false)
    expect((await waitingResponse).status).toBe(410)
    await second.closed

    const third = await open({ state: 'state-cancel-gone', timeoutMs: 5_000 })
    const req = http.get(`${third.redirectUri}?code=cancel-2&state=state-cancel-gone`)
    req.on('error', () => {})
    expect(await third.result).toEqual({ kind: 'code', code: 'cancel-2' })
    const reqClosed = waitClose(req)
    req.destroy()
    await reqClosed
    await new Promise((resolve) => setTimeout(resolve, 20))
    third.close()
    expect(third.listening).toBe(false)
    await third.closed
  })

  it('closes the listening port and idle sockets when timeoutMs expires', async () => {
    const loopback = await open({ state: 'state-timeout', timeoutMs: 60 })
    const idleSocket = await connectSocket(loopback.redirectUri)
    sockets.push(idleSocket)
    idleSocket.on('error', () => {})
    idleSocket.resume()
    const idleClosed = waitClose(idleSocket)

    expect(await loopback.result).toEqual({ kind: 'timeout' })
    expect(loopback.listening).toBe(false)
    await Promise.all([idleClosed, loopback.closed])
  })

  it('rejects non-callback, mismatched-state, missing-code, and duplicate callbacks cleanly', async () => {
    const loopback = await open({ state: 'state-valid', timeoutMs: 5_000 })
    const origin = new URL(loopback.redirectUri).origin

    expect((await fetch(`${origin}/favicon.ico`)).status).toBe(404)
    expect((await fetch(`${loopback.redirectUri}?code=a&state=wrong`)).status).toBe(400)
    expect((await fetch(`${loopback.redirectUri}?state=state-valid`)).status).toBe(400)

    const validPromise = fetch(`${loopback.redirectUri}?code=good&state=state-valid`, {
      redirect: 'manual',
    })
    expect(await loopback.result).toEqual({ kind: 'code', code: 'good' })

    // A duplicate callback arriving while token exchange is in flight receives 410.
    expect((await fetch(`${loopback.redirectUri}?code=dup&state=state-valid`)).status).toBe(410)

    loopback.answer({ location: 'https://www.kettu.sh/signin/app/?done=1' })
    expect(loopback.listening).toBe(false)
    expect((await validPromise).status).toBe(302)
    await loopback.closed
  })
})
