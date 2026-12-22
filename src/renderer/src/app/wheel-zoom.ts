// Zooms the interface with the wheel while Cmd (Ctrl on Windows and Linux) is held over a
// conversation, by the same steps as the zoom keys.

import type { ZoomStep } from '@shared/settings'

/** What Chromium's `wheelDeltaY` counts for one notch of a wheel, at 100% zoom. */
const NOTCH = 120
/** How far a trackpad scrolls for a step on macOS, where `wheelDeltaY` is three times the pixels. */
const MAC_TRACKPAD_STEP = 3 * NOTCH
/** A turn of the wheel ends when it pauses this long. */
const PAUSE_MS = 300
/** The least time between two steps of a device that scrolls smoothly, so a flick takes few. */
const SMOOTH_STEP_GAP_MS = 250

/** The thread itself, less what is typed in or has a zoom of its own. */
const CONVERSATION = '[data-kettu-region="thread"]'
const OWN_WHEEL =
  'input, textarea, select, [contenteditable="true"], [role="textbox"], .xterm, .react-flow, [data-sheet-zoom]'

export interface WheelMove {
  deltaY: number
  /** Positive when the wheel turns up, unlike `deltaY`. */
  wheelDeltaY: number
  /** Milliseconds, on any clock that only goes forward. */
  at: number
  /** The page's `devicePixelRatio`, which Chromium divides both deltas by. */
  pixelRatio: number
  /** The page's zoom. */
  zoom: number
  /** Whether a trackpad glides on after the fingers left it. */
  momentum?: boolean
}

/** What Chromium's wheel events have beyond the DOM's types. */
type ChromiumWheelEvent = WheelEvent & { wheelDeltaY: number; momentum?: boolean }

/** The turn of the wheel under way: what it adds up to since its last step. */
export interface WheelTurn {
  notched: boolean
  sum: number
  at: number
  steppedAt: number
}

/** Whether a wheel event over `target` may zoom the interface. */
export function zoomsOver(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return target.closest(CONVERSATION) !== null && target.closest(OWN_WHEEL) === null
}

/**
 * Whether a wheel event comes with the zoom's modifier. Chromium reports a pinch as a wheel event
 * with `ctrlKey` set and no key pressed, so on Windows and Linux `held`, the key's own state,
 * tells the two apart; on macOS the modifier is another one.
 */
export function isZoomWheel(
  event: Pick<WheelEvent, 'ctrlKey' | 'metaKey'>,
  held: boolean,
  mac: boolean,
): boolean {
  return held && (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey)
}

/**
 * Whether the event is a mouse wheel's notch rather than smooth scrolling. macOS counts a notch in
 * tenths of a line, which are never whole pixels as a trackpad's deltas are, and makes it larger
 * the faster the wheel turns. Elsewhere a notch counts 120, rounded down once zoomed.
 */
function isNotch(move: WheelMove, mac: boolean): boolean {
  if (mac) {
    const pixels = Math.abs(move.deltaY) * move.pixelRatio
    return Math.abs(pixels - Math.round(pixels)) > 6e-5
  }
  const count = Math.abs(move.wheelDeltaY) * move.zoom
  const notches = Math.round(count / NOTCH)
  return notches > 0 && Math.abs(count - notches * NOTCH) <= move.zoom
}

/** Adds one wheel event to the turn under way, and says which way it steps the zoom, if it does. */
export function turnWheel(
  turn: WheelTurn | null,
  move: WheelMove,
  mac: boolean,
): { turn: WheelTurn; step: ZoomStep } {
  const ongoing = turn !== null && move.at - turn.at < PAUSE_MS ? turn : null
  // On macOS a fast notch can come to whole pixels, so there a turn stays what it began as.
  const notched = mac && ongoing ? ongoing.notched : isNotch(move, mac)
  const next: WheelTurn = {
    notched,
    sum: 0,
    at: move.at,
    steppedAt: ongoing?.steppedAt ?? -Infinity,
  }
  const direction = Math.sign(move.wheelDeltaY || -move.deltaY) as ZoomStep
  if (move.momentum) return { turn: next, step: 0 }
  if (notched) return { turn: { ...next, steppedAt: move.at }, step: direction }
  if (move.at - next.steppedAt < SMOOTH_STEP_GAP_MS) return { turn: next, step: 0 }

  const delta = move.wheelDeltaY * move.zoom
  const before = ongoing?.sum ?? 0
  const sum = before * delta < 0 ? delta : before + delta
  // Zoomed deltas are rounded down, so a notch in small parts may come to a little less.
  if (Math.abs(sum) < (mac ? MAC_TRACKPAD_STEP : NOTCH) * 0.95) {
    return { turn: { ...next, sum }, step: 0 }
  }
  return { turn: { ...next, steppedAt: move.at }, step: direction }
}

/** Calls `zoomBy` for each step the wheel takes over a conversation; returns the cleanup. */
export function attachWheelZoom(
  mac: boolean,
  zoom: () => number,
  zoomBy: (step: ZoomStep) => void,
): () => void {
  let held = false
  let listening = false
  let turn: WheelTurn | null = null

  const onWheel = (event: WheelEvent): void => {
    if (!isZoomWheel(event, held, mac)) {
      // Letting go of the key leaves the rest of a trackpad's glide, which must not scroll.
      if (!held && turn && !turn.notched && event.timeStamp - turn.at < PAUSE_MS) {
        turn = { ...turn, sum: 0, at: event.timeStamp }
        if (event.cancelable) take(event)
      } else if (!held) {
        listen(false)
      }
      return
    }
    // A scroll that began without the key goes on as one: the page can no longer stop it.
    if (!event.cancelable || !zoomsOver(event.target)) return
    take(event)
    const { wheelDeltaY, momentum } = event as ChromiumWheelEvent
    const result = turnWheel(
      turn,
      {
        deltaY: event.deltaY,
        wheelDeltaY,
        momentum,
        at: event.timeStamp,
        pixelRatio: window.devicePixelRatio,
        zoom: zoom(),
      },
      mac,
    )
    turn = result.turn
    if (result.step !== 0) zoomBy(result.step)
  }
  // The thread also reads a wheel event as the reader leaving its end.
  const take = (event: WheelEvent): void => {
    event.preventDefault()
    event.stopPropagation()
  }
  // A listener that may prevent scrolling makes every scroll wait for the page, so it is there only
  // while the key is held.
  const listen = (on: boolean): void => {
    if (on === listening) return
    listening = on
    turn = null
    if (on) window.addEventListener('wheel', onWheel, { capture: true, passive: false })
    else window.removeEventListener('wheel', onWheel, { capture: true })
  }
  const hold = (next: boolean): void => {
    if (next === held) return
    held = next
    if (held) listen(true)
    else if (!turn || turn.notched) listen(false)
  }
  // The pointer tells of a key pressed while a browser page or a frame had the focus.
  const onModifier = (event: KeyboardEvent | PointerEvent): void =>
    hold(mac ? event.metaKey : event.ctrlKey)
  const onBlur = (): void => hold(false)

  window.addEventListener('keydown', onModifier, true)
  window.addEventListener('keyup', onModifier, true)
  window.addEventListener('pointermove', onModifier, { capture: true, passive: true })
  window.addEventListener('blur', onBlur)
  return () => {
    window.removeEventListener('keydown', onModifier, true)
    window.removeEventListener('keyup', onModifier, true)
    window.removeEventListener('pointermove', onModifier, true)
    window.removeEventListener('blur', onBlur)
    listen(false)
  }
}
