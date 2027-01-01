import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { MessagePortMain, UtilityProcess, WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HostAhead } from './host-ahead'
import {
  ALIVE_BEAT_MS,
  SILENT_AFTER_MS,
  UtilityHostCore,
  type UtilityHostExitReason,
  type UtilityHostRuntime,
} from './utility-host-core'

type ToChild =
  | { type: 'init'; replacesSilent?: boolean }
  | { type: 'connect'; windowId: number; early?: true }
  | { type: 'shutdown' | 'alive' | 'log' | 'keys' }
type FromChild =
  | { type: 'ready' | 'early' | 'stopped' | 'renewing' | 'slow' | 'stuck' | 'alive' }
  | { type: 'progress'; step: string }

class FakeChild extends EventEmitter {
  pid = 1234
  stdout: PassThrough | null = null
  stderr: PassThrough | null = null
  readonly posted: Array<{ message: unknown; transfer?: unknown[] }> = []
  killed = false

  postMessage(message: unknown, transfer?: unknown[]): void {
    this.posted.push({ message, transfer })
  }

  kill(): boolean {
    this.killed = true
    return true
  }

  emitReady(): void {
    this.emit('message', { type: 'ready' })
  }

  emitCleanExit(): void {
    this.emit('message', { type: 'stopped' })
    this.emit('exit', 0)
  }
}

class FakeWebContents extends EventEmitter {
  destroyed = false
  readonly sent: Array<{ channel: string; message: unknown; ports: unknown[] }> = []
  readonly resets: Array<{ channel: string; event: unknown }> = []

