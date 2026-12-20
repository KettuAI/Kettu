// Standard numbered pagination bar for Marketplace Discover kind pages.

import { ArrowLeft01Icon, ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { buildPaginationTokens } from './pagination-model'

/** Standard Marketplace numbered pagination bar with total count and prev/next controls. */
export function MarketPagination({
  page,
  totalPages,
  totalCount,
  totalIsOpen,
  hasMorePages,
  rangeStart,
  rangeEnd,
  loading,
  error,
  onPageChange,
  onRetry,
}: {
  page: number
  totalPages: number
  totalCount: number
  totalIsOpen: boolean
  hasMorePages: boolean
  rangeStart: number
  rangeEnd: number
  loading: boolean
  error: string | null
  onPageChange: (page: number) => void
  onRetry: () => void
}) {
  const { t } = useTranslation('marketplace')
  const showOpenNext = totalIsOpen && hasMorePages
  const showControls = totalPages > 1 || showOpenNext
  if (!showControls && !error) return null

  const tokens = buildPaginationTokens(Math.min(page, totalPages), totalPages)
  const canPrev = page > 1 && !loading
  const canNext = (showOpenNext ? true : page < totalPages) && !loading

  const summary =
    rangeStart > 0 && rangeEnd >= rangeStart
      ? t(totalIsOpen ? 'pagination.summaryOpen' : 'pagination.summary', {
          start: rangeStart,
          end: rangeEnd,
          total: totalCount,
        })
      : t(totalIsOpen ? 'pagination.totalOpen' : 'pagination.total', {
          total: totalCount,
        })

  return (
    <div className="mx-pager-wrap">
      {error && (
        <div className="mx-pager-error" role="status">
          <span>{t('pagination.loadError')}</span>
          <Button size="sm" variant="secondary" onClick={onRetry}>
            {t('pagination.retry')}
          </Button>
        </div>
      )}
      {showControls && (
        <nav className="mx-pager" aria-label={t('pagination.nav')} aria-busy={loading || undefined}>
          <span className="mx-pager__meta">{summary}</span>
          <div className="mx-pager__controls">
            <button
              type="button"
              className="mx-pager__btn mx-pager__btn--nav"
              disabled={!canPrev}
              aria-label={t('pagination.previous')}
              onClick={() => onPageChange(page - 1)}
            >
              <Icon icon={ArrowLeft01Icon} size={14} />
            </button>
            {tokens.map((token) =>
              typeof token === 'number' ? (
                <button
                  key={token}
                  type="button"
                  className="mx-pager__btn"
                  aria-label={t('pagination.pageLabel', { page: token })}
                  aria-current={token === page ? 'page' : undefined}
                  disabled={loading && token !== page}
                  onClick={() => onPageChange(token)}
                >
                  {token}
                </button>
              ) : (
                <span key={token} className="mx-pager__dots" aria-hidden="true">
                  …
                </span>
              ),
            )}
            {showOpenNext && (
              <span className="mx-pager__dots" aria-hidden="true">
                …
              </span>
            )}
            <button
              type="button"
              className="mx-pager__btn mx-pager__btn--nav"
              disabled={!canNext}
              aria-label={t('pagination.next')}
              onClick={() => onPageChange(page + 1)}
            >
              <Icon icon={ArrowRight01Icon} size={14} />
            </button>
          </div>
        </nav>
      )}
    </div>
  )
}
