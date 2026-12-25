// Marketplace top-level screen: persistent section rail on the left and independently scrolling
// page column on the right (Discover, kind pages, Search results, Installed, Publish and item
// pages), sharing one host scope, which follows only the app's computer picker, and the Add dialog.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import {
  nextSearchKindOnQueryChange,
  tabToSearchKind,
  type DiscoverSearchKind,
} from '@shared/marketplace-discover'
import { isPublishedReadyForAccount, reviewVersions } from '@shared/market-publish'
import { css as integrationsCss } from '@renderer/components/affect/integrations'
import { useTranslation } from 'react-i18next'
import { css as generalCss } from '@renderer/components/affect/settings-general'
import { css as securityCss } from '@renderer/components/affect/settings-security'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { SHEET_BODY } from '@renderer/features/shell/sheet'
import { PageHead } from '@renderer/features/shell/top-bar'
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
import { SkillSheetHost } from './skill-sheet'
import { BotAvatarChooserHost } from './bot-avatar-chooser'
import { QuickAgentsHost } from './install-dialogs'
import { useMarketAddController } from './market-add-host'
import { MarketRail, MarketRailOverlay, RailAddButton } from './market-rail'
import {
  MarketRailContext,
  useMarketRailMode,
  type MarketRailContextValue,
} from './market-rail-context'
import {
  MarketplaceScopeContext,
  useMarketplaceScopeInfo,
  useResolvedMarketplaceScope,
} from './multi-host'
import { usePluginRetryHost } from './plugin-hooks'
import { PublishSheetHost } from './publish-sheet-host'
import { usePublishedStore } from './published-hooks'
import './marketplace.css'
import './plugins.css'
import './redesign.css'
import './marketplace-discover.css'
import './marketplace-item.css'
import './marketplace-installed.css'
import './marketplace-computers.css'
import './marketplace-rail.css'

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

