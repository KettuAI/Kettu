// Installed › MCP 单一控制中心（B-3），严格对标高保真 05-installed-mcp.html：
// 三段单列平铺：
// 1. Your servers（Kettu 内置 MCP 置顶第一行 + 所有托管 MCP 服务器）
// 2. Found elsewhere（外部配置发现与一键导入）
// 3. Terminal & apps（终端 CLI 与外部应用同步）
// 行尾槽位严格固定对齐（#4043）：[条件操作] -> [Agent 标志组] -> [开关] -> [>]

import { useEffect, useState } from 'react'
import {
  ArrowRight01Icon,
  MoreHorizontalIcon,
  PlugSocketIcon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isBuiltinToolDisabled, type KettuBuiltinGroup } from '@shared/kettu-builtin'
import type { McpCheck, McpDiscoveryRow } from '@shared/mcp-discovery'
import { tokensOf } from '@shared/mcp-insight'
import type { MarketServer, McpSpec } from '@shared/marketplace'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BrandIcon } from '@renderer/components/brand'
import { toast } from '@renderer/components/ui/toast'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { tokens } from '@renderer/lib/format'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { changeServer, setServerOn } from './actions'
import { ConnectButton } from './connect'
import {
  useAgentName,
  useChoosableAgents,
  useKeptServers,
  useKettuSwitches,
  useMcpState,
  useMcpToolChanges,
  useTransportName,
} from './hooks'
import { McpFileErrors, McpImportDialog } from './mcp-review'
import { TerminalGroup } from './mcp-terminal'
import { McpToolChangesDialog, McpToolChangesTag } from './mcp-tool-changes'
import { keptItemKey, matchesText, type Listing } from './model'
import { usePluginItemOff } from './plugin-hooks'
import { isPluginItem } from './plugin-model'
import { FromPlugin } from './plugin-ui'
import { KETTU_ITEM } from './published-keys'
import { QuietNote, SkeletonRows } from './rows'
import { onSignInRequest, signInRequested, takeSignInRequest } from './sign-in-request'
import { serverSubject } from './tile-art'
import { ItemTile } from './tiles'

function hostname(spec: McpSpec): string {
  if (spec.type !== 'http') return ''
  return URL.parse(spec.url)?.hostname ?? ''
}

export function McpState({ server, check }: { server: MarketServer; check?: McpCheck }) {
  const { t } = useTranslation('marketplace')
  const state = check?.state ?? 'idle'
  const label =
    check?.state === 'error'
      ? t(`mcp.reason.${check.reason}`, {
          command: server.spec.type === 'stdio' ? server.spec.command : '',
          detail: check.detail ? ': ' + check.detail : '',
          name: check.detail,
          seconds: check.seconds,
          step: t(`mcp.step.${check.step ?? 'initialize'}`),
          status: check.status,
          host: hostname(server.spec),
        })
      : t(`mcp.state.${check?.state ?? 'idle'}`)
  return (
    <span
      className="k-mcp-state"
      data-state={state}
      role={state === 'checking' ? 'status' : undefined}
      title={label}
    >
      {state === 'checking' ? (
        <TurnDots phase="working" />
      ) : (
        <span aria-hidden className="k-mcp-state-dot" />
      )}
      <span>{label}</span>
    </span>
  )
}

