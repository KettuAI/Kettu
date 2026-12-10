import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox'
import { ArrowRight01Icon, Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { AgentStatus } from '@shared/agent-host'
import { booleanConfigValue, type AgentId, type ConfigOption } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { SegmentedControl } from '@renderer/components/segmented-control'
import { Button } from '@renderer/components/ui/button'
import {
  Combobox,
  ComboboxCollection,
  ComboboxContent,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxSeparator,
  ComboboxTrigger,
  useComboboxFilter,
} from '@renderer/components/ui/combobox'
import { InputGroupAddon } from '@renderer/components/ui/input-group'
import { Separator } from '@renderer/components/ui/separator'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import { ChoiceName } from '@renderer/features/session/composer/control-row'
import { EffortDial } from '@renderer/features/session/composer/effort-dial'
import {
  dialStops,
  shownLevel,
  type SelectOption,
} from '@renderer/features/session/composer/levels'
import {
  defaultUses,
  shownChoice,
  shownValue,
  splitChoiceName,
} from '@renderer/features/session/composer/model-list'
import { ModelMark } from '@renderer/features/session/composer/model-mark'
import { SwitchRows } from '@renderer/features/session/composer/switch-rows'
import { harnessProblem, shortLabel } from '@renderer/features/agents/harness-problem'
import { FixButton } from '@renderer/features/agents/fix-button'
import { fixAction } from '@renderer/features/agents/problem-fix'
import { listedInstalled } from '@renderer/features/agents/readiness'
import { Ring } from '@renderer/features/session/composer/usage'
import { planReset } from '@renderer/features/sidebar/plan-usage'
import { confirmCliUpdate } from '@renderer/features/updates/command-confirm-model'
import { limitsForModel } from '@shared/plan-limits'
import { tightestLimit } from '@shared/session-groups'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import { limitLabel } from '@renderer/lib/format'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { LIMIT_TEXT, limitLevel, limitPercent, type LimitLevel } from '@renderer/lib/plan-limit'
import { newestLimits } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import {
  agentKey,
  optionsLoaded,
  optionsOn,
  picksOf,
  preparedFor,
  useAgentOptionsStore,
  type OptionValues,
} from '@renderer/stores/agent-options'
import {
  agentName,
  agentsOn,
  usableAgents,
  useAgentsStore,
  usePlanReadings,
} from '@renderer/stores/agents'
import { useSettingsStore } from '@renderer/stores/settings'
import { refreshLimits } from '@renderer/stores/usage'
import { useHostLabel } from '@renderer/features/sidebar/host-label'
import { openAgentSettings, openHarnessSettings } from '@renderer/stores/view'
import {
  agentLists,
  agentNeed,
  canStart,
  isMoreKey,
  itemKey,
  menuAgents,
  menuGroups,
  moreKey,
  parseItemKey,
  preparedConfig,
  startConfig,
  type MenuAgent,
  type MenuGroup,
} from './start-options'
import { limitsOf } from './agent-tag'
import { readFirstOptions, refreshOnMenu, retryPrepare, setOption } from './prepared'
import { useStartConfig } from './use-start-config'
import { Glyph } from '@renderer/features/shell/glyph'

const isSelect = (o: ConfigOption | undefined): o is SelectOption =>
  !!o && o.type === 'select' && !!o.choices?.length

/**
 * The composer's agent-and-model button and its menu: the agents on a rail, the shown agent's
 * models with its reasoning level and switches beside them, and one search over both. Choosing a
 * model chooses its agent with it. With `modelOnly`, the chosen agent's models alone, under a
 * button that names the model and its level.
 */
export function AgentMenu({
  agentId,
  onChoose,
  values,
  liveConfig,
  onValues,
  folderless = false,
  hostId = null,
  modelOnly = false,
  defaultOpen = false,
  onClose,
  emptyLabel,
  triggerClassName,
  label: buttonLabel,
  only,
  action = null,
  trigger,
  align = 'end',
}: {
  agentId: AgentId | null
  onChoose: (agentId: AgentId, model: string | null) => void
  modelOnly?: boolean
  /** The button's label while no agent is chosen, in place of "Choose an agent". */
  emptyLabel?: ReactNode
  triggerClassName?: string
  /** The button's accessible name, in place of "Agent and model". */
  label?: string
  /** The agents it lists, when only some can do the work. */
  only?: (status: AgentStatus) => boolean
  /** An action under the list that answers for the menu, such as going back to Auto. */
  action?: { label: string; icon: ReactNode; onSelect: () => void } | null
  /** Optional custom trigger button rendered directly via Base UI Combobox.Trigger. */
  trigger?: ReactElement
  /** Horizontal alignment of the popup relative to the trigger. */
  align?: 'start' | 'center' | 'end'
  /** Opens as it mounts, for a menu another control opened in its place. */
  defaultOpen?: boolean
  /** It closed, chosen or not, for Base UI's reason, or none when it closed itself. */
  onClose?: (reason?: string) => void
  /**
   * The option values of the menu's own agent, when the caller keeps them itself, as a routine
   * does; without them the menu shows and sets New session's picks.
   */
  values?: OptionValues
  /** 已有会话的实时配置；当菜单展示该会话自身 Agent 时优先采用，避免缓存回退与真实会话状态脱节。 */
  liveConfig?: readonly ConfigOption[]
  /** With `values`, each change to them; the caller saves it. */
  onValues?: (optionId: string, value: string | boolean) => void
  /** New session has no folder yet, so an agent shown with no options cached reads them once. */
  folderless?: boolean
  /** The other host New session's project is on, whose agents the menu lists; null for this computer. */
  hostId?: string | null
}) {
  const { t } = useTranslation('session')
  const hostLabel = useHostLabel(hostId)
  const statuses = useAgentsStore(
    useShallow((s) => {
      const { order, byId } = agentsOn(s, hostId)
      const listed = menuAgents(usableAgents(order, byId), true).filter(
        (status) => !only || only(status),
      )
      return modelOnly ? listed.filter((status) => status.id === agentId) : listed
    }),
  )
  // This computer's agents are read after launch: until then the list is loading, not empty.
  const agentsRead = useAgentsStore((s) => hostId !== null || s.loaded)
  const entries = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const picks = useAgentOptionsStore((s) => s.picks)
  const loaded = useAgentOptionsStore((s) => optionsLoaded(s, hostId))
  const prepared = useAgentOptionsStore((s) => s.prepared)
  const customModelsByAgent = useSettingsStore((s) => s.settings.workflow.customModels)
  const [open, setOpen] = useState(false)
  const [shown, setShown] = useState<AgentId | null>(agentId)
  // Opened before the agents were read, it shows one once they are.
  if (open && shown === null && agentsRead && statuses.length > 0) {
    setShown(firstShown(statuses, agentId))
  }
  const shownPrepared = shown ? preparedFor({ prepared }, hostId, shown) : null
  const firstRead = useAgentOptionsStore((s) =>
    shown ? s.firstReads[agentKey(hostId, shown)] : undefined,
  )
  const [query, setQuery] = useState('')
  // The agent whose older models the list shows.
  const [expanded, setExpanded] = useState<AgentId | null>(null)
  const { contains } = useComboboxFilter()
  const body = useRef<HTMLDivElement>(null)
  const rail = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<{ rail: number; height: number } | null>(null)

  const liveOwn = liveConfig && liveConfig.length > 0 ? liveConfig : undefined
  const configs = useMemo(() => {
    const map = new Map<AgentId, ConfigOption[]>()
    for (const status of statuses) {
      let base: ConfigOption[] | null = null
      if (liveOwn && status.id === agentId) {
        base = [...liveOwn]
      } else {
        const entry = entries[status.id]
        const live = preparedFor({ prepared }, hostId, status.id)?.summary?.prepared
        const own = values && status.id === agentId ? values : picksOf({ picks }, hostId, status.id)
        if (live) {
          base = preparedConfig(live.config, entry?.levels ?? {}, own, entry?.noLevels)
        } else if (entry) {
          base = startConfig(entry, own)
        }
      }
      if (!base) continue
      // 将用户保存的自定义/中转模型 ID（及当前已选中的未列出模型）合并进统一选择器。
      const saved = customModelsByAgent?.[status.id] ?? []
      const own = values && status.id === agentId ? values : picksOf({ picks }, hostId, status.id)
      const enriched = base.map((opt) => {
        if (opt.category !== 'model' || opt.type !== 'select') return opt
        const existing = opt.choices ?? []
        const activeVal = typeof own?.[opt.id] === 'string' ? (own[opt.id] as string) : null
        const extraIds = [...saved, ...(activeVal ? [activeVal] : [])].filter(
          (id, idx, arr) =>
            id.trim() !== '' && arr.indexOf(id) === idx && !existing.some((c) => c.value === id),
        )
        if (extraIds.length === 0) return opt
        return {
          ...opt,
          ...(activeVal && extraIds.includes(activeVal) ? { value: activeVal } : {}),
          choices: [
            ...existing,
            ...extraIds.map((id) => ({
              value: id,
              name: `Custom/${id}`,
              group: 'Custom',
              modelId: id,
            })),
          ],
        }
      })
      map.set(status.id, enriched)
    }
    return map
  }, [statuses, entries, picks, prepared, values, liveOwn, agentId, hostId, customModelsByAgent])
  const agents: MenuAgent[] = statuses.map((status) => {
    const model = configs.get(status.id)?.find((o) => o.category === 'model')
    const entry = entries[status.id]
    return {
      agentId: status.id,
      name: status.name,
      model: isSelect(model) ? model : null,
      kept: { pinned: entry?.pinned, recent: entry?.recent },
      choosable: canStart(status),
    }
  })
  const groups = menuGroups(agents, shown, query, contains, expanded)
  // Every item, so the chosen one's label resolves while the list shows another agent.
  const allGroups = useMemo<MenuGroup[]>(
    () =>
      agents.map((a) => {
        const lists = agentLists(a)
        if (!lists) return { agentId: a.agentId, items: [itemKey(a.agentId, null)] }
        return {
          agentId: a.agentId,
          items: [
            ...lists.all.map((r) => itemKey(a.agentId, r.value)),
            ...(lists.more.length > 0 ? [moreKey(a.agentId)] : []),
          ],
        }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- agents is derived from these
    [statuses, configs],
  )
  const chosenAgent = agentId ? agents.find((a) => a.agentId === agentId) : undefined
  const chosenModel = chosenAgent?.model
  const chosenLists = chosenAgent ? agentLists(chosenAgent) : null
  const value = agentId
    ? itemKey(
        agentId,
        chosenModel
          ? (shownValue(chosenModel.choices ?? [], String(chosenModel.value)) ?? null)
          : null,
      )
    : null
  const searching = query.trim().length > 0
  const visibleRail = searching
    ? statuses.filter((s) => groups.some((g) => g.agentId === s.id))
    : statuses

  const shownStatus = statuses.find((s) => s.id === shown)
  const shownNeed = shownStatus ? agentNeed(shownStatus) : null
  useEffect(() => {
    // Only this computer's agents are read without a folder.
    if (!open || !folderless || hostId !== null || !shown || !loaded) return
    if (shownNeed === 'sign-in' || shownNeed === 'failed' || shownNeed === 'update') return
    if (shownNeed === 'blocked') return
    void readFirstOptions(hostId, shown)
  }, [open, folderless, hostId, shown, loaded, shownNeed])

  const label = (key: string) => {
    const { agentId: id, model } = parseItemKey(key)
    const choices = agents.find((a) => a.agentId === id)?.model?.choices
    const choice = choices && model !== null ? shownChoice(choices, model) : undefined
    return choice ? `${agentName(id, hostId)} ${choice.name}` : agentName(id, hostId)
  }

  const onOpenChange = (next: boolean, details?: { reason: string }) => {
    setOpen(next)
    if (!next) {
      setQuery('')
      setSize(null)
      onClose?.(details?.reason)
      return
    }
    setShown(agentsRead ? firstShown(statuses, agentId) : null)
    // A chosen model the main list leaves out shows under More models, opened.
    const hidden = !!chosenLists?.chosen && !chosenLists.main.includes(chosenLists.chosen)
    setExpanded(hidden ? agentId : null)
    for (const status of statuses) {
      if (status.state !== 'ready' || !status.capabilities.reports) continue
      refreshLimits(status.id, hostId).catch((error: unknown) =>
        console.warn(`Could not read the plan limits: ${errorMessage(error)}`),
      )
    }
    refreshOnMenu(
      hostId,
      statuses.filter((s) => s.state === 'ready').map((s) => s.id),
    )
  }

  // Keep the rail and pane steady while searching or switching agents so the popup never shrinks
  // out from under the pointer when anchored above its trigger.
  const onQuery = (next: string) => {
    if (!searching && next.trim() && body.current && rail.current) {
      const railWidth = rail.current.offsetWidth
      const bodyHeight = body.current.offsetHeight
      setSize((prev) => ({
        rail: railWidth,
        height: Math.max(prev?.height ?? 0, bodyHeight),
      }))
    }
    setQuery(next)
  }

  const close = () => onOpenChange(false)

  const openedAtMount = useRef(false)
  useEffect(() => {
    if (!defaultOpen || openedAtMount.current) return
    openedAtMount.current = true
    onOpenChange(true)
  })

  // A caller that keeps the values itself hears of the changes to its own agent; another agent's
  // changes are only a look at it until one of its models is chosen.
  const pickOption = (id: AgentId, optionId: string, value: string | boolean) => {
    if (onValues && id === agentId) onValues(optionId, value)
    else setOption(hostId, id, optionId, value)
  }

  return (
    // Marks inside show this host's agents, the second-account dots included.
    <AgentMarkHost.Provider value={hostId}>
      <Combobox
        items={allGroups}
        filteredItems={groups}
        filter={null}
        value={value}
        onValueChange={(key: string | null, details) => {
          if (!key) return
          if (isMoreKey(key)) {
            // The row only shows or hides the older models, so the menu stays open.
            details.cancel()
            const { agentId: id } = parseItemKey(key)
            setExpanded((current) => (current === id ? null : id))
            return
          }
          const choice = parseItemKey(key)
          onChoose(choice.agentId, choice.model)
        }}
        open={open}
        onOpenChange={onOpenChange}
        inputValue={query}
        onInputValueChange={onQuery}
        itemToStringLabel={label}
        autoHighlight
      >
        {trigger ? (
          <ComboboxPrimitive.Trigger render={trigger} />
        ) : modelOnly ? (
          <ComboboxTrigger
            render={
              <Button
                variant="quiet"
                size="sm"
                aria-label={t('newSession.modelMenu.label')}
                className="h-7.5 min-w-0 shrink gap-1.25 overflow-hidden rounded-tile px-2 text-control font-normal text-tertiary"
              />
            }
          >
            <ModelButtonLabel
              agentId={agentId}
              values={values}
              liveConfig={liveOwn}
              hostId={hostId}
            />
          </ComboboxTrigger>
        ) : (
          <ComboboxTrigger
            render={
              <Button
                variant="quiet"
                size="sm"
                aria-label={buttonLabel ?? t('newSession.agentMenu.label')}
                className={cn(
                  'min-w-0 shrink gap-1 overflow-hidden px-2.25 text-control font-normal has-data-[icon=inline-end]:pr-2.25',
                  triggerClassName,
                )}
              />
            }
          >
            <AgentButtonLabel
              agentId={agentId}
              values={values}
              liveConfig={liveOwn}
              hostId={hostId}
              emptyLabel={emptyLabel}
            />
          </ComboboxTrigger>
        )}
        <ComboboxContent align={align} sideOffset={6} className="flex flex-col">
          <ComboboxInput
            showTrigger={false}
            placeholder={t(
              modelOnly ? 'newSession.modelMenu.search' : 'newSession.agentMenu.search',
            )}
            aria-label={t(
              modelOnly ? 'newSession.modelMenu.search' : 'newSession.agentMenu.search',
            )}
            spellCheck={false}
          >
            <InputGroupAddon>
              <Glyph icon={Search01Icon} className="size-3.5" />
            </InputGroupAddon>
          </ComboboxInput>
          {!agentsRead ? (
            // The rail and the pane at their own sizes, so nothing moves when the agents come.
            <div className="flex min-h-0 flex-1 p-1.5" aria-hidden>
              {!modelOnly && (
                <>
                  <div className="flex min-w-49 shrink-0 flex-col gap-1 pr-1.5">
                    {[0, 1, 2].map((i) => (
                      <Skeleton key={i} className="h-row w-full rounded-md" />
                    ))}
                  </div>
                  <Separator orientation="vertical" className="bg-border-soft" />
                </>
              )}
              <div className={cn('flex w-80 min-w-0 flex-col gap-1', !modelOnly && 'ml-1.5')}>
                {[0, 1, 2].map((i) => (
                  <Skeleton key={i} className="h-row w-full rounded-md" />
                ))}
              </div>
            </div>
          ) : statuses.length === 0 ? (
            <p className="flex-1 px-3.5 py-3 text-ui text-muted-foreground">
              {hostId === null
                ? t('newSession.noAgent')
                : t('newSession.noAgentOnHost', { host: hostLabel })}
            </p>
          ) : (
            <Tabs
              orientation="vertical"
              value={shown}
              onValueChange={(next: AgentId) => {
                if (body.current) {
                  const bodyHeight = body.current.offsetHeight
                  setSize((prev) => ({
                    rail: prev?.rail ?? rail.current?.offsetWidth ?? 0,
                    height: Math.max(prev?.height ?? 0, bodyHeight),
                  }))
                }
                setShown(next)
                setQuery('')
              }}
              className="min-h-0 flex-1 flex-row gap-0"
            >
              <div
                ref={body}
                className="flex min-h-0 flex-1 p-1.5"
                style={size ? { minHeight: size.height } : undefined}
              >
                {/* With the models alone the rail is one agent, so only its pane shows. */}
                {!modelOnly && (
                  <TabsList
                    ref={rail}
                    style={searching && size && size.rail > 0 ? { minWidth: size.rail } : undefined}
                    variant="rail"
                    activateOnFocus
                    aria-label={t('newSession.agentMenu.agents')}
                    className="max-h-[min(--spacing(96),calc(var(--available-height)---spacing(12)))] w-auto min-w-49 shrink-0 scroll-fade-y justify-start overflow-y-auto overscroll-contain pr-1.5"
                  >
                    {visibleRail.map((status) => (
                      <RailRow
                        key={status.id}
                        status={status}
                        model={agents.find((a) => a.agentId === status.id)?.model ?? undefined}
                      />
                    ))}
                  </TabsList>
                )}
                {!modelOnly && <Separator orientation="vertical" className="bg-border-soft" />}
                <TabsContent
                  value={shown ?? undefined}
                  tabIndex={-1}
                  keepMounted={false}
                  className={cn('flex w-80 min-w-0 flex-col', !modelOnly && 'ml-1.5')}
                >
                  <Pane
                    status={shownStatus ?? null}
                    hostId={hostId}
                    hostLabel={hostLabel}
                    config={shown ? (configs.get(shown) ?? null) : null}
                    agentSupportsEffort={Boolean(
                      shownStatus &&
                      (shownStatus.harnessId === 'claude-code' ||
                        Object.keys(entries[shownStatus.id]?.levels ?? {}).length > 0),
                    )}
                    loaded={loaded}
                    opening={
                      liveOwn && shown === agentId
                        ? false
                        : shownPrepared
                          ? shownPrepared.opening
                          : (firstRead?.reading ?? false)
                    }
                    failure={
                      liveOwn && shown === agentId
                        ? null
                        : shownPrepared
                          ? shownPrepared.error
                          : (firstRead?.error ?? null)
                    }
                    onRetry={
                      shownPrepared || !shown
                        ? retryPrepare
                        : () => void readFirstOptions(hostId, shown, true)
                    }
                    searching={searching}
                    expanded={expanded}
                    groups={groups}
                    agents={agents}
                    onLeave={close}
                    onOption={pickOption}
                  />
                </TabsContent>
              </div>
            </Tabs>
          )}
          {/* 当用户输入了目录中尚未列出的自定义/中转模型 ID 时，允许一键直接选用并自动保存。 */}
          {searching &&
            shownStatus &&
            canStart(shownStatus) &&
            !agents
              .find((a) => a.agentId === shownStatus.id)
              ?.model?.choices?.some((c) => c.value === query.trim()) && (
              <>
                <Separator className="bg-border-soft" />
                <div className="p-1.5">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="w-full justify-start gap-2 px-2 font-mono text-code font-normal text-foreground"
                    onClick={() => {
                      const customId = query.trim()
                      if (!customId) return
                      if (hostId === null) {
                        const prev =
                          useSettingsStore.getState().settings.workflow.customModels ?? {}
                        const list = prev[shownStatus.id] ?? []
                        if (!list.includes(customId)) {
                          void useSettingsStore
                            .getState()
                            .update({
                              workflow: {
                                customModels: {
                                  ...prev,
                                  [shownStatus.id]: [...list, customId],
                                },
                              },
                            })
                            .catch(() => {})
                        }
                      }
                      onChoose(shownStatus.id, customId)
                      close()
                    }}
                  >
                    <AgentMark agent={shownStatus.id} size={14} />
                    <span className="truncate">Use custom model “{query.trim()}”</span>
                  </Button>
                </div>
              </>
            )}
          {action && (
            <>
              <Separator className="bg-border-soft" />
              <div className="p-1.5">
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start gap-2 px-2 text-ui font-normal"
                  onClick={() => {
                    close()
                    action.onSelect()
                  }}
                >
                  {action.icon}
                  {action.label}
                </Button>
              </div>
            </>
          )}
          {/* Settings set up this computer's agents, not another host's. */}
          {hostId === null && !modelOnly && (
            <>
              <Separator className="bg-border-soft" />
              <div className="p-1.5">
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start px-2 text-ui font-normal"
                  onClick={() => {
                    close()
                    openAgentSettings(null)
                  }}
                >
                  {t('newSession.setUpAgents')}
                </Button>
              </div>
            </>
          )}
        </ComboboxContent>
      </Combobox>
    </AgentMarkHost.Provider>
  )
}

/** The agent the menu shows as it opens: its own, else the first installed one. */
function firstShown(statuses: AgentStatus[], agentId: AgentId | null): AgentId | null {
  return statuses.some((s) => s.id === agentId)
    ? agentId
    : ((statuses.find(listedInstalled) ?? statuses[0])?.id ?? null)
}

/** What the composer's button shows: the agent, the model it starts with and the level. */
function AgentButtonLabel({
  agentId,
  values,
  liveConfig,
  hostId,
  emptyLabel,
}: {
  agentId: AgentId | null
  values?: OptionValues
  liveConfig?: readonly ConfigOption[]
  hostId: string | null
  emptyLabel?: ReactNode
}) {
  const { t } = useTranslation('session')
  const start = useStartConfig(agentId, values, hostId)
  const config = liveConfig ?? start
  if (!agentId) {
    return (
      emptyLabel ?? (
        <span className="truncate text-foreground">{t('newSession.chooseAgentShort')}</span>
      )
    )
  }
  const model = config?.find((o) => o.category === 'model')
  const effort = config?.find((o) => o.category === 'thought_level')
  const modelChoice = isSelect(model) ? shownChoice(model.choices, String(model.value)) : undefined
  const modelName = isSelect(model) ? (modelChoice?.name ?? String(model.value)) : null
  const shownModelName = modelChoice ? splitChoiceName(modelChoice)[1] : modelName
  const levelName = isSelect(effort) ? shownLevel(effort, String(effort.value)) : null
  return (
    <>
      <AgentMark agent={agentId} size={14} />
      {/* On a narrow window the model's name gives way first, the agent's only after it. */}
      <span className="min-w-0 truncate text-foreground" title={agentName(agentId, hostId)}>
        {agentName(agentId, hostId)}
      </span>
      {shownModelName && (
        <span className="min-w-0 shrink-100 truncate text-secondary" title={modelName ?? undefined}>
          {shownModelName}
        </span>
      )}
      {levelName && <span className="shrink-0 text-secondary">{levelName}</span>}
    </>
  )
}

/** The model button's label: the model the session starts with, then its level. */
function ModelButtonLabel({
  agentId,
  values,
  liveConfig,
  hostId,
}: {
  agentId: AgentId | null
  values?: OptionValues
  liveConfig?: readonly ConfigOption[]
  hostId: string | null
}) {
  const { t } = useTranslation('session')
  const start = useStartConfig(agentId, values, hostId)
  const config = liveConfig ?? start
  const model = config?.find((o) => o.category === 'model')
  const effort = config?.find((o) => o.category === 'thought_level')
  const modelChoice = isSelect(model) ? shownChoice(model.choices, String(model.value)) : undefined
  const modelName = isSelect(model) ? (modelChoice?.name ?? String(model.value)) : null
  const shownModelName = modelChoice ? splitChoiceName(modelChoice)[1] : modelName
  const levelName = isSelect(effort) ? shownLevel(effort, String(effort.value)) : null
  return (
    <>
      <span className="min-w-0 truncate text-secondary" title={modelName ?? undefined}>
        {shownModelName ?? t('newSession.modelMenu.model')}
      </span>
      {levelName && <span className="shrink-0">{levelName}</span>}
    </>
  )
}

/**
 * One agent on the rail: its mark and name, then its plan usage or what it needs. Only the
 * windows that hold back `model`, the one the menu has the agent on, count; every window does
 * while it is not known.
 */
function RailRow({ status, model }: { status: AgentStatus; model: ConfigOption | undefined }) {
  const { t } = useTranslation('session')
  const now = useNow()
  const readings = usePlanReadings()
  const limits = limitsForModel(limitsOf(status, newestLimits(readings, status), model), model)
  const limit = tightestLimit(limits, now)
  const need = agentNeed(status)
  const reason = need === 'update' || need === 'blocked' ? harnessProblem(status)?.reason : null
  const trailing =
    need === 'setup'
      ? t('newSession.agentMenu.setsUp')
      : reason
        ? shortLabel(reason)
        : need === 'installing'
          ? t('newSession.agentMenu.installing')
          : need === 'failed'
            ? t('newSession.agentMenu.failed')
            : need === 'sign-in'
              ? t(
                  usesModelProviders(status)
                    ? 'newSession.agentMenu.addProvider'
                    : 'newSession.agentMenu.signIn',
                )
              : null

  return (
    <TabsTrigger
      value={status.id}
      // The shown agent takes the selected fill, as a menu's rail does.
      className="justify-start gap-2 rounded-md group-data-[variant=rail]/tabs-list:data-active:bg-selected dark:group-data-[variant=rail]/tabs-list:data-active:bg-selected"
    >
      <AgentMark agent={status.id} size={14} />
      <span className="min-w-0 flex-1 truncate text-left">{status.name}</span>
      {trailing ? (
        <span
          className={cn(
            'shrink-0 pl-2 text-xs',
            need === 'sign-in' || need === 'update'
              ? 'text-warning'
              : need === 'failed' || need === 'blocked'
                ? 'text-danger'
                : 'text-muted-foreground',
          )}
        >
          {trailing}
        </span>
      ) : (
        limit && <UsageNote limits={limits} now={now} />
      )}
    </TabsTrigger>
  )
}

const RING_TONE = {
  ok: 'limit-ok',
  warn: 'limit-warn',
  bad: 'limit-bad',
} as const satisfies Record<LimitLevel, string>

/** The tightest window's pie and percentage, with every window in the tooltip. */
function UsageNote({ limits, now }: { limits: AgentStatus['limits']; now: number }) {
  const { t } = useTranslation('session')
  const view = useLimitView()
  const limit = tightestLimit(limits, now)
  if (!limit) return null
  const level = limitLevel(limit)
  const percent = limitPercent(limit, view)
  const current = limits.filter((l) => l.resetsAt === null || l.resetsAt > now)
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              'flex shrink-0 items-center gap-1.25 pl-2 text-xs tabular',
              LIMIT_TEXT[level],
            )}
          />
        }
      >
        <Ring share={(percent ?? 0) / 100} tone={RING_TONE[level]} className="size-3" />
        {percent === null ? '—' : `${percent}%`}
      </TooltipTrigger>
      <TooltipContent side="right" className="flex flex-col items-start gap-0.5">
        {current.map((l) => {
          const reset = l.resetsAt && l.resetsAt > now ? planReset(l.resetsAt, now) : null
          const shown = limitPercent(l, view)
          const value =
            shown === null
              ? '—'
              : t(
                  view === 'left'
                    ? 'newSession.agentMenu.valueLeft'
                    : 'newSession.agentMenu.valueUsed',
                  { percent: shown },
                )
          return (
            <span key={l.window} className="tabular">
              {reset
                ? t('newSession.agentMenu.windowResets', { limit: limitLabel(l), value, reset })
                : t('newSession.agentMenu.window', { limit: limitLabel(l), value })}
            </span>
          )
        })}
      </TooltipContent>
    </Tooltip>
  )
}

