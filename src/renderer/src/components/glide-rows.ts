import { useEffect, type RefObject } from 'react'

/**
 * Marks `data-highlighted` on the item of `zone` under the pointer or with keyboard focus, for a
 * `GlideHighlight` in it to glide to, as Base UI marks a menu's rows; with neither, the item whose
 * popup is open keeps it, so the highlight rests where the popup came from. `items` is a selector.
 */
export function useGlideRows(zone: RefObject<HTMLElement | null>, items: string): void {
  useEffect(() => {
    const root = zone.current
    if (!root) return
    const itemOf = (target: EventTarget | null) =>
      target instanceof Element ? target.closest<HTMLElement>(items) : null
    const mark = (item: HTMLElement | null) => {
      for (const marked of root.querySelectorAll('[data-highlighted]')) {
        if (marked !== item) marked.removeAttribute('data-highlighted')
      }
      if (item && !item.hasAttribute('data-highlighted')) item.setAttribute('data-highlighted', '')
    }
    const rest = () => {
      mark(root.querySelector<HTMLElement>(`:is(${items})[data-popup-open]`))
    }
    const over = (event: PointerEvent) => {
      const item = itemOf(event.target)
      if (item && root.contains(item)) mark(item)
      else rest()
    }
    const focus = (event: FocusEvent) => {
      const item = itemOf(event.target)
      const target = event.target
      if (
        item &&
        root.contains(item) &&
        target instanceof Element &&
        target.matches(':focus-visible')
      )
        mark(item)
    }
    const settle = () => {
      if (!root.matches(':hover')) rest()
    }
    root.addEventListener('pointerover', over)
    root.addEventListener('pointerleave', rest)
    root.addEventListener('focusin', focus)
    root.addEventListener('focusout', settle)
    // A popup that closes while the pointer is elsewhere hands the highlight back.
    const observer = new MutationObserver(settle)
    observer.observe(root, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-popup-open'],
    })
    return () => {
      root.removeEventListener('pointerover', over)
      root.removeEventListener('pointerleave', rest)
      root.removeEventListener('focusin', focus)
      root.removeEventListener('focusout', settle)
      observer.disconnect()
    }
  }, [zone, items])
}
