// The stashed draft pointed at in the Prompt Stash menu, shown faintly in the empty box it would
// go into. It is kept per box text rather than per draft key, so two panes on one session do not
// show each other's preview, and hovering a row renders the box alone, not its composer.

import { useCallback, useSyncExternalStore } from 'react'
import type { BoxText } from './use-prompt-box'

const previews = new WeakMap<BoxText, string>()
const listeners = new WeakMap<BoxText, Set<() => void>>()

/** Shows `text` in the box while it is empty, or its own placeholder again with null. */
export function setStashPreview(source: BoxText, text: string | null): void {
  if ((previews.get(source) ?? null) === text) return
  if (text === null) previews.delete(source)
  else previews.set(source, text)
  for (const listener of listeners.get(source) ?? []) listener()
}

export function useStashPreview(source: BoxText): string | null {
  const subscribe = useCallback(
    (listener: () => void) => {
      let set = listeners.get(source)
      if (!set) {
        set = new Set()
        listeners.set(source, set)
      }
      set.add(listener)
      return () => {
        set.delete(listener)
      }
    },
    [source],
  )
  const read = () => previews.get(source) ?? null
  return useSyncExternalStore(subscribe, read, read)
}
