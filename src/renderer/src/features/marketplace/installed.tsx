// Marketplace > Installed: Needs attention first (no colored left stripes), single-line updates
// and agent-import notices, kind filter chips, grouped lists (Plugins, Skills, MCP servers,
// Workflows), Built into Kettu last, and an empty state with starter suggestions.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowRight01Icon,
  ComputerTerminal01Icon,
  Download01Icon,
  PackageIcon,
  PaintBoardIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { listingIdOf } from '@shared/market-community'
import { displayTitle, type MarketServer, type MarketSkill } from '@shared/marketplace'
import { MCP_TERMINAL_APPS, terminalApp, type McpTerminalRow } from '@shared/mcp-terminal'
import {
  nativePluginLocaleText,
  PROTOCOL_BRIDGE_PLUGIN_ID,
  type NativePluginRecord,
} from '@shared/native-plugins'
import { missingSettings, pluginState, type InstalledKettuPlugin } from '@shared/plugins'
import type { AgentId } from '@shared/thread'
import type { WireWorkflowEntry } from '@shared/workflow'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BrandIcon } from '@renderer/components/brand'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { receiveThemes, useThemesStore } from '@renderer/stores/themes'
import { openMarketplace, type MarketplaceInstalledTab } from '@renderer/stores/view'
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
  updateFor,
  type Listing,
} from './model'
import { nativePluginItemKey, useNativePlugins } from './native-plugin-hooks'
import { NativePluginIcon } from './native-plugin-icon'
import { setPluginOn } from './plugin-actions'
import { useInstalledPlugins, usePluginItemOff, usePluginPublisher } from './plugin-hooks'
import { PluginUpdateDialog } from './plugin-install'
import { openPluginPage } from './plugin-landing'
import { missingWords, pluginDescription, pluginTitle } from './plugin-model'
import { KETTU_ITEM } from './published-keys'
import { SkeletonRows } from './rows'
import { kettuPluginSubject, serverSubject, skillSubject, workflowSubject } from './tile-art'
import { ItemTile } from './tiles'
import { addCommunityWorkflow, setWorkflowEnabled, useWorkflows } from './workflow-actions'
import { listingOrigin, workflowMatches, workflowName, workflowState } from './workflow-model'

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
  name: string
  run: () => Promise<void>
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

