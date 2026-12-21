// Manages pointer-driven vertical resize of the fullscreen preview floating chat panel,
// guaranteeing window listeners are detached on pointer end, repeated starts, panel/mode
// changes, and component unmount without calling setState after unmount.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import { clampFloatingChatHeight } from './preview-chat-model'

export interface UsePreviewChatResizeOptions {
  /** Whether the expanded panel (and its resize handle) is currently active. */
  active: boolean
  /** Current side panel identifier targeted by height updates. */
  panel: string
  /** Current expanded panel height in pixels. */
  panelHeight: number
  /** Enclosing side pane element used to bound the maximum height. */
  paneRef: RefObject<HTMLElement | null>
  /** Persists the clamped height for the panel being resized. */
  onResize: (panel: string, height: number) => void
}

export interface UsePreviewChatResizeResult {
  draggingResize: boolean
  startResize: (event: ReactPointerEvent<HTMLDivElement>) => void
}

type ResizeCleanup = (resetState: boolean) => void

interface ActiveResize {
  panel: string
  cleanup: ResizeCleanup
}

export function usePreviewChatResize({
  active,
  panel,
  panelHeight,
  paneRef,
  onResize,
}: UsePreviewChatResizeOptions): UsePreviewChatResizeResult {
  const [draggingResize, setDraggingResize] = useState(false)
  const mountedRef = useRef(true)
  const activeResizeRef = useRef<ActiveResize | null>(null)

  // Re-arm mountedRef in the effect body so StrictMode dev remounts stay active, and detach any
  // in-flight window listeners on unmount without triggering setState on an unmounted component.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      activeResizeRef.current?.cleanup(false)
    }
  }, [])

  // Stop an in-flight resize if the panel collapses/hides or switches to another panel.
  useEffect(() => {
    const activeResize = activeResizeRef.current
    if (activeResize && (!active || activeResize.panel !== panel)) {
      activeResize.cleanup(mountedRef.current)
    }
  }, [active, panel])

  const startResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || !active || !mountedRef.current) return
      event.preventDefault()

      // Detach any prior active drag before registering new window listeners.
      activeResizeRef.current?.cleanup(false)

      const pointerId = event.pointerId
      const startY = event.clientY
      const startHeight = panelHeight
      const paneHeight = paneRef.current?.clientHeight
      const viewportHeight = paneHeight && paneHeight > 0 ? paneHeight : window.innerHeight
      const activePanel = panel
      let cleanedUp = false

      const isForeignPointer = (ev: Event): boolean =>
        typeof pointerId === 'number' &&
        'pointerId' in ev &&
        typeof (ev as PointerEvent).pointerId === 'number' &&
        (ev as PointerEvent).pointerId !== pointerId

      const cleanup: ResizeCleanup = (resetState) => {
        if (cleanedUp) return
        cleanedUp = true
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onEnd)
        window.removeEventListener('pointercancel', onEnd)
        window.removeEventListener('blur', onEnd)
        if (activeResizeRef.current === activeResize) {
          activeResizeRef.current = null
        }
        if (resetState && mountedRef.current) {
          setDraggingResize(false)
        }
      }

      const onMove = (moveEvent: PointerEvent) => {
        if (isForeignPointer(moveEvent)) return
        if (moveEvent.isTrusted && moveEvent.buttons === 0) {
          cleanup(true)
          return
        }
        const next = clampFloatingChatHeight(
          startHeight + (startY - moveEvent.clientY),
          viewportHeight,
        )
        onResize(activePanel, next)
      }

      const onEnd = (endEvent: Event) => {
        if (isForeignPointer(endEvent)) return
        cleanup(true)
      }

      const activeResize: ActiveResize = { panel: activePanel, cleanup }
      activeResizeRef.current = activeResize
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onEnd)
      window.addEventListener('pointercancel', onEnd)
      window.addEventListener('blur', onEnd)
      setDraggingResize(true)
    },
    [active, onResize, paneRef, panel, panelHeight],
  )

  return { draggingResize, startResize }
}
