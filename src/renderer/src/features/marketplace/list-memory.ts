// What each Marketplace list was showing (loaded batch count, filters, search scope, item tab),
// kept in memory while another view or item page replaces it.

import { useState } from 'react'
import { useHostScope } from '@renderer/stores/host-scope'

/** In memory only: every list starts afresh with the app. One entry per computer, list and field. */
const kept = new Map<string, unknown>()

/** Reads a remembered list field synchronously outside a hook (e.g. for scroll keys). */
export function readListMemory<T>(hostId: string | null, field: string, initial: T): T {
  const key = `${hostId ?? ''}|${field}`
  return kept.has(key) ? (kept.get(key) as T) : initial
}

/** Clears all remembered Marketplace list state (used in tests). */
export function clearListMemory(): void {
  kept.clear()
}

/** `useState` for one field of a list, which comes back as it was when the list is shown again. */
export function useListMemory<T>(field: string, initial: T): [T, (next: T) => void] {
  const { hostId } = useHostScope()
  const key = `${hostId ?? ''}|${field}`
  const read = (): T => (kept.has(key) ? (kept.get(key) as T) : initial)
  const [state, setState] = useState(() => ({ key, value: read() }))
  const value = state.key === key ? state.value : read()
  const set = (next: T) => {
    kept.set(key, next)
    setState({ key, value: next })
  }
  return [value, set]
}