  constructor(readonly id: number) {
    super()
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isCrashed(): boolean {
    return false
  }

  postMessage(channel: string, message: unknown, ports: unknown[]): void {
    this.sent.push({ channel, message, ports })
  }

  send(channel: string, event: unknown): void {
    this.resets.push({ channel, event })
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('destroyed')
  }
}

function createFakeRuntime(options?: { pipeStreams?: boolean }): {
  runtime: UtilityHostRuntime
  children: FakeChild[]
  forkOptions: Array<Record<string, unknown> | undefined>
} {
  const children: FakeChild[] = []
  const forkOptions: Array<Record<string, unknown> | undefined> = []
  const runtime: UtilityHostRuntime = {
    fork: ((_modulePath: string, _args?: string[], forkOpts?: Record<string, unknown>) => {
      forkOptions.push(forkOpts)
      const child = new FakeChild()
      if (options?.pipeStreams) {
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
      }
      child.pid = 2000 + children.length
      children.push(child)
      return child as unknown as UtilityProcess
    }) as UtilityHostRuntime['fork'],
    windowIdOf: (wc) => wc.id,
    createMessageChannel: () => ({
      port1: { close() {} } as unknown as MessagePortMain,
      port2: { close() {} } as unknown as MessagePortMain,
    }),
    inspectEnv: () => ({}),
    onInspector: () => {},
  }
  return { runtime, children, forkOptions }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('UtilityHost idle auto-shutdown and execArgv', () => {
  it('forwards execArgv, shuts down when idle with zero clients, and respawns on demand', async () => {
    vi.useFakeTimers()
    const { runtime, children, forkOptions } = createFakeRuntime()
    const exits: Array<{ clean: boolean; reason?: UtilityHostExitReason }> = []
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        channel: 'device-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        execArgv: ['--max-old-space-size=256'],
        idleTimeoutMs: 10_000,
        isIdle: () => true,
        initMessage: () => ({ type: 'init' }),
        connectMessage: (windowId) => ({ type: 'connect', windowId }),
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage: () => {},
        onExit: (clean, reason) => exits.push({ clean, reason }),
        now: () => Date.now(),
      },
      runtime,
    )

    host.start()
    expect(forkOptions[0]?.execArgv).toEqual(['--max-old-space-size=256'])
    children[0]!.emitReady()
    expect(host.state).toBe('ready')

    // Activity postpones idle shutdown.
    await vi.advanceTimersByTimeAsync(7_000)
    host.touch()
    await vi.advanceTimersByTimeAsync(7_000)
    expect(host.state).toBe('ready')
    expect(
      children[0]!.posted.some((entry) => (entry.message as ToChild).type === 'shutdown'),
    ).toBe(false)

    // After full idle timeout with 0 clients, host sends shutdownMessage cleanly.
    await vi.advanceTimersByTimeAsync(3_000)
    expect(host.state).toBe('stopping')
    expect(children[0]!.posted.at(-1)?.message).toEqual({ type: 'shutdown' })

    children[0]!.emitCleanExit()
    expect(host.state).toBe('idle')
    expect(exits).toEqual([{ clean: true, reason: 'idle' }])

    // Transparent respawn on next demand.
    host.start()
    expect(children).toHaveLength(2)
    children[1]!.emitReady()
    expect(host.state).toBe('ready')

    const stopPromise = host.stop()
    children[1]!.emitCleanExit()
    await stopPromise
    expect(host.state).toBe('stopped')
  })

  it('never idle-stops while a renderer client is connected or isIdle() returns false', async () => {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    let idle = false
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        channel: 'terminal-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        idleTimeoutMs: 5_000,
        isIdle: async () => idle,
        initMessage: () => ({ type: 'init' }),
        connectMessage: (windowId) => ({ type: 'connect', windowId }),
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage: () => {},
        now: () => Date.now(),
      },
      runtime,
    )

    const wc = new FakeWebContents(10)
    host.connect(wc as unknown as WebContents)
    children[0]!.emitReady()
    expect(wc.sent).toHaveLength(1)

    // Connected client prevents idle shutdown even if isIdle() is true.
    idle = true
    await vi.advanceTimersByTimeAsync(20_000)
    expect(host.state).toBe('ready')

    // Destroying the client enables idle checking, but isIdle()=false still holds the host alive.
    idle = false
    wc.destroy()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(host.state).toBe('ready')

    // Once isIdle() becomes true and another quiet window passes, host shuts down cleanly.
    idle = true
    await vi.advanceTimersByTimeAsync(5_000)
    expect(host.state).toBe('stopping')
    children[0]!.emitCleanExit()
    expect(host.state).toBe('idle')
  })

  it('respawns immediately and delivers port when connect() arrives during idle shutdown', async () => {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        channel: 'device-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        idleTimeoutMs: 5_000,
        isIdle: () => true,
        initMessage: () => ({ type: 'init' }),
        connectMessage: (windowId) => ({ type: 'connect', windowId }),
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage: () => {},
        now: () => Date.now(),
      },
      runtime,
    )

    host.start()
    children[0]!.emitReady()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(host.state).toBe('stopping')

    // A page connects right while the idle child is exiting.
    const wc = new FakeWebContents(42)
    host.connect(wc as unknown as WebContents)

    children[0]!.emitCleanExit()
    expect(children).toHaveLength(2)
    expect(host.state).toBe('starting')

    children[1]!.emitReady()
    expect(host.state).toBe('ready')
    expect(wc.sent).toHaveLength(1)
    expect(wc.sent[0]?.channel).toBe('device-host:port')

    const stopPromise = host.stop()
    children[1]!.emitCleanExit()
    await stopPromise
  })

  it('does not postpone idle shutdown on postSilent() and honors stop() during idle shutdown', async () => {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        channel: 'terminal-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        idleTimeoutMs: 5_000,
        isIdle: () => {
          host.postSilent({ type: 'init' })
          return true
        },
        initMessage: () => ({ type: 'init' }),
        connectMessage: (windowId) => ({ type: 'connect', windowId }),
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage: () => {},
        now: () => Date.now(),
      },
      runtime,
    )

    host.start()
    children[0]!.emitReady()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(host.state).toBe('stopping')

    // Permanent stop() during idleStop() overrides any respawn and transitions to 'stopped'.
    const stopPromise = host.stop()
    host.start()
    children[0]!.emitCleanExit()
    await stopPromise
    expect(host.state).toBe('stopped')
    expect(children).toHaveLength(1)
  })

  it('reclaims idle host after revoking a still-open window, respawns on reconnect without duplicate listeners, and respects isIdle()', async () => {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    let idle = false
    const exits: Array<{ clean: boolean; reason?: UtilityHostExitReason }> = []
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        channel: 'terminal-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        idleTimeoutMs: 5_000,
        isIdle: () => idle,
        initMessage: () => ({ type: 'init' }),
        connectMessage: (windowId) => ({ type: 'connect', windowId }),
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage: () => {},
        onExit: (clean, reason) => exits.push({ clean, reason }),
        now: () => Date.now(),
      },
      runtime,
    )

    const wc = new FakeWebContents(11)
    host.connect(wc as unknown as WebContents)
    children[0]!.emitReady()
    expect(wc.sent).toHaveLength(1)
    expect(wc.listenerCount('destroyed')).toBe(1)

    // Revoke connection while window stays alive: reset event is sent, active background work still keeps host alive.
    host.revoke(wc as unknown as WebContents)
    expect(wc.resets).toEqual([
      { channel: 'terminal-host:reset', event: { failed: true, revoked: true } },
    ])
    await vi.advanceTimersByTimeAsync(5_000)
    expect(host.state).toBe('ready')

    // Once background work finishes, idle reclamation proceeds even though the window was not destroyed.
    idle = true
    await vi.advanceTimersByTimeAsync(5_000)
    expect(host.state).toBe('stopping')
    children[0]!.emitCleanExit()
    expect(host.state).toBe('idle')
    expect(exits).toEqual([{ clean: true, reason: 'idle' }])

    // Re-authorizing the same live window respawns cleanly and does not duplicate the destroyed listener.
    host.connect(wc as unknown as WebContents)
    expect(wc.listenerCount('destroyed')).toBe(1)
    expect(children).toHaveLength(2)
    children[1]!.emitReady()
    expect(host.state).toBe('ready')
    expect(wc.sent).toHaveLength(2)

    // While reconnected, host must not idle-stop.
    await vi.advanceTimersByTimeAsync(10_000)
    expect(host.state).toBe('ready')

    // Destroying the window cleanly detaches it and allows idle reclamation again.
    wc.destroy()
    expect(wc.listenerCount('destroyed')).toBe(0)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(host.state).toBe('stopping')
    children[1]!.emitCleanExit()
    expect(host.state).toBe('idle')
  })

  it('handles revoke before ready, multi-window revocation, and later destruction of an already-revoked window', async () => {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        channel: 'device-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        idleTimeoutMs: 5_000,
        isIdle: () => true,
        initMessage: () => ({ type: 'init' }),
        connectMessage: (windowId) => ({ type: 'connect', windowId }),
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage: () => {},
        now: () => Date.now(),
      },
      runtime,
    )

    // Revoking while still starting prevents port delivery on ready and lets the host reap on idle.
    const pendingWc = new FakeWebContents(21)
    host.connect(pendingWc as unknown as WebContents)
    host.revoke(pendingWc as unknown as WebContents)
    children[0]!.emitReady()
    expect(pendingWc.sent).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(host.state).toBe('stopping')
    children[0]!.emitCleanExit()
    expect(host.state).toBe('idle')

    // Multi-window: revoking wc1 leaves wc2 connected so the host stays alive; once wc2 is revoked,
    // destroying the already-revoked wc1 mid-countdown must not postpone the idle timer.
    const wc1 = new FakeWebContents(22)
    const wc2 = new FakeWebContents(23)
    host.connect(wc1 as unknown as WebContents)
    host.connect(wc2 as unknown as WebContents)
    children[1]!.emitReady()
    expect(wc1.sent).toHaveLength(1)
    expect(wc2.sent).toHaveLength(1)

    host.revoke(wc1 as unknown as WebContents)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(host.state).toBe('ready')

    host.revoke(wc2 as unknown as WebContents)
    await vi.advanceTimersByTimeAsync(3_000)
    wc1.destroy()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(host.state).toBe('stopping')
    children[1]!.emitCleanExit()
    expect(host.state).toBe('idle')
  })
})

