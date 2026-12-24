import {
  createContext,
  useContext,
  useLayoutEffect,
  useReducer,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react'

/** What `PartBoundary` shows until a part's code is in. */
export const Placeholder = createContext<ReactNode>(null)

/**
 * A component whose code loads when it is first drawn, for use in a `PartBoundary`. React's `lazy`
 * keeps a fallback it has shown for 300 ms, even when the code is there after ten, so every first
 * opening of a page or a dialog took a third of a second. This one shows the part as soon as it can,
 * at once when `preload` was called in time, and tries again on the next mount after a failed load.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as React's own `lazy`, which takes components of any props
export function lazyPart<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
): T & { preload: () => Promise<void> } {
  let part: T | null = null
  let loading: Promise<void> | null = null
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
    if (failed) throw failed.error
    return Loaded ? <Loaded {...props} /> : placeholder
  }

  return Object.assign(LazyPart as unknown as T, { preload })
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
): T & { preload: () => Promise<void> } {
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
