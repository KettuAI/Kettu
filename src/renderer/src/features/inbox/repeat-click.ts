import type { MouseEvent } from 'react'

/**
 * For `onClickCapture` around buttons that answer: the answer brings the next request under the
 * pointer, so the second click of a double click is not meant for it. Keys click with `detail` 0.
 */
export function ignoreRepeatClick(event: MouseEvent): void {
  if (event.detail > 1) event.stopPropagation()
}
