// Marketplace top-level screen: its places in the title row, and under them one column that scrolls
// (Discover, the kinds, search results, Installed, Publish and the pages of single things). All of it
// shares one host scope, which follows only the app's computer picker, and the Add dialog.

import './market-styles'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { lazyPart, useReadyValue } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import {
  nextSearchKindOnQueryChange,
  tabToSearchKind,
  type DiscoverSearchKind,
} from '@shared/marketplace-discover'
import { isPublishedReadyForAccount, reviewVersions } from '@shared/market-publish'
import { css as integrationsCss } from '@renderer/components/affect/integrations'
import { css as generalCss } from '@renderer/components/affect/settings-general'
import { css as securityCss } from '@renderer/components/affect/settings-security'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { SHEET_BODY } from '@renderer/features/shell/sheet'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { usePersistentStyles, type PersistentStyleSheet } from '@renderer/lib/persistent-styles'
import { cn } from '@renderer/lib/utils'
import { useAccountStore } from '@renderer/stores/account'
import {
  HostScopeContext,
  LOCAL_SCOPE,
  loadHostThemes,
  scopeOfHost,
  useHostScope,
} from '@renderer/stores/host-scope'
import { loadCards } from '@renderer/stores/market-cards'
import {
  returnedTo,
  setMarketplaceTab,
  type MarketplaceInstalledTab,
  type MarketplaceTab,
  type MarketplaceView,
  type SessionView,
  useViewStore,
} from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { InstalledView, YourListingsPage } from './lazy-views'
import { Directory } from './directory'
import { useAttentionSummary } from './hooks'
import { useLinkHeld } from './link-held'
import { readListMemory, useListMemory } from './list-memory'
import { SkillSheetHost } from './skill-sheet'
import { BotAvatarChooserHost } from './bot-avatar-chooser'
import { useMarketAddController } from './market-add-host'
import { MarketNav, type MarketNavHandle } from './market-nav'
import { MarketSearchContext } from './market-search-context'
import {
  MarketplaceScopeContext,
  useMarketplaceScopeInfo,
  useResolvedMarketplaceScope,
} from './multi-host'
import { usePeople } from './people-data'
import { PublishSheetHost } from './publish-sheet-host'
import { usePublishedStore } from './published-hooks'

const loadListingPage = () => import('./listing')

const ListingPage = lazyPart(() =>
  loadListingPage().then((module) => ({ default: module.ListingPage })),
)

const MARKETPLACE_STYLES: readonly PersistentStyleSheet[] = [
  { id: 'ui-settings-general', css: generalCss },
  { id: 'ui-settings-security', css: securityCss },
  { id: 'ui-screen-integrations', css: integrationsCss },
]

/** Maximum number of Marketplace page scroll positions remembered (LRU eviction). */
const REMEMBERED = 50

const pageScroll = new Map<string, number>()

function rememberScroll(key: string, top: number): void {
  pageScroll.delete(key)
  pageScroll.set(key, top)
  if (pageScroll.size > REMEMBERED) pageScroll.delete(pageScroll.keys().next().value!)
}

export default function MarketplacePage({
  item,
  tab,
  subtab,
  hostId,
  from,
}: {
  item: string | null
  tab: MarketplaceTab
  subtab?: MarketplaceInstalledTab
  hostId?: string | null
  from?: SessionView
}) {
  const scopeInfo = useResolvedMarketplaceScope(hostId)
  const scope = useMemo(
    () => (scopeInfo.chosenHostId === null ? LOCAL_SCOPE : scopeOfHost(scopeInfo.chosenHostId)),
    [scopeInfo.chosenHostId],
  )

  usePersistentStyles(MARKETPLACE_STYLES)

  return (
    <HostScopeContext.Provider value={scope}>
      <AgentMarkHost.Provider value={scope.hostId}>
        <MarketplaceScopeContext.Provider value={scopeInfo}>
          <MarketplaceShell item={item} tab={tab} subtab={subtab} hostId={hostId} from={from} />
        </MarketplaceScopeContext.Provider>
      </AgentMarkHost.Provider>
    </HostScopeContext.Provider>
  )
}

