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
    const detach = attachGlideFill(list, {
      resolve: (target) => {
        const row = target.closest(rows)
        if (row) return row
        // Between two rows the target is what holds them, and the fill stays; over a heading, a
        // row's details or the space around the rows it fades out.
        return target !== list && target.querySelector(rows) ? undefined : null
      },
      ...(ownsFill ? { ownsFill: (row: Element) => row.matches(ownsFill) } : {}),
    })
    const unfollow = followPageScroll(list)
    return () => {
      unfollow()
      detach()
    }
  }
}

/**
 * The page scrolls around its lists, which the fill cannot hear from inside one: while a list is
 * pointed at, it is told of that scrolling, and of a pointer the scrolling brought over it.
 */
function followPageScroll(list: HTMLElement): () => void {
  const onScroll = (event: Event) => {
    if (event.target instanceof Node && event.target !== list && event.target.contains(list)) {
      list.dispatchEvent(new Event('scroll'))
    }
  }
  const onEnter = ({ clientX, clientY, pointerType }: PointerEvent) => {
    list.dispatchEvent(new PointerEvent('pointermove', { clientX, clientY, pointerType }))
    document.addEventListener('scroll', onScroll, { passive: true, capture: true })
  }
  const onLeave = () => document.removeEventListener('scroll', onScroll, { capture: true })
  list.addEventListener('pointerenter', onEnter)
  list.addEventListener('pointerleave', onLeave)
  return () => {
    onLeave()
    list.removeEventListener('pointerenter', onEnter)
    list.removeEventListener('pointerleave', onLeave)
  }
}
