// Vertical and horizontal placement math for affectUI popovers and dropdown menus.
// Keeps popovers strictly inside their clipping container (scroll area / modal / viewport),
// chooses the side with the most vertical room when content exceeds both sides, and reports
// the maximum available height so menus scroll smoothly instead of overflowing.

export interface PopoverRect {
  top: number
  right: number
  bottom: number
  left: number
}

export type AffectPopoverSide = 'bottom' | 'top' | 'right'
export type AffectPopoverAlign = 'start' | 'end'

/** Gap between the anchor edge and a top/bottom popover matching `.ui-as-popover` CSS (`6px`). */
export const POPOVER_GAP = 6

/** Horizontal gap when `side="right"` matching `.ui-as-popover[data-side="right"]` (`12px`). */
export const POPOVER_RIGHT_GAP = 12

/** Minimum padding kept between a popover and its clipping container edges (`8px`). */
export const POPOVER_MARGIN = 8

/** Horizontal gap between a submenu row and its flyout subpanel matching `.ui-as-menu__subpanel` (`4px`). */
export const SUBMENU_GAP = 4

/** Vertical offset of `.ui-as-menu__subpanel` relative to its `.ui-as-menu__sub` row (`-4px`). */
export const SUBMENU_TOP_OFFSET = -4

const CLIP_OVERFLOW = /(auto|scroll|hidden|clip)/
const CLIP_CONTAIN = /\b(paint|content|strict)\b/

export type SubmenuSide = 'right' | 'left'

function clipRectOf(node: HTMLElement): PopoverRect {
  const rect = node.getBoundingClientRect()
  const offsetW = node.offsetWidth
  const clientW = node.clientWidth
  const offsetH = node.offsetHeight
  const clientH = node.clientHeight
  let left = rect.left
  let right = rect.right
  let top = rect.top
  let bottom = rect.bottom
  if (
    typeof offsetW === 'number' &&
    typeof clientW === 'number' &&
    offsetW > 0 &&
    clientW > 0 &&
    clientW < offsetW
  ) {
    const sx = rect.width / offsetW
    if (sx > 0 && Number.isFinite(sx)) {
      const clientLeft = typeof node.clientLeft === 'number' ? node.clientLeft : 0
      left = rect.left + clientLeft * sx
      right = left + clientW * sx
    }
  }
  if (
    typeof offsetH === 'number' &&
    typeof clientH === 'number' &&
    offsetH > 0 &&
    clientH > 0 &&
    clientH < offsetH
  ) {
    const sy = rect.height / offsetH
    if (sy > 0 && Number.isFinite(sy)) {
      const clientTop = typeof node.clientTop === 'number' ? node.clientTop : 0
      top = rect.top + clientTop * sy
      bottom = top + clientH * sy
    }
  }
  return { top, right, bottom, left }
}

function clipAxesOf(
  node: HTMLElement,
  style: CSSStyleDeclaration,
): { clipX: boolean; clipY: boolean } {
  const isShell = node.classList.contains('ui-as')
  const clipsContain = CLIP_CONTAIN.test(style.contain || '')
  return {
    clipX: isShell || clipsContain || CLIP_OVERFLOW.test(style.overflowX || style.overflow),
    clipY: isShell || clipsContain || CLIP_OVERFLOW.test(style.overflowY || style.overflow),
  }
}

/**
 * Walks up from `el.parentElement` to find the nearest box-generating ancestor for layout
 * measurement, skipping `display: contents` wrappers whose `getBoundingClientRect()` returns an
 * all-zero rect.
 */
export function resolvePopoverAnchor(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (getComputedStyle(node).display !== 'contents') return node
  }
  return null
}

/**
 * Collects every box-generating ancestor that clips or bounds `el` along either axis.
 * Ancestors with `display: contents` generate no box and are skipped.
 */
export function resolvePopoverClipAncestors(el: HTMLElement): HTMLElement[] {
  const ancestors: HTMLElement[] = []
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (node === document.body || node === document.documentElement) continue
    const style = getComputedStyle(node)
    if (style.display === 'contents') continue
    const { clipX, clipY } = clipAxesOf(node, style)
    if (clipX || clipY) ancestors.push(node)
  }
  return ancestors
}

function isTopLayerPopover(el: HTMLElement): boolean {
  if (!el.hasAttribute('popover')) return false
  try {
    return typeof el.matches === 'function' && el.matches(':popover-open')
  } catch {
    return false
  }
}

