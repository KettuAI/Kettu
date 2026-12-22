// Where the window's host notice and a view on screen meet: a view that says itself that the agent
// host is away, so the notice does not say it a second time, and one that gives the notice room
// under its bar, so it lies over none of the view's controls.

import { useEffect } from 'react'
import { create } from 'zustand'
import type { PortConnectionState } from '@shared/port-rpc'

const useHostNoticeStore = create<{ said: number; under: number; room: number }>()(() => ({
  said: 0,
  under: 0,
  room: 0,
}))

/** Whether the agent host is coming back by itself, which leaves nothing to press. */
export function isHostReturning(state: PortConnectionState): boolean {
  return state === 'reconnecting' || state === 'resuming'
}

/** Counts this view as saying that the agent host is away, while `says`. */
export function useSaysHostAway(says: boolean): void {
  useEffect(() => {
    if (!says) return
    useHostNoticeStore.setState((s) => ({ said: s.said + 1 }))
    return () => useHostNoticeStore.setState((s) => ({ said: s.said - 1 }))
  }, [says])
}

/** Whether a view on screen says it. */
export function useHostAwaySaid(): boolean {
  return useHostNoticeStore((s) => s.said > 0)
}

/**
 * Keeps the notice under this view's bar, while `under`, and returns the height the view leaves
 * free there: 0 while the notice does not show.
 */
export function useHostNoticeRoom(under: boolean): number {
  useEffect(() => {
    if (!under) return
    useHostNoticeStore.setState((s) => ({ under: s.under + 1 }))
    return () => useHostNoticeStore.setState((s) => ({ under: s.under - 1 }))
  }, [under])
  return useHostNoticeStore((s) => (under ? s.room : 0))
}

/** Whether a view on screen gives the notice room under its bar. */
export function useHostNoticeUnder(): boolean {
  return useHostNoticeStore((s) => s.under > 0)
}

export function setHostNoticeRoom(room: number): void {
  useHostNoticeStore.setState({ room })
}
