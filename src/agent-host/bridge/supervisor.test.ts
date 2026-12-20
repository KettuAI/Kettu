import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ProtocolBridgeSupervisor,
  ProtocolConversionError,
  type BridgeHelperProcess,
  type BridgeOriginChange,
  type HostToBridgeMessage,
} from './index'

class FakeBridgeProcess implements BridgeHelperProcess {
  readonly written: HostToBridgeMessage[] = []
  stdinEnded = false
  killedWith: NodeJS.Signals | undefined
  private stdoutListeners: ((chunk: Buffer | string) => void)[] = []
  private stderrListeners: ((text: string) => void)[] = []
  private exitListeners: ((code: number | null, signal: string | null) => void)[] = []
  private pendingStdout: string[] = []
  private exited = false
  private exitCode: number | null = null
  private exitSignal: string | null = null

  write(line: string): void {
    const parsed = JSON.parse(line.trim()) as HostToBridgeMessage
    this.written.push(parsed)
    if (parsed.type === 'shutdown') {
      queueMicrotask(() => this.emitExit(0, null))
    }
  }

  endStdin(): void {
    this.stdinEnded = true
  }

  onStdout(listener: (chunk: Buffer | string) => void): void {
    this.stdoutListeners.push(listener)
    for (const chunk of this.pendingStdout.splice(0)) {
      listener(chunk)
    }
  }

  onStderr(listener: (text: string) => void): void {
    this.stderrListeners.push(listener)
  }

  onExit(listener: (code: number | null, signal: string | null) => void): void {
    this.exitListeners.push(listener)
    if (this.exited) listener(this.exitCode, this.exitSignal)
  }

  kill(signal?: NodeJS.Signals): void {
    this.killedWith = signal
    this.emitExit(null, signal ?? 'SIGTERM')
  }

  emitStdout(obj: Record<string, unknown>): void {
    const chunk = `${JSON.stringify(obj)}\n`
    if (this.stdoutListeners.length === 0) {
      this.pendingStdout.push(chunk)
      return
    }
    for (const listener of this.stdoutListeners) listener(chunk)
  }

  emitStderr(text: string): void {
    for (const listener of this.stderrListeners) listener(text)
  }

  emitExit(code: number | null, signal: string | null): void {
    if (this.exited) return
    this.exited = true
    this.exitCode = code
    this.exitSignal = signal
    for (const listener of this.exitListeners) listener(code, signal)
  }
}

const supervisors: ProtocolBridgeSupervisor[] = []

afterEach(async () => {
  for (const sup of supervisors.splice(0)) {
    await sup.stop()
  }
})

