import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reloadOnStaleChunks, STALE_CHUNK_RELOAD_KEY } from './cache-refresh'

function makeFakeTarget() {
  const listeners = new Map<string, Set<(event: Event) => void>>()
  return {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(listener as (event: Event) => void)
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      listeners.get(type)?.delete(listener as (event: Event) => void)
    },
    dispatch(type: string, extra: Record<string, unknown> = {}) {
      let defaultPrevented = false
      const event = {
        type,
        preventDefault() {
          defaultPrevented = true
        },
        ...extra,
      } as unknown as Event
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event)
      return { defaultPrevented }
    },
  }
}

function makeFakeStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    map,
    getItem(key: string) {
      return map.get(key) ?? null
    },
    setItem(key: string, value: string) {
      map.set(key, value)
    },
  }
}

const TEN_MINUTES_MS = 10 * 60 * 1000

describe('reloadOnStaleChunks cooldown guard (#11886)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T00:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('blocks a second auto-refresh within 10 minutes and allows it again once 10 minutes pass', () => {
    const target = makeFakeTarget()
    const storage = makeFakeStorage()
    const refresh = vi.fn()
    const stop = reloadOnStaleChunks({ target, storage, refresh })

    const first = target.dispatch('unhandledrejection', {
      reason: new TypeError('Failed to fetch dynamically imported module: /assets/settings.js'),
    })
    expect(first.defaultPrevented).toBe(true)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(storage.getItem(STALE_CHUNK_RELOAD_KEY)).toBe(String(Date.now()))

    // Still inside the 10-minute cooldown window: do not refresh again.
    vi.advanceTimersByTime(TEN_MINUTES_MS - 1)
    const withinWindow = target.dispatch('unhandledrejection', {
      reason: new TypeError('Failed to fetch dynamically imported module: /assets/files.js'),
    })
    expect(withinWindow.defaultPrevented).toBe(false)
    expect(refresh).toHaveBeenCalledTimes(1)

    // Once the 10-minute cooldown has elapsed, allow a fresh reload and update the timestamp.
    vi.advanceTimersByTime(1)
    const afterWindow = target.dispatch('vite:preloadError')
    expect(afterWindow.defaultPrevented).toBe(true)
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(storage.getItem(STALE_CHUNK_RELOAD_KEY)).toBe(String(Date.now()))

    stop()
  })

  it('treats a legacy "1" marker as expired and overwrites it with the current timestamp', () => {
    const target = makeFakeTarget()
    const storage = makeFakeStorage({ [STALE_CHUNK_RELOAD_KEY]: '1' })
    const refresh = vi.fn()
    const stop = reloadOnStaleChunks({ target, storage, refresh })

    const result = target.dispatch('vite:preloadError')
    expect(result.defaultPrevented).toBe(true)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(storage.getItem(STALE_CHUNK_RELOAD_KEY)).toBe(String(Date.now()))

    stop()
  })

  it('does not refresh when storage is unavailable or throws on read/write', () => {
    const target = makeFakeTarget()
    const refresh = vi.fn()

    const stopNull = reloadOnStaleChunks({ target, storage: null, refresh })
    expect(target.dispatch('vite:preloadError').defaultPrevented).toBe(false)
    expect(refresh).toHaveBeenCalledTimes(0)
    stopNull()

    const stopReadThrow = reloadOnStaleChunks({
      target,
      storage: {
        getItem() {
          throw new Error('SecurityError')
        },
        setItem() {},
      },
      refresh,
    })
    expect(target.dispatch('vite:preloadError').defaultPrevented).toBe(false)
    expect(refresh).toHaveBeenCalledTimes(0)
    stopReadThrow()

    const stopWriteThrow = reloadOnStaleChunks({
      target,
      storage: {
        getItem() {
          return null
        },
        setItem() {
          throw new Error('QuotaExceededError')
        },
      },
      refresh,
    })
    expect(target.dispatch('vite:preloadError').defaultPrevented).toBe(false)
    expect(refresh).toHaveBeenCalledTimes(0)
    stopWriteThrow()
  })

  it('ignores unrelated unhandled rejections without claiming the reload slot', () => {
    const target = makeFakeTarget()
    const storage = makeFakeStorage()
    const refresh = vi.fn()
    const stop = reloadOnStaleChunks({ target, storage, refresh })

    const unrelated = target.dispatch('unhandledrejection', {
      reason: new Error('network timeout'),
    })
    expect(unrelated.defaultPrevented).toBe(false)
    expect(refresh).toHaveBeenCalledTimes(0)
    expect(storage.getItem(STALE_CHUNK_RELOAD_KEY)).toBeNull()

    stop()
  })

  it('allows reload again if the system clock steps backward relative to the stored timestamp', () => {
    const target = makeFakeTarget()
    let now = 1_700_000_000_000
    const storage = makeFakeStorage({ [STALE_CHUNK_RELOAD_KEY]: String(now + 60_000) })
    const refresh = vi.fn()
    const stop = reloadOnStaleChunks({ target, storage, refresh, now: () => now })

    const result = target.dispatch('vite:preloadError')
    expect(result.defaultPrevented).toBe(true)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(storage.getItem(STALE_CHUNK_RELOAD_KEY)).toBe(String(now))

    // Subsequent event within 10 minutes of the reset timestamp is still blocked.
    now += 1_000
    expect(target.dispatch('vite:preloadError').defaultPrevented).toBe(false)
    expect(refresh).toHaveBeenCalledTimes(1)

    stop()
  })
})
