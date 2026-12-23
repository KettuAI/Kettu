// Marketplace › Installed: a "needs you" strip (only when something needs the user), then six kind
// tabs (Plugins, MCP servers, Skills, Workflows, Themes, Avatar packs), each in its own shape. A
// row shows its state, next step and switch; managing an item happens on its page. Kettu's own
// tools are the first MCP row.

import { useInstalledListings, useInstalledText } from './use-item-text'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowDataTransferHorizontalIcon,
  ArrowDown01Icon,
  ArrowUp02Icon,
  ComputerTerminal01Icon,
  PaintBoardIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { listingIdOf } from '@shared/market-community'
import type { ComputerFacts, OtherComputerItem } from '@shared/marketplace-computers'
import { summarizeListDescription } from '@shared/marketplace-discover'
import { partitionNeedsYou, type NeedsYouCandidate } from '@shared/marketplace-installed'
import type { MarketServer } from '@shared/marketplace'
import { changedCount } from '@shared/mcp-insight'
import { MCP_TERMINAL_APPS, terminalApp, type McpTerminalRow } from '@shared/mcp-terminal'
import {
  nativePluginLocaleText,
  PROTOCOL_BRIDGE_PLUGIN_ID,
  type NativePluginRecord,
} from '@shared/native-plugins'
import { missingSettings, pluginState, type InstalledKettuPlugin } from '@shared/plugins'
import type { InstalledTheme } from '@shared/themes'
import type { AgentId } from '@shared/thread'
import type { WireWorkflowEntry } from '@shared/workflow'
import { settledVersion } from '@shared/marketplace-updates'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { RefreshIcon as RefreshMark } from '@renderer/components/refresh-icon'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useReason } from '@renderer/features/settings/theme-reason'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { pageGlide } from '@renderer/lib/row-glide'
import { isWeb } from '@renderer/lib/platform'
import {
  avatarPackHostKey,
  EMPTY_AVATAR_PACKS,
  useAvatarPacksStore,
} from '@renderer/stores/avatar-packs'
import { installMarketplaceThemeOnHost, useHostScope } from '@renderer/stores/host-scope'
import { useThemesStore } from '@renderer/stores/themes'
import {
  openMarketplace,
  setMarketplaceTab,
  type MarketplaceInstalledTab,
} from '@renderer/stores/view'
import { useHostAway, useHostName } from '@renderer/stores/window-host'
import { setServerOn, updateCommunityServer } from './actions'
import { publisherAuthor } from './author-tile-model'
import { InstalledAvatarPacksSection } from './avatar-packs-ui'
import { BuiltinToolsTab } from './builtin'
import { CompareComputersView } from './compare-computers'
import { programAttention, recallAttention } from './computer-attention'
import { useComputerModelLine, useComputerStateLine } from './computer-text'
import { kindLabel, openThing, sourceRead, type ThingRead } from './computer-things'
import { formatPublisherLabel } from './discover-model'
import { GetPill } from './discover-views'
import { useAgentName, useKeptServers, useMcpState } from './hooks'
import { HostInline } from './host-tile'
import { formatSourceList } from './import-model'
import { cardKeyDown, INSTALLED_PANEL_ID, installedTabId } from './installed-common'
import { InstalledRow, InstalledTable, NoSwitch, RowStatus, WhoCanUse } from './installed-rows'
import { InstalledSkillsTab } from './installed-skills'
import { useEnrichedInstalledSkills } from './installed-skills-model'
import { InstalledTabs, type InstalledTabItem } from './installed-tabs'
import { InstalledThemesSection, ThemeCard } from './installed-themes'
import { collectUpdateCandidates, runUpdates, type UpdateCandidate } from './installed-updates'
import { MarketPageHead } from './market-rail'
import { McpSignIn } from './mcp-sign-in'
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
import {
  useInstalledPlugins,
  usePluginItemOff,
  usePluginPublisher,
  useWaitingSecrets,
} from './plugin-hooks'
import { PluginUpdateDialog } from './plugin-install'
import { openPluginPage, openPluginSetting } from './plugin-landing'
import {
  heldWords,
  holdsProgramOnly,
  missingWords,
  waitingSecrets,
  programDown,
} from './plugin-model'
import { TurnOnRecalledDialog } from './plugin-recall'
import { usePluginSwitch } from './plugin-recall-hooks'
import { SkeletonRows } from './rows'
import { useInstalledThemesForHost } from './theme-hooks'
import type { ThingInstaller } from './thing-install'
import { ThingTile } from './thing-parts'
import { kettuPluginSubject, serverSubject, workflowSubject } from './tile-art'
import { ItemTile } from './tiles'
import {
  reviewWorkflowVersion,
  setWorkflowEnabled,
  useNewWorkflowVersion,
  useWorkflows,
} from './workflow-actions'
import { awaitsApproval, listingOrigin, waitsForYou, workflowState } from './workflow-model'

