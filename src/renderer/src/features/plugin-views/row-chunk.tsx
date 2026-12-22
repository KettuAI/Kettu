// Long lists and tables a few rows at a time: a part away from what is on screen is a box of its
// height, so a view of thousands of rows opens and scrolls as one of fifty.

import { useEffect, useRef, useState } from 'react'

/** Rows drawn or left out together. */
export const CHUNK_ROWS = 50
/** How far from the screen a part is drawn, so it is there before it scrolls in. */
const AHEAD = '900px 0px'

export function chunksOf<T>(rows: readonly T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < rows.length; i += CHUNK_ROWS) out.push(rows.slice(i, i + CHUNK_ROWS))
  return out
}

/** What scrolls the element: the view itself in a pane, the page around it on a plugin's page. */
function scrollerOf(element: Element): Element | null {
  for (let at = element.parentElement; at; at = at.parentElement) {
    if (at.scrollHeight <= at.clientHeight) continue
    if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return at
  }
  return null
}

/** Whether something in the part is in use, which leaving it out would close. */
function inUse(element: Element): boolean {
  return (
    element.contains(document.activeElement) || element.querySelector('[data-popup-open]') !== null
  )
}

/**
 * Whether a part's rows are drawn, and the height to keep while they are not. The first part is
 * drawn at once; the rest wait until they are near the screen.
 */
export function useChunk<T extends HTMLElement>(first: boolean) {
  const ref = useRef<T>(null)
  const [drawn, setDrawn] = useState(first || typeof IntersectionObserver === 'undefined')
  const [height, setHeight] = useState<number | null>(null)
  useEffect(() => {
    const element = ref.current
    if (!element || typeof IntersectionObserver === 'undefined') return
    let away = false
    const leave = () => {
      if (!away || inUse(element)) return
      const { height: now } = element.getBoundingClientRect()
      // A hidden view has no size; its rows stay for when it is shown again.
      if (now === 0) return
      setHeight(now)
      setDrawn(false)
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const last = entries.at(-1)!
        away = !last.isIntersecting
        if (away) leave()
        else setDrawn(true)
      },
      { root: scrollerOf(element), rootMargin: AHEAD },
    )
    observer.observe(element)
    const later = () => requestAnimationFrame(leave)
    element.addEventListener('focusout', later)
    return () => {
      observer.disconnect()
      element.removeEventListener('focusout', later)
    }
  }, [])
  return { ref, drawn, height }
}
