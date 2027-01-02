import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react'
import { filesCame } from './part-files'

/** What `PartBoundary` shows until a part's code is in. */
export const Placeholder = createContext<ReactNode>(null)

/** Preload and readiness handle attached to every `lazyPart` component. */
export interface LazyPartHandle {
  preload: () => Promise<void>
  isReady: () => boolean
  /**
   * Loads the code before anyone asked for the part. When it cannot be read, nothing remembers it:
   * drawing the part tries again, as if this had not been.
   */
  readAhead: () => Promise<void>
}

/**
 * A component whose code loads when it is first drawn, for use in a `PartBoundary`. React's `lazy`
 * keeps a fallback it has shown for 300 ms, even when the code is there after ten, so every first
 * opening of a page or a dialog took a third of a second. This one shows the part as soon as it can,
 * at once when `preload` was called in time, and tries again on the next mount after a failed load.
 * `onShown` runs each time the part is put on the screen.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as React's own `lazy`, which takes components of any props
export function lazyPart<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
  onShown?: () => void,
): T & LazyPartHandle {
  let part: T | null = null
  let loading: Promise<void> | null = null
  let trying: Promise<void> | null = null
  const isReady = (): boolean => part !== null
  const preload = (): Promise<void> =>
    (loading ??= load().then(
      (module) => {
        part = module.default
      },
      (error: unknown) => {
        loading = null
        throw error
      },
    ))
  // A click during the trial does not wait for it: it loads the part itself.
  const readAhead = (): Promise<void> =>
    loading
      ? loading.catch(() => {})
      : (trying ??= filesCame(load)
          .then((came) => (came ? preload() : undefined))
          .catch(() => {})
          .finally(() => {
            trying = null
          }))

  function LazyPart(props: Record<string, unknown>): ReactNode {
    const placeholder = useContext(Placeholder)
    const [, refresh] = useReducer((n: number) => n + 1, 0)
    const [failed, setFailed] = useState<{ error: unknown } | null>(null)
    const Loaded = part as ComponentType<Record<string, unknown>> | null
    const ready = Loaded !== null
    // Asked for while rendering, so the load runs beside the rest of the render.
    if (!ready && !failed) preload().catch(() => {})
    useLayoutEffect(() => {
      if (ready) return
      let left = false
      preload().then(
        () => {
          if (!left) refresh()
        },
        (error: unknown) => {
          if (!left) setFailed({ error })
        },
      )
      return () => {
        left = true
      }
    }, [ready])
    useEffect(() => onShown?.(), [])
    if (failed) throw failed.error
    return Loaded ? <Loaded {...props} /> : placeholder
  }

  return Object.assign(LazyPart as unknown as T, { preload, isReady, readAhead })
}

const DEFAULT_HOLD_TIMEOUT_MS = 300

/**
 * Holds the previously rendered value while a target `lazyPart` finishes loading so switching
 * pages or tabs never flashes a blank placeholder between views. Commits `value` immediately on
 * initial mount, when `target` is already loaded or null, when `canHold` returns false, on preload
 * failure (so the boundary surfaces the error), or after `fallbackAfterMs` on slow networks.
 */
export function useReadyValue<T>(
  value: T,
  target: LazyPartHandle | null,
  options?: {
    canHold?: (previous: T, next: T) => boolean
    fallbackAfterMs?: number
  },
): T {
  const canHold = options?.canHold
  const fallbackAfterMs = options?.fallbackAfterMs ?? DEFAULT_HOLD_TIMEOUT_MS
  // Box values and handles in objects so React never invokes function components as state updaters.
  const [shown, setShown] = useState<{ value: T }>(() => ({ value }))
  const [released, setReleased] = useState<{ target: LazyPartHandle } | null>(null)

  const targetReady = target === null || target.isReady()
  const isReleased = target !== null && released?.target === target
  const sameValue = Object.is(shown.value, value)
  const holdAllowed = canHold ? canHold(shown.value, value) : true
  const shouldHold = !sameValue && !targetReady && !isReleased && holdAllowed

  if (!shouldHold && !sameValue) {
    setShown({ value })
    if (released !== null && targetReady) setReleased(null)
  }

  // Kick off the dynamic import during render so chunk fetching overlaps with the current frame.
  if (shouldHold && target) {
    target.preload().catch(() => {})
  }

  useEffect(() => {
    if (!shouldHold || !target) return
    let active = true
    const commit = () => {
      if (!active) return
      setShown({ value })
      setReleased(null)
    }
    const release = () => {
      if (!active) return
      setReleased({ target })
      setShown({ value })
    }
    target.preload().then(commit, release)
    const timer =
      fallbackAfterMs > 0 && Number.isFinite(fallbackAfterMs)
        ? window.setTimeout(release, fallbackAfterMs)
        : undefined
    return () => {
      active = false
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [shouldHold, target, value, fallbackAfterMs])

  return shouldHold ? shown.value : value
}

const soon = new Set<() => Promise<void>>()
let opened = false

/**
 * A `lazyPart` that a press can ask for at any time, such as a dialog or what a popover holds. Its
 * code is not part of what the window reads as it opens, but comes in as soon as the window is
 * idle, so the first opening finds it there: nothing is blank and the focus goes where it should.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as `lazyPart`
export function lazySoon<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
): T & LazyPartHandle {
  const part = lazyPart(load)
  if (opened) void part.preload().catch(() => {})
  else soon.add(part.preload)
  return part
}

/** Loads every `lazySoon` part, one in each idle moment. For the window to call once it is drawn. */
export function loadSoonParts(): void {
  opened = true
  const next = (): void => {
    const [preload] = soon
    if (!preload) return
    soon.delete(preload)
    // One that fails is tried again when it is drawn.
    void preload().catch(() => {})
    whenIdle(next)
  }
  whenIdle(next)
}

function whenIdle(run: () => void): void {
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(run, { timeout: 500 })
  } else {
    window.setTimeout(run, 50)
  }
}
