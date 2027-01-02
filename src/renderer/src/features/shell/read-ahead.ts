// Reads the code of a page, a pane or the model picker before the click that opens it: once the
// pointer rests on what opens it, or presses it. What was shown last on this computer is read after
// the launch, while the window is idle.

import { shouldPrefetchOnPointerDown } from '@shared/thread-prefetch'
import { afterLaunch } from '@renderer/lib/launch-shown'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { isMainWindow } from '@renderer/lib/window-role'
import { useSettingsStore } from '@renderer/stores/settings'
import { isPartName, lastUsed, PARTS } from './parts'

/** How long the pointer rests first, so that one on its way elsewhere reads nothing. */
const REST_MS = 60
/** How far it may drift meanwhile. */
const REST_PX = 6

/** For the window to call once it is drawn. Returns what ends it. */
export function readPartsAhead(): () => void {
  const over = new AbortController()
  followPointer(over.signal)
  const stopWaiting = afterLaunch(() => void readLastUsed(over.signal))
  return () => {
    stopWaiting()
    over.abort()
  }
}

function followPointer(signal: AbortSignal): void {
  const options = { capture: true, passive: true, signal }
  let entry: Element | null = null
  let from = { x: 0, y: 0 }
  let timer: number | undefined

  const rest = (event: PointerEvent): void => {
    clearTimeout(timer)
    from = { x: event.clientX, y: event.clientY }
    timer = window.setTimeout(() => {
      timer = undefined
      if (entry?.isConnected) read(entry)
    }, REST_MS)
  }
  const leave = (): void => {
    clearTimeout(timer)
    timer = undefined
    entry = null
  }

  document.addEventListener(
    'pointerover',
    (event) => {
      const under = entryOf(event)
      if (under === entry) return
      leave()
      entry = under
      // A pressed button is a drag on its way.
      if (under && event.pointerType !== 'touch' && event.buttons === 0) rest(event)
    },
    options,
  )
  document.addEventListener(
    'pointermove',
    (event) => {
      if (timer === undefined) return
      if (Math.hypot(event.clientX - from.x, event.clientY - from.y) > REST_PX) rest(event)
    },
    options,
  )
  document.addEventListener(
    'pointerdown',
    (event) => {
      const pressed = entryOf(event)
      if (pressed && shouldPrefetchOnPointerDown(event)) read(pressed)
    },
    options,
  )
  document.documentElement.addEventListener('pointerleave', leave, { signal })
  signal.addEventListener('abort', leave)
}

function entryOf(event: PointerEvent): Element | null {
  return event.target instanceof Element ? event.target.closest('[data-opens]') : null
}

function read(entry: Element): void {
  const name = entry.getAttribute('data-opens')
  if (isPartName(name)) for (const part of PARTS[name]) void part.readAhead()
}

async function readLastUsed(signal: AbortSignal): Promise<void> {
  for (const name of lastUsed()) {
    // The window of one session or tab shows no pages.
    if (!isMainWindow() && !name.startsWith('pane:')) continue
    for (const part of PARTS[name]) {
      if (part.isReady()) continue
      await idle()
      if (signal.aborted || useSettingsStore.getState().settings.appearance.powerSaving) return
      await part.readAhead()
    }
  }
}

/** The next moment in which a window on the screen has nothing to do. */
async function idle(): Promise<void> {
  if (isPageHidden()) {
    await new Promise<void>((shown) => {
      const stop = subscribePageVisibility((hidden) => {
        if (hidden) return
        stop()
        shown()
      })
    })
  }
  await new Promise<void>((resolve) => {
    // Safari, where the web client may run, has no idle callbacks.
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve())
    else setTimeout(resolve, 200)
  })
}
