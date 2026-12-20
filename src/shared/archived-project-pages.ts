// Cursor-paginated loader and state controller for expanded archived project cards in
// Settings > Archived. Preserves nextCursor across multi-page batches so projects with more than
// ARCHIVED_PROJECT_MAX_PAGES * ARCHIVED_PROJECT_PAGE_SIZE archived sessions can load subsequent
// pages on demand without silent truncation, duplicate entries, or stale-response races.

import type { ArchivedSessionItem, ArchivedSessionsPage, HostParams } from './agent-host'

/** Page size when expanding an archived project card on capable hosts. */
export const ARCHIVED_PROJECT_PAGE_SIZE = 200

/** Maximum pages fetched per batch for a single expanded archived project card. */
export const ARCHIVED_PROJECT_MAX_PAGES = 10

export type ArchivedProjectLoadResult =
  | {
      status: 'loaded'
      items: ArchivedSessionItem[]
      nextCursor: string | null
      hasMore: boolean
      total: number | null
    }
  | { status: 'error'; error: string }
  | { status: 'cancelled' }

export interface ArchivedProjectLoadedState {
  items: ArchivedSessionItem[]
  nextCursor: string | null
  hasMore: boolean
  total: number | null
}

export type ArchivedProjectErrorKind = 'initial' | 'more'

export interface ArchivedProjectError {
  kind: ArchivedProjectErrorKind
  message: string
}

export interface LoadArchivedProjectItemsOptions {
  projectPath: string
  fetchPage: (params: HostParams<'sessions.listArchived'>) => Promise<ArchivedSessionsPage>
  cancelled: () => boolean
  formatError: (error: unknown) => string
  cursor?: string | null
  pageSize?: number
  maxPages?: number
}

function normalizeCursor(cursor: string | null | undefined): string | null {
  return typeof cursor === 'string' && cursor.length > 0 ? cursor : null
}

/**
 * Fetches up to `maxPages` cursor-paginated pages of archived sessions for `projectPath`,
 * starting at `cursor` when provided. Retains `nextCursor` and `hasMore` when additional pages
 * remain on the host instead of silently truncating at `maxPages`.
 */
export async function loadArchivedProjectItems(
  options: LoadArchivedProjectItemsOptions,
): Promise<ArchivedProjectLoadResult> {
  const {
    projectPath,
    fetchPage,
    cancelled,
    formatError,
    pageSize = ARCHIVED_PROJECT_PAGE_SIZE,
    maxPages = ARCHIVED_PROJECT_MAX_PAGES,
  } = options
  const pageLimit = Math.max(1, Math.floor(maxPages))
  try {
    const collected: ArchivedSessionItem[] = []
    const seen = new Set<string>()
    let cursor = normalizeCursor(options.cursor)
    const seenCursors = new Set<string>(cursor !== null ? [cursor] : [])
    let total: number | null = null

    for (let pageIndex = 0; pageIndex < pageLimit; pageIndex++) {
      if (cancelled()) return { status: 'cancelled' }
      const page: ArchivedSessionsPage = await fetchPage({
        projectPath,
        limit: pageSize,
        ...(cursor !== null ? { cursor } : {}),
      })
      if (cancelled()) return { status: 'cancelled' }
      if (typeof page.total === 'number' && Number.isFinite(page.total) && page.total >= 0) {
        total = page.total
      }
      for (const item of page.items) {
        if (!seen.has(item.summary.id)) {
          seen.add(item.summary.id)
          collected.push(item)
        }
      }
      const next = normalizeCursor(page.nextCursor)
      if (next === null || seenCursors.has(next)) {
        cursor = null
        break
      }
      seenCursors.add(next)
      cursor = next
    }
    if (cancelled()) return { status: 'cancelled' }
    return {
      status: 'loaded',
      items: collected,
      nextCursor: cursor,
      hasMore: cursor !== null,
      total,
    }
  } catch (error) {
    if (cancelled()) return { status: 'cancelled' }
    return { status: 'error', error: formatError(error) }
  }
}

/**
 * Merges a loaded batch into an archived project's existing state, appending only unseen session
 * ids in server order and updating `nextCursor`, `hasMore`, and `total`.
 */
