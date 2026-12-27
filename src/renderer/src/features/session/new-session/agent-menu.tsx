import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  Fragment,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react'
import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox'
import { ArrowRight01Icon, Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { AgentOptions, AgentStatus } from '@shared/agent-host'
import {
  nextModelPickerFillState,
  shouldFillModelPickerList,
  type ModelPickerFillState,
} from '@shared/model-picker-fill'
import {
  decodeProviderModelChoice,
  effectiveDefaultSelection,
  encodeProviderModelChoice,
  isKettuManagedModelChoice,
  providerEffortOptionId,
  resolveProviderEffortOption,
  supportsModelProviders,
  type AgentProvidersConfig,
} from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import type { ModelOrigin } from '@shared/provider-model-display'
import {
  defaultProviderModelId,
  offeredProviderModels,
  type ModelProvider,
} from '@shared/providers'
import { booleanConfigValue, type AgentId, type ConfigOption } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { ChooseModelsRows } from '@renderer/components/providers/choose-models'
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
import { Ring } from '@renderer/components/ui/ring'
import { Separator } from '@renderer/components/ui/separator'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { effortUnavailableNote } from '@renderer/features/agents/effort-note'
import type { ListedOrigin } from '@renderer/features/agents/model-origins'
import { ModelsNeedSession, ModelsWithheld } from '@renderer/features/agents/model-refresh'
import { ModelWords, UpstreamWord } from '@renderer/features/agents/model-words'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import {
  dialStops,
  shownLevel,
  type SelectOption,
} from '@renderer/features/session/composer/levels'
import {
  defaultUses,
  modelLists,
  moreInOrder,
  nameParts,
  nameWithUpstream,
  resolveProviderModelName,
  shownChoice,
  shownValue,
} from '@renderer/features/session/composer/model-list'
import { ModelMark, ProviderModelMark } from '@renderer/features/session/composer/model-mark'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { useOptionNames } from '@renderer/features/session/composer/option-names'
import { SwitchRows } from '@renderer/features/session/composer/switch-rows'
import { harnessProblem } from '@renderer/features/agents/harness-problem'
import { FixButton } from '@renderer/features/agents/fix-button'
import { fixAction, foundBinaryAction } from '@renderer/features/agents/problem-fix'
import { listedInstalled } from '@renderer/features/agents/readiness'
import { planReset } from '@renderer/features/sidebar/plan-usage'
import { confirmCliUpdate } from '@renderer/features/updates/command-confirm-model'
import { limitsForModel } from '@shared/plan-limits'
import { tightestLimit } from '@shared/session-groups'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import { limitLabel } from '@renderer/lib/format'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { LIMIT_STROKE, LIMIT_TEXT, limitLevel, limitPercent } from '@renderer/lib/plan-limit'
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
  clearedBoundProvidersFor,
  usableBoundProvidersFor,
  useHostModelProviders,
  type UsableBoundProvider,
} from '@renderer/stores/agent-providers'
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
import { openProxySettings } from '@renderer/features/settings/proxy-action'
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
  officialAgentLists,
  parseItemKey,
  preparedConfig,
  withOwnModels,
  resolveProviderChoiceEffortLabel,
  resolveProviderChoiceLabel,
  startConfig,
  type MenuAgent,
  type MenuGroup,
} from './start-options'
import { agentTag, limitsOf } from './agent-tag'
import { menuOrigins, placesUnderHeadings } from './menu-origins'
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
  const { t: tc } = useTranslation('composer')
  const hostLabel = useHostLabel(hostId)
  const { providers: hostProviders, configs: hostProviderConfigs } = useHostModelProviders(hostId)
  const providerById = useMemo(
    () => new Map(hostProviders.map((provider) => [provider.id, provider])),
    [hostProviders],
  )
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
  const paneRef = useRef<HTMLDivElement>(null)
  const paneListRef = useRef<HTMLDivElement>(null)
  const paneSpringRef = useRef<HTMLDivElement>(null)
  const fillBaselineRef = useRef(0)
  const fillPhaseRef = useRef<ModelPickerFillState['phase']>('done')
  const settledPaneBudgetRef = useRef<{ body: number; pane: number } | null>(null)
  const [openGen, setOpenGen] = useState(0)
  const [fillLayoutGen, setFillLayoutGen] = useState(0)
  const [fillState, setFillState] = useState<ModelPickerFillState>({
    sig: '',
    count: 0,
    phase: 'done',
  })
  const [size, setSize] = useState<{ rail: number; height: number } | null>(null)

  const liveOwn = liveConfig && liveConfig.length > 0 ? liveConfig : undefined
  const providerInfoById = useMemo(() => {
    const map = new Map<
      AgentId,
      {
        providerCapable: boolean
        config: AgentProvidersConfig | undefined
        officialDisabled: boolean
        usableBound: UsableBoundProvider[]
        hasBoundProvider: boolean
        cleared: ModelProvider[]
        defaultSelection: AgentProvidersConfig['defaultSelection']
        noModelSources: boolean
      }
    >()
    for (const status of statuses) {
      const providerCapable = supportsModelProviders(status.harnessId)
      const cfg = providerCapable ? hostProviderConfigs[status.id] : undefined
      const officialDisabled = Boolean(providerCapable && cfg?.officialDisabled === true)
      const usableBound = providerCapable
        ? usableBoundProvidersFor(status.harnessId, cfg, hostProviders)
        : []
      const hasBoundProvider = usableBound.length > 0
      map.set(status.id, {
        providerCapable,
        config: cfg,
        officialDisabled,
        usableBound,
        hasBoundProvider,
        cleared: providerCapable
          ? clearedBoundProvidersFor(status.harnessId, cfg, hostProviders)
          : [],
        defaultSelection: effectiveDefaultSelection(cfg, hostProviders),
        noModelSources: officialDisabled && !hasBoundProvider,
      })
    }
    return map
  }, [statuses, hostProviderConfigs, hostProviders])

  const configs = useMemo(() => {
    const map = new Map<AgentId, ConfigOption[]>()
    for (const status of statuses) {
      const info = providerInfoById.get(status.id)
      const officialDisabled = info?.officialDisabled === true
      const usableBound = info?.usableBound ?? []
      const own = values && status.id === agentId ? values : picksOf({ picks }, hostId, status.id)

      let base: ConfigOption[] | null = null
      if (liveOwn && status.id === agentId) {
        base = [...liveOwn]
      } else {
        const entry = entries[status.id]
        const live = preparedFor({ prepared }, hostId, status.id)?.summary?.prepared
        if (live) {
          base = preparedConfig(
            withOwnModels(live.config, entry),
            entry?.levels ?? {},
            own,
            entry?.noLevels,
            entry?.speeds,
            entry?.noSpeeds,
            entry?.rememberedEfforts,
          )
        } else if (entry) {
          base = startConfig(entry, own)
        }
      }

      const rawModelOpt = base?.find((o) => o.category === 'model' && o.type === 'select')
      const rawOfficialChoices = (rawModelOpt?.choices ?? []).filter(
        (c) => !isKettuManagedModelChoice(c),
      )
      const officialReads =
        rawOfficialChoices.length > 0 ? modelLists(rawOfficialChoices, undefined).all : undefined

      const providerChoices: NonNullable<ConfigOption['choices']> = []
      for (const { provider, binding } of usableBound) {
        const candidates = offeredProviderModels(provider)
        const list =
          candidates.length > 0
            ? candidates
            : binding.mainModel?.trim()
              ? [{ id: binding.mainModel.trim(), name: binding.mainModel.trim() }]
              : []
        for (const m of list) {
          const encoded = encodeProviderModelChoice(provider.id, m.id)
          if (providerChoices.some((c) => c.value === encoded)) continue
          providerChoices.push({
            value: encoded,
            name: resolveProviderModelName(m.id, m.name, officialReads),
            group: provider.name,
            modelId: m.id,
          })
        }
      }

      const modelOptId = rawModelOpt?.id ?? 'model'
      const rawOwnModel =
        typeof own?.[modelOptId] === 'string'
          ? (own[modelOptId] as string)
          : modelOptId !== 'model' && typeof own?.model === 'string'
            ? (own.model as string)
            : null
      // A model picked here earlier goes with its provider's other models once all are unticked; a
      // caller's own value and a running session's model stay.
      const pickCleared =
        rawOwnModel !== null &&
        !(status.id === agentId && (values || liveOwn)) &&
        info?.cleared.some((p) => p.id === decodeProviderModelChoice(rawOwnModel)?.providerId)
      const activeVal =
        (pickCleared ? null : rawOwnModel) ??
        (liveOwn && status.id === agentId && typeof rawModelOpt?.value === 'string'
          ? rawModelOpt.value
          : null)

      const decodedActive = activeVal ? decodeProviderModelChoice(activeVal) : null
      if (decodedActive && !providerChoices.some((c) => c.value === activeVal)) {
        const resolved = resolveProviderChoiceLabel(activeVal, hostProviders, officialReads)
        if (resolved) {
          providerChoices.push({
            value: activeVal!,
            name: resolved.modelName,
            ...(resolved.providerName ? { group: resolved.providerName } : {}),
            modelId: resolved.modelId,
          })
        }
      }

      const defaultProviderValue = (() => {
        const def = info?.defaultSelection
        if (def?.kind === 'provider') {
          const bound = usableBound.find((item) => item.provider.id === def.providerId)
          if (bound) {
            const preferredModel =
              def.model?.trim() ||
              bound.binding.mainModel?.trim() ||
              defaultProviderModelId(bound.provider)
            if (preferredModel) {
              const encoded = encodeProviderModelChoice(bound.provider.id, preferredModel)
              if (providerChoices.some((c) => c.value === encoded)) return encoded
            }
            const firstOfDefault = providerChoices.find(
              (c) => decodeProviderModelChoice(c.value)?.providerId === bound.provider.id,
            )
            if (firstOfDefault) return firstOfDefault.value
          }
        }
        return providerChoices[0]?.value ?? null
      })()

      if (info?.noModelSources) {
        if (activeVal && !decodedActive && rawModelOpt) {
          map.set(status.id, [
            {
              ...rawModelOpt,
              value: activeVal,
              choices: [],
            },
          ])
        }
        continue
      }

      if (!base) {
        if (providerChoices.length === 0) continue
        base = [
          {
            id: 'model',
            name: tc('controls.model'),
            category: 'model',
            type: 'select',
            value: activeVal ?? defaultProviderValue ?? '',
            choices: [],
          },
        ]
      } else if (!rawModelOpt && providerChoices.length > 0) {
        base = [
          {
            id: 'model',
            name: tc('controls.model'),
            category: 'model',
            type: 'select',
            value: activeVal ?? defaultProviderValue ?? '',
            choices: [],
          },
          ...base,
        ]
      }

      const saved = officialDisabled ? [] : (customModelsByAgent?.[status.id] ?? [])
      let enriched = base.map((opt) => {
        if (opt.category !== 'model' || opt.type !== 'select') return opt
        const keptOfficial = officialDisabled
          ? []
          : (opt.choices ?? []).filter((c) => !isKettuManagedModelChoice(c))
        const existingValues = new Set([
          ...keptOfficial.map((c) => c.value),
          ...providerChoices.map((c) => c.value),
        ])
        const extraIds = [
          ...saved,
          ...(!officialDisabled && !decodedActive && activeVal ? [activeVal] : []),
        ].filter((id, idx, arr) => {
          const trimmed = id.trim()
          return (
            trimmed !== '' &&
            decodeProviderModelChoice(trimmed) === null &&
            arr.indexOf(id) === idx &&
            !existingValues.has(id)
          )
        })
        const nextValue =
          activeVal ??
          (officialDisabled
            ? (defaultProviderValue ?? '')
            : !liveOwn && info?.defaultSelection?.kind === 'provider' && defaultProviderValue
              ? defaultProviderValue
              : opt.value)
        return {
          ...opt,
          value: nextValue,
          choices: [
            ...keptOfficial,
            ...providerChoices,
            ...extraIds.map((id) => ({
              value: id,
              name: `Custom/${id}`,
              group: 'Custom',
              modelId: id,
            })),
          ],
        }
      })

      const finalModelOpt = enriched.find((o) => o.category === 'model' && o.type === 'select')
      const finalModelVal = typeof finalModelOpt?.value === 'string' ? finalModelOpt.value : null
      const decodedFinal = finalModelVal ? decodeProviderModelChoice(finalModelVal) : null
      if (decodedFinal) {
        const provider = providerById.get(decodedFinal.providerId)
        const effortOptId = providerEffortOptionId(status.harnessId)
        const existingEffort = enriched.find(
          (o): o is SelectOption => o.category === 'thought_level' && isSelect(o),
        )
        const pickedEffort =
          (effortOptId && typeof own?.[effortOptId] === 'string'
            ? (own[effortOptId] as string)
            : undefined) ??
          (existingEffort && typeof own?.[existingEffort.id] === 'string'
            ? (own[existingEffort.id] as string)
            : undefined)
        const providerEffort = resolveProviderEffortOption({
          harnessId: status.harnessId,
          providerView: { providerId: decodedFinal.providerId, model: decodedFinal.modelId },
          providerRecord: provider,
          knownLevels: entries[status.id]?.levels,
          fallbackOption: existingEffort,
          pickedValue: pickedEffort,
          rememberedEfforts: entries[status.id]?.rememberedEfforts,
        })
        enriched = enriched.filter((o) => o.category !== 'thought_level')
        if (providerEffort) {
          const modelIndex = enriched.findIndex((o) => o.category === 'model')
          enriched.splice(modelIndex >= 0 ? modelIndex + 1 : enriched.length, 0, providerEffort)
        }
      } else if (officialDisabled) {
        enriched = enriched.filter(
          (o) =>
            o.category === 'model' ||
            (o.category !== 'thought_level' &&
              o.category !== 'model_config' &&
              o.type !== 'boolean'),
        )
      }

      map.set(status.id, enriched)
    }
    return map
  }, [
    statuses,
    providerInfoById,
    entries,
    picks,
    prepared,
    values,
    liveOwn,
    agentId,
    hostId,
    customModelsByAgent,
    hostProviders,
    providerById,
    tc,
  ])
  const originsById = useMemo(
    () =>
      new Map(
        statuses.map((status) => [
          status.id,
          menuOrigins({
            config: configs.get(status.id),
            account: status.account,
            ownName: tc('providers.officialGroup'),
            bound: providerInfoById.get(status.id)?.usableBound,
          }),
        ]),
      ),
    [statuses, configs, providerInfoById, tc],
  )
  const agents: MenuAgent[] = statuses.map((status) => {
    const origins = originsById.get(status.id)
    const info = providerInfoById.get(status.id)
    const model = configs.get(status.id)?.find((o) => o.category === 'model')
    const entry = entries[status.id]
    return {
      agentId: status.id,
      name: status.name,
      model: !info?.noModelSources && isSelect(model) ? model : null,
      kept: { pinned: entry?.pinned, recent: entry?.recent },
      ...(origins ? { origins } : {}),
      choosable: canStart(status) && !info?.noModelSources,
    }
  })
  const searching = query.trim().length > 0
  const shownAgent = shown ? agents.find((a) => a.agentId === shown) : undefined
  const shownOfficial = shownAgent ? officialAgentLists(shownAgent) : null
  const allowFillPane = shouldFillModelPickerList({
    hasFavorites: Boolean(shownOfficial?.hasFavorites),
  })
  const shownOfficialMainIds = shownOfficial?.main.map((r) => r.value).join('\n') ?? ''
  const shownOfficialMoreIds = shownOfficial
    ? moreInOrder(shownOfficial.more)
        .map((r) => r.value)
        .join('\n')
    : ''
  const fillSig = `${openGen}:${shown ?? ''}:${modelOnly ? 1 : 0}:${allowFillPane ? 1 : 0}:${fillLayoutGen}:${shownOfficialMainIds}:${shownOfficialMoreIds}`
  const promoted =
    open && !modelOnly && !searching && allowFillPane && shownOfficial && fillState.sig === fillSig
      ? Math.min(fillState.count, shownOfficial.more.length)
      : 0
  const remainingMoreCount = shownOfficial ? Math.max(0, shownOfficial.more.length - promoted) : 0
  const groups = menuGroups(agents, shown, query, contains, expanded, promoted)
  // Every item, so the chosen one's label resolves while the list shows another agent.
  const allGroups = useMemo<MenuGroup[]>(
    () =>
      agents.map((a) => {
        const lists = agentLists(a)
        const official = officialAgentLists(a)
        if (!lists) return { agentId: a.agentId, items: [itemKey(a.agentId, null)] }
        return {
          agentId: a.agentId,
          items: [
            ...lists.all.map((r) => itemKey(a.agentId, r.value)),
            ...(official && official.more.length > 0 ? [moreKey(a.agentId)] : []),
          ],
        }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- agents is derived from these
    [statuses, configs, providerInfoById],
  )
  const chosenAgent = agentId ? agents.find((a) => a.agentId === agentId) : undefined
  const chosenModel = chosenAgent?.model
  const chosenOfficialLists = chosenAgent ? officialAgentLists(chosenAgent) : null
  const value = agentId
    ? itemKey(
        agentId,
        chosenModel
          ? (shownValue(chosenModel.choices ?? [], String(chosenModel.value)) ?? null)
          : null,
      )
    : null
  const visibleRail = searching
    ? statuses.filter((s) => groups.some((g) => g.agentId === s.id))
    : statuses

  const shownStatus = statuses.find((s) => s.id === shown)
  const shownInfo = shownStatus ? providerInfoById.get(shownStatus.id) : undefined
  const shownNeed = shownStatus ? agentNeed(shownStatus) : null
  useEffect(() => {
    // Only this computer's agents are read without a folder.
    if (!open || !folderless || hostId !== null || !shown || !loaded) return
    if (shownInfo?.officialDisabled) return
    if (shownNeed === 'sign-in' || shownNeed === 'failed' || shownNeed === 'update') return
    if (shownNeed === 'blocked') return
    void readFirstOptions(hostId, shown)
  }, [open, folderless, hostId, shown, loaded, shownNeed, shownInfo?.officialDisabled])

  const label = (key: string) => {
    const { agentId: id, model } = parseItemKey(key)
    if (model !== null) {
      const providerResolved = resolveProviderChoiceLabel(model, hostProviders)
      if (providerResolved) return `${agentName(id, hostId)} ${providerResolved.fullName}`
    }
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
    setOpenGen((g) => g + 1)
    setShown(agentsRead ? firstShown(statuses, agentId) : null)
    // A chosen model the main list leaves out shows under More models, opened.
    const hidden =
      !!chosenOfficialLists?.chosen &&
      !chosenOfficialLists.main.includes(chosenOfficialLists.chosen)
    setExpanded(hidden ? agentId : null)
    for (const status of statuses) {
      if (status.state !== 'ready' || !status.capabilities.reports) continue
      if (providerInfoById.get(status.id)?.officialDisabled) continue
      refreshLimits(status.id, hostId).catch((error: unknown) =>
        console.warn(`Could not read the plan limits: ${errorMessage(error)}`),
      )
    }
    refreshOnMenu(
      hostId,
      statuses
        .filter(
          (s) =>
            (s.state === 'ready' || (s.harnessId === 'codex' && s.state === 'available')) &&
            !providerInfoById.get(s.id)?.officialDisabled,
        )
        .map((s) => s.id),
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

  // Fill spare pane height left by the agent rail with leading overflow models before More models.
  const canFillPane =
    open &&
    agentsRead &&
    loaded &&
    !modelOnly &&
    !searching &&
    allowFillPane &&
    expanded !== shown &&
    Boolean(shownOfficial && shownOfficial.more.length > 0)

  useLayoutEffect(() => {
    if (!open) {
      fillBaselineRef.current = 0
      settledPaneBudgetRef.current = null
      fillPhaseRef.current = 'done'
      return
    }
    const bodyEl = body.current
    const paneEl = paneRef.current
    const listEl = paneListRef.current
    if (!canFillPane || !bodyEl || !paneEl || !listEl) {
      settledPaneBudgetRef.current = null
      fillPhaseRef.current = 'done'
      return
    }

    if (fillState.sig !== fillSig) {
      settledPaneBudgetRef.current = null
      fillBaselineRef.current = bodyEl.offsetHeight
    }

    const moreEl = listEl.querySelector<HTMLElement>('[data-more-row]')
    let rowHeight: number | undefined
    const optionEls = listEl.querySelectorAll<HTMLElement>('[data-slot="combobox-item"]')
    for (let i = optionEls.length - 1; i >= 0; i -= 1) {
      const el = optionEls[i]!
      if (el.hasAttribute('data-more-row')) continue
      if (el.offsetHeight > 0) {
        rowHeight = el.offsetHeight
        break
      }
    }
    const springHeight = paneSpringRef.current?.offsetHeight ?? 0
    const listMaxHeight = Number.parseFloat(getComputedStyle(listEl).maxHeight)
    const listHeadroom = Number.isFinite(listMaxHeight)
      ? Math.max(0, listMaxHeight - listEl.scrollHeight)
      : Infinity
    const spareHeight = Math.min(springHeight, listHeadroom)
    const moreHeight = moreEl?.offsetHeight ?? 0
    const cardOverflow =
      listEl.scrollHeight > listEl.clientHeight + 1 || paneEl.scrollHeight > paneEl.clientHeight + 1

    const next = nextModelPickerFillState({
      state: fillState,
      sig: fillSig,
      promoted,
      remainingMoreCount,
      spareHeight,
      moreHeight,
      popHeight: bodyEl.offsetHeight,
      baselineHeight: fillBaselineRef.current,
      cardOverflow,
      rowHeight,
    })
    if (next) {
      fillPhaseRef.current = next.phase
      setFillState(next)
      return
    }
    fillPhaseRef.current = 'done'
    settledPaneBudgetRef.current = {
      body: bodyEl.clientHeight,
      pane: paneEl.clientHeight,
    }
  }, [open, canFillPane, fillSig, fillState, promoted, remainingMoreCount])

  useEffect(() => {
    if (!canFillPane || typeof ResizeObserver === 'undefined') return
    const bodyEl = body.current
    const paneEl = paneRef.current
    if (!bodyEl || !paneEl) return
    let rafId = 0
    const check = () => {
      rafId = 0
      if (fillPhaseRef.current !== 'done') return
      const settled = settledPaneBudgetRef.current
      if (!settled) return
      if (
        Math.abs(bodyEl.clientHeight - settled.body) >= 2 ||
        Math.abs(paneEl.clientHeight - settled.pane) >= 2
      ) {
        settledPaneBudgetRef.current = null
        setFillLayoutGen((g) => g + 1)
      }
    }
    const schedule = () => {
      if (rafId) return
      rafId = window.requestAnimationFrame(check)
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(bodyEl)
    observer.observe(paneEl)
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId)
      observer.disconnect()
    }
  }, [canFillPane, shown])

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
              resolvedConfig={agentId ? configs.get(agentId) : undefined}
              providers={hostProviders}
              origins={agentId ? originsById.get(agentId) : undefined}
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
              resolvedConfig={agentId ? configs.get(agentId) : undefined}
              providers={hostProviders}
              origins={agentId ? originsById.get(agentId) : undefined}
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
                  <div className="relative flex min-h-0 shrink-0 scroll-fade-y-overlay [--scroll-fade-bg:var(--popover)]">
                    <TabsList
                      ref={rail}
                      style={
                        searching && size && size.rail > 0 ? { minWidth: size.rail } : undefined
                      }
                      variant="rail"
                      activateOnFocus
                      aria-label={t('newSession.agentMenu.agents')}
                      className="max-h-[min(--spacing(96),calc(var(--available-height)---spacing(12)))] w-auto min-w-49 shrink-0 justify-start overflow-y-auto overscroll-contain pr-1.5 [scroll-timeline:--scroll-fade-y_y]"
                    >
                      {visibleRail.map((status) => {
                        const info = providerInfoById.get(status.id)
                        return (
                          <RailRow
                            key={status.id}
                            status={status}
                            model={agents.find((a) => a.agentId === status.id)?.model ?? undefined}
                            officialDisabled={info?.officialDisabled === true}
                            hasBoundProvider={info?.hasBoundProvider === true}
                          />
                        )
                      })}
                    </TabsList>
                  </div>
                )}
                {!modelOnly && <Separator orientation="vertical" className="bg-border-soft" />}
                <TabsContent
                  ref={paneRef}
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
                    options={shown ? entries[shown] : undefined}
                    officialDisabled={shownInfo?.officialDisabled === true}
                    hasBoundProvider={shownInfo?.hasBoundProvider === true}
                    cleared={shownInfo?.cleared ?? []}
                    providerById={providerById}
                    agentSupportsEffort={Boolean(
                      shownStatus &&
                      (shownStatus.harnessId === 'claude-code' ||
                        providerEffortOptionId(shownStatus.harnessId) !== null ||
                        Object.keys(entries[shownStatus.id]?.levels ?? {}).length > 0),
                    )}
                    loaded={loaded}
                    opening={
                      (liveOwn && shown === agentId) || shownInfo?.officialDisabled
                        ? false
                        : shownPrepared
                          ? shownPrepared.opening
                          : (firstRead?.reading ?? false)
                    }
                    failure={
                      (liveOwn && shown === agentId) || shownInfo?.officialDisabled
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
                    promotedCount={promoted}
                    listRef={paneListRef}
                    springRef={modelOnly ? undefined : paneSpringRef}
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
            !shownInfo?.officialDisabled &&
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

/** Resolves friendly model and effort trigger text, decoding Model API choices cleanly. */
function resolveButtonLabels({
  agentId,
  config,
  fallbackConfig,
  values,
  providers,
  origins,
}: {
  agentId: AgentId | null
  config: readonly ConfigOption[] | null | undefined
  fallbackConfig: readonly ConfigOption[] | null | undefined
  values?: OptionValues
  providers: readonly ModelProvider[]
  origins: ReadonlyMap<string, ListedOrigin> | undefined
}): {
  modelName: string | null
  origin: ModelOrigin | null
  level: { value: string; name: string } | null
} {
  const activeConfig = config ?? fallbackConfig
  const model = activeConfig?.find((o) => o.category === 'model')
  const fallbackModel = fallbackConfig?.find((o) => o.category === 'model')
  const effort = activeConfig?.find((o) => o.category === 'thought_level')

  const rawModelVal =
    typeof model?.value === 'string' && model.value !== ''
      ? model.value
      : typeof values?.[model?.id ?? 'model'] === 'string'
        ? (values[model?.id ?? 'model'] as string)
        : typeof values?.model === 'string'
          ? (values.model as string)
          : null

  const providerLabel = resolveProviderChoiceLabel(rawModelVal, providers)
  let modelName: string | null = null
  let origin: ModelOrigin | null = null
  if (providerLabel) {
    modelName = providerLabel.modelName
    origin = origins?.get(rawModelVal ?? '')?.named ?? providerLabel.origin
  } else if (rawModelVal) {
    const choices = isSelect(model)
      ? model.choices
      : isSelect(fallbackModel)
        ? fallbackModel.choices
        : undefined
    const read =
      (choices && modelLists(choices, rawModelVal).chosen) ??
      (isSelect(fallbackModel) ? modelLists(fallbackModel.choices, rawModelVal).chosen : null)
    modelName = read ? nameParts(read).name : rawModelVal
    origin = (read && origins?.get(read.value)?.named) ?? null
  }

  let level: { value: string; name: string } | null = isSelect(effort)
    ? shownLevel(effort, String(effort.value))
    : null
  if (!level && agentId && rawModelVal && providerLabel) {
    const effortId = providerEffortOptionId(harnessOf(agentId))
    const rawEffort =
      effortId && typeof values?.[effortId] === 'string' ? (values[effortId] as string) : null
    if (rawEffort && rawEffort !== 'default') {
      const name = resolveProviderChoiceEffortLabel(agentId, rawModelVal, rawEffort, providers)
      if (name) level = { value: rawEffort, name }
    }
  }
  return { modelName, origin, level }
}

/** What the composer's button shows: the agent, the model it starts with and the level. */
function AgentButtonLabel({
  agentId,
  values,
  liveConfig,
  resolvedConfig,
  providers,
  origins,
  hostId,
  emptyLabel,
}: {
  agentId: AgentId | null
  values?: OptionValues
  liveConfig?: readonly ConfigOption[]
  resolvedConfig?: readonly ConfigOption[]
  providers: readonly ModelProvider[]
  origins: ReadonlyMap<string, ListedOrigin> | undefined
  hostId: string | null
  emptyLabel?: ReactNode
}) {
  const { t } = useTranslation('session')
  const levelName = useLevelName()
  const start = useStartConfig(agentId, values, hostId)
  if (!agentId) {
    return (
      emptyLabel ?? (
        <span className="truncate text-foreground">{t('newSession.chooseAgentShort')}</span>
      )
    )
  }
  const { modelName, origin, level } = resolveButtonLabels({
    agentId,
    config: resolvedConfig ?? liveConfig,
    fallbackConfig: liveConfig ?? start,
    values,
    providers,
    origins,
  })
  return (
    <>
      <AgentMark agent={agentId} size={14} />
      {/* On a narrow window the model's name gives way first, the agent's only after it. */}
      <span className="min-w-0 truncate text-foreground" title={agentName(agentId, hostId)}>
        {agentName(agentId, hostId)}
      </span>
      {modelName && (
        <ModelWords origin={origin} name={modelName} className="shrink-100 text-secondary">
          {level && <span className="shrink-0">{levelName(level.value, level.name)}</span>}
        </ModelWords>
      )}
      {!modelName && level && (
        <span className="shrink-0 text-secondary">{levelName(level.value, level.name)}</span>
      )}
    </>
  )
}

/** The model button's label: the model the session starts with, then its level. */
function ModelButtonLabel({
  agentId,
  values,
  liveConfig,
  resolvedConfig,
  providers,
  origins,
  hostId,
}: {
  agentId: AgentId | null
  values?: OptionValues
  liveConfig?: readonly ConfigOption[]
  resolvedConfig?: readonly ConfigOption[]
  providers: readonly ModelProvider[]
  origins: ReadonlyMap<string, ListedOrigin> | undefined
  hostId: string | null
}) {
  const { t } = useTranslation('session')
  const levelName = useLevelName()
  const start = useStartConfig(agentId, values, hostId)
  const { modelName, origin, level } = resolveButtonLabels({
    agentId,
    config: resolvedConfig ?? liveConfig,
    fallbackConfig: liveConfig ?? start,
    values,
    providers,
    origins,
  })
  return (
    <>
      <ModelWords
        origin={origin}
        name={modelName ?? t('newSession.modelMenu.model')}
        className="text-secondary"
      >
        {level && <span className="shrink-0">{levelName(level.value, level.name)}</span>}
      </ModelWords>
    </>
  )
}

/**
 * One agent on the rail: its mark and name, then its plan usage or what it needs. Only the
 * windows that hold back `model`, the one the menu has the agent on, count; every window does
 * while it is not known.
 */
function RailRow({
  status,
  model,
  officialDisabled,
  hasBoundProvider,
}: {
  status: AgentStatus
  model: ConfigOption | undefined
  officialDisabled: boolean
  hasBoundProvider: boolean
}) {
  const now = useNow()
  const limitView = useLimitView()
  const readings = usePlanReadings()
  const isProviderModel =
    typeof model?.value === 'string' && decodeProviderModelChoice(model.value) !== null
  const rawLimits = officialDisabled || isProviderModel ? [] : newestLimits(readings, status)
  const limits = limitsForModel(limitsOf(status, rawLimits, model), model)
  const limit = tightestLimit(limits, now)
  const tag = agentTag(status, {
    now,
    view: limitView,
    limits: rawLimits,
    model,
    officialDisabled,
    hasBoundProvider,
  })
  const nonLimitTag = tag && tag.compact === null ? tag : null

  return (
    <TabsTrigger
      value={status.id}
      // The shown agent takes the selected fill, as a menu's rail does.
      className="justify-start gap-2 rounded-md group-data-[variant=rail]/tabs-list:data-active:bg-selected dark:group-data-[variant=rail]/tabs-list:data-active:bg-selected"
    >
      <AgentMark agent={status.id} size={14} />
      <span className="min-w-0 flex-1 truncate text-left">{status.name}</span>
      {nonLimitTag ? (
        <span
          title={nonLimitTag.title ?? undefined}
          className={cn(
            'shrink-0 pl-2 text-xs',
            nonLimitTag.tone === 'attention'
              ? 'text-warning'
              : nonLimitTag.tone === 'danger'
                ? 'text-danger'
                : 'text-muted-foreground',
          )}
        >
          {nonLimitTag.text}
        </span>
      ) : (
        limit && <UsageNote limits={limits} now={now} />
      )}
    </TabsTrigger>
  )
}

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
        <Ring look="pie" value={(percent ?? 0) / 100} size={12} className={LIMIT_STROKE[level]} />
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
  options,
  officialDisabled,
  hasBoundProvider,
  cleared,
  providerById,
  agentSupportsEffort,
  loaded,
  opening,
  failure,
  onRetry,
  searching,
  expanded,
  promotedCount,
  listRef,
  springRef,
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
  /** The agent's kept options, for what is known of its models. */
  options: AgentOptions | undefined
  officialDisabled: boolean
  hasBoundProvider: boolean
  /** The bound providers whose models the user unticked. */
  cleared: readonly ModelProvider[]
  providerById: ReadonlyMap<string, ModelProvider>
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
  /** Number of overflow official models promoted into the primary list to fill spare pane height. */
  promotedCount: number
  listRef: RefObject<HTMLDivElement | null>
  springRef?: RefObject<HTMLDivElement | null>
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
  const noModelSources = officialDisabled && !hasBoundProvider
  // The options load with the list, and with a start until the agent has reported them.
  const startingUp =
    loaded &&
    !config &&
    !noModelSources &&
    !officialDisabled &&
    (opening || status.state === 'starting')
  const loading = (!loaded && !config && !noModelSources) || startingUp
  const model = config?.find((o) => o.category === 'model')
  const effort = config?.find((o) => o.category === 'thought_level')
  const effortUnsupported = Boolean(
    !loading &&
    !noModelSources &&
    isSelect(model) &&
    model.choices.length > 0 &&
    !isSelect(effort) &&
    agentSupportsEffort,
  )
  const picked = isSelect(model) ? decodeProviderModelChoice(String(model.value)) : null
  const effortNote = effortUnsupported
    ? effortUnavailableNote(
        tc,
        status.harnessId,
        picked && {
          view: { providerId: picked.providerId, model: picked.modelId },
          record: providerById.get(picked.providerId),
        },
        options,
      )
    : null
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
      const useFound = foundBinaryAction(status, hostId)
      notice = problem && (
        <Notice text={problem.text} tone="danger">
          {useFound && <FixButton action={useFound} />}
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
    } else if (noModelSources) {
      notice = (
        <div className="mx-0.5 mt-0.5 mb-1.5 flex flex-col gap-2 rounded-md bg-subtle px-2.5 py-2.5 text-small text-foreground">
          <div className="flex flex-col gap-0.5">
            <p className="font-medium text-foreground">
              {tc('agentPicker.noModelSourcesTitle', { agent: name })}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {tc(
                cleared.length > 0
                  ? 'agentPicker.noModelsTickedDesc'
                  : 'agentPicker.noModelSourcesDesc',
              )}
            </p>
          </div>
          {hostId === null && (
            <div className="flex">
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  onLeave()
                  openAgentSettings(status.id)
                }}
              >
                {tc('agentPicker.openAgentSettings')}
              </Button>
            </div>
          )}
        </div>
      )
    } else if (need === 'sign-in' && !officialDisabled && !hasBoundProvider && hostId !== null) {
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
    } else if (need === 'sign-in' && !officialDisabled && !hasBoundProvider) {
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
    } else if (failure && !opening && !config) {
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
        <div className="relative flex min-h-0 flex-col scroll-fade-y-overlay [--scroll-fade-bg:var(--popover)]">
          <ComboboxList
            ref={listRef}
            className="max-h-72 min-h-0 scroll-py-0 p-0 [scroll-timeline:--scroll-fade-y_y]"
          >
            {(group: MenuGroup) => (
              <ModelGroup
                key={group.agentId}
                group={group}
                agent={agents.find((a) => a.agentId === group.agentId)}
                providerById={providerById}
                searching={searching}
                expanded={expanded === group.agentId}
                promotedCount={promotedCount}
              />
            )}
          </ComboboxList>
        </div>
      )}
      {!searching && !officialDisabled && (
        <>
          <ModelsNeedSession
            hostId={hostId}
            status={status}
            onLeave={onLeave}
            className="mx-0.5 my-1 h-7 px-2 text-small"
          />
          <ModelsWithheld
            hostId={hostId}
            status={status}
            onLeave={onLeave}
            className="mx-0.5 my-1 h-7 px-2 text-small"
          />
        </>
      )}
      {!searching && <ChooseModelsRows providers={cleared} hostId={hostId} onLeave={onLeave} />}
      {searching && groups.length === 0 && (
        <p className="px-2 py-5 text-center text-small text-muted-foreground">
          {t('newSession.agentMenu.noMatch')}
        </p>
      )}
      {!searching &&
        config &&
        (isSelect(effort) || effortNote || modelSelects.length > 0 || switches.length > 0) && (
          <div className="kettu-am-settings">
            {isSelect(model) && <ComboboxSeparator />}
            {isSelect(effort) ? (
              <PaneEffort effort={effort} onPick={(v) => onOption(status.id, effort.id, v)} />
            ) : (
              effortNote && (
                <div className="flex h-7 items-center justify-between gap-2 px-2 text-xs">
                  <span className="font-medium text-muted-foreground">{tc('controls.effort')}</span>
                  <span
                    className="min-w-0 truncate text-[calc(11px*var(--ui-scale))] text-muted-foreground"
                    title={effortNote.hint}
                  >
                    {effortNote.text}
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
      {!searching && springRef && <div ref={springRef} className="min-h-0 flex-1" aria-hidden />}
    </>
  )
}

/** A model-config select (such as Codex Speed tiers) as a segmented row under the model list. */
function PaneSelect({ option, onPick }: { option: SelectOption; onPick: (value: string) => void }) {
  const labelId = useId()
  const names = useOptionNames()
  const value = String(option.value)
  const active = option.choices.find((c) => c.value === value)
  return (
    <div>
      <div
        id={labelId}
        className="flex h-7 items-center px-2 text-xs font-medium text-muted-foreground"
      >
        {names.option(option)}
      </div>
      <div className="px-2 pt-0.5 pb-1.5">
        <SegmentedControl
          aria-labelledby={labelId}
          value={value}
          segments={option.choices.map((c) => ({ value: c.value, label: names.choice(c.name) }))}
          onChange={onPick}
          className="w-full"
          itemClassName="px-1.5"
        />
        {active?.description && (
          <p className="mt-1 truncate px-0.5 text-[calc(11px*var(--ui-scale))] text-muted-foreground">
            {active.description}
          </p>
        )}
      </div>
    </div>
  )
}

/** The shown agent's effort as segments, as the composer's model menu has it. */
function PaneEffort({ effort, onPick }: { effort: SelectOption; onPick: (value: string) => void }) {
  const names = useOptionNames()
  const levelName = useLevelName()
  const labelId = useId()
  const { stops, shown } = dialStops(effort, String(effort.value))
  return (
    <div>
      <div
        id={labelId}
        className="flex h-7 items-center px-2 text-xs font-medium text-muted-foreground"
      >
        {names.effort}
      </div>
      <div className="px-2 pt-0.5 pb-1.5">
        <SegmentedControl
          aria-labelledby={labelId}
          value={shown ?? ''}
          segments={stops.map((s) => ({ value: s.value, label: levelName(s.value, s.name) }))}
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
  providerById,
  searching,
  expanded,
  promotedCount = 0,
}: {
  group: MenuGroup
  agent: MenuAgent | undefined
  providerById?: ReadonlyMap<string, ModelProvider>
  searching: boolean
  /** Whether the models the main list leaves out are shown under More models. */
  expanded: boolean
  /** Number of overflow official models already shown ahead of More models. */
  promotedCount?: number
}) {
  const { t } = useTranslation('session')
  const { t: tc } = useTranslation('composer')
  if (!agent) return null
  const lists = agentLists(agent)
  const officialLists = officialAgentLists(agent)
  const places = searching ? null : placesUnderHeadings(group.items, agent.origins, officialLists)
  const effectivePromoted = officialLists?.hasFavorites ? 0 : promotedCount
  const remainingMoreCount = Math.max(0, (officialLists?.more.length ?? 0) - effectivePromoted)
  return (
    <ComboboxGroup items={group.items}>
      {searching ? (
        <ComboboxLabel className="flex items-center gap-1.5">
          <AgentMark agent={agent.agentId} size={12} />
          {agent.name}
        </ComboboxLabel>
      ) : (
        agent.model &&
        !places?.get(group.items[0] ?? '')?.heading && (
          <ComboboxLabel>{agent.model.name}</ComboboxLabel>
        )
      )}
      <ComboboxCollection>
        {(key: string) => {
          if (isMoreKey(key)) {
            return <MoreRow key={key} value={key} count={remainingMoreCount} expanded={expanded} />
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
          const decoded = decodeProviderModelChoice(read.value)
          const provider = decoded ? providerById?.get(decoded.providerId) : undefined
          const uses = read.isDefault ? defaultUses(read, lists.all) : null
          const tip = uses
            ? tc('controls.defaultUses', { model: nameWithUpstream({ ...read, name: uses }) })
            : read.choice.description
          const origin = agent.origins?.get(read.value)
          const place = places?.get(key)
          const words = place?.headed ? origin?.upstream : origin?.line
          const item = (
            <Tooltip key={place?.heading ? undefined : key}>
              <TooltipTrigger render={<ComboboxItem value={key} className="items-center" />}>
                {decoded ? (
                  <ProviderModelMark
                    modelId={decoded.modelId}
                    modelName={read.name}
                    providerName={provider?.name ?? read.provider}
                    providerIcon={provider?.icon}
                    presetId={provider?.presetId}
                    isLocal={provider?.isLocal}
                    size={14}
                  />
                ) : (
                  <ModelMark read={read} agentId={agent.agentId} size={14} />
                )}
                <span className="min-w-0 flex-1 truncate">{nameParts(read).name}</span>
                <UpstreamWord upstream={words} />
                {read.value === lists.defaultValue && (
                  <span className="kettu-model-tag">{tc('controls.defaultTag')}</span>
                )}
              </TooltipTrigger>
              {tip && <TooltipContent side="right">{tip}</TooltipContent>}
            </Tooltip>
          )
          if (!place?.heading) return item
          return (
            <Fragment key={key}>
              <div
                role="presentation"
                data-provider-group={origin?.source}
                title={place.heading}
                className="flex h-6.5 items-center px-2 text-small font-medium text-muted-foreground"
              >
                <span className="truncate">{place.heading}</span>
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
      data-more-row=""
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
  const { t: ts } = useTranslation('settings')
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
      <span className="flex shrink-0 flex-col items-stretch gap-1">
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
        {failure && task?.network && (
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              onLeave()
              openProxySettings()
            }}
          >
            {ts('agents.task.proxySettings')}
          </Button>
        )}
      </span>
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
