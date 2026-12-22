import { FilterIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { formatSidebarFilterBarText } from '@shared/sidebar-view'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { clearSessionStatusFilters, useViewStore } from '@renderer/stores/view'

/**
 * 26px active status filter summary bar rendered directly beneath the Projects header (or above
 * host sections in Classic multi-host view) while any status filter is enabled.
 */
export function SidebarFilterBar({ className }: { className?: string }) {
  const { t } = useTranslation('sidebar')
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)
  const summary = formatSidebarFilterBarText(sessionStatusFilters, {
    names: {
      running: t('view.filters.running'),
      waiting: t('view.filters.waiting'),
      unread: t('view.filters.unread'),
    },
    separator: t('view.filterSeparator'),
    format: (joined) => t('view.filterBar', { filters: joined }),
  })
  if (!summary) return null

  return (
    <div role="status" data-sidebar-filter-bar="" className={cn('kettu-filter-bar', className)}>
      <Glyph icon={FilterIcon} size={12.5} className="kettu-filter-bar__icon" />
      <span className="kettu-filter-bar__text" title={summary}>
        {summary}
      </span>
      <button type="button" onClick={clearSessionStatusFilters} className="kettu-filter-bar__clear">
        {t('view.clear')}
      </button>
    </div>
  )
}
