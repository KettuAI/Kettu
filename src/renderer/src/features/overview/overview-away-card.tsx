// "While you were away" summary card shown at the top of Overview when returning after an absence.

import { AlertCircleIcon, Cancel01Icon, CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { formatInboxDuration } from '@renderer/features/inbox/time-format'
import type { OverviewAwayCardModel, OverviewAwaySummaryItem } from './overview-model'

export function OverviewAwayCard({
  away,
  returnedAt,
  selectedKey,
  onHandleWaiting,
  onOpenSummary,
  onDismiss,
}: {
  away: OverviewAwayCardModel
  returnedAt: number
  selectedKey: string | null
  onHandleWaiting: () => void
  onOpenSummary: (item: OverviewAwaySummaryItem) => void
  onDismiss: () => void
}) {
  const { t, i18n } = useTranslation('overview')
  const awayMs = Math.max(60_000, returnedAt - away.since)
  const duration = formatInboxDuration(awayMs, i18n.language)

  return (
    <section
      className="k-ov-away"
      aria-label={t('overview.away.title')}
      data-kettu-region="overview-away"
    >
      <header className="k-ov-away__head">
        <b>{t('overview.away.title')}</b>
        <small>{t('overview.away.duration', { duration })}</small>
        <button type="button" onClick={onDismiss}>
          <span>{t('overview.away.dismiss')}</span>
          <Icon icon={Cancel01Icon} size={13} stroke={2} />
        </button>
      </header>

      {away.waitingCount > 0 && (
        <button type="button" className="k-ov-away-row" onClick={onHandleWaiting}>
          <span className="k-ov-away-row__icon" data-s="wait" aria-hidden="true">
            <Icon icon={AlertCircleIcon} size={16} stroke={1.9} />
          </span>
          <span className="k-ov-away-row__main">
            <b>{t('overview.away.waitingCount', { count: away.waitingCount })}</b>
            {away.waitingPreview && <small dir="auto">{away.waitingPreview}</small>}
          </span>
          <em data-main="">{t('overview.away.handleOneByOne')}</em>
        </button>
      )}

      {away.summaries.map((item) => (
        <button
          key={item.id}
          type="button"
          className="k-ov-away-row"
          aria-current={item.itemKey && selectedKey === item.itemKey ? 'true' : undefined}
          onClick={() => onOpenSummary(item)}
        >
          <span className="k-ov-away-row__icon" data-s="done" aria-hidden="true">
            <Icon icon={CheckmarkCircle02Icon} size={16} stroke={1.9} />
          </span>
          <span className="k-ov-away-row__main">
            <b dir="auto">{item.title}</b>
            <small dir="auto">{item.detail}</small>
          </span>
          {item.unread && <i className="k-ov-dot" aria-label={t('inbox.status.unread')} />}
          <em>{t('overview.away.readSummary')}</em>
        </button>
      ))}
    </section>
  )
}
