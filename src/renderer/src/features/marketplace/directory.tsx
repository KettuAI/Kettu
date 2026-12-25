// Marketplace directory content: Discover home shelves, kind pages (Plugins, Skills, MCP servers,
// Workflows, Themes), unified Search results, and Installed view inside the rail layout.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { PartBoundary } from '@renderer/components/part-boundary'
import type { SkillRepository } from '@shared/marketplace'
import { ArrowLeft01Icon, ArrowRight01Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PublishableKind } from '@shared/market-publish'
import {
  communitySortFor,
  type CatalogSort,
  type DiscoverSearchKind,
  type SmartAddKind,
  type SmartAddTab,
  type SortableMarketCategory,
} from '@shared/marketplace-discover'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import {
  useCloudOffHere,
  useMarketplaceCatalogOffHere,
} from '@renderer/features/settings/use-cloud-off-here'
import { mediumAgo } from '@renderer/lib/format'
import { isWeb } from '@renderer/lib/platform'
import { useAccountStore } from '@renderer/stores/account'
import { loadHostThemes, useHostScope } from '@renderer/stores/host-scope'
import {
  SEARCH_MAX,
  SEARCH_MIN,
  communityScopeKey,
  type CommunityScope,
} from '@renderer/stores/marketplace'
import {
  setMarketplaceSubtab,
  type MarketplaceInstalledTab,
  type MarketplaceTab,
} from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { AppearanceDiscoverView, type AppearanceFilter } from './avatar-packs-ui'
import { CardsKindPage } from './cards-page'
import { LocalCatalogOffCard } from './catalog-off-card'
import {
  buildDiscoverAllSections,
  buildSearchBuckets,
  buildThemesGalleryModel,
  searchFailedEmpty,
  type DiscoverKind,
  type DiscoverSectionModel,
  type DiscoverSources,
  type SearchBuckets,
  type ThemeModeFilter,
} from './discover-model'
import { useDiscoverSources } from './discover-sources'
import {
  DiscoverRowColumns,
  DiscoverSearchView,
  FeaturedRow,
  McpKindPage,
  PagedRows,
  PluginsKindPage,
  SkillsKindPage,
  SortDropdown,
  WorkflowsKindPage,
} from './discover-views'
import { MarketHeaderAddButton, MarketPageHead, MarketRailToggleButton } from './market-rail'
import { useCategorySort, useCategorySortPrefs } from './market-sort-prefs'
import { useNativePluginsStore } from './native-plugin-hooks'
import { notifyMarketUpdateCheckCompleted } from './needs-inbox-store'
import { InstalledView, YourListingsPage } from './lazy-views'
import { useListMemory } from './list-memory'
import { MarketAway } from './parts'
import { QuietNote, SkeletonSection } from './rows'
import { useInstalledSearchMatches, type InstalledSearchMatches } from './search-installed-hooks'
import { ThemesGalleryView } from './theme-gallery'
import { retryWorkflows, useWorkflows } from './workflow-actions'

const SEARCH_DELAY_MS = 260

const tabToPublishKind = (tab: MarketplaceTab): PublishableKind | null =>
  tab === 'plugins'
    ? 'agent-plugin'
    : tab === 'skills'
      ? 'skill'
      : tab === 'mcp'
        ? 'mcp-server'
        : tab === 'workflow'
          ? 'workflow'
          : tab === 'cards'
            ? 'card'
            : tab === 'themes'
              ? 'theme'
              : null

function communityScopeFor(
  tab: MarketplaceTab,
  query: string,
  sortPrefs?: Readonly<Record<SortableMarketCategory, CatalogSort>>,
): CommunityScope {
  const kind = tabToPublishKind(tab)
  const q = query.slice(0, SEARCH_MAX)
  // Search loads the unified community scope so kind chips show counts across all categories.
  if (q) return { q }
  if (!kind) return {}
  const sort = sortPrefs ? communitySortFor(sortPrefs[tab as SortableMarketCategory]) : undefined
  return sort ? { kind, sort } : { kind }
}