function viewportRect(): PopoverRect {
  const width = document.documentElement.clientWidth || window.innerWidth
  const height = document.documentElement.clientHeight || window.innerHeight
  return { top: 0, right: width, bottom: height, left: 0 }
}

/**
 * Computes the intersection of the viewport and every box-generating ancestor that clips or bounds
 * `el`. Ancestors with `display: contents` generate no box and are skipped so an `overflow` style
 * on them never collapses the clip box to 0×0. Open top-layer popovers escape ancestor overflow
 * clipping and are bounded only by the viewport.
 */
export function resolvePopoverClipBox(el: HTMLElement): PopoverRect {
  if (isTopLayerPopover(el)) return viewportRect()
  let box: PopoverRect = { top: 0, right: window.innerWidth, bottom: window.innerHeight, left: 0 }
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (node === document.body || node === document.documentElement) continue
    const style = getComputedStyle(node)
    if (style.display === 'contents') continue
    const { clipX, clipY } = clipAxesOf(node, style)
    if (clipX || clipY) {
      box = intersectClipAxes(box, clipRectOf(node), clipX, clipY)
    }
  }
  return box
}

/**
 * Computes the maximum popover width in CSS pixels that fits inside `clip` with `margin` padding
 * on both sides, or `null` if `clip` has zero width.
 */
export function resolvePopoverMaxWidth(
  clip: PopoverRect,
  scaleX = 1,
  margin = POPOVER_MARGIN,
): number | null {
  const clipW = clip.right - clip.left
  if (clipW <= 0) return null
  const sx = scaleX > 0 && Number.isFinite(scaleX) ? scaleX : 1
  const marginPx = Math.min(margin * sx, clipW / 2)
  return Math.max(0, Math.floor((clipW - marginPx * 2) / sx))
}

export interface PopoverLayoutInput {
  preferredSide: AffectPopoverSide
  preferredAlign: AffectPopoverAlign
  anchor: PopoverRect
  clip: PopoverRect
  /** Natural unconstrained width in the popover's CSS pixel space. */
  contentWidth: number
  /** Natural unconstrained height in the popover's CSS pixel space. */
  contentHeight: number
  /** Viewport-to-CSS-pixel horizontal scale factor (defaults to 1). */
  scaleX?: number
  /** Viewport-to-CSS-pixel vertical scale factor (defaults to 1). */
  scaleY?: number
  gap?: number
  rightGap?: number
  margin?: number
}

export interface PopoverLayout {
  side: AffectPopoverSide
  align: AffectPopoverAlign
  /** Available vertical height in CSS pixels for the chosen side, or null if clip is empty. */
  maxHeight: number | null
  /** Whether the natural content height exceeds `maxHeight` and requires scrolling. */
  overflow: boolean
  /** Horizontal translation in CSS pixels to keep the popover inside `clip`. */
  dx: number
  /** Vertical translation in CSS pixels (non-zero only for edge clamping or `side="right"`). */
  dy: number
}

function cleanOffset(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) < 0.01) return 0
  return Math.round(value * 100) / 100
}

/**
 * Intersects `current` with `candidate` independently along the horizontal and vertical axes,
 * matching ancestors that clip only X, only Y, or both.
 */
export function intersectClipAxes(
  current: PopoverRect,
  candidate: PopoverRect,
  clipX: boolean,
  clipY: boolean,
): PopoverRect {
  const left = clipX ? Math.max(current.left, candidate.left) : current.left
  const right = clipX ? Math.max(left, Math.min(current.right, candidate.right)) : current.right
  const top = clipY ? Math.max(current.top, candidate.top) : current.top
  const bottom = clipY ? Math.max(top, Math.min(current.bottom, candidate.bottom)) : current.bottom
  return { top, right, bottom, left }
}

/**
 * Resolves horizontal alignment (`start` vs `end`) and any residual `dx` shift (in CSS pixels)
 * required to keep a popover of `contentWidth` inside `clip`.
 */
