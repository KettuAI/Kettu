// Whether something is in view or about to be, so its picture is asked for only then.

import { useEffect, useState } from 'react'

const NEAR = '320px'

const watched = new Map<Element, (near: boolean) => void>()
let observer: IntersectionObserver | null = null

function watch(element: Element, onChange: (near: boolean) => void): () => void {
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) watched.get(entry.target)?.(entry.isIntersecting)
    },
    // The page scrolls inside the window, where only the scroll margin reaches past the edge.
    { rootMargin: NEAR, scrollMargin: NEAR } as IntersectionObserverInit,
  )
  const active = observer
  watched.set(element, onChange)
  active.observe(element)
  return () => {
    watched.delete(element)
    active.unobserve(element)
  }
}

/** Give `ref` to the element; it is watched only while `watching`. */
export function useNear(watching: boolean): {
  ref: (element: Element | null) => void
  near: boolean
} {
  const [element, setElement] = useState<Element | null>(null)
  const [near, setNear] = useState(false)
  const always = typeof IntersectionObserver !== 'function'
  useEffect(() => {
    if (!watching || !element || always) return
    return watch(element, setNear)
  }, [watching, element, always])
  return { ref: setElement, near: always || near }
}
