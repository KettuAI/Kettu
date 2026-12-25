import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import type { MarketListing } from '@shared/market-publish'
import { Button } from '@renderer/components/affect/button'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadCards, useCards } from '@renderer/stores/market-cards'
import { isListing, useGetCard, useRemoveCard } from './card-get'

/** The buttons of a card's own page. */
export function CardAction({ listing, offline }: { listing: MarketListing; offline: boolean }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const cards = useCards(hostId)
  const { busy, get } = useGetCard()
  const remove = useRemoveCard()
  useEffect(() => void loadCards(hostId), [hostId])
  const card = cards?.find(({ source }) => isListing(source, listing.id))
  const newer = card !== undefined && card.version !== listing.version
  return (
    <>
      {(!card || newer) && (
        <Button
          size="lg"
          variant="primary"
          className="mx-hero-cta"
          disabled={offline || cards === null}
          loading={busy}
          onClick={() => !busy && void get(listing.id)}
        >
          {newer
            ? t('community.update', { version: listing.version })
            : busy
              ? t('install.installing')
              : t('get.verb.install')}
        </Button>
      )}
      {card && (
        <Button
          size="lg"
          variant="secondary"
          disabled={offline || busy}
          onClick={() => void remove(card)}
        >
          {t('cards.remove')}
        </Button>
      )}
    </>
  )
}
