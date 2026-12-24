// Pure geometry helpers for segmented effort tracks with uneven, content-sized labels.
// Used by MorphEffort to drive both thumb placement and pointer drag hit-testing from
// real rendered button bounds instead of assuming equal-width columns.

export interface SegmentBound {
  /** Left edge in the caller's coordinate space (track-local or viewport clientX). */
  readonly left: number
  /** Rendered width of the segment button (>= 0). */
  readonly width: number
}

export interface ThumbGeometry {
  readonly x: number
  readonly width: number
}

export interface SegmentHitResult {
  /** Clamped normalized position across the track in [0, 1]. */
  readonly rel: number
  /** Continuous floating index across segment centers in [0, count - 1]. */
  readonly floatPos: number
  /** Discrete selected segment index in [0, count - 1]. */
  readonly snapIdx: number
}

/** Synthesizes equal-width segment bounds as a fallback before DOM layout is available. */
export function computeEqualSegments(
  trackLeft: number,
  trackWidth: number,
  count: number,
): SegmentBound[] {
  const n = Math.max(0, Math.trunc(count))
  if (n === 0) return []
  const safeWidth = Number.isFinite(trackWidth) && trackWidth > 0 ? trackWidth : 0
  const safeLeft = Number.isFinite(trackLeft) ? trackLeft : 0
  const cell = safeWidth / n
  const out: SegmentBound[] = []
  for (let i = 0; i < n; i++) {
    out.push({ left: safeLeft + i * cell, width: cell })
  }
  return out
}

/**
 * Converts viewport client rects of segment buttons into track-local layout bounds,
 * compensating for CSS transform scaling (e.g. popover open scale animations) and
 * horizontal scroll offset inside the track.
 */
export function normalizeSegmentBounds(
  trackRectLeft: number,
  trackClientWidth: number,
  trackRectWidth: number,
  scrollLeft: number,
  itemRects: readonly SegmentBound[],
): SegmentBound[] {
  if (itemRects.length === 0) return []
  const rawScaleX =
    Number.isFinite(trackClientWidth) &&
    trackClientWidth > 0 &&
    Number.isFinite(trackRectWidth) &&
    trackRectWidth > 0
      ? trackRectWidth / trackClientWidth
      : 1
  // Ignore subpixel rounding jitter between integer clientWidth and float bounding rect width.
  const scaleX = Math.abs(rawScaleX - 1) > 0.01 ? rawScaleX : 1
  const safeTrackLeft = Number.isFinite(trackRectLeft) ? trackRectLeft : 0
  const safeScroll = Number.isFinite(scrollLeft) ? scrollLeft : 0

  return itemRects.map((rect) => {
    const rawLeft = Number.isFinite(rect.left) ? rect.left : safeTrackLeft
    const rawWidth = Number.isFinite(rect.width) && rect.width > 0 ? rect.width : 0
    return {
      left: (rawLeft - safeTrackLeft) / scaleX + safeScroll,
      width: rawWidth / scaleX,
    }
  })
}

/** Computes thumb translateX and width for the active segment from real segment bounds. */
export function computeThumbGeometry(
  segments: readonly SegmentBound[],
  activeIdx: number,
): ThumbGeometry | null {
  if (segments.length === 0) return null
  const idx = Math.max(0, Math.min(segments.length - 1, Math.trunc(activeIdx)))
  const seg = segments[idx]
  if (!seg || !Number.isFinite(seg.left) || !Number.isFinite(seg.width) || seg.width <= 0) {
    return null
  }
  return { x: seg.left, width: seg.width }
}

/**
 * Thumb geometry at a continuous position between segment centers, such as `floatPos` of a drag:
 * its center and width run evenly from one segment's to the next one's.
 */
export function computeThumbGeometryAt(
  segments: readonly SegmentBound[],
  position: number,
): ThumbGeometry | null {
  const pos = Math.max(0, Math.min(segments.length - 1, Number.isFinite(position) ? position : 0))
  const from = computeThumbGeometry(segments, Math.floor(pos))
  const to = computeThumbGeometry(segments, Math.ceil(pos))
  if (!from || !to) return null
  const part = pos - Math.floor(pos)
  return {
    x: from.x + (to.x - from.x) * part,
    width: from.width + (to.width - from.width) * part,
  }
}

/**
 * Resolves the active segment index and continuous track metrics for a pointer X coordinate
 * against real (potentially uneven) segment bounds. Both `pointermove` and `pointerup` call
 * this synchronously so highlighted and committed tiers always match button edges 1:1.
 */
export function hitTestSegments(
  segments: readonly SegmentBound[],
  pointerX: number,
): SegmentHitResult {
  const n = segments.length
  if (n <= 1) return { rel: 0, floatPos: 0, snapIdx: 0 }

  const first = segments[0]!
  const last = segments[n - 1]!
  const trackLeft = first.left
  const trackRight = last.left + Math.max(0, last.width)
  const trackWidth = Math.max(1e-6, trackRight - trackLeft)

  const x = Number.isFinite(pointerX) ? pointerX : trackLeft
  const rel = Math.max(0, Math.min(1, (x - trackLeft) / trackWidth))

  let snapIdx: number
  if (x <= first.left) {
    snapIdx = 0
  } else if (x >= trackRight) {
    snapIdx = n - 1
  } else {
    snapIdx = n - 1
    for (let i = 0; i < n; i++) {
      const seg = segments[i]!
      const segRight = seg.left + Math.max(0, seg.width)
      if (x < segRight) {
        snapIdx = i
        break
      }
      const next = segments[i + 1]
      if (next && x < next.left) {
        const midpoint = (segRight + next.left) / 2
        snapIdx = x < midpoint ? i : i + 1
        break
      }
    }
  }

  // Interpolate floatPos smoothly across actual segment centers.
  const firstCenter = first.left + Math.max(0, first.width) / 2
  const lastCenter = last.left + Math.max(0, last.width) / 2
  let floatPos: number
  if (x <= firstCenter) {
    floatPos = 0
  } else if (x >= lastCenter) {
    floatPos = n - 1
  } else {
    floatPos = n - 1
    for (let i = 0; i < n - 1; i++) {
      const cur = segments[i]!
      const next = segments[i + 1]!
      const c0 = cur.left + Math.max(0, cur.width) / 2
      const c1 = next.left + Math.max(0, next.width) / 2
      if (x <= c1) {
        const span = Math.max(1e-6, c1 - c0)
        floatPos = Math.max(0, Math.min(n - 1, i + (x - c0) / span))
        break
      }
    }
  }

  return { rel, floatPos, snapIdx }
}