export function resolveHorizontalPlacement({
  preferredAlign,
  side,
  anchor,
  clip,
  contentWidth,
  scaleX = 1,
  rightGap = POPOVER_RIGHT_GAP,
  margin = POPOVER_MARGIN,
}: {
  preferredAlign: AffectPopoverAlign
  side: AffectPopoverSide
  anchor: PopoverRect
  clip: PopoverRect
  contentWidth: number
  scaleX?: number
  rightGap?: number
  margin?: number
}): { align: AffectPopoverAlign; dx: number } {
  const clipW = clip.right - clip.left
  if (clipW <= 0) return { align: preferredAlign, dx: 0 }

  const sx = scaleX > 0 && Number.isFinite(scaleX) ? scaleX : 1
  const marginPx = Math.min(margin * sx, clipW / 2)
  const usableLeft = clip.left + marginPx
  const usableRight = clip.right - marginPx
  const widthPx = Math.max(0, contentWidth) * sx

  if (side === 'right') {
    const left = anchor.right + rightGap * sx
    const right = left + widthPx
    let dxPx = 0
    if (right > usableRight) dxPx = usableRight - right
    if (left + dxPx < usableLeft) dxPx = usableLeft - left
    return { align: preferredAlign, dx: cleanOffset(dxPx / sx) }
  }

  const startLeft = anchor.left
  const startRight = anchor.left + widthPx
  const endRight = anchor.right
  const endLeft = anchor.right - widthPx

  const startOverflow = Math.max(0, startRight - usableRight) + Math.max(0, usableLeft - startLeft)
  const endOverflow = Math.max(0, endRight - usableRight) + Math.max(0, usableLeft - endLeft)

  let align: AffectPopoverAlign = preferredAlign
  if (preferredAlign === 'start' && startRight > usableRight && endOverflow < startOverflow) {
    align = 'end'
  } else if (preferredAlign === 'end' && endLeft < usableLeft && startOverflow < endOverflow) {
    align = 'start'
  }

  const left = align === 'start' ? startLeft : endLeft
  const right = align === 'start' ? startRight : endRight
  let dxPx = 0
  if (right > usableRight) dxPx = usableRight - right
  if (left + dxPx < usableLeft) dxPx = usableLeft - left
  return { align, dx: cleanOffset(dxPx / sx) }
}

/**
 * Computes side, alignment, vertical max-height constraint, overflow flag, and translation offsets
 * for an `affectUI` `Popover` inside its clipping box.
 */
export function resolvePopoverLayout({
  preferredSide,
  preferredAlign,
  anchor,
  clip,
  contentWidth,
  contentHeight,
  scaleX = 1,
  scaleY = 1,
  gap = POPOVER_GAP,
  rightGap = POPOVER_RIGHT_GAP,
  margin = POPOVER_MARGIN,
}: PopoverLayoutInput): PopoverLayout {
  const clipW = clip.right - clip.left
  const clipH = clip.bottom - clip.top
  if (clipW <= 0 || clipH <= 0) {
    return {
      side: preferredSide,
      align: preferredAlign,
      maxHeight: null,
      overflow: false,
      dx: 0,
      dy: 0,
    }
  }

  const sx = scaleX > 0 && Number.isFinite(scaleX) ? scaleX : 1
  const sy = scaleY > 0 && Number.isFinite(scaleY) ? scaleY : 1
  const marginY = Math.min(margin * sy, clipH / 2)
  const usableTop = clip.top + marginY
  const usableBottom = clip.bottom - marginY
  const needH = Math.ceil(Math.max(0, contentHeight))

  let side: AffectPopoverSide = preferredSide
  let maxHeight: number
  let overflow: boolean
  let dy = 0

  if (preferredSide === 'right') {
    const usableHeight = Math.max(0, (usableBottom - usableTop) / sy)
    const clampedBottom = Math.min(anchor.bottom, usableBottom)
    const naturalAbove = Math.max(0, (clampedBottom - usableTop) / sy)
    if (needH <= Math.floor(naturalAbove)) {
      maxHeight = Math.floor(naturalAbove)
      overflow = false
      dy = clampedBottom < anchor.bottom ? cleanOffset((clampedBottom - anchor.bottom) / sy) : 0
    } else {
      const targetBottom = Math.min(usableBottom, usableTop + needH * sy)
      dy = cleanOffset((targetBottom - anchor.bottom) / sy)
      maxHeight = Math.floor(usableHeight)
      overflow = needH > maxHeight
    }
  } else {
    const gapPx = gap * sy
    const belowTop = Math.max(anchor.bottom + gapPx, usableTop)
    const spaceBelow = Math.max(0, (usableBottom - belowTop) / sy)
    const aboveBottom = Math.min(anchor.top - gapPx, usableBottom)
    const spaceAbove = Math.max(0, (aboveBottom - usableTop) / sy)

    const prefSpace = preferredSide === 'bottom' ? spaceBelow : spaceAbove
    const oppSide: AffectPopoverSide = preferredSide === 'bottom' ? 'top' : 'bottom'
    const oppSpace = preferredSide === 'bottom' ? spaceAbove : spaceBelow

    if (needH <= Math.floor(prefSpace)) {
      side = preferredSide
    } else if (needH <= Math.floor(oppSpace)) {
      side = oppSide
    } else if (oppSpace > prefSpace) {
      side = oppSide
    } else {
      side = preferredSide
    }

    const chosenSpace = side === 'bottom' ? spaceBelow : spaceAbove
    maxHeight = Math.floor(chosenSpace)
    overflow = needH > maxHeight

    if (side === 'bottom') {
      const naturalTop = anchor.bottom + gapPx
      if (naturalTop < usableTop) dy = cleanOffset((usableTop - naturalTop) / sy)
    } else {
      const naturalBottom = anchor.top - gapPx
      if (naturalBottom > usableBottom) dy = cleanOffset((usableBottom - naturalBottom) / sy)
    }
  }

  const { align, dx } = resolveHorizontalPlacement({
    preferredAlign,
    side,
    anchor,
    clip,
    contentWidth,
    scaleX: sx,
    rightGap,
    margin,
  })

  return { side, align, maxHeight, overflow, dx, dy }
}

