// Unit tests for DaemonHostPool pending handshake bounds (#11873) and in-flight RPC timeouts (#11836).

import net from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PortChannel } from '@shared/port-channel'
import { connectPort } from '@shared/socket-port'
import {
  DAEMON_CALL_TIMEOUT_MS,
  DAEMON_HANDSHAKE_MS,
  DaemonHostPool,
  MAX_PENDING_HANDSHAKES,
} from './host-pool'

const HOST_A = '0123456789abcdef0123456789abcdef'
const HOST_B = 'fedcba9876543210fedcba9876543210'

interface FakePort {
  port: PortChannel
  sent: unknown[]
  closed: boolean
  deliver(data: unknown): void
  triggerClose(): void
}

function makeFakePort(): FakePort {
  let onMsg: ((data: unknown) => void) | null = null
  const onCloseFns: Array<() => void> = []
  const fake: FakePort = {
    sent: [],
    closed: false,
    deliver(data: unknown) {
      onMsg?.(data)
    },
    triggerClose() {
      if (fake.closed) return
      fake.closed = true
      for (const fn of onCloseFns.splice(0)) fn()
    },
    port: {
      send(message: unknown) {
        fake.sent.push(message)
      },
      onMessage(listener: (data: unknown) => void) {
        onMsg = listener
      },
      onClose(listener: () => void) {
        if (fake.closed) queueMicrotask(listener)
        else onCloseFns.push(listener)
      },
      close() {
        fake.triggerClose()
      },
    },
  }
  return fake
}

function connectRawSocket(socketPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath)
    socket.once('error', reject)
    socket.once('connect', () => {
      socket.off('error', reject)
      resolve(socket)
    })
  })
}

function waitSocketClose(socket: net.Socket, timeoutMs = 2_000): Promise<boolean> {
  if (socket.destroyed || socket.closed) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.off('close', onClose)
      resolve(false)
    }, timeoutMs)
    const onClose = (): void => {
      clearTimeout(timer)
      resolve(true)
    }
    socket.once('close', onClose)
  })
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

describe('DaemonHostPool pending handshake timeout and limit', () => {
  it('exports default 10s handshake timeout, 64 pending limit, and 15m RPC fallback timeout', () => {
    expect(DAEMON_HANDSHAKE_MS).toBe(10_000)
    expect(MAX_PENDING_HANDSHAKES).toBe(64)
    expect(DAEMON_CALL_TIMEOUT_MS).toBe(15 * 60_000)
  })

  it('closes silent and partial-frame pending connections after handshakeMs', async () => {
    const warnings: string[] = []
    const pool = new DaemonHostPool({
      handshakeMs: 80,
      warn: (message) => warnings.push(message),
    })
    const socketPath = await pool.start()
    cleanups.push(() => pool.stop())

    const silent = await connectRawSocket(socketPath)
    cleanups.push(() => {
      silent.destroy()
    })

    const partial = await connectRawSocket(socketPath)
    cleanups.push(() => {
      partial.destroy()
    })
    // Declare a 200 MiB frame and send only a few bytes so socketPort buffers a partial message.
    const header = Buffer.allocUnsafe(4)
    header.writeUInt32BE(200 * 1024 * 1024, 0)
    partial.write(Buffer.concat([header, Buffer.from('{"partial":true')]))

    const [silentClosed, partialClosed] = await Promise.all([
      waitSocketClose(silent, 1_500),
      waitSocketClose(partial, 1_500),
    ])
    expect(silentClosed).toBe(true)
    expect(partialClosed).toBe(true)
    expect(pool.openHosts()).toEqual([])
    expect(warnings.length).toBeGreaterThanOrEqual(2)
  })

  it('clears the handshake timer on valid handshake and keeps the connection open past handshakeMs', async () => {
    const warnings: string[] = []
    const ended: string[] = []
    const pool = new DaemonHostPool({
      handshakeMs: 80,
      warn: (message) => warnings.push(message),
      ended: (hostId) => ended.push(hostId),
    })
    const socketPath = await pool.start()
    cleanups.push(() => pool.stop())

    const client = await connectPort(socketPath)
    cleanups.push(() => client.close())
    client.onMessage((data) => {
      const msg = data as { type?: string; id?: number }
      if (msg.type === 'request') {
        client.send({ type: 'response', id: msg.id, result: { ok: true } })
      }
    })
    client.send({ type: 'daemon-host:connect', hostId: HOST_A })

    await vi.waitFor(() => expect(pool.openHosts()).toEqual([HOST_A]))
    await new Promise((resolve) => setTimeout(resolve, 160))

    expect(pool.openHosts()).toEqual([HOST_A])
    expect(ended).toEqual([])
    expect(warnings).toEqual([])
    await expect(pool.call(HOST_A, 'ping', {})).resolves.toEqual({ ok: true })
  })

  it('rejects connections beyond the pending handshake cap without affecting handshaked hosts', async () => {
    const warnings: string[] = []
    const pool = new DaemonHostPool({
      handshakeMs: 5_000,
      maxPendingHandshakes: 3,
      warn: (message) => warnings.push(message),
    })
    const socketPath = await pool.start()
    cleanups.push(() => pool.stop())

    // Establish one handshaked host first.
    const good = await connectPort(socketPath)
    cleanups.push(() => good.close())
    good.onMessage((data) => {
      const msg = data as { type?: string; id?: number }
      if (msg.type === 'request') {
        good.send({ type: 'response', id: msg.id, result: 'still-alive' })
      }
    })
    good.send({ type: 'daemon-host:connect', hostId: HOST_A })
    await vi.waitFor(() => expect(pool.openHosts()).toEqual([HOST_A]))

    // Fill all 3 pending handshake slots with silent connections.
    const pending: net.Socket[] = []
    for (let i = 0; i < 3; i++) {
      const s = await connectRawSocket(socketPath)
      pending.push(s)
      cleanups.push(() => {
        s.destroy()
      })
    }
    // Wait until server accept has registered all 3 pending connections.
    await new Promise((resolve) => setTimeout(resolve, 40))

    // The 4th pending connection is rejected immediately.
    const overflow = await connectRawSocket(socketPath)
    cleanups.push(() => {
      overflow.destroy()
    })
    expect(await waitSocketClose(overflow, 1_000)).toBe(true)
    expect(warnings.some((w) => /pending|limit/i.test(w))).toBe(true)

    // Existing handshaked host stays healthy and serves RPCs.
    expect(pool.openHosts()).toEqual([HOST_A])
    await expect(pool.call(HOST_A, 'echo', {})).resolves.toBe('still-alive')

    // Releasing one pending slot lets another host handshake cleanly.
    pending[0]!.destroy()
    expect(await waitSocketClose(pending[0]!, 1_000)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 40))

    const second = await connectPort(socketPath)
    cleanups.push(() => second.close())
    second.send({ type: 'daemon-host:connect', hostId: HOST_B })
    await vi.waitFor(() => expect(pool.openHosts()).toEqual([HOST_A, HOST_B]))
  })

  it('clears pending handshake timers on stop() with no late warnings', async () => {
    const warnings: string[] = []
    const pool = new DaemonHostPool({
      handshakeMs: 80,
      warn: (message) => warnings.push(message),
    })
    const socketPath = await pool.start()
    const silent = await connectRawSocket(socketPath)
    cleanups.push(() => {
      silent.destroy()
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    await pool.stop()
    expect(await waitSocketClose(silent, 1_000)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 140))
    expect(warnings).toEqual([])
  })
})

