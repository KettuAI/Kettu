import { useSyncExternalStore, type RefObject } from 'react'

/**
 * Whether text is selected in the thread. MessageScroller follows the end again once it is near
 * it, which would move the selection away while a reply streams, so a selection holds the thread.
 */
export function useSelectedText(viewport: RefObject<HTMLElement | null>): boolean {
  return useSyncExternalStore(onSelectionChange, () => {
    const view = viewport.current
    const selection = document.getSelection()
    return !!view && !!selection && !selection.isCollapsed && view.contains(selection.anchorNode)
  })
}

function onSelectionChange(changed: () => void): () => void {
  document.addEventListener('selectionchange', changed)
  return () => document.removeEventListener('selectionchange', changed)
}
