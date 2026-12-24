/** Virtual anchor at a viewport pointer coordinate for right-click context menus. */
export interface PointAnchor {
  getBoundingClientRect: () => DOMRect
}

export type GitContextMenuAnchor = PointAnchor | HTMLElement | null

/** Creates a zero-size virtual anchor at a pointer coordinate for `GitContextMenu`. */
export function pointAnchor(x: number, y: number): PointAnchor {
  return {
    getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }),
  }
}
