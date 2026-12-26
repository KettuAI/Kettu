// What a search finds: people first, then what is here already, then each kind, the best first.

import { useMemo, type ReactNode } from 'react'
import { ArrowRight01Icon, Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketAuthor } from '@shared/market-people'
import {
  buildItemPresenceCounts,
  findOtherComputerOnlyMatches,
} from '@shared/marketplace-computers'
import {
  buildSearchKindChips,
  shouldShowOtherCategoryFallback,
  type DiscoverSearchKind,
  type SortableMarketCategory,
} from '@shared/marketplace-discover'
import { Icon } from '@renderer/components/affect/app-shell'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { useComputerThings } from './computer-things'
import {
  presenceKeyOf,
  searchFailedEmpty,
  type DiscoverEntry,
  type SearchBuckets,
} from './discover-model'
import { useHereKeys } from './here-keys'
import { CardBones, CardGrid } from './market-cards'
import { EntryCard } from './market-entries'
import { KIND_ORDER } from './market-kinds'
import { MakerAvatar, MakerName } from './market-person'
import { KETTU_MAKER, personMaker, type Maker } from './makers'
import { FilterBar, MarketButton, MarketEmpty, PageHeading, Shelf } from './market-ui'
import { useHereWord } from './market-numbers'
import { opens } from './market-rows'
import { useChosenComputerFacts, useMarketplaceScopeInfo } from './multi-host'
import { MarketPagination } from './pagination'
import { useMarketPagination } from './pagination-model'
import { publisherItem } from './published-keys'
import { SearchFailed } from './search-empty'
import { SearchInstalledRows } from './search-installed'
import type { InstalledSearchMatches } from './search-installed-hooks'

const PAGE_SIZE = 24
const NO_COMMUNITY = {}

