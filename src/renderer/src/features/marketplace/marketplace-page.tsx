// Marketplace top-level screen: persistent section rail on the left and independently scrolling
// page column on the right (Discover, kind pages, Search results, Installed, Updates, Built into
// Kettu, Your listings, and item pages), sharing one host scope and Add/Publish controllers.

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { isPublishedReadyForAccount, reviewVersions } from '@shared/market-publish'
import { countInstalledOnComputer } from '@shared/marketplace-installed'
import { css as integrationsCss } from '@renderer/components/affect/integrations'
import { css as generalCss } from '@renderer/components/affect/settings-general'
import { css as securityCss } from '@renderer/components/affect/settings-security'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { AddHostDialog } from '@renderer/features/settings/host-add'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { isWeb } from '@renderer/lib/platform'
import { usePersistentStyles, type PersistentStyleSheet } from '@renderer/lib/persistent-styles'
import { useAccountStore } from '@renderer/stores/account'
import {
  HostScopeContext,
  LOCAL_SCOPE,
  loadHostThemes,
  scopeOfHost,
  useHostScope,
} from '@renderer/stores/host-scope'
import { useThemesStore } from '@renderer/stores/themes'
import {
  returnedTo,
  setMarketplaceTab,
  type MarketplaceInstalledTab,
  type MarketplaceTab,
  type MarketplaceView,
  type SessionView,
} from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { Directory } from './directory'
import { useAttentionSummary } from './hooks'
import { SkillSheetHost } from './skill-sheet'
import { BotAvatarChooserHost } from './bot-avatar-chooser'
import { QuickAgentsHost } from './install-dialogs'
import { useMarketAddController } from './market-add-host'
import { MarketRail, MarketRailOverlay } from './market-rail'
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
import { useNativePlugins } from './native-plugin-hooks'
import { NeedsInboxDrawer } from './needs-inbox'
import { useMarketInboxData } from './needs-inbox-data'
import { closeMarketInbox, openMarketInbox } from './needs-inbox-store'
import { useInstalledPlugins, usePluginRetryHost } from './plugin-hooks'
import { openPublishSheet } from './publish-flow'
import { PublishSheetHost } from './publish-sheet-host'
import { usePublishedStore } from './published-hooks'
import { useInstalledThemesForHost } from './theme-hooks'
import { useWorkflows } from './workflow-actions'
import './marketplace.css'
import './plugins.css'
import './redesign.css'
import './marketplace-discover.css'
import './marketplace-item.css'
import './marketplace-installed.css'
import './marketplace-computers.css'
import './marketplace-rail.css'
import './marketplace-inbox.css'

const loadListingPage = () => import('./listing')
const loadYourListings = () => import('./your-listings')
const loadUpdatesPage = () => import('./updates-page')
const loadBuiltinPage = () => import('./builtin')
const loadInstalledView = () => import('./installed')