export function InstalledView({
  query,
  subtab,
  onSubtabChange,
  onOpenImport,
  onOpenDiscover,
}: {
  query: string
  subtab: MarketplaceInstalledTab
  onSubtabChange: (next: MarketplaceInstalledTab) => void
  onOpenImport: () => void
  onOpenDiscover: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const { useMcpStore, useMarketplaceStore, useSettingsStore } = scope
  const loadMcp = useMcpStore((s) => s.load)
  const locale = currentLocale()
  const agentName = useAgentName()
  const pluginPublisher = usePluginPublisher()

  useEffect(() => {
    void loadMcp()
  }, [loadMcp])
  useEffect(() => {
    const store = useMarketplaceStore.getState()
    store.visitAuxiliary({ installed: true })
    if (!store.skills && !store.skillsLoading) void store.loadSkills(false, true)
    if (!store.terminal) void store.loadTerminal()
    if (!store.discovery && !store.discoveryLoading) void store.loadDiscovery()
  }, [useMarketplaceStore])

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
  const themesState = useThemesStore((s) => s.state)
  const cloudOff = useCloudOffHere()
  const installedThemes = themesState.installed
  const failedTheme = scope.hostId === null ? themesState.failed : null

  const [reviewServerId, setReviewServerId] = useState<string | null>(null)
  const [updatePluginId, setUpdatePluginId] = useState<string | null>(null)
  const [driftRow, setDriftRow] = useState<McpTerminalRow | null>(null)
  const [updatingAll, setUpdatingAll] = useState(false)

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

  // Gather actionable updates across skills, community items and workflows.
  const updates = useMemo<UpdateCandidate[]>(() => {
    const standings = communityInstalled?.standings
    const list: UpdateCandidate[] = []
    const seen = new Set<string>()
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
            name: displayTitle(skill.name),
            run: () =>
              skill.source === 'kettu'
                ? updateCommunitySkill(scope, skill)
                : updateManagedSkill(scope, skill),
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
          name: server.title,
          run: async () => {
            const page = await scope.request('market.communityListing', { id: listingId })
            if (page.state === 'listed' && page.server && !asksFirst(page.server.spec)) {
              await updateCommunityServer(scope, server, page.server)
            } else {
              openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'installed' })
            }
          },
        })
      }
    }
    for (const entry of allWorkflows) {
      const origin = listingOrigin(entry)
      if (!origin) continue
      const nextVer = updateFor(standings?.[origin.listingId], origin.version)
      if (!nextVer) continue
      const key = `wf:${entry.id}`
      if (!seen.has(key)) {
        seen.add(key)
        const name = workflowName(entry, locale)
        list.push({
          key,
          name,
          run: () =>
            addCommunityWorkflow(
              scope,
              { id: origin.listingId, name },
              { update: true, tab: 'installed' },
            ),
        })
      }
    }
    if (!cloudOff && scope.hostId === null) {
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
            name: theme.theme.name,
            run: async () => {
              await window.kettu.themes.installMarketplace(listingId, { update: true })
              receiveThemes(await window.kettu.themes.get())
              void useMarketplaceStore.getState().loadCommunityInstalled(true)
            },
          })
        }
      }
    }
    return list
  }, [
    keptSkills,
    skillUpdates,
    servers,
    allWorkflows,
    installedThemes,
    cloudOff,
    communityInstalled,
    scope,
    useMarketplaceStore,
    locale,
  ])

  // Build "Needs attention" rows matching the orange count badge.
  const attentionRows = useMemo<AttentionEntry[]>(() => {
    const rows: AttentionEntry[] = []
    for (const { server, listing } of servers) {
      const check = mcpChecks[server.id]
      const conn = connections?.[server.id]
      const openServer = () =>
        openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'installed' })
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
      const openPlugin = () => openPluginPage(plugin.id)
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
              onClick={() => openPluginPage(plugin.id, { setup: true })}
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
    terminalRows,
    failedTheme,
    filter,
    onSubtabChange,
    locale,
    agentName,
    scope,
    t,
  ])

  const pluginsCount = filteredPlugins.length + nativeInstalled.length
  const skillsCount = filteredSkills.length
  const mcpCount = servers.length
  const workflowsCount = filteredWorkflows.length
  const themesCount = useMemo(() => {
    const q = query.trim()
    if (!q) return 1 + installedThemes.length
    const builtInMatch = matchesText(['Kettu'], q) ? 1 : 0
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
  }, [installedThemes, query])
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

  const runUpdateAll = async () => {
    if (updatingAll || updates.length === 0) return
    setUpdatingAll(true)
    try {
      for (const item of updates) {
        await item.run()
      }
      toast(t('marketplace:redesign.installed.updatedAll', { count: updates.length }), undefined, {
        tone: 'success',
      })
    } finally {
      setUpdatingAll(false)
    }
  }

  const loadingInitial =
    filter !== 'themes' && pluginsLoading && !workflowsLoaded && totalCount === 0

  if (loadingInitial) {
    return <SkeletonRows rows={4} />
  }

  const reviewServer = reviewServerId
    ? (servers.find(({ server }) => server.id === reviewServerId)?.server ?? null)
    : null
  const updatePlugin = updatePluginId
    ? ((installedPlugins ?? []).find((plugin) => plugin.id === updatePluginId) ?? null)
    : null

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

  if (filter !== 'themes' && totalCount === 0 && !query.trim()) {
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
              <Button size="md" variant="primary" onClick={onOpenImport}>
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
    updates.length <= 3
      ? updates.map((item) => item.name).join(', ')
      : `${updates
          .slice(0, 3)
          .map((item) => item.name)
          .join(', ')}…`
  const importSources = formatSourceList(importSummary.sourceNames, locale)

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

      {updates.length > 0 && (
        <div className="mx-note" role="status">
          <Icon icon={Download01Icon} size={15} />
          <span className="mx-note__text">
            <b>{t('marketplace:redesign.installed.updatesCount', { count: updates.length })}</b>
            {' · '}
            {updateNames}
          </span>
          <Button
            size="sm"
            variant="secondary"
            loading={updatingAll}
            onClick={() => void runUpdateAll()}
          >
            {t('marketplace:redesign.installed.updateAll')}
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
          <Button size="sm" variant="secondary" onClick={onOpenImport}>
            {t('marketplace:mcp.review')}
          </Button>
        </div>
      )}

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

      {(filter === 'all' || filter === 'plugins') && pluginsCount > 0 && (
        <section className="mx-group">
          <h3>
            {t('marketplace:page.tabs.plugins')}
            <small>{pluginsCount}</small>
          </h3>
          <div className="mx-list">
            {filteredPlugins.map((plugin) => (
              <InstalledPluginRow key={plugin.id} plugin={plugin} />
            ))}
            {nativeInstalled.map((native) => (
              <InstalledNativePluginRow key={native.id} plugin={native} />
            ))}
          </div>
        </section>
      )}

      {(filter === 'all' || filter === 'skills') && skillsCount > 0 && (
        <section className="mx-group">
          <h3>
            {t('marketplace:page.tabs.skills')}
            <small>{skillsCount}</small>
          </h3>
          <div className="mx-list">
            {filteredSkills.map((skill) => (
              <InstalledSkillRow key={skill.id} skill={skill} />
            ))}
          </div>
        </section>
      )}

      {(filter === 'all' || filter === 'mcp') && mcpCount > 0 && (
        <section className="mx-group">
          <h3>
            {t('marketplace:redesign.adds.servers')}
            <small>{mcpCount}</small>
          </h3>
          <div className="mx-list">
            {servers.map(({ server, listing }) => (
              <InstalledMcpRow key={server.id} server={server} listing={listing} />
            ))}
          </div>
        </section>
      )}

      {(filter === 'all' || filter === 'workflows') && workflowsCount > 0 && (
        <section className="mx-group">
          <h3>
            {t('marketplace:page.tabs.workflow')}
            <small>{workflowsCount}</small>
          </h3>
          <div className="mx-list">
            {filteredWorkflows.map((entry) => (
              <InstalledWorkflowRow key={entry.id} entry={entry} />
            ))}
          </div>
        </section>
      )}

      {filter === 'themes' && <InstalledThemesSection query={query} />}

      {filter === 'all' && installedThemes.length > 0 && (
        <InstalledThemesSection
          query={query}
          compact
          onOpenAllThemes={() => onSubtabChange('themes')}
        />
      )}

      {showBuiltIn && <BuiltIntoKettuSection summary={builtInSummary} />}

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
      {driftRow && <DriftDialog row={driftRow} close={() => setDriftRow(null)} />}
    </div>
  )
}

