// Marketplace > Installed: single-row summary line with Update all, Needs you cards (each item
// appears once, lifted out of its kind until fixed), dismissible agent-import hint, 2-up compact
// kind cards with inline agent scope and update pills, 3-up Theme preview cards, Built into Kettu
// card, and a compact empty state with popular first installs.

import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowReloadHorizontalIcon,
  ArrowRight01Icon,
  Cancel01Icon,
  ComputerIcon,
  ComputerTerminal01Icon,
  Download04Icon,
  PackageIcon,
  PaintBoardIcon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { listingIdOf } from '@shared/market-community'
import { formatCatalogPublisher, summarizeListDescription } from '@shared/marketplace-discover'
import {
  countInstalledOnComputer,
  excludeLiftedItems,
  partitionNeedsYou,
  type InstalledKindFilter,
  type NeedsYouCandidate,
} from '@shared/marketplace-installed'
import {
  executeBatchUpdates,
  mapThemeMarketplaceUpdateOutcome,
  type BatchUpdateOutcome,
  type MarketplaceUpdateKind,
} from '@shared/marketplace-updates'
import {
  catalogSkillId,
  displayTitle,
  type MarketServer,
  type MarketSkill,
} from '@shared/marketplace'
import {
  MCP_TERMINAL_APPS,
  terminalApp,
  type McpTerminalApp,
  type McpTerminalRow,
} from '@shared/mcp-terminal'
import {
  nativePluginLocaleText,
  PROTOCOL_BRIDGE_PLUGIN_ID,
  type NativePluginRecord,
} from '@shared/native-plugins'
import { missingSettings, pluginState, type InstalledKettuPlugin } from '@shared/plugins'
import type { AgentId } from '@shared/thread'
import type { InstalledTheme } from '@shared/themes'
import type { WireWorkflowEntry } from '@shared/workflow'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { BrandIcon } from '@renderer/components/brand'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { useReason } from '@renderer/features/settings/theme-reason'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { AwayContent } from '@renderer/features/shell/window-host-away'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import {
  HostScopeContext,
  installMarketplaceThemeOnHost,
  scopeOfHost,
  useHostScope,
} from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { useThemesStore } from '@renderer/stores/themes'
import { openMarketplace, type MarketplaceInstalledTab } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import {
  setServerOn,
  setSkillOn,
  updateCommunityServer,
  updateCommunitySkill,
  updateManagedSkill,
} from './actions'
import {
  buildDiscoverAllSections,
  formatPublisherLabel,
  type DiscoverEntry,
} from './discover-model'
import { DiscoverRowColumns, GetPill } from './discover-views'
import {
  useAgentName,
  useBusy,
  useChoosableAgents,
  useKeptServers,
  useKettuSwitches,
  useMcpState,
} from './hooks'
import { buildAgentImportSummary, formatSourceList } from './import-model'
import { InstalledThemesSection, ThemeCard } from './installed-themes'
import { McpSignIn } from './mcp-library'
import { DriftDialog } from './mcp-terminal'
import { McpToolChangesDialog } from './mcp-tool-changes'
import {
  asksFirst,
  itemKey,
  keptItemKey,
  matchesText,
  oauthFlow,
  updateFor,
  type Listing,
} from './model'
import {
  MarketplaceScopeContext,
  useMarketplaceScopeInfo,
  useMultiHostInstalledCounts,
} from './multi-host'
import { nativePluginItemKey, useNativePlugins } from './native-plugin-hooks'
import { NativePluginIcon } from './native-plugin-icon'
import {
  applyAvailablePluginUpdate,
  pluginBusy,
  reloadPlugin,
  rollBackPlugin,
  setPluginOn,
} from './plugin-actions'
import { useInstalledPlugins, usePluginItemOff, usePluginPublisher } from './plugin-hooks'
import { PluginUpdateDialog } from './plugin-install'
import { openPluginPage } from './plugin-landing'
import { missingWords, pluginDescription, pluginTitle } from './plugin-model'
import { KETTU_ITEM } from './published-keys'
import { SkeletonRows } from './rows'
import { useInstalledThemesForHost } from './theme-hooks'
import { kettuPluginSubject, serverSubject, skillSubject, workflowSubject } from './tile-art'
import { ItemTile } from './tiles'
import { NativePluginSessionGuardDialog, WorkflowUpdateReviewDialog } from './update-dialogs'
import {
  addCommunityWorkflow,
  inspectCommunityWorkflowUpdate,
  setWorkflowEnabled,
  useWorkflows,
  useWorkflowStanding,
  type InspectedWorkflowUpdate,
} from './workflow-actions'
import {
  listingOrigin,
  workflowMatches,
  workflowName,
  workflowState,
} from './workflow-model'

function subtabToFilter(subtab: MarketplaceInstalledTab): InstalledKindFilter {
  if (
    subtab === 'plugins' ||
    subtab === 'skills' ||
    subtab === 'mcp' ||
    subtab === 'workflows' ||
    subtab === 'themes'
  ) {
    return subtab
  }
  return 'all'
}

interface AttentionMeta {
  tile: ReactNode
  title: string
  marker: string
  note: string
  action: ReactNode
  onOpen: () => void
  searchFields: readonly (string | null | undefined)[]
}

interface UpdateCandidate {
  key: string
  kind: MarketplaceUpdateKind
  name: string
  run: () => Promise<BatchUpdateOutcome>
}

const TERMINAL_APP_MARKS: Partial<Record<McpTerminalApp, AgentId>> = {
  'claude-desktop': 'claude-code',
  cursor: 'cursor',
}

/** Shared agent switch row reused by BuiltinServerPage. */
export function AgentSwitchRow({
  agentId,
  off,
  set,
}: {
  agentId: AgentId
  off: boolean
  set: (agentId: AgentId, on: boolean) => void
}) {
  const { t } = useTranslation('marketplace')
  const { useAgentsStore } = useHostScope()
  const status = useAgentsStore((s) => s.byId[agentId])
  const name = status?.name ?? agentId
  const active = status?.kettuServer.active ?? null
  const runs = status?.kettuServer.runs ?? !off
  const takesNone = status?.capabilities.mcpHttp === false
  const note = takesNone
    ? t('kettu.agent.takesNone', { name })
    : active !== null && active !== runs
      ? t('kettu.agent.nextStart', { name })
      : null
  return (
    <div className="k-mkt-switch-row" data-disabled={takesNone || undefined}>
      <AgentMark agent={agentId} size={16} dot={null} />
      <span className="k-mkt-switch-row__text">
        <span className="k-mkt-agents__name">{name}</span>
        {note && <small>{note}</small>}
      </span>
      {!takesNone && (
        <SettingSwitch
          label={t('kettu.agent.switch', { name })}
          checked={!off}
          onChange={(on) => set(agentId, on)}
        />
      )}
    </div>
  )
}

/** Inline narrowed-agent scope shown inside an installed card's status line (e.g. "Claude Code only"). */
function InlineScopeFragment({ agents }: { agents: 'all' | AgentId[] }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const allAgents = useChoosableAgents()
  const agentName = useAgentName()
  if (agents === 'all') return null
  if (allAgents.length > 0 && allAgents.every((a) => agents.includes(a.id))) return null
  if (agents.length === 0) {
    return <span>{t('redesign.installed.noAgents')}</span>
  }
  const names = agents.map((id) => agentName(id))
  const label =
    agents.length === 1
      ? t('installedView.onlyOneAgent', { name: names[0]! })
      : t('installedView.agentsCount', { count: agents.length })
  return (
    <>
      <span className="mx-ic__marks" aria-hidden="true">
        {agents.slice(0, 3).map((id) => (
          <AgentMark key={id} agent={id} size={13} hostId={hostId} dot={null} />
        ))}
      </span>
      <span title={names.join(', ')}>{label}</span>
    </>
  )
}

/** Keyboard helper for clickable card shells (`Enter` or `Space` opens the item page). */
function cardKeyDown(onOpen: () => void) {
  return (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onOpen()
    }
  }
}

export interface InstalledViewProps {
  query: string
  subtab: MarketplaceInstalledTab
  onSubtabChange: (next: MarketplaceInstalledTab) => void
  onOpenImport: (hostId?: string | null) => void
  onOpenDiscover: () => void
  onPublishPath?: (path: string) => void
  checkingUpdates?: boolean
  latestCheckedAt?: number | null
  checkUpdatesDisabled?: boolean
  onCheckAllUpdates?: () => void
}

export function InstalledView(props: InstalledViewProps) {
  const { isMultiHost } = useMarketplaceScopeInfo()
  if (isMultiHost) return <MultiHostInstalledView {...props} />
  return <HostInstalledView {...props} />
}

/**
 * Multi-host Installed view ("All computers" / "Online computers"):
 * renders a compact refresh bar and groups installed extensions by computer.
 */
