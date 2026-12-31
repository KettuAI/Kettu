// Signal lifecycle and bounded shutdown helpers for foreground `kettu run`.

import os from 'node:os'
import type { Logger } from '../main/log'

// Include SIGUSR2 so POSIX's default disposition cannot kill the daemon abruptly without bounded
// teardown and shutdown logs. SIGUSR1 is blocked separately in `debug-inspector.ts` so Node.js
// cannot open an unauthenticated inspector outside `--debug`.
export const SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] = [
  'SIGTERM',
  'SIGINT',
  'SIGHUP',
  'SIGUSR2',
]

/** Window after the first shutdown signal during which duplicate signals do not force exit. */
export const FORCE_EXIT_DEBOUNCE_MS = 1_000

/** Non-zero conventional exit code for a forced signal termination (128 + signal number). */
export function signalExitCode(signal: NodeJS.Signals): number {
  switch (signal) {
    case 'SIGHUP':
      return 129
    case 'SIGINT':
      return 130
    case 'SIGTERM':
      return 143
    case 'SIGUSR2':
      return 128 + (os.constants.signals.SIGUSR2 ?? 12)
    default:
      return 1
  }
}

/** Thrown when a shutdown signal arrives while `startDaemon` is still starting up. */
export class StartupInterruptedError extends Error {
  constructor(readonly signal: NodeJS.Signals) {
    super(`Startup interrupted by ${signal}`)
    this.name = 'StartupInterruptedError'
  }
}

export interface DaemonShutdownTimeouts {
  configSyncFlushMs: number
  relayEnvStopMs: number
  accountFlushMs: number
  nativePluginsDisposeMs: number
  hostsStopMs: number
  storesFlushMs: number
  releaseControlMs: number
  rollbackStepMs: number
}

export const DAEMON_SHUTDOWN_TIMEOUTS: Readonly<DaemonShutdownTimeouts> = {
  configSyncFlushMs: 5_000,
  relayEnvStopMs: 5_000,
  accountFlushMs: 15_000,
  nativePluginsDisposeMs: 10_000,
  hostsStopMs: 30_000,
  storesFlushMs: 5_000,
  releaseControlMs: 5_000,
  rollbackStepMs: 5_000,
}

export function throwIfStartupAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return
  throw signal.reason instanceof Error ? signal.reason : new StartupInterruptedError('SIGTERM')
}

export interface DaemonStopSteps {
  flushConfigSync?: () => Promise<void>
  stopSyncAndAccount(): void
  stopRelayEnv?: () => Promise<void>
  flushAccount?: () => Promise<void>
  disposeNativePlugins(): Promise<void>
  stopHosts(): Promise<void>
  flushStores(): Promise<void>
  releaseControl(): Promise<void>
}

