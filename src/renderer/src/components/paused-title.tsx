import { useSyncExternalStore } from 'react'
import type { AnswerPause } from '@renderer/lib/answer-pause'

/** Reads out the request that took the place of the one the user was looking at. */
export function PausedTitle({ pause }: { pause: AnswerPause }) {
  const title = useSyncExternalStore(pause.subscribe, pause.title)
  return (
    <div aria-live="polite" className="sr-only">
      {title && <span key={title.turn}>{title.text}</span>}
    </div>
  )
}
