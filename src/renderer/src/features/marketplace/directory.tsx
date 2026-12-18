// Marketplace directory shell: Discover and Installed spaces sharing one sticky toolbar,
// top-right Add and Account menus, Discover home shelves, Skills scenario page, and search.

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
import { ArrowLeft01Icon, ArrowRight01Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BundlePlan } from '@shared/market-community'
import type { MarketInspectItem } from '@shared/market-inspect'
import type { PublishableKind } from '@shared/market-publish'
import { PROTOCOL_BRIDGE_PLUGIN_ID } from '@shared/native-plugins'
import type { ThemeInstallResult } from '@shared/themes'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { ReplaceDialog, type Conflict } from '@renderer/features/settings/theme-section'
import { useReason } from '@renderer/features/settings/theme-reason'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { basename, mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useAccountStore } from '@renderer/stores/account'
import { HostScopeContext, scopeOfHost, useHostScope } from '@renderer/stores/host-scope'
import {
  SEARCH_MAX,
  SEARCH_MIN,
  communityScopeKey,
  type CommunityScope,
} from '@renderer/stores/marketplace'
import { receiveThemes } from '@renderer/stores/themes'
import {
  openMarketplace,
  setMarketplaceSubtab,
  setMarketplaceTab,
  type MarketplaceInstalledTab,
  type MarketplaceTab,
} from '@renderer/stores/view'
import { useHostAway, useHostName } from '@renderer/stores/window-host'
import { installSkill } from './actions'
import type { SmartAddTab } from './add-dialogs'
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
import { useAgentName } from './hooks'
import { buildAgentImportSummary, formatSourceList } from './import-model'
import {
  MarketShellHeader,
  installedSubtabToDiscoverKind,
  type MarketSpace,
} from './market-shell'
import { itemKey } from './model'
import { useMarketplaceScopeInfo, useMultiHostUpdateCheck } from './multi-host'
import { useNativePlugins, useNativePluginsStore } from './native-plugin-hooks'
import { MarketAway } from './parts'
import { usePluginInstall } from './plugin-hooks'
import type { ZipPublishChoice } from './publish-dialogs'
import { useCanPublishNow, type FolderChoice } from './published-hooks'
import { QuietNote, SkeletonSection } from './rows'
import { addWorkflowFromFile, retryWorkflows, useWorkflows } from './workflow-actions'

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
const LocalSkillPreviewDialog = lazy(() =>
  import('./local-skill-dialog').then((module) => ({ default: module.LocalSkillPreviewDialog })),
)
const LocalBundleInstallDialog = lazy(() =>
  import('./bundle-install').then((module) => ({ default: module.LocalBundleInstallDialog })),
)
const ImportFromAgentsDialog = lazy(() =>
  import('./import-dialog').then((module) => ({ default: module.ImportFromAgentsDialog })),
)
const SmartAddDialog = lazy(() =>
  import('./add-dialogs').then((module) => ({ default: module.SmartAddDialog })),
)
const PublishWizardDialog = lazy(() =>
  import('./publish-dialogs').then((module) => ({ default: module.PublishWizardDialog })),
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
}: {
  tab: MarketplaceTab
  subtab: MarketplaceInstalledTab
}) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const { isMultiHost } = useMarketplaceScopeInfo()
  const hostAway = useHostAway(scope.hostId)
  const singleHostAway = !isMultiHost && hostAway !== null
  const { useMarketplaceStore } = scope
  const query = useMarketplaceStore((s) => s.query)
  const [installedQuery, setInstalledQuery] = useState('')
  const canPublish = useCanPublishNow()
  const themeReason = useReason()
  const [smartAddTab, setSmartAddTab] = useState<SmartAddTab | null>(null)
  const [mcpDialog, setMcpDialog] = useState<{ open: boolean; initialText: string }>({
    open: false,
    initialText: '',
  })
  const [importHostId, setImportHostId] = useState<string | null | undefined>(undefined)
  const [localSkillFolder, setLocalSkillFolder] = useState<string | null>(null)
  const [localBundlePlan, setLocalBundlePlan] = useState<BundlePlan | null>(null)
  const [themeConflict, setThemeConflict] = useState<Conflict | null>(null)
  const [publishHintOpen, setPublishHintOpen] = useState(false)
  const [publishWizard, setPublishWizard] = useState<{
    open: boolean
    choice?: FolderChoice | null
    githubUrl?: string | null
    zip?: ZipPublishChoice | null
  }>({ open: false })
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
  const activeKind: DiscoverKind =
    space === 'installed' ? installedSubtabToDiscoverKind(subtab) : discoverKind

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

  const discoverSources = useDiscoverSources()
  const isSearchingDiscover = space === 'discover' && filter.length > 0
  const searchBuckets = useMemo(
    () =>
      isSearchingDiscover
        ? buildSearchBuckets(discoverSources, filter, registry, i18n.language)
        : null,
    [isSearchingDiscover, discoverSources, filter, registry, i18n.language],
  )

  const openPublishWizard = useCallback(
    (init?: {
      choice?: FolderChoice | null
      githubUrl?: string | null
      zip?: ZipPublishChoice | null
    }) => {
      if (!canPublish) {
        setPublishHintOpen(true)
        return
      }
      setPublishHintOpen(false)
      setPublishWizard({
        open: true,
        choice: init?.choice ?? null,
        githubUrl: init?.githubUrl ?? null,
        zip: init?.zip ?? null,
      })
    },
    [canPublish],
  )

  const refreshLocalThemes = useCallback(async () => {
    if (scope.hostId === null) {
      receiveThemes(await window.kettu.themes.get())
    }
  }, [scope.hostId])

  const handleThemeInstallResult = useCallback(
    async (name: string, result: ThemeInstallResult) => {
      if (result.status === 'conflict') {
        setThemeConflict(result)
        return
      }
      if (result.status === 'failed') {
        toast(t('toast.installFailed', { name, error: themeReason(result.error) }), undefined, {
          tone: 'warning',
        })
        return
      }
      if (result.status === 'installed') {
        await refreshLocalThemes()
        toast(t('redesign.smartAdd.themeInstalled', { name }), undefined, { tone: 'success' })
      }
    },
    [refreshLocalThemes, t, themeReason],
  )

  const handleInstallGithubItems = useCallback(
    (items: MarketInspectItem[], canonicalUrl: string) => {
      void (async () => {
        const single = items.length === 1
        for (const item of items) {
          const url = item.githubUrl ?? canonicalUrl
          if (item.kind === 'agent-plugin') {
            await pluginInstall.start(
              { kind: 'github', url },
              {
                onInstalled: () => {
                  if (single) setMarketplaceTab('installed', 'plugins')
                },
              },
            )
          } else if (item.kind === 'theme') {
            try {
              const res = await scope.request('market.installGithubTheme', { url, use: true })
              await handleThemeInstallResult(item.name, res)
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          } else if (item.kind === 'skill') {
            await installSkill(scope, { kind: 'github', url }, 'all', url)
          } else if (item.kind === 'workflow') {
            try {
              const entry = await scope.request('workflows.add', { kind: 'url', url })
              await retryWorkflows(scope)
              toast(t('redesign.smartAdd.workflowAdded', { name: item.name }), undefined, {
                tone: 'success',
              })
              if (single) {
                openMarketplace({
                  item: itemKey({ kind: 'workflow', id: entry.id }),
                  tab: 'installed',
                })
              }
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          } else if (item.kind === 'mcp-server') {
            setMcpDialog({ open: true, initialText: url })
          }
        }
      })()
    },
    [handleThemeInstallResult, pluginInstall, scope, t],
  )

  const handleInstallLocalItems = useCallback(
    (items: MarketInspectItem[]) => {
      void (async () => {
        const single = items.length === 1
        for (const item of items) {
          const target = item.localPath
          if (!target) continue
          if (item.kind === 'agent-plugin') {
            await pluginInstall.start(
              { kind: 'local', path: target },
              {
                onInstalled: () => {
                  if (single) setMarketplaceTab('installed', 'plugins')
                },
              },
            )
          } else if (item.kind === 'theme') {
            try {
              const res = await scope.request('market.installLocalTheme', {
                path: target,
                use: true,
              })
              await handleThemeInstallResult(item.name, res)
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          } else if (item.kind === 'skill') {
            setLocalSkillFolder(target)
          } else if (item.kind === 'workflow' && item.workflowText) {
            try {
              const entry = await scope.request('workflows.add', {
                kind: 'file',
                name: basename(target) || `${item.slug ?? 'workflow'}.yaml`,
                text: item.workflowText,
              })
              await retryWorkflows(scope)
              toast(t('redesign.smartAdd.workflowAdded', { name: item.name }), undefined, {
                tone: 'success',
              })
              if (single) {
                openMarketplace({
                  item: itemKey({ kind: 'workflow', id: entry.id }),
                  tab: 'installed',
                })
              }
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          } else if (item.kind === 'mcp-server' && target.toLowerCase().endsWith('.mcpb')) {
            try {
              const staged = await scope.request('market.bundlePrepareLocal', { path: target })
              setLocalBundlePlan(staged)
            } catch (error) {
              toast(
                t('toast.installFailed', { name: item.name, error: errorMessage(error) }),
                undefined,
                { tone: 'warning' },
              )
            }
          }
        }
      })()
    },
    [handleThemeInstallResult, pluginInstall, scope, t],
  )

  const computerLabel =
    scope.hostId === null ? t('redesign.add.thisComputer') : hostName(scope.hostId)
  const importAgentsText = formatSourceList(importSummary.sourceNames, locale)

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

  const installedUpdateBar: ReactNode = (
    <div className="mx-installed-check">
      {latestCheckedAt && !checkingUpdates && (
        <span className="mx-check-meta__ago">
          {t('updates.checkedAgo', { time: mediumAgo(latestCheckedAt) })}
        </span>
      )}
      <Button
        size="sm"
        variant="ghost"
        disabled={checkingUpdates || singleHostAway}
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
    </div>
  )

  return (
    <div className="ui-as-integrations k-mkt mx">
      <MarketShellHeader
        space={space}
        currentTab={tab}
        activeKind={activeKind}
        searchQuery={space === 'installed' ? installedQuery : query}
        onSearchChange={
          space === 'installed'
            ? setInstalledQuery
            : (next) => useMarketplaceStore.setState({ query: next })
        }
        searchCounts={searchBuckets ? searchBuckets.counts : null}
        importCount={importSummary.total}
        disabled={singleHostAway}
        onAddGithub={() => setSmartAddTab('github')}
        onAddLocal={() => setSmartAddTab('local')}
        onAddMcp={() => setMcpDialog({ open: true, initialText: '' })}
        onImportAgents={() => setImportHostId(scope.hostId)}
        onPublish={() => openPublishWizard()}
        publishHintOpen={publishHintOpen}
        onPublishHintOpenChange={setPublishHintOpen}
        onPrefetchInstalled={prefetchInstalled}
        onPrefetchYou={prefetchYou}
      />

      <MarketAway>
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
                  query={installedQuery}
                  subtab={subtab}
                  onSubtabChange={(next) => setMarketplaceSubtab(next)}
                  onOpenImport={(targetHostId) =>
                    setImportHostId(targetHostId !== undefined ? targetHostId : scope.hostId)
                  }
                  onOpenDiscover={() => setMarketplaceTab('all')}
                  onPublishPath={(path) => openPublishWizard({ choice: { path, draftId: null } })}
                  updateCheckBar={installedUpdateBar}
                />
              </Suspense>
            </div>
          ) : (
            <DiscoverBody
              kind={discoverKind}
              query={filter}
              registry={registry}
              src={discoverSources}
              searchBuckets={searchBuckets}
              expandedSectionId={expandedSectionId}
              onExpandSection={onExpandSection}
              onOpenAddGithub={() => setSmartAddTab('github')}
            />
          )}
        </div>

        {smartAddTab !== null && (
          <Suspense fallback={null}>
            <SmartAddDialog
              open
              initialTab={smartAddTab}
              onOpenChange={(open) => setSmartAddTab(open ? smartAddTab : null)}
              computerName={computerLabel}
              importCount={importSummary.total}
              importAgentsText={importAgentsText}
              onInstallGithubItems={handleInstallGithubItems}
              onInstallLocalItems={handleInstallLocalItems}
              onSwitchToPublishGithub={(url) => openPublishWizard({ githubUrl: url })}
              onOpenMcpPaste={(initialText) => setMcpDialog({ open: true, initialText })}
              onOpenImport={() => setImportHostId(scope.hostId)}
              onPickWebTheme={
                isWeb
                  ? () =>
                      void window.kettu.themes
                        .install()
                        .then((res) => handleThemeInstallResult('theme', res))
                  : undefined
              }
              onPickWebWorkflow={isWeb ? () => addWorkflowFromFile(scope) : undefined}
            />
          </Suspense>
        )}

        {publishWizard.open && (
          <Suspense fallback={null}>
            <PublishWizardDialog
              open
              initialChoice={publishWizard.choice}
              initialGithubUrl={publishWizard.githubUrl}
              initialZip={publishWizard.zip}
              onOpenChange={(open) => {
                if (!open) setPublishWizard({ open: false })
              }}
            />
          </Suspense>
        )}

        {importHostId !== undefined && (
          <Suspense fallback={null}>
            <HostScopeContext.Provider value={scopeOfHost(importHostId)}>
              <ImportFromAgentsDialog
                open
                onOpenChange={(open) => {
                  if (!open) setImportHostId(undefined)
                }}
              />
            </HostScopeContext.Provider>
          </Suspense>
        )}

        {mcpDialog.open && (
          <Suspense fallback={null}>
            <McpAddDialog
              open
              initialText={mcpDialog.initialText}
              onOpenChange={(open) => setMcpDialog((prev) => ({ ...prev, open }))}
              onAdded={() => setMarketplaceTab('installed', 'mcp')}
            />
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
        <ReplaceDialog
          conflict={themeConflict}
          open={themeConflict !== null}
          onOpenChange={(open) => {
            if (!open) setThemeConflict(null)
          }}
          onReplace={(token) => {
            const name = themeConflict?.name ?? 'theme'
            setThemeConflict(null)
            void window.kettu.themes
              .replace(token)
              .then((res) => handleThemeInstallResult(name, res))
          }}
        />
        {pluginInstall.dialogs}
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
  expandedSectionId,
  onExpandSection,
  onOpenAddGithub,
}: {
  kind: DiscoverKind
  query: string
  registry: string | null
  src: DiscoverSources
  searchBuckets: SearchBuckets | null
  expandedSectionId: string | null
  onExpandSection: (id: string | null) => void
  onOpenAddGithub: () => void
}) {
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const { useMarketplaceStore } = useHostScope()
  const isSearching = query.length > 0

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
    workflow: t('redesign.workflows.intro'),
    plugins: t('kindIntro.plugins'),
    mcp: t('kindIntro.mcp'),
    themes: t('kindIntro.themes'),
  }
  const kindHeading =
    kind === 'mcp' ? t('sections.mcp') : kind !== 'all' ? t(`page.tabs.${kind}`) : null

  return (
    <>
      <DiscoverNotes kind={kind} registry={registry} query={query} src={src} />

      {isSearching && searchBuckets ? (
        <DiscoverSearchView
          kind={kind}
          query={query}
          buckets={searchBuckets}
          onOpenAddGithub={onOpenAddGithub}
        />
      ) : kind === 'skills' ? (
        <SkillsKindPage src={src} />
      ) : expandedSection ? (
        <section className="mx-dsec">
          <button type="button" className="mx-back" onClick={() => onExpandSection(null)}>
            <Icon icon={ArrowLeft01Icon} size={14} />
            <span>{t('v2.spaces.discover')}</span>
          </button>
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
          {kind !== 'all' && kindHeading && (
            <div className="mx-pagehead">
              <div className="mx-pagehead__copy">
                <h2>{kindHeading}</h2>
                {kindIntro[kind] && <p>{kindIntro[kind]}</p>}
              </div>
            </div>
          )}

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
