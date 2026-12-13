import { createThemeNoMotionCache } from '@shared/theme-no-motion-cache'

// Reading the token forces a style recalc, and its callers run per frame and per dot loop.
// Cache the resolved boolean and invalidate on theme updates, <html> attribute mutations, and
// OS reduced-motion changes so cache hits stay O(1) without scanning or concatenating attributes.
const cache = createThemeNoMotionCache({
  getRoot: () =>
    typeof document !== 'undefined' && typeof getComputedStyle === 'function'
      ? document.documentElement
      : null,
  readMotionNone: (root) =>
    getComputedStyle(root as HTMLElement)
      .getPropertyValue('--motion-none')
      .trim() === 'on',
  createObserver: (onMutate) =>
    typeof MutationObserver === 'function' ? new MutationObserver(onMutate) : null,
  getReducedMotionQuery: () =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null,
})

/** Marks the cached token stale when theme styles or root motion attributes change. */
export function invalidateThemeNoMotion(): void {
  cache.invalidate()
}

/** Whether the active theme sets the --motion-none token on <html>. */
export function themeNoMotion(): boolean {
  return cache.read()
}
