// Installed MCP server page: single-column Settings-style cards matching the redesign
// (Hero with state pill, Who can use it + D5 "Also in the terminal", Tools with per-tool blue
// switches, Account/Keys, Version + Uninstall), while keeping advanced diagnostics (calls, logs,
// run/project settings, endpoint editor, terminal sync management) reachable from the "..." menu.

import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import {
  ArrowReloadHorizontalIcon,
  CommandLineIcon,
  Copy01Icon,
  Key01Icon,
  MoreHorizontalIcon,
  RefreshIcon,
  Settings02Icon,
  SquareLock02Icon,
  TimeScheduleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/agents'
import { formatMcpCommand, splitCommand } from '@shared/mcp-command'
import { submitMcpServerEndpoint } from '@shared/mcp-server-edit'
import { authorLinks } from '@shared/listing-links'
import { listingIdOf } from '@shared/market-community'
import {
  specInputs,
  specRuns,
  type MarketServer,
  type McpSpec,
  type McpValue,
} from '@shared/marketplace'
import { MCP_TERMINAL_APPS, terminalApp } from '@shared/mcp-terminal'
import { changedCount, type McpCallRecord, type McpToolInfo } from '@shared/mcp-insight'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { TextField } from '@renderer/components/affect/text-field'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Dialog } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { copyOrTell } from '@renderer/lib/clipboard'
import { SetButton, SettingSwitch } from '@renderer/features/settings/controls'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { mediumAgo } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { setMarketplaceTab } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { changeServer, setServerAgents, setServerOn, updateCommunityServer } from './actions'
import { BundleUpdateButton } from './bundle-install'
import { checkInstalledMcpUpdate } from './detail-update-check'
import { KeysDialog, UninstallDialog } from './dialogs'
import {
  useAgentName,
  useChoosableAgents,
  useConnectFlow,
  useConnection,
  useMcpInsight,
  useMcpState,
  useMcpToolChanges,
} from './hooks'
import { isForChosenBots } from '@shared/bot-tools'
import { cleanItemCopy } from '@shared/marketplace-item'
import { formatCatalogPublisher } from '@shared/marketplace-discover'
import { linkFacts, listingLinks } from './item-page-facts'
import { InstalledStatePill, ItemFactsStrip } from './item-page-parts'
import { glideListRows } from './list-glide'
import { InstalledItemPart } from './item-parts'
import { VerifiedBadge } from './verified-badge'
import { McpConnectionStage } from './mcp-connection-stage'
import { WhoCanUseRow } from './bot-access'
import { McpSignIn } from './mcp-sign-in'
import { McpCallsTab, McpLogsTab, McpRunning } from './mcp-server-tabs'
import { TerminalManageDialog } from './mcp-terminal'
import { McpToolChangesBanner, McpToolChangesDialog } from './mcp-tool-changes'
import { asksFirst, oauthFlow, updateFor, type Listing } from './model'
import { McpProjectsChoice } from './projects-choice'
import { usePluginItemOff, useWaitingSecrets } from './plugin-hooks'
import { openPluginSetting } from './plugin-landing'
import { isPluginItem, missingWords } from './plugin-model'
import { FromPlugin } from './plugin-ui'
import { RunSettings } from './run-settings'
import { serverSubject } from './tile-art'
import { useInstalledLine } from './share-hooks'
import { SourceCopyLink } from './share-link'
import { ItemTile } from './tiles'

const INITIAL_TOOLS_SHOWN = 5
const RECENT_CALL_WINDOW_MS = 30 * 86_400_000

