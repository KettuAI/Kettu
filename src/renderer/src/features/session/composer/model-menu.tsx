import { useMemo, useState } from 'react'
import {
  ArrowDataTransferHorizontalIcon,
  FlashIcon,
  RefreshIcon,
  ServerStack01Icon,
  Settings02Icon,
  WorkflowSquare01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { harnessOf, isMultiVendorAgent } from '@shared/agents'
import {
  checkHarnessProviderCompatibility,
  classifyProviderSwitch,
  decodeProviderModelChoice,
  encodeProviderModelChoice,
  formatContextTokens,
  formatProviderBalance,
  isProviderUnreachable,
  supportsModelProviders,
  type ProviderSwitchMode,
  type SessionProviderTarget,
} from '@shared/agent-providers'
import type { ModelProvider, ProviderProtocol } from '@shared/providers'
import type { AgentId, ConfigOption, SessionProviderView } from '@shared/thread'
import { GradientFloor } from '@renderer/components/affect/gradient-floor'
import {
  ModelPicker,
  type PickerAction,
  type PickerModel,
  type PickerSelect,
  type PickerToggle,
} from '@renderer/components/affect/model-picker'
import { ShimmerText } from '@renderer/components/affect/shimmer-loader'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { Spinner } from '@renderer/components/ui/spinner'
import {
  FAVORITE_MODELS_ROW,
  openHostSettingsItem,
  openHostSettingsRow,
} from '@renderer/features/settings/host-sections'
import { Glyph } from '@renderer/features/shell/glyph'
import { formatShortcut } from '@renderer/lib/platform'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useAgentProviderConfig } from '@renderer/stores/agent-providers'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useBackLayer } from '@renderer/stores/back-layers'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { useSettingsStore } from '@renderer/stores/settings'
import { EffortDial } from './effort-dial'
import { dialStops, type SelectOption } from './levels'
import { matchesModel, modelLists } from './model-list'
import { isSelect } from './options'
import { pickerModels } from './picker-models'
import {
  isContextWindowSelect,
  isFast,
  isSpeedSelect,
  isStandardSpeedChoice,
  isUltracode,
  isUltrafastChoice,
  lockedNow,
  useSwitchLine,
} from './switch-options'
import { useSelectPick, useSelectPicks, useSwitchPicks, type Select } from './use-pick'

// The gradient's stops take their colors from the tokens (see .kettu-ultra-floor in affect.css).
const ULTRA_STOPS: [string, string, string] = ['currentColor', 'currentColor', 'currentColor']

const REASONING_MODEL_RE = /reasoner|thinking|\br1\b|\bo1\b|\bo3\b|\bo4\b/i

export interface ProviderModelSelection {
  /** Selected third-party provider, or null when switching back to the official login. */
  provider: ModelProvider | null
  protocol: ProviderProtocol | null
  modelId: string
  modelName: string
  mode: ProviderSwitchMode
}

function modelHasReasoning(modelId: string | null | undefined, provider?: ModelProvider): boolean {
  if (!modelId) return false
  const listed = provider?.models.find((m) => m.id === modelId)
  if (listed?.reasoning !== undefined) {
    return listed.reasoning === true
  }
  return REASONING_MODEL_RE.test(modelId)
}

function resolveProviderProtocol(
  harnessId: ReturnType<typeof harnessOf>,
  activeProvider: SessionProviderView | null,
  activeProviderRecord: ModelProvider | undefined,
): ProviderProtocol {
  if (activeProvider?.protocol) return activeProvider.protocol
  if (activeProviderRecord) {
    const compat = checkHarnessProviderCompatibility(harnessId, activeProviderRecord.endpoints)
    if (compat.compatible) return compat.protocol
  }
  return 'anthropic'
}

/** Stands in the model menu's place while an agent's options are read for the first time. */
export function ModelMenuLoading() {
  const { t } = useTranslation('composer')
  return (
    <span
      role="status"
      className="inline-flex h-7 animate-in items-center gap-1.5 px-1.5 text-[13px] font-medium text-muted-foreground fade-in fill-mode-backwards delay-200 animation-duration-(--duration-base)"
    >
      <Spinner aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate shimmer">{t('controls.readingModels')}</span>
    </span>
  )
}

/**
 * The model, its effort and the agent's switches on affectUI's Model Picker as it comes:
 * when the agent has bound model providers, groups official models and each provider's models
 * under provider headings with balances and switch-compatibility notes; otherwise shows the
 * classic single-provider model list.
 */
