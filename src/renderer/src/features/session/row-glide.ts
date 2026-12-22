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
    const detach = attachGlideFill(list, {
      resolve: (target) => {
        if (target.closest('[data-glide-fill]') !== list) return null
        const row = target.closest(rows)
        if (row) return row.matches(':disabled') ? null : row
        // Between two rows the target is what holds them; a heading or a row's details hold none.
        return target.querySelector(rows) ? undefined : null
      },
      ...(ownsFill ? { ownsFill: (row: Element) => row.matches(ownsFill) } : {}),
    })
    // A list in the thread moves under a resting pointer when the thread scrolls, which the fill
    // does not hear; pass that on as the list's own scroll.
    const onOuterScroll = (event: Event) => {
      const scroller = event.target
      if (scroller instanceof Node && scroller !== list && scroller.contains(list)) {
        list.dispatchEvent(new Event('scroll'))
      }
    }
    const listen = () =>
      document.addEventListener('scroll', onOuterScroll, { capture: true, passive: true })
    const unlisten = () => document.removeEventListener('scroll', onOuterScroll, { capture: true })
    list.addEventListener('pointerenter', listen)
    list.addEventListener('pointerleave', unlisten)
    return () => {
      list.removeEventListener('pointerenter', listen)
      list.removeEventListener('pointerleave', unlisten)
      unlisten()
      detach()
    }
  }
}
