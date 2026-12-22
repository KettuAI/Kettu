import type { SidebarPage } from './settings'

/** Ordered explorer sections rendered inside the Activity bar panel. */
export const ACTIVITY_VIEW_IDS = ['needsYou', 'bots', 'pinned', 'projects'] as const
export type ActivityViewId = (typeof ACTIVITY_VIEW_IDS)[number]

/** Fixed height of each collapsible explorer view header (px). */
export const ACTIVITY_VIEW_HEADER_HEIGHT = 30

/** Minimum body height kept visible when resizing an open explorer view (px). */
export const MIN_ACTIVITY_VIEW_BODY_HEIGHT = 48

/** Minimum total height (header + body) of an open explorer view when resized (px). */
export const MIN_ACTIVITY_VIEW_HEIGHT = ACTIVITY_VIEW_HEADER_HEIGHT + MIN_ACTIVITY_VIEW_BODY_HEIGHT

/** Maximum persisted height accepted from client storage (px). */
export const MAX_ACTIVITY_VIEW_HEIGHT = 2000

export type ActivityViewCollapsedMap = Partial<Record<ActivityViewId, boolean>>
export type ActivityViewHeightsMap = Partial<Record<ActivityViewId, number>>

export interface ActivityViewEntry {
  id: ActivityViewId
  open: boolean
}

/**
 * Flex sizing mode for a single explorer view section in the Activity bar panel:
 * - `'collapsed'`: folded header only (`flex: 0 0 auto`).
 * - `'fixed'`: open intermediate view with an explicit user-dragged pixel height.
 * - `'fit'`: open non-last view sized to its content up to a 44% cap so open views below keep space.
 * - `'natural'`: last open view followed by collapsed views; sizes naturally to its content without
 *   the 44% cap, shrinks and scrolls when taller than remaining space, and never absorbs empty space
 *   that would push trailing folded headers to the bottom.
 * - `'grow'`: last open view with no collapsed views after it; fills all remaining panel height.
 */
export type ActivityViewSizingMode = 'collapsed' | 'fixed' | 'fit' | 'natural' | 'grow'

export interface ActivityViewLayout {
  id: ActivityViewId
  open: boolean
  mode: ActivityViewSizingMode
  /** Explicit pixel height when `mode === 'fixed'`; `undefined` otherwise. */
  height: number | undefined
}

/**
 * Resolves the flex sizing mode and optional fixed pixel height for every visible explorer view in
 * display order. Only a last open view at the end of the list grows to absorb remaining space; when
 * collapsed views follow the last open view, it sizes naturally to its content instead so folded
 * headers sit directly below it.
 */
export function resolveActivityViewLayouts(
  views: readonly ActivityViewEntry[],
  customHeights: ActivityViewHeightsMap = {},
): ActivityViewLayout[] {
  const lastOpenIdx = views.findLastIndex((v) => v.open)
  const hasCollapsedAfterLastOpen = lastOpenIdx >= 0 && lastOpenIdx < views.length - 1

  return views.map((view, index) => {
    if (!view.open) {
      return { id: view.id, open: false, mode: 'collapsed', height: undefined }
    }
    if (index === lastOpenIdx) {
      return {
        id: view.id,
        open: true,
        mode: hasCollapsedAfterLastOpen ? 'natural' : 'grow',
        height: undefined,
      }
    }
    const rawHeight = customHeights[view.id]
    const height =
      typeof rawHeight === 'number' &&
      Number.isFinite(rawHeight) &&
      rawHeight >= MIN_ACTIVITY_VIEW_HEIGHT
        ? Math.round(rawHeight)
        : undefined
    if (height !== undefined) {
      return { id: view.id, open: true, mode: 'fixed', height }
    }
    return { id: view.id, open: true, mode: 'fit', height: undefined }
  })
}

export function isActivityViewId(value: unknown): value is ActivityViewId {
  return (ACTIVITY_VIEW_IDS as readonly unknown[]).includes(value)
}

/** Reads persisted per-client fold flags for Activity bar explorer views. */
export function readActivityViewCollapsed(raw: unknown): ActivityViewCollapsedMap {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const out: ActivityViewCollapsedMap = {}
  for (const id of ACTIVITY_VIEW_IDS) {
    const value = (raw as Record<string, unknown>)[id]
    if (typeof value === 'boolean') out[id] = value
  }
  return out
}

/** Reads persisted per-client custom heights for Activity bar explorer views. */
export function readActivityViewHeights(raw: unknown): ActivityViewHeightsMap {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const out: ActivityViewHeightsMap = {}
  for (const id of ACTIVITY_VIEW_IDS) {
    const value = (raw as Record<string, unknown>)[id]
    if (
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= MIN_ACTIVITY_VIEW_HEIGHT &&
      value <= MAX_ACTIVITY_VIEW_HEIGHT
    ) {
      out[id] = Math.round(value)
    }
  }
  return out
}

export interface ClampActivityViewHeightInput {
  /** Requested total view height in px (including its 30 px header). */
  desiredHeight: number
  /** Total height of the `.kettu-ab-views` container in px. */
  containerHeight: number
  /** Number of other currently open views in the container. */
  otherOpenViews: number
  /** Number of currently folded views in the container. */
  foldedViews: number
  /** Reserved pixel heights already assigned to other fixed open views, if any. */
  otherFixedHeight?: number
}

/**
 * Clamps a dragged explorer view height so neither the dragged view nor sibling views collapse
 * past their minimum readable height.
 */
