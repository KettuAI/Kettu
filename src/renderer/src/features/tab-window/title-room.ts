import { createContext, useSyncExternalStore } from 'react'

// What the title row of a tab's window lends the tab it shows: its tools stand there, so the
// window has one row over its content.

/** How many of a page's tools the title row has room for; More has the others. */
export type TitleRoom = 'wide' | 'middle' | 'narrow'

/** Where a page's tools go in the title row, or null outside a page's own window. */
export const TitleSlotContext = createContext<{ slot: HTMLElement; room: TitleRoom } | null>(null)

const MIDDLE = '(width < 700px)'
const NARROW = '(width < 520px)'

function read(): TitleRoom {
  if (window.matchMedia(NARROW).matches) return 'narrow'
  return window.matchMedia(MIDDLE).matches ? 'middle' : 'wide'
}

function subscribe(onChange: () => void): () => void {
  const lists = [MIDDLE, NARROW].map((query) => window.matchMedia(query))
  for (const list of lists) list.addEventListener('change', onChange)
  return () => {
    for (const list of lists) list.removeEventListener('change', onChange)
  }
}

export function useTitleRoom(): TitleRoom {
  return useSyncExternalStore(subscribe, read)
}