describe('UtilityHost that starts itself again', () => {
  function start() {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        channel: 'agent-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        initMessage: () => ({ type: 'init' }),
        connectMessage: (windowId) => ({ type: 'connect', windowId }),
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        renewingType: 'renewing',
        slowStartType: 'slow',
        stuckType: 'stuck',
        onMessage: () => {},
      },
      runtime,
    )
    host.start()
    return { host, children }
  }

  it('gets another process at once, and one that dies on the way is a crash', async () => {
    const { host, children } = start()
    children[0]!.emitReady()
    children[0]!.emit('message', { type: 'renewing' })
    children[0]!.emitCleanExit()
    expect(children).toHaveLength(2)
    expect(host.state).toBe('starting')
    children[1]!.emitReady()
    // Said once, it does not cover a later exit.
    children[1]!.emit('exit', 1)
    expect(children).toHaveLength(2)
    expect(host.state).not.toBe('ready')
  })

  it('has longer to be ready when it says that it works first', async () => {
    const { host, children } = start()
    children[0]!.emit('message', { type: 'slow' })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(children[0]!.killed).toBe(false)
    children[0]!.emitReady()
    expect(host.state).toBe('ready')
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(children[0]!.killed).toBe(false)
  })

  it('tells the pages why it stays down, until it runs again', async () => {
    const { host, children } = start()
    const sent: unknown[] = []
    const page = {
      id: 1,
      isDestroyed: () => false,
      isCrashed: () => false,
      once: () => {},
      postMessage: () => {},
      send: (_channel: string, event: unknown) => sent.push(event),
    }
    host.connect(page as never)
    for (let n = 0; n < 5; n++) {
      children.at(-1)!.emit('message', { type: 'stuck', message: 'projects.json is locked' })
      children.at(-1)!.emit('exit', 1)
      await vi.advanceTimersByTimeAsync(5000)
    }
    expect(host.state).toBe('failed')
    expect(sent.at(-1)).toEqual({ failed: true, reason: 'projects.json is locked' })
    host.restart()
    expect(sent.at(-1)).toEqual({ failed: false })
  })
})

