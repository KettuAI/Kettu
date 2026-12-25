// Persistent per-category sort preferences for Marketplace Discover kind pages.
// Each category (plugins, skills, mcp, workflow, themes) remembers its last chosen sort independently.

import { useCallback, useSyncExternalStore } from 'react'
import {
  parseCategorySortPrefs,
  type CatalogSort,
  type SortableMarketCategory,
} from '@shared/marketplace-discover'
import { readJson, writeJson } from '@renderer/lib/storage'

const STORAGE_KEY = 'marketplace:sort:v1'

const listeners = new Set<() => void>()

let cachedRaw: string | null | undefined = undefined
let cachedPrefs: Record<SortableMarketCategory, CatalogSort> = parseCategorySortPrefs(null)

function readRaw(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null
  } catch {
    return null
  }
}

function getSnapshot(): Record<SortableMarketCategory, CatalogSort> {
  const raw = readRaw()
  if (raw !== cachedRaw) {
    cachedRaw = raw
    cachedPrefs = parseCategorySortPrefs(readJson<unknown>(STORAGE_KEY, null))
  }
  return cachedPrefs
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEY) {
      cachedRaw = undefined
      listener()
    }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage)
  }
  return () => {
    listeners.delete(listener)
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorage)
    }
  }
}

function emit(): void {
  for (const listener of listeners) listener()
}

export function setCategorySort(category: SortableMarketCategory, next: CatalogSort): void {
  const current = getSnapshot()
  if (current[category] === next) return
  const updated: Record<SortableMarketCategory, CatalogSort> = {
    ...current,
    [category]: next,
  }
  cachedPrefs = updated
  if (writeJson(STORAGE_KEY, updated)) {
    cachedRaw = readRaw()
  }
  emit()
}

export function useCategorySortPrefs(): Record<SortableMarketCategory, CatalogSort> {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useCategorySort(
  category: SortableMarketCategory,
): readonly [CatalogSort, (next: CatalogSort) => void] {
  const prefs = useCategorySortPrefs()
  const setSort = useCallback((next: CatalogSort) => setCategorySort(category, next), [category])
  return [prefs[category], setSort] as const
}
