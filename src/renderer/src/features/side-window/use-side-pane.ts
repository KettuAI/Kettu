// Shared hooks for mounting a side chat inside either a floating window or a side-panel tab.

import { useEffect, useMemo } from 'react'
import type { SessionSummary } from '@shared/agent-host'
import { emitAppEvent } from '@renderer/app/events'
import { usePane } from '@renderer/features/split/pane-context'
import { useSidesStore } from '@renderer/stores/sides'
import { useThreadsStore } from '@renderer/stores/threads'

/** The pane as a side chat sees it: one of its own, in focus while the keyboard is in it. */
export function useSidePaneContext(side: SessionSummary | undefined, suffix = 'side') {
  const pane = usePane()
  const active = useSidesStore((s) => s.active !== null && s.active === side?.id)
  const { id, projectPath } = side ?? {}
  return useMemo(
    () => ({
      paneId: `${pane?.paneId ?? ''}:${suffix}:${id ?? ''}`,
      view: { kind: 'session' as const, sessionId: id ?? '', projectPath: projectPath ?? '' },
      focused: active && (pane?.focused ?? true),
      cornered: false,
      split: false,
    }),
    [pane, suffix, active, id, projectPath],
  )
}

/** Gives a side chat's composer the focus, or has it send its question, once it is there. */
export function useSideArrival(sideId: string | null): void {
  const arriving = useSidesStore((s) => (s.arriving?.id === sideId ? s.arriving : null))
  const ready = useThreadsStore((s) => !!sideId && !!s.replicas[sideId]?.state)
  useEffect(() => {
    if (!arriving || !ready) return
    const frame = requestAnimationFrame(() => {
      const current = useSidesStore.getState().arriving
      if (current?.id !== arriving.id) return
      useSidesStore.setState({ arriving: null })
      emitAppEvent({ kind: 'focus-composer', sessionId: arriving.id })
      if (arriving.send) {
        emitAppEvent({ kind: 'send-composer', sessionId: arriving.id, paneId: null })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [arriving, ready])
}
