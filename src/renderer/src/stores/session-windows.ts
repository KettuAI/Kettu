import { create } from 'zustand'
import type { SessionWindowPlace, SessionWindowState } from '@shared/session-window'
import { ownSession } from '@renderer/lib/window-role'

/** The sessions that have a window of their own, by their key. */
export const useSessionWindows = create<{ byId: Record<string, SessionWindowState> }>()(() => ({
  byId: {},
}))

export function setSessionWindows(windows: readonly SessionWindowState[]): void {
  useSessionWindows.setState({
    byId: Object.fromEntries(windows.map((window) => [window.sessionId, window])),
  })
}

/** Whether the session shows in a window of its own instead of here. */
export function inOwnWindow(sessionId: string): boolean {
  return ownSession() === null && sessionId in useSessionWindows.getState().byId
}

/** Follows whether the session shows in a window of its own instead of here. */
export function useInOwnWindow(sessionId: string): boolean {
  return useSessionWindows((s) => ownSession() === null && sessionId in s.byId)
}

/** Closes this window when it is a session's own, whose session went; false in the main window. */
export function closeOwnWindow(): boolean {
  const own = ownSession()
  if (!own) return false
  void window.kettu.sessionWindows?.close(own.sessionId)
  return true
}

/** Brings the session's own window forward, at a place in it; false when it has none. */
export function showOwnWindow(sessionId: string, place?: SessionWindowPlace): boolean {
  if (!inOwnWindow(sessionId)) return false
  window.kettu.sessionWindows?.show(sessionId, place)
  return true
}
