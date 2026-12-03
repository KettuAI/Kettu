// Watches for forward jumps in the wall clock, as happen when a VM or computer resumes from
// suspend without sending the process an OS resume event: monotonic timers pause during suspend,
// so comparing elapsed wall-clock time against the polling interval reveals the jump.

/** How often the wall clock is sampled; a resume is noticed at most this late. */
export const CLOCK_JUMP_POLL_MS = 15_000
/** Forward drift beyond the polling interval that counts as a suspend/resume jump. */
export const CLOCK_JUMP_THRESHOLD_MS = 30_000

export interface ClockJumpOptions {
  pollMs?: number
  thresholdMs?: number
  now?: () => number
}

export interface ClockJumpWatcher {
  /** Resets the baseline to the current wall clock, e.g. after an OS resume event already ran. */
  reset(): void
  /** Stops polling. */
  stop(): void
}

/**
 * Calls `onJump` with the unexpected forward drift (ms) whenever the wall clock advances past
 * `pollMs + thresholdMs` between ticks.
 */
export function watchClockJump(
  onJump: (jumpMs: number) => void,
  options: ClockJumpOptions = {},
): ClockJumpWatcher {
  const pollMs = options.pollMs ?? CLOCK_JUMP_POLL_MS
  const thresholdMs = options.thresholdMs ?? CLOCK_JUMP_THRESHOLD_MS
  const now = options.now ?? Date.now
  let last = now()
  const timer = setInterval(() => {
    const current = now()
    const drift = current - last - pollMs
    last = current
    if (drift >= thresholdMs) onJump(drift)
  }, pollMs)
  timer.unref?.()
  return {
    reset: () => {
      last = now()
    },
    stop: () => clearInterval(timer),
  }
}
