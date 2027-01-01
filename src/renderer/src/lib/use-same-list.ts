import { useRef } from 'react'

/** Whether two lists hold the same items in the same order. */
export const sameItems = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a === b || (a.length === b.length && a.every((item, i) => Object.is(item, b[i])))

/**
 * zustand's `useShallow` for a selector that returns a list: the last list while every item is the
 * same. `useShallow` compares lists through a Map of each one's entries, which for a list of
 * thousands, such as a large project's sessions, costs more on every store change than it saves.
 */
export function useSameList<S, T>(selector: (state: S) => readonly T[]): (state: S) => T[] {
  const prev = useRef<readonly T[] | undefined>(undefined)
  return (state) => {
    const next = selector(state)
    const last = prev.current
    if (last && sameItems(last, next)) return last as T[]
    prev.current = next
    return next as T[]
  }
}