export function mergeArchivedProjectBatch(
  existing: ArchivedProjectLoadedState | undefined,
  batch: Extract<ArchivedProjectLoadResult, { status: 'loaded' }>,
): ArchivedProjectLoadedState {
  const nextCursor = normalizeCursor(batch.nextCursor)
  if (!existing) {
    const deduped: ArchivedSessionItem[] = []
    const seen = new Set<string>()
    for (const item of batch.items) {
      if (!seen.has(item.summary.id)) {
        seen.add(item.summary.id)
        deduped.push(item)
      }
    }
    return {
      items: deduped,
      nextCursor,
      hasMore: nextCursor !== null,
      total: batch.total,
    }
  }
  const seen = new Set(existing.items.map((item) => item.summary.id))
  const appended: ArchivedSessionItem[] = []
  for (const item of batch.items) {
    if (!seen.has(item.summary.id)) {
      seen.add(item.summary.id)
      appended.push(item)
    }
  }
  return {
    items: appended.length > 0 ? [...existing.items, ...appended] : existing.items,
    nextCursor,
    hasMore: nextCursor !== null,
    total: batch.total ?? existing.total,
  }
}

/** Optimistically removes restored or deleted session ids from a project's loaded snapshot. */
export function pruneArchivedProjectState(
  state: ArchivedProjectLoadedState,
  removedIds: ReadonlySet<string>,
): ArchivedProjectLoadedState {
  if (removedIds.size === 0 || state.items.length === 0) return state
  const kept = state.items.filter((item) => !removedIds.has(item.summary.id))
  const removedCount = state.items.length - kept.length
  if (removedCount === 0) return state
  return {
    ...state,
    items: kept,
    total: state.total !== null ? Math.max(kept.length, state.total - removedCount) : null,
  }
}

export interface ResolveArchivedProjectSessionCountInput {
  displayedCount: number
  activeOwnTopLevelCount: number
  statsTopLevelCount: number | null
  loadedItemCount: number | null
  loadedTotal: number | null
  hasMore: boolean
}

/**
 * Computes the accurate top-level session count for an archived project card across pre-expand,
 * partially-loaded (`hasMore === true`), and fully-loaded states.
 */
export function resolveArchivedProjectSessionCount(
  input: ResolveArchivedProjectSessionCountInput,
): number {
  const {
    displayedCount,
    activeOwnTopLevelCount,
    statsTopLevelCount,
    loadedItemCount,
    loadedTotal,
    hasMore,
  } = input
  if (loadedItemCount === null) {
    return statsTopLevelCount !== null
      ? activeOwnTopLevelCount + statsTopLevelCount
      : displayedCount
  }
  if (!hasMore) {
    return displayedCount
  }
  if (statsTopLevelCount !== null) {
    const statsEstimate = activeOwnTopLevelCount + statsTopLevelCount
    if (statsEstimate > displayedCount) return statsEstimate
  }
  if (loadedTotal !== null) {
    const remaining = Math.max(0, loadedTotal - loadedItemCount)
    return Math.max(displayedCount, displayedCount + remaining)
  }
  return displayedCount
}

export interface ArchivedProjectPaginationSnapshot {
  hostId: string | null
  loadedByProject: ReadonlyMap<string, ArchivedProjectLoadedState>
  errors: ReadonlyMap<string, ArchivedProjectError>
  loadingMore: ReadonlySet<string>
  retryCounts: ReadonlyMap<string, number>
  settledKeys: ReadonlyMap<string, string>
}

export interface ArchivedProjectPaginationSyncInput {
  hostId: string | null
  hostKey: string
  supportsLazy: boolean
  away: boolean
  statsVersion: number
  expandedProjects: ReadonlySet<string>
}

export interface ArchivedProjectPagination {
  getState(): ArchivedProjectPaginationSnapshot
  subscribe(listener: () => void): () => void
  /** Reconciles host switches, reconnects, expanded cards, and statsVersion refreshes. */
  sync(input: ArchivedProjectPaginationSyncInput): void
  /** Loads the next batch of archived sessions for an expanded project using its saved nextCursor. */
  loadMore(path: string): void
  /** Retries an initial load error (from page 1) or a load-more error (from nextCursor). */
  retry(path: string): void
  /** Optimistically removes restored or deleted session ids from every loaded project cache. */
  pruneIds(removedIds: readonly string[]): void
  /** Cancels all in-flight project requests without dropping subscribers. */
  cancel(): void
}

