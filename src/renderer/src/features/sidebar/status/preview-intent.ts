import { createContext, useContext } from 'react'

/**
 * Keeps the status list's hover cards out of the way of its own moves. Settling a row, moving it
 * back, undoing either, or folding the shelf moves rows under a pointer that stays still, and the
 * browser then reports it entering whatever row slid beneath it. Until the pointer really moves,
 * or the keyboard moves focus, no card opens, and the ones already open close at once.
 *
 * Only rows of the status list read the gate, through context, so project lists never do.
 */
export interface StatusPreviewGate {
  /** Whether a card may not open now. */
  quiet(): boolean
  /** Calls `close` when the list moves rows, until the returned function is called. */
  onQuiet(close: () => void): () => void
}

// A pointer that moved less than this was only reported again, not moved by the user.
const MOVED_PX = 4

let quiet = false
let from: { x: number; y: number } | null = null
const closers = new Set<() => void>()

function wake(): void {
  quiet = false
  from = null
  window.removeEventListener('pointermove', onMove, true)
  window.removeEventListener('focusin', onFocus, true)
}

function onMove(event: PointerEvent): void {
  if (!from) {
    from = { x: event.clientX, y: event.clientY }
    return
  }
  if (Math.abs(event.clientX - from.x) + Math.abs(event.clientY - from.y) >= MOVED_PX) wake()
}

function onFocus(event: FocusEvent): void {
  if (event.target instanceof Element && event.target.matches(':focus-visible')) wake()
}

/** The status list moved rows: close its cards and hold new ones until the user moves. */
export function quietStatusPreview(): void {
  for (const close of closers) close()
  if (quiet) return
  quiet = true
  from = null
  window.addEventListener('pointermove', onMove, true)
  window.addEventListener('focusin', onFocus, true)
}

const gate: StatusPreviewGate = {
  quiet: () => quiet,
  onQuiet: (close) => {
    closers.add(close)
    return () => closers.delete(close)
  },
}

const StatusPreviewContext = createContext<StatusPreviewGate | null>(null)

/** Given to the status list's rows; other lists leave it out. */
export const StatusPreviewScope = StatusPreviewContext.Provider
export const statusPreviewGate = gate

/** The gate of the status list the row is in, or null in any other list. */
export function useStatusPreviewGate(): StatusPreviewGate | null {
  return useContext(StatusPreviewContext)
}
