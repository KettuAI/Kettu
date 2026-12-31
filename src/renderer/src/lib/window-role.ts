import type { SessionWindowTarget } from '@shared/session-window'

/** The session this window shows on its own; null in the main window and in the web client. */
export function ownSession(): SessionWindowTarget | null {
  return typeof window !== 'undefined' ? (window.kettu?.sessionWindows?.own ?? null) : null
}
