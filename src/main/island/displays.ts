// Lists and tracks macOS displays for the Dynamic Island display selector and follow mode.

import { screen, type BrowserWindow } from 'electron'
import type { IslandDisplayInfo } from '@shared/island'

export function listIslandDisplays(): IslandDisplayInfo[] {
  if (process.platform !== 'darwin') return []
  const primaryId = screen.getPrimaryDisplay().id
  return screen.getAllDisplays().map((display) => ({
    id: display.id,
    name: display.label?.trim() ?? '',
    width: Math.round(display.size.width),
    height: Math.round(display.size.height),
    primary: display.id === primaryId,
    internal: display.internal,
  }))
}

/** Pushes the current display list whenever macOS adds, removes, or changes a monitor. */
export function watchIslandDisplays(onChanged: (displays: IslandDisplayInfo[]) => void): void {
  if (process.platform !== 'darwin') return
  const push = (): void => {
    onChanged(listIslandDisplays())
  }
  screen.on('display-added', push)
  screen.on('display-removed', push)
  screen.on('display-metrics-changed', push)
}

/** Tracks which display hosts a focused main window so follow mode can track it. */
export function watchWindowDisplay(
  window: BrowserWindow,
  onDisplayChanged: (displayId: number) => void,
): void {
  if (process.platform !== 'darwin') return
  let lastDisplayId: number | null = null
  const report = (force = false): void => {
    if (window.isDestroyed()) return
    if (!force && !window.isFocused()) return
    const nextId = screen.getDisplayMatching(window.getBounds()).id
    if (force || nextId !== lastDisplayId) {
      lastDisplayId = nextId
      onDisplayChanged(nextId)
    }
  }
  window.on('moved', () => report(false))
  window.on('resize', () => report(false))
  window.on('enter-full-screen', () => report(false))
  window.on('leave-full-screen', () => report(false))
  window.on('focus', () => report(true))
  if (!window.isDestroyed() && window.isFocused()) {
    report(true)
  }
}
