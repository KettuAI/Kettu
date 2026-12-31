// Main's port for a host's session: tried again while it does not open, and what waits for it.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PortChannel } from '@shared/port-channel'
import { generateKeyPair } from '@shared/remote/noise'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { MainPort, MAX_WAITING } from './client-main-port'
import { DeviceStore } from './devices'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { memoryPorts, memoryTransports } from './testing/memory'

const RESYNC = { type: 'resync' }
const cleanups: (() => Promise<void> | void)[] = []

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.useRealTimers()
})

function fakePort(options?: { notifyOnClose?: boolean }) {
  const sent: unknown[] = []
  const messageListeners: ((data: unknown) => void)[] = []
  const closeListeners: (() => void)[] = []
  let closed = 0
  const emitClose = (): void => {
    for (const listener of closeListeners.splice(0)) listener()
  }
  const port: PortChannel = {
    send: (message) => void sent.push(message),
    onMessage: (listener) => void messageListeners.push(listener),
    onClose: (listener) => void closeListeners.push(listener),
    close: () => {
      closed++
      if (options?.notifyOnClose) emitClose()
    },
  }
  return {
    port,
    sent,
    closed: () => closed,
    closeListenerCount: () => closeListeners.length,
    emitMessage: (data: unknown) => {
      for (const listener of [...messageListeners]) listener(data)
    },
    emitClose,
  }
}

function setup(
  open: () => Promise<PortChannel | null>,
  received: (data: unknown) => void = () => {},
) {
  const logs: string[] = []
  const opens = vi.fn(open)
  const main = new MainPort({
    hostId: 'h1',
    open: opens,
    retryDelay: (failures) => failures * 1000,
    received,
    log: (_level, message) => void logs.push(message),
  })
  return { main, opens, logs }
}

const other = (n: number) => ({ type: 'event', event: { type: 'task.changed', n } })
const patches = (n: number) => ({ type: 'event', event: { type: 'session.patches', n } })

