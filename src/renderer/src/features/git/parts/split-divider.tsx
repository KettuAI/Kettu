import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { cn } from '@renderer/lib/utils'

export interface GitSplitDividerProps {
  /** `'vertical'` separates left/right columns; `'horizontal'` separates top/bottom rows. */
  orientation?: 'vertical' | 'horizontal'
  /** `'prev'` resizes the pane before the line; `'next'` resizes the pane after it. */
  edge: 'prev' | 'next'
  /** Current size in logical CSS pixels (at 100% scale). */
  size: number
  min: number
  max: number
  defaultSize: number
  /** Current UI scale factor so pointer deltas map cleanly to logical pixel sizes. */
  scale?: number
  /** Live drag callback (may update a CSS variable directly for 120 fps smoothness). */
  onLiveResize: (nextSize: number) => void
  /** Called once on pointer up, double-click reset, or keyboard adjustment to persist the size. */
  onCommit: (nextSize: number) => void
  'aria-label': string
  className?: string
}

const KEY_STEP_PX = 16

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

/**
 * Reusable 1 px resizable split separator with a 9 px pointer grab target. Turns control-blue
 * while dragged, resets to `defaultSize` on double click, and supports keyboard nudging.
 */
export function GitSplitDivider({
  orientation = 'vertical',
  edge,
  size,
  min,
  max,
  defaultSize,
  scale = 1,
  onLiveResize,
  onCommit,
  'aria-label': ariaLabel,
  className,
}: GitSplitDividerProps) {
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{
    pointerId: number
    startPos: number
    startSize: number
    lastSize: number
    moved: boolean
  } | null>(null)

  const vertical = orientation === 'vertical'

  const handlePointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      dragRef.current = {
        pointerId: event.pointerId,
        startPos: vertical ? event.clientX : event.clientY,
        startSize: size,
        lastSize: size,
        moved: false,
      }
      setDragging(true)
    },
    [size, vertical],
  )

  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      const pos = vertical ? event.clientX : event.clientY
      const rawDelta = (pos - drag.startPos) / (scale > 0 ? scale : 1)
      const signedDelta = edge === 'next' ? -rawDelta : rawDelta
      const next = clamp(drag.startSize + signedDelta, min, max)
      if (next !== drag.lastSize) {
        drag.lastSize = next
        drag.moved = true
        onLiveResize(next)
      }
    },
    [edge, max, min, onLiveResize, scale, vertical],
  )

  const finishDrag = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      dragRef.current = null
      setDragging(false)
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
      if (drag.moved) onCommit(drag.lastSize)
    },
    [onCommit],
  )

  const handleDoubleClick = useCallback(() => {
    const reset = clamp(defaultSize, min, max)
    onLiveResize(reset)
    onCommit(reset)
  }, [defaultSize, max, min, onCommit, onLiveResize])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const decKey = vertical ? 'ArrowLeft' : 'ArrowUp'
      const incKey = vertical ? 'ArrowRight' : 'ArrowDown'
      let next: number | null = null
      if (event.key === decKey) {
        next = clamp(size + (edge === 'next' ? KEY_STEP_PX : -KEY_STEP_PX), min, max)
      } else if (event.key === incKey) {
        next = clamp(size + (edge === 'next' ? -KEY_STEP_PX : KEY_STEP_PX), min, max)
      } else if (event.key === 'Home' || event.key === 'Enter') {
        next = clamp(defaultSize, min, max)
      }
      if (next === null) return
      event.preventDefault()
      onLiveResize(next)
      onCommit(next)
    },
    [defaultSize, edge, max, min, onCommit, onLiveResize, size, vertical],
  )

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-orientation={orientation}
      aria-valuenow={Math.round(size)}
      aria-valuemin={min}
      aria-valuemax={max}
      data-git-divider={orientation}
      data-dragging={dragging || undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      className={cn(
        'kg-split-divider',
        vertical ? 'kg-split-divider--v' : 'kg-split-divider--h',
        className,
      )}
    />
  )
}
