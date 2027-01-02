import { afterLaunch } from '@renderer/lib/launch-shown'

/** Default delay before background work starts after the first frame paints. */
export const POST_PAINT_IDLE_DELAY_MS = 250

/** Timeout cap passed to `requestIdleCallback` once the post-paint delay elapses. */
const IDLE_CALLBACK_TIMEOUT_MS = 200

/**
 * Schedules `run` after the current frame paints and an idle window elapses so non-critical
 * background refreshes (such as project file index hydration on session switch) do not compete
 * with first-frame rendering. At launch the first frames are empty, so it counts from the one that
 * has what the launch shows. Returns a cancel callback that aborts any pending frame, timer, or
 * idle callback when the caller unmounts or hides first.
 */
export function scheduleAfterPaintIdle(
  run: () => void,
  delayMs = POST_PAINT_IDLE_DELAY_MS,
): () => void {
  let cancelled = false
  let frameId: number | null = null
  let timerId: ReturnType<typeof setTimeout> | null = null
  let idleId: number | null = null

  const execute = () => {
    timerId = null
    idleId = null
    if (cancelled) return
    run()
  }

  const scheduleIdle = () => {
    timerId = null
    if (cancelled) return
    if (typeof requestIdleCallback === 'function') {
      idleId = requestIdleCallback(execute, { timeout: IDLE_CALLBACK_TIMEOUT_MS })
      return
    }
    execute()
  }

  const scheduleDelay = () => {
    frameId = null
    if (cancelled) return
    timerId = setTimeout(scheduleIdle, delayMs)
  }

  const stopWaiting = afterLaunch(() => {
    if (typeof requestAnimationFrame === 'function') {
      frameId = requestAnimationFrame(scheduleDelay)
    } else {
      scheduleDelay()
    }
  })

  return () => {
    cancelled = true
    stopWaiting()
    if (frameId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frameId)
      frameId = null
    }
    if (timerId !== null) {
      clearTimeout(timerId)
      timerId = null
    }
    if (idleId !== null && typeof cancelIdleCallback === 'function') {
      cancelIdleCallback(idleId)
      idleId = null
    }
  }
}