export function McpCheckButton({
  server,
  again,
  pending,
}: {
  server: MarketServer
  again?: boolean
  pending?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const { request } = useHostScope()
  return (
    <Button
      size="sm"
      variant="secondary"
      disabled={pending}
      onClick={() =>
        void request('market.checkMcp', { serverId: server.id }).catch(() =>
          toast(t('mcp.checkFailed'), undefined, { tone: 'warning' }),
        )
      }
    >
      {t(again ? 'mcp.checkAgain' : 'mcp.check')}
    </Button>
  )
}

export function McpSignIn({
  server,
  label,
  variant = 'secondary',
}: {
  server: MarketServer
  label?: string
  variant?: 'primary' | 'secondary'
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [busy, setBusy] = useState(false)
  const remote = server.spec.type === 'http'
  const oauth = server.spec.type === 'http' && server.spec.oauth !== undefined
  const url = server.spec.type === 'http' ? server.spec.url : ''
  const findOAuth = async (): Promise<boolean> => {
    try {
      const { oauth } = await scope.request('market.detectSignIn', { url, headers: [] })
      if (!oauth) {
        toast(t('mcp.agentSignIn'), undefined, { tone: 'warning' })
        return false
      }
      return (
        await changeServer(scope, server.id, (current) =>
          current.spec.type === 'http' ? { ...current, spec: { ...current.spec, oauth } } : current,
        )
      ).ok
    } catch {
      toast(t('mcp.signInFailed'), undefined, { tone: 'warning' })
      return false
    }
  }
  const detect = async () => {
    setBusy(true)
    await findOAuth()
    setBusy(false)
  }
  useEffect(() => {
    if (!remote || oauth) return
    const run = () =>
      void findOAuth().then((found) => {
        if (!found) takeSignInRequest(scope.hostId, server.id)
      })
    if (signInRequested(scope.hostId, server.id)) run()
    return onSignInRequest(scope.hostId, server.id, run)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remote, oauth, scope.hostId, server.id])
  if (!remote) return null
  if (oauth) {
    return (
      <ConnectButton
        server={server}
        kept={server}
        label={label ?? t('mcp.signIn')}
        variant={variant}
      />
    )
  }
  return (
    <Button size="sm" variant={variant} loading={busy} onClick={() => void detect()}>
      {label ?? t('mcp.signIn')}
    </Button>
  )
}

const EMPTY_DISABLED_GROUPS: readonly KettuBuiltinGroup[] = []
const EMPTY_DISABLED_TOOLS: readonly string[] = []

/** Kettu 内置 MCP 置顶第一行（严格对齐行尾四槽位）。 */
function KettuBuiltinRow() {
  const { t } = useTranslation('marketplace')
  const tokenUnit = useTokenUnit()
  const { useMcpStore, useSettingsStore } = useHostScope()
  const status = useMcpStore((s) => s.status)
  const retry = useMcpStore((s) => s.retry)
  const disabledGroups = useSettingsStore(
    (s) => s.settings.mcp.kettu.disabledGroups ?? EMPTY_DISABLED_GROUPS,
  )
  const disabledTools = useSettingsStore(
    (s) => s.settings.mcp.kettu.disabledTools ?? EMPTY_DISABLED_TOOLS,
  )
  const [retrying, setRetrying] = useState(false)
  const server = status?.servers.find((s) => s.builtIn) ?? null
  const { agents, off } = useKettuSwitches()
  const agentName = useAgentName()
  const enabledAgents = agents.filter((agent) => !off.includes(agent.id))
  const open = () => openMarketplace({ item: KETTU_ITEM, tab: 'installed' })

  if (!server) return null
  const filter = { disabledGroups, disabledTools }
  const manageable = server.tools.filter((tool) => !tool.locked && tool.group !== 'plugins')
  let onCount = 0
  let savedBytes = 0
  for (const tool of manageable) {
    if (isBuiltinToolDisabled(filter, tool.group, tool.name)) {
      savedBytes += tool.bytes ?? 600
    } else {
      onCount++
    }
  }
  const trimmed = onCount < manageable.length
  const savedTokens = tokensOf(savedBytes)
  return (
    <div className="k-v2-mgmt-row">
      <BrandIcon size={40} icon="kettu" className="k-mkt-kettu-tile" />
      <button type="button" className="k-v2-mgmt-row__main" onClick={open}>
        <span className="k-v2-mgmt-row__top">
          <span className="k-v2-mgmt-row__title">{server.title}</span>
          <span className="k-v2-tag" data-tone="accent">
            {t('kettu.builtIn')}
          </span>
          {trimmed && savedTokens > 0 && (
            <span className="k-v2-tag" data-tone="success">
              {t('builtin.savedTokens', { tokens: tokens(savedTokens, tokenUnit) })}
            </span>
          )}
        </span>
        <span className="k-v2-mgmt-row__facts">
          <span className="k-mcp-state" data-state={server.running ? 'connected' : 'error'}>
            <span aria-hidden className="k-mcp-state-dot" />
            <span>{server.running ? t('kettu.running') : t('kettu.notRunning')}</span>
          </span>
          <span>
            {trimmed
              ? t('builtin.enabledOfTotal', { on: onCount, total: manageable.length })
              : t('kettu.tools', { count: manageable.length })}
          </span>
          <span>{t('builtin.facts.builtInto')}</span>
        </span>
      </button>
      <div className="k-v2-mgmt-end">
        <div className="k-v2-slot-act">
          {!server.running && (
            <Button
              size="sm"
              variant="secondary"
              loading={retrying}
              icon={<Icon icon={RefreshIcon} size={13} />}
              onClick={() => {
                setRetrying(true)
                void retry().finally(() => setRetrying(false))
              }}
            >
              {t('mcp.retry')}
            </Button>
          )}
        </div>
        <span className="k-v2-slot-agents">
          {enabledAgents.slice(0, 4).map((agent) => (
            <span key={agent.id} title={agentName(agent.id)}>
              <AgentMark agent={agent.id} size={16} dot={null} />
            </span>
          ))}
          {enabledAgents.length > 4 && <span>+{enabledAgents.length - 4}</span>}
        </span>
        {/* 内置 MCP 恒定常驻，在开关槽位保持固定宽度占位，确保全列垂直对齐 */}
        <span className="k-v2-slot-switch" aria-hidden />
        <span className="k-v2-slot-chev">
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('mcp.openNamed', { name: server.title })}
            onClick={open}
          >
            <Icon icon={ArrowRight01Icon} size={15} />
          </Button>
        </span>
      </div>
    </div>
  )
}

/** 单条托管 MCP 服务器管理行：行尾四槽位严格垂直对齐（#4043）。 */
function LibraryRow({ server, listing }: { server: MarketServer; listing: Listing }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const check = useMcpState(server)
  const transport = useTransportName(server.spec)
  const allAgents = useChoosableAgents()
  const agentName = useAgentName()
  const fromPlugin = isPluginItem(server.id)
  const pluginOff = usePluginItemOff(server.id)
  const agents = server.agents === 'all' ? allAgents.map(({ id }) => id) : server.agents
  const open = () => openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'installed' })
  const changes = useMcpToolChanges(server.id)
  const [reviewing, setReviewing] = useState(false)

  return (
    <>
      <div className="k-v2-mgmt-row" data-dim={!server.on ? '' : undefined}>
        <ItemTile subject={serverSubject({ ...listing, spec: server.spec })} />
        <button type="button" className="k-v2-mgmt-row__main" onClick={open}>
          <span className="k-v2-mgmt-row__top">
            <span className="k-v2-mgmt-row__title">{server.title}</span>
            {fromPlugin && <FromPlugin itemId={server.id} />}
            {changes && <McpToolChangesTag changes={changes} />}
          </span>
          <span className="k-v2-mgmt-row__facts">
            <McpState server={server} check={check} />
            <span>{transport}</span>
            {check?.state === 'connected' && (
              <span>{t('mcp.toolCount', { count: check.tools })}</span>
            )}
          </span>
        </button>
        {/* 严格固定顺序：[条件操作] -> [Agent标志组] -> [开关] -> [>] */}
        <div className="k-v2-mgmt-end">
          <div className="k-v2-slot-act">
            {check?.state === 'needs-sign-in' && <McpSignIn server={server} />}
            {check?.state === 'error' && <McpCheckButton server={server} />}
            {changes && (
              <Button size="sm" variant="secondary" onClick={() => setReviewing(true)}>
                {t('mcp.review')}
              </Button>
            )}
          </div>
          <span className="k-v2-slot-agents">
            {agents.slice(0, 4).map((id) => (
              <span key={id} title={agentName(id)}>
                <AgentMark agent={id} size={16} dot={null} />
              </span>
            ))}
            {agents.length > 4 && (
              <span title={agents.slice(4).map(agentName).join(', ')}>+{agents.length - 4}</span>
            )}
          </span>
          <span className="k-v2-slot-switch">
            <SettingSwitch
              label={t('listing.switch', { name: server.title })}
              checked={server.on}
              disabled={pluginOff}
              onChange={(on) => void setServerOn(scope, server.id, on)}
            />
          </span>
          <span className="k-v2-slot-chev">
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('mcp.openNamed', { name: server.title })}
              onClick={open}
            >
              <Icon icon={ArrowRight01Icon} size={15} />
            </Button>
          </span>
        </div>
      </div>
      <McpToolChangesDialog
        server={server}
        changes={changes}
        open={reviewing}
        onOpenChange={setReviewing}
      />
    </>
  )
}

