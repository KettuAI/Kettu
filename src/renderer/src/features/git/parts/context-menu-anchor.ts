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

/**
 * Returns `getRow()` as a `finalFocus` target unless closing the menu already moved focus into a
 * dialog, popover, or text input (so modal menu actions keep their own focus).
 */
export function focusListRowIfFree(
  getRow: () => HTMLElement | null | undefined,
): HTMLElement | false {
  const active = document.activeElement
  if (
    active instanceof HTMLElement &&
    active !== document.body &&
    active !== document.documentElement &&
    active.closest('[role="dialog"], [data-slot="popover-content"], input, textarea')
  ) {
    return false
  }
  return getRow() ?? false
}
