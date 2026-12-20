// Marketplace › Installed: split by kind with horizontal tabs (Overview, Plugins, MCP servers,
// Skills, Workflows, Appearance). Overview shows Needs you first, then a 3-wide grid of compact
// kind cards (with tile stacks and concise status) plus a dashed import card when agents hold
// unmanaged items. Built into Kettu lives in its own rail row.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowDataTransferHorizontalIcon,
  ArrowDown01Icon,
  ArrowReloadHorizontalIcon,
  ArrowRight01Icon,
  Cancel01Icon,
  ComputerIcon,
  ComputerTerminal01Icon,
  Download04Icon,
  FileImportIcon,
  InformationCircleIcon,
  PackageIcon,
  PaintBoardIcon,
  PlugSocketIcon,
  PlusSignIcon,
  PuzzleIcon,
  RefreshIcon,
  Search01Icon,
  SparklesIcon,
  WorkflowSquare03Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { listingIdOf } from '@shared/market-community'
import {
  computeOnOtherComputers,
  pickBestSourceForTarget,
  type ComputerFacts,
  type MatrixKind,
  type OtherComputerItem,
} from '@shared/marketplace-computers'
import { summarizeListDescription } from '@shared/marketplace-discover'
import {
  countInstalledOnComputer,
  partitionNeedsYou,
  type NeedsYouCandidate,
} from '@shared/marketplace-installed'
import type { MarketServer } from '@shared/marketplace'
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
import { resolveEffectiveTheme } from '@shared/theme-tweaks'
import { BUILTIN_THEME_ID, type InstalledTheme } from '@shared/themes'
import type { AgentId } from '@shared/thread'
import type { WireWorkflowEntry } from '@shared/workflow'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useReason } from '@renderer/features/settings/theme-reason'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import {
  avatarPackHostKey,
  EMPTY_AVATAR_PACKS,
  useAvatarPacksStore,
} from '@renderer/stores/avatar-packs'
import { installMarketplaceThemeOnHost, useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { useThemesStore } from '@renderer/stores/themes'
import { openMarketplace, type MarketplaceInstalledTab } from '@renderer/stores/view'
import { useHostAway, useHostName } from '@renderer/stores/window-host'
import { setServerOn, updateCommunityServer } from './actions'
import { InstalledAvatarPacksSection } from './avatar-packs-ui'
import { CompareComputersView } from './compare-computers'
import { useComputerModelLine, useComputerStateLine } from './computer-text'
import {
  kindLabel,
  openThing,
  sourceRead,
  useComputerThings,
  type ThingRead,
} from './computer-things'
import {
  buildDiscoverAllSections,
  formatPublisherLabel,
  type DiscoverEntry,
} from './discover-model'
import { DiscoverRowColumns, GetPill } from './discover-views'
import { useAgentName, useBusy, useChoosableAgents, useKeptServers, useMcpState } from './hooks'
import { HostInline } from './host-tile'
import { buildAgentImportSummary, formatSourceList } from './import-model'
import { cardKeyDown } from './installed-common'
import { InstalledSkillsTab } from './installed-skills'
import { useEnrichedInstalledSkills } from './installed-skills-model'
import { InstalledThemesSection, ThemeCard, ThemeStackTile } from './installed-themes'
import { collectUpdateCandidates, runUpdates, type UpdateCandidate } from './installed-updates'
import { MarketPageHead } from './market-rail'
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
import { useChosenComputerFacts, useMarketplaceScopeInfo } from './multi-host'
import { nativePluginItemKey, useNativePlugins } from './native-plugin-hooks'
import { NativePluginIcon } from './native-plugin-icon'
import { NeedsYouHeadButton } from './needs-inbox'
import { openMarketInbox } from './needs-inbox-store'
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
import { SkeletonRows } from './rows'
import { SetUpLikeSheet } from './setup-like'
import { useInstalledThemesForHost } from './theme-hooks'
import { useThingInstaller, type ThingInstaller } from './thing-install'
import { ThingTile } from './thing-parts'
import { kettuPluginSubject, serverSubject, workflowSubject } from './tile-art'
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
import { listingOrigin, workflowMatches, workflowName, workflowState } from './workflow-model'

interface AttentionMeta {
  tile: ReactNode
  title: string
  marker: string
  note: string
  action: ReactNode
  onOpen: () => void
  shortKind: 'signIn' | 'review' | 'setup' | 'other'
  searchFields: readonly (string | null | undefined)[]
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

/** Inline narrowed-agent scope shown inside an installed row's status line (e.g. "Claude Code only"). */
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
          <AgentMark key={id} agent={id} size={12} hostId={hostId} dot={null} />
        ))}
      </span>
      <span title={names.join(', ')}>{label}</span>
    </>
  )
}

function KindSearchBox({
  value,
  placeholder,
  onChange,
}: {
  value: string
  placeholder: string
  onChange: (next: string) => void
}) {
  const { t } = useTranslation('common')
  return (
    <label className="mk4-find" data-filled={value.trim() ? '' : undefined}>
      <Icon icon={Search01Icon} size={15} />
      <input
        type="search"
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
      {value && (
        <button
          type="button"
          className="mk4-search__clear"
          aria-label={t('actions.close')}
          onClick={() => onChange('')}
        >
          <Icon icon={Cancel01Icon} size={11} />
        </button>
      )}
    </label>
  )
}

function KindOverviewCard({
  icon,
  title,
  count,
  tiles,
  moreCount,
  status,
  onOpen,
}: {
  icon: IconSvgElement
  title: string
  count: number
  tiles: readonly ReactNode[]
  moreCount: number
  status: ReactNode
  onOpen: () => void
}) {
  return (
    <button type="button" className="mk4-kc" onClick={onOpen}>
      <div className="mk4-kc__h">
        <Icon icon={icon} size={16} />
        <b>{title}</b>
        <span className="mk4-kc__n">{count}</span>
        <span className="mk4-kc__chev" aria-hidden="true">
          <Icon icon={ArrowRight01Icon} size={15} />
        </span>
      </div>
      {tiles.length > 0 && (
        <span className="mk4-stack" aria-hidden="true">
          {tiles}
          {moreCount > 0 && <span className="mk4-stack__more">+{moreCount}</span>}
        </span>
      )}
      <div className="mk4-kc__s">{status}</div>
    </button>
  )
}

export interface InstalledViewProps {
  query: string
  subtab: MarketplaceInstalledTab
  onSubtabChange: (next: MarketplaceInstalledTab) => void
  onOpenImport: (hostId?: string | null) => void
  onOpenAddMcp?: () => void
  onOpenDiscover: () => void
  onPublishPath?: (path: string) => void
  checkingUpdates?: boolean
  latestCheckedAt?: number | null
  checkUpdatesDisabled?: boolean
  onCheckAllUpdates?: () => void
}

const OTHER_COMPUTERS_PREVIEW = 6