export function ModelMenu({
  agentId,
  hostId,
  harness,
  config,
  running = false,
  onSelect,
  open,
  onOpenChange,
  outOfCredit = false,
  source,
  onSwitchAgent,
  canSwitchAgent = true,
  activeProvider = null,
  hasTurns = false,
  onSelectProvider,
}: {
  agentId: AgentId
  /** The host the agent is on, null for this computer. */
  hostId: string | null
  /** The harness a switch that follows the agent's setting follows, such as Claude Code. */
  harness: string
  config: readonly ConfigOption[]
  running?: boolean
  onSelect: Select
  open?: boolean
  onOpenChange?: (open: boolean) => void
  outOfCredit?: boolean
  /** The harness and version the models come from. */
  source: string | null
  /** Opens the agent menu in this one's place; without it the menu has no Switch agent. */
  onSwitchAgent?: () => void
  /** Whether the agent can be switched now, which is only between turns. */
  canSwitchAgent?: boolean
  /** Active third-party model provider for this session/draft, or null for the official login. */
  activeProvider?: SessionProviderView | null
  /** True once the session has sent at least one turn, so incompatible switches show handoff notes. */
  hasTurns?: boolean
  /** Called when the user picks a model in a provider-grouped menu (provider or official). */
  onSelectProvider?: (selection: ProviderModelSelection) => void
}) {
  const { t } = useTranslation('composer')
  const harnessId = harnessOf(agentId)
  const providerCapable = supportsModelProviders(harnessId)
  const agentStatus = useAgentsStore((s) => agentsOn(s, hostId).byId[agentId])
  const { providers, config: agentProviderConfig } = useAgentProviderConfig(hostId, agentId)

  const model = config.find((o): o is SelectOption => o.category === 'model' && isSelect(o))
  const effort = config.find(
    (o): o is SelectOption => o.category === 'thought_level' && isSelect(o),
  )
  const modelSelects = config.filter(
    (o): o is SelectOption => o.category === 'model_config' && isSelect(o),
  )
  const switches = config.filter((o) => o.type === 'boolean')
  const [modelValue, pickModel] = useSelectPick(model, onSelect)
  const [effortValue, pickEffort] = useSelectPick(effort, onSelect)
  const selectPicks = useSelectPicks(onSelect)
  const flips = useSwitchPicks(onSelect)
  const switchLine = useSwitchLine(harness)
  const effortControl = useSettingsStore((s) => s.settings.appearance.effortControl)
  const choices = model?.choices
  const favorites = useAgentOptionsStore((s) => optionsOn(s, hostId)[agentId]?.pinned)
  const lists = useMemo(
    () => modelLists(choices ?? [], modelValue, { pinned: favorites }),
    [choices, modelValue, favorites],
  )

  const [innerOpen, setInnerOpen] = useState(false)
  const isOpen = open ?? innerOpen
  useOverlayPresence(isOpen, { dismissible: true })
  // While the dial turns, the trigger follows the level at its mark.
  const [preview, setPreview] = useState<string | null>(null)
  const changeOpen = (next: boolean) => {
    setInnerOpen(next)
    onOpenChange?.(next)
  }
  useBackLayer(isOpen, () => changeOpen(false))

  const basePicker = useMemo(() => pickerModels(lists, agentId, t), [lists, agentId, t])

  const providerById = useMemo(
    () => new Map(providers.map((provider) => [provider.id, provider])),
    [providers],
  )

  const boundProviders = useMemo(() => {
    if (!providerCapable) return []
    const items: Array<{
      provider: ModelProvider
      protocol: ProviderProtocol
      mainModel: string
    }> = []
    for (const binding of agentProviderConfig.bindings) {
      const provider = providerById.get(binding.providerId)
      if (!provider) continue
      const compat = checkHarnessProviderCompatibility(harnessId, provider.endpoints)
      if (!compat.compatible) continue
      items.push({ provider, protocol: compat.protocol, mainModel: binding.mainModel })
    }
    return items
  }, [providerCapable, agentProviderConfig.bindings, providerById, harnessId])

  const useGroupedMenu = providerCapable && (boundProviders.length > 0 || activeProvider !== null)

  const activeProviderRecord = activeProvider
    ? providerById.get(activeProvider.providerId)
    : undefined

  const currentTarget = useMemo<SessionProviderTarget>(
    () =>
      activeProvider
        ? {
            kind: 'provider',
            providerId: activeProvider.providerId,
            protocol: resolveProviderProtocol(harnessId, activeProvider, activeProviderRecord),
            model: activeProvider.model,
          }
        : { kind: 'official' },
    [activeProvider, activeProviderRecord, harnessId],
  )

  const currentReasoning = activeProvider
    ? modelHasReasoning(activeProvider.model, activeProviderRecord)
    : modelHasReasoning(lists.chosen?.choice.modelId ?? lists.chosen?.value)

  const officialAccountLabel =
    agentStatus?.account && agentStatus.account.kind !== 'none' ? agentStatus.account.label : null

  const groupedModels = useMemo<PickerModel[]>(() => {
    if (!useGroupedMenu) return basePicker.models
    const rows: PickerModel[] = []
    const handoffNote = (
      <>
        <Glyph icon={RefreshIcon} size={12} />
        <span>{t('providers.handoffInlineNote')}</span>
      </>
    )

    if (basePicker.models.length > 0) {
      const officialGroup = officialAccountLabel
        ? t('providers.officialGroupWithPlan', { plan: officialAccountLabel })
        : t('providers.officialGroup')
      const officialMode = classifyProviderSwitch({
        harnessId,
        hasTurns,
        current: currentTarget,
        next: { kind: 'official' },
        currentHasReasoning: currentReasoning,
      })
      for (const m of basePicker.models) {
        rows.push({
          id: m.id,
          name: m.name,
          ...(m.short ? { short: m.short } : {}),
          ...(m.description ? { description: m.description } : {}),
          ...(m.icon ? { icon: m.icon } : {}),
          group: officialGroup,
          ...(officialMode.kind === 'handoff'
            ? {
                note: handoffNote,
                caption: [officialGroup, t('providers.handoffCaption')].join(' · '),
              }
            : {}),
        })
      }
    }

    const seenProviderIds = new Set<string>()
    for (const { provider, protocol, mainModel } of boundProviders) {
      seenProviderIds.add(provider.id)
      const groupName = provider.isLocal
        ? t('providers.localGroupName', { name: provider.name })
        : provider.name
      const unreachable = isProviderUnreachable(provider)
      const balance = unreachable
        ? t('providers.notRunning')
        : formatProviderBalance(provider.balance)
      const enabled = provider.models.filter((m) => m.enabled)
      const candidateModels = enabled.length > 0 ? [...enabled] : [...provider.models]
      const ensureIds = [
        mainModel,
        activeProvider?.providerId === provider.id ? activeProvider.model : '',
      ].filter(Boolean)
      for (const id of ensureIds) {
        if (!candidateModels.some((m) => m.id === id)) {
          candidateModels.unshift({
            id,
            name: id,
            contextWindow: null,
            price: null,
            enabled: true,
            source: 'custom',
          })
        }
      }

      for (const entry of candidateModels) {
        const switchMode = classifyProviderSwitch({
          harnessId,
          hasTurns,
          current: currentTarget,
          next: {
            kind: 'provider',
            providerId: provider.id,
            protocol,
            model: entry.id,
          },
          currentHasReasoning: currentReasoning,
        })
        const ctx = entry.contextWindow ? formatContextTokens(entry.contextWindow) : null
        const isRouterAuto = provider.isLocal && entry.id.toLowerCase() === 'auto'
        const desc = isRouterAuto
          ? t('providers.routerModelDesc', { name: provider.name })
          : [entry.reasoning ? t('providers.reasoningTag') : null, ctx]
              .filter(Boolean)
              .join(' · ') || undefined
        const caption = isRouterAuto
          ? t('providers.routerModelCaption', { name: provider.name, model: entry.id })
          : [
              provider.name,
              ctx,
              switchMode.kind === 'handoff' ? t('providers.handoffCaption') : null,
            ]
              .filter(Boolean)
              .join(' · ')
        rows.push({
          id: encodeProviderModelChoice(provider.id, entry.id),
          name: entry.name || entry.id,
          description: desc,
          icon: (
            <ProviderMark
              name={provider.name}
              icon={provider.icon}
              presetId={provider.presetId}
              local={provider.isLocal}
              size={18}
            />
          ),
          group: groupName,
          ...(balance ? { groupMeta: balance } : {}),
          ...(unreachable ? { groupMetaTone: 'warn' as const } : {}),
          ...(switchMode.kind === 'handoff' ? { note: handoffNote } : {}),
          caption,
        })
      }
    }

    // Keep the active provider visible even if it was later detached from the agent.
    if (activeProvider && !seenProviderIds.has(activeProvider.providerId)) {
      const activeName = activeProviderRecord?.name ?? activeProvider.providerId
      rows.push({
        id: encodeProviderModelChoice(activeProvider.providerId, activeProvider.model),
        name: activeProvider.model,
        icon: (
          <ProviderMark
            name={activeName}
            icon={activeProviderRecord?.icon}
            presetId={activeProviderRecord?.presetId}
            local={activeProviderRecord?.isLocal}
            size={18}
          />
        ),
        group: activeName,
      })
    }

    return rows
  }, [
    useGroupedMenu,
    basePicker.models,
    officialAccountLabel,
    harnessId,
    hasTurns,
    currentTarget,
    currentReasoning,
    boundProviders,
    activeProvider,
    activeProviderRecord,
    t,
  ])

  const selectedPickerValue =
    useGroupedMenu && activeProvider
      ? encodeProviderModelChoice(activeProvider.providerId, activeProvider.model)
      : lists.chosen?.value

  const handleModelChange = (pickedId: string): void => {
    const decoded = decodeProviderModelChoice(pickedId)
    if (decoded) {
      const bound = boundProviders.find((item) => item.provider.id === decoded.providerId)
      const provider = bound?.provider ?? providerById.get(decoded.providerId)
      if (!provider) return
      const protocol =
        bound?.protocol ??
        (() => {
          const compat = checkHarnessProviderCompatibility(harnessId, provider.endpoints)
          return compat.compatible ? compat.protocol : (activeProvider?.protocol ?? 'anthropic')
        })()
      const mode = classifyProviderSwitch({
        harnessId,
        hasTurns,
        current: currentTarget,
        next: {
          kind: 'provider',
          providerId: provider.id,
          protocol,
          model: decoded.modelId,
        },
        currentHasReasoning: currentReasoning,
      })
      const modelEntry = provider.models.find((m) => m.id === decoded.modelId)
      onSelectProvider?.({
        provider,
        protocol,
        modelId: decoded.modelId,
        modelName: modelEntry?.name || decoded.modelId,
        mode,
      })
      return
    }
    if (activeProvider && onSelectProvider) {
      const mode = classifyProviderSwitch({
        harnessId,
        hasTurns,
        current: currentTarget,
        next: { kind: 'official' },
        currentHasReasoning: currentReasoning,
      })
      const read = basePicker.byValue.get(pickedId)
      onSelectProvider({
        provider: null,
        protocol: null,
        modelId: pickedId,
        modelName: read?.name ?? pickedId,
        mode,
      })
      return
    }
    pickModel(pickedId)
  }

  const dial = effort ? dialStops(effort, effortValue) : null
  // The trigger shows the level, and none for the agent's Default.
  const efforts =
    dial?.stops.map((s) => ({
      id: s.value,
      label: s.name,
      ...(s.isDefault ? { trigger: false as const } : {}),
    })) ?? []

  const selects: PickerSelect[] = modelSelects.map((o) => {
    const speed = isSpeedSelect(o)
    const contextWindow = isContextWindowSelect(o)
    return {
      id: o.id,
      label: o.name,
      hint: o.description ?? o.name,
      value: selectPicks.valueOf(o),
      disabled: lockedNow(o, running),
      choices: o.choices.map((c, index) => {
        const activeSpeed = speed && !isStandardSpeedChoice(c.value)
        const intense = activeSpeed && (isUltrafastChoice(c.value) || isUltrafastChoice(c.name))
        const expandedContext = contextWindow && index > 0
        return {
          id: c.value,
          label: c.name,
          hint: c.description ?? o.description ?? c.name,
          ...(activeSpeed
            ? {
                trigger: true,
                icon: <Glyph icon={FlashIcon} size={11} />,
                tone: intense ? ('intense' as const) : ('accent' as const),
              }
            : expandedContext
              ? {
                  trigger: true,
                  tone: 'accent' as const,
                }
              : {}),
        }
      }),
      onChange: (value) => selectPicks.pick(o, value),
    }
  })

  const toggles: PickerToggle[] = switches.map((o) => {
    const ultra = isUltracode(o)
    return {
      id: o.id,
      label: o.name,
      icon: <Glyph icon={isFast(o) ? FlashIcon : ultra ? WorkflowSquare01Icon : Settings02Icon} />,
      hint: switchLine(o, running) ?? o.name,
      on: flips.valueOf(o),
      disabled: lockedNow(o, running),
      flag: isFast(o),
      indicator: !isFast(o) && !!o.indicator,
      ...(ultra
        ? {
            onLabel: (
              <ShimmerText className="kettu-ultra-text" duration={2.4}>
                {o.name}
              </ShimmerText>
            ),
            effect: <GradientFloor className="kettu-ultra-floor" colors={ULTRA_STOPS} speed={4} />,
          }
        : {}),
    }
  })

  const actions: PickerAction[] = [
    ...(onSwitchAgent
      ? [
          {
            id: 'switch-agent',
            label: t('switchAgent.menu'),
            icon: <Glyph icon={ArrowDataTransferHorizontalIcon} />,
            disabled: !canSwitchAgent,
            ...(canSwitchAgent ? {} : { hint: t('switchAgent.betweenTurns') }),
            onSelect: onSwitchAgent,
          },
        ]
      : []),
    ...(providerCapable
      ? [
          {
            id: 'choose-model-providers',
            label: t('providers.menuAction'),
            icon: <Glyph icon={ServerStack01Icon} />,
            onSelect: () => {
              openHostSettingsItem(hostId, 'agents', agentId)
            },
          },
        ]
      : []),
  ]

  const triggerGlyph = activeProvider ? (
    <ProviderMark
      name={activeProviderRecord?.name ?? activeProvider.providerId}
      icon={activeProviderRecord?.icon}
      presetId={activeProviderRecord?.presetId}
      local={activeProviderRecord?.isLocal}
      size={14}
    />
  ) : isMultiVendorAgent(agentId) ? (
    <AgentMark agent={agentId} size={14} hostId={hostId} />
  ) : undefined

  return (
    // The composer focuses its field on a press anywhere else in it, which would close the menu
    // before a model row's click lands.
    <div data-composer-own className="contents">
      <ModelPicker
        className="kettu-model-picker"
        side="top"
        align="end"
        grouped={useGroupedMenu}
        models={groupedModels}
        more={useGroupedMenu ? [] : basePicker.more}
        moreFilter={(m, query) => {
          const read = basePicker.byValue.get(m.id)
          return read ? matchesModel(read, query) : m.name.toLowerCase().includes(query)
        }}
        moreNote={
          <span className="kettu-model-picker__note">
            {source && (
              <span className="min-w-0 truncate">{t('controls.modelsFrom', { source })}</span>
            )}
            <button
              type="button"
              className="kettu-model-picker__customize"
              onClick={() => {
                changeOpen(false)
                openHostSettingsRow(hostId, 'agents', agentId, FAVORITE_MODELS_ROW)
              }}
            >
              {t('controls.customizeModels')}
            </button>
          </span>
        }
        value={selectedPickerValue}
        onChange={handleModelChange}
        efforts={efforts}
        effort={preview ?? dial?.shown ?? ''}
        onEffortChange={pickEffort}
        effortLabel={effort?.name || t('controls.effort')}
        effortHint={t('controls.effortHint', { shortcut: formatShortcut('Alt+E') })}
        effortSlot={
          // On segments, the picker draws the levels as a track of its own.
          effort && dial && effortControl === 'dial' ? (
            <EffortDial
              className="kettu-model-picker__dial"
              label={effort.name || t('controls.effort')}
              stops={dial.stops}
              value={dial.shown}
              onChange={pickEffort}
              onPreview={setPreview}
            />
          ) : undefined
        }
        selects={selects}
        toggles={toggles}
        onToggle={(id, on) => {
          const option = switches.find((o) => o.id === id)
          if (option) flips.pick(option, on)
        }}
        actions={actions}
        open={isOpen}
        onOpenChange={changeOpen}
        triggerLead={outOfCredit ? <span aria-hidden className="kettu-model-warn" /> : undefined}
        triggerGlyph={triggerGlyph}
        triggerLabel={outOfCredit ? t('controls.modelOutOfCredit') : undefined}
        labels={{
          model: t('controls.model'),
          settings: t('controls.modelSettings'),
          speed: t('controls.speed'),
          quality: t('controls.quality'),
          cost: t('controls.cost'),
          varies: t('controls.varies'),
          moreModels: t('controls.moreModels'),
          searchModels: t('controls.searchModels'),
          noModels: t('controls.noModels'),
          noMatch: t('controls.noModelMatch'),
          choose: model || useGroupedMenu ? t('controls.chooseModel') : t('controls.options'),
        }}
      />
    </div>
  )
}
