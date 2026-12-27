// Where the window's host notice and the views meet: a view that says itself that the agent host is
// away, so the notice does not say it a second time, and the room a phone keeps for the notice above
// the page, so it lies over none of its tabs and buttons. Other windows say it in the sidebar's
// foot, which takes no room of the page.

import { useEffect, useLayoutEffect, type RefObject } from 'react'
import { create } from 'zustand'
import type { PortConnectionState } from '@shared/port-rpc'

const useHostNoticeStore = create<{ said: number; room: number }>()(() => ({ said: 0, room: 0 }))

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

/** Sets the height kept free for the notice, 0 while it does not show. */
export function setHostNoticeRoom(room: number): void {
  useHostNoticeStore.setState({ room })
}

/** That height, which a view that fits itself to its box adds back, so the notice never refits it. */
export function hostNoticeRoom(): number {
  return useHostNoticeStore.getState().room
}

export function useHostNoticeRoom(): number {
  return useHostNoticeStore((s) => s.room)
}

/**
 * Keeps `--notice-room` on the workbench, which it starts below (phone.css). Set on the
 * element, so the notice renders none of the workbench again.
 */
export function useHostNoticeShift(workbench: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = workbench.current
    if (!el) return
    const apply = ({ room }: { room: number }): void => {
      if (room > 0) el.style.setProperty('--notice-room', `${room}px`)
      else el.style.removeProperty('--notice-room')
    }
    apply(useHostNoticeStore.getState())
    return useHostNoticeStore.subscribe((state, previous) => {
      if (state.room !== previous.room) apply(state)
    })
  }, [workbench])
}
