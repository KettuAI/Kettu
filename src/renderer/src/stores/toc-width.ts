import { create } from 'zustand'
import {
  clampTocWidth,
  DEFAULT_TOC_WIDTH,
  readStoredTocWidth,
  writeStoredTocWidth,
} from '@shared/markdown-toc'
import { layoutStorage } from '@renderer/lib/storage'

// Persisted width (px) for the docked Markdown Table of Contents and Document Artifact outline.
// `own` is false until the user has chosen one: each place then has its own default.
export const useTocWidth = create<{ width: number; own: boolean }>(() => {
  const width = readStoredTocWidth(layoutStorage)
  return { width, own: width !== DEFAULT_TOC_WIDTH }
})

/** Clamps, persists, and syncs the docked Table of Contents width in px. */
export function setTocWidth(width: number): number {
  const next = writeStoredTocWidth(layoutStorage, clampTocWidth(width))
  const was = useTocWidth.getState()
  if (was.width !== next || !was.own) useTocWidth.setState({ width: next, own: true })
  return next
}

/** Resets the docked Table of Contents width back to `DEFAULT_TOC_WIDTH` (248px). */
export function resetTocWidth(): number {
  const width = setTocWidth(DEFAULT_TOC_WIDTH)
  useTocWidth.setState({ own: false })
  return width
}