/** Kept exported for callers that still render compact header actions. */
export function McpInstalledHeaderActions({
  server,
  extra,
}: {
  server: MarketServer
  extra?: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const fromPlugin = isPluginItem(server.id) || server.source === 'plugin'
  const pluginOff = usePluginItemOff(server.id)
  return (
    <>
      {extra}
      {fromPlugin && <FromPlugin itemId={server.id} />}
      <SettingSwitch
        label={t('listing.switch', { name: server.title })}
        checked={server.on}
        disabled={pluginOff}
        onChange={(on) => void setServerOn(scope, server.id, on)}
      />
    </>
  )
}

/** Complete installed MCP server page (hero + cards + advanced dialogs). */
export function McpInstalledPage({
  server,
  listing,
  tile,
  publisherLabel,
  verified,
  extraAction,
  back,
}: {
  server: MarketServer
  listing: Listing
  tile?: ReactNode
  publisherLabel?: string | null
  verified?: boolean
  extraAction?: ReactNode
  back(): void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const catalogOff = useMarketplaceCatalogOffHere()
  const installedLine = useInstalledLine()
  const hostName = useHostName()
  const agentName = useAgentName()
  const allAgents = useChoosableAgents()
  const check = useMcpState(server)
  const connection = useConnection(server.id)
  const connectFlow = useConnectFlow(server.id)
  const insight = useMcpInsight(server)
  const changes = useMcpToolChanges(server.id)
  const keys = scope.useMarketplaceStore((s) => s.keys?.[server.id])
  const terminalRows = scope.useMarketplaceStore((s) => s.terminal)
  const loadTerminal = scope.useMarketplaceStore((s) => s.loadTerminal)
  const kettuListingId = server.source === 'kettu' ? listingIdOf(server.id) : null
  const communityStanding = scope.useMarketplaceStore((s) =>
    kettuListingId ? s.communityInstalled?.standings[kettuListingId] : undefined,
  )
  const communityListingPage = scope.useMarketplaceStore((s) =>
    kettuListingId ? s.communityListings[kettuListingId]?.listing : undefined,
  )
  const fromPlugin = isPluginItem(server.id) || server.source === 'plugin'
  const pluginOff = usePluginItemOff(server.id)
  const waiting = useWaitingSecrets(server)
  const locale = currentLocale()

  const [reviewingTools, setReviewingTools] = useState(false)
  const [showAllTools, setShowAllTools] = useState(false)
  const [toolFilterQuery, setToolFilterQuery] = useState('')
  const [keysOpen, setKeysOpen] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [terminalOpen, setTerminalOpen] = useState(false)
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [updatingServer, setUpdatingServer] = useState(false)
  const [modal, setModal] = useState<'calls' | 'logs' | 'settings' | null>(null)
  const [lastCall, setLastCall] = useState<McpCallRecord | null>(null)

  useEffect(() => {
    void loadTerminal()
  }, [loadTerminal])

  useEffect(() => {
    let live = true
    scope
      .request('market.mcpCalls', {
        serverId: server.id,
        failed: false,
        since: Date.now() - RECENT_CALL_WINDOW_MS,
      })
      .then((res) => {
        if (!live) return
        setLastCall(res.calls[0] ?? null)
      })
      .catch(() => {
        if (live) setLastCall(null)
      })
    return () => {
      live = false
    }
  }, [scope, server.id])

  const inputs = specInputs(server.spec)
  const hasOAuth = Boolean(oauthFlow(server.spec))
  const needsSignIn =
    server.on &&
    (check?.state === 'needs-sign-in' ||
      (hasOAuth && Boolean(connection) && connection!.state !== 'connected'))
  const signInExpired = connection?.state === 'needs-reconnect'
  const hasError = server.on && !waiting && check?.state === 'error'
  const changeCount = changedCount(changes)

  const statePill: { label: string; tone?: 'ok' | 'warn' | 'bad' | 'info' } = (() => {
    if (!server.on) return { label: t('marketplace:installed.off') }
    if (waiting) {
      return {
        label: t('marketplace:redesign.installed.waitingFor', {
          what: missingWords(waiting.settings),
        }),
        tone: 'warn',
      }
    }
    if (hasError) return { label: t('marketplace:redesign.installed.connError'), tone: 'bad' }
    if (needsSignIn) {
      return {
        label: t(
          signInExpired
            ? 'marketplace:redesign.installed.signInExpired'
            : 'marketplace:redesign.installed.needsSignIn',
        ),
        tone: 'warn',
      }
    }
    if (changes) {
      return {
        label: t('marketplace:redesign.installed.toolsChanged', {
          count: Math.max(changeCount, 1),
        }),
        tone: 'warn',
      }
    }
    if (check?.state === 'checking') {
      return { label: t('marketplace:mcp.state.checking'), tone: 'info' }
    }
    if (check?.state === 'connected') {
      return { label: t('marketplace:redesign.installed.ready'), tone: 'ok' }
    }
    return { label: t('marketplace:redesign.installed.ready'), tone: 'ok' }
  })()

  const lastUsedText = useMemo(() => {
    if (!lastCall) return null
    const when = mediumAgo(lastCall.at)
    if (lastCall.agentId) {
      return t('marketplace:redesign.mcpPage.lastUsedBy', {
        when,
        agent: agentName(lastCall.agentId),
      })
    }
    return t('marketplace:redesign.mcpPage.lastUsed', { when })
  }, [lastCall, agentName, t])

  const activeTerminalNames = useMemo(() => {
    const names = (terminalRows ?? [])
      .filter((row) => row.on)
      .map((row) => {
        const app = terminalApp(row.target)
        return app ? MCP_TERMINAL_APPS[app] : agentName(row.target as AgentId)
      })
    return [...new Set(names)]
  }, [terminalRows, agentName])

  const hasTerminalTakeover = activeTerminalNames.length > 0
  const terminalListLabel =
    activeTerminalNames.length > 0
      ? new Intl.ListFormat(locale, { type: 'conjunction' }).format(activeTerminalNames)
      : ''
  const alsoInTerminalChecked = hasTerminalTakeover && server.terminal !== false

  const chosen = isForChosenBots(server)
  const toggleAllAgents = (checked: boolean) => {
    if (checked) {
      void setServerAgents(scope, server.id, 'all')
    } else {
      const ids = allAgents.map((agent) => agent.id)
      void setServerAgents(scope, server.id, ids)
    }
  }

  const toggleSingleAgent = (agentId: AgentId) => {
    const current = server.agents === 'all' ? allAgents.map((a) => a.id) : server.agents
    const next = current.includes(agentId)
      ? current.filter((id) => id !== agentId)
      : [...current, agentId]
    void setServerAgents(scope, server.id, next)
  }

  const toggleAlsoInTerminal = (next: boolean) => {
    if (!hasTerminalTakeover) {
      if (next) {
        if (server.terminal === false) {
          void changeServer(scope, server.id, (current) => ({ ...current, terminal: true })).then(
            (result) => {
              if (result.ok) setTerminalOpen(true)
            },
          )
        } else {
          setTerminalOpen(true)
        }
      }
      return
    }
    void changeServer(scope, server.id, (current) => ({
      ...current,
      terminal: next,
    }))
  }

  const tools = insight?.tools ?? null
  const enabledToolsCount = tools ? tools.filter((tool) => !tool.off && !tool.held).length : 0
  const toolNeedle = toolFilterQuery.trim().toLowerCase()
  const filteredTools = useMemo(() => {
    if (!tools) return []
    if (!toolNeedle) return tools
    return tools.filter(
      (tool) =>
        tool.name.toLowerCase().includes(toolNeedle) ||
        tool.summary.toLowerCase().includes(toolNeedle),
    )
  }, [tools, toolNeedle])
  const visibleTools =
    showAllTools || toolNeedle ? filteredTools : filteredTools.slice(0, INITIAL_TOOLS_SHOWN)
  const hiddenToolsCount = Math.max(0, filteredTools.length - visibleTools.length)

  const toggleTool = (tool: McpToolInfo, on: boolean) => {
    void changeServer(scope, server.id, (current) => {
      const off = new Set(current.toolsOff ?? [])
      if (on) off.delete(tool.name)
      else off.add(tool.name)
      const rest = { ...current }
      delete rest.toolsOff
      return off.size > 0 ? { ...rest, toolsOff: [...off] } : rest
    })
  }

  const checkConnection = () =>
    void scope
      .request('market.checkMcp', { serverId: server.id })
      .catch(() => toast(t('marketplace:mcp.checkFailed'), undefined, { tone: 'warning' }))

  const handleCheckUpdates = async () => {
    if (checkingUpdates) return
    setCheckingUpdates(true)
    try {
      await checkInstalledMcpUpdate({ scope, server, cloudOff: catalogOff })
    } finally {
      setCheckingUpdates(false)
    }
  }

  const inlineUpdateVersion =
    !extraAction && kettuListingId && !catalogOff
      ? updateFor(communityStanding, server.version)
      : null

  const applyInlineCommunityUpdate = async () => {
    if (!kettuListingId || updatingServer) return
    setUpdatingServer(true)
    try {
      const page =
        communityListingPage?.state === 'listed'
          ? communityListingPage
          : await scope.request('market.communityListing', { id: kettuListingId })
      if (page.state === 'listed' && page.server) {
        if (asksFirst(page.server.spec)) {
          setKeysOpen(true)
        }
        await updateCommunityServer(scope, server, page.server)
      }
    } finally {
      setUpdatingServer(false)
    }
  }

  const inlineUpdateAction = (() => {
    if (extraAction) return extraAction
    if (!inlineUpdateVersion) return undefined
    if (
      communityListingPage?.state === 'listed' &&
      !communityListingPage.server &&
      communityListingPage.bundle
    ) {
      return <BundleUpdateButton kept={server} version={inlineUpdateVersion} />
    }
    return (
      <Button
        size="lg"
        variant="primary"
        className="mx-hero-cta"
        loading={updatingServer}
        onClick={() => void applyInlineCommunityUpdate()}
      >
        {t('marketplace:community.update', { version: inlineUpdateVersion })}
      </Button>
    )
  })()

  const moreItems = [
    ...(!fromPlugin
      ? [
          {
            label: checkingUpdates
              ? t('marketplace:updates.checking')
              : t('marketplace:updates.check'),
            icon: ArrowReloadHorizontalIcon,
            disabled: checkingUpdates,
            onSelect: () => void handleCheckUpdates(),
          },
        ]
      : []),
    {
      label: t('marketplace:mcp.check'),
      icon: RefreshIcon,
      onSelect: checkConnection,
    },
    {
      label: t('marketplace:mcp.tabs.calls'),
      icon: TimeScheduleIcon,
      onSelect: () => setModal('calls'),
    },
    ...(server.spec.type === 'stdio'
      ? [
          {
            label: t('marketplace:mcp.tabs.logs'),
            icon: CommandLineIcon,
            onSelect: () => setModal('logs'),
          },
        ]
      : []),
    {
      label: t('marketplace:redesign.mcpPage.advancedSettings'),
      icon: Settings02Icon,
      onSelect: () => setModal('settings'),
    },
    ...(inputs.length > 0
      ? [
          {
            label: t('marketplace:redesign.mcpPage.changeKeys'),
            icon: Key01Icon,
            onSelect: () => setKeysOpen(true),
          },
        ]
      : []),
    {
      label: t('marketplace:redesign.item.copyEndpoint'),
      icon: Copy01Icon,
      divider: true,
      onSelect: () => {
        void copyOrTell(specRuns(server.spec), () => {
          toast(t('marketplace:connect.copied'), undefined, { tone: 'success' })
        })
      },
    },
  ]

  const sourceLine =
    server.source === 'registry'
      ? t('marketplace:redesign.mcpPage.fromRegistry')
      : server.source === 'kettu'
        ? t('marketplace:redesign.mcpPage.fromKettu')
        : server.source === 'plugin'
          ? t('marketplace:plugin.from.source')
          : t('marketplace:listing.manual')

  const effectivePublisher =
    publisherLabel ?? (formatCatalogPublisher(listing.publisher, listing.id) || listing.publisher)
  const effectiveVerified = verified ?? listing.official
  const computerName = hostName(scope.hostId)
  const showProminentOAuth = hasOAuth && (Boolean(connectFlow) || connection?.state !== 'connected')
  const showAccountCard = (hasOAuth && !showProminentOAuth) || inputs.length > 0

  const heroPillLabel =
    hasOAuth && connection?.state === 'connected' && connection.account && server.on && !hasError
      ? t('marketplace:itemPage.state.signedInAs', { account: connection.account })
      : statePill.label
  const heroPillTone: 'ok' | 'warn' | 'bad' | 'off' = !server.on
    ? 'off'
    : statePill.tone === 'bad'
      ? 'bad'
      : statePill.tone === 'warn'
        ? 'warn'
        : 'ok'
  const cleanDesc = cleanItemCopy(listing.description)
  const links =
    communityListingPage?.state === 'listed'
      ? listingLinks(communityListingPage.listing)
      : authorLinks({ homepage: listing.website, repository: listing.repository })

  const listedUpdate =
    kettuListingId && !catalogOff ? updateFor(communityStanding, server.version) : null
  const installedNote = listedUpdate ? installedLine(server.version, listedUpdate) : null

  const icon = tile ?? <ItemTile subject={serverSubject(listing)} size="big" />
  const actions = (
    <>
      {inlineUpdateAction}
      {needsSignIn && !hasOAuth && <McpSignIn server={server} />}
      {waiting && (
        <Button
          size={inlineUpdateAction ? 'md' : 'lg'}
          variant={inlineUpdateAction ? 'secondary' : 'primary'}
          className={inlineUpdateAction ? undefined : 'mx-hero-cta'}
          onClick={() => openPluginSetting(waiting.plugin.id, waiting.settings[0]!.key)}
        >
          {t('marketplace:v5.installed.steps.openSettings')}
        </Button>
      )}
      {!waiting && !needsSignIn && changes && (
        <Button
          size={inlineUpdateAction ? 'md' : 'lg'}
          variant={inlineUpdateAction ? 'secondary' : 'primary'}
          className={inlineUpdateAction ? undefined : 'mx-hero-cta'}
          onClick={() => setReviewingTools(true)}
        >
          {t('marketplace:mcp.review')}
        </Button>
      )}
      {!needsSignIn && !changes && hasError && (
        <Button
          size={inlineUpdateAction ? 'md' : 'lg'}
          variant={inlineUpdateAction ? 'secondary' : 'primary'}
          className={inlineUpdateAction ? undefined : 'mx-hero-cta'}
          onClick={checkConnection}
        >
          {t('common:actions.retry')}
        </Button>
      )}
      <InstalledStatePill label={heroPillLabel} tone={heroPillTone} />
      <SettingSwitch
        label={t('marketplace:listing.switch', { name: server.title })}
        checked={server.on}
        disabled={pluginOff}
        onChange={(on) => void setServerOn(scope, server.id, on)}
      />
      <SourceCopyLink listingId={kettuListingId} size="sm" />
      <Dropdown
        align="end"
        items={moreItems}
        trigger={({ open, toggle }) => (
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon icon={MoreHorizontalIcon} size={16} />}
            aria-label={t('marketplace:listing.more', { name: server.title })}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={toggle}
          />
        )}
      />
    </>
  )

  return (
    <div className="mx-installed-page">
      <InstalledItemPart
        place="page"
        kind="mcp"
        kindName={t('marketplace:kind.mcp')}
        name={server.title}
        publisher={effectivePublisher}
        verified={effectiveVerified}
        description={cleanDesc}
        note={lastUsedText}
        on={server.on}
        status={heroPillLabel}
        tone={heroPillTone === 'bad' ? 'warn' : heroPillTone}
        parts={{ icon, about: fromPlugin && <FromPlugin itemId={server.id} />, actions }}
      >
        <header className="mx-hero">
          {icon}
          <div className="mx-hero__text">
            <h1>{server.title}</h1>
            <div className="mx-hero__by">
              {effectivePublisher && (
                <span className="mx-hero__pub">
                  {effectivePublisher}
                  {effectiveVerified && <VerifiedBadge />}
                </span>
              )}
              <span>{t('marketplace:kind.mcp')}</span>
              {fromPlugin && <FromPlugin itemId={server.id} />}
            </div>
            {cleanDesc && <p className="mx-hero__desc">{cleanDesc}</p>}
            {installedNote && (
              <div className="mx-hero__state" role="status">
                <span>{installedNote}</span>
              </div>
            )}
            {lastUsedText && (
              <div className="mx-hero__state">
                <span>{lastUsedText}</span>
              </div>
            )}
          </div>
          <div className="mx-hero__act">{actions}</div>
        </header>
      </InstalledItemPart>

      <ItemFactsStrip facts={linkFacts(links, t)} />

      <section className="mx-group">
        <h3>{t('marketplace:redesign.mcpPage.whoCanUse')}</h3>
        <div ref={glideListRows} className="mx-list">
          <WhoCanUseRow server={server} />
          {!chosen && (
            <div className="mx-row" data-plain="">
              <div className="mx-row__text">
                <b>{t('marketplace:redesign.mcpPage.allAgents')}</b>
                <small>{t('marketplace:redesign.mcpPage.allAgentsDesc')}</small>
              </div>
              <div className="mx-row__end">
                <SettingSwitch
                  label={t('marketplace:redesign.mcpPage.allAgents')}
                  checked={server.agents === 'all'}
                  onChange={toggleAllAgents}
                />
              </div>
            </div>
          )}

          {server.agents !== 'all' && !chosen && allAgents.length > 0 && (
            <div className="mx-row mx-row--agents" data-plain="">
              <div className="mx-agents">
                {allAgents.map((agent) => {
                  const selected = server.agents.includes(agent.id)
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      className="mx-agent"
                      aria-pressed={selected}
                      data-off={!selected ? '' : undefined}
                      onClick={() => toggleSingleAgent(agent.id)}
                    >
                      <AgentMark agent={agent.id} size={14} hostId={scope.hostId} dot={null} />
                      <span>{agentName(agent.id)}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          <div className="mx-row" data-plain="">
            <div className="mx-row__text">
              <b>{t('marketplace:redesign.mcpPage.alsoInTerminal')}</b>
              <small>
                {hasTerminalTakeover
                  ? t('marketplace:redesign.mcpPage.alsoInTerminalActive', {
                      agents: terminalListLabel,
                    })
                  : t('marketplace:redesign.mcpPage.alsoInTerminalSetup')}
                {' · '}
                <button
                  type="button"
                  className="mx-inline-link"
                  onClick={() => setTerminalOpen(true)}
                >
                  {t('marketplace:redesign.mcpPage.manageTerminals')}
                </button>
              </small>
            </div>
            <div className="mx-row__end">
              <SettingSwitch
                label={t('marketplace:redesign.mcpPage.alsoInTerminal')}
                checked={alsoInTerminalChecked}
                onChange={toggleAlsoInTerminal}
              />
            </div>
          </div>
        </div>
      </section>

      {showProminentOAuth && (
        <section className="mx-group">
          <h3>{t('marketplace:redesign.mcpPage.account')}</h3>
          <McpConnectionStage server={server} />
        </section>
      )}

      <section className="mx-group">
        <h3>
          {t('marketplace:mcp.tabs.tools')}
          {tools && (
            <small>
              {t('marketplace:redesign.mcpPage.toolsRatio', {
                on: enabledToolsCount,
                total: tools.length,
              })}
            </small>
          )}
        </h3>
        <div ref={glideListRows} className="mx-list">
          {changes && (
            <div className="mx-row mx-row--banner" data-plain="">
              <McpToolChangesBanner changes={changes} review={() => setReviewingTools(true)} />
            </div>
          )}
          {!tools ? (
            <div className="mx-row" data-plain="">
              <div className="mx-row__text">
                <b>{t('marketplace:redesign.mcpPage.toolsNotLoaded')}</b>
                <small>{t('marketplace:mcp.page.toolsUnknown')}</small>
              </div>
              <div className="mx-row__end">
                <Button size="sm" variant="secondary" onClick={checkConnection}>
                  {t('marketplace:mcp.check')}
                </Button>
              </div>
            </div>
          ) : tools.length === 0 ? (
            <div className="mx-row" data-plain="">
              <div className="mx-row__text">
                <small>{t('marketplace:mcp.page.noTools')}</small>
              </div>
            </div>
          ) : (
            <>
              {showAllTools && tools.length > INITIAL_TOOLS_SHOWN && (
                <div className="mx-row mx-row--search" data-plain="">
                  <input
                    type="search"
                    className="mx-tool-search"
                    value={toolFilterQuery}
                    placeholder={t('marketplace:mcp.page.searchTools')}
                    aria-label={t('marketplace:mcp.page.searchTools')}
                    onChange={(event) => setToolFilterQuery(event.target.value)}
                  />
                </div>
              )}
              {visibleTools.map((tool) => (
                <div
                  key={tool.name}
                  className="mx-row"
                  data-plain=""
                  data-dim={tool.off ? '' : undefined}
                >
                  <div className="mx-row__text">
                    <b className="mx-mono">{tool.name}</b>
                    {tool.summary && <small>{tool.summary}</small>}
                  </div>
                  <div className="mx-row__end">
                    {tool.held ? (
                      <span
                        className="k-mcp-tool-lock"
                        role="img"
                        aria-label={t('marketplace:mcp.page.heldLock')}
                        title={t('marketplace:mcp.page.heldLock')}
                      >
                        <Icon icon={SquareLock02Icon} size={16} />
                      </span>
                    ) : (
                      <SettingSwitch
                        label={t('marketplace:mcp.page.toolSwitch', { name: tool.name })}
                        checked={!tool.off}
                        onChange={(on) => toggleTool(tool, on)}
                      />
                    )}
                  </div>
                </div>
              ))}
              {(hiddenToolsCount > 0 || showAllTools) && tools.length > INITIAL_TOOLS_SHOWN && (
                <div className="mx-row mx-row--footer" data-plain="">
                  <button
                    type="button"
                    className="mx-inline-link"
                    onClick={() => {
                      setShowAllTools((prev) => !prev)
                      if (showAllTools) setToolFilterQuery('')
                    }}
                  >
                    {showAllTools
                      ? t('marketplace:redesign.mcpPage.showFewerTools')
                      : t('marketplace:redesign.mcpPage.showMoreTools', {
                          count: hiddenToolsCount,
                        })}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </section>

      {showAccountCard && (
        <section className="mx-group">
          <h3>{t('marketplace:redesign.mcpPage.account')}</h3>
          <div ref={glideListRows} className="mx-list">
            {hasOAuth && !showProminentOAuth && (
              <McpConnectionStage server={server} compactConnected />
            )}
            {inputs.length > 0 && (
              <div className="mx-row" data-plain="">
                <div className="mx-row__text">
                  <b>{t('marketplace:redesign.mcpPage.keysTitle')}</b>
                  <small>
                    {t('marketplace:redesign.mcpPage.keysCount', {
                      set: inputs.filter((input) => keys?.includes(input.name)).length,
                      total: inputs.length,
                    })}
                  </small>
                </div>
                <div className="mx-row__end">
                  <Button size="sm" variant="secondary" onClick={() => setKeysOpen(true)}>
                    {t('marketplace:redesign.mcpPage.changeKeys')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      <section className="mx-group">
        <div ref={glideListRows} className="mx-list">
          <div className="mx-row" data-plain="">
            <div className="mx-row__text">
              <b>
                {server.version
                  ? t('marketplace:redesign.mcpPage.versionLabel', { version: server.version })
                  : server.title}
              </b>
              <small>{sourceLine}</small>
            </div>
            <div className="mx-row__end">
              {server.source !== 'manual' && (
                <button
                  type="button"
                  className="mx-inline-link"
                  onClick={() => setMarketplaceTab('mcp')}
                >
                  {t('marketplace:redesign.mcpPage.viewInDiscover')}
                </button>
              )}
            </div>
          </div>

          <div className="mx-row" data-plain="">
            <div className="mx-row__text">
              {fromPlugin ? (
                <>
                  <b>{t('marketplace:mcp.managedByPlugin')}</b>
                  <small>{t('marketplace:redesign.mcpPage.managedByPluginDesc')}</small>
                </>
              ) : (
                <button
                  type="button"
                  className="mx-danger-row-btn"
                  onClick={() => setRemoveOpen(true)}
                >
                  <b>{t('marketplace:listing.uninstall')}</b>
                  <small>
                    {t('marketplace:redesign.mcpPage.uninstallDesc', { computer: computerName })}
                  </small>
                </button>
              )}
            </div>
            {fromPlugin && (
              <div className="mx-row__end">
                <FromPlugin itemId={server.id} />
              </div>
            )}
          </div>
        </div>
      </section>

      <McpToolChangesDialog
        server={server}
        changes={changes}
        open={reviewingTools}
        onOpenChange={setReviewingTools}
      />

      {inputs.length > 0 && (
        <KeysDialog server={server} open={keysOpen} onOpenChange={setKeysOpen} />
      )}

      {!fromPlugin && (
        <UninstallDialog
          server={server}
          open={removeOpen}
          onOpenChange={setRemoveOpen}
          onUninstalled={back}
        />
      )}

      <TerminalManageDialog open={terminalOpen} onOpenChange={setTerminalOpen} />

      <Dialog open={modal === 'calls'} onOpenChange={(open) => !open && setModal(null)}>
        <SettingsDialogContent className="mx-wide-dialog">
          <SettingsDialogHeader title={`${server.title} · ${t('marketplace:mcp.tabs.calls')}`} />
          <SettingsDialogBody>
            {modal === 'calls' && <McpCallsTab server={server} />}
          </SettingsDialogBody>
          <SettingsDialogFooter>
            <SetButton size="md" variant="primary" onClick={() => setModal(null)}>
              {t('marketplace:redesign.common.done')}
            </SetButton>
          </SettingsDialogFooter>
        </SettingsDialogContent>
      </Dialog>

      <Dialog open={modal === 'logs'} onOpenChange={(open) => !open && setModal(null)}>
        <SettingsDialogContent className="mx-wide-dialog">
          <SettingsDialogHeader title={`${server.title} · ${t('marketplace:mcp.tabs.logs')}`} />
          <SettingsDialogBody>
            {modal === 'logs' && (
              <div className="mx-modal-stack">
                {server.spec.type === 'stdio' && <McpRunning server={server} />}
                <McpLogsTab server={server} />
              </div>
            )}
          </SettingsDialogBody>
          <SettingsDialogFooter>
            <SetButton size="md" variant="primary" onClick={() => setModal(null)}>
              {t('marketplace:redesign.common.done')}
            </SetButton>
          </SettingsDialogFooter>
        </SettingsDialogContent>
      </Dialog>

      <Dialog open={modal === 'settings'} onOpenChange={(open) => !open && setModal(null)}>
        <SettingsDialogContent className="mx-wide-dialog">
          <SettingsDialogHeader
            title={`${server.title} · ${t('marketplace:redesign.mcpPage.advancedSettings')}`}
          />
          <SettingsDialogBody>
            {modal === 'settings' && (
              <div className="mx-modal-stack">
                <section className="k-mcp-server-card">
                  <h2>{t('marketplace:mcp.page.projects')}</h2>
                  <McpProjectsChoice server={server} />
                </section>
                <McpServerEndpointForm key={JSON.stringify(server.spec)} server={server} />
                <RunSettings server={server} />
              </div>
            )}
          </SettingsDialogBody>
          <SettingsDialogFooter>
            <SetButton size="md" variant="primary" onClick={() => setModal(null)}>
              {t('marketplace:redesign.common.done')}
            </SetButton>
          </SettingsDialogFooter>
        </SettingsDialogContent>
      </Dialog>
    </div>
  )
}

/** Compatibility wrapper for any callers still rendering body-only. */
export function McpServerPageBody({
  server,
  listing,
  back,
}: {
  server: MarketServer
  listing: Listing
  back(): void
}) {
  return <McpInstalledPage server={server} listing={listing} back={back} />
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim())
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function McpServerEndpointForm({ server }: { server: MarketServer }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { spec } = server
  const canEditHttp = spec.type === 'http' && server.source === 'manual'
  const initial = spec.type === 'stdio' ? formatMcpCommand(spec.command, spec.args) : spec.url
  const [text, setText] = useState(initial)
  const initialStaticHeaders =
    spec.type === 'http'
      ? spec.headers
          .filter((h): h is { name: string; value: string } => !('input' in h))
          .map((h) => ({ name: h.name, value: h.value }))
      : []
  const [headers, setHeaders] = useState<{ name: string; value: string }[]>(initialStaticHeaders)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  let replacement: McpSpec | null = null
  if (spec.type === 'stdio') {
    const words = splitCommand(text)
    if (words?.[0]) replacement = { ...spec, command: words[0], args: words.slice(1) }
  } else if (canEditHttp) {
    const trimmedUrl = text.trim()
    const cleanHeaders = headers
      .map((h) => ({ name: h.name.trim(), value: h.value }))
      .filter((h) => h.name !== '')
    const headersValid = cleanHeaders.every(
      (h) => /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(h.name) && !/[\r\n]/.test(h.value),
    )
    if (isHttpUrl(trimmedUrl) && headersValid) {
      const inputHeaders: McpValue[] = spec.headers.filter((h) => 'input' in h)
      replacement = {
        ...spec,
        url: trimmedUrl,
        headers: [...inputHeaders, ...cleanHeaders],
      }
    }
  } else {
    replacement = spec
  }

  const valid = replacement !== null
  const headersChanged =
    canEditHttp && JSON.stringify(headers) !== JSON.stringify(initialStaticHeaders)
  const changed = text !== initial || headersChanged

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!valid || !replacement || busy) return
    const next = replacement
    setBusy(true)
    try {
      await submitMcpServerEndpoint({
        persist: () =>
          changeServer(scope, server.id, (current) => ({
            ...current,
            spec: next,
          })),
        onCheck: () => {
          void scope.request('market.checkMcp', { serverId: server.id }).catch(() => {})
        },
        onSaved: () => {
          toast(t('mcp.save'), undefined, { tone: 'success' })
        },
        onError: setError,
        formatFailure: (message) => t('toast.changeFailed', { name: server.title, error: message }),
        missingError: t('toast.changeFailed', {
          name: server.title,
          error: t('listing.missingText'),
        }),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="k-mcp-server-card" onSubmit={(event) => void submit(event)}>
      <TextField
        label={t(spec.type === 'stdio' ? 'mcp.command' : 'mcp.address')}
        value={text}
        onChange={(event) => {
          setText(event.target.value)
          setError(null)
        }}
        spellCheck={false}
        readOnly={spec.type === 'http' && !canEditHttp}
      />
      {canEditHttp && (
        <div>
          <div className="k-mcp-section-head">
            <h2>{t('mcp.headers')}</h2>
            <Button
              size="sm"
              variant="ghost"
              type="button"
              onClick={() => {
                setHeaders((list) => [...list, { name: '', value: '' }])
                setError(null)
              }}
            >
              {t('mcp.addHeader')}
            </Button>
          </div>
          {headers.length > 0 && (
            <ul className="k-mcp-values">
              {headers.map((header, idx) => (
                <li key={idx}>
                  <input
                    type="text"
                    className="k-mkt-mono"
                    placeholder={t('mcp.headerNamePlaceholder')}
                    value={header.name}
                    onChange={(e) => {
                      setHeaders((list) =>
                        list.map((item, i) =>
                          i === idx ? { ...item, name: e.target.value } : item,
                        ),
                      )
                      setError(null)
                    }}
                  />
                  <input
                    type="text"
                    className="k-mkt-mono"
                    placeholder={t('mcp.headerValuePlaceholder')}
                    value={header.value}
                    onChange={(e) => {
                      setHeaders((list) =>
                        list.map((item, i) =>
                          i === idx ? { ...item, value: e.target.value } : item,
                        ),
                      )
                      setError(null)
                    }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    type="button"
                    onClick={() => {
                      setHeaders((list) => list.filter((_, i) => i !== idx))
                      setError(null)
                    }}
                  >
                    {t('mcp.removeHeader')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="k-mkt-error" data-selectable="">
          {error}
        </p>
      )}
      <div className="k-mcp-settings-actions">
        <Button size="sm" type="submit" disabled={!valid || !changed || busy} loading={busy}>
          {t('mcp.save')}
        </Button>
      </div>
    </form>
  )
}
