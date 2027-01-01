import { createContext, useCallback, useSyncExternalStore } from 'react'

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

/** Below this, the title row of a session's files has the current one alone, and fewer tools. */
export const FILES_NARROW = 620
/** And below this none but those that change what shows. */
export const FILES_TIGHT = 440
/** Below this, Git's window has its lists alone, as the side panel does. */
export const GIT_NARROW = 720
/** Below this, the title row of a device's window has one tool. */
export const DEVICE_NARROW = 480
/** Below this, a swarm's timeline shows no more time than in the side panel. */
export const SWARM_NARROW = 720
/** Below this, the board's window has one column of cards. */
export const BOARD_NARROW = 640

export function useNarrowerThan(width: number): boolean {
  const query = `(width < ${width}px)`
  const follow = useCallback(
    (onChange: () => void) => {
      const list = window.matchMedia(query)
      list.addEventListener('change', onChange)
      return () => list.removeEventListener('change', onChange)
    },
    [query],
  )
  return useSyncExternalStore(follow, () => window.matchMedia(query).matches)
}