describe('MainPort', () => {
  it('tries again with a growing delay until the port opens, then no more', async () => {
    const { port, sent } = fakePort()
    let ready = false
    const { main, opens, logs } = setup(async () => {
      if (opens.mock.calls.length === 1) throw new Error('refused')
      return ready ? port : null
    })
    main.open()
    main.send(other(1))
    await vi.advanceTimersByTimeAsync(999)
    expect(opens).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(opens).toHaveBeenCalledTimes(2)
    ready = true
    await vi.advanceTimersByTimeAsync(1999)
    expect(main.opened).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(main.opened).toBe(true)
    expect(sent).toEqual([other(1)])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(opens).toHaveBeenCalledTimes(3)
    expect(logs).toHaveLength(1)
  })

  it('leaves no retry running once closed, and closes a port that comes after', async () => {
    const { port, closed } = fakePort()
    const waiting: ((port: PortChannel | null) => void)[] = []
    const { main, opens } = setup(() => new Promise((resolve) => waiting.push(resolve)))
    main.open()
    waiting[0]!(null)
    await vi.advanceTimersByTimeAsync(0)
    main.close()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(opens).toHaveBeenCalledTimes(1)

    main.open()
    main.close()
    waiting[1]!(port)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(closed()).toBe(1)
    expect(main.opened).toBe(false)
    expect(opens).toHaveBeenCalledTimes(2)
  })

  it('drops the patches for one resync when too much waits', async () => {
    const { port, sent } = fakePort()
    let ready = false
    const { main, logs } = setup(async () => (ready ? port : null))
    main.open()
    await vi.advanceTimersByTimeAsync(0)
    logs.length = 0
    main.send(other(0))
    for (let n = 1; n < MAX_WAITING; n++) main.send(patches(n))
    expect(logs).toEqual([])
    // Full twice over: still one resync, one line in the log.
    for (let n = 0; n < MAX_WAITING; n++) main.send(patches(n))
    main.send(other(1))
    ready = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(sent.length).toBeLessThanOrEqual(MAX_WAITING)
    expect(sent.slice(0, 2)).toEqual([other(0), RESYNC])
    expect(sent.at(-1)).toEqual(other(1))
    expect(sent.filter((message) => (message as { type: string }).type === 'resync')).toHaveLength(
      1,
    )
    expect(logs).toHaveLength(1)
  })

  it('drops the oldest when no patches wait, and says so with a resync', async () => {
    const { port, sent } = fakePort()
    let ready = false
    const { main } = setup(async () => (ready ? port : null))
    main.open()
    for (let n = 0; n <= MAX_WAITING; n++) main.send(other(n))
    ready = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(sent).toContainEqual(RESYNC)
    expect(sent.at(-1)).toEqual(other(MAX_WAITING))
  })

  it('reopens after onClose, requests a resync, and delivers queued messages in order', async () => {
    const first = fakePort()
    const second = fakePort()
    const pending: ((port: PortChannel | null) => void)[] = []
    const { main, opens } = setup(() => new Promise((resolve) => pending.push(resolve)))

    main.open()
    pending[0]!(first.port)
    await vi.advanceTimersByTimeAsync(0)
    expect(main.opened).toBe(true)
    expect(first.closeListenerCount()).toBe(1)

    first.emitClose()
    expect(main.opened).toBe(false)
    expect(opens).toHaveBeenCalledTimes(2)

    main.send(other(1))
    main.send(other(2))
    expect(first.sent).toEqual([])

    pending[1]!(second.port)
    await vi.advanceTimersByTimeAsync(0)
    expect(main.opened).toBe(true)
    expect(second.sent).toEqual([RESYNC, other(1), other(2)])
  })

  it('ignores stale onClose and onMessage from a superseded port', async () => {
    const first = fakePort()
    const second = fakePort()
    const received: unknown[] = []
    let nextPort: PortChannel = first.port
    const { main, opens } = setup(
      async () => nextPort,
      (data) => received.push(data),
    )

    main.open()
    await vi.advanceTimersByTimeAsync(0)
    expect(main.opened).toBe(true)

    nextPort = second.port
    main.open()
    await vi.advanceTimersByTimeAsync(0)
    expect(main.opened).toBe(true)
    expect(opens).toHaveBeenCalledTimes(2)

    first.emitMessage({ type: 'request', id: 1, stale: true })
    first.emitClose()
    await vi.advanceTimersByTimeAsync(5000)

    expect(received).toEqual([])
    expect(main.opened).toBe(true)
    expect(opens).toHaveBeenCalledTimes(2)

    second.emitMessage({ type: 'request', id: 2, fresh: true })
    expect(received).toEqual([{ type: 'request', id: 2, fresh: true }])
  })

  it('does not reopen when closed explicitly, even if closing fires onClose', async () => {
    const first = fakePort({ notifyOnClose: true })
    const { main, opens } = setup(async () => first.port)

    main.open()
    await vi.advanceTimersByTimeAsync(0)
    expect(main.opened).toBe(true)

    main.close()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(main.opened).toBe(false)
    expect(first.closed()).toBe(1)
    expect(opens).toHaveBeenCalledTimes(1)
  })

  it('backs off when reopening fails or a newly reopened port closes again immediately', async () => {
    const first = fakePort()
    const second = fakePort()
    const third = fakePort()
    let step = 0
    const { main, opens } = setup(async () => {
      step++
      if (step === 1) return first.port
      if (step === 2) return null
      if (step === 3) return second.port
      return third.port
    })

    main.open()
    await vi.advanceTimersByTimeAsync(0)
    expect(main.opened).toBe(true)

    // First close triggers immediate reopen attempt (step 2 returns null) -> backs off 1000ms.
    first.emitClose()
    await vi.advanceTimersByTimeAsync(0)
    expect(opens).toHaveBeenCalledTimes(2)
    expect(main.opened).toBe(false)

    await vi.advanceTimersByTimeAsync(999)
    expect(opens).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(opens).toHaveBeenCalledTimes(3)
    expect(main.opened).toBe(true)

    // Immediate re-close of the reopened port must back off instead of looping tightly.
    second.emitClose()
    await vi.advanceTimersByTimeAsync(0)
    expect(main.opened).toBe(false)
    expect(opens).toHaveBeenCalledTimes(3)

    await vi.advanceTimersByTimeAsync(1000)
    expect(opens).toHaveBeenCalledTimes(4)
    expect(main.opened).toBe(true)
  })

  it('backs off instead of looping when open returns an already-closed port', async () => {
    const dead: PortChannel = {
      send: () => {},
      onMessage: () => {},
      onClose: (listener) => listener(),
      close: () => {},
    }
    const live = fakePort()
    let calls = 0
    const { main, opens } = setup(async () => (++calls === 1 ? dead : live.port))

    main.open()
    await vi.advanceTimersByTimeAsync(0)
    expect(main.opened).toBe(false)
    expect(opens).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(999)
    expect(opens).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(opens).toHaveBeenCalledTimes(2)
    expect(main.opened).toBe(true)
    expect(live.sent).toEqual([RESYNC])
  })
})

