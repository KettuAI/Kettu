// Pure vertical positioning and viewport-clamping geometry for ModelPicker's "More models" flyout.
// Uses offset geometry (never getBoundingClientRect on the row) so the menu's scale(.96) open
// animation cannot skew alignment, allows negative top offsets so the flyout may rise above a
// compact main menu, clamps within [ceiling + 8, floor - 8], and caps list height via
// --ui-mdpc-fly-room when the available vertical span is shorter than the flyout.

export const MODEL_PICKER_FLYOUT_MARGIN_PX = 8

/** The widest the flyout grows to show its models' names whole. */
export const MODEL_PICKER_FLYOUT_MAX_WIDTH_PX = 560
/** The widest it grows over the menu for that, where the menu leaves no room beside it. */
export const MODEL_PICKER_FLYOUT_MAX_OVERLAP_WIDTH_PX = 360

export interface FlyoutWidthInput {
  /** The width each rated row needs to show its strength bars beside its whole name. */
  ratedWidths: readonly number[]
  /** The width the longest row needs without them. */
  plainWidth: number
  /** Room beside the menu on the side it opens. */
  room: number
  /** Room across the whole window or clipping container. */
  span: number
  minWidth: number
}

/**
 * The flyout's width, and whether it shows strength bars: only where most rated rows have room for
 * theirs beside a whole name. A longer name then takes its own bars' room.
 */
export function computeFlyoutWidth(input: FlyoutWidthInput): { width: number; rated: boolean } {
  const { ratedWidths, plainWidth, room, span, minWidth } = input
  const most = Math.max(minWidth, Math.min(room, MODEL_PICKER_FLYOUT_MAX_WIDTH_PX))
  const fitting = ratedWidths.filter((width) => width <= most)
  const rated = fitting.length > 0 && fitting.length * 2 >= ratedWidths.length
  const needed = Math.max(minWidth, plainWidth, ...(rated ? ratedWidths : []))
  const limit = Math.max(most, Math.min(span, plainWidth, MODEL_PICKER_FLYOUT_MAX_OVERLAP_WIDTH_PX))
  return { width: Math.floor(Math.min(limit, needed)), rated }
}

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
