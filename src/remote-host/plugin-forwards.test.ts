import net from 'node:net'
import type { MuxStream } from '@shared/remote/stream-mux'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginForwardsManager } from './plugin-forwards'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createStubProbeStream(): {
  stream: MuxStream
  cancel: ReturnType<typeof vi.fn>
} {
  let closed = false
  const cancel = vi.fn(async () => {
    closed = true
  })
  const stream = {
    get closed() {
      return closed
    },
    localEnded: false,
    sendCredit: 65536,
    onData: () => () => {},
    onEnd: () => () => {},
    onClose: () => () => {},
    consume: () => {},
    write: async () => {},
    end: async () => {},
    cancel,
  } as unknown as MuxStream
  return { stream, cancel }
}

interface BoundLoopback {
  server: net.Server
  port: number
  closed: Promise<void>
  sockets: Set<net.Socket>
}

const activeServers = new Set<BoundLoopback>()

function bindRealLoopback(
  port: number,
  onConnection: (socket: net.Socket) => void,
): Promise<BoundLoopback> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<net.Socket>()
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      onConnection(socket)
    })
    const closed = new Promise<void>((resolveClose) => {
      server.once('close', () => resolveClose())
    })
    const onError = (error: NodeJS.ErrnoException): void => {
      server.close()
      reject(error)
    }
    server.once('error', onError)
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.off('error', onError)
      const address = server.address()
      const boundPort = typeof address === 'object' && address ? address.port : null
      if (boundPort === null) {
        server.close()
        reject(new Error('Failed to obtain bound port'))
        return
      }
      const entry: BoundLoopback = { server, port: boundPort, closed, sockets }
      activeServers.add(entry)
      void closed.finally(() => activeServers.delete(entry))
      resolve(entry)
    })
  })
}

