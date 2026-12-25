// Explicit Reconnect on an offline host: always starts a fresh attempt even when an automatic
// dial is stalled, shows retrying state on the connection, coalesces rapid clicks, and ignores
// late settlements from aborted dials without leaking transports.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PortChannel } from '@shared/port-channel'
import type { HostConnection } from '@shared/remote/hosts'
import { generateKeyPair } from '@shared/remote/noise'
import type { Transport } from '@shared/remote/transport'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DeviceStore } from './devices'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const log = (): void => {}
const cleanups: (() => Promise<void>)[] = []
let realSetTimeout = globalThis.setTimeout

/** Two connected in-memory transports delivered on microtasks so handshakes need no clock ticks. */
function instantTransports(): [Transport, Transport] {
  const listeners: (((message: Uint8Array) => void) | null)[] = [null, null]
  const waiting: Uint8Array[][] = [[], []]
  const closeListeners: (() => void)[][] = [[], []]
  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    queueMicrotask(() => {
      for (const side of closeListeners) for (const notify of side.splice(0)) notify()
    })
  }
  const end = (self: 0 | 1): Transport => {
    const other = self === 0 ? 1 : 0
    return {
      send: (message) => {
        if (closed) return
        const copy = message.slice()
        queueMicrotask(() => {
          if (closed) return
          const listener = listeners[other]
          if (listener) listener(copy)
          else waiting[other]!.push(copy)
        })
      },
      onMessage: (listener) => {
        listeners[self] = listener
        for (const message of waiting[self]!.splice(0)) listener(message)
      },
      onClose: (listener) => {
        if (closed) queueMicrotask(listener)
        else closeListeners[self]!.push(listener)
      },
      close,
      buffered: () => 0,
      drained: () => Promise.resolve(),
      pause: () => {},
      resume: () => {},
    }
  }
  return [end(0), end(1)]
}

function noopPort(): PortChannel {
  return {
    send: () => {},
    onMessage: () => {},
    onClose: () => {},
    close: () => {},
  }
}

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface PendingDial {
  index: number
  signal: AbortSignal
  resolve(transport: Transport): void
  reject(error: Error): void
}

function trackedTransport(): { transport: Transport; closed: () => boolean; sent: () => number } {
  let isClosed = false
  let sentCount = 0
  return {
    closed: () => isClosed,
    sent: () => sentCount,
    transport: {
      send: () => {
        sentCount++
      },
      onMessage: () => {},
      onClose: () => {},
      close: () => {
        isClosed = true
      },
      buffered: () => 0,
      drained: () => Promise.resolve(),
      pause: () => {},
      resume: () => {},
    },
  }
}

