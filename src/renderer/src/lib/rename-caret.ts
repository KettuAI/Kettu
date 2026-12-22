import { useEffectEvent, useLayoutEffect, type MouseEvent, type RefObject } from 'react'

/** Where on a name a press asked to rename it, in viewport pixels. */
export interface CaretPoint {
  x: number
  y: number
}

/** The point of a click or double-click; null when a key pressed the button. */
export function pressPoint(event: MouseEvent): CaretPoint | null {
  return event.detail === 0 ? null : { x: event.clientX, y: event.clientY }
}

/**
 * Puts the caret in a rename field that just took a name's place, with nothing selected: where the
 * name was pressed, or at its end when the rename came from a menu or a key. A name too long for
 * the field takes it at the start instead, since the end would scroll the words away; the focus
 * has already scrolled them there, which is undone before the press is looked up.
 */
export function placeCaret(input: HTMLInputElement, at: CaretPoint | null = null): void {
  input.scrollLeft = 0
  const hit = at ? document.caretPositionFromPoint?.(at.x, at.y) : null
  const rest = input.scrollWidth > input.clientWidth ? 0 : input.value.length
  const offset = hit?.offsetNode === input ? hit.offset : rest
  input.setSelectionRange(offset, offset)
}

/** `placeCaret` as the field appears, before its first paint. */
export function useRenameCaret(
  field: RefObject<HTMLInputElement | null>,
  at: CaretPoint | null = null,
): void {
  const place = useEffectEvent(() => {
    if (field.current) placeCaret(field.current, at)
  })
  useLayoutEffect(() => place(), [])
}
