import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { dayOf } from '@renderer/features/usage/model'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { limitLabel, tokens } from '@renderer/lib/format'
import { limitPercent } from '@renderer/lib/plan-limit'
import { accountAgents, tightestAccountOf } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import { usePlanReadings } from '@renderer/stores/agents'
import { useSettingsStore } from '@renderer/stores/settings'
import { loadToday, useUsageStore } from '@renderer/stores/usage'
import { useActiveHostId, useShownHostAgents } from '@renderer/stores/window-host'
import { costText } from './usage-row'

/**
 * Returns the concise live value shown at the end of the Classic Usage row (today's tokens,
 * estimated cost, or tightest plan limit) so the Activity bar Usage tooltip displays the exact
 * same signal.
 */
export function useUsageTooltipText(): string | null {
  const { t } = useTranslation(['sidebar', 'usage'])
  const mode = useSettingsStore((s) => s.settings.usage.sidebar)
  const tokenUnit = useTokenUnit()
  const view = useLimitView()
  const activeHost = useActiveHostId()
  const shownAgents = useShownHostAgents()
  const readings = usePlanReadings()
  const today = useUsageStore((s) => (mode === 'today' ? s.today : 0))
  const cost = useUsageStore((s) => (mode === 'cost' ? s.todayCost : null))
  const now = useNow()
  const day = dayOf(now)

  useEffect(() => {
    if (mode === 'today' || mode === 'cost') void loadToday()
  }, [mode, day])

  if (mode === 'off') return null
  if (mode === 'today') {
    if (!today) return null
    return t('sidebar:activityBar.signals.usageToday', { value: tokens(today, tokenUnit) })
  }
  if (mode === 'cost') {
    const formatted = costText(cost)
    if (!formatted) return null
    return t('sidebar:activityBar.signals.usageToday', { value: formatted })
  }
  const accounts = accountAgents(shownAgents, readings)
  const tightest = tightestAccountOf(accounts, now, activeHost)
  if (!tightest) return null
  const {
    account: { name },
    limit,
  } = tightest
  const percent = `${limitPercent(limit, view) ?? 0}%`
  return t(view === 'left' ? 'usage:nav.limitLeft' : 'usage:nav.limit', {
    agent: name,
    limit: limitLabel(limit),
    percent,
  })
}
