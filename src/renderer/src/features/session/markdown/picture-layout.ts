// Shared ResizeObserver, column-breakout geometry, and paint-containment helpers for BlockPicture
// and MermaidBlock. Kept separate from block-frame.tsx so React Fast Refresh stays active.

import { isShellResizing, observeShellResize } from '@renderer/features/shell/shell-resize'

/**
 * Minimum inline scale floor relative to natural SVG width. Wide diagrams stop shrinking at 75%
 * of their intrinsic width so node labels remain legible and scroll smoothly within the stage.
 */
export const MIN_PICTURE_SCALE = 0.75
/** Minimum breathing margin kept from the thread viewport's left and right edges when breaking out. */
const BREAKOUT_MARGIN_PX = 24
/** Bucket width for diagram reflow room queries so minor window resizes do not thrash renders. */
const ROOM_BUCKET_PX = 32

export interface BreakoutLayout {
  width: number
  marginLeft: number
  bleed: boolean
  displayWidth: number
}

export interface PictureInlineSize {
  border: number
  content: number
}

const pictureMeasures = new Map<Element, Set<() => void>>()
export const pictureInlineSizes = new Map<Element, PictureInlineSize>()
let sharedPictureObserver: ResizeObserver | null = null
const deferredPictureMeasures = new Set<() => void>()
let stopPictureResizeWatch: (() => void) | null = null
const widePictureCounts = new WeakMap<Element, number>()

export function observePictureElements(targets: Element[], onResize: () => void): () => void {
  if (typeof ResizeObserver !== 'function') return () => {}
  sharedPictureObserver ??= new ResizeObserver((entries) => {
    const callbacks = new Set<() => void>()
    for (const entry of entries) {
      const border = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
      const content = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
      const prev = pictureInlineSizes.get(entry.target)
      if (prev && prev.border === border && prev.content === content) continue
      pictureInlineSizes.set(entry.target, { border, content })
      const set = pictureMeasures.get(entry.target)
      if (set) {
        for (const cb of set) callbacks.add(cb)
      }
    }
    if (callbacks.size === 0) return
    if (isShellResizing()) {
      for (const cb of callbacks) deferredPictureMeasures.add(cb)
      stopPictureResizeWatch ??= observeShellResize(null, (resizing) => {
        if (resizing) return
        stopPictureResizeWatch?.()
        stopPictureResizeWatch = null
        if (deferredPictureMeasures.size === 0) return
        const batch = [...deferredPictureMeasures]
        deferredPictureMeasures.clear()
        for (const cb of batch) cb()
      })
      return
    }
    for (const cb of callbacks) cb()
  })
  const unique = [...new Set(targets)]
  for (const target of unique) {
    let set = pictureMeasures.get(target)
    if (!set) {
      set = new Set()
      pictureMeasures.set(target, set)
      sharedPictureObserver.observe(target)
    }
    set.add(onResize)
  }
  return () => {
    deferredPictureMeasures.delete(onResize)
    for (const target of unique) {
      const set = pictureMeasures.get(target)
      if (!set) continue
      set.delete(onResize)
      if (set.size === 0) {
        sharedPictureObserver?.unobserve(target)
        pictureMeasures.delete(target)
        pictureInlineSizes.delete(target)
      }
    }
    if (pictureMeasures.size === 0 && sharedPictureObserver) {
      sharedPictureObserver.disconnect()
      sharedPictureObserver = null
      stopPictureResizeWatch?.()
      stopPictureResizeWatch = null
    }
  }
}

export function retainWidePicture(el: Element): () => void {
  const next = (widePictureCounts.get(el) ?? 0) + 1
  widePictureCounts.set(el, next)
  if (next === 1) el.setAttribute('data-wide-picture', '')
  return () => {
    const count = (widePictureCounts.get(el) ?? 1) - 1
    if (count <= 0) {
      widePictureCounts.delete(el)
      el.removeAttribute('data-wide-picture')
    } else {
      widePictureCounts.set(el, count)
    }
  }
}

/**
 * Returns the thread scroll viewport when `el` sits directly inside an unboxed agent reply in the
 * session thread so diagrams can break out past the prose column. Returns `null` inside cards,
 * user bubbles, tool outputs, tables, quotes, compact markdown, or boxed agent-message themes.
 */
