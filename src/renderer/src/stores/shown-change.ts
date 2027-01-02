import { create } from 'zustand'
import type { DocTab } from './view'

type Change = Extract<DocTab, { kind: 'diff' }>

/** The change Git's own window shows in the place of its lists, or null while those show. */
export const useShownChange = create<Change | null>()(() => null)

/** What had the focus in the lists, which gets it back with them. */
let opener: HTMLElement | null = null

export function showChange(change: Change): void {
  if (useShownChange.getState() === null) {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  }
  useShownChange.setState(change, true)
}

export function leaveShownChange(): void {
  useShownChange.setState(null, true)
  requestAnimationFrame(() => opener?.focus({ preventScroll: true }))
}
