// The lines plugins show in the row under the composer and on boards, kept while the window is open
// so one shows at once when its session comes back into view.

import { create } from 'zustand'
import type { Locale } from '@shared/locale'
import type { PluginSlotItems, PluginSlotItemsResult } from '@shared/plugin-slot-content'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'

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

/** In the language the window shows: what a script answered in another is never shown in it. */
const entryKey = ({ hostId, pluginId, entryId }: Omit<ItemsPlace, 'sessionId'>): string =>
  `${currentLocale()}|${hostId ?? ''}|${pluginId}/${entryId}|`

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

/**
 * Reads what an entry shows; `fresh` asks its script again. It never rejects, and tells whether an
 * answer came. Without one, what the entry showed before stays.
 */
export async function loadPluginItems(place: ItemsPlace, fresh = false): Promise<boolean> {
  const key = itemsKey(place)
  const mine = ++count
  reads.set(key, mine)
  const { hostId, pluginId, entryId, sessionId } = place
  const result = await hostAt(hostId, 'plugins.slotItems', {
    pluginId,
    entryId,
    ...(sessionId === null ? {} : { sessionId }),
    ...(fresh ? { fresh } : {}),
    locale: currentLocale(),
  }).catch((error: unknown): PluginSlotItemsResult => ({
    ok: false,
    error: { code: 'request_failed', detail: errorMessage(error) },
  }))
  const { [key]: before } = usePluginItemsStore.getState().byPlace
  if (reads.get(key) === mine && (result.ok || !before?.ok)) keep(key, result)
  return result.ok
}

/** The longest wait repeated failures lead to, unless the entry itself asks for a longer one. */
const MAX_WAIT_MS = 600_000

/**
 * Asks an entry's script again every `seconds` until the returned function is called. After the
 * first failure in a row the wait doubles with each one. Nothing is asked while the page is hidden:
 * what came due then, or failed last, is asked for once the page is back.
 */
export function refreshPluginItems(place: ItemsPlace, seconds: number): () => void {
  const usual = seconds * 1000
  let timer: ReturnType<typeof setTimeout> | undefined
  let failures = 0
  let due = false
  let asking = false
  let stopped = false
  const wait = () => {
    const longer = Math.min(usual * 2 ** Math.max(0, failures - 1), MAX_WAIT_MS)
    timer = setTimeout(refresh, Math.max(usual, longer))
  }
  const refresh = () => {
    clearTimeout(timer)
    due = isPageHidden()
    if (due) return
    asking = true
    void loadPluginItems(place, true).then((ok) => {
      asking = false
      failures = ok ? 0 : failures + 1
      if (!stopped) wait()
    })
  }
  wait()
  const unsubscribe = subscribePageVisibility((hidden) => {
    if (!hidden && !asking && (due || failures > 0)) refresh()
  })
  return () => {
    stopped = true
    clearTimeout(timer)
    unsubscribe()
  }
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
  { again = false, locale }: { again?: boolean; locale?: Locale } = {},
): void {
  // An answer in the language this window showed before.
  if (locale !== undefined && locale !== currentLocale()) return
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
