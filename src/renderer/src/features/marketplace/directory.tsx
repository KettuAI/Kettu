// Marketplace directory shell: two spaces (Discover / Installed), top-right @handle chip for
// Your page, one 3-column card everywhere, Discover organized by purpose with search counts and
// Workflows intro.

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ComputerIcon,
  Folder01Icon,
  GithubIcon,
  InformationCircleIcon,
  Link01Icon,
  RefreshIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BundlePlan } from '@shared/market-community'
import type { PublishableKind } from '@shared/market-publish'
import { PROTOCOL_BRIDGE_PLUGIN_ID } from '@shared/native-plugins'
import { Dropdown, EmptyState, Icon, SearchField } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { isAway, useOtherHosts } from '@renderer/stores/hosts'
import {
  SEARCH_MAX,
  SEARCH_MIN,
  communityScopeKey,
  type CommunityScope,
} from '@renderer/stores/marketplace'
import {
  setMarketplaceHost,
  setMarketplaceSubtab,
  setMarketplaceTab,
  type MarketplaceInstalledTab,
  type MarketplaceTab,
} from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import {
  buildDiscoverAllSections,
  buildKindDiscoverSections,
  buildSearchBuckets,
  buildWorkflowDiscoverSections,
  type DiscoverKind,
  type DiscoverSectionModel,
  type DiscoverSources,
} from './discover-model'
import { useAgentName } from './hooks'
import { buildAgentImportSummary, formatSourceList } from './import-model'
import { DiscoverCard, MarketCardSkeleton } from './market-card'
import { MarketShellHeader, type MarketSpace } from './market-shell'
import { useNativePlugins, useNativePluginsStore } from './native-plugin-hooks'
import { MarketAway } from './parts'
import { usePluginInstall } from './plugin-hooks'
import { QuietNote, SkeletonSection } from './rows'
import { addWorkflowFromFile, retryWorkflows, useWorkflows } from './workflow-actions'
import { AddWorkflowDialog } from './workflows'

const loadInstalledView = () => import('./installed')
const loadPublishedView = () => import('./published')

const InstalledView = lazy(() =>
  loadInstalledView().then((module) => ({ default: module.InstalledView })),
)
const PublishedView = lazy(() =>
  loadPublishedView().then((module) => ({ default: module.PublishedView })),
)
const McpAddDialog = lazy(() =>
  import('./mcp-review').then((module) => ({ default: module.McpAddDialog })),
)
const AddSkillDialog = lazy(() =>
  import('./dialogs').then((module) => ({ default: module.AddSkillDialog })),
)
const LocalSkillPreviewDialog = lazy(() =>
  import('./local-skill-dialog').then((module) => ({ default: module.LocalSkillPreviewDialog })),
)
const LocalBundleInstallDialog = lazy(() =>
  import('./bundle-install').then((module) => ({ default: module.LocalBundleInstallDialog })),
)
const AddPluginGithubDialog = lazy(() =>
  import('./plugin-install').then((module) => ({ default: module.AddPluginGithubDialog })),
)
const ImportFromAgentsDialog = lazy(() =>
  import('./import-dialog').then((module) => ({ default: module.ImportFromAgentsDialog })),
)
const AddFromGithubChooserDialog = lazy(() =>
  import('./add-dialogs').then((module) => ({ default: module.AddFromGithubChooserDialog })),
)
const AddFromLocalChooserDialog = lazy(() =>
  import('./add-dialogs').then((module) => ({ default: module.AddFromLocalChooserDialog })),
)

const DISCOVER_KINDS: readonly DiscoverKind[] = [
  'all',
  'plugins',
  'skills',
  'mcp',
  'workflow',
  'themes',
]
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
  // Search always loads the unified community scope so kind chips can show true counts across all kinds.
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

