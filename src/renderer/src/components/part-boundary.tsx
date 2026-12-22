import { Suspense, type ReactNode } from 'react'
import { Placeholder } from './lazy-part'

/** Shows `fallback` in place of each lazy part below until its code is in. */
export function PartBoundary({
  fallback = null,
  children,
}: {
  fallback?: ReactNode
  children: ReactNode
}) {
  return (
    <Placeholder.Provider value={fallback}>
      {/* A part itself never suspends, but what it draws may wait for data of its own. */}
      <Suspense fallback={fallback}>{children}</Suspense>
    </Placeholder.Provider>
  )
}