describe('UtilityHost whose process answers while it still starts', () => {
  const PANEL = 31

  function start() {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        channel: 'agent-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        initMessage: () => ({ type: 'init' }),
        connectMessage: (windowId, _webContents, early) =>
          early && windowId === PANEL
            ? null
            : { type: 'connect', windowId, ...(early ? { early } : {}) },
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        earlyType: 'early',
        stoppedType: 'stopped',
        onMessage: () => {},
      },
      runtime,
    )
    return { host, children }
  }

  const connects = (child: FakeChild): unknown[] =>
    child.posted
      .map(({ message }) => message as { type: string })
      .filter(({ type }) => type === 'connect')

  it('hands over each port once, and says which came early', () => {
    const { host, children } = start()
    const before = new FakeWebContents(30)
    const panel = new FakeWebContents(PANEL)
    const after = new FakeWebContents(32)
    host.connect(before as unknown as WebContents)
    host.connect(panel as unknown as WebContents)
    expect(before.sent).toHaveLength(0)

    children[0]!.emit('message', { type: 'early' })
    host.connect(after as unknown as WebContents)
    expect(before.sent).toMatchObject([{ channel: 'agent-host:port', message: { early: true } }])
    expect(after.sent).toMatchObject([{ message: { early: true } }])
    expect(panel.sent).toHaveLength(0)

    children[0]!.emitReady()
    expect(before.sent).toHaveLength(1)
    expect(after.sent).toHaveLength(1)
    expect(panel.sent).toMatchObject([{ message: null }])
    expect(connects(children[0]!)).toEqual([
      { type: 'connect', windowId: 30, early: true },
      { type: 'connect', windowId: 32, early: true },
      { type: 'connect', windowId: PANEL },
    ])
  })

  it('tells the page when that process ends before it is ready, and waits for the next one', async () => {
    const { host, children } = start()
    const page = new FakeWebContents(30)
    host.connect(page as unknown as WebContents)
    children[0]!.emit('message', { type: 'early' })
    children[0]!.emit('exit', 1)
    expect(page.resets).toEqual([{ channel: 'agent-host:reset', event: { failed: false } }])

    // The page asks again, as after any crash.
    host.connect(page as unknown as WebContents)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(page.sent).toHaveLength(1)
    children[1]!.emitReady()
    expect(page.sent).toHaveLength(2)
    expect(page.sent[1]).toMatchObject({ message: null })
  })
})

