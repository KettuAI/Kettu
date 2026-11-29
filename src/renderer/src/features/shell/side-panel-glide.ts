import type { SidePane, TerminalPlacement } from '@renderer/stores/view'

/** Matches App Shell's column glide duration. */
export const SIDE_PANEL_GLIDE_MS = 420

/** Selector matching any descendant inside a gliding right-hand side panel. */
export const SIDE_PANEL_GLIDE_SELECTOR = '.kettu-pane-area[data-glide] > [data-panel]:not(#content)'

export type PaneGlideDirection = 'open' | 'close'
export type PaneGlideMode = 'split' | 'overlay'

export interface PaneGlideState {
  held: SidePane | undefined
  heldPanel: string | null
  heldPlacement: TerminalPlacement
  glide: PaneGlideDirection | null
  /** Whether the side pane covered the whole area before/during the active glide. */
  wasMaximized: boolean
}

export interface PaneGlideTransitionInput {
  panel: string | null
  pane: SidePane | undefined
  placement: TerminalPlacement
  maximized: boolean
  reducedMotion: boolean
}

/** Initial glide state matching the first rendered pane. */
export function initialPaneGlideState(
  panel: string | null,
  pane: SidePane | undefined,
  placement: TerminalPlacement,
  maximized: boolean,
): PaneGlideState {
  return {
    held: pane,
    heldPanel: panel,
    heldPlacement: placement,
    glide: null,
    wasMaximized: maximized,
  }
}

/**
 * Pure state transition for the side panel glide controller.
 * Opening or closing glides the pane; switching panels, tabs or terminal placement snaps
 * immediately; reduced-motion skips all glides; interrupting an active glide reverses cleanly.
 */
export function nextPaneGlideState(
  current: PaneGlideState,
  input: PaneGlideTransitionInput,
): PaneGlideState {
  const { panel, pane, placement, maximized, reducedMotion } = input
  // Switching sessions/panels or moving the terminal dock between side and bottom snaps at once.
  if (panel !== current.heldPanel || placement !== current.heldPlacement) {
    return {
      held: pane,
      heldPanel: panel,
      heldPlacement: placement,
      glide: null,
      wasMaximized: maximized,
    }
  }
  if (pane && pane !== current.held) {
    const shouldGlide = !reducedMotion && (current.held === undefined || current.glide === 'close')
    return {
      ...current,
      held: pane,
      glide: shouldGlide ? 'open' : null,
      wasMaximized: maximized,
    }
  }
  if (pane && current.glide === 'close') {
    return {
      ...current,
      glide: reducedMotion ? null : 'open',
      wasMaximized: maximized,
    }
  }
  if (!pane && current.held && current.glide !== 'close') {
    if (reducedMotion) {
      return {
        ...current,
        held: undefined,
        glide: null,
        wasMaximized: false,
      }
    }
    return {
      ...current,
      glide: 'close',
    }
  }
  // Changing maximized mode while an open glide is running settles immediately to avoid mixing
  // split-column geometry with full-area overlay positioning.
  if (pane && current.glide === 'open' && maximized !== current.wasMaximized) {
    return {
      ...current,
      glide: null,
      wasMaximized: maximized,
    }
  }
  if (pane && maximized !== current.wasMaximized) {
    return {
      ...current,
      wasMaximized: maximized,
    }
  }
  return current
}

/** Finalizes or cancels the active glide once its timer elapses or user interaction interrupts. */
export function finishPaneGlideState(current: PaneGlideState): PaneGlideState {
  if (!current.glide) return current
  if (current.glide === 'close') {
    return {
      ...current,
      held: undefined,
      glide: null,
      wasMaximized: false,
    }
  }
  return {
    ...current,
    glide: null,
  }
}

/** Whether `element` currently sits inside a gliding right-hand side panel. */
export function isInGlidingSidePanel(element: Pick<Element, 'closest'> | null): boolean {
  return element !== null && element.closest(SIDE_PANEL_GLIDE_SELECTOR) !== null
}

/**
 * Observes `data-glide` changes on the nearest `.kettu-pane-area` ancestor for an element mounted
 * inside the right-hand side panel. Returns an unsubscribe cleanup.
 */