/** The right side: the shown agent's models, level and switches, or the search's results. */
function Pane({
  status,
  hostId,
  hostLabel,
  config,
  agentSupportsEffort,
  loaded,
  opening,
  failure,
  onRetry,
  searching,
  expanded,
  groups,
  agents,
  onLeave,
  onOption,
}: {
  status: AgentStatus | null
  /** The other host the agent is on, whose Settings this computer does not show; null for this one. */
  hostId: string | null
  hostLabel: string
  config: ConfigOption[] | null
  /** Whether the agent supports adjustable effort on at least some models. */
  agentSupportsEffort: boolean
  loaded: boolean
  /** The agent's prepared session, or its first read of options, is under way. */
  opening: boolean
  /** Why the agent's prepared session could not open, or its options could not be read. */
  failure: string | null
  onRetry: () => void
  searching: boolean
  /** The agent whose older models are shown. */
  expanded: AgentId | null
  groups: MenuGroup[]
  agents: MenuAgent[]
  onLeave: () => void
  /** Where an option's change goes: New session's picks, or the caller's own values. */
  onOption: (agentId: AgentId, optionId: string, value: string | boolean) => void
}) {
  const { t } = useTranslation('session')
  const { t: tc } = useTranslation('composer')
  if (!status) return null
  const name = status.name
  const need = agentNeed(status)
  // The options load with the list, and with a start until the agent has reported them.
  const startingUp = loaded && !config && (opening || status.state === 'starting')
  const loading = !loaded || startingUp
  const model = config?.find((o) => o.category === 'model')
  const effort = config?.find((o) => o.category === 'thought_level')
  const effortUnsupported = Boolean(
    !loading &&
    isSelect(model) &&
    model.choices.length > 0 &&
    !isSelect(effort) &&
    agentSupportsEffort,
  )
  const modelSelects =
    config?.filter((o): o is SelectOption => o.category === 'model_config' && isSelect(o)) ?? []
  const switches = config?.filter((o) => o.type === 'boolean') ?? []

  const install = (
    <Button
      variant="outline"
      size="xs"
      onClick={() => {
        onLeave()
        openHarnessSettings(status.harnessId)
      }}
    >
      {t('newSession.agentMenu.install')}
    </Button>
  )
  let notice = null
  if (!searching) {
    if (need === 'update') {
      notice = (
        <UpdateNotice status={status} hostId={hostId} hostLabel={hostLabel} onLeave={onLeave} />
      )
    } else if (need === 'blocked') {
      const problem = harnessProblem(status)
      notice = problem && (
        <Notice text={problem.text} tone="danger">
          {hostId === null && problem.fix && (
            <FixButton action={fixAction(status, problem.fix, hostId, onLeave)} />
          )}
        </Notice>
      )
    } else if (status.versionWarning) {
      notice = (
        <VersionNotice status={status} hostId={hostId} hostLabel={hostLabel} onLeave={onLeave} />
      )
    } else if (need === 'setup') {
      notice = (
        <Notice
          text={t('newSession.agentMenu.setsUpLong', { agent: name, command: status.cli?.command })}
          tone="neutral"
        >
          {hostId === null && install}
        </Notice>
      )
    } else if (need === 'failed') {
      notice = (
        <Notice
          text={status.detail ?? t('newSession.agentMenu.failedLong', { agent: name })}
          tone="danger"
        >
          <Button
            variant="outline"
            size="xs"
            onClick={() =>
              void hostAt(hostId, 'agents.retry', { agentId: status.id }).catch((error: unknown) =>
                console.warn(`Could not retry ${status.id}: ${errorMessage(error)}`),
              )
            }
          >
            {t('newSession.agentMenu.retry')}
          </Button>
        </Notice>
      )
    } else if (need === 'sign-in' && hostId !== null) {
      notice = (
        <Notice
          text={t(
            usesModelProviders(status)
              ? 'newSession.agentMenu.addProviderOnHost'
              : 'newSession.agentMenu.signInOnHost',
            { agent: name, host: hostLabel },
          )}
          tone="warning"
        />
      )
    } else if (need === 'sign-in') {
      const modelProviders = usesModelProviders(status)
      notice = (
        <Notice
          text={t(
            modelProviders
              ? 'newSession.agentMenu.addProviderLong'
              : 'newSession.agentMenu.signInLong',
            { agent: name },
          )}
          tone="warning"
        >
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              onLeave()
              openAgentSettings(status.id)
            }}
          >
            {t(
              modelProviders
                ? 'newSession.agentMenu.addProviderAction'
                : 'newSession.agentMenu.signInAction',
            )}
          </Button>
        </Notice>
      )
    } else if (failure && !opening) {
      notice = (
        <Notice
          text={t('newSession.agentMenu.prepareFailed', { agent: name, error: failure })}
          tone="danger"
        >
          <Button variant="outline" size="xs" onClick={onRetry}>
            {t('newSession.agentMenu.retry')}
          </Button>
        </Notice>
      )
    } else if (!loading && !config) {
      notice = <Notice text={t('newSession.agentMenu.modelsOnStart', { agent: name })} />
    }
  }

  return (
    <>
      {notice}
      {!searching && startingUp && (
        // Words once a start takes longer than a moment; the space is kept, so nothing shifts.
        <div
          role="status"
          className="flex animate-in items-center gap-1.5 px-2 pt-2 pb-1.5 text-xs text-muted-foreground fade-in fill-mode-backwards delay-1000 animation-duration-(--duration-base)"
        >
          <Spinner
            className={cn('size-3 shrink-0', status.state === 'installing' && 'text-info')}
          />
          <span className="truncate shimmer">
            {status.state === 'installing'
              ? status.package?.isSdk
                ? t('agentStart.installingSdk')
                : t('agentStart.installing', { agent: name })
              : status.state === 'starting'
                ? t('agentStart.starting', { agent: name })
                : t('newSession.agentMenu.checking', { agent: name })}
          </span>
        </div>
      )}
      {!searching && config && opening && (
        // The cached models stand in until the prepared session answers.
        <div
          role="status"
          className="flex animate-in items-center gap-1.5 px-2 pt-2 pb-1.5 text-xs text-muted-foreground fade-in fill-mode-backwards delay-1000 animation-duration-(--duration-base)"
        >
          <Spinner className="size-3 shrink-0" />
          <span className="truncate shimmer">
            {t('newSession.agentMenu.checking', { agent: name })}
          </span>
        </div>
      )}
      {!searching && loading ? (
        <div
          className="flex animate-in flex-col gap-1 fade-in fill-mode-backwards delay-200 animation-duration-(--duration-base)"
          aria-hidden
        >
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-row w-full rounded-md" />
          ))}
        </div>
      ) : (
        <ComboboxList className="max-h-72 scroll-fade-y scroll-py-0 p-0">
          {(group: MenuGroup) => (
            <ModelGroup
              key={group.agentId}
              group={group}
              agent={agents.find((a) => a.agentId === group.agentId)}
              searching={searching}
              expanded={expanded === group.agentId}
            />
          )}
        </ComboboxList>
      )}
      {searching && groups.length === 0 && (
        <p className="px-2 py-5 text-center text-small text-muted-foreground">
          {t('newSession.agentMenu.noMatch')}
        </p>
      )}
      {!searching &&
        config &&
        (isSelect(effort) ||
          effortUnsupported ||
          modelSelects.length > 0 ||
          switches.length > 0) && (
          <div className="kettu-am-settings">
            {isSelect(model) && <ComboboxSeparator />}
            {isSelect(effort) ? (
              <PaneEffort effort={effort} onPick={(v) => onOption(status.id, effort.id, v)} />
            ) : (
              effortUnsupported && (
                <div className="flex h-7 items-center justify-between gap-2 px-2 text-xs">
                  <span className="font-medium text-muted-foreground">{tc('controls.effort')}</span>
                  <span
                    className="min-w-0 truncate text-[11px] text-muted-foreground"
                    title={tc('controls.effortUnsupportedHint')}
                  >
                    {tc('controls.effortUnsupported')}
                  </span>
                </div>
              )
            )}
            {modelSelects.map((option) => (
              <PaneSelect
                key={option.id}
                option={option}
                onPick={(v) => onOption(status.id, option.id, v)}
              />
            ))}
            <SwitchRows
              options={switches}
              agent={status.harnessName}
              valueOf={(o) => booleanConfigValue(o) === true}
              onFlip={(o, on) => onOption(status.id, o.id, on)}
              className="kettu-am-switches"
            />
          </div>
        )}
    </>
  )
}