function PluginInstallHost() {
  return <>{usePluginRetryHost()}</>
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
  const { t } = useTranslation('marketplace')
  const scroller = useRef<HTMLDivElement>(null)
  const pendingRestore = useRef<{ key: string; top: number } | null>(null)
  const scope = useHostScope()
  const scopeInfo = useMarketplaceScopeInfo()
  const hostAway = useHostAway(scope.hostId)
  const chosenOffline = hostAway !== null
  const { useMarketplaceStore } = scope
  const cloudOff = useCloudOffHere()

  const lastInstalledTab = useViewStore((s) => s.marketplaceInstalledTab)
  const railMode = useMarketRailMode()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [focusSearchOnMount, setFocusSearchOnMount] = useState(false)
  const effectiveDrawerOpen = railMode === 'hidden' && drawerOpen

  const openDrawer = useCallback((options?: { focusSearch?: boolean }) => {
    setFocusSearchOnMount(Boolean(options?.focusSearch))
    setDrawerOpen(true)
  }, [])

  const closeDrawer = useCallback(() => {
    setDrawerOpen(false)
    setFocusSearchOnMount(false)
  }, [])

  const searchFocus = useRef<(() => void) | null>(null)
  const focusSearch = useCallback(() => searchFocus.current?.(), [])
  const onFocusSearch = useCallback((focus: () => void) => {
    searchFocus.current = focus
    return () => {
      if (searchFocus.current === focus) searchFocus.current = null
    }
  }, [])

  const railContextValue = useMemo<MarketRailContextValue>(
    () => ({
      mode: railMode,
      drawerOpen: effectiveDrawerOpen,
      openDrawer,
      closeDrawer,
      focusSearch,
      onFocusSearch,
    }),
    [railMode, effectiveDrawerOpen, openDrawer, closeDrawer, focusSearch, onFocusSearch],
  )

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

  // Account & publisher status for the Publishing group in the rail.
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

  // Rail badge: what the Installed strip lists for the chosen computer (fixes and updates).
  const summary = useAttentionSummary()
  const installedNeeds = summary.attentionCount + summary.readyUpdateCount
  const installedNeedsBlocking = summary.attentionCount

  const addController = useMarketAddController()

  const query = useMarketplaceStore((s) => s.query)
  const searching = query.trim().length > 0
  const reading = useMarketplaceStore((s) => s.catalogLoading || s.skillsLoading)
  const [searchScopeState, setSearchScopeState] = useState<{
    hostId: string | null
    kind: DiscoverSearchKind
  } | null>(null)
  const scopedSearchKind =
    searching && searchScopeState && searchScopeState.hostId === scope.hostId
      ? searchScopeState.kind
      : null
  const activeSearchScope: DiscoverSearchKind = searching
    ? (scopedSearchKind ?? tabToSearchKind(tab))
    : tabToSearchKind(tab)

  const handleSelectTab = useCallback(
    (nextTab: MarketplaceTab) => {
      if (useMarketplaceStore.getState().query) {
        useMarketplaceStore.setState({ query: '' })
      }
      setSearchScopeState(null)
      setMarketplaceTab(nextTab)
    },
    [useMarketplaceStore],
  )

  const handleSearchChange = useCallback(
    (next: string) => {
      const prev = useMarketplaceStore.getState().query
      setSearchScopeState((current) => {
        const currentKind = current && current.hostId === scope.hostId ? current.kind : null
        const resolved = nextSearchKindOnQueryChange(prev, next, currentKind, tab)
        return resolved ? { hostId: scope.hostId, kind: resolved } : null
      })
      useMarketplaceStore.setState({ query: next })
      if (item !== null && next.trim().length > 0) {
        setMarketplaceTab(tab)
      }
    },
    [item, scope.hostId, tab, useMarketplaceStore],
  )

  const handleSearchKindChange = useCallback(
    (nextKind: DiscoverSearchKind) => {
      setSearchScopeState({ hostId: scope.hostId, kind: nextKind })
    },
    [scope.hostId],
  )

  const handleClearSearchScope = useCallback(() => {
    setSearchScopeState({ hostId: scope.hostId, kind: 'all' })
  }, [scope.hostId])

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
    const place = currentQuery.trim() ? `search:${activeSearchScope}` : `${tab}|${subtab ?? ''}`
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

  // Reset scroll position to top when switching rail sections or toggling search.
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

  const isListWidth =
    !item &&
    !searching &&
    (tab === 'published' || (tab === 'installed' && !scopeInfo.hasMultipleComputers))

  const railProps = {
    activeTab: tab,
    searching,
    searchQuery: query,
    searchScope: activeSearchScope,
    onSearchChange: handleSearchChange,
    onClearSearchScope: handleClearSearchScope,
    onSelectTab: handleSelectTab,
    showPublishing: !cloudOff,
    disabled: chosenOffline,
    installedNeeds,
    installedNeedsBlocking,
    listingsNeeds: signedIn ? listingsNeeds : 0,
    onAdd: () => addController.openAdd(),
    onPrefetchInstalled: prefetchInstalled,
    onPrefetchListings: prefetchListings,
  }

  return (
    <MarketRailContext.Provider value={railContextValue}>
      <div data-kettu-region="marketplace" className="flex h-full flex-col">
        <PageHead page="marketplace" title={t('page.title')}>
          <RailAddButton disabled={chosenOffline} onAdd={() => addController.openAdd()} />
        </PageHead>
        <div className={cn('k-mkt-shell', SHEET_BODY)} data-rail-mode={railMode}>
          <MarketRail {...railProps} />
          <MarketRailOverlay open={effectiveDrawerOpen} onClose={closeDrawer}>
            <MarketRail
              {...railProps}
              overlay
              onCloseOverlay={closeDrawer}
              focusSearchOnMount={focusSearchOnMount}
            />
          </MarketRailOverlay>
          <div
            ref={scroller}
            aria-busy={reading || undefined}
            className="k-mkt-scroll"
            // The page's elevated notices go back under the drawer while it is open.
            data-protected-suppressed={effectiveDrawerOpen ? '' : undefined}
            onScroll={(event) => {
              const key = scrollKey()
              const top = event.currentTarget.scrollTop
              const pending = pendingRestore.current
              if (pending && pending.key === key && top < pending.top - 2) return
              rememberScroll(key, top)
            }}
          >
            <div className="k-mkt-page" data-width={isListWidth ? 'list' : 'wide'}>
              {item ? (
                <PartBoundary>
                  <ListingPage
                    key={`${scope.hostId ?? 'local'}|${item}`}
                    item={item}
                    tab={tab}
                    subtab={subtab}
                    hostId={hostId}
                    from={from}
                  />
                </PartBoundary>
              ) : searching ? (
                <Directory
                  key="search"
                  tab={tab}
                  subtab={subtab ?? lastInstalledTab}
                  forceSearch
                  searchKind={activeSearchScope}
                  onSearchKindChange={handleSearchKindChange}
                  onOpenAdd={addController.openAdd}
                  onOpenAddGithub={addController.openAddGithub}
                />
              ) : tab === 'published' && !cloudOff ? (
                <PartBoundary>
                  <YourListingsPage key={scope.hostId ?? 'local'} />
                </PartBoundary>
              ) : (
                <Directory
                  key={scope.hostId ?? 'local'}
                  tab={tab}
                  subtab={subtab ?? lastInstalledTab}
                  searchKind={activeSearchScope}
                  onSearchKindChange={handleSearchKindChange}
                  onOpenAdd={addController.openAdd}
                  onOpenAddGithub={addController.openAddGithub}
                  onOpenImport={addController.openImportAgents}
                />
              )}
            </div>
            <QuickAgentsHost />
            <PublishSheetHost />
            <PluginInstallHost />
            <SkillSheetHost />
            <BotAvatarChooserHost />
            {addController.dialogs}
          </div>
        </div>
      </div>
    </MarketRailContext.Provider>
  )
}
