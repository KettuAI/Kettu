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
