import { useCallback, useEffect, useRef, type PointerEvent } from 'react'
import type { SessionSummary } from '@shared/agent-host'
import { prefetchOutputs } from './use-outputs'

/**
 * Dwell time before pointer hover preloads a session's outputs. Long enough that fast cursor sweeps
 * across dozens of sidebar rows fire zero RPCs, while still prewarming outputs well before the
 * 600 ms HoverCardTrigger opens the card.
 */
export const HOVER_OUTPUTS_PREFETCH_DELAY_MS = 220

/**
 * Debounces `prefetchOutputs` on pointer hover so sweeping past rows never triggers
 * `sessions.outputs` RPCs, while pausing on a row preloads its card outputs once.
 */
export function useHoverOutputsPrefetch(
  summary: Pick<SessionSummary, 'id' | 'updatedAt'>,
  delayMs = HOVER_OUTPUTS_PREFETCH_DELAY_MS,
): {
  onPointerEnter: (event?: Pick<PointerEvent, 'pointerType'>) => void
  onPointerLeave: () => void
  cancel: () => void
} {
  const { id, updatedAt } = summary
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestRef = useRef({ id, updatedAt })

  useEffect(() => {
    latestRef.current = { id, updatedAt }
  }, [id, updatedAt])

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const onPointerEnter = useCallback(
    (event?: Pick<PointerEvent, 'pointerType'>) => {
      if (event?.pointerType === 'touch' || !latestRef.current.id) return
      cancel()
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        void prefetchOutputs(latestRef.current)
      }, delayMs)
    },
    [delayMs, cancel],
  )

  useEffect(() => cancel, [cancel, id])

  return { onPointerEnter, onPointerLeave: cancel, cancel }
}
