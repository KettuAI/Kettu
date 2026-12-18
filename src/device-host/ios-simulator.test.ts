import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { DriverError, type DriverEvents } from './driver'
import { IosSimulatorDriver, type IosSimulatorDriverDeps } from './ios-simulator'

type FakeProcess = ChildProcess & {
  stdout: PassThrough
  stderr: PassThrough
  kill: ReturnType<typeof vi.fn>
}

function createFakeProcess(options: { exitOnKill?: boolean } = {}): FakeProcess {
  const proc = new EventEmitter() as FakeProcess
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.kill = vi.fn(() => {
    if (options.exitOnKill) {
      queueMicrotask(() => {
        proc.emit('exit', 0, null)
      })
    }
    return true
  })
  return proc
}

function createDriverEvents() {
  return {
    frame: vi.fn<DriverEvents['frame']>(),
    screen: vi.fn<DriverEvents['screen']>(),
    ended: vi.fn<DriverEvents['ended']>(),
    input: vi.fn<DriverEvents['input']>(),
  }
}

function baseDeps(overrides: IosSimulatorDriverDeps = {}): IosSimulatorDriverDeps {
  return {
    serveSimScript: () => '/fake/serve-sim.js',
    stopOrphanedServeSims: vi.fn(async () => undefined),
    freePort: vi.fn(async () => 45678),
    nodeCommand: () => ({ file: '/fake/node', env: {} }),
    stopGraceMs: 25,
    ...overrides,
  }
}

describe('IosSimulatorDriver lifecycle', () => {
  it('rejects start() once without crashing or emitting ended on serve-sim spawn error', async () => {
    const child = createFakeProcess()
    const deps = baseDeps({
      spawn: vi.fn(() => {
        queueMicrotask(() => {
          child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }))
        })
        return child
      }),
    })
    const driver = new IosSimulatorDriver('SIM-UDID-1', {}, () => undefined, deps)
    const events = createDriverEvents()

    await expect(driver.start(events)).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DriverError &&
        error.code === 'helper_spawn' &&
        error.message.includes('EACCES'),
    )
    expect(events.ended).not.toHaveBeenCalled()
    // Stop after spawn error returns immediately without trying to signal a never-started child.
    await driver.stop()
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('reports an early serve-sim exit before startup address only via start() rejection', async () => {
    const child = createFakeProcess()
    const deps = baseDeps({
      spawn: vi.fn(() => {
        queueMicrotask(() => {
          child.emit('exit', 1, null)
        })
        return child
      }),
    })
    const driver = new IosSimulatorDriver('SIM-UDID-1', {}, () => undefined, deps)
    const events = createDriverEvents()

    await expect(driver.start(events)).rejects.toSatisfy(
      (error: unknown) => error instanceof DriverError && error.code === 'start_failed',
    )
    expect(events.ended).not.toHaveBeenCalled()
  })

  it('stops a spawned serve-sim cleanly when stop() runs while waiting for startup output', async () => {
    const child = createFakeProcess({ exitOnKill: true })
    const spawn = vi.fn(() => child)
    const deps = baseDeps({ spawn })
    const driver = new IosSimulatorDriver('SIM-UDID-1', {}, () => undefined, deps)
    const events = createDriverEvents()

    const starting = driver.start(events)
    for (let i = 0; i < 10 && spawn.mock.calls.length === 0; i++) {
      await Promise.resolve()
    }
    await driver.stop()

    await expect(starting).rejects.toMatchObject({ code: 'stopped' })
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(events.ended).not.toHaveBeenCalled()
  })

  it('emits ended once and cleans up stream resources on a runtime child error after start()', async () => {
    const child = createFakeProcess()
    const closeSocket = vi.fn()
    let videoSignal: AbortSignal | undefined
    const deps = baseDeps({
      spawn: vi.fn(() => {
        queueMicrotask(() => {
          child.stdout.write('{"url":"http://127.0.0.1:45678","token":"tok"}\n')
        })
        return child
      }),
      createWebSocket: vi.fn(
        () =>
          ({
            binaryType: 'arraybuffer',
            readyState: 1,
            close: closeSocket,
            onmessage: null,
            onclose: null,
          }) as unknown as WebSocket,
      ),
      fetch: vi.fn(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            videoSignal = init?.signal ?? undefined
            videoSignal?.addEventListener('abort', () => reject(new Error('aborted')))
          }),
      ),
    })
    const driver = new IosSimulatorDriver('SIM-UDID-1', {}, () => undefined, deps)
    const events = createDriverEvents()

    await driver.start(events)
    expect(events.ended).not.toHaveBeenCalled()

    child.emit('error', new Error('broken pipe'))
    expect(events.ended).toHaveBeenCalledTimes(1)
    expect(events.ended).toHaveBeenCalledWith('broken pipe')
    expect(closeSocket).toHaveBeenCalledTimes(1)
    expect(videoSignal?.aborted).toBe(true)

    // Subsequent exit from the same child must not emit a second ended event.
    child.emit('exit', 1, null)
    expect(events.ended).toHaveBeenCalledTimes(1)
  })
})
