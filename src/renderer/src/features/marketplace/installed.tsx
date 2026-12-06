// Marketplace › Installed 管理空间（v2）：
// 提供二级子导航（Overview / Plugins / MCP / Skills / Workflows / Commands & Roles / Built-in & External）
// 与顶部克制的单行 Needs attention 收敛条；彻底移除旧版两列阉割 MCP 列表，
// MCP 归位单一控制中心（McpLibrary），Skills 归位单一托管库（SkillsLibrary）。

import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import {
  ArrowRight01Icon,
  CommandLineIcon,
  Folder01Icon,
  RefreshIcon,
  UserMultiple02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { displayTitle, type AgentOwnPlugin, type AgentOwnSkill } from '@shared/marketplace'
import {
  formatNativePluginBytes,
  nativePluginLocaleText,
  type NativePluginRecord,
} from '@shared/native-plugins'
import type { AgentId } from '@shared/thread'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BrandIcon } from '@renderer/components/brand'
import { toast } from '@renderer/components/ui/toast'
import { Pill, SettingSwitch } from '@renderer/features/settings/controls'
import { PlaceAction } from '@renderer/features/settings/places'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace, type MarketplaceInstalledTab } from '@renderer/stores/view'
import { useAgentName, useAttentionSummary, useKeptServers } from './hooks'
import { McpLibrary } from './mcp-library'
import { homeShort, matchesText, parentPath, pluginName, scopeLine } from './model'
import { NativePluginIcon } from './native-plugin-icon'
import { nativePluginItemKey, useNativePlugins } from './native-plugin-hooks'
import { useInstalledPlugins, usePluginPublisher } from './plugin-hooks'
import { pluginDescription, pluginTitle } from './plugin-model'
import { PluginInstalledRow } from './plugin-ui'
import { KETTU_ITEM } from './published-keys'
import { ItemRow, MoreButton, QuietNote, SkeletonRows } from './rows'
import { SkillsLibrary } from './skills-library'
import { pluginSubject, skillSubject } from './tile-art'
import { useWorkflows } from './workflow-actions'
import { workflowMatches } from './workflow-model'
import { InstalledWorkflows } from './workflows'

const GROUP_ROWS = 6

const INSTALLED_SUBTABS: readonly MarketplaceInstalledTab[] = [
  'overview',
  'plugins',
  'mcp',
  'skills',
  'workflows',
  'commands',
  'builtin',
]