const ListingPage = lazy(() =>
  loadListingPage().then((module) => ({ default: module.ListingPage })),
)
const YourListingsPage = lazy(() =>
  loadYourListings().then((module) => ({ default: module.YourListingsPage })),
)
const UpdatesPage = lazy(() =>
  loadUpdatesPage().then((module) => ({ default: module.UpdatesPage })),
)
const BuiltinServerPage = lazy(() =>
  loadBuiltinPage().then((module) => ({ default: module.BuiltinServerPage })),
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
  const scroller = useRef<HTMLDivElement>(null)
  const pendingRestore = useRef<{ key: string; top: number } | null>(null)
  const scope = useHostScope()
  const scopeInfo = useMarketplaceScopeInfo()
  const hostAway = useHostAway(scope.hostId)
  const chosenOffline = hostAway !== null
  const { useMarketplaceStore, useSettingsStore } = scope
  const cloudOff = useCloudOffHere()

  const railMode = useMarketRailMode()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [focusSearchOnMount, setFocusSearchOnMount] = useState(false)
  const [addingHost, setAddingHost] = useState(false)
  const effectiveDrawerOpen = railMode === 'hidden' && drawerOpen

  const openDrawer = useCallback((options?: { focusSearch?: boolean }) => {
    setFocusSearchOnMount(Boolean(options?.focusSearch))
    setDrawerOpen(true)
  }, [])

  const closeDrawer = useCallback(() => {
    setDrawerOpen(false)
    setFocusSearchOnMount(false)
  }, [])

  const railContextValue = useMemo<MarketRailContextValue>(
    () => ({ mode: railMode, drawerOpen: effectiveDrawerOpen, openDrawer, closeDrawer }),
    [railMode, effectiveDrawerOpen, openDrawer, closeDrawer],
  )

  // Hydrate Marketplace stores for online computers so the chosen computer, rail picker counts,
  // "On your other computers", Compare, and search presence stay accurate across pages.
  const isListing = item !== null
  const onlineHostKey = scopeInfo.allHosts
    .filter((h) => h.online)
    .map((h) => h.id ?? '')
    .join('\0')

  useEffect(() => {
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
  ])

  // Account & publisher status for the Publishing group in the rail.
  const accountStatus = useAccountStore((s) => s.status)
  const publishedStore = usePublishedStore()
  const hostAccount = publishedStore((s) => s.account)
  const published = publishedStore((s) => s.published)

  useEffect(() => {
    const state = publishedStore.getState()
    if (state.account === undefined) void state.loadAccount()
    else if (
      state.account &&
      !isPublishedReadyForAccount(state.account, state.published) &&
      !state.loading
    ) {
      void state.load()
    }
  }, [publishedStore, hostAccount])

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

  // Rail badge counts: Installed inbox count across computers; Updates/installed total for chosen computer.
  const singleSummary = useAttentionSummary()
  const inboxData = useMarketInboxData(true)

  const installedPlugins = useInstalledPlugins()
  const keptSkills = useSettingsStore((s) => s.settings.marketplace.skills)
  const keptMcp = useSettingsStore((s) => s.settings.marketplace.mcp)
  const { entries: allWorkflows } = useWorkflows()
  const localDesktop = scope.hostId === null && !isWeb
  const nativeAll = useNativePlugins()
  const nativeInstalledCount = useMemo(
    () =>
      localDesktop ? nativeAll.plugins.filter((p) => p.installState !== 'not-installed').length : 0,
    [localDesktop, nativeAll.plugins],
  )
  const localThemesState = useThemesStore((s) => s.state)
  const hostThemes = useInstalledThemesForHost(scope.hostId)
  const installedThemes = scope.hostId === null ? localThemesState.installed : hostThemes

  const singleInstalledCount = useMemo(
    () =>
      countInstalledOnComputer({
        plugins: (installedPlugins ?? []).length,
        nativePlugins: nativeInstalledCount,
        skills: keptSkills.length,
        mcp: keptMcp.length,
        workflows: allWorkflows.length,
        userThemes: scopeInfo.hasMultipleComputers ? 0 : installedThemes.length,
        hasBuiltInTheme: !scopeInfo.hasMultipleComputers && scope.hostId === null,
      }).summaryTotal,
    [
      installedPlugins,
      nativeInstalledCount,
      keptSkills.length,
      keptMcp.length,
      allWorkflows.length,
      installedThemes.length,
      scopeInfo.hasMultipleComputers,
      scope.hostId,
    ],
  )

  const installedNeeds = inboxData.activeCount
  const installedNeedsBlocking = inboxData.blockingCount
  const installedCount = singleInstalledCount
  const updatesReady = singleSummary.readyUpdateCount

  const addController = useMarketAddController()

  const query = useMarketplaceStore((s) => s.query)
  const searching = query.trim().length > 0
  const reading = useMarketplaceStore((s) => s.catalogLoading || s.skillsLoading)

  const handleSelectTab = useCallback(
    (nextTab: MarketplaceTab) => {
      if (useMarketplaceStore.getState().query) {
        useMarketplaceStore.setState({ query: '' })
      }
      if (nextTab !== 'installed') closeMarketInbox()
      setMarketplaceTab(nextTab, nextTab === 'installed' ? 'overview' : undefined)
    },
    [useMarketplaceStore],
  )

  const handleOpenInstalledInbox = useCallback(() => {
    if (useMarketplaceStore.getState().query) {
      useMarketplaceStore.setState({ query: '' })
    }
    openMarketInbox({ source: 'rail' })
  }, [useMarketplaceStore])

  const handleSearchChange = useCallback(
    (next: string) => {
      useMarketplaceStore.setState({ query: next })
      if (item !== null && next.trim().length > 0) {
        setMarketplaceTab(tab)
      }
    },
    [item, tab, useMarketplaceStore],
  )

  const handlePublishFromRail = useCallback(() => {
    if (cloudOff) return
    if (signedIn) {
      openPublishSheet()
    } else {
      handleSelectTab('published')
    }
  }, [cloudOff, signedIn, handleSelectTab])

  useEffect(() => {
    if (cloudOff && tab === 'published' && item === null) {
      setMarketplaceTab('all')
    }
  }, [cloudOff, tab, item])

  const prefetchInstalled = useCallback(() => {
    void loadInstalledView()
  }, [])
  const prefetchListings = useCallback(() => {
    void loadYourListings()
  }, [])

  const scrollKey = (): string => {
    if (item) return `${scope.hostId ?? ''}|item|${item}`
    const {
      query: currentQuery,
      skillPublisher,
      pluginRuntime,
      pluginSort,
    } = useMarketplaceStore.getState()
    return `${scope.hostId ?? ''}|dir|${tab}|${subtab ?? ''}|${currentQuery}|${skillPublisher}|${pluginRuntime}|${pluginSort}`
  }

  // Restore saved scroll position on history back, or reset to top when opening a new page.
  const prevRoute = useRef<{ scope: typeof scope; tab: MarketplaceTab; searching: boolean }>({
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
      ...(tab === 'installed' && subtab && subtab !== 'overview' ? { subtab } : {}),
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
    prevRoute.current = { scope, tab, searching }
    if (
      item !== null ||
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

  // Close the inbox when opening an item detail page or starting a search.
  useEffect(() => {
    if (item !== null || searching) {
      closeMarketInbox()
    }
  }, [item, searching])

  const isListWidth =
    !item &&
    !searching &&
    (tab === 'updates' ||
      tab === 'published' ||
      (tab === 'installed' && !scopeInfo.hasMultipleComputers))

  const railProps = {
    activeTab: tab,
    searching,
    searchQuery: query,
    onSearchChange: handleSearchChange,
    onSelectTab: handleSelectTab,
    onPublish: handlePublishFromRail,
    showPublishing: !cloudOff,
    disabled: chosenOffline,
    importCount: addController.importCount,
    installedNeeds,
    installedNeedsBlocking,
    installedCount,
    updatesReady,
    listingsNeeds: signedIn ? listingsNeeds : 0,
    onOpenInstalledInbox: handleOpenInstalledInbox,
    onAddGithub: addController.openAddGithub,
    onAddLocal: addController.openAddLocal,
    onAddMcp: () => addController.openAddMcp(''),
    onImportAgents: () => addController.openImportAgents(scope.hostId),
    onAddComputer: () => setAddingHost(true),
    onPrefetchInstalled: prefetchInstalled,
    onPrefetchListings: prefetchListings,
  }

  return (
    <MarketRailContext.Provider value={railContextValue}>
      <div data-kettu-region="marketplace" className="k-mkt-shell" data-rail-mode={railMode}>
        <div aria-hidden className="k-mkt-drag app-region-drag" />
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
              <Suspense fallback={null}>
                <ListingPage
                  key={`${scope.hostId ?? 'local'}|${item}`}
                  item={item}
                  tab={tab}
                  subtab={subtab}
                  hostId={hostId}
                  from={from}
                />
              </Suspense>
            ) : searching ? (
              <Directory
                key="search"
                tab={tab}
                subtab={subtab ?? 'overview'}
                forceSearch
                onOpenAddGithub={addController.openAddGithub}
                onOpenAddMcp={() => addController.openAddMcp('')}
                onOpenImport={addController.openImportAgents}
              />
            ) : tab === 'updates' ? (
              <Suspense fallback={null}>
                <UpdatesPage key={scope.hostId ?? 'local'} />
              </Suspense>
            ) : tab === 'builtin' ? (
              <Suspense fallback={null}>
                <BuiltinServerPage
                  key={scope.hostId ?? 'local'}
                  tab="builtin"
                  standalone
                  back={() => handleSelectTab('all')}
                />
              </Suspense>
            ) : tab === 'published' && !cloudOff ? (
              <Suspense fallback={null}>
                <YourListingsPage key={scope.hostId ?? 'local'} />
              </Suspense>
            ) : (
              <Directory
                key={scope.hostId ?? 'local'}
                tab={tab}
                subtab={subtab ?? 'overview'}
                onOpenAddGithub={addController.openAddGithub}
                onOpenAddMcp={() => addController.openAddMcp('')}
                onOpenImport={addController.openImportAgents}
              />
            )}
          </div>
          <QuickAgentsHost />
          <PublishSheetHost />
          <NeedsInboxDrawer />
          <PluginInstallHost />
          <SkillSheetHost />
          <BotAvatarChooserHost />
          <AddHostDialog open={addingHost} onOpenChange={setAddingHost} />
          {addController.dialogs}
        </div>
      </div>
    </MarketRailContext.Provider>
  )
}
