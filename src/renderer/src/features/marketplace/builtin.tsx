// Built into Kettu page: plain-language overview of Kettu's own tools, grouped with per-group
// switches, expandable individual tool controls, Preset menu, agent toggles, up-front vs on-demand
// context readout, and external MCP client access.

import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Brain01Icon,
  BrowserIcon,
  Cancel01Icon,
  CommandLineIcon,
  ComputerIcon,
  ComputerTerminal01Icon,
  Flag01Icon,
  Flowchart01Icon,
  InformationCircleIcon,
  Message01Icon,
  MoreHorizontalIcon,
  Note01Icon,
  PlugSocketIcon,
  PuzzleIcon,
  Settings02Icon,
  Share01Icon,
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
import { resolveExternalMcpSettings, type ExternalMcpStatus } from '@shared/external-mcp'
import {
  BUILTIN_GROUP_SKILL,
  isBuiltinToolDisabled,
  matchBuiltinPreset,
  type BuiltinMcpPresetId,
  type KettuBuiltinGroup,
} from '@shared/kettu-builtin'
import {
  BUILTIN_GROUPS_INITIAL_VISIBLE,
  BUILTIN_GROUP_DISPLAY_ORDER,
  summarizeBuiltinContext,
} from '@shared/marketplace-installed'
import { tokensOf } from '@shared/mcp-insight'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BrandIcon } from '@renderer/components/brand'
import { Dialog, DialogContent } from '@renderer/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { tokens } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import {
  applyBuiltinMcpPreset,
  setBuiltinMcpGroupOn,
  setBuiltinMcpToolOn,
  takePendingBuiltinFocusGroup,
} from './actions'
import { ExternalMcpSection } from './external-mcp'
import { useKettuSwitches } from './hooks'
import {
  InstalledStatePill,
  ItemFactsStrip,
  WorksWithValue,
  type FactItem,
} from './item-page-parts'
import { backLabelForTab } from './item-page-model'
import { MarketRailToggleButton } from './market-rail'
import { useMarketRailContext } from './market-rail-context'
import { VerifiedBadge } from './market-card'
import { builtinSkillItemKey } from './model'
import { ListingFrame, ListingSkeleton, MarketAway } from './parts'

const GROUP_ICONS: Record<McpToolGroup, IconSvgElement> = {
  sessions: Message01Icon,
  artifacts: StackStarIcon,
  browser: BrowserIcon,
  terminal: ComputerTerminal01Icon,
  routines: TimeScheduleIcon,
  bots: UserMultipleIcon,
  devices: SmartPhone01Icon,
  marketplace: Store01Icon,
  memory: Brain01Icon,
  workflows: Flowchart01Icon,
  genui: SparklesIcon,
  plan: Note01Icon,
  mcp: PlugSocketIcon,
  settings: Settings02Icon,
  computer: ComputerIcon,
  ssh: CommandLineIcon,
  reports: Flag01Icon,
  plugins: PuzzleIcon,
}

const EMPTY_GROUPS: readonly KettuBuiltinGroup[] = []
const EMPTY_STRINGS: readonly string[] = []

interface BuiltinToolRowState {
  tool: McpToolSummary
  off: boolean
  bytes: number
}

function toolBytes(tool: McpToolSummary): number {
  if (typeof tool.bytes === 'number' && tool.bytes > 0) return tool.bytes
  return new TextEncoder().encode(`${tool.name} ${tool.description}`).length + 480
}

