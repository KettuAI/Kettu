import { createContext } from 'react'
import type { TextPath } from './deck'

/**
 * The text an agent's call is writing on the slide: its path, the words written so far, and how
 * many of them at their start were there before.
 */
export const SlideWriting = createContext<{ path: TextPath; words: string; kept: number } | null>(
  null,
)
