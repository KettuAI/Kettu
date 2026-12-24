// Marketplace directory content: Discover home shelves, kind pages (Plugins, Skills, MCP servers,
// Workflows, Themes), unified Search results, and Installed view inside the rail layout.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { PartBoundary } from '@renderer/components/part-boundary'
import type { SkillRepository } from '@shared/marketplace'
import { ArrowLeft01Icon, ArrowRight01Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PublishableKind } from '@shared/market-publish'
import { PROTOCOL_BRIDGE_PLUGIN_ID } from '@shared/native-plugins'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import {
  useCloudOffHere,
  useMarketplaceCatalogOffHere,
} from '@renderer/features/settings/use-cloud-off-here'
import { mediumAgo } from '@renderer/lib/format'
import { isWeb } from '@renderer/lib/platform'
import { useAccountStore } from '@renderer/stores/account'
import { loadHostThemes, LOCAL_SCOPE, useHostScope } from '@renderer/stores/host-scope'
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
import { LocalCatalogOffCard } from './catalog-off-card'
import {
  buildDiscoverAllSections,
  buildSearchBuckets,
  buildThemesGalleryModel,
  searchFailedEmpty,
  type CatalogSort,
  type DiscoverKind,
  type DiscoverSectionModel,
  type DiscoverSources,
  type SearchBuckets,
  type ThemeModeFilter,
} from './discover-model'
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
import { MarketPageHead, MarketRailToggleButton } from './market-rail'
import { useMarketplaceScopeInfo } from './multi-host'
import { useNativePlugins, useNativePluginsStore } from './native-plugin-hooks'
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
          : tab === 'themes'
            ? 'theme'
            : null

function communityScopeFor(tab: MarketplaceTab, query: string): CommunityScope {
  const kind = tabToPublishKind(tab)
  const q = query.slice(0, SEARCH_MAX)
  // Search always loads the unified community scope so kind filters show true counts across all kinds.
  if (q) return { q }
  return kind ? { kind } : {}
}

const EMPTY_COMMUNITY_PAGES: DiscoverSources['communityPages'] = {}

function useDiscoverSources(): DiscoverSources {
  const { hostId, useMarketplaceStore } = useHostScope()
  const { hasMultipleComputers } = useMarketplaceScopeInfo()
  const catalogOff = useMarketplaceCatalogOffHere()
  const scopedCatalog = useMarketplaceStore((s) => s.catalog)
  const scopedCatalogError = useMarketplaceStore((s) => s.catalogError)
  const localCatalog = LOCAL_SCOPE.useMarketplaceStore((s) => s.catalog)
  const localCatalogError = LOCAL_SCOPE.useMarketplaceStore((s) => s.catalogError)
  const catalog = scopedCatalog ?? (hostId !== null ? localCatalog : null)
  const catalogPending = !catalog && !scopedCatalogError && (hostId === null || !localCatalogError)

  const scopedSkills = useMarketplaceStore((s) => s.skills)
  const scopedSkillsError = useMarketplaceStore((s) => s.skillsError)
  const localSkills = LOCAL_SCOPE.useMarketplaceStore((s) => s.skills)
  const localSkillsError = LOCAL_SCOPE.useMarketplaceStore((s) => s.skillsError)
  const skills = scopedSkills ?? (hostId !== null ? localSkills : null)
  const skillsPending = !skills && !scopedSkillsError && (hostId === null || !localSkillsError)

  const scopedSearch = useMarketplaceStore((s) => s.search)
  const localSearch = LOCAL_SCOPE.useMarketplaceStore((s) => s.search)
  const search = scopedSearch ?? (hostId !== null ? localSearch : null)

  const { entries: workflows, loaded: workflowsLoaded } = useWorkflows()
  const workflowsPending = !workflowsLoaded
  const nativeAll = useNativePlugins()
  const nativePlugins = useMemo(
    // The protocol converter installs itself when a provider needs it, so it is never offered.
    // With 2+ computers, keep desktop native plugins visible on remote targets so rows can show
    // "Not on <platform>" or "Install on <name> itself" instead of disappearing.
    () =>
      !isWeb
        ? hostId === null
          ? nativeAll.plugins.filter((p) => p.compatible && p.id !== PROTOCOL_BRIDGE_PLUGIN_ID)
          : hasMultipleComputers
            ? nativeAll.plugins.filter((p) => p.id !== PROTOCOL_BRIDGE_PLUGIN_ID)
            : []
        : [],
    [hostId, hasMultipleComputers, nativeAll.plugins],
  )
  const featuredPicks = useMarketplaceStore((s) => s.featuredPicks)
  useEffect(() => {
    if (!catalogOff) void useMarketplaceStore.getState().loadFeatured()
  }, [catalogOff, useMarketplaceStore])
  const rawCommunityPages = useMarketplaceStore((s) => s.communityPages)
  const localCommunityPages = LOCAL_SCOPE.useMarketplaceStore((s) => s.communityPages)
  const mergedCommunityPages = useMemo(() => {
    if (catalogOff) return EMPTY_COMMUNITY_PAGES
    if (hostId === null) return rawCommunityPages
    return { ...localCommunityPages, ...rawCommunityPages }
  }, [catalogOff, hostId, localCommunityPages, rawCommunityPages])

  return useMemo(
    () => ({
      catalog,
      catalogPending,
      skills,
      skillsPending,
      workflows,
      workflowsPending,
      nativePlugins,
      search,
      communityPages: mergedCommunityPages,
      catalogOff,
      ...(featuredPicks && !catalogOff ? { featuredPicks } : {}),
    }),
    [
      featuredPicks,
      catalog,
      catalogPending,
      skills,
      skillsPending,
      workflows,
      workflowsPending,
      nativePlugins,
      search,
      mergedCommunityPages,
      catalogOff,
    ],
  )
}

