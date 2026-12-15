import { useCallback, useLayoutEffect, useRef } from 'react'

/**
 * Returns a referentially stable callback that always invokes the latest `fn`.
 * Updates synchronously in `useLayoutEffect` before paint so user events never observe a stale closure.
 */
export function useStableCallback<Args extends unknown[], Result>(
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  const ref = useRef(fn)
  useLayoutEffect(() => {
    ref.current = fn
  })
  return useCallback((...args: Args) => ref.current(...args), [])
}
