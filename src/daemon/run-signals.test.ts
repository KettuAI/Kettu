// Unit tests for foreground `kettu run` early signal registration, second-signal force exit,
// graceful SIGUSR2 handling, and bounded shutdown steps (#11857, #12385).

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as viteBuild } from 'vite'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  boundShutdownStep,
  DAEMON_SHUTDOWN_TIMEOUTS,
  FORCE_EXIT_DEBOUNCE_MS,
  runBoundedDaemonStop,
  type DaemonStopSteps,
  runWithShutdownSignals,
  SHUTDOWN_SIGNALS,
  signalExitCode,
  StartupInterruptedError,
} from './run-signals'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const describeUnix = describe.skipIf(process.platform === 'win32')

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
    expect(listenerCountsDuringStart).toEqual({
      SIGTERM: 1,
      SIGINT: 1,
      SIGHUP: 1,
      SIGUSR2: 1,
    })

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

  it('forces immediate non-zero exit only when SIGINT/SIGTERM arrives at least 1s after the first signal', async () => {
    const emitter = new EventEmitter()
    let clock = 10_000
    let stopEntered = false
    const forced: Array<{ signal: NodeJS.Signals; code: number }> = []

    const runPromise = runWithShutdownSignals({
      signals: emitter,
      now: () => clock,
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

    // Signals within the 1s debounce window must not force-exit.
    clock += FORCE_EXIT_DEBOUNCE_MS - 1
    emitter.emit('SIGINT')
    emitter.emit('SIGTERM')
    expect(forced).toEqual([])

    // SIGHUP never forces exit even well after the debounce window.
    clock += 5_000
    emitter.emit('SIGHUP')
    expect(forced).toEqual([])

    // A deliberate second SIGINT after 1s forces immediate non-zero exit.
    emitter.emit('SIGINT')
    const code = await runPromise
    expect(code).toBe(130)
    expect(forced).toEqual([{ signal: 'SIGINT', code: 130 }])
    for (const sig of SHUTDOWN_SIGNALS) {
      expect(emitter.listenerCount(sig)).toBe(0)
    }
  })

  it('ignores near-simultaneous duplicate signals and repeated SIGHUP so graceful stop finishes', async () => {
    const emitter = new EventEmitter()
    let clock = 50_000
    let finishStop!: () => void
    const forced: Array<{ signal: NodeJS.Signals; code: number }> = []
    const stoppedReasons: string[] = []

    const runPromise = runWithShutdownSignals({
      signals: emitter,
      now: () => clock,
      start: async () => ({
        stop: () =>
          new Promise<void>((resolve) => {
            finishStop = resolve
          }),
      }),
      onStopped: (reason) => stoppedReasons.push(reason),
      onStartError: () => 1,
      onStopError: () => {},
      onForceExit: (signal, code) => forced.push({ signal, code }),
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    emitter.emit('SIGHUP')
    await vi.waitFor(() => expect(finishStop).toBeDefined())

    // Duplicate SIGHUP immediately and 10s later, plus SIGINT within 1s, all stay graceful.
    clock += 50
    emitter.emit('SIGHUP')
    emitter.emit('SIGINT')
    clock += 10_000
    emitter.emit('SIGHUP')
    expect(forced).toEqual([])

    finishStop()
    expect(await runPromise).toBe(0)
    expect(forced).toEqual([])
    expect(stoppedReasons).toEqual(['received SIGHUP'])
  })

  it('forces immediate non-zero exit when a second SIGTERM arrives after 1s while startup rollback is stuck', async () => {
    const emitter = new EventEmitter()
    let clock = 20_000
    const forced: Array<{ signal: NodeJS.Signals; code: number }> = []

    const runPromise = runWithShutdownSignals({
      signals: emitter,
      now: () => clock,
      start: () => new Promise<{ stop(): Promise<void> }>(() => {}),
      onStartError: () => 1,
      onStopError: () => {},
      onForceExit: (signal, code) => forced.push({ signal, code }),
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    emitter.emit('SIGTERM')
    expect(forced).toEqual([])

    clock += 500
    emitter.emit('SIGTERM')
    expect(forced).toEqual([])

    clock += 500
    emitter.emit('SIGTERM')
    expect(await runPromise).toBe(143)
    expect(forced).toEqual([{ signal: 'SIGTERM', code: 143 }])
    expect(signalExitCode('SIGHUP')).toBe(129)
    expect(signalExitCode('SIGUSR2')).toBe(128 + (os.constants.signals.SIGUSR2 ?? 12))
    expect(new StartupInterruptedError('SIGHUP').signal).toBe('SIGHUP')
  })

  it('handles SIGUSR2 with graceful shutdown and keeps duplicate SIGUSR2 non-forcing', async () => {
    const emitter = new EventEmitter()
    let clock = 80_000
    let finishStop!: () => void
    const forced: Array<{ signal: NodeJS.Signals; code: number }> = []
    const stoppedReasons: string[] = []

    const runPromise = runWithShutdownSignals({
      signals: emitter,
      now: () => clock,
      start: async () => ({
        stop: () =>
          new Promise<void>((resolve) => {
            finishStop = resolve
          }),
      }),
      onStopped: (reason) => stoppedReasons.push(reason),
      onStartError: () => 1,
      onStopError: () => {},
      onForceExit: (signal, code) => forced.push({ signal, code }),
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    emitter.emit('SIGUSR2')
    await vi.waitFor(() => expect(finishStop).toBeDefined())

    clock += 10_000
    emitter.emit('SIGUSR2')
    expect(forced).toEqual([])

    finishStop()
    expect(await runPromise).toBe(0)
    expect(forced).toEqual([])
    expect(stoppedReasons).toEqual(['received SIGUSR2'])
    for (const sig of SHUTDOWN_SIGNALS) {
      expect(emitter.listenerCount(sig)).toBe(0)
    }
  })

  it('aborts startup cleanly when SIGUSR2 arrives mid-startup', async () => {
    const emitter = new EventEmitter()
    const stoppedReasons: string[] = []

    const runPromise = runWithShutdownSignals({
      signals: emitter,
      start: async (signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        throw signal.reason
      },
      onStopped: (reason) => stoppedReasons.push(reason),
      onStartError: () => 1,
      onStopError: () => {},
      onForceExit: () => {},
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    emitter.emit('SIGUSR2')

    expect(await runPromise).toBe(0)
    expect(stoppedReasons).toEqual(['received SIGUSR2'])
  })
})

describeUnix('runWithShutdownSignals real POSIX signal handling', () => {
  let workDir = ''
  let bundleFile = ''

  beforeAll(async () => {
    workDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-run-signals-'))
    const entryFile = path.join(workDir, 'runner.ts')
    const buildDir = path.join(workDir, 'dist')
    await writeFile(
      entryFile,
      `
import inspector from 'node:inspector'
import { blockInspectorSignal } from ${JSON.stringify(path.join(repoRoot, 'src/shared/log/debug-inspector.ts'))}
import { runWithShutdownSignals } from ${JSON.stringify(path.join(repoRoot, 'src/daemon/run-signals.ts'))}

let sigusr1Hits = 0
let stopCalls = 0
const stopped: string[] = []
const keepAlive = setInterval(() => {}, 1000)

blockInspectorSignal({
  onSignal: () => {
    sigusr1Hits++
    process.stdout.write(JSON.stringify({ event: 'sigusr1', url: inspector.url() ?? null }) + '\\n')
  },
})

void runWithShutdownSignals({
  start: async () => ({
    stop: async () => {
      stopCalls++
      clearInterval(keepAlive)
    },
  }),
  onStarted: () => {
    process.stdout.write('STARTED\\n')
  },
  onStopped: (reason) => {
    stopped.push(reason)
  },
  onStartError: () => 1,
  onStopError: () => {},
  onForceExit: (_signal, code) => process.exit(code),
}).then((code) => {
  process.stdout.write(
    JSON.stringify({
      event: 'exit',
      code,
      sigusr1Hits,
      stopCalls,
      stopped,
      url: inspector.url() ?? null,
    }) + '\\n',
  )
  process.exit(code)
})
`,
      'utf8',
    )

    await viteBuild({
      configFile: false,
      logLevel: 'silent',
      resolve: {
        alias: [{ find: '@shared', replacement: path.join(repoRoot, 'src/shared') }],
      },
      ssr: { noExternal: true },
      build: {
        outDir: buildDir,
        emptyOutDir: true,
        ssr: entryFile,
        rollupOptions: {
          output: { entryFileNames: 'runner.mjs', format: 'es' },
        },
      },
    })
    bundleFile = path.join(buildDir, 'runner.mjs')
  }, 20_000)

  afterAll(async () => {
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  })

  it('keeps the process alive without inspector on SIGUSR1 and exits gracefully on SIGUSR2', async () => {
    const child = spawn(process.execPath, [bundleFile], {
      env: { PATH: process.env.PATH ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    let resolveStarted!: () => void
    let resolveSigusr1!: () => void
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve
    })
    const sawSigusr1 = new Promise<void>((resolve) => {
      resolveSigusr1 = resolve
    })
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      if (stdout.includes('STARTED\n')) resolveStarted()
      if (stdout.includes('"event":"sigusr1"')) resolveSigusr1()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })

    try {
      await started
      process.kill(child.pid!, 'SIGUSR1')
      await sawSigusr1
      expect(child.exitCode).toBeNull()
      expect(child.signalCode).toBeNull()

      process.kill(child.pid!, 'SIGUSR2')
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => child.once('exit', (code, signal) => resolve({ code, signal })),
      )

      expect(exit).toEqual({ code: 0, signal: null })
      expect(stderr).not.toContain('Debugger listening')
      const lines = stdout.trim().split('\n')
      const summary = JSON.parse(lines.at(-1)!) as {
        event: string
        code: number
        sigusr1Hits: number
        stopCalls: number
        stopped: string[]
        url: string | null
      }
      expect(summary).toEqual({
        event: 'exit',
        code: 0,
        sigusr1Hits: 1,
        stopCalls: 1,
        stopped: ['received SIGUSR2'],
        url: null,
      })
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  })
})

describe('runBoundedDaemonStop', () => {
  function fixture() {
    const events: string[] = []
    const warn = vi.fn()
    const steps = {
      flushConfigSync: vi.fn(async () => {}),
      stopSyncAndAccount: vi.fn(),
      stopRelayEnv: vi.fn(async () => {}),
      flushAccount: vi.fn(async () => {}),
      disposeNativePlugins: vi.fn(async () => {}),
      stopHosts: vi.fn(async () => {
        events.push('hosts')
      }),
      flushStores: vi.fn(async () => {
        events.push('stores')
      }),
      releaseControl: vi.fn(async () => {
        events.push('control')
      }),
    } satisfies DaemonStopSteps
    const stop = () => runBoundedDaemonStop(steps, DAEMON_SHUTDOWN_TIMEOUTS, { warn })
    return { steps, stop, events, warn }
  }

  it.each(['flushConfigSync', 'stopSyncAndAccount'] as const)(
    'continues after %s fails and preserves the original error',
    async (step) => {
      const { steps, stop, events, warn } = fixture()
      const failure = new Error('sync failed')
      if (step === 'flushConfigSync') steps.flushConfigSync.mockRejectedValue(failure)
      else
        steps.stopSyncAndAccount.mockImplementation(() => {
          throw failure
        })

      await expect(stop()).rejects.toBe(failure)
      for (const fn of Object.values(steps)) expect(fn).toHaveBeenCalledOnce()
      expect(events).toEqual(['hosts', 'stores', 'control'])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('sync failed'))
    },
  )

  it('waits for the hosts before flushing stores even if a parallel step rejects', async () => {
    vi.useFakeTimers()
    const { steps, stop, events } = fixture()
    const failure = new Error('account failed')
    steps.flushAccount.mockRejectedValue(failure)
    steps.stopHosts.mockImplementation(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 100))
      events.push('hosts')
    })
    const done = stop().catch((error: unknown) => {
      events.push('rejected')
      return error
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(events).toEqual([])
    await vi.advanceTimersByTimeAsync(50)
    expect(await done).toBe(failure)
    expect(events).toEqual(['hosts', 'stores', 'control', 'rejected'])
  })

  it('flushes stores and releases control after a host timeout without rejecting', async () => {
    vi.useFakeTimers()
    const { steps, stop, events, warn } = fixture()
    steps.stopHosts.mockImplementation(() => new Promise<void>(() => {}))
    const done = stop()
    await vi.advanceTimersByTimeAsync(DAEMON_SHUTDOWN_TIMEOUTS.hostsStopMs)
    await expect(done).resolves.toBeUndefined()
    expect(events).toEqual(['stores', 'control'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"hosts" timed out'))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports multiple failures together after attempting control release', async () => {
    const { steps, stop, warn } = fixture()
    const stores = new Error('stores failed')
    const control = new Error('control failed')
    steps.flushStores.mockRejectedValue(stores)
    steps.releaseControl.mockRejectedValue(control)
    await expect(stop()).rejects.toMatchObject({ errors: [stores, control] })
    expect(warn).toHaveBeenCalledTimes(2)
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
