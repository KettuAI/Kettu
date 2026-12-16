// Marketplace > Installed: Needs attention first (no colored left stripes), single-line updates
// and agent-import notices, kind filter chips, grouped lists (Plugins, Skills, MCP servers,
// Workflows), Built into Kettu last, and an empty state with starter suggestions.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowReloadHorizontalIcon,
  ArrowRight01Icon,
  ComputerTerminal01Icon,
  Download01Icon,
  PackageIcon,
  PaintBoardIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { listingIdOf } from '@shared/market-community'
import { toHandle } from '@shared/market-publish'
import {
  executeBatchUpdates,
  mapThemeMarketplaceUpdateOutcome,
  type BatchUpdateOutcome,
  type MarketplaceUpdateKind,
} from '@shared/marketplace-updates'
import { displayTitle, type MarketServer, type MarketSkill } from '@shared/marketplace'
import { MCP_TERMINAL_APPS, terminalApp, type McpTerminalRow } from '@shared/mcp-terminal'
import {
  nativePluginLocaleText,
  PROTOCOL_BRIDGE_PLUGIN_ID,
  type NativePluginRecord,
} from '@shared/native-plugins'
import { missingSettings, pluginState, type InstalledKettuPlugin } from '@shared/plugins'
import type { AgentId } from '@shared/thread'
import { themeVariant, type InstalledTheme } from '@shared/themes'
import type { WireWorkflowEntry } from '@shared/workflow'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { BrandIcon } from '@renderer/components/brand'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { ThemePreview } from '@renderer/features/settings/theme-preview'
import { useReason } from '@renderer/features/settings/theme-reason'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { AwayContent } from '@renderer/features/shell/window-host-away'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import {
  HostScopeContext,
  installMarketplaceThemeOnHost,
  removeThemeOnHost,
  scopeOfHost,
  useHostScope,
} from '@renderer/stores/host-scope'
import { resolveHostLabel } from '@renderer/stores/hosts'
import { busyKey } from '@renderer/stores/marketplace'
import { useThemesStore } from '@renderer/stores/themes'
import { openMarketplace, useViewStore, type MarketplaceInstalledTab } from '@renderer/stores/view'
import {
  setServerOn,
  setSkillOn,
  updateCommunityServer,
  updateCommunitySkill,
  updateManagedSkill,
} from './actions'
import { buildDiscoverAllSections } from './discover-model'
import {
  useAgentName,
  useAttentionSummary,
  useBusy,
  useChoosableAgents,
  useKeptServers,
  useMcpState,
  useMcpToolChanges,
} from './hooks'
import { buildAgentImportSummary, formatSourceList } from './import-model'
import { InstalledThemesSection } from './installed-themes'
import { DiscoverCard } from './market-card'
import { McpSignIn } from './mcp-library'
import { DriftDialog } from './mcp-terminal'
import { McpToolChangesDialog } from './mcp-tool-changes'
import {
  asksFirst,
  itemKey,
  keptItemKey,
  matchesText,
  oauthFlow,
  parentPath,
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
import { usePublishedStore } from './published-hooks'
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
  workflowGroup,
  workflowMatches,
  workflowName,
  workflowState,
} from './workflow-model'

type InstalledKindFilter = 'all' | 'plugins' | 'skills' | 'mcp' | 'workflows' | 'themes'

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

interface AttentionEntry {
  key: string
  tile: ReactNode
  title: string
  marker: string
  note: string
  action: ReactNode
  onOpen: () => void
}

