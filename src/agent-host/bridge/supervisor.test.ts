import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ProtocolBridgeSupervisor,
  ProtocolConversionError,
  type BridgeHelperProcess,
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
})
