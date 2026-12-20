// Pagination token builder and cursor-buffering hook for Marketplace Discover kind pages.

import { useEffect, useRef, useState, type RefObject } from 'react'
import { useHostScope } from '@renderer/stores/host-scope'
import { communityScopeKey, type CommunityScope } from '@renderer/stores/marketplace'

export type PaginationToken = number | 'ellipsis-left' | 'ellipsis-right'

/**
 * Builds a compact, fixed-budget (at most 7 slots) sequence of page numbers and ellipses.
 */
export function buildPaginationTokens(currentPage: number, totalPages: number): PaginationToken[] {
  const safeTotal = Math.max(1, Math.floor(totalPages))
  const safeCurrent = Math.min(Math.max(1, Math.floor(currentPage)), safeTotal)
  if (safeTotal <= 7) {
    return Array.from({ length: safeTotal }, (_, idx) => idx + 1)
  }
  if (safeCurrent <= 4) {
    return [1, 2, 3, 4, 5, 'ellipsis-right', safeTotal]
  }
  if (safeCurrent >= safeTotal - 3) {
    return [
      1,
      'ellipsis-left',
      safeTotal - 4,
      safeTotal - 3,
      safeTotal - 2,
      safeTotal - 1,
      safeTotal,
    ]
  }
  return [
    1,
    'ellipsis-left',
    safeCurrent - 1,
    safeCurrent,
    safeCurrent + 1,
    'ellipsis-right',
    safeTotal,
  ]
}

export interface MarketPaginationState<T> {
  page: number
  totalPages: number
  totalCount: number
  totalIsOpen: boolean
  hasMorePages: boolean
  shown: readonly T[]
  rangeStart: number
  rangeEnd: number
  isLastPage: boolean
  pageLoading: boolean
  pendingSlots: number
  moreError: string | null
  goToPage: (nextPage: number) => void
  retryLoad: () => void
}

/**
 * Paginates a Discover kind list and automatically fetches further cursor pages whenever
 * the selected page extends past the buffered server slice.
 */
export function useMarketPagination<T>({
  scopeKey,
  entries,
  totalCount,
  totalIsOpen,
  hasMorePages,
  loadingMore,
  moreError,
  pageSize,
  localCount,
  loadedCommunityCount,
  communityScope,
  sectionRef,
}: {
  scopeKey: string
  entries: readonly T[]
  totalCount: number
  totalIsOpen: boolean
  hasMorePages: boolean
  loadingMore: boolean
  moreError: string | null
  pageSize: number
  localCount: number
  loadedCommunityCount: number
  communityScope: CommunityScope
  sectionRef: RefObject<HTMLElement | null>
}): MarketPaginationState<T> {
  const { useMarketplaceStore } = useHostScope()
  const [state, setState] = useState<{ key: string; page: number }>({
    key: scopeKey,
    page: 1,
  })
  const scopeRef = useRef(communityScope)
  const communityKey = communityScopeKey(communityScope)
  useEffect(() => {
    scopeRef.current = communityScope
  }, [communityKey, communityScope])

  const knownTotal = Math.max(totalCount, entries.length)
  const totalPages = Math.max(1, Math.ceil(knownTotal / pageSize))
  const maxNavigablePage = totalIsOpen && hasMorePages ? totalPages + 1 : totalPages
  const rawPage = state.key === scopeKey ? state.page : 1
  const page = Math.min(Math.max(1, rawPage), maxNavigablePage)

  const start = (page - 1) * pageSize
  const end = start + pageSize
  const shown = entries.slice(start, end)
  const needsMore = entries.length < end && hasMorePages
  const pageLoading = loadingMore || (needsMore && !moreError)

  useEffect(() => {
    if (!needsMore || moreError) return
    const neededCommunity = Math.max(loadedCommunityCount + 1, end - localCount)
    void useMarketplaceStore.getState().ensureCommunityCount(scopeRef.current, neededCommunity)
  }, [
    needsMore,
    moreError,
    loadedCommunityCount,
    end,
    localCount,
    communityKey,
    useMarketplaceStore,
  ])

  const goToPage = (nextPage: number) => {
    const target = Math.min(Math.max(1, Math.floor(nextPage)), maxNavigablePage)
    if (target === page) return
    setState({ key: scopeKey, page: target })
    const el = sectionRef.current
    if (el) {
      const rect = el.getBoundingClientRect()
      if (rect.top < 72) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
    }
  }

  const retryLoad = () => {
    void useMarketplaceStore.getState().loadMoreCommunity(scopeRef.current)
  }

  const expectedOnPage = totalIsOpen
    ? pageSize
    : Math.min(pageSize, Math.max(0, knownTotal - start))
  const pendingSlots = pageLoading ? Math.max(0, expectedOnPage - shown.length) : 0
  const rangeStart = shown.length > 0 ? start + 1 : 0
  const rangeEnd = shown.length > 0 ? start + shown.length : 0
  const isLastPage = !hasMorePages && page >= totalPages

  return {
    page,
    totalPages,
    totalCount: knownTotal,
    totalIsOpen,
    hasMorePages,
    shown,
    rangeStart,
    rangeEnd,
    isLastPage,
    pageLoading,
    pendingSlots,
    moreError,
    goToPage,
    retryLoad,
  }
}