function canConnectLoopback(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let settled = false
    const finish = (connected: boolean): void => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.on('error', () => {})
      socket.destroy()
      resolve(connected)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function expectLoopbackClosed(bound: BoundLoopback): Promise<void> {
  // Assert directly on the bound net.Server handle instead of probing the released ephemeral port:
  // under parallel worker_threads (fork/exec fd inheritance) or concurrent port allocation on
  // Linux CI, net.connect() to a closed ephemeral port can falsely succeed.
  expect(bound.server.listening).toBe(false)
  expect(bound.server.address()).toBeNull()
  await bound.closed
}

const activeManagers: PluginForwardsManager[] = []

afterEach(async () => {
  while (activeManagers.length > 0) {
    activeManagers.pop()?.dispose('test cleanup')
  }
  const remaining = [...activeServers]
  activeServers.clear()
  for (const entry of remaining) {
    for (const socket of [...entry.sockets]) {
      socket.destroy()
    }
    if (entry.server.listening) {
      entry.server.close()
    }
  }
  await Promise.all(remaining.map((entry) => entry.closed))
})

describe('PluginForwardsManager concurrency and cancellation guards', () => {
  it('enforces maxPerPlugin across 100 concurrent open() calls using in-flight slot reservations', async () => {
    const probes: Deferred<MuxStream>[] = []
    const openDataStream = vi.fn(() => {
      const deferred = createDeferred<MuxStream>()
      probes.push(deferred)
      return deferred.promise
    })

    const manager = new PluginForwardsManager({ openDataStream })
    activeManagers.push(manager)

    const attempts = Array.from({ length: 100 }, (_, index) =>
      manager.open('plugin-burst', { hostId: 'host-1', remotePort: 9000 + index }),
    )

    // Only the default 64 slots should reach openDataStream; the remaining 36 fail fast with busy.
    expect(openDataStream).toHaveBeenCalledTimes(64)

    for (const deferred of probes) {
      deferred.resolve(createStubProbeStream().stream)
    }

    const settled = await Promise.allSettled(attempts)
    const fulfilled = settled.filter((result) => result.status === 'fulfilled')
    const rejected = settled.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )

    expect(fulfilled).toHaveLength(64)
    expect(rejected).toHaveLength(36)
    for (const item of rejected) {
      expect(item.reason).toMatchObject({ code: 'busy' })
    }
    expect(manager.list('plugin-burst')).toHaveLength(64)
    expect(manager.listActiveAsUserForwards()).toHaveLength(64)

    // Closing one tunnel frees a slot for a subsequent open().
    const firstTunnel = manager.list('plugin-burst')[0]!
    manager.close('plugin-burst', firstTunnel.id)
    const nextProbe = createStubProbeStream()
    openDataStream.mockResolvedValueOnce(nextProbe.stream)
    const replacement = await manager.open('plugin-burst', { hostId: 'host-1', remotePort: 9999 })
    expect(replacement.id).not.toBe(firstTunnel.id)
    expect(manager.list('plugin-burst')).toHaveLength(64)
  })

  it('isolates quotas per plugin and releases reserved slots when preflight or bind fails', async () => {
    const probeA1 = createDeferred<MuxStream>()
    const probeA2 = createDeferred<MuxStream>()
    const probeQueue = [probeA1, probeA2]

    let failNextBind = false
    const manager = new PluginForwardsManager({
      maxPerPlugin: 2,
      openDataStream: vi.fn((_hostId, _target, meta) => {
        if ((meta as { port?: number } | undefined)?.port === 1001) {
          return probeQueue.shift()!.promise
        }
        return Promise.resolve(createStubProbeStream().stream)
      }),
      listenLoopback: async (port, onConnection) => {
        if (failNextBind) {
          failNextBind = false
          throw Object.assign(new Error('bind failed'), { code: 'EADDRINUSE' })
        }
        return bindRealLoopback(port, onConnection)
      },
    })
    activeManagers.push(manager)

    const openA1 = manager.open('plugin-a', { hostId: 'host-1', remotePort: 1001 })
    const openA2 = manager.open('plugin-a', { hostId: 'host-1', remotePort: 1001 })

    // Third concurrent open for plugin-a hits maxPerPlugin immediately.
    await expect(
      manager.open('plugin-a', { hostId: 'host-1', remotePort: 1002 }),
    ).rejects.toMatchObject({ code: 'busy' })

    // plugin-b has its own quota and is unaffected by plugin-a's in-flight opens.
    const tunnelB1 = await manager.open('plugin-b', { hostId: 'host-1', remotePort: 2001 })
    const tunnelB2 = await manager.open('plugin-b', { hostId: 'host-1', remotePort: 2002 })
    expect(manager.list('plugin-b')).toHaveLength(2)
    expect(tunnelB1.localPort).not.toBe(tunnelB2.localPort)

    // Preflight failure releases plugin-a's reserved slot.
    probeA1.reject(Object.assign(new Error('forbidden'), { code: 'forbidden' }))
    await expect(openA1).rejects.toMatchObject({ code: 'forbidden' })

    // Bind failure also releases plugin-a's reserved slot.
    failNextBind = true
    await expect(
      manager.open('plugin-a', { hostId: 'host-1', remotePort: 1003 }),
    ).rejects.toMatchObject({ code: 'EADDRINUSE' })

    // Both remaining slots for plugin-a can now complete cleanly.
    probeA2.resolve(createStubProbeStream().stream)
    await expect(openA2).resolves.toMatchObject({ remotePort: 1001 })
    await expect(
      manager.open('plugin-a', { hostId: 'host-1', remotePort: 1004 }),
    ).resolves.toMatchObject({ remotePort: 1004 })
    expect(manager.list('plugin-a')).toHaveLength(2)
  })

  it('aborts and rejects in-flight openDataStream on closeByPlugin without binding a port or affecting other plugins', async () => {
    const probeA = createDeferred<MuxStream>()
    const probeB = createDeferred<MuxStream>()
    let signalA: AbortSignal | undefined
    let signalB: AbortSignal | undefined
    const listenLoopback = vi.fn(bindRealLoopback)
    const onChanged = vi.fn()

    const manager = new PluginForwardsManager({
      openDataStream: vi.fn((_hostId, _target, meta, options) => {
        const port = (meta as { port?: number } | undefined)?.port
        if (port === 3001) {
          signalA = options?.signal
          return probeA.promise
        }
        signalB = options?.signal
        return probeB.promise
      }),
      listenLoopback,
      onChanged,
    })
    activeManagers.push(manager)

    const openA = manager.open('plugin-a', { hostId: 'host-1', remotePort: 3001 })
    const openB = manager.open('plugin-b', { hostId: 'host-1', remotePort: 3002 })

    expect(manager.closeByPlugin('plugin-a', 'Plugin disabled')).toBe(0)
    expect(signalA?.aborted).toBe(true)
    expect(signalB?.aborted).toBe(false)

    // Even if openDataStream ignores AbortSignal and resolves later, probeStream is cancelled and no listener is bound.
    const stubA = createStubProbeStream()
    probeA.resolve(stubA.stream)
    await expect(openA).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Plugin disabled',
    })
    expect(stubA.cancel).toHaveBeenCalledTimes(1)
    expect(listenLoopback).not.toHaveBeenCalled()
    expect(manager.list('plugin-a')).toEqual([])

    // plugin-b completes normally.
    probeB.resolve(createStubProbeStream().stream)
    const tunnelB = await openB
    expect(listenLoopback).toHaveBeenCalledTimes(1)
    expect(manager.list('plugin-b')).toHaveLength(1)
    expect(await canConnectLoopback(tunnelB.localPort)).toBe(true)
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('closes the bound local TCP server immediately when closeByPlugin runs during listenLoopback', async () => {
    const bindReady = createDeferred<void>()
    const releaseBind = createDeferred<void>()
    let bound: BoundLoopback | null = null
    const onChanged = vi.fn()

    const manager = new PluginForwardsManager({
      openDataStream: vi.fn(async () => createStubProbeStream().stream),
      listenLoopback: async (port, onConnection) => {
        bound = await bindRealLoopback(port, onConnection)
        bindReady.resolve()
        await releaseBind.promise
        return bound
      },
      onChanged,
    })
    activeManagers.push(manager)

    const openPromise = manager.open('plugin-a', { hostId: 'host-1', remotePort: 4001 })
    await bindReady.promise
    expect(bound).not.toBeNull()
    expect(bound!.port).toBeGreaterThan(0)
    expect(bound!.server.listening).toBe(true)
    expect(await canConnectLoopback(bound!.port)).toBe(true)

    expect(manager.closeByPlugin('plugin-a', 'Plugin uninstalled')).toBe(0)
    releaseBind.resolve()

    await expect(openPromise).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Plugin uninstalled',
    })
    expect(manager.list('plugin-a')).toEqual([])
    expect(manager.listActiveAsUserForwards()).toEqual([])
    expect(onChanged).not.toHaveBeenCalled()
    await expectLoopbackClosed(bound!)
  })

  it('cancels all in-flight opens on closeAll(), closes bound listeners, and allows later opens', async () => {
    const probeA = createDeferred<MuxStream>()
    const bindBReady = createDeferred<void>()
    const releaseBindB = createDeferred<void>()
    let boundB: BoundLoopback | null = null
    let pauseNextBind = true

    const manager = new PluginForwardsManager({
      openDataStream: vi.fn((_hostId, _target, meta) => {
        if ((meta as { port?: number } | undefined)?.port === 5001) {
          return probeA.promise
        }
        return Promise.resolve(createStubProbeStream().stream)
      }),
      listenLoopback: async (port, onConnection) => {
        const bound = await bindRealLoopback(port, onConnection)
        if (pauseNextBind) {
          pauseNextBind = false
          boundB = bound
          bindBReady.resolve()
          await releaseBindB.promise
        }
        return bound
      },
    })
    activeManagers.push(manager)

    const openA = manager.open('plugin-a', { hostId: 'host-1', remotePort: 5001 })
    const openB = manager.open('plugin-b', { hostId: 'host-1', remotePort: 5002 })

    await bindBReady.promise
    expect(boundB).not.toBeNull()
    expect(boundB!.server.listening).toBe(true)
    expect(await canConnectLoopback(boundB!.port)).toBe(true)

    // No tunnels are registered yet, but closeAll() must still invalidate both in-flight opens.
    expect(manager.closeAll('Closed by host owner')).toBe(0)

    probeA.resolve(createStubProbeStream().stream)
    releaseBindB.resolve()

    await expect(openA).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Closed by host owner',
    })
    await expect(openB).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Closed by host owner',
    })
    expect(manager.listActiveAsUserForwards()).toEqual([])
    await expectLoopbackClosed(boundB!)

    // Subsequent open() after Disconnect All still works normally.
    const fresh = await manager.open('plugin-a', { hostId: 'host-1', remotePort: 5003 })
    expect(manager.list('plugin-a')).toHaveLength(1)
    expect(await canConnectLoopback(fresh.localPort)).toBe(true)
  })

  it('does not let a stale cancelled open block or overwrite a re-enabled plugin open', async () => {
    const staleProbe = createDeferred<MuxStream>()
    const freshProbe = createDeferred<MuxStream>()
    let callIndex = 0

    const manager = new PluginForwardsManager({
      maxPerPlugin: 1,
      openDataStream: vi.fn(() => {
        callIndex += 1
        return callIndex === 1 ? staleProbe.promise : freshProbe.promise
      }),
      listenLoopback: bindRealLoopback,
    })
    activeManagers.push(manager)

    const staleOpen = manager.open('plugin-a', { hostId: 'host-1', remotePort: 6001 })
    manager.closeByPlugin('plugin-a', 'Plugin disabled')

    // Re-enabled immediately before staleProbe resolves: must not be blocked by staleOpen's quota slot.
    const freshOpen = manager.open('plugin-a', { hostId: 'host-1', remotePort: 6002 })
    freshProbe.resolve(createStubProbeStream().stream)
    const freshTunnel = await freshOpen
    expect(freshTunnel.remotePort).toBe(6002)

    // Late resolution of staleOpen must still reject and leave only freshTunnel active.
    staleProbe.resolve(createStubProbeStream().stream)
    await expect(staleOpen).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Plugin disabled',
    })
    expect(manager.list('plugin-a')).toHaveLength(1)
    expect(manager.list('plugin-a')[0]?.id).toBe(freshTunnel.id)
    expect(await canConnectLoopback(freshTunnel.localPort)).toBe(true)
  })

  it('closes bound listeners when live authorization is revoked or manager is disposed', async () => {
    let allowed = true
    const bindReady = createDeferred<void>()
    const releaseBind = createDeferred<void>()
    let bound: BoundLoopback | null = null

    const manager = new PluginForwardsManager({
      openDataStream: vi.fn(async () => createStubProbeStream().stream),
      canOpen: () => allowed,
      listenLoopback: async (port, onConnection) => {
        bound = await bindRealLoopback(port, onConnection)
        bindReady.resolve()
        await releaseBind.promise
        return bound
      },
    })
    activeManagers.push(manager)

    const openRevoked = manager.open('plugin-a', { hostId: 'host-1', remotePort: 7001 })
    await bindReady.promise
    expect(bound).not.toBeNull()
    expect(bound!.server.listening).toBe(true)
    allowed = false
    releaseBind.resolve()

    await expect(openRevoked).rejects.toMatchObject({ code: 'forbidden' })
    expect(manager.listActiveAsUserForwards()).toEqual([])
    await expectLoopbackClosed(bound!)

    // dispose() rejects any future opens without calling openDataStream.
    allowed = true
    const openDataStreamSpy = vi.fn(async () => createStubProbeStream().stream)
    const disposedManager = new PluginForwardsManager({ openDataStream: openDataStreamSpy })
    activeManagers.push(disposedManager)
    disposedManager.dispose('Remote host stopping')
    await expect(
      disposedManager.open('plugin-a', { hostId: 'host-1', remotePort: 7002 }),
    ).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Remote host stopping',
    })
    expect(openDataStreamSpy).not.toHaveBeenCalled()
  })
})