function FoundRow({ row, review }: { row: McpDiscoveryRow; review(): void }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const agentName = useAgentName()
  const transport = useTransportName(row.spec)
  const sources = [
    ...new Set(
      row.sources.map((s) => (s.agentId ? agentName(s.agentId) : (s.app ?? t('mcp.project')))),
    ),
  ]
  const different = row.differentKeys.length > 0
  const differentCount = row.sources.length
  const hasKeys = row.sources.some(({ keys }) => keys.length > 0)
  return (
    <div className="k-v2-mgmt-row">
      <span className="k-mcp-found-icon">
        <Icon icon={PlugSocketIcon} size={19} />
      </span>
      <div className="k-v2-mgmt-row__main">
        <span className="k-v2-mgmt-row__top">
          <span className="k-v2-mgmt-row__title">{row.name}</span>
          {row.isNew && <span className="k-mcp-new-dot" aria-label={t('mcp.new')} />}
        </span>
        <span className="k-v2-mgmt-row__facts">
          <span>{transport}</span>
          <span>{sources.join(', ')}</span>
          {hasKeys && (
            <span className="k-mcp-warning">
              {different
                ? t('mcp.differentKeys', { count: differentCount })
                : t('mcp.hardcodedKeys')}
            </span>
          )}
        </span>
      </div>
      <div className="k-v2-mgmt-end">
        <Button size="sm" variant="secondary" onClick={review}>
          {t(row.existing.length > 0 ? 'mcp.another' : 'mcp.import')}
        </Button>
        <Dropdown
          align="end"
          items={row.sources.map((source) => ({
            label: t('mcp.showSource', {
              name: source.agentId ? agentName(source.agentId) : (source.app ?? t('mcp.project')),
            }),
            onSelect: () => void scope.api.showItem(source.path),
          }))}
          trigger={({ open, toggle }) => (
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('mcp.sourceMenu')}
              aria-expanded={open}
              onClick={toggle}
            >
              <Icon icon={MoreHorizontalIcon} size={16} />
            </Button>
          )}
        />
      </div>
    </div>
  )
}

