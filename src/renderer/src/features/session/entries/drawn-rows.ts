// How the pictures a run's tools made lie below it: rows of one height, each picture whole.

import { clampRatio } from '@shared/drawing'
import type { DrawnTile } from './row-pictures'

/** The widest a row is, and a picture on its own, before the interface's scale. */
export const DRAWN_WIDTH = 600
const ALONE_WIDTH = 480
const ALONE_HEIGHT = 360
/** A row is full past this width over height: two wide pictures of 16:9 lie beside each other. */
const ROW_RATIO = 3.6
/** A row that is not full is as high as one of this width over height. */
const SHORT_RATIO = 3
const GAP = 8

export interface PlacedTile {
  tile: DrawnTile
  ratio: number
}

export interface DrawnRow {
  tiles: PlacedTile[]
  /** The row's width as a share of the widest one. */
  width: number
}

/** `ratios` has the pictures' own once they are known; until then a place has what was asked for. */
export function drawnRows(
  tiles: readonly DrawnTile[],
  ratios?: (tile: DrawnTile) => number | undefined,
): DrawnRow[] {
  const placed = tiles.map((tile) => ({
    tile,
    ratio: clampRatio(ratios?.(tile) ?? tile.ratio ?? 1),
  }))
  if (placed.length === 1) {
    const width = Math.min(ALONE_WIDTH, ALONE_HEIGHT * placed[0]!.ratio)
    return [{ tiles: placed, width: width / DRAWN_WIDTH }]
  }
  const rows: PlacedTile[][] = []
  let sum = 0
  for (const one of placed) {
    const row = rows.at(-1)
    if (row && sum + one.ratio <= ROW_RATIO) {
      row.push(one)
      sum += one.ratio
    } else {
      rows.push([one])
      sum = one.ratio
    }
  }
  return rows.map((row) => {
    const ratio = row.reduce((total, one) => total + one.ratio, 0)
    return { tiles: row, width: Math.min(1, ratio / SHORT_RATIO) }
  })
}

/** About the height the pictures take, for a thread not drawn yet. */
export function drawnHeight(tiles: readonly DrawnTile[]): number {
  if (tiles.length === 0) return 0
  return drawnRows(tiles).reduce((height, row) => {
    const ratio = row.tiles.reduce((total, one) => total + one.ratio, 0)
    return height + (row.width * DRAWN_WIDTH) / ratio + GAP
  }, GAP)
}
