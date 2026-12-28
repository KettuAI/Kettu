// Regression tests for terminal-host shutdown ordering, Windows async process-tree teardown,
// reentrancy protection, timeout fallback, and non-Windows parity (#7049).

import { describe, expect, it, vi } from 'vitest'
import type { MainToTerminalHost, TerminalHostToMain } from '@shared/host-control'
import type { Platform } from '@shared/platform'
import type { ControlChannel, PortChannel } from '@shared/port-channel'
import type { FromPort } from '@shared/port-rpc'
import type { TerminalEvent } from '@shared/terminal-host'
import { startTerminalHost } from './start'
import { type PtyProcess, WINDOWS_DISPOSE_TIMEOUT_MS } from './terminals'

class FakePty implements PtyProcess {
  readonly pid: number
  process: string
  killCalls = 0
  private readonly onKill?: (pid: number) => void

  constructor(pid: number, processName: string, onKill?: (pid: number) => void) {
    this.pid = pid
    this.process = processName
    this.onKill = onKill
  }

  onData() {
    return { dispose: () => undefined }
  }
  onExit() {
    return { dispose: () => undefined }
  }
  write(): void {}
  resize(): void {}
  pause(): void {}
  resume(): void {}
  kill(): void {
    this.killCalls += 1
    this.onKill?.(this.pid)
  }
}

function createFakeControl(onSend?: (message: TerminalHostToMain) => void) {
  const sent: TerminalHostToMain[] = []
  let listener: ((message: MainToTerminalHost) => void) | null = null
  const channel: ControlChannel<MainToTerminalHost, TerminalHostToMain> = {
    send: (message) => {
      sent.push(message)
      onSend?.(message)
    },
    onMessage: (fn) => {
      listener = fn
    },
  }
  return {
    channel,
    sent,
    deliver: (message: MainToTerminalHost) => listener?.(message),
  }
}

function createFakePort(onCloseCallback?: () => void) {
  const received: FromPort<TerminalEvent>[] = []
  let messageListener: ((data: unknown) => void) | null = null
  let closeListener: (() => void) | null = null
  let closed = false

  const port: PortChannel<FromPort<TerminalEvent>> = {
    send: (message) => received.push(message),
    onMessage: (fn) => {
      messageListener = fn
    },
    onClose: (fn) => {
      closeListener = fn
    },
    close: () => {
      if (closed) return
      closed = true
      onCloseCallback?.()
      closeListener?.()
    },
  }

  return {
    port,
    received,
    isClosed: () => closed,
    request: async (id: number, method: string, params: unknown) => {
      messageListener?.({ type: 'request', id, method, params })
      await vi.waitFor(() => {
        expect(
          received.some(
            (msg) => (msg.type === 'response' || msg.type === 'error') && msg.id === id,
          ),
        ).toBe(true)
      })
      return received.find(
        (msg) => (msg.type === 'response' || msg.type === 'error') && msg.id === id,
      )
    },
  }
}

function initMessage(platform: Platform, projectPath: string): MainToTerminalHost {
  return {
    type: 'terminal-host:init',
    platform,
    appVersion: '0.1.85',
    locale: 'en',
    settings: { shellPath: null, fontSize: 13, allowDevices: false },
    projects: [projectPath],
    authCommands: [],
  }
}

