// Infinite-scroll sentinel, error retry bar, and quiet end-of-list summary for Marketplace lists.

import type { RefCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/affect/button'
import { DEFAULT_MARKET_BATCH_SIZE } from './infinite-scroll-model'

/** Bottom status and scroll sentinel for Marketplace infinite-scroll lists. */
export function MarketInfiniteFooter({
  shownCount,
  totalCount,
  hasMore,
  loading,
  error,
  sentinelRef,
  onRetry,
  batchSize = DEFAULT_MARKET_BATCH_SIZE,
}: {
  shownCount: number
  totalCount: number
  hasMore: boolean
  loading: boolean
  error: string | null
  sentinelRef: RefCallback<HTMLDivElement>
  onRetry: () => void
  batchSize?: number
}) {
  const { t } = useTranslation('marketplace')
  const showComplete = !hasMore && !loading && !error && shownCount > batchSize

  if (!hasMore && !loading && !error && !showComplete) return null

  return (
    <div className="mx-infinite-wrap">
      {hasMore && !error && (
        <div ref={sentinelRef} className="mx-infinite-sentinel" aria-hidden="true" />
      )}
      {loading && (
        <p className="mx-infinite-status" role="status" aria-live="polite">
          {t('infinite.loadingMore')}
        </p>
      )}
      {error && (
        <div className="mx-pager-error" role="status">
          <span>{t('infinite.loadError')}</span>
          <Button size="sm" variant="secondary" onClick={onRetry}>
            {t('pagination.retry')}
          </Button>
        </div>
      )}
      {showComplete && (
        <p className="mx-infinite-end">
          {t('infinite.allShown', { total: Math.max(totalCount, shownCount) })}
        </p>
      )}
    </div>
  )
}
