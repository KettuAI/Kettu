// Installed › Skills 单一托管库管理页（B-2），严格对标高保真 06-installed-skills.html：
// 三段单列全宽管理行：
// 1. Your skills（托管技能 + 内置 kettu-* 技能可点开可独立开关 #3002 + 检查上游更新 + Reload）
// 2. Found elsewhere（合并去重外部 Agent 目录 + 一键 Import to Kettu + 同名冲突 Compare 弹窗）
// 3. Sync to terminal CLI（技能自动注入终端 CLI 状态与跳转）

import { useEffect, useMemo, useState } from 'react'
import {
  ArrowRight01Icon,
  Folder01Icon,
  MoreHorizontalIcon,
  RefreshIcon,
  SparklesIcon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { BUILTIN_SKILL_GROUP, type KettuBuiltinGroup } from '@shared/kettu-builtin'
import {
  displayTitle,
  type AgentOwnSkill,
  type BuiltinSkill,
  type MarketSkill,
} from '@shared/marketplace'
import type { SkillTerminalRow } from '@shared/skill-terminal'
import type { AgentId } from '@shared/thread'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { toast } from '@renderer/components/ui/toast'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { openMarketplace, setMarketplaceSubtab } from '@renderer/stores/view'
import {
  importExternalSkillAction,
  openBuiltinMcpGroup,
  reloadKeptSkill,
  setBuiltinSkillOn,
  setSkillOn,
  updateManagedSkill,
} from './actions'
import { useAgentName, useBusy, useChoosableAgents, useCommunityLine } from './hooks'
import { SkillConflictDialog, type SkillConflictState } from './local-skill-dialog'
import { builtinSkillItemKey, homeShort, keptItemKey, matchesText } from './model'
import { usePluginItemOff } from './plugin-hooks'
import { isPluginItem } from './plugin-model'
import { FromPlugin } from './plugin-ui'
import { PublishFolderDialog } from './publish-dialogs'
import type { FolderChoice } from './published-hooks'
import { SkeletonRows } from './rows'
import { skillSubject } from './tile-art'
import { ItemTile } from './tiles'

interface MergedExternalSkill {
  path: string
  folder: string
  name: string
  description: string
  agents: AgentId[]
}

/** 合并不同 Agent 指向同一路径的外部技能，按路径去重并汇总读取该目录的 Agent。 */
function mergeExternalSkills(own: readonly AgentOwnSkill[]): MergedExternalSkill[] {
  const byPath = new Map<string, MergedExternalSkill>()
  for (const item of own) {
    if (item.plugin) continue
    const existing = byPath.get(item.path)
    if (existing) {
      if (!existing.agents.includes(item.agentId)) existing.agents.push(item.agentId)
    } else {
      const folder = item.path.replace(/[/\\]SKILL\.md$/i, '')
      byPath.set(item.path, {
        path: item.path,
        folder,
        name: item.name,
        description: item.description,
        agents: [item.agentId],
      })
    }
  }
  return [...byPath.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function ManagedSkillRow({
  skill,
  onPublish,
}: {
  skill: MarketSkill
  onPublish?: (choice: FolderChoice) => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const allAgents = useChoosableAgents()
  const agentName = useAgentName()
  const communityStanding = useCommunityLine(skill.id, skill.version)
  const updateInfo = scope.useMarketplaceStore((s) => s.skillUpdates[skill.id])
  const busy = useBusy(busyKey('skill', skill.id))
  const fromPlugin = isPluginItem(skill.id)
  const pluginOff = usePluginItemOff(skill.id)
  const canPublish = !isWeb && !fromPlugin && skill.source === 'local' && Boolean(skill.origin)
  const agents = skill.agents === 'all' ? allAgents.map((a) => a.id) : skill.agents
  const open = () => openMarketplace({ item: keptItemKey('skill', skill.id), tab: 'installed' })
  const sourceLabel =
    skill.source === 'plugin'
      ? t('plugin.from.source')
      : skill.source === 'local'
        ? t('skill.source.local')
        : skill.source === 'github'
          ? t('skill.source.github')
          : skill.source === 'kettu'
            ? t('community.source')
            : t('skill.source.catalog')

  return (
    <div className="k-v2-mgmt-row" data-dim={!skill.on ? '' : undefined}>
      <ItemTile subject={skillSubject(skill.name)} />
      <button type="button" className="k-v2-mgmt-row__main" onClick={open}>
        <span className="k-v2-mgmt-row__top">
          <span className="k-v2-mgmt-row__title">{displayTitle(skill.name)}</span>
          {fromPlugin && <FromPlugin itemId={skill.id} />}
          {updateInfo?.hasUpdate && (
            <span className="k-v2-tag" data-tone="attention">
              {t('skills.updateAvailable')}
            </span>
          )}
        </span>
        <span className="k-v2-mgmt-row__facts">
          <span>{sourceLabel}</span>
          {skill.version && <code className="k-mkt-mono">{skill.version.slice(0, 7)}</code>}
          {skill.source === 'local' && (
            <code className="k-mkt-mono">{homeShort(skill.origin)}</code>
          )}
          {communityStanding && <span>{communityStanding}</span>}
          {!skill.on && <span>{t('installed.off')}</span>}
        </span>
        {skill.description && <span className="k-v2-mgmt-row__desc">{skill.description}</span>}
      </button>
      <div className="k-v2-mgmt-end">
        <div className="k-v2-slot-act">
          {updateInfo?.hasUpdate && (
            <Button
              size="sm"
              variant="secondary"
              loading={busy}
              onClick={() => void updateManagedSkill(scope, skill)}
            >
              {t('skills.updateNow')}
            </Button>
          )}
          {skill.source === 'local' && (
            <Button
              size="sm"
              variant="secondary"
              loading={busy}
              icon={<Icon icon={RefreshIcon} size={13} />}
              onClick={() => void reloadKeptSkill(scope, skill)}
            >
              {t('skills.reload')}
            </Button>
          )}
          {canPublish && onPublish && (
            <Button
              size="sm"
              variant="ghost"
              icon={<Icon icon={Upload04Icon} size={13} />}
              onClick={() => onPublish({ path: skill.origin, draftId: null })}
            >
              {t('v2.publishHere')}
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
            label={t('listing.switch', { name: skill.name })}
            checked={skill.on}
            disabled={pluginOff}
            onChange={(on) => void setSkillOn(scope, skill.id, on)}
          />
        </span>
        <span className="k-v2-slot-chev">
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('mcp.openNamed', { name: skill.name })}
            onClick={open}
          >
            <Icon icon={ArrowRight01Icon} size={15} />
          </Button>
        </span>
      </div>
    </div>
  )
}

// 避免缺省配置时 selector 每次返回新数组引用，触发 React #185 无限更新循环。
const EMPTY_DISABLED_BUILTIN_SKILLS: readonly string[] = []
const EMPTY_DISABLED_MCP_GROUPS: readonly KettuBuiltinGroup[] = []

function BuiltinSkillRow({ skill }: { skill: BuiltinSkill }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const disabled = scope.useSettingsStore(
    (s) => s.settings.marketplace.disabledBuiltinSkills ?? EMPTY_DISABLED_BUILTIN_SKILLS,
  )
  const disabledGroups = scope.useSettingsStore(
    (s) => s.settings.mcp.kettu.disabledGroups ?? EMPTY_DISABLED_MCP_GROUPS,
  )
  const group = skill.group ?? BUILTIN_SKILL_GROUP[skill.name]
  const disabledByGroup =
    skill.disabledByGroup === true || (group !== undefined && disabledGroups.includes(group))
  const soloOff = !disabledByGroup && disabled.includes(skill.name)
  const enabled = !disabledByGroup && !soloOff
  const allAgents = useChoosableAgents()
  const agentName = useAgentName()
  const open = () => openMarketplace({ item: builtinSkillItemKey(skill.name), tab: 'installed' })
  return (
    <div className="k-v2-mgmt-row" data-dim={!enabled ? '' : undefined}>
      <ItemTile subject={skillSubject(skill.name)} />
      <button type="button" className="k-v2-mgmt-row__main" onClick={open}>
        <span className="k-v2-mgmt-row__top">
          <span className="k-v2-mgmt-row__title">{displayTitle(skill.name)}</span>
          <span className="k-v2-tag" data-tone="accent">
            {t('kettu.builtIn')}
          </span>
          {disabledByGroup && <span className="k-v2-tag">{t('skills.disabledByMcp')}</span>}
          {soloOff && (
            <span className="k-v2-tag" data-tone="attention">
              {t('skills.soloOffTag')}
            </span>
          )}
        </span>
        <span className="k-v2-mgmt-row__facts">
          <span>{t('builtin.facts.builtInto')}</span>
          <code className="k-mkt-mono">{skill.name}</code>
          {group && <span>{t(`builtin.groups.${group}`)}</span>}
          {!enabled && !disabledByGroup && <span>{t('installed.off')}</span>}
        </span>
        {skill.description && <span className="k-v2-mgmt-row__desc">{skill.description}</span>}
      </button>
      <div className="k-v2-mgmt-end">
        <div className="k-v2-slot-act">
          {disabledByGroup && group && (
            <Button size="sm" variant="secondary" onClick={() => openBuiltinMcpGroup(group)}>
              {t('skills.enableInMcp')}
            </Button>
          )}
        </div>
        <span className="k-v2-slot-agents">
          {allAgents.slice(0, 4).map((agent) => (
            <span key={agent.id} title={agentName(agent.id)}>
              <AgentMark agent={agent.id} size={16} dot={null} />
            </span>
          ))}
        </span>
        <span
          className="k-v2-slot-switch"
          title={disabledByGroup ? t('skills.disabledByMcpHint') : undefined}
        >
          <SettingSwitch
            label={t('listing.switch', { name: skill.name })}
            checked={enabled}
            disabled={disabledByGroup}
            onChange={(on) => void setBuiltinSkillOn(scope, skill.name, on)}
          />
        </span>
        <span className="k-v2-slot-chev">
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('mcp.openNamed', { name: skill.name })}
            onClick={open}
          >
            <Icon icon={ArrowRight01Icon} size={15} />
          </Button>
        </span>
      </div>
    </div>
  )
}

function ExternalSkillRow({
  item,
  hasSameName,
  onImport,
}: {
  item: MergedExternalSkill
  hasSameName: boolean
  onImport: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const agentName = useAgentName()
  const busy = useBusy(busyKey('skill', `import:${item.folder}`))
  return (
    <div className="k-v2-mgmt-row">
      <ItemTile subject={skillSubject(item.name)} quiet />
      <div className="k-v2-mgmt-row__main">
        <span className="k-v2-mgmt-row__top">
          <span className="k-v2-mgmt-row__title">{displayTitle(item.name)}</span>
          {hasSameName && (
            <span className="k-v2-tag" data-tone="attention">
              {t('skills.conflict.sameNameTag')}
            </span>
          )}
        </span>
        <span className="k-v2-mgmt-row__facts">
          <code className="k-mkt-mono">{homeShort(item.folder)}</code>
          <span>{item.agents.map((id) => agentName(id)).join(', ')}</span>
        </span>
        {item.description && <span className="k-v2-mgmt-row__desc">{item.description}</span>}
      </div>
      <div className="k-v2-mgmt-end">
        <Button size="sm" variant="secondary" loading={busy} onClick={onImport}>
          {hasSameName ? t('skills.conflict.compare') : t('skills.importToKettu')}
        </Button>
        {!isWeb && (
          <Dropdown
            align="end"
            items={[
              {
                label: t('mcp.showFile'),
                icon: Folder01Icon,
                onSelect: () => void scope.api.showItem(item.path),
              },
            ]}
            trigger={({ open, toggle }) => (
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('listing.more', { name: item.name })}
                aria-expanded={open}
                onClick={toggle}
              >
                <Icon icon={MoreHorizontalIcon} size={15} />
              </Button>
            )}
          />
        )}
      </div>
    </div>
  )
}

export function SkillsLibrary({
  query,
  onAddLocalSkill,
  onAddGithubSkill,
}: {
  query: string
  onAddLocalSkill?: () => void
  onAddGithubSkill?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const kept = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const skillsData = scope.useMarketplaceStore((s) => s.skills)
  const skillsLoading = scope.useMarketplaceStore((s) => s.skillsLoading)
  const updatesLoading = scope.useMarketplaceStore((s) => s.skillUpdatesLoading)
  const skillTerminal = scope.useMarketplaceStore((s) => s.skillTerminal)
  const allAgents = useChoosableAgents()
  const agentName = useAgentName()
  const [syncBusy, setSyncBusy] = useState<Record<string, boolean>>({})
  const [conflict, setConflict] = useState<SkillConflictState | null>(null)
  const [conflictFolder, setConflictFolder] = useState<string | null>(null)
  const [publishChoice, setPublishChoice] = useState<FolderChoice | null>(null)

  useEffect(() => {
    const store = scope.useMarketplaceStore.getState()
    if (!store.skills && !store.skillsLoading) void store.loadSkills(false, true)
    void store.loadSkillTerminal()
  }, [scope])

  const toggleSkillTerminal = async (row: SkillTerminalRow, nextOn: boolean) => {
    setSyncBusy((prev) => ({ ...prev, [row.agentId]: true }))
    try {
      const rows = await scope.useMarketplaceStore.getState().setSkillTerminal(row.agentId, nextOn)
      const updated = rows.find((r) => r.agentId === row.agentId)
      if (updated?.error) {
        toast(updated.error, undefined, { tone: 'warning' })
      } else {
        toast(
          nextOn
            ? t('skills.library.symlinkEnabledToast', {
                agent: agentName(row.agentId),
                count: updated?.syncedCount ?? 0,
              })
            : t('skills.library.symlinkDisabledToast', { agent: agentName(row.agentId) }),
          undefined,
          { tone: 'success' },
        )
      }
      void scope.useMarketplaceStore.getState().loadSkills(false, true)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setSyncBusy((prev) => ({ ...prev, [row.agentId]: false }))
    }
  }

  const filteredKept = useMemo(
    () =>
      kept.filter((skill) =>
        matchesText([skill.name, displayTitle(skill.name), skill.description, skill.origin], query),
      ),
    [kept, query],
  )

  const filteredBuiltIn = useMemo(
    () =>
      (skillsData?.builtIn ?? []).filter((skill) =>
        matchesText([skill.name, displayTitle(skill.name), skill.description], query),
      ),
    [skillsData, query],
  )

  const external = useMemo(() => {
    const merged = mergeExternalSkills(skillsData?.own ?? [])
    return merged.filter((item) =>
      matchesText([item.name, displayTitle(item.name), item.description, item.folder], query),
    )
  }, [skillsData, query])

  const keptNames = useMemo(() => new Set(kept.map((s) => s.name)), [kept])

  const triggerImport = async (item: MergedExternalSkill) => {
    const res = await importExternalSkillAction(scope, {
      path: item.folder,
      conflict: 'check',
    })
    if (res?.status === 'conflict') {
      setConflictFolder(item.folder)
      setConflict({ existing: res.existing, incoming: res.incoming })
    }
  }

  return (
    <>
      {/* 第一段：Your skills（用户托管技能 + Kettu 内置技能） */}
      <section className="ui-as-int-section k-mcp-section">
        <div className="k-mcp-section-head">
          <h2 className="ui-as-int-section__title">
            {t('skills.library.yourSkills')}{' '}
            <span className="text-muted-foreground">
              {filteredKept.length + filteredBuiltIn.length}
            </span>
          </h2>
          <Button
            size="sm"
            variant="secondary"
            disabled={updatesLoading || kept.length === 0}
            icon={
              updatesLoading ? <TurnDots phase="working" /> : <Icon icon={RefreshIcon} size={13} />
            }
            onClick={() => void scope.useMarketplaceStore.getState().checkSkillUpdates()}
          >
            {t('skills.checkUpdates')}
          </Button>
          {onAddLocalSkill && !isWeb && (
            <Button size="sm" variant="secondary" onClick={onAddLocalSkill}>
              {t('add.skillFolder')}
            </Button>
          )}
          {onAddGithubSkill && (
            <Button size="sm" variant="ghost" onClick={onAddGithubSkill}>
              {t('add.skillGithub')}
            </Button>
          )}
        </div>
        <p className="k-mkt-section-note">{t('skills.library.yourSkillsNote')}</p>
        {filteredKept.length === 0 && filteredBuiltIn.length === 0 && !skillsLoading && (
          <p className="k-mkt-section-note">{t('installed.noSkills')}</p>
        )}
        <div className="k-v2-mgmt-list">
          {filteredKept.map((skill) => (
            <ManagedSkillRow key={skill.id} skill={skill} onPublish={setPublishChoice} />
          ))}
          {filteredBuiltIn.map((skill) => (
            <BuiltinSkillRow key={`builtin:${skill.name}`} skill={skill} />
          ))}
        </div>
      </section>

      {/* 第二段：Found elsewhere（外部 Agent 目录去重列表 + 一键导入） */}
      <section className="ui-as-int-section k-mcp-section">
        <div className="k-mcp-section-head">
          <h2 className="ui-as-int-section__title">
            {t('skills.library.foundElsewhere')}{' '}
            <span className="text-muted-foreground">{external.length}</span>
          </h2>
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon icon={RefreshIcon} size={13} />}
            onClick={() => void scope.useMarketplaceStore.getState().loadSkills(false, true)}
          >
            {t('skills.rescan')}
          </Button>
        </div>
        <p className="k-mkt-section-note">{t('skills.library.foundElsewhereNote')}</p>
        {!skillsData && skillsLoading && <SkeletonRows rows={3} />}
        {skillsData && external.length === 0 && (
          <p className="k-mkt-section-note">{t('skills.library.noneElsewhere')}</p>
        )}
        {external.length > 0 && (
          <div className="k-v2-mgmt-list">
            {external.map((item) => (
              <ExternalSkillRow
                key={item.path}
                item={item}
                hasSameName={keptNames.has(item.name)}
                onImport={() => void triggerImport(item)}
              />
            ))}
          </div>
        )}
      </section>

      {/* 第三段：Sync to terminal CLI（会话自动注入 + 按 Agent 可选终端目录受管软链同步） */}
      <section className="ui-as-int-section k-mcp-section">
        <div className="k-mcp-section-head">
          <h2 className="ui-as-int-section__title">{t('skills.library.syncTitle')}</h2>
          <Button size="sm" variant="secondary" onClick={() => setMarketplaceSubtab('mcp')}>
            {t('skills.library.openTerminalSync')}
          </Button>
        </div>
        <p className="k-mkt-section-note">
          {t('skills.library.syncSymlinkNote', { count: allAgents.length })}
        </p>
        <div className="k-v2-mgmt-list">
          <div className="k-v2-mgmt-row">
            <span className="k-mcp-found-icon">
              <Icon icon={SparklesIcon} size={18} />
            </span>
            <div className="k-v2-mgmt-row__main">
              <span className="k-v2-mgmt-row__top">
                <span className="k-v2-mgmt-row__title">{t('skills.library.syncRowTitle')}</span>
                <span className="k-v2-tag" data-tone="success">
                  {t('skills.library.syncActive')}
                </span>
              </span>
              <span className="k-v2-mgmt-row__desc">{t('skills.library.syncRowDesc')}</span>
            </div>
          </div>
          {(skillTerminal ?? []).map((row) => {
            const name = agentName(row.agentId)
            const busy = Boolean(syncBusy[row.agentId])
            const dirLabel = homeShort(row.dir)
            return (
              <div key={row.agentId} className="k-v2-mgmt-row">
                <span className="k-mcp-found-icon">
                  <AgentMark agent={row.agentId} size={20} hostId={scope.hostId} dot={null} />
                </span>
                <div className="k-v2-mgmt-row__main">
                  <span className="k-v2-mgmt-row__top">
                    <span className="k-v2-mgmt-row__title">{name}</span>
                    {row.on && (
                      <span className="k-v2-tag" data-tone="success">
                        {t('skills.library.symlinkCount', { count: row.syncedCount })}
                      </span>
                    )}
                    {row.conflicts.length > 0 && (
                      <span
                        className="k-v2-tag"
                        data-tone="attention"
                        title={row.conflicts.join(', ')}
                      >
                        {t('skills.library.symlinkSkipped', { count: row.conflicts.length })}
                      </span>
                    )}
                  </span>
                  <span className="k-v2-mgmt-row__desc" title={row.error ?? row.dir}>
                    {row.error ??
                      (row.on
                        ? t('skills.library.symlinkOnDesc', { dir: dirLabel })
                        : t('skills.library.symlinkOffDesc', { dir: dirLabel }))}
                  </span>
                </div>
                <div className="k-v2-mgmt-end">
                  <span className="k-v2-slot-switch">
                    <SettingSwitch
                      label={t('skills.library.symlinkSwitchLabel', { agent: name })}
                      checked={row.on}
                      disabled={busy}
                      onChange={(checked) => void toggleSkillTerminal(row, checked)}
                    />
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      </section>

      <SkillConflictDialog
        conflict={conflict}
        onClose={() => {
          setConflict(null)
          setConflictFolder(null)
        }}
        onResolve={async (strategy) => {
          if (!conflictFolder) return
          await importExternalSkillAction(scope, {
            path: conflictFolder,
            conflict: strategy,
          })
        }}
      />
      <PublishFolderDialog choice={publishChoice} onClose={() => setPublishChoice(null)} />
    </>
  )
}