export interface CreateArchivedProjectPaginationOptions {
  initialHostId: string | null
  fetchPage: (
    hostId: string | null,
    params: HostParams<'sessions.listArchived'>,
  ) => Promise<ArchivedSessionsPage>
  formatError: (error: unknown) => string
  pageSize?: number
  maxPages?: number
}

interface InFlightRequest {
  kind: 'initial' | 'more'
  key: string
  token: number
}

function emptySnapshot(hostId: string | null): ArchivedProjectPaginationSnapshot {
  return {
    hostId,
    loadedByProject: new Map(),
    errors: new Map(),
    loadingMore: new Set(),
    retryCounts: new Map(),
    settledKeys: new Map(),
  }
}

export function buildArchivedProjectDesiredKey(
  hostKey: string,
  statsVersion: number,
  retryCount: number,
): string {
  return `${hostKey}\0${statsVersion}\0${retryCount}`
}

/** Creates an isolated pagination controller for expanded archived project cards. */
export function createArchivedProjectPagination(
  options: CreateArchivedProjectPaginationOptions,
): ArchivedProjectPagination {
  const {
    fetchPage,
    formatError,
    pageSize = ARCHIVED_PROJECT_PAGE_SIZE,
    maxPages = ARCHIVED_PROJECT_MAX_PAGES,
  } = options
  let snapshot = emptySnapshot(options.initialHostId)
  let lastSync: ArchivedProjectPaginationSyncInput | null = null
  const inFlight = new Map<string, InFlightRequest>()
  let nextToken = 1
  const listeners = new Set<() => void>()

  const setState = (next: ArchivedProjectPaginationSnapshot): void => {
    if (next === snapshot) return
    snapshot = next
    for (const listener of listeners) listener()
  }

  const startInitialLoad = (hostId: string | null, path: string, desiredKey: string): void => {
    const token = nextToken++
    inFlight.set(path, { kind: 'initial', key: desiredKey, token })
    const isStale = (): boolean => {
      const current = inFlight.get(path)
      return !current || current.token !== token
    }
    void loadArchivedProjectItems({
      projectPath: path,
      fetchPage: (params) => fetchPage(hostId, params),
      cancelled: isStale,
      formatError,
      pageSize,
      maxPages,
    }).then((result) => {
      if (isStale()) return
      inFlight.delete(path)
      if (result.status === 'cancelled') return

      let nextSettled = snapshot.settledKeys
      if (nextSettled.get(path) !== desiredKey) {
        const copy = new Map(nextSettled)
        copy.set(path, desiredKey)
        nextSettled = copy
      }

      let nextLoadingMore = snapshot.loadingMore
      if (nextLoadingMore.has(path)) {
        const copy = new Set(nextLoadingMore)
        copy.delete(path)
        nextLoadingMore = copy
      }

      if (result.status === 'loaded') {
        const nextLoaded = new Map(snapshot.loadedByProject)
        nextLoaded.set(path, mergeArchivedProjectBatch(undefined, result))
        let nextErrors = snapshot.errors
        if (nextErrors.has(path)) {
          const copy = new Map(nextErrors)
          copy.delete(path)
          nextErrors = copy
        }
        setState({
          ...snapshot,
          loadedByProject: nextLoaded,
          errors: nextErrors,
          loadingMore: nextLoadingMore,
          settledKeys: nextSettled,
        })
      } else {
        const nextErrors = new Map(snapshot.errors)
        nextErrors.set(path, { kind: 'initial', message: result.error })
        setState({
          ...snapshot,
          errors: nextErrors,
          loadingMore: nextLoadingMore,
          settledKeys: nextSettled,
        })
      }
    })
  }

  const loadMore = (path: string): void => {
    const syncState = lastSync
    if (!syncState || !syncState.supportsLazy || syncState.away) return
    if (snapshot.hostId !== syncState.hostId) return
    if (!syncState.expandedProjects.has(path)) return
    const loaded = snapshot.loadedByProject.get(path)
    if (!loaded || loaded.nextCursor === null) return
    const retryCount = snapshot.retryCounts.get(path) ?? 0
    const desiredKey = buildArchivedProjectDesiredKey(
      syncState.hostKey,
      syncState.statsVersion,
      retryCount,
    )
    if (snapshot.settledKeys.get(path) !== desiredKey) return
    if (inFlight.has(path)) return

    const token = nextToken++
    inFlight.set(path, { kind: 'more', key: desiredKey, token })
    const isStale = (): boolean => {
      const current = inFlight.get(path)
      return !current || current.token !== token
    }

    const nextLoadingMore = new Set(snapshot.loadingMore)
    nextLoadingMore.add(path)
    let nextErrors = snapshot.errors
    if (nextErrors.has(path)) {
      const copy = new Map(nextErrors)
      copy.delete(path)
      nextErrors = copy
    }
    setState({
      ...snapshot,
      errors: nextErrors,
      loadingMore: nextLoadingMore,
    })

    const targetHostId = syncState.hostId
    const cursor = loaded.nextCursor
    void loadArchivedProjectItems({
      projectPath: path,
      cursor,
      fetchPage: (params) => fetchPage(targetHostId, params),
      cancelled: isStale,
      formatError,
      pageSize,
      maxPages,
    }).then((result) => {
      if (isStale()) return
      inFlight.delete(path)

      let clearedLoadingMore = snapshot.loadingMore
      if (clearedLoadingMore.has(path)) {
        const copy = new Set(clearedLoadingMore)
        copy.delete(path)
        clearedLoadingMore = copy
      }

      if (result.status === 'cancelled') {
        if (clearedLoadingMore !== snapshot.loadingMore) {
          setState({ ...snapshot, loadingMore: clearedLoadingMore })
        }
        return
      }

      if (result.status === 'loaded') {
        const currentLoaded = snapshot.loadedByProject.get(path)
        const nextLoaded = new Map(snapshot.loadedByProject)
        nextLoaded.set(path, mergeArchivedProjectBatch(currentLoaded, result))
        let clearedErrors = snapshot.errors
        if (clearedErrors.has(path)) {
          const copy = new Map(clearedErrors)
          copy.delete(path)
          clearedErrors = copy
        }
        setState({
          ...snapshot,
          loadedByProject: nextLoaded,
          errors: clearedErrors,
          loadingMore: clearedLoadingMore,
        })
      } else {
        const updatedErrors = new Map(snapshot.errors)
        updatedErrors.set(path, { kind: 'more', message: result.error })
        setState({
          ...snapshot,
          errors: updatedErrors,
          loadingMore: clearedLoadingMore,
        })
      }
    })
  }

  const sync = (input: ArchivedProjectPaginationSyncInput): void => {
    const prevSync = lastSync
    const hostChanged = snapshot.hostId !== input.hostId
    lastSync = {
      ...input,
      expandedProjects: new Set(input.expandedProjects),
    }

    let next = snapshot
    if (hostChanged) {
      inFlight.clear()
      next = emptySnapshot(input.hostId)
    }

    // Clear stale errors once an offline host reconnects so expanded cards retry initial loads
    // while keeping already-loaded partial cards ready for Load more.
    if (!hostChanged && prevSync?.away && !input.away && next.errors.size > 0) {
      let nextSettled = next.settledKeys
      let settledCopied = false
      for (const [path, err] of next.errors) {
        if (err.kind === 'initial' && nextSettled.has(path)) {
          if (!settledCopied) {
            nextSettled = new Map(nextSettled)
            settledCopied = true
          }
          ;(nextSettled as Map<string, string>).delete(path)
        }
      }
      next = {
        ...next,
        errors: new Map(),
        settledKeys: nextSettled,
      }
    }

    // Clear errors on collapsed cards; clear settledKey too when the collapsed error was initial
    // so re-expanding retries immediately, while preserving loaded data after a load-more error.
    if (next.errors.size > 0) {
      let nextErrors = next.errors
      let errorsCopied = false
      let nextSettled = next.settledKeys
      let settledCopied = false
      for (const [path, err] of next.errors) {
        if (!input.expandedProjects.has(path)) {
          if (!errorsCopied) {
            nextErrors = new Map(nextErrors)
            errorsCopied = true
          }
          ;(nextErrors as Map<string, ArchivedProjectError>).delete(path)
          if (err.kind === 'initial' && nextSettled.has(path)) {
            if (!settledCopied) {
              nextSettled = new Map(nextSettled)
              settledCopied = true
            }
            ;(nextSettled as Map<string, string>).delete(path)
          }
        }
      }
      if (errorsCopied || settledCopied) {
        next = {
          ...next,
          errors: nextErrors,
          settledKeys: nextSettled,
        }
      }
    }

    if (!input.supportsLazy || input.away) {
      inFlight.clear()
      if (next.loadingMore.size > 0) {
        next = { ...next, loadingMore: new Set() }
      }
      setState(next)
      return
    }

    // Cancel in-flight loads for collapsed cards or superseded keys (statsVersion / retryCount).
    let nextLoadingMore = next.loadingMore
    let loadingMoreCopied = false
    for (const [path, active] of inFlight) {
      const retryCount = next.retryCounts.get(path) ?? 0
      const desiredKey = buildArchivedProjectDesiredKey(
        input.hostKey,
        input.statsVersion,
        retryCount,
      )
      if (!input.expandedProjects.has(path) || active.key !== desiredKey) {
        inFlight.delete(path)
        if (nextLoadingMore.has(path)) {
          if (!loadingMoreCopied) {
            nextLoadingMore = new Set(nextLoadingMore)
            loadingMoreCopied = true
          }
          ;(nextLoadingMore as Set<string>).delete(path)
        }
      }
    }

    if (loadingMoreCopied) {
      next = {
        ...next,
        loadingMore: nextLoadingMore,
      }
    }

    setState(next)

    for (const path of input.expandedProjects) {
      const retryCount = snapshot.retryCounts.get(path) ?? 0
      const desiredKey = buildArchivedProjectDesiredKey(
        input.hostKey,
        input.statsVersion,
        retryCount,
      )
      if (snapshot.settledKeys.get(path) === desiredKey) continue
      const active = inFlight.get(path)
      if (active && active.kind === 'initial' && active.key === desiredKey) continue
      startInitialLoad(input.hostId, path, desiredKey)
    }
  }

  const retry = (path: string): void => {
    const syncState = lastSync
    if (!syncState || !syncState.supportsLazy || syncState.away) return
    if (snapshot.hostId !== syncState.hostId) return

    const existingError = snapshot.errors.get(path)
    if (existingError?.kind === 'more') {
      loadMore(path)
      return
    }

    const nextRetry = (snapshot.retryCounts.get(path) ?? 0) + 1
    inFlight.delete(path)

    const nextRetries = new Map(snapshot.retryCounts)
    nextRetries.set(path, nextRetry)

    let nextErrors = snapshot.errors
    if (nextErrors.has(path)) {
      const copy = new Map(nextErrors)
      copy.delete(path)
      nextErrors = copy
    }

    let nextLoadingMore = snapshot.loadingMore
    if (nextLoadingMore.has(path)) {
      const copy = new Set(nextLoadingMore)
      copy.delete(path)
      nextLoadingMore = copy
    }

    setState({
      ...snapshot,
      errors: nextErrors,
      loadingMore: nextLoadingMore,
      retryCounts: nextRetries,
    })

    if (syncState.expandedProjects.has(path)) {
      const desiredKey = buildArchivedProjectDesiredKey(
        syncState.hostKey,
        syncState.statsVersion,
        nextRetry,
      )
      startInitialLoad(syncState.hostId, path, desiredKey)
    }
  }

  const pruneIds = (removedIds: readonly string[]): void => {
    if (removedIds.length === 0 || snapshot.loadedByProject.size === 0) return
    const drop = new Set(removedIds)
    let changed = false
    const nextLoaded = new Map<string, ArchivedProjectLoadedState>()
    for (const [path, state] of snapshot.loadedByProject) {
      const pruned = pruneArchivedProjectState(state, drop)
      if (pruned !== state) changed = true
      nextLoaded.set(path, pruned)
    }
    if (changed) {
      setState({ ...snapshot, loadedByProject: nextLoaded })
    }
  }

  const cancel = (): void => {
    inFlight.clear()
    if (snapshot.loadingMore.size > 0) {
      setState({ ...snapshot, loadingMore: new Set() })
    }
  }

  return {
    getState: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    sync,
    loadMore,
    retry,
    pruneIds,
    cancel,
  }
}
