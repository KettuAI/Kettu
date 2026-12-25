// Pure 2D spatial geometry shared by the canvas and diagram editors: snapping with alignment
// guides, marquee selection, reading-order row tidying, axis locking and new-item placement.

export interface SpaceBox {
  x: number
  y: number
  width: number
  height: number
}

export interface SpacePoint {
  x: number
  y: number
}

export interface SpaceItem extends SpaceBox {
  id: string
}

export interface SnapGuide {
  /** 'x' for a vertical guide line at x = at; 'y' for a horizontal guide line at y = at. */
  axis: 'x' | 'y'
  at: number
  from: number
  to: number
}

export interface SnapResult {
  dx: number
  dy: number
  guides: SnapGuide[]
}

/** Which axis `snapBox` snaps and emits alignment guides on. */
export type SnapAxis = 'x' | 'y' | 'both'

export interface SnapOptions {
  /** Restrict snapping and guides to a single axis (e.g. during Shift-constrained drags). */
  axis?: SnapAxis
}

export interface TidyOptions {
  /** Horizontal gap between adjacent items in a row, in space units. */
  columnGap?: number
  /** Vertical gap between rows, in space units. */
  rowGap?: number
  /** Target viewport aspect ratio (width / height) used to pick balanced row breaks. */
  aspect?: number
  /** Maximum vertical offset for items to still count as belonging to the same reading row. */
  rowThreshold?: number
}

export interface PlacedPosition {
  id: string
  x: number
  y: number
}

export const DEFAULT_COLUMN_GAP = 120
export const DEFAULT_ROW_GAP = 190
export const DEFAULT_ROW_THRESHOLD = 200
const DEFAULT_ASPECT = 16 / 9
const GUIDE_EPSILON = 0.5

/** The smallest box enclosing every box in `boxes`, or null when empty. */
export function unionBoxes(boxes: readonly SpaceBox[]): SpaceBox | null {
  if (boxes.length === 0) return null
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const b of boxes) {
    left = Math.min(left, b.x)
    top = Math.min(top, b.y)
    right = Math.max(right, b.x + b.width)
    bottom = Math.max(bottom, b.y + b.height)
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/** Whether two boxes strictly overlap in area. */
export function boxesOverlap(a: SpaceBox, b: SpaceBox): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

/** Whether point (`x`, `y`) lies on or inside `box`. */
export function pointInBox(box: SpaceBox, x: number, y: number): boolean {
  return x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height
}

/** Normalized non-negative box from a marquee drag's start and end points. */
export function marqueeRect(start: SpacePoint, end: SpacePoint): SpaceBox {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  }
}

/** Ids of items overlapping the marquee rectangle from `start` to `end`, keeping input order. */
export function selectInMarquee<T extends SpaceItem>(
  items: readonly T[],
  start: SpacePoint,
  end: SpacePoint,
): string[] {
  const rect = marqueeRect(start, end)
  return items.filter((item) => boxesOverlap(item, rect)).map((item) => item.id)
}

/** The axis a Shift-drag locks onto; horizontal wins ties, matching `constrainAxis`. */
export function dominantAxis(dx: number, dy: number): 'x' | 'y' {
  return Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y'
}

/** Locks a drag delta to the dominant axis (horizontal or vertical), as Shift-drag does. */
export function constrainAxis(dx: number, dy: number): SpacePoint {
  return dominantAxis(dx, dy) === 'x' ? { x: dx, y: 0 } : { x: 0, y: dy }
}

function axisStops(box: SpaceBox, axis: 'x' | 'y'): [number, number, number] {
  const start = axis === 'x' ? box.x : box.y
  const size = axis === 'x' ? box.width : box.height
  return [start, start + size / 2, start + size]
}

/**
 * Snaps `moving` to the edges and middles of `others` within `tolerance` space units on each
 * enabled axis, returning the shift and deduplicated alignment guides. When a center line aligns
 * on an axis, edge guides on that axis are omitted so equal-sized boxes do not show redundant
 * lines across labels.
 */