/** A model-config select (such as Codex Speed tiers) as a segmented row under the model list. */
function PaneSelect({ option, onPick }: { option: SelectOption; onPick: (value: string) => void }) {
  const labelId = useId()
  const value = String(option.value)
  const active = option.choices.find((c) => c.value === value)
  return (
    <div>
      <div
        id={labelId}
        className="flex h-7 items-center px-2 text-xs font-medium text-muted-foreground"
      >
        {option.name}
      </div>
      <div className="px-2 pt-0.5 pb-1.5">
        <SegmentedControl
          aria-labelledby={labelId}
          value={value}
          segments={option.choices.map((c) => ({ value: c.value, label: c.name }))}
          onChange={onPick}
          className="w-full"
          itemClassName="px-1.5"
        />
        {active?.description && (
          <p className="mt-1 truncate px-0.5 text-[11px] text-muted-foreground">
            {active.description}
          </p>
        )}
      </div>
    </div>
  )
}

/** The shown agent's effort on the dial or as segments, as the composer's model menu has it. */
function PaneEffort({ effort, onPick }: { effort: SelectOption; onPick: (value: string) => void }) {
  const { t } = useTranslation('composer')
  const labelId = useId()
  const control = useSettingsStore((s) => s.settings.appearance.effortControl)
  const { stops, shown } = dialStops(effort, String(effort.value))
  const label = effort.name || t('controls.effort')
  if (control === 'dial')
    return (
      <EffortDial
        label={label}
        stops={stops}
        value={shown}
        onChange={onPick}
        className="kettu-am-dial"
      />
    )
  return (
    <div>
      <div
        id={labelId}
        className="flex h-7 items-center px-2 text-xs font-medium text-muted-foreground"
      >
        {label}
      </div>
      <div className="px-2 pt-0.5 pb-1.5">
        <SegmentedControl
          aria-labelledby={labelId}
          value={shown ?? ''}
          segments={stops.map((s) => ({ value: s.value, label: s.name }))}
          onChange={onPick}
          wrap
          className="w-full"
          itemClassName="px-1.5"
        />
      </div>
    </div>
  )
}

