// The lines a plugin's entry shows, read when it comes into view and again as often as its script
// asks, and what a click on one does.

import { createElement, Fragment, useEffect, useMemo, type ReactNode } from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import { useShallow } from 'zustand/react/shallow'
import type { PluginSlotItem, PluginSlotSubject } from '@shared/plugin-slot-content'
import type { PluginSlotId } from '@shared/plugin-slots'
import type { PluginViewError } from '@shared/plugin-views'
import { VIEW_ICONS } from '@renderer/features/plugin-views/icons'
import { openLinkIn } from '@renderer/features/session/open-link'
import { hostAt } from '@renderer/lib/host'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import {
  itemsKey,
  loadPluginItems,
  showPluginItems,
  usePluginItemsStore,
  type ItemsPlace,
} from '@renderer/stores/plugin-items'
import { answerClick } from './answer'
import type { PluginEntry } from './entry'
import { openPluginHome } from './plugin-home'
import { showPluginView } from './show-view'
import { usePluginEntries } from './use-entries'

const ready = ({ plugin }: PluginEntry): boolean => plugin.surface.missing.length === 0

const placeOf = ({ plugin, id }: PluginEntry, sessionId: string | null): ItemsPlace => ({
  hostId: plugin.hostId,
  pluginId: plugin.surface.pluginId,
  entryId: id,
  sessionId,
})

/** Keeps what one entry shows current while it is mounted; it draws nothing itself. */
function LineReader({ entry, sessionId }: { entry: PluginEntry; sessionId: string | null }) {
  const { hostId } = entry.plugin
  const { pluginId, revision } = entry.plugin.surface
  const { id } = entry
  const place = useMemo<ItemsPlace>(
    () => ({ hostId, pluginId, entryId: id, sessionId }),
    [hostId, pluginId, id, sessionId],
  )
  useEffect(() => showPluginItems(place), [place])
  useEffect(() => void loadPluginItems(place), [place, revision])
  const seconds = usePluginItemsStore((s) => {
    const shows = s.byPlace[itemsKey(place)]
    return shows?.ok ? shows.refreshSeconds : undefined
  })
  useEffect(() => {
    if (seconds === undefined) return
    let due = false
    const refresh = () => {
      due = isPageHidden()
      if (!due) void loadPluginItems(place, true)
    }
    const timer = setInterval(refresh, seconds * 1000)
    const stop = subscribePageVisibility((hidden) => {
      if (!hidden && due) refresh()
    })
    return () => {
      clearInterval(timer)
      stop()
    }
  }, [place, seconds])
  return null
}

/** One line on screen: what an entry says, or why it says nothing. */
export interface PluginLine {
  key: string
  entry: PluginEntry
  item: PluginSlotItem | null
  error: PluginViewError | null
  open: () => void
}

export function lineIcon({ entry, item }: PluginLine): IconSvgElement {
  return item?.icon ? VIEW_ICONS[item.icon] : entry.icon
}

/**
 * What the entries of a slot of lines show, in a session or everywhere, in the plugins' order. An
 * entry that says nothing is left out. `readers` goes into the page, where it keeps them current.
 */
export function usePluginLines(
  slot: PluginSlotId,
  hostId: string | null,
  sessionId: string | null,
): { lines: PluginLine[]; readers: ReactNode } {
  // Without its required settings a script could only fail.
  const entries = usePluginEntries(slot, hostId).filter(ready)
  const shown = usePluginItemsStore(
    useShallow((s) => entries.map((entry) => s.byPlace[itemsKey(placeOf(entry, sessionId))])),
  )
  const lines = entries.flatMap((entry, i): PluginLine[] => {
    const shows = shown[i]
    if (!shows) return []
    if (!shows.ok) {
      const open = () => openPluginHome(entry.plugin)
      return [{ key: entry.key, entry, item: null, error: shows.error, open }]
    }
    return shows.items.map((item, n) => ({
      key: `${entry.key}:${item.id ?? n}`,
      entry,
      item,
      error: null,
      open: () =>
        openLead(
          entry,
          item,
          { kind: 'item', ...(item.id === undefined ? {} : { id: item.id }) },
          sessionId,
        ),
    }))
  })
  const readers = createElement(
    Fragment,
    null,
    entries.map((entry) => createElement(LineReader, { key: entry.key, entry, sessionId })),
  )
  return { lines, readers }
}

/** What a line or a result of Search leads to. */
type Leads = Pick<PluginSlotItem, 'open' | 'url'>

/**
 * Opens what a line or a result leads to: its own view or page, its entry's view, or what its
 * script answers to the click.
 */
export function openLead(
  { plugin, source, label }: PluginEntry,
  { open, url }: Leads,
  subject: PluginSlotSubject,
  sessionId: string | null,
): void {
  const { hostId, surface } = plugin
  const { pluginId } = surface
  const { decl } = source
  if (open) {
    const { view, params } = open
    return showPluginView({ hostId, pluginId, viewId: view, ...(params ? { params } : {}) })
  }
  if (url) return openLinkIn(url, 'browser', null)
  if (decl.view !== undefined) return showPluginView({ hostId, pluginId, viewId: decl.view })
  const ask = () =>
    hostAt(hostId, 'plugins.slotRun', {
      pluginId,
      entryId: decl.id,
      subject,
      ...(sessionId === null ? {} : { sessionId }),
    })
  void answerClick({ hostId, pluginId, label }, async () => {
    const result = await ask()
    // A line that only tells something leads to its plugin.
    if (result.ok || result.error.code !== 'not_found') return result
    openPluginHome(plugin)
    return { ok: true }
  })
}