function OnOtherComputersSection({
  items,
  chosen,
  computers,
  reads,
  refs,
  installer,
  offline,
  first = false,
  showInstallAll = false,
  onInstallAll,
}: {
  items: readonly OtherComputerItem[]
  chosen: ComputerFacts
  computers: readonly ComputerFacts[]
  reads: ReadonlyMap<string | null, readonly ThingRead[]>
  refs: ReadonlyMap<string, ThingRead>
  installer: ThingInstaller
  offline: boolean
  first?: boolean
  showInstallAll?: boolean
  onInstallAll?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const [expanded, setExpanded] = useState(false)
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set())

  if (items.length === 0) return null

  const installableCount = items.filter((item) => item.installable).length
  const visible = expanded ? items : items.slice(0, OTHER_COMPUTERS_PREVIEW)
  const remaining = items.length - visible.length

  const installOne = async (item: OtherComputerItem) => {
    if (offline || !item.installable || busyKeys.has(item.key)) return
    const read = sourceRead(computers, reads, item.key) ?? refs.get(item.key) ?? null
    if (!read) return
    setBusyKeys((prev) => new Set(prev).add(item.key))
    try {
      await installer.install(read, chosen)
    } finally {
      setBusyKeys((prev) => {
        const next = new Set(prev)
        next.delete(item.key)
        return next
      })
    }
  }

  const rowSubtitle = (item: OtherComputerItem): string => {
    const kind = kindLabel(item.thing.kind)
    const parts: string[] = [kind]
    if (!item.installable) {
      if (item.thing.desktopOnly && item.thing.remoteInstallable === false) {
        parts.push(t('computers.otherNotHere.desktopOnlyNote', { name: chosen.name }))
      } else {
        const holder = computers.find((c) => c.id === item.hostIds[0])
        parts.push(
          holder
            ? t('computers.otherNotHere.addedOnComputer', { computer: holder.name })
            : t('computers.thing.addedByYou'),
        )
      }
      return parts.join(' · ')
    }
    parts.push(t('computers.otherNotHere.onCount', { count: item.count }))
    if (item.thing.ask === 'sign-in') {
      parts.push(t('computers.otherNotHere.signInAfter', { name: chosen.name }))
    } else if (item.thing.ownToken) {
      parts.push(t('computers.otherNotHere.ownTokenAfter', { name: chosen.name }))
    }
    return parts.join(' · ')
  }

  return (
    <section className={first ? 'mk4-sec mk4-sec--first' : 'mk4-sec'}>
      <div className="mk4-gh">
        <h2>{t('computers.otherNotHere.heading', { name: chosen.name })}</h2>
        <span className="mk4-gh__n">{items.length}</span>
        <span className="mk4-gh__sub">
          · {t('computers.otherNotHere.sub', { name: chosen.name })}
        </span>
        {showInstallAll && installableCount > 0 && onInstallAll && (
          <span className="mk4-gh__end">
            <Button size="sm" variant="secondary" disabled={offline} onClick={onInstallAll}>
              {t('computers.otherNotHere.installAll', { count: installableCount })}
            </Button>
          </span>
        )}
      </div>
      <div className="mk4-card">
        {visible.map((item) => {
          const read = sourceRead(computers, reads, item.key) ?? refs.get(item.key) ?? null
          const busy = busyKeys.has(item.key)
          const open = read ? () => openThing(read) : undefined
          return (
            <div
              key={item.key}
              className="mk4-r"
              role={open ? 'link' : undefined}
              tabIndex={open ? 0 : undefined}
              onClick={open}
              onKeyDown={open ? cardKeyDown(open) : undefined}
            >
              <ThingTile read={read} />
              <div className="mk4-r__body">
                <div className="mk4-r__n">{item.thing.name}</div>
                <div className="mk4-r__s">
                  <span>{rowSubtitle(item)}</span>
                </div>
              </div>
              <div
                className="mk4-r__end"
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => event.stopPropagation()}
              >
                {item.installable ? (
                  <GetPill
                    state={busy ? 'busy' : 'install'}
                    label={busy ? t('row.installing') : t('row.install')}
                    ariaLabel={t('row.action', { action: t('row.install'), name: item.thing.name })}
                    disabled={offline}
                    onClick={() => void installOne(item)}
                  />
                ) : (
                  <span className="mk4-cant">
                    {t('computers.otherNotHere.installItself', { name: chosen.name })}
                  </span>
                )}
              </div>
            </div>
          )
        })}
        {remaining > 0 && (
          <button type="button" className="mk4-card-more" onClick={() => setExpanded(true)}>
            <span>{t('computers.otherNotHere.showMore', { count: remaining })}</span>
            <Icon icon={ArrowDown01Icon} size={13} />
          </button>
        )}
      </div>
    </section>
  )
}

export function InstalledView(props: InstalledViewProps) {
  return <HostInstalledView {...props} />
}

