// Bots at rest take turns to move: now and then one of those in view plays its motions once, and in
// between none does. Whatever moves, however small, has the whole window drawn for every frame, so
// what costs is how much of the time something moves, not how many of them do.

import { useEffect, useEffectEvent, type RefObject } from 'react'
import { isBeatHeld } from '@renderer/lib/beat'
import { isPageHidden, isWindowBlurred } from '@renderer/lib/page-visibility'
import { prefersReducedMotion } from '@renderer/stores/settings'
import type { FigureState } from './bot-figure'

/** How long nothing moves before the next turn, picked anew each time so no rhythm shows. */
const REST_MS: readonly [number, number] = [30_000, 60_000]

/** Whether a figure rests in the state, which can last for days, and so moves only now and then. */
export function restsIn(state: FigureState): boolean {
  return state === 'idle' || state === 'paused'
}

const resting = new Map<Element, () => void>()
let timer: ReturnType<typeof setTimeout> | undefined
let last: Element | null = null

function inView(el: Element): boolean {
  const { top, bottom, left, right, width } = el.getBoundingClientRect()
  return width > 0 && bottom > 0 && right > 0 && top < innerHeight && left < innerWidth
}

/** Not while something runs either: a turn goes at the display's rate, off the beat of the rest. */
function mayMove(): boolean {
  return !isPageHidden() && !isWindowBlurred() && !prefersReducedMotion() && !isBeatHeld()
}

function next(): void {
  timer = undefined
  if (mayMove()) {
    const seen = [...resting.keys()].filter(inView)
    // The one that has just moved waits, unless it is alone.
    const waiting = seen.length > 1 ? seen.filter((el) => el !== last) : seen
    last = waiting[Math.floor(Math.random() * waiting.length)] ?? null
    if (last) resting.get(last)?.()
  }
  arm()
}

function arm(): void {
  if (resting.size === 0) {
    clearTimeout(timer)
    timer = undefined
    return
  }
  timer ??= setTimeout(next, REST_MS[0] + Math.random() * (REST_MS[1] - REST_MS[0]))
}

/** Has the element take turns with the others at rest while `active`; `play` is its turn. */
export function useRestTurns(
  ref: RefObject<Element | null>,
  active: boolean,
  play: (el: Element) => void,
): void {
  const turn = useEffectEvent(play)
  useEffect(() => {
    const el = ref.current
    if (!el || !active) return
    resting.set(el, () => turn(el))
    arm()
    return () => {
      resting.delete(el)
      arm()
    }
  }, [ref, active])
}

/**
 * Plays the CSS motions of a figure at rest once more: they run a single time (`data-quiet`), and
 * `data-rest` drops them until the next frame, which starts them again.
 */
export function replayMotions(el: Element): void {
  el.setAttribute('data-rest', '')
  requestAnimationFrame(() => requestAnimationFrame(() => el.removeAttribute('data-rest')))
}
