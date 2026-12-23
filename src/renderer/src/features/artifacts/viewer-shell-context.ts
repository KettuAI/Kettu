import { createContext, useContext } from 'react'
import type { MenuItem } from '@renderer/components/affect/app-shell'

/**
 * How much room the viewer has, by its own width and nothing else: wide keeps labels and both
 * cards, middle shows one card at a time, narrow lays the cards over the content or under it.
 */
export type Tier = 'wide' | 'middle' | 'narrow'

export function tierOf(width: number): Tier {
  return width >= 960 ? 'wide' : width >= 640 ? 'middle' : 'narrow'
}

/** Under this width the bar folds Present, Share, Export and the zoom into More. */
export const TIGHT_PX = 480
/**
 * From this width the tools on the bar's right take their words too: below it, with the modes'
 * words and who is here, they would meet the centred modes.
 */
export const LABELLED_PX = 1200
/** With less room than this a notice says only the main thing, its actions in short words. */
export const NOTICE_WORDS_PX = 464
/** What a notice leaves free beside it, open cards or not; viewer-shell.css has the same. */
export const NOTICE_CLEAR: Record<Tier, number> = { wide: 680, middle: 356, narrow: 24 }
/** The cards' widths and the gap they and the tools keep from the edges, in pixels. */
export const LEFT_W = 264
export const RIGHT_W = 320
export const EDGE = 12

/**
 * A place in the shell a kind fills: the contents card and its head, its own right card, the tools
 * at the foot's middle, the zoom at the foot's right, and the notice at the top.
 */
export type Slot = 'left' | 'leftHead' | 'right' | 'dock' | 'zoom' | 'pill'

/** The zoom as the bar's More lists it where the foot has no room for it. */
export interface FoldedZoom {
  label: string
  items: MenuItem[]
}

/** The room the open cards cover at each side, which a fit or a jump to something keeps clear. */
export interface Insets {
  left: number
  right: number
}

export interface ShellValue {
  where: 'main' | 'panel'
  /** In the main area or in a maximized side panel, where the bar and its buttons are larger. */
  full: boolean
  tier: Tier
  /** The viewer's own width in pixels; 0 until it is measured. */
  width: number
  tight: boolean
  /** Whether the bar has room for the words of the tools on its right. */
  labelled: boolean
  insets: Insets
  /** Active side-card containers (left or right); null when closed or docked at the bottom. */
  cards: { left: HTMLElement | null; right: HTMLElement | null }
  targets: Record<Slot, HTMLElement | null>
  /** The left card, for controls that show and hide it; null for a kind without one. */
  leftCard: { shown: boolean; popped: boolean; setShown: (shown: boolean) => void } | null
  /** The zoom while the bar's More holds it. */
  foldedZoom: FoldedZoom | null
  setFoldedZoom: (zoom: FoldedZoom | null) => void
}

export const ShellContext = createContext<ShellValue | null>(null)

export const NO_SHELL: ShellValue = {
  where: 'main',
  full: true,
  tier: 'wide',
  width: 0,
  tight: false,
  labelled: true,
  insets: { left: 0, right: 0 },
  cards: { left: null, right: null },
  targets: { left: null, leftHead: null, right: null, dock: null, zoom: null, pill: null },
  leftCard: null,
  foldedZoom: null,
  setFoldedZoom: () => {},
}

/** The shell around the content: its width tier, the room its cards take and its slots. */
export function useShell(): ShellValue {
  return useContext(ShellContext) ?? NO_SHELL
}
