// Marketplace directory content: Discover home shelves, kind pages (Plugins, Skills, MCP servers,
// Workflows, Themes), unified Search results, and Installed view inside the rail layout.

import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ArrowLeft01Icon, ArrowRight01Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PublishableKind } from '@shared/market-publish'
import { PROTOCOL_BRIDGE_PLUGIN_ID } from '@shared/native-plugins'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { mediumAgo } from '@renderer/lib/format'
import { isWeb } from '@renderer/lib/platform'
import { useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  SEARCH_MAX,
  SEARCH_MIN,
  communityScopeKey,
  type CommunityScope,
} from '@renderer/stores/marketplace'
import {
  setMarketplaceSubtab,
  setMarketplaceTab,
  type MarketplaceInstalledTab,
  type MarketplaceTab,
} from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { AppearanceDiscoverView } from './avatar-packs-ui'
import {
  buildDiscoverAllSections,
  buildKindDiscoverSections,
  buildSearchBuckets,
  buildWorkflowDiscoverSections,
  type DiscoverKind,
  type DiscoverSectionModel,
  type DiscoverSources,
  type SearchBuckets,
} from './discover-model'
import {
  DiscoverRowColumns,
  DiscoverSearchView,
  FeaturedRow,
  SkillsKindPage,
} from './discover-views'
import { MarketPageHead, MarketRailToggleButton } from './market-rail'
import { useMarketplaceScopeInfo, useMultiHostUpdateCheck } from './multi-host'
import { useNativePlugins, useNativePluginsStore } from './native-plugin-hooks'
import { MarketAway } from './parts'
import { openPublishFolder } from './publish-flow'
import { QuietNote, SkeletonSection } from './rows'
import { useInstalledSearchMatches, type InstalledSearchMatches } from './search-installed-hooks'
import { retryWorkflows, useWorkflows } from './workflow-actions'

const loadInstalledView = () => import('./installed')
const loadYourListings = () => import('./your-listings')
const loadUpdatesPage = () => import('./updates-page')

const InstalledView = lazy(() =>
  loadInstalledView().then((module) => ({ default: module.InstalledView })),
)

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