describe("a host client's port to main", () => {
  it('opens after a failed try, and main hears that messages were dropped', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-main-port-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const log = (): void => {}
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
    const devices = await DeviceStore.load(path.join(dir, 'host'), log)
    await devices.add({
      publicKey: base64(deviceKey.publicKey),
      name: 'Laptop',
      kind: 'desktop',
      platform: 'macOS',
      model: '',
    })
    const [agentPort, agent] = memoryPorts()
    const server = new RemoteServer({
      staticKey: hostKey,
      devices,
      activity: await ActivityLog.load(path.join(dir, 'host'), log),
      pairing: new PairingCodes({
        hostKey: hostKey.publicKey,
        addresses: () => [],
        send: () => {},
      }),
      host: { name: 'Studio', platform: 'darwin', version: '1.0.0-test' },
      uploads: path.join(dir, 'uploads'),
      openAgentPort: async () => agentPort,
      changed: () => {},
      log,
    })
    cleanups.push(() => server.stop('stopping'))
    const hosts = await HostStore.load(path.join(dir, 'client'), log)
    const host = (await hosts.add({
      publicKey: base64(hostKey.publicKey),
      name: 'Studio',
      platform: 'darwin',
      version: '1.0.0-test',
      deviceName: 'Laptop',
      addresses: [{ host: '127.0.0.1', port: 47821 }],
    }))!

    const { port, sent } = fakePort()
    let ready = false
    let opens = 0
    let arrived = 0
    const client = new HostClient({
      key: deviceKey,
      hosts,
      client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
      name: () => 'Laptop',
      openMainPort: async () => {
        opens++
        return ready ? port : null
      },
      dispatchToMain: (_hostId, message, toMain) => {
        arrived++
        toMain(message)
      },
      changed: () => {},
      pairing: () => {},
      connect: async () => {
        const [deviceEnd, hostEnd] = memoryTransports()
        server.accept(hostEnd, 'direct')
        return deviceEnd
      },
      retryDelay: () => 30_000,
      networkCheckMs: null,
      log,
    })
    cleanups.push(() => client.stop())
    client.start()
    // The fake clock moves with each look, in far smaller steps than the retry's delay.
    await vi.waitFor(() => {
      expect(client.statusOf(host.id)?.connection.state).toBe('online')
      expect(opens).toBe(1)
    })
    for (let n = 0; n <= MAX_WAITING; n++) agent.send(other(n))
    await vi.waitFor(() => expect(arrived).toBeGreaterThan(MAX_WAITING), { interval: 5 })
    ready = true
    await vi.advanceTimersByTimeAsync(30_000)
    expect(opens).toBe(2)
    expect(sent.at(-1)).toEqual(other(MAX_WAITING))
    expect(sent.filter((message) => (message as { type?: unknown }).type === 'resync')).toEqual([
      RESYNC,
    ])
  })

  it('recovers a closed main port when the remote host session resumes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-main-port-resume-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const log = (): void => {}
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
    const devices = await DeviceStore.load(path.join(dir, 'host'), log)
    await devices.add({
      publicKey: base64(deviceKey.publicKey),
      name: 'Laptop',
      kind: 'desktop',
      platform: 'macOS',
      model: '',
    })
    const [agentPort, agent] = memoryPorts()
    const server = new RemoteServer({
      staticKey: hostKey,
      devices,
      activity: await ActivityLog.load(path.join(dir, 'host'), log),
      pairing: new PairingCodes({
        hostKey: hostKey.publicKey,
        addresses: () => [],
        send: () => {},
      }),
      host: { name: 'Studio', platform: 'darwin', version: '1.0.0-test' },
      uploads: path.join(dir, 'uploads'),
      openAgentPort: async () => agentPort,
      changed: () => {},
      log,
    })
    cleanups.push(() => server.stop('stopping'))
    const hosts = await HostStore.load(path.join(dir, 'client'), log)
    const host = (await hosts.add({
      publicKey: base64(hostKey.publicKey),
      name: 'Studio',
      platform: 'darwin',
      version: '1.0.0-test',
      deviceName: 'Laptop',
      addresses: [{ host: '127.0.0.1', port: 47821 }],
    }))!

    const first = fakePort()
    const second = fakePort()
    let reopenReady = false
    let opens = 0
    let activeHostEnd: ReturnType<typeof memoryTransports>[1] | null = null
    const client = new HostClient({
      key: deviceKey,
      hosts,
      client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
      name: () => 'Laptop',
      openMainPort: async () => {
        opens++
        if (opens === 1) return first.port
        return reopenReady ? second.port : null
      },
      changed: () => {},
      pairing: () => {},
      connect: async () => {
        const [deviceEnd, hostEnd] = memoryTransports()
        activeHostEnd = hostEnd
        server.accept(hostEnd, 'direct')
        return deviceEnd
      },
      retryDelay: (failures) => (failures === 1 ? 10_000 : 60_000),
      networkCheckMs: null,
      log,
    })
    cleanups.push(() => client.stop())
    client.start()

    await vi.waitFor(() => {
      expect(client.statusOf(host.id)?.connection.state).toBe('online')
      expect(opens).toBe(1)
    })

    // Main port dies; two failed reopen tries push its backoff to a minute.
    first.emitClose()
    await vi.advanceTimersByTimeAsync(0)
    expect(opens).toBe(2)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(opens).toBe(3)

    // Message arrives while main port is closed, then transport drops and resumes at 10s
    // (well before main port's own backoff expires); resume must reopen main port at once.
    agent.send(other(7))
    await vi.advanceTimersByTimeAsync(20)
    reopenReady = true
    activeHostEnd!.close()
    // The client first reads what came before the end, which takes real time; its 10s start then.
    await vi.waitFor(() => {
      expect(client.statusOf(host.id)?.connection.state).toBe('connecting')
    })

    await vi.advanceTimersByTimeAsync(10_000)
    await vi.waitFor(() => {
      expect(client.statusOf(host.id)?.connection.state).toBe('online')
      expect(opens).toBe(4)
      expect(second.sent).toContainEqual(RESYNC)
      expect(second.sent).toContainEqual(other(7))
    })
    expect(first.sent).not.toContainEqual(other(7))
  })
})