export function SearchPage({
  query,
  buckets,
  searchKind,
  onSearchKindChange,
  installedMatches,
  onOpenAddGithub,
  trouble,
}: {
  query: string
  buckets: SearchBuckets
  searchKind: DiscoverSearchKind
  onSearchKindChange: (next: DiscoverSearchKind) => void
  installedMatches: InstalledSearchMatches
  onOpenAddGithub: () => void
  /** What could not be read, said over the results that were. */
  trouble?: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const catalogOff = useMarketplaceCatalogOffHere()
  const computer = useHereWord()
  const here = useHereKeys()
  // What is here already has its own rows, so the lists under them leave it out.
  const { byKind, counts } = useMemo(() => {
    const rest = {} as SearchBuckets['byKind']
    const sizes = { ...buckets.counts, all: 0 }
    for (const id of KIND_ORDER) {
      rest[id] = buckets.byKind[id].filter((entry) => !here.has(entry))
      sizes[id] = rest[id].length
      sizes.all += rest[id].length
    }
    return { byKind: rest, counts: sizes }
  }, [buckets, here])
  const { effectiveKind, chips } = buildSearchKindChips({
    counts,
    installedCounts: installedMatches.counts,
    selectedKind: searchKind,
    hasMorePages: buckets.hasMorePages || buckets.scopedHasMorePages,
  })
  const kind = effectiveKind === 'all' ? null : effectiveKind
  const entries = kind ? byKind[kind] : buckets.all
  const pending = kind ? buckets.scopedPending : buckets.pending
  const mine = installedMatches.items.filter((item) => kind === null || item.kind === kind)
  const elsewhere =
    kind !== null &&
    shouldShowOtherCategoryFallback({
      effectiveKind,
      pending,
      scopedCount: entries.length,
      scopedInstalledCount: mine.length,
      allCount: counts.all,
      allInstalledCount: installedMatches.total,
      scopedHasMorePages: buckets.scopedHasMorePages,
    })
  // A kind that has nothing of it shows what the others have, so the search never ends in a wall.
  const shown = elsewhere ? null : kind
  const scoped = shown !== null && buckets.scopedCommunityScope !== null
  const scope = scoped ? buckets.scopedCommunityScope : buckets.communityScope
  const more = scoped ? buckets.scopedHasMorePages : buckets.hasMorePages
  const moreError = scoped ? buckets.scopedMoreError : buckets.moreError
  const loadingMore = scoped ? buckets.scopedLoadingMore : buckets.loadingMore
  const total = counts.all + installedMatches.total
  const open = buckets.hasMorePages
  const authors = shown === null ? buckets.authors : []

  const { also, others } = useOtherComputers(query, buckets.all)

  const parts = KIND_ORDER.filter((id) => (shown === null || id === shown) && byKind[id].length > 0)
  // The best match decides which kind comes first.
  const rank = new Map(buckets.all.map((entry, index) => [entry.key, index]))
  const best = (id: SortableMarketCategory): number =>
    Math.min(...byKind[id].map((entry) => rank.get(entry.key) ?? Infinity))
  if (shown === null) parts.sort((a, b) => best(a) - best(b))

  const nothing =
    !buckets.pending && !pending && total === 0 && authors.length === 0 && !more && !moreError
  if (nothing) {
    return searchFailedEmpty(buckets, installedMatches.total) ? (
      <SearchFailed query={query} buckets={buckets} />
    ) : (
      <MarketEmpty
        icon={Search01Icon}
        title={t('market.search.none', { query })}
        line={catalogOff ? t('search.localSearchedAll') : t('market.search.noneLine')}
      >
        <MarketButton look="main" onClick={onOpenAddGithub}>
          {t('market.search.addGithub')}
        </MarketButton>
      </MarketEmpty>
    )
  }

  return (
    <>
      <PageHeading
        title={t('market.search.title', { query })}
        line={
          buckets.pending && total === 0
            ? t('market.search.searching')
            : t('market.search.found', {
                count: total,
                value: open ? t('sections.countOpen', { count: total }) : total,
              })
        }
      />
      <FilterBar
        label={t('market.nav.search')}
        filters={chips
          .filter((chip) => chip.kind !== 'all')
          .sort((a, b) => KIND_ORDER.indexOf(a.kind as never) - KIND_ORDER.indexOf(b.kind as never))
          .map((chip) => ({
            id: chip.kind,
            label: t(`market.kinds.${chip.kind as SortableMarketCategory}`),
            count: chip.open ? t('sections.countOpen', { count: chip.count }) : chip.count,
          }))}
        value={kind}
        onChange={(next) => onSearchKindChange((next ?? 'all') as DiscoverSearchKind)}
      />
      {trouble}
      <div className="mkt-list">
        {elsewhere && kind && (
          <p className="mkt-said" role="status">
            {t('search.noneInCategoryOtherHave', { kind: t(`market.kinds.${kind}`), query })}
          </p>
        )}
        {authors.length > 0 && (
          <Shelf title={t('market.search.publishers')}>
            <div className="mkt-people">
              {authors.map((author) => (
                <AuthorRow key={author.handle} author={author} />
              ))}
            </div>
          </Shelf>
        )}
        {(elsewhere ? installedMatches.items : mine).length > 0 && (
          <Shelf title={t('market.search.yours', { computer })}>
            <SearchInstalledRows items={elsewhere ? installedMatches.items : mine} query={query} />
          </Shelf>
        )}
        {parts.map((id) => (
          <Found
            key={id}
            kind={id}
            entries={byKind[id]}
            total={counts[id]}
            open={open}
            whole={shown === id}
            also={also}
            query={query}
            onAll={() => onSearchKindChange(id)}
          />
        ))}
        {parts.length === 0 && (buckets.pending || pending) && (
          <CardGrid>
            <CardBones count={6} />
          </CardGrid>
        )}
        {scope && (moreError || more) && (
          <div className="mkt-end">
            {moreError ? t('notes.communityMore', { error: moreError }) : t('market.search.more')}
            <MarketButton
              busy={loadingMore}
              onClick={() => void useMarketplaceStore.getState().loadMoreCommunity(scope)}
            >
              {t(moreError ? 'market.failed.retry' : 'more.load')}
            </MarketButton>
          </div>
        )}
        {others}
        <div className="mkt-end">
          {t('market.search.notIt')}
          <MarketButton onClick={onOpenAddGithub}>{t('market.search.addGithub')}</MarketButton>
        </div>
      </div>
    </>
  )
}

/** The results of one kind: a few of them among the others, all of them on their own. */
function Found({
  kind,
  entries,
  total,
  open,
  whole,
  also,
  query,
  onAll,
}: {
  kind: SortableMarketCategory
  entries: readonly DiscoverEntry[]
  total: number
  open: boolean
  whole: boolean
  also: (entry: DiscoverEntry) => string | null
  query: string
  onAll: () => void
}) {
  const { t } = useTranslation('marketplace')
  const few = kind === 'themes' || kind === 'workflow' ? 3 : 6
  const card = (entry: DiscoverEntry): ReactNode => (
    <EntryCard key={entry.key} entry={entry} tab={kind} query={query} also={also(entry)} />
  )
  if (whole) {
    return (
      <Shelf title={t(`market.kinds.${kind}`)}>
        <Pages entries={entries} scopeKey={`${kind}|${query}`} card={card} />
      </Shelf>
    )
  }
  return (
    <Shelf
      title={t(`market.kinds.${kind}`)}
      end={
        entries.length > few && (
          <MarketButton onClick={onAll}>
            {t('market.search.all', {
              value: open ? t('sections.countOpen', { count: total }) : total,
            })}
          </MarketButton>
        )
      }
    >
      <CardGrid>{entries.slice(0, few).map(card)}</CardGrid>
    </Shelf>
  )
}

function Pages({
  entries,
  scopeKey,
  card,
}: {
  entries: readonly DiscoverEntry[]
  scopeKey: string
  card: (entry: DiscoverEntry) => ReactNode
}) {
  const pager = useMarketPagination({
    list: 'search',
    scopeKey,
    entries,
    totalCount: entries.length,
    totalIsOpen: false,
    hasMorePages: false,
    loadingMore: false,
    moreError: null,
    pageSize: PAGE_SIZE,
    localCount: entries.length,
    loadedCommunityCount: 0,
    communityScope: NO_COMMUNITY,
    sectionRef: { current: null },
  })
  return (
    <>
      <CardGrid>{pager.shown.map(card)}</CardGrid>
      <MarketPagination
        {...pager}
        loading={false}
        error={null}
        onPageChange={pager.goToPage}
        onRetry={pager.retryLoad}
      />
    </>
  )
}

function AuthorRow({ author }: { author: MarketAuthor }) {
  const { t } = useTranslation('marketplace')
  const maker: Maker = author.official
    ? KETTU_MAKER
    : personMaker(author, t('market.person.someone'))
  const works = t('market.person.nWorks', { count: author.works, value: author.works })
  return (
    <div
      className="mkt-person"
      {...opens(() => openMarketplace({ item: publisherItem(author.handle) }))}
    >
      <MakerAvatar maker={maker} size={40} />
      <div>
        <b>
          <MakerName maker={maker} />
        </b>
        <small>
          {works}
          {author.installs > 0 &&
            ` · ${t('market.count.installs', {
              count: author.installs,
              value: author.installs.toLocaleString(currentLocale()),
            })}`}
        </small>
      </div>
      <Icon icon={ArrowRight01Icon} size={15} />
    </div>
  )
}

/** What the user's other computers have of what was searched for. */
function useOtherComputers(
  query: string,
  found: readonly DiscoverEntry[],
): { also: (entry: DiscoverEntry) => string | null; others: ReactNode } {
  const { t } = useTranslation('marketplace')
  const { hasMultipleComputers, selectHost } = useMarketplaceScopeInfo()
  const chosen = useChosenComputerFacts()
  const { computers, things } = useComputerThings(hasMultipleComputers)
  const presence = useMemo(
    () => (hasMultipleComputers ? buildItemPresenceCounts(computers, things, chosen.id) : null),
    [hasMultipleComputers, computers, things, chosen.id],
  )
  const only = useMemo(() => {
    if (!hasMultipleComputers) return []
    const keys = new Set(found.map(presenceKeyOf).filter((key): key is string => key !== null))
    return findOtherComputerOnlyMatches({
      query,
      chosenId: chosen.id,
      computers,
      thingsByComputer: things,
      marketplaceKeys: keys,
    })
  }, [hasMultipleComputers, query, chosen.id, computers, things, found])
  const first = only.find((match) => match.hostOnline) ?? only[0]
  return {
    also: (entry) => {
      const key = presence ? presenceKeyOf(entry) : null
      const known = key ? presence?.get(key) : undefined
      return known && known.otherCount > 0
        ? t('computers.search.onYourComputers', { count: known.total })
        : null
    },
    others: first && (
      <div className="mkt-end">
        {only.length === 1
          ? t('computers.search.otherOnlyOne', { item: first.thingName, computer: first.hostName })
          : t('computers.search.otherOnlyMany', {
              count: only.length,
              item: first.thingName,
              computer: first.hostName,
            })}
        {first.hostOnline && (
          <MarketButton onClick={() => selectHost(first.hostId)}>
            {t('computers.search.switchToSee', { computer: first.hostName })}
          </MarketButton>
        )}
      </div>
    ),
  }
}
