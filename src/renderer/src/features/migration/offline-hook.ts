// Extension hooks for offline Bot package imports (#6809) and cross-feature Session Import 2.0
// launch events from Settings › Import & Migration (#3451).

import {
  SESSION_IMPORT_OPEN_EVENT,
  type OpenSessionImportOptions,
} from '@renderer/stores/session-import'

export const OPEN_SESSION_IMPORT_EVENT = SESSION_IMPORT_OPEN_EVENT

export interface OfflinePackageSelection {
  hostId: string | null
  targetPath: string
}

/**
 * Optional handler registered by the Unified Import Bot flow (#6809) to intercept Bot `.zip`
 * exports or `ROLE.md` / `SOUL.md` folders chosen from Settings › Import & Migration.
 * Returning `true` indicates the handler took ownership of the selected path.
 */
export type OfflineBotPackageHandler = (
  selection: OfflinePackageSelection,
) => boolean | Promise<boolean>

let offlineBotPackageHandler: OfflineBotPackageHandler | null = null

/** Registers a custom handler for Bot `.zip` / `ROLE.md` / `SOUL.md` selections (used by #6809). */
export function registerOfflineBotPackageHandler(handler: OfflineBotPackageHandler): () => void {
  offlineBotPackageHandler = handler
  return () => {
    if (offlineBotPackageHandler === handler) {
      offlineBotPackageHandler = null
    }
  }
}

/** Invokes the registered offline Bot package handler when present; returns true if handled. */
export async function dispatchOfflinePackageSelection(
  selection: OfflinePackageSelection,
): Promise<boolean> {
  if (!offlineBotPackageHandler) return false
  return Boolean(await offlineBotPackageHandler(selection))
}

/** Dispatches the shared `kettu:open-session-import` event handled by Session Import 2.0. */
export function triggerOpenSessionImport(hostId: string | null): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<OpenSessionImportOptions>(SESSION_IMPORT_OPEN_EVENT, {
      detail: { scope: 'all', hostId },
    }),
  )
}
