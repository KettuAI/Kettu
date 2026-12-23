import { useCallback, useLayoutEffect, useRef } from 'react'
import { takeSideChatFocus } from '@renderer/stores/side-chat'

/**
 * Whether a session's composer takes the focus from where it is. It never does from something in
 * use, but a session just switched to also takes it from the sidebar's row it was opened with and
 * from the side chat of the session before, whose column may outlive it for a moment.
 */
export function useArrivalFocus(sessionId: string): () => boolean {
  const arrived = useRef(false)
  // A side chat asked for before its session was left is not opened now.
  useLayoutEffect(() => void takeSideChatFocus(sessionId), [sessionId])
  return useCallback(() => {
    const first = !arrived.current
    arrived.current = true
    const at = document.activeElement
    if (at === document.body) return true
    if (!first || !(at instanceof HTMLElement)) return false
    const side = at.closest<HTMLElement>('.kc-rail')?.querySelector<HTMLElement>(SIDE_INPUT)
    if (side) return side.dataset.sideChatInput !== sessionId
    return at.matches('button, [role="treeitem"]') && at.closest('.ui-as-side') !== null
  }, [sessionId])
}

const SIDE_INPUT = '[data-side-chat-input]'
