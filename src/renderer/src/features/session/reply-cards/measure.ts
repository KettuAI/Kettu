import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { isShellResizing, observeShellResize } from '@renderer/features/shell/shell-resize'
import { onTextLayoutChange } from '@renderer/features/session/thread-item-height'
import { onThemeStyleChange } from '@renderer/lib/theme-style'

// Labels are placed by how wide they are drawn, so nothing is cut or laid over a line.

let context: CanvasRenderingContext2D | null | undefined

function textWidth(text: string, size: number, weight: number, family: string): number {
  context ??= document.createElement('canvas').getContext('2d')
  // Without a canvas, as in a simulated page, a guess that leaves room.
  if (!context) return [...text].reduce((sum, c) => sum + (c > '\u2e80' ? size : size * 0.58), 0)
  context.font = `${weight} ${size}px ${family}`
  return context.measureText(text).width
}

export interface CardSize {
  width: number
  /** Whether the card lays itself out for a narrow place, which also gives it less padding. */
  narrow: boolean
  scale: number
  family: string
}

const FIRST: CardSize = { width: 640, narrow: false, scale: 1, family: 'sans-serif' }
/** The size a card's text is set in at the interface's normal size. */
export const CARD_TEXT_PX = 13

const NARROW = 480
/** The padding of a framed card's two sides in its wide layout, `--rc-pad` twice. */
const WIDE_PADDING = 32

/**
 * Judged by the box and the wide padding, never by the room inside: that grows as the narrow
 * layout takes padding away, so a card near the limit would go back and forth on every frame.
 */
function isNarrowCard(boxWidth: number, framed: boolean): boolean {
  return boxWidth - (framed ? WIDE_PADDING : 0) < NARROW
}

const cards = new Map<Element, { cbs: Map<() => void, () => boolean>; size?: [number, number] }>()
const deferred = new Set<() => void>()
let shared: { obs: ResizeObserver; stops: (() => void)[]; drag?: () => void } | null = null
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
function invoke(fn?: () => void): void {
  try {
    fn?.()
  } catch (err) {
    console.error(err)
  }
}
function runMeasures(cbs: Iterable<[() => void, () => boolean]>, reset?: { size?: unknown }) {
  if (reset) reset.size = undefined
  const hold = typeof MutationObserver === 'function' && isShellResizing()
  for (const [cb, isInitial] of cbs)
    if (!hold || isInitial()) invoke(cb)
    else deferred.add(cb)
  const cur = shared
  if (!deferred.size || !cur || cur.drag) return
  cur.drag = observeShellResize(null, (resizing) => {
    if (resizing) return
    const fns = [cur.drag, ...deferred]
    cur.drag = undefined
    deferred.clear()
    fns.forEach(invoke)
  })
}
function observeCard(element: Element, cb: () => void, isInitial: () => boolean, warm: boolean) {
  const existing = cards.get(element)
  const stops: (() => void)[] = []
  let obs = shared?.obs
  try {
    if (!obs) {
      const refresh = () => cards.forEach((c) => runMeasures(c.cbs, c))
      obs = new ResizeObserver((entries) => {
        for (const { target, contentRect, contentBoxSize, borderBoxSize } of entries) {
          const c = cards.get(target)
          const cw = num(contentBoxSize?.[0]?.inlineSize) ?? num(contentRect?.width)
          const bw = num(borderBoxSize?.[0]?.inlineSize) ?? cw
          if (!c || bw === undefined || (c.size?.[0] === bw && c.size[1] === cw)) continue
          c.size = cw === undefined ? undefined : [bw, cw]
          runMeasures(c.cbs)
        }
      })
      stops.push(onThemeStyleChange(refresh))
      if (typeof MutationObserver === 'function') stops.push(onTextLayoutChange(refresh))
    }
    if (!existing) obs.observe(element)
  } catch (err) {
    if (!shared) [() => obs?.disconnect(), ...stops].forEach(invoke)
    throw err
  }
  shared ??= { obs, stops }
  const cbs = (existing?.cbs ?? new Map<() => void, () => boolean>()).set(cb, isInitial)
  if (!existing) cards.set(element, { cbs })
  if (existing && warm) queueMicrotask(() => cbs.has(cb) && runMeasures([[cb, isInitial]]))
  return () => {
    deferred.delete(cb)
    cbs.delete(cb)
    if (cbs.size) return
    cards.delete(element)
    if (cards.size) return shared?.obs.unobserve(element)
    const cur = shared
    shared = null
    if (cur) [() => cur.obs.disconnect(), cur.drag, ...cur.stops].forEach(invoke)
  }
}

/** The size of the card's box and of its text, read before the first paint and on every change. */
export function useCardSize(box: RefObject<HTMLElement | null>): CardSize {
  const [size, setSize] = useState(FIRST)
  const measuredEl = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    const read = () => {
      const content = cards.get(element)?.size?.[1]
      if (!element.isConnected || (content !== undefined && content <= 0)) return
      const style = getComputedStyle(element)
      const scale = Number.parseFloat(style.fontSize) / CARD_TEXT_PX || 1
      const padX =
        (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0)
      const boxWidth = content !== undefined ? Math.round(content + padX) : element.clientWidth
      const inner = boxWidth - padX
      if (inner <= 0) return
      const framed = element.hasAttribute('data-framed')
      const next = {
        width: Math.floor(inner / scale),
        narrow: isNarrowCard(Math.floor(boxWidth / scale), framed),
        scale,
        family: style.fontFamily || FIRST.family,
      }
      // reply-card.tsx sets `data-narrow` on re-render for framed non-text cards.
      const waitNarrow = next.narrow && framed && element.dataset.card !== 'text'
      if (!waitNarrow || element.hasAttribute('data-narrow')) measuredEl.current = element
      setSize((old) =>
        old.width === next.width &&
        old.narrow === next.narrow &&
        old.scale === next.scale &&
        old.family === next.family
          ? old
          : next,
      )
    }
    const first = measuredEl.current !== element
    if (first || typeof ResizeObserver !== 'function') read()
    if (typeof ResizeObserver !== 'function') return
    return observeCard(element, read, () => measuredEl.current !== element, !first)
  }, [box])
  return size
}

export function useMeasure(
  family: string,
): (text: string, size?: number, weight?: number) => number {
  return useCallback(
    (text, size = CARD_TEXT_PX, weight = 400) => textWidth(text, size, weight, family),
    [family],
  )
}

/** A length of the layout as CSS: it grows with the interface's text. */
export const px = (length: number): string => `calc(${length} * var(--rc-px))`