describe('ProtocolBridgeSupervisor', () => {
  it('starts on demand, isolates per-process leases, and exits after idle timeout', async () => {
    const spawned: { port: number; proc: FakeBridgeProcess }[] = []
    const sup = new ProtocolBridgeSupervisor({
      resolveHelper: async () => '/fake/kettu-protocol-bridge',
      idleExitMs: 30,
      spawnHelper: async (port) => {
        const proc = new FakeBridgeProcess()
        spawned.push({ port, proc })
        queueMicrotask(() => proc.emitStdout({ type: 'ready', host: '127.0.0.1', port: 41001 }))
        return proc
      },
    })
    supervisors.push(sup)

    // Never starts before a session needs conversion.
    expect(sup.isRunning()).toBe(false)
    expect(spawned).toHaveLength(0)

    const leaseA = await sup.acquireLease({
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
      authKind: 'bearer',
      apiKey: 'sk-secret-a',
      headers: { 'X-Trace': '1' },
    })
    const leaseB = await sup.acquireLease({
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
      authKind: 'bearer',
      apiKey: 'sk-secret-a',
      headers: {},
    })

    expect(spawned).toHaveLength(1)
    expect(leaseA.origin).toBe('http://127.0.0.1:41001')
    expect(leaseA.token).not.toBe(leaseB.token)
    expect(sup.activeLeaseCount()).toBe(2)

    // Releasing lease A removes only lease A and leaves lease B active and running.
    leaseA.release()
    leaseA.release() // idempotent
    expect(sup.activeLeaseCount()).toBe(1)
    const deletesAfterA = spawned[0]!.proc.written.filter((m) => m.type === 'lease_delete')
    expect(deletesAfterA).toEqual([{ type: 'lease_delete', token: leaseA.token }])
    expect(sup.isRunning()).toBe(true)

    // Releasing lease B drops active leases to 0 and triggers idle exit.
    leaseB.release()
    expect(sup.activeLeaseCount()).toBe(0)
    await vi.waitFor(() => expect(sup.isRunning()).toBe(false))
    expect(spawned[0]!.proc.written.some((m) => m.type === 'shutdown')).toBe(true)
  })

  it('retries with a random port on port_in_use', async () => {
    const requestedPorts: number[] = []
    const sup = new ProtocolBridgeSupervisor({
      resolveHelper: async () => '/fake/kettu-protocol-bridge',
      preferredPort: 45555,
      spawnHelper: async (port) => {
        requestedPorts.push(port)
        const proc = new FakeBridgeProcess()
        if (requestedPorts.length === 1) {
          queueMicrotask(() => {
            proc.emitStdout({ type: 'port_in_use', port, error: 'EADDRINUSE' })
            proc.emitExit(3, null)
          })
        } else {
          queueMicrotask(() => proc.emitStdout({ type: 'ready', host: '127.0.0.1', port: 45556 }))
        }
        return proc
      },
    })
    supervisors.push(sup)

    const lease = await sup.acquireLease({
      upstreamUrl: 'https://api.openai.com/v1',
      agentProtocol: 'anthropic',
      upstreamProtocol: 'chat',
      authKind: 'bearer',
      apiKey: 'sk-key',
      headers: {},
    })
    expect(requestedPorts).toEqual([45555, 0])
    expect(lease.origin).toBe('http://127.0.0.1:45556')
    lease.release()
  })

  it('restarts with backoff on crash and replays active leases', async () => {
    const procs: FakeBridgeProcess[] = []
    const requestedPorts: number[] = []
    const sup = new ProtocolBridgeSupervisor({
      resolveHelper: async () => '/fake/kettu-protocol-bridge',
      restartDelaysMs: [15, 30],
      spawnHelper: async (port) => {
        requestedPorts.push(port)
        const proc = new FakeBridgeProcess()
        procs.push(proc)
        queueMicrotask(() =>
          proc.emitStdout({ type: 'ready', host: '127.0.0.1', port: port || 42001 }),
        )
        return proc
      },
    })
    supervisors.push(sup)

    const lease = await sup.acquireLease({
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
      authKind: 'bearer',
      apiKey: 'sk-replay-me',
      headers: { 'X-Org': 'kettu' },
    })
    expect(procs).toHaveLength(1)

    // Crash the running sidecar.
    procs[0]!.emitExit(1, null)
    expect(sup.isRunning()).toBe(false)

    // Supervisor restarts, tries the previous bound port first, and replays the active lease.
    await vi.waitFor(() => expect(procs).toHaveLength(2))
    await vi.waitFor(() => expect(sup.isRunning()).toBe(true))
    expect(requestedPorts).toEqual([0, 42001])

    const replayed = procs[1]!.written.find(
      (m): m is Extract<HostToBridgeMessage, { type: 'lease_set' }> => m.type === 'lease_set',
    )
    expect(replayed).toMatchObject({
      type: 'lease_set',
      token: lease.token,
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'openai-response',
      upstreamProtocol: 'openai',
      authKind: 'bearer',
      apiKey: 'sk-replay-me',
      headers: { 'X-Org': 'kettu' },
    })
    lease.release()
  })

  it('surfaces ProtocolConversionError when binary is missing and captures conversion_error events', async () => {
    const missingSup = new ProtocolBridgeSupervisor({
      resolveHelper: async () => '/fake/kettu-protocol-bridge',
      spawnHelper: async () => null,
    })
    supervisors.push(missingSup)

    await expect(
      missingSup.acquireLease({
        upstreamUrl: 'https://api.deepseek.com/v1',
        agentProtocol: 'responses',
        upstreamProtocol: 'chat',
        authKind: 'bearer',
        apiKey: 'sk-key',
        headers: {},
      }),
    ).rejects.toBeInstanceOf(ProtocolConversionError)
    expect(missingSup.activeLeaseCount()).toBe(0)

    let proc!: FakeBridgeProcess
    let currentProxy: string | null = 'http://127.0.0.1:7890'
    const liveSup = new ProtocolBridgeSupervisor({
      resolveHelper: async () => '/fake/kettu-protocol-bridge',
      resolveProxy: async () => currentProxy,
      spawnHelper: async () => {
        proc = new FakeBridgeProcess()
        queueMicrotask(() => proc.emitStdout({ type: 'ready', host: '127.0.0.1', port: 43001 }))
        return proc
      },
    })
    supervisors.push(liveSup)

    const lease = await liveSup.acquireLease({
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
      authKind: 'bearer',
      apiKey: 'sk-key',
      headers: {},
    })

    // Initial lease carries resolved app proxy URL.
    expect(proc.written[0]).toMatchObject({
      type: 'lease_set',
      proxyUrl: 'http://127.0.0.1:7890',
    })

    // Proxy update pushes refreshed lease_set.
    currentProxy = 'socks5://127.0.0.1:1080'
    await liveSup.refreshProxy()
    expect(proc.written[proc.written.length - 1]).toMatchObject({
      type: 'lease_set',
      token: lease.token,
      proxyUrl: 'socks5://127.0.0.1:1080',
    })

    // Sidecar conversion_error event is captured and consumable per token.
    proc.emitStdout({
      type: 'conversion_error',
      token: lease.token,
      status: 400,
      stage: 'upstream',
      detail: 'Unsupported response_format schema',
    })
    expect(liveSup.consumeConversionError(lease.token)).toMatchObject({
      token: lease.token,
      statusCode: 400,
      stage: 'upstream',
      detail: 'Unsupported response_format schema',
    })
    expect(liveSup.consumeConversionError(lease.token)).toBeNull()
    lease.release()
  })

  it('fails with a download error, spawning nothing, when the bridge cannot be installed', async () => {
    const resolveHelper = vi.fn(async (): Promise<string> => {
      throw new Error('Could not reach the download server')
    })
    const spawnHelper = vi.fn(async () => null)
    const sup = new ProtocolBridgeSupervisor({ resolveHelper, spawnHelper })
    supervisors.push(sup)

    const attempt = sup.acquireLease({
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
      authKind: 'bearer',
      apiKey: 'sk-key',
      headers: {},
    })
    await expect(attempt).rejects.toBeInstanceOf(ProtocolConversionError)
    await expect(attempt).rejects.toMatchObject({
      stage: 'download',
      message: 'Could not reach the download server',
    })
    // One install attempt per start, never one per spawn retry.
    expect(resolveHelper).toHaveBeenCalledTimes(1)
    expect(spawnHelper).not.toHaveBeenCalled()
    expect(sup.activeLeaseCount()).toBe(0)
    expect(sup.isRunning()).toBe(false)
  })

  it('spawns the binary the resolver installed', async () => {
    const spawnedWith: string[] = []
    const sup = new ProtocolBridgeSupervisor({
      resolveHelper: async () => '/data/native-plugins/sh.kettu.protocol-bridge/0.1.0/bridge',
      spawnHelper: async (_port, helperPath) => {
        spawnedWith.push(helperPath)
        const proc = new FakeBridgeProcess()
        queueMicrotask(() => proc.emitStdout({ type: 'ready', host: '127.0.0.1', port: 44001 }))
        return proc
      },
    })
    supervisors.push(sup)

    const lease = await sup.acquireLease({
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
      authKind: 'bearer',
      apiKey: 'sk-key',
      headers: {},
    })
    expect(spawnedWith).toEqual(['/data/native-plugins/sh.kettu.protocol-bridge/0.1.0/bridge'])
    lease.release()
  })

  it('keeps retrying the previous bound port across transient pre-ready restart failures while active leases exist (#7505)', async () => {
    const requestedPorts: number[] = []
    const originChanges: BridgeOriginChange[] = []
    const leaseOriginChanges: { next: string; prev: string }[] = []
    const listeningByOrigin = new Map<string, Set<string>>()
    let spawnCount = 0
    let firstProc!: FakeBridgeProcess
    const initialBoundPort = 42690

    const sup = new ProtocolBridgeSupervisor({
      resolveHelper: async () => '/fake/kettu-protocol-bridge',
      restartDelaysMs: [15, 30],
      spawnHelper: async (port) => {
        requestedPorts.push(port)
        spawnCount++
        const attempt = spawnCount
        const proc = new FakeBridgeProcess()

        // First restart after crash exits before `ready` without any port-binding error.
        if (attempt === 2) {
          queueMicrotask(() => {
            proc.emitStderr('transient bootstrap failure')
            proc.emitExit(1, null)
          })
          return proc
        }

        const boundPort = port || initialBoundPort + attempt - 1
        const origin = `http://127.0.0.1:${boundPort}`
        const activeTokens = new Set<string>()
        const origWrite = proc.write.bind(proc)
        proc.write = (line: string) => {
          origWrite(line)
          const parsed = JSON.parse(line.trim()) as HostToBridgeMessage
          if (parsed.type === 'lease_set') activeTokens.add(parsed.token)
          else if (parsed.type === 'lease_delete') activeTokens.delete(parsed.token)
        }
        listeningByOrigin.set(origin, activeTokens)
        proc.onExit(() => {
          if (listeningByOrigin.get(origin) === activeTokens) {
            listeningByOrigin.delete(origin)
          }
        })

        if (attempt === 1) firstProc = proc
        queueMicrotask(() => proc.emitStdout({ type: 'ready', host: '127.0.0.1', port: boundPort }))
        return proc
      },
    })
    supervisors.push(sup)
    sup.onOriginChange((change) => originChanges.push(change))

    const lease = await sup.acquireLease({
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
      authKind: 'bearer',
      apiKey: 'sk-repro-7505',
      headers: {},
    })
    lease.onOriginChange((next, prev) => leaseOriginChanges.push({ next, prev }))

    const originalOrigin = lease.origin
    expect(originalOrigin).toBe(`http://127.0.0.1:${initialBoundPort}`)
    expect(listeningByOrigin.get(originalOrigin)?.size).toBe(1)

    // Crash the running bridge while the original port remains free.
    firstProc.emitExit(1, null)
    expect(sup.isRunning()).toBe(false)
    expect(listeningByOrigin.has(originalOrigin)).toBe(false)

    // Restart #1 fails transiently before ready; restart #2 must still request initialBoundPort.
    await vi.waitFor(() => expect(spawnCount).toBe(3))
    await vi.waitFor(() => expect(sup.isRunning()).toBe(true))

    expect(requestedPorts).toEqual([0, initialBoundPort, initialBoundPort])
    expect(sup.activeLeaseCount()).toBe(1)
    expect(sup.currentOrigin()).toBe(originalOrigin)
    expect(lease.origin).toBe(originalOrigin)
    expect(originChanges).toEqual([])
    expect(leaseOriginChanges).toEqual([])
    expect(listeningByOrigin.get(originalOrigin)?.size).toBe(1)
    expect(listeningByOrigin.get(originalOrigin)?.has(lease.token)).toBe(true)

    lease.release()
  })

  it('falls back cleanly to port 0 on EADDRINUSE, replays leases, and notifies origin change without looping', async () => {
    const procs: FakeBridgeProcess[] = []
    const requestedPorts: number[] = []
    const supervisorEvents: BridgeOriginChange[] = []
    const leaseEvents: { next: string; prev: string }[] = []

    const sup = new ProtocolBridgeSupervisor({
      resolveHelper: async () => '/fake/kettu-protocol-bridge',
      restartDelaysMs: [15, 30],
      spawnHelper: async (port) => {
        requestedPorts.push(port)
        const proc = new FakeBridgeProcess()
        procs.push(proc)
        if (procs.length === 1) {
          queueMicrotask(() => proc.emitStdout({ type: 'ready', host: '127.0.0.1', port: 42100 }))
        } else if (procs.length === 2) {
          queueMicrotask(() => {
            proc.emitStdout({ type: 'port_in_use', port, error: 'EADDRINUSE' })
            proc.emitExit(3, null)
          })
        } else {
          queueMicrotask(() => proc.emitStdout({ type: 'ready', host: '127.0.0.1', port: 42101 }))
        }
        return proc
      },
    })
    supervisors.push(sup)
    sup.onOriginChange((change) => supervisorEvents.push(change))

    const lease = await sup.acquireLease({
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
      authKind: 'bearer',
      apiKey: 'sk-eaddrinuse',
      headers: {},
    })
    lease.onOriginChange((next, prev) => leaseEvents.push({ next, prev }))
    expect(lease.origin).toBe('http://127.0.0.1:42100')

    procs[0]!.emitExit(1, null)

    await vi.waitFor(() => expect(procs).toHaveLength(3))
    await vi.waitFor(() => expect(sup.isRunning()).toBe(true))

    expect(requestedPorts).toEqual([0, 42100, 0])
    expect(sup.currentOrigin()).toBe('http://127.0.0.1:42101')
    expect(lease.origin).toBe('http://127.0.0.1:42101')
    expect(leaseEvents).toEqual([
      { prev: 'http://127.0.0.1:42100', next: 'http://127.0.0.1:42101' },
    ])
    expect(supervisorEvents).toEqual([
      {
        previousOrigin: 'http://127.0.0.1:42100',
        origin: 'http://127.0.0.1:42101',
        affectedTokens: [lease.token],
      },
    ])
    expect(procs[2]!.written.some((m) => m.type === 'lease_set' && m.token === lease.token)).toBe(
      true,
    )

    lease.release()
  })

  it('falls back to port 0 on EACCES bind failures and does not retry the blocked port on subsequent attempts', async () => {
    const procs: FakeBridgeProcess[] = []
    const requestedPorts: number[] = []
    const leaseEvents: { next: string; prev: string }[] = []

    const sup = new ProtocolBridgeSupervisor({
      resolveHelper: async () => '/fake/kettu-protocol-bridge',
      restartDelaysMs: [15, 30],
      spawnHelper: async (port) => {
        requestedPorts.push(port)
        const proc = new FakeBridgeProcess()
        procs.push(proc)
        if (procs.length === 1) {
          queueMicrotask(() => proc.emitStdout({ type: 'ready', host: '127.0.0.1', port: 42200 }))
        } else if (procs.length === 2) {
          queueMicrotask(() => {
            proc.emitStdout({
              type: 'error',
              message: `listen 127.0.0.1:${port}: bind: permission denied`,
            })
            proc.emitExit(1, null)
          })
        } else if (procs.length === 3) {
          // Transient crash on the port-0 fallback; next start attempt must stay on port 0.
          queueMicrotask(() => proc.emitExit(1, null))
        } else {
          queueMicrotask(() => proc.emitStdout({ type: 'ready', host: '127.0.0.1', port: 42201 }))
        }
        return proc
      },
    })
    supervisors.push(sup)

    const lease = await sup.acquireLease({
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
      authKind: 'bearer',
      apiKey: 'sk-eacces',
      headers: {},
    })
    lease.onOriginChange((next, prev) => leaseEvents.push({ next, prev }))

    procs[0]!.emitExit(1, null)

    await vi.waitFor(() => expect(procs).toHaveLength(4))
    await vi.waitFor(() => expect(sup.isRunning()).toBe(true))

    expect(requestedPorts).toEqual([0, 42200, 0, 0])
    expect(lease.origin).toBe('http://127.0.0.1:42201')
    expect(leaseEvents).toEqual([
      { prev: 'http://127.0.0.1:42200', next: 'http://127.0.0.1:42201' },
    ])

    lease.release()
  })

  it('starts cleanly on port 0 when no active leases require the previous origin', async () => {
    const procs: FakeBridgeProcess[] = []
    const requestedPorts: number[] = []
    const originChanges: BridgeOriginChange[] = []

    const sup = new ProtocolBridgeSupervisor({
      resolveHelper: async () => '/fake/kettu-protocol-bridge',
      idleExitMs: 20,
      restartDelaysMs: [40],
      spawnHelper: async (port) => {
        requestedPorts.push(port)
        const proc = new FakeBridgeProcess()
        procs.push(proc)
        const boundPort = procs.length === 1 ? 42300 : procs.length === 2 ? 42301 : 42302
        queueMicrotask(() => proc.emitStdout({ type: 'ready', host: '127.0.0.1', port: boundPort }))
        return proc
      },
    })
    supervisors.push(sup)
    sup.onOriginChange((change) => originChanges.push(change))

    // 1) Lease released -> idle exit -> next lease starts on port 0 without pinning 42300.
    const lease1 = await sup.acquireLease({
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
      authKind: 'bearer',
      apiKey: 'sk-1',
      headers: {},
    })
    expect(lease1.origin).toBe('http://127.0.0.1:42300')
    lease1.release()
    await vi.waitFor(() => expect(sup.isRunning()).toBe(false))

    const lease2 = await sup.acquireLease({
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
      authKind: 'bearer',
      apiKey: 'sk-2',
      headers: {},
    })
    expect(requestedPorts).toEqual([0, 0])
    expect(lease2.origin).toBe('http://127.0.0.1:42301')
    expect(originChanges).toEqual([])

    // 2) Crash while lease2 is active, then lease2 is released before restart timer fires:
    // supervisor cancels the pending restart and a later lease starts cleanly on port 0.
    procs[1]!.emitExit(1, null)
    lease2.release()
    await new Promise((resolve) => setTimeout(resolve, 70))
    expect(procs).toHaveLength(2)

    const lease3 = await sup.acquireLease({
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'responses',
      upstreamProtocol: 'chat',
      authKind: 'bearer',
      apiKey: 'sk-3',
      headers: {},
    })
    expect(requestedPorts).toEqual([0, 0, 0])
    expect(lease3.origin).toBe('http://127.0.0.1:42302')
    expect(originChanges).toEqual([])
    lease3.release()
  })
})
