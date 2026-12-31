// Shared ResizeObserver, width and paint-containment helpers for BlockPicture and MermaidBlock.
// Kept separate from block-frame.tsx so React Fast Refresh stays active.

import { isShellResizing, observeShellResize } from '@renderer/features/shell/shell-resize'

/**
 * How far a picture shrinks to fit its column before it is panned inside it: an SVG an agent drew
 * to a size of its own, and a diagram, which was already laid out for the column.
 */
export const MIN_PICTURE_SCALE = 0.75
export const MIN_DIAGRAM_SCALE = 0.88
/** The room right of the column that the hover controls need to stand beside a picture. */
const CONTROLS_ROOM_PX = 52
/** Bucket width for diagram room queries, so a subpixel change of the column draws nothing anew. */
const ROOM_BUCKET_PX = 8

export interface PictureInlineSize {
  border: number
  content: number
}

const pictureMeasures = new Map<Element, Set<() => void>>()
export const pictureInlineSizes = new Map<Element, PictureInlineSize>()
let sharedPictureObserver: ResizeObserver | null = null
const deferredPictureMeasures = new Set<() => void>()
let stopPictureResizeWatch: (() => void) | null = null
const besideCounts = new WeakMap<Element, number>()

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

/** Lets the controls beside a picture show outside the item or chunk that contains its paint. */
export function retainPictureControls(el: Element): () => void {
  const next = (besideCounts.get(el) ?? 0) + 1
  besideCounts.set(el, next)
  if (next === 1) el.setAttribute('data-picture-controls', '')
  return () => {
    const count = (besideCounts.get(el) ?? 1) - 1
    if (count <= 0) {
      besideCounts.delete(el)
      el.removeAttribute('data-picture-controls')
    } else {
      besideCounts.set(el, count)
    }
  }
}

/**
 * Returns the thread scroll viewport when `el` sits directly inside an unboxed agent reply in the
 * session thread, where the page beside the column is free. Returns `null` inside cards, user
 * bubbles, tool outputs, tables, quotes, compact markdown, or boxed agent-message themes.
 */
export function findPictureViewport(el: HTMLElement): HTMLElement | null {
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

/** The width of the text a diagram stands in, which it is laid out to fit. */
export function measurePictureRoom(el: HTMLElement | null): number | undefined {
  const width = el?.parentElement?.clientWidth ?? 0
  return width > 0 ? pictureRoom(width) : undefined
}

export function pictureRoom(width: number): number {
  return Math.max(ROOM_BUCKET_PX, Math.floor(width / ROOM_BUCKET_PX) * ROOM_BUCKET_PX)
}

/** Watches the width of the text a diagram stands in. */
export function subscribePictureRoom(
  el: HTMLElement,
  onChange: (room: number | undefined) => void,
): () => void {
  if (!el.parentElement) return () => {}
  return observePictureElements([el.parentElement], () => onChange(measurePictureRoom(el)))
}

/** Whether the page has room for a picture's controls right of its column. */
export function hasControlsRoom(root: HTMLElement, viewport: HTMLElement): boolean {
  const page = viewport.getBoundingClientRect()
  return page.left + viewport.clientWidth - root.getBoundingClientRect().right >= CONTROLS_ROOM_PX
}
