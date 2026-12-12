export type HistoryDirection = 'back' | 'forward'

export interface WindowNavigationTarget {
  isDestroyed(): boolean
  on(event: 'swipe', listener: (event: unknown, direction: string) => void): unknown
  on(event: 'app-command', listener: (event: unknown, command: string) => void): unknown
  off(event: 'swipe', listener: (event: unknown, direction: string) => void): unknown
  off(event: 'app-command', listener: (event: unknown, command: string) => void): unknown
}

/** Maps a macOS BrowserWindow `swipe` direction to history navigation (`left` = back, `right` = forward). */
export function historyDirectionFromSwipe(direction: string): HistoryDirection | null {
  if (direction === 'left') return 'back'
  if (direction === 'right') return 'forward'
  return null
}

/** Maps an Electron `app-command` name to history navigation (`browser-backward` / `browser-forward`). */
export function historyDirectionFromAppCommand(command: string): HistoryDirection | null {
  if (command === 'browser-backward') return 'back'
  if (command === 'browser-forward') return 'forward'
  return null
}

/**
 * Attaches Electron `swipe` (macOS mouse drivers / gestures) and `app-command` (Windows/Linux
 * mouse side buttons) history listeners to `window` and forwards recognized directions to `onNavigate`.
 */
export function attachWindowHistoryNavigation(
  window: WindowNavigationTarget,
  onNavigate: (direction: HistoryDirection) => void,
): () => void {
  const onSwipe = (_event: unknown, direction: string): void => {
    if (window.isDestroyed()) return
    const step = historyDirectionFromSwipe(direction)
    if (step) onNavigate(step)
  }
  const onAppCommand = (_event: unknown, command: string): void => {
    if (window.isDestroyed()) return
    const step = historyDirectionFromAppCommand(command)
    if (step) onNavigate(step)
  }
  window.on('swipe', onSwipe)
  window.on('app-command', onAppCommand)
  return () => {
    window.off('swipe', onSwipe)
    window.off('app-command', onAppCommand)
  }
}
