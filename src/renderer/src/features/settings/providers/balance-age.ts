import { useTranslation } from 'react-i18next'
import { formatProviderBalance } from '@shared/agent-providers'
import type { ModelProvider, ProviderBalance } from '@shared/providers'
import { longAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'

/** When the balance was read, and that reading it again failed when it did. */
export function useBalanceAge(balance: ProviderBalance | null | undefined): string | null {
  const { t } = useTranslation('settings')
  const now = useNow()
  if (!balance) return null
  const ago = longAgo(balance.fetchedAt, now)
  return balance.error
    ? t('providers.detail.balance.stale', { ago })
    : t('providers.detail.balance.readAt', { ago })
}

export function hasBalanceFigure(provider: ModelProvider): boolean {
  return !provider.isLocal && formatProviderBalance(provider.balance) !== null
}
