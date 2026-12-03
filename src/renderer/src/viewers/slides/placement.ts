// Where a drag or a resize leaves what is selected on a slide, and the changes to the deck that
// keep it there: pure, so the slides viewer's pointer handling stays thin.

import type { Deck, Slide, SlideBox } from '@shared/artifact-slides'
import { canSet, withValue, type TextPath } from './deck'

/** A change to the deck: the value now at a path. */
export interface DeckChange {
  path: TextPath
  value: unknown
}

export type Picked = { kind: 'part'; name: string } | { kind: 'element'; index: number }

export const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const
export type Handle = (typeof HANDLES)[number]

/** The smallest box a resize leaves, in the slide's pixels. */
export const MIN_PX = 8

export function same(a: Picked | null, b: Picked | null): boolean {
  if (!a || !b) return a === b
  return a.kind === 'part' && b.kind === 'part'
    ? a.name === b.name
    : a.kind === 'element' && b.kind === 'element' && a.index === b.index
}

export function rounded(box: SlideBox): SlideBox {
  const r = (n: number) => Math.round(n * 10) / 10
  return { x: r(box.x), y: r(box.y), w: r(box.w), h: r(box.h) }
}

/** The slide with the picked item at `box`, its parts pinned at `parts` when they were not. */
export function placed(
  slide: Slide,
  picked: Picked,
  box: SlideBox,
  parts: Record<string, SlideBox>,
): Slide {
  if (picked.kind === 'element') {
    const elements = (slide.elements ?? []).map((element, i) =>
      i === picked.index ? { ...element, ...box } : element,
    )
    return { ...slide, elements }
  }
  return { ...slide, boxes: { ...parts, ...slide.boxes, [picked.name]: box } }
}

export function changesOf(
  slide: Slide,
  index: number,
  picked: Picked,
  box: SlideBox,
): DeckChange[] {
  if (picked.kind === 'element') {
    return (['x', 'y', 'w', 'h'] as const).map((key) => ({
      path: ['slides', index, 'elements', picked.index, key],
      value: box[key],
    }))
  }
  return [{ path: ['slides', index, 'boxes'], value: slide.boxes }]
}

/** The box a handle drag leaves, from `start` moved by `dx`, `dy`. */
export function resized(
  start: SlideBox,
  handle: Handle,
  dx: number,
  dy: number,
  keep: boolean,
): SlideBox {
  let { x, y, w, h } = start
  if (handle.includes('e')) w = Math.max(MIN_PX, start.w + dx)
  if (handle.includes('w')) {
    w = Math.max(MIN_PX, start.w - dx)
    x = start.x + start.w - w
  }
  if (handle.includes('s')) h = Math.max(MIN_PX, start.h + dy)
  if (handle.includes('n')) {
    h = Math.max(MIN_PX, start.h - dy)
    y = start.y + start.h - h
  }
  if (keep && handle.length === 2 && start.w > 0 && start.h > 0) {
    const ratio = start.w / start.h
    if (w / h > ratio) w = h * ratio
    else h = w / ratio
    if (handle.includes('w')) x = start.x + start.w - w
    if (handle.includes('n')) y = start.y + start.h - h
  }
  return { x, y, w, h }
}

export interface Guides {
  x: number | null
  y: number | null
}

/** The box moved onto the nearest guide within reach, on each axis, and the guides it took. */
export function snapped(
  box: SlideBox,
  lines: { x: number[]; y: number[] },
  reach: number,
): { box: SlideBox; guides: Guides } {
  const axis = (at: number, size: number, candidates: number[]) => {
    let best: { shift: number; line: number } | null = null
    for (const edge of [at, at + size / 2, at + size]) {
      for (const line of candidates) {
        const shift = line - edge
        if (Math.abs(shift) <= reach && (!best || Math.abs(shift) < Math.abs(best.shift))) {
          best = { shift, line }
        }
      }
    }
    return best
  }
  const sx = axis(box.x, box.w, lines.x)
  const sy = axis(box.y, box.h, lines.y)
  return {
    box: { ...box, x: box.x + (sx?.shift ?? 0), y: box.y + (sy?.shift ?? 0) },
    guides: { x: sx?.line ?? null, y: sy?.line ?? null },
  }
}

/** The deck with each change applied in order; one whose place is gone is left out. */
export function applyChanges(deck: Deck, changes: Iterable<DeckChange>): Deck {
  let next = deck
  for (const change of changes) {
    if (canSet(next, change.path)) next = withValue(next, change.path, change.value)
  }
  return next
}
