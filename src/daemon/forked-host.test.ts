// One host has one process, however its starts, renewals and stops overlap. Real child processes run
// a script of this test, with sockets in a folder of its own.

import type { ChildProcess } from 'node:child_process'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SocketPath } from '@shared/socket-port'
import type { Logger } from '../main/log'
import { ForkedHost, isUnavailable, type ForkedHostConfig } from './forked-host'

type FromChild =
  | { type: 'ready' }
  | { type: 'stopped' }
  | { type: 'renewing' }
  | { type: 'progress'; step: string }
type ToChild =
  | {
      type: 'init'
      start: number
      mode?:
        | 'normal'
        | 'slow-progress'
        | 'livelock'
        | 'stall-after-progress'
        | 'long-stderr'
        | 'renew-before-ready'
        | 'renew-after-ready'
    }
  | { type: 'shutdown' }
  | { type: 'renew' }

const state = vi.hoisted(() => ({
  children: [] as ChildProcess[],
  socketFolder: null as unknown as () => Promise<SocketPath>,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  const fork = (...args: Parameters<typeof real.fork>): ChildProcess => {
    const child = real.fork(...args)
    state.children.push(child)
    return child
  }
  return { ...real, fork }
})

vi.mock('@shared/socket-port', () => ({ privateSocketPath: () => state.socketFolder() }))

const HOST = `
process.on('disconnect', () => process.exit(0))
const stop = () => process.send({ type: 'stopped' }, () => process.exit(0))
process.on('message', (message) => {
  if (message.type === 'init') {
    if (message.mode === 'slow-progress') {
      process.send({ type: 'progress', step: 'boot' })
      setTimeout(() => process.send({ type: 'progress', step: 'stores' }), 220)
      setTimeout(() => process.send({ type: 'progress', step: 'bots' }), 440)
      setTimeout(() => process.send({ type: 'ready' }), 660)
    } else if (message.mode === 'livelock') {
      process.send({ type: 'progress', step: 'loop' })
      const iv = setInterval(() => process.send({ type: 'progress', step: 'loop' }), 80)
      iv.unref()
    } else if (message.mode === 'stall-after-progress') {
      process.send({ type: 'progress', step: 'tasks' })
    } else if (message.mode === 'long-stderr') {
      process.stderr.write('x'.repeat(70 * 1024))
      process.stderr.write('y'.repeat(10 * 1024) + '\\nafter-long\\n')
      for (let i = 1; i <= 10; i++) process.stderr.write('step ' + i + '\\r')
      process.stderr.write('final-progress\\n', () => process.send({ type: 'ready' }))
    } else if (message.mode === 'renew-before-ready') {
      process.send({ type: 'renewing' }, stop)
    } else if (message.mode === 'renew-after-ready') {
      process.send({ type: 'ready' }, () => process.send({ type: 'renewing' }, stop))
    } else {
      process.send({ type: 'ready' })
    }
  }
  if (message.type === 'shutdown') stop()
  if (message.type === 'renew') process.send({ type: 'renewing' }, stop)
})
`

const running = (): ChildProcess[] =>
  state.children.filter((child) => child.exitCode === null && child.signalCode === null)

const exists = (file: string): Promise<boolean> =>
  access(file).then(
    () => true,
    () => false,
  )

let dir: string
let folders: string[]
/** Holds the preparing of sockets until it is opened. */
let gate: { opened: Promise<void>; open(): void; reached: number }
let host: ForkedHost<ToChild, FromChild>

function closeGate(): void {
  let open = (): void => {}
  const opened = new Promise<void>((resolve) => (open = resolve))
  gate = { opened, open, reached: 0 }
}

function makeHost(changes: Partial<ForkedHostConfig<ToChild, FromChild>> = {}): void {
  const log = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger
  let starts = 0
  host = new ForkedHost<ToChild, FromChild>({
    log,
    modulePath: path.join(dir, 'host.cjs'),
    socketName: 'test',
    env: process.env,
    initMessage: () => ({ type: 'init', start: ++starts }),
    shutdownMessage: { type: 'shutdown' },
    readyType: 'ready',
    stoppedType: 'stopped',
    renewingType: 'renewing',
    onMessage: () => {},
    timings: { readyMs: 10_000, stopMs: 5_000, killGraceMs: 1_000 },
    policy: {
      initialDelayMs: 10,
      maxDelayMs: 10,
      healthyAfterMs: 60_000,
      maxCrashes: 3,
      crashWindowMs: 60_000,
    },
    ...changes,
  })
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-forked-host-'))
  folders = []
  await writeFile(path.join(dir, 'host.cjs'), HOST)
  closeGate()
  state.children.length = 0
  state.socketFolder = async () => {
    gate.reached++
    await gate.opened
    const folder = path.join(dir, `socket-${folders.length}`)
    folders.push(folder)
    await mkdir(folder)
    return {
      path: path.join(folder, 'test.sock'),
      remove: () => rm(folder, { recursive: true, force: true }),
    }
  }
  makeHost()
})

