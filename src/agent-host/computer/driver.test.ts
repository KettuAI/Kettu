import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ErrorCode, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  ComputerDriver,
  isMcpConnectionError,
  isMcpTimeoutError,
  type DriverClientLike,
  type DriverConnection,
  type DriverTransportLike,
} from './driver'

class FakeStderr extends EventEmitter {
  pushText(text: string): void {
    this.emit('data', Buffer.from(text))
  }
}

interface FakeConnectionHandle {
  readonly index: number
  readonly pid: number
  readonly stderr: FakeStderr
  readonly client: DriverClientLike
  readonly transport: DriverTransportLike
  readonly calls: { name: string; args: Record<string, unknown>; timeout?: number }[]
  readonly closeCalls: number
  setCloseCount: () => void
  emitClose: () => void
  emitError: (error: Error) => void
  rejectInFlight: (error: Error) => void
}

interface FakeConnectionConfig {
  pid?: number
  /** Clear `transport.pid` before `connect()` rejects, mirroring MCP SDK's `Client.connect()`. */
  clearPidOnConnectFailure?: boolean
  connectHandler?: (transport: DriverTransportLike, options?: { timeout?: number }) => Promise<void>
  callHandler?: (
    name: string,
    args: Record<string, unknown>,
    options?: { timeout?: number },
    handle?: FakeConnectionHandle,
  ) => Promise<CallToolResult>
  closeHandler?: (handle: FakeConnectionHandle) => Promise<void>
}

function makeConnection(index: number, config: FakeConnectionConfig = {}): FakeConnectionHandle {
  const pid = config.pid ?? 1000 + index
  let exposedPid: number | null = null
  const stderr = new FakeStderr()
  const calls: { name: string; args: Record<string, unknown>; timeout?: number }[] = []
  let closeCalls = 0
  let closed = false
  const pendingRejects = new Set<(error: Error) => void>()

  const transport: DriverTransportLike = {
    get pid() {
      return exposedPid
    },
    stderr,
    async start() {
      exposedPid = pid
    },
    async close() {
      exposedPid = null
      if (!closed) {
        closed = true
        transport.onclose?.()
      }
    },
  }

  const client: DriverClientLike = {
    async connect(t, options) {
      const prevOnClose = t.onclose
      t.onclose = () => {
        prevOnClose?.()
        const error = new McpError(ErrorCode.ConnectionClosed, 'Connection closed')
        for (const reject of [...pendingRejects]) reject(error)
        pendingRejects.clear()
        client.onclose?.()
      }
      await t.start?.()
      if (config.connectHandler) {
        try {
          await config.connectHandler(t, options)
        } catch (error) {
          if (config.clearPidOnConnectFailure) exposedPid = null
          throw error
        }
      }
    },
    async callTool(params, _schema, options) {
      calls.push({ name: params.name, args: params.arguments, timeout: options?.timeout })
      if (config.callHandler) {
        return new Promise<CallToolResult>((resolve, reject) => {
          const onReject = (error: Error) => {
            pendingRejects.delete(onReject)
            reject(error)
          }
          pendingRejects.add(onReject)
          config.callHandler!(params.name, params.arguments, options, handle).then(
            (result) => {
              pendingRejects.delete(onReject)
              resolve(result)
            },
            (error: unknown) => {
              pendingRejects.delete(onReject)
              reject(error)
            },
          )
        })
      }
      return { content: [{ type: 'text', text: `${params.name} ok #${index}` }] }
    },
    async close() {
      closeCalls += 1
      if (config.closeHandler) {
        await config.closeHandler(handle)
        return
      }
      await transport.close()
    },
  }

  const handle: FakeConnectionHandle = {
    index,
    pid,
    stderr,
    client,
    transport,
    calls,
    get closeCalls() {
      return closeCalls
    },
    setCloseCount: () => {
      closeCalls += 1
    },
    emitClose: () => {
      if (!closed) {
        closed = true
        transport.onclose?.()
      }
    },
    emitError: (error) => {
      client.onerror?.(error)
    },
    rejectInFlight: (error) => {
      for (const reject of [...pendingRejects]) reject(error)
      pendingRejects.clear()
    },
  }
  return handle
}

afterEach(() => {
  vi.useRealTimers()
})

