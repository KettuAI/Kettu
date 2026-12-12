export type HistoryNavDirection = 'back' | 'forward'
export type HistoryNavSource = 'mouse' | 'command'

/** Window (ms) within which paired DOM `mouseup` and native `swipe`/`app-command` events dedupe. */
export const HISTORY_NAV_DEDUPE_MS = 150

export interface HistoryNavDispatcher {
  trigger(direction: HistoryNavDirection, source: HistoryNavSource): boolean
  reset(): void
}

/**
 * Deduplicates paired history navigation events arriving from both DOM `mouseup` (button 3/4) and
 * main-process `swipe`/`app-command` IPC for the same physical side-button press, while preserving
 * rapid repeated clicks from the same source or opposite directions.
 */
export function createHistoryNavDispatcher(options: {
  back: () => void
  forward: () => void
  dedupeMs?: number
  now?: () => number
}): HistoryNavDispatcher {
  const dedupeMs = options.dedupeMs ?? HISTORY_NAV_DEDUPE_MS
  const now = options.now ?? (() => Date.now())
  let last: { direction: HistoryNavDirection; source: HistoryNavSource; at: number } | null = null

  return {
    trigger(direction, source) {
      const at = now()
      if (
        last !== null &&
        last.direction === direction &&
        last.source !== source &&
        at - last.at >= 0 &&
        at - last.at <= dedupeMs
      ) {
        last = null
        return false
      }
      last = { direction, source, at }
      if (direction === 'back') options.back()
      else options.forward()
      return true
    },
    reset() {
      last = null
    },
  }
}
