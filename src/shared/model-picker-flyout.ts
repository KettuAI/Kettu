// Pure vertical positioning and viewport-clamping geometry for ModelPicker's "More models" flyout.
// Uses offset geometry (never getBoundingClientRect on the row) so the menu's scale(.96) open
// animation cannot skew alignment, allows negative top offsets so the flyout may rise above a
// compact main menu, clamps within [ceiling + 8, floor - 8], and caps list height via
// --ui-mdpc-fly-room when the available vertical span is shorter than the flyout.

export const MODEL_PICKER_FLYOUT_MARGIN_PX = 8

export interface FlyoutVerticalLayoutInput {
  /** card.offsetTop relative to pop. */
  cardOffsetTop: number
  /** moreRef.offsetTop relative to card. */
  rowOffsetTop: number
  /** card.scrollTop vertical scroll offset of the main card. */
  cardScrollTop: number
  /** pop.offsetHeight (unscaled layout height of the main menu). */
  popHeight: number
  /** pop.getBoundingClientRect().top (viewport top of the main menu). */
  popTop: number
  /** Uncapped fly.offsetHeight measured without --ui-mdpc-fly-room. */
  naturalFlyHeight: number
  /** Uncapped flyList.offsetHeight measured without --ui-mdpc-fly-room. */
  naturalListHeight: number
  /** Top edge of the window / clipping container (shownBounds.top). */
  ceiling: number
  /** Bottom edge of the window / clipping container (shownBounds.bottom). */
  floor: number
  /** Vertical edge margin in pixels (defaults to 8). */
  margin?: number
}

export interface FlyoutVerticalLayout {
  /** CSS `top` offset for `.ui-mdpc__fly` relative to `.ui-mdpc__pop`. */
  top: number
  /** Pixel height for `--ui-mdpc-fly-room` when the list must be capped, or null when uncapped. */
  listRoom: number | null
  /** Effective flyout height after applying `listRoom` (if any). */
  flyHeight: number
}

export function computeFlyoutVerticalLayout(
  input: FlyoutVerticalLayoutInput,
): FlyoutVerticalLayout {
  const margin = input.margin ?? MODEL_PICKER_FLYOUT_MARGIN_PX
  const availableSpan = Math.max(0, input.floor - input.ceiling - margin * 2)
  const chromeHeight = Math.max(0, input.naturalFlyHeight - input.naturalListHeight)

  let listRoom: number | null = null
  let flyHeight = input.naturalFlyHeight

  if (input.naturalFlyHeight > availableSpan) {
    listRoom = Math.max(0, Math.floor(availableSpan - chromeHeight))
    flyHeight = Math.min(input.naturalFlyHeight, chromeHeight + listRoom)
  }

  const rowTop = input.cardOffsetTop + input.rowOffsetTop - input.cardScrollTop - 4
  const preferred = Math.min(rowTop, input.popHeight - flyHeight)

  const minTop = input.ceiling + margin - input.popTop
  const maxTop = input.floor - margin - input.popTop - flyHeight
  const top = Math.max(minTop, Math.min(maxTop, preferred))

  return { top, listRoom, flyHeight }
}