function MultiHostInstalledView({
  query,
  subtab,
  onSubtabChange,
  onOpenImport,
  onOpenDiscover,
  onPublishPath,
  checkingUpdates = false,
  latestCheckedAt = null,
  checkUpdatesDisabled = false,
  onCheckAllUpdates,
}: InstalledViewProps) {
  const { t } = useTranslation(['marketplace', 'common'])
  const { targetHosts } = useMarketplaceScopeInfo()
  const filter = subtabToFilter(subtab)
  const { byHost } = useMultiHostInstalledCounts(true)

  return (
    <div className="mx-installed">
      {onCheckAllUpdates && (
        <div className="mx-isum">
          <span className="mx-isum__sp" />
          {checkingUpdates ? (
            <span className="mx-isum__dim">{t('marketplace:updates.checking')}</span>
          ) : latestCheckedAt ? (
            <span className="mx-isum__dim">
              {t('marketplace:installedView.checkedAgo', { time: mediumAgo(latestCheckedAt) })}
            </span>
          ) : null}
          <button
            type="button"
            className="mx-isum__refresh"
            disabled={checkingUpdates || checkUpdatesDisabled}
            title={t('marketplace:installedView.checkNow')}
            aria-label={t('marketplace:installedView.checkNow')}
            onClick={onCheckAllUpdates}
          >
            <span className={checkingUpdates ? 'mx-spin inline-flex' : 'inline-flex'}>
              <Icon icon={RefreshIcon} size={14} />
            </span>
          </button>
        </div>
      )}

      <div className="mx-host-groups">
        {targetHosts.map((host) => {
          const hostCounts = byHost.get(host.id)
          const groupCount = (() => {
            if (!hostCounts) return 0
            switch (filter) {
              case 'plugins':
                return hostCounts.plugins
              case 'skills':
                return hostCounts.skills
              case 'mcp':
                return hostCounts.mcp
              case 'workflows':
                return hostCounts.workflows
              case 'themes':
                return hostCounts.themes + (host.id === null ? 1 : 0)
              default:
                return hostCounts.all
            }
          })()
          const statusTag = !host.remote
            ? t('marketplace:multiHost.group.thisComputer')
            : host.away
              ? t('marketplace:multiHost.group.offlineReadOnly')
              : host.connecting
                ? t('marketplace:multiHost.group.connecting')
                : t('marketplace:multiHost.group.remoteOnline')

          return (
            <section key={host.id ?? 'local'} className="mx-host-group">
              <div className="mx-host-group__head">
                <span className="mx-host-group__icon" aria-hidden="true">
                  <HostIcon platform={host.platform} className="size-[15px]" />
                </span>
                <h2>{host.name}</h2>
                <span className="mx-host-tag" data-tone={host.away ? 'away' : undefined}>
                  {statusTag}
                </span>
                <small className="mx-host-group__count">{groupCount}</small>
              </div>
              <HostScopeContext.Provider value={scopeOfHost(host.id)}>
                <AgentMarkHost.Provider value={host.id}>
                  <MarketplaceScopeContext.Provider
                    value={{
                      pinnedHostId: host.id,
                      targetHosts: [host],
                      isMultiHost: false,
                    }}
                  >
                    <AwayContent away={host.away}>
                      <HostInstalledView
                        query={query}
                        subtab={subtab}
                        embeddedHost
                        hostAway={host.away}
                        onSubtabChange={onSubtabChange}
                        onOpenImport={() => onOpenImport(host.id)}
                        onOpenDiscover={onOpenDiscover}
                        onPublishPath={host.id === null ? onPublishPath : undefined}
                      />
                    </AwayContent>
                  </MarketplaceScopeContext.Provider>
                </AgentMarkHost.Provider>
              </HostScopeContext.Provider>
            </section>
          )
        })}
      </div>
    </div>
  )
}

