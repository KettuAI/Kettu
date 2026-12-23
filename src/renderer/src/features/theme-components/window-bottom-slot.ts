// The row at the bottom of the window, which is there only while a theme puts something in it.

import { create } from 'zustand'
import { useEffect } from 'react'

interface WindowBottomStore {
  /** How many parts want to sit there now. */
  wanted: number
  slot: HTMLElement | null
}

export const useWindowBottomStore = create<WindowBottomStore>()(() => ({ wanted: 0, slot: null }))

/** The element at the bottom of the window to draw in, once there is one; null while not `wanted`. */
export function useWindowBottom(wanted: boolean): HTMLElement | null {
  useEffect(() => {
    if (!wanted) return
    useWindowBottomStore.setState((s) => ({ wanted: s.wanted + 1 }))
    return () => useWindowBottomStore.setState((s) => ({ wanted: s.wanted - 1 }))
  }, [wanted])
  return useWindowBottomStore((s) => (wanted ? s.slot : null))
}