export function Directory({
  tab,
  subtab,
  forceSearch = false,
  searchKind = 'all',
  onSearchKindChange,
  onOpenAdd,
  onOpenAddGithub,
  onOpenImport,
}: {
  tab: MarketplaceTab
  subtab: MarketplaceInstalledTab
  forceSearch?: boolean
  searchKind?: DiscoverSearchKind
  onSearchKindChange?: (next: DiscoverSearchKind) => void
  onOpenAdd?: (options?: { kind?: SmartAddKind; tab?: SmartAddTab }) => void
  onOpenAddGithub: () => void
  onOpenImport?: (targetHostId?: string | null) => void
}) {
  const { i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const hostAway = useHostAway(scope.hostId)
  const chosenOffline = hostAway !== null
  const { useMarketplaceStore } = scope
  const query = useMarketplaceStore((s) => s.query)
  const [expanded, setExpanded] = useListMemory<{ scopeKey: string; id: string } | null>(
    'section',
    null,
  )

  const q = query.trim()
  const isSearching = forceSearch || q.length > 0
  const isInstalledView = !isSearching && tab === 'installed'
  const discoverKind: DiscoverKind = tab === 'installed' || tab === 'published' ? 'all' : tab

  // Prefetch secondary rail pages while idle to avoid skeleton flashes on first switch.
  useEffect(() => {
    const prefetch = () => {
      void InstalledView.preload().catch(() => {})
      void YourListingsPage.preload().catch(() => {})
    }
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(prefetch, { timeout: 600 })
      return () => window.cancelIdleCallback(id)
    }
    const timer = window.setTimeout(prefetch, 150)
    return () => window.clearTimeout(timer)
  }, [])

  const [debouncedQuery, setDebouncedQuery] = useState(q)
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(q), q ? SEARCH_DELAY_MS : 0)
    return () => clearTimeout(timer)
  }, [q])

  const activeSearchQuery = isSearching ? debouncedQuery || q : ''

  const expandScopeKey = `${tab}|${activeSearchQuery}`
  const expandedSectionId = expanded?.scopeKey === expandScopeKey ? expanded.id : null
  const onExpandSection = (id: string | null) =>
    setExpanded(id ? { scopeKey: expandScopeKey, id } : null)

  const registry =
    isSearching && debouncedQuery.length >= SEARCH_MIN ? debouncedQuery.slice(0, SEARCH_MAX) : null

  useEffect(() => {
    const store = useMarketplaceStore.getState()
    if (registry === null) {
      store.clearSearch()
      return
    }
    if (
      store.search?.query === registry &&
      (store.search.result !== null || store.search.loading)
    ) {
      return
    }
    void store.find(registry)
  }, [registry, useMarketplaceStore])

  // Refresh community pages when account sign-in, cloud mode, or Local-mode catalog switch changes.
  const accountState = useAccountStore((s) => s.status?.state ?? null)
  const cloudOff = useCloudOffHere()
  const catalogOff = useMarketplaceCatalogOffHere()
  const sortPrefs = useCategorySortPrefs()

  const effectiveSearchKind: DiscoverSearchKind = isSearching ? searchKind : 'all'
  const primaryCommunityScope = !isInstalledView
    ? communityScopeFor(isSearching ? 'all' : tab, activeSearchQuery, sortPrefs)
    : null
  const communityKey = primaryCommunityScope ? communityScopeKey(primaryCommunityScope) : null
  const scopedSearchPublishKind =
    isSearching && effectiveSearchKind !== 'all' ? tabToPublishKind(effectiveSearchKind) : null
  const scopedSearchScope: CommunityScope | null =
    isSearching && activeSearchQuery && scopedSearchPublishKind
      ? { kind: scopedSearchPublishKind, q: activeSearchQuery.slice(0, SEARCH_MAX) }
      : null
  const scopedCommunityKey = scopedSearchScope ? communityScopeKey(scopedSearchScope) : null

  useEffect(() => {
    const store = useMarketplaceStore.getState()
    if (!activeSearchQuery) store.clearCommunitySearch()
    if (catalogOff) {
      if (Object.keys(store.communityPages).length > 0) {
        useMarketplaceStore.setState({ communityPages: {} })
      }
      return
    }
    if (primaryCommunityScope !== null) {
      store.ensureCommunity(primaryCommunityScope)
    }
    if (scopedSearchScope !== null) {
      store.ensureCommunity(scopedSearchScope)
    }
    // communityKey & scopedCommunityKey encode tab, sort, searchKind and activeSearchQuery together.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [communityKey, scopedCommunityKey, catalogOff, useMarketplaceStore])

  const prevCatalogOff = useRef(catalogOff)
  useEffect(() => {
    const catalogToggled = prevCatalogOff.current !== catalogOff
    prevCatalogOff.current = catalogOff
    if (catalogOff) {
      if (Object.keys(useMarketplaceStore.getState().communityPages).length > 0) {
        useMarketplaceStore.setState({ communityPages: {} })
      }
      return
    }
    if (catalogToggled) {
      const store = useMarketplaceStore.getState()
      useMarketplaceStore.setState({ communityPages: {} })
      void store.loadCommunity({}, true)
      void store.loadFeatured(true)
      if (primaryCommunityScope !== null && communityKey !== communityScopeKey({})) {
        void store.loadCommunity(primaryCommunityScope, true)
      }
      if (scopedSearchScope !== null) {
        void store.loadCommunity(scopedSearchScope, true)
      }
      if (tab === 'themes') {
        void store.loadCommunity({ kind: 'avatar-pack' }, true)
      }
      void store.loadCommunityInstalled(true)
      return
    }
    if (scope.hostId !== null || accountState === null) return
    const expected = accountState === 'signed-in' && !cloudOff
    const store = useMarketplaceStore.getState()
    const stale = Object.values(store.communityPages).some(
      (page) => !page.loading && page.signedIn !== expected,
    )
    if (stale) {
      useMarketplaceStore.setState({ communityPages: {} })
      void store.loadCommunity({}, true)
      if (primaryCommunityScope !== null && communityKey !== communityScopeKey({})) {
        void store.loadCommunity(primaryCommunityScope, true)
      }
      if (scopedSearchScope !== null) {
        void store.loadCommunity(scopedSearchScope, true)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountState, cloudOff, catalogOff, scope.hostId, useMarketplaceStore])

  const discoverSources = useDiscoverSources()
  const searchBuckets = useMemo(
    () =>
      isSearching
        ? buildSearchBuckets(
            discoverSources,
            activeSearchQuery,
            registry,
            i18n.language,
            effectiveSearchKind,
          )
        : null,
    [isSearching, discoverSources, activeSearchQuery, registry, i18n.language, effectiveSearchKind],
  )
  const installedMatches = useInstalledSearchMatches(isSearching ? activeSearchQuery : '')

  const checkingUpdates = useMarketplaceStore((s) => s.checkingUpdates)
  const singleLastCheckedAt = useMarketplaceStore((s) => s.lastCheckedAt)
  const nativePlugins = useNativePluginsStore((s) => s.plugins)
  const localDesktop = scope.hostId === null && !isWeb
  const latestCheckedAt = useMemo(() => {
    let latest = singleLastCheckedAt ?? 0
    if (localDesktop) {
      for (const np of nativePlugins) {
        if (np.lastCheckedAt && np.lastCheckedAt > latest) latest = np.lastCheckedAt
      }
    }
    return latest > 0 ? latest : null
  }, [singleLastCheckedAt, localDesktop, nativePlugins])

  const handleCheckAllUpdates = () => {
    if (chosenOffline) return
    notifyMarketUpdateCheckCompleted()
    const hasSkills = scope.useSettingsStore.getState().settings.marketplace.skills.length > 0
    void loadHostThemes(scope.hostId, true)
    void useMarketplaceStore.getState().checkAllUpdates({
      hasSkills,
      checkNative: localDesktop ? () => useNativePluginsStore.getState().checkUpdates() : undefined,
    })
  }

  return (
    <div className="ui-as-integrations k-mkt mx">
      <MarketAway>
        {isInstalledView ? (
          <PartBoundary fallback={<SkeletonSection />}>
            <InstalledView
              query=""
              subtab={subtab}
              onSubtabChange={(next) => setMarketplaceSubtab(next)}
              onOpenAdd={onOpenAdd}
              onOpenImport={onOpenImport ?? (() => {})}
              checkingUpdates={checkingUpdates}
              latestCheckedAt={latestCheckedAt}
              checkUpdatesDisabled={chosenOffline}
              onCheckAllUpdates={handleCheckAllUpdates}
            />
          </PartBoundary>
        ) : (
          <DiscoverBody
            kind={isSearching ? 'all' : discoverKind}
            query={isSearching ? q : ''}
            registry={registry}
            src={discoverSources}
            searchBuckets={searchBuckets}
            searchKind={effectiveSearchKind}
            onSearchKindChange={onSearchKindChange}
            installedMatches={installedMatches}
            expandedSectionId={expandedSectionId}
            onExpandSection={onExpandSection}
            onOpenAdd={onOpenAdd}
            onOpenAddGithub={onOpenAddGithub}
            sortPrefs={sortPrefs}
          />
        )}
      </MarketAway>
    </div>
  )
}

function AppearanceKindPage({
  src,
  communityAvatarPacks,
  onOpenAdd,
}: {
  src: DiscoverSources
  communityAvatarPacks: DiscoverSources['communityPages'][string]['items']
  onOpenAdd?: (options?: { kind?: SmartAddKind; tab?: SmartAddTab }) => void
}) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const [filter, setFilter] = useListMemory<AppearanceFilter>('themes.filter', 'all')
  const [sort, setSort] = useCategorySort('themes')
  const [mode, setMode] = useListMemory<ThemeModeFilter>('themes.mode', 'all')
  const addKind: SmartAddKind = filter === 'avatars' ? 'avatars' : 'themes'

  const themesSummary = useMemo(() => {
    const model = buildThemesGalleryModel(
      src,
      { mode: 'all', sort, includeBuiltIn: scope.hostId === null },
      i18n.language,
    )
    return { count: model.modeCounts.all, isOpen: model.totalIsOpen }
  }, [src, sort, scope.hostId, i18n.language])

  return (
    <>
      <MarketPageHead
        title={t('page.tabs.themes')}
        subtitle={t('kindIntro.themes')}
        end={
          <>
            {filter !== 'avatars' && <SortDropdown sort={sort} onChange={setSort} />}
            {onOpenAdd && (
              <MarketHeaderAddButton
                kind={addKind}
                disabled={offline}
                onClick={() => onOpenAdd({ kind: addKind })}
              />
            )}
          </>
        }
      />
      <AppearanceDiscoverView
        filter={filter}
        onFilterChange={setFilter}
        communityAvatarPacks={communityAvatarPacks}
        themesCount={themesSummary.count}
        themesCountOpen={themesSummary.isOpen}
        themesContent={
          <ThemesGalleryView
            src={src}
            sort={sort}
            mode={mode}
            onModeChange={setMode}
            showHeading={filter === 'all'}
          />
        }
      />
    </>
  )
}

function DiscoverBody({
  kind,
  query,
  registry,
  src,
  searchBuckets,
  searchKind,
  onSearchKindChange,
  installedMatches,
  expandedSectionId,
  onExpandSection,
  onOpenAdd,
  onOpenAddGithub,
  sortPrefs,
}: {
  kind: DiscoverKind
  query: string
  registry: string | null
  src: DiscoverSources
  searchBuckets: SearchBuckets | null
  searchKind: DiscoverSearchKind
  onSearchKindChange?: (next: DiscoverSearchKind) => void
  installedMatches: InstalledSearchMatches
  expandedSectionId: string | null
  onExpandSection: (id: string | null) => void
  onOpenAdd?: (options?: { kind?: SmartAddKind; tab?: SmartAddTab }) => void
  onOpenAddGithub: () => void
  sortPrefs: Readonly<Record<SortableMarketCategory, CatalogSort>>
}) {
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const { useMarketplaceStore } = useHostScope()
  const catalogOff = useMarketplaceCatalogOffHere()
  const isSearching = query.length > 0

  useEffect(() => {
    if (kind === 'themes' && !catalogOff) {
      void useMarketplaceStore.getState().loadCommunity({ kind: 'avatar-pack' })
    }
  }, [kind, catalogOff, useMarketplaceStore])

  const communityAvatarPacks = useMemo(() => {
    if (catalogOff) return []
    const scopeKey = communityScopeKey({ kind: 'avatar-pack' })
    return src.communityPages[scopeKey]?.items ?? []
  }, [catalogOff, src.communityPages])

  const sections = useMemo(() => {
    if (isSearching || kind !== 'all') return []
    return buildDiscoverAllSections(src, locale, { omitFeatured: catalogOff })
  }, [isSearching, kind, src, locale, catalogOff])

  const expandedSection = expandedSectionId
    ? (sections.find((s) => s.id === expandedSectionId) ?? null)
    : null

  return (
    <>
      <DiscoverNotes
        kind={kind}
        registry={registry}
        query={query}
        communityScope={
          isSearching
            ? (searchBuckets?.scopedCommunityScope ?? searchBuckets?.communityScope ?? undefined)
            : communityScopeFor(kind, query, sortPrefs)
        }
        searchFailed={
          searchBuckets !== null && searchFailedEmpty(searchBuckets, installedMatches.total)
        }
        src={src}
      />

      {isSearching && searchBuckets ? (
        <DiscoverSearchView
          query={query}
          buckets={searchBuckets}
          searchKind={searchKind}
          onSearchKindChange={onSearchKindChange}
          installedMatches={installedMatches}
          onOpenAddGithub={onOpenAddGithub}
        />
      ) : kind === 'skills' ? (
        <SkillsKindPage src={src} onOpenAdd={onOpenAdd} />
      ) : kind === 'mcp' ? (
        <McpKindPage src={src} onOpenAdd={onOpenAdd} />
      ) : kind === 'plugins' ? (
        <PluginsKindPage src={src} onOpenAdd={onOpenAdd} />
      ) : kind === 'workflow' ? (
        <WorkflowsKindPage src={src} onOpenAdd={onOpenAdd} />
      ) : kind === 'cards' ? (
        <CardsKindPage src={src} onOpenAdd={onOpenAdd} />
      ) : kind === 'themes' ? (
        <AppearanceKindPage
          src={src}
          communityAvatarPacks={communityAvatarPacks}
          onOpenAdd={onOpenAdd}
        />
      ) : expandedSection ? (
        <section className="mx-dsec">
          <div className="mx-crumb-row">
            <MarketRailToggleButton />
            <button type="button" className="mx-back" onClick={() => onExpandSection(null)}>
              <Icon icon={ArrowLeft01Icon} size={14} />
              <span>{t('v2.spaces.discover')}</span>
            </button>
          </div>
          <div className="mx-sechead" style={{ marginTop: 12 }}>
            <h2>{t(expandedSection.titleKey as 'sections.featured')}</h2>
            {expandedSection.showCount && (
              <span className="mx-sechead__n">{expandedSection.entries.length}</span>
            )}
            {expandedSection.subtitleKey && (
              <span className="mx-sechead__sub">
                {t(expandedSection.subtitleKey as 'redesign.sections.featuredSub')}
              </span>
            )}
          </div>
          <PagedRows
            list="section"
            entries={expandedSection.entries}
            scopeKey={expandedSection.id}
            tab="all"
          />
          {expandedSection.hasMorePages && expandedSection.communityScope && (
            <div className="mx-loadmore">
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  void useMarketplaceStore
                    .getState()
                    .loadMoreCommunity(expandedSection.communityScope!)
                }
              >
                {t('more.load')}
              </Button>
            </div>
          )}
        </section>
      ) : (
        <>
          <MarketPageHead title={t('v2.spaces.discover')} subtitle={t('rail.discoverSubtitle')} />

          {catalogOff && <LocalCatalogOffCard discover />}

          {sections.length === 0 ? (
            <div className="ui-as-rise ui-as-int-empty">
              <EmptyState title={t('catalog.emptyTitle')} text={t('catalog.emptyText')} />
            </div>
          ) : (
            <>
              {sections.map((section) => (
                <DiscoverSection
                  key={section.id}
                  section={section}
                  kind="all"
                  onSeeAll={() => onExpandSection(section.id)}
                />
              ))}
            </>
          )}
        </>
      )}
    </>
  )
}

function DiscoverSection({
  section,
  kind,
  onSeeAll,
}: {
  section: DiscoverSectionModel
  kind: DiscoverKind
  onSeeAll: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const isFeatured = section.id === 'featured'
  const limit = section.previewLimit
  const shown = limit ? section.entries.slice(0, limit) : section.entries
  const hasOverflow =
    !isFeatured &&
    (Boolean(limit && section.entries.length > limit) || Boolean(limit && section.hasMorePages))

  return (
    <section className="mx-dsec" style={isFeatured ? { marginTop: 22 } : undefined}>
      <div className="mx-sechead">
        <h2>{t(section.titleKey as 'sections.featured')}</h2>
        {section.showCount && section.entries.length > 0 && (
          <span className="mx-sechead__n">
            {section.hasMorePages
              ? t('sections.countOpen', { count: section.entries.length })
              : section.entries.length}
          </span>
        )}
        {section.subtitleKey && (
          <span className="mx-sechead__sub">
            {t(section.subtitleKey as 'redesign.sections.featuredSub')}
          </span>
        )}
        {hasOverflow && (
          <div className="mx-sechead__end">
            <button type="button" className="mx-more" onClick={onSeeAll}>
              <span>{t('redesign.sections.seeAll')}</span>
              <Icon icon={ArrowRight01Icon} size={14} />
            </button>
          </div>
        )}
      </div>

      {isFeatured ? (
        <FeaturedRow entries={shown} pending={section.pending} tab={kind} />
      ) : (
        <DiscoverRowColumns entries={shown} pending={section.pending} tab={kind} />
      )}

      {!limit && section.hasMorePages && section.communityScope && (
        <div className="mx-loadmore">
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              void useMarketplaceStore.getState().loadMoreCommunity(section.communityScope!)
            }
          >
            {t('more.load')}
          </Button>
        </div>
      )}
    </section>
  )
}

function DiscoverNotes({
  kind,
  registry,
  query,
  communityScope,
  searchFailed,
  src,
}: {
  kind: DiscoverKind
  registry: string | null
  query: string
  communityScope?: CommunityScope
  /** The page itself says that the search failed, and why. */
  searchFailed: boolean
  src: DiscoverSources
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useMarketplaceStore } = scope
  const catalogError = useMarketplaceStore((s) => s.catalogError)
  const skillsError = useMarketplaceStore((s) => s.skillsError)
  const store = useMarketplaceStore.getState
  const workflows = useWorkflows()
  const notes: ReactNode[] = []

  const showSkills = kind === 'all' || kind === 'skills'
  const showMcp = kind === 'all' || kind === 'mcp'

  if (
    showSkills &&
    ((skillsError && !src.skills) || (src.skills?.error && !src.skills.repositories))
  ) {
    notes.push(
      <QuietNote key="skills" action={<Retry onRetry={() => store().loadSkills(true)} />}>
        {t('notes.skills', { error: skillsError ?? src.skills?.error })}
      </QuietNote>,
    )
  }
  if (showSkills) {
    // One note for each reason, since a network's trouble or GitHub's limit fails many at once.
    const failed = new Map<string, SkillRepository[]>()
    for (const r of src.skills?.repositories ?? []) {
      if (r.error !== null) failed.set(r.error, [...(failed.get(r.error) ?? []), r])
    }
    for (const [error, repositories] of failed) {
      const [first] = repositories
      const retry = async () => {
        await Promise.all(repositories.map((r) => store().loadSkillRepository(r.id, true)))
      }
      notes.push(
        <QuietNote key={`skills:${error}`} action={<Retry onRetry={retry} />}>
          {repositories.length > 1
            ? t('notes.skillRepositories', { count: repositories.length, error })
            : t(first!.read ? 'notes.skillRepositoryStale' : 'notes.skillRepository', {
                repository: first!.id,
                error,
              })}
        </QuietNote>,
      )
    }
  }
  if (showMcp && (catalogError || src.catalog?.error)) {
    const fetchedAt = src.catalog?.fetchedAt ?? null
    notes.push(
      <QuietNote key="catalog" action={<Retry onRetry={() => store().loadCatalog(true)} />}>
        {!src.catalog?.sections.length
          ? t('notes.catalog', { error: catalogError ?? src.catalog?.error })
          : fetchedAt === null
            ? t('catalog.stale')
            : t('catalog.staleSince', { ago: mediumAgo(fetchedAt) })}
      </QuietNote>,
    )
  }
  if (
    (kind === 'all' || kind === 'workflow') &&
    workflows.error &&
    workflows.entries.length === 0
  ) {
    notes.push(
      <QuietNote key="workflows" action={<Retry onRetry={() => retryWorkflows(scope)} />}>
        {t('workflow.readFailed', { error: workflows.error })}
      </QuietNote>,
    )
  }
  const community = communityScope ?? communityScopeFor(kind, query)
  const communityFailure = src.communityPages[communityScopeKey(community)]?.error ?? null
  if (communityFailure && !searchFailed) {
    notes.push(
      <QuietNote
        key="community"
        action={<Retry onRetry={() => store().loadCommunity(community, true)} />}
      >
        {t('notes.community', { error: communityFailure })}
      </QuietNote>,
    )
  }
  const search = registry !== null && src.search?.query === registry ? src.search : null
  const searchError = search?.error ?? search?.result?.error ?? null
  if (showMcp && searchError && !searchFailed) {
    notes.push(
      <QuietNote key="search" action={<Retry onRetry={() => store().find(registry!)} />}>
        {t('notes.search', { error: searchError })}
      </QuietNote>,
    )
  }

  return notes.length > 0 ? <div className="k-mkt-notes">{notes}</div> : null
}

function Retry({ onRetry }: { onRetry: () => Promise<void> }) {
  const { t } = useTranslation('common')
  const [busy, setBusy] = useState(false)
  return (
    <Button
      size="sm"
      variant="ghost"
      loading={busy}
      icon={<Icon icon={RefreshIcon} size={14} />}
      onClick={() => {
        setBusy(true)
        void onRetry().finally(() => setBusy(false))
      }}
    >
      {t('actions.retry')}
    </Button>
  )
}
