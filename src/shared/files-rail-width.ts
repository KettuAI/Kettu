// Pure width bounds, clamping, drag, keyboard step, and persistence helpers for the Files
// pane's right file list rail (shared between docked side-by-side mode and narrow overlay mode).

/** Default width (px) for the Files pane's right file list rail. */
export const DEFAULT_FILES_RAIL_WIDTH = 236

/** Minimum width (px) when workspace room allows. */
export const MIN_FILES_RAIL_WIDTH = 180

/** Minimum width (px) reserved for the file content stage in docked side-by-side mode. */
export const MIN_FILES_STAGE_WIDTH = 240

/** Minimum left-edge gap (px) kept open in narrow overlay mode so users can click to dismiss. */
export const MIN_FILES_DRAWER_GAP = 48

/** Single keyboard Arrow step (px) when resizing the file list; Shift moves four times as far. */
export const FILES_RAIL_KEY_STEP = 16

/** Local layout storage key persisting the user's preferred file list width in px. */
export const FILES_RAIL_WIDTH_STORAGE_KEY = 'kettu:files-rail-width'

export type FilesRailMode = 'docked' | 'overlay'

/** Minimal storage surface compatible with localStorage and layoutStorage across runtimes. */
export interface FilesRailWidthStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/**
 * Computes safe `[min, max]` pixel bounds for the file list rail inside `workspaceWidth`:
 * - Docked: leaves at least `MIN_FILES_STAGE_WIDTH` (240px) for file content.
 * - Overlay: leaves at least `MIN_FILES_DRAWER_GAP` (48px) on the left to click and dismiss.
 */
export function filesRailWidthBounds(
  workspaceWidth: number,
  mode: FilesRailMode,
): { min: number; max: number } {
  if (!Number.isFinite(workspaceWidth) || workspaceWidth <= 0) {
    return { min: MIN_FILES_RAIL_WIDTH, max: DEFAULT_FILES_RAIL_WIDTH }
  }
  const reserve = mode === 'docked' ? MIN_FILES_STAGE_WIDTH : MIN_FILES_DRAWER_GAP
  const max = Math.max(0, Math.floor(workspaceWidth - reserve))
  const min = Math.min(MIN_FILES_RAIL_WIDTH, max)
  return { min, max }
}

/**
 * Clamps a preferred file list width (px) to fit the current `workspaceWidth` and `mode` without
 * mutating the user's remembered preferred width.
 */
export function clampFilesRailWidth(
  preferredWidth: number,
  workspaceWidth: number,
  mode: FilesRailMode,
): number {
  const target = Number.isFinite(preferredWidth)
    ? Math.max(MIN_FILES_RAIL_WIDTH, preferredWidth)
    : DEFAULT_FILES_RAIL_WIDTH
  if (!Number.isFinite(workspaceWidth) || workspaceWidth <= 0) {
    return Math.round(target)
  }
  const { min, max } = filesRailWidthBounds(workspaceWidth, mode)
  if (max <= 0) return 0
  return Math.round(Math.min(max, Math.max(min, target)))
}

/** Whether `preferredWidth` exceeds or falls outside the current viewport bounds and is clamped. */
export function isFilesRailWidthClamped(
  preferredWidth: number,
  workspaceWidth: number,
  mode: FilesRailMode,
): boolean {
  if (!Number.isFinite(workspaceWidth) || workspaceWidth <= 0) return false
  const sanitized = sanitizePreferredFilesRailWidth(preferredWidth)
  const { min, max } = filesRailWidthBounds(workspaceWidth, mode)
  return sanitized > max || sanitized < min
}

export interface FilesRailResizeCommit {
  /** Width to persist as the remembered preferred width, or null to keep the remembered width. */
  persistedWidth: number | null
  /** Width to render in the current viewport after the interaction. */
  renderedWidth: number
}

/**
 * Decides whether a drag or keyboard resize should overwrite the remembered preferred width.
 * While the remembered width is clamped in a narrow viewport, adjustments only update the
 * rendered width so widening the window later restores the remembered preference; no-op
 * boundary adjustments never write redundant updates either.
 */
