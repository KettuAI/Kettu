import { useLayoutEffect, useRef, type RefObject } from 'react'
import { viewerCard } from '@renderer/lib/motion'
import { prefersReducedMotion } from '@renderer/stores/settings'
import type { Box, Camera } from './camera'

/** What the reading column keeps clear of the card: its comment pins, and air. */
const CLEAR = 48
/** The least room left of a column that makes way. */
const EDGE_LEFT = 28
const LEAST = 200

/** Where a document's column lies, and the frame around it, which centers the column in itself. */
export interface ColumnPlace {
  frame: number
  left: number
  width: number
  pad: number
}

/**
 * The reading column in `room`, with `card` pixels of it under the right card: where it always is
 * while that is clear of the card, else moved left just far enough, and narrower only once there
 * is nowhere left to move to.
 */
export function columnPlace(room: number, card: number, column: number, pad: number): ColumnPlace {
  const width = Math.max(LEAST, Math.min(column, room - 2 * pad))
  const left = (room - width) / 2
  const end = room - card - CLEAR
  if (card === 0 || left + width <= end) return { frame: room, left, width, pad }
  const edge = Math.min(EDGE_LEFT, left)
  const fits = Math.max(LEAST, Math.min(width, end - edge))
  const at = Math.max(edge, end - fits)
  return { frame: 2 * at + fits, left: at, width: fits, pad: Math.min(pad, at) }
}

/** The air kept between something selected and the card that would have covered it. */
const AIR = 16

/**
 * How far a view slides left so a card does not cover `box`: 0 when the two do not meet, and never
 * so far that the box's own left side goes out of sight. `card` is in the view's own pixels.
 */
export function slideClear(box: Box, camera: Camera, card: Box, leftEdge: number): number {
  const left = box.x * camera.z + camera.x
  const right = left + box.width * camera.z
  const top = box.y * camera.z + camera.y
  const bottom = top + box.height * camera.z
  const meets =
    right > card.x && left < card.x + card.width && bottom > card.y && top < card.y + card.height
  if (!meets) return 0
  return Math.max(0, Math.min(right - (card.x - AIR), left - (leftEdge + AIR)))
}

interface Lies {
  left: number
  top: number
  /** Its scale, or its width where that is what changes. */
  size: number
}

/**
 * Takes what a card moved to its new place together with the card. It lies there at once, laid out
 * a single time, and only its picture travels. `room` is what the card covers: a move for any other
 * reason, such as the window's width, is not animated.
 */
export function useCardGlide(el: RefObject<HTMLElement | null>, room: number, at: Lies): void {
  const last = useRef({ room, at })
  const going = useRef<Animation | null>(null)
  useLayoutEffect(() => {
    const was = last.current
    last.current = { room, at }
    const node = el.current
    if (was.room === room || !node || prefersReducedMotion() || was.at.size <= 0) return
    // Turned back half way, it starts from where it is seen.
    const seen =
      going.current?.playState === 'running'
        ? new DOMMatrixReadOnly(getComputedStyle(node).transform)
        : new DOMMatrixReadOnly()
    going.current?.cancel()
    const x = was.at.left + seen.m41 - at.left
    const y = was.at.top + seen.m42 - at.top
    const scale = (was.at.size * seen.a) / at.size
    if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5 && Math.abs(scale - 1) < 0.001) return
    going.current = node.animate(
      [
        { transformOrigin: '0 0', transform: `translate(${x}px, ${y}px) scale(${scale})` },
        { transformOrigin: '0 0', transform: 'none' },
      ],
      {
        duration: viewerCard.duration * 1000,
        easing: `cubic-bezier(${viewerCard.ease.join(',')})`,
      },
    )
  })
}
