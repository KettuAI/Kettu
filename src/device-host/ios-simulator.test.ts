import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { t } from '@shared/hosts-text'
import { DriverError, type DriverEvents } from './driver'
import { FRAME_TAG, encodeFrame, MAX_FRAME_BYTES } from './framing'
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

const VALID_CHROME = {
  identifier: 'iPhone-Test',
  frame: { width: 400, height: 800 },
  body: { x: 0, y: 0, width: 400, height: 800 },
  screen: { x: 20, y: 20, width: 360, height: 760 },
  screenRadius: 40,
  compositeImage: 'frame.png',
}

function makeFakeWebSocket() {
  return {
    binaryType: 'arraybuffer',
    readyState: 1,
    close: vi.fn(),
    onmessage: null,
    onclose: null,
  } as unknown as WebSocket
}

function makeHangingFetch() {
  const signals: AbortSignal[] = []
  const fn: typeof fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      if (signal) {
        signals.push(signal)
        if (signal.aborted) {
          reject(signal.reason ?? new Error('aborted'))
          return
        }
        signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {
          once: true,
        })
      }
    })
  return { fetch: vi.fn(fn), signals }
}

function withWatchdog<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`WATCHDOG_TIMEOUT after ${ms}ms`)), ms),
    ),
  ])
}