export function McpLibrary({
  query,
  showSections,
  onAddServer,
}: {
  query: string
  showSections: boolean
  onAddServer?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const discovery = scope.useMarketplaceStore((s) => s.discovery)
  const failure = scope.useMarketplaceStore((s) => s.discoveryError)
  const loading = scope.useMarketplaceStore((s) => s.discoveryLoading)
  const [target, setTarget] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const kept = useKeptServers(query)
  const showKettu = !query.trim() || matchesText(['Kettu', t('kettu.builtIn')], query)
  const all = discovery?.servers ?? []
  const needle = query.trim().toLocaleLowerCase()
  const matches = all.filter(
    (row) =>
      (row.existing.length === 0 ||
        (row.differentKeys.length > 0 && row.sources.some((source) => !source.imported))) &&
      (!needle || row.name.toLocaleLowerCase().includes(needle)),
  )
  const rows = expanded || needle ? matches : matches.slice(0, 5)

  if (!showSections) return null

  return (
    <>
      {/* 第一段：Your servers（Kettu 内置 MCP 置顶第一行 + 所有托管服务器） */}
      <section className="ui-as-int-section k-mcp-section">
        <div className="k-mcp-section-head">
          <h2 className="ui-as-int-section__title">
            {t('mcp.yourServers')}{' '}
            <span className="text-muted-foreground">{kept.length + (showKettu ? 1 : 0)}</span>
          </h2>
          {onAddServer && (
            <Button size="sm" variant="secondary" onClick={onAddServer}>
              {t('mcp.addServer')}
            </Button>
          )}
        </div>
        <div className="k-v2-mgmt-list">
          {showKettu && <KettuBuiltinRow />}
          {kept.map(({ server, listing }) => (
            <LibraryRow key={server.id} server={server} listing={listing} />
          ))}
        </div>
        {kept.length === 0 && !showKettu && (
          <p className="k-mkt-section-note">{t('installed.noServers')}</p>
        )}
      </section>

      {/* 第二段：Found elsewhere（外部配置发现与一键导入） */}
      <section className="ui-as-int-section k-mcp-section" aria-busy={loading}>
        <div className="k-mcp-section-head">
          <h2 className="ui-as-int-section__title">
            {t('mcp.found')} <span className="text-muted-foreground">{matches.length}</span>
          </h2>
          <Button
            size="sm"
            variant="secondary"
            disabled={!discovery || (!matches.length && !discovery.errors.length)}
            onClick={() => setTarget('all')}
          >
            {t('mcp.importMore')}
          </Button>
        </div>
        <p className="k-mkt-section-note">{t('mcp.foundNote')}</p>
        {failure && (
          <QuietNote
            action={
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void scope.useMarketplaceStore.getState().loadDiscovery()}
              >
                {t('mcp.retry')}
              </Button>
            }
          >
            {t('mcp.discoveryFailed')}
          </QuietNote>
        )}
        {!discovery && loading && <SkeletonRows rows={3} />}
        {discovery && matches.length === 0 && discovery.errors.length === 0 && (
          <p className="k-mkt-section-note">{t('mcp.noneFound')}</p>
        )}
        {rows.length > 0 && (
          <div className="k-v2-mgmt-list">
            {rows.map((row) => (
              <FoundRow key={row.id} row={row} review={() => setTarget(row.id)} />
            ))}
          </div>
        )}
        {matches.length > 5 && !needle && (
          <Button size="sm" variant="ghost" onClick={() => setExpanded((value) => !value)}>
            {t(expanded ? 'mcp.showLess' : 'mcp.showAll', { count: matches.length })}
          </Button>
        )}
        {discovery && <McpFileErrors errors={discovery.errors} />}
      </section>

      {/* 第三段：Terminal & apps */}
      <TerminalGroup />

      {target && discovery && (
        <McpImportDialog discovery={discovery} target={target} close={() => setTarget(null)} />
      )}
    </>
  )
}
