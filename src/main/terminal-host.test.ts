import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MainToTerminalHost, TerminalHostToMain } from '@shared/host-control'
import { TERMINAL_CALL_TIMEOUT_MS, type TerminalCall } from '@shared/terminal-agent'
import type { UtilityHostConfig, UtilityHostExitReason, UtilityHostState } from './utility-host'

class FakeMessagePortMain extends EventEmitter {
  peer: FakeMessagePortMain | null = null
  closed = false
  started = false
  readonly posted: unknown[] = []

  start(): void {
    this.started = true
  }

  postMessage(data: unknown): void {
    this.posted.push(data)
    this.peer?.emit('message', { data })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.emit('close')
  }
}

class FakeMessageChannelMain {
  readonly port1 = new FakeMessagePortMain()
  readonly port2 = new FakeMessagePortMain()
  constructor() {
    this.port1.peer = this.port2
    this.port2.peer = this.port1
  }
}

const instances: FakeUtilityHost[] = []

class FakeUtilityHost {
  readonly posted: Array<{ message: MainToTerminalHost; transfer: FakeMessagePortMain[] }> = []
  readonly silentPosted: Array<{ message: MainToTerminalHost; transfer: FakeMessagePortMain[] }> =
    []
  state: UtilityHostState = 'idle'
  touchCount = 0
  probeResult: unknown[] = []

  constructor(readonly config: UtilityHostConfig<MainToTerminalHost, TerminalHostToMain>) {
    instances.push(this)
  }

  touch(): void {
    this.touchCount += 1
  }

  start(): void {
    if (this.state === 'starting' || this.state === 'ready' || this.state === 'stopping') return
    this.state = 'starting'
  }

  becomeReady(): void {
    this.state = 'ready'
    this.config.onReady?.()
  }

  exit(clean: boolean, reason: UtilityHostExitReason): void {
    this.state = reason === 'idle' ? 'idle' : reason === 'shutdown' ? 'stopped' : 'waiting'
    this.config.onExit?.(clean, reason)
  }

  post(message: MainToTerminalHost, transfer: FakeMessagePortMain[] = []): boolean {
    if (this.state !== 'starting' && this.state !== 'ready') return false
    this.posted.push({ message, transfer })
    return true
  }

  postSilent(message: MainToTerminalHost, transfer: FakeMessagePortMain[] = []): boolean {
    if (this.state !== 'starting' && this.state !== 'ready') return false
    this.silentPosted.push({ message, transfer })
    if (message.type === 'terminal-host:idle-check') {
      queueMicrotask(() => {
        this.emit({
          type: 'terminal-host:idle-status',
          requestId: message.requestId,
          idle: this.probeResult.length === 0,
        })
      })
    }
    return true
  }

  emit(message: TerminalHostToMain): void {
    this.config.onMessage(message)
  }

  history() {
    return []
  }

  connect(): void {}
  revoke(): void {}
  restart(): void {}
  stop(): Promise<void> {
    this.state = 'stopped'
    return Promise.resolve()
  }
}

vi.mock('./utility-host', () => ({
  UtilityHost: FakeUtilityHost,
  queryUtilityHostBusy: vi.fn(),
}))

vi.mock('../terminal-host/index?modulePath', () => ({
  default: '/mock/terminal-host.cjs',
}))

vi.mock('electron', () => ({
  MessageChannelMain: FakeMessageChannelMain,
  app: { getVersion: () => '0.1.0' },
}))

const { TerminalHost } = await import('./terminal-host')

