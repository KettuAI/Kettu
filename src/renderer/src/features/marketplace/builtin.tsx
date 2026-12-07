// Kettu 内置 MCP 服务器管理页：
// 支持按能力组整组开关与展开后单工具精细开关（主机全局），提供快捷预设、上下文 token 估算
// 以及与内置 kettu-* 技能的联动状态展示，同时保留按智能体整服总开关。

import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Brain01Icon,
  BrowserIcon,
  CommandLineIcon,
  ComputerIcon,
  ComputerTerminal01Icon,
  Flag01Icon,
  Flowchart01Icon,
  Message01Icon,
  Note01Icon,
  PlugSocketIcon,
  PuzzleIcon,
  Search01Icon,
  Settings02Icon,
  SmartPhone01Icon,
  SparklesIcon,
  StackStarIcon,
  Store01Icon,
  TimeScheduleIcon,
  UserMultipleIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { McpToolGroup, McpToolSummary } from '@shared/agent-host'
import {
  BUILTIN_GROUP_SKILL,
  BUILTIN_SKILL_GROUP,
  isBuiltinToolDisabled,
  matchBuiltinPreset,
  type BuiltinMcpPresetId,
  type KettuBuiltinGroup,
} from '@shared/kettu-builtin'
import { displayTitle, type BuiltinSkill } from '@shared/marketplace'
import { tokensOf } from '@shared/mcp-insight'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BrandIcon } from '@renderer/components/brand'
import { Pill, SettingSwitch } from '@renderer/features/settings/controls'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { bytes, exactCount, tokens } from '@renderer/lib/format'
import { isMac } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import {
  applyBuiltinMcpPreset,
  setBuiltinMcpGroupOn,
  setBuiltinMcpToolOn,
  setBuiltinSkillOn,
  takePendingBuiltinFocusGroup,
} from './actions'
import { useKettuSwitches } from './hooks'
import { ExternalMcpSection } from './external-mcp'
import { AgentSwitchRow } from './installed'
import { builtinSkillItemKey } from './model'
import { ListingFrame, ListingSkeleton } from './parts'
import { usePublishedStore, useShowsPublished } from './published-hooks'
import { KindTag, OfficialBadge } from './rows'

/** 能力分组展示顺序（补齐 genui / plan / ssh，常用核心能力靠前，插件工具置底）。 */
const GROUPS: { id: McpToolGroup; icon: IconSvgElement }[] = [
  { id: 'artifacts', icon: StackStarIcon },
  { id: 'genui', icon: SparklesIcon },
  { id: 'sessions', icon: Message01Icon },
  { id: 'browser', icon: BrowserIcon },
  { id: 'devices', icon: SmartPhone01Icon },
  { id: 'terminal', icon: ComputerTerminal01Icon },
  { id: 'workflows', icon: Flowchart01Icon },
  { id: 'memory', icon: Brain01Icon },
  { id: 'plan', icon: Note01Icon },
  { id: 'bots', icon: UserMultipleIcon },
  { id: 'routines', icon: TimeScheduleIcon },
  { id: 'mcp', icon: PlugSocketIcon },
  { id: 'settings', icon: Settings02Icon },
  { id: 'marketplace', icon: Store01Icon },
  { id: 'computer', icon: ComputerIcon },
  { id: 'ssh', icon: CommandLineIcon },
  { id: 'reports', icon: Flag01Icon },
  { id: 'plugins', icon: PuzzleIcon },
]

// 避免缺省配置时 selector 每次返回新数组引用，触发 React 无限重渲染。
const EMPTY_GROUPS: readonly KettuBuiltinGroup[] = []
const EMPTY_STRINGS: readonly string[] = []

type GroupFilter = 'all' | 'on' | 'off'

interface BuiltinToolRowState {
  tool: McpToolSummary
  off: boolean
  bytes: number
}

/** 估算单个工具的声明字节数（旧宿主未返回 `bytes` 时按名称与简介做保守兜底估算）。 */
function toolBytes(tool: McpToolSummary): number {
  if (typeof tool.bytes === 'number' && tool.bytes > 0) return tool.bytes
  return new TextEncoder().encode(`${tool.name} ${tool.description}`).length + 480
}

