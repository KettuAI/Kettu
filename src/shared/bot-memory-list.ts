// Pure pagination, count, and search routing helpers for Bot memory lists across builtin and external backends.

/**
 * Whether searching the Bot memory panel must run via host `memory.query` instead of filtering the
 * currently loaded page locally. External backends always query remotely; builtin backends also
 * query the host whenever additional entries exist beyond the loaded page (e.g. > 30 entries).
 */
export function shouldUseRemoteBotMemorySearch(params: {
  canAccessHost: boolean
  isReady: boolean
  isExternal: boolean
  hasMore: boolean
  loadedCount: number
  total?: number
}): boolean {
  if (!params.canAccessHost || !params.isReady) return false
  if (params.isExternal) return true
  return params.hasMore || (params.total !== undefined && params.loadedCount < params.total)
}

/**
 * Resolves the total entry count displayed in the Bot memory list header, preferring the backend's
 * reported total (for both builtin and external paginated queries) over the current page length.
 */
export function resolveBotMemoryTotalCount(params: {
  total?: number
  loadedCount: number
}): number {
  return params.total ?? params.loadedCount
}

/**
 * Whether the "Load more" pagination button should be shown for either the full list or an active
 * remote search result, for both builtin and external backends.
 */
export function shouldShowBotMemoryLoadMore(params: {
  canAccessHost: boolean
  isReady: boolean
  hasQuery: boolean
  useRemoteSearch: boolean
  searching: boolean
  listHasMore: boolean
  searchHasMore: boolean
}): boolean {
  if (!params.canAccessHost || !params.isReady || params.searching) return false
  if (params.hasQuery) {
    return params.useRemoteSearch && params.searchHasMore
  }
  return params.listHasMore
}
