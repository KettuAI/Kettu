/** The scroll position of the fanned queue and the animation moving it. */
export interface QueueScroll {
  target: number
  current: number
  /** The pending animation frame; 0 while nothing moves. */
  raf: number
}

/**
 * Pulls a scroll target past `max` back to it when items leave the queue. A running animation eases
 * to the new target by itself; returns true when nothing runs and the offset must be set to `max`.
 */
export function tightenQueueScroll(scroll: QueueScroll, max: number): boolean {
  if (scroll.target <= max) return false
  scroll.target = max
  if (scroll.raf) return false
  scroll.current = max
  return true
}

/** The latest queue action's error of the session the composer shows. */
export interface QueueError {
  sessionId: string
  message: string | null
}

/** Records an action's outcome, ignoring one that settles after its session was left. */
export function reportQueueError(
  shown: QueueError,
  sessionId: string,
  message: string | null,
): QueueError {
  if (shown.sessionId !== sessionId || shown.message === message) return shown
  return { sessionId, message }
}