export function observeSidePanelGlide(
  element: Element | null,
  onChange: (gliding: boolean) => void,
): () => void {
  if (!element || typeof MutationObserver === 'undefined') return () => {}
  const inSidePanel =
    element.closest('[data-side-panel]') !== null ||
    element.closest('[data-panel]:not(#content)') !== null
  if (!inSidePanel) return () => {}
  const area = element.closest('.kettu-pane-area')
  if (!area) return () => {}
  let last = isInGlidingSidePanel(element)
  const observer = new MutationObserver(() => {
    const next = isInGlidingSidePanel(element)
    if (next === last) return
    last = next
    onChange(next)
  })
  observer.observe(area, { attributes: true, attributeFilter: ['data-glide'] })
  return () => observer.disconnect()
}

/** Extracts the horizontal translation in pixels from a CSS `transform` matrix string. */
export function readTranslateX(transform: string | null | undefined): number {
  if (!transform || transform === 'none') return 0
  const m2d = transform.match(/^matrix\(([^)]+)\)$/)
  if (m2d) {
    const parts = m2d[1]!.split(',').map((part) => Number.parseFloat(part.trim()))
    const tx = parts[4]
    return typeof tx === 'number' && Number.isFinite(tx) ? tx : 0
  }
  const m3d = transform.match(/^matrix3d\(([^)]+)\)$/)
  if (m3d) {
    const parts = m3d[1]!.split(',').map((part) => Number.parseFloat(part.trim()))
    const tx = parts[12]
    return typeof tx === 'number' && Number.isFinite(tx) ? tx : 0
  }
  return 0
}

export interface GlideDomElement {
  dataset: Record<string, string | undefined>
  style: {
    setProperty(name: string, value: string): void
    removeProperty(name: string): void
  }
}

export interface GlidePanelElement {
  offsetWidth: number
}

export interface PreparePaneGlideOptions {
  area: GlideDomElement
  content: GlidePanelElement | null
  sidePanel: GlidePanelElement | null
  glide: PaneGlideDirection
  overlay: boolean
  gapPx: number
  previousTx: number | null
}

/**
 * Configures CSS custom properties and `data-glide-ready` before the first painted frame so the
 * pane area settles at its target layout width once and animates purely on the compositor.
 */
export function preparePaneGlideDom({
  area,
  content,
  sidePanel,
  glide,
  overlay,
  gapPx,
  previousTx,
}: PreparePaneGlideOptions): PaneGlideMode {
  const sideWidth = sidePanel?.offsetWidth ?? 0
  const contentWidth = content?.offsetWidth ?? 0
  const safeGap = Number.isFinite(gapPx) && gapPx >= 0 ? gapPx : 8
  if (overlay || sideWidth <= 0 || contentWidth <= 0) {
    area.style.removeProperty('--kp-glide-w')
    area.style.removeProperty('--kp-glide-open-x')
    area.style.removeProperty('--kp-glide-from-x')
    area.dataset.glideReady = 'overlay'
    return 'overlay'
  }
  const travel = sideWidth + safeGap
  const clampedTx = previousTx === null ? null : Math.min(Math.max(previousTx, 0), travel)
  area.style.setProperty('--kp-glide-w', `${sideWidth}px`)
  if (glide === 'open') {
    const openX = clampedTx ?? travel
    area.style.setProperty('--kp-glide-open-x', `${openX}px`)
    area.style.removeProperty('--kp-glide-from-x')
  } else {
    const fromX = clampedTx ?? 0
    area.style.setProperty('--kp-glide-from-x', `${fromX}px`)
    area.style.removeProperty('--kp-glide-open-x')
  }
  area.dataset.glideReady = 'split'
  return 'split'
}

/** Removes all temporary glide CSS properties and attributes from the pane area. */
export function clearPaneGlideDom(area: GlideDomElement | null): void {
  if (!area) return
  delete area.dataset.glideReady
  area.style.removeProperty('--kp-glide-w')
  area.style.removeProperty('--kp-glide-open-x')
  area.style.removeProperty('--kp-glide-from-x')
}