/**
 * Measures an `affectUI` `Popover` element against its box-generating positioning anchor and clip
 * box, applies placement attributes/styles (`data-side`, `data-align`, `--as-popover-max-h`,
 * `data-overflow`, `translate`), and preserves inner scroll positions across re-measurements.
 */
export function applyPopoverLayout(
  el: HTMLElement,
  preferredSide: AffectPopoverSide,
  preferredAlign: AffectPopoverAlign,
): PopoverLayout | null {
  const anchor = resolvePopoverAnchor(el)
  if (!anchor) return null

  const list = el.querySelector<HTMLElement>(':scope > .ui-as-menu__list')
  const card = el.querySelector<HTMLElement>('.ui-pmc__card')
  const savedListScroll = list?.scrollTop ?? 0
  const savedCardScroll = card?.scrollTop ?? 0
  const savedElScroll = el.scrollTop

  el.style.removeProperty('--as-popover-max-h')
  el.removeAttribute('data-overflow')

  const topLayer = isTopLayerPopover(el)
  const box = topLayer ? viewportRect() : resolvePopoverClipBox(el)
  const anchorRect = anchor.getBoundingClientRect()
  const scaleX = topLayer ? 1 : anchor.offsetWidth > 0 ? anchorRect.width / anchor.offsetWidth : 1
  const scaleY = topLayer
    ? 1
    : anchor.offsetHeight > 0
      ? anchorRect.height / anchor.offsetHeight
      : 1

  // Top-layer popovers resolve `%` widths against the viewport rather than their anchor; expose
  // the anchor width and viewport max width before measuring so layout reads the resolved box.
  if (topLayer) {
    if (anchorRect.width > 0) {
      el.style.setProperty('--as-popover-anchor-w', `${anchorRect.width}px`)
    } else {
      el.style.removeProperty('--as-popover-anchor-w')
    }
    const maxWidth = resolvePopoverMaxWidth(box, scaleX)
    if (maxWidth !== null && maxWidth > 0) {
      el.style.setProperty('--as-popover-max-w', `${maxWidth}px`)
    } else {
      el.style.removeProperty('--as-popover-max-w')
    }
  } else {
    el.style.removeProperty('--as-popover-anchor-w')
    el.style.removeProperty('--as-popover-max-w')
  }

  const elRect = el.getBoundingClientRect()
  const contentWidth = el.offsetWidth || (scaleX > 0 ? elRect.width / scaleX : elRect.width)
  const contentHeight = el.offsetHeight || (scaleY > 0 ? elRect.height / scaleY : elRect.height)

  const layout = resolvePopoverLayout({
    preferredSide,
    preferredAlign,
    anchor: anchorRect,
    clip: box,
    contentWidth,
    contentHeight,
    scaleX,
    scaleY,
  })

  // Apply data-side / data-align only when the resolved placement changes so re-measuring a
  // flipped popover never toggles data-side across the layout read and restarts its CSS entry
  // animation (ui-as-popover vs ui-as-popover-up).
  if (el.dataset.side !== layout.side) {
    el.dataset.side = layout.side
  }
  if (el.dataset.align !== layout.align) {
    el.dataset.align = layout.align
  }
  if (layout.maxHeight !== null) {
    el.style.setProperty('--as-popover-max-h', `${layout.maxHeight}px`)
  }
  el.toggleAttribute('data-overflow', layout.overflow)

  if (topLayer) {
    if (layout.side === 'right') {
      el.style.top = 'auto'
      el.style.bottom = `${box.bottom - anchorRect.bottom}px`
      el.style.left = `${anchorRect.right + POPOVER_RIGHT_GAP}px`
      el.style.right = 'auto'
    } else {
      if (layout.side === 'top') {
        el.style.top = 'auto'
        el.style.bottom = `${box.bottom - anchorRect.top + POPOVER_GAP}px`
      } else {
        el.style.top = `${anchorRect.bottom + POPOVER_GAP}px`
        el.style.bottom = 'auto'
      }
      if (layout.align === 'end') {
        el.style.left = 'auto'
        el.style.right = `${box.right - anchorRect.right}px`
      } else {
        el.style.left = `${anchorRect.left}px`
        el.style.right = 'auto'
      }
    }
  }

  // Classic scrollbars can slightly widen a constrained menu; re-check horizontal offset after clamping.
  let dx = layout.dx
  if (layout.overflow) {
    const constrainedWidth = el.offsetWidth || contentWidth
    if (Math.abs(constrainedWidth - contentWidth) > 0.5) {
      dx = resolveHorizontalPlacement({
        preferredAlign: layout.align,
        side: layout.side,
        anchor: anchorRect,
        clip: box,
        contentWidth: constrainedWidth,
        scaleX,
      }).dx
    }
  }

  const nextTranslate = dx || layout.dy ? `${dx}px ${layout.dy}px` : ''
  if (el.style.translate !== nextTranslate) {
    el.style.translate = nextTranslate
  }

  if (list && savedListScroll > 0) list.scrollTop = savedListScroll
  if (card && savedCardScroll > 0) card.scrollTop = savedCardScroll
  if (savedElScroll > 0) el.scrollTop = savedElScroll

  applyPopoverSubmenuLayouts(el, {
    clip: box,
    scaleX,
    scaleY,
    overflow: layout.overflow,
  })

  return layout
}

