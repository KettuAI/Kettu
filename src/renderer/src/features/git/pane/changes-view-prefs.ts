// Persisted view preferences for the Git pane's Changes page: flat vs. folder tree, and session
// grouping. Stored in localStorage and broadcast across open panes in the same window.

import { useSyncExternalStore } from 'react'
import { readJson, writeJson } from '@renderer/lib/storage'

export interface ChangesViewPrefs {
  flat: boolean
  groupBySession: boolean
}

const STORAGE_KEY = 'git:changes-view:v1'
const DEFAULT_PREFS: ChangesViewPrefs = { flat: false, groupBySession: false }

function loadPrefs(): ChangesViewPrefs {
  const raw = readJson<Partial<ChangesViewPrefs> | null>(STORAGE_KEY, null)
  if (!raw || typeof raw !== 'object') return DEFAULT_PREFS
  return {
    flat: raw.flat === true,
    groupBySession: raw.groupBySession === true,
  }
}

let current: ChangesViewPrefs | null = null
const listeners = new Set<() => void>()

function getSnapshot(): ChangesViewPrefs {
  current ??= loadPrefs()
  return current
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function emit(): void {
  for (const listener of listeners) listener()
}

export function setChangesFlatView(flat: boolean): void {
  const prev = getSnapshot()
  if (prev.flat === flat) return
  current = { ...prev, flat }
  writeJson(STORAGE_KEY, current)
  emit()
}

export function setChangesGroupBySession(groupBySession: boolean): void {
  const prev = getSnapshot()
  if (prev.groupBySession === groupBySession) return
  current = { ...prev, groupBySession }
  writeJson(STORAGE_KEY, current)
  emit()
}

export function useChangesViewPrefs(): ChangesViewPrefs {
  return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_PREFS)
}