const glideRows = pageGlide('.mk4-r, .mk4-card-more')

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

export interface InstalledViewProps {
  query: string
  subtab: MarketplaceInstalledTab
  onSubtabChange: (next: MarketplaceInstalledTab) => void
  /** Imports what agents already have, from Skills › Found elsewhere. */
  onOpenImport: (hostId?: string | null) => void
  checkingUpdates?: boolean
  latestCheckedAt?: number | null
  checkUpdatesDisabled?: boolean
  onCheckAllUpdates?: () => void
}

const OTHER_COMPUTERS_PREVIEW = 6

/**
 * "On other computers, not on this one": what the other computers have that the chosen one
 * lacks. Overview showed it; where it goes now is not decided, so Installed does not show it yet.
 */
export function OnOtherComputersSection({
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
      <div ref={glideRows} className="mk4-card">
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

/**
 * Keeps the page as tall as its scroll position needs before the tab's content is replaced, or the
 * browser would scroll it up under the user's pointer.
 */
function holdScroll(panels: HTMLElement | null): void {
  const scroller = panels?.closest('.k-mkt-scroll')
  if (!panels || !scroller) return
  const below = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
  panels.style.minHeight =
    scroller.scrollTop > 0 ? `${Math.max(0, Math.ceil(panels.offsetHeight - below))}px` : ''
}

function HostInstalledView({
  query,
  subtab,
  onSubtabChange,
  onOpenImport,
  checkingUpdates = false,
  latestCheckedAt = null,
  checkUpdatesDisabled = false,
  onCheckAllUpdates,
}: InstalledViewProps) {
  const { t } = useTranslation(['marketplace', 'common'])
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
  const [comparing, setComparing] = useState(false)
  const panels = useRef<HTMLDivElement | null>(null)
  const [switched, setSwitched] = useState(false)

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
    void store.loadLocalSkillSources()
    if (!store.terminal) void store.loadTerminal()
    if (!store.discovery && !store.discoveryLoading) void store.loadDiscovery()
  }, [useMarketplaceStore])

  useInstalledListings()
  const texts = useInstalledText()
  const allKeptServers = useKeptServers('')
  const keptSkills = useSettingsStore((s) => s.settings.marketplace.skills)
  const {
    items: enrichedSkills,
    unusedCount: unusedSkillsCount,
    now: skillsNow,
  } = useEnrichedInstalledSkills(keptSkills)
  const skillUpdates = useMarketplaceStore((s) => s.skillUpdates)
  const mcpChecks = useMarketplaceStore((s) => s.mcpChecks)
  const connections = useMarketplaceStore((s) => s.connections)
  const toolChangesMap = useMarketplaceStore((s) => s.mcpToolChanges)
  const terminalRows = useMarketplaceStore((s) => s.terminal)
  const communityInstalled = useMarketplaceStore((s) => s.communityInstalled)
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
  const [driftRow, setDriftRow] = useState<McpTerminalRow | null>(null)
  const [updatingScope, setUpdatingScope] = useState<string | null>(null)

  // Routine updates across every kind, which the needs-you strip offers to apply together.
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
        texts,
        workflows: allWorkflows,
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
      installedThemes,
      catalogOff,
      communityInstalled,
      scope,
      locale,
      themeReason,
      t,
      texts,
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
        const waiting = waitingSecrets(server, installedPlugins)
        if (waiting) {
          // A plugin that needs setting up is on the list itself, with the same way there.
          if (pluginState(waiting.plugin) !== 'needsSetup') {
            const what = missingWords(waiting.settings)
            candidates.push({
              itemKey: `mcp:${server.id}`,
              kind: 'mcp',
              entityId: server.id,
              priority: 1,
              meta: {
                tile: <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />,
                title: server.title,
                marker: t('marketplace:redesign.installed.waitingFor', { what }),
                note: t('marketplace:redesign.installed.waitingNote', {
                  name: server.title,
                  what,
                  plugin: texts.plugin(waiting.plugin).name,
                }),
                action: <WaitingStep waiting={waiting} />,
                onOpen: openServer,
                shortKind: 'setup',
                searchFields: [server.title, server.name, listing.description],
              },
            })
          }
        } else if (check?.state === 'error') {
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
                      : t('marketplace:v5.installed.steps.signIn')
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
        const count = changedCount(changes)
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
      const { name: title, description: desc } = texts.plugin(plugin)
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

      if (plugin.recall?.stopped) {
        candidates.push({
          itemKey: `plugin:${plugin.id}`,
          kind: 'plugins',
          entityId: plugin.id,
          entitySubkind: 'plugin',
          priority: 0,
          meta: {
            ...recallAttention(t, plugin.recall, openPlugin),
            tile,
            title,
            onOpen: openPlugin,
            shortKind: 'other',
            searchFields,
          },
        })
      } else if (state === 'needsSetup') {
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
                {t('marketplace:v5.installed.steps.openSettings')}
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
                {t('marketplace:v5.installed.steps.openSettings')}
              </Button>
            ),
            onOpen: openPlugin,
            shortKind: 'other',
            searchFields,
          },
        })
      } else if (programDown(plugin)) {
        candidates.push({
          itemKey: `plugin:${plugin.id}`,
          kind: 'plugins',
          entityId: plugin.id,
          entitySubkind: 'plugin',
          priority: 2,
          meta: {
            ...programAttention(t, plugin, scope),
            tile,
            title,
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
            note: holdsProgramOnly(plugin)
              ? heldWords(plugin).title
              : plugin.held.version
                ? t('marketplace:installedView.pluginAsksNewPermissions', {
                    version: plugin.held.version,
                  })
                : t('marketplace:plugin.row.asksNote'),
            action: (
              <Button size="sm" variant="primary" onClick={() => setUpdatePluginId(plugin.id)}>
                {t('marketplace:v5.installed.steps.reviewUpdate')}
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
      const texts = nativePluginLocaleText(native.manifest, locale)
      const openNative = () =>
        openMarketplace({ item: nativePluginItemKey(native.id), tab: 'installed', hostId: null })
      if (native.recall?.stopped) {
        candidates.push({
          itemKey: `native:${native.id}`,
          kind: 'plugins',
          entityId: native.id,
          entitySubkind: 'native',
          priority: 0,
          meta: {
            ...recallAttention(t, native.recall, openNative),
            tile: <NativePluginIcon id={native.id} size="row" />,
            title: texts.title,
            onOpen: openNative,
            shortKind: 'other',
            searchFields: [texts.title, texts.description, native.manifest.name],
          },
        })
        continue
      }
      if (native.runState.state !== 'failed') continue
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
      const { name } = texts.workflow(entry)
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
                {awaitsApproval(entry)
                  ? t('marketplace:workflow.version.approveNew')
                  : t('marketplace:mcp.review')}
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
        ? updateFor(communityInstalled?.standings?.[origin.listingId], settledVersion(entry))
        : null
      // Every new version waits for the user to compare the flows and approve it.
      if (origin && (nextVer || entry.pending)) {
        const version = nextVer ?? entry.pending?.version ?? ''
        candidates.push({
          itemKey: `wf:${entry.id}`,
          kind: 'workflows',
          entityId: entry.id,
          priority: 2,
          meta: {
            tile: <ItemTile subject={workflowSubject(entry)} />,
            title: name,
            marker: version
              ? t('marketplace:v5.installed.updateTo', { version })
              : t('marketplace:workflow.version.waiting'),
            note: t('marketplace:updates.workflowReview.attentionNote', { version }),
            action: (
              <Button
                size="sm"
                variant="primary"
                onClick={() => void reviewWorkflowVersion(scope, entry, name)}
              >
                {t('marketplace:workflow.version.approveNew')}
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
    terminalRows,
    failedTheme,
    onSubtabChange,
    locale,
    agentName,
    pluginPublisher,
    scope,
    t,
    texts,
  ])

  const attentionByKey = useMemo(
    () => new Map(needsYou.visible.map((entry) => [entry.itemKey, entry])),
    [needsYou.visible],
  )

  // Rows that need the user float to the top of their tab.
  const pluginsList = useMemo(
    () =>
      [...(installedPlugins ?? [])].sort(
        (a, b) =>
          (attentionByKey.has(`plugin:${a.id}`) ? 0 : 1) -
          (attentionByKey.has(`plugin:${b.id}`) ? 0 : 1),
      ),
    [installedPlugins, attentionByKey],
  )
  const nativeList = useMemo(
    () =>
      [...allNativeInstalled].sort(
        (a, b) =>
          (attentionByKey.has(`native:${a.id}`) ? 0 : 1) -
          (attentionByKey.has(`native:${b.id}`) ? 0 : 1),
      ),
    [allNativeInstalled, attentionByKey],
  )
  const mcpList = useMemo(
    () =>
      [...allKeptServers].sort(
        (a, b) =>
          (attentionByKey.has(`mcp:${a.server.id}`) ? 0 : 1) -
          (attentionByKey.has(`mcp:${b.server.id}`) ? 0 : 1),
      ),
    [allKeptServers, attentionByKey],
  )
  const mcpDriftAttention = useMemo(
    () => needsYou.visible.filter((entry) => entry.itemKey.startsWith('terminal-drift:')),
    [needsYou.visible],
  )
  const workflowsList = useMemo(
    () =>
      [...allWorkflows].sort(
        (a, b) =>
          (attentionByKey.has(`wf:${a.id}`) ? 0 : 1) - (attentionByKey.has(`wf:${b.id}`) ? 0 : 1),
      ),
    [allWorkflows, attentionByKey],
  )

  const hasBuiltInTheme = scope.hostId === null
  const pluginsTabCount = (installedPlugins ?? []).length + allNativeInstalled.length
  const mcpTabCount = allKeptServers.length
  const skillsTabCount = keptSkills.length
  const workflowsTabCount = allWorkflows.length
  const themesTabCount = (hasBuiltInTheme ? 1 : 0) + installedThemes.length
  const avatarsTabCount = installedAvatarPacks.length
  const headerTotalCount =
    pluginsTabCount +
    mcpTabCount +
    skillsTabCount +
    workflowsTabCount +
    themesTabCount +
    avatarsTabCount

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
    pluginsLoading && !workflowsLoaded && pluginsTabCount + allKeptServers.length === 0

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
      {t('marketplace:computers.installedItemsCount', { count: headerTotalCount })}
      {checkedText && ` · ${checkedText}`}
    </>
  ) : (
    [installedCountLabel, checkedText].filter((part): part is string => Boolean(part)).join(' · ')
  )

  const headEnd = (
    <>
      {onCheckAllUpdates && (
        <button
          type="button"
          className="mk4-iconbtn"
          disabled={checkingUpdates || checkUpdatesDisabled || offline}
          title={t('marketplace:installedView.checkNow')}
          aria-label={t('marketplace:installedView.checkNow')}
          onClick={onCheckAllUpdates}
        >
          <RefreshMark phase={checkingUpdates ? 'turning' : 'idle'} className="size-4" />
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
    </>
  )

  // Which tabs carry a dot: orange for something to fix, blue for an update only.
  const needsKinds = new Set<string>(needsYou.visible.map((entry) => entry.kind))
  const updateKinds = new Set<string>(updates.map((update) => update.kind))
  if (enrichedSkills.some((item) => item.source?.state === 'changed')) updateKinds.add('skills')
  const tabDot = (kinds: readonly string[]): 'attention' | 'info' | undefined =>
    kinds.some((kind) => needsKinds.has(kind))
      ? 'attention'
      : kinds.some((kind) => updateKinds.has(kind))
        ? 'info'
        : undefined

  const tabs: InstalledTabItem[] = [
    {
      id: 'plugins',
      label: t('marketplace:installedView.tabs.plugins'),
      count: pluginsTabCount,
      dot: tabDot(['plugins']),
    },
    {
      id: 'mcp',
      label: t('marketplace:installedView.tabs.mcp'),
      count: mcpTabCount,
      dot: tabDot(['mcp']),
    },
    {
      id: 'skills',
      label: t('marketplace:installedView.tabs.skills'),
      count: skillsTabCount,
      dot: tabDot(['skills']),
    },
    {
      id: 'workflows',
      label: t('marketplace:installedView.tabs.workflows'),
      count: workflowsTabCount,
      dot: tabDot(['workflows']),
    },
    {
      id: 'themes',
      label: t('marketplace:v5.installed.tabs.themes'),
      count: themesTabCount,
      dot: tabDot(['themes']),
    },
    {
      id: 'avatars',
      label: t('marketplace:v5.installed.tabs.avatars'),
      count: avatarsTabCount,
    },
    { id: 'builtin', label: t('marketplace:v5.installed.tabs.builtin') },
  ]

  const selectTab = (next: MarketplaceInstalledTab) => {
    if (next === subtab) return
    holdScroll(panels.current)
    setSwitched(true)
    onSubtabChange(next)
  }

  return (
    <div className="mx-installed">
      <MarketPageHead
        title={t('marketplace:v2.spaces.installed')}
        subtitle={headSubtitle}
        end={headEnd}
      />

      <NeedsYouStrip
        entries={needsYou.visible}
        updates={updates}
        updating={updatingScope === 'strip'}
        disabled={updatingScope !== null || offline}
        onUpdateAll={() => void runBatchUpdates(updates, 'strip')}
      />

      <InstalledTabs tabs={tabs} selected={subtab} onSelect={selectTab} />

      <div ref={panels}>
        <div
          key={subtab}
          id={INSTALLED_PANEL_ID}
          role="tabpanel"
          aria-labelledby={installedTabId(subtab)}
          className={switched ? 'mx-space-panel--enter' : undefined}
        >
          <p className="mk5-intro">{t(`marketplace:v5.installed.intro.${subtab}`)}</p>

          {subtab === 'plugins' &&
            (pluginsTabCount === 0 ? (
              <div className="mk4-tab-empty">
                <EmptyState
                  title={t('marketplace:installedView.pluginsTab.emptyTitle')}
                  text={t('marketplace:installedView.pluginsTab.emptyBody')}
                  action={
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => setMarketplaceTab('plugins')}
                    >
                      {t('marketplace:redesign.empty.browseDiscover')}
                    </Button>
                  }
                />
              </div>
            ) : (
              <InstalledTable middle={t('marketplace:v5.installed.columns.does')}>
                {nativeList.map((native) => (
                  <InstalledNativePluginRow
                    key={native.id}
                    plugin={native}
                    attention={attentionByKey.get(`native:${native.id}`)}
                  />
                ))}
                {pluginsList.map((plugin) => (
                  <InstalledPluginRow
                    key={plugin.id}
                    plugin={plugin}
                    attention={attentionByKey.get(`plugin:${plugin.id}`)}
                    offline={offline}
                  />
                ))}
              </InstalledTable>
            ))}

          {subtab === 'mcp' &&
            (mcpTabCount === 0 && mcpDriftAttention.length === 0 ? (
              <div className="mk4-tab-empty">
                <EmptyState
                  title={t('marketplace:installedView.mcpTab.emptyTitle')}
                  text={t('marketplace:installedView.mcpTab.emptyBody')}
                  action={
                    <Button size="sm" variant="primary" onClick={() => setMarketplaceTab('mcp')}>
                      {t('marketplace:redesign.empty.browseDiscover')}
                    </Button>
                  }
                />
              </div>
            ) : (
              <InstalledTable middle={t('marketplace:v5.installed.columns.whoCanUse')}>
                {mcpList.map(({ server, listing }) => (
                  <InstalledMcpRow
                    key={server.id}
                    server={server}
                    listing={listing}
                    attention={attentionByKey.get(`mcp:${server.id}`)}
                    offline={offline}
                  />
                ))}
                {mcpDriftAttention.map((entry) => (
                  <InstalledRow
                    key={entry.itemKey}
                    item={{ kind: 'mcp', name: entry.meta.title }}
                    onOpen={entry.meta.onOpen}
                    tile={entry.meta.tile}
                    name={entry.meta.title}
                    middle={null}
                    status={<RowStatus tone="warn">{entry.meta.marker}</RowStatus>}
                    step={entry.meta.action}
                  />
                ))}
              </InstalledTable>
            ))}

          {subtab === 'skills' && (
            <InstalledSkillsTab
              items={enrichedSkills}
              unusedCount={unusedSkillsCount}
              now={skillsNow}
              onOpenDiscover={() => setMarketplaceTab('skills')}
              onOpenImport={() => onOpenImport(scope.hostId)}
            />
          )}

          {subtab === 'workflows' &&
            (workflowsTabCount === 0 ? (
              <div className="mk4-tab-empty">
                <EmptyState
                  title={t('marketplace:installedView.workflowsTab.emptyTitle')}
                  text={t('marketplace:installedView.workflowsTab.emptyBody')}
                  action={
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => setMarketplaceTab('workflow')}
                    >
                      {t('marketplace:redesign.empty.browseDiscover')}
                    </Button>
                  }
                />
              </div>
            ) : (
              <InstalledTable middle={t('marketplace:v5.installed.columns.flow')}>
                {workflowsList.map((entry) => (
                  <InstalledWorkflowRow
                    key={entry.id}
                    entry={entry}
                    attention={attentionByKey.get(`wf:${entry.id}`)}
                    offline={offline}
                  />
                ))}
              </InstalledTable>
            ))}

          {subtab === 'themes' &&
            (scope.hostId === null ? (
              <InstalledThemesSection query={query} />
            ) : (
              <RemoteInstalledThemesSection themes={installedThemes} query={query} />
            ))}

          {subtab === 'avatars' && <InstalledAvatarPacksSection query={query} />}

          {subtab === 'builtin' && <BuiltinToolsTab />}
        </div>
      </div>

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
  const texts = useInstalledText()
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
          texts.theme(item).name,
          item.theme.name,
          item.theme.author,
          item.theme.description,
          item.plugin?.title,
          item.marketplace?.handle,
        ],
        q,
      )
    })
  }, [themes, query, texts])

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
                    t('marketplace:themes.toast.updated', { name: texts.theme(item).name }),
                    undefined,
                    { tone: 'success' },
                  )
                } else if (result.status === 'failed') {
                  toast(
                    t('marketplace:toast.updateFailed', {
                      name: texts.theme(item).name,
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
              listingId={listingId}
              name={texts.theme(item).name}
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

/** The "needs you" strip above Installed's tabs: one card per thing with the button that fixes it. */
function NeedsYouStrip({
  entries,
  updates,
  updating,
  disabled,
  onUpdateAll,
}: {
  entries: readonly NeedsYouCandidate<AttentionMeta>[]
  updates: readonly UpdateCandidate[]
  updating: boolean
  disabled: boolean
  onUpdateAll: () => void
}) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const count = entries.length + updates.length
  if (count === 0) return null
  return (
    <section className="mk5-needs" aria-label={t('v5.installed.needsYou.title')}>
      <div className="mk5-needs__head">
        <Icon icon={Alert02Icon} size={15} />
        <b>{t('v5.installed.needsYou.title')}</b>
        <span className="mk5-needs__n">{count}</span>
        <span className="mk5-needs__sub">{t('v5.installed.needsYou.collapses')}</span>
      </div>
      <div className="mk5-needs__cards">
        {entries.map((entry) => (
          <div
            key={entry.itemKey}
            className="mk5-needs__card"
            role="link"
            tabIndex={0}
            onClick={entry.meta.onOpen}
            onKeyDown={cardKeyDown(entry.meta.onOpen)}
          >
            {entry.meta.tile}
            <span className="mk5-needs__text">
              <b>{entry.meta.title}</b>
              <small>{entry.meta.marker}</small>
            </span>
            <span
              className="mk5-needs__act"
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              {entry.meta.action}
            </span>
          </div>
        ))}
        {updates.length > 0 && (
          <div className="mk5-needs__card" data-tone="info">
            <span className="mk5-needs__uptile" aria-hidden="true">
              <Icon icon={ArrowUp02Icon} size={16} />
            </span>
            <span className="mk5-needs__text">
              <b>{t('v5.installed.needsYou.updates', { count: updates.length })}</b>
              <small>
                {formatSourceList(
                  updates.map((update) => update.name),
                  locale,
                )}
              </small>
            </span>
            <span className="mk5-needs__act">
              <Button
                size="sm"
                variant="primary"
                loading={updating}
                disabled={disabled}
                onClick={onUpdateAll}
              >
                {t('redesign.installed.updateAll')}
              </Button>
            </span>
          </div>
        )}
      </div>
    </section>
  )
}

function InstalledPluginRow({
  plugin,
  attention,
  offline,
}: {
  plugin: InstalledKettuPlugin
  attention?: NeedsYouCandidate<AttentionMeta>
  offline: boolean
}) {
  const { t } = useTranslation('marketplace')
  const { setOn, dialog } = usePluginSwitch(plugin)
  const pluginPublisher = usePluginPublisher()
  const text = useInstalledText().plugin(plugin)
  const title = text.name
  const desc = summarizeListDescription(text.description)
  const open = () => openPluginPage(plugin.id)
  const publisher = pluginPublisher(plugin)

  const status = attention ? (
    <RowStatus tone="warn">{attention.meta.marker}</RowStatus>
  ) : !plugin.enabled ? (
    <RowStatus tone="off">{t('installedView.off')}</RowStatus>
  ) : plugin.availableUpdate && !plugin.held ? (
    <RowStatus tone="update">
      {plugin.availableUpdate.version
        ? t('v5.installed.updateTo', { version: plugin.availableUpdate.version })
        : t('v5.installed.updateAvailable')}
    </RowStatus>
  ) : (
    <RowStatus tone="ok">{plugin.status || t('v5.installed.ok')}</RowStatus>
  )

  const step = attention ? (
    attention.meta.action
  ) : plugin.availableUpdate && !plugin.held ? (
    <Button size="sm" variant="ghost" onClick={open}>
      {t('v5.installed.steps.reviewUpdate')}
    </Button>
  ) : null

  return (
    <InstalledRow
      item={{
        kind: 'plugin',
        name: title,
        publisher,
        description: desc,
        version: plugin.contents.version,
        tag: plugin.development ? t('plugin.install.dev') : null,
      }}
      onOpen={open}
      off={!plugin.enabled}
      tile={
        <ItemTile
          subject={{
            ...kettuPluginSubject({ name: plugin.contents.name, icon: plugin.contents.icon }),
            author: publisherAuthor(publisher),
          }}
        />
      }
      name={
        <>
          {title}
          {plugin.development && (
            <span className="mx-tag" data-tone="blue">
              {t('plugin.install.dev')}
            </span>
          )}
        </>
      }
      author={publisher}
      middle={<span className="mk5-mid">{desc || t('kind.plugin')}</span>}
      status={status}
      step={step}
      end={
        <>
          <SettingSwitch
            label={t('listing.switch', { name: title })}
            checked={plugin.enabled}
            disabled={offline}
            onChange={setOn}
          />
          {dialog}
        </>
      }
    />
  )
}

function InstalledNativePluginRow({
  plugin,
  attention,
}: {
  plugin: NativePluginRecord
  attention?: NeedsYouCandidate<AttentionMeta>
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const locale = currentLocale()
  const [busy, setBusy] = useState<'toggle' | null>(null)
  const [asking, setAsking] = useState(false)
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
  const does =
    summarizeListDescription(texts.summary ?? texts.description) || t('marketplace:kind.plugin')

  const recalled = plugin.recall?.stopped ? plugin.recall : null
  const toggle = async (next: boolean, acceptRecall?: string) => {
    setBusy('toggle')
    try {
      await window.kettu.nativePlugins.setEnabled(plugin.id, next, acceptRecall)
    } catch (err) {
      toast(t('marketplace:nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const status = attention ? (
    <RowStatus tone="warn">{attention.meta.marker}</RowStatus>
  ) : installing ? (
    <RowStatus tone="info">
      {plugin.installProgress?.stage === 'verifying'
        ? t('marketplace:nativePlugins.verifying')
        : `${plugin.installProgress?.percent ?? 0}%`}
    </RowStatus>
  ) : isOff ? (
    <RowStatus tone="off">{t('marketplace:installedView.off')}</RowStatus>
  ) : hasUpdate ? (
    <RowStatus tone="update">
      {plugin.updateDeferred
        ? t('marketplace:updates.afterDisconnectShort')
        : t('marketplace:v5.installed.updateAvailable')}
    </RowStatus>
  ) : (
    <RowStatus tone="ok">{plugin.runDetail || t('marketplace:v5.installed.ok')}</RowStatus>
  )

  const step = attention ? (
    attention.meta.action
  ) : installing ? null : hasUpdate && !plugin.updateDeferred ? (
    <Button size="sm" variant="ghost" onClick={open}>
      {t('marketplace:v5.installed.steps.reviewUpdate')}
    </Button>
  ) : null

  return (
    <InstalledRow
      item={{
        kind: 'plugin',
        name: texts.title,
        publisher: plugin.manifest.publisher,
        verified: plugin.manifest.official,
        description: does,
        version: plugin.installedVersion ?? plugin.manifest.version,
      }}
      onOpen={open}
      off={isOff}
      tile={<NativePluginIcon id={plugin.id} size="row" />}
      name={texts.title}
      author={plugin.manifest.publisher}
      middle={<span className="mk5-mid">{does}</span>}
      status={status}
      step={step}
      end={
        plugin.id !== PROTOCOL_BRIDGE_PLUGIN_ID ? (
          <>
            <SettingSwitch
              label={t('marketplace:listing.switch', { name: texts.title })}
              checked={plugin.enabled}
              disabled={busy !== null || plugin.installState !== 'installed'}
              onChange={(next) => {
                if (next && recalled) setAsking(true)
                else void toggle(next)
              }}
            />
            {recalled && (
              <TurnOnRecalledDialog
                name={texts.title}
                recall={recalled}
                open={asking}
                onOpenChange={setAsking}
                action={() => toggle(true, recalled.id)}
              />
            )}
          </>
        ) : (
          <NoSwitch />
        )
      }
    />
  )
}

/** The way to the setting a server waits for. */
function WaitingStep({ waiting }: { waiting: NonNullable<ReturnType<typeof waitingSecrets>> }) {
  const { t } = useTranslation('marketplace')
  return (
    <Button
      size="sm"
      variant="primary"
      onClick={() => openPluginSetting(waiting.plugin.id, waiting.settings[0]!.key)}
    >
      {t('v5.installed.steps.openSettings')}
    </Button>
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
  const waiting = useWaitingSecrets(server)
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

  const toolCount = check?.state === 'connected' ? check.tools : null
  const account = conn?.state === 'connected' ? conn.account : null

  const status = attention ? (
    <RowStatus tone="warn">{attention.meta.marker}</RowStatus>
  ) : waiting ? (
    <RowStatus tone="warn">
      {t('redesign.installed.waitingFor', { what: missingWords(waiting.settings) })}
    </RowStatus>
  ) : !server.on ? (
    <RowStatus tone="off">{t('installedView.off')}</RowStatus>
  ) : nextVer ? (
    <RowStatus tone="update">{t('v5.installed.updateTo', { version: nextVer })}</RowStatus>
  ) : check?.state === 'checking' ? (
    <RowStatus tone="info">{t('mcp.state.checking')}</RowStatus>
  ) : account ? (
    <RowStatus tone="ok">{t('v5.installed.connectedAs', { account })}</RowStatus>
  ) : toolCount !== null ? (
    <RowStatus tone="ok">{t('installedView.connectedTools', { count: toolCount })}</RowStatus>
  ) : (
    <RowStatus tone="ok">{t('redesign.installed.ready')}</RowStatus>
  )

  const step = attention ? (
    attention.meta.action
  ) : waiting ? (
    <WaitingStep waiting={waiting} />
  ) : nextVer ? (
    <Button
      size="sm"
      variant="ghost"
      loading={updatingMcp}
      disabled={offline}
      onClick={() => void handleUpdateMcp()}
    >
      {t('v5.installed.steps.update')}
    </Button>
  ) : null

  return (
    <InstalledRow
      item={{
        kind: 'mcp',
        name: server.title,
        publisher: listing.publisher,
        verified: listing.official,
      }}
      onOpen={open}
      off={!server.on}
      tile={<ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />}
      name={server.title}
      author={listing.publisher}
      middle={<WhoCanUse agents={server.agents} />}
      status={status}
      step={step}
      end={
        <SettingSwitch
          label={t('listing.switch', { name: server.title })}
          checked={server.on}
          disabled={pluginOff || offline}
          onChange={(on) => void setServerOn(scope, server.id, on)}
        />
      }
    />
  )
}

function InstalledWorkflowRow({
  entry,
  attention,
  offline,
}: {
  entry: WireWorkflowEntry
  attention?: NeedsYouCandidate<AttentionMeta>
  offline: boolean
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { name } = useInstalledText().workflow(entry)
  const state = workflowState(entry)
  const origin = listingOrigin(entry)
  const next = useNewWorkflowVersion(entry)
  const open = () =>
    openMarketplace({
      item: itemKey({ kind: 'workflow', id: entry.id }),
      tab: 'installed',
      subtab: 'workflows',
    })

  const isOff = entry.enabled === false
  const steps = entry.workflow?.steps ?? []
  const waits = steps.filter((step) => waitsForYou(step)).length
  const publisher = origin
    ? formatPublisherLabel(origin.handle, origin.official === true)
    : entry.source === 'github'
      ? 'GitHub'
      : t('skill.source.local')

  const status = attention ? (
    <RowStatus tone="warn">{attention.meta.marker}</RowStatus>
  ) : isOff ? (
    <RowStatus tone="off">{t('installedView.off')}</RowStatus>
  ) : state === 'ready' && next ? (
    <RowStatus tone="update">
      {next.version
        ? t('v5.installed.updateTo', { version: next.version })
        : t('workflow.version.waiting')}
    </RowStatus>
  ) : (
    <RowStatus tone="ok">
      {origin?.version
        ? t('v5.installed.approvedVersion', { version: origin.version })
        : t('v5.installed.approved')}
    </RowStatus>
  )

  const step = attention ? (
    attention.meta.action
  ) : state === 'ready' && next ? (
    <Button
      size="sm"
      variant="ghost"
      disabled={offline}
      onClick={() => void reviewWorkflowVersion(scope, entry, name)}
    >
      {t('workflow.version.approveNew')}
    </Button>
  ) : null

  const does =
    steps.length > 0
      ? waits > 0
        ? t('v5.installed.flowWaits', { count: steps.length, waits })
        : t('installedView.workflowSteps', { count: steps.length })
      : t('redesign.installed.workflowMenu')

  return (
    <InstalledRow
      item={{
        kind: 'workflow',
        name,
        publisher,
        verified: origin?.official === true,
        description: does,
        version: origin?.version,
      }}
      onOpen={open}
      off={isOff}
      tile={<ItemTile subject={workflowSubject(entry)} />}
      name={name}
      author={publisher}
      middle={<span className="mk5-mid">{does}</span>}
      status={status}
      step={step}
      end={
        <SettingSwitch
          label={t('listing.switch', { name })}
          checked={!isOff}
          disabled={offline}
          onChange={(on) => void setWorkflowEnabled(scope, entry.id, on)}
        />
      }
    />
  )
}