export function resolveFilesRailResizeCommit(
  preferredWidth: number,
  currentRenderedWidth: number,
  nextRenderedWidth: number,
  workspaceWidth: number,
  mode: FilesRailMode,
): FilesRailResizeCommit {
  const renderedWidth = clampFilesRailWidth(nextRenderedWidth, workspaceWidth, mode)
  if (
    isFilesRailWidthClamped(preferredWidth, workspaceWidth, mode) ||
    renderedWidth === Math.round(currentRenderedWidth)
  ) {
    return { persistedWidth: null, renderedWidth }
  }
  return { persistedWidth: renderedWidth, renderedWidth }
}

/**
 * Resolves a horizontal drag delta (px) on the left edge of the right-side file list rail:
 * dragging left (`deltaX < 0`) widens the rail, dragging right (`deltaX > 0`) narrows it.
 */
export function dragFilesRailWidth(
  startWidth: number,
  deltaX: number,
  workspaceWidth: number,
  mode: FilesRailMode,
): number {
  if (!Number.isFinite(startWidth) || !Number.isFinite(deltaX)) {
    return clampFilesRailWidth(startWidth, workspaceWidth, mode)
  }
  return clampFilesRailWidth(startWidth - deltaX, workspaceWidth, mode)
}

/**
 * Resolves a keyboard press on the left-edge resizer:
 * - `Home`: returns `null` to reset to `DEFAULT_FILES_RAIL_WIDTH`.
 * - `ArrowLeft` / `ArrowRight`: widens / narrows by `FILES_RAIL_KEY_STEP` (4x with Shift).
 * - Other keys: returns `undefined` (ignored).
 */
export function stepFilesRailWidth(
  currentWidth: number,
  workspaceWidth: number,
  mode: FilesRailMode,
  key: string,
  shiftKey = false,
): number | null | undefined {
  if (key === 'Home') return null
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return undefined
  const step = (shiftKey ? 4 : 1) * FILES_RAIL_KEY_STEP
  const delta = key === 'ArrowLeft' ? step : -step
  return clampFilesRailWidth(currentWidth + delta, workspaceWidth, mode)
}

/** Sanitizes a user-preferred width (px) for persistence (minimum enforced, no fixed upper cap). */
export function sanitizePreferredFilesRailWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_FILES_RAIL_WIDTH
  return Math.round(Math.max(MIN_FILES_RAIL_WIDTH, width))
}

/** Parses a raw persisted preferred width string, falling back to `DEFAULT_FILES_RAIL_WIDTH`. */
export function parseStoredFilesRailWidth(raw: string | null | undefined): number {
  if (typeof raw !== 'string') return DEFAULT_FILES_RAIL_WIDTH
  const trimmed = raw.trim()
  if (trimmed === '') return DEFAULT_FILES_RAIL_WIDTH
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) return DEFAULT_FILES_RAIL_WIDTH
  return sanitizePreferredFilesRailWidth(parsed)
}

/** Reads the persisted preferred file list width from storage, guarding unavailable storage. */
export function readStoredFilesRailWidth(
  storage: Pick<FilesRailWidthStorage, 'getItem'> | null | undefined,
): number {
  if (!storage) return DEFAULT_FILES_RAIL_WIDTH
  try {
    return parseStoredFilesRailWidth(storage.getItem(FILES_RAIL_WIDTH_STORAGE_KEY))
  } catch {
    return DEFAULT_FILES_RAIL_WIDTH
  }
}

/** Persists the user's preferred file list width to storage and returns the sanitized value. */
export function writeStoredFilesRailWidth(
  storage: Pick<FilesRailWidthStorage, 'setItem'> | null | undefined,
  width: number,
): number {
  const sanitized = sanitizePreferredFilesRailWidth(width)
  if (!storage) return sanitized
  try {
    storage.setItem(FILES_RAIL_WIDTH_STORAGE_KEY, String(sanitized))
  } catch {
    // Storage may be full or restricted; keep the in-memory width.
  }
  return sanitized
}
