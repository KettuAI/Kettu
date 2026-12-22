import { create } from 'zustand'
import { DEFAULT_SETTINGS, type SettingsFile, type SettingsPatch } from '@shared/settings'

/**
 * Recursively merges plain JSON values so unchanged sub-objects and arrays keep their previous
 * object references. Returns `prev` by reference when `prev` and `next` are deep-equal.
 */
export function mergeStructural<T>(prev: T, next: T): T {
  if (Object.is(prev, next)) return prev
  if (typeof prev !== 'object' || typeof next !== 'object' || prev === null || next === null) {
    return next
  }
  if (Array.isArray(prev)) {
    if (!Array.isArray(next)) return next
    let same = prev.length === next.length
    const out = new Array<unknown>(next.length)
    for (let i = 0; i < next.length; i++) {
      const merged = i < prev.length ? mergeStructural(prev[i], next[i]) : next[i]
      out[i] = merged
      if (same && !Object.is(merged, prev[i])) same = false
    }
    return (same ? prev : out) as T
  }
  if (Array.isArray(next)) return next
  const prevRec = prev as Record<string, unknown>
  const nextRec = next as Record<string, unknown>
  let prevKeyCount = 0
  for (const key in prevRec) {
    if (Object.hasOwn(prevRec, key) && prevRec[key] !== undefined) prevKeyCount++
  }
  let nextKeyCount = 0
  let same = true
  const out: Record<string, unknown> = {}
  for (const key in nextRec) {
    if (!Object.hasOwn(nextRec, key)) continue
    const nextVal = nextRec[key]
    if (nextVal === undefined) continue
    nextKeyCount++
    if (Object.hasOwn(prevRec, key)) {
      const merged = mergeStructural(prevRec[key], nextVal)
      out[key] = merged
      if (same && !Object.is(merged, prevRec[key])) same = false
    } else {
      out[key] = nextVal
      same = false
    }
  }
  if (same && prevKeyCount === nextKeyCount) return prev
  return out as T
}

export interface SettingsStore {
  settings: SettingsFile
  loaded: boolean
  /** Why another host's settings could not be read, while it has never sent them. */
  error?: string | null
  update(patch: SettingsPatch): Promise<void>
}

export function applySettings(settings: SettingsFile, options?: { loaded?: boolean }): void {
  useSettingsStore.setState((state) => {
    const merged = mergeStructural(state.settings, settings)
    const markLoaded = options?.loaded === true && !state.loaded
    if (merged === state.settings && !markLoaded) return state
    return markLoaded ? { settings: merged, loaded: true } : { settings: merged }
  })
}

export const useSettingsStore = create<SettingsStore>()(() => ({
  settings: DEFAULT_SETTINGS,
  loaded: false,
  async update(patch) {
    const settings = await window.kettu.settings.update(patch)
    applySettings(settings)
  },
}))
