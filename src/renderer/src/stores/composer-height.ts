import { create } from 'zustand'
import { readJson, removeKey, writeJson } from '@renderer/lib/storage'

// The prompt box's height as the user dragged it, kept on this device in localStorage and shared
// by the session composer and New session. Null leaves it automatic: two lines, growing with the
// text up to a cap.

const KEY = 'composer-height'

/** The most a dragged box takes of the window's height. */
export const MAX_HEIGHT_SHARE = 0.5

function load(): number | null {
  const stored = readJson<unknown>(KEY, null)
  return typeof stored === 'number' && Number.isFinite(stored) && stored > 0
    ? Math.round(stored)
    : null
}

export const useComposerHeight = create<{ height: number | null }>(() => ({ height: load() }))

/** CSS value for `--box-height`, capped for a window shorter than when it was dragged. */
export function composerBoxHeightValue(height: number): string {
  return `min(${height}px, ${MAX_HEIGHT_SHARE * 100}svh)`
}

/** Applies or clears `--box-height` directly on cached composer host elements during a drag. */
export function previewComposerHeight(hosts: readonly HTMLElement[], height: number | null): void {
  const value = height === null ? null : composerBoxHeightValue(height)
  for (const el of hosts) {
    if (value === null) el.style.removeProperty('--box-height')
    else el.style.setProperty('--box-height', value)
  }
}

/** Sets the box's height in pixels, or null to make it automatic again. */
export function setComposerHeight(height: number | null): void {
  if (useComposerHeight.getState().height === height) return
  useComposerHeight.setState({ height })
}

let saveTimer: ReturnType<typeof setTimeout> | undefined
useComposerHeight.subscribe(({ height }) => {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => (height === null ? removeKey(KEY) : writeJson(KEY, height)), 300)
})
