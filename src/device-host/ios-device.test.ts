import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { setLocale, t } from '@shared/hosts-text'
import { DriverError, type DriverEvents } from './driver'
import {
  encodeFrame,
  encodeJsonFrame,
  FRAME_TAG,
  FrameReader,
  frameJson,
  MAX_FRAME_BYTES,
} from './framing'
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
    vi.useFakeTimers()
    try {
      // 1. A helper that ignores stdin EOF receives SIGKILL after stopGraceMs and is not killed twice.
      const stuckChild = createFakeProcess()
      const stuckDriver = new IosDeviceDriver(
        '00008130-STUCK-ERR',
        '27.0',
        null,
        {},
        () => undefined,
        {
          mountDdi: vi.fn(async () => undefined),
          helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
          spawn: vi.fn(() => {
            queueMicrotask(() => {
              stuckChild.stdout.emit('data', statusFrame({ type: 'ready' }))
            })
            return stuckChild
          }),
          stopGraceMs: 25,
        },
      )
      const stuckEvents = createDriverEvents()

      await stuckDriver.start(stuckEvents)
      expect(stuckEvents.ended).not.toHaveBeenCalled()

      stuckChild.stdout.emit(
        'data',
        statusFrame({ type: 'error', code: 'camera-in-use', message: 'busy' }),
      )
      expect(stuckEvents.ended).toHaveBeenCalledTimes(1)
      expect(stuckChild.stdin.end).toHaveBeenCalledTimes(1)
      expect(stuckChild.kill).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(25)
      expect(stuckChild.kill).toHaveBeenCalledTimes(1)
      expect(stuckChild.kill).toHaveBeenCalledWith('SIGKILL')

      // Subsequent exit and stop() must not emit ended again or signal the cleared child again.
      stuckChild.emit('exit', null, 'SIGKILL')
      await stuckDriver.stop()
      expect(stuckEvents.ended).toHaveBeenCalledTimes(1)
      expect(stuckChild.kill).toHaveBeenCalledTimes(1)

      // 2. A helper that exits cleanly on stdin EOF is not sent SIGKILL.
      const cleanChild = createFakeProcess({ exitOnStdinEnd: true })
      const cleanDriver = new IosDeviceDriver(
        '00008130-CLEAN-ERR',
        '27.0',
        null,
        {},
        () => undefined,
        {
          mountDdi: vi.fn(async () => undefined),
          helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
          spawn: vi.fn(() => {
            queueMicrotask(() => {
              cleanChild.stdout.emit('data', statusFrame({ type: 'ready' }))
            })
            return cleanChild
          }),
          stopGraceMs: 25,
        },
      )
      const cleanEvents = createDriverEvents()

      await cleanDriver.start(cleanEvents)
      cleanChild.stdout.emit(
        'data',
        statusFrame({ type: 'error', code: 'camera-in-use', message: 'busy' }),
      )
      expect(cleanEvents.ended).toHaveBeenCalledTimes(1)
      expect(cleanChild.stdin.end).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(50)
      expect(cleanChild.kill).not.toHaveBeenCalled()
      expect(cleanEvents.ended).toHaveBeenCalledTimes(1)
      await cleanDriver.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops the helper with grace and SIGKILL when a runtime child error occurs after start() settled', async () => {
    vi.useFakeTimers()
    try {
      // 1. Helper ignoring EOF after runtime error gets stdin EOF then SIGKILL after grace.
      const stuckChild = createFakeProcess()
      const stuckDriver = new IosDeviceDriver(
        '00008130-RUNTIME-ERR-STUCK',
        '27.0',
        null,
        {},
        () => undefined,
        {
          mountDdi: vi.fn(async () => undefined),
          helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
          spawn: vi.fn(() => {
            queueMicrotask(() => {
              stuckChild.stdout.emit('data', statusFrame({ type: 'ready' }))
            })
            return stuckChild
          }),
          stopGraceMs: 25,
        },
      )
      const stuckEvents = createDriverEvents()

      await stuckDriver.start(stuckEvents)
      stuckChild.emit('error', new Error('broken pipe'))

      expect(stuckEvents.ended).toHaveBeenCalledTimes(1)
      expect(stuckEvents.ended).toHaveBeenCalledWith('broken pipe')
      expect(stuckChild.stdin.end).toHaveBeenCalledTimes(1)
      expect(stuckChild.kill).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(25)
      expect(stuckChild.kill).toHaveBeenCalledTimes(1)
      expect(stuckChild.kill).toHaveBeenCalledWith('SIGKILL')

      stuckChild.emit('exit', null, 'SIGKILL')
      await stuckDriver.stop()
      expect(stuckEvents.ended).toHaveBeenCalledTimes(1)
      expect(stuckChild.kill).toHaveBeenCalledTimes(1)

      // 2. Helper that exits on EOF after runtime error is not sent SIGKILL.
      const cleanChild = createFakeProcess({ exitOnStdinEnd: true })
      const cleanDriver = new IosDeviceDriver(
        '00008130-RUNTIME-ERR-CLEAN',
        '27.0',
        null,
        {},
        () => undefined,
        {
          mountDdi: vi.fn(async () => undefined),
          helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
          spawn: vi.fn(() => {
            queueMicrotask(() => {
              cleanChild.stdout.emit('data', statusFrame({ type: 'ready' }))
            })
            return cleanChild
          }),
          stopGraceMs: 25,
        },
      )
      const cleanEvents = createDriverEvents()

      await cleanDriver.start(cleanEvents)
      cleanChild.emit('error', new Error('broken pipe'))

      expect(cleanEvents.ended).toHaveBeenCalledTimes(1)
      expect(cleanChild.stdin.end).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(50)
      expect(cleanChild.kill).not.toHaveBeenCalled()
      expect(cleanEvents.ended).toHaveBeenCalledTimes(1)
      await cleanDriver.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('settles stop() cleanly even if SIGKILL throws ESRCH', async () => {
    vi.useFakeTimers()
    try {
      const child = createFakeProcess()
      child.kill = vi.fn(() => {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
      })
      const driver = new IosDeviceDriver('00008130-ESRCH', '27.0', null, {}, () => undefined, {
        mountDdi: vi.fn(async () => undefined),
        helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
        spawn: vi.fn(() => {
          queueMicrotask(() => {
            child.stdout.emit('data', statusFrame({ type: 'ready' }))
          })
          return child
        }),
        stopGraceMs: 25,
      })
      await driver.start(createDriverEvents())

      const stopping = driver.stop()
      await vi.advanceTimersByTimeAsync(25)
      await expect(stopping).resolves.toBeUndefined()
      expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    } finally {
      vi.useRealTimers()
    }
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

  it('times out with start_timeout and stops a stuck helper on both modern and pre-iOS 27 paths', async () => {
    vi.useFakeTimers()
    try {
      for (const osVersion of ['27.0', '18.5']) {
        const child = createFakeProcess()
        const driver = new IosDeviceDriver('00008130-STUCK', osVersion, null, {}, () => undefined, {
          mountDdi: vi.fn(async () => undefined),
          helperPath: vi.fn(async () =>
            osVersion === '27.0' ? '/helpers/kettu-ios-device' : '/helpers/kettu-ios-usb-capture',
          ),
          spawn: vi.fn(() => child),
          startTimeoutMs: 50,
          stopGraceMs: 15,
        })
        const events = createDriverEvents()

        const starting = driver.start(events)
        const expectation = expect(starting).rejects.toSatisfy(
          (error: unknown) =>
            error instanceof DriverError &&
            error.code === 'start_timeout' &&
            error.message.toLowerCase().includes('phone'),
        )
        await vi.advanceTimersByTimeAsync(50)
        await vi.advanceTimersByTimeAsync(20)
        await expectation

        expect(child.stdin.end).toHaveBeenCalledTimes(1)
        expect(child.kill).toHaveBeenCalledWith('SIGKILL')
        expect(events.ended).not.toHaveBeenCalled()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not count DDI mount duration against the helper startup timeout', async () => {
    vi.useFakeTimers()
    try {
      const child = createFakeProcess()
      const mountDdi = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 120)
          }),
      )
      const spawn = vi.fn(() => {
        setTimeout(() => {
          child.stdout.emit('data', statusFrame({ type: 'ready' }))
        }, 20)
        return child
      })
      const driver = new IosDeviceDriver('00008130-DDI-SLOW', '27.0', null, {}, () => undefined, {
        mountDdi,
        helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
        spawn,
        startTimeoutMs: 50,
        stopGraceMs: 15,
      })
      const events = createDriverEvents()

      const starting = driver.start(events)
      await vi.advanceTimersByTimeAsync(150)
      await expect(starting).resolves.toBeUndefined()
      expect(spawn).toHaveBeenCalledTimes(1)
      expect(child.stdin.end).not.toHaveBeenCalled()
      expect(child.kill).not.toHaveBeenCalled()

      // Startup timer must have been cleared on ready, so advancing well past it keeps running.
      await vi.advanceTimersByTimeAsync(500)
      expect(child.stdin.end).not.toHaveBeenCalled()
      expect(child.kill).not.toHaveBeenCalled()
      expect(events.ended).not.toHaveBeenCalled()

      child.emit('exit', 0, null)
      await driver.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears the startup timer when start() fails early or is stopped', async () => {
    vi.useFakeTimers()
    try {
      // Early error frame clears the timer.
      const erroredChild = createFakeProcess({ exitOnStdinEnd: true })
      const erroredDriver = new IosDeviceDriver('00008130-ERR', '27.0', null, {}, () => undefined, {
        mountDdi: vi.fn(async () => undefined),
        helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
        spawn: vi.fn(() => {
          queueMicrotask(() => {
            erroredChild.stdout.emit(
              'data',
              statusFrame({ type: 'error', code: 'not-paired', message: 'not paired' }),
            )
          })
          return erroredChild
        }),
        startTimeoutMs: 50,
        stopGraceMs: 15,
      })
      await expect(erroredDriver.start(createDriverEvents())).rejects.toMatchObject({
        code: 'not-paired',
      })
      expect(vi.getTimerCount()).toBe(0)

      // Calling stop() while waiting for ready clears the timer.
      const stoppedChild = createFakeProcess({ exitOnStdinEnd: true })
      const spawn = vi.fn(() => stoppedChild)
      const stoppedDriver = new IosDeviceDriver(
        '00008130-STOP',
        '18.5',
        null,
        {},
        () => undefined,
        {
          helperPath: vi.fn(async () => '/helpers/kettu-ios-usb-capture'),
          spawn,
          startTimeoutMs: 50,
          stopGraceMs: 15,
        },
      )
      const starting = stoppedDriver.start(createDriverEvents())
      for (let i = 0; i < 10 && spawn.mock.calls.length === 0; i++) {
        await Promise.resolve()
      }
      await stoppedDriver.stop()
      await expect(starting).rejects.toMatchObject({ code: 'stopped' })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

function decodeWrittenFrames(stdin: FakeProcess['stdin']): Array<{ tag: number; body: unknown }> {
  const reader = new FrameReader()
  const out: Array<{ tag: number; body: unknown }> = []
  for (const call of stdin.write.mock.calls) {
    const chunk = call[0] as Uint8Array
    for (const frame of reader.push(new Uint8Array(chunk))) {
      out.push({ tag: frame.tag, body: frameJson(frame.payload) })
    }
  }
  return out
}

describe('IosDeviceDriver text input (#11200)', () => {
  async function startHidDriver(
    deps: Pick<IosDeviceDriverDeps, 'spawnPasteboard' | 'pasteboardTimeoutMs'>,
    logs: string[] = [],
  ): Promise<{ driver: IosDeviceDriver; helper: FakeProcess }> {
    const helper = createFakeProcess({ exitOnStdinEnd: true })
    const driver = new IosDeviceDriver(
      '00008130-HID',
      '27.0',
      null,
      {},
      (message) => logs.push(message),
      {
        mountDdi: vi.fn(async () => undefined),
        helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
        spawn: vi.fn(() => {
          queueMicrotask(() => {
            helper.stdout.emit('data', statusFrame({ type: 'ready' }))
            helper.stdout.emit('data', statusFrame({ type: 'input', available: true }))
          })
          return helper
        }),
        ...deps,
      },
    )
    await driver.start(createDriverEvents())
    return { driver, helper }
  }

  it('skips Command+V and reports failure without logging typed text when pasteboard copy exits non-zero or fails to spawn', async () => {
    const logs: string[] = []
    const sampleText = '你好-unique-input-marker'
    const exitProc = createFakeProcess()
    const errorProc = createFakeProcess()
    const procs = [exitProc, errorProc]
    const spawnPasteboard = vi.fn(() => {
      const next = procs.shift()!
      queueMicrotask(() => {
        if (next === exitProc) next.emit('exit', 1, null)
        else next.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
      })
      return next
    })
    const { driver, helper } = await startHidDriver({ spawnPasteboard }, logs)

    const firstError = await Promise.resolve(driver.send({ type: 'text', text: sampleText })).then(
      () => null,
      (error: unknown) => error,
    )
    expect(firstError).toBeInstanceOf(DriverError)
    expect((firstError as DriverError).code).toBe('text_input_failed')
    expect((firstError as DriverError).message).not.toContain(sampleText)
    expect(decodeWrittenFrames(helper.stdin)).toEqual([])

    const secondError = await Promise.resolve(driver.send({ type: 'text', text: sampleText })).then(
      () => null,
      (error: unknown) => error,
    )
    expect(secondError).toBeInstanceOf(DriverError)
    expect((secondError as DriverError).code).toBe('text_input_failed')
    expect((secondError as DriverError).message).not.toContain(sampleText)
    expect(decodeWrittenFrames(helper.stdin)).toEqual([])
    expect(logs.join('\n')).not.toContain(sampleText)

    await driver.stop()
  })

  it('kills the pasteboard child and skips Command+V on timeout or stop', async () => {
    vi.useFakeTimers()
    try {
      const logs: string[] = []
      const timedOutProc = createFakeProcess()
      const stoppedProc = createFakeProcess()
      const procs = [timedOutProc, stoppedProc]
      const { driver, helper } = await startHidDriver(
        {
          spawnPasteboard: vi.fn(() => procs.shift()!),
          pasteboardTimeoutMs: 50,
        },
        logs,
      )

      const first = Promise.resolve(driver.send({ type: 'text', text: '超时测试文本' }))
      const firstExpectation = expect(first).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof DriverError &&
          error.code === 'text_input_failed' &&
          !error.message.includes('超时测试文本'),
      )
      await vi.advanceTimersByTimeAsync(60)
      await firstExpectation
      expect(timedOutProc.kill).toHaveBeenCalledWith('SIGTERM')
      expect(decodeWrittenFrames(helper.stdin)).toEqual([])
      expect(logs.join('\n')).not.toContain('超时测试文本')

      const second = Promise.resolve(driver.send({ type: 'text', text: '停止测试文本' }))
      const secondExpectation = expect(second).rejects.toMatchObject({ code: 'stopped' })
      await vi.advanceTimersByTimeAsync(0)
      await driver.stop()
      await secondExpectation
      expect(stoppedProc.kill).toHaveBeenCalledWith('SIGTERM')
      expect(decodeWrittenFrames(helper.stdin)).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('serializes consecutive text and key inputs in order and continues after a failed copy', async () => {
    const firstProc = createFakeProcess()
    const failedProc = createFakeProcess()
    const thirdProc = createFakeProcess()
    const procs = [firstProc, failedProc, thirdProc]
    const spawned: FakeProcess[] = []
    const spawnPasteboard = vi.fn(() => {
      const next = procs.shift()!
      spawned.push(next)
      return next
    })
    const { driver, helper } = await startHidDriver({ spawnPasteboard })

    const p1 = Promise.resolve(driver.send({ type: 'text', text: '第一段' }))
    const p2 = Promise.resolve(driver.send({ type: 'text', text: 'a' }))
    const p3 = Promise.resolve(driver.send({ type: 'text', text: '失败段' }))
    const p4 = Promise.resolve(driver.send({ type: 'text', text: '第二段' }))
    const p5 = Promise.resolve(driver.send({ type: 'key', phase: 'down', code: 'Enter' }))

    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    // Neither ASCII 'a' nor the later pasteboard copies nor Enter may jump ahead of p1.
    expect(decodeWrittenFrames(helper.stdin)).toEqual([])
    expect(firstProc.stdin.end).toHaveBeenCalledWith('第一段')

    firstProc.emit('exit', 0, null)
    await p1
    await p2
    await vi.waitFor(() => expect(spawned).toHaveLength(2))

    // After p1 (Cmd+V) and p2 ('a'), p3 fails without sending Cmd+V.
    const framesBeforeP3 = decodeWrittenFrames(helper.stdin)
    expect(framesBeforeP3).toEqual([
      { tag: FRAME_TAG.key, body: { type: 'down', usage: 0xe3 } },
      { tag: FRAME_TAG.key, body: { type: 'down', usage: 0x19 } },
      { tag: FRAME_TAG.key, body: { type: 'up', usage: 0x19 } },
      { tag: FRAME_TAG.key, body: { type: 'up', usage: 0xe3 } },
      { tag: FRAME_TAG.key, body: { type: 'down', usage: 0x04 } },
      { tag: FRAME_TAG.key, body: { type: 'up', usage: 0x04 } },
    ])

    failedProc.emit('exit', 1, null)
    await expect(p3).rejects.toMatchObject({ code: 'text_input_failed' })
    expect(decodeWrittenFrames(helper.stdin)).toHaveLength(framesBeforeP3.length)

    // The queue continues cleanly with p4 and then p5.
    await vi.waitFor(() => expect(spawned).toHaveLength(3))
    expect(thirdProc.stdin.end).toHaveBeenCalledWith('第二段')
    thirdProc.emit('exit', 0, null)
    await p4
    await p5

    const finalFrames = decodeWrittenFrames(helper.stdin)
    expect(finalFrames.slice(framesBeforeP3.length)).toEqual([
      { tag: FRAME_TAG.key, body: { type: 'down', usage: 0xe3 } },
      { tag: FRAME_TAG.key, body: { type: 'down', usage: 0x19 } },
      { tag: FRAME_TAG.key, body: { type: 'up', usage: 0x19 } },
      { tag: FRAME_TAG.key, body: { type: 'up', usage: 0xe3 } },
      { tag: FRAME_TAG.key, body: { type: 'down', usage: 0x28 } },
    ])

    await driver.stop()
  })
})

function oversizedFrameHeader(size = MAX_FRAME_BYTES + 1): Buffer {
  const buf = Buffer.alloc(4)
  buf.writeUInt32BE(size, 0)
  return buf
}

describe('IosDeviceDriver framing error isolation (#11847)', () => {
  it('catches oversized frame during startup, stops helper, and rejects start() with protocol error', async () => {
    const child = createFakeProcess()
    const logs: string[] = []
    const driver = new IosDeviceDriver(
      '00008130-CORRUPT-START',
      '27.0',
      null,
      {},
      (msg) => logs.push(msg),
      {
        mountDdi: vi.fn(async () => undefined),
        helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
        spawn: vi.fn(() => {
          queueMicrotask(() => {
            expect(() => child.stdout.emit('data', oversizedFrameHeader())).not.toThrow()
          })
          return child
        }),
        stopGraceMs: 15,
      },
    )
    const events = createDriverEvents()

    await expect(driver.start(events)).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DriverError &&
        error.code === 'protocol' &&
        error.message === t('devices.deviceStreamStopped', { code: 'protocol' }) &&
        !error.message.includes(String(MAX_FRAME_BYTES + 1)),
    )
    expect(child.stdin.end).toHaveBeenCalledTimes(1)
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(events.ended).not.toHaveBeenCalled()
    expect(logs.some((msg) => msg.includes(String(MAX_FRAME_BYTES + 1)))).toBe(true)
  })

  it('catches runtime oversized frame without crashing, terminates helper, and keeps sibling device alive', async () => {
    const child1 = createFakeProcess()
    const child2 = createFakeProcess({ exitOnStdinEnd: true })
    const logs1: string[] = []
    const driver1 = new IosDeviceDriver(
      '00008130-DEV1',
      '27.0',
      null,
      {},
      (msg) => logs1.push(msg),
      {
        mountDdi: vi.fn(async () => undefined),
        helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
        spawn: vi.fn(() => {
          queueMicrotask(() => child1.stdout.emit('data', statusFrame({ type: 'ready' })))
          return child1
        }),
        stopGraceMs: 15,
      },
    )
    const driver2 = new IosDeviceDriver('00008130-DEV2', '27.0', null, {}, () => undefined, {
      mountDdi: vi.fn(async () => undefined),
      helperPath: vi.fn(async () => '/helpers/kettu-ios-device'),
      spawn: vi.fn(() => {
        queueMicrotask(() => child2.stdout.emit('data', statusFrame({ type: 'ready' })))
        return child2
      }),
      stopGraceMs: 15,
    })
    const events1 = createDriverEvents()
    const events2 = createDriverEvents()

    await driver1.start(events1)
    await driver2.start(events2)

    expect(() => child1.stdout.emit('data', oversizedFrameHeader())).not.toThrow()
    expect(events1.ended).toHaveBeenCalledTimes(1)
    expect(events1.ended).toHaveBeenCalledWith(
      t('devices.deviceStreamStopped', { code: 'protocol' }),
    )
    expect(events1.ended.mock.calls[0]?.[0]).not.toContain(String(MAX_FRAME_BYTES + 1))
    expect(child1.stdin.end).toHaveBeenCalledTimes(1)
    expect(logs1.some((msg) => msg.includes(String(MAX_FRAME_BYTES + 1)))).toBe(true)

    // Subsequent corrupt data and exit must not throw or emit ended again.
    expect(() => child1.stdout.emit('data', oversizedFrameHeader())).not.toThrow()
    expect(events1.ended).toHaveBeenCalledTimes(1)

    // A helper that ignores stdin EOF is forcibly killed after stopGraceMs.
    await vi.waitFor(() => expect(child1.kill).toHaveBeenCalledWith('SIGKILL'))
    child1.emit('exit', null, 'SIGKILL')
    expect(events1.ended).toHaveBeenCalledTimes(1)

    // Sibling iOS device keeps receiving video frames uninterrupted.
    const payload = new Uint8Array([1, 2, 3, 4])
    child2.stdout.emit('data', Buffer.from(encodeFrame(FRAME_TAG.keyframe, payload)))
    expect(events2.ended).not.toHaveBeenCalled()
    expect(events2.frame).toHaveBeenCalledWith('key', payload)

    await driver2.stop()
  })

  it('localizes the permission helper error in English and Simplified Chinese', async () => {
    const rawMessage =
      'macOS denied access to iPhone (not authorized). Allow it under Camera and Microphone in System Settings > Privacy & Security.'

    const startWithPermissionError = async (): Promise<unknown> => {
      const child = createFakeProcess({ exitOnStdinEnd: true })
      const driver = new IosDeviceDriver('00008130-PERM', '18.5', null, {}, () => undefined, {
        helperPath: vi.fn(async () => '/helpers/kettu-ios-usb-capture'),
        spawn: vi.fn(() => {
          queueMicrotask(() => {
            child.stdout.emit(
              'data',
              statusFrame({ type: 'error', code: 'permission', message: rawMessage }),
            )
          })
          return child
        }),
        stopGraceMs: 15,
      })
      return driver.start(createDriverEvents()).then(
        () => null,
        (error: unknown) => error,
      )
    }

    try {
      setLocale('en')
      const enError = await startWithPermissionError()
      expect(enError).toBeInstanceOf(DriverError)
      expect((enError as DriverError).code).toBe('permission')
      expect((enError as DriverError).message).not.toBe(rawMessage)
      expect((enError as DriverError).message).toContain('System Settings')
      expect((enError as DriverError).message).toContain('Privacy & Security')

      setLocale('zh-CN')
      const zhError = await startWithPermissionError()
      expect(zhError).toBeInstanceOf(DriverError)
      expect((zhError as DriverError).code).toBe('permission')
      expect((zhError as DriverError).message).not.toBe(rawMessage)
      expect((zhError as DriverError).message).toContain('系统设置')
      expect((zhError as DriverError).message).toContain('隐私与安全性')
    } finally {
      setLocale('en')
    }
  })
})