export function snapBox(
  moving: SpaceBox,
  others: readonly SpaceBox[],
  tolerance: number,
  options?: SnapOptions,
): SnapResult {
  if (others.length === 0 || tolerance <= 0) return { dx: 0, dy: 0, guides: [] }

  const snapX = options?.axis !== 'y'
  const snapY = options?.axis !== 'x'
  const xs = snapX ? axisStops(moving, 'x') : null
  const ys = snapY ? axisStops(moving, 'y') : null
  let bestDx: number | null = null
  let bestDy: number | null = null

  for (const other of others) {
    if (xs) {
      for (const target of axisStops(other, 'x')) {
        for (const source of xs) {
          const delta = target - source
          if (
            Math.abs(delta) <= tolerance &&
            (bestDx === null || Math.abs(delta) < Math.abs(bestDx))
          ) {
            bestDx = delta
          }
        }
      }
    }
    if (ys) {
      for (const target of axisStops(other, 'y')) {
        for (const source of ys) {
          const delta = target - source
          if (
            Math.abs(delta) <= tolerance &&
            (bestDy === null || Math.abs(delta) < Math.abs(bestDy))
          ) {
            bestDy = delta
          }
        }
      }
    }
  }

  const dx = bestDx ?? 0
  const dy = bestDy ?? 0
  const snapped: SpaceBox = {
    x: moving.x + dx,
    y: moving.y + dy,
    width: moving.width,
    height: moving.height,
  }
  const snappedX = snapX ? axisStops(snapped, 'x') : null
  const snappedY = snapY ? axisStops(snapped, 'y') : null

  const raw: SnapGuide[] = []
  for (const other of others) {
    if (snappedX) {
      for (const target of axisStops(other, 'x')) {
        if (snappedX.some((s) => Math.abs(s - target) < GUIDE_EPSILON)) {
          raw.push({
            axis: 'x',
            at: target,
            from: Math.min(other.y, snapped.y),
            to: Math.max(other.y + other.height, snapped.y + snapped.height),
          })
        }
      }
    }
    if (snappedY) {
      for (const target of axisStops(other, 'y')) {
        if (snappedY.some((s) => Math.abs(s - target) < GUIDE_EPSILON)) {
          raw.push({
            axis: 'y',
            at: target,
            from: Math.min(other.x, snapped.x),
            to: Math.max(other.x + other.width, snapped.x + snapped.width),
          })
        }
      }
    }
  }

  // Middles in line say it all: the edges of equal boxes would only clutter their labels.
  let filtered = raw
  for (const axis of ['x', 'y'] as const) {
    const center = axis === 'x' ? snapped.x + snapped.width / 2 : snapped.y + snapped.height / 2
    const middleGuides = filtered.filter(
      (g) => g.axis === axis && Math.abs(g.at - center) < GUIDE_EPSILON,
    )
    if (middleGuides.length > 0) {
      filtered = filtered.filter((g) => g.axis !== axis || middleGuides.includes(g))
    }
  }

  // Merge colinear guides on the same axis so overlapping spans draw as one clean line.
  const merged = new Map<string, SnapGuide>()
  for (const guide of filtered) {
    const key = `${guide.axis}:${Math.round(guide.at * 2)}`
    const prev = merged.get(key)
    merged.set(
      key,
      prev
        ? { ...guide, from: Math.min(prev.from, guide.from), to: Math.max(prev.to, guide.to) }
        : guide,
    )
  }

  return { dx, dy, guides: [...merged.values()] }
}

/**
 * Orders items top-to-bottom in visual rows and left-to-right within each row. Grouping by row
 * anchor avoids non-transitive comparator bugs when items step gradually downward.
 */