export function clampActivityViewHeight(input: ClampActivityViewHeightInput): number {
  const {
    desiredHeight,
    containerHeight,
    otherOpenViews,
    foldedViews,
    otherFixedHeight = 0,
  } = input
  const reserved =
    foldedViews * ACTIVITY_VIEW_HEADER_HEIGHT +
    otherOpenViews * MIN_ACTIVITY_VIEW_HEIGHT +
    otherFixedHeight
  const maxHeight = Math.max(MIN_ACTIVITY_VIEW_HEIGHT, Math.floor(containerHeight - reserved))
  return Math.max(MIN_ACTIVITY_VIEW_HEIGHT, Math.min(maxHeight, Math.round(desiredHeight)))
}

export interface ActivitySashDragInput {
  /** Ordered visible views currently rendered in the panel. */
  views: readonly ActivityViewEntry[]
  /** Index of the lower view whose top border is being dragged (1..views.length - 1). */
  sashIndex: number
  /** Measured heights (px) of each open view when the drag started. */
  startHeights: Readonly<Partial<Record<ActivityViewId, number>>>
  /** Total container height (px). */
  containerHeight: number
  /** Vertical pointer delta from drag start (px, positive = down). */
  deltaY: number
  /** Existing custom heights before this drag. */
  currentCustomHeights: ActivityViewHeightsMap
  /** Height of a view's header (px), which grows with the interface text size. */
  headerHeight?: number
}

export interface ActivitySashDragResult {
  /** Updated custom height map to apply and persist. */
  heights: ActivityViewHeightsMap
  /** The upper open view being resized, if a draggable pair exists. */
  upperId: ActivityViewId | null
  /** The lower open view absorbing the resize, if a draggable pair exists. */
  lowerId: ActivityViewId | null
}

/**
 * Finds the nearest open view at or above `sashIndex - 1` and the nearest open view at or below
 * `sashIndex`, then applies `deltaY` with clamping so both views stay at or above their minimums.
 */
export function computeActivitySashDrag(input: ActivitySashDragInput): ActivitySashDragResult {
  const { views, sashIndex, startHeights, containerHeight, deltaY, currentCustomHeights } = input
  const headerHeight = input.headerHeight ?? ACTIVITY_VIEW_HEADER_HEIGHT
  const minHeight = headerHeight + MIN_ACTIVITY_VIEW_BODY_HEIGHT
  let upperIdx = -1
  for (let i = sashIndex - 1; i >= 0; i--) {
    if (views[i]?.open) {
      upperIdx = i
      break
    }
  }
  let lowerIdx = -1
  for (let i = sashIndex; i < views.length; i++) {
    if (views[i]?.open) {
      lowerIdx = i
      break
    }
  }
  if (upperIdx < 0 || lowerIdx < 0) {
    return { heights: { ...currentCustomHeights }, upperId: null, lowerId: null }
  }

  const upperId = views[upperIdx]!.id
  const lowerId = views[lowerIdx]!.id
  const lastOpenIdx = views.findLastIndex((v) => v.open)
  const startUpper = startHeights[upperId] ?? minHeight
  const startLower = startHeights[lowerId] ?? minHeight
  const combined = startUpper + startLower

  // Sum space occupied by views outside the active pair so the pair stays within the container.
  let outsideHeight = 0
  for (let i = 0; i < views.length; i++) {
    if (i === upperIdx || i === lowerIdx) continue
    const v = views[i]!
    outsideHeight += v.open ? (startHeights[v.id] ?? minHeight) : headerHeight
  }
  const availableForPair = Math.floor(containerHeight - outsideHeight)
  const pairMax = Math.max(
    minHeight * 2,
    lowerIdx === lastOpenIdx ? availableForPair : Math.min(combined, availableForPair),
  )
  const maxUpper = Math.max(minHeight, pairMax - minHeight)
  const nextUpper = Math.max(minHeight, Math.min(maxUpper, Math.round(startUpper + deltaY)))
  const nextLower = Math.max(minHeight, Math.round(pairMax - nextUpper))

  const nextHeights: ActivityViewHeightsMap = { ...currentCustomHeights, [upperId]: nextUpper }
  // The last open view stays flexible (grow when last visible, natural when collapsed views follow).
  if (lowerIdx === lastOpenIdx) {
    delete nextHeights[lowerId]
  } else {
    nextHeights[lowerId] = nextLower
  }
  return { heights: nextHeights, upperId, lowerId }
}

/** Resets custom heights for a sash double-click so views return to natural content-fit sizing. */
export function resetActivityViewHeights(
  current: ActivityViewHeightsMap,
  targetIds?: readonly ActivityViewId[],
): ActivityViewHeightsMap {
  if (!targetIds || targetIds.length === 0) return {}
  const next: ActivityViewHeightsMap = { ...current }
  for (const id of targetIds) delete next[id]
  return next
}

/**
 * Reorders `fullOrder` when dragging a visible page from `fromIndex` to `toIndex` within
 * `visiblePages`, preserving the relative slots of hidden and unavailable pages.
 */
export function reorderVisibleSidebarPages(
  fullOrder: readonly SidebarPage[],
  visiblePages: readonly SidebarPage[],
  fromIndex: number,
  toIndex: number,
): SidebarPage[] | null {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= visiblePages.length ||
    toIndex >= visiblePages.length
  ) {
    return null
  }
  const moving = visiblePages[fromIndex]
  const target = visiblePages[toIndex]
  if (!moving || !target || moving === target) return null

  const next = [...fullOrder]
  const fromFull = next.indexOf(moving)
  if (fromFull < 0) return null
  next.splice(fromFull, 1)
  const toFull = next.indexOf(target)
  if (toFull < 0) return null
  next.splice(fromIndex < toIndex ? toFull + 1 : toFull, 0, moving)
  return next
}
