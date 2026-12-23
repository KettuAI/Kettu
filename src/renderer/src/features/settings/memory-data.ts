import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  MemoryEntry,
  MemoryImportScan,
  MemoryOverview,
  MemoryProject,
  MemoryScope,
} from '@shared/memory'
import { basename } from '@renderer/lib/format'
import { onHost } from '@renderer/lib/host-paths'
import { memoryErrorText } from '@renderer/lib/memory-errors'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  beginMemoryProvidersOverviewRead,
  completeMemoryProvidersOverviewRead,
  useMemoryChanges,
} from '@renderer/stores/memory'
import { usePluginNames } from '@renderer/stores/plugin-names'
import { findProjectForPath, useProjectsStore } from '@renderer/stores/projects'
import { resolveProvidersConfig } from './memory-providers'

export const EXTERNAL_MEMORY_PAGE_SIZE = 30
export const EXTERNAL_MEMORY_SEARCH_DEBOUNCE_MS = 300

function scopeKey(scope: MemoryScope): string {
  if (scope.layer === 'global') return 'global'
  if (scope.layer === 'bot') return `bot\n${scope.botId}`
  return `project\n${scope.project}`
}

/** A read of the host's memory: null until it came, then kept while a change reads it again. */
export interface MemoryRead<T> {
  value: T | null
  error: string | null
  retry: () => void
}

/**
 * Reads from the Settings host again whenever its memory changes. `key` names what `read` reads,
 * null for nothing; a new key starts from nothing rather than show what the last one read. `read`
 * gets what the same key read before, null at first.
 */