function HostInstalledView({
  query,
  subtab,
  onSubtabChange,
  onOpenImport,
  onOpenAddMcp,
  onOpenDiscover,
  checkingUpdates = false,
  latestCheckedAt = null,
  checkUpdatesDisabled = false,
  onCheckAllUpdates,
}: InstalledViewProps) {
  const { t, i18n } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const { hasMultipleComputers } = useMarketplaceScopeInfo()
  const chosen = useChosenComputerFacts()
  const offline = useHostAway(scope.hostId) !== null
  const modelLine = useComputerModelLine()
  const stateLine = useComputerStateLine()
  const { useMcpStore, useMarketplaceStore, useSettingsStore } = scope
  const loadMcp = useMcpStore((s) => s.load)
  const locale = currentLocale()
  const agentName = useAgentName()
  const hostName = useHostName()
  const pluginPublisher = usePluginPublisher()
  const themeReason = useReason()
  const { computers, reads, things, refs } = useComputerThings(hasMultipleComputers)
  const installer = useThingInstaller()
  const [comparing, setComparing] = useState(false)
  const [setUpFrom, setSetUpFrom] = useState<{ from: string | null } | null>(null)

  const hKey = avatarPackHostKey(scope.hostId)
  const installedAvatarPacks = useAvatarPacksStore((s) => s.packsByHost[hKey] ?? EMPTY_AVATAR_PACKS)
  const refreshAvatarPacks = useAvatarPacksStore((s) => s.refresh)

  useEffect(() => {
    void loadMcp()
  }, [loadMcp])

  useEffect(() => {
    void refreshAvatarPacks(scope.hostId)
  }, [scope.hostId, refreshAvatarPacks])

  useEffect(() => {
    const store = useMarketplaceStore.getState()
    store.visitAuxiliary({ installed: true })
    if (!store.skills && !store.skillsLoading) void store.loadSkills(false, true)
    if (!store.terminal) void store.loadTerminal()
    if (!store.discovery && !store.discoveryLoading) void store.loadDiscovery()
  }, [useMarketplaceStore])

  const allKeptServers = useKeptServers('')
  const keptSkills = useSettingsStore((s) => s.settings.marketplace.skills)
  const {
    items: enrichedSkills,
    unusedCount: unusedSkillsCount,
    now: skillsNow,
  } = useEnrichedInstalledSkills(keptSkills)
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

  const localDesktop = scope.hostId === null && !isWeb
  const nativeAll = useNativePlugins()
  const allNativeInstalled = useMemo(
    () =>
      localDesktop ? nativeAll.plugins.filter((item) => item.installState !== 'not-installed') : [],
    [localDesktop, nativeAll.plugins],
  )

  const { entries: allWorkflows, loaded: workflowsLoaded } = useWorkflows()
  const localThemesState = useThemesStore((s) => s.state)
  const hostThemes = useInstalledThemesForHost(scope.hostId)
  const catalogOff = useMarketplaceCatalogOffHere()
  const installedThemes = scope.hostId === null ? localThemesState.installed : hostThemes
  const failedTheme = scope.hostId === null ? localThemesState.failed : null

  const [reviewServerId, setReviewServerId] = useState<string | null>(null)
  const [updatePluginId, setUpdatePluginId] = useState<string | null>(null)
  const [guardNativeId, setGuardNativeId] = useState<string | null>(null)
  const [reviewWorkflow, setReviewWorkflow] = useState<InspectedWorkflowUpdate | null>(null)
  const [driftRow, setDriftRow] = useState<McpTerminalRow | null>(null)
  const [updatingScope, setUpdatingScope] = useState<string | null>(null)

  // Per-tab search boxes for MCP servers, Plugins, and Workflows
  const [mcpQuery, setMcpQuery] = useState('')
  const [pluginsQuery, setPluginsQuery] = useState('')
  const [workflowsQuery, setWorkflowsQuery] = useState('')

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

  // Gather actionable routine updates across all extension kinds for Update all and kind cards.
  const updates = useMemo<UpdateCandidate[]>(
    () =>
      collectUpdateCandidates({
        scope,
        locale,
        t,
        standings: communityInstalled?.standings,
        nativeInstalled: allNativeInstalled,
        plugins: installedPlugins,
        skills: keptSkills,
        skillUpdates,
        servers: allKeptServers.map((entry) => entry.server),
        workflows: allWorkflows,
        workflowUpdateRisks,
        themes: installedThemes,
        cloudOff: catalogOff,
        themeReason,
      }),
    [
      allNativeInstalled,
      installedPlugins,
      keptSkills,
      skillUpdates,
      allKeptServers,
      allWorkflows,
      workflowUpdateRisks,
      installedThemes,
      catalogOff,
      communityInstalled,
      scope,
      locale,
      themeReason,
      t,
    ],
  )

  // Build "Needs you" candidates across every kind.
  const needsYou = useMemo(() => {
    const candidates: NeedsYouCandidate<AttentionMeta>[] = []

    for (const { server, listing } of allKeptServers) {
      const check = mcpChecks[server.id]
      const conn = connections?.[server.id]
      const openServer = () =>
        openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'installed', subtab: 'mcp' })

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
              shortKind: 'other',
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
              shortKind: 'signIn',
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
            shortKind: 'review',
            searchFields: [server.title, server.name, listing.description],
          },
        })
      }
    }

    for (const plugin of installedPlugins ?? []) {
      const title = pluginTitle(plugin.contents, locale)
      const desc = pluginDescription(plugin.contents, locale)
      const state = pluginState(plugin)
      const openPlugin = () => openPluginPage(plugin.id)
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
                onClick={() => openPluginPage(plugin.id, { setup: true })}
              >
                {t('marketplace:plugin.row.setUp')}
              </Button>
            ),
            onOpen: openPlugin,
            shortKind: 'setup',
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
            shortKind: 'other',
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
            shortKind: 'review',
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
          shortKind: 'other',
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
          subtab: 'workflows',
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
            shortKind: 'review',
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
            shortKind: 'review',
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
          shortKind: 'review',
          searchFields: [label],
        },
      })
    }

    if (failedTheme) {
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
          shortKind: 'other',
          searchFields: [failedTheme.id],
        },
      })
    }

    return partitionNeedsYou(candidates, 'all')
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
    onSubtabChange,
    locale,
    agentName,
    pluginPublisher,
    scope,
    t,
  ])

  const attentionByKey = useMemo(
    () => new Map(needsYou.visible.map((entry) => [entry.itemKey, entry])),
    [needsYou.visible],
  )

  // Filtered lists for per-kind tabs (attention items stay in the card and float to the top)
  const filteredPluginsList = useMemo(() => {
    const q = pluginsQuery.trim()
    const list = (installedPlugins ?? []).filter(
      (plugin) =>
        !q ||
        matchesText(
          [
            pluginTitle(plugin.contents, locale),
            pluginDescription(plugin.contents, locale),
            plugin.contents.name,
            pluginPublisher(plugin),
          ],
          q,
        ),
    )
    return [...list].sort((a, b) => {
      const aAtt = attentionByKey.has(`plugin:${a.id}`) ? 0 : 1
      const bAtt = attentionByKey.has(`plugin:${b.id}`) ? 0 : 1
      return aAtt - bAtt
    })
  }, [installedPlugins, pluginsQuery, locale, pluginPublisher, attentionByKey])

  const filteredNativeList = useMemo(() => {
    const q = pluginsQuery.trim()
    const list = allNativeInstalled.filter((item) => {
      if (!q) return true
      const texts = nativePluginLocaleText(item.manifest, locale)
      return matchesText(
        [
          item.manifest.name,
          texts.title,
          texts.description,
          item.platformLabel,
          item.manifest.publisher,
        ],
        q,
      )
    })
    return [...list].sort((a, b) => {
      const aAtt = attentionByKey.has(`native:${a.id}`) ? 0 : 1
      const bAtt = attentionByKey.has(`native:${b.id}`) ? 0 : 1
      return aAtt - bAtt
    })
  }, [allNativeInstalled, pluginsQuery, locale, attentionByKey])

  const filteredMcpList = useMemo(() => {
    const q = mcpQuery.trim()
    const list = allKeptServers.filter(
      ({ server, listing }) =>
        !q || matchesText([server.title, server.name, listing.description, listing.publisher], q),
    )
    return [...list].sort((a, b) => {
      const aAtt = attentionByKey.has(`mcp:${a.server.id}`) ? 0 : 1
      const bAtt = attentionByKey.has(`mcp:${b.server.id}`) ? 0 : 1
      return aAtt - bAtt
    })
  }, [allKeptServers, mcpQuery, attentionByKey])

  const mcpDriftAttention = useMemo(
    () =>
      needsYou.visible.filter(
        (entry) =>
          entry.itemKey.startsWith('terminal-drift:') &&
          (!mcpQuery.trim() || matchesText([...entry.meta.searchFields], mcpQuery)),
      ),
    [needsYou.visible, mcpQuery],
  )

  const filteredWorkflowsList = useMemo(() => {
    const q = workflowsQuery.trim()
    const list = allWorkflows.filter((entry) => !q || workflowMatches(entry, q, locale))
    return [...list].sort((a, b) => {
      const aAtt = attentionByKey.has(`wf:${a.id}`) ? 0 : 1
      const bAtt = attentionByKey.has(`wf:${b.id}`) ? 0 : 1
      return aAtt - bAtt
    })
  }, [allWorkflows, workflowsQuery, locale, attentionByKey])

  const hasBuiltInTheme = scope.hostId === null
  const counts = useMemo(
    () =>
      countInstalledOnComputer({
        plugins: (installedPlugins ?? []).length,
        nativePlugins: allNativeInstalled.length,
        skills: keptSkills.length,
        mcp: allKeptServers.length,
        workflows: allWorkflows.length,
        userThemes: installedThemes.length,
        hasBuiltInTheme,
      }),
    [
      installedPlugins,
      allNativeInstalled.length,
      keptSkills.length,
      allKeptServers.length,
      allWorkflows.length,
      installedThemes.length,
      hasBuiltInTheme,
    ],
  )

  const pluginsTabCount = (installedPlugins ?? []).length + allNativeInstalled.length
  const mcpTabCount = allKeptServers.length
  const skillsTabCount = keptSkills.length
  const workflowsTabCount = allWorkflows.length
  const appearanceTabCount =
    (hasBuiltInTheme ? 1 : 0) + installedThemes.length + installedAvatarPacks.length
  const extensionsCount = pluginsTabCount + mcpTabCount + skillsTabCount + workflowsTabCount
  const headerTotalCount = extensionsCount + appearanceTabCount

  const otherItemsAll = useMemo(
    () => (hasMultipleComputers ? computeOnOtherComputers(computers, things, chosen.id) : []),
    [hasMultipleComputers, computers, things, chosen.id],
  )
  const otherItemsForKind = (kind: MatrixKind) =>
    otherItemsAll.filter((item) => item.thing.kind === kind)
  const openSetUpLike = () => {
    if (!hasMultipleComputers || offline) return
    const bestSource = pickBestSourceForTarget(computers, things, chosen.id)
    setSetUpFrom({ from: bestSource })
  }

  // Build up to 4 popular starter rows for the compact empty state.
  const starterEntries = useMemo<DiscoverEntry[]>(() => {
    if (counts.userInstalled + installedAvatarPacks.length > 0) return []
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
        catalogOff,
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
    installedAvatarPacks.length,
    catalog,
    skillsData,
    allWorkflows,
    workflowsLoaded,
    communityPages,
    catalogOff,
    i18n.language,
  ])

  const runBatchUpdates = async (items: readonly UpdateCandidate[], scopeKey: string) => {
    if (updatingScope !== null || items.length === 0) return
    setUpdatingScope(scopeKey)
    try {
      await runUpdates(items, t)
    } finally {
      setUpdatingScope(null)
    }
  }

  const loadingInitial =
    subtab !== 'themes' && pluginsLoading && !workflowsLoaded && counts.userInstalled === 0

  if (loadingInitial) {
    return <SkeletonRows rows={4} />
  }

  if (comparing && hasMultipleComputers) {
    return <CompareComputersView onClose={() => setComparing(false)} />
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

  const activeTerminalRows = (terminalRows ?? []).filter((row) => row.on)

  const installedCountLabel =
    scope.hostId === null
      ? t('marketplace:installedView.onThisComputerShort', { count: headerTotalCount })
      : t('marketplace:installedView.onComputerShort', {
          count: headerTotalCount,
          host: hostName(scope.hostId),
        })

  const checkedText = checkingUpdates
    ? t('marketplace:updates.checking')
    : latestCheckedAt
      ? t('marketplace:installedView.checkedAgo', { time: mediumAgo(latestCheckedAt) })
      : null

  const headSubtitle: ReactNode = hasMultipleComputers ? (
    <>
      <HostInline facts={chosen} />
      {' · '}
      {modelLine(chosen)}
      {' · '}
      {stateLine(chosen)}
      {' · '}
      {t('marketplace:computers.installedItemsCount', { count: extensionsCount })}
      {needsYou.visible.length > 0 && (
        <>
          {' · '}
          <button
            type="button"
            className="mk4-sub-warn"
            onClick={() => openMarketInbox({ hostId: chosen.id, source: 'host-link' })}
          >
            {t('marketplace:computers.needYouCount', { count: needsYou.visible.length })}
          </button>
        </>
      )}
      {checkedText && ` · ${checkedText}`}
    </>
  ) : (
    [installedCountLabel, checkedText].filter((part): part is string => Boolean(part)).join(' · ')
  )

  const headEnd = (
    <>
      <NeedsYouHeadButton />
      {onCheckAllUpdates && (
        <button
          type="button"
          className="mk4-iconbtn"
          disabled={checkingUpdates || checkUpdatesDisabled || offline}
          title={t('marketplace:installedView.checkNow')}
          aria-label={t('marketplace:installedView.checkNow')}
          onClick={onCheckAllUpdates}
        >
          <span className={checkingUpdates ? 'mx-spin inline-flex' : 'inline-flex'}>
            <Icon icon={RefreshIcon} size={16} />
          </span>
        </button>
      )}
      {hasMultipleComputers && (
        <Button
          size="md"
          variant="secondary"
          icon={<Icon icon={ArrowDataTransferHorizontalIcon} size={15} />}
          onClick={() => setComparing(true)}
        >
          {t('marketplace:computers.compare.button')}
        </Button>
      )}
      {updates.length > 0 && (
        <Button
          size="md"
          variant="secondary"
          loading={updatingScope === 'summary'}
          disabled={updatingScope !== null || offline}
          onClick={() => void runBatchUpdates(updates, 'summary')}
        >
          {t('marketplace:redesign.installed.updateAll')}
        </Button>
      )}
    </>
  )

  // Compact empty state when nothing user-installed exists on this computer (and nothing on others).
  if (
    subtab !== 'themes' &&
    counts.userInstalled === 0 &&
    installedAvatarPacks.length === 0 &&
    otherItemsAll.length === 0 &&
    !query.trim()
  ) {
    return (
      <div className="mx-installed">
        <MarketPageHead
          title={t('marketplace:v2.spaces.installed')}
          subtitle={headSubtitle}
          end={headEnd}
        />

        <div className="mx-iempty" style={{ marginTop: 18 }}>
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
              disabled={offline}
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
      </div>
    )
  }

  const tabs: { id: MarketplaceInstalledTab; label: string; count?: number }[] = [
    { id: 'overview', label: t('marketplace:installedView.tabs.overview') },
    { id: 'plugins', label: t('marketplace:installedView.tabs.plugins'), count: pluginsTabCount },
    { id: 'mcp', label: t('marketplace:installedView.tabs.mcp'), count: mcpTabCount },
    { id: 'skills', label: t('marketplace:installedView.tabs.skills'), count: skillsTabCount },
    {
      id: 'workflows',
      label: t('marketplace:installedView.tabs.workflows'),
      count: workflowsTabCount,
    },
    ...(!hasMultipleComputers
      ? [
          {
            id: 'themes' as const,
            label: t('marketplace:installedView.tabs.appearance'),
            count: appearanceTabCount,
          },
        ]
      : []),
  ]

  // Helper to format concise 1-line warning fragment for a kind's Overview card
  const kindWarningNode = (kind: NeedsYouCandidate['kind']): ReactNode => {
    const items = needsYou.visible.filter((entry) => entry.kind === kind)
    if (items.length === 0) return null
    const first = items[0]!
    const label =
      items.length === 1
        ? first.meta.shortKind === 'signIn'
          ? t('marketplace:installedView.kindStatus.needsSignInNamed', { name: first.meta.title })
          : first.meta.shortKind === 'review'
            ? t('marketplace:installedView.kindStatus.needsReviewNamed', { name: first.meta.title })
            : first.meta.shortKind === 'setup'
              ? t('marketplace:installedView.kindStatus.needsSetupNamed', {
                  name: first.meta.title,
                })
              : t('marketplace:installedView.kindStatus.needsAttentionNamed', {
                  name: first.meta.title,
                })
        : t('marketplace:installedView.kindStatus.needsAttentionCount', { count: items.length })
    return (
      <span className="mk4-kc__warn">
        <Icon icon={Alert02Icon} size={13} />
        <span>{label}</span>
      </span>
    )
  }

  const kindUpdateNode = (kind: UpdateCandidate['kind']): ReactNode => {
    const count = updates.filter((u) => u.kind === kind).length
    if (count === 0) return null
    return (
      <span className="mk4-kc__up">
        <i aria-hidden="true" />
        <span>{t('marketplace:installedView.kindStatus.updateCount', { count })}</span>
      </span>
    )
  }

  // Overview card tile stacks & status lines
  const pluginStackTiles: ReactNode[] = [
    ...allNativeInstalled.map((native) => (
      <NativePluginIcon key={`n:${native.id}`} id={native.id} size="row" />
    )),
    ...(installedPlugins ?? []).map((plugin) => (
      <ItemTile
        key={`p:${plugin.id}`}
        subject={kettuPluginSubject({ name: plugin.contents.name, icon: plugin.contents.icon })}
      />
    )),
  ]
  const pluginOnCount =
    allNativeInstalled.filter((n) => n.enabled).length +
    (installedPlugins ?? []).filter((p) => p.enabled).length
  const pluginWarn = kindWarningNode('plugins')
  const pluginUp = kindUpdateNode('plugins')
  const pluginStatus =
    pluginsTabCount === 0 ? (
      <span>{t('marketplace:installedView.kindStatus.noneInstalled')}</span>
    ) : pluginWarn || pluginUp ? (
      <>
        {pluginWarn}
        {pluginUp}
      </>
    ) : pluginOnCount === 0 ? (
      <span>{t('marketplace:installedView.kindStatus.allOff')}</span>
    ) : (
      <>
        <span className="mk4-kc__ok" aria-hidden="true" />
        <span>
          {pluginOnCount === pluginsTabCount && pluginsTabCount === 2
            ? t('marketplace:installedView.kindStatus.bothOn')
            : t('marketplace:installedView.kindStatus.onCount', { count: pluginOnCount })}
        </span>
      </>
    )

  const mcpStackTiles: ReactNode[] = allKeptServers.map(({ server, listing }) => (
    <ItemTile key={server.id} subject={serverSubject({ ...listing, spec: server.spec })} />
  ))
  const mcpOnCount = allKeptServers.filter(({ server }) => server.on).length
  const mcpWarn = kindWarningNode('mcp')
  const mcpUp = kindUpdateNode('mcp')
  const mcpStatus =
    mcpTabCount === 0 ? (
      <span>{t('marketplace:installedView.kindStatus.noneInstalled')}</span>
    ) : mcpWarn || mcpUp ? (
      <>
        {mcpWarn}
        {mcpUp}
      </>
    ) : mcpOnCount === 0 ? (
      <span>{t('marketplace:installedView.kindStatus.allOff')}</span>
    ) : (
      <>
        <span className="mk4-kc__ok" aria-hidden="true" />
        <span>{t('marketplace:installedView.kindStatus.onCount', { count: mcpOnCount })}</span>
      </>
    )

  const skillStackTiles: ReactNode[] = enrichedSkills
    .slice(0, 5)
    .map((item) => <ItemTile key={item.skill.id} subject={item.tileSubject} />)
  const skillsOnCount = keptSkills.filter((s) => s.on).length
  const skillUp = kindUpdateNode('skills')
  const skillStatus =
    skillsTabCount === 0 ? (
      <span>{t('marketplace:installedView.kindStatus.noneInstalled')}</span>
    ) : (
      <>
        {skillsOnCount > 0 ? (
          <>
            <span className="mk4-kc__ok" aria-hidden="true" />
            <span>
              {t('marketplace:installedView.kindStatus.onCount', { count: skillsOnCount })}
            </span>
          </>
        ) : (
          <span>{t('marketplace:installedView.kindStatus.allOff')}</span>
        )}
        {unusedSkillsCount > 0 && (
          <span>
            {t('marketplace:installedView.kindStatus.unusedCount', { count: unusedSkillsCount })}
          </span>
        )}
        {skillUp}
      </>
    )

  const workflowStackTiles: ReactNode[] = allWorkflows
    .slice(0, 5)
    .map((entry) => <ItemTile key={entry.id} subject={workflowSubject(entry)} />)
  const workflowsOnCount = allWorkflows.filter((w) => w.enabled !== false).length
  const workflowWarn = kindWarningNode('workflows')
  const workflowUp = kindUpdateNode('workflows')
  const workflowStatus =
    workflowsTabCount === 0 ? (
      <span>{t('marketplace:installedView.kindStatus.noneInstalled')}</span>
    ) : workflowWarn || workflowUp ? (
      <>
        {workflowWarn}
        {workflowUp}
      </>
    ) : workflowsOnCount === 0 ? (
      <span>{t('marketplace:installedView.kindStatus.allOff')}</span>
    ) : (
      <>
        <span className="mk4-kc__ok" aria-hidden="true" />
        <span>
          {workflowsOnCount === workflowsTabCount && workflowsTabCount === 2
            ? t('marketplace:installedView.kindStatus.bothOn')
            : t('marketplace:installedView.kindStatus.onCount', { count: workflowsOnCount })}
        </span>
      </>
    )

  const appearanceStackTiles: ReactNode[] = [
    ...(hasBuiltInTheme
      ? [
          <ThemeStackTile
            key={BUILTIN_THEME_ID}
            theme={resolveEffectiveTheme(localThemesState, BUILTIN_THEME_ID)}
          />,
        ]
      : []),
    ...installedThemes.map((item) => (
      <ThemeStackTile
        key={`t:${item.id}`}
        theme={
          hasBuiltInTheme
            ? (resolveEffectiveTheme(localThemesState, item.id) ?? item.theme)
            : item.theme
        }
      />
    )),
    ...installedAvatarPacks.map((pack) => (
      <span key={`ap:${pack.id}`} className="k-mkt-tile" aria-hidden="true">
        <Icon icon={PaintBoardIcon} size={16} />
      </span>
    )),
  ]
  const activeThemeName = hasBuiltInTheme
    ? localThemesState.chosen === BUILTIN_THEME_ID
      ? 'Kettu'
      : (installedThemes.find((item) => item.id === localThemesState.chosen)?.theme.name ?? 'Kettu')
    : null
  const themeWarn = kindWarningNode('themes')
  const themeUp = kindUpdateNode('themes')
  const appearanceStatus =
    appearanceTabCount === 0 ? (
      <span>{t('marketplace:installedView.kindStatus.noneInstalled')}</span>
    ) : (
      <>
        {themeWarn}
        {activeThemeName && !themeWarn && (
          <span>
            {t('marketplace:installedView.kindStatus.themeInUse', { name: activeThemeName })}
          </span>
        )}
        {installedAvatarPacks.length > 0 && !themeWarn && (
          <span>
            {t('marketplace:installedView.kindStatus.avatarPacksCount', {
              count: installedAvatarPacks.length,
            })}
          </span>
        )}
        {themeUp}
      </>
    )

  const importSources = formatSourceList(importSummary.sourceNames, locale)

  return (
    <div className="mx-installed">
      <MarketPageHead
        title={t('marketplace:v2.spaces.installed')}
        subtitle={headSubtitle}
        end={headEnd}
      />

      <div
        className="mk4-tabs"
        role="tablist"
        aria-label={t('marketplace:installedView.tabsLabel')}
      >
        {tabs.map((tabItem) => (
          <button
            key={tabItem.id}
            type="button"
            role="tab"
            className="mk4-tab"
            aria-selected={subtab === tabItem.id}
            onClick={() => onSubtabChange(tabItem.id)}
          >
            <span>{tabItem.label}</span>
            {tabItem.count !== undefined && <span className="mk4-tab__n">{tabItem.count}</span>}
          </button>
        ))}
      </div>

      {subtab === 'overview' && (
        <>
          {hasMultipleComputers && (
            <OnOtherComputersSection
              items={otherItemsAll}
              chosen={chosen}
              computers={computers}
              reads={reads}
              refs={refs}
              installer={installer}
              offline={offline}
              first
              showInstallAll
              onInstallAll={openSetUpLike}
            />
          )}

          <section
            className={
              hasMultipleComputers && otherItemsAll.length > 0
                ? 'mk4-sec'
                : 'mk4-sec mk4-sec--first'
            }
          >
            <div className="mk4-gh">
              <h2>
                {hasMultipleComputers
                  ? t('marketplace:computers.onComputerHeading', {
                      name: chosen.name,
                      count: extensionsCount,
                    })
                  : t('marketplace:installedView.byKind')}
              </h2>
            </div>
            <div className="mk4-kinds" data-cols={hasMultipleComputers ? '4' : undefined}>
              <KindOverviewCard
                icon={PuzzleIcon}
                title={t('marketplace:installedView.tabs.plugins')}
                count={pluginsTabCount}
                tiles={pluginStackTiles.slice(0, 5)}
                moreCount={Math.max(0, pluginStackTiles.length - 5)}
                status={pluginStatus}
                onOpen={() => onSubtabChange('plugins')}
              />
              <KindOverviewCard
                icon={PlugSocketIcon}
                title={t('marketplace:installedView.tabs.mcp')}
                count={mcpTabCount}
                tiles={mcpStackTiles.slice(0, 5)}
                moreCount={Math.max(0, mcpStackTiles.length - 5)}
                status={mcpStatus}
                onOpen={() => onSubtabChange('mcp')}
              />
              <KindOverviewCard
                icon={SparklesIcon}
                title={t('marketplace:installedView.tabs.skills')}
                count={skillsTabCount}
                tiles={skillStackTiles}
                moreCount={Math.max(0, skillsTabCount - 5)}
                status={skillStatus}
                onOpen={() => onSubtabChange('skills')}
              />
              <KindOverviewCard
                icon={WorkflowSquare03Icon}
                title={t('marketplace:installedView.tabs.workflows')}
                count={workflowsTabCount}
                tiles={workflowStackTiles}
                moreCount={Math.max(0, workflowsTabCount - 5)}
                status={workflowStatus}
                onOpen={() => onSubtabChange('workflows')}
              />
              {!hasMultipleComputers && (
                <KindOverviewCard
                  icon={PaintBoardIcon}
                  title={t('marketplace:installedView.tabs.appearance')}
                  count={appearanceTabCount}
                  tiles={appearanceStackTiles.slice(0, 5)}
                  moreCount={Math.max(0, appearanceStackTiles.length - 5)}
                  status={appearanceStatus}
                  onOpen={() => onSubtabChange('themes')}
                />
              )}
              {importSummary.total > 0 && (
                <div className="mk4-kc" data-import="">
                  <div className="mk4-kc__h">
                    <Icon icon={FileImportIcon} size={16} />
                    <b>{t('marketplace:installedView.importCard.title')}</b>
                    <span className="mk4-kc__n">{importSummary.total}</span>
                  </div>
                  <div className="mk4-kc__imp">
                    {importSummary.agentIds.length > 0 && (
                      <span className="mk4-kc__marks" aria-hidden="true">
                        {importSummary.agentIds.slice(0, 4).map((id) => (
                          <AgentMark
                            key={id}
                            agent={id}
                            size={16}
                            hostId={scope.hostId}
                            dot={null}
                          />
                        ))}
                      </span>
                    )}
                    <span>
                      {importSources
                        ? t('marketplace:installedView.importCard.foundIn', {
                            agents: importSources,
                          })
                        : t('marketplace:installedView.importCard.foundGeneric')}
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={offline}
                    onClick={() => onOpenImport(scope.hostId)}
                  >
                    {t('marketplace:installedView.reviewAndImport')}
                  </Button>
                </div>
              )}
            </div>
            {hasMultipleComputers && (
              <p className="mk4-note">
                <Icon icon={InformationCircleIcon} size={14} />
                <span>{t('marketplace:computers.matrix.themesNote')}</span>
              </p>
            )}
          </section>
        </>
      )}

      {subtab === 'plugins' && (
        <div className="mk4-kind-tab">
          {pluginsTabCount === 0 ? (
            <div className="mk4-tab-empty">
              <EmptyState
                title={t('marketplace:installedView.pluginsTab.emptyTitle')}
                text={t('marketplace:installedView.pluginsTab.emptyBody')}
                action={
                  <Button size="sm" variant="primary" onClick={onOpenDiscover}>
                    {t('marketplace:redesign.empty.browseDiscover')}
                  </Button>
                }
              />
            </div>
          ) : (
            <>
              <div className="mk4-tools">
                <KindSearchBox
                  value={pluginsQuery}
                  placeholder={t('marketplace:installedView.pluginsTab.searchPlaceholder')}
                  onChange={setPluginsQuery}
                />
              </div>
              {filteredNativeList.length + filteredPluginsList.length === 0 ? (
                <p className="mx-side-caption" style={{ marginTop: 18 }}>
                  {t('marketplace:installedView.noMatchingItems', { query: pluginsQuery.trim() })}
                </p>
              ) : (
                <div className="mk4-card mk4-tab-card">
                  {filteredNativeList.map((native) => (
                    <InstalledNativePluginRow
                      key={native.id}
                      plugin={native}
                      attention={attentionByKey.get(`native:${native.id}`)}
                      onRequestGuard={(item) => setGuardNativeId(item.id)}
                    />
                  ))}
                  {filteredPluginsList.map((plugin) => (
                    <InstalledPluginRow
                      key={plugin.id}
                      plugin={plugin}
                      attention={attentionByKey.get(`plugin:${plugin.id}`)}
                      offline={offline}
                      onReviewHeld={(id) => setUpdatePluginId(id)}
                    />
                  ))}
                </div>
              )}
            </>
          )}
          {hasMultipleComputers && (
            <OnOtherComputersSection
              items={otherItemsForKind('plugins')}
              chosen={chosen}
              computers={computers}
              reads={reads}
              refs={refs}
              installer={installer}
              offline={offline}
            />
          )}
        </div>
      )}

      {subtab === 'mcp' && (
        <div className="mk4-kind-tab">
          <div className="mk4-tools">
            <KindSearchBox
              value={mcpQuery}
              placeholder={t('marketplace:installedView.mcpTab.searchPlaceholder')}
              onChange={setMcpQuery}
            />
            <span className="mk4-tools__sp" />
            {activeTerminalRows.length > 0 && (
              <span className="mk4-tools__m">
                <span>{t('marketplace:installedView.alsoInTerminalFor')}</span>
                <span className="mk4-tools__marks" aria-hidden="true">
                  {activeTerminalRows.slice(0, 4).map((row) => {
                    const app = terminalApp(row.target)
                    const mark = app ? TERMINAL_APP_MARKS[app] : (row.target as AgentId)
                    return mark ? (
                      <AgentMark
                        key={row.target}
                        agent={mark}
                        size={13}
                        hostId={scope.hostId}
                        dot={null}
                      />
                    ) : (
                      <Icon key={row.target} icon={ComputerIcon} size={13} />
                    )
                  })}
                </span>
              </span>
            )}
            {onOpenAddMcp && (
              <Button
                size="sm"
                variant="ghost"
                disabled={offline}
                icon={<Icon icon={PlusSignIcon} size={14} />}
                onClick={onOpenAddMcp}
              >
                {t('marketplace:installedView.mcpTab.addServer')}
              </Button>
            )}
          </div>

          {mcpTabCount === 0 && mcpDriftAttention.length === 0 ? (
            <div className="mk4-tab-empty">
              <EmptyState
                title={t('marketplace:installedView.mcpTab.emptyTitle')}
                text={t('marketplace:installedView.mcpTab.emptyBody')}
                action={
                  onOpenAddMcp ? (
                    <Button size="sm" variant="primary" disabled={offline} onClick={onOpenAddMcp}>
                      {t('marketplace:installedView.mcpTab.addServer')}
                    </Button>
                  ) : (
                    <Button size="sm" variant="primary" onClick={onOpenDiscover}>
                      {t('marketplace:redesign.empty.browseDiscover')}
                    </Button>
                  )
                }
              />
            </div>
          ) : filteredMcpList.length === 0 && mcpDriftAttention.length === 0 ? (
            <p className="mx-side-caption" style={{ marginTop: 18 }}>
              {t('marketplace:installedView.noMatchingItems', { query: mcpQuery.trim() })}
            </p>
          ) : (
            <div className="mk4-card mk4-tab-card">
              {filteredMcpList.map(({ server, listing }) => (
                <InstalledMcpRow
                  key={server.id}
                  server={server}
                  listing={listing}
                  attention={attentionByKey.get(`mcp:${server.id}`)}
                  offline={offline}
                />
              ))}
              {mcpDriftAttention.map((entry) => (
                <div
                  key={entry.itemKey}
                  className="mk4-r"
                  role="link"
                  tabIndex={0}
                  onClick={entry.meta.onOpen}
                  onKeyDown={cardKeyDown(entry.meta.onOpen)}
                >
                  {entry.meta.tile}
                  <div className="mk4-r__body">
                    <div className="mk4-r__n">{entry.meta.title}</div>
                    <div className="mk4-r__s">
                      <span className="mk4-r__warn">
                        <Icon icon={Alert02Icon} size={13} />
                        <span>{entry.meta.marker}</span>
                      </span>
                    </div>
                    <div className="mk4-r__w">{entry.meta.note}</div>
                  </div>
                  <div
                    className="mk4-r__end"
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    {entry.meta.action}
                  </div>
                </div>
              ))}
            </div>
          )}

          <p className="mk4-note">
            <Icon icon={InformationCircleIcon} size={13} />
            <span>{t('marketplace:installedView.mcpTab.footerNote')}</span>
          </p>
          {hasMultipleComputers && (
            <OnOtherComputersSection
              items={otherItemsForKind('mcp')}
              chosen={chosen}
              computers={computers}
              reads={reads}
              refs={refs}
              installer={installer}
              offline={offline}
            />
          )}
        </div>
      )}

      {subtab === 'skills' && (
        <>
          <InstalledSkillsTab
            items={enrichedSkills}
            unusedCount={unusedSkillsCount}
            now={skillsNow}
            onOpenDiscover={onOpenDiscover}
          />
          {hasMultipleComputers && (
            <OnOtherComputersSection
              items={otherItemsForKind('skills')}
              chosen={chosen}
              computers={computers}
              reads={reads}
              refs={refs}
              installer={installer}
              offline={offline}
            />
          )}
        </>
      )}

      {subtab === 'workflows' && (
        <div className="mk4-kind-tab">
          {workflowsTabCount === 0 ? (
            <div className="mk4-tab-empty">
              <EmptyState
                title={t('marketplace:installedView.workflowsTab.emptyTitle')}
                text={t('marketplace:installedView.workflowsTab.emptyBody')}
                action={
                  <Button size="sm" variant="primary" onClick={onOpenDiscover}>
                    {t('marketplace:redesign.empty.browseDiscover')}
                  </Button>
                }
              />
            </div>
          ) : (
            <>
              <div className="mk4-tools">
                <KindSearchBox
                  value={workflowsQuery}
                  placeholder={t('marketplace:installedView.workflowsTab.searchPlaceholder')}
                  onChange={setWorkflowsQuery}
                />
              </div>
              {filteredWorkflowsList.length === 0 ? (
                <p className="mx-side-caption" style={{ marginTop: 18 }}>
                  {t('marketplace:installedView.noMatchingItems', {
                    query: workflowsQuery.trim(),
                  })}
                </p>
              ) : (
                <div className="mk4-card mk4-tab-card">
                  {filteredWorkflowsList.map((entry) => (
                    <InstalledWorkflowRow
                      key={entry.id}
                      entry={entry}
                      attention={attentionByKey.get(`wf:${entry.id}`)}
                      offline={offline}
                      onReviewUpdate={(inspected) => setReviewWorkflow(inspected)}
                    />
                  ))}
                </div>
              )}
            </>
          )}
          {hasMultipleComputers && (
            <OnOtherComputersSection
              items={otherItemsForKind('workflows')}
              chosen={chosen}
              computers={computers}
              reads={reads}
              refs={refs}
              installer={installer}
              offline={offline}
            />
          )}
        </div>
      )}

      {subtab === 'themes' &&
        (scope.hostId === null ? (
          <>
            <InstalledThemesSection query={query} />
            <InstalledAvatarPacksSection query={query} />
          </>
        ) : (
          <>
            <RemoteInstalledThemesSection themes={installedThemes} query={query} />
            <InstalledAvatarPacksSection query={query} />
          </>
        ))}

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
      {installer.dialogs}
      {setUpFrom && hasMultipleComputers && (
        <SetUpLikeSheet
          open
          from={setUpFrom.from}
          to={chosen.id}
          installer={installer}
          onOpenChange={(open) => {
            if (!open) setSetUpFrom(null)
          }}
        />
      )}
    </div>
  )
}