export function BuiltinServerPage({
  tab,
  back,
  standalone = false,
}: {
  tab: MarketplaceTab
  back: () => void
  standalone?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const tokenUnit = useTokenUnit()
  const scope = useHostScope()
  const hostName = useHostName()
  const { useMcpStore, useSettingsStore } = scope
  const status = useMcpStore((s) => s.status)
  const load = useMcpStore((s) => s.load)
  const disabledGroups = useSettingsStore(
    (s) => s.settings.mcp.kettu.disabledGroups ?? EMPTY_GROUPS,
  )
  const disabledTools = useSettingsStore((s) => s.settings.mcp.kettu.disabledTools ?? EMPTY_STRINGS)
  const server = status?.servers.find((s) => s.builtIn) ?? null
  const [version, setVersion] = useState<string | null>(null)
  const [initialFocus] = useState<KettuBuiltinGroup | null>(() => takePendingBuiltinFocusGroup())
  const [expanded, setExpanded] = useState<Set<McpToolGroup>>(() => {
    const initial = new Set<McpToolGroup>()
    if (initialFocus) initial.add(initialFocus)
    return initial
  })
  const [focusedGroup, setFocusedGroup] = useState<KettuBuiltinGroup | null>(initialFocus)
  const [showAll, setShowAll] = useState(() => {
    if (!initialFocus) return false
    const idx = BUILTIN_GROUP_DISPLAY_ORDER.indexOf(initialFocus)
    return idx >= BUILTIN_GROUPS_INITIAL_VISIBLE
  })
  const [presetOpen, setPresetOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [extDialogOpen, setExtDialogOpen] = useState(false)

  const { agents, off: offAgents, error: agentsError, set: setAgentOn } = useKettuSwitches()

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

  const { manageableTools, groupBuckets, availableBuiltinGroups } = useMemo(() => {
    const all = server?.tools ?? []
    const manageable: BuiltinToolRowState[] = []
    const buckets = new Map<McpToolGroup, BuiltinToolRowState[]>()
    const available = new Set<KettuBuiltinGroup>()

    for (const tool of all) {
      if (tool.locked) continue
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
      groupBuckets: buckets,
      availableBuiltinGroups: available,
    }
  }, [server?.tools, filterConfig])

  const contextSummary = useMemo(() => {
    let onBytes = 0
    let eagerOnBytes = 0
    let coreOnBytes = 0

    for (const row of manageableTools) {
      if (row.tool.group === 'plugins' || row.off) continue
      onBytes += row.bytes
      if (row.tool.alwaysLoad) eagerOnBytes += row.bytes
      if (row.tool.core) coreOnBytes += row.bytes
    }

    let groupsOn = 0
    for (const group of availableBuiltinGroups) {
      const rows = groupBuckets.get(group) ?? []
      if (rows.some((row) => !row.off)) groupsOn++
    }

    const onTokens = tokensOf(onBytes)
    const upfrontRaw = Math.max(tokensOf(eagerOnBytes), tokensOf(coreOnBytes))
    const upfrontTokens =
      upfrontRaw > 0 ? Math.min(onTokens, upfrontRaw) : Math.round(onTokens * 0.24)

    return summarizeBuiltinContext({
      groupsOn,
      groupsTotal: availableBuiltinGroups.size,
      onTokens,
      upfrontTokens,
    })
  }, [manageableTools, availableBuiltinGroups, groupBuckets])

  const activePreset = useMemo(
    () => matchBuiltinPreset(filterConfig, availableBuiltinGroups),
    [filterConfig, availableBuiltinGroups],
  )

  const rail = useMarketRailContext()
  const backLabel = backLabelForTab(tab, t)

  if (!server) {
    if (standalone) {
      return (
        <div className="ui-as-integrations k-mkt-listing mx" data-standalone="">
          {rail.mode === 'hidden' && (
            <div className="mx-crumb-row">
              <MarketRailToggleButton />
            </div>
          )}
          <MarketAway>
            <ListingSkeleton />
          </MarketAway>
        </div>
      )
    }
    return (
      <ListingFrame back={back} label={backLabel} crumb={t('redesign.installed.builtIntoKettu')}>
        <ListingSkeleton />
      </ListingFrame>
    )
  }

  const orderedGroups = BUILTIN_GROUP_DISPLAY_ORDER.filter((id) => {
    const rows = groupBuckets.get(id)
    return Boolean(rows && rows.length > 0)
  })
  const visibleGroups = showAll
    ? orderedGroups
    : orderedGroups.slice(0, BUILTIN_GROUPS_INITIAL_VISIBLE)
  const hiddenCount = Math.max(0, orderedGroups.length - visibleGroups.length)

  const enabledAgentCount = agents.filter((agent) => !offAgents.includes(agent.id)).length
  const allAgentsOff = agents.length > 0 && enabledAgentCount === 0
  const allAgentsOn = agents.length === 0 || enabledAgentCount === agents.length

  const heroStateLabel = allAgentsOff
    ? t('builtinPage.offForAllAgents')
    : allAgentsOn
      ? t('builtinPage.onForAllAgents')
      : t('builtinPage.onForSomeAgents', { on: enabledAgentCount, total: agents.length })

  const worksWithLabel = allAgentsOn
    ? t('itemPage.allAgents')
    : t('kettu.agentsSome', { on: enabledAgentCount, count: agents.length })

  const runsLabel =
    scope.hostId === null
      ? t('builtinPage.facts.insideKettu')
      : t('builtinPage.facts.insideKettuOn', { host: hostName(scope.hostId) })

  const facts: FactItem[] = [
    { label: t('listing.facts.worksWith'), value: <WorksWithValue label={worksWithLabel} /> },
    {
      label: t('builtinPage.facts.turnedOn'),
      value: t('builtinPage.facts.groupsOfTotal', {
        on: contextSummary.groupsOn,
        total: contextSummary.groupsTotal,
      }),
    },
    {
      label: t('builtinPage.facts.upFront'),
      value: t('builtinPage.facts.aboutTokens', {
        tokens: tokens(contextSummary.upfrontTokens, tokenUnit),
      }),
    },
    { label: t('redesign.item.runs'), value: runsLabel },
    ...(version
      ? [
          {
            label: t('listing.facts.version'),
            value: t('builtinPage.facts.kettuVersion', { version }),
          },
        ]
      : []),
  ]

  const toggleExpand = (id: McpToolGroup) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const body = (
    <>
      <header className="mx-hero">
        <BrandIcon size={64} icon="kettu" className="k-mkt-kettu-tile" />
        <div className="mx-hero__text">
          <h1>{t('builtinPage.title')}</h1>
          <div className="mx-hero__by">
            <span className="mx-hero__pub">
              Kettu
              <VerifiedBadge />
            </span>
            <span>{t('kettu.builtIn')}</span>
            <span>{t('builtinPage.updatesWithKettu')}</span>
          </div>
          <p className="mx-hero__desc">{t('builtinPage.summary')}</p>
        </div>
        <div className="mx-hero__act">
          <InstalledStatePill label={heroStateLabel} tone={allAgentsOff ? 'off' : 'ok'} />
          <Popover open={moreOpen} onOpenChange={setMoreOpen}>
            <PopoverTrigger
              render={
                <Button
                  size="md"
                  variant="ghost"
                  aria-label={t('listing.more', { name: t('builtinPage.title') })}
                  aria-expanded={moreOpen}
                  icon={<Icon icon={MoreHorizontalIcon} size={16} />}
                />
              }
            />
            <PopoverContent align="end" sideOffset={6} className="mx-menu">
              <div role="menu" aria-label={t('listing.more', { name: t('builtinPage.title') })}>
                <button
                  type="button"
                  role="menuitem"
                  className="mx-mi"
                  onClick={() => {
                    setMoreOpen(false)
                    void applyBuiltinMcpPreset(scope, 'full', availableBuiltinGroups)
                  }}
                >
                  <span>{t('builtinPage.turnAllOn')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="mx-mi"
                  onClick={() => {
                    setMoreOpen(false)
                    void applyBuiltinMcpPreset(scope, 'coding', availableBuiltinGroups)
                  }}
                >
                  <span>
                    {t('builtinPage.presetLabel')}: {t('builtinPage.presets.coding')}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="mx-mi"
                  onClick={() => {
                    setMoreOpen(false)
                    void applyBuiltinMcpPreset(scope, 'minimal', availableBuiltinGroups)
                  }}
                >
                  <span>
                    {t('builtinPage.presetLabel')}: {t('builtinPage.presets.minimal')}
                  </span>
                </button>
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </header>

      <ItemFactsStrip facts={facts} />

      <div className="mx-cols">
        <div className="mx-main">
          <section>
            <div className="mx-sec-head">
              <h2>{t('builtinPage.whatAgentsCanDo')}</h2>
              <span className="mx-sec-head__end">
                <Popover open={presetOpen} onOpenChange={setPresetOpen}>
                  <PopoverTrigger
                    render={
                      <button type="button" className="mx-bi-drop" aria-expanded={presetOpen} />
                    }
                  >
                    <span>{t('builtinPage.presetLabel')}</span>
                    <b>{t(`builtinPage.presets.${activePreset ?? 'custom'}`)}</b>
                    <Icon icon={ArrowDown01Icon} size={13} />
                  </PopoverTrigger>
                  <PopoverContent align="end" sideOffset={6} className="mx-menu">
                    <div role="menu" aria-label={t('builtinPage.presetLabel')}>
                      {(['full', 'coding', 'minimal'] as BuiltinMcpPresetId[]).map((presetId) => (
                        <button
                          key={presetId}
                          type="button"
                          role="menuitemradio"
                          aria-checked={activePreset === presetId}
                          className="mx-mi"
                          data-selected={activePreset === presetId || undefined}
                          onClick={() => {
                            setPresetOpen(false)
                            void applyBuiltinMcpPreset(scope, presetId, availableBuiltinGroups)
                          }}
                        >
                          <span>{t(`builtinPage.presets.${presetId}`)}</span>
                        </button>
                      ))}
                    </div>
                  </PopoverContent>
                </Popover>
              </span>
            </div>

            <div className="mx-bi-card">
              {visibleGroups.map((id) => {
                const rows = groupBuckets.get(id) ?? []
                return (
                  <BuiltinGroupRow
                    key={id}
                    id={id}
                    icon={GROUP_ICONS[id]}
                    rows={rows}
                    open={expanded.has(id)}
                    focused={focusedGroup === id}
                    onToggleOpen={() => toggleExpand(id)}
                  />
                )
              })}
            </div>

            {orderedGroups.length > BUILTIN_GROUPS_INITIAL_VISIBLE && (
              <div className="mx-bi-loadmore">
                <Button size="md" variant="secondary" onClick={() => setShowAll((v) => !v)}>
                  {showAll
                    ? t('builtinPage.showFewer')
                    : t('builtinPage.showMore', { count: hiddenCount })}
                </Button>
              </div>
            )}

            <p className="mx-bi-help">
              <Icon icon={InformationCircleIcon} size={14} />
              <span>{t('builtinPage.guideNote')}</span>
            </p>
          </section>
        </div>

        <aside className="mx-side">
          <WhoCanUseRail
            agents={agents}
            offAgents={offAgents}
            error={agentsError}
            onToggle={setAgentOn}
          />
          <ContextRail summary={contextSummary} />
          <OtherAppsRail
            status={status?.external}
            dialogOpen={extDialogOpen}
            onDialogOpenChange={setExtDialogOpen}
          />
        </aside>
      </div>
    </>
  )

  if (standalone) {
    return (
      <div className="ui-as-integrations k-mkt-listing mx" data-standalone="">
        {rail.mode === 'hidden' && (
          <div className="mx-crumb-row">
            <MarketRailToggleButton />
          </div>
        )}
        <MarketAway>{body}</MarketAway>
      </div>
    )
  }

  return (
    <ListingFrame back={back} label={backLabel} crumb={t('redesign.installed.builtIntoKettu')} rise>
      {body}
    </ListingFrame>
  )
}

function BuiltinGroupRow({
  id,
  icon,
  rows,
  open,
  focused,
  onToggleOpen,
}: {
  id: McpToolGroup
  icon: IconSvgElement
  rows: readonly BuiltinToolRowState[]
  open: boolean
  focused: boolean
  onToggleOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const tokenUnit = useTokenUnit()
  const scope = useHostScope()
  const isPlugins = id === 'plugins'
  const toolNames = useMemo(() => rows.map((row) => row.tool.name), [rows])
  const onCount = rows.filter((row) => !row.off).length
  const totalCount = rows.length
  const totalBytes = rows.reduce((sum, row) => sum + row.bytes, 0)
  const onBytes = rows.reduce((sum, row) => sum + (row.off ? 0 : row.bytes), 0)
  const linkedSkill = isPlugins ? undefined : BUILTIN_GROUP_SKILL[id]

  const title = t(`builtinPage.groupNames.${id}`)
  const plainDesc = t(`builtinPage.groupDescriptions.${id}`)
  const subtitle =
    onCount === 0
      ? t('builtinPage.groupOffSaves', { tokens: tokens(tokensOf(totalBytes), tokenUnit) })
      : onCount < totalCount
        ? `${plainDesc} · ${t('builtinPage.groupPartial', { on: onCount, total: totalCount })}`
        : plainDesc

  const runtimeNote =
    id === 'workflows'
      ? t('builtin.runtimeNote.workflows')
      : id === 'bots' || id === 'sessions'
        ? t('builtin.runtimeNote.bots')
        : id === 'plugins'
          ? t('builtin.runtimeNote.plugins')
          : null

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onToggleOpen()
    }
  }

  return (
    <div
      id={`k-builtin-group-${id}`}
      className="mx-bi-group"
      data-focused={focused ? '' : undefined}
    >
      <div
        className="mx-bi-row"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={onToggleOpen}
        onKeyDown={onKeyDown}
      >
        <span className="mx-bi-gic" aria-hidden="true">
          <Icon icon={icon} size={15} />
        </span>
        <div className="mx-bi-row__text">
          <div className="mx-bi-row__name">{title}</div>
          <div className="mx-bi-row__sub">{subtitle}</div>
        </div>
        <div
          className="mx-bi-row__end"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <span className="mx-bi-cost">
            {onCount > 0 ? `~${tokens(tokensOf(onBytes), tokenUnit)}` : ''}
          </span>
          {!isPlugins && (
            <SettingSwitch
              label={t('builtin.groupSwitch', { name: title })}
              checked={onCount > 0}
              onChange={(checked) => void setBuiltinMcpGroupOn(scope, id, toolNames, checked)}
            />
          )}
          <span className="mx-bi-chev" data-open={open ? '' : undefined} aria-hidden="true">
            <Icon icon={ArrowRight01Icon} size={14} />
          </span>
        </div>
      </div>

      {open && (
        <div className="mx-bi-drawer">
          {(runtimeNote || linkedSkill) && (
            <div className="mx-bi-drawer__meta">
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
                  {t('builtinPage.openGuide')}
                </Button>
              )}
            </div>
          )}
          <div className="mx-bi-tools">
            {rows.map(({ tool, off, bytes: size }) => {
              const desc =
                id === 'marketplace'
                  ? t(`builtin.marketTools.${tool.name}`, { defaultValue: tool.description })
                  : tool.description
              return (
                <div key={tool.name} className="mx-bi-tool" data-off={off ? '' : undefined}>
                  {!isPlugins ? (
                    <SettingSwitch
                      label={t('mcp.page.toolSwitch', { name: tool.name })}
                      checked={!off}
                      onChange={(checked) =>
                        void setBuiltinMcpToolOn(scope, id, toolNames, tool.name, checked)
                      }
                    />
                  ) : (
                    <span aria-hidden="true" />
                  )}
                  <div className="mx-bi-tool__main">
                    <span className="mx-bi-tool__name">{tool.name}</span>
                    {desc && <span className="mx-bi-tool__desc">{desc}</span>}
                  </div>
                  <span className="mx-bi-tool__cost">~{tokens(tokensOf(size), tokenUnit)}</span>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function WhoCanUseRail({
  agents,
  offAgents,
  error,
  onToggle,
}: {
  agents: ReturnType<typeof useKettuSwitches>['agents']
  offAgents: ReturnType<typeof useKettuSwitches>['off']
  error: string | null
  onToggle: ReturnType<typeof useKettuSwitches>['set']
}) {
  const { t } = useTranslation('marketplace')
  const { useAgentsStore } = useHostScope()
  const byId = useAgentsStore((s) => s.byId)

  return (
    <section className="mx-side-group">
      <h3>{t('builtinPage.whoCanUse')}</h3>
      {error && (
        <p role="alert" className="k-mkt-error">
          {error}
        </p>
      )}
      <div className="mx-cardlist">
        {agents.map((agent) => {
          const status = byId[agent.id]
          const name = status?.name ?? agent.id
          const off = offAgents.includes(agent.id)
          const active = status?.kettuServer.active ?? null
          const runs = status?.kettuServer.runs ?? !off
          const takesNone = status?.capabilities.mcpHttp === false
          const note = takesNone
            ? t('kettu.agent.takesNone', { name })
            : active !== null && active !== runs
              ? t('kettu.agent.nextStart', { name })
              : null
          return (
            <div key={agent.id} className="mx-cardli mx-cardli--center">
              <span className="mx-cardli__ic" aria-hidden="true">
                <AgentMark agent={agent.id} size={16} dot={null} />
              </span>
              <div className="mx-cardli__body">
                <div className="mx-cardli__title">{name}</div>
                {note && <div className="mx-cardli__sub">{note}</div>}
              </div>
              {!takesNone && (
                <div className="mx-cardli__end">
                  <SettingSwitch
                    label={t('kettu.agent.switch', { name })}
                    checked={!off}
                    onChange={(checked) => onToggle(agent.id, checked)}
                  />
                </div>
              )}
            </div>
          )
        })}
      </div>
      <p className="mx-side-caption">{t('builtinPage.whoCanUseHelp')}</p>
    </section>
  )
}

function ContextRail({ summary }: { summary: ReturnType<typeof summarizeBuiltinContext> }) {
  const { t } = useTranslation('marketplace')
  const tokenUnit = useTokenUnit()
  const upfrontShort = tokens(summary.upfrontTokens, tokenUnit)
  const whenUsedShort = tokens(summary.whenUsedTokens, tokenUnit)

  return (
    <section className="mx-side-group">
      <h3>{t('builtinPage.contextHeading')}</h3>
      <div className="mx-ctx">
        <div className="mx-ctx__big">
          <b>~{upfrontShort}</b>
          <span>{t('builtinPage.tokensPerSession')}</span>
        </div>
        <div className="mx-ctxbar" aria-hidden="true">
          {summary.upfrontPercent > 0 && (
            <i className="mx-ctxbar__upfront" style={{ width: `${summary.upfrontPercent}%` }} />
          )}
          {summary.whenUsedPercent > 0 && (
            <i className="mx-ctxbar__lazy" style={{ width: `${summary.whenUsedPercent}%` }} />
          )}
        </div>
        <div className="mx-ctx__key">
          <span>
            <i className="mx-ctx__swatch" aria-hidden="true" />
            {t('builtinPage.upFrontKey', { tokens: upfrontShort })}
          </span>
          <span>
            <i className="mx-ctx__swatch" data-lazy="" aria-hidden="true" />
            {t('builtinPage.whenUsedKey', { tokens: whenUsedShort })}
          </span>
        </div>
        <p className="mx-ctx__note">{t('builtinPage.contextHelp')}</p>
      </div>
    </section>
  )
}

function OtherAppsRail({
  status,
  dialogOpen,
  onDialogOpenChange,
}: {
  status?: ExternalMcpStatus
  dialogOpen: boolean
  onDialogOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const { useSettingsStore, useMcpStore } = useHostScope()
  const externalSetting = useSettingsStore((s) => s.settings.mcp.kettu.external)
  const config = resolveExternalMcpSettings(externalSetting)
  const load = useMcpStore((s) => s.load)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const toggleExternal = async (next: boolean) => {
    setBusy(true)
    setError(null)
    try {
      await useSettingsStore.getState().update({ mcp: { kettu: { external: { enabled: next } } } })
      await load()
      window.setTimeout(() => void load(), 250)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const bridgeCommand = status?.bridgeCommand ?? 'kettu'
  const bridgeArgs = status?.bridgeArgs ?? ['mcp', 'connect', 'kettu']
  const stdioJson = JSON.stringify(
    { mcpServers: { kettu: { command: bridgeCommand, args: bridgeArgs } } },
    null,
    2,
  )

  const copyJson = () => {
    void navigator.clipboard?.writeText(stdioJson).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    })
  }

  return (
    <section className="mx-side-group">
      <h3>{t('marketplace:builtinPage.otherAppsHeading')}</h3>
      <div className="mx-cardlist">
        <div className="mx-cardli">
          <span className="mx-cardli__ic" aria-hidden="true">
            <Icon icon={Share01Icon} size={15} />
          </span>
          <div className="mx-cardli__body">
            <div className="mx-cardli__title">{t('marketplace:builtinPage.letOtherApps')}</div>
            <div className="mx-cardli__sub">{t('marketplace:builtinPage.letOtherAppsDesc')}</div>
          </div>
          <div className="mx-cardli__end">
            <SettingSwitch
              label={t('marketplace:builtinPage.letOtherApps')}
              checked={config.enabled}
              disabled={busy}
              onChange={(next) => void toggleExternal(next)}
            />
          </div>
        </div>
        {config.enabled && (
          <div className="mx-bi-ext-foot">
            <Button size="sm" variant="secondary" onClick={copyJson}>
              {copied
                ? t('marketplace:builtin.external.copied')
                : t('marketplace:builtin.external.copyJson')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => onDialogOpenChange(true)}>
              {t('marketplace:builtinPage.connectionDetails')}
            </Button>
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="k-mkt-error">
          {error}
        </p>
      )}

      <Dialog open={dialogOpen} onOpenChange={onDialogOpenChange}>
        <DialogContent showCloseButton={false} className="mx-sheet">
          <div className="mx-sheet__head">
            <div className="mx-sheet__ic" aria-hidden="true">
              <Icon icon={Share01Icon} size={18} />
            </div>
            <div className="mx-sheet__head-text">
              <h2>{t('marketplace:builtinPage.connectionDetailsTitle')}</h2>
              <small>{t('marketplace:builtinPage.letOtherAppsDesc')}</small>
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="mx-sheet__close"
              aria-label={t('common:actions.close')}
              icon={<Icon icon={Cancel01Icon} size={15} />}
              onClick={() => onDialogOpenChange(false)}
            />
          </div>
          <div className="mx-sheet__body">
            <ExternalMcpSection status={status} embedded />
          </div>
          <div className="mx-sheet__foot">
            <Button size="sm" variant="secondary" onClick={() => onDialogOpenChange(false)}>
              {t('common:actions.close')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  )
}
