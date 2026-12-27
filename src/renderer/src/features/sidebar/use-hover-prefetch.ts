import { useCallback, useEffect, useRef, type PointerEvent } from 'react'
import type { SessionSummary } from '@shared/agent-host'
import {
  HOVER_SESSION_PREFETCH_DELAY_MS,
  shouldPrefetchOnPointerDown,
  type PointerDownPrefetchEvent,
} from '@shared/thread-prefetch'
import { prefetchSession } from '@renderer/stores/threads'
import { prefetchOutputs } from './use-outputs'

/**
 * Dwell time before pointer hover preloads a session's outputs. Long enough that fast cursor sweeps
 * across dozens of sidebar rows fire zero RPCs, while still prewarming outputs well before the
 * 600 ms HoverCardTrigger opens the card.
 */
export const HOVER_OUTPUTS_PREFETCH_DELAY_MS = 220

export { HOVER_SESSION_PREFETCH_DELAY_MS }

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

/**
 * Speculatively prewarms a cold session's snapshot on debounced hover (`pointerenter`) and
 * immediately on primary `pointerdown` to overlap snapshot I/O with the press-to-click window.
 */
export function useSessionPrefetch(
  sessionId: string | null | undefined,
  enabled = true,
  delayMs = HOVER_SESSION_PREFETCH_DELAY_MS,
): {
  onPointerEnter: (event?: Pick<PointerEvent, 'pointerType'>) => void
  onPointerLeave: () => void
  onPointerDown: (event: PointerDownPrefetchEvent) => void
  cancel: () => void
} {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestRef = useRef({ sessionId: sessionId ?? null, enabled })

  useEffect(() => {
    latestRef.current = { sessionId: sessionId ?? null, enabled }
  }, [sessionId, enabled])

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const onPointerEnter = useCallback(
    (event?: Pick<PointerEvent, 'pointerType'>) => {
      const { sessionId: id, enabled: active } = latestRef.current
      if (!active || !id || event?.pointerType === 'touch') return
      cancel()
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        const cur = latestRef.current
        if (cur.enabled && cur.sessionId) void prefetchSession(cur.sessionId)
      }, delayMs)
    },
    [delayMs, cancel],
  )

  const onPointerDown = useCallback(
    (event: PointerDownPrefetchEvent) => {
      cancel()
      const { sessionId: id, enabled: active } = latestRef.current
      if (!active || !id || !shouldPrefetchOnPointerDown(event)) return
      void prefetchSession(id)
    },
    [cancel],
  )

  useEffect(() => cancel, [cancel, sessionId, enabled])

  return { onPointerEnter, onPointerLeave: cancel, onPointerDown, cancel }
}