afterEach(async () => {
  gate.open()
  await host.stop()
  for (const child of running()) child.kill('SIGKILL')
  await rm(dir, { recursive: true, force: true, maxRetries: 4 })
})

/** The only process that runs is the one the host has, and the only folder is its socket's. */
async function expectOneProcess(): Promise<void> {
  await host.ready()
  expect(running().map((child) => child.pid)).toEqual([host.pid])
  const left = []
  for (const folder of folders) if (await exists(folder)) left.push(folder)
  expect(left).toEqual([path.dirname(host.socketPath!)])
}

describe('ForkedHost', () => {
  it('runs one process after two renewals during its start', async () => {
    host.start()
    await vi.waitFor(() => expect(gate.reached).toBe(1))
    const renewals = [host.renew(), host.renew()]
    gate.open()
    await Promise.all(renewals)
    await expectOneProcess()
    expect(state.children).toHaveLength(1)
  })

  it('runs one process after two renewals of a running one, on the same socket', async () => {
    gate.open()
    await host.ready()
    const [first] = state.children
    const socket = host.socketPath
    await Promise.all([host.renew(), host.renew()])
    await expectOneProcess()
    expect(state.children).toHaveLength(2)
    expect(host.pid).not.toBe(first!.pid)
    expect(host.socketPath).toBe(socket)
  })

  it('runs one process without a socket after two renewals', async () => {
    makeHost({ socketName: null })
    await host.ready()
    await Promise.all([host.renew(), host.renew()])
    await host.ready()
    expect(running().map((child) => child.pid)).toEqual([host.pid])
  })

  it('leaves no process and no folder when it stops during its start', async () => {
    host.start()
    await vi.waitFor(() => expect(gate.reached).toBe(1))
    let stopped = false
    const stop = host.stop().then(() => (stopped = true))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(stopped).toBe(false)
    gate.open()
    await stop
    expect(host.state).toBe('stopped')
    expect(state.children).toHaveLength(0)
    expect(folders).toHaveLength(1)
    expect(await exists(folders[0]!)).toBe(false)
  })

  it('stops for good when it stops during a renewal', async () => {
    gate.open()
    await host.ready()
    const renewal = host.renew()
    await Promise.all([renewal, host.stop()])
    expect(host.state).toBe('stopped')
    expect(running()).toHaveLength(0)
    expect(await exists(folders[0]!)).toBe(false)
  })

  it('starts once when a renewal meets the restart after a failed start', async () => {
    const prepare = state.socketFolder
    state.socketFolder = async () => {
      gate.reached++
      await gate.opened
      throw new Error('No folder')
    }
    host.start()
    await vi.waitFor(() => expect(gate.reached).toBe(1))
    const renewal = host.renew()
    state.socketFolder = prepare
    gate.open()
    await renewal
    await expectOneProcess()
    // Longer than the restart a failed start would have scheduled.
    await new Promise((resolve) => setTimeout(resolve, 100))
    await expectOneProcess()
    expect(state.children).toHaveLength(1)
    expect(host.restarts).toBe(0)
  })

  it('tries again after a failed start, and gives up after too many', async () => {
    const prepare = state.socketFolder
    let failures = 1
    state.socketFolder = async () => {
      if (failures-- > 0) throw new Error('No folder')
      return prepare()
    }
    gate.open()
    await expectOneProcess()
    expect(host.restarts).toBe(1)
    await host.stop()

    makeHost()
    failures = Infinity
    await expect(host.ready()).rejects.toThrow('exited too often')
    failures = 0
    // Asked for at once, while the last start is only just over.
    expect(host.restart()).toBe(true)
    await expectOneProcess()
  })

  it('runs one process when it is renewed while it starts again by itself', async () => {
    // Each start removes the socket the last process left, which lets a renewal in between.
    let renewal: Promise<void> | null = null
    let atExit = (): void => {}
    makeHost({ onExit: () => atExit() })
    gate.open()
    await host.ready()
    atExit = () => {
      atExit = () => {}
      // Right after the process has started its own restart.
      queueMicrotask(() => (renewal = host.renew()))
    }
    host.post({ type: 'renew' })
    await vi.waitFor(() => expect(renewal).not.toBeNull())
    await renewal
    await expectOneProcess()
  })

  it('runs one process when a renewal comes from the exit of one that asked for its own', async () => {
    let renewal: Promise<void> | null = null
    makeHost({ onExit: () => (renewal ??= host.renew()) })
    gate.open()
    await host.ready()
    host.post({ type: 'renew' })
    await vi.waitFor(() => expect(renewal).not.toBeNull())
    await renewal
    await expectOneProcess()
  })

  it('extends startup ready timeout while progress advances and still enforces total ceiling', async () => {
    gate.open()
    let starts = 0
    makeHost({
      progressType: 'progress',
      initMessage: () => ({ type: 'init', start: ++starts, mode: 'slow-progress' }),
      timings: { readyMs: 450, maxStartMs: 2_000, stopMs: 2_000, killGraceMs: 500 },
    })
    await expectOneProcess()
    expect(host.restarts).toBe(0)
    await host.stop()

    // A child that keeps emitting progress forever is killed at maxStartMs and restarted.
    let livelockStarts = 0
    makeHost({
      progressType: 'progress',
      initMessage: () => ({
        type: 'init',
        start: ++livelockStarts,
        mode: livelockStarts === 1 ? 'livelock' : 'normal',
      }),
      timings: { readyMs: 450, maxStartMs: 800, stopMs: 2_000, killGraceMs: 500 },
    })
    await expectOneProcess()
    expect(host.restarts).toBe(1)
    await host.stop()

    // A child that stalls after emitting progress is killed after readyMs of inactivity and restarted.
    let stallStarts = 0
    makeHost({
      progressType: 'progress',
      initMessage: () => ({
        type: 'init',
        start: ++stallStarts,
        mode: stallStarts === 1 ? 'stall-after-progress' : 'normal',
      }),
      timings: { readyMs: 300, maxStartMs: 3_000, stopMs: 2_000, killGraceMs: 500 },
    })
    await expectOneProcess()
    expect(host.restarts).toBe(1)
  })

  it('bounds long stderr lines and records dropped bytes and CR progress (#11798)', async () => {
    gate.open()
    const warnings: string[] = []
    let starts = 0
    makeHost({
      log: {
        debug() {},
        info() {},
        warn(message: string) {
          warnings.push(message)
        },
        error() {},
      } as unknown as Logger,
      initMessage: () => ({ type: 'init', start: ++starts, mode: 'long-stderr' }),
    })
    await expectOneProcess()
    await vi.waitFor(() => expect(warnings).toContain('final-progress'))
    expect(warnings[0]).toContain('truncated')
    expect(Buffer.byteLength(warnings[0]!, 'utf8')).toBeLessThan(65 * 1024)
    expect(warnings[1]).toContain('discarded')
    expect(warnings[1]).toContain(String(16 * 1024))
    expect(warnings[2]).toBe('after-long')
    expect(warnings[3]).toBe('final-progress')
  })

  it('logs, kills the child, backs off, and fails when initMessage throws', async () => {
    gate.open()
    const errors: string[] = []
    let initCalls = 0
    makeHost({
      log: {
        debug() {},
        info() {},
        warn() {},
        error(message: string) {
          errors.push(message)
        },
      } as unknown as Logger,
      initMessage: () => {
        initCalls++
        throw new Error('corrupt init snapshot')
      },
      timings: { readyMs: 500, stopMs: 2_000, killGraceMs: 500 },
      policy: {
        initialDelayMs: 40,
        maxDelayMs: 40,
        healthyAfterMs: 60_000,
        maxCrashes: 2,
        crashWindowMs: 60_000,
      },
    })

    await expect(host.ready()).rejects.toThrow('exited too often')
    expect(host.state).toBe('failed')
    expect(initCalls).toBe(2)
    expect(running()).toHaveLength(0)
    expect(errors.some((line) => /init/i.test(line))).toBe(true)
  })

  it('recovers via backoff restart when startMessages throws once', async () => {
    gate.open()
    const errors: string[] = []
    let attempts = 0
    makeHost({
      log: {
        debug() {},
        info() {},
        warn() {},
        error(message: string) {
          errors.push(message)
        },
      } as unknown as Logger,
      startMessages: () => {
        attempts++
        if (attempts === 1) throw new Error('transient startMessages failure')
        return []
      },
      timings: { readyMs: 500, stopMs: 2_000, killGraceMs: 500 },
      policy: {
        initialDelayMs: 40,
        maxDelayMs: 40,
        healthyAfterMs: 60_000,
        maxCrashes: 3,
        crashWindowMs: 60_000,
      },
    })

    await expectOneProcess()
    expect(attempts).toBe(2)
    expect(host.restarts).toBe(1)
    expect(state.children).toHaveLength(2)
    expect(errors.some((line) => /init/i.test(line))).toBe(true)
  })

  it('bounds stop() when a child ignores shutdown, SIGTERM, and SIGKILL', async () => {
    gate.open()
    const errors: string[] = []
    makeHost({
      log: {
        debug() {},
        info() {},
        warn() {},
        error(message: string) {
          errors.push(message)
        },
      } as unknown as Logger,
      timings: { readyMs: 2_000, stopMs: 60, killGraceMs: 60 },
    })
    await host.ready()
    const child = state.children[0]!
    const realKill = child.kill.bind(child)
    const signalsSent: Array<NodeJS.Signals | number | undefined> = []
    // Simulate a kernel-wedged child that never responds to shutdown or signals.
    child.send = (() => true) as unknown as typeof child.send
    child.kill = ((signal?: NodeJS.Signals | number) => {
      signalsSent.push(signal)
      return true
    }) as typeof child.kill

    try {
      await host.stop()
      expect(signalsSent).toEqual(['SIGTERM', 'SIGKILL'])
      expect(host.state).toBe('stopped')
      expect(host.pid).toBeNull()
      expect(errors.some((line) => line.includes('SIGKILL'))).toBe(true)
      expect(await exists(folders[0]!)).toBe(false)
    } finally {
      child.kill = realKill
      realKill('SIGKILL')
    }
  })

  it('bounds repeated self-renew requests before ready with crash budget and rejects ready() waiters (#12370)', async () => {
    gate.open()
    const errors: string[] = []
    let starts = 0
    let recover = false
    makeHost({
      log: {
        debug() {},
        info() {},
        warn() {},
        error(message: string) {
          errors.push(message)
        },
      } as unknown as Logger,
      initMessage: () => ({
        type: 'init',
        start: ++starts,
        mode: recover ? 'normal' : 'renew-before-ready',
      }),
      policy: {
        initialDelayMs: 25,
        maxDelayMs: 50,
        healthyAfterMs: 60_000,
        maxCrashes: 3,
        crashWindowMs: 60_000,
      },
    })

    const caught = await host.ready().catch((error: unknown) => error)
    expect(isUnavailable(caught)).toBe(true)
    expect((caught as Error).message).toContain('exited too often')
    expect(host.state).toBe('failed')
    expect(starts).toBe(3)
    expect(host.restarts).toBe(2)
    expect(running()).toHaveLength(0)
    expect(errors.some((line) => /renewed too often/i.test(line))).toBe(true)

    // Ensure no further spawns occur after giving up.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(starts).toBe(3)

    // Owner-requested restart resets the budget and recovers cleanly.
    recover = true
    expect(host.restart()).toBe(true)
    await expectOneProcess()
  })

  it('bounds rapid post-ready self-renew loops via crash budget and fails cleanly (#12370)', async () => {
    gate.open()
    let starts = 0
    makeHost({
      initMessage: () => ({
        type: 'init',
        start: ++starts,
        mode: 'renew-after-ready',
      }),
      policy: {
        initialDelayMs: 20,
        maxDelayMs: 40,
        healthyAfterMs: 60_000,
        maxCrashes: 3,
        crashWindowMs: 60_000,
      },
    })

    host.start()
    await vi.waitFor(() => expect(host.state).toBe('failed'), { timeout: 5_000 })
    expect(starts).toBe(3)
    expect(host.restarts).toBe(2)
    expect(running()).toHaveLength(0)
    await expect(host.ready()).rejects.toThrow('exited too often')
  })
})