/** Remote computer's installed themes rendered with the same 3-up gallery cards. */
function RemoteInstalledThemesSection({
  themes,
  query,
}: {
  themes: readonly InstalledTheme[]
  query: string
}) {
  const { t } = useTranslation(['marketplace', 'settings'])
  const scope = useHostScope()
  const [busyId, setBusyId] = useState<string | null>(null)
  const communityInstalled = scope.useMarketplaceStore((s) => s.communityInstalled)
  const themeReason = useReason()
  const standings = communityInstalled?.standings

  const catalogOff = useMarketplaceCatalogOffHere()
  const filtered = useMemo(() => {
    const q = query.trim()
    return themes.filter((item) => {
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
  }, [themes, query])

  if (filtered.length === 0) {
    if (query.trim()) return null
    return (
      <section className="mx-igroup">
        <div className="mx-igroup__head">
          <h2>{t('marketplace:appearance.subThemes')}</h2>
          <span className="mx-igroup__n">0</span>
        </div>
        <div className="mx-host-group__empty">{t('marketplace:multiHost.remoteThemes.empty')}</div>
      </section>
    )
  }

  return (
    <section className="mx-igroup">
      <div className="mx-igroup__head">
        <h2>{t('marketplace:appearance.subThemes')}</h2>
        <span className="mx-igroup__n">{filtered.length}</span>
      </div>
      <div className="mk4-themes mk4-themes--installed">
        {filtered.map((item) => {
          const listingId = item.marketplace?.listingId
          const updateVer =
            !catalogOff && listingId
              ? updateFor(standings?.[listingId], item.marketplace?.version ?? null)
              : null
          const publisherVerified = item.marketplace?.official === true
          const publisherName = item.plugin
            ? item.plugin.title
            : item.marketplace?.handle
              ? formatPublisherLabel(item.marketplace.handle, publisherVerified)
              : item.github
                ? 'GitHub'
                : t('settings:appearance.theme.file')
          const open = () => {
            if (listingId) {
              openMarketplace({
                item: itemKey({ kind: 'community', id: listingId }),
                tab: 'installed',
                subtab: 'themes',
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
              .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
              .finally(() => setBusyId(null))
          }
          return (
            <ThemeCard
              key={item.id}
              name={item.theme.name}
              theme={item.theme}
              publisherName={publisherName}
              publisherVerified={publisherVerified}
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

function InstalledPluginRow({
  plugin,
  attention,
  offline,
  onReviewHeld,
}: {
  plugin: InstalledKettuPlugin
  attention?: NeedsYouCandidate<AttentionMeta>
  offline: boolean
  onReviewHeld: (pluginId: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const locale = currentLocale()
  const title = pluginTitle(plugin.contents, locale)
  const desc = summarizeListDescription(pluginDescription(plugin.contents, locale))
  const busy = useBusy(pluginBusy(plugin.id))
  const open = () => openPluginPage(plugin.id)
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
      className="mk4-r"
      data-off={!plugin.enabled ? '' : undefined}
      role="link"
      tabIndex={0}
      onClick={open}
      onKeyDown={cardKeyDown(open)}
    >
      <ItemTile
        subject={kettuPluginSubject({ name: plugin.contents.name, icon: plugin.contents.icon })}
      />
      <div className="mk4-r__body">
        <div className="mk4-r__n">
          <span>{title}</span>
          {plugin.development && (
            <span className="mx-tag" data-tone="blue">
              {t('plugin.install.dev')}
            </span>
          )}
        </div>
        <div className="mk4-r__s">
          {attention ? (
            <span className="mk4-r__warn">
              <Icon icon={Alert02Icon} size={13} />
              <span>{attention.meta.marker}</span>
            </span>
          ) : (
            <>
              {plugin.enabled && <span className="mk4-r__ok" aria-hidden="true" />}
              {plugin.enabled && restricted && (
                <>
                  <InlineScopeFragment agents={plugin.toolAgents ?? 'all'} />
                  <span aria-hidden="true">·</span>
                </>
              )}
              <span>{statusText}</span>
            </>
          )}
        </div>
        {attention && <div className="mk4-r__w">{attention.meta.note}</div>}
      </div>
      <div
        className="mk4-r__end"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {plugin.development && (
          <button
            type="button"
            className="mk4-iconbtn"
            disabled={busy || offline}
            title={t('plugin.menu.reload')}
            aria-label={t('plugin.menu.reload')}
            onClick={() => void reloadPlugin(scope, plugin)}
          >
            <Icon icon={ArrowReloadHorizontalIcon} size={14} />
          </button>
        )}
        {attention ? (
          attention.meta.action
        ) : plugin.availableUpdate && !plugin.held ? (
          <GetPill
            state={busy ? 'busy' : 'update'}
            label={busy ? '' : t('workflow.update.button')}
            ariaLabel={`${t('workflow.update.button')} ${title}`}
            disabled={offline}
            onClick={() => void applyAvailablePluginUpdate(scope, plugin, onReviewHeld)}
          />
        ) : plugin.previous ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || offline}
            onClick={() => void rollBackPlugin(scope, plugin)}
          >
            {t('updates.rollBackShort')}
          </Button>
        ) : null}
        <SettingSwitch
          label={t('listing.switch', { name: title })}
          checked={plugin.enabled}
          disabled={offline}
          onChange={(on) => void setPluginOn(scope, plugin, on)}
        />
        <span className="mk4-r__chev" aria-hidden="true">
          <Icon icon={ArrowRight01Icon} size={15} />
        </span>
      </div>
    </div>
  )
}

function InstalledNativePluginRow({
  plugin,
  attention,
  onRequestGuard,
}: {
  plugin: NativePluginRecord
  attention?: NeedsYouCandidate<AttentionMeta>
  onRequestGuard: (plugin: NativePluginRecord) => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const locale = currentLocale()
  const [busy, setBusy] = useState<'toggle' | 'update' | 'defer' | 'rollback' | null>(null)
  const texts = nativePluginLocaleText(plugin.manifest, locale)
  const open = () =>
    openMarketplace({
      item: nativePluginItemKey(plugin.id),
      tab: 'installed',
      subtab: 'plugins',
      hostId: null,
    })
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
      className="mk4-r"
      data-off={isOff ? '' : undefined}
      role="link"
      tabIndex={0}
      onClick={open}
      onKeyDown={cardKeyDown(open)}
    >
      <NativePluginIcon id={plugin.id} size="row" />
      <div className="mk4-r__body">
        <div className="mk4-r__n">{texts.title}</div>
        <div className="mk4-r__s">
          {attention ? (
            <span className="mk4-r__warn">
              <Icon icon={Alert02Icon} size={13} />
              <span>{attention.meta.marker}</span>
            </span>
          ) : (
            <>
              {!isOff && !installing && <span className="mk4-r__ok" aria-hidden="true" />}
              <span>
                {installing
                  ? plugin.installProgress?.stage === 'verifying'
                    ? t('marketplace:nativePlugins.verifying')
                    : `${plugin.installProgress?.percent ?? 0}%`
                  : summary}
              </span>
            </>
          )}
        </div>
        {attention && <div className="mk4-r__w">{attention.meta.note}</div>}
      </div>
      <div
        className="mk4-r__end"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {attention ? (
          attention.meta.action
        ) : installing ? (
          <GetPill state="busy" label="" ariaLabel={texts.title} onClick={() => undefined} />
        ) : hasUpdate ? (
          plugin.updateDeferred ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              onClick={() => void handleCancelDefer()}
            >
              {t('common:actions.cancel')}
            </Button>
          ) : (
            <GetPill
              state={busy === 'update' ? 'busy' : 'update'}
              label={busy === 'update' ? '' : t('marketplace:workflow.update.button')}
              ariaLabel={`${t('marketplace:workflow.update.button')} ${texts.title}`}
              onClick={() => void handleUpdate()}
            />
          )
        ) : plugin.previousVersion && !plugin.rolledBack && plugin.installState === 'installed' ? (
          <Button
            size="sm"
            variant="ghost"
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
        <span className="mk4-r__chev" aria-hidden="true">
          <Icon icon={ArrowRight01Icon} size={15} />
        </span>
      </div>
    </div>
  )
}

function InstalledMcpRow({
  server,
  listing,
  attention,
  offline,
}: {
  server: MarketServer
  listing: Listing
  attention?: NeedsYouCandidate<AttentionMeta>
  offline: boolean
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
    openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'installed', subtab: 'mcp' })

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
      className="mk4-r"
      data-off={!server.on ? '' : undefined}
      role="link"
      tabIndex={0}
      onClick={open}
      onKeyDown={cardKeyDown(open)}
    >
      <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />
      <div className="mk4-r__body">
        <div className="mk4-r__n">{server.title}</div>
        <div className="mk4-r__s">
          {attention ? (
            <span className="mk4-r__warn">
              <Icon icon={Alert02Icon} size={13} />
              <span>{attention.meta.marker}</span>
            </span>
          ) : (
            <>
              {server.on && <span className="mk4-r__ok" aria-hidden="true" />}
              {statusFragment}
            </>
          )}
        </div>
        {attention && <div className="mk4-r__w">{attention.meta.note}</div>}
      </div>
      <div
        className="mk4-r__end"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {attention ? (
          attention.meta.action
        ) : nextVer ? (
          <GetPill
            state={updatingMcp ? 'busy' : 'update'}
            label={updatingMcp ? '' : t('workflow.update.button')}
            ariaLabel={`${t('workflow.update.button')} ${server.title}`}
            disabled={offline}
            onClick={() => void handleUpdateMcp()}
          />
        ) : null}
        <SettingSwitch
          label={t('listing.switch', { name: server.title })}
          checked={server.on}
          disabled={pluginOff || offline}
          onChange={(on) => void setServerOn(scope, server.id, on)}
        />
        <span className="mk4-r__chev" aria-hidden="true">
          <Icon icon={ArrowRight01Icon} size={15} />
        </span>
      </div>
    </div>
  )
}

function InstalledWorkflowRow({
  entry,
  attention,
  offline,
  onReviewUpdate,
}: {
  entry: WireWorkflowEntry
  attention?: NeedsYouCandidate<AttentionMeta>
  offline: boolean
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
      subtab: 'workflows',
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
      className="mk4-r"
      data-off={isOff ? '' : undefined}
      role="link"
      tabIndex={0}
      onClick={open}
      onKeyDown={cardKeyDown(open)}
    >
      <ItemTile subject={workflowSubject(entry)} />
      <div className="mk4-r__body">
        <div className="mk4-r__n">{name}</div>
        <div className="mk4-r__s">
          {attention ? (
            <span className="mk4-r__warn">
              <Icon icon={Alert02Icon} size={13} />
              <span>{attention.meta.marker}</span>
            </span>
          ) : (
            <>
              {!isOff && <span className="mk4-r__ok" aria-hidden="true" />}
              <span>
                {`${publisher} · ${
                  isOff
                    ? t('installedView.off')
                    : stepCount > 0
                      ? t('installedView.workflowSteps', { count: stepCount })
                      : t('redesign.installed.workflowMenu')
                }`}
              </span>
            </>
          )}
        </div>
        {attention && <div className="mk4-r__w">{attention.meta.note}</div>}
      </div>
      <div
        className="mk4-r__end"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {attention ? (
          attention.meta.action
        ) : state === 'ready' && update ? (
          <GetPill
            state={busy || inspecting ? 'busy' : 'update'}
            label={busy || inspecting ? '' : t('workflow.update.button')}
            ariaLabel={`${t('workflow.update.button')} ${name}`}
            disabled={offline}
            onClick={() => void handleUpdate()}
          />
        ) : null}
        <SettingSwitch
          label={t('listing.switch', { name })}
          checked={!isOff}
          disabled={offline}
          onChange={(on) => void setWorkflowEnabled(scope, entry.id, on)}
        />
        <span className="mk4-r__chev" aria-hidden="true">
          <Icon icon={ArrowRight01Icon} size={15} />
        </span>
      </div>
    </div>
  )
}