describe('UtilityHost startup progress and total ceiling', () => {
  function startWithProgress(overrides: { readyTimeoutMs?: number; maxStartMs?: number } = {}) {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        channel: 'agent-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        initMessage: () => ({ type: 'init' }),
        connectMessage: (windowId) => ({ type: 'connect', windowId }),
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        slowStartType: 'slow',
        progressType: 'progress',
        readyTimeoutMs: overrides.readyTimeoutMs ?? 20_000,
        maxStartMs: overrides.maxStartMs ?? 120_000,
        onMessage: () => {},
        now: () => Date.now(),
      },
      runtime,
    )
    host.start()
    return { host, children }
  }

  it('extends the 20s startup timeout while progress keeps arriving and reaches ready', async () => {
    const { host, children } = startWithProgress()
    await vi.advanceTimersByTimeAsync(15_000)
    children[0]!.emit('message', { type: 'progress', step: 'stores' })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(children[0]!.killed).toBe(false)
    children[0]!.emit('message', { type: 'progress', step: 'bots' })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(children[0]!.killed).toBe(false)
    children[0]!.emitReady()
    expect(host.state).toBe('ready')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(children[0]!.killed).toBe(false)
  })

  it('kills and restarts a process that stalls after reporting progress', async () => {
    const { host, children } = startWithProgress()
    await vi.advanceTimersByTimeAsync(15_000)
    children[0]!.emit('message', { type: 'progress', step: 'tasks' })
    await vi.advanceTimersByTimeAsync(19_999)
    expect(children[0]!.killed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(children[0]!.killed).toBe(true)

    children[0]!.emit('exit', 0)
    expect(host.state).toBe('waiting')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(children).toHaveLength(2)
    expect(host.state).toBe('starting')
  })

  it('kills and restarts a process that emits progress indefinitely past the total ceiling', async () => {
    const { host, children } = startWithProgress({ readyTimeoutMs: 20_000, maxStartMs: 60_000 })
    for (let elapsed = 0; elapsed < 50_000; elapsed += 10_000) {
      await vi.advanceTimersByTimeAsync(10_000)
      children[0]!.emit('message', { type: 'progress', step: 'looping' })
      expect(children[0]!.killed).toBe(false)
    }
    await vi.advanceTimersByTimeAsync(9_999)
    expect(children[0]!.killed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(children[0]!.killed).toBe(true)

    children[0]!.emit('exit', 0)
    expect(host.state).toBe('waiting')
  })

  it('does not shrink slow-start timeout when progress arrives after slow-start', async () => {
    const { host, children } = startWithProgress()
    children[0]!.emit('message', { type: 'slow' })
    children[0]!.emit('message', { type: 'progress', step: 'folder-change' })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(children[0]!.killed).toBe(false)
    children[0]!.emitReady()
    expect(host.state).toBe('ready')
  })
})

describe('UtilityHost confirms what it took', () => {
  it('answers a mark in any state, and hands it to nobody', () => {
    const { runtime, children } = createFakeRuntime()
    const onMessage = vi.fn()
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        initMessage: () => ({ type: 'init' }),
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage,
      },
      runtime,
    )
    host.start()
    const child = children[0]!
    const answers = (): unknown[] =>
      child.posted.map(({ message }) => message).filter((message) => 'count' in (message as object))
    child.emit('message', { type: 'flow:mark', count: 64 })
    child.emitReady()
    child.emit('message', { type: 'flow:mark', count: 128 })
    void host.stop()
    child.emit('message', { type: 'flow:mark', count: 192 })
    expect(answers()).toEqual([64, 128, 192].map((count) => ({ type: 'flow:ack', count })))
    expect(onMessage).not.toHaveBeenCalled()
    child.emitCleanExit()
  })
})

describe('UtilityHost bounded output forwarding (#11798)', () => {
  it('truncates lines over 64 KiB, drops the remainder until newline, and records final CR progress', async () => {
    const { runtime, children } = createFakeRuntime({ pipeStreams: true })
    const logged: string[] = []
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '))
    })
    try {
      const host = new UtilityHostCore<ToChild, FromChild>(
        {
          label: 'test-host',
          modulePath: '/fake/host.js',
          serviceName: 'Test Host',
          initMessage: () => ({ type: 'init' }),
          shutdownMessage: { type: 'shutdown' },
          readyType: 'ready',
          stoppedType: 'stopped',
          onMessage: () => {},
        },
        runtime,
      )
      host.start()
      const stdout = children[0]!.stdout!
      stdout.write('a'.repeat(70 * 1024))
      // Truncated prefix must be emitted immediately when the 64 KiB cap is exceeded.
      expect(logged).toHaveLength(1)
      expect(logged[0]).toContain('truncated')
      expect(Buffer.byteLength(logged[0]!, 'utf8')).toBeLessThan(65 * 1024)

      stdout.write('b'.repeat(20 * 1024) + '\nafter-long\n')
      expect(logged).toHaveLength(3)
      expect(logged[1]).toContain('discarded')
      expect(logged[1]).toContain(String(26 * 1024))
      expect(logged[2]).toBe('after-long')

      // Pure CR progress stream keeps memory bounded and logs the final frame on stream end.
      const ended = new Promise<void>((resolve) => stdout.once('end', resolve))
      for (let i = 1; i <= 50; i++) stdout.write(`progress ${i}%\r`)
      stdout.write('progress 100%')
      stdout.end()
      await ended
      expect(logged.at(-1)).toBe('progress 100%')
      children[0]!.emitCleanExit()
    } finally {
      logSpy.mockRestore()
    }
  })
})