interface UpdateCandidate {
  key: string
  kind: MarketplaceUpdateKind
  name: string
  run: () => Promise<BatchUpdateOutcome>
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

/** Displays overlapping agent marks and "Only ..." when an item is limited to specific agents. */
function RestrictedAgentsIndicator({ agents }: { agents: 'all' | AgentId[] }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const allAgents = useChoosableAgents()
  const agentName = useAgentName()
  if (agents === 'all') return null
  if (allAgents.length > 0 && allAgents.every((a) => agents.includes(a.id))) return null
  if (agents.length === 0) {
    const label = t('redesign.installed.noAgents')
    return (
      <span className="mx-who__text" title={label}>
        {label}
      </span>
    )
  }
  const names = agents.map((id) => agentName(id))
  const shownNames =
    names.length <= 2
      ? names.join(', ')
      : t('redesign.installed.onlyMore', {
          first: names.slice(0, 2).join(', '),
          count: names.length - 2,
        })
  return (
    <span className="mx-who" title={names.join(', ')}>
      {agents.slice(0, 3).map((id) => (
        <span key={id} className="mx-who__mark">
          <AgentMark agent={id} size={14} hostId={hostId} dot={null} />
        </span>
      ))}
      <span className="mx-who__text">
        {t('redesign.installed.onlyAgents', { names: shownNames })}
      </span>
    </span>
  )
}

export interface InstalledViewProps {
  query: string
  subtab: MarketplaceInstalledTab
  onSubtabChange: (next: MarketplaceInstalledTab) => void
  onOpenImport: (hostId?: string | null) => void
  onOpenDiscover: () => void
  onPublishPath?: (path: string) => void
}

export function InstalledView(props: InstalledViewProps) {
  const { isMultiHost } = useMarketplaceScopeInfo()
  if (isMultiHost) return <MultiHostInstalledView {...props} />
  return <HostInstalledView {...props} />
}

/**
 * Multi-host Installed view ("All computers" / "Online computers"):
 * renders one unified kind-filter chip bar and groups installed extensions by computer
 * (this computer first, then each visible paired host).
 */
function MultiHostInstalledView({
  query,
  subtab,
  onSubtabChange,
  onOpenImport,
  onOpenDiscover,
  onPublishPath,
}: InstalledViewProps) {
  const { t } = useTranslation(['marketplace', 'common'])
  const { targetHosts } = useMarketplaceScopeInfo()
  const filter = subtabToFilter(subtab)
  const { byHost, totals } = useMultiHostInstalledCounts(true)
  const hasLocal = targetHosts.some((host) => host.id === null)
  const themesChipCount = totals.themes + (hasLocal ? 1 : 0)

  const chips: {
    id: InstalledKindFilter
    label: string
    count: number
    targetSubtab: MarketplaceInstalledTab
  }[] = [
    {
      id: 'all',
      label: t('marketplace:page.tabs.all'),
      count: totals.all,
      targetSubtab: 'overview',
    },
    {
      id: 'plugins',
      label: t('marketplace:page.tabs.plugins'),
      count: totals.plugins,
      targetSubtab: 'plugins',
    },
    {
      id: 'skills',
      label: t('marketplace:page.tabs.skills'),
      count: totals.skills,
      targetSubtab: 'skills',
    },
    {
      id: 'mcp',
      label: t('marketplace:redesign.adds.servers'),
      count: totals.mcp,
      targetSubtab: 'mcp',
    },
    {
      id: 'workflows',
      label: t('marketplace:page.tabs.workflow'),
      count: totals.workflows,
      targetSubtab: 'workflows',
    },
    {
      id: 'themes',
      label: t('marketplace:page.tabs.themes'),
      count: themesChipCount,
      targetSubtab: 'themes',
    },
  ]

  return (
    <div className="mx-installed">
      <div
        className="mx-chips mx-chips--installed"
        role="group"
        aria-label={t('marketplace:v2.installedFilter')}
      >
        {chips.map((chip) => {
          const kindStats = chip.id !== 'all' ? totals.attentionByKind[chip.id] : null
          const dotTone =
            kindStats && kindStats.attention > 0
              ? 'attention'
              : kindStats && kindStats.updates > 0
                ? 'updates'
                : null
          return (
            <button
              key={chip.id}
              type="button"
              className="mx-chip"
              aria-pressed={filter === chip.id}
              disabled={chip.id !== 'all' && chip.count === 0}
              onClick={() => onSubtabChange(chip.targetSubtab)}
            >
              {dotTone && (
                <span
                  className={
                    dotTone === 'attention'
                      ? 'mx-chip__dot mx-chip__dot--attention'
                      : 'mx-chip__dot mx-chip__dot--updates'
                  }
                  aria-hidden="true"
                />
              )}
              <span>{chip.label}</span>
              <small>{chip.count}</small>
            </button>
          )
        })}
      </div>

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
  onPublishPath,
  embeddedHost = false,
  hostAway = false,
}: InstalledViewProps & {
  embeddedHost?: boolean
  hostAway?: boolean
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const { useMcpStore, useMarketplaceStore, useSettingsStore } = scope
  const publishedStore = usePublishedStore()
  const published = publishedStore((s) => s.published)
  const loadMcp = useMcpStore((s) => s.load)
  const locale = currentLocale()
  const agentName = useAgentName()
  const pluginPublisher = usePluginPublisher()
  const themeReason = useReason()
  const pinHost = useMemo(
    () => (embeddedHost ? { hostId: scope.hostId } : {}),
    [embeddedHost, scope.hostId],
  )

  const publishedMatch = useMemo(() => {
    const paths = new Set<string>()
    const slugs = new Set<string>()
    if (published) {
      for (const origin of Object.values(published.origins)) {
        if (origin?.path) paths.add(origin.path)
      }
      for (const listing of published.mine?.listings ?? []) {
        slugs.add(`${listing.kind}:${listing.slug}`)
      }
    }
    return { paths, slugs }
  }, [published])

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
  const servers = useKeptServers(query)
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
  const attentionSummary = useAttentionSummary()
  const updatesPulse = useViewStore((s) => s.marketplaceUpdatesPulse)
  const updatesStripRef = useRef<HTMLDivElement>(null)
  const lastPulseRef = useRef(0)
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
  const nativeInstalled = useMemo(
    () =>
      localDesktop
        ? nativeAll.plugins.filter((item) => {
            if (item.installState === 'not-installed') return false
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
          })
        : [],
    [localDesktop, nativeAll.plugins, locale, query],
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

  useEffect(() => {
    if (updatesPulse <= 0 || updatesPulse === lastPulseRef.current) return
    lastPulseRef.current = updatesPulse
    const el = updatesStripRef.current
    if (!el) return
    el.classList.remove('mx-note--pulse')
    void el.offsetWidth
    el.classList.add('mx-note--pulse')
    const timer = setTimeout(() => el.classList.remove('mx-note--pulse'), 1_600)
    return () => clearTimeout(timer)
  }, [updatesPulse])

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

  // Gather actionable routine updates across native plugins, Tier 1/2 plugins, skills, MCP, workflows, and themes.
  const updates = useMemo<UpdateCandidate[]>(() => {
    const standings = communityInstalled?.standings
    const list: UpdateCandidate[] = []
    const seen = new Set<string>()
    for (const native of nativeInstalled) {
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
    for (const { server } of servers) {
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
            if (inspected.risk === 'review') {
              return 'needs-review'
            }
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
    nativeInstalled,
    installedPlugins,
    keptSkills,
    skillUpdates,
    servers,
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

  // Build "Needs attention" rows matching the orange count badge.
  const attentionRows = useMemo<AttentionEntry[]>(() => {
    const rows: AttentionEntry[] = []
    for (const { server, listing } of servers) {
      const check = mcpChecks[server.id]
      const conn = connections?.[server.id]
      const openServer = () =>
        openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'installed', ...pinHost })
      if (server.on) {
        const needsSignIn =
          check?.state === 'needs-sign-in' ||
          (Boolean(oauthFlow(server.spec)) && Boolean(conn) && conn!.state !== 'connected')
        if (check?.state === 'error') {
          rows.push({
            key: `mcp-err:${server.id}`,
            tile: <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />,
            title: server.title,
            marker: t('marketplace:redesign.installed.connError'),
            note: t('marketplace:mcp.fix.' + check.reason, {
              defaultValue: t('marketplace:redesign.installed.connErrorNote'),
            }),
            action: (
              <Button
                size="sm"
                variant="secondary"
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
          })
        } else if (needsSignIn) {
          const expired = conn?.state === 'needs-reconnect'
          rows.push({
            key: `mcp-auth:${server.id}`,
            tile: <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />,
            title: server.title,
            marker: t(
              expired
                ? 'marketplace:redesign.installed.signInExpired'
                : 'marketplace:redesign.installed.needsSignIn',
            ),
            note: t('marketplace:redesign.installed.signInNote', { name: server.title }),
            action: <McpSignIn server={server} />,
            onOpen: openServer,
          })
        }
      }
      const changes = toolChangesMap[server.id]
      if (changes) {
        const count = changes.added.length + changes.changed.length + changes.removed.length
        rows.push({
          key: `mcp-tools:${server.id}`,
          tile: <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />,
          title: server.title,
          marker: t('marketplace:redesign.installed.toolsChanged', { count: Math.max(count, 1) }),
          note: t('marketplace:redesign.installed.toolsChangedNote'),
          action: (
            <Button size="sm" variant="secondary" onClick={() => setReviewServerId(server.id)}>
              {t('marketplace:mcp.review')}
            </Button>
          ),
          onOpen: openServer,
        })
      }
    }

    for (const plugin of installedPlugins ?? []) {
      const title = pluginTitle(plugin.contents, locale)
      const state = pluginState(plugin)
      const openPlugin = () => openPluginPage(plugin.id, pinHost)
      if (state === 'needsSetup') {
        const missing = missingSettings(plugin)
        rows.push({
          key: `plugin-setup:${plugin.id}`,
          tile: (
            <ItemTile
              subject={kettuPluginSubject({
                name: plugin.contents.name,
                icon: plugin.contents.icon,
              })}
            />
          ),
          title,
          marker: t('marketplace:redesign.installed.needsSetup'),
          note: t('marketplace:plugin.page.missing', { what: missingWords(missing) }),
          action: (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => openPluginPage(plugin.id, { setup: true, ...pinHost })}
            >
              {t('marketplace:plugin.row.setUp')}
            </Button>
          ),
          onOpen: openPlugin,
        })
      } else if (state === 'error') {
        rows.push({
          key: `plugin-error:${plugin.id}`,
          tile: (
            <ItemTile
              subject={kettuPluginSubject({
                name: plugin.contents.name,
                icon: plugin.contents.icon,
              })}
            />
          ),
          title,
          marker: t('marketplace:redesign.installed.stopped'),
          note: t('marketplace:plugin.page.crashed'),
          action: (
            <Button size="sm" variant="secondary" onClick={openPlugin}>
              {t('marketplace:mcp.review')}
            </Button>
          ),
          onOpen: openPlugin,
        })
      }
      if (plugin.held) {
        rows.push({
          key: `plugin-held:${plugin.id}`,
          tile: (
            <ItemTile
              subject={kettuPluginSubject({
                name: plugin.contents.name,
                icon: plugin.contents.icon,
              })}
            />
          ),
          title,
          marker: t('marketplace:redesign.installed.updateNeedsReview'),
          note: t('marketplace:plugin.row.asksNote'),
          action: (
            <Button size="sm" variant="secondary" onClick={() => setUpdatePluginId(plugin.id)}>
              {t('marketplace:mcp.review')}
            </Button>
          ),
          onOpen: openPlugin,
        })
      }
    }

    for (const native of nativeInstalled) {
      if (native.runState.state !== 'failed') continue
      const texts = nativePluginLocaleText(native.manifest, locale)
      const openNative = () =>
        openMarketplace({ item: nativePluginItemKey(native.id), tab: 'installed', hostId: null })
      rows.push({
        key: `native-err:${native.id}`,
        tile: <NativePluginIcon id={native.id} size="row" />,
        title: texts.title,
        marker: t('marketplace:nativePlugins.state.failed'),
        note: native.runState.detail ?? t('marketplace:redesign.installed.nativeFailedNote'),
        action: (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              void window.kettu.nativePlugins
                .restart(native.id)
                .then(() =>
                  toast(
                    t('marketplace:nativePlugins.toast.restarted', { name: texts.title }),
                    undefined,
                    {
                      tone: 'success',
                    },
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
        rows.push({
          key: `wf-state:${entry.id}`,
          tile: <ItemTile subject={workflowSubject(entry)} />,
          title: name,
          marker: t(`marketplace:workflow.state.${wfState}`),
          note:
            entry.problems[0]?.message ??
            t(`marketplace:workflow.stateTitle.${wfState}`, {
              defaultValue: t('marketplace:redesign.installed.updateNeedsReview'),
            }),
          action: (
            <Button size="sm" variant="secondary" onClick={openWorkflow}>
              {t('marketplace:mcp.review')}
            </Button>
          ),
          onOpen: openWorkflow,
        })
        continue
      }
      const origin = listingOrigin(entry)
      const nextVer = origin
        ? updateFor(communityInstalled?.standings?.[origin.listingId], origin.version)
        : null
      if (origin && nextVer && workflowUpdateRisks[entry.id] === 'review') {
        rows.push({
          key: `wf-review:${entry.id}`,
          tile: <ItemTile subject={workflowSubject(entry)} />,
          title: name,
          marker: t('marketplace:redesign.installed.updateNeedsReview'),
          note: t('marketplace:updates.workflowReview.attentionNote', { version: nextVer }),
          action: (
            <Button
              size="sm"
              variant="secondary"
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
        })
      }
    }

    for (const row of terminalRows ?? []) {
      if (!row.on || row.changed <= 0) continue
      const app = terminalApp(row.target)
      const label = app ? MCP_TERMINAL_APPS[app] : agentName(row.target as AgentId)
      rows.push({
        key: `terminal-drift:${row.target}`,
        tile: (
          <span className="mx-icon-tile">
            <Icon icon={ComputerTerminal01Icon} size={18} />
          </span>
        ),
        title: label,
        marker: t('marketplace:mcpTerminal.changed', { count: row.changed }),
        note: t('marketplace:redesign.installed.terminalDriftNote'),
        action: (
          <Button size="sm" variant="secondary" onClick={() => setDriftRow(row)}>
            {t('marketplace:mcp.review')}
          </Button>
        ),
        onOpen: () => setDriftRow(row),
      })
    }

    if (failedTheme && filter !== 'themes') {
      rows.push({
        key: `theme-failed:${failedTheme.id}`,
        tile: (
          <span className="mx-icon-tile">
            <Icon icon={PaintBoardIcon} size={18} />
          </span>
        ),
        title: failedTheme.id,
        marker: t('marketplace:themes.loadFailedMarker'),
        note: t('marketplace:themes.loadFailedAttentionNote'),
        action: (
          <Button size="sm" variant="secondary" onClick={() => onSubtabChange('themes')}>
            {t('marketplace:mcp.review')}
          </Button>
        ),
        onOpen: () => onSubtabChange('themes'),
      })
    }

    return rows
  }, [
    servers,
    mcpChecks,
    connections,
    toolChangesMap,
    installedPlugins,
    nativeInstalled,
    allWorkflows,
    communityInstalled,
    workflowUpdateRisks,
    terminalRows,
    failedTheme,
    filter,
    onSubtabChange,
    locale,
    agentName,
    scope,
    pinHost,
    t,
  ])

  const pluginsCount = filteredPlugins.length + nativeInstalled.length
  const skillsCount = filteredSkills.length
  const mcpCount = servers.length
  const workflowsCount = filteredWorkflows.length
  const themesCount = useMemo(() => {
    const q = query.trim()
    const hasBuiltIn = scope.hostId === null
    if (!q) return (hasBuiltIn ? 1 : 0) + installedThemes.length
    const builtInMatch = hasBuiltIn && matchesText(['Kettu'], q) ? 1 : 0
    return (
      builtInMatch +
      installedThemes.filter((item) =>
        matchesText(
          [
            item.theme.name,
            item.theme.author,
            item.theme.description,
            item.plugin?.title,
            item.marketplace?.handle,
          ],
          q,
        ),
      ).length
    )
  }, [installedThemes, query, scope.hostId])
  const extensionsCount = pluginsCount + skillsCount + mcpCount + workflowsCount
  const totalCount = extensionsCount + installedThemes.length

  const starterCards = useMemo(() => {
    if (totalCount > 0) return []
    const sections = buildDiscoverAllSections({
      catalog,
      catalogPending: false,
      skills: skillsData,
      skillsPending: false,
      workflows: allWorkflows,
      workflowsPending: !workflowsLoaded,
      nativePlugins: [],
      search: null,
      communityPages,
    })
    const featured = sections.find((section) => section.id === 'featured') ?? sections[0]
    return (featured?.entries ?? []).slice(0, 3)
  }, [totalCount, catalog, skillsData, allWorkflows, workflowsLoaded, communityPages])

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
            {
              tone: summaryToast.tone,
            },
          )
          break
        case 'deferredOnly':
          toast(
            t('marketplace:updates.batchDeferredOnly', { count: summaryToast.count }),
            undefined,
            {
              tone: summaryToast.tone,
            },
          )
          break
        case 'reviewOnly':
          toast(
            t('marketplace:updates.batchReviewOnly', { count: summaryToast.count }),
            undefined,
            {
              tone: summaryToast.tone,
            },
          )
          break
      }
    } finally {
      setUpdatingScope(null)
    }
  }

  const loadingInitial =
    !hostAway && filter !== 'themes' && pluginsLoading && !workflowsLoaded && totalCount === 0

  if (loadingInitial) {
    return <SkeletonRows rows={embeddedHost ? 2 : 4} />
  }

  const reviewServer = reviewServerId
    ? (servers.find(({ server }) => server.id === reviewServerId)?.server ?? null)
    : null
  const updatePlugin = updatePluginId
    ? ((installedPlugins ?? []).find((plugin) => plugin.id === updatePluginId) ?? null)
    : null
  const guardNativePlugin = guardNativeId
    ? (nativeInstalled.find((plugin) => plugin.id === guardNativeId) ?? null)
    : null

  const visibleUpdates = filter === 'all' ? updates : updates.filter((u) => u.kind === filter)
  const updatesByKind = {
    plugins: updates.filter((u) => u.kind === 'plugins'),
    skills: updates.filter((u) => u.kind === 'skills'),
    mcp: updates.filter((u) => u.kind === 'mcp'),
    workflows: updates.filter((u) => u.kind === 'workflows'),
    themes: updates.filter((u) => u.kind === 'themes'),
  }

  const chips: {
    id: InstalledKindFilter
    label: string
    count: number
    targetSubtab: MarketplaceInstalledTab
  }[] = [
    {
      id: 'all',
      label: t('marketplace:page.tabs.all'),
      count: totalCount,
      targetSubtab: 'overview',
    },
    {
      id: 'plugins',
      label: t('marketplace:page.tabs.plugins'),
      count: pluginsCount,
      targetSubtab: 'plugins',
    },
    {
      id: 'skills',
      label: t('marketplace:page.tabs.skills'),
      count: skillsCount,
      targetSubtab: 'skills',
    },
    {
      id: 'mcp',
      label: t('marketplace:redesign.adds.servers'),
      count: mcpCount,
      targetSubtab: 'mcp',
    },
    {
      id: 'workflows',
      label: t('marketplace:page.tabs.workflow'),
      count: workflowsCount,
      targetSubtab: 'workflows',
    },
    {
      id: 'themes',
      label: t('marketplace:page.tabs.themes'),
      count: themesCount,
      targetSubtab: 'themes',
    },
  ]

  const builtinSkillCount = skillsData?.builtIn?.length ?? 0
  const builtInHeading = t('marketplace:redesign.installed.builtIntoKettu')
  const builtInSummary =
    builtinSkillCount > 0
      ? t('marketplace:redesign.installed.builtInSummaryWithSkills', {
          count: builtinSkillCount,
        })
      : t('marketplace:redesign.installed.builtInSummary')
  const showBuiltIn =
    (filter === 'all' || filter === 'mcp' || filter === 'skills') &&
    matchesText(
      [
        'Kettu',
        'MCP',
        'skills',
        builtInHeading,
        builtInSummary,
        ...(skillsData?.builtIn?.map((skill) => skill.name) ?? []),
      ],
      query,
    )

  if (!embeddedHost && filter !== 'themes' && totalCount === 0 && !query.trim()) {
    return (
      <div className="mx-installed">
        <div
          className="mx-chips mx-chips--installed"
          role="group"
          aria-label={t('marketplace:v2.installedFilter')}
        >
          {chips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              className="mx-chip"
              aria-pressed={filter === chip.id}
              disabled={chip.id !== 'all' && chip.count === 0}
              onClick={() => onSubtabChange(chip.targetSubtab)}
            >
              <span>{chip.label}</span>
              <small>{chip.count}</small>
            </button>
          ))}
        </div>

        <div className="mx-empty">
          <Icon icon={PackageIcon} size={28} />
          <h2>{t('marketplace:redesign.empty.title')}</h2>
          <p>{t('marketplace:redesign.empty.body')}</p>
          <div className="mx-empty__acts">
            {importSummary.total > 0 && (
              <Button size="md" variant="primary" onClick={() => onOpenImport(scope.hostId)}>
                {t('marketplace:redesign.empty.importFromAgents', { count: importSummary.total })}
              </Button>
            )}
            <Button
              size="md"
              variant={importSummary.total > 0 ? 'secondary' : 'primary'}
              onClick={onOpenDiscover}
            >
              {t('marketplace:redesign.empty.browseDiscover')}
            </Button>
          </div>
        </div>

        {showBuiltIn && <BuiltIntoKettuSection summary={builtInSummary} />}

        {starterCards.length > 0 && (
          <section className="mx-sec">
            <div className="mx-sec__head">
              <h2>{t('marketplace:redesign.empty.startWith')}</h2>
            </div>
            <div className="mx-grid">
              {starterCards.map((card) => (
                <DiscoverCard key={card.key} entry={card} tab="installed" />
              ))}
            </div>
          </section>
        )}
      </div>
    )
  }

  const updateNames =
    visibleUpdates.length <= 3
      ? visibleUpdates.map((item) => item.name).join(', ')
      : `${visibleUpdates
          .slice(0, 3)
          .map((item) => item.name)
          .join(', ')}…`
  const activeFilterLabel = chips.find((chip) => chip.id === filter)?.label ?? ''
  const updateStripActionLabel =
    visibleUpdates.length === 1
      ? t('marketplace:workflow.update.button')
      : filter === 'all'
        ? t('marketplace:redesign.installed.updateAll')
        : t('marketplace:updates.updateKind', { kind: activeFilterLabel })
  const importSources = formatSourceList(importSummary.sourceNames, locale)

  const hasVisibleEmbeddedContent =
    attentionRows.length > 0 ||
    visibleUpdates.length > 0 ||
    importSummary.total > 0 ||
    ((filter === 'all' || filter === 'plugins') && pluginsCount > 0) ||
    ((filter === 'all' || filter === 'skills') && skillsCount > 0) ||
    ((filter === 'all' || filter === 'mcp') && mcpCount > 0) ||
    ((filter === 'all' || filter === 'workflows') && workflowsCount > 0) ||
    (filter === 'themes' && (scope.hostId === null || installedThemes.length > 0)) ||
    (filter === 'all' && installedThemes.length > 0)

  if (embeddedHost && !hasVisibleEmbeddedContent) {
    return (
      <div className="mx-installed">
        <div className="mx-host-group__empty">
          {hostAway
            ? t('marketplace:multiHost.group.emptyOffline')
            : filter === 'all'
              ? t('marketplace:multiHost.group.empty')
              : t('marketplace:multiHost.group.emptyKind')}
        </div>
        {showBuiltIn && !hostAway && <BuiltIntoKettuSection summary={builtInSummary} pinHost />}
      </div>
    )
  }

  return (
    <div className="mx-installed">
      {attentionRows.length > 0 && (
        <section className="mx-group mx-group--first">
          <h3>
            {t('marketplace:redesign.installed.needsAttention')}
            <small>{attentionRows.length}</small>
          </h3>
          <div className="mx-list">
            {attentionRows.map((row) => (
              <div key={row.key} className="mx-row">
                {row.tile}
                <button type="button" className="mx-row__btn" onClick={row.onOpen}>
                  <span className="mx-row__text">
                    <b>{row.title}</b>
                    <small>
                      <span className="mx-warn">
                        <Icon icon={Alert02Icon} size={13} />
                        {row.marker}
                      </span>
                      {' · '}
                      {row.note}
                    </small>
                  </span>
                </button>
                <div className="mx-row__end">
                  {row.action}
                  <button
                    type="button"
                    className="mx-row__chev-btn"
                    aria-label={t('marketplace:mcp.openNamed', { name: row.title })}
                    onClick={row.onOpen}
                  >
                    <Icon icon={ArrowRight01Icon} size={15} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {visibleUpdates.length > 0 && (
        <div ref={updatesStripRef} className="mx-note" role="status">
          <Icon icon={Download01Icon} size={15} />
          <span className="mx-note__text">
            <b>
              {t('marketplace:redesign.installed.updatesCount', { count: visibleUpdates.length })}
            </b>
            {' · '}
            {updateNames}
          </span>
          <Button
            size="sm"
            variant="secondary"
            loading={updatingScope === `strip:${filter}`}
            disabled={updatingScope !== null}
            onClick={() => void runBatchUpdates(visibleUpdates, `strip:${filter}`)}
          >
            {updateStripActionLabel}
          </Button>
        </div>
      )}

      {importSummary.total > 0 && (
        <div className="mx-note" role="status">
          <Icon icon={Search01Icon} size={15} />
          <span className="mx-note__text">
            <b>
              {importSources
                ? t('marketplace:redesign.installed.moreInAgents', {
                    count: importSummary.total,
                    agents: importSources,
                  })
                : t('marketplace:redesign.installed.moreInAgentsGeneric', {
                    count: importSummary.total,
                  })}
            </b>
            {' · '}
            {t('marketplace:redesign.installed.moreInAgentsNote')}
          </span>
          <Button size="sm" variant="secondary" onClick={() => onOpenImport(scope.hostId)}>
            {t('marketplace:mcp.review')}
          </Button>
        </div>
      )}

      {!embeddedHost && (
        <div
          className="mx-chips mx-chips--installed"
          role="group"
          aria-label={t('marketplace:v2.installedFilter')}
        >
          {chips.map((chip) => {
            const kindStats = chip.id !== 'all' ? attentionSummary.byKind[chip.id] : null
            const dotTone =
              kindStats && kindStats.attention > 0
                ? 'attention'
                : kindStats && kindStats.updates > 0
                  ? 'updates'
                  : null
            return (
              <button
                key={chip.id}
                type="button"
                className="mx-chip"
                aria-pressed={filter === chip.id}
                disabled={chip.id !== 'all' && chip.count === 0}
                onClick={() => onSubtabChange(chip.targetSubtab)}
              >
                {dotTone && (
                  <span
                    className={
                      dotTone === 'attention'
                        ? 'mx-chip__dot mx-chip__dot--attention'
                        : 'mx-chip__dot mx-chip__dot--updates'
                    }
                    aria-hidden="true"
                  />
                )}
                <span>{chip.label}</span>
                <small>{chip.count}</small>
              </button>
            )
          })}
        </div>
      )}

      {(filter === 'all' || filter === 'plugins') && pluginsCount > 0 && (
        <section className="mx-group">
          <div className="mx-group__head">
            <h3>
              {t('marketplace:page.tabs.plugins')}
              <small>{pluginsCount}</small>
            </h3>
            {filter === 'all' && updatesByKind.plugins.length > 1 && (
              <button
                type="button"
                className="mx-group__batch"
                disabled={updatingScope !== null}
                onClick={() => void runBatchUpdates(updatesByKind.plugins, 'group:plugins')}
              >
                {t('marketplace:updates.updateCount', { count: updatesByKind.plugins.length })}
              </button>
            )}
          </div>
          <div className="mx-list">
            {filteredPlugins.map((plugin) => (
              <InstalledPluginRow
                key={plugin.id}
                plugin={plugin}
                pinHost={embeddedHost}
                onReviewHeld={(id) => setUpdatePluginId(id)}
                isPublished={
                  plugin.source.kind === 'local' &&
                  (publishedMatch.paths.has(plugin.source.path) ||
                    publishedMatch.slugs.has(`agent-plugin:${toHandle(plugin.contents.name)}`))
                }
                onPublish={onPublishPath}
              />
            ))}
            {nativeInstalled.map((native) => (
              <InstalledNativePluginRow
                key={native.id}
                plugin={native}
                onRequestGuard={(item) => setGuardNativeId(item.id)}
              />
            ))}
          </div>
        </section>
      )}

      {(filter === 'all' || filter === 'skills') && skillsCount > 0 && (
        <section className="mx-group">
          <div className="mx-group__head">
            <h3>
              {t('marketplace:page.tabs.skills')}
              <small>{skillsCount}</small>
            </h3>
            {filter === 'all' && updatesByKind.skills.length > 1 && (
              <button
                type="button"
                className="mx-group__batch"
                disabled={updatingScope !== null}
                onClick={() => void runBatchUpdates(updatesByKind.skills, 'group:skills')}
              >
                {t('marketplace:updates.updateCount', { count: updatesByKind.skills.length })}
              </button>
            )}
          </div>
          <div className="mx-list">
            {filteredSkills.map((skill) => (
              <InstalledSkillRow
                key={skill.id}
                skill={skill}
                pinHost={embeddedHost}
                isPublished={
                  skill.source === 'local' &&
                  Boolean(
                    (skill.origin && publishedMatch.paths.has(skill.origin)) ||
                    publishedMatch.slugs.has(`skill:${toHandle(skill.name)}`),
                  )
                }
                onPublish={onPublishPath}
              />
            ))}
          </div>
        </section>
      )}

      {(filter === 'all' || filter === 'mcp') && mcpCount > 0 && (
        <section className="mx-group">
          <div className="mx-group__head">
            <h3>
              {t('marketplace:redesign.adds.servers')}
              <small>{mcpCount}</small>
            </h3>
            {filter === 'all' && updatesByKind.mcp.length > 1 && (
              <button
                type="button"
                className="mx-group__batch"
                disabled={updatingScope !== null}
                onClick={() => void runBatchUpdates(updatesByKind.mcp, 'group:mcp')}
              >
                {t('marketplace:updates.updateCount', { count: updatesByKind.mcp.length })}
              </button>
            )}
          </div>
          <div className="mx-list">
            {servers.map(({ server, listing }) => (
              <InstalledMcpRow
                key={server.id}
                server={server}
                listing={listing}
                pinHost={embeddedHost}
              />
            ))}
          </div>
        </section>
      )}

      {(filter === 'all' || filter === 'workflows') && workflowsCount > 0 && (
        <section className="mx-group">
          <div className="mx-group__head">
            <h3>
              {t('marketplace:page.tabs.workflow')}
              <small>{workflowsCount}</small>
            </h3>
            {filter === 'all' && updatesByKind.workflows.length > 1 && (
              <button
                type="button"
                className="mx-group__batch"
                disabled={updatingScope !== null}
                onClick={() => void runBatchUpdates(updatesByKind.workflows, 'group:workflows')}
              >
                {t('marketplace:updates.updateCount', { count: updatesByKind.workflows.length })}
              </button>
            )}
          </div>
          <div className="mx-list">
            {filteredWorkflows.map((entry) => {
              const wfFolder = entry.file ? parentPath(entry.file) : null
              const wfSlug = entry.workflow?.name ? toHandle(entry.workflow.name) : ''
              return (
                <InstalledWorkflowRow
                  key={entry.id}
                  entry={entry}
                  pinHost={embeddedHost}
                  onReviewUpdate={(inspected) => setReviewWorkflow(inspected)}
                  isPublished={Boolean(
                    (wfFolder && publishedMatch.paths.has(wfFolder)) ||
                    (wfSlug && publishedMatch.slugs.has(`workflow:${wfSlug}`)),
                  )}
                  onPublish={onPublishPath}
                />
              )
            })}
          </div>
        </section>
      )}

      {filter === 'themes' &&
        (scope.hostId === null ? (
          <InstalledThemesSection query={query} onPublishPath={onPublishPath} />
        ) : (
          <RemoteInstalledThemesSection themes={installedThemes} />
        ))}

      {filter === 'all' &&
        installedThemes.length > 0 &&
        (scope.hostId === null ? (
          <InstalledThemesSection
            query={query}
            compact
            onOpenAllThemes={() => onSubtabChange('themes')}
            onPublishPath={onPublishPath}
          />
        ) : (
          <RemoteInstalledThemesSection themes={installedThemes} />
        ))}

      {showBuiltIn && (!embeddedHost || !hostAway) && (
        <BuiltIntoKettuSection summary={builtInSummary} pinHost={embeddedHost} />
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

/** Remote computer's installed themes list (read from remote host-admin, never mixing local window themes). */
function RemoteInstalledThemesSection({ themes }: { themes: readonly InstalledTheme[] }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [busyId, setBusyId] = useState<string | null>(null)
  const communityInstalled = scope.useMarketplaceStore((s) => s.communityInstalled)
  const themeReason = useReason()

  if (themes.length === 0) {
    return <div className="mx-host-group__empty">{t('multiHost.remoteThemes.empty')}</div>
  }

  const handleUpdate = async (item: InstalledTheme) => {
    const listingId = item.marketplace?.listingId
    if (!listingId || busyId !== null) return
    setBusyId(item.id)
    try {
      const result = await installMarketplaceThemeOnHost(scope.hostId, listingId, { update: true })
      if (result.status === 'installed') {
        void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
        toast(t('themes.toast.updated', { name: item.theme.name }), undefined, { tone: 'success' })
      } else if (result.status === 'failed') {
        toast(
          t('toast.updateFailed', { name: item.theme.name, error: themeReason(result.error) }),
          undefined,
          { tone: 'warning' },
        )
      }
    } catch (error) {
      toast(
        t('toast.updateFailed', { name: item.theme.name, error: errorMessage(error) }),
        undefined,
        { tone: 'warning' },
      )
    } finally {
      setBusyId(null)
    }
  }

  const handleRemove = async (item: InstalledTheme) => {
    if (busyId !== null || scope.hostId === null) return
    setBusyId(item.id)
    try {
      await removeThemeOnHost(scope.hostId, item.id)
      toast(
        t('multiHost.remoteThemes.removed', {
          name: item.theme.name,
          host: resolveHostLabel(scope.hostId),
        }),
        undefined,
        { tone: 'success' },
      )
    } catch (error) {
      toast(
        t('toast.changeFailed', { name: item.theme.name, error: errorMessage(error) }),
        undefined,
        { tone: 'warning' },
      )
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section className="mx-group">
      <div className="mx-group__head">
        <h3>
          {t('page.tabs.themes')}
          <small>{themes.length}</small>
        </h3>
      </div>
      <div className="mx-list">
        {themes.map((item) => {
          const listingId = item.marketplace?.listingId
          const standing = listingId ? communityInstalled?.standings[listingId] : undefined
          const nextVer = item.marketplace ? updateFor(standing, item.marketplace.version) : null
          const lightPreview = themeVariant(item.theme, 'light')?.colors
          const darkPreview = themeVariant(item.theme, 'dark')?.colors
          const subtitle = item.theme.author || item.marketplace?.handle || t('kind.theme')
          const openListing = listingId
            ? () =>
                openMarketplace({
                  item: itemKey({ kind: 'community', id: listingId }),
                  tab: 'installed',
                  hostId: scope.hostId,
                })
            : undefined
          return (
            <div key={item.id} className="mx-row">
              <span aria-hidden className="mx-theme-tile">
                <ThemePreview
                  light={lightPreview}
                  dark={darkPreview}
                  compact
                  className="mx-theme-tile__swatch"
                />
              </span>
              {openListing ? (
                <button type="button" className="mx-row__btn" onClick={openListing}>
                  <span className="mx-row__text">
                    <b>{item.theme.name}</b>
                    <small>{subtitle}</small>
                  </span>
                </button>
              ) : (
                <div className="mx-row__btn">
                  <span className="mx-row__text">
                    <b>{item.theme.name}</b>
                    <small>{subtitle}</small>
                  </span>
                </div>
              )}
              <div className="mx-row__end">
                {nextVer && (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={busyId === item.id}
                    disabled={busyId !== null}
                    onClick={() => void handleUpdate(item)}
                  >
                    {t('themes.update')}
                  </Button>
                )}
                {!item.plugin && (
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={busyId === item.id}
                    disabled={busyId !== null}
                    onClick={() => void handleRemove(item)}
                  >
                    {t('multiHost.remoteThemes.remove')}
                  </Button>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

/** Built-in Kettu MCP server and skills entry shown in Installed, including empty state. */
function BuiltIntoKettuSection({
  summary,
  pinHost = false,
}: {
  summary: string
  pinHost?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const open = () =>
    openMarketplace({
      item: KETTU_ITEM,
      tab: 'installed',
      ...(pinHost ? { hostId: scope.hostId } : {}),
    })
  return (
    <section className="mx-group">
      <h3>{t('redesign.installed.builtIntoKettu')}</h3>
      <div className="mx-list">
        <div className="mx-row">
          <BrandIcon size={40} icon="kettu" className="k-mkt-kettu-tile" />
          <button type="button" className="mx-row__btn" onClick={open}>
            <span className="mx-row__text">
              <b>Kettu</b>
              <small>{summary}</small>
            </span>
          </button>
          <div className="mx-row__end">
            <button
              type="button"
              className="mx-row__chev-btn"
              aria-label={t('mcp.openNamed', { name: 'Kettu' })}
              onClick={open}
            >
              <Icon icon={ArrowRight01Icon} size={15} />
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}

function InstalledPluginRow({
  plugin,
  pinHost = false,
  onReviewHeld,
  isPublished,
  onPublish,
}: {
  plugin: InstalledKettuPlugin
  pinHost?: boolean
  onReviewHeld: (pluginId: string) => void
  isPublished?: boolean
  onPublish?: (path: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const locale = currentLocale()
  const title = pluginTitle(plugin.contents, locale)
  const desc = pluginDescription(plugin.contents, locale)
  const state = pluginState(plugin)
  const busy = useBusy(pluginBusy(plugin.id))
  const open = () => openPluginPage(plugin.id, pinHost ? { hostId: scope.hostId } : {})
  const localPath = plugin.source.kind === 'local' ? plugin.source.path : null

  const warnLabel =
    state === 'needsSetup'
      ? t('redesign.installed.needsSetup')
      : state === 'error'
        ? t('redesign.installed.stopped')
        : plugin.held
          ? t('redesign.installed.updateNeedsReview')
          : null

  const summaryLine = !plugin.enabled
    ? t('installed.off')
    : plugin.status || desc || t('kind.plugin')

  const nextVer = plugin.held?.version ?? plugin.availableUpdate?.version ?? null
  const currentVer = plugin.contents.version
  const verTransition =
    (plugin.held || plugin.availableUpdate) && nextVer
      ? currentVer
        ? `v${currentVer} → v${nextVer}`
        : `v${nextVer}`
      : null

  return (
    <div className="mx-row" data-dim={!plugin.enabled ? '' : undefined}>
      <ItemTile
        subject={kettuPluginSubject({ name: plugin.contents.name, icon: plugin.contents.icon })}
      />
      <button type="button" className="mx-row__btn" onClick={open}>
        <span className="mx-row__text">
          <b>
            {title}
            {plugin.development && (
              <span className="mx-tag" data-tone="blue">
                {t('plugin.install.dev')}
              </span>
            )}
            {plugin.development && currentVer && (
              <span className="mx-tag mx-mono">v{currentVer}</span>
            )}
            {verTransition && <span className="mx-ver-bump">{verTransition}</span>}
          </b>
          <small>
            {warnLabel ? (
              <span className="mx-warn">
                <Icon icon={Alert02Icon} size={13} />
                {warnLabel}
              </span>
            ) : (
              summaryLine
            )}
          </small>
        </span>
      </button>
      <div className="mx-row__end">
        {plugin.development && (
          <Button
            size="sm"
            variant="ghost"
            loading={busy}
            icon={<Icon icon={ArrowReloadHorizontalIcon} size={13} />}
            onClick={() => void reloadPlugin(scope, plugin)}
          >
            {t('plugin.menu.reload')}
          </Button>
        )}
        {localPath && onPublish && !isWeb && (
          <Button
            size="sm"
            variant={isPublished ? 'secondary' : 'primary'}
            onClick={() => onPublish(localPath)}
          >
            {isPublished ? t('redesign.publish.newVersionShort') : t('published.publish')}
          </Button>
        )}
        {plugin.held ? (
          <Button size="sm" variant="secondary" onClick={() => onReviewHeld(plugin.id)}>
            {t('mcp.review')}
          </Button>
        ) : plugin.availableUpdate ? (
          <Button
            size="sm"
            variant="secondary"
            loading={busy}
            onClick={() => void applyAvailablePluginUpdate(scope, plugin, onReviewHeld)}
          >
            {t('workflow.update.button')}
          </Button>
        ) : plugin.previous ? (
          <Button
            size="sm"
            variant="ghost"
            loading={busy}
            onClick={() => void rollBackPlugin(scope, plugin)}
          >
            {t('updates.rollBackShort')}
          </Button>
        ) : null}
        {plugin.contents.tools.length > 0 && (
          <RestrictedAgentsIndicator agents={plugin.toolAgents ?? 'all'} />
        )}
        <SettingSwitch
          label={t('listing.switch', { name: title })}
          checked={plugin.enabled}
          onChange={(on) => void setPluginOn(scope, plugin, on)}
        />
        <button
          type="button"
          className="mx-row__chev-btn"
          aria-label={t('mcp.openNamed', { name: title })}
          onClick={open}
        >
          <Icon icon={ArrowRight01Icon} size={15} />
        </button>
      </div>
    </div>
  )
}

function InstalledNativePluginRow({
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
  const failed = plugin.runState.state === 'failed'
  const installing = plugin.installState === 'downloading' || plugin.installState === 'verifying'
  const hasUpdate = plugin.installState === 'installed' && Boolean(plugin.updateAvailable)
  const verTransition =
    hasUpdate && plugin.installedVersion && plugin.latestVersion
      ? `v${plugin.installedVersion} → v${plugin.latestVersion}`
      : null
  const summary =
    !plugin.enabled && plugin.installState === 'installed'
      ? t('marketplace:installed.off')
      : (texts.summary ?? texts.description)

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
      className="mx-row"
      data-dim={!plugin.enabled && plugin.installState === 'installed' ? '' : undefined}
    >
      <NativePluginIcon id={plugin.id} size="row" />
      <button type="button" className="mx-row__btn" onClick={open}>
        <span className="mx-row__text">
          <b>
            {texts.title}
            {verTransition && <span className="mx-ver-bump">{verTransition}</span>}
          </b>
          <small>
            {failed ? (
              <span className="mx-warn">
                <Icon icon={Alert02Icon} size={13} />
                {t('marketplace:nativePlugins.state.failed')}
              </span>
            ) : (
              summary
            )}
          </small>
        </span>
      </button>
      <div className="mx-row__end">
        {installing ? (
          <span className="mx-progress-pill">
            {plugin.installProgress?.stage === 'verifying'
              ? t('marketplace:nativePlugins.verifying')
              : `${plugin.installProgress?.percent ?? 0}%`}
          </span>
        ) : hasUpdate ? (
          plugin.updateDeferred ? (
            <>
              <span className="mx-deferred-pill">
                {t('marketplace:updates.afterDisconnectShort')}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy !== null}
                onClick={() => void handleCancelDefer()}
              >
                {t('common:actions.cancel')}
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              loading={busy === 'update'}
              disabled={busy !== null}
              onClick={() => void handleUpdate()}
            >
              {(plugin.activeSessionCount ?? 0) > 0
                ? t('marketplace:updates.updateEllipsis')
                : t('marketplace:workflow.update.button')}
            </Button>
          )
        ) : plugin.previousVersion && plugin.installState === 'installed' ? (
          <Button
            size="sm"
            variant="ghost"
            loading={busy === 'rollback'}
            disabled={busy !== null}
            onClick={() => void handleRollback()}
          >
            {t('marketplace:updates.rollBackShort')}
          </Button>
        ) : null}
        {plugin.id !== PROTOCOL_BRIDGE_PLUGIN_ID && (
          <SettingSwitch
            label={t('marketplace:listing.switch', { name: texts.title })}
            checked={plugin.enabled}
            disabled={busy !== null || plugin.installState !== 'installed'}
            onChange={(next) => void toggle(next)}
          />
        )}
        <button
          type="button"
          className="mx-row__chev-btn"
          aria-label={t('marketplace:mcp.openNamed', { name: texts.title })}
          onClick={open}
        >
          <Icon icon={ArrowRight01Icon} size={15} />
        </button>
      </div>
    </div>
  )
}

function InstalledSkillRow({
  skill,
  pinHost = false,
  isPublished,
  onPublish,
}: {
  skill: MarketSkill
  pinHost?: boolean
  isPublished?: boolean
  onPublish?: (path: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const pluginOff = usePluginItemOff(skill.id)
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
  const line = !skill.on
    ? t('installed.off')
    : skill.description || (skill.source === 'local' ? t('skill.source.local') : t('kind.skill'))
  const verTransition =
    communityVer && skill.version
      ? `v${skill.version} → v${communityVer}`
      : communityVer
        ? `v${communityVer}`
        : null
  const localPath = skill.source === 'local' && skill.origin ? skill.origin : null

  return (
    <div className="mx-row" data-dim={!skill.on ? '' : undefined}>
      <ItemTile subject={skillSubject(skill.name)} />
      <button type="button" className="mx-row__btn" onClick={open}>
        <span className="mx-row__text">
          <b>
            {title}
            {verTransition && <span className="mx-ver-bump">{verTransition}</span>}
          </b>
          <small>{line}</small>
        </span>
      </button>
      <div className="mx-row__end">
        {localPath && onPublish && !isWeb && (
          <Button size="sm" variant="secondary" onClick={() => onPublish(localPath)}>
            {isPublished ? t('redesign.publish.newVersionShort') : t('published.publish')}
          </Button>
        )}
        {hasUpdate && (
          <Button
            size="sm"
            variant="secondary"
            loading={busy}
            onClick={() =>
              void (skill.source === 'kettu'
                ? updateCommunitySkill(scope, skill)
                : updateManagedSkill(scope, skill))
            }
          >
            {t('workflow.update.button')}
          </Button>
        )}
        <RestrictedAgentsIndicator agents={skill.agents} />
        <SettingSwitch
          label={t('listing.switch', { name: title })}
          checked={skill.on}
          disabled={pluginOff}
          onChange={(on) => void setSkillOn(scope, skill.id, on)}
        />
        <button
          type="button"
          className="mx-row__chev-btn"
          aria-label={t('mcp.openNamed', { name: title })}
          onClick={open}
        >
          <Icon icon={ArrowRight01Icon} size={15} />
        </button>
      </div>
    </div>
  )
}

function InstalledMcpRow({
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
  const changes = useMcpToolChanges(server.id)
  const pluginOff = usePluginItemOff(server.id)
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

  const needsSignIn =
    server.on &&
    (check?.state === 'needs-sign-in' ||
      (Boolean(oauthFlow(server.spec)) && Boolean(conn) && conn!.state !== 'connected'))

  let warn: { label: string; extra?: string } | null = null
  if (server.on && check?.state === 'error') {
    warn = { label: t('redesign.installed.connError') }
  } else if (needsSignIn) {
    warn = {
      label: t(
        conn?.state === 'needs-reconnect'
          ? 'redesign.installed.signInExpired'
          : 'redesign.installed.needsSignIn',
      ),
    }
  } else if (changes) {
    const count = changes.added.length + changes.changed.length + changes.removed.length
    warn = {
      label: t('redesign.installed.toolsChanged', { count: Math.max(count, 1) }),
      extra: t('redesign.installed.waitingReview'),
    }
  }

  const plainLine = !server.on
    ? t('installed.off')
    : check?.state === 'connected'
      ? t('redesign.installed.readyWithTools', { count: check.tools })
      : check?.state === 'checking'
        ? t('mcp.state.checking')
        : t('redesign.installed.ready')
  const verTransition =
    nextVer && server.version ? `v${server.version} → v${nextVer}` : nextVer ? `v${nextVer}` : null

  return (
    <div className="mx-row" data-dim={!server.on ? '' : undefined}>
      <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />
      <button type="button" className="mx-row__btn" onClick={open}>
        <span className="mx-row__text">
          <b>
            {server.title}
            {verTransition && <span className="mx-ver-bump">{verTransition}</span>}
          </b>
          <small>
            {warn ? (
              <>
                <span className="mx-warn">
                  <Icon icon={Alert02Icon} size={13} />
                  {warn.label}
                </span>
                {warn.extra ? ` · ${warn.extra}` : null}
              </>
            ) : (
              plainLine
            )}
          </small>
        </span>
      </button>
      <div className="mx-row__end">
        {nextVer && (
          <Button
            size="sm"
            variant="secondary"
            loading={updatingMcp}
            onClick={() => void handleUpdateMcp()}
          >
            {t('workflow.update.button')}
          </Button>
        )}
        <RestrictedAgentsIndicator agents={server.agents} />
        <SettingSwitch
          label={t('listing.switch', { name: server.title })}
          checked={server.on}
          disabled={pluginOff}
          onChange={(on) => void setServerOn(scope, server.id, on)}
        />
        <button
          type="button"
          className="mx-row__chev-btn"
          aria-label={t('mcp.openNamed', { name: server.title })}
          onClick={open}
        >
          <Icon icon={ArrowRight01Icon} size={15} />
        </button>
      </div>
    </div>
  )
}

function InstalledWorkflowRow({
  entry,
  pinHost = false,
  onReviewUpdate,
  isPublished,
  onPublish,
}: {
  entry: WireWorkflowEntry
  pinHost?: boolean
  onReviewUpdate: (inspected: InspectedWorkflowUpdate) => void
  isPublished?: boolean
  onPublish?: (path: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const locale = currentLocale()
  const name = workflowName(entry, locale)
  const state = workflowState(entry)
  const origin = listingOrigin(entry)
  const { update } = useWorkflowStanding(entry)
  const knownRisk = scope.useMarketplaceStore((s) => s.workflowUpdateRisks[entry.id])
  const busy = useBusy(origin ? busyKey('community', origin.listingId) : '')
  const [inspecting, setInspecting] = useState(false)
  const open = () =>
    openMarketplace({
      item: itemKey({ kind: 'workflow', id: entry.id }),
      tab: 'installed',
      ...(pinHost ? { hostId: scope.hostId } : {}),
    })
  const warnLabel = state !== 'ready' ? t(`workflow.state.${state}`) : null
  const plainLine = !entry.enabled ? t('installed.off') : t('redesign.installed.workflowMenu')
  const verTransition =
    state === 'ready' && update && origin ? `v${origin.version} → v${update}` : null
  const localPublishFolder =
    !isWeb && entry.file && workflowGroup(entry) !== 'community' && entry.source !== 'github'
      ? parentPath(entry.file)
      : null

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
    <div className="mx-row" data-dim={!entry.enabled ? '' : undefined}>
      <ItemTile subject={workflowSubject(entry)} />
      <button type="button" className="mx-row__btn" onClick={open}>
        <span className="mx-row__text">
          <b>
            {name}
            {verTransition && <span className="mx-ver-bump">{verTransition}</span>}
          </b>
          <small>
            {warnLabel ? (
              <span className="mx-warn">
                <Icon icon={Alert02Icon} size={13} />
                {warnLabel}
              </span>
            ) : (
              plainLine
            )}
          </small>
        </span>
      </button>
      <div className="mx-row__end">
        {localPublishFolder && onPublish && (
          <Button size="sm" variant="secondary" onClick={() => onPublish(localPublishFolder)}>
            {isPublished ? t('redesign.publish.newVersionShort') : t('published.publish')}
          </Button>
        )}
        {state === 'ready' && update && (
          <Button
            size="sm"
            variant="secondary"
            loading={busy || inspecting}
            onClick={() => void handleUpdate()}
          >
            {knownRisk === 'review' ? t('mcp.review') : t('workflow.update.button')}
          </Button>
        )}
        <SettingSwitch
          label={t('listing.switch', { name })}
          checked={entry.enabled !== false}
          onChange={(on) => void setWorkflowEnabled(scope, entry.id, on)}
        />
        <button
          type="button"
          className="mx-row__chev-btn"
          aria-label={t('mcp.openNamed', { name })}
          onClick={open}
        >
          <Icon icon={ArrowRight01Icon} size={15} />
        </button>
      </div>
    </div>
  )
}
