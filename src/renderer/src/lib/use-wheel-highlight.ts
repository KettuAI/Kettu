import { useRef, type MouseEvent, type WheelEvent } from 'react'

/** A wheel turn, a trackpad's glide included, reports at least this often while it lasts. */
const WHEEL_MS = 200

/**
 * For a list whose rows are highlighted as the mouse moves over them: also highlights the row that
 * a wheel turn brings under a still pointer. A scroll the arrow keys cause leaves the highlight
 * where they put it. The rows are options whose ids end in `-<index>`.
 */
export function useWheelHighlight(highlight: (index: number) => void) {
  const turned = useRef(Number.NEGATIVE_INFINITY)
  return {
    onWheel: (event: WheelEvent) => {
      turned.current = event.timeStamp
    },
    onMouseOver: (event: MouseEvent) => {
      if (event.timeStamp - turned.current > WHEEL_MS) return
      const id = (event.target as Element).closest('[role="option"]')?.id
      const index = id ? Number(id.slice(id.lastIndexOf('-') + 1)) : Number.NaN
      if (Number.isInteger(index)) highlight(index)
    },
  }
}
