// Where lines meet nodes: the four sides and the points on a shape's outline.

import type { Box, NodeShape, Side } from './format'

export interface Point {
  x: number
  y: number
}

/** How far a line runs straight out of a node before it turns. */
export const STUB = 14

export const OUT: Readonly<Record<Side, Point>> = {
  top: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
}

export function center(box: Box): Point {
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 }
}

/** The point `offset` along a side from its middle, on the shape's own outline. */
export function port(node: Box & { shape: NodeShape }, side: Side, offset: number): Point {
  const mid = center(node)
  const upright = side === 'left' || side === 'right'
  const half = (upright ? node.h : node.w) / 2
  const reach = (upright ? node.w : node.h) / 2
  // A decision is left and reached at its corners.
  const off = node.shape === 'decision' ? 0 : Math.max(-half * 0.8, Math.min(half * 0.8, offset))
  let inset = 0
  if (node.shape === 'start-end' && upright) {
    const r = Math.min(node.h / 2, node.w / 2)
    inset = r - Math.sqrt(Math.max(0, r * r - off * off))
  } else if (node.shape === 'data' && !upright) {
    inset = DATA_RIM * (1 - Math.sqrt(1 - (off / half) ** 2))
  }
  const out = OUT[side]
  return {
    x: mid.x + out.x * (reach - inset) + (upright ? 0 : off),
    y: mid.y + out.y * (reach - inset) + (upright ? off : 0),
  }
}

/** Half the height of the ellipse on top of a data node. */
export const DATA_RIM = 9
