// The page of one kind: its name and one line on it, a row of filters that stays on top, and
// everything of that kind loaded continuously via infinite scroll.

import { MakerAvatar } from './market-person'
import { useEffect, useMemo, type ReactNode } from 'react'
import { AiMagicIcon, PaintBoardIcon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { CatalogSort, SortableMarketCategory } from '@shared/marketplace-discover'
import { DropdownMenuSeparator } from '@renderer/components/ui/dropdown-menu'
import { Icon } from '@renderer/components/affect/app-shell'
import { useHostScope } from '@renderer/stores/host-scope'
import { communityScopeKey } from '@renderer/stores/marketplace'
import { CatalogOffCard } from './catalog-off-card'
import type { DiscoverEntry, DiscoverSources } from './discover-model'
import { MarketInfiniteFooter } from './infinite-scroll'
import { DEFAULT_MARKET_BATCH_SIZE, useMarketInfiniteScroll } from './infinite-scroll-model'
import { buildKindModel, kindScopes, type KindFilter, type KindModel } from './kind-model'
import { useListMemory } from './list-memory'
import { CardBones, CardGrid } from './market-cards'
import { EntryCard } from './market-entries'
import { useMarketSearch } from './market-search-context'
import { useCategorySort } from './market-sort-prefs'
import {
  FilterBar,
  MarketButton,
  MarketChoice,
  MarketEmpty,
  MarketPick,
  PageHeading,
} from './market-ui'
import { KIND_ICON } from './market-kinds'
import { usePeople } from './people-data'
import { askAgent } from './published-model'

/** How many makers the menu lists; the rest are found by searching. */
const MAKERS = 6

export function KindPage({
  kind,
  src,
  trouble,
}: {
  kind: SortableMarketCategory
  src: DiscoverSources
  trouble?: ReactNode
}) {
  const { t, i18n } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const { focusSearch } = useMarketSearch()
  const [filter, setFilter] = useListMemory<KindFilter | null>(`${kind}.filter`, null)
  const [maker, setMaker] = useListMemory<string | null>(`${kind}.maker`, null)
  const [sort, setSort] = useCategorySort(kind)
  const off = src.catalogOff === true
  const { data: counted } = usePeople(
    !off && (kind === 'mcp' || kind === 'skills') ? { do: 'counts' } : null,
  )

  const scopes = useMemo(() => kindScopes(kind, sort), [kind, sort])
  const scopesKey = scopes.map(communityScopeKey).join('|')
  useEffect(() => {
    if (off) return
    const store = useMarketplaceStore.getState()
    for (const scope of scopes) store.ensureCommunity(scope)
    // scopesKey encodes the exact scope list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopesKey, off, useMarketplaceStore])

  const model = useMemo(
    () =>
      buildKindModel(kind, src, { filter, maker, sort }, counted?.counts ?? null, i18n.language),
    [kind, src, filter, maker, sort, counted, i18n.language],
  )
  const infinite = useMarketInfiniteScroll({
    ...model,
    list: kind,
    scopeKey: `${filter ?? ''}|${maker ?? ''}|${sort}`,
    batchSize: DEFAULT_MARKET_BATCH_SIZE,
  })
  const waiting = model.pending ? 12 : infinite.skeletonCount
  const empty = !model.pending && !infinite.loadingNext && model.entries.length === 0
  const showCount = !model.pending && infinite.totalCount > 0
  const countLabel = showCount
    ? t(infinite.totalIsOpen ? 'pagination.totalOpen' : 'pagination.total', {
        total: infinite.totalCount,
      })
    : null

  return (
    <>
      <PageHeading title={t(`market.kinds.${kind}`)} line={t(`market.kindLine.${kind}`)} />
      {off && <CatalogOffCard />}
      {!(empty && (off || model.filters.length === 0)) && (
        <FilterBar
          label={t(`market.kinds.${kind}`)}
          filters={model.filters.map((id) => ({ id, label: t(`market.uses.${id}`) }))}
          value={filter}
          onChange={(next) => setFilter(next as KindFilter | null)}
          end={
            <div className="mkt-filter-end">
              {countLabel && <span className="mkt-list-count">{countLabel}</span>}
              <OrderPick
                kind={kind}
                model={model}
                sort={sort}
                onSort={(next) => {
                  setMaker(null)
                  setSort(next)
                }}
                maker={maker}
                onMaker={setMaker}
              />
            </div>
          }
        />
      )}
      {!off && trouble}
      {empty && !off && model.failed ? null : empty && !off && kind !== 'themes' ? (
        <MarketEmpty
          icon={KIND_ICON[kind]}
          title={t('market.empty.kind')}
          line={t('market.empty.kindLine')}
        />
      ) : (
        <div className="mkt-list">
          <Cards
            kind={kind}
            filter={filter}
            entries={infinite.shown}
            waiting={waiting}
            headed={filter === null}
            tips={sort === 'tips' && model.tipped}
            last={!model.pending && infinite.isComplete && !off}
          />
          {!model.pending && (
            <MarketInfiniteFooter
              shownCount={infinite.shown.length}
              totalCount={infinite.totalCount}
              hasMore={infinite.hasMore}
              loading={infinite.loadingNext}
              error={infinite.moreError}
              sentinelRef={infinite.sentinelRef}
              onRetry={infinite.retryLoad}
            />
          )}
          {kind === 'mcp' && filter === null && !model.pending && infinite.isComplete && (
            <div className="mkt-end">
              {t('market.mcp.registry')}
              <MarketButton onClick={focusSearch}>{t('market.mcp.registryGo')}</MarketButton>
            </div>
          )}
        </div>
      )}
    </>
  )
}

function Cards({
  kind,
  filter,
  entries,
  waiting,
  headed,
  tips,
  last,
}: {
  kind: SortableMarketCategory
  filter: KindFilter | null
  entries: readonly DiscoverEntry[]
  waiting: number
  headed: boolean
  tips: boolean
  last: boolean
}) {
  const { t } = useTranslation('marketplace')
  const pictures = kind === 'workflow' || kind === 'themes'
  const card = (entry: DiscoverEntry) => (
    <EntryCard key={entry.key} entry={entry} tab={kind} tips={tips} />
  )
  if (kind !== 'themes') {
    return (
      <CardGrid>
        {entries.map(card)}
        {waiting > 0 && <CardBones count={waiting} picture={pictures} />}
      </CardGrid>
    )
  }

  // Single filtered Appearance sub-kind: render one flat grid with its Make card at the end.
  if (filter !== null) {
    return (
      <CardGrid>
        {entries.map(card)}
        {waiting > 0 && <CardBones count={waiting} picture />}
        {filter === 'theme' && last && <MakeThemeCard />}
        {filter === 'card' && last && <MakeCardCard />}
      </CardGrid>
    )
  }

  // Unfiltered Appearance: sequential sections (Themes -> Bot avatars -> Cards) matching the
  // section-ordered infinite slice so newly fetched batches always append at the bottom.
  const themes = entries.filter(
    (entry) => entry.kind !== 'community' || entry.item.kind === 'theme',
  )
  const packs = entries.filter(
    (entry) => entry.kind === 'community' && entry.item.kind === 'avatar-pack',
  )
  const cards = entries.filter((entry) => entry.kind === 'community' && entry.item.kind === 'card')

  const waitingSection = cards.length > 0 ? 'card' : packs.length > 0 ? 'avatarPack' : 'theme'
  const showThemes = themes.length > 0 || (waiting > 0 && waitingSection === 'theme') || last
  const showPacks = packs.length > 0 || (waiting > 0 && waitingSection === 'avatarPack')
  const showCards = cards.length > 0 || (waiting > 0 && waitingSection === 'card') || last

  return (
    <>
      {showThemes && (
        <>
          {headed && <h2 className="mkt-h">{t('market.uses.theme')}</h2>}
          <CardGrid>
            {themes.map(card)}
            {waiting > 0 && waitingSection === 'theme' && <CardBones count={waiting} picture />}
            {(last || packs.length > 0 || cards.length > 0) && <MakeThemeCard />}
          </CardGrid>
        </>
      )}
      {showPacks && (
        <>
          {headed && <h2 className="mkt-h">{t('market.uses.avatarPack')}</h2>}
          <CardGrid>
            {packs.map(card)}
            {waiting > 0 && waitingSection === 'avatarPack' && (
              <CardBones count={waiting} picture />
            )}
          </CardGrid>
        </>
      )}
      {showCards && (
        <>
          {headed && <h2 className="mkt-h">{t('market.uses.card')}</h2>}
          <CardGrid>
            {cards.map(card)}
            {waiting > 0 && waitingSection === 'card' && <CardBones count={waiting} picture />}
            {last && <MakeCardCard />}
          </CardGrid>
        </>
      )}
    </>
  )
}

function OrderPick({
  kind,
  model,
  sort,
  onSort,
  maker,
  onMaker,
}: {
  kind: SortableMarketCategory
  model: KindModel
  sort: CatalogSort
  onSort: (next: CatalogSort) => void
  maker: string | null
  onMaker: (next: string | null) => void
}) {
  const { t } = useTranslation('marketplace')
  const orders: CatalogSort[] = [
    'popular',
    ...(model.tipped ? (['tips'] as const) : []),
    'recent',
    'az',
  ]
  const name = (order: CatalogSort): string => {
    if (order === 'recent') return t('market.sort.recent')
    if (order === 'az') return t('market.sort.name')
    if (order === 'tips' && model.tipped) return t('market.sort.tipped')
    if (!model.counted) return t('market.sort.default')
    return t(kind === 'mcp' ? 'market.sort.connected' : 'market.sort.popular')
  }
  return (
    <MarketPick label={maker ?? name(sort)} menuLabel={t('skillsPage.sortLabel')}>
      {(close) => (
        <>
          {orders.map((order) => (
            <MarketChoice
              key={order}
              on={maker === null && sort === order}
              label={name(order)}
              onSelect={() => {
                onSort(order)
                close()
              }}
            />
          ))}
          {kind !== 'workflow' && model.makers.length > 1 && (
            <>
              <DropdownMenuSeparator />
              <small className="mkt-menu-head">{t('market.sort.publisher')}</small>
              {model.makers.slice(0, MAKERS).map((one) => (
                <MarketChoice
                  key={one.name}
                  on={maker === one.name}
                  mark={one.maker && <MakerAvatar maker={one.maker} size={18} />}
                  label={one.name}
                  onSelect={() => {
                    onMaker(maker === one.name ? null : one.name)
                    close()
                  }}
                />
              ))}
            </>
          )}
        </>
      )}
    </MarketPick>
  )
}

/** Ends a kind an agent can make something of. */
function MakeCard({
  icon,
  title,
  line,
  go,
  prompt,
}: {
  icon: IconSvgElement
  title: string
  line: string
  go: string
  prompt: string
}) {
  return (
    <article className="mkt-card mkt-card--v mkt-make">
      <div>
        <Icon icon={icon} size={22} />
        <b>{title}</b>
        <p>{line}</p>
        <MarketButton deed="own" onClick={() => askAgent(prompt, null)}>
          {go}
        </MarketButton>
      </div>
    </article>
  )
}

/** A theme is made from a picture, a few colors or a sentence. */
function MakeThemeCard() {
  const { t } = useTranslation('marketplace')
  return (
    <MakeCard
      icon={PaintBoardIcon}
      title={t('market.themes.make')}
      line={t('market.themes.makeLine')}
      go={t('market.themes.makeGo')}
      prompt={t('themes.gallery.makePrompt')}
    />
  )
}

/** A card is made from what the user says it should show. */
function MakeCardCard() {
  const { t } = useTranslation('marketplace')
  return (
    <MakeCard
      icon={AiMagicIcon}
      title={t('cards.own')}
      line={t('cards.ownText')}
      go={t('cards.ownGo')}
      prompt={t('cards.ownPrompt')}
    />
  )
}
