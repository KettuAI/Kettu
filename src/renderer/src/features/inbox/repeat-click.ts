import type { MouseEvent } from 'react'

/**
 * For `onClickCapture` around buttons that answer: the answer brings the next request under the
 * pointer, so a double click's second click is not for it. Only buttons: a checkbox ticks itself.
 */
export function ignoreRepeatClick(event: MouseEvent): void {
  if (event.detail > 1 && (event.target as Element).closest('button')) event.stopPropagation()
}
