import { createContext } from 'react'
import type { EmbeddedDiagramSnapshots } from '@shared/diagram-embed'
import type { TextPath } from './deck'

/**
 * The text an agent's call is writing on the slide: its path, the words written so far, and how
 * many of them at their start were there before.
 */
export const SlideWriting = createContext<{ path: TextPath; words: string; kept: number } | null>(
  null,
)

/** Where a picture of the deck is read from: its path, or the version it is in. */
export const SlideImages = createContext<(path: string) => string>((path) => path)

/** Embedded diagram snapshots and actions provided to all slide elements and layouts. */
export interface SlideDiagramsValue {
  snapshots: EmbeddedDiagramSnapshots
  mode: 'view' | 'comment' | 'edit'
  driven: boolean
  onOpen?: (id: string, page?: string) => void
  onRestore?: (id: string) => void
  onRetry?: (id: string) => void
}

export const SlideDiagrams = createContext<SlideDiagramsValue>({
  snapshots: {},
  mode: 'view',
  driven: false,
})