function HostSwitcherPill() {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const others = useOtherHosts()
  const hostName = useHostName()
  if (others.length === 0) return null
  const currentAway =
    scope.hostId !== null &&
    isAway(others.find((host) => host.id === scope.hostId)?.connection ?? null)
  const items = [
    { label: t('v2.hostMenuHeading'), heading: true as const },
    {
      label: hostName(null),
      icon: ComputerIcon,
      checked: scope.hostId === null,
      onSelect: () => setMarketplaceHost(null),
    },
    ...others.map((host) => ({
      label: host.name,
      description: isAway(host.connection) ? t('v2.hostOffline') : undefined,
      icon: ComputerIcon,
      checked: scope.hostId === host.id,
      onSelect: () => setMarketplaceHost(host.id),
    })),
  ]
  return (
    <Dropdown
      align="end"
      items={items}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="k-v2-host-pill"
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label={t('v2.switchHost')}
          onClick={toggle}
        >
          <span className="k-v2-host-dot" data-away={currentAway ? '' : undefined} aria-hidden />
          <span>{hostName(scope.hostId)}</span>
          <Icon icon={ArrowDown01Icon} size={13} />
        </button>
      )}
    />
  )
}

export function Directory({
  tab,
  subtab,
}: {
  tab: MarketplaceTab
  subtab: MarketplaceInstalledTab
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useMarketplaceStore } = scope
  const query = useMarketplaceStore((s) => s.query)
  const [dialog, setDialog] = useState<
    'mcp' | 'skill' | 'workflow' | 'plugin' | 'github' | 'local' | 'import' | null
  >(null)
  const [localSkillFolder, setLocalSkillFolder] = useState<string | null>(null)
  const [localBundlePlan, setLocalBundlePlan] = useState<BundlePlan | null>(null)
  const [expanded, setExpanded] = useState<{ scopeKey: string; id: string } | null>(null)
  const pluginInstall = usePluginInstall()
  const hostName = useHostName()
  const agentName = useAgentName()
  const locale = currentLocale()
  const discovery = useMarketplaceStore((s) => s.discovery)
  const skillsData = useMarketplaceStore((s) => s.skills)
  const keptSkills = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const importSummary = useMemo(
    () =>
      buildAgentImportSummary(
        discovery,
        skillsData?.own,
        keptSkills,
        agentName,
        t('mcp.project'),
        locale,
      ),
    [discovery, skillsData?.own, keptSkills, agentName, t, locale],
  )

  const space: MarketSpace =
    tab === 'installed' ? 'installed' : tab === 'published' ? 'you' : 'discover'
  const discoverKind: DiscoverKind =
    tab === 'plugins' || tab === 'skills' || tab === 'mcp' || tab === 'workflow' || tab === 'themes'
      ? tab
      : 'all'

  const prefetchInstalled = useCallback(() => {
    void loadInstalledView()
  }, [])
  const prefetchYou = useCallback(() => {
    void loadPublishedView()
  }, [])

  // Prefetch the Installed and Published bundles while idle to avoid skeleton flashes on first switch.
  useEffect(() => {
    const prefetch = () => {
      void loadInstalledView()
      void loadPublishedView()
    }
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(prefetch, { timeout: 600 })
      return () => window.cancelIdleCallback(id)
    }
    const timer = window.setTimeout(prefetch, 150)
    return () => window.clearTimeout(timer)
  }, [])

  // Animate the stage only when switching between spaces, not on initial mount or history back.
  const stageRef = useRef<HTMLDivElement>(null)
  const prevSpaceRef = useRef<MarketSpace>(space)
  useLayoutEffect(() => {
    const prev = prevSpaceRef.current
    prevSpaceRef.current = space
    if (prev === space) return
    const el = stageRef.current
    if (!el) return
    el.classList.remove('mx-space-panel--enter')
    void el.offsetWidth
    el.classList.add('mx-space-panel--enter')
  }, [space])

  const q = query.trim()
  const [filter, setFilter] = useState(q)
  useEffect(() => {
    const timer = setTimeout(() => setFilter(q), q ? SEARCH_DELAY_MS : 0)
    return () => clearTimeout(timer)
  }, [q])

  const expandScopeKey = `${tab}|${filter}`
  const expandedSectionId = expanded?.scopeKey === expandScopeKey ? expanded.id : null
  const onExpandSection = (id: string | null) =>
    setExpanded(id ? { scopeKey: expandScopeKey, id } : null)

  const registry =
    space === 'discover' && filter.length >= SEARCH_MIN ? filter.slice(0, SEARCH_MAX) : null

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

  const communityKey =
    space === 'discover' ? communityScopeKey(communityScopeFor(tab, filter)) : null
  useEffect(() => {
    const store = useMarketplaceStore.getState()
    if (!filter) store.clearCommunitySearch()
    if (communityKey !== null) store.ensureCommunity(communityScopeFor(tab, filter))
    // communityKey tracks tab and filter together.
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
        void store.loadCommunity(communityScopeFor(tab, filter), true)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountState, cloudOff, scope.hostId, useMarketplaceStore])

  const pickLocalSkillFolder = async () => {
    const picked = await scope.api.dialogs.openProject()
    if (picked) setLocalSkillFolder(picked)
  }

  const pickLocalMcpbFile = async () => {
    const picked = await scope.api.dialogs.chooseMcpbFile()
    if (!picked) return
    try {
      const staged = await scope.request('market.bundlePrepareLocal', { path: picked })
      setLocalBundlePlan(staged)
    } catch (error) {
      toast(t('toast.installFailed', { name: picked, error: errorMessage(error) }), undefined, {
        tone: 'warning',
      })
    }
  }

  const addPluginFolder = async () => {
    const path = await scope.api.dialogs.openProject()
    if (path) {
      void pluginInstall.start(
        { kind: 'local', path },
        { onInstalled: () => setMarketplaceTab('installed', 'plugins') },
      )
    }
  }

  const computerLabel =
    scope.hostId === null ? t('redesign.add.thisComputer') : hostName(scope.hostId)
  const importAgentsText = formatSourceList(importSummary.sourceNames, locale)
  const importDescription =
    importSummary.total > 0
      ? importAgentsText
        ? t('redesign.add.importFound', { count: importSummary.total, agents: importAgentsText })
        : t('redesign.add.importFoundGeneric', { count: importSummary.total })
      : t('redesign.add.importNone')

  const manualAddItems = [
    {
      label: t('redesign.add.mcp'),
      description: t('redesign.add.mcpDesc'),
      icon: Link01Icon,
      onSelect: () => setDialog('mcp'),
    },
    {
      label: t('redesign.add.github'),
      description: t('redesign.add.githubDesc'),
      icon: GithubIcon,
      onSelect: () => setDialog('github'),
    },
    {
      label: t('redesign.add.folder', { computer: computerLabel }),
      description: t('redesign.add.folderDesc'),
      icon: Folder01Icon,
      onSelect: () => setDialog('local'),
    },
    {
      label: t('redesign.add.import'),
      description: importDescription,
      icon: Search01Icon,
      divider: true,
      onSelect: () => setDialog('import'),
    },
  ]

  const checkingUpdates = useMarketplaceStore((s) => s.checkingUpdates)
  const lastCheckedAt = useMarketplaceStore((s) => s.lastCheckedAt)
  const nativePlugins = useNativePluginsStore((s) => s.plugins)
  const localDesktop = scope.hostId === null && !isWeb
  const latestCheckedAt = useMemo(() => {
    let latest = lastCheckedAt ?? 0
    if (localDesktop) {
      for (const np of nativePlugins) {
        if (np.lastCheckedAt && np.lastCheckedAt > latest) latest = np.lastCheckedAt
      }
    }
    return latest > 0 ? latest : null
  }, [lastCheckedAt, localDesktop, nativePlugins])

  const handleCheckAllUpdates = () => {
    const hasSkills = scope.useSettingsStore.getState().settings.marketplace.skills.length > 0
    void useMarketplaceStore.getState().checkAllUpdates({
      hasSkills,
      checkNative: localDesktop ? () => useNativePluginsStore.getState().checkUpdates() : undefined,
    })
  }

  const barEnd: ReactNode =
    space === 'discover' ? (
      <SearchField
        placeholder={
          discoverKind === 'workflow' ? t('redesign.search.workflows') : t('page.search')
        }
        width={260}
        value={query}
        onChange={(next) => useMarketplaceStore.setState({ query: next })}
      />
    ) : space === 'installed' ? (
      <>
        <HostSwitcherPill />
        <span className="mx-check-meta">
          {latestCheckedAt && !checkingUpdates && (
            <span className="mx-check-meta__ago">
              {t('updates.checkedAgo', { time: mediumAgo(latestCheckedAt) })}
            </span>
          )}
          <Button
            size="sm"
            variant="secondary"
            disabled={checkingUpdates}
            className="mx-check-btn"
            icon={
              <span className={checkingUpdates ? 'mx-spin inline-flex' : 'inline-flex'}>
                <Icon icon={RefreshIcon} size={14} />
              </span>
            }
            onClick={handleCheckAllUpdates}
          >
            {checkingUpdates ? t('updates.checking') : t('updates.checkUpdates')}
          </Button>
        </span>
        <Dropdown
          align="end"
          className="k-mkt-add"
          items={manualAddItems}
          trigger={({ open, toggle }) => (
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon icon={Add01Icon} size={14} />}
              aria-expanded={open}
              aria-haspopup="menu"
              onClick={toggle}
            >
              {t('add.button')}
            </Button>
          )}
        />
      </>
    ) : null

  return (
    <div className="ui-as-integrations k-mkt mx">
      <MarketAway>
        <MarketShellHeader
          space={space}
          end={barEnd}
          onPrefetchInstalled={prefetchInstalled}
          onPrefetchYou={prefetchYou}
        />

        <div ref={stageRef} className="mx-space-panel">
          {space === 'you' ? (
            <div key="you">
              <Suspense fallback={<SkeletonSection />}>
                <PublishedView query="" />
              </Suspense>
            </div>
          ) : space === 'installed' ? (
            <div key="installed">
              <Suspense fallback={<SkeletonSection />}>
                <InstalledView
                  query=""
                  subtab={subtab}
                  onSubtabChange={(next) => setMarketplaceSubtab(next)}
                  onOpenImport={() => setDialog('import')}
                  onOpenDiscover={() => setMarketplaceTab('all')}
                />
              </Suspense>
            </div>
          ) : (
            <DiscoverBody
              kind={discoverKind}
              query={filter}
              registry={registry}
              expandedSectionId={expandedSectionId}
              onExpandSection={onExpandSection}
              manualAddItems={manualAddItems}
            />
          )}
        </div>

        {dialog === 'github' && (
          <Suspense fallback={null}>
            <AddFromGithubChooserDialog
              open
              onOpenChange={(open) => setDialog(open ? 'github' : null)}
              onPick={(kind) => setDialog(kind)}
            />
          </Suspense>
        )}
        {dialog === 'local' && (
          <Suspense fallback={null}>
            <AddFromLocalChooserDialog
              open
              onOpenChange={(open) => setDialog(open ? 'local' : null)}
              computerName={computerLabel}
              allowMcpb={!isWeb && scope.hostId === null}
              allowFolders={!isWeb}
              onPickSkillFolder={() => void pickLocalSkillFolder()}
              onPickPluginFolder={() => void addPluginFolder()}
              onPickWorkflowFile={() => addWorkflowFromFile(scope)}
              onPickMcpbFile={() => void pickLocalMcpbFile()}
              onPickTheme={() => setMarketplaceTab('installed', 'themes')}
            />
          </Suspense>
        )}
        {dialog === 'import' && (
          <Suspense fallback={null}>
            <ImportFromAgentsDialog
              open
              onOpenChange={(open) => setDialog(open ? 'import' : null)}
            />
          </Suspense>
        )}

        {dialog === 'mcp' && (
          <Suspense fallback={null}>
            <McpAddDialog
              open
              onOpenChange={(open) => setDialog(open ? 'mcp' : null)}
              onAdded={() => setMarketplaceTab('installed', 'mcp')}
            />
          </Suspense>
        )}
        {dialog === 'skill' && (
          <Suspense fallback={null}>
            <AddSkillDialog open onOpenChange={(open) => setDialog(open ? 'skill' : null)} />
          </Suspense>
        )}
        {localSkillFolder !== null && (
          <Suspense fallback={null}>
            <LocalSkillPreviewDialog
              folder={localSkillFolder}
              onClose={() => setLocalSkillFolder(null)}
              onAdded={() => setMarketplaceTab('installed', 'skills')}
            />
          </Suspense>
        )}
        {localBundlePlan !== null && (
          <Suspense fallback={null}>
            <LocalBundleInstallDialog
              plan={localBundlePlan}
              onClose={() => setLocalBundlePlan(null)}
              onInstalled={() => setMarketplaceTab('installed', 'mcp')}
            />
          </Suspense>
        )}
        {dialog === 'workflow' && (
          <AddWorkflowDialog open onOpenChange={(open) => setDialog(open ? 'workflow' : null)} />
        )}
        {dialog === 'plugin' && (
          <Suspense fallback={null}>
            <AddPluginGithubDialog
              open
              onOpenChange={(open) => setDialog(open ? 'plugin' : null)}
              install={pluginInstall}
            />
          </Suspense>
        )}
        {pluginInstall.dialogs}
      </MarketAway>
    </div>
  )
}