function MarketplaceShell({
  item,
  tab,
  subtab,
  hostId,
  from,
}: {
  item: string | null
  tab: MarketplaceTab
  subtab?: MarketplaceInstalledTab
  hostId?: string | null
  from?: SessionView
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const pendingRestore = useRef<{ key: string; top: number } | null>(null)
  const scope = useHostScope()
  const scopeInfo = useMarketplaceScopeInfo()
  const hostAway = useHostAway(scope.hostId)
  const chosenOffline = hostAway !== null
  const { useMarketplaceStore } = scope
  const cloudOff = useCloudOffHere()

  const lastInstalledTab = useViewStore((s) => s.marketplaceInstalledTab)
  const navigation = useRef<MarketNavHandle>(null)
  const search = useMemo(() => ({ focusSearch: () => navigation.current?.focusSearch() }), [])

  // Hydrate Marketplace stores for online computers so the chosen computer, an item page's
  // "On your computers", Compare, and search presence stay accurate across pages.
  const isListing = item !== null
  const onlineHostKey = scopeInfo.allHosts
    .filter((h) => h.online)
    .map((h) => h.id ?? '')
    .join('\0')

  // A link opened while the catalog is off is asked about first: nothing is read from the network.
  const linkHeld = useLinkHeld(item)

  useEffect(() => {
    if (linkHeld) return
    if (scopeInfo.hasMultipleComputers) {
      for (const target of scopeInfo.allHosts) {
        if (!target.online) continue
        const targetScope = target.id === null ? LOCAL_SCOPE : scopeOfHost(target.id)
        const store = targetScope.useMarketplaceStore.getState()
        store.visit()
        store.visitAuxiliary({ installed: true, item: isListing })
        if (!store.discovery && !store.discoveryLoading) void store.loadDiscovery()
        if (!store.terminal) void store.loadTerminal()
        const wf = useWorkflowsStore.getState().byHost[workflowsKey(target.id)]
        if (!wf) void useWorkflowsStore.getState().load(target.id)
        void loadCards(target.id, 60_000)
        void loadHostThemes(target.id)
      }
      return
    }
    if (chosenOffline) return
    const store = useMarketplaceStore.getState()
    store.visit()
    store.visitAuxiliary({ installed: true, item: isListing })
    if (!store.discovery && !store.discoveryLoading) void store.loadDiscovery()
    if (!store.terminal) void store.loadTerminal()
    const wf = useWorkflowsStore.getState().byHost[workflowsKey(scope.hostId)]
    if (!wf) void useWorkflowsStore.getState().load(scope.hostId)
    void loadCards(scope.hostId, 60_000)
    void loadHostThemes(scope.hostId)
    // onlineHostKey encodes the online host ids stably.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    scopeInfo.hasMultipleComputers,
    onlineHostKey,
    useMarketplaceStore,
    scope.hostId,
    chosenOffline,
    isListing,
    linkHeld,
  ])

  // The account and what it published, for the mark on Publish.
  const accountStatus = useAccountStore((s) => s.status)
  const publishedStore = usePublishedStore()
  const hostAccount = publishedStore((s) => s.account)
  const published = publishedStore((s) => s.published)

  useEffect(() => {
    if (linkHeld) return
    const state = publishedStore.getState()
    if (state.account === undefined) void state.loadAccount()
    else if (
      state.account &&
      !isPublishedReadyForAccount(state.account, state.published) &&
      !state.loading
    ) {
      void state.load()
    }
  }, [publishedStore, hostAccount, linkHeld])

  const localSignedIn = scope.hostId === null && accountStatus?.state === 'signed-in' && !cloudOff
  const signedIn = localSignedIn || Boolean(hostAccount)

  const listingsNeeds = useMemo(() => {
    if (!isPublishedReadyForAccount(hostAccount, published)) return 0
    let count = published.drafts.length
    for (const listing of published.mine?.listings ?? []) {
      for (const version of reviewVersions(listing)) {
        if (version.status === 'refused') count += 1
      }
    }
    return count
  }, [hostAccount, published])

  // Feedback on the account's own things that nobody answered.
  const unanswered = usePeople(signedIn && !linkHeld ? { do: 'my-issues' } : null).data?.unanswered

  // Installed is marked by what waits for the user; an update alone waits for nobody.
  const summary = useAttentionSummary()

  const addController = useMarketAddController()

  const query = useMarketplaceStore((s) => s.query)
  const searching = query.trim().length > 0
  const reading = useMarketplaceStore((s) => s.catalogLoading || s.skillsLoading)
  const [savedSearchScope, setSavedSearchScope] = useListMemory<DiscoverSearchKind | null>(
    'search.scope',
    null,
  )
  const scopedSearchKind = searching ? savedSearchScope : null
  const activeSearchScope: DiscoverSearchKind = searching
    ? (scopedSearchKind ?? tabToSearchKind(tab))
    : tabToSearchKind(tab)

  const handleSelectTab = useCallback(
    (nextTab: MarketplaceTab) => {
      if (useMarketplaceStore.getState().query) {
        useMarketplaceStore.setState({ query: '' })
      }
      setSavedSearchScope(null)
      setMarketplaceTab(nextTab)
    },
    [setSavedSearchScope, useMarketplaceStore],
  )

  const handleSearchChange = useCallback(
    (next: string) => {
      const prev = useMarketplaceStore.getState().query
      const currentKind = readListMemory<DiscoverSearchKind | null>(
        scope.hostId,
        'search.scope',
        null,
      )
      const resolved = nextSearchKindOnQueryChange(prev, next, currentKind, tab)
      setSavedSearchScope(resolved)
      useMarketplaceStore.setState({ query: next })
      if (item !== null && next.trim().length > 0) {
        setMarketplaceTab(tab)
      }
    },
    [item, scope.hostId, setSavedSearchScope, tab, useMarketplaceStore],
  )

  const handleSearchKindChange = useCallback(
    (nextKind: DiscoverSearchKind) => {
      setSavedSearchScope(nextKind)
    },
    [setSavedSearchScope],
  )

  useEffect(() => {
    if (cloudOff && tab === 'published' && item === null) {
      setMarketplaceTab('all')
    }
  }, [cloudOff, tab, item])

  const prefetchInstalled = useCallback(() => {
    void InstalledView.preload().catch(() => {})
  }, [])
  const prefetchListings = useCallback(() => {
    void YourListingsPage.preload().catch(() => {})
  }, [])

  const scrollKey = (): string => {
    if (item) return `${scope.hostId ?? ''}|item|${item}`
    const {
      query: currentQuery,
      skillPublisher,
      pluginRuntime,
      pluginSort,
    } = useMarketplaceStore.getState()
    // An item opened from the results comes back under its own kind's tab; the results are the same.
    const filter = readListMemory<string | null>(scope.hostId, `${tab}.filter`, null) ?? ''
    const maker = readListMemory<string | null>(scope.hostId, `${tab}.maker`, null) ?? ''
    const place = currentQuery.trim()
      ? `search:${activeSearchScope}`
      : `${tab}|${subtab ?? ''}|${filter}|${maker}`
    return `${scope.hostId ?? ''}|dir|${place}|${currentQuery}|${skillPublisher}|${pluginRuntime}|${pluginSort}`
  }

  // Restore saved scroll position on history back, or reset to top when opening a new page.
  const prevRoute = useRef<{
    item: string | null
    scope: typeof scope
    tab: MarketplaceTab
    searching: boolean
  }>({
    item,
    scope,
    tab,
    searching,
  })

  useLayoutEffect(() => {
    const view = scroller.current
    if (!view) return
    const currentView: MarketplaceView = {
      kind: 'marketplace',
      ...(item ? { item } : {}),
      ...(tab !== 'all' ? { tab } : {}),
      ...(tab === 'installed' && subtab ? { subtab } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    }
    const key = scrollKey()
    const restore = returnedTo(currentView)
    const savedTop = restore ? (pageScroll.get(key) ?? 0) : 0
    pendingRestore.current = null
    view.scrollTo({ top: savedTop })
    if (!restore) return
    for (const animation of view.getAnimations?.({ subtree: true }) ?? []) {
      if (animation instanceof CSSAnimation && animation.animationName === 'ui-as-rise') {
        animation.finish()
      }
    }
    if (savedTop <= 0 || view.scrollTop >= savedTop - 2) return

    pendingRestore.current = { key, top: savedTop }
    const stop = () => {
      if (pendingRestore.current?.key === key) pendingRestore.current = null
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      window.clearTimeout(timer)
      view.removeEventListener('wheel', stop)
      view.removeEventListener('pointerdown', stop)
      view.removeEventListener('touchstart', stop)
      view.removeEventListener('keydown', stop)
    }
    const tryRestore = () => {
      if (pendingRestore.current?.key !== key) return
      view.scrollTo({ top: savedTop })
      if (view.scrollTop >= savedTop - 2) stop()
    }
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(tryRestore) : null
    const observeContentChildren = () => {
      if (!resizeObserver) return
      resizeObserver.observe(view)
      for (const child of view.children) {
        if (
          child instanceof HTMLElement &&
          child.tagName !== 'STYLE' &&
          !child.classList.contains('k-mkt-drag')
        ) {
          resizeObserver.observe(child)
        }
      }
    }
    observeContentChildren()
    const mutationObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            observeContentChildren()
            tryRestore()
          })
        : null
    mutationObserver?.observe(view, { childList: true })
    view.addEventListener('wheel', stop, { passive: true })
    view.addEventListener('pointerdown', stop, { passive: true })
    view.addEventListener('touchstart', stop, { passive: true })
    view.addEventListener('keydown', stop)
    const timer = window.setTimeout(stop, 1500)
    return stop
    // Only restore on item or host scope change (and mount).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item, scope])

  // Reset scroll position to top when switching places or toggling search.
  useLayoutEffect(() => {
    const prev = prevRoute.current
    prevRoute.current = { item, scope, tab, searching }
    if (
      item !== null ||
      // Leaving an item page is the effect above's to place.
      prev.item !== null ||
      prev.scope !== scope ||
      (prev.tab === tab && prev.searching === searching)
    ) {
      return
    }
    const view = scroller.current
    if (!view || view.scrollTop <= 0) return
    pendingRestore.current = null
    view.scrollTo({ top: 0 })
  }, [item, scope, tab, searching])

  const place = searching && activeSearchScope === 'all' && item === null ? 'all' : tab
  const routeTarget = useMemo(
    () => ({ item, tab, subtab, hostId, from, searching, activeSearchScope }),
    [item, tab, subtab, hostId, from, searching, activeSearchScope],
  )
  const routeLazyPart = item
    ? ListingPage
    : !searching && tab === 'published' && !cloudOff
      ? YourListingsPage
      : !searching && tab === 'installed'
        ? InstalledView
        : null
  // Hold the current Marketplace body while a lazy sub-view chunk loads so tab and card clicks
  // never flash an empty column under MarketNav.
  const shownRoute = useReadyValue(routeTarget, routeLazyPart)
  const pageKey = shownRoute.item ?? (shownRoute.searching ? 'search' : `${shownRoute.tab}`)

  return (
    <MarketSearchContext.Provider value={search}>
      <div data-kettu-region="marketplace" className="mkt">
        <MarketNav
          ref={navigation}
          active={place}
          query={query}
          onQueryChange={handleSearchChange}
          onSelect={handleSelectTab}
          showPublishing={!cloudOff}
          disabled={chosenOffline}
          installedNeeds={summary.attentionCount}
          installedUpdates={summary.updateCount}
          publishNeeds={signedIn ? listingsNeeds + (unanswered ?? 0) : 0}
          onAdd={() => addController.openAdd()}
          onPrefetchInstalled={prefetchInstalled}
          onPrefetchPublish={prefetchListings}
        />
        <div className={cn('mkt-body', SHEET_BODY)}>
          <div
            ref={scroller}
            aria-busy={reading || undefined}
            className="k-mkt-scroll"
            onScroll={(event) => {
              const key = scrollKey()
              const top = event.currentTarget.scrollTop
              const pending = pendingRestore.current
              if (pending && pending.key === key && top < pending.top - 2) return
              rememberScroll(key, top)
            }}
          >
            <div key={pageKey} className="mkt-col mkt-page">
              {shownRoute.item ? (
                <PartBoundary>
                  <ListingPage
                    key={`${scope.hostId ?? 'local'}|${shownRoute.item}`}
                    item={shownRoute.item}
                    tab={shownRoute.tab}
                    subtab={shownRoute.subtab}
                    hostId={shownRoute.hostId}
                    from={shownRoute.from}
                  />
                </PartBoundary>
              ) : shownRoute.searching ? (
                <Directory
                  key="search"
                  tab={shownRoute.tab}
                  subtab={shownRoute.subtab ?? lastInstalledTab}
                  forceSearch
                  searchKind={shownRoute.activeSearchScope}
                  onSearchKindChange={handleSearchKindChange}
                  onOpenAddGithub={addController.openAddGithub}
                />
              ) : shownRoute.tab === 'published' && !cloudOff ? (
                <PartBoundary>
                  <YourListingsPage key={scope.hostId ?? 'local'} />
                </PartBoundary>
              ) : (
                <Directory
                  key={scope.hostId ?? 'local'}
                  tab={shownRoute.tab}
                  subtab={shownRoute.subtab ?? lastInstalledTab}
                  searchKind={shownRoute.activeSearchScope}
                  onSearchKindChange={handleSearchKindChange}
                  onOpenAddGithub={addController.openAddGithub}
                  onOpenImport={addController.openImportAgents}
                />
              )}
            </div>
            <PublishSheetHost />
            <SkillSheetHost />
            <BotAvatarChooserHost />
            {addController.dialogs}
          </div>
        </div>
      </div>
    </MarketSearchContext.Provider>
  )
}