describe('MCP error classification', () => {
  it('detects MCP -32001 timeout errors and rejects unrelated errors', () => {
    expect(isMcpTimeoutError(new McpError(ErrorCode.RequestTimeout, 'Request timed out'))).toBe(
      true,
    )
    expect(isMcpTimeoutError({ code: -32001, message: 'Request timed out' })).toBe(true)
    expect(isMcpTimeoutError(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }))).toBe(
      true,
    )
    expect(isMcpTimeoutError(new Error('MCP error -32001: Request timed out'))).toBe(true)

    expect(isMcpTimeoutError(new McpError(ErrorCode.InvalidParams, 'Invalid params'))).toBe(false)
    expect(isMcpTimeoutError(new McpError(ErrorCode.ConnectionClosed, 'Connection closed'))).toBe(
      false,
    )
    expect(isMcpTimeoutError(new Error('Window not found'))).toBe(false)
    expect(isMcpTimeoutError(null)).toBe(false)
  })

  it('detects closed/broken transport errors without matching ordinary tool errors', () => {
    expect(
      isMcpConnectionError(new McpError(ErrorCode.ConnectionClosed, 'Connection closed')),
    ).toBe(true)
    expect(isMcpConnectionError(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).toBe(
      true,
    )
    expect(isMcpConnectionError(new Error('Not connected'))).toBe(true)
    expect(isMcpConnectionError(new McpError(ErrorCode.RequestTimeout, 'Request timed out'))).toBe(
      false,
    )
    expect(isMcpConnectionError(new Error('Element not found'))).toBe(false)
  })
})