export function BuiltinServerPage({ back }: { tab: MarketplaceTab; back: () => void }) {
  const { t } = useTranslation('marketplace')
  const tokenUnit = useTokenUnit()
  const scope = useHostScope()
  const { useMcpStore, useSettingsStore } = scope
  const status = useMcpStore((s) => s.status)
  const load = useMcpStore((s) => s.load)
  const disabledGroups = useSettingsStore(
    (s) => s.settings.mcp.kettu.disabledGroups ?? EMPTY_GROUPS,
  )
  const disabledTools = useSettingsStore((s) => s.settings.mcp.kettu.disabledTools ?? EMPTY_STRINGS)
  const disabledBuiltinSkills = useSettingsStore(
    (s) => s.settings.marketplace.disabledBuiltinSkills ?? EMPTY_STRINGS,
  )
  const server = status?.servers.find((s) => s.builtIn) ?? null
  const [version, setVersion] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<GroupFilter>('all')
  const [initialFocus] = useState<KettuBuiltinGroup | null>(() => takePendingBuiltinFocusGroup())
  const [expanded, setExpanded] = useState<Set<McpToolGroup>>(() => {
    const initial = new Set<McpToolGroup>()
    if (initialFocus) initial.add(initialFocus)
    return initial
  })
  const [focusedGroup, setFocusedGroup] = useState<KettuBuiltinGroup | null>(initialFocus)

  useEffect(() => {
    void load()
  }, [load])

  const hasTools = (server?.tools.length ?? 0) > 0
  useEffect(() => {
    if (!focusedGroup || !hasTools) return
    const timer = setTimeout(() => {
      document.getElementById(`k-builtin-group-${focusedGroup}`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      })
    }, 80)
    const clear = setTimeout(() => setFocusedGroup(null), 1600)
    return () => {
      clearTimeout(timer)
      clearTimeout(clear)
    }
  }, [focusedGroup, hasTools])

  useEffect(() => {
    let live = true
    scope.api.getInfo().then(
      (info) => live && setVersion(info.version),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [scope])

  const filterConfig = useMemo(
    () => ({ disabledGroups, disabledTools }),
    [disabledGroups, disabledTools],
  )

  // 将协议基础设施工具（locked）与用户可开关工具分离，避免用户误关 read_kettu_guide 等基础能力。
  const { manageableTools, lockedTools, groupBuckets, availableBuiltinGroups } = useMemo(() => {
    const all = server?.tools ?? []
    const locked: McpToolSummary[] = []
    const manageable: BuiltinToolRowState[] = []
    const buckets = new Map<McpToolGroup, BuiltinToolRowState[]>()
    const available = new Set<KettuBuiltinGroup>()

    for (const tool of all) {
      if (tool.locked) {
        locked.push(tool)
        continue
      }
      const off =
        tool.group !== 'plugins' && isBuiltinToolDisabled(filterConfig, tool.group, tool.name)
      const row: BuiltinToolRowState = { tool, off, bytes: toolBytes(tool) }
      manageable.push(row)
      if (tool.group !== 'plugins') available.add(tool.group)
      const list = buckets.get(tool.group) ?? []
      list.push(row)
      buckets.set(tool.group, list)
    }
    return {
      manageableTools: manageable,
      lockedTools: locked,
      groupBuckets: buckets,
      availableBuiltinGroups: available,
    }
  }, [server?.tools, filterConfig])

  // 统计总体启用工具数、上下文体积、Claude 预加载数与关联内置技能生效数。
  const summary = useMemo(() => {
    let totalTools = 0
    let onTools = 0
    let totalBytes = 0
    let onBytes = 0
    let eagerOn = 0
    let eagerTotal = 0
    let coreOn = 0
    let coreTotal = 0
    let directOnBytes = 0
    let directTotalBytes = 0
    let skillsOn = 0
    let skillsTotal = 0

    for (const row of manageableTools) {
      if (row.tool.group === 'plugins') continue
      totalTools++
      totalBytes += row.bytes
      if (!row.off) {
        onTools++
        onBytes += row.bytes
      }
      if (row.tool.alwaysLoad) {
        eagerTotal++
        if (!row.off) eagerOn++
      }
      if (row.tool.core) {
        coreTotal++
        if (!row.off) coreOn++
      }
      if (!row.tool.tiered) {
        directTotalBytes += row.bytes
        if (!row.off) directOnBytes += row.bytes
      }
    }

    for (const group of availableBuiltinGroups) {
      const skill = BUILTIN_GROUP_SKILL[group]
      if (!skill) continue
      skillsTotal++
      const rows = groupBuckets.get(group) ?? []
      const groupOn = rows.some((row) => !row.off)
      if (groupOn && !disabledBuiltinSkills.includes(skill)) skillsOn++
    }

    const savedBytes = Math.max(0, totalBytes - onBytes)
    const savedTokens = tokensOf(savedBytes)
    const onTokens = tokensOf(onBytes)
    const directOnTokens = tokensOf(directOnBytes)
    const directSavedTokens = tokensOf(Math.max(0, directTotalBytes - directOnBytes))
    const ratio = totalBytes > 0 ? Math.round((onBytes / totalBytes) * 100) : 100
    return {
      totalTools,
      onTools,
      totalBytes,
      onBytes,
      onTokens,
      savedTokens,
      eagerOn,
      eagerTotal,
      coreOn,
      coreTotal,
      directOnTokens,
      directSavedTokens,
      skillsOn,
      skillsTotal,
      ratio,
    }
  }, [manageableTools, availableBuiltinGroups, groupBuckets, disabledBuiltinSkills])

  const activePreset = useMemo(
    () => matchBuiltinPreset(filterConfig, availableBuiltinGroups),
    [filterConfig, availableBuiltinGroups],
  )

  if (!server) {
    return (
      <ListingFrame back={back}>
        <ListingSkeleton />
      </ListingFrame>
    )
  }

  const needle = query.trim().toLowerCase()
  const visibleGroups = GROUPS.filter(({ id }) => {
    const rows = groupBuckets.get(id)
    if (!rows || rows.length === 0) return false
    const onCount = rows.filter((row) => !row.off).length
    if (filter === 'on' && onCount === 0) return false
    if (filter === 'off' && onCount === rows.length) return false
    if (!needle) return true
    const groupTitle = t(`builtin.groups.${id}`).toLowerCase()
    const skillName = id !== 'plugins' ? (BUILTIN_GROUP_SKILL[id] ?? '') : ''
    if (groupTitle.includes(needle) || id.includes(needle) || skillName.includes(needle)) {
      return true
    }
    return rows.some(
      ({ tool }) =>
        tool.name.toLowerCase().includes(needle) || tool.description.toLowerCase().includes(needle),
    )
  })

  const toggleExpand = (id: McpToolGroup) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const trimmed = summary.onTools < summary.totalTools

  return (
    <ListingFrame back={back} rise>
      <header className="k-mkt-head">
        <BrandIcon size={64} icon="kettu" className="k-pub-kettu" />
        <span className="k-mkt-head__title">
          <span className="k-mkt-head__name">
            <h1>Kettu</h1>
            <KindTag kind="mcp" />
            <Pill>{t('kettu.builtIn')}</Pill>
          </span>
          <span className="k-mkt-head__pub">
            Kettu
            <OfficialBadge />
            <span className="k-mkt-head__trust" aria-hidden>
              {t('listing.official')}
            </span>
          </span>
          <span className="k-mkt-head__line">{t('builtin.line')}</span>
        </span>
        <span className="k-mkt-head__act k-pub-head-act">
          <span className="k-pub-running" data-running={server.running || undefined}>
            <i aria-hidden />
            {server.running ? t('kettu.running') : t('kettu.notRunning')}
            {' · '}
            {trimmed
              ? t('builtin.enabledOfTotal', { on: summary.onTools, total: summary.totalTools })
              : t('kettu.tools', { count: summary.totalTools })}
          </span>
          {summary.savedTokens > 0 && (
            <span
              className="k-pub-saved-pill"
              title={t('builtin.savedExact', { tokens: exactCount(summary.savedTokens) })}
            >
              {t('builtin.savedTokens', { tokens: tokens(summary.savedTokens, tokenUnit) })}
            </span>
          )}
        </span>
      </header>

      <Facts
        onTools={summary.onTools}
        totalTools={summary.totalTools}
        onBytes={summary.onBytes}
        skillsOn={summary.skillsOn}
        skillsTotal={summary.skillsTotal}
        version={version}
      />

      <div className="k-mkt-body">
        <div className="k-mkt-body__main">
          <p className="k-mkt-about">{t('builtin.about')}</p>
          <ExternalMcpSection status={status?.external} />

          <section className="k-pub-controls-section">
            <div className="k-pub-presets">
              <div className="k-pub-presets__left">
                <span className="k-pub-presets__label">{t('builtin.presets.label')}</span>
                {(['full', 'coding', 'minimal'] as BuiltinMcpPresetId[]).map((presetId) => (
                  <button
                    key={presetId}
                    type="button"
                    className="k-pub-preset-btn"
                    data-active={activePreset === presetId ? '' : undefined}
                    onClick={() =>
                      void applyBuiltinMcpPreset(scope, presetId, availableBuiltinGroups)
                    }
                  >
                    {t(`builtin.presets.${presetId}`)}
                  </button>
                ))}
                {activePreset === null && (
                  <span className="k-v2-tag" data-tone="accent">
                    {t('builtin.presets.custom')}
                  </span>
                )}
              </div>
              <div className="k-pub-budget">
                <span>{t('builtin.budgetShare', { percent: summary.ratio })}</span>
                <span className="k-pub-storage__track" aria-hidden>
                  <span className="k-pub-storage__fill" style={{ width: `${summary.ratio}%` }} />
                </span>
              </div>
            </div>

            <div className="k-mcp-toolbar">
              <label className="k-mcp-search">
                <Icon icon={Search01Icon} size={14} />
                <input
                  type="search"
                  value={query}
                  placeholder={t('builtin.searchPlaceholder')}
                  aria-label={t('builtin.searchPlaceholder')}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <SegmentedControl<GroupFilter>
                size="sm"
                variant="tray"
                aria-label={t('mcp.page.toolFilter')}
                value={filter}
                onChange={setFilter}
                options={[
                  { value: 'all', label: t('mcp.page.all'), count: groupBuckets.size },
                  { value: 'on', label: t('mcp.page.on') },
                  { value: 'off', label: t('builtin.filterOff') },
                ]}
              />
            </div>

            <div className="k-mkt-list k-pub-groups">
              {visibleGroups.length === 0 ? (
                <p className="k-pub-empty">{t('mcp.page.noTools')}</p>
              ) : (
                visibleGroups.map(({ id, icon }) => {
                  const rows = groupBuckets.get(id) ?? []
                  const groupTitle = t(`builtin.groups.${id}`)
                  const matchByTool =
                    needle !== '' &&
                    !groupTitle.toLowerCase().includes(needle) &&
                    !id.includes(needle)
                  const isOpen = expanded.has(id) || matchByTool
                  return (
                    <BuiltinGroupCard
                      key={id}
                      id={id}
                      icon={icon}
                      rows={rows}
                      open={isOpen}
                      focused={focusedGroup === id}
                      filter={filter}
                      query={matchByTool ? needle : ''}
                      disabledBuiltinSkills={disabledBuiltinSkills}
                      onToggleOpen={() => toggleExpand(id)}
                    />
                  )
                })
              )}
            </div>

            {lockedTools.length > 0 && (
              <p className="k-pub-infra-note">
                {t('builtin.infraNote', {
                  count: lockedTools.length,
                  tools: lockedTools.map((item) => item.name).join(', '),
                })}
              </p>
            )}
          </section>

          <BuiltinSkillsSection
            disabledGroups={disabledGroups}
            disabledBuiltinSkills={disabledBuiltinSkills}
          />
        </div>

        <Side summary={summary} />
      </div>
    </ListingFrame>
  )
}

function BuiltinSkillsSection({
  disabledGroups,
  disabledBuiltinSkills,
}: {
  disabledGroups: readonly KettuBuiltinGroup[]
  disabledBuiltinSkills: readonly string[]
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const builtInSkills = scope.useMarketplaceStore((s) => s.skills?.builtIn)
  useEffect(() => {
    const store = scope.useMarketplaceStore.getState()
    if (!store.skills && !store.skillsLoading) void store.loadSkills(false, true)
  }, [scope.useMarketplaceStore])
  if (!builtInSkills || builtInSkills.length === 0) return null
  return (
    <section className="mx-group">
      <h3>
        {t('builtin.facts.skills')}
        <small>{builtInSkills.length}</small>
      </h3>
      <div className="mx-list">
        {builtInSkills.map((skill: BuiltinSkill) => {
          const group = skill.group ?? BUILTIN_SKILL_GROUP[skill.name]
          const disabledByGroup =
            skill.disabledByGroup === true ||
            (group !== undefined && disabledGroups.includes(group))
          const enabled = !disabledByGroup && !disabledBuiltinSkills.includes(skill.name)
          const open = () =>
            openMarketplace({ item: builtinSkillItemKey(skill.name), tab: 'installed' })
          return (
            <div
              key={skill.name}
              className="mx-row"
              data-plain=""
              data-dim={!enabled ? '' : undefined}
            >
              <button type="button" className="mx-row__btn" onClick={open}>
                <span className="mx-row__text">
                  <b>{displayTitle(skill.name)}</b>
                  <small>
                    {disabledByGroup ? t('skills.disabledByMcp') : skill.description || skill.name}
                  </small>
                </span>
              </button>
              <div className="mx-row__end">
                <SettingSwitch
                  label={t('listing.switch', { name: displayTitle(skill.name) })}
                  checked={enabled}
                  disabled={disabledByGroup}
                  onChange={(on) => void setBuiltinSkillOn(scope, skill.name, on)}
                />
                <button
                  type="button"
                  className="mx-row__chev-btn"
                  aria-label={t('mcp.openNamed', { name: displayTitle(skill.name) })}
                  onClick={open}
                >
                  <Icon icon={ArrowRight01Icon} size={15} />
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

function Facts({
  onTools,
  totalTools,
  onBytes,
  skillsOn,
  skillsTotal,
  version,
}: {
  onTools: number
  totalTools: number
  onBytes: number
  skillsOn: number
  skillsTotal: number
  version: string | null
}) {
  const { t } = useTranslation('marketplace')
  const { agents, off } = useKettuSwitches()
  const enabledAgents = agents.filter((agent) => !off.includes(agent.id))
  return (
    <div className="k-mkt-facts k-pub-facts">
      <span>
        <small>{t('listing.facts.worksWith')}</small>
        <b className="k-mkt-facts__agents">
          {enabledAgents.slice(0, 6).map((agent) => (
            <AgentMark key={agent.id} agent={agent.id} size={15} />
          ))}
          <span className="k-mkt-facts__text">
            {enabledAgents.length === agents.length
              ? t('listing.everyAgent')
              : t('kettu.agentsSome', { on: enabledAgents.length, count: agents.length })}
          </span>
        </b>
      </span>
      <span>
        <small>{t('builtin.facts.tools')}</small>
        <b>
          {onTools === totalTools ? totalTools : `${onTools} / ${totalTools}`}
          {' · '}
          {bytes(onBytes)}
        </b>
      </span>
      <span>
        <small>{t('builtin.facts.skills')}</small>
        <b>{`${skillsOn} / ${skillsTotal}`}</b>
      </span>
      {version && (
        <span>
          <small>{t('listing.facts.version')}</small>
          <b className="k-mkt-mono">{version}</b>
        </span>
      )}
    </div>
  )
}

function BuiltinGroupCard({
  id,
  icon,
  rows,
  open,
  focused,
  filter,
  query,
  disabledBuiltinSkills,
  onToggleOpen,
}: {
  id: McpToolGroup
  icon: IconSvgElement
  rows: readonly BuiltinToolRowState[]
  open: boolean
  focused: boolean
  filter: GroupFilter
  query: string
  disabledBuiltinSkills: readonly string[]
  onToggleOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const tokenUnit = useTokenUnit()
  const scope = useHostScope()
  const isPlugins = id === 'plugins'
  const toolNames = useMemo(() => rows.map((row) => row.tool.name), [rows])
  const onCount = rows.filter((row) => !row.off).length
  const totalCount = rows.length
  const groupState = onCount === 0 ? 'off' : onCount === totalCount ? 'on' : 'partial'
  const totalBytes = rows.reduce((sum, row) => sum + row.bytes, 0)
  const onBytes = rows.reduce((sum, row) => sum + (row.off ? 0 : row.bytes), 0)
  const linkedSkill = isPlugins ? undefined : BUILTIN_GROUP_SKILL[id]
  const skillOffSolo =
    linkedSkill !== undefined && onCount > 0 && disabledBuiltinSkills.includes(linkedSkill)

  const shownRows = rows.filter(({ tool, off }) => {
    if (filter === 'on' && off) return false
    if (filter === 'off' && !off) return false
    if (query) {
      return (
        tool.name.toLowerCase().includes(query) || tool.description.toLowerCase().includes(query)
      )
    }
    return true
  })

  const runtimeNote =
    id === 'workflows'
      ? t('builtin.runtimeNote.workflows')
      : id === 'bots' || id === 'sessions'
        ? t('builtin.runtimeNote.bots')
        : id === 'plugins'
          ? t('builtin.runtimeNote.plugins')
          : null

  return (
    <div
      id={`k-builtin-group-${id}`}
      className="k-pub-group k-pub-group--interactive"
      data-state={groupState}
      data-focused={focused ? '' : undefined}
    >
      <div className="k-pub-group__head">
        <button
          type="button"
          className="k-pub-group__toggle"
          aria-expanded={open}
          aria-label={t('builtin.expandGroup', { name: t(`builtin.groups.${id}`) })}
          onClick={onToggleOpen}
        >
          <Icon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={13} />
        </button>
        <Icon icon={icon} size={15} />
        <button type="button" className="k-pub-group__title-btn" onClick={onToggleOpen}>
          <span className="k-pub-group__title-line">
            <b>{t(`builtin.groups.${id}`)}</b>
            <span className="k-pub-count" data-partial={groupState === 'partial' ? '' : undefined}>
              {onCount === totalCount ? totalCount : `${onCount}/${totalCount}`}
            </span>
            {linkedSkill && groupState === 'off' && (
              <span className="k-v2-tag">{t('builtin.skillLinkedOff', { name: linkedSkill })}</span>
            )}
            {linkedSkill && skillOffSolo && (
              <span className="k-v2-tag" data-tone="attention">
                {t('builtin.skillSoloOff', { name: linkedSkill })}
              </span>
            )}
            {linkedSkill && groupState !== 'off' && !skillOffSolo && (
              <span className="k-v2-tag" data-tone="accent">
                {linkedSkill}
              </span>
            )}
            {id === 'marketplace' && (
              <span className="k-pub-group__hint">{t('builtin.whileSignedIn')}</span>
            )}
          </span>
        </button>
        <span className="k-pub-group__cost">
          {groupState === 'off'
            ? t('builtin.groupSaved', { tokens: tokens(tokensOf(totalBytes), tokenUnit) })
            : t('builtin.groupTokens', { tokens: tokens(tokensOf(onBytes), tokenUnit) })}
        </span>
        {!isPlugins && (
          <SettingSwitch
            label={t('builtin.groupSwitch', { name: t(`builtin.groups.${id}`) })}
            checked={onCount > 0}
            onChange={(checked) => void setBuiltinMcpGroupOn(scope, id, toolNames, checked)}
          />
        )}
      </div>

      {open && (
        <div className="k-pub-group__drawer">
          {(runtimeNote || linkedSkill) && (
            <div className="k-pub-group__drawer-meta">
              <span>{runtimeNote ?? t('builtin.groupDrawerHint')}</span>
              {linkedSkill && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    openMarketplace({
                      item: builtinSkillItemKey(linkedSkill),
                      tab: 'installed',
                      subtab: 'skills',
                    })
                  }
                >
                  {t('builtin.openLinkedSkill', { name: linkedSkill })}
                </Button>
              )}
            </div>
          )}
          <div className="k-pub-tools k-pub-tools--interactive">
            {shownRows.map(({ tool, off, bytes: size }) => {
              const desc =
                id === 'marketplace'
                  ? t(`builtin.marketTools.${tool.name}`, { defaultValue: tool.description })
                  : tool.description
              return (
                <div key={tool.name} className="k-pub-tool-row" data-off={off ? '' : undefined}>
                  {!isPlugins ? (
                    <SettingSwitch
                      label={t('mcp.page.toolSwitch', { name: tool.name })}
                      checked={!off}
                      onChange={(checked) =>
                        void setBuiltinMcpToolOn(scope, id, toolNames, tool.name, checked)
                      }
                    />
                  ) : (
                    <span className="k-pub-tool-row__spacer" aria-hidden />
                  )}
                  <span className="k-pub-tool-row__main">
                    <code className="k-mkt-mono" data-selectable="">
                      {tool.name}
                    </code>
                    {desc && <small>{desc}</small>}
                  </span>
                  <span className="k-pub-tool-row__tags">
                    {tool.alwaysLoad && (
                      <span
                        className="k-mcp-tag"
                        data-tag="eager"
                        title={t('builtin.tag.eagerTip')}
                      >
                        {t('builtin.tag.eager')}
                      </span>
                    )}
                    {tool.core && (
                      <span className="k-mcp-tag" data-tag="core" title={t('builtin.tag.coreTip')}>
                        {t('builtin.tag.core')}
                      </span>
                    )}
                    {tool.asks && (
                      <span className="k-pub-state" data-tone="attention">
                        {t('builtin.waits')}
                      </span>
                    )}
                    {tool.readOnly && (
                      <span className="k-mcp-tag" data-tag="read-only">
                        {t('mcp.page.tag.read-only')}
                      </span>
                    )}
                  </span>
                  <span className="k-pub-tool-row__bytes">{bytes(size)}</span>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

/** 右侧栏：按 Agent 上下文估算、按智能体整服开关、以及内置服务元数据。 */
function Side({
  summary,
}: {
  summary: {
    onTokens: number
    savedTokens: number
    directOnTokens: number
    directSavedTokens: number
    eagerOn: number
    eagerTotal: number
    coreOn: number
    coreTotal: number
    skillsOn: number
    skillsTotal: number
  }
}) {
  const { t } = useTranslation('marketplace')
  const tokenUnit = useTokenUnit()
  const { hostId } = useHostScope()
  const hostName = useHostName()
  useShowsPublished()
  const published = usePublishedStore()
  const account = published((s) => s.account)
  const { agents, off, error, set } = useKettuSwitches()
  const runs =
    hostId === null
      ? t(isMac ? 'builtin.side.runsMac' : 'builtin.side.runsComputer')
      : t('builtin.side.runsOn', { host: hostName(hostId) })
  return (
    <aside className="k-pub-aside">
      <div className="k-mkt-side">
        <h4 className="k-pub-aside__title">{t('builtin.contextCard.title')}</h4>
        <dl className="k-pub-cost-list">
          <div>
            <dt>{t('builtin.contextCard.fullSchema')}</dt>
            <dd>
              ~{tokens(summary.onTokens, tokenUnit)}
              {summary.savedTokens > 0 && (
                <em className="k-pub-cost-saved">(-{tokens(summary.savedTokens, tokenUnit)})</em>
              )}
            </dd>
          </div>
          <div>
            <dt>{t('builtin.contextCard.tieredDirect')}</dt>
            <dd>
              ~{tokens(summary.directOnTokens, tokenUnit)}
              {summary.directSavedTokens > 0 && (
                <em className="k-pub-cost-saved">
                  (-{tokens(summary.directSavedTokens, tokenUnit)})
                </em>
              )}
            </dd>
          </div>
          <div>
            <dt>{t('builtin.contextCard.claudeEager')}</dt>
            <dd>{`${summary.eagerOn} / ${summary.eagerTotal}`}</dd>
          </div>
          <div>
            <dt>{t('builtin.contextCard.agyCore')}</dt>
            <dd>{`${summary.coreOn} / ${summary.coreTotal}`}</dd>
          </div>
          <div>
            <dt>{t('builtin.contextCard.skills')}</dt>
            <dd>{`${summary.skillsOn} / ${summary.skillsTotal}`}</dd>
          </div>
        </dl>
        <p className="k-pub-note">{t('builtin.contextCard.note')}</p>
        <Button
          size="sm"
          variant="secondary"
          className="k-pub-cost-action"
          onClick={() => openMarketplace({ tab: 'installed', subtab: 'skills' })}
        >
          {t('builtin.contextCard.manageSkills')}
        </Button>
      </div>

      <div className="k-mkt-side" style={{ '--i': 1 } as CSSProperties}>
        <h4 className="k-pub-aside__title">{t('builtin.useIn')}</h4>
        {error && (
          <p role="alert" className="k-mkt-error">
            {error}
          </p>
        )}
        <div className="k-mkt-switches">
          {agents.map((agent) => (
            <AgentSwitchRow
              key={agent.id}
              agentId={agent.id}
              off={off.includes(agent.id)}
              set={set}
            />
          ))}
        </div>
        <p className="k-pub-note">{t('builtin.useInNote')}</p>
      </div>

      <div className="k-mkt-side" style={{ '--i': 2 } as CSSProperties}>
        <dl>
          <dt>{t('listing.side.publisher')}</dt>
          <dd>
            Kettu
            <OfficialBadge />
          </dd>
          <dt>{t('published.listing.side.kind')}</dt>
          <dd>{t('builtin.side.kindValue')}</dd>
          <dt>{t('builtin.side.runs')}</dt>
          <dd>{runs}</dd>
          <dt>{t('builtin.side.signedIn')}</dt>
          <dd>{account ? account.email : t('builtin.side.notSignedIn')}</dd>
        </dl>
      </div>
    </aside>
  )
}
