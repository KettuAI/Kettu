// The entry a menu under its button is on, marked as the other menus mark theirs, so that one
// template of a theme's fits them all.

const OF_LIST = ':scope > [role^="menuitem"], :scope > .ui-as-menu__sub > [role^="menuitem"]'

/** Marks the entry the highlight of `list` is on, and the one whose submenu is open. */
export function markHighlight(list: HTMLElement): () => void {
  const mark = () => {
    // Without a pointer that hovers there is no fill to follow, only the focus.
    const fills = list.hasAttribute('data-glide-fill')
    for (const entry of list.querySelectorAll<HTMLElement>(OF_LIST)) {
      const on = fills ? entry.hasAttribute('data-glide-active') : entry.matches(':focus-visible')
      entry.toggleAttribute('data-highlighted', on && !entry.matches(':disabled'))
      const sub = entry.parentElement === list ? null : entry.parentElement
      const open = sub?.matches(':hover, :focus-within, [data-open]') === true
      entry.toggleAttribute('data-popup-open', open)
    }
  }
  const events = ['pointerover', 'pointerleave', 'focusin', 'focusout'] as const
  // The focus has moved by the next frame, and so has the fill.
  let frame = 0
  const soon = () => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(mark)
  }
  for (const event of events) list.addEventListener(event, soon)
  const changes = new MutationObserver(mark)
  changes.observe(list, { subtree: true, attributeFilter: ['data-glide-active', 'data-open'] })
  mark()
  return () => {
    cancelAnimationFrame(frame)
    for (const event of events) list.removeEventListener(event, soon)
    changes.disconnect()
  }
}
