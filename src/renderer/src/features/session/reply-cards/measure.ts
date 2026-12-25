import { useCallback, useLayoutEffect, useState, type RefObject } from 'react'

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
  scale: number
  family: string
}

const FIRST: CardSize = { width: 640, scale: 1, family: 'sans-serif' }
/** The size a card's text is set in at the interface's normal size. */
export const CARD_TEXT_PX = 13

/** The size of the card's box and of its text, read before the first paint and on every change. */
export function useCardSize(box: RefObject<HTMLElement | null>): CardSize {
  const [size, setSize] = useState(FIRST)
  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    const read = () => {
      const style = getComputedStyle(element)
      const scale = Number.parseFloat(style.fontSize) / CARD_TEXT_PX || 1
      const inner =
        element.clientWidth -
        (Number.parseFloat(style.paddingLeft) || 0) -
        (Number.parseFloat(style.paddingRight) || 0)
      if (inner <= 0) return
      const next = {
        width: Math.floor(inner / scale),
        scale,
        family: style.fontFamily || FIRST.family,
      }
      setSize((old) =>
        old.width === next.width && old.scale === next.scale && old.family === next.family
          ? old
          : next,
      )
    }
    read()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(read)
    observer.observe(element)
    return () => observer.disconnect()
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
