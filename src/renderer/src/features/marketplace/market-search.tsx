// What a search finds: people first, then what is here already, then each kind, the best first,
// loading additional results continuously via infinite scroll.

import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { ArrowRight01Icon, Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketAuthor } from '@shared/market-people'
import {
  buildItemPresenceCounts,
  findOtherComputerOnlyMatches,
} from '@shared/marketplace-computers'
import {
  buildSearchKindChips,
  communityPaginationMeta,
  shouldShowOtherCategoryFallback,
  type DiscoverSearchKind,
  type SortableMarketCategory,
} from '@shared/marketplace-discover'
import { Icon } from '@renderer/components/affect/app-shell'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { communityScopeKey, type CommunityScope } from '@renderer/stores/marketplace'
import { openMarketplace } from '@renderer/stores/view'
import { useComputerThings } from './computer-things'
import {
  presenceKeyOf,
  searchFailedEmpty,
  type DiscoverEntry,
  type SearchBuckets,
} from './discover-model'
import { useHereKeys } from './here-keys'
import { MarketInfiniteFooter } from './infinite-scroll'
import {
  DEFAULT_MARKET_BATCH_SIZE,
  useMarketInfiniteScroll,
  type ScopeFetchTarget,
} from './infinite-scroll-model'
import { CardBones, CardGrid } from './market-cards'
import { EntryCard } from './market-entries'
import { KIND_ORDER } from './market-kinds'
import { MakerAvatar, MakerName } from './market-person'
import { KETTU_MAKER, personMaker, type Maker } from './makers'
import { FilterBar, MarketButton, MarketEmpty, PageHeading, Shelf } from './market-ui'
import { useHereWord } from './market-numbers'
import { opens } from './market-rows'
import { useChosenComputerFacts, useMarketplaceScopeInfo } from './multi-host'
import { publisherItem } from './published-keys'
import { SearchFailed } from './search-empty'
import { SearchInstalledRows } from './search-installed'
import type { InstalledSearchMatches } from './search-installed-hooks'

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
  const communityPages = useMarketplaceStore((s) => s.communityPages)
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
  const scoped = shown !== null && buckets.scopedCommunityScopes.length > 0
  const activeScopes = useMemo<CommunityScope[]>(
    () =>
      scoped
        ? buckets.scopedCommunityScopes
        : buckets.communityScope
          ? [buckets.communityScope]
          : [],
    [scoped, buckets.scopedCommunityScopes, buckets.communityScope],
  )
  const scopeTargets = useMemo<ScopeFetchTarget[]>(
    () =>
      activeScopes.map((scope) => {
        const meta = communityPaginationMeta(communityPages[communityScopeKey(scope)])
        return {
          scope,
          hasMorePages: meta.hasMorePages,
          nextCursor: meta.nextCursor,
          loaded: meta.loaded,
          moreError: meta.moreError,
        }
      }),
    [activeScopes, communityPages],
  )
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
            hasMorePages={shown === id ? more : false}
            loadingMore={shown === id ? loadingMore : false}
            moreError={shown === id ? moreError : null}
            scopeTargets={shown === id ? scopeTargets : []}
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
        {shown === null && activeScopes.length > 0 && (moreError || more) && (
          <UnifiedSearchMore
            scopes={activeScopes}
            hasMore={more}
            loading={loadingMore}
            error={moreError}
          />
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

/** Auto-loads further unified search pages as the user approaches the bottom of search results. */
function UnifiedSearchMore({
  scopes,
  hasMore,
  loading,
  error,
}: {
  scopes: readonly CommunityScope[]
  hasMore: boolean
  loading: boolean
  error: string | null
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const sentinelRef = useRef<HTMLDivElement | null>(null)

  const triggerMore = useCallback(() => {
    if (loading || error || !hasMore) return
    const store = useMarketplaceStore.getState()
    for (const scope of scopes) {
      void store.loadMoreCommunity(scope)
    }
  }, [loading, error, hasMore, scopes, useMarketplaceStore])

  useEffect(() => {
    const node = sentinelRef.current
    if (!node || !hasMore || loading || error || typeof IntersectionObserver !== 'function') return
    const root = node.closest('.k-mkt-scroll')
    const observer = new IntersectionObserver(
      (records) => {
        if (records.some((record) => record.isIntersecting)) triggerMore()
      },
      { root: root instanceof Element ? root : null, rootMargin: '400px 0px' },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasMore, loading, error, triggerMore])

  return (
    <div className="mx-infinite-wrap">
      {hasMore && !error && (
        <div ref={sentinelRef} className="mx-infinite-sentinel" aria-hidden="true" />
      )}
      {loading && (
        <>
          <CardGrid>
            <CardBones count={3} />
          </CardGrid>
          <p className="mx-infinite-status" role="status" aria-live="polite">
            {t('infinite.loadingMore')}
          </p>
        </>
      )}
      {error && (
        <div className="mx-pager-error" role="status">
          <span>{t('notes.communityMore', { error })}</span>
          <MarketButton
            busy={loading}
            onClick={() => {
              const store = useMarketplaceStore.getState()
              for (const scope of scopes) void store.loadMoreCommunity(scope)
            }}
          >
            {t('market.failed.retry')}
          </MarketButton>
        </div>
      )}
    </div>
  )
}

/** The results of one kind: a few of them among the others, all of them on their own. */
function Found({
  kind,
  entries,
  total,
  open,
  whole,
  hasMorePages,
  loadingMore,
  moreError,
  scopeTargets,
  also,
  query,
  onAll,
}: {
  kind: SortableMarketCategory
  entries: readonly DiscoverEntry[]
  total: number
  open: boolean
  whole: boolean
  hasMorePages: boolean
  loadingMore: boolean
  moreError: string | null
  scopeTargets: readonly ScopeFetchTarget[]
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
        <ScopedResults
          kind={kind}
          entries={entries}
          scopeKey={`${kind}|${query}`}
          hasMorePages={hasMorePages}
          loadingMore={loadingMore}
          moreError={moreError}
          scopeTargets={scopeTargets}
          card={card}
        />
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

function ScopedResults({
  kind,
  entries,
  scopeKey,
  hasMorePages,
  loadingMore,
  moreError,
  scopeTargets,
  card,
}: {
  kind: SortableMarketCategory
  entries: readonly DiscoverEntry[]
  scopeKey: string
  hasMorePages: boolean
  loadingMore: boolean
  moreError: string | null
  scopeTargets: readonly ScopeFetchTarget[]
  card: (entry: DiscoverEntry) => ReactNode
}) {
  const loadedCommunityCount = scopeTargets.reduce((sum, target) => sum + target.loaded, 0)
  const infinite = useMarketInfiniteScroll({
    list: 'search',
    scopeKey,
    entries,
    totalCount: entries.length,
    totalIsOpen: hasMorePages,
    hasMorePages,
    loadingMore,
    moreError,
    batchSize: DEFAULT_MARKET_BATCH_SIZE,
    localCount: Math.max(0, entries.length - loadedCommunityCount),
    loadedCommunityCount,
    scopeTargets,
  })
  const pictures = kind === 'workflow' || kind === 'themes'
  return (
    <>
      <CardGrid>
        {infinite.shown.map(card)}
        {infinite.skeletonCount > 0 && (
          <CardBones count={infinite.skeletonCount} picture={pictures} />
        )}
      </CardGrid>
      <MarketInfiniteFooter
        shownCount={infinite.shown.length}
        totalCount={infinite.totalCount}
        hasMore={infinite.hasMore}
        loading={infinite.loadingNext}
        error={infinite.moreError}
        sentinelRef={infinite.sentinelRef}
        onRetry={infinite.retryLoad}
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
