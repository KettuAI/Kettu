import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ConversationHit, SearchIndexing } from '@shared/agent-host'
import {
  HostSearchController,
  isHostSearchResultsStale,
  projectHostSearchSnapshot,
  type HostSearchFailure,
} from '@shared/global-search'
import { longEnough, queryWords } from '@shared/search-fold'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { awayHosts, otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { windowHosts } from '@renderer/stores/window-host'

/** How long the query rests before the hosts are asked. */
const DEBOUNCE_MS = 120
/** An answer later than this is slow: the results shown meanwhile stay, or rows stand in for them. */
const SLOW_MS = 150
/** A host that has not answered by now is named, so a slow one is known to be what is awaited. */
const WAITING_MS = 1_500

export interface ConversationHits {
  /** The latest answers; those of the query before stay until a host answers the new one. */
  hits: ConversationHit[]
  /** Retained `hits` do not yet belong to the active query/filter context. */
  stale: boolean
  /** The query is too short to ask for. */
  short: boolean
  /** Some host has not answered the query yet. */
  searching: boolean
  /** It has taken longer than a quick answer does. */
  slow: boolean
  /** The hosts still awaited once it has taken long, null being this computer. */
  waiting: (string | null)[]
  /** How far the hosts' indexes are, summed, while any is being built; null when none is. */
  indexing: SearchIndexing | null
  /** Structured per-host failures for the current search round; empty when none failed. */
  failures: HostSearchFailure[]
  /** The names of the hosts that were offline, so not asked. */
  away: string[]
  retry: () => void
}

/** The hosts the window shows that can be asked now, and the names of those that are offline. */
function planHosts(): { hosts: (string | null)[]; away: string[] } {
  const offline = new Set(awayHosts())
  const names = new Map(otherHosts(useHostsStore.getState()).map((host) => [host.id, host.name]))
  const shown = windowHosts()
  return {
    hosts: shown.filter((hostId) => hostId === null || !offline.has(hostId)),
    away: shown.flatMap((hostId) =>
      hostId !== null && offline.has(hostId) ? [names.get(hostId) ?? hostId] : [],
    ),
  }
}

/**
 * What was said in the sessions of the hosts the window shows, found by each host as the query
 * rests. Each search round gets a unique monotonic ID so clearing and re-entering the same query
 * never reuses a previous error, and retrying only re-queries hosts that failed.
 */
export function useConversationHits(query: string, includeArchived = false): ConversationHits {
  const words = useMemo(() => queryWords(query.trim()), [query])
  const ready = longEnough(words)
  const text = words.join(' ')
  const contextKey = `${includeArchived ? '1' : '0'}:${text}`

  const [controller] = useState(
    () =>
      new HostSearchController<ConversationHit[], SearchIndexing>({
        slowMs: SLOW_MS,
        waitingMs: WAITING_MS,
      }),
  )
  const prevRef = useRef({ active: false, text: '' })

  useEffect(() => {
    const prev = prevRef.current
    const debounceMs = ready && prev.active && prev.text === text ? 0 : DEBOUNCE_MS
    prevRef.current = { active: ready, text: ready ? text : '' }
    const params = includeArchived ? { query: text, includeArchived: true } : { query: text }
    controller.sync({
      active: ready,
      contextKey,
      debounceMs,
      planHosts,
      fetchHost: (hostId) =>
        hostAt(hostId, 'sessions.search', params).then(({ hits, indexing }) => ({
          result: hits,
          ...(indexing ? { meta: indexing } : {}),
        })),
      formatError: errorMessage,
    })
  }, [controller, ready, text, includeArchived, contextKey])

  useEffect(
    () => () => {
      prevRef.current = { active: false, text: '' }
      controller.stop()
    },
    [controller],
  )

  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const view = projectHostSearchSnapshot(snapshot, { active: ready, contextKey })
  const hits = useMemo(() => view.results.flat(), [view.results])
  const indexing = useMemo<SearchIndexing | null>(() => {
    if (!ready || view.meta.length === 0) return null
    return {
      done: view.meta.reduce((sum, item) => sum + item.done, 0),
      total: view.meta.reduce((sum, item) => sum + item.total, 0),
    }
  }, [ready, view.meta])

  return {
    hits: ready ? hits : [],
    stale: isHostSearchResultsStale(view),
    short: query.trim() !== '' && !ready,
    searching: view.searching,
    slow: view.slow,
    waiting: view.waiting,
    indexing,
    failures: view.failures,
    away: view.away,
    retry: controller.retry,
  }
}
