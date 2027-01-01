/**
 * Keeps the Status section's previews shut after a link or unlink moves its rows, per session.
 * The row that goes away takes its own preview with it, but another row slides under a pointer
 * that never moved and would open its preview on its own. Until the pointer moves by itself and
 * rests on a row's body, not on its buttons, no preview opens by hover; the row it comes to rest
 * on then starts its own delay.
 */

// How far the pointer has to move before it counts as moved by the user.
const MOVE_PX = 4
// What a row counts as its buttons, where resting never opens the preview.
const ACTIONS = '.kb-ref-slot__actions, .kb-st-trailing'
const ROW = '.kb-ref-item'

// Where the pointer was when each session's hold began, or null when that is not known.
const holds = new Map<string, { x: number; y: number } | null>()
const rows = new Map<string, Set<(row: Element) => void>>()
let listening = false

function onMove(event: PointerEvent): void {
  const target = event.target instanceof Element ? event.target : null
  for (const [sessionId, hold] of holds) {
    if (hold && Math.hypot(event.clientX - hold.x, event.clientY - hold.y) < MOVE_PX) continue
    if (target?.closest(ACTIONS)) continue
    holds.delete(sessionId)
    const row = target?.closest(ROW)
    if (row) for (const wake of rows.get(sessionId) ?? []) wake(row)
  }
  if (holds.size === 0) stop()
}

function stop(): void {
  if (!listening) return
  listening = false
  window.removeEventListener('pointermove', onMove, true)
}

/** Shuts the session's previews until the pointer moves from `at`, or anywhere when it is null. */
export function holdReferencePreviews(
  sessionId: string,
  at: { x: number; y: number } | null,
): void {
  holds.set(sessionId, at)
  if (listening) return
  listening = true
  window.addEventListener('pointermove', onMove, true)
}

export function releaseReferencePreviews(sessionId: string): void {
  holds.delete(sessionId)
  if (holds.size === 0) stop()
}

export function referencePreviewsHeld(sessionId: string): boolean {
  return holds.has(sessionId)
}

/** Calls `wake` with the row the pointer comes to rest on when the session's hold ends. */
export function onReferencePreviewsReleased(
  sessionId: string,
  wake: (row: Element) => void,
): () => void {
  let set = rows.get(sessionId)
  if (!set) rows.set(sessionId, (set = new Set()))
  set.add(wake)
  return () => {
    set.delete(wake)
    if (set.size === 0) rows.delete(sessionId)
  }
}
