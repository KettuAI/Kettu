import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react'
import type { SideCards, SideRoom } from '@shared/artifact-fit'
import { createBarSaveTracker, resolveBarSave } from '@shared/bar-save'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import type { SaveState } from './tool-parts'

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
/** Under this width the bar no longer shares the window's corner with the window's own buttons. */
export const STACK_PX = 560
/** The cards' widths and the gap they and the tools keep from the edges, in pixels. */
export const LEFT_W = 264
export const RIGHT_W = 320
export const EDGE = 12

/** The room an open card takes at each side of a view this wide: none where it lies over or under. */
export function sideRoom(width: number): SideRoom {
  const tier = tierOf(width)
  return {
    left: tier === 'wide' ? LEFT_W + EDGE : 0,
    right: tier === 'narrow' ? 0 : RIGHT_W + EDGE,
  }
}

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

/** Transient edit save status shown in place of the top bar's version label. */
export interface BarSave {
  save: SaveState
  onRetry: () => void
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
  insets: Insets
  /** Which cards are open beside the content, for a fit to count. */
  open: SideCards
  /** Active side-card containers (left or right); null when closed or docked at the bottom. */
  cards: { left: HTMLElement | null; right: HTMLElement | null }
  /** The viewer body container (`.avs-body`), for portaling viewer-scoped popovers. */
  body: HTMLElement | null
  targets: Record<Slot, HTMLElement | null>
  /** The left card, for controls that show and hide it; null for a kind without one. */
  leftCard: { shown: boolean; popped: boolean; setShown: (shown: boolean) => void } | null
  /** The zoom while the bar's More holds it. */
  foldedZoom: FoldedZoom | null
  setFoldedZoom: (zoom: FoldedZoom | null) => void
  /** Current shown version number, so no-op saves that do not advance it stay quiet. */
  version: number | null
  /** Transient save status published by the active editor to the top bar's version slot. */
  barSave: BarSave | null
  setBarSave: (save: BarSave | null) => void
}

export const ShellContext = createContext<ShellValue | null>(null)

export const NO_SHELL: ShellValue = {
  where: 'main',
  full: true,
  tier: 'wide',
  width: 0,
  tight: false,
  insets: { left: 0, right: 0 },
  open: { left: false, right: false },
  cards: { left: null, right: null },
  body: null,
  targets: { left: null, leftHead: null, right: null, dock: null, zoom: null, pill: null },
  leftCard: null,
  foldedZoom: null,
  setFoldedZoom: () => {},
  version: null,
  barSave: null,
  setBarSave: () => {},
}

export interface DockCommentState {
  mode: 'view' | 'comment' | 'edit'
  kind: 'canvas' | 'diagram' | 'document' | 'slides' | 'sheet' | 'web' | null
  hasDrafts: boolean
  control: ReactNode
}

/** Ambient comment-mode & batch-send state injected into every viewer's bottom dock. */
export const DockAfterContext = createContext<DockCommentState | null>(null)

/** The shell around the content: its width tier, the room its cards take and its slots. */
export function useShell(): ShellValue {
  return useContext(ShellContext) ?? NO_SHELL
}

/** How long "Saved as vN" / "Undone" stays in the version slot before returning to the version label. */
const BAR_SAVE_SETTLE_MS = 3200

/** Publishes an editor's save state to the top bar's version slot so the bottom dock stays still. */
export function useBarSave(save: SaveState | null, onRetry: () => void): void {
  const { setBarSave, version } = useShell()
  const retryRef = useRef(onRetry)
  const versionRef = useRef(version)
  const trackerRef = useRef(createBarSaveTracker(version))
  useEffect(() => {
    retryRef.current = onRetry
    versionRef.current = version
  })
  const key = !save
    ? ''
    : save.state === 'pending'
      ? 'pending'
      : save.state === 'saved'
        ? `saved:${save.version}:${save.edits}`
        : save.state === 'undone'
          ? `undone:${save.version}`
          : `failed:${save.text ?? ''}:${save.error}:${save.retry !== false}`
  useEffect(() => {
    if (key === '') {
      trackerRef.current = createBarSaveTracker(version)
    } else if (
      trackerRef.current.pendingBase === null &&
      version !== null &&
      (trackerRef.current.baseVersion === null || version > trackerRef.current.baseVersion)
    ) {
      trackerRef.current = { baseVersion: version, pendingBase: null }
    }
  }, [version, key])
  useEffect(() => {
    const { next, visible } = resolveBarSave(trackerRef.current, save, versionRef.current)
    trackerRef.current = next
    if (!visible) {
      setBarSave(null)
      return
    }
    setBarSave({ save: visible, onRetry: () => retryRef.current() })
    if (visible.state !== 'saved' && visible.state !== 'undone') return
    const timer = setTimeout(() => setBarSave(null), BAR_SAVE_SETTLE_MS)
    return () => clearTimeout(timer)
    // Key encodes every rendered field of `save`; callback and live version go through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, setBarSave])
  useEffect(() => () => setBarSave(null), [setBarSave])
}