describe('TerminalHost remote device port idle-shutdown tracking (#8317)', () => {
  beforeEach(() => {
    instances.length = 0
  })

  it('blocks idle shutdown while remote device ports are open and re-enables it once all close', async () => {
    const terminalHost = new TerminalHost({
      settings: () => ({ shellPath: null, fontSize: 13, allowDevices: true }),
    })
    const host = instances[0]!

    const portA = terminalHost.connectDevice({ id: 'dev-a', name: 'Phone A' })
    expect(portA).not.toBeNull()
    host.becomeReady()

    const portB = terminalHost.connectDevice({ id: 'dev-b', name: 'Phone B' })
    expect(portB).not.toBeNull()

    const connectMsgs = host.posted
      .map((entry) => entry.message)
      .filter(
        (m): m is Extract<MainToTerminalHost, { type: 'terminal-host:connect' }> =>
          m.type === 'terminal-host:connect',
      )
    expect(connectMsgs).toHaveLength(2)
    const idA = connectMsgs[0]!.devicePortId!
    const idB = connectMsgs[1]!.devicePortId!
    expect(idA).not.toBe(idB)

    // Both device ports open -> idle shutdown blocked without probing terminals.list.
    await expect(host.config.isIdle?.()).resolves.toBe(false)
    expect(host.silentPosted).toHaveLength(0)

    // Closing only port A leaves port B open -> still blocked and does not reset idle timer.
    const touchesBefore = host.touchCount
    host.emit({ type: 'terminal-host:device-port-closed', devicePortId: idA })
    expect(host.touchCount).toBe(touchesBefore)
    await expect(host.config.isIdle?.()).resolves.toBe(false)

    // Duplicate close for port A is an idempotent no-op.
    host.emit({ type: 'terminal-host:device-port-closed', devicePortId: idA })
    await expect(host.config.isIdle?.()).resolves.toBe(false)

    // Closing port B clears the last open device port and touches the host idle timer.
    host.emit({ type: 'terminal-host:device-port-closed', devicePortId: idB })
    expect(host.touchCount).toBe(touchesBefore + 1)

    // Live terminals still block idle shutdown even after all remote device ports closed.
    host.probeResult = [{ id: 'term-1' }]
    await expect(host.config.isIdle?.()).resolves.toBe(false)

    // Once zero live terminals remain, idle shutdown is permitted again.
    host.probeResult = []
    await expect(host.config.isIdle?.()).resolves.toBe(true)
  })

  it('preserves queued device ports across an idle-stop respawn and clears them once closed', async () => {
    const terminalHost = new TerminalHost({
      settings: () => ({ shellPath: null, fontSize: 13, allowDevices: true }),
    })
    const host = instances[0]!

    // Device connects while host is mid-idle-stop (`stopping`): port queues until respawn.
    host.state = 'stopping'
    const queuedPort = terminalHost.connectDevice({ id: 'dev-queued', name: 'Tablet' })
    expect(queuedPort).not.toBeNull()
    expect(host.posted).toHaveLength(0)

    // Idle exit finishes and host respawns.
    host.exit(true, 'idle')
    host.state = 'starting'
    host.becomeReady()

    const flushed = host.posted.find((entry) => entry.message.type === 'terminal-host:connect')
      ?.message as Extract<MainToTerminalHost, { type: 'terminal-host:connect' }> | undefined
    expect(flushed).toBeDefined()
    const queuedId = flushed!.devicePortId!

    await expect(host.config.isIdle?.()).resolves.toBe(false)

    host.emit({ type: 'terminal-host:device-port-closed', devicePortId: queuedId })
    host.probeResult = []
    await expect(host.config.isIdle?.()).resolves.toBe(true)
  })

  it('tracks live terminal count via terminal-host:activity and enables allowIdleWithClients', async () => {
    new TerminalHost({
      settings: () => ({ shellPath: null, fontSize: 13, allowDevices: true }),
    })
    const host = instances[0]!
    expect(host.config.allowIdleWithClients).toBe(true)

    host.state = 'ready'
    const touchesBefore = host.touchCount
    host.emit({ type: 'terminal-host:activity', activeCount: 1 })
    expect(host.touchCount).toBe(touchesBefore + 1)

    // With an active terminal, idle check short-circuits without spawning a probe port.
    await expect(host.config.isIdle?.()).resolves.toBe(false)
    expect(host.silentPosted).toHaveLength(0)

    // Once activeCount returns to 0, idle timer resets and probe confirms zero terminals
    // over the control channel without allocating a MessageChannelMain pair (#13187).
    host.emit({ type: 'terminal-host:activity', activeCount: 0 })
    expect(host.touchCount).toBe(touchesBefore + 2)
    host.probeResult = []
    await expect(host.config.isIdle?.()).resolves.toBe(true)
    expect(host.silentPosted).toHaveLength(1)
    expect(host.silentPosted[0]?.message).toMatchObject({ type: 'terminal-host:idle-check' })
    expect(host.silentPosted[0]?.transfer).toEqual([])
    expect(host.config.execArgv).toContain('--expose-gc')
    expect(host.config.alive).toEqual({
      ask: { type: 'terminal-host:alive' },
      answer: 'terminal-host:alive',
    })
  })
})

describe('TerminalHost queued call timeout (#8682)', () => {
  const call: TerminalCall = { kind: 'list', sessionId: 's1' }

  beforeEach(() => {
    instances.length = 0
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('never sends a queued call that timed out, and still sends one that did not', async () => {
    const terminalHost = new TerminalHost({
      settings: () => ({ shellPath: null, fontSize: 13, allowDevices: true }),
    })
    const host = instances[0]!
    const sentCallIds = (): number[] =>
      host.posted.flatMap(({ message }) =>
        message.type === 'terminal-host:call' ? [message.callId] : [],
      )

    // Mid-idle-stop the host takes no message, so both calls queue.
    host.state = 'stopping'
    const expired = terminalHost.call(call)
    await vi.advanceTimersByTimeAsync(TERMINAL_CALL_TIMEOUT_MS - 1_000)
    const live = terminalHost.call(call)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(expired).resolves.toMatchObject({ error: { code: 'failed' } })

    host.exit(true, 'idle')
    host.state = 'starting'
    host.becomeReady()
    expect(sentCallIds()).toEqual([2])

    // A late answer to the expired call is dropped, and the live one still settles.
    host.emit({ type: 'terminal-host:answer', callId: 1, answer: { result: { kind: 'closed' } } })
    host.emit({
      type: 'terminal-host:answer',
      callId: 2,
      answer: { result: { kind: 'list', terminals: [] } },
    })
    await expect(live).resolves.toEqual({ result: { kind: 'list', terminals: [] } })
  })

  it('drops queued calls when the host exits for another reason than idling', async () => {
    const terminalHost = new TerminalHost({
      settings: () => ({ shellPath: null, fontSize: 13, allowDevices: true }),
    })
    const host = instances[0]!
    host.state = 'stopping'
    const dropped = terminalHost.call(call)
    host.exit(false, 'crash')
    await expect(dropped).resolves.toMatchObject({ error: { code: 'unavailable' } })

    host.state = 'starting'
    host.becomeReady()
    expect(host.posted).toHaveLength(0)
  })
})
