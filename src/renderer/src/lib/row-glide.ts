import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'

type GlideRef = (list: HTMLElement | null) => (() => void) | undefined

/**
 * Ref callback for a list whose rows share one gliding hover fill; none on touch layouts. A list
 * that follows keyboard focus is a menu, which may open under a pointer that points at nothing.
 */
export function glideRef(options: GlideFillOptions): GlideRef {
  return (list) =>
    list && supportsFineHover()
      ? attachGlideFill(list, { followEnter: !options.followFocus, ...options })
      : undefined
}

/** Whether the pointer on `target` is between two rows of `list`, where the fill waits. */
type Gaps = (target: Element, list: HTMLElement) => boolean

/**
 * One hover fill gliding between the rows of a list, as in the sidebar. `rows` and `own` are
 * selectors: what the fill covers, and the rows that keep a fill of their own. Between two rows,
 * by default over whatever holds them, the fill waits; over anything else, such as a heading, a
 * disabled row or an open row's details, it fades out. Returns a ref for the element that holds
 * the rows, which must be positioned and isolated; a list nested in another with its own fill
 * keeps its rows to itself.
 */
export function rowGlide(rows: string, own?: string, gaps?: Gaps): GlideRef {
  return (list) => {
    if (!list) return undefined
    return glideRef({
      resolve: (target) => {
        if (target.closest('[data-glide-fill]') !== list) return null
        const row = target.closest(rows)
        if (row && list.contains(row)) return row.matches(':disabled') ? null : row
        return (gaps?.(target, list) ?? target.querySelector(rows) !== null) ? undefined : null
      },
      ownsFill: own ? (row) => row.matches(own) : undefined,
    })(list)
  }
}

/** `rowGlide` for a page's list with space around its rows, where the fill fades out. */
export function pageGlide(rows: string, own?: string): GlideRef {
  return rowGlide(
    rows,
    own,
    (target, list) => target !== list && target.querySelector(rows) !== null,
  )
}

/** `gaps` of a virtualized list: rows not drawn yet hold the fill, the space below them not. */
export const virtualGaps: Gaps = (target, list) =>
  target !== list && !target.closest('.kp-node, .kp-node__group')
