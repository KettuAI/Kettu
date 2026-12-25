// Unit tests for foreground `kettu run` early signal registration, second-signal force exit, and
// bounded shutdown steps (#11857).

import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  boundShutdownStep,
  runWithShutdownSignals,
  SHUTDOWN_SIGNALS,
  signalExitCode,
  StartupInterruptedError,
} from './run-signals'

afterEach(() => {
  vi.useRealTimers()
})

describe('runWithShutdownSignals', () => {
  it('installs signal handlers before startup begins and removes them on exit', async () => {
    const emitter = new EventEmitter()
    const listenerCountsDuringStart: Record<string, number> = {}
    let stopped = false

    const runPromise = runWithShutdownSignals({
      signals: emitter,
      start: async () => {
        for (const sig of SHUTDOWN_SIGNALS) {
          listenerCountsDuringStart[sig] = emitter.listenerCount(sig)
        }
        return {
          stop: async () => {
            stopped = true
          },
        }
      },
      onStartError: () => 1,
      onStopError: () => {},
      onForceExit: () => {},
    })

    await vi.waitFor(() => expect(listenerCountsDuringStart.SIGTERM).toBe(1))
    expect(listenerCountsDuringStart).toEqual({ SIGTERM: 1, SIGINT: 1, SIGHUP: 1 })

    emitter.emit('SIGTERM')
    expect(await runPromise).toBe(0)
    expect(stopped).toBe(true)
    for (const sig of SHUTDOWN_SIGNALS) {
      expect(emitter.listenerCount(sig)).toBe(0)
    }
  })

  it('aborts startup cleanly via StartupInterruptedError when signaled mid-startup', async () => {
    const emitter = new EventEmitter()
    let rolledBack = false
    const startedCalls: number[] = []
    const stoppedReasons: string[] = []
    const startErrors: unknown[] = []

    const runPromise = runWithShutdownSignals({
      signals: emitter,
      start: async (signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        rolledBack = true
        throw signal.reason
      },
      onStarted: () => startedCalls.push(1),
      onStopped: (reason) => stoppedReasons.push(reason),
      onStartError: (error) => {
        startErrors.push(error)
        return 1
      },
      onStopError: () => {},
      onForceExit: () => {},
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    emitter.emit('SIGTERM')

    expect(await runPromise).toBe(0)
    expect(rolledBack).toBe(true)
    expect(startedCalls).toEqual([])
    expect(startErrors).toEqual([])
    expect(stoppedReasons).toEqual(['received SIGTERM'])
  })

  it('stops a daemon immediately if a signal arrived just before start() resolved', async () => {
    const emitter = new EventEmitter()
    let finishStart!: () => void
    let stopCalled = false
    const startedCalls: number[] = []
    const stoppedReasons: string[] = []

    const runPromise = runWithShutdownSignals({
      signals: emitter,
      start: async () => {
        await new Promise<void>((resolve) => {
          finishStart = resolve
        })
        return {
          stop: async () => {
            stopCalled = true
          },
        }
      },
      onStarted: () => startedCalls.push(1),
      onStopped: (reason) => stoppedReasons.push(reason),
      onStartError: () => 1,
      onStopError: () => {},
      onForceExit: () => {},
    })

    await vi.waitFor(() => expect(finishStart).toBeDefined())
    emitter.emit('SIGINT')
    finishStart()

    expect(await runPromise).toBe(0)
    expect(startedCalls).toEqual([])
    expect(stopCalled).toBe(true)
    expect(stoppedReasons).toEqual(['received SIGINT'])
  })

  it('forces immediate non-zero exit when a second signal arrives during a wedged stop()', async () => {
    const emitter = new EventEmitter()
    let stopEntered = false
    const forced: Array<{ signal: NodeJS.Signals; code: number }> = []

    const runPromise = runWithShutdownSignals({
      signals: emitter,
      start: async () => ({
        stop: () => {
          stopEntered = true
          // Never resolves to simulate a hung shutdown.
          return new Promise<void>(() => {})
        },
      }),
      onStartError: () => 1,
      onStopError: () => {},
      onForceExit: (signal, code) => forced.push({ signal, code }),
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    emitter.emit('SIGINT')
    await vi.waitFor(() => expect(stopEntered).toBe(true))
    expect(forced).toEqual([])

    emitter.emit('SIGINT')
    const code = await runPromise
    expect(code).toBe(130)
    expect(forced).toEqual([{ signal: 'SIGINT', code: 130 }])
    for (const sig of SHUTDOWN_SIGNALS) {
      expect(emitter.listenerCount(sig)).toBe(0)
    }
  })

  it('forces immediate non-zero exit when a second signal arrives while startup rollback is stuck', async () => {
    const emitter = new EventEmitter()
    const forced: Array<{ signal: NodeJS.Signals; code: number }> = []

    const runPromise = runWithShutdownSignals({
      signals: emitter,
      start: () => new Promise<{ stop(): Promise<void> }>(() => {}),
      onStartError: () => 1,
      onStopError: () => {},
      onForceExit: (signal, code) => forced.push({ signal, code }),
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    emitter.emit('SIGTERM')
    expect(forced).toEqual([])

    emitter.emit('SIGTERM')
    expect(await runPromise).toBe(143)
    expect(forced).toEqual([{ signal: 'SIGTERM', code: 143 }])
    expect(signalExitCode('SIGHUP')).toBe(129)
    expect(new StartupInterruptedError('SIGHUP').signal).toBe('SIGHUP')
  })
})

describe('boundShutdownStep', () => {
  it('bounds a hanging step, logs a warning, and ignores a late rejection', async () => {
    vi.useFakeTimers()
    const warnings: string[] = []
    let rejectLate!: (error: Error) => void

    const stepPromise = boundShutdownStep(
      'slow-step',
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectLate = reject
        }),
      200,
      { warn: (message) => warnings.push(message) },
    )

    await vi.advanceTimersByTimeAsync(200)
    expect(await stepPromise).toEqual({ timedOut: true })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('slow-step')
    expect(vi.getTimerCount()).toBe(0)

    // Rejecting after timeout must not cause an unhandled rejection.
    rejectLate(new Error('late failure'))
    await Promise.resolve()
  })

  it('clears the timer and preserves results and pre-timeout errors', async () => {
    vi.useFakeTimers()
    const warnings: string[] = []

    const ok = await boundShutdownStep('fast', async () => 42, 500, {
      warn: (message) => warnings.push(message),
    })
    expect(ok).toEqual({ timedOut: false, value: 42 })
    expect(warnings).toEqual([])
    expect(vi.getTimerCount()).toBe(0)

    await expect(
      boundShutdownStep(
        'failing',
        async () => {
          throw new Error('flush failed')
        },
        500,
        { warn: (message) => warnings.push(message) },
      ),
    ).rejects.toThrow('flush failed')
    expect(vi.getTimerCount()).toBe(0)
  })
})