describe('IosSimulatorDriver screenshot/frame timeouts and cache recovery (#11853)', () => {
  it('times out a stalled screenshot (headers and body), rejects oversized/failed screenshots with localized text, and logs raw errors', async () => {
    const child = createFakeProcess({ exitOnKill: true })
    const hanging = makeHangingFetch()
    const logs: string[] = []
    let mode: 'hang' | 'hang-body' | 'oversize' | 'network' = 'hang'
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if (url.includes('/stream.avcc')) return hanging.fetch(input, init)
      if (mode === 'hang') return hanging.fetch(input, init)
      if (mode === 'hang-body') {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]))
              // Never closes the stream.
            },
          }),
          { status: 200 },
        )
      }
      if (mode === 'network') throw new Error('ECONNRESET raw socket error')
      return new Response(new Uint8Array(64), { status: 200 })
    })
    const driver = new IosSimulatorDriver('SIM-SHOT', {}, (msg) => logs.push(msg), {
      ...baseDeps({
        spawn: vi.fn(() => {
          queueMicrotask(() =>
            child.stdout.write('{"url":"http://127.0.0.1:45678","token":"tok"}\n'),
          )
          return child
        }),
        createWebSocket: vi.fn(() => makeFakeWebSocket()),
        fetch: fetchMock,
      }),
      screenshotTimeoutMs: 60,
      maxScreenshotBytes: 32,
    })

    await driver.start(createDriverEvents())

    await expect(withWatchdog(driver.screenshot(), 300)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DriverError &&
        err.code === 'screenshot' &&
        err.message === t('devices.screenshotTimedOut'),
    )

    mode = 'hang-body'
    await expect(withWatchdog(driver.screenshot(), 300)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DriverError &&
        err.code === 'screenshot' &&
        err.message === t('devices.screenshotTimedOut'),
    )

    mode = 'oversize'
    await expect(driver.screenshot()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DriverError &&
        err.code === 'screenshot' &&
        err.message === t('devices.screenshotTooLarge'),
    )

    mode = 'network'
    await expect(driver.screenshot()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DriverError &&
        err.code === 'screenshot' &&
        err.message === t('devices.screenshotError') &&
        !err.message.includes('ECONNRESET'),
    )
    expect(logs.some((msg) => msg.includes('ECONNRESET'))).toBe(true)

    await driver.stop()
  })

  it('aborts remaining sibling image fetches when an earlier frame image fails', async () => {
    const child = createFakeProcess({ exitOnKill: true })
    const hanging = makeHangingFetch()
    let secondImageSignal: AbortSignal | undefined
    const chromeTwoImages = {
      ...VALID_CHROME,
      buttons: [
        {
          image: 'first-fail.png',
          frame: { x: 0, y: 100, width: 10, height: 40 },
          onTop: false,
        },
      ],
    }
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if (url.includes('/stream.avcc')) return hanging.fetch(input, init)
      if (url.endsWith('/api')) {
        return new Response(JSON.stringify({ chrome: chromeTwoImages }), { status: 200 })
      }
      if (url.includes('image=first-fail.png')) {
        return new Response(null, { status: 500 })
      }
      if (url.includes('image=frame.png')) {
        secondImageSignal = init?.signal ?? undefined
        return hanging.fetch(input, init)
      }
      return new Response(null, { status: 404 })
    })
    const driver = new IosSimulatorDriver('SIM-SIBLING', {}, () => undefined, {
      ...baseDeps({
        spawn: vi.fn(() => {
          queueMicrotask(() =>
            child.stdout.write('{"url":"http://127.0.0.1:45678","token":"tok"}\n'),
          )
          return child
        }),
        createWebSocket: vi.fn(() => makeFakeWebSocket()),
        fetch: fetchMock,
      }),
      frameTimeoutMs: 10_000,
    })

    await driver.start(createDriverEvents())
    expect(await withWatchdog(driver.frame(), 300)).toBeNull()
    expect(secondImageSignal).toBeDefined()
    expect(secondImageSignal?.aborted).toBe(true)

    await driver.stop()
  })

  it('times out a stalled frame read without poisoning cache, and succeeds once serve-sim recovers', async () => {
    const child = createFakeProcess({ exitOnKill: true })
    const hanging = makeHangingFetch()
    let failMode: 'hang-api' | 'hang-image' | 'ok' = 'hang-api'
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if (url.includes('/stream.avcc')) return hanging.fetch(input, init)
      if (url.endsWith('/api')) {
        if (failMode === 'hang-api') return hanging.fetch(input, init)
        return new Response(JSON.stringify({ chrome: VALID_CHROME }), { status: 200 })
      }
      if (url.includes('/grid/api/devicekit-chrome')) {
        if (failMode === 'hang-image') return hanging.fetch(input, init)
        return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 })
      }
      return new Response(null, { status: 404 })
    })
    const driver = new IosSimulatorDriver('SIM-FRAME', {}, () => undefined, {
      ...baseDeps({
        spawn: vi.fn(() => {
          queueMicrotask(() =>
            child.stdout.write('{"url":"http://127.0.0.1:45678","token":"tok"}\n'),
          )
          return child
        }),
        createWebSocket: vi.fn(() => makeFakeWebSocket()),
        fetch: fetchMock,
      }),
      frameTimeoutMs: 60,
    })

    // Calling frame() before start() must not cache null forever.
    expect(await driver.frame()).toBeNull()

    await driver.start(createDriverEvents())

    // 1. /api hangs -> times out to null and clears cache.
    expect(await withWatchdog(driver.frame(), 300)).toBeNull()

    // 2. /api succeeds, image fetch hangs -> times out to null and clears cache.
    failMode = 'hang-image'
    expect(await withWatchdog(driver.frame(), 300)).toBeNull()

    // 3. serve-sim recovers -> next frame() retries and returns the frame.
    failMode = 'ok'
    const loaded = await withWatchdog(driver.frame(), 300)
    expect(loaded).not.toBeNull()
    expect(loaded?.width).toBe(400)
    expect(loaded?.images).toHaveLength(1)

    await driver.stop()
  })

  it('aborts in-flight screenshot and frame requests immediately on stop()', async () => {
    const child = createFakeProcess({ exitOnKill: true })
    const hanging = makeHangingFetch()
    const driver = new IosSimulatorDriver('SIM-STOP', {}, () => undefined, {
      ...baseDeps({
        spawn: vi.fn(() => {
          queueMicrotask(() =>
            child.stdout.write('{"url":"http://127.0.0.1:45678","token":"tok"}\n'),
          )
          return child
        }),
        createWebSocket: vi.fn(() => makeFakeWebSocket()),
        fetch: hanging.fetch,
      }),
      screenshotTimeoutMs: 10_000,
      frameTimeoutMs: 10_000,
    })

    await driver.start(createDriverEvents())
    const shot = driver.screenshot()
    const frame = driver.frame()
    await Promise.resolve()

    await driver.stop()

    await expect(withWatchdog(shot, 300)).rejects.toSatisfy(
      (err: unknown) => err instanceof DriverError && err.code === 'stopped',
    )
    expect(await withWatchdog(frame, 300)).toBeNull()
  })
})

