// Marketplace > Installed > Cards: what the list of cards has besides its rows: the cards that are
// always there, and what one of the user's own draws.

import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { BUILT_IN_REPLY_CARD_KINDS } from '@shared/reply-cards'
import { OwnCardDialog } from './card-sample'
import { useShownCard } from './installed-card-shown'
import type { HereThing } from './installed-things'
import { Shelf } from './market-ui'

export function CardsBeside({ things }: { things: readonly HereThing[] }) {
  const { t } = useTranslation('marketplace')
  const shown = useShownCard((s) => s.ref)
  // One asked for from a search is shown once, not again on the next visit.
  useEffect(() => () => useShownCard.setState({ ref: null }), [])
  const own = things.find((thing) => thing.is === 'card' && thing.card.ref === shown)
  return (
    <>
      <Shelf title={t('cards.builtIn')} note={t('cards.builtInText')}>
        <ul className="mkt-kept">
          {BUILT_IN_REPLY_CARD_KINDS.map((kind) => (
            <li key={kind}>{t(`cards.names.${kind}`)}</li>
          ))}
        </ul>
      </Shelf>
      <OwnCardDialog
        card={own?.is === 'card' ? own.card : null}
        onClose={() => useShownCard.setState({ ref: null })}
      />
    </>
  )
}
