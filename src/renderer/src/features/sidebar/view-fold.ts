import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { prefersReducedMotion } from '@renderer/stores/settings'

const VIEW = '.kettu-ab-view'
const BODY = ':scope > .kettu-ab-view__body'

/** Holds a view and its list at a height and an opacity: `at` where it starts, `glide` from there. */
function hold(view: HTMLElement, phase: 'at' | 'glide', height: number, opacity: string): void {
  view.dataset['folding'] = phase
  view.style.height = `${height}px`
  const body = view.querySelector<HTMLElement>(BODY)
  if (body) body.style.opacity = opacity
}

function release(view: HTMLElement): void {
  delete view.dataset['folding']
  view.style.height = ''
  const body = view.querySelector<HTMLElement>(BODY)
  if (body) body.style.opacity = ''
}

/**
 * Glides the stacked explorer views in `container` to their new heights as one folds or opens, all
 * of them at once, so the views below follow the one that moves. activity-bar.css has the timing.
 * Returns the views that were open when they last stood still: one that closes keeps its list
 * until it has closed.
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
  const [stillKey, setStillKey] = useState(openKey)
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
    const wereOpen = new Set(lastKey.current.split(' '))
    lastKey.current = openKey
    const mine = ++turn.current
    const all = [...(container.current?.querySelectorAll<HTMLElement>(VIEW) ?? [])]
    const from = all.map((view) => {
      const body = view.querySelector<HTMLElement>(BODY)
      const opening = 'open' in view.dataset && !wereOpen.has(view.dataset['view'] ?? '')
      // Turned around halfway, a list goes on from how far it had faded.
      const halfway = body && view.dataset['folding']
      return {
        height: heights.current.get(view),
        opacity: halfway ? getComputedStyle(body).opacity : opening ? '0' : '1',
      }
    })
    const settle = () => {
      if (turn.current !== mine) return
      all.forEach(release)
      setStillKey(openKey)
    }
    all.forEach(release)
    if (prefersReducedMotion() || from.some(({ height }) => height === undefined)) {
      settle()
      return
    }
    const to = all.map((view) => view.getBoundingClientRect().height)
    all.forEach((view, i) => hold(view, 'at', from[i]?.height ?? 0, from[i]?.opacity ?? '1'))
    void container.current?.offsetHeight
    all.forEach((view, i) => hold(view, 'glide', to[i] ?? 0, 'open' in view.dataset ? '1' : '0'))
    void Promise.allSettled(
      all.flatMap((view) => view.getAnimations().map((animation) => animation.finished)),
    ).then(settle)
  }, [container, openKey])

  return new Set(stillKey.split(' '))
}