describe('IosSimulatorDriver repeated framing error bound (#11847)', () => {
  it('stops retrying and ends the stream after consecutive corrupt video frames', async () => {
    vi.useFakeTimers()
    try {
      const child = createFakeProcess({ exitOnKill: true })
      const logs: string[] = []
      let streamCalls = 0
      const oversized = new Uint8Array(4)
      new DataView(oversized.buffer).setUint32(0, MAX_FRAME_BYTES + 1, false)
      const fetchMock = vi.fn<typeof fetch>(async () => {
        streamCalls += 1
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(oversized)
              controller.close()
            },
          }),
          { status: 200 },
        )
      })
      const driver = new IosSimulatorDriver('SIM-BAD-FRAME', {}, (msg) => logs.push(msg), {
        ...baseDeps({
          spawn: vi.fn(() => {
            queueMicrotask(() =>
              child.stdout.write('{"url":"http://127.0.0.1:45678","token":"tok"}\n'),
            )
            return child
          }),
          createWebSocket: vi.fn(() => makeFakeWebSocket()),
          fetch: fetchMock,
        }),
      })
      const events = createDriverEvents()

      await driver.start(events)
      await vi.advanceTimersByTimeAsync(10_000)

      expect(events.ended).toHaveBeenCalledTimes(1)
      expect(events.ended).toHaveBeenCalledWith(t('devices.simulatorStopped', { code: 'protocol' }))
      expect(events.ended.mock.calls[0]?.[0]).not.toContain(String(MAX_FRAME_BYTES + 1))
      expect(logs.some((msg) => msg.includes(String(MAX_FRAME_BYTES + 1)))).toBe(true)
      const callsAtEnd = streamCalls
      expect(callsAtEnd).toBeLessThanOrEqual(5)

      // Advancing time further must not retry infinitely.
      await vi.advanceTimersByTimeAsync(10_000)
      expect(streamCalls).toBe(callsAtEnd)
      expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    } finally {
      vi.useRealTimers()
    }
  })

  it('resets the consecutive framing error counter when valid frames arrive', async () => {
    vi.useFakeTimers()
    try {
      const child = createFakeProcess({ exitOnKill: true })
      let streamCalls = 0
      const oversized = new Uint8Array(4)
      new DataView(oversized.buffer).setUint32(0, MAX_FRAME_BYTES + 1, false)
      const validFrame = encodeFrame(FRAME_TAG.keyframe, new Uint8Array([1, 2, 3]))
      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        streamCalls += 1
        if (streamCalls <= 4) {
          // Each stream sends a valid frame first, then a bad frame; resetting prevents premature end.
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(validFrame)
                controller.enqueue(oversized)
                controller.close()
              },
            }),
            { status: 200 },
          )
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          })
        })
      })
      const driver = new IosSimulatorDriver('SIM-RECOVER', {}, () => undefined, {
        ...baseDeps({
          spawn: vi.fn(() => {
            queueMicrotask(() =>
              child.stdout.write('{"url":"http://127.0.0.1:45678","token":"tok"}\n'),
            )
            return child
          }),
          createWebSocket: vi.fn(() => makeFakeWebSocket()),
          fetch: fetchMock,
        }),
      })
      const events = createDriverEvents()

      await driver.start(events)
      await vi.advanceTimersByTimeAsync(6_000)

      expect(events.ended).not.toHaveBeenCalled()
      expect(events.frame).toHaveBeenCalledTimes(4)
      await driver.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})
