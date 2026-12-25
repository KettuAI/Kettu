/**
 * Tracks user scroll, drag (>4px), and unconsumed Escape inside an embedded artifact iframe
 * so following an agent stops when the user takes control, while plain clicks never stop it.
 */
export function attachFollowTracker(onMoved: () => void, shouldSkipKey: () => boolean): () => void {
  const ac = new AbortController()
  let last = 0
  let drag: { id: number; x: number; y: number } | null = null
  const emit = (): void => {
    const now = Date.now()
    if (now - last < 180) return
    last = now
    onMoved()
  }
  const cap = { capture: true, passive: true, signal: ac.signal } as const
  window.addEventListener('wheel', emit, cap)
  window.addEventListener(
    'pointerdown',
    (e: PointerEvent) => {
      if (e.button === 0) drag = { id: e.pointerId, x: e.clientX, y: e.clientY }
    },
    cap,
  )
  window.addEventListener(
    'pointermove',
    (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) <= 4) return
      drag = null
      emit()
    },
    cap,
  )
  const end = (e: PointerEvent): void => {
    if (drag?.id === e.pointerId) drag = null
  }
  window.addEventListener('pointerup', end, cap)
  window.addEventListener('pointercancel', end, cap)
  window.addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      if (shouldSkipKey() || e.key !== 'Escape' || e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.target as HTMLElement | null
      if (target?.closest?.('input, textarea, select, [data-kettu-keys]')) return
      emit()
    },
    { capture: true, signal: ac.signal },
  )
  return () => ac.abort()
}