describe('UtilityHost with a process forked ahead', () => {
  function setup() {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    const inspectors: (string | null)[] = []
    runtime.onInspector = (_label, url) => inspectors.push(url)
    const ahead = new HostAhead('test-host', () =>
      runtime.fork('/fake/host.js', [], { serviceName: 'Test Host', stdio: 'pipe', env: {} }),
    )
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        ahead,
        aheadMessages: () => [{ type: 'log' }],
        initMessage: () => ({ type: 'init' }),
        startMessages: () => [{ type: 'keys' }],
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage: () => {},
        now: () => Date.now(),
      },
      runtime,
    )
    const told = (at: number) =>
      children[at]!.posted.map(({ message }) => (message as ToChild).type)
    return { host, children, inspectors, told }
  }

  it('tells it nothing before the start, and then what any process is told', async () => {
    const { host, children, inspectors, told } = setup()
    expect(children).toHaveLength(1)
    expect(host.post({ type: 'keys' })).toBe(false)
    children[0]!.emit('message', { type: 'debug:inspector', url: 'ws://127.0.0.1:1' })
    expect(told(0)).toEqual([])

    host.start()
    expect(children).toHaveLength(1)
    expect(told(0)).toEqual(['log', 'init', 'keys'])
    expect(inspectors).toEqual(['ws://127.0.0.1:1'])
    children[0]!.emitReady()
    expect(host.state).toBe('ready')

    children[0]!.emit('exit', 1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(told(1)).toEqual(['init', 'keys'])
  })

  it('gives it the whole time to be ready, however long it waited', async () => {
    const { host, children } = setup()
    await vi.advanceTimersByTimeAsync(60_000)
    host.start()
    await vi.advanceTimersByTimeAsync(19_999)
    expect(children[0]!.killed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(children[0]!.killed).toBe(true)
  })

  it('forks one itself when that is gone', () => {
    const { host, children, told } = setup()
    children[0]!.emit('error', 'FatalError', 'while loading')
    children[0]!.emit('exit', 1)
    host.start()
    expect(children).toHaveLength(2)
    expect(told(1)).toEqual(['init', 'keys'])
    expect(host.state).toBe('starting')
  })

  it('ends it when the app quits before the start', async () => {
    const { host, children, told } = setup()
    await host.stop()
    expect(children[0]!.killed).toBe(true)
    host.start()
    expect(children).toHaveLength(1)
    expect(told(0)).toEqual([])
  })
})