export function ModelGroup({
  group,
  agent,
  searching,
  expanded,
}: {
  group: MenuGroup
  agent: MenuAgent | undefined
  searching: boolean
  /** Whether the models the main list leaves out are shown under More models. */
  expanded: boolean
}) {
  const { t } = useTranslation('session')
  const { t: tc } = useTranslation('composer')
  if (!agent) return null
  const lists = agentLists(agent)
  const moreIndex = !searching && expanded ? group.items.findIndex(isMoreKey) : -1
  return (
    <ComboboxGroup items={group.items}>
      {searching ? (
        <ComboboxLabel className="flex items-center gap-1.5">
          <AgentMark agent={agent.agentId} size={12} />
          {agent.name}
        </ComboboxLabel>
      ) : (
        agent.model && <ComboboxLabel>{agent.model.name}</ComboboxLabel>
      )}
      <ComboboxCollection>
        {(key: string, index: number) => {
          if (isMoreKey(key)) {
            return (
              <MoreRow key={key} value={key} count={lists?.more.length ?? 0} expanded={expanded} />
            )
          }
          const { model } = parseItemKey(key)
          const read = lists?.all.find((r) => r.value === model)
          if (!read || !lists) {
            return (
              <ComboboxItem key={key} value={key} className="items-center">
                <span className="min-w-0 flex-1 truncate font-medium">
                  {t('newSession.agentMenu.useAgent', { agent: agent.name })}
                </span>
              </ComboboxItem>
            )
          }
          const uses = read.isDefault ? defaultUses(read, lists.all) : null
          const tip = uses ? tc('controls.defaultUses', { model: uses }) : read.choice.description
          // Expanded More models group by provider when the agent lists several, matching ModelMenu.
          const groupedMore = moreIndex >= 0 && index > moreIndex && lists.several
          const prevKey = groupedMore && index > moreIndex + 1 ? group.items[index - 1] : undefined
          const prevRead = prevKey
            ? lists.all.find((r) => r.value === parseItemKey(prevKey).model)
            : undefined
          const showProviderHeading =
            groupedMore && Boolean(read.provider) && read.provider !== prevRead?.provider
          const [prefix, rest] = groupedMore ? ['', read.name] : splitChoiceName(read.choice)
          const item = (
            <Tooltip key={showProviderHeading ? undefined : key}>
              <TooltipTrigger render={<ComboboxItem value={key} className="items-center" />}>
                <ModelMark read={read} agentId={agent.agentId} size={14} />
                <ChoiceName name={rest} prefix={prefix} className="flex-1 font-normal" />
                {read.value === lists.defaultValue && (
                  <span className="kettu-model-tag">{tc('controls.defaultTag')}</span>
                )}
              </TooltipTrigger>
              {tip && <TooltipContent side="right">{tip}</TooltipContent>}
            </Tooltip>
          )
          if (!showProviderHeading) return item
          return (
            <Fragment key={key}>
              <div
                role="presentation"
                data-provider-group={read.provider}
                title={read.provider}
                className="truncate px-2 pt-2 pb-0.5 text-[10px] leading-4 font-medium tracking-[0.5px] text-muted-foreground uppercase"
              >
                {read.provider}
              </div>
              {item}
            </Fragment>
          )
        }}
      </ComboboxCollection>
    </ComboboxGroup>
  )
}

