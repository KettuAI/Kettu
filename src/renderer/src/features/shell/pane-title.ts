import { createContext, use, useEffect } from 'react'
import { create } from 'zustand'
import type { MenuItem } from '@renderer/components/affect/app-shell'

// A pane in a window of its own has no context bar: what stands there goes into the title row.

export interface PaneTitle {
  /** Where the pane says what it shows; null where the title row says so already. */
  place: HTMLElement | null
  /** Where its tools go; null where the title row has those that matter. */
  tools: HTMLElement | null
}

export const PaneTitleContext = createContext<PaneTitle | null>(null)

/** For a pane inside another that has the title row's tools: it shows neither a bar nor tools. */
export const UNDER_TITLE: PaneTitle = { place: null, tools: null }

const NONE: MenuItem[] = []

interface PaneMenu {
  items: MenuItem[]
  /** Runs each time More opens, for items that have to ask for what they say. */
  onOpen: (() => void) | null
}

/** What the pane adds to More in the title row. */
export const usePaneMenu = create<PaneMenu>()(() => ({ items: NONE, onOpen: null }))

/**
 * Puts the pane's own menu into the title row's, in a window of its own. False elsewhere, where the
 * pane draws that menu itself.
 */
export function useTitleMenu(items: () => MenuItem[], onOpen?: () => void): boolean {
  const title = use(PaneTitleContext)
  const fills = title !== null && title.tools !== null
  // Each render's items are of what the pane shows then.
  useEffect(() => {
    if (fills) usePaneMenu.setState({ items: items(), onOpen: onOpen ?? null })
  })
  useEffect(
    () => (fills ? () => usePaneMenu.setState({ items: NONE, onOpen: null }) : undefined),
    [fills],
  )
  return title !== null
}
