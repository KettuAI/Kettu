import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNoHover } from '@renderer/hooks/use-no-hover'
import { useFileDragStore } from './file-drag'
import type { FilePreviewSource } from './file-hover-cache'
import {
  FILE_HOVER_CLOSE_DELAY_MS,
  FILE_HOVER_OPEN_DELAY_MS,
  type LineRange,
} from './file-hover-model'
import type { FileHoverPreviewKind } from './file-hover-preview'

const SWITCH_DELAY_MS = 80

export interface AnchoredFileHoverTarget {
  /** Stable identifier for deduplicating repeated pointerenter events on the same item. */
  key: string
  element: HTMLElement
  source: FilePreviewSource | null
  path: string
  kind?: FileHoverPreviewKind
  range?: LineRange | null
  onOpen?: (() => void) | null
}

export interface AnchoredFileHoverController {
  target: AnchoredFileHoverTarget | null
  enter: (next: AnchoredFileHoverTarget) => void
  leave: () => void
  clear: () => void
  popupHandlers: {
    onPointerEnter: () => void
    onPointerLeave: () => void
  }
}

/**
 * Shared hover-preview state for virtualized file trees, filtered lists, and tab strips.
 * Keeps a single popover per container (avoiding per-row HoverCard overhead), grants a short
 * close grace so the pointer can travel into the scrollable preview card, and dismisses
 * immediately on drag, scroll, pointerdown, or touch devices.
 */
export function useAnchoredFileHover({
  suppressed = false,
}: {
  suppressed?: boolean
} = {}): AnchoredFileHoverController {
  const noHover = useNoHover()
  const dragging = useFileDragStore((s) => s.dragging !== null)
  const blocked = noHover || suppressed || dragging
  const [target, setTarget] = useState<AnchoredFileHoverTarget | null>(null)
  const [wasBlocked, setWasBlocked] = useState(blocked)
  if (blocked !== wasBlocked) {
    setWasBlocked(blocked)
    if (blocked && target !== null) setTarget(null)
  }
  const targetRef = useRef<AnchoredFileHoverTarget | null>(null)
  const openTimer = useRef<number | undefined>(undefined)
  const closeTimer = useRef<number | undefined>(undefined)

  useEffect(() => {
    targetRef.current = blocked ? null : target
  }, [blocked, target])

  const cancelTimers = useCallback(() => {
    window.clearTimeout(openTimer.current)
    window.clearTimeout(closeTimer.current)
  }, [])

  const clear = useCallback(() => {
    cancelTimers()
    targetRef.current = null
    setTarget((prev) => (prev === null ? prev : null))
  }, [cancelTimers])

  useEffect(() => {
    if (!blocked) return
    cancelTimers()
    targetRef.current = null
  }, [blocked, cancelTimers])

  useEffect(() => () => cancelTimers(), [cancelTimers])

  const enter = useCallback(
    (next: AnchoredFileHoverTarget) => {
      if (blocked) return
      window.clearTimeout(closeTimer.current)
      window.clearTimeout(openTimer.current)
      if (targetRef.current?.key === next.key && targetRef.current.element === next.element) return
      const delay = targetRef.current ? SWITCH_DELAY_MS : FILE_HOVER_OPEN_DELAY_MS
      openTimer.current = window.setTimeout(() => {
        if (!next.element.isConnected) return
        targetRef.current = next
        setTarget(next)
      }, delay)
    },
    [blocked],
  )

  const leave = useCallback(() => {
    window.clearTimeout(openTimer.current)
    if (!targetRef.current) return
    window.clearTimeout(closeTimer.current)
    closeTimer.current = window.setTimeout(() => {
      targetRef.current = null
      setTarget((prev) => (prev === null ? prev : null))
    }, FILE_HOVER_CLOSE_DELAY_MS)
  }, [])

  const popupHandlers = useMemo(
    () => ({
      onPointerEnter: () => {
        window.clearTimeout(closeTimer.current)
      },
      onPointerLeave: () => {
        window.clearTimeout(closeTimer.current)
        closeTimer.current = window.setTimeout(() => {
          targetRef.current = null
          setTarget((prev) => (prev === null ? prev : null))
        }, FILE_HOVER_CLOSE_DELAY_MS)
      },
    }),
    [],
  )

  return {
    target: blocked ? null : target,
    enter,
    leave,
    clear,
    popupHandlers,
  }
}
