// Pure layout engine for multiple floating side chat windows inside a session's main area.

import {
  placeWithin,
  SIDE_COL_GAP,
  SIDE_EDGE,
  SIDE_MARGIN,
  SIDE_MAX_HEIGHT,
  SIDE_MIN,
  SIDE_STACK_INSET,
  SIDE_STACK_PEEK,
  SIDE_TWO_COL_WIDTH,
  SIDE_WIDTH,
  type SidePlace,
} from '@renderer/stores/sides'

export interface AutoColumns {
  twoColumns: boolean
  /** Column 0 is right, column 1 is left. */
  cols: [string[], string[]]
  /** Keys of windows dragged or resized out of automatic layout. */
  free: string[]
}

export interface FloatPlacement {
  key: string
  /** Column index (0 = right, 1 = left) when participating in auto-layout; null when free. */
  column: 0 | 1 | null
  /** True when stacked behind the front window in its column. */
  back: boolean
  /** Stack depth behind the front window (`0` for front/free, `1..n` for back). */
  level: number
  /** Geometry in pixels relative to `.ks-side-area` bottom-right. */
  right: number
  bottom: number
  width: number
  /** Explicit pixel height for stacked back floats (or resized free floats); null for auto height. */
  height: number | null
  /** Max auto-growing height in pixels; null when fixed by stacking. */
  maxHeight: number | null
  zIndex: number
}

/** Splits open floating windows into auto-laid-out columns (1 or 2) and free windows. */
export function assignFloatColumns(
  keys: readonly string[],
  freeMap: Readonly<Record<string, SidePlace>>,
  areaWidth: number,
): AutoColumns {
  const twoColumns = areaWidth >= SIDE_TWO_COL_WIDTH
  const free: string[] = []
  const cols: [string[], string[]] = [[], []]
  let autoIndex = 0
  for (const key of keys) {
    if (freeMap[key]) {
      free.push(key)
    } else {
      cols[twoColumns ? ((autoIndex % 2) as 0 | 1) : 0].push(key)
      autoIndex += 1
    }
  }
  return { twoColumns, cols, free }
}

/** Finds which auto column (`0` or `1`) currently holds `key`, or `-1` if free/absent. */
export function columnOfFloat(
  keys: readonly string[],
  freeMap: Readonly<Record<string, SidePlace>>,
  areaWidth: number,
  key: string,
): 0 | 1 | -1 {
  const { cols } = assignFloatColumns(keys, freeMap, areaWidth)
  if (cols[0].includes(key)) return 0
  if (cols[1].includes(key)) return 1
  return -1
}

/**
 * Computes positions, sizes and z-indices for every open float inside an area of
 * `areaWidth x areaHeight`. Front floats auto-grow up to `maxHeight`; back floats peek
 * `SIDE_STACK_PEEK` px above their column's front float and inset `SIDE_STACK_INSET` px per layer.
 */