export function InstalledView({
  query,
  subtab,
  onSubtabChange,
  onAddServer,
  onAddLocalSkill,
  onAddGithubSkill,
}: {
  query: string
  subtab: MarketplaceInstalledTab
  onSubtabChange: (next: MarketplaceInstalledTab) => void
  onAddServer?: () => void
  onAddLocalSkill?: () => void
  onAddGithubSkill?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useMcpStore, useMarketplaceStore } = scope
  const loadMcp = useMcpStore((s) => s.load)
  useEffect(() => {
    void loadMcp()
  }, [loadMcp])
  useOwnPluginsRead()
  useSkillsRead()
  useEffect(() => {
    useMarketplaceStore.getState().visitAuxiliary({ installed: true })
  }, [useMarketplaceStore])

  const attention = useAttentionSummary()
  const servers = useKeptServers(query)
  const keptSkills = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const skillsData = useMarketplaceStore((s) => s.skills)
  const own = useOwn(query)
  const plugins = useKeptPlugins(query)
  const localDesktop = scope.hostId === null && !isWeb
  const nativeAll = useNativePlugins()
  const locale = currentLocale()
  const nativeInstalled = localDesktop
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
    : []
  const workflows = useWorkflows().entries.filter((entry) => workflowMatches(entry, query, locale))
  const commandsAndRoles = useMarketplaceStore((s) => s.commandsAndRoles)
  const cmdRoleCount =
    (commandsAndRoles?.commands.length ?? 0) + (commandsAndRoles?.roles.length ?? 0)
  const builtinCount =
    1 +
    (skillsData?.builtIn?.length ?? 0) +
    own.folders.reduce((n, g) => n + g.skills.length, 0) +
    own.plugins.length

  const counts: Partial<Record<MarketplaceInstalledTab, number>> = {
    plugins: plugins.list.length + nativeInstalled.length,
    mcp: servers.length + 1,
    skills: keptSkills.length + (skillsData?.builtIn?.length ?? 0),
    workflows: workflows.length,
    commands: cmdRoleCount,
    builtin: builtinCount,
  }

  return (
    <>
      {/* Installed 二级胶囊导航 */}
      <div className="k-v2-subbar">
        <div className="k-v2-pills" role="tablist" aria-label={t('v2.installedFilter')}>
          {INSTALLED_SUBTABS.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={subtab === id}
              data-active={subtab === id ? '' : undefined}
              className="k-v2-pill"
              onClick={() => onSubtabChange(id)}
            >
              <span>{t(`v2.installedTabs.${id}`)}</span>
              {counts[id] !== undefined && counts[id]! > 0 && (
                <span className="k-v2-pill__n">{counts[id]}</span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* 顶部克制单行 Needs attention 收敛条（仅在有待办时出现） */}
      {attention.total > 0 && (
        <div className="k-v2-attn" role="status">
          <span className="k-v2-attn__lead">
            <span className="k-v2-attn__dot" aria-hidden />
            <span>{t('v2.attentionBar', { count: attention.total })}</span>
          </span>
          <span className="k-v2-attn__actions">
            {attention.mcpSignIn +
              attention.mcpError +
              attention.mcpToolChanges +
              attention.mcpDiscovered +
              attention.mcpDrift >
              0 && (
              <Button size="sm" variant="secondary" onClick={() => onSubtabChange('mcp')}>
                {t('v2.attentionMcp', {
                  count:
                    attention.mcpSignIn +
                    attention.mcpError +
                    attention.mcpToolChanges +
                    attention.mcpDiscovered +
                    attention.mcpDrift,
                })}
              </Button>
            )}
            {attention.skillsUpdates > 0 && (
              <Button size="sm" variant="secondary" onClick={() => onSubtabChange('skills')}>
                {t('v2.attentionSkills', { count: attention.skillsUpdates })}
              </Button>
            )}
            {attention.pluginsUpdates > 0 && (
              <Button size="sm" variant="secondary" onClick={() => onSubtabChange('plugins')}>
                {t('v2.attentionPlugins', { count: attention.pluginsUpdates })}
              </Button>
            )}
          </span>
        </div>
      )}

      {subtab === 'mcp' ? (
        <McpLibrary query={query} showSections onAddServer={onAddServer} />
      ) : subtab === 'skills' ? (
        <SkillsLibrary
          query={query}
          onAddLocalSkill={onAddLocalSkill}
          onAddGithubSkill={onAddGithubSkill}
        />
      ) : subtab === 'plugins' ? (
        <PluginsSection
          plugins={plugins}
          nativePlugins={nativeInstalled}
          showThisComputer={localDesktop}
          searching={query.trim() !== ''}
        />
      ) : subtab === 'workflows' ? (
        <InstalledWorkflows query={query} index={0} />
      ) : subtab === 'commands' ? (
        <CommandsAndRolesSection query={query} />
      ) : subtab === 'builtin' ? (
        <BuiltinAndExternalSection own={own} searching={query.trim() !== ''} />
      ) : (
        <OverviewSection
          counts={{
            plugins: plugins.list.length + nativeInstalled.length,
            mcp: servers.length + 1,
            skills: keptSkills.length + (skillsData?.builtIn?.length ?? 0),
            workflows: workflows.length,
            commands: cmdRoleCount,
            builtin: builtinCount,
          }}
          onJump={onSubtabChange}
          plugins={plugins}
          nativePlugins={nativeInstalled}
          showThisComputer={localDesktop}
          query={query}
        />
      )}
    </>
  )
}

/** Installed › Overview：总览各品类计数卡片 + 快捷入口 + 已装插件与工作流速览。 */
function OverviewSection({
  counts,
  onJump,
  plugins,
  nativePlugins,
  showThisComputer,
  query,
}: {
  counts: Record<Exclude<MarketplaceInstalledTab, 'overview'>, number>
  onJump: (next: MarketplaceInstalledTab) => void
  plugins: KeptPlugins
  nativePlugins: NativePluginRecord[]
  showThisComputer: boolean
  query: string
}) {
  const { t } = useTranslation('marketplace')
  const searching = query.trim() !== ''
  const cards: { id: Exclude<MarketplaceInstalledTab, 'overview'>; sub: string }[] = [
    { id: 'plugins', sub: t('v2.overviewSub.plugins') },
    { id: 'mcp', sub: t('v2.overviewSub.mcp') },
    { id: 'skills', sub: t('v2.overviewSub.skills') },
    { id: 'workflows', sub: t('v2.overviewSub.workflows') },
    { id: 'commands', sub: t('v2.overviewSub.commands') },
    { id: 'builtin', sub: t('v2.overviewSub.builtin') },
  ]
  return (
    <>
      {!searching && (
        <div className="k-v2-overview-grid">
          {cards.map((card) => (
            <button
              key={card.id}
              type="button"
              className="k-v2-stat-tile"
              onClick={() => onJump(card.id)}
            >
              <span className="k-v2-stat-tile__head">
                <span>{t(`v2.installedTabs.${card.id}`)}</span>
                <Icon icon={ArrowRight01Icon} size={13} />
              </span>
              <span className="k-v2-stat-tile__num">{counts[card.id]}</span>
              <span className="k-v2-stat-tile__sub">{card.sub}</span>
            </button>
          ))}
        </div>
      )}
      <PluginsSection
        plugins={plugins}
        nativePlugins={nativePlugins}
        showThisComputer={showThisComputer}
        searching={searching}
      />
      <InstalledWorkflows query={query} index={2} />
    </>
  )
}

/** Installed › Commands & Roles：展示主机扫描到的自定义斜杠命令与角色。 */
function CommandsAndRolesSection({ query }: { query: string }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const data = scope.useMarketplaceStore((s) => s.commandsAndRoles)
  const loading = scope.useMarketplaceStore((s) => s.commandsAndRolesLoading)

  if (!data && loading) return <SkeletonRows rows={3} />
  const commands = (data?.commands ?? []).filter((item) =>
    matchesText([item.name, item.description, item.file], query),
  )
  const roles = (data?.roles ?? []).filter((item) =>
    matchesText([item.name, item.title, item.description, item.file], query),
  )

  return (
    <>
      <section className="ui-as-int-section k-mcp-section">
        <div className="k-mcp-section-head">
          <h2 className="ui-as-int-section__title">
            {t('v2.commands.title')}{' '}
            <span className="text-muted-foreground">{commands.length}</span>
          </h2>
          {data?.commandsDir && !isWeb && (
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon icon={Folder01Icon} size={13} />}
              onClick={() => void scope.api.showItem(data.commandsDir)}
            >
              {t('v2.commands.openFolder')}
            </Button>
          )}
        </div>
        <p className="k-mkt-section-note">{t('v2.commands.note')}</p>
        {commands.length === 0 ? (
          <p className="k-mkt-section-note">{t('v2.commands.empty')}</p>
        ) : (
          <div className="k-v2-mgmt-list">
            {commands.map((cmd) => (
              <div
                key={`${cmd.origin}:${cmd.pluginId ?? ''}:${cmd.name}`}
                className="k-v2-mgmt-row"
              >
                <span className="k-mcp-found-icon">
                  <Icon icon={CommandLineIcon} size={18} />
                </span>
                <div className="k-v2-mgmt-row__main">
                  <span className="k-v2-mgmt-row__top">
                    <span className="k-v2-mgmt-row__title">/{cmd.name}</span>
                    {cmd.origin === 'plugin' && (
                      <span className="k-v2-tag">{t('plugin.from.source')}</span>
                    )}
                  </span>
                  <span className="k-v2-mgmt-row__facts">
                    <code className="k-mkt-mono">{homeShort(cmd.file)}</code>
                    {cmd.inputHint && <span>{cmd.inputHint}</span>}
                  </span>
                  {cmd.description && (
                    <span className="k-v2-mgmt-row__desc">{cmd.description}</span>
                  )}
                </div>
                {!isWeb && (
                  <div className="k-v2-mgmt-end">
                    <PlaceAction path={cmd.file} icon />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="ui-as-int-section k-mcp-section">
        <div className="k-mcp-section-head">
          <h2 className="ui-as-int-section__title">
            {t('v2.roles.title')} <span className="text-muted-foreground">{roles.length}</span>
          </h2>
          {data?.rolesDir && !isWeb && (
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon icon={Folder01Icon} size={13} />}
              onClick={() => void scope.api.showItem(data.rolesDir)}
            >
              {t('v2.roles.openFolder')}
            </Button>
          )}
        </div>
        <p className="k-mkt-section-note">{t('v2.roles.note')}</p>
        {roles.length === 0 ? (
          <p className="k-mkt-section-note">{t('v2.roles.empty')}</p>
        ) : (
          <div className="k-v2-mgmt-list">
            {roles.map((role) => (
              <div
                key={`${role.origin}:${role.pluginId ?? ''}:${role.name}`}
                className="k-v2-mgmt-row"
              >
                <span className="k-mcp-found-icon">
                  <Icon icon={UserMultiple02Icon} size={18} />
                </span>
                <div className="k-v2-mgmt-row__main">
                  <span className="k-v2-mgmt-row__top">
                    <span className="k-v2-mgmt-row__title">{role.title}</span>
                    {role.origin === 'plugin' && (
                      <span className="k-v2-tag">{t('plugin.from.source')}</span>
                    )}
                  </span>
                  <span className="k-v2-mgmt-row__facts">
                    <code className="k-mkt-mono">{role.name}</code>
                    <code className="k-mkt-mono">{homeShort(role.file)}</code>
                  </span>
                  {role.description && (
                    <span className="k-v2-mgmt-row__desc">{role.description}</span>
                  )}
                </div>
                {!isWeb && (
                  <div className="k-v2-mgmt-end">
                    <PlaceAction path={role.file} icon />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </>
  )
}

/** Installed › Built-in & External：展示 Kettu 内置服务入口与各 Agent 自有只读插件/技能。 */
function BuiltinAndExternalSection({ own, searching }: { own: Own; searching: boolean }) {
  const { t } = useTranslation('marketplace')
  const { useMcpStore } = useHostScope()
  const status = useMcpStore((s) => s.status)
  const server = status?.servers.find((s) => s.builtIn) ?? null
  return (
    <>
      {server && (
        <section className="ui-as-int-section k-mcp-section">
          <h2 className="ui-as-int-section__title">{t('installed.builtIn')}</h2>
          <div className="k-v2-mgmt-list">
            <div className="k-v2-mgmt-row">
              <BrandIcon size={40} icon="kettu" className="k-mkt-kettu-tile" />
              <button
                type="button"
                className="k-v2-mgmt-row__main"
                onClick={() => openMarketplace({ item: KETTU_ITEM, tab: 'installed' })}
              >
                <span className="k-v2-mgmt-row__top">
                  <span className="k-v2-mgmt-row__title">{server.title}</span>
                  <Pill>{t('kettu.builtIn')}</Pill>
                </span>
                <span className="k-v2-mgmt-row__facts">
                  <span>{server.running ? t('kettu.running') : t('kettu.notRunning')}</span>
                  <span>{t('kettu.tools', { count: server.tools.length })}</span>
                </span>
              </button>
              <div className="k-v2-mgmt-end">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => openMarketplace({ item: KETTU_ITEM, tab: 'installed' })}
                >
                  <Icon icon={ArrowRight01Icon} size={15} />
                </Button>
              </div>
            </div>
          </div>
        </section>
      )}
      <OwnSection own={own} searching={searching} />
    </>
  )
}

function Section({
  title,
  count,
  index,
  hide,
  note,
  children,
}: {
  title: string
  count: number | null
  index: number
  hide?: boolean
  note?: string
  children: ReactNode
}) {
  if (hide && count === 0) return null
  return (
    <section className="ui-as-int-section ui-as-rise" style={{ '--i': index } as CSSProperties}>
      <h2 className="ui-as-int-section__title">
        {title}
        {count !== null && count > 0 && <span className="k-mkt-count">{count}</span>}
      </h2>
      {note && <p className="k-mkt-section-note">{note}</p>}
      {children}
    </section>
  )
}

/** 供 builtin.tsx 复用的单个 Agent 开关行（保持完全向后兼容）。 */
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

interface KeptPlugins {
  list: InstalledKettuPlugin[]
  loading: boolean
  error: string | null
}

function useKeptPlugins(query: string): KeptPlugins {
  const { useMarketplaceStore } = useHostScope()
  const plugins = useInstalledPlugins()
  const error = useMarketplaceStore((s) => s.pluginsError)
  const publisher = usePluginPublisher()
  const locale = currentLocale()
  const list = (plugins ?? []).filter((plugin) =>
    matchesText(
      [
        pluginTitle(plugin.contents, locale),
        pluginDescription(plugin.contents, locale),
        plugin.contents.name,
        publisher(plugin),
      ],
      query,
    ),
  )
  return { list, loading: plugins === null && !error, error }
}

/** 本机 Tier 3 客户端原生插件管理行（仅在本地桌面端显示，远程主机自动隐藏）。 */
function NativePluginInstalledRow({ plugin }: { plugin: NativePluginRecord }) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const [busy, setBusy] = useState(false)
  const texts = nativePluginLocaleText(plugin.manifest, locale)
  const open = () =>
    openMarketplace({
      item: nativePluginItemKey(plugin.id),
      tab: 'installed',
      hostId: null,
    })
  const sizeLabel = formatNativePluginBytes(plugin.diskBytes ?? plugin.manifest.sizeBytes)
  const runLabel =
    plugin.installState === 'downloading'
      ? t('nativePlugins.downloading', { percent: plugin.installProgress?.percent ?? 0 })
      : plugin.installState === 'verifying'
        ? t('nativePlugins.verifying')
        : plugin.runState.state === 'running'
          ? t('nativePlugins.state.running')
          : plugin.runState.state === 'starting'
            ? t('nativePlugins.state.starting')
            : plugin.runState.state === 'failed'
              ? t('nativePlugins.state.failed')
              : t('nativePlugins.state.off')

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

  const restart = async () => {
    setBusy(true)
    try {
      await window.kettu.nativePlugins.restart(plugin.id)
      toast(t('nativePlugins.toast.restarted', { name: texts.title }), undefined, {
        tone: 'success',
      })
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
      className="k-v2-mgmt-row"
      data-dim={!plugin.enabled && plugin.installState === 'installed' ? '' : undefined}
    >
      <NativePluginIcon id={plugin.id} size="row" />
      <button type="button" className="k-v2-mgmt-row__main" onClick={open}>
        <span className="k-v2-mgmt-row__top">
          <span className="k-v2-mgmt-row__title">{texts.title}</span>
          <span className="k-v2-tag">
            {t('nativePlugins.tag', { platform: plugin.platformLabel })}
          </span>
          {plugin.manifest.official && (
            <span className="k-v2-tag" data-tone="accent">
              {t('nativePlugins.official')}
            </span>
          )}
        </span>
        <span className="k-v2-mgmt-row__facts">
          <span>{runLabel}</span>
          {plugin.installedVersion && <code className="k-mkt-mono">{plugin.installedVersion}</code>}
          <span>{sizeLabel}</span>
        </span>
        {(texts.summary || texts.description) && (
          <span className="k-v2-mgmt-row__desc">{texts.summary ?? texts.description}</span>
        )}
      </button>
      <div className="k-v2-mgmt-end">
        <div className="k-v2-slot-act">
          {plugin.runState.state === 'failed' && (
            <Button size="sm" variant="secondary" loading={busy} onClick={() => void restart()}>
              {t('nativePlugins.restart')}
            </Button>
          )}
        </div>
        <span className="k-v2-slot-switch">
          <SettingSwitch
            label={t('listing.switch', { name: texts.title })}
            checked={plugin.enabled}
            disabled={busy || plugin.installState !== 'installed'}
            onChange={(next) => void toggle(next)}
          />
        </span>
        <span className="k-v2-slot-chev">
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('mcp.openNamed', { name: texts.title })}
            onClick={open}
          >
            <Icon icon={ArrowRight01Icon} size={15} />
          </Button>
        </span>
      </div>
    </div>
  )
}

function PluginsSection({
  plugins,
  nativePlugins,
  showThisComputer,
  searching,
}: {
  plugins: KeptPlugins
  nativePlugins: NativePluginRecord[]
  showThisComputer: boolean
  searching: boolean
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const { useMarketplaceStore } = useHostScope()
  if (searching && plugins.list.length === 0 && nativePlugins.length === 0 && !plugins.error) {
    return null
  }
  return (
    <>
      {showThisComputer && nativePlugins.length > 0 && (
        <Section
          title={t('v2.plugins.thisComputer')}
          count={nativePlugins.length}
          index={0}
          note={t('v2.plugins.thisComputerNote')}
        >
          <div className="k-v2-mgmt-list">
            {nativePlugins.map((item) => (
              <NativePluginInstalledRow key={item.id} plugin={item} />
            ))}
          </div>
        </Section>
      )}
      <Section
        title={
          showThisComputer && nativePlugins.length > 0
            ? t('v2.plugins.workspaceAndAgent')
            : t('installed.kettuPlugins')
        }
        count={plugins.loading ? null : plugins.list.length}
        index={1}
      >
        {plugins.error && (
          <QuietNote
            action={
              <Button
                size="md"
                variant="ghost"
                icon={<Icon icon={RefreshIcon} size={14} />}
                onClick={() => void useMarketplaceStore.getState().loadPlugins()}
              >
                {t('common:actions.retry')}
              </Button>
            }
          >
            {t('notes.plugins', { error: plugins.error })}
          </QuietNote>
        )}
        {plugins.loading ? (
          <SkeletonRows rows={2} />
        ) : plugins.list.length === 0 ? (
          <p className="k-mkt-section-note">{t('installed.noPlugins')}</p>
        ) : (
          <div className="ui-as-int-grid">
            {plugins.list.map((plugin) => (
              <PluginInstalledRow key={plugin.id} plugin={plugin} />
            ))}
          </div>
        )}
      </Section>
    </>
  )
}

function Facts({ facts }: { facts: (string | null | undefined)[] }) {
  const shown = facts.filter((fact): fact is string => Boolean(fact))
  if (shown.length === 0) return null
  return (
    <>
      {shown.map((fact, i) => (
        <span key={i}>{fact}</span>
      ))}
    </>
  )
}

function useOwnPluginsRead(): void {
  const { useMarketplaceStore } = useHostScope()
  useEffect(() => {
    const store = useMarketplaceStore.getState()
    if (!store.ownPluginsLoading) void store.loadOwnPlugins(store.ownPlugins !== null)
  }, [useMarketplaceStore])
}

function useSkillsRead(): void {
  const { useMarketplaceStore } = useHostScope()
  useEffect(() => {
    const store = useMarketplaceStore.getState()
    if (!store.skills && !store.skillsLoading) void store.loadSkills(false, true)
  }, [useMarketplaceStore])
}

interface SkillFolder {
  folder: string
  agents: AgentId[]
  skills: OwnSkill[]
}

interface OwnSkill {
  path: string
  name: string
  description: string | null
  offIn: AgentId[]
}

function skillFolders(own: AgentOwnSkill[]): SkillFolder[] {
  const folders = new Map<string, SkillFolder>()
  const skills = new Map<string, OwnSkill>()
  for (const skill of own) {
    if (skill.plugin) continue
    const folder = parentPath(parentPath(skill.path))
    let group = folders.get(folder)
    if (!group) folders.set(folder, (group = { folder, agents: [], skills: [] }))
    if (!group.agents.includes(skill.agentId)) group.agents.push(skill.agentId)
    let item = skills.get(skill.path)
    if (!item) {
      item = { path: skill.path, name: skill.name, description: skill.description, offIn: [] }
      skills.set(skill.path, item)
      group.skills.push(item)
    }
    if (!skill.enabled) item.offIn.push(skill.agentId)
  }
  return [...folders.values()]
}

interface Own {
  folders: SkillFolder[]
  plugins: AgentOwnPlugin[]
  loading: boolean
  failure: string | null
}

function useOwn(query: string): Own {
  const { useMarketplaceStore } = useHostScope()
  const agentName = useAgentName()
  const skills = useMarketplaceStore((s) => s.skills)
  const failure = useMarketplaceStore((s) => s.skillsError)
  const folders = skillFolders(skills?.own ?? [])
    .map((group) => ({
      ...group,
      skills: group.skills.filter((skill) =>
        matchesText(
          [skill.name, skill.description, ...group.agents.map((id) => agentName(id))],
          query,
        ),
      ),
    }))
    .filter((group) => group.skills.length > 0)
  const plugins = (useMarketplaceStore((s) => s.ownPlugins)?.plugins ?? []).filter((plugin) =>
    matchesText([displayTitle(pluginName(plugin.id)), plugin.id, agentName(plugin.agentId)], query),
  )
  return {
    folders,
    plugins,
    loading: !skills,
    failure: skills ? null : failure,
  }
}

function OwnSection({ own, searching }: { own: Own; searching: boolean }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const { useMarketplaceStore } = useHostScope()
  const agentName = useAgentName()
  const pluginErrors = useMarketplaceStore((s) => s.ownPlugins?.errors ?? null)
  const count = own.folders.reduce((n, group) => n + group.skills.length, 0) + own.plugins.length
  if (searching && count === 0) return null
  if (!own.loading && count === 0 && !own.failure && !pluginErrors?.length) {
    return (
      <section className="ui-as-int-section">
        <EmptyState title={t('installed.own')} text={t('installed.ownNote')} />
      </section>
    )
  }
  return (
    <Section
      title={t('installed.own')}
      count={own.loading ? null : count}
      index={2}
      note={t('installed.ownNote')}
    >
      {own.failure && (
        <QuietNote
          action={
            <Button
              size="md"
              variant="ghost"
              icon={<Icon icon={RefreshIcon} size={14} />}
              onClick={() => void useMarketplaceStore.getState().loadSkills(true)}
            >
              {t('common:actions.retry')}
            </Button>
          }
        >
          {t('notes.skills', { error: own.failure })}
        </QuietNote>
      )}
      {own.loading && !own.failure && <SkeletonRows rows={4} />}
      {own.folders.map((group) => (
        <FolderGroup key={group.folder} group={group} searching={searching} />
      ))}
      {!searching &&
        pluginErrors?.map((error) => (
          <QuietNote key={error.agentId}>
            {t('notes.agentPlugins', { agent: agentName(error.agentId), error: error.message })}
          </QuietNote>
        ))}
      {own.plugins.length > 0 && (
        <div className="k-mkt-group">
          <h3 className="k-mkt-group__head">{t('installed.plugins')}</h3>
          <div className="ui-as-int-grid">
            {own.plugins.map((plugin) => (
              <OwnPluginRow
                key={`${plugin.agentId}|${plugin.id}|${plugin.scope}|${plugin.projectPath ?? ''}`}
                plugin={plugin}
              />
            ))}
          </div>
        </div>
      )}
    </Section>
  )
}

function FolderGroup({ group, searching }: { group: SkillFolder; searching: boolean }) {
  const agentName = useAgentName()
  const [open, setOpen] = useState(false)
  const shown = open || searching ? group.skills : group.skills.slice(0, GROUP_ROWS)
  const rest = group.skills.slice(shown.length)
  return (
    <div className="k-mkt-group">
      <h3 className="k-mkt-group__head" title={group.folder}>
        <span className="k-mkt-mono k-mkt-path">{homeShort(group.folder)}</span>
        <span className="k-mkt-group__agents">
          {group.agents.map((agentId) => (
            <span key={agentId} className="k-mkt-group__agent">
              <AgentMark agent={agentId} size={13} dot={null} />
              {agentName(agentId)}
            </span>
          ))}
        </span>
      </h3>
      <div className="ui-as-int-grid">
        {shown.map((skill, i) => (
          <OwnSkillRow key={skill.path} skill={skill} fresh={open && i >= GROUP_ROWS} />
        ))}
      </div>
      {rest.length > 0 && (
        <MoreButton
          items={rest.map((skill) => ({
            key: skill.path,
            title: displayTitle(skill.name),
            subject: skillSubject(skill.name),
          }))}
          quiet
          onClick={() => setOpen(true)}
        />
      )}
    </div>
  )
}

function OwnSkillRow({ skill, fresh }: { skill: OwnSkill; fresh: boolean }) {
  const { t } = useTranslation('marketplace')
  const agentName = useAgentName()
  const off = skill.offIn.length
    ? t('installed.offIn', { agents: skill.offIn.map((id) => agentName(id)).join(', ') })
    : null
  const line = [off, skill.description].filter(Boolean).join(' · ') || null
  return (
    <ItemRow
      title={displayTitle(skill.name)}
      subject={skillSubject(skill.name)}
      quiet
      line={line}
      lineTitle={[skill.description, skill.path].filter(Boolean).join('\n')}
      fresh={fresh}
      end={<PlaceAction path={skill.path} icon />}
    />
  )
}

function OwnPluginRow({ plugin }: { plugin: AgentOwnPlugin }) {
  const { t } = useTranslation('marketplace')
  const agentName = useAgentName()
  const facts = [
    agentName(plugin.agentId),
    plugin.scope === 'user' ? null : scopeLine(plugin, t),
    plugin.version,
    plugin.enabled ? null : t('installed.off'),
  ]
  return (
    <ItemRow
      title={displayTitle(pluginName(plugin.id))}
      subject={pluginSubject(plugin)}
      quiet
      meta={<Facts facts={facts} />}
      line={plugin.id}
      oneLine
    />
  )
}
