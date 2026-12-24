import { useLayoutEffect, useRef } from 'react'

const SELECTED = '[aria-selected="true"]'
/** Pixels a wheel that counts in lines moves the row by for each line. */
const LINE_PX = 16

/**
 * A row of tabs that may be too narrow for them. `data-tight` closes the gaps when the tabs do not
 * fit at their usual spacing; if they still do not fit the row scrolls, with `data-fade-left` and
 * `data-fade-right` on the sides where tabs are cut off. The selected tab is brought into view when it
 * changes, and stays there as counts and the window change unless the user scrolled it away.
 */
export function useTabRow(selected: string | undefined) {
  const row = useRef<HTMLDivElement>(null)
  const reveal = useRef<() => void>(undefined)

  useLayoutEffect(() => {
    const el = row.current
    if (!el) return
    let following = true

    const showFades = () => {
      const hidden = el.scrollWidth - el.clientWidth
      el.toggleAttribute('data-fade-left', hidden > 1 && el.scrollLeft > 1)
      el.toggleAttribute('data-fade-right', el.scrollLeft < hidden - 1)
    }
    const show = () => {
      following = true
      el.querySelector(SELECTED)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      showFades()
    }
    const measure = () => {
      const at = el.scrollLeft
      // Always judged at the usual spacing, so the row cannot flip between the two.
      el.removeAttribute('data-tight')
      el.toggleAttribute('data-tight', el.scrollWidth > el.clientWidth)
      el.scrollLeft = at
      if (following) show()
      else showFades()
    }
    const onScroll = () => {
      const tab = el.querySelector(SELECTED)?.getBoundingClientRect()
      const box = el.getBoundingClientRect()
      following = !tab || (tab.left >= box.left - 1 && tab.right <= box.right + 1)
      showFades()
    }
    // A plain mouse wheel only turns up and down.
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      if (el.scrollWidth <= el.clientWidth) return
      event.preventDefault()
      el.scrollLeft +=
        event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * LINE_PX : event.deltaY
    }

    reveal.current = show
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    for (const tab of el.children) observer.observe(tab)
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      observer.disconnect()
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('wheel', onWheel)
    }
  }, [])

  useLayoutEffect(() => reveal.current?.(), [selected])

  return row
}
