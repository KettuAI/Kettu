// Pure helpers for glide-fill overflow cleanup and sidebar host-filter scroll reset.

export interface GlideFillStyleTarget {
  dataset: { glide?: string }
  style: {
    opacity: string
    transform: string
    width: string
    height: string
    borderRadius: string
  }
}

/**
 * Resets a hidden glide fill's geometry so an old `translate(x, y)` or height cannot keep inflating
 * a scroll container's `scrollHeight` after the list shrinks, while turning off glide transitions
 * so the next hover fades in cleanly at the new target without flying from (0, 0).
 */
export function resetGlideFillBox(fill: GlideFillStyleTarget): void {
  fill.dataset.glide = 'false'
  fill.style.opacity = '0'
  fill.style.transform = ''
  fill.style.width = '0px'
  fill.style.height = '0px'
  fill.style.borderRadius = ''
}

/**
 * Decides what `atPointer` / `resync` should do when `resolve(target)` returns `undefined`
 * (e.g. pointer sits on a gap or empty container area after list items shrink or unmount).
 */
export function resolveGlideFillFallbackAction(currentConnected: boolean): 'reposition' | 'hide' {
  return currentConnected ? 'reposition' : 'hide'
}

/** Returns whether a hostFilter transition changed the active filter and should reset scrollTop. */
export function shouldResetSidebarScrollOnHostFilterChange(
  previous: string | null,
  next: string | null,
): boolean {
  return previous !== next
}

/** Resets a scroll container back to top when a host filter switch occurs. */
export function resetSidebarScrollForHostFilter(
  previous: string | null,
  next: string | null,
  scroller: { scrollTop: number } | null,
): boolean {
  if (!shouldResetSidebarScrollOnHostFilterChange(previous, next)) return false
  if (!scroller) return false
  scroller.scrollTop = 0
  return true
}