export function Directory({
  tab,
  subtab,
  forceSearch = false,
  onOpenAddGithub,
  onOpenImport,
}: {
  tab: MarketplaceTab
  subtab: MarketplaceInstalledTab
  forceSearch?: boolean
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
  const discoverKind: DiscoverKind =
    tab === 'plugins' || tab === 'skills' || tab === 'mcp' || tab === 'workflow' || tab === 'themes'
      ? tab
      : 'all'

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

  const communityKey = !isInstalledView
    ? communityScopeKey(communityScopeFor(isSearching ? 'all' : tab, activeSearchQuery))
    : null
  useEffect(() => {
    const store = useMarketplaceStore.getState()
    if (!activeSearchQuery) store.clearCommunitySearch()
    if (catalogOff) {
      if (Object.keys(store.communityPages).length > 0) {
        useMarketplaceStore.setState({ communityPages: {} })
      }
      return
    }
    if (communityKey !== null) {
      store.ensureCommunity(communityScopeFor(isSearching ? 'all' : tab, activeSearchQuery))
    }
    // communityKey tracks tab and activeSearchQuery together.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [communityKey, catalogOff, useMarketplaceStore])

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
      if (communityKey !== null && communityKey !== communityScopeKey({})) {
        void store.loadCommunity(
          communityScopeFor(isSearching ? 'all' : tab, activeSearchQuery),
          true,
        )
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
      if (communityKey !== null && communityKey !== communityScopeKey({})) {
        void store.loadCommunity(
          communityScopeFor(isSearching ? 'all' : tab, activeSearchQuery),
          true,
        )
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountState, cloudOff, catalogOff, scope.hostId, useMarketplaceStore])

  const discoverSources = useDiscoverSources()
  const searchBuckets = useMemo(
    () =>
      isSearching
        ? buildSearchBuckets(discoverSources, activeSearchQuery, registry, i18n.language)
        : null,
    [isSearching, discoverSources, activeSearchQuery, registry, i18n.language],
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
            installedMatches={installedMatches}
            expandedSectionId={expandedSectionId}
            onExpandSection={onExpandSection}
            onOpenAddGithub={onOpenAddGithub}
          />
        )}
      </MarketAway>
    </div>
  )
}

function AppearanceKindPage({
  src,
  communityAvatarPacks,
}: {
  src: DiscoverSources
  communityAvatarPacks: DiscoverSources['communityPages'][string]['items']
}) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const [filter, setFilter] = useListMemory<AppearanceFilter>('themes.filter', 'all')
  const [sort, setSort] = useListMemory<CatalogSort>('themes.sort', 'popular')
  const [mode, setMode] = useListMemory<ThemeModeFilter>('themes.mode', 'all')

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
        end={filter !== 'avatars' ? <SortDropdown sort={sort} onChange={setSort} /> : undefined}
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
  installedMatches,
  expandedSectionId,
  onExpandSection,
  onOpenAddGithub,
}: {
  kind: DiscoverKind
  query: string
  registry: string | null
  src: DiscoverSources
  searchBuckets: SearchBuckets | null
  installedMatches: InstalledSearchMatches
  expandedSectionId: string | null
  onExpandSection: (id: string | null) => void
  onOpenAddGithub: () => void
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
        communityScope={searchBuckets?.communityScope ?? undefined}
        searchFailed={
          searchBuckets !== null && searchFailedEmpty(searchBuckets, installedMatches.total)
        }
        src={src}
      />

      {isSearching && searchBuckets ? (
        <DiscoverSearchView
          query={query}
          buckets={searchBuckets}
          installedMatches={installedMatches}
          onOpenAddGithub={onOpenAddGithub}
        />
      ) : kind === 'skills' ? (
        <SkillsKindPage src={src} />
      ) : kind === 'mcp' ? (
        <McpKindPage src={src} />
      ) : kind === 'plugins' ? (
        <PluginsKindPage src={src} />
      ) : kind === 'workflow' ? (
        <WorkflowsKindPage src={src} />
      ) : kind === 'themes' ? (
        <AppearanceKindPage src={src} communityAvatarPacks={communityAvatarPacks} />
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
