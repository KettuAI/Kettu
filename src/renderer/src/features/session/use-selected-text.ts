import { useSyncExternalStore, type RefObject } from 'react'

const listeners = new Set<() => void>()
let hasSelection = false

function hasNonCollapsedSelection(): boolean {
  if (typeof document === 'undefined') return false
  const selection = document.getSelection()
  return !!selection && !selection.isCollapsed && selection.anchorNode !== null
}

function onSelectionChange(): void {
  const next = hasNonCollapsedSelection()
  if (!hasSelection && !next) return
  hasSelection = next
  for (const changed of [...listeners]) changed()
}

function subscribe(changed: () => void): () => void {
  if (listeners.size === 0 && typeof document !== 'undefined') {
    const initial = hasNonCollapsedSelection()
    document.addEventListener('selectionchange', onSelectionChange)
    hasSelection = initial
  }
  listeners.add(changed)
  return () => {
    listeners.delete(changed)
    if (listeners.size === 0) {
      if (typeof document !== 'undefined') {
        document.removeEventListener('selectionchange', onSelectionChange)
      }
      hasSelection = false
    }
  }
}

/**
 * Whether text is selected in the thread. MessageScroller follows the end again once it is near
 * it, which would move the selection away while a reply streams, so a selection holds the thread.
 * Tracks whether a non-collapsed selection exists via a shared `selectionchange` listener so
 * snapshot checks with no active selection skip `document.getSelection().isCollapsed` during
 * streamed renders and commits, while active selections still revalidate against the live range.
 */
export function useSelectedText(viewport: RefObject<HTMLElement | null>): boolean {
  return useSyncExternalStore(
    subscribe,
    () => {
      if (!hasSelection) return false
      const view = viewport.current
      if (!view) return false
      const selection = document.getSelection()
      return !!selection && !selection.isCollapsed && view.contains(selection.anchorNode)
    },
    () => false,
  )
}