describe('ComputerDriver timeout recovery and restart', () => {
  it('tears down a wedged driver on MCP -32001 timeout and respawns fresh on the next call', async () => {
    const connections: FakeConnectionHandle[] = []
    const killedPids: number[] = []
    const logs: [string, string][] = []

    const driver = new ComputerDriver({
      path: 'cua-driver.exe',
      platform: 'win32',
      log: (level, message) => logs.push([level, message]),
      closeTimeoutMs: 50,
      killPid: async (pid) => {
        killedPids.push(pid)
      },
      createConnection: async (): Promise<DriverConnection> => {
        const index = connections.length + 1
        const handle = makeConnection(index, {
          pid: 4000 + index,
          callHandler: async (name) => {
            if (index === 1 && name === 'click') {
              throw new McpError(ErrorCode.RequestTimeout, 'Request timed out')
            }
            return { content: [{ type: 'text', text: `${name} from #${index}` }] }
          },
        })
        connections.push(handle)
        return { client: handle.client, transport: handle.transport }
      },
    })

    await expect(driver.call('click', { x: 10, y: 20 })).rejects.toThrow('MCP error -32001')
    expect(connections).toHaveLength(1)
    expect(connections[0]!.closeCalls).toBe(1)
    expect(killedPids).toEqual([4001])

    const recovered = await driver.call('get_window_state', { pid: 10, window_id: 1 })
    expect(connections).toHaveLength(2)
    expect(recovered.content).toEqual([{ type: 'text', text: 'get_window_state from #2' }])
    expect(logs.some(([, msg]) => msg.includes('restarting driver'))).toBe(true)

    await driver.stop()
  })

  it('respects timeoutResetThreshold and resets consecutive timeout count on success', async () => {
    const connections: FakeConnectionHandle[] = []
    const killedPids: number[] = []
    let attempt = 0

    const driver = new ComputerDriver({
      path: 'cua-driver.exe',
      platform: 'win32',
      log: () => {},
      timeoutResetThreshold: 2,
      closeTimeoutMs: 50,
      killPid: async (pid) => {
        killedPids.push(pid)
      },
      createConnection: async () => {
        const index = connections.length + 1
        const handle = makeConnection(index, {
          pid: 5000 + index,
          callHandler: async (name) => {
            attempt += 1
            // Attempt 1 times out, attempt 2 succeeds (resets streak), attempts 3 & 4 time out.
            if (index === 1 && (attempt === 1 || attempt === 3 || attempt === 4)) {
              throw new McpError(ErrorCode.RequestTimeout, 'Request timed out')
            }
            return { content: [{ type: 'text', text: `${name} #${index}` }] }
          },
        })
        connections.push(handle)
        return { client: handle.client, transport: handle.transport }
      },
    })

    await expect(driver.call('click', {})).rejects.toThrow('-32001')
    expect(connections).toHaveLength(1)
    expect(killedPids).toEqual([])

    // Success resets consecutive timeout count on session #1.
    await expect(driver.call('list_windows', {})).resolves.toEqual({
      content: [{ type: 'text', text: 'list_windows #1' }],
    })
    expect(connections).toHaveLength(1)

    // Two consecutive timeouts now tear down session #1.
    await expect(driver.call('press_key', {})).rejects.toThrow('-32001')
    expect(killedPids).toEqual([])
    await expect(driver.call('list_windows', {})).rejects.toThrow('-32001')
    expect(killedPids).toEqual([5001])

    // Next call spawns fresh session #2.
    await expect(driver.call('get_window_state', {})).resolves.toEqual({
      content: [{ type: 'text', text: 'get_window_state #2' }],
    })
    expect(connections).toHaveLength(2)

    await driver.stop()
  })

  it('does not tear down an active driver when a background call with resetOnTimeout: false times out', async () => {
    const connections: FakeConnectionHandle[] = []
    const killedPids: number[] = []

    const driver = new ComputerDriver({
      path: 'cua-driver.exe',
      platform: 'win32',
      log: () => {},
      killPid: async (pid) => {
        killedPids.push(pid)
      },
      createConnection: async () => {
        const index = connections.length + 1
        const handle = makeConnection(index, {
          callHandler: async (name) => {
            if (name === 'list_windows') {
              throw new McpError(ErrorCode.RequestTimeout, 'Request timed out')
            }
            return { content: [{ type: 'text', text: `${name} ok` }] }
          },
        })
        connections.push(handle)
        return { client: handle.client, transport: handle.transport }
      },
    })

    await expect(
      driver.call('list_windows', { pid: 10 }, { timeoutMs: 2_500, resetOnTimeout: false }),
    ).rejects.toThrow('-32001')
    expect(killedPids).toEqual([])
    expect(connections[0]!.closeCalls).toBe(0)

    await driver.call('get_window_state', { pid: 10, window_id: 1 })
    expect(connections).toHaveLength(1)

    await driver.stop()
  })

  it('bounds hung close() on timeout and rejects other wedged in-flight calls via onclose fallback', async () => {
    const connections: FakeConnectionHandle[] = []
    const killedPids: number[] = []

    const driver = new ComputerDriver({
      path: 'cua-driver.exe',
      platform: 'win32',
      log: () => {},
      closeTimeoutMs: 25,
      killPid: async (pid) => {
        killedPids.push(pid)
      },
      createConnection: async () => {
        const index = connections.length + 1
        const handle = makeConnection(index, {
          pid: 6000 + index,
          // Simulate a wedged Windows stdio handle where close() never settles or emits 'close'.
          closeHandler: () => new Promise<void>(() => {}),
          callHandler: async (name) => {
            if (index === 1 && name === 'click') {
              throw new McpError(ErrorCode.RequestTimeout, 'Request timed out')
            }
            if (index === 1 && name === 'list_windows') {
              return new Promise<CallToolResult>(() => {})
            }
            return { content: [{ type: 'text', text: `${name} #${index}` }] }
          },
        })
        connections.push(handle)
        return { client: handle.client, transport: handle.transport }
      },
    })

    // Start a hung call alongside a call that times out.
    const hungCall = driver.call('list_windows', { pid: 10 }, { resetOnTimeout: false })
    await vi.waitFor(() => expect(connections).toHaveLength(1))

    await expect(driver.call('click', { x: 1, y: 2 })).rejects.toThrow('-32001')
    // Teardown invoked transport.onclose() fallback so the other wedged call settles immediately.
    await expect(hungCall).rejects.toThrow('Connection closed')
    expect(killedPids).toEqual([6001])

    const next = await driver.call('list_apps', {})
    expect(connections).toHaveLength(2)
    expect(next.content).toEqual([{ type: 'text', text: 'list_apps #2' }])

    await driver.stop()
  })

  it('captures PID and terminates a driver whose MCP connect handshake times out', async () => {
    const connections: FakeConnectionHandle[] = []
    const killedPids: number[] = []

    const driver = new ComputerDriver({
      path: 'cua-driver.exe',
      platform: 'win32',
      log: () => {},
      connectTimeoutMs: 100,
      closeTimeoutMs: 25,
      killPid: async (pid) => {
        killedPids.push(pid)
      },
      createConnection: async () => {
        const index = connections.length + 1
        const handle = makeConnection(index, {
          pid: 7000 + index,
          clearPidOnConnectFailure: true,
          connectHandler: async () => {
            if (index === 1) {
              throw new McpError(ErrorCode.RequestTimeout, 'Request timed out')
            }
          },
        })
        connections.push(handle)
        return { client: handle.client, transport: handle.transport }
      },
    })

    await expect(driver.call('list_apps', {})).rejects.toThrow('-32001')
    expect(killedPids).toEqual([7001])

    const recovered = await driver.call('list_apps', {})
    expect(connections).toHaveLength(2)
    expect(recovered.content).toEqual([{ type: 'text', text: 'list_apps ok #2' }])

    await driver.stop()
  })

  it('serializes concurrent callers behind teardown so only one replacement driver spawns', async () => {
    const connections: FakeConnectionHandle[] = []
    let killStarted = false
    let finishKill!: () => void
    const killGate = new Promise<void>((resolve) => {
      finishKill = resolve
    })

    const driver = new ComputerDriver({
      path: 'cua-driver.exe',
      platform: 'win32',
      log: () => {},
      closeTimeoutMs: 50,
      killPid: async () => {
        killStarted = true
        await killGate
      },
      createConnection: async () => {
        const index = connections.length + 1
        const handle = makeConnection(index, {
          pid: 8000 + index,
          callHandler: async (name) => {
            if (index === 1 && name === 'click') {
              throw new McpError(ErrorCode.RequestTimeout, 'Request timed out')
            }
            return { content: [{ type: 'text', text: `${name} #${index}` }] }
          },
        })
        connections.push(handle)
        return { client: handle.client, transport: handle.transport }
      },
    })

    const failing = driver.call('click', {})
    await vi.waitFor(() => expect(killStarted).toBe(true))

    // Two new calls arrive while session #1 is still being terminated.
    const c1 = driver.call('list_apps', {})
    const c2 = driver.call('list_windows', { pid: 10 })
    // Neither should spawn a replacement until teardown finishes.
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(connections).toHaveLength(1)

    finishKill()
    await expect(failing).rejects.toThrow('-32001')
    const [r1, r2] = await Promise.all([c1, c2])
    expect(connections).toHaveLength(2)
    expect(r1.content).toEqual([{ type: 'text', text: 'list_apps #2' }])
    expect(r2.content).toEqual([{ type: 'text', text: 'list_windows #2' }])

    await driver.stop()
  })

  it('aborts callers waiting on teardown when stop() is called explicitly, and force-kills hung stop()', async () => {
    const connections: FakeConnectionHandle[] = []
    const killedPids: number[] = []
    let releaseFirstKill!: () => void

    const driver = new ComputerDriver({
      path: 'cua-driver.exe',
      platform: 'win32',
      log: () => {},
      closeTimeoutMs: 25,
      killPid: async (pid) => {
        killedPids.push(pid)
        if (pid === 9001) {
          await new Promise<void>((resolve) => {
            releaseFirstKill = resolve
          })
        }
      },
      createConnection: async () => {
        const index = connections.length + 1
        const handle = makeConnection(index, {
          pid: 9000 + index,
          closeHandler: index === 2 ? () => new Promise<void>(() => {}) : undefined,
          callHandler: async (name) => {
            if (index === 1 && name === 'click') {
              throw new McpError(ErrorCode.RequestTimeout, 'Request timed out')
            }
            return { content: [{ type: 'text', text: `${name} #${index}` }] }
          },
        })
        connections.push(handle)
        return { client: handle.client, transport: handle.transport }
      },
    })

    const timedOut = driver.call('click', {})
    await vi.waitFor(() => expect(killedPids).toEqual([9001]))

    const waitingCaller = driver.call('list_apps', {})
    const stopping = driver.stop()
    releaseFirstKill()

    await expect(timedOut).rejects.toThrow('-32001')
    await expect(waitingCaller).rejects.toThrow('stopped')
    await stopping
    // No replacement driver was spawned after explicit stop().
    expect(connections).toHaveLength(1)

    // Subsequent session whose graceful close() hangs escalates to killPid cleanly on stop().
    await driver.call('list_apps', {})
    expect(connections).toHaveLength(2)
    await expect(driver.stop()).resolves.toBeUndefined()
    expect(killedPids).toEqual([9001, 9002])
  })

  it('isolates stderr and transport errors and resets the session on broken connection errors', async () => {
    const connections: FakeConnectionHandle[] = []
    const logs: [string, string][] = []

    const driver = new ComputerDriver({
      path: 'cua-driver.exe',
      platform: 'win32',
      log: (level, message) => logs.push([level, message]),
      closeTimeoutMs: 25,
      killPid: async () => {},
      createConnection: async () => {
        const index = connections.length + 1
        const handle = makeConnection(index, {
          callHandler: async (name) => {
            if (index === 1 && name === 'click') {
              throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
            }
            return { content: [{ type: 'text', text: `${name} #${index}` }] }
          },
        })
        connections.push(handle)
        return { client: handle.client, transport: handle.transport }
      },
    })

    await driver.call('list_apps', {})
    expect(connections).toHaveLength(1)

    // Emitting errors on stderr and transport must not throw uncaught exceptions.
    expect(() => {
      connections[0]!.stderr.emit('error', new Error('broken stderr pipe'))
      connections[0]!.emitError(new Error('malformed json'))
    }).not.toThrow()
    expect(logs.some(([, msg]) => msg.includes('stderr error'))).toBe(true)
    expect(logs.some(([, msg]) => msg.includes('transport error'))).toBe(true)

    // EPIPE resets session #1 so the next call spawns session #2 cleanly.
    await expect(driver.call('click', {})).rejects.toThrow('EPIPE')
    const recovered = await driver.call('list_apps', {})
    expect(connections).toHaveLength(2)
    expect(recovered.content).toEqual([{ type: 'text', text: 'list_apps #2' }])

    await driver.stop()
  })
})
