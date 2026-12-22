import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'

/**
 * One hover fill gliding between the rows of a session list, as in the sidebar. `rows` and
 * `ownsFill` are selectors: what the fill covers, and the rows that keep a fill of their own.
 * Returns a ref for the element the rows scroll in, which must be positioned and isolated; a list
 * nested in another with its own fill keeps its rows to itself.
 */
export function rowGlide(
  rows: string,
  ownsFill?: string,
): (list: HTMLElement | null) => (() => void) | undefined {
  return (list) => {
    if (!list || !supportsFineHover()) return undefined
    return attachGlideFill(list, {
      resolve: (target) => {
        if (target.closest('[data-glide-fill]') !== list) return null
        const row = target.closest(rows)
        if (row) return row.matches(':disabled') ? null : row
        // Between two rows the target is what holds them; a heading or a row's details hold none.
        return target.querySelector(rows) ? undefined : null
      },
      ...(ownsFill ? { ownsFill: (row: Element) => row.matches(ownsFill) } : {}),
    })
  }
}