function useMemoryRead<T, TToken = undefined>(
  key: string | null,
  read: ((previous: T | null) => Promise<T>) | null,
  options?: {
    extraDep?: number
    begin?: () => TToken
    onResolved?: (value: T, token: TToken) => void
  },
): MemoryRead<T> {
  const { hostId } = useHostScope()
  const changes = useMemoryChanges(hostId)
  const [attempt, setAttempt] = useState(0)
  const at = key === null ? null : `${hostId ?? ''}\n${key}`
  const [state, setState] = useState<{ at: string | null; value: T | null; error: string | null }>({
    at: null,
    value: null,
    error: null,
  })
  const extraDep = options?.extraDep ?? 0
  useEffect(() => {
    if (at === null || read === null) return
    let live = true
    const token = options?.begin?.() as TToken
    read(state.at === at ? state.value : null).then(
      (value) => {
        if (!live) return
        options?.onResolved?.(value, token)
        setState({ at, value, error: null })
      },
      (reason: unknown) => {
        if (!live) return
        setState((s) => ({
          at,
          value: s.at === at ? s.value : null,
          error: memoryErrorText(reason),
        }))
      },
    )
    return () => {
      live = false
    }
    // `read` is made anew each render; `at` names what it reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at, changes, attempt, extraDep])
  const mine = at !== null && state.at === at
  return {
    value: mine ? state.value : null,
    error: mine ? state.error : null,
    retry: () => setAttempt((n) => n + 1),
  }
}

/** Settings › Memory's first read: the switch, global memory and the projects. */
export function useMemoryOverview(enabled = true): MemoryRead<MemoryOverview> {
  const { hostId, request } = useHostScope()
  const [reconcile, setReconcile] = useState(0)
  return useMemoryRead(
    enabled ? 'overview' : null,
    enabled ? () => request('memory.overview', undefined) : null,
    {
      extraDep: reconcile,
      begin: () => beginMemoryProvidersOverviewRead(hostId),
      onResolved: (overview, token) => {
        const status = completeMemoryProvidersOverviewRead(
          hostId,
          resolveProvidersConfig(overview),
          token,
        )
        if (status === 'stale') {
          setReconcile((n) => n + 1)
        }
      },
    },
  )
}

/** A project memory entry paired with the project it belongs to. */
export interface ProjectMemoryItem {
  project: MemoryProject
  entry: MemoryEntry
}

/** The entries of a layer, newest first; null scope reads nothing. */
export function useMemoryEntries(scope: MemoryScope | null): MemoryRead<MemoryEntry[]> {
  const { request } = useHostScope()
  return useMemoryRead(
    scope === null ? null : scopeKey(scope),
    scope === null ? null : () => request('memory.list', { scope }),
  )
}

/** Reads a single entry by scope and ID via `memory.get`; returns null when absent. */
export function useMemoryEntry(
  scope: MemoryScope | null,
  id: string | null,
): MemoryRead<{ entry: MemoryEntry | null }> {
  const { request } = useHostScope()
  return useMemoryRead(
    scope === null || id === null ? null : `get\n${scopeKey(scope)}\n${id}`,
    scope === null || id === null
      ? null
      : async () => ({ entry: await request('memory.get', { scope, id }) }),
  )
}

/** Paged / server-searched memory read returned by `useMemoryQuery`. */
export interface MemoryQueryRead {
  items: MemoryEntry[] | null
  hasMore: boolean
  total?: number
  mode?: 'keyword' | 'semantic'
  loading: boolean
  loadingMore: boolean
  error: string | null
  /** The error is of the next page, the ones before it being up to date. */
  moreFailed: boolean
  loadMore: () => void
  /** Runs what failed again: the next page, else the query from its start. */
  retry: () => void
}

interface QueryState {
  at: string | null
  items: MemoryEntry[] | null
  hasMore: boolean
  total?: number
  mode?: 'keyword' | 'semantic'
  loadingMore: boolean
  error: string | null
  moreFailed: boolean
}

const EMPTY_QUERY_STATE: QueryState = {
  at: null,
  items: null,
  hasMore: false,
  loadingMore: false,
  error: null,
  moreFailed: false,
}

/**
 * Debounced paged query via `memory.query` for external memory layers.
 * Resets to offset 0 when scope, debounced query, host, or memory version changes.
 */
export function useMemoryQuery(
  scope: MemoryScope | null,
  rawQuery: string,
  options?: { enabled?: boolean; limit?: number; debounceMs?: number },
): MemoryQueryRead {
  const { hostId, request } = useHostScope()
  const changes = useMemoryChanges(hostId)
  const enabled = options?.enabled ?? true
  const limit = options?.limit ?? EXTERNAL_MEMORY_PAGE_SIZE
  const debounceMs = options?.debounceMs ?? EXTERNAL_MEMORY_SEARCH_DEBOUNCE_MS
  const trimmed = rawQuery.trim()
  const [debounced, setDebounced] = useState(trimmed)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (trimmed === debounced) return
    const timer = window.setTimeout(() => setDebounced(trimmed), debounceMs)
    return () => window.clearTimeout(timer)
  }, [trimmed, debounced, debounceMs])

  const scopeLayer = scope?.layer ?? null
  const scopeTarget =
    scope?.layer === 'project' ? scope.project : scope?.layer === 'bot' ? scope.botId : null
  const resolvedScope = useCallback((): MemoryScope | null => {
    if (scopeLayer === 'global') return { layer: 'global' }
    if (scopeLayer === 'project' && scopeTarget !== null) {
      return { layer: 'project', project: scopeTarget }
    }
    if (scopeLayer === 'bot' && scopeTarget !== null) {
      return { layer: 'bot', botId: scopeTarget }
    }
    return null
  }, [scopeLayer, scopeTarget])

  const at = !enabled || scope === null ? null : `${hostId ?? ''}\n${scopeKey(scope)}\n${debounced}`
  const [state, setState] = useState<QueryState>(EMPTY_QUERY_STATE)
  const seqRef = useRef(0)
  const moreInFlightRef = useRef(false)

  useEffect(() => {
    const targetScope = resolvedScope()
    if (at === null || targetScope === null) return
    const seq = ++seqRef.current
    moreInFlightRef.current = false
    request('memory.query', {
      scope: targetScope,
      query: debounced || undefined,
      offset: 0,
      limit,
    }).then(
      (page) => {
        if (seqRef.current !== seq) return
        setState({
          at,
          items: page.items,
          hasMore: page.hasMore,
          total: page.total,
          mode: page.mode,
          loadingMore: false,
          error: null,
          moreFailed: false,
        })
      },
      (reason: unknown) => {
        if (seqRef.current !== seq) return
        setState((prev) => ({
          ...EMPTY_QUERY_STATE,
          at,
          items: prev.at === at ? prev.items : null,
          hasMore: prev.at === at ? prev.hasMore : false,
          total: prev.at === at ? prev.total : undefined,
          mode: prev.at === at ? prev.mode : undefined,
          error: memoryErrorText(reason),
        }))
      },
    )
    return () => {
      seqRef.current += 1
    }
  }, [at, changes, attempt, debounced, limit, request, resolvedScope])

  const mine = at !== null && state.at === at
  const currentItems = mine ? state.items : null
  const currentHasMore = mine ? state.hasMore : false

  const loadMore = useCallback(() => {
    const targetScope = resolvedScope()
    if (
      at === null ||
      targetScope === null ||
      !currentHasMore ||
      !currentItems ||
      moreInFlightRef.current
    ) {
      return
    }
    const seq = seqRef.current
    moreInFlightRef.current = true
    setState((prev) =>
      prev.at === at ? { ...prev, loadingMore: true, error: null, moreFailed: false } : prev,
    )
    request('memory.query', {
      scope: targetScope,
      query: debounced || undefined,
      offset: currentItems.length,
      limit,
    }).then(
      (page) => {
        moreInFlightRef.current = false
        if (seqRef.current !== seq) return
        setState((prev) => {
          if (prev.at !== at) return prev
          const existing = prev.items ?? []
          const seen = new Set(existing.map((item) => item.id))
          const merged = [...existing, ...page.items.filter((item) => !seen.has(item.id))]
          return {
            ...prev,
            items: merged,
            hasMore: page.hasMore,
            total: page.total ?? prev.total,
            mode: page.mode ?? prev.mode,
            loadingMore: false,
            error: null,
            moreFailed: false,
          }
        })
      },
      (reason: unknown) => {
        moreInFlightRef.current = false
        if (seqRef.current !== seq) return
        setState((prev) =>
          prev.at === at
            ? { ...prev, loadingMore: false, error: memoryErrorText(reason), moreFailed: true }
            : prev,
        )
      },
    )
  }, [at, currentHasMore, currentItems, debounced, limit, request, resolvedScope])

  const moreFailed = mine && state.moreFailed
  return {
    items: currentItems,
    hasMore: currentHasMore,
    total: mine ? state.total : undefined,
    mode: mine ? state.mode : undefined,
    loading: at !== null && (!mine || (state.items === null && state.error === null)),
    loadingMore: mine ? state.loadingMore : false,
    error: mine ? state.error : null,
    moreFailed,
    loadMore,
    retry: moreFailed ? loadMore : () => setAttempt((n) => n + 1),
  }
}

