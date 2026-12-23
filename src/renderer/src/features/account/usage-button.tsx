import { useEffect } from 'react'
import { PieChartIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { costText } from '@renderer/features/sidebar/usage-row'
import { dayOf } from '@renderer/features/usage/model'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { tokens } from '@renderer/lib/format'
import { barTipOffset } from '@renderer/lib/ui-scale'
import { useNow } from '@renderer/lib/use-now'
import { loadToday, useUsageStore } from '@renderer/stores/usage'
import { openUsage } from '@renderer/stores/view'

/** The way to Usage in the plan ring's place, with today's tokens and cost on hover. */
export function UsageButton({
  placement,
  tabIndex,
}: {
  placement: 'footer' | 'activity-bar'
  tabIndex?: number
}) {
  const { t } = useTranslation('usage')
  const inBar = placement === 'activity-bar'
  const tokenUnit = useTokenUnit()
  const today = useUsageStore((s) => s.today)
  const cost = costText(useUsageStore((s) => s.todayCost))
  const day = dayOf(useNow())
  // A new day starts from nothing, whether or not a turn ends to say so.
  useEffect(() => void loadToday(), [day])
  const lines = [
    ...(today === null ? [] : [t('nav.today', { tokens: tokens(today, tokenUnit) })]),
    ...(cost ? [t('nav.todayCost', { cost })] : []),
  ]
  return (
    <Tooltip>
      <TooltipTrigger
        delay={inBar ? 500 : 350}
        render={
          <button
            type="button"
            data-ab-item={inBar ? 'planRing' : undefined}
            tabIndex={tabIndex}
            aria-label={[t('nav.usage'), ...lines].join('. ')}
            onClick={openUsage}
            className={inBar ? 'kettu-ab-btn' : 'ui-as-icon-btn ui-as-user-action'}
          />
        }
      >
        <Icon icon={PieChartIcon} size={inBar ? 20 : 16} stroke={inBar ? 1.65 : undefined} />
      </TooltipTrigger>
      <TooltipContent
        side={inBar ? 'right' : 'top'}
        sideOffset={inBar ? barTipOffset : undefined}
        className="flex-col items-start gap-0.5"
      >
        {(lines.length > 0 ? lines : [t('nav.usage')]).map((line) => (
          <span key={line}>{line}</span>
        ))}
      </TooltipContent>
    </Tooltip>
  )
}
