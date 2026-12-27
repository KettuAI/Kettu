// How the pictures a run's tools made lie below it: small, in rows of one height, each picture whole.

import { clampRatio } from '@shared/drawing'
import type { DrawnTile } from './row-pictures'

/** The widest a row is, and a picture on its own, before the interface's scale. */
export const DRAWN_WIDTH = 600
const ALONE_WIDTH = 480
const ALONE_HEIGHT = 270
/** One place for a run none of whose pictures was made. */
const FAILED_WIDTH = 296
const FAILED_RATIO = 3
const ROW_HEIGHT = 220
const GAP = 8
/** Rows shown until all are asked for. */
const ROWS = 2
const FOLDED_HEIGHT = ROWS * ROW_HEIGHT + GAP
/** The most pictures in a row. */
const ROW_TILES = 6
/** The side of a square as large as a picture is best shown, whatever its shape. */
const SIDE = 200

export interface PlacedTile {
  tile: DrawnTile
  ratio: number
}

export interface DrawnRow {
  tiles: PlacedTile[]
  /** The row's width as a share of the widest one. */
  width: number
  height: number
}

export interface DrawnLayout {
  rows: DrawnRow[]
  /** How many pictures are left out until all are asked for. */
  more: number
  /** Whether there are more rows than show at first. */
  folds: boolean
}

/** `ratios` has the pictures' own once they are known; until then a place has what was asked for. */
export function drawnLayout(
  tiles: readonly DrawnTile[],
  all: boolean,
  ratios?: (tile: DrawnTile) => number | undefined,
): DrawnLayout {
  const rows = rowsOf(tiles, ratios)
  const left = rows.slice(ROWS).reduce((count, row) => count + row.tiles.length, 0)
  // A single one left out shows in place of a count, where there is room.
  const folds = left > 1 || (left === 1 && heightOf(rows) > FOLDED_HEIGHT)
  if (!folds || all) return { rows, more: 0, folds }
  return { rows: rows.slice(0, ROWS), more: left, folds }
}

/** Whether a run's pictures all failed, which one place says for them. */
export const allFailed = (tiles: readonly DrawnTile[]): boolean =>
  tiles.length > 0 && tiles.every((tile) => tile.state === 'failed')

function rowsOf(
  tiles: readonly DrawnTile[],
  ratios?: (tile: DrawnTile) => number | undefined,
): DrawnRow[] {
  if (tiles.length === 0) return []
  if (allFailed(tiles)) {
    const placed = { tile: tiles[0]!, ratio: FAILED_RATIO }
    return [
      { tiles: [placed], width: FAILED_WIDTH / DRAWN_WIDTH, height: FAILED_WIDTH / FAILED_RATIO },
    ]
  }
  const placed = tiles.map((tile) => ({
    tile,
    ratio: clampRatio(ratios?.(tile) ?? tile.ratio ?? 1),
  }))
  if (placed.length === 1) {
    const width = Math.min(ALONE_WIDTH, ALONE_HEIGHT * placed[0]!.ratio)
    return [{ tiles: placed, width: width / DRAWN_WIDTH, height: width / placed[0]!.ratio }]
  }
  let at = 0
  let above = ROW_HEIGHT
  return splitRows(placed.map((one) => one.ratio)).map((count) => {
    const row = placed.slice(at, (at += count))
    const sum = row.reduce((total, one) => total + one.ratio, 0)
    const height = Math.min(above, fullHeight(sum, count))
    above = height
    return { tiles: row, width: widthAt(height, sum, count) / DRAWN_WIDTH, height }
  })
}

const gaps = (count: number): number => GAP * (count - 1)
const widthAt = (height: number, sum: number, count: number): number =>
  Math.min(DRAWN_WIDTH, height * sum + gaps(count))
/** The height at which pictures of these ratios fill a row, when that is not too high. */
const fullHeight = (sum: number, count: number): number =>
  Math.min(ROW_HEIGHT, (DRAWN_WIDTH - gaps(count)) / sum)

interface Split {
  cost: number
  height: number
  counts: number[]
}

/**
 * How many pictures go in each row: near one size whatever their shapes, rows about as high as each
 * other, few of them, and none left on its own where that can be helped.
 */
function splitRows(ratios: readonly number[]): number[] {
  const sums = [0]
  for (const ratio of ratios) sums.push(sums.at(-1)! + ratio)
  // The best split of the first pictures, by how many the last row of it has.
  const best: (Split | undefined)[][] = [[{ cost: 0, height: ROW_HEIGHT, counts: [] }]]
  for (let end = 1; end <= ratios.length; end++) {
    const splits: (Split | undefined)[] = []
    for (let count = 1; count <= Math.min(ROW_TILES, end); count++) {
      const sum = sums[end]! - sums[end - count]!
      for (const before of best[end - count]!) {
        if (!before) continue
        const first = before.counts.length === 0
        const height = Math.min(before.height, fullHeight(sum, count))
        const size = Math.log((height * Math.sqrt(sum / count)) / SIDE) ** 2 * count
        const uneven = first ? 0 : 2 * Math.log(height / before.height) ** 2
        const empty = 1 - widthAt(height, sum, count) / DRAWN_WIDTH
        const last = end === ratios.length
        const unfilled = first && last ? 0 : empty * (last ? 0.8 : 2)
        const extra = before.counts.length >= ROWS ? 0.5 : 0
        const cost = before.cost + size + uneven + unfilled + extra
        if (cost < (splits[count]?.cost ?? Infinity)) {
          splits[count] = { cost, height, counts: [...before.counts, count] }
        }
      }
    }
    best.push(splits)
  }
  return best
    .at(-1)!
    .reduce<Split>((found, split) => (split && split.cost < found.cost ? split : found), {
      cost: Infinity,
      height: 0,
      counts: [],
    }).counts
}

const heightOf = (rows: readonly DrawnRow[]): number =>
  rows.reduce((height, row) => height + row.height + GAP, -GAP)

/** About the height the pictures take, for a thread not drawn yet. */
export function drawnHeight(tiles: readonly DrawnTile[]): number {
  return tiles.length === 0 ? 0 : heightOf(drawnLayout(tiles, false).rows) + 2 * GAP
}

const KNOWN_RATIOS: readonly [number, string][] = [
  [3, '3:1'],
  [21 / 9, '21:9'],
  [2, '2:1'],
  [16 / 9, '16:9'],
  [16 / 10, '16:10'],
  [3 / 2, '3:2'],
  [4 / 3, '4:3'],
  [5 / 4, '5:4'],
  [1, '1:1'],
  [4 / 5, '4:5'],
  [3 / 4, '3:4'],
  [2 / 3, '2:3'],
  [10 / 16, '10:16'],
  [9 / 16, '9:16'],
  [1 / 2, '1:2'],
]

/** Formats a numeric aspect ratio into a short corner label such as `16:9` or `3:2`. */
export function formatAspectRatio(ratio: number | undefined): string | null {
  if (!ratio || !Number.isFinite(ratio) || ratio <= 0) return null
  let bestLabel: string | null = null
  let bestError = Infinity
  for (const [value, label] of KNOWN_RATIOS) {
    const err = Math.abs(Math.log(ratio / value))
    if (err < bestError) {
      bestError = err
      bestLabel = label
    }
  }
  if (bestLabel && bestError <= 0.06) return bestLabel
  if (ratio >= 1) return `${Number(ratio.toFixed(1))}:1`
  return `1:${Number((1 / ratio).toFixed(1))}`
}
