import { useCallback, useEffect, useRef } from 'react'

/**
 * Whether a session's composer takes the focus from where it is. It never does from something in
 * use, but a session just switched to also takes it from what it was opened with: the sidebar's
 * row, or a menu or the search, which is closing by then. A session that is still `opening` may
 * take it once more when it is there. Resets on effect cleanup so sessions revisited from an
 * `Activity` kept slot still claim focus.
 */
export function useArrivalFocus(): (opening: boolean) => boolean {
  const arrived = useRef(false)
  useEffect(
    () => () => {
      arrived.current = false
    },
    [],
  )
  return useCallback((opening) => {
    const at = document.activeElement
    const takes = at === document.body || (!arrived.current && openedWith(at))
    if (takes || !opening) arrived.current = true
    return takes
  }, [])
}

function openedWith(at: Element | null): boolean {
  if (!(at instanceof HTMLElement)) return false
  if (at.closest('[data-closed]')) return true
  return at.matches('button, [role="treeitem"]') && at.closest('.ui-as-side') !== null
}