export function findBreakoutViewport(el: HTMLElement): HTMLElement | null {
  if (!el.closest('.ks-answer')) return null
  if (
    el.closest('.markdown-compact, .ks-user, .ui-tcc, blockquote, td, th, [data-table-modal-body]')
  ) {
    return null
  }
  const viewport = el.closest<HTMLElement>('[data-slot="message-scroller-viewport"]')
  if (!viewport || !viewport.closest('.ks-thread')) return null
  const card = el.closest<HTMLElement>('.ui-ansc__card')
  if (card && typeof getComputedStyle === 'function') {
    const cs = getComputedStyle(card)
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
    const borderX = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0)
    if (padX > 1 || borderX > 0.5) return null
  }
  return viewport
}

function bucketRoom(rawWidth: number): number | undefined {
  if (!Number.isFinite(rawWidth) || rawWidth <= 0) return undefined
  return Math.max(256, Math.floor(rawWidth / ROOM_BUCKET_PX) * ROOM_BUCKET_PX)
}

/** Measures the available diagram width (bucketed) for responsive vertical reflow in narrow panes. */
export function measurePictureRoom(el: HTMLElement | null): number | undefined {
  if (!el) return undefined
  const viewport = findBreakoutViewport(el)
  if (viewport) {
    const width = viewport.clientWidth - BREAKOUT_MARGIN_PX * 2
    return width > 0 ? bucketRoom(width) : undefined
  }
  const parent = el.parentElement
  if (!parent) return undefined
  return parent.clientWidth > 0 ? bucketRoom(parent.clientWidth) : undefined
}

/** Watches pane or column width changes and reports updated bucketed diagram room widths. */
export function subscribePictureRoom(
  el: HTMLElement,
  onChange: (room: number | undefined) => void,
): () => void {
  const viewport = findBreakoutViewport(el)
  const target = viewport ?? el.parentElement
  if (!target) return () => {}
  return observePictureElements([target], () => {
    onChange(measurePictureRoom(el))
  })
}

export function computeBreakout(
  root: HTMLElement,
  viewport: HTMLElement,
  intrinsicWidth: number,
): BreakoutLayout | null {
  const parent = root.parentElement
  if (!parent) return null
  const vpW = Math.floor(viewport.clientWidth)
  if (vpW <= 0) return null
  const vpRect = viewport.getBoundingClientRect()
  const colRect = parent.getBoundingClientRect()
  const colW = Math.floor(colRect.width)
  if (colW <= 0 || intrinsicWidth <= colW) return null

  const leftSpace = colRect.left - vpRect.left
  const room = Math.max(colW, vpW - BREAKOUT_MARGIN_PX * 2)
  const displayWidth = Math.max(
    Math.min(intrinsicWidth, room),
    Math.round(intrinsicWidth * MIN_PICTURE_SCALE),
  )

  if (displayWidth > room) {
    const marginLeft = Math.round(-leftSpace)
    return { width: vpW, marginLeft, bleed: true, displayWidth }
  }
  if (displayWidth <= colW) return null

  const finalWidth = Math.min(Math.ceil(displayWidth), vpW)
  const idealShift = (colW - finalWidth) / 2
  const minShift = Math.min(0, BREAKOUT_MARGIN_PX - leftSpace)
  const maxShift = Math.max(minShift, vpW - BREAKOUT_MARGIN_PX - finalWidth - leftSpace)
  let shift = Math.round(Math.max(minShift, Math.min(maxShift, idealShift)))
  // Guarantee the broken-out box stays strictly within [0, vpW] so the thread never scrolls on X.
  const hardMin = Math.ceil(-leftSpace)
  const hardMax = Math.floor(vpW - finalWidth - leftSpace)
  if (hardMin <= hardMax) {
    shift = Math.max(hardMin, Math.min(hardMax, shift))
  }
  return { width: finalWidth, marginLeft: shift, bleed: false, displayWidth: finalWidth }
}

export function sameBreakout(a: BreakoutLayout | null, b: BreakoutLayout | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.width === b.width &&
    a.marginLeft === b.marginLeft &&
    a.bleed === b.bleed &&
    a.displayWidth === b.displayWidth
  )
}
