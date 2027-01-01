// Shared hooks for mounting a side chat inside either a floating window or a side-panel tab,
// plus composer-mount coordination for arrival focus and deferred /btw sends.

import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { SessionSummary } from '@shared/agent-host'
import { emitAppEvent } from '@renderer/app/events'
import { usePane } from '@renderer/features/split/pane-context'
import { useSessionsStore } from '@renderer/stores/sessions'
import { sideWindowOf, useSidesStore } from '@renderer/stores/sides'
import { useThreadsStore } from '@renderer/stores/threads'
import { shownDoc, useViewStore } from '@renderer/stores/view'
import type { SidePlaceKind } from './side-context'

const mountedComposers = new Map<string, number>()
const activeArrivals = new Map<string, number>()
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Marks a side chat's ComposerInner as mounted with live focus/send event listeners. */
export function markSideComposerMounted(sideId: string): () => void {
  mountedComposers.set(sideId, (mountedComposers.get(sideId) ?? 0) + 1)
  notify()
  let active = true
  return () => {
    if (!active) return
    active = false
    const next = (mountedComposers.get(sideId) ?? 0) - 1
    if (next > 0) mountedComposers.set(sideId, next)
    else mountedComposers.delete(sideId)
    notify()
  }
}

/** Whether at least one side-chat composer is currently mounted for `sideId`. */
export function isSideComposerMounted(sideId: string | null): boolean {
  return sideId !== null && (mountedComposers.get(sideId) ?? 0) > 0
}

/** Subscribes to whether a side chat's lazy-loaded composer is currently mounted. */
export function useSideComposerMounted(sideId: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => isSideComposerMounted(sideId),
    () => false,
  )
}

/** True when `sideId` just moved to the other home (float <-> panel) whose lazy chunk may still load. */
function movedToOtherHome(from: SidePlaceKind, sideId: string): boolean {
  const mainId = useSessionsStore.getState().byId[sideId]?.parentId
  if (!mainId || from === 'window') return false
  if (from === 'float') {
    const view = useViewStore.getState()
    const doc = shownDoc(view, mainId)
    return view.sidePane[mainId] === 'side' && doc?.kind === 'side' && doc.id === sideId
  }
  return sideWindowOf(mainId).floats.includes(sideId)
}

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

/**
 * Gives a side chat's composer focus, and sends its pending question when requested, only after
 * both its thread state and lazy-loaded composer are mounted. Ignores inert back floats and
 * hidden tabs, and drops stale arrivals if the side chat closes or switches away before mounting.
 */
export function useSideArrival(
  sideId: string | null,
  options?: { place?: SidePlaceKind; blocked?: boolean },
): void {
  const place = options?.place
  const activeId = options?.blocked ? null : sideId
  const arriving = useSidesStore((s) =>
    activeId && s.arriving?.id === activeId ? s.arriving : null,
  )
  const ready = useThreadsStore((s) => !!activeId && !!s.replicas[activeId]?.state)
  const composerMounted = useSideComposerMounted(activeId)

  // Clear an unconsumed arrival when this side chat unmounts, hides, or becomes inert. The
  // microtask preserves it across React StrictMode's synchronous mount -> unmount -> remount
  // cycle and across home transfers (docking to panel / popping to float) whose lazy shell loads.
  useEffect(() => {
    if (!activeId) return
    activeArrivals.set(activeId, (activeArrivals.get(activeId) ?? 0) + 1)
    return () => {
      const next = (activeArrivals.get(activeId) ?? 0) - 1
      if (next > 0) {
        activeArrivals.set(activeId, next)
        return
      }
      activeArrivals.delete(activeId)
      queueMicrotask(() => {
        if (activeArrivals.has(activeId)) return
        if (place && movedToOtherHome(place, activeId)) return
        if (useSidesStore.getState().arriving?.id === activeId) {
          useSidesStore.setState({ arriving: null })
        }
      })
    }
  }, [activeId, place])

  useEffect(() => {
    if (!arriving || !ready || !composerMounted) return
    const current = useSidesStore.getState().arriving
    if (!current || current.id !== arriving.id || !isSideComposerMounted(arriving.id)) return
    useSidesStore.setState({ arriving: null })
    if (arriving.send) {
      emitAppEvent({ kind: 'send-composer', sessionId: arriving.id, paneId: null })
    }
    emitAppEvent({ kind: 'focus-composer', sessionId: arriving.id })
  }, [arriving, ready, composerMounted])
}
