// What the Marketplace shows for its place in the title row: the home page, one kind, what a search
// finds, or what is installed.

import { useEffect, useMemo, useRef, useState } from 'react'
import { PartBoundary } from '@renderer/components/part-boundary'
import { useTranslation } from 'react-i18next'
import type { PublishableKind } from '@shared/market-publish'
import {
  communitySortFor,
  type CatalogSort,
  type DiscoverSearchKind,
  type SortableMarketCategory,
} from '@shared/marketplace-discover'
import {
  useCloudOffHere,
  useMarketplaceCatalogOffHere,
} from '@renderer/features/settings/use-cloud-off-here'
import { isWeb } from '@renderer/lib/platform'
import { useAccountStore } from '@renderer/stores/account'
import { loadHostThemes, useHostScope } from '@renderer/stores/host-scope'
import { loadCards } from '@renderer/stores/market-cards'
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
import {
  buildSearchBuckets,
  type DiscoverKind,
  type DiscoverSources,
  type SearchBuckets,
} from './discover-model'
import { useDiscoverSources } from './discover-sources'
import { RowBones } from './installed-bones'
import { InstalledView, YourListingsPage } from './lazy-views'
import { HomePage } from './market-home'
import { KindPage } from './market-kind-page'
import { LISTED_AS } from './market-kinds'
import { SearchPage } from './market-search'
import { MarketTrouble } from './market-trouble'
import { useCategorySortPrefs } from './market-sort-prefs'
import { useNativePluginsStore } from './native-plugin-hooks'
import { notifyMarketUpdateCheckCompleted } from './needs-inbox-store'
import { MarketAway } from './parts'
import { useInstalledSearchMatches, type InstalledSearchMatches } from './search-installed-hooks'

const SEARCH_DELAY_MS = 260

const tabToPublishKind = (tab: MarketplaceTab): PublishableKind | null =>
  tab === 'all' || tab === 'installed' || tab === 'published' ? null : LISTED_AS[tab]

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
  onOpenAddGithub,
  onOpenImport,
}: {
  tab: MarketplaceTab
  subtab: MarketplaceInstalledTab
  forceSearch?: boolean
  searchKind?: DiscoverSearchKind
  onSearchKindChange: (next: DiscoverSearchKind) => void
  onOpenAddGithub: () => void
  onOpenImport?: (targetHostId?: string | null) => void
}) {
  const { i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const hostAway = useHostAway(scope.hostId)
  const chosenOffline = hostAway !== null
  const { useMarketplaceStore } = scope
  const query = useMarketplaceStore((s) => s.query)

  const q = query.trim()
  const isSearching = forceSearch || q.length > 0
  const isInstalledView = !isSearching && tab === 'installed'
  const discoverKind: DiscoverKind = tab === 'installed' || tab === 'published' ? 'all' : tab

  // Every list says of a card whether it is here, and nothing else reads them.
  useEffect(() => void loadCards(scope.hostId, 60_000), [scope.hostId])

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
    <MarketAway>
      {isInstalledView ? (
        <PartBoundary fallback={<RowBones rows={6} />}>
          <InstalledView
            shows={subtab}
            onShow={setMarketplaceSubtab}
            onImport={onOpenImport ?? (() => {})}
            check={{
              at: latestCheckedAt,
              running: checkingUpdates,
              disabled: chosenOffline,
              start: handleCheckAllUpdates,
            }}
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
          onOpenAddGithub={onOpenAddGithub}
          sortPrefs={sortPrefs}
        />
      )}
    </MarketAway>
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
  onOpenAddGithub,
  sortPrefs,
}: {
  kind: DiscoverKind
  query: string
  registry: string | null
  src: DiscoverSources
  searchBuckets: SearchBuckets | null
  searchKind: DiscoverSearchKind
  onSearchKindChange: (next: DiscoverSearchKind) => void
  installedMatches: InstalledSearchMatches
  onOpenAddGithub: () => void
  sortPrefs: Readonly<Record<SortableMarketCategory, CatalogSort>>
}) {
  const searching = query.length > 0 && searchBuckets !== null
  if (searching) {
    return (
      <SearchPage
        query={query}
        buckets={searchBuckets}
        searchKind={searchKind}
        onSearchKindChange={onSearchKindChange}
        installedMatches={installedMatches}
        onOpenAddGithub={onOpenAddGithub}
        trouble={
          <MarketTrouble
            kind="all"
            registry={registry}
            community={
              searchBuckets.scopedCommunityScope ??
              searchBuckets.communityScope ??
              communityScopeFor(kind, query)
            }
            src={src}
          />
        }
      />
    )
  }
  const trouble = (
    <MarketTrouble
      kind={kind}
      home={kind === 'all'}
      community={communityScopeFor(kind, '', sortPrefs)}
      src={src}
    />
  )
  return kind === 'all' ? (
    <HomePage src={src} trouble={trouble} />
  ) : (
    <KindPage key={kind} kind={kind} src={src} trouble={trouble} />
  )
}