export function readingOrder<T extends SpaceItem>(
  items: readonly T[],
  rowThreshold = DEFAULT_ROW_THRESHOLD,
): T[] {
  if (items.length <= 1) return [...items]
  const indexed = items.map((item, index) => ({ item, index }))
  indexed.sort((a, b) => a.item.y - b.item.y || a.item.x - b.item.x || a.index - b.index)

  const rows: Array<typeof indexed> = []
  let currentRow: typeof indexed = []
  let rowAnchorY = 0
  for (const entry of indexed) {
    if (currentRow.length === 0) {
      currentRow = [entry]
      rowAnchorY = entry.item.y
    } else if (entry.item.y - rowAnchorY <= rowThreshold) {
      currentRow.push(entry)
    } else {
      rows.push(currentRow)
      currentRow = [entry]
      rowAnchorY = entry.item.y
    }
  }
  if (currentRow.length > 0) rows.push(currentRow)

  const out: T[] = []
  for (const row of rows) {
    row.sort((a, b) => a.item.x - b.item.x || a.item.y - b.item.y || a.index - b.index)
    for (const entry of row) out.push(entry.item)
  }
  return out
}

/**
 * Arranges `items` into even rows at their bounding box's top-left corner without changing their
 * reading order, choosing the row wrap width that fills a viewport of `aspect` best.
 */
export function tidyBoxes(
  items: readonly SpaceItem[],
  options: TidyOptions = {},
): PlacedPosition[] {
  if (items.length === 0) return []
  const columnGap = options.columnGap ?? DEFAULT_COLUMN_GAP
  const rowGap = options.rowGap ?? DEFAULT_ROW_GAP
  const rowThreshold = options.rowThreshold ?? DEFAULT_ROW_THRESHOLD
  const aspect =
    options.aspect !== undefined && Number.isFinite(options.aspect) && options.aspect > 0
      ? options.aspect
      : DEFAULT_ASPECT

  const ordered = readingOrder(items, rowThreshold)
  const origin = unionBoxes(ordered)!
  if (ordered.length === 1) {
    return [{ id: ordered[0]!.id, x: Math.round(origin.x), y: Math.round(origin.y) }]
  }

  const pack = (maxWidth: number): { at: SpacePoint[]; score: number } => {
    let x = 0
    let y = 0
    let rowHeight = 0
    let totalWidth = 0
    const at = ordered.map((item) => {
      if (x > 0 && x + item.width > maxWidth) {
        x = 0
        y += rowHeight + rowGap
        rowHeight = 0
      }
      const pos = { x, y }
      x += item.width + columnGap
      totalWidth = Math.max(totalWidth, x - columnGap)
      rowHeight = Math.max(rowHeight, item.height)
      return pos
    })
    const totalHeight = Math.max(1, y + rowHeight)
    const score = Math.min(aspect / Math.max(1, totalWidth), 1 / totalHeight)
    return { at, score }
  }

  // Try wrapping after every prefix length (1..N items in the first row).
  let best: { at: SpacePoint[]; score: number } | null = null
  let prefixWidth = 0
  for (let i = 0; i < ordered.length; i++) {
    prefixWidth += ordered[i]!.width + (i > 0 ? columnGap : 0)
    const candidate = pack(prefixWidth)
    if (!best || candidate.score > best.score) best = candidate
  }

  return ordered.map((item, i) => ({
    id: item.id,
    x: Math.round(origin.x + best!.at[i]!.x),
    y: Math.round(origin.y + best!.at[i]!.y),
  }))
}

/** Position for a newly added item on a page: beside the right edge of existing items, or (0, 0). */
export function nextFramePosition(
  existing: readonly SpaceBox[],
  gap = DEFAULT_COLUMN_GAP,
): SpacePoint {
  const bounds = unionBoxes(existing)
  if (!bounds) return { x: 0, y: 0 }
  return { x: Math.round(bounds.x + bounds.width + gap), y: Math.round(bounds.y) }
}
