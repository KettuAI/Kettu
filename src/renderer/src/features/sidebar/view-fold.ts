import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { foldMidway, glideFold, releaseFold } from './fold-glide'

const VIEW = '.kettu-ab-view'
const BODY = ':scope > .kettu-ab-view__body'

const ids = (key: string): string[] => key.split(' ').filter(Boolean)

/**
 * Glides the stacked explorer views in `container` to their new heights as one folds or opens, all
 * of them at once, so the views below follow the one that moves. Returns the views that have their
 * list: those that are open, and one that closes until it has closed.
 */
export function useViewFold(
  container: RefObject<HTMLElement | null>,
  views: readonly { id: string; open: boolean }[],
  shown: boolean,
): ReadonlySet<string> {
  const shownKey = shown ? views.map((view) => view.id).join(' ') : ''
  const openKey = views
    .filter((view) => view.open)
    .map((view) => view.id)
    .join(' ')
  const [kept, setKept] = useState<readonly string[]>(() => ids(openKey))
  const added = ids(openKey).filter((id) => !kept.includes(id))
  if (added.length > 0) setKept([...kept, ...added])
  const lastKey = useRef(openKey)
  const heights = useRef(new Map<Element, number>())
  const turn = useRef(0)

  // The heights before a change, which are gone by the time React has committed it.
  useLayoutEffect(() => {
    const known = heights.current
    if (!shownKey || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      for (const { target, borderBoxSize } of entries) {
        known.set(target, borderBoxSize[0]?.blockSize ?? 0)
      }
    })
    for (const view of container.current?.querySelectorAll(VIEW) ?? []) observer.observe(view)
    return () => {
      observer.disconnect()
      known.clear()
    }
  }, [container, shownKey])

  useLayoutEffect(() => {
    if (lastKey.current === openKey) return
    const wereOpen = new Set(ids(lastKey.current))
    lastKey.current = openKey
    const mine = ++turn.current
    const parts = [...(container.current?.querySelectorAll<HTMLElement>(VIEW) ?? [])].map(
      (frame) => ({ frame, list: frame.querySelector<HTMLElement>(BODY) }),
    )
    const from = parts.map((part) => {
      const opening =
        'open' in part.frame.dataset && !wereOpen.has(part.frame.dataset['view'] ?? '')
      const height = heights.current.get(part.frame)
      return (
        foldMidway(part) ?? (height === undefined ? null : { height, opacity: opening ? 0 : 1 })
      )
    })
    const settle = () => {
      if (turn.current !== mine) return
      parts.forEach(releaseFold)
      setKept(ids(openKey))
    }
    parts.forEach(releaseFold)
    if (prefersReducedMotion() || from.includes(null)) {
      settle()
      return
    }
    const to = parts.map(({ frame }) => ({
      height: frame.getBoundingClientRect().height,
      opacity: 'open' in frame.dataset ? 1 : 0,
    }))
    glideFold(
      parts.map((part, i) => ({ part, from: from[i] ?? to[i]!, to: to[i]! })),
      settle,
    )
  }, [container, openKey])

  return new Set(kept)
}
