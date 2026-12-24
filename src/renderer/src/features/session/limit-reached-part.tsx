import type { ComponentProps } from 'react'
import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import type { LimitReachedNotice as Notice } from './limit-reached-notice'

const Part = lazySoon(() =>
  import('./limit-reached-notice').then((module) => ({ default: module.LimitReachedNotice })),
)

/** The notice at a thread's end once its plan's limit is reached; few threads ever draw one. */
export function LimitReachedNotice(props: ComponentProps<typeof Notice>) {
  return (
    <PartBoundary>
      <Part {...props} />
    </PartBoundary>
  )
}