/**
 * The row that shows or hides the older models in place. Expanding it scrolls it to the top of the
 * list, so the older models come into view below it.
 */
function MoreRow({ value, count, expanded }: { value: string; count: number; expanded: boolean }) {
  const { t } = useTranslation('session')
  const row = useRef<HTMLDivElement>(null)
  const wasExpanded = useRef(expanded)
  useLayoutEffect(() => {
    if (expanded && !wasExpanded.current) row.current?.scrollIntoView({ block: 'start' })
    wasExpanded.current = expanded
  }, [expanded])
  return (
    <ComboboxItem
      ref={row}
      value={value}
      aria-expanded={expanded}
      className="items-center text-secondary"
    >
      <span className="min-w-0 flex-1 truncate">
        {t('newSession.agentMenu.moreModels', { number: count })}
      </span>
      <Glyph
        icon={ArrowRight01Icon}
        className={cn(
          'size-3 text-icon transition-transform duration-(--duration-fast)',
          expanded && 'rotate-90',
        )}
      />
    </ComboboxItem>
  )
}

const NOTICE_TONE = {
  warning: 'bg-warning-tint text-foreground',
  danger: 'bg-danger-tint text-danger',
  neutral: 'bg-subtle text-foreground',
} as const

/**
 * A line about the shown agent above its models: on a tint by what it asks of you, with the action
 * that helps, or plain when it only says what comes next.
 */
