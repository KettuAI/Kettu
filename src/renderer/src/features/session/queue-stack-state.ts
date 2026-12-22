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
  /** The queue it was shown over, as `queueShape` names it. */
  shape: string
  message: string | null
}

/** Names a queue by its length and first message, whose change makes an earlier error stale. */
export function queueShape(queue: readonly { id: string }[]): string {
  return `${queue.length}:${queue[0]?.id ?? ''}`
}

/** The error to go on showing: none once the session, the queue's length or its front changed. */
export function currentQueueError(shown: QueueError, sessionId: string, shape: string): QueueError {
  if (shown.sessionId === sessionId && (shown.message === null || shown.shape === shape)) {
    return shown
  }
  return { sessionId, shape, message: null }
}

/** Records an action's outcome, ignoring one that settles after its session was left. */
export function reportQueueError(
  shown: QueueError,
  sessionId: string,
  shape: string,
  message: string | null,
): QueueError {
  if (shown.sessionId !== sessionId) return shown
  if (shown.message === message && (message === null || shown.shape === shape)) return shown
  return { sessionId, shape, message }
}