export interface SubmenuLayoutInput {
  /** Preferred expansion side (`'right'` by default, or `'left'` for nested left-side submenus). */
  preferredSide?: SubmenuSide
  /** Viewport rect of the `.ui-as-menu__sub` row containing `.ui-as-menu__subpanel`. */
  row: PopoverRect
  /** Clipping box in viewport coordinates. */
  clip: PopoverRect
  /** Natural unconstrained width of the subpanel in CSS pixels. */
  contentWidth: number
  /** Natural unconstrained height of the subpanel in CSS pixels. */
  contentHeight: number
  /** Viewport-to-CSS-pixel horizontal scale factor (defaults to 1). */
  scaleX?: number
  /** Viewport-to-CSS-pixel vertical scale factor (defaults to 1). */
  scaleY?: number
  gap?: number
  topOffset?: number
  margin?: number
}

export interface SubmenuLayout {
  side: SubmenuSide
  /** Horizontal translation in CSS pixels to stay inside `clip` when neither side fits cleanly. */
  dx: number
  /** Vertical translation in CSS pixels to stay inside `clip` vertically. */
  dy: number
  /** Maximum usable width in CSS pixels inside `clip`, or null if clip is empty. */
  maxWidth: number | null
  /** Maximum usable height in CSS pixels inside `clip`, or null if clip is empty. */
  maxHeight: number | null
  /** Whether the natural height exceeds `maxHeight` and requires vertical scrolling. */
  overflow: boolean
}

/**
 * Computes side (`right` vs `left`), edge-clamping translation (`dx`, `dy`), and maximum
 * dimensions for a `.ui-as-menu__subpanel` inside its clipping box so flyout submenus flip
 * cleanly away from sidebars and container edges instead of getting clipped.
 */
