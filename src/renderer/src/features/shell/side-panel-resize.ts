import type { Layout } from 'react-resizable-panels'

/** Standard and Shift-accelerated keyboard step sizes in CSS pixels, matching AppShell's Resizer. */
export const SIDE_PANEL_KEY_STEP_PX = 16
export const SIDE_PANEL_KEY_STEP_LARGE_PX = 48

/** Matches react-resizable-panels' 3-decimal percentage rounding. */
export function roundPanelPercent(value: number): number {
  return Number.parseFloat(value.toFixed(3))
}

/**
 * Computes the live `#content` width in pixels for a pointer drag on the outer right-panel divider.
 * Dragging past half of `minWidth` folds `#content` to `0` so releasing maximizes the side panel.
 */
export function computeRightPanelDragPx(
  startContentPx: number,
  deltaPx: number,
  availablePx: number,
  minWidth: number,
): number {
  const maxContentPx = Math.max(0, availablePx - minWidth)
  if (maxContentPx < minWidth) return 0
  const raw = Math.round(startContentPx + deltaPx)
  if (raw < minWidth / 2) return 0
  return Math.min(maxContentPx, Math.max(minWidth, raw))
}

/** Clamps a non-collapsed `#content` pixel width between `minWidth` and `availablePx - minWidth`. */
export function clampRightPanelContentPx(
  desiredContentPx: number,
  availablePx: number,
  minWidth: number,
): number | null {
  const maxContentPx = Math.max(0, availablePx - minWidth)
  if (maxContentPx < minWidth) return null
  return Math.min(maxContentPx, Math.max(minWidth, Math.round(desiredContentPx)))
}

/** Converts a `#content` pixel width within `availablePx` into a two-panel percentage layout. */
export function buildSidePanelLayout(
  contentPx: number,
  availablePx: number,
  panelId: string,
): Layout {
  const contentPct = contentPx <= 0 ? 0 : roundPanelPercent((contentPx / availablePx) * 100)
  return {
    content: contentPct,
    [panelId]: roundPanelPercent(100 - contentPct),
  }
}
