import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** The buttons of the bar that can take the focus now, in order. */
export function barItems(bar: HTMLElement): HTMLElement[] {
  return Array.from(bar.querySelectorAll<HTMLElement>('[data-ab-item]:not(:disabled)'))
}

const keyOf = (item: Element | null | undefined): string | undefined =>
  item?.closest<HTMLElement>('[data-ab-item]')?.dataset.abItem

/**
 * The one button of a bar that Tab reaches, read from the buttons it shows, since several of them
 * decide on their own whether they are there: the last one focused, else the current page's, else the
 * first. When the focused button goes, that one takes the focus too.
 */
export function useBarTabStop(ref: RefObject<HTMLElement | null>, first: string): string {
  const [stop, setStop] = useState(first)
  const wanted = useRef(first)

  const resolve = useCallback((bar: HTMLElement): HTMLElement | undefined => {
    const items = barItems(bar)
    const item =
      items.find((el) => keyOf(el) === wanted.current) ??
      items.find((el) => el.getAttribute('aria-current') === 'page') ??
      items[0]
    const key = keyOf(item)
    if (key !== undefined) setStop(key)
    return item
  }, [])

  useLayoutEffect(() => {
    const bar = ref.current
    if (!bar) return
    /** The button with the focus, also once it has left the page with it. */
    let held: HTMLElement | null = null
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as HTMLElement
      const key = keyOf(target)
      held = target
      if (key === undefined) return
      wanted.current = key
      resolve(bar)
    }
    const onFocusOut = (event: FocusEvent) => {
      const target = event.target as HTMLElement
      // A button taken out of the page may report this too, and is not there any more a moment later.
      queueMicrotask(() => {
        if (held === target && target.isConnected && document.activeElement !== target) held = null
      })
    }
    const sync = () => {
      const item = resolve(bar)
      if (!held || held.isConnected) return
      held = null
      const { activeElement } = document
      if (activeElement === null || activeElement === document.body) item?.focus()
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(bar, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'aria-current'],
    })
    bar.addEventListener('focusin', onFocusIn)
    bar.addEventListener('focusout', onFocusOut)
    return () => {
      observer.disconnect()
      bar.removeEventListener('focusin', onFocusIn)
      bar.removeEventListener('focusout', onFocusOut)
    }
  }, [ref, resolve])

  return stop
}
