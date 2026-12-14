// Event-driven cache for the active theme's `--motion-none` token on <html>.
// Cache hits return the memoized boolean in O(1) without iterating or concatenating root
// attributes; invalidation runs only on explicit style/theme updates, root attribute mutations,
// or OS reduced-motion media query changes.

/** Opaque element identity token (e.g. document.documentElement). */
export type ThemeNoMotionRoot = object

export interface ThemeNoMotionObserver {
  observe(target: ThemeNoMotionRoot, options: { attributes: true }): void
  disconnect(): void
}

export interface ThemeNoMotionMediaQuery {
  addEventListener(type: 'change', listener: () => void): void
  removeEventListener?(type: 'change', listener: () => void): void
}

export interface ThemeNoMotionEnv {
  getRoot(): ThemeNoMotionRoot | null
  readMotionNone(root: ThemeNoMotionRoot): boolean
  createObserver?(onMutate: () => void): ThemeNoMotionObserver | null
  getReducedMotionQuery?(): ThemeNoMotionMediaQuery | null
}

export interface ThemeNoMotionCache {
  invalidate(): void
  read(): boolean
}

export function createThemeNoMotionCache(env: ThemeNoMotionEnv): ThemeNoMotionCache {
  let cached: boolean | null = null
  let observedRoot: ThemeNoMotionRoot | null = null
  let observer: ThemeNoMotionObserver | null = null
  let mediaListening = false

  const invalidate = (): void => {
    cached = null
  }

  const read = (): boolean => {
    const root = env.getRoot()
    if (!root) return false
    if (cached !== null && observedRoot === root) return cached

    if (observedRoot !== root) {
      observer?.disconnect()
      observer = env.createObserver ? env.createObserver(invalidate) : null
      if (observer) {
        observer.observe(root, { attributes: true })
        observedRoot = root
      } else {
        observedRoot = null
      }
    }

    if (!mediaListening && env.getReducedMotionQuery) {
      const query = env.getReducedMotionQuery()
      if (query) {
        mediaListening = true
        query.addEventListener('change', invalidate)
      }
    }

    const value = env.readMotionNone(root)
    // Only memoize when root attribute mutations are observed so external changes never go stale.
    if (observedRoot === root) cached = value
    return value
  }

  return { invalidate, read }
}