function useDiscoverSources(): DiscoverSources {
  const { hostId, useMarketplaceStore } = useHostScope()
  const catalog = useMarketplaceStore((s) => s.catalog)
  const catalogPending = useMarketplaceStore((s) => !s.catalog && !s.catalogError)
  const skills = useMarketplaceStore((s) => s.skills)
  const skillsPending = useMarketplaceStore((s) => !s.skills && !s.skillsError)
  const search = useMarketplaceStore((s) => s.search)
  const { entries: workflows, loaded: workflowsLoaded } = useWorkflows()
  const workflowsPending = !workflowsLoaded
  const nativeAll = useNativePlugins()
  const nativePlugins = useMemo(
    // The protocol converter installs itself when a provider needs it, so it is never offered.
    () =>
      hostId === null && !isWeb
        ? nativeAll.plugins.filter((p) => p.compatible && p.id !== PROTOCOL_BRIDGE_PLUGIN_ID)
        : [],
    [hostId, nativeAll.plugins],
  )
  const communityPages = useMarketplaceStore((s) => s.communityPages)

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
      communityPages,
    }),
    [
      catalog,
      catalogPending,
      skills,
      skillsPending,
      workflows,
      workflowsPending,
      nativePlugins,
      search,
      communityPages,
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
  onOpenImport: (targetHostId?: string | null) => void
}) {
  const { i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const { isMultiHost } = useMarketplaceScopeInfo()
  const hostAway = useHostAway(scope.hostId)
  const singleHostAway = !isMultiHost && hostAway !== null
  const { useMarketplaceStore } = scope
  const query = useMarketplaceStore((s) => s.query)
  const [expanded, setExpanded] = useState<{ scopeKey: string; id: string } | null>(null)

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
      void loadInstalledView()
      void loadYourListings()
      void loadUpdatesPage()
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

  const communityKey = !isInstalledView
    ? communityScopeKey(communityScopeFor(isSearching ? 'all' : tab, activeSearchQuery))
    : null
  useEffect(() => {
    const store = useMarketplaceStore.getState()
    if (!activeSearchQuery) store.clearCommunitySearch()
    if (communityKey !== null) {
      store.ensureCommunity(communityScopeFor(isSearching ? 'all' : tab, activeSearchQuery))
    }
    // communityKey tracks tab and activeSearchQuery together.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [communityKey, useMarketplaceStore])

  // Refresh community pages when account sign-in or cloud toggle changes.
  const accountState = useAccountStore((s) => s.status?.state ?? null)
  const cloudOff = useCloudOffHere()
  useEffect(() => {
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
  }, [accountState, cloudOff, scope.hostId, useMarketplaceStore])

  const discoverSources = useDiscoverSources()
  const searchBuckets = useMemo(
    () =>
      isSearching
        ? buildSearchBuckets(discoverSources, activeSearchQuery, registry, i18n.language)
        : null,
    [isSearching, discoverSources, activeSearchQuery, registry, i18n.language],
  )
  const installedMatches = useInstalledSearchMatches(isSearching ? activeSearchQuery : '')

  const singleCheckingUpdates = useMarketplaceStore((s) => s.checkingUpdates)
  const singleLastCheckedAt = useMarketplaceStore((s) => s.lastCheckedAt)
  const multiUpdateCheck = useMultiHostUpdateCheck()
  const nativePlugins = useNativePluginsStore((s) => s.plugins)
  const localDesktop = scope.hostId === null && !isWeb
  const singleLatestCheckedAt = useMemo(() => {
    let latest = singleLastCheckedAt ?? 0
    if (localDesktop) {
      for (const np of nativePlugins) {
        if (np.lastCheckedAt && np.lastCheckedAt > latest) latest = np.lastCheckedAt
      }
    }
    return latest > 0 ? latest : null
  }, [singleLastCheckedAt, localDesktop, nativePlugins])

  const checkingUpdates = isMultiHost ? multiUpdateCheck.checkingUpdates : singleCheckingUpdates
  const latestCheckedAt = isMultiHost ? multiUpdateCheck.latestCheckedAt : singleLatestCheckedAt

  const handleCheckAllUpdates = () => {
    if (isMultiHost) {
      multiUpdateCheck.checkAllOnline()
      return
    }
    const hasSkills = scope.useSettingsStore.getState().settings.marketplace.skills.length > 0
    void useMarketplaceStore.getState().checkAllUpdates({
      hasSkills,
      checkNative: localDesktop ? () => useNativePluginsStore.getState().checkUpdates() : undefined,
    })
  }

  return (
    <div className="ui-as-integrations k-mkt mx">
      <MarketAway>
        {isInstalledView ? (
          <Suspense fallback={<SkeletonSection />}>
            <InstalledView
              query=""
              subtab={subtab}
              onSubtabChange={(next) => setMarketplaceSubtab(next)}
              onOpenImport={onOpenImport}
              onOpenDiscover={() => setMarketplaceTab('all')}
              onPublishPath={(path) => openPublishFolder({ path, draftId: null })}
              checkingUpdates={checkingUpdates}
              latestCheckedAt={latestCheckedAt}
              checkUpdatesDisabled={singleHostAway}
              onCheckAllUpdates={handleCheckAllUpdates}
            />
          </Suspense>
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
  const isSearching = query.length > 0

  useEffect(() => {
    if (kind === 'themes') {
      void useMarketplaceStore.getState().loadCommunity({ kind: 'avatar-pack' })
    }
  }, [kind, useMarketplaceStore])

  const communityAvatarPacks = useMemo(() => {
    const scopeKey = communityScopeKey({ kind: 'avatar-pack' })
    return src.communityPages[scopeKey]?.items ?? []
  }, [src.communityPages])

  const sections = useMemo(() => {
    if (isSearching || kind === 'skills') return []
    if (kind === 'all') return buildDiscoverAllSections(src, locale)
    if (kind === 'workflow') return buildWorkflowDiscoverSections(src, locale)
    return buildKindDiscoverSections(src, kind, locale)
  }, [isSearching, kind, src, locale])

  const expandedSection = expandedSectionId
    ? (sections.find((s) => s.id === expandedSectionId) ?? null)
    : null

  const kindIntro: Partial<Record<DiscoverKind, string>> = {
    all: t('rail.discoverSubtitle'),
    workflow: t('redesign.workflows.intro'),
    plugins: t('kindIntro.plugins'),
    mcp: t('kindIntro.mcp'),
    themes: t('kindIntro.themes'),
  }
  const pageTitle =
    kind === 'all'
      ? t('v2.spaces.discover')
      : kind === 'mcp'
        ? t('sections.mcp')
        : t(`page.tabs.${kind}`)

  return (
    <>
      <DiscoverNotes kind={kind} registry={registry} query={query} src={src} />

      {isSearching && searchBuckets ? (
        <DiscoverSearchView
          query={query}
          buckets={searchBuckets}
          installedMatches={installedMatches}
          onOpenAddGithub={onOpenAddGithub}
        />
      ) : kind === 'skills' ? (
        <SkillsKindPage src={src} />
      ) : kind === 'themes' && !expandedSection ? (
        <>
          <MarketPageHead title={pageTitle} subtitle={kindIntro[kind]} showScope />
          <AppearanceDiscoverView
            communityAvatarPacks={communityAvatarPacks}
            themesCount={sections.reduce((sum, s) => sum + s.entries.length, 0)}
            themesContent={
              sections.length === 0 ? (
                <div className="ui-as-rise ui-as-int-empty">
                  <EmptyState
                    title={t('empty.themesTitle')}
                    text={t('empty.themes')}
                    action={
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => setMarketplaceTab('installed', 'themes')}
                      >
                        {t('themes.manageInstalled')}
                      </Button>
                    }
                  />
                </div>
              ) : (
                sections.map((section) => (
                  <DiscoverSection
                    key={section.id}
                    section={section}
                    kind={kind}
                    onSeeAll={() => onExpandSection(section.id)}
                  />
                ))
              )
            }
          />
        </>
      ) : expandedSection ? (
        <section className="mx-dsec">
          <div className="mx-crumb-row">
            <MarketRailToggleButton />
            <button type="button" className="mx-back" onClick={() => onExpandSection(null)}>
              <Icon icon={ArrowLeft01Icon} size={14} />
              <span>{pageTitle}</span>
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
          <DiscoverRowColumns
            entries={expandedSection.entries}
            tab={kind}
            hideKind={kind !== 'all'}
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
          <MarketPageHead title={pageTitle} subtitle={kindIntro[kind]} showScope />

          {sections.length === 0 ? (
            <div className="ui-as-rise ui-as-int-empty">
              <EmptyState
                title={
                  kind === 'plugins'
                    ? t('empty.pluginsTitle')
                    : kind === 'workflow'
                      ? t('page.tabs.workflow')
                      : kind === 'themes'
                        ? t('empty.themesTitle')
                        : t('catalog.emptyTitle')
                }
                text={
                  kind === 'plugins'
                    ? t(isWeb ? 'empty.pluginsWeb' : 'empty.plugins')
                    : kind === 'workflow'
                      ? t('workflow.communityEmpty')
                      : kind === 'themes'
                        ? t('empty.themes')
                        : t('catalog.emptyText')
                }
                action={
                  kind === 'themes' ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setMarketplaceTab('installed', 'themes')}
                    >
                      {t('themes.manageInstalled')}
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            sections.map((section) => (
              <DiscoverSection
                key={section.id}
                section={section}
                kind={kind}
                onSeeAll={() => onExpandSection(section.id)}
              />
            ))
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
    <section className="mx-dsec">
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
        <DiscoverRowColumns
          entries={shown}
          pending={section.pending}
          tab={kind}
          hideKind={kind !== 'all'}
        />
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
  src,
}: {
  kind: DiscoverKind
  registry: string | null
  query: string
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
  const community = communityScopeFor(kind, query)
  const communityFailure = src.communityPages[communityScopeKey(community)]?.error ?? null
  if (communityFailure) {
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
  if (showMcp && searchError) {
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
