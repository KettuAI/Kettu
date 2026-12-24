import { useCallback, useSyncExternalStore } from 'react'
import type { HistoryScope } from '@shared/git-history-graph'
import { readJson, writeJson } from '@renderer/lib/storage'

const HISTORY_SCOPE_KEY = 'kettu.git.historyScope'

function isHistoryScope(value: unknown): value is HistoryScope {
  return value === 'branch' || value === 'all'
}

let currentScope: HistoryScope = (() => {
  const stored = readJson<unknown>(HISTORY_SCOPE_KEY, 'branch')
  return isHistoryScope(stored) ? stored : 'branch'
})()

const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): HistoryScope {
  return currentScope
}

/** Persists the chosen History scope (`branch` or `all`) across sessions and panes. */
export function setHistoryScope(next: HistoryScope): void {
  if (currentScope === next) return
  currentScope = next
  writeJson(HISTORY_SCOPE_KEY, next)
  for (const listener of listeners) listener()
}

/** Reads and updates the remembered History scope (defaults to `'branch'`). */
export function useHistoryScope(): [HistoryScope, (next: HistoryScope) => void] {
  const scope = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const update = useCallback((next: HistoryScope) => setHistoryScope(next), [])
  return [scope, update]
}
