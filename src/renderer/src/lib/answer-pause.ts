// The moment after another request took the place of the one the user was looking at, because that
// one was handled elsewhere: a click or key already on its way was meant for the request that left,
// so it is dropped, never kept for later.
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react'
import { markProtectedSurfaces } from './protected-surface'

export const ANSWER_PAUSE_MS = 600

const PAUSED_ATTR = 'data-answer-pause'

export class AnswerPause {
  private until = 0
  private pressed = false
  /** Keys that went down during the pause: held on past its end, they still answer nothing. */
  private readonly held = new Set<string>()
  private shown: { root: HTMLElement; timer: ReturnType<typeof setTimeout> } | null = null

  private listener: (() => void) | null = null
  /** The request that came by itself, for a screen reader; `turn` tells equal titles apart. */
  private came: { text: string; turn: number } | null = null

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listener = listener
    return () => {
      if (this.listener === listener) this.listener = null
    }
  }
  readonly title = (): { text: string; turn: number } | null => this.came

  say(text: string): void {
    this.came = { text, turn: (this.came?.turn ?? 0) + 1 }
    this.listener?.()
  }

  get active(): boolean {
    return performance.now() < this.until
  }

  /** Starts over when it runs already. `root` holds the controls that show as unavailable. */
  start(root: HTMLElement | null): void {
    this.unmark()
    this.until = performance.now() + ANSWER_PAUSE_MS
    if (!root) return
    markProtectedSurfaces(root, PAUSED_ATTR, true)
    root.setAttribute(PAUSED_ATTR, '')
    this.shown = { root, timer: setTimeout(() => this.unmark(), ANSWER_PAUSE_MS) }
  }

  end(): void {
    this.until = 0
    this.pressed = false
    this.held.clear()
    this.unmark()
  }

  dropsPress(): boolean {
    this.pressed = this.active
    return this.pressed
  }

  dropsClick(): boolean {
    const { pressed } = this
    this.pressed = false
    return pressed || this.active
  }

  dropsKey(key: string, repeat: boolean): boolean {
    if (this.active) {
      this.held.add(key)
      return true
    }
    if (repeat) return this.held.has(key)
    this.held.delete(key)
    return false
  }

  private unmark(): void {
    if (!this.shown) return
    const { root, timer } = this.shown
    clearTimeout(timer)
    this.shown = null
    root.removeAttribute(PAUSED_ATTR)
    markProtectedSurfaces(root, PAUSED_ATTR, false)
  }
}

/** Whether a key can answer a request from a control of its card; writing in its fields goes on. */
function answers(event: KeyboardEvent): boolean {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return false
  if (event.key === 'Enter' || event.key === 'Escape') return true
  const target = event.target as HTMLElement
  const writes = target.isContentEditable || target.matches('input, textarea, select')
  return !writes && (event.key === ' ' || /^\d$/.test(event.key))
}

/**
 * Handlers for the element around the requests, which drop what lands on a control `covers` takes.
 * React's events, so that they also see a card drawn in a protected layer outside the element.
 */
export function pauseHandlers(
  covers: (target: Element) => boolean,
  clicks: AnswerPause,
  keys: AnswerPause = clicks,
) {
  const covered = (event: { target: EventTarget }) =>
    event.target instanceof Element && covers(event.target)
  return {
    onPointerDownCapture: (event: PointerEvent) => {
      if (clicks.dropsPress() && covered(event)) event.stopPropagation()
    },
    // Some menus open as the button goes down.
    onMouseDownCapture: (event: MouseEvent) => {
      if (clicks.active && covered(event)) event.stopPropagation()
    },
    onClickCapture: (event: MouseEvent) => {
      // A click no pointer made comes from a key.
      const dropped = event.detail === 0 ? keys.active : clicks.dropsClick()
      if (!dropped || !covered(event)) return
      event.preventDefault()
      event.stopPropagation()
    },
    onKeyDownCapture: (event: KeyboardEvent) => {
      if (!answers(event) || !covered(event) || !keys.dropsKey(event.key, event.repeat)) return
      event.preventDefault()
      event.stopPropagation()
    },
  }
}

/**
 * What changed under the user as waiting cards came and went, first to last by `id`. `clicks` when
 * a card handled elsewhere left others that may have moved to where it was; `keys` when the first
 * one, which the shortcuts answer, is not the one the user's own answers led to.
 */
export function movedElsewhere(
  before: readonly string[],
  after: readonly string[],
  own: (id: string) => boolean,
): { clicks: boolean; keys: boolean } {
  if (after.length === 0) return { clicks: false, keys: false }
  const expected = before.filter((id) => after.includes(id) || !own(id))
  const keys = expected.length > 0 && expected[0] !== after[0]
  return { keys, clicks: keys || expected.some((id) => !after.includes(id)) }
}
