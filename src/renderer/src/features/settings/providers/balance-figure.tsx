// A provider's balance in a settings list, with when it was read under it.

import { useTranslation } from 'react-i18next'
import { formatProviderBalance, isProviderKeyQuota } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import { longAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { useBalanceAge } from './balance-age'

export function BalanceFigure({
  provider,
  muted = false,
}: {
  provider: ModelProvider
  muted?: boolean
}) {
  const { t } = useTranslation('settings')
  const now = useNow()
  const age = useBalanceAge(provider.balance)
  const { balance } = provider
  if (!balance) return null
  const about = balance.unlimited
    ? t('providers.detail.balance.keyUnlimitedTooltip')
    : isProviderKeyQuota(balance, provider.balanceSpec)
      ? t('providers.detail.balance.keyQuotaGroup')
      : null
  return (
    <span className="kmp-bal" title={[about, age].filter(Boolean).join(' · ')}>
      <span className={muted ? 'kmp-num kmp-muted' : 'kmp-num'}>
        {formatProviderBalance(balance, t('providers.detail.balance.unlimited'))}
      </span>
      <span className="kmp-bal__age" data-stale={balance.error ? '' : undefined}>
        {longAgo(balance.fetchedAt, now)}
      </span>
    </span>
  )
}
