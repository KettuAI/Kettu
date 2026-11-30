import { create } from 'zustand'
import { readJson, removeKey, writeJson } from '@renderer/lib/storage'

const KEY = 'board-width'

/** Minimum custom width (px) for the floating board rail. */
export const MIN_BOARD_WIDTH = 260

/** Maximum custom width (px) for the floating board rail. */
export const MAX_BOARD_WIDTH = 560

/** Minimum width (px) kept for the thread beside the floating board on wide stages. */
export const MIN_BOARD_THREAD_ROOM = 320

/** Margin (px) kept inside narrow overlay stages so the floating rail never overflows left. */
export const MIN_OVERLAY_STAGE_MARGIN = 24

/** Narrower floor (px) allowed when an overlay stage itself leaves less than `MIN_BOARD_WIDTH`. */
const MIN_NARROW_OVERLAY_FLOOR = 200

/** Single keyboard Arrow step (px); Shift moves four times as far. */
export const BOARD_WIDTH_KEY_STEP = 24

/** Resolves the maximum allowed floating rail width (px) for the given stage width and layout mode. */
export function maxBoardWidthForStage(stageWidth: number, overlay: boolean): number {
  if (!Number.isFinite(stageWidth) || stageWidth <= 0) return MAX_BOARD_WIDTH
  const room = overlay
    ? Math.max(MIN_NARROW_OVERLAY_FLOOR, Math.round(stageWidth - MIN_OVERLAY_STAGE_MARGIN))
    : Math.max(MIN_BOARD_WIDTH, Math.round(stageWidth - MIN_BOARD_THREAD_ROOM))
  return Math.min(MAX_BOARD_WIDTH, room)
}

/** Clamps a desired floating board width (px) cleanly into the stage's valid range. */
export function clampBoardWidth(wanted: number, stageWidth: number, overlay: boolean): number {
  const most = maxBoardWidthForStage(stageWidth, overlay)
  const least = Math.min(MIN_BOARD_WIDTH, most)
  return Math.round(Math.min(most, Math.max(least, wanted)))
}

/**
 * Resolves a horizontal drag gesture along the left edge of the right-aligned floating rail into
 * a clamped board width (dragging left widens, dragging right narrows).
 */
export function dragBoardWidth(
  startWidth: number,
  stageWidth: number,
  overlay: boolean,
  deltaX: number,
): number {
  return clampBoardWidth(startWidth - deltaX, stageWidth, overlay)
}

/**
 * Resolves a keyboard Arrow/Home press on the floating board resizer: `null` resets to default,
 * a number applies a clamped width, and `undefined` ignores unrelated keys.
 */
export function stepBoardWidth(
  currentWidth: number,
  stageWidth: number,
  overlay: boolean,
  key: string,
  shiftKey = false,
): number | null | undefined {
  if (key === 'Home') return null
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return undefined
  const step = (shiftKey ? 4 : 1) * BOARD_WIDTH_KEY_STEP
  const widen = key === 'ArrowLeft'
  return clampBoardWidth(currentWidth + (widen ? step : -step), stageWidth, overlay)
}

/** Reads and validates the persisted floating board custom width from localStorage. */
export function readStoredBoardWidth(): number | null {
  const stored = readJson<unknown>(KEY, null)
  return typeof stored === 'number' && Number.isFinite(stored) && stored >= MIN_BOARD_WIDTH
    ? Math.round(Math.min(MAX_BOARD_WIDTH, stored))
    : null
}

/** Applies or clears `--kb-rail-width-set` on `root` so CSS reflects custom board widths everywhere. */
export function applyBoardWidth(root: HTMLElement | null | undefined, width: number | null): void {
  const style = root?.style
  if (!style) return
  if (width === null) {
    if (typeof style.removeProperty === 'function') style.removeProperty('--kb-rail-width-set')
  } else if (typeof style.setProperty === 'function') {
    style.setProperty('--kb-rail-width-set', `${width}px`)
  }
}

export const useBoardWidth = create<{ width: number | null }>(() => ({
  width: readStoredBoardWidth(),
}))

/** Sets the floating board width (px), or `null` to reset to the responsive default width. */
export function setBoardWidth(width: number | null): void {
  const next =
    typeof width === 'number' && Number.isFinite(width) && width >= MIN_NARROW_OVERLAY_FLOOR
      ? Math.round(Math.min(MAX_BOARD_WIDTH, width))
      : null
  useBoardWidth.setState({ width: next })
}

/** Resets the floating board width back to its default responsive sizing. */
export function resetBoardWidth(): void {
  setBoardWidth(null)
}

function apply(width: number | null): void {
  if (typeof document === 'undefined') return
  applyBoardWidth(document.documentElement, width)
}

if (typeof useBoardWidth.getState === 'function') {
  apply(useBoardWidth.getState().width)
}

let saveTimer: ReturnType<typeof setTimeout> | undefined
if (typeof useBoardWidth.subscribe === 'function') {
  useBoardWidth.subscribe(({ width }) => {
    apply(width)
    clearTimeout(saveTimer)
    if (width === null) {
      removeKey(KEY)
      return
    }
    saveTimer = setTimeout(() => writeJson(KEY, width), 300)
  })
}