describe('DaemonHostPool in-flight RPC timeout', () => {
  it('rejects unanswered RPCs after callTimeoutMs, cleans up inFlight, and ignores late replies', async () => {
    vi.useFakeTimers()
    const pool = new DaemonHostPool({ callTimeoutMs: 5_000 })
    const fake = makeFakePort()
    pool.opened(HOST_A, fake.port)

    const call = pool.call(HOST_A, 'sessions.list', {})
    const settled = call.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    expect(fake.sent).toHaveLength(1)
    const sentId = (fake.sent[0] as { id: number }).id
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(4_999)
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(1)
    const outcome = await settled
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.error).toMatchObject({ code: 'timeout' })
    }
    expect(vi.getTimerCount()).toBe(0)

    // A late response for the timed-out request is ignored safely.
    fake.deliver({ type: 'response', id: sentId, result: ['late'] })

    // Subsequent RPCs on the same host continue working normally.
    const next = pool.call(HOST_A, 'projects.list', {})
    const nextId = (fake.sent[1] as { id: number }).id
    fake.deliver({ type: 'response', id: nextId, result: ['ok'] })
    await expect(next).resolves.toEqual(['ok'])
    expect(vi.getTimerCount()).toBe(0)

    await pool.stop()
  })

  it('clears in-flight RPC timers immediately on response, disconnect, and stop', async () => {
    vi.useFakeTimers()
    const pool = new DaemonHostPool({ callTimeoutMs: 5_000 })
    const fake = makeFakePort()
    pool.opened(HOST_A, fake.port)

    // 1. Normal response clears timer.
    const okCall = pool.call(HOST_A, 'agents.list', {})
    expect(vi.getTimerCount()).toBe(1)
    fake.deliver({ type: 'response', id: (fake.sent[0] as { id: number }).id, result: [] })
    await expect(okCall).resolves.toEqual([])
    expect(vi.getTimerCount()).toBe(0)

    // 2. Host disconnect clears timer and rejects with host_restarted.
    const droppedCall = pool.call(HOST_A, 'sessions.list', {})
    expect(vi.getTimerCount()).toBe(1)
    fake.triggerClose()
    await expect(droppedCall).rejects.toMatchObject({ code: 'host_restarted' })
    expect(vi.getTimerCount()).toBe(0)

    // 3. pool.stop() clears timer and rejects with host_restarted.
    const fake2 = makeFakePort()
    pool.opened(HOST_B, fake2.port)
    const stoppedCall = pool.call(HOST_B, 'sessions.list', {})
    expect(vi.getTimerCount()).toBe(1)
    await pool.stop()
    await expect(stoppedCall).rejects.toMatchObject({ code: 'host_restarted' })
    expect(vi.getTimerCount()).toBe(0)
  })
})
