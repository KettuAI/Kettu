// Relevance-ranked Marketplace search results, with optional category scoping,
// other-category fallback listing, multi-computer hints, and pagination.

import { useMemo, type ReactNode } from 'react'
import { Add01Icon, ArrowRight01Icon, InformationCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  buildItemPresenceCounts,
  findOtherComputerOnlyMatches,
} from '@shared/marketplace-computers'
import {
  buildSearchKindChips,
  shouldShowOtherCategoryFallback,
  type DiscoverSearchKind,
} from '@shared/marketplace-discover'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { useHostScope } from '@renderer/stores/host-scope'
import { useComputerThings } from './computer-things'
import {
  presenceKeyOf,
  searchFailedEmpty,
  type DiscoverKind,
  type SearchBuckets,
} from './discover-model'
import { DiscoverEntryItem, DiscoverRowColumns, FeaturedRow, PagedRows } from './discover-views'
import { useListMemory } from './list-memory'
import { MarketPageHead } from './market-rail'
import { useChosenComputerFacts, useMarketplaceScopeInfo } from './multi-host'
import { SearchFailed, SearchNothing } from './search-empty'
import { SearchInstalledSection } from './search-installed'
import type { InstalledSearchMatches } from './search-installed-hooks'

const SEARCH_GROUP_ORDER: readonly Exclude<DiscoverKind, 'all'>[] = [
  'plugins',
  'skills',
  'mcp',
  'workflow',
  'cards',
  'themes',
]

const SEARCH_GROUP_PREVIEW = 4

