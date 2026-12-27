import { useCallback, useEffect, useRef } from 'react'

/**
 * Whether a session's composer takes the focus from where it is. It never does from something in
 * use, but a session just switched to also takes it from the sidebar's row it was opened with.
 * Resets on effect cleanup so sessions revisited from an `Activity` kept slot still claim focus.
 */
export function useArrivalFocus(): () => boolean {
  const arrived = useRef(false)
  useEffect(
    () => () => {
      arrived.current = false
    },
    [],
  )
  return useCallback(() => {
    const first = !arrived.current
    arrived.current = true
    const at = document.activeElement
    if (at === document.body) return true
    if (!first || !(at instanceof HTMLElement)) return false
    return at.matches('button, [role="treeitem"]') && at.closest('.ui-as-side') !== null
  }, [])
}
