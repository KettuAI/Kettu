// The pixel sizes of the pictures shown in threads, by the key the viewer knows each by, so that a
// row laid out again, as when the thread scrolls back to it, has its height at once.

import { useSyncExternalStore } from 'react'

export interface PictureSize {
  width: number
  height: number
}

const MAX_SIZES = 2000
const sizes = new Map<string, PictureSize>()
const listeners = new Set<() => void>()
let version = 0

export function rememberPictureSize(key: string, width: number, height: number): void {
  const known = sizes.get(key)
  if (width <= 0 || height <= 0 || (known?.width === width && known.height === height)) return
  sizes.delete(key)
  sizes.set(key, { width, height })
  while (sizes.size > MAX_SIZES) sizes.delete(sizes.keys().next().value!)
  version++
  for (const listener of listeners) listener()
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Reads the sizes known so far, and renders again as more are. */
export function usePictureSizes(): (key: string) => PictureSize | undefined {
  useSyncExternalStore(subscribe, () => version)
  return (key) => sizes.get(key)
}