export function computeFloatLayout({
  keys,
  freeMap,
  frontMap,
  zOrder,
  measuredHeights,
  areaWidth,
  areaHeight,
}: {
  keys: readonly string[]
  freeMap: Readonly<Record<string, SidePlace>>
  frontMap: Readonly<Partial<Record<0 | 1, string>>>
  zOrder: readonly string[]
  measuredHeights: Readonly<Record<string, number>>
  areaWidth: number
  areaHeight: number
}): Map<string, FloatPlacement> {
  const result = new Map<string, FloatPlacement>()
  if (keys.length === 0) return result

  const safeW = Math.max(areaWidth, SIDE_WIDTH + 2 * SIDE_EDGE)
  const safeH = Math.max(areaHeight, SIDE_MIN.height + 2 * SIDE_EDGE)
  const { twoColumns, cols, free } = assignFloatColumns(keys, freeMap, areaWidth)

  // Assign z-order ranks to non-back windows (front auto windows and free windows) spaced by 5
  // so every column's stacked back windows sit strictly beneath their own front window.
  const rankMap = new Map<string, number>()
  let rank = 1
  for (const key of zOrder) {
    if (keys.includes(key) && !rankMap.has(key)) {
      rankMap.set(key, rank)
      rank += 1
    }
  }
  for (const key of keys) {
    if (!rankMap.has(key)) {
      rankMap.set(key, rank)
      rank += 1
    }
  }

  // Column width clamps gracefully if the main area is narrower than 420 + 28.
  const colWidth = twoColumns
    ? SIDE_WIDTH
    : Math.min(SIDE_WIDTH, Math.max(240, (areaWidth > 0 ? areaWidth : safeW) - 2 * SIDE_MARGIN))
  const edgeRight = areaWidth > 0 && areaWidth < colWidth + 2 * SIDE_EDGE ? SIDE_MARGIN : SIDE_EDGE

  for (const colIndex of [0, 1] as const) {
    const col = cols[colIndex]
    if (col.length === 0) continue
    const chosenFront = frontMap[colIndex]
    let frontKey = chosenFront && col.includes(chosenFront) ? chosenFront : col[col.length - 1]!
    if (!chosenFront || !col.includes(chosenFront)) {
      let bestRank = -1
      for (const id of col) {
        const r = rankMap.get(id) ?? 0
        if (r >= bestRank) {
          bestRank = r
          frontKey = id
        }
      }
    }
    const backKeys = col.filter((id) => id !== frontKey)
    const n = backKeys.length
    const baseRight = edgeRight + colIndex * (SIDE_WIDTH + SIDE_COL_GAP)
    const availableH = (areaHeight > 0 ? areaHeight : safeH) - 2 * SIDE_EDGE - n * SIDE_STACK_PEEK
    const frontMaxH = Math.max(
      Math.min(
        SIDE_MIN.height,
        Math.max(160, (areaHeight > 0 ? areaHeight : safeH) - 2 * SIDE_MARGIN),
      ),
      Math.min(SIDE_MAX_HEIGHT, availableH),
    )
    const frontZ = 10 + (rankMap.get(frontKey) ?? 1) * 5

    result.set(frontKey, {
      key: frontKey,
      column: colIndex,
      back: false,
      level: 0,
      right: baseRight,
      bottom: SIDE_EDGE,
      width: colWidth,
      height: null,
      maxHeight: frontMaxH,
      zIndex: frontZ,
    })

    const frontHeight = Math.min(
      frontMaxH,
      Math.max(SIDE_MIN.height, measuredHeights[frontKey] ?? 320),
    )
    const maxBackHeight = Math.max(
      frontHeight,
      (areaHeight > 0 ? areaHeight : safeH) - 2 * SIDE_EDGE,
    )

    backKeys.forEach((backKey, i) => {
      const lv = n - i
      const width = Math.max(180, colWidth - lv * 2 * SIDE_STACK_INSET)
      const right = baseRight + lv * SIDE_STACK_INSET
      const height = Math.min(maxBackHeight, frontHeight + lv * SIDE_STACK_PEEK)
      result.set(backKey, {
        key: backKey,
        column: colIndex,
        back: true,
        level: lv,
        right,
        bottom: SIDE_EDGE,
        width,
        height,
        maxHeight: null,
        zIndex: frontZ - lv,
      })
    })
  }

  for (const key of free) {
    const place = freeMap[key]!
    const hasArea = areaWidth > 0 && areaHeight > 0
    const fit = hasArea
      ? placeWithin(
          place,
          { width: areaWidth, height: areaHeight },
          measuredHeights[key] ?? place.height ?? 320,
        )
      : place
    const maxFreeHeight = hasArea
      ? Math.max(
          Math.min(SIDE_MIN.height, Math.max(0, areaHeight - 2 * SIDE_MARGIN)),
          Math.min(SIDE_MAX_HEIGHT, Math.max(0, areaHeight - 2 * SIDE_MARGIN)),
        )
      : SIDE_MAX_HEIGHT
    const zIndex = 10 + (rankMap.get(key) ?? 1) * 5
    result.set(key, {
      key,
      column: null,
      back: false,
      level: 0,
      right: fit.right,
      bottom: fit.bottom,
      width: fit.width,
      height: fit.height,
      maxHeight: fit.height === null ? maxFreeHeight : null,
      zIndex,
    })
  }

  return result
}