/** Relevance-ranked search results: Installed first, then Best matches (3 cards) + per-kind groups + closing tail note. */
export function DiscoverSearchView({
  query,
  buckets,
  searchKind,
  onSearchKindChange,
  installedMatches,
  onOpenAddGithub,
}: {
  query: string
  buckets: SearchBuckets
  searchKind?: DiscoverSearchKind
  onSearchKindChange?: (next: DiscoverSearchKind) => void
  installedMatches: InstalledSearchMatches
  onOpenAddGithub: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const catalogOff = useMarketplaceCatalogOffHere()
  const { hasMultipleComputers, selectHost } = useMarketplaceScopeInfo()
  const chosen = useChosenComputerFacts()
  const { computers, things } = useComputerThings(hasMultipleComputers)
  const [localSelected, setLocalSelected] = useListMemory<{ q: string; kind: DiscoverKind }>(
    'search.kind',
    { q: query, kind: 'all' },
  )
  const controlled = searchKind !== undefined && onSearchKindChange !== undefined
  const kind: DiscoverKind = controlled
    ? searchKind
    : localSelected.q === query
      ? localSelected.kind
      : 'all'
  const setKind = (next: DiscoverKind) => {
    if (controlled) onSearchKindChange(next)
    else setLocalSelected({ q: query, kind: next })
  }

  const presenceCounts = useMemo(
    () =>
      hasMultipleComputers ? buildItemPresenceCounts(computers, things, chosen.id) : undefined,
    [hasMultipleComputers, computers, things, chosen.id],
  )

  const marketplaceKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const entry of buckets.all) {
      const k = presenceKeyOf(entry)
      if (k) keys.add(k)
    }
    return keys
  }, [buckets.all])

  const otherOnlyMatches = useMemo(
    () =>
      hasMultipleComputers
        ? findOtherComputerOnlyMatches({
            query,
            chosenId: chosen.id,
            computers,
            thingsByComputer: things,
            marketplaceKeys,
          })
        : [],
    [hasMultipleComputers, query, chosen.id, computers, things, marketplaceKeys],
  )

  const { effectiveKind, chips } = buildSearchKindChips({
    counts: buckets.counts,
    installedCounts: installedMatches.counts,
    selectedKind: kind,
    hasMorePages: buckets.hasMorePages || buckets.scopedHasMorePages,
  })
  const kindTitle = (id: Exclude<DiscoverKind, 'all'>): string =>
    id === 'mcp' ? t('sections.mcp') : t(`page.tabs.${id}`)

  const activeEntries = effectiveKind === 'all' ? buckets.all : buckets.byKind[effectiveKind]
  const visibleInstalledCount =
    effectiveKind === 'all' ? installedMatches.total : installedMatches.counts[effectiveKind]
  const activePending = effectiveKind === 'all' ? buckets.pending : buckets.scopedPending
  const showingOtherCategoryFallback = shouldShowOtherCategoryFallback({
    effectiveKind,
    pending: activePending,
    scopedCount: activeEntries.length,
    scopedInstalledCount: visibleInstalledCount,
    allCount: buckets.counts.all,
    allInstalledCount: installedMatches.total,
    scopedHasMorePages: buckets.scopedHasMorePages,
  })

  const useScopedPager =
    effectiveKind !== 'all' &&
    !showingOtherCategoryFallback &&
    buckets.scopedCommunityScope !== null
  const activeCommunityScope = useScopedPager
    ? buckets.scopedCommunityScope
    : buckets.communityScope
  const activeHasMorePages = useScopedPager ? buckets.scopedHasMorePages : buckets.hasMorePages
  const activeLoadingMore = useScopedPager ? buckets.scopedLoadingMore : buckets.loadingMore
  const activeMoreError = useScopedPager ? buckets.scopedMoreError : buckets.moreError

  const loadMoreCommunity = () => {
    if (!activeCommunityScope || activeLoadingMore) return
    void useMarketplaceStore.getState().loadMoreCommunity(activeCommunityScope)
  }

  const formatCount = (count: number, open: boolean): string | number =>
    open ? t('sections.countOpen', { count }) : count

  const subtitle: ReactNode = (() => {
    if (effectiveKind !== 'all') {
      if (showingOtherCategoryFallback) {
        const otherTotal = buckets.counts.all + installedMatches.total
        return t('search.scopedOtherCategoriesSubtitle', {
          kind: kindTitle(effectiveKind),
          total: formatCount(otherTotal, buckets.hasMorePages),
        })
      }
      const scopedTotal = activeEntries.length
      const scopedDisplay = formatCount(scopedTotal, buckets.scopedHasMorePages)
      if ((scopedTotal > 0 || buckets.scopedHasMorePages) && visibleInstalledCount > 0) {
        return t('search.scopedSubtitleWithInstalled', {
          kind: kindTitle(effectiveKind),
          total: scopedDisplay,
          installed: visibleInstalledCount,
        })
      }
      if (scopedTotal > 0 || buckets.scopedHasMorePages) {
        return t('search.scopedSubtitle', {
          kind: kindTitle(effectiveKind),
          total: scopedDisplay,
        })
      }
      if (visibleInstalledCount > 0) {
        return t('search.installedOnlySubtitle', { installed: visibleInstalledCount })
      }
      return undefined
    }
    const total = buckets.counts.all
    const totalDisplay = formatCount(total, buckets.hasMorePages)
    const installed = installedMatches.total
    if ((total > 0 || buckets.hasMorePages) && installed > 0) {
      return t('search.resultsSubtitleWithInstalled', { total: totalDisplay, installed })
    }
    if (total > 0 || buckets.hasMorePages) {
      return t('search.resultsSubtitle', { total: totalDisplay })
    }
    if (installed > 0) return t('search.installedOnlySubtitle', { installed })
    return undefined
  })()

  // Says where it looked too, since Local mode skips Kettu's catalog and the Registry requires 3+ chars.
  const noneText = (() => {
    if (catalogOff) {
      if (effectiveKind === 'all' || effectiveKind === 'mcp') {
        if (buckets.registry === 'searched') {
          return t(effectiveKind === 'mcp' ? 'search.localSearchedMcp' : 'search.localSearchedAll')
        }
        if (buckets.registry === 'short') return t('search.localSearchedShort')
        if (buckets.registry === 'failed') return t('search.localSearchedFailed')
      }
      if (effectiveKind === 'skills') return t('search.localSearchedSkills')
      return t('search.localSearchedInstalledOnly')
    }
    if (effectiveKind === 'all' || effectiveKind === 'mcp') {
      if (buckets.registry === 'searched') return t('search.searchedRegistry')
      if (buckets.registry === 'short') return t('search.searchedShort')
      if (buckets.registry === 'failed') return t('search.searchedFailed')
    }
    return t('search.searchedMarketplace')
  })()

  const hasAnyMatches =
    buckets.counts.all > 0 ||
    installedMatches.total > 0 ||
    buckets.hasMorePages ||
    buckets.scopedHasMorePages ||
    buckets.loadingMore ||
    buckets.scopedLoadingMore ||
    Boolean(buckets.moreError || buckets.scopedMoreError)
  const primaryOtherMatch =
    otherOnlyMatches.find((match) => match.hostOnline) ?? otherOnlyMatches[0] ?? null

  return (
    <>
      <MarketPageHead title={t('search.resultsTitle', { query })} subtitle={subtitle} />

      {hasAnyMatches && (
        <div
          className="mk4-filters"
          style={{ marginTop: 18 }}
          role="group"
          aria-label={t('page.search')}
        >
          {chips.map((chip) => (
            <button
              key={chip.kind}
              type="button"
              className="mx-fchip"
              aria-pressed={chip.selected}
              onClick={() => setKind(chip.kind)}
            >
              <span>{chip.kind === 'all' ? t('page.tabs.all') : kindTitle(chip.kind)}</span>
              <small>{formatCount(chip.count, chip.open)}</small>
            </button>
          ))}
        </div>
      )}

      {!showingOtherCategoryFallback && (
        <SearchInstalledSection query={query} kind={effectiveKind} matches={installedMatches} />
      )}

      {showingOtherCategoryFallback && effectiveKind !== 'all' ? (
        <>
          <div className="mx-search-fallback" role="status">
            <div className="mx-search-fallback__body">
              <Icon icon={InformationCircleIcon} size={16} />
              <span>
                {t('search.noneInCategoryOtherHave', {
                  kind: kindTitle(effectiveKind),
                  query,
                })}
              </span>
            </div>
            <Button size="sm" variant="secondary" onClick={() => setKind('all')}>
              {t('search.viewAllResults')}
            </Button>
          </div>

          <SearchInstalledSection query={query} kind="all" matches={installedMatches} />

          {SEARCH_GROUP_ORDER.map((groupKind) => {
            const entries = buckets.byKind[groupKind]
            if (entries.length === 0) return null
            const totalForKind = buckets.counts[groupKind]
            const totalDisplay = formatCount(totalForKind, buckets.hasMorePages && totalForKind > 0)
            const showAllBtn = entries.length > SEARCH_GROUP_PREVIEW
            const preview = entries.slice(0, SEARCH_GROUP_PREVIEW)
            return (
              <section key={groupKind} className="mx-dsec">
                <div className="mx-sechead">
                  <h2>{kindTitle(groupKind)}</h2>
                  <span className="mx-sechead__n">{totalDisplay}</span>
                  {showAllBtn && (
                    <div className="mx-sechead__end">
                      <button type="button" className="mx-more" onClick={() => setKind(groupKind)}>
                        <span>{t('search.showAllCount', { count: totalDisplay })}</span>
                        <Icon icon={ArrowRight01Icon} size={14} />
                      </button>
                    </div>
                  )}
                </div>
                <DiscoverRowColumns
                  entries={preview}
                  tab={groupKind}
                  presenceCounts={presenceCounts}
                  query={query}
                />
              </section>
            )
          })}
        </>
      ) : activeEntries.length === 0 && activePending ? (
        <section className="mx-dsec">
          <FeaturedRow entries={[]} pending={3} tab={effectiveKind} />
        </section>
      ) : activeEntries.length === 0 && visibleInstalledCount === 0 ? (
        <div className="ui-as-rise ui-as-int-empty">
          {searchFailedEmpty(buckets, installedMatches.total) ? (
            <SearchFailed query={query} buckets={buckets} />
          ) : activeHasMorePages ? (
            <EmptyState
              title={t('search.noneLoadedYetTitle')}
              text={
                effectiveKind === 'all'
                  ? t('search.noneLoadedYetAll', { query })
                  : t('search.noneLoadedYet', { kind: kindTitle(effectiveKind), query })
              }
            />
          ) : (
            <SearchNothing title={t('search.noneTitle', { query })} text={noneText} />
          )}
        </div>
      ) : activeEntries.length === 0 ? null : effectiveKind === 'all' ? (
        <>
          {buckets.bestMatches.length > 0 && (
            <section className="mx-dsec" style={{ marginTop: 26 }}>
              <div className="mx-sechead">
                <h2>{t('search.bestMatches')}</h2>
              </div>
              <div className="mx-best">
                {buckets.bestMatches.map((entry) => {
                  const pKey = presenceCounts ? presenceKeyOf(entry) : null
                  const presence = pKey ? presenceCounts?.get(pKey) : undefined
                  const alsoCount = presence && presence.otherCount > 0 ? presence.total : undefined
                  return (
                    <DiscoverEntryItem
                      key={entry.key}
                      entry={entry}
                      tab="all"
                      variant="hit"
                      alsoCount={alsoCount}
                      query={query}
                    />
                  )
                })}
              </div>
            </section>
          )}

          {SEARCH_GROUP_ORDER.map((groupKind) => {
            const entries = buckets.remainingByKind[groupKind]
            if (entries.length === 0) return null
            const totalForKind = buckets.counts[groupKind]
            const totalDisplay = formatCount(totalForKind, buckets.hasMorePages && totalForKind > 0)
            const showAllBtn =
              entries.length > SEARCH_GROUP_PREVIEW || entries.length < totalForKind
            const preview = entries.slice(0, SEARCH_GROUP_PREVIEW)
            return (
              <section key={groupKind} className="mx-dsec">
                <div className="mx-sechead">
                  <h2>{kindTitle(groupKind)}</h2>
                  <span className="mx-sechead__n">{totalDisplay}</span>
                  {showAllBtn && (
                    <div className="mx-sechead__end">
                      <button type="button" className="mx-more" onClick={() => setKind(groupKind)}>
                        <span>{t('search.showAllCount', { count: totalDisplay })}</span>
                        <Icon icon={ArrowRight01Icon} size={14} />
                      </button>
                    </div>
                  )}
                </div>
                <DiscoverRowColumns
                  entries={preview}
                  tab={groupKind}
                  presenceCounts={presenceCounts}
                  query={query}
                />
              </section>
            )
          })}
        </>
      ) : (
        <section className="mx-dsec">
          <div className="mx-sechead">
            <h2>{kindTitle(effectiveKind)}</h2>
            <span className="mx-sechead__n">
              {formatCount(
                activeEntries.length,
                buckets.scopedHasMorePages && activeEntries.length > 0,
              )}
            </span>
          </div>
          <PagedRows
            list="search"
            entries={activeEntries}
            scopeKey={`${effectiveKind}|${query}`}
            tab={effectiveKind}
            presenceCounts={presenceCounts}
            query={query}
          />
        </section>
      )}

      {activeCommunityScope && activeMoreError ? (
        <div className="mx-pager-wrap">
          <div className="mx-pager-error" role="status">
            <span>{t('notes.communityMore', { error: activeMoreError })}</span>
            <Button
              size="sm"
              variant="secondary"
              loading={activeLoadingMore}
              disabled={activeLoadingMore}
              onClick={loadMoreCommunity}
            >
              {t('pagination.retry')}
            </Button>
          </div>
        </div>
      ) : activeCommunityScope && activeHasMorePages ? (
        <div className="mx-loadmore">
          <Button
            size="sm"
            variant="secondary"
            loading={activeLoadingMore}
            disabled={activeLoadingMore}
            onClick={loadMoreCommunity}
          >
            {t('more.load')}
          </Button>
        </div>
      ) : null}

      {primaryOtherMatch && (
        <p className="mk4-note">
          <Icon icon={InformationCircleIcon} size={15} />
          <span>
            {otherOnlyMatches.length === 1
              ? t('computers.search.otherOnlyOne', {
                  item: primaryOtherMatch.thingName,
                  computer: primaryOtherMatch.hostName,
                })
              : t('computers.search.otherOnlyMany', {
                  count: otherOnlyMatches.length,
                  item: primaryOtherMatch.thingName,
                  computer: primaryOtherMatch.hostName,
                })}{' '}
            {primaryOtherMatch.hostOnline && (
              <button
                type="button"
                className="mk4-note__link"
                onClick={() => selectHost(primaryOtherMatch.hostId)}
              >
                {t('computers.search.switchToSee', { computer: primaryOtherMatch.hostName })}
              </button>
            )}
          </span>
        </p>
      )}

      <div className="mx-tailnote">
        <Icon icon={InformationCircleIcon} size={16} />
        <span className="mx-tailnote__text">{t('search.tailNote')}</span>
        <Button
          size="sm"
          variant="secondary"
          icon={<Icon icon={Add01Icon} size={14} />}
          onClick={onOpenAddGithub}
        >
          {t('search.addFromGithub')}
        </Button>
      </div>
    </>
  )
}
