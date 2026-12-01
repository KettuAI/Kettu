/**
 * Duration after closing a narrow drawer or switching sessions during which composer Stop button
 * taps are ignored to prevent drawer-dismiss tap-through from cancelling a running turn.
 */
export const STOP_GUARD_MS = 400

let guardedUntil = 0

/** Arms a short accidental-tap guard for the composer Stop button. */
export function armStopGuard(durationMs = STOP_GUARD_MS, now = performance.now()): void {
  const until = now + durationMs
  if (until > guardedUntil) guardedUntil = until
}

/** Whether a Stop button click should be ignored to prevent accidental tap-through. */
export function isStopGuarded(now = performance.now()): boolean {
  return now < guardedUntil
}

/** Clears the guard window (intended for tests). */
export function resetStopGuard(): void {
  guardedUntil = 0
}