/**
 * The user's own program is older than Kettu needs: updating it is the fix, which this runs the
 * way the program was installed. Another host's program is updated on that host.
 */
function UpdateNotice({
  status,
  hostId,
  hostLabel,
  onLeave,
}: {
  status: AgentStatus
  hostId: string | null
  hostLabel: string
  onLeave: () => void
}) {
  const { t } = useTranslation('session')
  if (hostId !== null) {
    return (
      <Notice
        text={t('newSession.agentMenu.updateOnHost', { agent: status.name, host: hostLabel })}
        tone="warning"
      />
    )
  }
  const update = status.cli?.update ?? null
  const task = status.task?.kind === 'update' ? status.task : null
  const running = task?.state === 'running'
  const failure = task?.state === 'failed' ? (task.error ?? null) : null
  return (
    <Notice
      text={failure ?? harnessProblem(status)?.text ?? ''}
      tone={failure ? 'danger' : 'warning'}
    >
      <Button
        variant="outline"
        size="xs"
        disabled={running}
        onClick={() => {
          if (update) {
            void confirmCliUpdate(status)
            return
          }
          onLeave()
          openHarnessSettings(status.harnessId)
        }}
      >
        {running ? (
          <>
            <Spinner className="size-3" />
            {t('newSession.agentMenu.updating')}
          </>
        ) : update ? (
          t('newSession.agentMenu.updateTo', { version: update.version })
        ) : (
          t('newSession.agentMenu.howToUpdate')
        )}
      </Button>
    </Notice>
  )
}

