// The text caret blinks by a timer of the browser's own, which has the window drawn twice a second on
// frames of its own. While something runs it blinks on the beat (lib/beat.ts) instead. Both parts are
// animations of the focused field, since a style or attribute would wake an editor's observers.
// A caret the system does not blink, or at a rate of the user's own, stays the browser's.

import { clearBeat, isBeatHeld, setBeatInterval, subscribeBeatHeld } from './beat'
import { isPageHidden, subscribePageVisibility } from './page-visibility'
import { prefersReducedMotion } from '@renderer/stores/settings'

const FOREVER: KeyframeAnimationOptions = { duration: 1, fill: 'both' }

/** The system's usual rate; null while it is another, none or not known. */
let blinkMs: number | null = null
let lastRead = 0
let field: Element | null = null
let still: Animation | null = null
let off: Animation | null = null
let timer: number | null = null

function focusedField(): Element | null {
  let active = document.activeElement
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return active
  return active instanceof HTMLElement && active.isContentEditable ? active : null
}

function show(): void {
  off?.cancel()
  off = null
}

function blink(): void {
  if (off) show()
  else off = field?.animate({ caretColor: ['transparent', 'transparent'] }, FOREVER) ?? null
}

function stop(): void {
  clearBeat(timer)
  timer = null
  show()
  still?.cancel()
  still = null
  field = null
}

function sync(): void {
  const next =
    blinkMs !== null &&
    isBeatHeld() &&
    !isPageHidden() &&
    document.hasFocus() &&
    !prefersReducedMotion()
      ? focusedField()
      : null
  if (next === field) return
  stop()
  if (!next || blinkMs === null) return
  field = next
  still = next.animate(
    { caretAnimation: ['manual', 'manual'] } as PropertyIndexedKeyframes,
    FOREVER,
  )
  timer = setBeatInterval(blink, blinkMs)
}

/** Asks for the system's setting, which may have changed whenever another app had the focus. */
async function readBlink(): Promise<void> {
  if (!isBeatHeld()) return
  lastRead += 1
  const read = lastRead
  const ms = (await window.kettu.caret?.usualBlink().catch(() => null)) ?? null
  if (read !== lastRead) return
  blinkMs = ms
  sync()
}

function onHeld(held: boolean): void {
  if (!held) {
    // It may change unseen until the next read.
    lastRead += 1
    blinkMs = null
  }
  sync()
  void readBlink()
}

/** The caret shows from each key and move on, as the browser's own does. */
function restart(): void {
  if (!field || blinkMs === null) return
  show()
  clearBeat(timer)
  timer = setBeatInterval(blink, blinkMs)
}

/** Has the caret blink on the beat for as long as something runs. */
export function followCaret(): void {
  if (typeof CSS === 'undefined' || !CSS.supports?.('caret-animation', 'manual')) return
  subscribeBeatHeld(onHeld)
  // Main answers what it knew last and tells here what it found since, which is newer than any
  // answer still on its way.
  window.kettu.caret?.onUsualBlinkChanged((ms) => {
    if (!isBeatHeld()) return
    lastRead += 1
    blinkMs = ms
    sync()
  })
  subscribePageVisibility(sync)
  document.addEventListener('focusin', sync)
  // The next field takes the focus only after this event.
  document.addEventListener('focusout', () => queueMicrotask(sync))
  window.addEventListener('focus', () => {
    sync()
    void readBlink()
  })
  window.addEventListener('blur', sync)
  document.addEventListener('selectionchange', restart)
  document.addEventListener('input', restart, true)
}