function DiscoverBody({
  kind,
  query,
  registry,
  expandedSectionId,
  onExpandSection,
  manualAddItems,
}: {
  kind: DiscoverKind
  query: string
  registry: string | null
  expandedSectionId: string | null
  onExpandSection: (id: string | null) => void
  manualAddItems: {
    label: string
    description?: string
    icon?: typeof Link01Icon
    onSelect: () => void
  }[]
}) {
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const { useMarketplaceStore } = useHostScope()
  const src = useDiscoverSources()
  const isSearching = query.length > 0

  const searchBuckets = useMemo(
    () => (isSearching ? buildSearchBuckets(src, query, registry, locale) : null),
    [isSearching, src, query, registry, locale],
  )

  const sections = useMemo(() => {
    if (isSearching) return []
    if (kind === 'all') return buildDiscoverAllSections(src, locale)
    if (kind === 'workflow') return buildWorkflowDiscoverSections(src, locale)
    return buildKindDiscoverSections(src, kind, locale)
  }, [isSearching, kind, src, locale])

  const expandedSection = expandedSectionId
    ? (sections.find((s) => s.id === expandedSectionId) ?? null)
    : null

  const chipLabel = (id: DiscoverKind): string => {
    if (id === 'mcp') return t('sections.mcp')
    return t(`page.tabs.${id}`)
  }

  return (
    <>
      <div className="mx-chips" role="group" aria-label={t('v2.discoverFilter')}>
        {DISCOVER_KINDS.map((id) => {
          const count = searchBuckets ? searchBuckets.counts[id] : null
          const disabled = isSearching && id !== 'all' && count === 0
          return (
            <button
              key={id}
              type="button"
              className="mx-chip"
              aria-pressed={kind === id}
              disabled={disabled}
              onClick={() => setMarketplaceTab(id)}
            >
              <span>{chipLabel(id)}</span>
              {count !== null && <small>{count}</small>}
            </button>
          )
        })}
      </div>

      <DiscoverNotes kind={kind} registry={registry} query={query} src={src} />

      {isSearching && searchBuckets ? (
        <SearchResultsView
          kind={kind}
          query={query}
          buckets={searchBuckets}
          manualAddItems={manualAddItems}
        />
      ) : expandedSection ? (
        <section className="mx-sec">
          <button type="button" className="mx-back" onClick={() => onExpandSection(null)}>
            <Icon icon={ArrowLeft01Icon} size={14} />
            <span>{t('v2.spaces.discover')}</span>
          </button>
          <div className="mx-sec__head" style={{ marginTop: 10 }}>
            <div>
              <h2>
                {t(expandedSection.titleKey as 'sections.featured')}
                {expandedSection.showCount && <small>{expandedSection.entries.length}</small>}
              </h2>
              {expandedSection.subtitleKey && (
                <p>{t(expandedSection.subtitleKey as 'redesign.sections.featuredSub')}</p>
              )}
            </div>
          </div>
          <div className="mx-grid">
            {expandedSection.entries.map((entry) => (
              <DiscoverCard
                key={entry.key}
                entry={entry}
                tab={kind}
                hideKind={kind !== 'all'}
                themeCard={kind === 'themes' ? 'rich' : 'compact'}
              />
            ))}
          </div>
          {expandedSection.hasMorePages && expandedSection.communityScope && (
            <div style={{ marginTop: 16 }}>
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
          {kind === 'workflow' && (
            <div className="mx-note">
              <Icon icon={InformationCircleIcon} size={16} />
              <span className="mx-note__text">{t('redesign.workflows.intro')}</span>
            </div>
          )}

          {sections.length === 0 ? (
            <div className="ui-as-rise ui-as-int-empty">
              <EmptyState
                title={
                  kind === 'skills'
                    ? t('empty.skillsTitle')
                    : kind === 'plugins'
                      ? t('empty.pluginsTitle')
                      : kind === 'workflow'
                        ? t('page.tabs.workflow')
                        : kind === 'themes'
                          ? t('empty.themesTitle')
                          : t('catalog.emptyTitle')
                }
                text={
                  kind === 'skills'
                    ? t('empty.skills')
                    : kind === 'plugins'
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
  const limit = section.previewLimit
  const shown = limit ? section.entries.slice(0, limit) : section.entries
  const hasOverflow =
    Boolean(limit && section.entries.length > limit) || Boolean(limit && section.hasMorePages)

  return (
    <section className="mx-sec">
      <div className="mx-sec__head">
        <div>
          <h2>
            {t(section.titleKey as 'sections.featured')}
            {section.showCount && section.entries.length > 0 && (
              <small>
                {section.hasMorePages
                  ? t('sections.countOpen', { count: section.entries.length })
                  : section.entries.length}
              </small>
            )}
          </h2>
          {section.subtitleKey && (
            <p>{t(section.subtitleKey as 'redesign.sections.featuredSub')}</p>
          )}
        </div>
        {hasOverflow && (
          <button type="button" className="mx-sec__more" onClick={onSeeAll}>
            <span>{t('redesign.sections.seeAll')}</span>
            <Icon icon={ArrowRight01Icon} size={14} />
          </button>
        )}
      </div>

      <div className="mx-grid">
        {shown.map((entry) => (
          <DiscoverCard
            key={entry.key}
            entry={entry}
            tab={kind}
            hideKind={kind !== 'all'}
            themeCard={kind === 'themes' ? 'rich' : 'compact'}
          />
        ))}
        {shown.length === 0 &&
          Array.from({ length: section.pending }, (_, i) => (
            <MarketCardSkeleton key={i} variant={kind === 'themes' ? 'rich' : 'compact'} />
          ))}
      </div>

      {!limit && section.hasMorePages && section.communityScope && (
        <div style={{ marginTop: 16 }}>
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

function SearchResultsView({
  kind,
  query,
  buckets,
  manualAddItems,
}: {
  kind: DiscoverKind
  query: string
  buckets: ReturnType<typeof buildSearchBuckets>
  manualAddItems: {
    label: string
    description?: string
    icon?: typeof Link01Icon
    onSelect: () => void
  }[]
}) {
  const { t } = useTranslation('marketplace')
  const entries = kind === 'all' ? buckets.all : buckets.byKind[kind]

  return (
    <section className="mx-sec">
      {entries.length > 0 ? (
        <div className="mx-grid">
          {entries.map((entry) => (
            <DiscoverCard
              key={entry.key}
              entry={entry}
              tab={kind}
              hideKind={kind !== 'all'}
              themeCard={kind === 'themes' ? 'rich' : 'compact'}
            />
          ))}
        </div>
      ) : buckets.pending ? (
        <div className="mx-grid">
          {Array.from({ length: 6 }, (_, i) => (
            <MarketCardSkeleton key={i} variant={kind === 'themes' ? 'rich' : 'compact'} />
          ))}
        </div>
      ) : (
        <div className="ui-as-rise ui-as-int-empty">
          <EmptyState title={t('search.noneTitle')} text={t('search.none', { query })} />
        </div>
      )}

      <div className="mx-note">
        <Icon icon={Search01Icon} size={16} />
        <span className="mx-note__text">{t('redesign.search.addManuallyPrompt')}</span>
        <Dropdown
          align="end"
          className="k-mkt-add"
          items={manualAddItems}
          trigger={({ open, toggle }) => (
            <Button
              size="sm"
              variant="secondary"
              aria-expanded={open}
              aria-haspopup="menu"
              onClick={toggle}
            >
              {t('redesign.search.addManually')}
            </Button>
          )}
        />
      </div>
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
