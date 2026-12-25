// Marketplace › Cards: what agents can draw in a reply beside the built-in cards, each cover drawn
// by the card itself, and the way to have one made.

import { useEffect, useMemo } from 'react'
import { AiMagicIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { InstalledCard } from '@shared/market-cards'
import type { CommunityItem } from '@shared/market-community'
import { communitySortFor, type SmartAddKind, type SmartAddTab } from '@shared/marketplace-discover'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadCards, useCards } from '@renderer/stores/market-cards'
import { communityScopeKey, type CommunityScope } from '@renderer/stores/marketplace'
import { openMarketplace } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { useGetCard } from './card-get'
import { CardCover } from './card-sample'
import { LocalCatalogOffCard } from './catalog-off-card'
import { formatPublisherLabel, type DiscoverSources } from './discover-model'
import { GetPill, SortDropdown } from './discover-views'
import { MarketCardPart } from './item-parts'
import { PublisherField } from './market-card'
import { MarketHeaderAddButton, MarketPageHead } from './market-rail'
import { useCategorySort } from './market-sort-prefs'
import { itemKey } from './model'
import { askAgent } from './published-model'
import { QuietNote } from './rows'
import { useListingText } from './use-item-text'
import './avatar-packs.css'
import './cards.css'

export function CardsKindPage({
  src,
  onOpenAdd,
}: {
  src: DiscoverSources
  onOpenAdd?: (options?: { kind?: SmartAddKind; tab?: SmartAddTab }) => void
}) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const catalogOff = useMarketplaceCatalogOffHere()
  const [sort, setSort] = useCategorySort('cards')
  const installed = useCards(scope.hostId)
  useEffect(() => void loadCards(scope.hostId), [scope.hostId])

  const serverSort = communitySortFor(sort)
  const listed: CommunityScope = { kind: 'card', ...(serverSort ? { sort: serverSort } : {}) }
  const pages = catalogOff ? undefined : src.communityPages[communityScopeKey(listed)]
  const pending = !catalogOff && (!pages || (pages.at === 0 && pages.loading))
  const items = useMemo(() => {
    const all = [...(pages?.yours ?? []), ...(pages?.items ?? [])]
    return sort === 'az' ? all.sort((a, b) => a.name.localeCompare(b.name, i18n.language)) : all
  }, [pages, sort, i18n.language])

  return (
    <>
      <MarketPageHead
        title={t('page.tabs.cards')}
        subtitle={t('kindIntro.cards')}
        end={
          <>
            {items.length > 1 && <SortDropdown sort={sort} onChange={setSort} />}
            {onOpenAdd && (
              <MarketHeaderAddButton
                kind="cards"
                disabled={offline}
                onClick={() => onOpenAdd({ kind: 'cards' })}
              />
            )}
          </>
        }
      />
      {catalogOff && <LocalCatalogOffCard />}
      {pages?.error && <QuietNote>{pages.error}</QuietNote>}
      <section className="mx-dsec mx-cc-page">
        {(pending || items.length > 0 || !offline) && (
          <div className="mx-ap-grid">
            {pending
              ? Array.from({ length: 3 }, (_, i) => (
                  <div key={i} className="mx-ap-card mx-cc-wait" />
                ))
              : items.map((item) => (
                  <CardListingCard
                    key={item.id}
                    item={item}
                    installed={installed?.find(
                      ({ source }) => source.kind === 'marketplace' && source.listingId === item.id,
                    )}
                    offline={offline}
                  />
                ))}
            {!pending && !offline && <OwnCard />}
          </div>
        )}
        {!pending && !catalogOff && !pages?.error && items.length === 0 && (
          <EmptyState title={t('cards.empty')} text={t('cards.emptyText')} />
        )}
        {pages?.next && (
          <div className="mx-load-more">
            <Button
              size="md"
              variant="secondary"
              loading={pages.loading}
              onClick={() => void scope.useMarketplaceStore.getState().loadMoreCommunity(listed)}
            >
              {t('redesign.sections.seeAll')}
            </Button>
          </div>
        )}
      </section>
    </>
  )
}

function CardListingCard({
  item,
  installed,
  offline,
}: {
  item: CommunityItem
  installed: InstalledCard | undefined
  offline: boolean
}) {
  const { t } = useTranslation('marketplace')
  const { name, description } = useListingText(item)
  const { busy, get } = useGetCard()
  const publisher = formatPublisherLabel(item.handle, item.official)
  const open = () =>
    openMarketplace({ item: itemKey({ kind: 'community', id: item.id }), tab: 'cards' })
  const cover = (
    <CardCover
      of={{
        id: item.id,
        version: item.version ?? '',
        handle: item.handle,
        slug: item.slug,
      }}
    />
  )
  const button = installed ? (
    <GetPill
      state="done"
      label={t('listing.installed')}
      ariaLabel={`${name}, ${t('listing.installed')}`}
      onClick={open}
    />
  ) : (
    <GetPill
      state={busy ? 'busy' : 'install'}
      label={busy ? t('row.installing') : t('row.install')}
      ariaLabel={`${t('row.install')} ${name}`}
      disabled={offline}
      onClick={() => void get(item.id)}
    />
  )
  return (
    <MarketCardPart
      kind="card"
      kindName={null}
      name={name}
      publisher={publisher}
      verified={item.official}
      description={description || null}
      picture={cover}
      action={button}
      onOpen={open}
    >
      <article data-kettu-slot="marketplace-card" className="mx-ap-card mx-cc-card">
        <button type="button" className="mx-cc-card__open" aria-label={name} onClick={open} />
        {cover}
        <div className="mx-ap-card__body">
          <div className="mx-ap-card__head">
            <span className="mx-cc-card__id">
              <span className="mx-ap-card__title" title={description || undefined}>
                {name}
              </span>
              <PublisherField name={publisher} verified={item.official} size={12} />
            </span>
            {button}
          </div>
        </div>
      </article>
    </MarketCardPart>
  )
}

/** The last tile: an agent makes one from what the user says it should show. */
function OwnCard() {
  const { t } = useTranslation('marketplace')
  return (
    <button
      type="button"
      className="mx-cc-own"
      onClick={() => askAgent(t('cards.ownPrompt'), null)}
    >
      <Icon icon={AiMagicIcon} size={20} />
      <b>{t('cards.own')}</b>
      <span>{t('cards.ownText')}</span>
    </button>
  )
}
