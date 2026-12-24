// Kept apart from frame-theme.ts, which code without a window reads too: the themes store needs one.

import { onColorsChange } from '@renderer/stores/themes'

/** Calls `changed` whenever the window's theme may be another one, until it is taken back. */
export function watchFrameTheme(changed: () => void): () => void {
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return () => {}
  const observer = new MutationObserver(changed)
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style'],
  })
  const offColors = onColorsChange(changed)
  return () => {
    observer.disconnect()
    offColors()
  }
}
