import { create } from 'zustand'
import {
  clampTocWidth,
  DEFAULT_TOC_WIDTH,
  readStoredTocWidth,
  writeStoredTocWidth,
} from '@shared/markdown-toc'
import { layoutStorage } from '@renderer/lib/storage'

// Persisted width (px) for the docked Markdown Table of Contents and Document Artifact outline.
export const useTocWidth = create<{ width: number }>(() => ({
  width: readStoredTocWidth(layoutStorage),
}))

/** Clamps, persists, and syncs the docked Table of Contents width in px. */
export function setTocWidth(width: number): number {
  const next = writeStoredTocWidth(layoutStorage, clampTocWidth(width))
  if (useTocWidth.getState().width !== next) {
    useTocWidth.setState({ width: next })
  }
  return next
}

/** Resets the docked Table of Contents width back to `DEFAULT_TOC_WIDTH` (248px). */
export function resetTocWidth(): number {
  return setTocWidth(DEFAULT_TOC_WIDTH)
}