/** Built-in Kettu MCP server and skills entry shown in Installed, including empty state. */
function BuiltIntoKettuSection({ summary }: { summary: string }) {
  const { t } = useTranslation('marketplace')
  const open = () => openMarketplace({ item: KETTU_ITEM, tab: 'installed' })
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

function InstalledPluginRow({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const locale = currentLocale()
  const title = pluginTitle(plugin.contents, locale)
  const desc = pluginDescription(plugin.contents, locale)
  const state = pluginState(plugin)
  const open = () => openPluginPage(plugin.id)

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

  return (
    <div className="mx-row" data-dim={!plugin.enabled ? '' : undefined}>
      <ItemTile
        subject={kettuPluginSubject({ name: plugin.contents.name, icon: plugin.contents.icon })}
      />
      <button type="button" className="mx-row__btn" onClick={open}>
        <span className="mx-row__text">
          <b>{title}</b>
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

function InstalledNativePluginRow({ plugin }: { plugin: NativePluginRecord }) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const [busy, setBusy] = useState(false)
  const texts = nativePluginLocaleText(plugin.manifest, locale)
  const open = () =>
    openMarketplace({ item: nativePluginItemKey(plugin.id), tab: 'installed', hostId: null })
  const failed = plugin.runState.state === 'failed'
  const summary =
    !plugin.enabled && plugin.installState === 'installed'
      ? t('installed.off')
      : (texts.summary ?? texts.description)

  const toggle = async (next: boolean) => {
    setBusy(true)
    try {
      await window.kettu.nativePlugins.setEnabled(plugin.id, next)
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(false)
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
          <b>{texts.title}</b>
          <small>
            {failed ? (
              <span className="mx-warn">
                <Icon icon={Alert02Icon} size={13} />
                {t('nativePlugins.state.failed')}
              </span>
            ) : (
              summary
            )}
          </small>
        </span>
      </button>
      <div className="mx-row__end">
        {plugin.id !== PROTOCOL_BRIDGE_PLUGIN_ID && (
          <SettingSwitch
            label={t('listing.switch', { name: texts.title })}
            checked={plugin.enabled}
            disabled={busy || plugin.installState !== 'installed'}
            onChange={(next) => void toggle(next)}
          />
        )}
        <button
          type="button"
          className="mx-row__chev-btn"
          aria-label={t('mcp.openNamed', { name: texts.title })}
          onClick={open}
        >
          <Icon icon={ArrowRight01Icon} size={15} />
        </button>
      </div>
    </div>
  )
}

function InstalledSkillRow({ skill }: { skill: MarketSkill }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const pluginOff = usePluginItemOff(skill.id)
  const title = displayTitle(skill.name)
  const open = () => openMarketplace({ item: keptItemKey('skill', skill.id), tab: 'installed' })
  const line = !skill.on
    ? t('installed.off')
    : skill.description || (skill.source === 'local' ? t('skill.source.local') : t('kind.skill'))

  return (
    <div className="mx-row" data-dim={!skill.on ? '' : undefined}>
      <ItemTile subject={skillSubject(skill.name)} />
      <button type="button" className="mx-row__btn" onClick={open}>
        <span className="mx-row__text">
          <b>{title}</b>
          <small>{line}</small>
        </span>
      </button>
      <div className="mx-row__end">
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

function InstalledMcpRow({ server, listing }: { server: MarketServer; listing: Listing }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const check = useMcpState(server)
  const conn = scope.useMarketplaceStore((s) => s.connections?.[server.id])
  const changes = useMcpToolChanges(server.id)
  const pluginOff = usePluginItemOff(server.id)
  const open = () => openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'installed' })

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

  return (
    <div className="mx-row" data-dim={!server.on ? '' : undefined}>
      <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />
      <button type="button" className="mx-row__btn" onClick={open}>
        <span className="mx-row__text">
          <b>{server.title}</b>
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

function InstalledWorkflowRow({ entry }: { entry: WireWorkflowEntry }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const locale = currentLocale()
  const name = workflowName(entry, locale)
  const state = workflowState(entry)
  const open = () =>
    openMarketplace({ item: itemKey({ kind: 'workflow', id: entry.id }), tab: 'installed' })
  const warnLabel = state !== 'ready' ? t(`workflow.state.${state}`) : null
  const plainLine = !entry.enabled ? t('installed.off') : t('redesign.installed.workflowMenu')

  return (
    <div className="mx-row" data-dim={!entry.enabled ? '' : undefined}>
      <ItemTile subject={workflowSubject(entry)} />
      <button type="button" className="mx-row__btn" onClick={open}>
        <span className="mx-row__text">
          <b>{name}</b>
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
