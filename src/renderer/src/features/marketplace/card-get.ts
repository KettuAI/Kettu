// Getting, updating and removing a card for replies on the computer the page is about.

import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cardName, type InstalledCard } from '@shared/market-cards'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { installCard, removeCard, useCards } from '@renderer/stores/market-cards'
import { readyToast } from './ready'

/** The card a listing brought here. */
export function useListingCard(listingId: string): InstalledCard | undefined {
  const cards = useCards(useHostScope().hostId)
  return cards?.find(
    ({ source }) => source.kind === 'marketplace' && source.listingId === listingId,
  )
}

/** Installs a listing's card, or its newer version in place of the one that is here. */
export function useGetCard(): { busy: boolean; get: (listingId: string) => Promise<void> } {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const cards = useCards(hostId)
  const [busy, setBusy] = useState(false)
  const get = useCallback(
    async (listingId: string) => {
      const before = cards?.some(
        ({ source }) => source.kind === 'marketplace' && source.listingId === listingId,
      )
      setBusy(true)
      try {
        const card = await installCard(hostId, listingId)
        const undo = () => void removeCard(hostId, card.ref).catch(() => {})
        readyToast(
          t(before ? 'market.get.updated' : 'market.get.installed', {
            name: cardName(card, currentLocale()),
            version: card.version,
          }),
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

/** Uninstalls a card and says so; one of the Marketplace can be put back. Says whether it did. */
export function useRemoveCard(): (card: InstalledCard) => Promise<boolean> {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  return useCallback(
    async (card) => {
      const name = cardName(card, currentLocale())
      const { source } = card
      const back = async (id: string) => {
        try {
          await installCard(hostId, id)
          toast(t('market.get.back', { name }), undefined, { tone: 'success' })
        } catch (error) {
          toast(errorMessage(error), undefined, { tone: 'warning' })
        }
      }
      try {
        await removeCard(hostId, card.ref)
        toast(
          t('market.get.gone', { name }),
          source.kind === 'marketplace'
            ? { label: t('market.do.undo'), onClick: () => void back(source.listingId) }
            : undefined,
          { tone: 'success' },
        )
        return true
      } catch (error) {
        toast(errorMessage(error), undefined, { tone: 'warning' })
        return false
      }
    },
    [hostId, t],
  )
}
