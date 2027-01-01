import type { SessionWindowTarget } from '@shared/session-window'
import type { TabWindowTarget } from '@shared/tab-window'

/** The session this window shows on its own; null in every other window and in the web client. */
export function ownSession(): SessionWindowTarget | null {
  return typeof window !== 'undefined' ? (window.kettu?.sessionWindows?.own ?? null) : null
}

/** The side panel's tab this window shows on its own; null in every other window. */
export function ownTab(): TabWindowTarget | null {
  return typeof window !== 'undefined' ? (window.kettu?.tabWindows?.own ?? null) : null
}

/** Whether this is the app's main window, which does for the whole app what one window has to. */
export function isMainWindow(): boolean {
  return ownSession() === null && ownTab() === null
}
