// Idle memory reclamation for the desktop main process.

import { exposeGc } from '@shared/expose-gc'

/** Hard ceiling for a single manual GC pause; exceeding it disables further idle GC. */
export const MAX_IDLE_GC_PAUSE_MS = 100

/** Delay after deferred startup begins before running the one-shot post-startup main GC. */
export const MAIN_STARTUP_GC_DELAY_MS = 15_000

const EXPOSE_GC_TOKEN = /(?:^|\s)--expose[-_]gc(?=$|\s)/

export interface CommandLineSwitches {
  getSwitchValue(name: string): string
  appendSwitch(name: string, value?: string): void
}

/**
 * Adds `--expose-gc` to Chromium's `js-flags` switch while preserving any flags already set.
 */
export function enableMainExposeGcSwitch(commandLine: CommandLineSwitches): void {
  const existing = commandLine.getSwitchValue('js-flags').trim()
  if (EXPOSE_GC_TOKEN.test(existing)) return
  commandLine.appendSwitch('js-flags', existing ? `${existing} --expose-gc` : '--expose-gc')
}

/** V8's `gc()` in this process, also when it started before `--js-flags` applied. */
export function resolveMainGc(): (() => void) | null {
  exposeGc()
  return typeof globalThis.gc === 'function' ? () => globalThis.gc!() : null
}

export interface MainStartupGcOptions {
  delayMs?: number
  maxPauseMs?: number
  gc?: (() => void) | null
  now?: () => number
  log?: { info(message: string): void; warn(message: string): void }
}

export interface MainStartupGcHandle {
  cancel(): void
  readonly ran: boolean
  readonly disabled: boolean
  readonly lastPauseMs: number | null
}

/**
 * Schedules a single guarded GC pass once the main process enters steady state after startup.
 */
export function scheduleMainStartupGc(options: MainStartupGcOptions = {}): MainStartupGcHandle {
  const delayMs = options.delayMs ?? MAIN_STARTUP_GC_DELAY_MS
  const maxPauseMs = options.maxPauseMs ?? MAX_IDLE_GC_PAUSE_MS
  const now = options.now ?? (() => performance.now())
  let timer: ReturnType<typeof setTimeout> | null = null
  let ran = false
  let disabled = false
  let lastPauseMs: number | null = null

  const run = (): void => {
    timer = null
    if (ran || disabled) return
    const gc = options.gc === undefined ? resolveMainGc() : options.gc
    if (!gc) return
    ran = true
    const started = now()
    try {
      gc()
    } catch (error) {
      disabled = true
      options.log?.warn(`Main process startup GC failed: ${(error as Error).message}`)
      return
    }
    const elapsed = Math.max(0, now() - started)
    lastPauseMs = elapsed
    if (elapsed > maxPauseMs) {
      disabled = true
      options.log?.warn(
        `Main process startup GC paused for ${Math.round(elapsed)} ms (>${maxPauseMs} ms); disabling idle GC`,
      )
    } else {
      options.log?.info(`Main process startup GC finished in ${Math.round(elapsed)} ms`)
    }
  }

  timer = setTimeout(run, Math.max(0, delayMs))
  timer.unref?.()

  return {
    cancel() {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    },
    get ran() {
      return ran
    },
    get disabled() {
      return disabled
    },
    get lastPauseMs() {
      return lastPauseMs
    },
  }
}
