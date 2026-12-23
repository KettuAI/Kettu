// The lines plugins show in the row under the composer and on boards, kept while the window is open
// so one shows at once when its session comes back into view.

import { create } from 'zustand'
import type { PluginSlotItems, PluginSlotItemsResult } from '@shared/plugin-slot-content'
import { errorMessage, hostAt } from '@renderer/lib/host'

export interface ItemsPlace {
  /** The host the plugin is on, null being this computer. */
  hostId: string | null
  pluginId: string
  entryId: string
  sessionId: string | null
}

interface PluginItemsStore {
  byPlace: Record<string, PluginSlotItemsResult>
}

export const usePluginItemsStore = create<PluginItemsStore>()(() => ({ byPlace: {} }))

const entryKey = ({ hostId, pluginId, entryId }: Omit<ItemsPlace, 'sessionId'>): string =>
  `${hostId ?? ''}|${pluginId}/${entryId}|`

export const itemsKey = (place: ItemsPlace): string => entryKey(place) + (place.sessionId ?? '')

function keep(key: string, result: PluginSlotItemsResult): void {
  usePluginItemsStore.setState((s) =>
    JSON.stringify(s.byPlace[key]) === JSON.stringify(result)
      ? s
      : { byPlace: { ...s.byPlace, [key]: result } },
  )
}

/** The newest read of each place: an answer that comes late never replaces a newer one. */
const reads = new Map<string, number>()
let count = 0

/** Reads what an entry shows; `fresh` asks its script again. It never rejects. */
export async function loadPluginItems(place: ItemsPlace, fresh = false): Promise<void> {
  const key = itemsKey(place)
  const mine = ++count
  reads.set(key, mine)
  const { hostId, pluginId, entryId, sessionId } = place
  const result = await hostAt(hostId, 'plugins.slotItems', {
    pluginId,
    entryId,
    ...(sessionId === null ? {} : { sessionId }),
    ...(fresh ? { fresh } : {}),
  }).catch((error: unknown): PluginSlotItemsResult => ({
    ok: false,
    error: { code: 'request_failed', detail: errorMessage(error) },
  }))
  if (reads.get(key) === mine) keep(key, result)
}

/** The places on screen now, which hear of a change; one that is not reads again once it is. */
const onScreen = new Map<string, ItemsPlace>()

export function showPluginItems(place: ItemsPlace): () => void {
  const key = itemsKey(place)
  onScreen.set(key, place)
  return () => {
    if (onScreen.get(key) === place) onScreen.delete(key)
  }
}

/** A script said what an entry shows, in one session or, without one, everywhere. */
export function receivePluginItems(
  place: ItemsPlace,
  shows: PluginSlotItems | null,
  again = false,
): void {
  const key = itemsKey(place)
  if (!shows) {
    // Its script stopped: what it said stays until it is asked again.
    if (again && onScreen.has(key)) void loadPluginItems(place)
    return
  }
  reads.set(key, ++count)
  keep(key, { ok: true, ...shows })
  if (place.sessionId !== null) return
  // A session it said something of its own for keeps that, which only the host knows.
  const prefix = entryKey(place)
  for (const [shown, other] of onScreen) {
    if (shown !== key && shown.startsWith(prefix)) void loadPluginItems(other)
  }
}
