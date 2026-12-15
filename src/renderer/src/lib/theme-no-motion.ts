import { createThemeNoMotionCache } from '@shared/theme-no-motion-cache'
import { syncMotionNoneStyles } from '@renderer/lib/conditional-styles'

const MOTION_NONE_ATTRS = new Set([
  'data-theme',
  'data-installed-theme',
  'data-reduce-motion',
  'class',
])

let lastInlineMotionNone = ''
let syncQueued = false

function syncMotionNoneDom(root: HTMLElement, active: boolean): void {
  if (root.hasAttribute('data-motion-none') !== active) {
    root.toggleAttribute('data-motion-none', active)
  }
  syncMotionNoneStyles(active)
}

function scheduleSync(): void {
  if (syncQueued || typeof document === 'undefined') return
  syncQueued = true
  queueMicrotask(() => {
    syncQueued = false
    cache.read()
  })
}

// Reading the token forces a style recalc, and its callers run per frame and per dot loop.
// Cache the resolved boolean and invalidate on theme updates, relevant <html> attribute mutations,
// and OS reduced-motion changes so cache hits stay O(1) while mirroring data-motion-none for CSS.
const cache = createThemeNoMotionCache({
  getRoot: () =>
    typeof document !== 'undefined' && typeof getComputedStyle === 'function'
      ? document.documentElement
      : null,
  readMotionNone: (root) => {
    const html = root as HTMLElement
    lastInlineMotionNone = html.style?.getPropertyValue('--motion-none').trim() ?? ''
    const value = getComputedStyle(html).getPropertyValue('--motion-none').trim() === 'on'
    syncMotionNoneDom(html, value)
    return value
  },
  createObserver: (onMutate) =>
    typeof MutationObserver === 'function'
      ? new MutationObserver((records) => {
          let relevant = false
          for (const record of records) {
            const name = record.attributeName
            if (!name || MOTION_NONE_ATTRS.has(name)) {
              relevant = true
              break
            }
            if (name === 'style') {
              const target = record.target as HTMLElement
              const next = target.style?.getPropertyValue('--motion-none').trim() ?? ''
              if (next !== lastInlineMotionNone) {
                lastInlineMotionNone = next
                relevant = true
                break
              }
            }
          }
          if (!relevant) return
          onMutate()
          scheduleSync()
        })
      : null,
  getReducedMotionQuery: () => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    return {
      addEventListener: (type, listener) => {
        query.addEventListener(type, () => {
          listener()
          scheduleSync()
        })
      },
    }
  },
})

/** Marks the cached token stale and queues a sync of data-motion-none on <html>. */
export function invalidateThemeNoMotion(): void {
  cache.invalidate()
  scheduleSync()
}

/** Whether the active theme sets the --motion-none token on <html>. */
export function themeNoMotion(): boolean {
  return cache.read()
}
