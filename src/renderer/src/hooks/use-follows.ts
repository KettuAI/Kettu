import { useDeferredValue, useEffect, useState } from 'react'

/**
 * Whether a heavy part may show: a step after `ready`, and rendered in slices between other work,
 * so that what else `ready` brings is on screen first and the window goes on reacting. Every other
 * update starts such a render over, so after `limit` ms the part is rendered at once.
 */
export function useFollows(ready: boolean, limit: number): boolean {
  const follows = useDeferredValue(ready)
  const [late, setLate] = useState(false)
  useEffect(() => {
    if (!ready || follows) return
    const timer = setTimeout(() => setLate(true), limit)
    return () => {
      clearTimeout(timer)
      setLate(false)
    }
  }, [ready, follows, limit])
  return ready && (follows || late)
}