/** A project whose memory could not be read, and why. */
export interface FailedProjectRead {
  project: MemoryProject
  error: string
}

export interface AllProjectMemories {
  items: ProjectMemoryItem[]
  failed: FailedProjectRead[]
}

/**
 * Entries across the given projects, newest updated first; pass null to read nothing. A project
 * that cannot be read is listed in `failed` and keeps the entries read before.
 */
export function useAllProjectMemories(
  projects: readonly MemoryProject[] | null,
): MemoryRead<AllProjectMemories> {
  const { request } = useHostScope()
  const key =
    projects === null ? null : `all-projects\n${projects.map((project) => project.path).join('\n')}`
  return useMemoryRead(
    key,
    projects === null
      ? null
      : async (previous) => {
          const settled = await Promise.allSettled(
            projects.map(async (project) => {
              const entries = await request('memory.list', {
                scope: { layer: 'project', project: project.path },
              })
              return entries.map((entry): ProjectMemoryItem => ({ project, entry }))
            }),
          )
          const items: ProjectMemoryItem[] = []
          const failed: FailedProjectRead[] = []
          settled.forEach((result, index) => {
            if (result.status === 'fulfilled') {
              items.push(...result.value)
              return
            }
            const project = projects[index]!
            failed.push({ project, error: memoryErrorText(result.reason) })
            items.push(
              ...(previous?.items.filter((item) => item.project.path === project.path) ?? []),
            )
          })
          const first = settled[0]
          if (first?.status === 'rejected' && failed.length === projects.length) throw first.reason
          items.sort(
            (a, b) =>
              b.entry.updatedAt - a.entry.updatedAt ||
              a.entry.id.localeCompare(b.entry.id) ||
              a.project.path.localeCompare(b.project.path),
          )
          return { items, failed }
        },
  )
}

/** What the agents' own memories hold that Kettu's has not imported, read while `on`. */
export function useImportScan(on: boolean): MemoryRead<MemoryImportScan> {
  const { request } = useHostScope()
  return useMemoryRead(on ? 'import' : null, () => request('memory.importScan', undefined))
}

/** Who last wrote an entry: its agent's name, a plugin's, or "You". */
export function useWriter({ source }: MemoryEntry, hostId: string | null): string {
  const { t } = useTranslation('settings')
  const pluginName = usePluginNames(hostId)
  if (source.agentId !== null) return agentName(source.agentId, hostId)
  return pluginName(source.sessionId) ?? t('memory.you')
}

/** A project's name as the window lists the host's projects, else its folder's name. */
export function useProjectName(hostId: string | null, project: string | null): string {
  const name = useProjectsStore((s) =>
    project === null
      ? null
      : (findProjectForPath(s.projects, onHost(hostId, project))?.name ?? null),
  )
  return name ?? (project === null ? '' : basename(project))
}