describe('UtilityHost initialization failure recovery', () => {
  it('logs, kills the child, backs off, and eventually fails when initMessage throws', async () => {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        initMessage: () => {
          throw new Error('init snapshot failed')
        },
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage: () => {},
        now: () => Date.now(),
      },
      runtime,
    )

    expect(() => host.start()).not.toThrow()
    expect(children).toHaveLength(1)
    expect(children[0]!.killed).toBe(true)
    expect(host.history()).toContainEqual(
      expect.objectContaining({ event: 'crash', detail: 'init failed' }),
    )

    // Child exit triggers backoff waiting rather than staying stuck in starting or immediate retry.
    children[0]!.emit('exit', 1)
    expect(host.state).toBe('waiting')
    expect(children).toHaveLength(1)

    // Repeated init failures eventually exhaust RestartPolicy and enter failed.
    for (let i = 0; i < 6 && host.state !== 'failed'; i++) {
      await vi.advanceTimersByTimeAsync(10_000)
      if (children.length > i + 1) {
        expect(children.at(-1)!.killed).toBe(true)
        children.at(-1)!.emit('exit', 1)
      }
    }
    expect(host.state).toBe('failed')
  })

  it('tells each process how many before it crashed with no healthy run between', async () => {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    const told: number[] = []
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        initMessage: (failedStarts) => {
          told.push(failedStarts)
          return { type: 'init' }
        },
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage: () => {},
        now: () => Date.now(),
      },
      runtime,
    )
    const crash = async () => {
      children.at(-1)!.emit('exit', 1)
      await vi.advanceTimersByTimeAsync(5_000)
    }

    host.start()
    // One hangs until it is killed, one goes just after it was ready.
    await crash()
    children.at(-1)!.emitReady()
    await crash()
    children.at(-1)!.emitReady()
    expect(told).toEqual([0, 1, 2])

    await vi.advanceTimersByTimeAsync(180_000)
    await crash()
    expect(told).toEqual([0, 1, 2, 1])
  })

  it('kills the child and recovers via backoff restart when startMessages or postMessage throws once', async () => {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    let attempts = 0
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host',
        initMessage: () => ({ type: 'init' }),
        startMessages: () => {
          attempts++
          if (attempts === 1) throw new Error('startMessages boom')
          return []
        },
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage: () => {},
        now: () => Date.now(),
      },
      runtime,
    )

    expect(() => host.start()).not.toThrow()
    expect(children).toHaveLength(1)
    expect(children[0]!.killed).toBe(true)
    expect(host.history()).toContainEqual(
      expect.objectContaining({ event: 'crash', detail: 'init failed' }),
    )
    // Must not have posted init before startMessages threw, and a racing ready must be ignored.
    expect(children[0]!.posted).toHaveLength(0)
    children[0]!.emitReady()
    expect(host.state).not.toBe('ready')

    children[0]!.emit('exit', 1)
    expect(host.state).toBe('waiting')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(children).toHaveLength(2)
    children[1]!.emitReady()
    expect(host.state).toBe('ready')
    children[1]!.emitCleanExit()

    // Also verify postMessage throwing during init recovers via backoff.
    const postBoomRuntime = createFakeRuntime()
    const origFork = postBoomRuntime.runtime.fork
    let forked = 0
    postBoomRuntime.runtime.fork = ((...args: Parameters<typeof origFork>) => {
      const child = origFork(...args) as unknown as FakeChild
      forked++
      if (forked === 1) {
        child.postMessage = () => {
          throw new Error('ipc closed during init')
        }
      }
      return child as unknown as UtilityProcess
    }) as UtilityHostRuntime['fork']
    const host2 = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host-2',
        modulePath: '/fake/host.js',
        serviceName: 'Test Host 2',
        initMessage: () => ({ type: 'init' }),
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage: () => {},
        now: () => Date.now(),
      },
      postBoomRuntime.runtime,
    )
    expect(() => host2.start()).not.toThrow()
    expect(postBoomRuntime.children[0]!.killed).toBe(true)
    expect(host2.history()).toContainEqual(
      expect.objectContaining({ event: 'crash', detail: 'init failed' }),
    )
    postBoomRuntime.children[0]!.emit('exit', 1)
    expect(host2.state).toBe('waiting')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(postBoomRuntime.children).toHaveLength(2)
    postBoomRuntime.children[1]!.emitReady()
    expect(host2.state).toBe('ready')
    postBoomRuntime.children[1]!.emitCleanExit()
  })
})

