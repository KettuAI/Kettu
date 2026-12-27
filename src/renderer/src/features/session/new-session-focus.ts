// One-shot opt-out so programmatic opens with `focus: false` do not steal focus on fresh mount.

let skipAutoFocus = false
let resetFrame: number | null = null

/** Skips NewSessionView's mount auto-focus once, clearing itself on the next frame if unused. */
export function skipNextNewSessionAutoFocus(): void {
  skipAutoFocus = true
  if (resetFrame !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(resetFrame)
    resetFrame = null
  }
  if (typeof requestAnimationFrame === 'function') {
    resetFrame = requestAnimationFrame(() => {
      skipAutoFocus = false
      resetFrame = null
    })
  }
}

/** Returns true and clears the flag when a fresh NewSessionView mount should skip auto-focus. */
export function consumeSkipNewSessionAutoFocus(): boolean {
  if (!skipAutoFocus) return false
  skipAutoFocus = false
  if (resetFrame !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(resetFrame)
    resetFrame = null
  }
  return true
}
