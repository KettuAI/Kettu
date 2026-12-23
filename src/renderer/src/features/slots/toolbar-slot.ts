// The buttons plugins have for the window's top bar. One shows only once the user put it there, so
// the toolbar's own lists say which do and where.

import { useMemo } from 'react'
import type { ToolbarItem, ToolbarLayout } from '@shared/settings'
import type { PluginEntry } from './entry'
import type { SlotPlace } from './slot-actions'
import { useWindowEntries } from './use-entries'

/** Every such button there is now, by the name the toolbar's lists have for it. */
export function useToolbarEntries(): ReadonlyMap<ToolbarItem, PluginEntry> {
  const entries = useWindowEntries('topbar.action')
  return useMemo(() => new Map(entries.map((entry) => [entry.key, entry])), [entries])
}

/**
 * The toolbar's lists for the settings, where a button that was never put there stands last, turned
 * off, so it can be turned on or dragged to its place.
 */
export function withOffered(
  { toolbarLeft, toolbarRight, toolbarHidden }: ToolbarLayout,
  entries: ReadonlyMap<ToolbarItem, unknown>,
): ToolbarLayout {
  const listed = new Set([...toolbarLeft, ...toolbarRight])
  const offered = [...entries.keys()].filter((item) => !listed.has(item))
  if (offered.length === 0) return { toolbarLeft, toolbarRight, toolbarHidden }
  return {
    toolbarLeft,
    toolbarRight: [...toolbarRight, ...offered],
    toolbarHidden: [...new Set([...toolbarHidden, ...offered])],
  }
}

/** A button of the window is about nothing but itself. */
export const TOOLBAR_PLACE: Pick<SlotPlace, 'subject'> = { subject: () => ({ kind: 'window' }) }
