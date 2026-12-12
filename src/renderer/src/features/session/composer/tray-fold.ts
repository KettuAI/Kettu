import { useLayoutEffect, useState } from 'react'

/** Fold steps, least needed first; step N sets `data-fold-N` on the tray, which its styles read. */
const FOLDS = 7

/**
 * Folds the tray's least needed parts one step at a time until the path on the left and the
 * readings on the right fit, then lets the path's names shrink. It follows the content rather than
 * fixed widths, since a remote host or a long branch needs room a short one does not. Returns the
 * ref for the tray.
 */
export function useTrayFold(): (tray: HTMLElement | null) => void {
  const [tray, setTray] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!tray) return
    const groups = () => tray.querySelectorAll<HTMLElement>(':scope > .kettu-tray__group')
    const fits = () => {
      const path = groups()[0]
      return (
        (!path || path.scrollWidth <= path.clientWidth + 1) &&
        tray.scrollWidth <= tray.clientWidth + 1
      )
    }
    const fit = () => {
      for (let step = 1; step <= FOLDS; step++) tray.removeAttribute(`data-fold-${step}`)
      tray.removeAttribute('data-squeeze')
      let step = 0
      while (step < FOLDS && !fits()) tray.setAttribute(`data-fold-${++step}`, '')
      if (!fits()) tray.setAttribute('data-squeeze', '')
    }
    // Folding resizes what is watched, so it waits a frame instead of looping inside the observer.
    let frame = 0
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        fit()
      })
    }
    const sizes = new ResizeObserver(schedule)
    const watch = () => {
      sizes.disconnect()
      sizes.observe(tray)
      for (const group of groups()) for (const item of group.children) sizes.observe(item)
    }
    const items = new MutationObserver(() => {
      watch()
      schedule()
    })
    for (const group of groups()) items.observe(group, { childList: true })
    watch()
    fit()
    return () => {
      cancelAnimationFrame(frame)
      sizes.disconnect()
      items.disconnect()
    }
  }, [tray])
  return setTray
}