describe('UtilityHost whose process does not answer', () => {
  function start() {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'test-host',
        channel: 'agent-host',
        modulePath: '/fake/host.js',
        serviceName: 'Fake Host',
        initMessage: (_failedStarts, replacesSilent) => ({ type: 'init', replacesSilent }),
        connectMessage: (windowId) => ({ type: 'connect', windowId }),
        shutdownMessage: { type: 'shutdown' },
        alive: { ask: { type: 'alive' }, answer: 'alive' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage: () => {},
      },
      runtime,
    )
    const page = new FakeWebContents(1)
    host.connect(page as unknown as WebContents)
    children[0]!.emitReady()
    const silent = () => page.resets.filter(({ channel }) => channel === 'agent-host:silent')
    return { host, children, page, silent }
  }

  it('tells the pages after a while, and once it answers again', () => {
    const { host, children, silent } = start()
    const child = children[0]!
    for (let beat = 0; beat < 10; beat++) {
      vi.advanceTimersByTime(ALIVE_BEAT_MS)
      child.emit('message', { type: 'alive' })
    }
    expect(silent()).toEqual([])

    const quietFrom = Date.now()
    vi.advanceTimersByTime(SILENT_AFTER_MS)
    expect(silent()).toEqual([])
    vi.advanceTimersByTime(ALIVE_BEAT_MS)
    expect(silent()).toHaveLength(1)
    const { since } = silent()[0]!.event as { since: number }
    expect(Math.abs(since - quietFrom)).toBeLessThanOrEqual(ALIVE_BEAT_MS)
    // It is only told: nothing ends what may still run in it.
    expect(host.state).toBe('ready')

    const later = new FakeWebContents(2)
    host.connect(later as unknown as WebContents)
    expect(later.resets).toEqual([{ channel: 'agent-host:silent', event: { since } }])

    child.emit('message', { type: 'alive' })
    expect(silent().at(-1)!.event).toEqual({ since: null })
  })

  it('takes a computer that slept for one beat', () => {
    const { silent } = start()
    vi.advanceTimersByTime(ALIVE_BEAT_MS)
    vi.setSystemTime(Date.now() + 8 * 3_600_000)
    vi.advanceTimersByTime(ALIVE_BEAT_MS)
    expect(silent()).toEqual([])
  })

  it('gets another process in its place when the user asks, which is no crash', () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
    try {
      const { host, children, page, silent } = start()
      expect(host.restart()).toBe(false)
      vi.advanceTimersByTime(SILENT_AFTER_MS + ALIVE_BEAT_MS)
      expect(host.restart()).toBe(true)
      expect(children[0]!.killed || kill.mock.calls.length > 0).toBe(true)
      children[0]!.emit('exit', 9)

      expect(silent().at(-1)!.event).toEqual({ since: null })
      expect(page.resets.at(-1)).toEqual({
        channel: 'agent-host:reset',
        event: { failed: false },
      })
      expect(children).toHaveLength(2)
      expect(children[1]!.posted[0]!.message).toEqual({ type: 'init', replacesSilent: true })
      expect(host.history().some(({ event }) => event === 'crash')).toBe(false)

      children[1]!.emitReady()
      children[1]!.emit('exit', 1)
      vi.advanceTimersByTime(500)
      expect(children[2]!.posted[0]!.message).toEqual({ type: 'init', replacesSilent: false })
    } finally {
      kill.mockRestore()
    }
  })

  it('idles out with passive connected clients when allowIdleWithClients is set and respawns on next connect', async () => {
    vi.useFakeTimers()
    const { runtime, children } = createFakeRuntime()
    let idle = false
    const host = new UtilityHostCore<ToChild, FromChild>(
      {
        label: 'terminal-host',
        channel: 'terminal-host',
        modulePath: '/fake/terminal-host.js',
        serviceName: 'Fake Terminal Host',
        idleTimeoutMs: 5 * 60 * 1000,
        allowIdleWithClients: true,
        isIdle: () => idle,
        initMessage: () => ({ type: 'init' }),
        connectMessage: (windowId) => ({ type: 'connect', windowId }),
        shutdownMessage: { type: 'shutdown' },
        readyType: 'ready',
        stoppedType: 'stopped',
        onMessage: () => {},
      },
      runtime,
    )

    const page = new FakeWebContents(1)
    host.connect(page as unknown as WebContents)
    expect(children).toHaveLength(1)
    children[0]!.emitReady()
    expect(page.sent).toHaveLength(1)

    // Still busy after 5 minutes -> stays running.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    expect(host.state).toBe('ready')
    expect(children[0]!.posted.some((p) => (p.message as ToChild).type === 'shutdown')).toBe(false)

    // Becomes idle and stays quiet for 5 minutes -> shuts down and sends idle reset to page.
    idle = true
    host.touch()
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    expect(host.state).toBe('stopping')
    expect(children[0]!.posted.some((p) => (p.message as ToChild).type === 'shutdown')).toBe(true)

    children[0]!.emitCleanExit()
    expect(host.state).toBe('idle')
    expect(page.resets.at(-1)).toEqual({
      channel: 'terminal-host:reset',
      event: { failed: false, idle: true },
    })

    // Next page connect transparently respawns the host and hands off a fresh port.
    host.connect(page as unknown as WebContents)
    expect(children).toHaveLength(2)
    expect(host.state).toBe('starting')
    children[1]!.emitReady()
    expect(host.state).toBe('ready')
    expect(page.sent).toHaveLength(2)
    children[1]!.emitCleanExit()
  })
})