export function resolveSubmenuLayout({
  preferredSide = 'right',
  row,
  clip,
  contentWidth,
  contentHeight,
  scaleX = 1,
  scaleY = 1,
  gap = SUBMENU_GAP,
  topOffset = SUBMENU_TOP_OFFSET,
  margin = POPOVER_MARGIN,
}: SubmenuLayoutInput): SubmenuLayout {
  const clipW = clip.right - clip.left
  const clipH = clip.bottom - clip.top
  if (clipW <= 0 || clipH <= 0) {
    return {
      side: preferredSide,
      dx: 0,
      dy: 0,
      maxWidth: null,
      maxHeight: null,
      overflow: false,
    }
  }

  const sx = scaleX > 0 && Number.isFinite(scaleX) ? scaleX : 1
  const sy = scaleY > 0 && Number.isFinite(scaleY) ? scaleY : 1
  const marginX = Math.min(margin * sx, clipW / 2)
  const marginY = Math.min(margin * sy, clipH / 2)
  const usableLeft = clip.left + marginX
  const usableRight = clip.right - marginX
  const usableTop = clip.top + marginY
  const usableBottom = clip.bottom - marginY

  const maxWidth = Math.max(0, Math.floor((usableRight - usableLeft) / sx))
  const maxHeight = Math.max(0, Math.floor((usableBottom - usableTop) / sy))
  const effectiveWidth = Math.min(Math.max(0, contentWidth), maxWidth)
  const widthPx = effectiveWidth * sx
  const needH = Math.ceil(Math.max(0, contentHeight))
  const overflow = needH > maxHeight
  const effectiveHeightPx = Math.min(needH, maxHeight) * sy

  const gapPx = gap * sx
  const rightLeft = row.right + gapPx
  const rightRight = rightLeft + widthPx
  const rightOverflow = Math.max(0, rightRight - usableRight) + Math.max(0, usableLeft - rightLeft)

  const leftRight = row.left - gapPx
  const leftLeft = leftRight - widthPx
  const leftOverflow = Math.max(0, leftRight - usableRight) + Math.max(0, usableLeft - leftLeft)

  let side: SubmenuSide = preferredSide
  if (preferredSide === 'right' && rightOverflow > 0 && leftOverflow < rightOverflow) {
    side = 'left'
  } else if (preferredSide === 'left' && leftOverflow > 0 && rightOverflow < leftOverflow) {
    side = 'right'
  }

  const chosenLeft = side === 'right' ? rightLeft : leftLeft
  const chosenRight = side === 'right' ? rightRight : leftRight
  let dxPx = 0
  if (chosenRight > usableRight) dxPx = usableRight - chosenRight
  if (chosenLeft + dxPx < usableLeft) dxPx = usableLeft - chosenLeft

  const naturalTop = row.top + topOffset * sy
  const naturalBottom = naturalTop + effectiveHeightPx
  let dyPx = 0
  if (naturalBottom > usableBottom) dyPx = usableBottom - naturalBottom
  if (naturalTop + dyPx < usableTop) dyPx = usableTop - naturalTop

  return {
    side,
    dx: cleanOffset(dxPx / sx),
    dy: cleanOffset(dyPx / sy),
    maxWidth,
    maxHeight,
    overflow,
  }
}

/**
 * Resolves the clipping box bounding a submenu row, starting outside the enclosing `.ui-as-popover`
 * (or standalone `.ui-as-menu`) so the menu's own list containers are never treated as clipping bounds.
 */
export function resolveSubmenuClipBox(subEl: HTMLElement): PopoverRect {
  const popover =
    typeof subEl.closest === 'function' ? subEl.closest<HTMLElement>('.ui-as-popover') : null
  if (popover) return resolvePopoverClipBox(popover)

  let host: HTMLElement = subEl
  for (let node = subEl.parentElement; node; node = node.parentElement) {
    if (
      node.classList.contains('ui-as-menu__list') ||
      node.classList.contains('ui-as-menu__subpanel') ||
      node.classList.contains('ui-as-menu__sub') ||
      node.classList.contains('ui-as-menu')
    ) {
      host = node
      continue
    }
    break
  }
  return resolvePopoverClipBox(host)
}

/** Clears flyout placement attributes and inline bounds from a `.ui-as-menu__subpanel`. */
export function clearSubmenuLayout(subpanel: HTMLElement): void {
  delete subpanel.dataset.subSide
  subpanel.style.translate = ''
  subpanel.style.minWidth = ''
  subpanel.style.removeProperty('--as-subpanel-max-w')
  subpanel.style.removeProperty('--as-subpanel-max-h')
}

/**
 * Measures a `.ui-as-menu__sub` row and its direct `.ui-as-menu__subpanel` against its clipping
 * box, flipping to the left when the right side is obstructed (e.g. next to a side panel) and
 * clamping horizontally/vertically inside the clip bounds.
 */
