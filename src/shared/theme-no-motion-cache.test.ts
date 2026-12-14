import { describe, expect, it } from 'vitest'
import {
  createThemeNoMotionCache,
  type ThemeNoMotionMediaQuery,
  type ThemeNoMotionObserver,
  type ThemeNoMotionRoot,
} from './theme-no-motion-cache'

function createFakeRoot(): ThemeNoMotionRoot & { readonly attributes: never } {
  const root = {} as ThemeNoMotionRoot & { readonly attributes: never }
  Object.defineProperty(root, 'attributes', {
    get() {
      throw new Error('Cache hit path must not read or concatenate root.attributes')
    },
  })
  return root
}

function createFakeObserverFactory() {
  let created = 0
  let disconnected = 0
  let trigger: (() => void) | null = null
  const observedTargets: ThemeNoMotionRoot[] = []

  const createObserver = (onMutate: () => void): ThemeNoMotionObserver => {
    created += 1
    trigger = onMutate
    return {
      observe: (target) => {
        observedTargets.push(target)
      },
      disconnect: () => {
        disconnected += 1
      },
    }
  }

  return {
    createObserver,
    fireMutation: () => trigger?.(),
    getCreated: () => created,
    getDisconnected: () => disconnected,
    observedTargets,
  }
}

function createFakeMediaQuery() {
  const listeners = new Set<() => void>()
  const query: ThemeNoMotionMediaQuery = {
    addEventListener: (_type, listener) => {
      listeners.add(listener)
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener)
    },
  }
  return {
    query,
    fireChange: () => {
      for (const listener of listeners) listener()
    },
    listenerCount: () => listeners.size,
  }
}

describe('createThemeNoMotionCache', () => {
  it('memoizes on first read and serves hot-path hits without reading root.attributes', () => {
    const root = createFakeRoot()
    const observerFactory = createFakeObserverFactory()
    const media = createFakeMediaQuery()
    let readCount = 0
    let motionNone = false

    const cache = createThemeNoMotionCache({
      getRoot: () => root,
      readMotionNone: () => {
        readCount += 1
        return motionNone
      },
      createObserver: observerFactory.createObserver,
      getReducedMotionQuery: () => media.query,
    })

    // First startup read computes once and attaches one observer + one media listener.
    expect(cache.read()).toBe(false)
    expect(readCount).toBe(1)
    expect(observerFactory.getCreated()).toBe(1)
    expect(observerFactory.observedTargets).toEqual([root])
    expect(media.listenerCount()).toBe(1)

    // High-frequency animation-loop reads hit the cache without touching computed styles or attributes.
    for (let i = 0; i < 100; i += 1) {
      expect(cache.read()).toBe(false)
    }
    expect(readCount).toBe(1)

    // Explicit theme switch / stylesheet update invalidates without recreating the observer.
    motionNone = true
    cache.invalidate()
    expect(cache.read()).toBe(true)
    expect(readCount).toBe(2)
    expect(observerFactory.getCreated()).toBe(1)
    expect(cache.read()).toBe(true)
    expect(readCount).toBe(2)
  })

  it('invalidates on root attribute mutations and OS reduced-motion changes', () => {
    const root = createFakeRoot()
    const observerFactory = createFakeObserverFactory()
    const media = createFakeMediaQuery()
    let readCount = 0
    let motionNone = false

    const cache = createThemeNoMotionCache({
      getRoot: () => root,
      readMotionNone: () => {
        readCount += 1
        return motionNone
      },
      createObserver: observerFactory.createObserver,
      getReducedMotionQuery: () => media.query,
    })

    expect(cache.read()).toBe(false)
    expect(readCount).toBe(1)

    // Root attribute mutation (e.g. data-theme or data-reduce-motion) invalidates cached value.
    motionNone = true
    observerFactory.fireMutation()
    expect(cache.read()).toBe(true)
    expect(readCount).toBe(2)
    expect(cache.read()).toBe(true)
    expect(readCount).toBe(2)

    // OS prefers-reduced-motion media query change invalidates cached value.
    motionNone = false
    media.fireChange()
    expect(cache.read()).toBe(false)
    expect(readCount).toBe(3)
  })

  it('re-attaches observer when root changes and falls back safely when unavailable', () => {
    let root: ThemeNoMotionRoot | null = createFakeRoot()
    const observerFactory = createFakeObserverFactory()
    let motionNone = true
    let readCount = 0

    const cache = createThemeNoMotionCache({
      getRoot: () => root,
      readMotionNone: () => {
        readCount += 1
        return motionNone
      },
      createObserver: observerFactory.createObserver,
    })

    expect(cache.read()).toBe(true)
    expect(readCount).toBe(1)
    expect(observerFactory.getDisconnected()).toBe(0)

    // Swapping documentElement disconnects the previous observer and recomputes.
    root = createFakeRoot()
    motionNone = false
    expect(cache.read()).toBe(false)
    expect(readCount).toBe(2)
    expect(observerFactory.getDisconnected()).toBe(1)
    expect(observerFactory.getCreated()).toBe(2)

    // Missing root returns false cleanly.
    root = null
    expect(cache.read()).toBe(false)
    expect(readCount).toBe(2)

    // Without MutationObserver, cache avoids returning stale values across unobserved mutations.
    let directValue = false
    let directReads = 0
    const uncached = createThemeNoMotionCache({
      getRoot: () => createFakeRoot(),
      readMotionNone: () => {
        directReads += 1
        return directValue
      },
      createObserver: () => null,
    })
    expect(uncached.read()).toBe(false)
    directValue = true
    expect(uncached.read()).toBe(true)
    expect(directReads).toBe(2)
  })
})