/**
 * The user's own program is a version Kettu's checks say does not work: its update when there is
 * one, else the harness's page, which says what to change it to. Another host's program is
 * changed on that host.
 */
function VersionNotice({
  status,
  hostId,
  hostLabel,
  onLeave,
}: {
  status: AgentStatus
  hostId: string | null
  hostLabel: string
  onLeave: () => void
}) {
  const { t } = useTranslation('session')
  const warning = status.versionWarning
  if (!warning) return null
  if (hostId !== null) {
    return (
      <Notice
        text={t('newSession.agentMenu.versionOnHost', { agent: status.name, host: hostLabel })}
        tone="warning"
      />
    )
  }
  const command = status.cli?.command ?? status.binaryCommand ?? status.harnessName
  const update = status.cli?.update ?? null
  const running = status.task?.kind === 'update' && status.task.state === 'running'
  return (
    <Notice
      text={
        warning.broken || !warning.supported
          ? t('newSession.agentMenu.versionBroken', { command, version: warning.version })
          : t('newSession.agentMenu.versionUnsupported', {
              command,
              version: warning.version,
              supported: warning.supported,
            })
      }
      tone="warning"
    >
      <Button
        variant="outline"
        size="xs"
        disabled={running}
        onClick={() => {
          if (update) {
            void confirmCliUpdate(status)
            return
          }
          onLeave()
          openHarnessSettings(status.harnessId)
        }}
      >
        {running ? (
          <>
            <Spinner className="size-3" />
            {t('newSession.agentMenu.updating')}
          </>
        ) : update ? (
          t('newSession.agentMenu.updateTo', { version: update.version })
        ) : (
          t('newSession.agentMenu.howToChange')
        )}
      </Button>
    </Notice>
  )
}

function Notice({
  text,
  tone,
  children,
}: {
  text: string
  tone?: keyof typeof NOTICE_TONE
  children?: ReactNode
}) {
  if (!tone) return <p className="px-2 pt-2 pb-1.5 text-xs text-muted-foreground">{text}</p>
  return (
    <div
      className={cn(
        'mx-0.5 mt-0.5 mb-1.5 flex items-center gap-2 rounded-md py-2 pr-2 pl-2.5 text-small',
        NOTICE_TONE[tone],
      )}
    >
      <p className="min-w-0 flex-1">{text}</p>
      {children}
    </div>
  )
}
