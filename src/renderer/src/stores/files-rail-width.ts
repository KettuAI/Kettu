import { create } from 'zustand'
import {
  DEFAULT_FILES_RAIL_WIDTH,
  FILES_RAIL_WIDTH_STORAGE_KEY,
  readStoredFilesRailWidth,
  sanitizePreferredFilesRailWidth,
  writeStoredFilesRailWidth,
} from '@shared/files-rail-width'
import { layoutStorage, removeKey } from '@renderer/lib/storage'

// Persisted user-preferred width (px) for the Files pane's right file list rail. Shared across
// docked side-by-side mode and narrow overlay drawer mode; narrowing the window clamps the
// rendered width without overwriting this remembered preference.
export const useFilesRailWidth = create<{ width: number }>(() => ({
  width: readStoredFilesRailWidth(layoutStorage),
}))

/** Persists and syncs the user's preferred file list rail width in px. */
export function setFilesRailWidth(width: number): number {
  const next = writeStoredFilesRailWidth(layoutStorage, sanitizePreferredFilesRailWidth(width))
  if (useFilesRailWidth.getState().width !== next) {
    useFilesRailWidth.setState({ width: next })
  }
  return next
}

/** Resets the file list rail width back to `DEFAULT_FILES_RAIL_WIDTH` (236px). */
export function resetFilesRailWidth(): number {
  removeKey(FILES_RAIL_WIDTH_STORAGE_KEY)
  if (useFilesRailWidth.getState().width !== DEFAULT_FILES_RAIL_WIDTH) {
    useFilesRailWidth.setState({ width: DEFAULT_FILES_RAIL_WIDTH })
  }
  return DEFAULT_FILES_RAIL_WIDTH
}
