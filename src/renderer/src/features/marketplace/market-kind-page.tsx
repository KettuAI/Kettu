// The page of one kind: its name and one line on it, a row of filters that stays on top, and
// everything of that kind.

import { MakerAvatar } from './market-person'
import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import { AiMagicIcon, PaintBoardIcon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { CatalogSort, SortableMarketCategory } from '@shared/marketplace-discover'
import { DropdownMenuSeparator } from '@renderer/components/ui/dropdown-menu'
import { Icon } from '@renderer/components/affect/app-shell'
import { useHostScope } from '@renderer/stores/host-scope'
import { CatalogOffCard } from './catalog-off-card'
import type { DiscoverEntry, DiscoverSources } from './discover-model'
import { buildKindModel, PACKS_SCOPE, type KindFilter, type KindModel } from './kind-model'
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
import { MarketPagination } from './pagination'
import { useMarketPagination } from './pagination-model'
import { usePeople } from './people-data'
import { askAgent } from './published-model'

const PAGE_SIZE = 24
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
  const section = useRef<HTMLDivElement | null>(null)
  const [filter, setFilter] = useListMemory<KindFilter | null>(`${kind}.filter`, null)
  const [maker, setMaker] = useListMemory<string | null>(`${kind}.maker`, null)
  const [sort, setSort] = useCategorySort(kind)
  const off = src.catalogOff === true
  const { data: counted } = usePeople(
    !off && (kind === 'mcp' || kind === 'skills') ? { do: 'counts' } : null,
  )

  useEffect(() => {
    if (kind === 'themes' && !off) useMarketplaceStore.getState().ensureCommunity(PACKS_SCOPE)
  }, [kind, off, useMarketplaceStore])

  const model = useMemo(
    () =>
      buildKindModel(kind, src, { filter, maker, sort }, counted?.counts ?? null, i18n.language),
    [kind, src, filter, maker, sort, counted, i18n.language],
  )
  const pager = useMarketPagination({
    ...model,
    list: kind,
    scopeKey: `${filter ?? ''}|${maker ?? ''}|${sort}`,
    pageSize: PAGE_SIZE,
    sectionRef: section,
  })
  const waiting = model.pending ? 12 : pager.pendingSlots
  const empty = !model.pending && !pager.pageLoading && model.entries.length === 0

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
          }
        />
      )}
      {!off && trouble}
      {empty && !off && model.failed ? null : empty && !off && kind !== 'cards' ? (
        <MarketEmpty
          icon={KIND_ICON[kind]}
          title={t('market.empty.kind')}
          line={t('market.empty.kindLine')}
        />
      ) : (
        <div ref={section} className="mkt-list">
          <Cards
            kind={kind}
            entries={pager.shown}
            waiting={waiting}
            headed={filter === null}
            tips={sort === 'tips' && model.tipped}
            last={!model.pending && pager.isLastPage && !off}
          />
          {!model.pending && (
            <MarketPagination
              {...pager}
              loading={pager.pageLoading}
              error={pager.moreError}
              onPageChange={pager.goToPage}
              onRetry={pager.retryLoad}
            />
          )}
          {kind === 'mcp' && filter === null && !model.pending && (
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
  entries,
  waiting,
  headed,
  tips,
  last,
}: {
  kind: SortableMarketCategory
  entries: readonly DiscoverEntry[]
  waiting: number
  headed: boolean
  tips: boolean
  last: boolean
}) {
  const { t } = useTranslation('marketplace')
  const pictures = kind === 'workflow' || kind === 'themes' || kind === 'cards'
  const card = (entry: DiscoverEntry) => (
    <EntryCard key={entry.key} entry={entry} tab={kind} tips={tips} />
  )
  if (kind !== 'themes') {
    return (
      <CardGrid>
        {entries.map(card)}
        {waiting > 0 && <CardBones count={waiting} picture={pictures} />}
        {kind === 'cards' && last && <MakeCardCard />}
      </CardGrid>
    )
  }
  const packs = entries.filter(
    (entry) => entry.kind === 'community' && entry.item.kind === 'avatar-pack',
  )
  const themes = entries.filter((entry) => !packs.includes(entry))
  return (
    <>
      {(themes.length > 0 || waiting > 0) && (
        <>
          {headed && <h2 className="mkt-h">{t('market.uses.theme')}</h2>}
          <CardGrid>
            {themes.map(card)}
            {waiting > 0 && <CardBones count={waiting} picture />}
            {last && <MakeThemeCard />}
          </CardGrid>
        </>
      )}
      {packs.length > 0 && (
        <>
          {headed && <h2 className="mkt-h">{t('market.uses.avatarPack')}</h2>}
          <CardGrid>{packs.map(card)}</CardGrid>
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
