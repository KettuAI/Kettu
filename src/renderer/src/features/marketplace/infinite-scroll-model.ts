// Infinite-scroll slice and multi-scope cursor-buffering hook for Marketplace lists.

import { useCallback, useEffect, useRef, type RefCallback } from 'react'
import {
  computeMarketInfiniteSlice,
  type MarketInfiniteSliceInput,
  type MarketInfiniteSliceResult,
} from '@shared/marketplace-discover'
import { useHostScope } from '@renderer/stores/host-scope'
import { communityScopeKey, type CommunityScope } from '@renderer/stores/marketplace'
import { useListMemory } from './list-memory'

export { computeMarketInfiniteSlice, type MarketInfiniteSliceInput, type MarketInfiniteSliceResult }

export const DEFAULT_MARKET_BATCH_SIZE = 24

export interface ScopeFetchTarget {
  scope: CommunityScope
  hasMorePages: boolean
  nextCursor: string | null
  loaded: number
  moreError: string | null
}

export interface MarketInfiniteScrollState<T> {
  shown: readonly T[]
  totalCount: number
  totalIsOpen: boolean
  hasMore: boolean
  hasMorePages: boolean
  loadingNext: boolean
  skeletonCount: number
  isComplete: boolean
  moreError: string | null
  sentinelRef: RefCallback<HTMLDivElement>
  loadMore: () => void
  retryLoad: () => void
}

/**
 * Progressively reveals Marketplace list entries in batches of `batchSize` (default 24) via an
 * `IntersectionObserver` anchored to `.k-mkt-scroll` (rootMargin 400px). Remembers `visibleCount`
 * per host, list, and scope key in `useListMemory` so returning from an item page or switching
 * away via the sidebar renders the full previously loaded height on the first layout frame.
 */
export function useMarketInfiniteScroll<T>({
  list,
  scopeKey,
  entries,
  totalCount,
  totalIsOpen,
  hasMorePages,
  needsFullBuffer = false,
  readyCount,
  loadingMore,
  moreError,
  batchSize = DEFAULT_MARKET_BATCH_SIZE,
  localCount,
  loadedCommunityCount,
  scopeTargets = [],
}: {
  list: string
  scopeKey: string
  entries: readonly T[]
  totalCount: number
  totalIsOpen: boolean
  hasMorePages: boolean
  needsFullBuffer?: boolean
  readyCount?: number
  loadingMore: boolean
  moreError: string | null
  batchSize?: number
  localCount: number
  loadedCommunityCount: number
  /** Ordered list of underlying community scopes that back this view (single or aggregated). */
  scopeTargets?: readonly ScopeFetchTarget[]
}): MarketInfiniteScrollState<T> {
  const { useMarketplaceStore } = useHostScope()
  const [state, setState] = useListMemory<{ key: string; visibleCount: number }>(`${list}.loaded`, {
    key: scopeKey,
    visibleCount: batchSize,
  })

  const targetsRef = useRef(scopeTargets)
  useEffect(() => {
    targetsRef.current = scopeTargets
  }, [scopeTargets])

  const visibleCount = state.key === scopeKey ? Math.max(batchSize, state.visibleCount) : batchSize

  const calc = computeMarketInfiniteSlice({
    visibleCount,
    entries,
    totalCount,
    totalIsOpen,
    hasMorePages,
    needsFullBuffer,
    readyCount,
    loadingMore,
    moreError,
    batchSize,
    localCount,
    loadedCommunityCount,
  })

  const targetsSignature = scopeTargets
    .map(
      (target) =>
        `${communityScopeKey(target.scope)}:${target.loaded}:${target.nextCursor ?? ''}:${target.moreError ?? ''}`,
    )
    .join('|')

  // Automatically advance underlying community cursor(s) whenever the requested visible window
  // (or full client-filter/A-Z drain) needs more server entries.
  useEffect(() => {
    if (!calc.needsMoreServer || moreError) return
    const store = useMarketplaceStore.getState()
    const targets = targetsRef.current
    if (targets.length === 0) return

    if (needsFullBuffer) {
      for (const target of targets) {
        if (target.hasMorePages && !target.moreError) {
          void store.ensureCommunityCount(target.scope, Number.POSITIVE_INFINITY)
        }
      }
      return
    }

    // Advance the first underlying scope that still has unread pages. When aggregated sections
    // (such as Appearance: Themes -> Bot avatars -> Cards) are displayed sequentially, this
    // always drains the active tail section first without over-fetching later sections.
    const nextTarget = targets.find((target) => target.hasMorePages && !target.moreError)
    if (!nextTarget) return
    const desired = Math.max(
      nextTarget.loaded + 1,
      nextTarget.loaded + Math.max(1, calc.neededCommunity - loadedCommunityCount),
    )
    void store.ensureCommunityCount(nextTarget.scope, desired)
  }, [
    calc.needsMoreServer,
    calc.neededCommunity,
    needsFullBuffer,
    moreError,
    loadedCommunityCount,
    targetsSignature,
    useMarketplaceStore,
  ])

  const loadMore = useCallback(() => {
    if (calc.loadingNext || moreError || !calc.hasMore) return
    const nextCount = Math.max(visibleCount + batchSize, calc.shown.length + batchSize)
    setState({ key: scopeKey, visibleCount: nextCount })
  }, [
    calc.loadingNext,
    calc.hasMore,
    calc.shown.length,
    moreError,
    visibleCount,
    batchSize,
    scopeKey,
    setState,
  ])

  const loadMoreRef = useRef(loadMore)
  useEffect(() => {
    loadMoreRef.current = loadMore
  }, [loadMore])

  const observerRef = useRef<IntersectionObserver | null>(null)
  const sentinelNodeRef = useRef<HTMLDivElement | null>(null)

  const reconnectObserver = useCallback(() => {
    observerRef.current?.disconnect()
    observerRef.current = null
    const node = sentinelNodeRef.current
    if (!node || typeof IntersectionObserver !== 'function') return
    if (!calc.hasMore || calc.loadingNext || Boolean(moreError)) return
    const root = node.closest('.k-mkt-scroll')
    const observer = new IntersectionObserver(
      (records) => {
        if (records.some((record) => record.isIntersecting)) {
          loadMoreRef.current()
        }
      },
      {
        root: root instanceof Element ? root : null,
        rootMargin: '400px 0px',
      },
    )
    observer.observe(node)
    observerRef.current = observer
  }, [calc.hasMore, calc.loadingNext, moreError])

  useEffect(() => {
    reconnectObserver()
    return () => {
      observerRef.current?.disconnect()
      observerRef.current = null
    }
  }, [reconnectObserver, calc.shown.length, visibleCount, scopeKey])

  const sentinelRef = useCallback<RefCallback<HTMLDivElement>>(
    (node) => {
      sentinelNodeRef.current = node
      reconnectObserver()
    },
    [reconnectObserver],
  )

  const retryLoad = useCallback(() => {
    const store = useMarketplaceStore.getState()
    const failed = targetsRef.current.filter((target) => target.moreError)
    const toRetry =
      failed.length > 0 ? failed : targetsRef.current.filter((target) => target.hasMorePages)
    for (const target of toRetry) {
      void store.loadMoreCommunity(target.scope)
    }
  }, [useMarketplaceStore])

  return {
    shown: calc.shown,
    totalCount: calc.totalCount,
    totalIsOpen,
    hasMore: calc.hasMore,
    hasMorePages,
    loadingNext: calc.loadingNext,
    skeletonCount: calc.skeletonCount,
    isComplete: calc.isComplete,
    moreError,
    sentinelRef,
    loadMore,
    retryLoad,
  }
}