describe('startTerminalHost shutdown (#7049)', () => {
  it('closes ports, awaits Windows killWindowsTree before pty.kill, then emits stopped and exits', async () => {
    const timeline: string[] = []
    const ptys: FakePty[] = []
    let nextPid = 5100
    let resolveTreeKill: (() => void) | null = null
    const exitCodes: number[] = []

    const control = createFakeControl((msg) => {
      if (msg.type === 'terminal-host:stopped') timeline.push('host:stopped')
    })
    const killWindowsTree = vi.fn((pid: number) => {
      timeline.push(`tree-start:${pid}`)
      return new Promise<void>((resolve) => {
        resolveTreeKill = () => {
          timeline.push(`tree-end:${pid}`)
          resolve()
        }
      })
    })

    const host = startTerminalHost(control.channel, {
      env: { SystemRoot: 'C:\\Windows' },
      findOnPath: async (program) =>
        program === 'pwsh.exe' ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : null,
      canonicalizeProject: async (p) => p,
      killWindowsTree,
      loadPty: async () => () => {
        const pty = new FakePty(nextPid++, 'pwsh.exe', (pid) => timeline.push(`pty-kill:${pid}`))
        ptys.push(pty)
        return pty
      },
      exit: (code) => {
        timeline.push(`exit:${code}`)
        exitCodes.push(code)
      },
    })

    control.deliver(initMessage('win32', 'C:\\work\\app'))
    expect(control.sent).toContainEqual({ type: 'terminal-host:ready' })

    const client = createFakePort(() => timeline.push('port:close'))
    host.connect(client.port, 1)
    const created = await client.request(1, 'terminals.create', {
      projectPath: 'C:\\work\\app',
      cols: 80,
      rows: 24,
    })
    expect(created?.type).toBe('response')
    expect(ptys).toHaveLength(1)

    // Trigger shutdown: ports must close immediately, killWindowsTree starts, but pty.kill,
    // terminal-host:stopped, and process exit must all wait for taskkill completion.
    control.deliver({ type: 'terminal-host:shutdown' })
    expect(client.isClosed()).toBe(true)
    expect(killWindowsTree).toHaveBeenCalledTimes(1)
    expect(killWindowsTree).toHaveBeenCalledWith(5100)
    expect(ptys[0]!.killCalls).toBe(0)
    expect(control.sent.some((m) => m.type === 'terminal-host:stopped')).toBe(false)
    expect(exitCodes).toEqual([])

    // Any late port connecting while async shutdown is in progress is immediately closed.
    const latePort = createFakePort()
    host.connect(latePort.port, 2)
    expect(latePort.isClosed()).toBe(true)

    // Complete killWindowsTree and verify exact teardown order.
    resolveTreeKill!()
    await vi.waitFor(() => expect(exitCodes).toEqual([0]))

    expect(ptys[0]!.killCalls).toBe(1)
    expect(timeline).toEqual([
      'port:close',
      'tree-start:5100',
      'tree-end:5100',
      'pty-kill:5100',
      'host:stopped',
      'exit:0',
    ])
  })

  it('guards against reentrant shutdown messages and emits terminal-host:stopped once', async () => {
    const ptys: FakePty[] = []
    let resolveTreeKill: (() => void) | null = null
    const exitCodes: number[] = []
    const control = createFakeControl()
    const killWindowsTree = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveTreeKill = resolve
        }),
    )

    const host = startTerminalHost(control.channel, {
      env: { SystemRoot: 'C:\\Windows' },
      findOnPath: async (program) =>
        program === 'pwsh.exe' ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : null,
      canonicalizeProject: async (p) => p,
      killWindowsTree,
      loadPty: async () => () => {
        const pty = new FakePty(5200, 'pwsh.exe')
        ptys.push(pty)
        return pty
      },
      exit: (code) => exitCodes.push(code),
    })

    control.deliver(initMessage('win32', 'C:\\work\\app'))
    const client = createFakePort()
    host.connect(client.port, 1)
    await client.request(1, 'terminals.create', {
      projectPath: 'C:\\work\\app',
      cols: 80,
      rows: 24,
    })

    // Deliver duplicate shutdown messages (e.g. IPC shutdown followed by IPC disconnect).
    control.deliver({ type: 'terminal-host:shutdown' })
    control.deliver({ type: 'terminal-host:shutdown' })
    control.deliver({ type: 'terminal-host:busy-request', requestId: 99 })

    expect(killWindowsTree).toHaveBeenCalledTimes(1)
    expect(control.sent.filter((m) => m.type === 'terminal-host:stopped')).toHaveLength(0)
    expect(control.sent.filter((m) => m.type === 'terminal-host:busy')).toHaveLength(0)

    resolveTreeKill!()
    await vi.waitFor(() => expect(exitCodes).toEqual([0]))

    expect(ptys[0]!.killCalls).toBe(1)
    expect(control.sent.filter((m) => m.type === 'terminal-host:stopped')).toHaveLength(1)
    expect(exitCodes).toEqual([0])
  })

  it('still calls pty.kill, emits stopped, and exits when Windows killWindowsTree hangs past the timeout', async () => {
    const ptys: FakePty[] = []
    const exitCodes: number[] = []
    const control = createFakeControl()
    const killWindowsTree = vi.fn(() => new Promise<void>(() => {}))

    const host = startTerminalHost(control.channel, {
      env: { SystemRoot: 'C:\\Windows' },
      findOnPath: async (program) =>
        program === 'pwsh.exe' ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : null,
      canonicalizeProject: async (p) => p,
      killWindowsTree,
      loadPty: async () => () => {
        const pty = new FakePty(5300, 'pwsh.exe')
        ptys.push(pty)
        return pty
      },
      exit: (code) => exitCodes.push(code),
    })

    control.deliver(initMessage('win32', 'C:\\work\\app'))
    const client = createFakePort()
    host.connect(client.port, 1)
    await client.request(1, 'terminals.create', {
      projectPath: 'C:\\work\\app',
      cols: 80,
      rows: 24,
    })

    vi.useFakeTimers()
    try {
      control.deliver({ type: 'terminal-host:shutdown' })
      await vi.advanceTimersByTimeAsync(WINDOWS_DISPOSE_TIMEOUT_MS - 1)
      expect(ptys[0]!.killCalls).toBe(0)
      expect(control.sent.some((m) => m.type === 'terminal-host:stopped')).toBe(false)
      expect(exitCodes).toEqual([])

      await vi.advanceTimersByTimeAsync(1)
      expect(ptys[0]!.killCalls).toBe(1)
      expect(control.sent.filter((m) => m.type === 'terminal-host:stopped')).toHaveLength(1)
      expect(exitCodes).toEqual([0])
    } finally {
      vi.useRealTimers()
    }
  })

  it('exits cleanly if shutdown arrives before init or if sending stopped throws', async () => {
    const exitCodes: number[] = []
    const control = createFakeControl((msg) => {
      if (msg.type === 'terminal-host:stopped') throw new Error('channel closed')
    })

    startTerminalHost(control.channel, {
      exit: (code) => exitCodes.push(code),
    })

    control.deliver({ type: 'terminal-host:shutdown' })
    control.deliver(initMessage('win32', 'C:\\work\\app'))

    await vi.waitFor(() => expect(exitCodes).toEqual([0]))
    expect(control.sent.some((m) => m.type === 'terminal-host:ready')).toBe(false)
  })

  it('keeps non-Windows shutdown synchronous for PTY teardown without invoking killWindowsTree', async () => {
    const ptys: FakePty[] = []
    const exitCodes: number[] = []
    const control = createFakeControl()
    const killWindowsTree = vi.fn(async () => {})

    const host = startTerminalHost(control.channel, {
      env: { SHELL: '/bin/bash' },
      findOnPath: async () => null,
      canonicalizeProject: async (p) => p,
      killWindowsTree,
      loadPty: async () => () => {
        const pty = new FakePty(5400, 'bash')
        ptys.push(pty)
        return pty
      },
      exit: (code) => exitCodes.push(code),
    })

    control.deliver(initMessage('linux', '/work/app'))
    const client = createFakePort()
    host.connect(client.port, 1)
    await client.request(1, 'terminals.create', {
      projectPath: '/work/app',
      cols: 80,
      rows: 24,
    })

    control.deliver({ type: 'terminal-host:shutdown' })
    expect(client.isClosed()).toBe(true)
    expect(killWindowsTree).not.toHaveBeenCalled()
    expect(ptys[0]!.killCalls).toBe(1)

    await vi.waitFor(() => expect(exitCodes).toEqual([0]))
    expect(control.sent.filter((m) => m.type === 'terminal-host:stopped')).toHaveLength(1)
  })

  it('notifies main with terminal-host:device-port-closed when a tracked device port closes or is rejected before init (#8317)', () => {
    const control = createFakeControl()
    const host = startTerminalHost(control.channel, { exit: () => {} })

    // Pre-init rejection still releases the tracked devicePortId immediately.
    const earlyPort = createFakePort()
    host.connect(earlyPort.port, -1, { id: 'dev-early', name: 'Early Phone' }, 41)
    expect(earlyPort.isClosed()).toBe(true)
    expect(control.sent).toContainEqual({
      type: 'terminal-host:device-port-closed',
      devicePortId: 41,
    })

    control.deliver(initMessage('darwin', '/work/app'))
    const devicePort = createFakePort()
    host.connect(devicePort.port, -1, { id: 'dev-1', name: 'Phone' }, 42)
    expect(control.sent.filter((m) => m.type === 'terminal-host:device-port-closed')).toHaveLength(
      1,
    )

    devicePort.port.close()
    expect(control.sent).toContainEqual({
      type: 'terminal-host:device-port-closed',
      devicePortId: 42,
    })

    // Window ports without devicePortId do not emit device-port-closed.
    const windowPort = createFakePort()
    host.connect(windowPort.port, 1)
    windowPort.port.close()
    expect(control.sent.filter((m) => m.type === 'terminal-host:device-port-closed')).toHaveLength(
      2,
    )
  })

  it('answers terminal-host:alive and terminal-host:idle-check over the control channel without allocating MessagePorts (#13187)', async () => {
    const ptys: FakePty[] = []
    const exitCallbacks: Array<(event: { exitCode: number }) => void> = []
    const control = createFakeControl()

    const host = startTerminalHost(control.channel, {
      env: { SHELL: '/bin/bash' },
      findOnPath: async () => null,
      canonicalizeProject: async (p) => p,
      loadPty: async () => () => {
        const pty = new FakePty(5500, 'bash')
        pty.onExit = ((cb: (event: { exitCode: number }) => void) => {
          exitCallbacks.push(cb)
          return { dispose: () => undefined }
        }) as FakePty['onExit']
        ptys.push(pty)
        return pty
      },
      exit: () => {},
    })

    // Heartbeat echoes alive before and after init.
    control.deliver({ type: 'terminal-host:alive' })
    expect(control.sent).toContainEqual({ type: 'terminal-host:alive' })

    control.deliver(initMessage('linux', '/work/app'))
    control.deliver({ type: 'terminal-host:idle-check', requestId: 1 })
    await vi.waitFor(() => {
      expect(control.sent).toContainEqual({
        type: 'terminal-host:idle-status',
        requestId: 1,
        idle: true,
      })
    })

    // Once a terminal exists, idle-check reports false until the terminal is removed.
    const client = createFakePort()
    host.connect(client.port, 1)
    const created = await client.request(1, 'terminals.create', {
      projectPath: '/work/app',
      cols: 80,
      rows: 24,
    })
    const terminalId = (created as { result?: { id: string } })?.result?.id
    expect(terminalId).toBeTruthy()
    control.deliver({ type: 'terminal-host:idle-check', requestId: 2 })
    await vi.waitFor(() => {
      expect(control.sent).toContainEqual({
        type: 'terminal-host:idle-status',
        requestId: 2,
        idle: false,
      })
    })

    for (const cb of exitCallbacks) cb({ exitCode: 0 })
    await client.request(2, 'terminals.kill', { id: terminalId })
    control.deliver({ type: 'terminal-host:idle-check', requestId: 3 })
    await vi.waitFor(() => {
      expect(control.sent).toContainEqual({
        type: 'terminal-host:idle-status',
        requestId: 3,
        idle: true,
      })
    })
  })
})
