import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'

/** The list itself: the space between two rows that are its own children. */
const LIST = '[data-glide-fill]'

/** For `gaps` of a virtualized list: rows not drawn yet hold the fill, the space below them not. */
export const VIRTUAL_GAPS = `:not(${LIST}, .kp-node *, .kp-node, .kp-node__group *, .kp-node__group)`

/**
 * A ref for a list of the side panel or the board whose rows share one gliding hover fill. `rows`
 * matches the rows, `own` those that paint a fill of their own, and `gaps` what lies between two
 * rows, where the fill waits; over anything else, such as a heading or an open row's details, it
 * fades out. The list must be positioned and isolated, and its rows draw no hover fill.
 */
export function paneGlide(
  rows: string,
  { own, gaps = LIST }: { own?: string; gaps?: string } = {},
): (list: HTMLElement | null) => (() => void) | undefined {
  return (list) => {
    if (!list || !supportsFineHover()) return
    const detach = attachGlideFill(list, {
      resolve: (target) => {
        const row = target.closest(rows)
        if (row && list.contains(row)) return row.matches(':disabled') ? null : row
        return target.matches(gaps) ? undefined : null
      },
      ownsFill: own ? (row) => row.matches(own) : undefined,
    })
    // Many of these lists scroll with the page around them, whose scroll the fill does not hear.
    const onScroll = (event: Event) => {
      if (event.target !== list && event.target instanceof Node && event.target.contains(list)) {
        list.dispatchEvent(new Event('scroll'))
      }
    }
    const listen = () =>
      document.addEventListener('scroll', onScroll, { capture: true, passive: true })
    const unlisten = () => document.removeEventListener('scroll', onScroll, { capture: true })
    list.addEventListener('pointerenter', listen)
    list.addEventListener('pointerleave', unlisten)
    return () => {
      unlisten()
      list.removeEventListener('pointerenter', listen)
      list.removeEventListener('pointerleave', unlisten)
      detach()
    }
  }
}
