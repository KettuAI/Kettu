// A canvas document as the editor lays one of its canvases out: the pages and the notes, with the
// bounds the camera fits.

import {
  noteBox,
  type Box,
  type CanvasDoc,
  type CanvasNote,
  type CanvasPage,
} from '@shared/canvas-doc'
import { THUMBNAIL_PAGES, type ThumbnailPage } from '@shared/artifacts'
import {
  boxesOverlap,
  pointInBox,
  snapBox,
  unionBoxes,
  type SnapResult,
} from '@shared/space-geometry'

export interface DocLayout {
  canvas: string
  pages: CanvasPage[]
  notes: CanvasNote[]
  /** Around everything on the canvas; zero sized when it is empty. */
  bounds: Box
}

export function boundsOf(boxes: readonly Box[]): Box {
  return unionBoxes(boxes) ?? { x: 0, y: 0, width: 0, height: 0 }
}

export function docLayout(doc: CanvasDoc, canvas: string): DocLayout {
  const pages = doc.pages.filter((p) => p.canvas === canvas)
  const notes = doc.notes.filter((n) => n.canvas === canvas)
  const bounds = boundsOf([...pages, ...notes.map((n) => noteBox(n))])
  return { canvas, pages, notes, bounds }
}

/** A canvas document's thumbnail layout: its first canvas's pages, moved to start at the origin. */
export function docThumbnailLayout(doc: CanvasDoc): ThumbnailPage[] | null {
  const first = doc.canvases[0]
  if (!first) return null
  const { pages } = docLayout(doc, first.id)
  if (pages.length === 0) return null
  const left = Math.min(...pages.map((p) => p.x))
  const top = Math.min(...pages.map((p) => p.y))
  return pages.slice(0, THUMBNAIL_PAGES).map((p, i) => ({
    group: 0,
    index: i + 1,
    file: p.file,
    x: Math.round(p.x - left),
    y: Math.round(p.y - top),
    width: p.width,
    height: p.height,
  }))
}

export type Snap = SnapResult

/**
 * How far to nudge `moving` so one of its edges or its centre lines up with another box's, within
 * `reach` canvas pixels on each axis, and the guides that show it.
 */
export function snap(moving: Box, others: readonly Box[], reach: number): Snap {
  return snapBox(moving, others, reach)
}

/** Whether two boxes overlap. */
export function overlaps(a: Box, b: Box): boolean {
  return boxesOverlap(a, b)
}

export function contains(box: Box, x: number, y: number): boolean {
  return pointInBox(box, x, y)
}
