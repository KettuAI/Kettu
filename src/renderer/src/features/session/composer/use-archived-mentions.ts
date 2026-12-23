// The archived sessions the `@` session browser lists while "Show archived" is on: the latest of
// each host, and those the hosts find for what is typed.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { SessionSummary } from '@shared/agent-host'
import {
  searchArchivedMentions,
  type ArchivedMentionMatches,
  type ArchivedMentionSearch,
} from '@shared/archived-mentions'
import {
  HostSearchController,
  isHostSearchResultsStale,
  projectHostSearchSnapshot,
} from '@shared/global-search'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { hostSupportsArchivedLazy } from '@renderer/stores/archived-sessions'
import { isAway, useHostsStore } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'

const SEARCH_DEBOUNCE_MS = 120
const NO_SUMMARIES: readonly SessionSummary[] = []
const NO_MATCHES: ReadonlySet<string> = new Set()

type HostsStatus = ReturnType<typeof useHostsStore.getState>['status']

/** The reachable hosts that list archived sessions on demand; older ones have sent them all. */
function archivedHosts(status: HostsStatus): (string | null)[] {
  const targets: (string | null)[] = []
  if (hostSupportsArchivedLazy(null)) targets.push(null)
  for (const entry of status?.hosts ?? []) {
    if (!isAway(entry.connection) && hostSupportsArchivedLazy(entry.id)) targets.push(entry.id)
  }
  return targets
}

/** The latest archived sessions of each host, which show before anything is typed. */
function useLatestArchived(enabled: boolean): readonly SessionSummary[] {
  const hostsStatus = useHostsStore((s) => (enabled ? s.status : null))
  const [items, setItems] = useState<readonly SessionSummary[]>(NO_SUMMARIES)

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    const targets = archivedHosts(hostsStatus)
    if (targets.length === 0) return
    void Promise.allSettled(
      // The first page leaves out sub-sessions archived with their parent; the second adds them
      // without taking places from the first.
      targets.flatMap((hostId) =>
        [false, true].map(async (includeDescendants) => {
          const params = { limit: 100, ...(includeDescendants ? { includeDescendants } : {}) }
          const res = await hostAt(hostId, 'sessions.listArchived', params)
          return res.items.map((item) => item.summary)
        }),
      ),
    ).then((results) => {
      if (cancelled) return
      const merged = new Map<string, SessionSummary>()
      for (const result of results) {
        if (result.status !== 'fulfilled') continue
        for (const summary of result.value) {
          if (!merged.has(summary.id)) merged.set(summary.id, summary)
        }
      }
      setItems([...merged.values()])
    })
    return () => {
      cancelled = true
    }
  }, [enabled, hostsStatus])

  return enabled ? items : NO_SUMMARIES
}

export interface ArchivedMentions {
  summaries: readonly SessionSummary[]
  /** The sessions the hosts found for the query, which is not matched against them again. */
  matchedIds: ReadonlySet<string>
  /** Some host has yet to answer. */
  searching: boolean
}

/**
 * The archived sessions to list for `query`. A host that cannot search leaves its latest ones,
 * which the menu filters itself.
 */
export function useArchivedMentions({
  enabled,
  query,
  hostId: composerHostId,
  projectPath,
  createCheck,
}: {
  enabled: boolean
  query: string
  /** The composer's host and project. */
  hostId: string | null
  projectPath: string | null
  /** Reads what telling a listed session needs once, for all the sessions of a search. */
  createCheck: () => ArchivedMentionSearch['mentionable']
}): ArchivedMentions {
  const latest = useLatestArchived(enabled)
  const hostsStatus = useHostsStore((s) => (enabled ? s.status : null))
  const [controller] = useState(() => new HostSearchController<ArchivedMentionMatches>())
  const typed = query.trim()
  const hosts = useMemo(() => (enabled ? archivedHosts(hostsStatus) : []), [enabled, hostsStatus])
  const active = enabled && typed !== '' && hosts.length > 0
  const contextKey = [composerHostId ?? '', projectPath ?? '', typed, ...hosts].join('\0')
  const current = useRef<string | null>(null)

  useEffect(() => {
    // The first letter is searched at once, the next ones when typing pauses.
    const debounceMs = current.current === null ? 0 : SEARCH_DEBOUNCE_MS
    current.current = active ? contextKey : null
    controller.sync({
      active,
      contextKey,
      debounceMs,
      planHosts: () => ({ hosts, away: [] }),
      fetchHost: async (hostId) => ({
        result: await searchArchivedMentions({
          query: typed,
          projectPath: hostId === composerHostId ? projectPath : null,
          fetchPage: (params) => hostAt(hostId, 'sessions.listArchived', params),
          fetchSummary: (sessionId) => hostAt(hostId, 'sessions.summary', { sessionId }),
          known: (sessionId) => useSessionsStore.getState().byId[sessionId],
          mentionable: createCheck(),
          cancelled: () => current.current !== contextKey,
        }),
      }),
      formatError: errorMessage,
    })
  }, [controller, active, contextKey, hosts, typed, composerHostId, projectPath, createCheck])

  useEffect(
    () => () => {
      current.current = null
      controller.stop()
    },
    [controller],
  )

  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const { results, searching, stale } = useMemo(() => {
    const view = projectHostSearchSnapshot(snapshot, { active, contextKey })
    return {
      results: view.results,
      searching: view.searching,
      stale: isHostSearchResultsStale(view),
    }
  }, [snapshot, active, contextKey])

  return useMemo(() => {
    if (results.length === 0) return { summaries: latest, matchedIds: NO_MATCHES, searching }
    const found = results.flatMap((result) => result.matches)
    return {
      summaries: [...latest, ...found, ...results.flatMap((result) => result.parents)],
      // What the query before found is only listed where it still matches.
      matchedIds: stale ? NO_MATCHES : new Set(found.map((summary) => summary.id)),
      searching,
    }
  }, [latest, results, searching, stale])
}
