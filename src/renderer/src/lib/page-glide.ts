import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'

/**
 * One hover fill gliding between the rows of a page's list, as in the sidebar. `rows` selects what
 * the fill covers, `ownsFill` the rows that keep a fill of their own. Returns the ref callback of
 * the element that holds the rows, which must be positioned and isolated.
 */
export function pageGlide(
  rows: string,
  ownsFill?: string,
): (list: HTMLElement | null) => (() => void) | undefined {
  return (list) => {
    if (!list || !supportsFineHover()) return undefined
    return attachGlideFill(list, {
      resolve: (target) => {
        const row = target.closest(rows)
        if (row) return row
        // Between two rows the target is what holds them, and the fill stays; over a heading, a
        // row's details or the space around the rows it fades out.
        return target !== list && target.querySelector(rows) ? undefined : null
      },
      ...(ownsFill ? { ownsFill: (row: Element) => row.matches(ownsFill) } : {}),
    })
  }
}