function HostInstalledView({
  query,
  subtab,
  onSubtabChange,
  onOpenImport,
  onOpenDiscover,
  checkingUpdates = false,
  latestCheckedAt = null,
  checkUpdatesDisabled = false,
  onCheckAllUpdates,
  embeddedHost = false,
  hostAway = false,
}: InstalledViewProps & {
  embeddedHost?: boolean
  hostAway?: boolean
}) {
  const { t, i18n } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const { useMcpStore, useMarketplaceStore, useSettingsStore } = scope
  const loadMcp = useMcpStore((s) => s.load)
  const locale = currentLocale()
  const agentName = useAgentName()
  const hostName = useHostName()
  const pluginPublisher = usePluginPublisher()
  const themeReason = useReason()
  const pinHost = useMemo(
    () => (embeddedHost ? { hostId: scope.hostId } : {}),
    [embeddedHost, scope.hostId],
  )

  useEffect(() => {
    if (hostAway) return
    void loadMcp()
  }, [loadMcp, hostAway])

  useEffect(() => {
    if (hostAway) return
    const store = useMarketplaceStore.getState()
    store.visitAuxiliary({ installed: true })
    if (!store.skills && !store.skillsLoading) void store.loadSkills(false, true)
    if (!store.terminal) void store.loadTerminal()
    if (!store.discovery && !store.discoveryLoading) void store.loadDiscovery()
  }, [useMarketplaceStore, hostAway])

  const filter = subtabToFilter(subtab)
  const allKeptServers = useKeptServers('')
  const filteredServers = useKeptServers(query)
  const keptSkills = useSettingsStore((s) => s.settings.marketplace.skills)
  const filteredSkills = useMemo(
    () =>
      keptSkills.filter((skill) =>
        matchesText([displayTitle(skill.name), skill.name, skill.description, skill.origin], query),
      ),
    [keptSkills, query],
  )
  const skillsData = useMarketplaceStore((s) => s.skills)
  const skillUpdates = useMarketplaceStore((s) => s.skillUpdates)
  const mcpChecks = useMarketplaceStore((s) => s.mcpChecks)
  const connections = useMarketplaceStore((s) => s.connections)
  const toolChangesMap = useMarketplaceStore((s) => s.mcpToolChanges)
  const discovery = useMarketplaceStore((s) => s.discovery)
  const terminalRows = useMarketplaceStore((s) => s.terminal)
  const catalog = useMarketplaceStore((s) => s.catalog)
  const communityPages = useMarketplaceStore((s) => s.communityPages)
  const communityInstalled = useMarketplaceStore((s) => s.communityInstalled)
  const workflowUpdateRisks = useMarketplaceStore((s) => s.workflowUpdateRisks)
  const installedPlugins = useInstalledPlugins()
  const pluginsError = useMarketplaceStore((s) => s.pluginsError)
  const pluginsLoading = installedPlugins === null && !pluginsError
  const filteredPlugins = useMemo(
    () =>
      (installedPlugins ?? []).filter((plugin) =>
        matchesText(
          [
            pluginTitle(plugin.contents, locale),
            pluginDescription(plugin.contents, locale),
            plugin.contents.name,
            pluginPublisher(plugin),
          ],
          query,
        ),
      ),
    [installedPlugins, locale, pluginPublisher, query],
  )

  const localDesktop = scope.hostId === null && !isWeb
  const nativeAll = useNativePlugins()
  const allNativeInstalled = useMemo(
    () =>
      localDesktop
        ? nativeAll.plugins.filter((item) => item.installState !== 'not-installed')
        : [],
    [localDesktop, nativeAll.plugins],
  )
  const filteredNative = useMemo(
    () =>
      allNativeInstalled.filter((item) => {
        const texts = nativePluginLocaleText(item.manifest, locale)
        return matchesText(
          [
            item.manifest.name,
            texts.title,
            texts.description,
            item.platformLabel,
            item.manifest.publisher,
          ],
          query,
        )
      }),
    [allNativeInstalled, locale, query],
  )

  const { entries: allWorkflows, loaded: workflowsLoaded } = useWorkflows()
  const filteredWorkflows = useMemo(
    () => allWorkflows.filter((entry) => workflowMatches(entry, query, locale)),
    [allWorkflows, query, locale],
  )
  const localThemesState = useThemesStore((s) => s.state)
  const hostThemes = useInstalledThemesForHost(scope.hostId)
  const cloudOff = useCloudOffHere()
  const installedThemes = scope.hostId === null ? localThemesState.installed : hostThemes
  const failedTheme = scope.hostId === null ? localThemesState.failed : null

  const [reviewServerId, setReviewServerId] = useState<string | null>(null)
  const [updatePluginId, setUpdatePluginId] = useState<string | null>(null)
  const [guardNativeId, setGuardNativeId] = useState<string | null>(null)
  const [reviewWorkflow, setReviewWorkflow] = useState<InspectedWorkflowUpdate | null>(null)
  const [driftRow, setDriftRow] = useState<McpTerminalRow | null>(null)
  const [updatingScope, setUpdatingScope] = useState<string | null>(null)
  const [dismissedImportTotal, setDismissedImportTotal] = useState<number | null>(null)

  const importSummary = useMemo(
    () =>
      buildAgentImportSummary(
        discovery,
        skillsData?.own,
        keptSkills,
        agentName,
        t('marketplace:mcp.project'),
        locale,
      ),
    [discovery, skillsData?.own, keptSkills, agentName, t, locale],
  )
  const importHintDismissed =
    dismissedImportTotal !== null && importSummary.total <= dismissedImportTotal

  // Gather actionable routine updates across all extension kinds for Update all.
  const updates = useMemo<UpdateCandidate[]>(() => {
    const standings = communityInstalled?.standings
    const list: UpdateCandidate[] = []
    const seen = new Set<string>()

    for (const native of allNativeInstalled) {
      if (native.installState !== 'installed' || !native.updateAvailable || native.updateDeferred) {
        continue
      }
      const key = `native:${native.id}`
      if (!seen.has(key)) {
        seen.add(key)
        const texts = nativePluginLocaleText(native.manifest, locale)
        list.push({
          key,
          kind: 'plugins',
          name: texts.title,
          run: async () => {
            if ((native.activeSessionCount ?? 0) > 0) {
              await window.kettu.nativePlugins.deferUpdate(native.id, true)
              return 'deferred'
            }
            await window.kettu.nativePlugins.update(native.id)
            return 'updated'
          },
        })
      }
    }

    for (const plugin of installedPlugins ?? []) {
      if (plugin.held || !plugin.availableUpdate) continue
      const key = `plugin:${plugin.id}`
      if (!seen.has(key)) {
        seen.add(key)
        list.push({
          key,
          kind: 'plugins',
          name: pluginTitle(plugin.contents, locale),
          run: () => applyAvailablePluginUpdate(scope, plugin, undefined, { silentSuccess: true }),
        })
      }
    }

    for (const skill of keptSkills) {
      const hasSkillUpdate = skillUpdates[skill.id]?.hasUpdate
      const listingId = skill.source === 'kettu' ? listingIdOf(skill.id) : null
      const communityVer = listingId ? updateFor(standings?.[listingId], skill.version) : null
      if (hasSkillUpdate || communityVer) {
        const key = `skill:${skill.id}`
        if (!seen.has(key)) {
          seen.add(key)
          list.push({
            key,
            kind: 'skills',
            name: displayTitle(skill.name),
            run: () =>
              skill.source === 'kettu'
                ? updateCommunitySkill(scope, skill, { silentSuccess: true })
                : updateManagedSkill(scope, skill, { silentSuccess: true }),
          })
        }
      }
    }

    for (const { server } of allKeptServers) {
      if (server.source !== 'kettu') continue
      const listingId = listingIdOf(server.id)
      const nextVer = listingId ? updateFor(standings?.[listingId], server.version) : null
      if (!nextVer || !listingId) continue
      const key = `mcp:${server.id}`
      if (!seen.has(key)) {
        seen.add(key)
        list.push({
          key,
          kind: 'mcp',
          name: server.title,
          run: async () => {
            const page = await scope.request('market.communityListing', { id: listingId })
            if (page.state === 'listed' && page.server && !asksFirst(page.server.spec)) {
              return updateCommunityServer(scope, server, page.server, {}, { silentSuccess: true })
            }
            openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'installed', ...pinHost })
            return 'needs-review'
          },
        })
      }
    }

    for (const entry of allWorkflows) {
      if (workflowState(entry) !== 'ready') continue
      const origin = listingOrigin(entry)
      if (!origin) continue
      const nextVer = updateFor(standings?.[origin.listingId], origin.version)
      if (!nextVer) continue
      if (workflowUpdateRisks[entry.id] === 'review') continue
      const key = `wf:${entry.id}`
      if (!seen.has(key)) {
        seen.add(key)
        const name = workflowName(entry, locale)
        list.push({
          key,
          kind: 'workflows',
          name,
          run: async () => {
            const inspected = await inspectCommunityWorkflowUpdate(scope, entry)
            if ('error' in inspected) {
              toast(
                t('marketplace:toast.updateFailed', { name, error: inspected.error }),
                undefined,
                { tone: 'warning' },
              )
              return 'failed'
            }
            if (inspected.risk === 'review') return 'needs-review'
            return addCommunityWorkflow(
              scope,
              { id: origin.listingId, name },
              { update: true, approve: true, stay: true, tab: 'installed', silentSuccess: true },
            )
          },
        })
      }
    }

    if (!cloudOff) {
      for (const theme of installedThemes) {
        const listingId = theme.marketplace?.listingId
        if (!listingId) continue
        const nextVer = updateFor(standings?.[listingId], theme.marketplace!.version)
        if (!nextVer) continue
        const key = `theme:${theme.id}`
        if (!seen.has(key)) {
          seen.add(key)
          list.push({
            key,
            kind: 'themes',
            name: theme.theme.name,
            run: async () => {
              const result = await installMarketplaceThemeOnHost(scope.hostId, listingId, {
                update: true,
              })
              const outcome = mapThemeMarketplaceUpdateOutcome(result.status)
              if (result.status === 'installed') {
                void useMarketplaceStore.getState().loadCommunityInstalled(true)
              } else if (result.status === 'failed') {
                toast(
                  t('marketplace:toast.updateFailed', {
                    name: theme.theme.name,
                    error: themeReason(result.error),
                  }),
                  undefined,
                  { tone: 'warning' },
                )
              }
              return outcome
            },
          })
        }
      }
    }

    return list
  }, [
    allNativeInstalled,
    installedPlugins,
    keptSkills,
    skillUpdates,
    allKeptServers,
    allWorkflows,
    workflowUpdateRisks,
    installedThemes,
    cloudOff,
    communityInstalled,
    scope,
    pinHost,
    useMarketplaceStore,
    locale,
    themeReason,
    t,
  ])

  // Build "Needs you" candidates and lift each affected item out of its kind so every item shows once.
  const needsYou = useMemo(() => {
    const candidates: NeedsYouCandidate<AttentionMeta>[] = []

    for (const { server, listing } of allKeptServers) {
      const check = mcpChecks[server.id]
      const conn = connections?.[server.id]
      const openServer = () =>
        openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'installed', ...pinHost })

      if (server.on) {
        const needsSignIn =
          check?.state === 'needs-sign-in' ||
          (Boolean(oauthFlow(server.spec)) && Boolean(conn) && conn!.state !== 'connected')
        if (check?.state === 'error') {
          candidates.push({
            itemKey: `mcp:${server.id}`,
            kind: 'mcp',
            entityId: server.id,
            priority: 1,
            meta: {
              tile: <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />,
              title: server.title,
              marker: t('marketplace:redesign.installed.connError'),
              note: t('marketplace:mcp.fix.' + check.reason, {
                defaultValue: t('marketplace:redesign.installed.connErrorNote'),
              }),
              action: (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() =>
                    void scope
                      .request('market.checkMcp', { serverId: server.id })
                      .catch(() =>
                        toast(t('marketplace:mcp.checkFailed'), undefined, { tone: 'warning' }),
                      )
                  }
                >
                  {t('common:actions.retry')}
                </Button>
              ),
              onOpen: openServer,
              searchFields: [server.title, server.name, listing.description],
            },
          })
        } else if (needsSignIn) {
          const expired = conn?.state === 'needs-reconnect'
          candidates.push({
            itemKey: `mcp:${server.id}`,
            kind: 'mcp',
            entityId: server.id,
            priority: 2,
            meta: {
              tile: <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />,
              title: server.title,
              marker: t(
                expired
                  ? 'marketplace:redesign.installed.signInExpired'
                  : 'marketplace:redesign.installed.needsSignIn',
              ),
              note: t('marketplace:redesign.installed.signInNote', { name: server.title }),
              action: (
                <McpSignIn
                  server={server}
                  variant="primary"
                  label={
                    expired
                      ? t('marketplace:installedView.signInAgain')
                      : t('marketplace:mcp.signIn')
                  }
                />
              ),
              onOpen: openServer,
              searchFields: [server.title, server.name, listing.description],
            },
          })
        }
      }

      const changes = toolChangesMap[server.id]
      if (changes) {
        const count = changes.added.length + changes.changed.length + changes.removed.length
        candidates.push({
          itemKey: `mcp:${server.id}`,
          kind: 'mcp',
          entityId: server.id,
          priority: 3,
          meta: {
            tile: <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />,
            title: server.title,
            marker: t('marketplace:redesign.installed.toolsChanged', { count: Math.max(count, 1) }),
            note: t('marketplace:redesign.installed.toolsChangedNote'),
            action: (
              <Button size="sm" variant="primary" onClick={() => setReviewServerId(server.id)}>
                {t('marketplace:mcp.review')}
              </Button>
            ),
            onOpen: openServer,
            searchFields: [server.title, server.name, listing.description],
          },
        })
      }
    }

    for (const plugin of installedPlugins ?? []) {
      const title = pluginTitle(plugin.contents, locale)
      const desc = pluginDescription(plugin.contents, locale)
      const state = pluginState(plugin)
      const openPlugin = () => openPluginPage(plugin.id, pinHost)
      const tile = (
        <ItemTile
          subject={kettuPluginSubject({
            name: plugin.contents.name,
            icon: plugin.contents.icon,
          })}
        />
      )
      const searchFields = [title, desc, plugin.contents.name, pluginPublisher(plugin)]

      if (state === 'needsSetup') {
        const missing = missingSettings(plugin)
        candidates.push({
          itemKey: `plugin:${plugin.id}`,
          kind: 'plugins',
          entityId: plugin.id,
          entitySubkind: 'plugin',
          priority: 1,
          meta: {
            tile,
            title,
            marker: t('marketplace:redesign.installed.needsSetup'),
            note: t('marketplace:plugin.page.missing', { what: missingWords(missing) }),
            action: (
              <Button
                size="sm"
                variant="primary"
                onClick={() => openPluginPage(plugin.id, { setup: true, ...pinHost })}
              >
                {t('marketplace:plugin.row.setUp')}
              </Button>
            ),
            onOpen: openPlugin,
            searchFields,
          },
        })
      } else if (state === 'error') {
        candidates.push({
          itemKey: `plugin:${plugin.id}`,
          kind: 'plugins',
          entityId: plugin.id,
          entitySubkind: 'plugin',
          priority: 2,
          meta: {
            tile,
            title,
            marker: t('marketplace:redesign.installed.stopped'),
            note: t('marketplace:plugin.page.crashed'),
            action: (
              <Button size="sm" variant="primary" onClick={openPlugin}>
                {t('marketplace:mcp.review')}
              </Button>
            ),
            onOpen: openPlugin,
            searchFields,
          },
        })
      }

      if (plugin.held) {
        candidates.push({
          itemKey: `plugin:${plugin.id}`,
          kind: 'plugins',
          entityId: plugin.id,
          entitySubkind: 'plugin',
          priority: 3,
          meta: {
            tile,
            title,
            marker: t('marketplace:redesign.installed.updateNeedsReview'),
            note: plugin.held.version
              ? t('marketplace:installedView.pluginAsksNewPermissions', {
                  version: plugin.held.version,
                })
              : t('marketplace:plugin.row.asksNote'),
            action: (
              <Button size="sm" variant="primary" onClick={() => setUpdatePluginId(plugin.id)}>
                {t('marketplace:mcp.review')}
              </Button>
            ),
            onOpen: openPlugin,
            searchFields,
          },
        })
      }
    }

    for (const native of allNativeInstalled) {
      if (native.runState.state !== 'failed') continue
      const texts = nativePluginLocaleText(native.manifest, locale)
      const openNative = () =>
        openMarketplace({ item: nativePluginItemKey(native.id), tab: 'installed', hostId: null })
      candidates.push({
        itemKey: `native:${native.id}`,
        kind: 'plugins',
        entityId: native.id,
        entitySubkind: 'native',
        priority: 1,
        meta: {
          tile: <NativePluginIcon id={native.id} size="row" />,
          title: texts.title,
          marker: t('marketplace:nativePlugins.state.failed'),
          note: native.runState.detail ?? t('marketplace:redesign.installed.nativeFailedNote'),
          action: (
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                void window.kettu.nativePlugins
                  .restart(native.id)
                  .then(() =>
                    toast(
                      t('marketplace:nativePlugins.toast.restarted', { name: texts.title }),
                      undefined,
                      { tone: 'success' },
                    ),
                  )
                  .catch((err) =>
                    toast(
                      t('marketplace:nativePlugins.toast.failed', { error: errorMessage(err) }),
                      undefined,
                      { tone: 'warning' },
                    ),
                  )
              }}
            >
              {t('marketplace:nativePlugins.restart')}
            </Button>
          ),
          onOpen: openNative,
          searchFields: [texts.title, texts.description, native.manifest.name],
        },
      })
    }

    for (const entry of allWorkflows) {
      const wfState = workflowState(entry)
      const name = workflowName(entry, locale)
      const openWorkflow = () =>
        openMarketplace({
          item: itemKey({ kind: 'workflow', id: entry.id }),
          tab: 'installed',
          ...pinHost,
        })
      if (wfState !== 'ready') {
        candidates.push({
          itemKey: `wf:${entry.id}`,
          kind: 'workflows',
          entityId: entry.id,
          priority: 1,
          meta: {
            tile: <ItemTile subject={workflowSubject(entry)} />,
            title: name,
            marker: t(`marketplace:workflow.state.${wfState}`),
            note:
              entry.problems[0]?.message ??
              t(`marketplace:workflow.stateTitle.${wfState}`, {
                defaultValue: t('marketplace:redesign.installed.updateNeedsReview'),
              }),
            action: (
              <Button size="sm" variant="primary" onClick={openWorkflow}>
                {t('marketplace:mcp.review')}
              </Button>
            ),
            onOpen: openWorkflow,
            searchFields: [name, entry.id],
          },
        })
        continue
      }
      const origin = listingOrigin(entry)
      const nextVer = origin
        ? updateFor(communityInstalled?.standings?.[origin.listingId], origin.version)
        : null
      if (origin && nextVer && workflowUpdateRisks[entry.id] === 'review') {
        candidates.push({
          itemKey: `wf:${entry.id}`,
          kind: 'workflows',
          entityId: entry.id,
          priority: 2,
          meta: {
            tile: <ItemTile subject={workflowSubject(entry)} />,
            title: name,
            marker: t('marketplace:redesign.installed.updateNeedsReview'),
            note: t('marketplace:updates.workflowReview.attentionNote', { version: nextVer }),
            action: (
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  void inspectCommunityWorkflowUpdate(scope, entry).then((inspected) => {
                    if ('error' in inspected) {
                      toast(
                        t('marketplace:toast.updateFailed', { name, error: inspected.error }),
                        undefined,
                        { tone: 'warning' },
                      )
                    } else {
                      setReviewWorkflow(inspected)
                    }
                  })
                }}
              >
                {t('marketplace:mcp.review')}
              </Button>
            ),
            onOpen: openWorkflow,
            searchFields: [name, entry.id],
          },
        })
      }
    }

    for (const row of terminalRows ?? []) {
      if (!row.on || row.changed <= 0) continue
      const app = terminalApp(row.target)
      const label = app ? MCP_TERMINAL_APPS[app] : agentName(row.target as AgentId)
      candidates.push({
        itemKey: `terminal-drift:${row.target}`,
        kind: 'mcp',
        priority: 4,
        meta: {
          tile: (
            <span className="mx-ic__tile" aria-hidden="true">
              <Icon icon={ComputerTerminal01Icon} size={18} />
            </span>
          ),
          title: label,
          marker: t('marketplace:mcpTerminal.changed', { count: row.changed }),
          note: t('marketplace:redesign.installed.terminalDriftNote'),
          action: (
            <Button size="sm" variant="primary" onClick={() => setDriftRow(row)}>
              {t('marketplace:mcp.review')}
            </Button>
          ),
          onOpen: () => setDriftRow(row),
          searchFields: [label],
        },
      })
    }

    if (failedTheme && filter !== 'themes') {
      candidates.push({
        itemKey: `theme:${failedTheme.id}`,
        kind: 'themes',
        entityId: failedTheme.id,
        priority: 1,
        meta: {
          tile: (
            <span className="mx-ic__tile" aria-hidden="true">
              <Icon icon={PaintBoardIcon} size={18} />
            </span>
          ),
          title: failedTheme.id,
          marker: t('marketplace:themes.loadFailedMarker'),
          note: t('marketplace:themes.loadFailedAttentionNote'),
          action: (
            <Button size="sm" variant="primary" onClick={() => onSubtabChange('themes')}>
              {t('marketplace:mcp.review')}
            </Button>
          ),
          onOpen: () => onSubtabChange('themes'),
          searchFields: [failedTheme.id],
        },
      })
    }

    return partitionNeedsYou(candidates, filter)
  }, [
    allKeptServers,
    mcpChecks,
    connections,
    toolChangesMap,
    installedPlugins,
    allNativeInstalled,
    allWorkflows,
    communityInstalled,
    workflowUpdateRisks,
    terminalRows,
    failedTheme,
    filter,
    onSubtabChange,
    locale,
    agentName,
    pluginPublisher,
    scope,
    pinHost,
    t,
  ])

  // Apply search query to visible Needs you cards.
  const visibleNeedsYou = useMemo(() => {
    const q = query.trim()
    if (!q) return needsYou.visible
    return needsYou.visible.filter((entry) =>
      matchesText(
        [entry.meta.title, entry.meta.marker, entry.meta.note, ...entry.meta.searchFields],
        q,
      ),
    )
  }, [needsYou.visible, query])

  // Partition each kind by lifting out items currently in Needs you.
  const visiblePlugins = useMemo(
    () => excludeLiftedItems(filteredPlugins, (p) => p.id, needsYou.liftedPlugins),
    [filteredPlugins, needsYou.liftedPlugins],
  )
  const visibleNativePlugins = useMemo(
    () => excludeLiftedItems(filteredNative, (n) => n.id, needsYou.liftedNativePlugins),
    [filteredNative, needsYou.liftedNativePlugins],
  )
  const visibleServers = useMemo(
    () => excludeLiftedItems(filteredServers, ({ server }) => server.id, needsYou.liftedMcp),
    [filteredServers, needsYou.liftedMcp],
  )
  const visibleWorkflows = useMemo(
    () => excludeLiftedItems(filteredWorkflows, (w) => w.id, needsYou.liftedWorkflows),
    [filteredWorkflows, needsYou.liftedWorkflows],
  )

  const counts = useMemo(
    () =>
      countInstalledOnComputer({
        plugins: (installedPlugins ?? []).length,
        nativePlugins: allNativeInstalled.length,
        skills: keptSkills.length,
        mcp: allKeptServers.length,
        workflows: allWorkflows.length,
        userThemes: installedThemes.length,
        hasBuiltInTheme: scope.hostId === null,
      }),
    [
      installedPlugins,
      allNativeInstalled.length,
      keptSkills.length,
      allKeptServers.length,
      allWorkflows.length,
      installedThemes.length,
      scope.hostId,
    ],
  )

  // Build up to 4 popular starter rows for the compact empty state (matching Discover rows).
  const starterEntries = useMemo<DiscoverEntry[]>(() => {
    if (counts.userInstalled > 0) return []
    const sections = buildDiscoverAllSections(
      {
        catalog,
        catalogPending: false,
        skills: skillsData,
        skillsPending: false,
        workflows: allWorkflows,
        workflowsPending: !workflowsLoaded,
        nativePlugins: [],
        search: null,
        communityPages,
      },
      i18n.language,
    )
    const picked: DiscoverEntry[] = []
    const seen = new Set<string>()
    for (const section of sections) {
      for (const entry of section.entries) {
        if (seen.has(entry.key)) continue
        seen.add(entry.key)
        picked.push(entry)
        if (picked.length >= 4) return picked
      }
    }
    return picked
  }, [
    counts.userInstalled,
    catalog,
    skillsData,
    allWorkflows,
    workflowsLoaded,
    communityPages,
    i18n.language,
  ])

  const runBatchUpdates = async (items: readonly UpdateCandidate[], scopeKey: string) => {
    if (updatingScope !== null || items.length === 0) return
    setUpdatingScope(scopeKey)
    try {
      const { toast: summaryToast } = await executeBatchUpdates(items, (item, err) => {
        toast(
          t('marketplace:toast.updateFailed', { name: item.name, error: errorMessage(err) }),
          undefined,
          { tone: 'warning' },
        )
      })
      if (!summaryToast) return
      switch (summaryToast.kind) {
        case 'updatedAndDeferred':
          toast(
            t('marketplace:updates.batchUpdatedAndDeferred', {
              updated: summaryToast.updated,
              deferred: summaryToast.deferred,
            }),
            undefined,
            { tone: summaryToast.tone },
          )
          break
        case 'updatedAndReview':
          toast(
            t('marketplace:updates.batchUpdatedAndReview', {
              updated: summaryToast.updated,
              review: summaryToast.review,
            }),
            undefined,
            { tone: summaryToast.tone },
          )
          break
        case 'updatedAll':
          toast(
            t('marketplace:redesign.installed.updatedAll', { count: summaryToast.count }),
            undefined,
            { tone: summaryToast.tone },
          )
          break
        case 'deferredOnly':
          toast(
            t('marketplace:updates.batchDeferredOnly', { count: summaryToast.count }),
            undefined,
            { tone: summaryToast.tone },
          )
          break
        case 'reviewOnly':
          toast(
            t('marketplace:updates.batchReviewOnly', { count: summaryToast.count }),
            undefined,
            { tone: summaryToast.tone },
          )
          break
      }
    } finally {
      setUpdatingScope(null)
    }
  }

  const loadingInitial =
    !hostAway &&
    filter !== 'themes' &&
    pluginsLoading &&
    !workflowsLoaded &&
    counts.userInstalled === 0

  if (loadingInitial) {
    return <SkeletonRows rows={embeddedHost ? 2 : 4} />
  }

  const reviewServer = reviewServerId
    ? (allKeptServers.find(({ server }) => server.id === reviewServerId)?.server ?? null)
    : null
  const updatePlugin = updatePluginId
    ? ((installedPlugins ?? []).find((plugin) => plugin.id === updatePluginId) ?? null)
    : null
  const guardNativePlugin = guardNativeId
    ? (allNativeInstalled.find((plugin) => plugin.id === guardNativeId) ?? null)
    : null

  const visibleUpdates = filter === 'all' ? updates : updates.filter((u) => u.kind === filter)
  const visiblePluginsCount = visiblePlugins.length + visibleNativePlugins.length
  const visibleSkillsCount = filteredSkills.length
  const visibleMcpCount = visibleServers.length
  const visibleWorkflowsCount = visibleWorkflows.length

  const activeTerminalRows = (terminalRows ?? []).filter((row) => row.on)
  const showBuiltIn =
    (filter === 'all' || filter === 'mcp' || filter === 'skills') &&
    matchesText(
      [
        'Kettu',
        'Kettu tools',
        t('marketplace:installedView.kettuToolsName'),
        t('marketplace:redesign.installed.builtIntoKettu'),
        'MCP',
        'skills',
        ...(skillsData?.builtIn?.map((skill) => skill.name) ?? []),
      ],
      query,
    )

  // Compact empty state when nothing is installed on this computer yet.
  if (!embeddedHost && filter !== 'themes' && counts.userInstalled === 0 && !query.trim()) {
    return (
      <div className="mx-installed">
        <div className="mx-iempty">
          <span className="mx-iempty__ic" aria-hidden="true">
            <Icon icon={PackageIcon} size={22} />
          </span>
          <h2>{t('marketplace:redesign.empty.title')}</h2>
          <p>{t('marketplace:installedView.emptyBody')}</p>
          <div className="mx-iempty__acts">
            <Button size="md" variant="primary" onClick={onOpenDiscover}>
              {t('marketplace:redesign.empty.browseDiscover')}
            </Button>
            <Button
              size="md"
              variant="secondary"
              icon={<Icon icon={Download04Icon} size={15} />}
              onClick={() => onOpenImport(scope.hostId)}
            >
              {t('marketplace:installedView.importFromAgentsAction')}
            </Button>
          </div>
        </div>

        {starterEntries.length > 0 && (
          <section className="mx-dsec mx-iempty-starters">
            <div className="mx-sechead">
              <h2>{t('marketplace:installedView.popularFirstInstalls')}</h2>
            </div>
            <DiscoverRowColumns entries={starterEntries} tab="installed" />
          </section>
        )}

        {showBuiltIn && <BuiltIntoKettuSection />}
      </div>
    )
  }

  const showThemesSection =
    filter === 'themes' || (filter === 'all' && counts.showThemesInAll)

  const hasVisibleContent =
    visibleNeedsYou.length > 0 ||
    (importSummary.total > 0 && !importHintDismissed && !query.trim()) ||
    ((filter === 'all' || filter === 'plugins') && visiblePluginsCount > 0) ||
    ((filter === 'all' || filter === 'mcp') && visibleMcpCount > 0) ||
    ((filter === 'all' || filter === 'skills') && visibleSkillsCount > 0) ||
    ((filter === 'all' || filter === 'workflows') && visibleWorkflowsCount > 0) ||
    showThemesSection ||
    showBuiltIn

  if (embeddedHost && !hasVisibleContent) {
    return (
      <div className="mx-installed">
        <div className="mx-host-group__empty">
          {hostAway
            ? t('marketplace:multiHost.group.emptyOffline')
            : filter === 'all'
              ? t('marketplace:multiHost.group.empty')
              : t('marketplace:multiHost.group.emptyKind')}
        </div>
        {showBuiltIn && !hostAway && <BuiltIntoKettuSection pinHost />}
      </div>
    )
  }

  const installedCountLabel =
    scope.hostId === null
      ? t('marketplace:installedView.onThisComputer', { count: counts.summaryTotal })
      : t('marketplace:installedView.onComputer', {
          count: counts.summaryTotal,
          host: hostName(scope.hostId),
        })

  const importSources = formatSourceList(importSummary.sourceNames, locale)
  const importCountParts: string[] = []
  if (importSummary.skills.length > 0) {
    importCountParts.push(
      t('marketplace:installedView.importSkills', { count: importSummary.skills.length }),
    )
  }
  if (importSummary.mcp.length > 0) {
    importCountParts.push(
      t('marketplace:installedView.importMcp', { count: importSummary.mcp.length }),
    )
  }
  const importCountText =
    importCountParts.length > 0
      ? new Intl.ListFormat(locale, { type: 'conjunction' }).format(importCountParts)
      : ''

  return (
    <div className="mx-installed">
      {!embeddedHost && (
        <div className="mx-isum">
          <span>{installedCountLabel}</span>
          <span className="mx-isum__sp" />
          {visibleUpdates.length > 0 && (
            <span className="mx-isum__up">
              <i className="mx-isum__up-dot" aria-hidden="true" />
              {t('marketplace:redesign.installed.updatesCount', { count: visibleUpdates.length })}
            </span>
          )}
          {checkingUpdates ? (
            <span className="mx-isum__dim">
              {visibleUpdates.length > 0 ? '· ' : ''}
              {t('marketplace:updates.checking')}
            </span>
          ) : latestCheckedAt ? (
            <span className="mx-isum__dim">
              {visibleUpdates.length > 0 ? '· ' : ''}
              {t('marketplace:installedView.checkedAgo', { time: mediumAgo(latestCheckedAt) })}
            </span>
          ) : null}
          {onCheckAllUpdates && (
            <button
              type="button"
              className="mx-isum__refresh"
              disabled={checkingUpdates || checkUpdatesDisabled}
              title={t('marketplace:installedView.checkNow')}
              aria-label={t('marketplace:installedView.checkNow')}
              onClick={onCheckAllUpdates}
            >
              <span className={checkingUpdates ? 'mx-spin inline-flex' : 'inline-flex'}>
                <Icon icon={RefreshIcon} size={14} />
              </span>
            </button>
          )}
          {visibleUpdates.length > 0 && (
            <Button
              size="sm"
              variant="secondary"
              loading={updatingScope === `summary:${filter}`}
              disabled={updatingScope !== null}
              onClick={() => void runBatchUpdates(visibleUpdates, `summary:${filter}`)}
            >
              {t('marketplace:redesign.installed.updateAll')}
            </Button>
          )}
        </div>
      )}

      {visibleNeedsYou.length > 0 && (
        <section className="mx-igroup">
          <div className="mx-igroup__head">
            <h2>{t('marketplace:installedView.needsYou')}</h2>
            <span className="mx-igroup__n">{visibleNeedsYou.length}</span>
          </div>
          <div className="mx-icgrid">
            {visibleNeedsYou.map((entry) => (
              <div
                key={entry.itemKey}
                className="mx-ic"
                data-state="warn"
                role="link"
                tabIndex={0}
                onClick={entry.meta.onOpen}
                onKeyDown={cardKeyDown(entry.meta.onOpen)}
              >
                {entry.meta.tile}
                <div className="mx-ic__t">
                  <div className="mx-ic__n">{entry.meta.title}</div>
                  <div className="mx-ic__s">
                    <span className="mx-ic__warn">
                      <Icon icon={Alert02Icon} size={13} />
                      <span>{entry.meta.marker}</span>
                    </span>
                    <span className="mx-ic__why">{entry.meta.note}</span>
                  </div>
                </div>
                <div
                  className="mx-ic__e"
                  onClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => event.stopPropagation()}
                >
                  {entry.meta.action}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {importSummary.total > 0 && !importHintDismissed && !query.trim() && (
        <div className="mx-hint" role="status">
          <span className="mx-hint__ic" aria-hidden="true">
            <Icon icon={Download04Icon} size={15} />
          </span>
          {importSummary.agentIds.length > 0 && (
            <span className="mx-hint__marks" aria-hidden="true">
              {importSummary.agentIds.slice(0, 4).map((id) => (
                <AgentMark key={id} agent={id} size={15} hostId={scope.hostId} dot={null} />
              ))}
            </span>
          )}
          <span className="mx-hint__text">
            {importSources
              ? t('marketplace:installedView.importHintPrefix', { agents: importSources })
              : t('marketplace:installedView.importHintGenericPrefix')}
            <b>{importCountText}</b>
            {t('marketplace:installedView.importHintSuffix')}
          </span>
          <div className="mx-hint__acts">
            <Button size="sm" variant="ghost" onClick={() => onOpenImport(scope.hostId)}>
              {t('marketplace:installedView.reviewAndImport')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('common:actions.close')}
              icon={<Icon icon={Cancel01Icon} size={13} />}
              onClick={() => setDismissedImportTotal(importSummary.total)}
            />
          </div>
        </div>
      )}

      {(filter === 'all' || filter === 'plugins') && visiblePluginsCount > 0 && (
        <section className="mx-igroup">
          <div className="mx-igroup__head">
            <h2>{t('marketplace:page.tabs.plugins')}</h2>
            <span className="mx-igroup__n">{visiblePluginsCount}</span>
          </div>
          <div className="mx-icgrid">
            {visibleNativePlugins.map((native) => (
              <InstalledNativePluginCard
                key={native.id}
                plugin={native}
                onRequestGuard={(item) => setGuardNativeId(item.id)}
              />
            ))}
            {visiblePlugins.map((plugin) => (
              <InstalledPluginCard
                key={plugin.id}
                plugin={plugin}
                pinHost={embeddedHost}
                onReviewHeld={(id) => setUpdatePluginId(id)}
              />
            ))}
          </div>
        </section>
      )}

      {(filter === 'all' || filter === 'mcp') && visibleMcpCount > 0 && (
        <section className="mx-igroup">
          <div className="mx-igroup__head">
            <h2>{t('marketplace:sections.mcp')}</h2>
            <span className="mx-igroup__n">{visibleMcpCount}</span>
            {activeTerminalRows.length > 0 && (
              <span className="mx-igroup__end">
                <span>{t('marketplace:installedView.alsoInTerminalFor')}</span>
                <span className="mx-ic__marks" aria-hidden="true">
                  {activeTerminalRows.slice(0, 4).map((row) => {
                    const app = terminalApp(row.target)
                    const mark = app ? TERMINAL_APP_MARKS[app] : (row.target as AgentId)
                    return mark ? (
                      <AgentMark
                        key={row.target}
                        agent={mark}
                        size={14}
                        hostId={scope.hostId}
                        dot={null}
                      />
                    ) : (
                      <Icon key={row.target} icon={ComputerIcon} size={14} />
                    )
                  })}
                </span>
              </span>
            )}
          </div>
          <div className="mx-icgrid">
            {visibleServers.map(({ server, listing }) => (
              <InstalledMcpCard
                key={server.id}
                server={server}
                listing={listing}
                pinHost={embeddedHost}
              />
            ))}
          </div>
        </section>
      )}

      {(filter === 'all' || filter === 'skills') && visibleSkillsCount > 0 && (
        <section className="mx-igroup">
          <div className="mx-igroup__head">
            <h2>{t('marketplace:page.tabs.skills')}</h2>
            <span className="mx-igroup__n">{visibleSkillsCount}</span>
          </div>
          <div className="mx-icgrid">
            {filteredSkills.map((skill) => (
              <InstalledSkillCard key={skill.id} skill={skill} pinHost={embeddedHost} />
            ))}
          </div>
        </section>
      )}

      {(filter === 'all' || filter === 'workflows') && visibleWorkflowsCount > 0 && (
        <section className="mx-igroup">
          <div className="mx-igroup__head">
            <h2>{t('marketplace:page.tabs.workflow')}</h2>
            <span className="mx-igroup__n">{visibleWorkflowsCount}</span>
          </div>
          <div className="mx-icgrid">
            {visibleWorkflows.map((entry) => (
              <InstalledWorkflowCard
                key={entry.id}
                entry={entry}
                pinHost={embeddedHost}
                onReviewUpdate={(inspected) => setReviewWorkflow(inspected)}
              />
            ))}
          </div>
        </section>
      )}

      {showThemesSection &&
        (scope.hostId === null ? (
          <InstalledThemesSection
            query={query}
            compact={filter === 'all'}
            liftedIds={needsYou.liftedThemes}
          />
        ) : (
          <RemoteInstalledThemesSection
            themes={installedThemes}
            query={query}
            liftedIds={needsYou.liftedThemes}
          />
        ))}

      {showBuiltIn && (!embeddedHost || !hostAway) && (
        <BuiltIntoKettuSection pinHost={embeddedHost} />
      )}

      {!hasVisibleContent && query.trim() && (
        <p className="mx-side-caption">
          {t('marketplace:installedView.noMatchingItems', { query: query.trim() })}
        </p>
      )}

      {reviewServer && (
        <McpToolChangesDialog
          server={reviewServer}
          changes={toolChangesMap[reviewServer.id] ?? null}
          open
          onOpenChange={(open) => {
            if (!open) setReviewServerId(null)
          }}
        />
      )}
      {updatePlugin && (
        <PluginUpdateDialog
          plugin={updatePlugin}
          open
          onOpenChange={(open) => {
            if (!open) setUpdatePluginId(null)
          }}
        />
      )}
      {guardNativePlugin && (
        <NativePluginSessionGuardDialog
          plugin={guardNativePlugin}
          open
          onOpenChange={(open) => {
            if (!open) setGuardNativeId(null)
          }}
        />
      )}
      {reviewWorkflow && (
        <WorkflowUpdateReviewDialog
          inspected={reviewWorkflow}
          open
          onOpenChange={(open) => {
            if (!open) setReviewWorkflow(null)
          }}
        />
      )}
      {driftRow && <DriftDialog row={driftRow} close={() => setDriftRow(null)} />}
    </div>
  )
}

/** Remote computer's installed themes rendered with the same 3-up mini-window cards. */
function RemoteInstalledThemesSection({
  themes,
  query,
  liftedIds,
}: {
  themes: readonly InstalledTheme[]
  query: string
  liftedIds?: ReadonlySet<string>
}) {
  const { t } = useTranslation(['marketplace', 'settings'])
  const scope = useHostScope()
  const [busyId, setBusyId] = useState<string | null>(null)
  const communityInstalled = scope.useMarketplaceStore((s) => s.communityInstalled)
  const themeReason = useReason()
  const standings = communityInstalled?.standings

  const filtered = useMemo(() => {
    const q = query.trim()
    return themes.filter((item) => {
      if (liftedIds?.has(item.id)) return false
      if (!q) return true
      return matchesText(
        [
          item.theme.name,
          item.theme.author,
          item.theme.description,
          item.plugin?.title,
          item.marketplace?.handle,
        ],
        q,
      )
    })
  }, [themes, liftedIds, query])

  if (filtered.length === 0) {
    if (query.trim()) return null
    return (
      <section className="mx-igroup">
        <div className="mx-igroup__head">
          <h2>{t('marketplace:page.tabs.themes')}</h2>
          <span className="mx-igroup__n">0</span>
        </div>
        <div className="mx-host-group__empty">{t('marketplace:multiHost.remoteThemes.empty')}</div>
      </section>
    )
  }

  return (
    <section className="mx-igroup">
      <div className="mx-igroup__head">
        <h2>{t('marketplace:page.tabs.themes')}</h2>
        <span className="mx-igroup__n">{filtered.length}</span>
      </div>
      <div className="mx-icgrid" data-cols="3">
        {filtered.map((item) => {
          const listingId = item.marketplace?.listingId
          const updateVer = listingId
            ? updateFor(standings?.[listingId], item.marketplace?.version ?? null)
            : null
          const sourceLabel = item.plugin
            ? item.plugin.title
            : item.marketplace?.handle
              ? formatPublisherLabel(item.marketplace.handle, item.marketplace.official === true)
              : item.github
                ? 'GitHub'
                : t('settings:appearance.theme.file')
          const open = () => {
            if (listingId) {
              openMarketplace({
                item: itemKey({ kind: 'community', id: listingId }),
                tab: 'installed',
                hostId: scope.hostId,
              })
            }
          }
          const handleUpdate = () => {
            if (!listingId || busyId) return
            setBusyId(item.id)
            void installMarketplaceThemeOnHost(scope.hostId, listingId, { update: true })
              .then((result) => {
                if (result.status === 'installed') {
                  void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
                  toast(
                    t('marketplace:themes.toast.updated', { name: item.theme.name }),
                    undefined,
                    { tone: 'success' },
                  )
                } else if (result.status === 'failed') {
                  toast(
                    t('marketplace:toast.updateFailed', {
                      name: item.theme.name,
                      error: themeReason(result.error),
                    }),
                    undefined,
                    { tone: 'warning' },
                  )
                }
              })
              .catch((error: unknown) =>
                toast(errorMessage(error), undefined, { tone: 'warning' }),
              )
              .finally(() => setBusyId(null))
          }
          return (
            <ThemeCard
              key={item.id}
              name={item.theme.name}
              theme={item.theme}
              sourceLabel={sourceLabel}
              active={false}
              updateVersion={updateVer}
              updating={busyId === item.id}
              onOpen={open}
              onUpdate={listingId ? handleUpdate : undefined}
            />
          )
        })}
      </div>
    </section>
  )
}

/** Single "Built into Kettu" card at the end of Installed (including empty state). */
function BuiltIntoKettuSection({ pinHost = false }: { pinHost?: boolean }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const mcpStatus = scope.useMcpStore((s) => s.status)
  const builtInSkills = scope.useMarketplaceStore((s) => s.skills?.builtIn)
  const { agents, off } = useKettuSwitches()

  const server = mcpStatus?.servers.find((s) => s.builtIn) ?? null
  const toolCount = server?.tools.filter((tool) => !tool.locked && tool.group !== 'plugins').length ?? 0
  const skillCount = builtInSkills?.length ?? 0
  const enabledAgents = agents.filter((a) => !off.includes(a.id)).length
  const allAgentsOff = agents.length > 0 && enabledAgents === 0
  const allAgentsOn = agents.length === 0 || enabledAgents === agents.length

  const statusText = allAgentsOff
    ? t('installedView.kettuToolsOff')
    : toolCount > 0 && skillCount > 0
      ? allAgentsOn
        ? t('installedView.kettuToolsStatus', { tools: toolCount, skills: skillCount })
        : t('installedView.kettuToolsStatusSome', {
            tools: toolCount,
            skills: skillCount,
            on: enabledAgents,
            total: agents.length,
          })
      : toolCount > 0
        ? allAgentsOn
          ? t('installedView.kettuToolsStatusNoSkills', { tools: toolCount })
          : t('installedView.kettuToolsStatusNoSkillsSome', {
              tools: toolCount,
              on: enabledAgents,
              total: agents.length,
            })
        : t('redesign.installed.builtInSummary')

  const open = () =>
    openMarketplace({
      item: KETTU_ITEM,
      tab: 'installed',
      ...(pinHost ? { hostId: scope.hostId } : {}),
    })

  return (
    <section className="mx-igroup">
      <div className="mx-igroup__head">
        <h2>{t('redesign.installed.builtIntoKettu')}</h2>
      </div>
      <div className="mx-icgrid">
        <div
          className="mx-ic"
          data-state={allAgentsOff ? 'off' : undefined}
          role="link"
          tabIndex={0}
          onClick={open}
          onKeyDown={cardKeyDown(open)}
        >
          <BrandIcon size={36} icon="kettu" className="k-mkt-kettu-tile" />
          <div className="mx-ic__t">
            <div className="mx-ic__n">{t('installedView.kettuToolsName')}</div>
            <div className="mx-ic__s">
              {!allAgentsOff && <span className="mx-ic__ok" aria-hidden="true" />}
              <span>{statusText}</span>
            </div>
          </div>
          <div className="mx-ic__e">
            <span className="mx-ic__chev" aria-hidden="true">
              <Icon icon={ArrowRight01Icon} size={15} />
            </span>
          </div>
        </div>
      </div>
    </section>
  )
}

function InstalledPluginCard({
  plugin,
  pinHost = false,
  onReviewHeld,
}: {
  plugin: InstalledKettuPlugin
  pinHost?: boolean
  onReviewHeld: (pluginId: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const locale = currentLocale()
  const title = pluginTitle(plugin.contents, locale)
  const desc = summarizeListDescription(pluginDescription(plugin.contents, locale))
  const busy = useBusy(pluginBusy(plugin.id))
  const open = () => openPluginPage(plugin.id, pinHost ? { hostId: scope.hostId } : {})
  const allAgents = useChoosableAgents()
  const restricted =
    plugin.contents.tools.length > 0 &&
    plugin.toolAgents !== undefined &&
    plugin.toolAgents !== 'all' &&
    !(allAgents.length > 0 && allAgents.every((a) => plugin.toolAgents?.includes(a.id)))

  const statusText = !plugin.enabled
    ? t('installedView.off')
    : plugin.status || desc || t('kind.plugin')

  return (
    <div
      className="mx-ic"
      data-state={!plugin.enabled ? 'off' : undefined}
      role="link"
      tabIndex={0}
      onClick={open}
      onKeyDown={cardKeyDown(open)}
    >
      <ItemTile
        subject={kettuPluginSubject({ name: plugin.contents.name, icon: plugin.contents.icon })}
      />
      <div className="mx-ic__t">
        <div className="mx-ic__n">
          <span>{title}</span>
          {plugin.development && (
            <span className="mx-tag" data-tone="blue">
              {t('plugin.install.dev')}
            </span>
          )}
        </div>
        <div className="mx-ic__s">
          {plugin.enabled && <span className="mx-ic__ok" aria-hidden="true" />}
          {plugin.enabled && restricted && (
            <>
              <InlineScopeFragment agents={plugin.toolAgents ?? 'all'} />
              <span aria-hidden="true">·</span>
            </>
          )}
          <span>{statusText}</span>
        </div>
      </div>
      <div
        className="mx-ic__e"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {plugin.development && (
          <button
            type="button"
            className="mx-isum__refresh"
            disabled={busy}
            title={t('plugin.menu.reload')}
            aria-label={t('plugin.menu.reload')}
            onClick={() => void reloadPlugin(scope, plugin)}
          >
            <Icon icon={ArrowReloadHorizontalIcon} size={13} />
          </button>
        )}
        {plugin.availableUpdate && !plugin.held ? (
          <GetPill
            state={busy ? 'busy' : 'update'}
            label={busy ? '' : t('workflow.update.button')}
            ariaLabel={`${t('workflow.update.button')} ${title}`}
            onClick={() => void applyAvailablePluginUpdate(scope, plugin, onReviewHeld)}
          />
        ) : plugin.previous ? (
          <button
            type="button"
            className="mx-ic__link"
            disabled={busy}
            onClick={() => void rollBackPlugin(scope, plugin)}
          >
            {t('updates.rollBackShort')}
          </button>
        ) : null}
        <SettingSwitch
          label={t('listing.switch', { name: title })}
          checked={plugin.enabled}
          onChange={(on) => void setPluginOn(scope, plugin, on)}
        />
      </div>
    </div>
  )
}

function InstalledNativePluginCard({
  plugin,
  onRequestGuard,
}: {
  plugin: NativePluginRecord
  onRequestGuard: (plugin: NativePluginRecord) => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const locale = currentLocale()
  const [busy, setBusy] = useState<'toggle' | 'update' | 'defer' | 'rollback' | null>(null)
  const texts = nativePluginLocaleText(plugin.manifest, locale)
  const open = () =>
    openMarketplace({ item: nativePluginItemKey(plugin.id), tab: 'installed', hostId: null })
  const installing = plugin.installState === 'downloading' || plugin.installState === 'verifying'
  const hasUpdate = plugin.installState === 'installed' && Boolean(plugin.updateAvailable)
  const isOff = !plugin.enabled && plugin.installState === 'installed'
  const summary = isOff
    ? t('marketplace:installedView.off')
    : plugin.updateDeferred
      ? t('marketplace:updates.afterDisconnectShort')
      : plugin.runDetail ||
        summarizeListDescription(texts.summary ?? texts.description) ||
        t('marketplace:kind.plugin')

  const toggle = async (next: boolean) => {
    setBusy('toggle')
    try {
      await window.kettu.nativePlugins.setEnabled(plugin.id, next)
    } catch (err) {
      toast(t('marketplace:nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const handleUpdate = async () => {
    if ((plugin.activeSessionCount ?? 0) > 0) {
      onRequestGuard(plugin)
      return
    }
    setBusy('update')
    try {
      const next = await window.kettu.nativePlugins.update(plugin.id)
      toast(
        t('marketplace:nativePlugins.toast.updated', {
          name: texts.title,
          version: next.installedVersion ?? next.manifest.version,
        }),
        undefined,
        { tone: 'success' },
      )
    } catch (err) {
      toast(t('marketplace:nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const handleCancelDefer = async () => {
    setBusy('defer')
    try {
      await window.kettu.nativePlugins.deferUpdate(plugin.id, false)
    } catch (err) {
      toast(t('marketplace:nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const handleRollback = async () => {
    setBusy('rollback')
    try {
      const next = await window.kettu.nativePlugins.rollback(plugin.id)
      toast(
        t('marketplace:nativePlugins.toast.rolledBack', {
          name: texts.title,
          version: next.installedVersion ?? next.manifest.version,
        }),
        undefined,
        { tone: 'success' },
      )
    } catch (err) {
      toast(t('marketplace:nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div
      className="mx-ic"
      data-state={isOff ? 'off' : undefined}
      role="link"
      tabIndex={0}
      onClick={open}
      onKeyDown={cardKeyDown(open)}
    >
      <NativePluginIcon id={plugin.id} size="row" />
      <div className="mx-ic__t">
        <div className="mx-ic__n">{texts.title}</div>
        <div className="mx-ic__s">
          {!isOff && !installing && <span className="mx-ic__ok" aria-hidden="true" />}
          <span>
            {installing
              ? plugin.installProgress?.stage === 'verifying'
                ? t('marketplace:nativePlugins.verifying')
                : `${plugin.installProgress?.percent ?? 0}%`
              : summary}
          </span>
        </div>
      </div>
      <div
        className="mx-ic__e"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {installing ? (
          <GetPill state="busy" label="" ariaLabel={texts.title} onClick={() => undefined} />
        ) : hasUpdate ? (
          plugin.updateDeferred ? (
            <button
              type="button"
              className="mx-ic__link"
              disabled={busy !== null}
              onClick={() => void handleCancelDefer()}
            >
              {t('common:actions.cancel')}
            </button>
          ) : (
            <GetPill
              state={busy === 'update' ? 'busy' : 'update'}
              label={busy === 'update' ? '' : t('marketplace:workflow.update.button')}
              ariaLabel={`${t('marketplace:workflow.update.button')} ${texts.title}`}
              onClick={() => void handleUpdate()}
            />
          )
        ) : plugin.previousVersion && plugin.installState === 'installed' ? (
          <button
            type="button"
            className="mx-ic__link"
            disabled={busy !== null}
            onClick={() => void handleRollback()}
          >
            {t('marketplace:updates.rollBackShort')}
          </button>
        ) : null}
        {plugin.id !== PROTOCOL_BRIDGE_PLUGIN_ID && (
          <SettingSwitch
            label={t('marketplace:listing.switch', { name: texts.title })}
            checked={plugin.enabled}
            disabled={busy !== null || plugin.installState !== 'installed'}
            onChange={(next) => void toggle(next)}
          />
        )}
      </div>
    </div>
  )
}

function InstalledMcpCard({
  server,
  listing,
  pinHost = false,
}: {
  server: MarketServer
  listing: Listing
  pinHost?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const check = useMcpState(server)
  const conn = scope.useMarketplaceStore((s) => s.connections?.[server.id])
  const pluginOff = usePluginItemOff(server.id)
  const allAgents = useChoosableAgents()
  const listingId = server.source === 'kettu' ? listingIdOf(server.id) : null
  const standing = scope.useMarketplaceStore((s) =>
    listingId ? s.communityInstalled?.standings[listingId] : undefined,
  )
  const nextVer = listingId ? updateFor(standing, server.version) : null
  const [updatingMcp, setUpdatingMcp] = useState(false)
  const open = () =>
    openMarketplace({
      item: keptItemKey('mcp', server.id),
      tab: 'installed',
      ...(pinHost ? { hostId: scope.hostId } : {}),
    })

  const handleUpdateMcp = async () => {
    if (!listingId || updatingMcp) return
    setUpdatingMcp(true)
    try {
      const page = await scope.request('market.communityListing', { id: listingId })
      if (page.state === 'listed' && page.server && !asksFirst(page.server.spec)) {
        await updateCommunityServer(scope, server, page.server)
      } else {
        open()
      }
    } finally {
      setUpdatingMcp(false)
    }
  }

  const restricted =
    server.agents !== 'all' &&
    !(allAgents.length > 0 && allAgents.every((a) => server.agents.includes(a.id)))
  const toolCount = check?.state === 'connected' ? check.tools : null
  const account = conn?.state === 'connected' ? conn.account : null

  const statusFragment = (() => {
    if (!server.on) return <span>{t('installedView.off')}</span>
    if (check?.state === 'checking') return <span>{t('mcp.state.checking')}</span>
    if (restricted) {
      return (
        <>
          <InlineScopeFragment agents={server.agents} />
          {toolCount !== null && (
            <>
              <span aria-hidden="true">·</span>
              <span>{t('kettu.tools', { count: toolCount })}</span>
            </>
          )}
        </>
      )
    }
    if (account && toolCount !== null) {
      return <span>{t('installedView.signedInTools', { account, count: toolCount })}</span>
    }
    if (account) {
      return <span>{t('installedView.signedInAs', { account })}</span>
    }
    if (toolCount !== null) {
      return <span>{t('installedView.connectedTools', { count: toolCount })}</span>
    }
    return <span>{t('redesign.installed.ready')}</span>
  })()

  return (
    <div
      className="mx-ic"
      data-state={!server.on ? 'off' : undefined}
      role="link"
      tabIndex={0}
      onClick={open}
      onKeyDown={cardKeyDown(open)}
    >
      <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />
      <div className="mx-ic__t">
        <div className="mx-ic__n">{server.title}</div>
        <div className="mx-ic__s">
          {server.on && <span className="mx-ic__ok" aria-hidden="true" />}
          {statusFragment}
        </div>
      </div>
      <div
        className="mx-ic__e"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {nextVer && (
          <GetPill
            state={updatingMcp ? 'busy' : 'update'}
            label={updatingMcp ? '' : t('workflow.update.button')}
            ariaLabel={`${t('workflow.update.button')} ${server.title}`}
            onClick={() => void handleUpdateMcp()}
          />
        )}
        <SettingSwitch
          label={t('listing.switch', { name: server.title })}
          checked={server.on}
          disabled={pluginOff}
          onChange={(on) => void setServerOn(scope, server.id, on)}
        />
      </div>
    </div>
  )
}

function skillPublisherInfo(
  skill: MarketSkill,
): { community: boolean; publisher: string | null; fallbackKey: 'kind.skill' | 'kind.plugin' | 'skill.source.local' } {
  if (skill.source === 'catalog') {
    const parsed = catalogSkillId(skill.id)
    const owner = parsed?.repository.split('/')[0] ?? ''
    const formatted = formatCatalogPublisher(owner)
    return { community: false, publisher: formatted || owner || null, fallbackKey: 'kind.skill' }
  }
  if (skill.source === 'kettu') {
    const match = /^@([^/]+)/.exec(skill.origin)
    const handle = match?.[1] ?? ''
    if (handle === 'kettu-labs' || handle === 'kettu') {
      return { community: false, publisher: 'Kettu', fallbackKey: 'kind.skill' }
    }
    if (handle) return { community: true, publisher: `@${handle}`, fallbackKey: 'kind.skill' }
    return { community: false, publisher: 'Kettu', fallbackKey: 'kind.skill' }
  }
  if (skill.source === 'github') {
    const match = /github\.com\/([^/]+)/i.exec(skill.origin)
    const owner = match?.[1] ?? ''
    return { community: false, publisher: formatCatalogPublisher(owner) || 'GitHub', fallbackKey: 'kind.skill' }
  }
  if (skill.source === 'plugin') {
    return { community: false, publisher: skill.origin || null, fallbackKey: 'kind.plugin' }
  }
  return { community: false, publisher: null, fallbackKey: 'skill.source.local' }
}

function InstalledSkillCard({
  skill,
  pinHost = false,
}: {
  skill: MarketSkill
  pinHost?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const pluginOff = usePluginItemOff(skill.id)
  const allAgents = useChoosableAgents()
  const title = displayTitle(skill.name)
  const hasSkillUpdate = scope.useMarketplaceStore((s) =>
    Boolean(s.skillUpdates[skill.id]?.hasUpdate),
  )
  const listingId = skill.source === 'kettu' ? listingIdOf(skill.id) : null
  const standing = scope.useMarketplaceStore((s) =>
    listingId ? s.communityInstalled?.standings[listingId] : undefined,
  )
  const communityVer = listingId ? updateFor(standing, skill.version) : null
  const hasUpdate = hasSkillUpdate || Boolean(communityVer)
  const busy = useBusy(busyKey('skill', skill.id))
  const open = () =>
    openMarketplace({
      item: keptItemKey('skill', skill.id),
      tab: 'installed',
      ...(pinHost ? { hostId: scope.hostId } : {}),
    })

  const pubInfo = skillPublisherInfo(skill)
  const community = pubInfo.community
  const publisher = pubInfo.publisher ?? t(pubInfo.fallbackKey)
  const restricted =
    skill.agents !== 'all' &&
    !(allAgents.length > 0 && allAgents.every((a) => skill.agents.includes(a.id)))
  const shortDesc = summarizeListDescription(skill.description)

  const handleUpdate = () =>
    void (skill.source === 'kettu'
      ? updateCommunitySkill(scope, skill)
      : updateManagedSkill(scope, skill))

  return (
    <div
      className="mx-ic"
      data-state={!skill.on ? 'off' : undefined}
      role="link"
      tabIndex={0}
      onClick={open}
      onKeyDown={cardKeyDown(open)}
    >
      <ItemTile subject={skillSubject(skill.name)} />
      <div className="mx-ic__t">
        <div className="mx-ic__n">{title}</div>
        <div className="mx-ic__s">
          {community && (
            <>
              <span>{t('discover.communityLabel')}</span>
              <span aria-hidden="true">·</span>
            </>
          )}
          <span>{publisher}</span>
          <span aria-hidden="true">·</span>
          {busy ? (
            <span>
              {communityVer
                ? t('installedView.updatingTo', { version: communityVer })
                : t('installedView.updating')}
            </span>
          ) : !skill.on ? (
            <span>{t('installedView.off')}</span>
          ) : restricted ? (
            <InlineScopeFragment agents={skill.agents} />
          ) : (
            <span>{shortDesc ?? t('kind.skill')}</span>
          )}
        </div>
      </div>
      <div
        className="mx-ic__e"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {(hasUpdate || busy) && (
          <GetPill
            state={busy ? 'busy' : 'update'}
            label={busy ? '' : t('workflow.update.button')}
            ariaLabel={`${t('workflow.update.button')} ${title}`}
            onClick={handleUpdate}
          />
        )}
        <SettingSwitch
          label={t('listing.switch', { name: title })}
          checked={skill.on}
          disabled={pluginOff}
          onChange={(on) => void setSkillOn(scope, skill.id, on)}
        />
      </div>
    </div>
  )
}

function InstalledWorkflowCard({
  entry,
  pinHost = false,
  onReviewUpdate,
}: {
  entry: WireWorkflowEntry
  pinHost?: boolean
  onReviewUpdate: (inspected: InspectedWorkflowUpdate) => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const locale = currentLocale()
  const name = workflowName(entry, locale)
  const state = workflowState(entry)
  const origin = listingOrigin(entry)
  const { update } = useWorkflowStanding(entry)
  const busy = useBusy(origin ? busyKey('community', origin.listingId) : '')
  const [inspecting, setInspecting] = useState(false)
  const open = () =>
    openMarketplace({
      item: itemKey({ kind: 'workflow', id: entry.id }),
      tab: 'installed',
      ...(pinHost ? { hostId: scope.hostId } : {}),
    })

  const isOff = entry.enabled === false
  const stepCount = entry.workflow?.steps.length ?? 0
  const publisher = origin
    ? formatPublisherLabel(origin.handle, origin.official === true)
    : entry.source === 'github'
      ? 'GitHub'
      : t('skill.source.local')

  const handleUpdate = async () => {
    if (!origin || busy || inspecting) return
    setInspecting(true)
    try {
      const inspected = await inspectCommunityWorkflowUpdate(scope, entry)
      if ('error' in inspected) {
        toast(t('toast.updateFailed', { name, error: inspected.error }), undefined, {
          tone: 'warning',
        })
        return
      }
      if (inspected.risk === 'review') {
        onReviewUpdate(inspected)
        return
      }
      await addCommunityWorkflow(
        scope,
        { id: origin.listingId, name },
        { update: true, approve: true, stay: true, tab: 'installed' },
      )
    } finally {
      setInspecting(false)
    }
  }

  return (
    <div
      className="mx-ic"
      data-state={isOff ? 'off' : undefined}
      role="link"
      tabIndex={0}
      onClick={open}
      onKeyDown={cardKeyDown(open)}
    >
      <ItemTile subject={workflowSubject(entry)} />
      <div className="mx-ic__t">
        <div className="mx-ic__n">{name}</div>
        <div className="mx-ic__s">
          <span>{publisher}</span>
          <span aria-hidden="true">·</span>
          {isOff ? (
            <span>{t('installedView.off')}</span>
          ) : stepCount > 0 ? (
            <span>{t('installedView.workflowSteps', { count: stepCount })}</span>
          ) : (
            <span>{t('redesign.installed.workflowMenu')}</span>
          )}
        </div>
      </div>
      <div
        className="mx-ic__e"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {state === 'ready' && update && (
          <GetPill
            state={busy || inspecting ? 'busy' : 'update'}
            label={busy || inspecting ? '' : t('workflow.update.button')}
            ariaLabel={`${t('workflow.update.button')} ${name}`}
            onClick={() => void handleUpdate()}
          />
        )}
        <SettingSwitch
          label={t('listing.switch', { name })}
          checked={!isOff}
          onChange={(on) => void setWorkflowEnabled(scope, entry.id, on)}
        />
      </div>
    </div>
  )
}