/** Runs the daemon's ordered shutdown sequence with a wall-clock limit on every async step. */
export async function runBoundedDaemonStop(
  steps: DaemonStopSteps,
  timeouts: DaemonShutdownTimeouts,
  log: Pick<Logger, 'warn'>,
): Promise<void> {
  const failures: unknown[] = []
  const recordFailure = (name: string, error: unknown): void => {
    failures.push(error)
    log.warn(
      `Shutdown step "${name}" failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const run = async (
    name: string,
    work: (() => Promise<void>) | undefined,
    timeoutMs: number,
  ): Promise<void> => {
    if (!work) return
    try {
      await boundShutdownStep(name, work, timeoutMs, log)
    } catch (error) {
      recordFailure(name, error)
    }
  }

  await run('config-sync', steps.flushConfigSync, timeouts.configSyncFlushMs)
  try {
    steps.stopSyncAndAccount()
  } catch (error) {
    recordFailure('sync-and-account', error)
  }
  // Each step captures its own failure so stores and control wait for every bounded stop.
  await Promise.all([
    run('relay-env', steps.stopRelayEnv, timeouts.relayEnvStopMs),
    run('account', steps.flushAccount, timeouts.accountFlushMs),
    run('native-plugins', steps.disposeNativePlugins, timeouts.nativePluginsDisposeMs),
    run('hosts', steps.stopHosts, timeouts.hostsStopMs),
  ])
  await run('stores', steps.flushStores, timeouts.storesFlushMs)
  await run('control-socket', steps.releaseControl, timeouts.releaseControlMs)

  if (failures.length === 1) throw failures[0]
  if (failures.length > 1)
    throw new AggregateError(failures, 'Multiple daemon shutdown steps failed')
}

export interface StartupRollbackSteps {
  syncStops: ReadonlyArray<[name: string, stop: () => void]>
  serviceStops: ReadonlyArray<[name: string, fn: (() => Promise<void>) | undefined]>
  storeFlushes: ReadonlyArray<[name: string, fn: (() => Promise<void>) | undefined]>
  releaseControl: () => Promise<void>
}

/** Runs startup rollback in order with a bounded timeout per async cleanup step. */
export async function runBoundedStartupRollback(
  steps: StartupRollbackSteps,
  stepTimeoutMs: number,
  log: Pick<Logger, 'warn'>,
): Promise<void> {
  const errorText = (error: unknown): string =>
    error instanceof Error ? error.message : String(error)
  for (const [name, stop] of steps.syncStops) {
    try {
      stop()
    } catch (error) {
      log.warn(`Could not stop ${name} during startup rollback: ${errorText(error)}`)
    }
  }
  const settleQuietly = async (
    name: string,
    fn: (() => Promise<void>) | undefined,
  ): Promise<void> => {
    if (!fn) return
    try {
      await boundShutdownStep(`rollback:${name}`, fn, stepTimeoutMs, log)
    } catch (error) {
      log.warn(`Could not clean up ${name} during startup rollback: ${errorText(error)}`)
    }
  }
  await Promise.all(steps.serviceStops.map(([name, fn]) => settleQuietly(name, fn)))
  await Promise.all(steps.storeFlushes.map(([name, fn]) => settleQuietly(name, fn)))
  await settleQuietly('control socket', steps.releaseControl)
}

/**
 * Runs a single shutdown step with a wall-clock timeout. Preserves errors that occur before the
 * timeout, logs and returns `{ timedOut: true }` when the step hangs, and suppresses any late
 * rejection from an abandoned step.
 */
export async function boundShutdownStep<T>(
  name: string,
  work: () => Promise<T>,
  timeoutMs: number,
  log: Pick<Logger, 'warn'>,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  let timedOut = false
  let timer: NodeJS.Timeout | undefined
  const task = Promise.resolve().then(work)
  const settled = task.then(
    (value) => ({ timedOut: false as const, value }),
    (error: unknown) => {
      if (timedOut) return { timedOut: true as const }
      throw error
    },
  )
  try {
    return await Promise.race([
      settled,
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          log.warn(`Shutdown step "${name}" timed out after ${timeoutMs} ms; continuing`)
          resolve({ timedOut: true })
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface SignalTarget {
  on(signal: NodeJS.Signals, listener: () => void): unknown
  off(signal: NodeJS.Signals, listener: () => void): unknown
}

export interface RunWithShutdownSignalsOptions<D extends { stop(): Promise<void> }> {
  signals?: SignalTarget
  /** Clock function for deterministic debounce tests. */
  now?: () => number
  /** Window after the first signal in which duplicate signals are ignored (default 1 s). */
  forceExitDebounceMs?: number
  /** Starts the daemon; receives an AbortSignal that fires if a shutdown signal arrives early. */
  start(signal: AbortSignal): Promise<D>
  /** Runs once startup finishes cleanly without an early shutdown signal. */
  onStarted?(daemon: D): void
  /** Runs after a graceful shutdown (during startup or after running). */
  onStopped?(reason: string): void
  /** Handles an unexpected startup error; returns the process exit code (or rethrows). */
  onStartError(error: unknown): number
  /** Handles an error thrown while stopping a started daemon. */
  onStopError(error: unknown): void
  /** Called immediately when a second signal arrives while shutting down or aborting startup. */
  onForceExit(signal: NodeJS.Signals, code: number): void
}

/**
 * Installs SIGTERM/SIGINT/SIGHUP/SIGUSR2 handlers before daemon startup begins. The first signal
 * triggers graceful teardown (rolling back partial startup or calling `daemon.stop()`); a second
 * SIGINT/SIGTERM after the debounce window forces immediate non-zero exit so a wedged shutdown
 * never traps the terminal.
 */
export async function runWithShutdownSignals<D extends { stop(): Promise<void> }>(
  options: RunWithShutdownSignalsOptions<D>,
): Promise<number> {
  const target = options.signals ?? process
  const now = options.now ?? Date.now
  const debounceMs = options.forceExitDebounceMs ?? FORCE_EXIT_DEBOUNCE_MS
  const abortController = new AbortController()
  let firstSignal: NodeJS.Signals | null = null
  let firstSignalAt = 0
  let forcedCode: number | null = null
  let notifyFirstSignal: ((signal: NodeJS.Signals) => void) | null = null
  let resolveForced: ((code: number) => void) | null = null
  const forcedExit = new Promise<number>((resolve) => {
    resolveForced = resolve
  })

  const listeners = new Map<NodeJS.Signals, () => void>()
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (firstSignal !== null) {
      if (forcedCode !== null) return
      // Terminal teardown, wrapper scripts, and operator signals may deliver repeated SIGHUP or
      // SIGUSR2 bursts; never force-exit on them or on signals arriving within the debounce window.
      if (signal === 'SIGHUP' || signal === 'SIGUSR2') return
      if (now() - firstSignalAt < debounceMs) return
      const code = signalExitCode(signal)
      forcedCode = code
      options.onForceExit(signal, code)
      resolveForced?.(code)
      return
    }
    firstSignal = signal
    firstSignalAt = now()
    abortController.abort(new StartupInterruptedError(signal))
    notifyFirstSignal?.(signal)
  }

  for (const signal of SHUTDOWN_SIGNALS) {
    const fn = (): void => handleSignal(signal)
    listeners.set(signal, fn)
    target.on(signal, fn)
  }

  try {
    let daemon: D
    try {
      const startRace = await Promise.race([
        options.start(abortController.signal).then(
          (value) => ({ kind: 'started' as const, daemon: value }),
          (error: unknown) => ({ kind: 'error' as const, error }),
        ),
        forcedExit.then((code) => ({ kind: 'forced' as const, code })),
      ])
      if (startRace.kind === 'forced') return startRace.code
      if (startRace.kind === 'error') {
        if (startRace.error instanceof StartupInterruptedError) {
          options.onStopped?.(`received ${startRace.error.signal}`)
          return 0
        }
        return options.onStartError(startRace.error)
      }
      daemon = startRace.daemon
    } catch (error) {
      if (error instanceof StartupInterruptedError) {
        options.onStopped?.(`received ${error.signal}`)
        return 0
      }
      return options.onStartError(error)
    }

    if (forcedCode !== null) return forcedCode

    let stopSignal: NodeJS.Signals
    if (firstSignal !== null) {
      stopSignal = firstSignal
    } else {
      options.onStarted?.(daemon)
      if (forcedCode !== null) return forcedCode
      stopSignal =
        firstSignal ??
        (await new Promise<NodeJS.Signals>((resolve) => {
          notifyFirstSignal = resolve
        }))
    }

    if (forcedCode !== null) return forcedCode

    const stopRace = await Promise.race([
      daemon.stop().then(
        () => ({ kind: 'stopped' as const }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      ),
      forcedExit.then((code) => ({ kind: 'forced' as const, code })),
    ])
    if (stopRace.kind === 'forced') return stopRace.code
    if (stopRace.kind === 'error') {
      options.onStopError(stopRace.error)
      return 1
    }
    options.onStopped?.(`received ${stopSignal}`)
    return 0
  } finally {
    for (const [signal, fn] of listeners) target.off(signal, fn)
  }
}