export function applySubmenuLayout(
  subEl: HTMLElement,
  options?: { clip?: PopoverRect; scaleX?: number; scaleY?: number },
): SubmenuLayout | null {
  const subpanel = subEl.querySelector<HTMLElement>(':scope > .ui-as-menu__subpanel')
  if (!subpanel) return null

  const popover =
    typeof subEl.closest === 'function' ? subEl.closest<HTMLElement>('.ui-as-popover') : null
  if (popover?.hasAttribute('data-overflow') || getComputedStyle(subpanel).position === 'static') {
    clearSubmenuLayout(subpanel)
    return null
  }

  const subList = subpanel.querySelector<HTMLElement>(':scope > .ui-as-menu__list')
  const savedScroll = subList?.scrollTop ?? 0

  clearSubmenuLayout(subpanel)

  const clip = options?.clip ?? resolveSubmenuClipBox(subEl)
  const rowRect = subEl.getBoundingClientRect()
  const scaleX =
    subEl.offsetWidth > 0 && rowRect.width > 0
      ? rowRect.width / subEl.offsetWidth
      : (options?.scaleX ?? 1)
  const scaleY =
    subEl.offsetHeight > 0 && rowRect.height > 0
      ? rowRect.height / subEl.offsetHeight
      : (options?.scaleY ?? 1)

  const subRect = subpanel.getBoundingClientRect()
  const contentWidth = subpanel.offsetWidth || (scaleX > 0 ? subRect.width / scaleX : subRect.width)
  const contentHeight =
    subpanel.offsetHeight || (scaleY > 0 ? subRect.height / scaleY : subRect.height)

  const parentSubpanel =
    typeof subEl.parentElement?.closest === 'function'
      ? subEl.parentElement.closest<HTMLElement>('.ui-as-menu__subpanel')
      : null
  const preferredSide: SubmenuSide = parentSubpanel?.dataset.subSide === 'left' ? 'left' : 'right'

  const layout = resolveSubmenuLayout({
    preferredSide,
    row: rowRect,
    clip,
    contentWidth,
    contentHeight,
    scaleX,
    scaleY,
  })

  subpanel.dataset.subSide = layout.side
  if (layout.maxWidth !== null && contentWidth > layout.maxWidth) {
    subpanel.style.minWidth = '0px'
    subpanel.style.setProperty('--as-subpanel-max-w', `${layout.maxWidth}px`)
  }
  if (layout.maxHeight !== null) {
    subpanel.style.setProperty('--as-subpanel-max-h', `${layout.maxHeight}px`)
  }
  if (layout.dx || layout.dy) {
    subpanel.style.translate = `${layout.dx}px ${layout.dy}px`
  }

  if (subList && savedScroll > 0) subList.scrollTop = savedScroll

  return layout
}

/** Updates placement for every `.ui-as-menu__sub` inside a popover element. */
export function applyPopoverSubmenuLayouts(
  popoverEl: HTMLElement,
  options?: { clip?: PopoverRect; scaleX?: number; scaleY?: number; overflow?: boolean },
): void {
  const subs =
    typeof popoverEl.querySelectorAll === 'function'
      ? popoverEl.querySelectorAll<HTMLElement>('.ui-as-menu__sub')
      : []
  const overflow = options?.overflow ?? popoverEl.hasAttribute('data-overflow')
  for (const sub of subs) {
    if (overflow) {
      const subpanel = sub.querySelector<HTMLElement>(':scope > .ui-as-menu__subpanel')
      if (subpanel) clearSubmenuLayout(subpanel)
      continue
    }
    applySubmenuLayout(sub, {
      clip: options?.clip,
      scaleX: options?.scaleX,
      scaleY: options?.scaleY,
    })
  }
}

/**
 * Measures a `DateRangePicker` dialog panel (`.ui-drpc__panel`) against its anchor and clipping
 * container, constrains its width via `--ui-drpc-panel-max-w` so narrow panes drop cleanly to the
 * single-month layout before overflowing, and applies horizontal/vertical flip, edge clamping, and
 * max-height constraints.
 */