async function setup(
  handler: (dial: PendingDial, connectToServer: () => Transport) => void,
  options: { retryDelayMs?: number; timeoutMs?: number } = {},
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-reconnect-'))
  const hostKey = await generateKeyPair()
  const deviceKey = await generateKeyPair()
  const devices = await DeviceStore.load(path.join(dir, 'host'), log)
  await devices.add({
    publicKey: base64(deviceKey.publicKey),
    name: 'Laptop',
    kind: 'desktop',
    platform: 'macOS',
    model: '',
  })
  const server = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity: await ActivityLog.load(path.join(dir, 'host'), log),
    pairing: new PairingCodes({ hostKey: hostKey.publicKey, addresses: () => [], send: () => {} }),
    host: { name: 'Studio', platform: 'darwin', version: '1.0.0-test' },
    uploads: path.join(dir, 'uploads'),
    openAgentPort: async () => noopPort(),
    changed: () => {},
    log,
  })
  const hosts = await HostStore.load(path.join(dir, 'client'), log)
  const host = (await hosts.add({
    publicKey: base64(hostKey.publicKey),
    name: 'Studio',
    platform: 'darwin',
    version: '1.0.0-test',
    deviceName: 'Laptop',
    addresses: [{ host: '127.0.0.1', port: 47821 }],
  }))!

  vi.useRealTimers()
  realSetTimeout = globalThis.setTimeout
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  })

  let dialCount = 0
  const dials: PendingDial[] = []
  const connections: HostConnection[] = []

  const connectToServer = (): Transport => {
    const [deviceEnd, hostEnd] = instantTransports()
    server.accept(hostEnd, 'direct')
    return deviceEnd
  }

  const client = new HostClient({
    key: deviceKey,
    hosts,
    client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
    name: () => 'Laptop',
    openMainPort: async () => noopPort(),
    changed: () => {
      const current = client.statusOf(host.id)?.connection
      if (current) connections.push(current)
    },
    pairing: () => {},
    connect: (_address, signal) =>
      new Promise<Transport>((resolve, reject) => {
        const index = ++dialCount
        const pending: PendingDial = { index, signal, resolve, reject }
        dials.push(pending)
        handler(pending, connectToServer)
      }),
    retryDelay: () => options.retryDelayMs ?? 5_000,
    timeoutMs: options.timeoutMs ?? 10_000,
    networkCheckMs: null,
    log,
  })

  cleanups.push(async () => {
    await client.stop()
    await server.stop('stopping')
    await rm(dir, { recursive: true, force: true })
  })

  client.start()

  return {
    client,
    host,
    dials,
    connections,
    connectToServer,
    dialCount: () => dialCount,
    connection: (): HostConnection => client.statusOf(host.id)!.connection,
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function advanceUntilOnline(connection: () => HostConnection): Promise<void> {
  const deadline = performance.now() + 10_000
  while (connection().state !== 'online' && performance.now() < deadline) {
    await new Promise<void>((resolve) => realSetTimeout(resolve, 5))
  }
}

describe('offline Reconnect', () => {
  it('starts a fresh attempt immediately when clicked mid-backoff and shows retrying', async () => {
    const t = await setup((dial) => {
      if (dial.index === 1) dial.reject(new Error('offline'))
    })

    await flush()
    expect(t.dialCount()).toBe(1)
    expect(t.connection()).toEqual({ state: 'offline' })

    // Midpoint of the 5s backoff interval: no automatic retry yet.
    await vi.advanceTimersByTimeAsync(2_500)
    expect(t.dialCount()).toBe(1)

    t.client.retryOffline()
    expect(t.dialCount()).toBe(2)
    expect(t.connection()).toEqual({ state: 'offline', retrying: true })

    // Completing the manual dial brings the host online.
    t.dials[1]!.resolve(t.connectToServer())
    await advanceUntilOnline(t.connection)
    expect(t.connection().state).toBe('online')
  })

  it('aborts a stalled automatic dial and starts a fresh attempt with retrying state', async () => {
    const t = await setup((dial) => {
      if (dial.index === 1) dial.reject(new Error('offline'))
      // Dial 2 stalls indefinitely without resolving or rejecting.
    })

    await flush()
    expect(t.dialCount()).toBe(1)
    expect(t.connection()).toEqual({ state: 'offline' })

    // Advance past backoff so automatic dial #2 starts and stalls.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.dialCount()).toBe(2)
    expect(t.connection()).toEqual({ state: 'offline' })

    // Clicking Reconnect while automatic dial #2 is stalled aborts #2 and starts #3.
    expect(t.dials[1]!.signal.aborted).toBe(false)
    t.client.retryOffline()
    expect(t.dials[1]!.signal.aborted).toBe(true)
    expect(t.dialCount()).toBe(3)
    expect(t.connection()).toEqual({ state: 'offline', retrying: true })

    // If #3 fails, retrying clears and returns to plain offline.
    t.dials[2]!.reject(new Error('still offline'))
    await flush()
    expect(t.connection()).toEqual({ state: 'offline' })
  })

  it('does not pile up attempts when Reconnect is clicked three times in a row', async () => {
    const t = await setup((dial) => {
      if (dial.index === 1) dial.reject(new Error('offline'))
    })

    await flush()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.dialCount()).toBe(2)

    // Three rapid clicks via retryOffline() abort stalled dial #2 once and start only dial #3.
    expect(t.dials[1]!.signal.aborted).toBe(false)
    t.client.retryOffline()
    t.client.retryOffline()
    t.client.retryOffline()
    expect(t.dials[1]!.signal.aborted).toBe(true)
    expect(t.dialCount()).toBe(3)
    expect(t.connection()).toEqual({ state: 'offline', retrying: true })
    expect(t.dials[2]!.signal.aborted).toBe(false)

    // Once dial #3 fails, three rapid reconnect(hostId) calls also start only a single attempt (#4).
    t.dials[2]!.reject(new Error('still offline'))
    await flush()
    expect(t.connection()).toEqual({ state: 'offline' })

    const p1 = t.client.reconnect(t.host.id)
    const p2 = t.client.reconnect(t.host.id)
    const p3 = t.client.reconnect(t.host.id)
    expect(t.dialCount()).toBe(4)
    expect(t.connection()).toEqual({ state: 'offline', retrying: true })

    t.dials[3]!.resolve(t.connectToServer())
    await advanceUntilOnline(t.connection)
    await Promise.all([p1, p2, p3])
    expect(t.connection().state).toBe('online')
  })

  it('closes a late transport from an aborted dial without overwriting the fresh attempt', async () => {
    const t = await setup((dial) => {
      if (dial.index === 1) dial.reject(new Error('offline'))
      // Dial 2 ignores abort and resolves late with a transport.
    })

    await flush()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.dialCount()).toBe(2)

    expect(t.dials[1]!.signal.aborted).toBe(false)
    t.client.retryOffline()
    expect(t.dials[1]!.signal.aborted).toBe(true)
    expect(t.dialCount()).toBe(3)
    expect(t.connection()).toEqual({ state: 'offline', retrying: true })

    // Aborted dial #2 resolves late while dial #3 is still in flight.
    const late = trackedTransport()
    t.dials[1]!.resolve(late.transport)
    await flush()

    expect(late.closed()).toBe(true)
    expect(late.sent()).toBe(0)
    expect(t.dials[2]!.signal.aborted).toBe(false)
    expect(t.connection()).toEqual({ state: 'offline', retrying: true })

    // Dial #3 then succeeds and brings the host online.
    t.dials[2]!.resolve(t.connectToServer())
    await advanceUntilOnline(t.connection)
    expect(t.connection().state).toBe('online')
  })

  it('ignores a late failure from an aborted dial while the fresh attempt is running or online', async () => {
    const t = await setup((dial) => {
      if (dial.index === 1) dial.reject(new Error('offline'))
      // Dial 2 ignores abort and rejects late.
    })

    await flush()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.dialCount()).toBe(2)

    expect(t.dials[1]!.signal.aborted).toBe(false)
    t.client.retryOffline()
    expect(t.dials[1]!.signal.aborted).toBe(true)
    expect(t.dialCount()).toBe(3)
    expect(t.connection()).toEqual({ state: 'offline', retrying: true })

    // Late rejection from aborted dial #2 must not clear retrying or schedule a stray dial.
    t.dials[1]!.reject(new Error('late timeout'))
    await flush()
    expect(t.connection()).toEqual({ state: 'offline', retrying: true })
    expect(t.dials[2]!.signal.aborted).toBe(false)
    expect(t.dialCount()).toBe(3)

    // Dial #3 succeeds; advancing past the backoff interval must not trigger another dial.
    t.dials[2]!.resolve(t.connectToServer())
    await advanceUntilOnline(t.connection)
    expect(t.connection().state).toBe('online')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(t.dialCount()).toBe(3)
    expect(t.connection().state).toBe('online')
  })

  it('closes a late transport from an aborted dial even after the fresh attempt is already online', async () => {
    const t = await setup((dial) => {
      if (dial.index === 1) dial.reject(new Error('offline'))
    })

    await flush()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.dialCount()).toBe(2)

    expect(t.dials[1]!.signal.aborted).toBe(false)
    t.client.retryOffline()
    expect(t.dials[1]!.signal.aborted).toBe(true)
    expect(t.dialCount()).toBe(3)

    // Dial #3 finishes first and brings the host online.
    t.dials[2]!.resolve(t.connectToServer())
    await advanceUntilOnline(t.connection)
    expect(t.connection().state).toBe('online')

    // Aborted dial #2 resolves even later: must close immediately and leave online intact.
    const late = trackedTransport()
    t.dials[1]!.resolve(late.transport)
    await flush()
    expect(late.closed()).toBe(true)
    expect(late.sent()).toBe(0)
    expect(t.connection().state).toBe('online')
  })

  it('closes an already-opened stalled handshake transport when Reconnect aborts it', async () => {
    const stalled = trackedTransport()
    const t = await setup((dial) => {
      if (dial.index === 1) dial.reject(new Error('offline'))
      // Dial 2 returns a transport whose peer never answers the Noise handshake.
      if (dial.index === 2) dial.resolve(stalled.transport)
    })

    await flush()
    await vi.advanceTimersByTimeAsync(5_000)
    await flush()
    expect(t.dialCount()).toBe(2)
    expect(stalled.closed()).toBe(false)
    expect(t.connection()).toEqual({ state: 'offline' })

    // Reconnect via hostId aborts the stalled handshake, closes its transport, and starts dial #3.
    const p1 = t.client.reconnect(t.host.id)
    const p2 = t.client.reconnect(t.host.id)
    const p3 = t.client.reconnect(t.host.id)
    expect(stalled.closed()).toBe(true)
    expect(t.dialCount()).toBe(3)
    expect(t.connection()).toEqual({ state: 'offline', retrying: true })

    t.dials[2]!.resolve(t.connectToServer())
    await advanceUntilOnline(t.connection)
    await Promise.all([p1, p2, p3])
    expect(t.connection().state).toBe('online')
  })
})
