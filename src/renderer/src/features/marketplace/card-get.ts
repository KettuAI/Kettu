// Getting and removing a card for replies, and what its page says will happen.

import { useCallback, useState } from 'react'
import {
  File02Icon,
  LayoutTable01Icon,
  SparklesIcon,
  WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { cardName, type InstalledCard, type MarketCardSummary } from '@shared/market-cards'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { installCard, removeCard, useCards } from '@renderer/stores/market-cards'
import type { NeedItem } from './item-page-model'
import { readyToast } from './ready'

/** Installs a listing's card, or its newer version, on the computer the page is for. */
export function useGetCard(): { busy: boolean; get: (listingId: string) => Promise<void> } {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const cards = useCards(hostId)
  const [busy, setBusy] = useState(false)
  const get = useCallback(
    async (listingId: string) => {
      const before = cards?.some(({ source }) => isListing(source, listingId))
      setBusy(true)
      try {
        const card = await installCard(hostId, listingId)
        const undo = () => void removeCard(hostId, card.ref).catch(() => {})
        readyToast(
          t('get.ready.installed', { name: cardName(card, currentLocale()) }),
          t('cards.where'),
          undefined,
          before ? undefined : undo,
        )
      } catch (error) {
        toast(errorMessage(error), undefined, { tone: 'warning' })
      } finally {
        setBusy(false)
      }
    },
    [cards, hostId, t],
  )
  return { busy, get }
}

export const isListing = (source: InstalledCard['source'], id: string): boolean =>
  source.kind === 'marketplace' && source.listingId === id

/** Uninstalls a card and says so. */
export function useRemoveCard(): (card: InstalledCard) => Promise<void> {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  return useCallback(
    async (card) => {
      try {
        await removeCard(hostId, card.ref)
        toast(t('cards.removed', { name: cardName(card, currentLocale()) }))
      } catch (error) {
        toast(errorMessage(error), undefined, { tone: 'warning' })
      }
    },
    [hostId, t],
  )
}

/** What a card does once it is installed, in the words of any item's page. */
export function cardNeeds(
  card: MarketCardSummary | null | undefined,
  t: TFunction<'marketplace'>,
): NeedItem[] {
  return [
    ...(card
      ? [
          {
            group: 'adds' as const,
            icon: LayoutTable01Icon,
            title: t('redesign.adds.columns'),
            detail: card.columns.join(', '),
          },
        ]
      : []),
    {
      icon: SparklesIcon,
      title: t('cards.needs.uses'),
      detail: card ? t('cards.needs.usesDetail', { use: card.use }) : t('cards.where'),
    },
    {
      icon: WifiDisconnected01Icon,
      title: t('cards.needs.offline'),
      detail: t('cards.needs.offlineDetail'),
      tone: 'ok',
    },
    {
      icon: File02Icon,
      title: t('cards.needs.falls'),
      detail: t('cards.needs.fallsDetail'),
    },
  ]
}