export function applyDateRangePanelLayout(
  el: HTMLElement,
  preferredAlign: AffectPopoverAlign,
): PopoverLayout | null {
  const anchor = resolvePopoverAnchor(el)
  if (!anchor) return null

  const clipEl = el.querySelector<HTMLElement>(':scope > .ui-drpc__clip')
  const savedScroll = clipEl?.scrollTop ?? 0

  if (el.style.left) el.style.left = ''
  if (el.style.right) el.style.right = ''
  el.style.removeProperty('--ui-drpc-panel-max-w')
  el.style.removeProperty('--ui-drpc-panel-max-h')
  el.removeAttribute('data-overflow')

  const box = resolvePopoverClipBox(el)
  const anchorRect = anchor.getBoundingClientRect()
  const scaleX = anchor.offsetWidth > 0 ? anchorRect.width / anchor.offsetWidth : 1
  const scaleY = anchor.offsetHeight > 0 ? anchorRect.height / anchor.offsetHeight : 1

  // Cap panel width to the clipping container before reading natural dimensions so the panel's
  // narrow single-month container query resolves before horizontal and vertical placement.
  const maxWidth = resolvePopoverMaxWidth(box, scaleX)
  if (maxWidth !== null && maxWidth > 0) {
    el.style.setProperty('--ui-drpc-panel-max-w', `${maxWidth}px`)
  }

  const elRect = el.getBoundingClientRect()
  const contentWidth = el.offsetWidth || (scaleX > 0 ? elRect.width / scaleX : elRect.width)
  const contentHeight = el.offsetHeight || (scaleY > 0 ? elRect.height / scaleY : elRect.height)

  const layout = resolvePopoverLayout({
    preferredSide: 'bottom',
    preferredAlign,
    anchor: anchorRect,
    clip: box,
    contentWidth,
    contentHeight,
    scaleX,
    scaleY,
  })

  // Apply data-side / data-align only when changed so re-measuring a top-flipped date picker
  // never toggles data-side across a layout read and restarts its CSS entry animation.
  if (el.dataset.side !== layout.side) {
    el.dataset.side = layout.side
  }
  if (el.dataset.align !== layout.align) {
    el.dataset.align = layout.align
  }
  if (layout.maxHeight !== null) {
    el.style.setProperty('--ui-drpc-panel-max-h', `${layout.maxHeight}px`)
  }
  el.toggleAttribute('data-overflow', layout.overflow)

  const nextTranslate = layout.dx || layout.dy ? `${layout.dx}px ${layout.dy}px` : ''
  if (el.style.translate !== nextTranslate) {
    el.style.translate = nextTranslate
  }

  if (clipEl && savedScroll > 0) clipEl.scrollTop = savedScroll

  return layout
}

/**
 * Returns the original event target before Shadow DOM retargeting (`composedPath()[0]`), falling
 * back to `event.target` when `composedPath` is unavailable or empty.
 */
export function eventOriginTarget(
  event: Pick<Event, 'target'> & { composedPath?: () => EventTarget[] },
): EventTarget | null {
  if (typeof event.composedPath === 'function') {
    const path = event.composedPath()
    if (path.length > 0) return path[0] ?? event.target
  }
  return event.target
}

/**
 * Returns true when `event` originated at or inside `container`, piercing open Shadow DOM
 * boundaries via `composedPath()` so document-level outside-click handlers work inside
 * protected Shadow DOM dialogs and surfaces.
 */
export function eventTargetsContainer(
  event: Pick<Event, 'target'> & { composedPath?: () => EventTarget[] },
  container: Node | null | undefined,
): boolean {
  if (!container) return false
  if (typeof event.composedPath === 'function') {
    const path = event.composedPath()
    if (path.length > 0) return path.includes(container)
  }
  const target = event.target
  return target !== null && typeof target === 'object' && 'nodeType' in target
    ? container.contains(target as Node)
    : false
}

/**
 * Returns the active element within `node`'s root (ShadowRoot or Document), avoiding the
 * shadow-host retargeting of `document.activeElement` when focus sits inside a protected dialog.
 */
export function activeElementInRoot(node: Node | null | undefined): Element | null {
  const root = node?.getRootNode?.()
  if (root && 'activeElement' in root) {
    return (root as Document | ShadowRoot).activeElement
  }
  return typeof document !== 'undefined' ? document.activeElement : null
}

/**
 * Drills through open shadow roots starting from `root` to find the deepest focused element.
 */
export function deepActiveElement(
  root: { activeElement: Element | null } | null | undefined = typeof document !== 'undefined'
    ? document
    : null,
): Element | null {
  let active = root?.activeElement ?? null
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement
  }
  return active
}
