// Marketplace › Installed › Cards: a switch for each card, and the ones that are always there.

import { useEffect, useState } from 'react'
import { MoreHorizontalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { cardDescription, cardName, type InstalledCard } from '@shared/market-cards'
import { REPLY_CARD_KINDS } from '@shared/reply-cards'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { setCardEnabled, useCards } from '@renderer/stores/market-cards'
import { communityScopeKey } from '@renderer/stores/marketplace'
import { openMarketplace, setMarketplaceTab } from '@renderer/stores/view'
import { useGetCard, useRemoveCard } from './card-get'
import { OwnCardDialog } from './card-sample'
import { ConfirmDialog } from './dialogs'
import { formatPublisherLabel } from './discover-model'
import { InstalledRow, InstalledTable, RowStatus } from './installed-rows'
import { itemKey, updateFor } from './model'
import { openPublishFolder } from './publish-flow'
import { cardSubject } from './tile-art'
import { ItemTile } from './tiles'
import './cards.css'

const LISTED = { kind: 'card' } as const

export function InstalledCards({ offline }: { offline: boolean }) {
  const { t } = useTranslation('marketplace')
  const { hostId, useMarketplaceStore } = useHostScope()
  const cards = useCards(hostId)
  const catalogOff = useMarketplaceCatalogOffHere()
  const listed = useMarketplaceStore((s) => s.communityPages[communityScopeKey(LISTED)])
  useEffect(() => {
    if (!catalogOff) useMarketplaceStore.getState().ensureCommunity(LISTED)
  }, [catalogOff, useMarketplaceStore])
  return (
    <>
      {cards && cards.length > 0 ? (
        <InstalledTable middle={t('cards.shows')}>
          {cards.map((card) => (
            <CardRow
              key={card.ref}
              card={card}
              offline={offline}
              listed={listed?.items.find(
                ({ id }) => card.source.kind === 'marketplace' && card.source.listingId === id,
              )}
            />
          ))}
        </InstalledTable>
      ) : (
        <div className="mx-cc-none">
          <span>{t('cards.none')}</span>
          <Button size="sm" variant="secondary" onClick={() => setMarketplaceTab('cards')}>
            {t('cards.browse')}
          </Button>
        </div>
      )}
      <section className="mx-cc-builtin">
        <h3>
          {t('cards.builtIn')}
          <small>{t('cards.builtInText')}</small>
        </h3>
        <ul>
          {REPLY_CARD_KINDS.map((kind) => (
            <li key={kind}>{t(`cards.names.${kind}`)}</li>
          ))}
        </ul>
      </section>
    </>
  )
}

function CardRow({
  card,
  listed,
  offline,
}: {
  card: InstalledCard
  listed: { official: boolean } | undefined
  offline: boolean
}) {
  const { t, i18n } = useTranslation('marketplace')
  const { hostId, useMarketplaceStore } = useHostScope()
  const { busy, get } = useGetCard()
  const remove = useRemoveCard()
  const [shown, setShown] = useState<'sample' | 'remove' | null>(null)
  const { source, folder } = card
  const name = cardName(card, i18n.language)
  const shows = cardDescription(card, i18n.language)
  const standings = useMarketplaceStore((s) => s.communityInstalled?.standings)
  const next =
    source.kind === 'marketplace' ? updateFor(standings?.[source.listingId], card.version) : null
  const official = listed?.official === true
  const publisher =
    source.kind === 'marketplace' ? formatPublisherLabel(source.handle, official) : t('cards.you')
  const publish = folder ? () => openPublishFolder({ path: folder, draftId: null }) : null
  const own = source.kind !== 'marketplace'
  const open = () => {
    if (own) return setShown('sample')
    openMarketplace({
      item: itemKey({ kind: 'community', id: source.listingId }),
      tab: 'installed',
      subtab: 'cards',
    })
  }
  const turn = (on: boolean) =>
    void setCardEnabled(hostId, card.ref, on).catch((error: unknown) =>
      toast(errorMessage(error), undefined, { tone: 'warning' }),
    )
  return (
    <>
      <InstalledRow
        item={{ kind: 'card', name, publisher, verified: official, description: shows }}
        onOpen={open}
        off={!card.enabled}
        tile={<ItemTile subject={cardSubject(card.id)} />}
        name={name}
        author={publisher}
        middle={
          <span className="mk5-mid line-clamp-2" title={shows}>
            {shows}
          </span>
        }
        status={
          next ? (
            <RowStatus tone="update">{t('cards.updateTo', { version: next })}</RowStatus>
          ) : (
            <RowStatus tone={card.enabled ? 'ok' : 'off'}>
              {card.enabled ? t('cards.on') : t('cards.off')}
            </RowStatus>
          )
        }
        step={
          next && source.kind === 'marketplace' ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={offline}
              loading={busy}
              onClick={() => void get(source.listingId)}
            >
              {busy ? t('cards.updating') : t('cards.update')}
            </Button>
          ) : publish ? (
            <Button size="sm" variant="ghost" onClick={publish}>
              {t('cards.publish')}
            </Button>
          ) : null
        }
        end={
          <span className="mx-cc-end">
            <Dropdown
              align="end"
              items={[
                {
                  label: t('cards.remove'),
                  disabled: offline,
                  onSelect: () => (own ? setShown('remove') : void remove(card)),
                },
              ]}
              trigger={({ open: expanded, toggle }) => (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Icon icon={MoreHorizontalIcon} size={16} />}
                  aria-label={t('listing.more', { name })}
                  aria-haspopup="menu"
                  aria-expanded={expanded}
                  onClick={toggle}
                />
              )}
            />
            <SettingSwitch
              label={t('listing.switch', { name })}
              checked={card.enabled}
              disabled={offline}
              onChange={turn}
            />
          </span>
        }
      />
      {shown === 'sample' && <OwnCardDialog card={card} onClose={() => setShown(null)} />}
      <ConfirmDialog
        open={shown === 'remove'}
        onOpenChange={(open) => setShown(open ? 'remove' : null)}
        title={t('cards.removeOwn', { name })}
        body={t('cards.removeOwnText')}
        confirm={t('cards.remove')}
        action={() => remove(card)}
      />
    </>
  )
}
