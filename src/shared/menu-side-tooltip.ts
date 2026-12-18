// Pure geometry for placing a side description tooltip beside a popup menu row.
// Prefers the right edge of the menu, flips to the left when the right side lacks room,
// and clamps both horizontal bounds and vertical alignment inside the visible frame.

export interface SideTooltipRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface MenuSideTooltipInput {
  /** Menu bounding rectangle in unscaled frame/viewport coordinates. */
  menu: SideTooltipRect
  /** Active row vertical bounds relative to `menu.top`. */
  row: { top: number; height: number }
  /** Visible clipping frame or viewport rectangle in the same coordinate space as `menu`. */
  frame: SideTooltipRect
  /** Measured tooltip height in CSS pixels (used to center on the row and clamp vertically). */
  tooltipHeight: number
  /** Measured tooltip width in CSS pixels (used only for clamping on ultra-narrow viewports). */
  tooltipWidth?: number
  /** Maximum tooltip width in CSS pixels. Defaults to `MENU_SIDE_TOOLTIP_MAX_WIDTH` (280). */
  maxWidth?: number
  /** Horizontal gap between menu edge and tooltip. Defaults to `MENU_SIDE_TOOLTIP_GAP` (8). */
  gap?: number
  /** Minimum margin kept inside each frame edge. Defaults to `MENU_SIDE_TOOLTIP_INSET` (8). */
  inset?: number
}

export interface MenuSideTooltipPlacement {
  side: 'right' | 'left'
  /** Maximum CSS width the tooltip should use (at most `maxWidth`, default 280). */
  maxWidth: number
  /** Menu-local `top` offset in CSS pixels. */
  top: number
  /**
   * Menu-local `left` offset in CSS pixels when positioned on the right or clamped inside an
   * ultra-narrow frame; `null` when anchored to the left side via `right`.
   */
  left: number | null
  /**
   * Distance from the menu's right edge in CSS pixels when anchored to the left side of the menu
   * (`menuWidth + gap`); `null` when positioned via `left`.
   */
  right: number | null
}

export const MENU_SIDE_TOOLTIP_MAX_WIDTH = 280
export const MENU_SIDE_TOOLTIP_GAP = 8
export const MENU_SIDE_TOOLTIP_INSET = 8
export const MENU_SIDE_TOOLTIP_MIN_WIDTH = 160

function clamp(value: number, lo: number, hi: number): number {
  if (hi < lo) return lo
  return Math.min(Math.max(value, lo), hi)
}

/**
 * Computes side placement and max-width for a row description tooltip beside a popup menu.
 */
export function placeMenuSideTooltip(input: MenuSideTooltipInput): MenuSideTooltipPlacement {
  const maxWidth = input.maxWidth ?? MENU_SIDE_TOOLTIP_MAX_WIDTH
  const gap = input.gap ?? MENU_SIDE_TOOLTIP_GAP
  const inset = input.inset ?? MENU_SIDE_TOOLTIP_INSET
  const menuWidth = Math.max(0, input.menu.right - input.menu.left)
  const roomRight = input.frame.right - inset - (input.menu.right + gap)
  const roomLeft = input.menu.left - gap - (input.frame.left + inset)

  let side: 'right' | 'left'
  let resolvedMaxWidth: number
  let left: number | null = null
  let right: number | null = null

  if (roomRight >= maxWidth) {
    side = 'right'
    resolvedMaxWidth = maxWidth
    left = Math.round(menuWidth + gap)
  } else if (roomLeft >= maxWidth) {
    side = 'left'
    resolvedMaxWidth = maxWidth
    right = Math.round(menuWidth + gap)
  } else if (roomRight >= roomLeft && roomRight >= MENU_SIDE_TOOLTIP_MIN_WIDTH) {
    side = 'right'
    resolvedMaxWidth = Math.floor(roomRight)
    left = Math.round(menuWidth + gap)
  } else if (roomLeft >= MENU_SIDE_TOOLTIP_MIN_WIDTH) {
    side = 'left'
    resolvedMaxWidth = Math.floor(roomLeft)
    right = Math.round(menuWidth + gap)
  } else {
    side = roomRight >= roomLeft ? 'right' : 'left'
    const frameAvailable = Math.max(
      120,
      Math.floor(input.frame.right - input.frame.left - inset * 2),
    )
    resolvedMaxWidth = Math.min(maxWidth, frameAvailable)
    const effectiveWidth = Math.min(resolvedMaxWidth, input.tooltipWidth ?? resolvedMaxWidth)
    const desiredLeft =
      side === 'right' ? input.menu.right + gap : input.menu.left - gap - effectiveWidth
    const clampedLeft = clamp(
      desiredLeft,
      input.frame.left + inset,
      Math.max(input.frame.left + inset, input.frame.right - inset - effectiveWidth),
    )
    left = Math.round(clampedLeft - input.menu.left)
  }

  const tipHeight = Math.max(0, input.tooltipHeight)
  const idealTopInFrame = input.menu.top + input.row.top + (input.row.height - tipHeight) / 2
  const minTopInFrame = input.frame.top + inset
  const maxTopInFrame = Math.max(minTopInFrame, input.frame.bottom - inset - tipHeight)
  const clampedTopInFrame = clamp(idealTopInFrame, minTopInFrame, maxTopInFrame)
  const top = Math.round(clampedTopInFrame - input.menu.top)

  return {
    side,
    maxWidth: resolvedMaxWidth,
    top,
    left,
    right,
  }
}
