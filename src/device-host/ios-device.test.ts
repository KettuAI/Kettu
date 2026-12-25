import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { DriverError, type DriverEvents } from './driver'
import { encodeJsonFrame, FRAME_TAG } from './framing'
import { IosDeviceDriver, type IosDeviceDriverDeps } from './ios-device'

type FakeProcess = ChildProcess & {
  stdin: EventEmitter & {
    destroyed: boolean
    end: ReturnType<typeof vi.fn>
    write: ReturnType<typeof vi.fn>
  }
  stdout: EventEmitter
  stderr: EventEmitter
  kill: ReturnType<typeof vi.fn>
}

function createFakeProcess(options: { exitOnStdinEnd?: boolean } = {}): FakeProcess {
  const proc = new EventEmitter() as FakeProcess
  const stdin = new EventEmitter() as FakeProcess['stdin']
  stdin.destroyed = false
  stdin.end = vi.fn(() => {
    stdin.destroyed = true
    if (options.exitOnStdinEnd) {
      queueMicrotask(() => {
        proc.emit('exit', 0, null)
      })
    }
    return stdin
  })
  stdin.write = vi.fn(() => true)
  proc.stdin = stdin
  proc.stdout = new EventEmitter() as FakeProcess['stdout']
  proc.stderr = new EventEmitter() as FakeProcess['stderr']
  proc.kill = vi.fn(() => true)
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

function statusFrame(value: Record<string, unknown>): Buffer {
  return Buffer.from(encodeJsonFrame(FRAME_TAG.status, value))
}

describe('IosDeviceDriver lifecycle', () => {
  it('aborts without spawning when stopped while devicectl DDI mount is in flight', async () => {
    let finishMount!: () => void
    const mountPending = new Promise<void>((resolve) => {
      finishMount = resolve
    })
    const helperPath = vi.fn(async () => '/helpers/kettu-ios-device')
    const spawn = vi.fn(() => createFakeProcess())
    const deps: IosDeviceDriverDeps = {
      mountDdi: vi.fn(() => mountPending),
      helperPath,
      spawn,
    }
    const driver = new IosDeviceDriver('00008130-TEST', '27.0', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    const starting = driver.start(events)
    await Promise.resolve()
    await driver.stop()
    finishMount()

    await expect(starting).rejects.toMatchObject({ code: 'stopped' })
    expect(helperPath).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
    expect(events.ended).not.toHaveBeenCalled()
  })

  it('aborts without spawning when stopped while resolving helperPath', async () => {
    let finishHelper!: (value: string | null) => void
    const helperPending = new Promise<string | null>((resolve) => {
      finishHelper = resolve
    })
    const findHelper = vi.fn(() => helperPending)
    const spawn = vi.fn(() => createFakeProcess())
    const deps: IosDeviceDriverDeps = {
      mountDdi: vi.fn(async () => undefined),
      helperPath: findHelper,
      spawn,
    }
    const driver = new IosDeviceDriver('00008130-TEST', '27.0', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    const starting = driver.start(events)
    for (let i = 0; i < 10 && findHelper.mock.calls.length === 0; i++) {
      await Promise.resolve()
    }
    await driver.stop()
    finishHelper('/helpers/kettu-ios-device')

    await expect(starting).rejects.toMatchObject({ code: 'stopped' })
    expect(spawn).not.toHaveBeenCalled()
    expect(events.ended).not.toHaveBeenCalled()
  })

  it('stops a just-spawned helper when stop() runs while waiting for ready', async () => {
    const child = createFakeProcess({ exitOnStdinEnd: true })
    const deps: IosDeviceDriverDeps = {
      mountDdi: vi.fn(async () => undefined),
      helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
      spawn: vi.fn(() => child),
      stopGraceMs: 25,
    }
    const driver = new IosDeviceDriver('00008130-TEST', '27.0', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    const starting = driver.start(events)
    for (
      let i = 0;
      i < 10 && (deps.spawn as ReturnType<typeof vi.fn>).mock.calls.length === 0;
      i++
    ) {
      await Promise.resolve()
    }
    await driver.stop()

    await expect(starting).rejects.toMatchObject({ code: 'stopped' })
    expect(child.stdin.end).toHaveBeenCalledTimes(1)
    expect(events.ended).not.toHaveBeenCalled()
  })

  it('rejects start() once without crashing or emitting ended on spawn error', async () => {
    const child = createFakeProcess()
    const deps: IosDeviceDriverDeps = {
      mountDdi: vi.fn(async () => undefined),
      helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
      spawn: vi.fn(() => {
        queueMicrotask(() => {
          child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
        })
        return child
      }),
      stopGraceMs: 25,
    }
    const driver = new IosDeviceDriver('00008130-TEST', '27.0', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    await expect(driver.start(events)).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DriverError &&
        error.code === 'helper_spawn' &&
        error.message.includes('ENOENT'),
    )
    expect(events.ended).not.toHaveBeenCalled()
    // Stop after spawn error returns immediately without trying to signal a never-started child.
    await driver.stop()
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('stops the helper and reports a startup error frame only via start() rejection', async () => {
    const child = createFakeProcess()
    const deps: IosDeviceDriverDeps = {
      mountDdi: vi.fn(async () => undefined),
      helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
      spawn: vi.fn(() => {
        queueMicrotask(() => {
          // Two startup error frames in one chunk followed by exit must still never fire ended.
          child.stdout.emit(
            'data',
            Buffer.concat([
              statusFrame({ type: 'error', code: 'not-paired', message: 'not paired' }),
              statusFrame({ type: 'error', code: 'no-device', message: 'gone' }),
            ]),
          )
        })
        return child
      }),
      stopGraceMs: 15,
    }
    const driver = new IosDeviceDriver('00008130-TEST', '27.0', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    await expect(driver.start(events)).rejects.toSatisfy(
      (error: unknown) => error instanceof DriverError && error.code === 'not-paired',
    )
    expect(child.stdin.end).toHaveBeenCalledTimes(1)
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(events.ended).not.toHaveBeenCalled()

    child.emit('exit', 1, null)
    expect(events.ended).not.toHaveBeenCalled()
  })

  it('reports an early helper exit before ready only via start() rejection', async () => {
    const child = createFakeProcess()
    const deps: IosDeviceDriverDeps = {
      mountDdi: vi.fn(async () => undefined),
      helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
      spawn: vi.fn(() => {
        queueMicrotask(() => {
          child.emit('exit', 1, null)
        })
        return child
      }),
      stopGraceMs: 25,
    }
    const driver = new IosDeviceDriver('00008130-TEST', '27.0', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    await expect(driver.start(events)).rejects.toSatisfy(
      (error: unknown) => error instanceof DriverError && error.code === 'helper_exit',
    )
    expect(events.ended).not.toHaveBeenCalled()
  })

  it('emits ended once when a status error frame arrives after start() settled', async () => {
    const child = createFakeProcess()
    const deps: IosDeviceDriverDeps = {
      mountDdi: vi.fn(async () => undefined),
      helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
      spawn: vi.fn(() => {
        queueMicrotask(() => {
          child.stdout.emit('data', statusFrame({ type: 'ready' }))
        })
        return child
      }),
      stopGraceMs: 25,
    }
    const driver = new IosDeviceDriver('00008130-TEST', '27.0', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    await driver.start(events)
    expect(events.ended).not.toHaveBeenCalled()

    child.stdout.emit(
      'data',
      statusFrame({ type: 'error', code: 'camera-in-use', message: 'busy' }),
    )
    expect(events.ended).toHaveBeenCalledTimes(1)
    expect(child.stdin.end).toHaveBeenCalledTimes(1)

    // Subsequent exit from the closing helper must not emit a second ended event.
    child.emit('exit', 0, null)
    expect(events.ended).toHaveBeenCalledTimes(1)
  })

  it('emits ended once when a runtime child error occurs after start() settled', async () => {
    const child = createFakeProcess()
    const deps: IosDeviceDriverDeps = {
      mountDdi: vi.fn(async () => undefined),
      helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
      spawn: vi.fn(() => {
        queueMicrotask(() => {
          child.stdout.emit('data', statusFrame({ type: 'ready' }))
        })
        return child
      }),
      stopGraceMs: 25,
    }
    const driver = new IosDeviceDriver('00008130-TEST', '27.0', null, {}, () => undefined, deps)
    const events = createDriverEvents()

    await driver.start(events)
    child.emit('error', new Error('broken pipe'))

    expect(events.ended).toHaveBeenCalledTimes(1)
    expect(events.ended).toHaveBeenCalledWith('broken pipe')
  })

  it('skips devicectl DDI probe on pre-iOS 27 and unknown osVersion paths (#11120)', async () => {
    for (const osVersion of ['18.5', '26.4', null]) {
      const child = createFakeProcess()
      const mountDdi = vi.fn(async () => undefined)
      const helperPath = vi.fn(async () => '/helpers/kettu-ios-usb-capture')
      const spawn = vi.fn(() => {
        queueMicrotask(() => {
          child.stdout.emit('data', statusFrame({ type: 'ready' }))
        })
        return child
      })
      const driver = new IosDeviceDriver('00008130-LEGACY', osVersion, null, {}, () => undefined, {
        mountDdi,
        helperPath,
        spawn,
      })
      const events = createDriverEvents()

      await driver.start(events)
      expect(mountDdi).not.toHaveBeenCalled()
      expect(helperPath).toHaveBeenCalledWith('kettu-ios-usb-capture', null)
      expect(spawn).toHaveBeenCalledTimes(1)
    }
  })

  it('cancels only the spawned devicectl DDI probe child and rejects immediately on stop() (#11120)', async () => {
    const probeChild = createFakeProcess()
    const helperChild = createFakeProcess()
    const spawnDdi = vi.fn(() => probeChild)
    const helperPath = vi.fn(async () => '/helpers/kettu-ios-device')
    const spawn = vi.fn(() => helperChild)
    const driver = new IosDeviceDriver('00008130-MODERN', '27.0', null, {}, () => undefined, {
      spawnDdi,
      helperPath,
      spawn,
    })
    const events = createDriverEvents()

    const starting = driver.start(events)
    await Promise.resolve()
    expect(spawnDdi).toHaveBeenCalledTimes(1)
    expect(spawnDdi).toHaveBeenCalledWith(
      '/usr/bin/xcrun',
      ['devicectl', 'device', 'info', 'ddiServices', '--device', '00008130-MODERN'],
      expect.any(Object),
    )

    // Calling stop() must terminate only the spawned probe process and reject start() immediately
    // without waiting for probeChild to emit exit on its own.
    await driver.stop()
    await expect(starting).rejects.toMatchObject({ code: 'stopped' })
    expect(probeChild.kill).toHaveBeenCalledWith('SIGTERM')
    expect(helperPath).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
    expect(helperChild.kill).not.toHaveBeenCalled()
    expect(events.ended).not.toHaveBeenCalled()
  })

  it('passes an AbortSignal to custom mountDdi and rejects start() immediately on stop() (#11120)', async () => {
    let observedSignal: AbortSignal | undefined
    const mountDdi = vi.fn(
      (_udid: string, _env: Record<string, string | undefined>, signal?: AbortSignal) => {
        observedSignal = signal
        return new Promise<void>(() => {})
      },
    )
    const helperPath = vi.fn(async () => '/helpers/kettu-ios-device')
    const spawn = vi.fn(() => createFakeProcess())
    const driver = new IosDeviceDriver('00008130-SIG', '27.1', null, {}, () => undefined, {
      mountDdi,
      helperPath,
      spawn,
    })
    const events = createDriverEvents()

    const starting = driver.start(events)
    await Promise.resolve()
    expect(observedSignal).toBeDefined()
    expect(observedSignal?.aborted).toBe(false)

    await driver.stop()
    expect(observedSignal?.aborted).toBe(true)
    await expect(starting).rejects.toMatchObject({ code: 'stopped' })
    expect(helperPath).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
  })

  it('fails clearly with a DriverError when devicectl DDI probe fails or times out (#11120)', async () => {
    // 1. Non-zero exit with stderr detail from devicectl.
    const failedProbe = createFakeProcess()
    const helperPath = vi.fn(async () => '/helpers/kettu-ios-device')
    const spawn = vi.fn(() => createFakeProcess())
    const driver = new IosDeviceDriver('00008130-FAIL', '27.0', null, {}, () => undefined, {
      spawnDdi: vi.fn(() => {
        queueMicrotask(() => {
          failedProbe.stderr.emit(
            'data',
            Buffer.from('ERROR: Device is locked (passcode required)\n'),
          )
          failedProbe.emit('exit', 1, null)
        })
        return failedProbe
      }),
      helperPath,
      spawn,
    })
    const events = createDriverEvents()

    await expect(driver.start(events)).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DriverError &&
        error.code === 'ddi-not-mounted' &&
        error.message.includes('Device is locked'),
    )
    expect(helperPath).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
    expect(events.ended).not.toHaveBeenCalled()

    // 2. Timeout kills the probe child and reports timeout clearly.
    vi.useFakeTimers()
    try {
      const slowProbe = createFakeProcess()
      const timedOutDriver = new IosDeviceDriver(
        '00008130-SLOW',
        '27.0',
        null,
        {},
        () => undefined,
        {
          spawnDdi: vi.fn(() => slowProbe),
          ddiTimeoutMs: 50,
          helperPath,
          spawn,
        },
      )
      const starting = timedOutDriver.start(createDriverEvents())
      const expectation = expect(starting).rejects.toSatisfy(
        (error: unknown) => error instanceof DriverError && error.code === 'ddi-mount-timeout',
      )
      await vi.advanceTimersByTimeAsync(60)
      await expectation
      expect(slowProbe.kill).toHaveBeenCalledWith('SIGTERM')
    } finally {
      vi.useRealTimers()
    }
  })
})
