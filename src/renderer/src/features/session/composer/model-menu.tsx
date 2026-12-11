// 会话模型与参数选择菜单：当智能体绑定了模型服务商时按服务商分组展示模型、余额与切换提示。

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
import { resolveModelTriggerGlyphKind } from '@shared/agent-color'
import { harnessOf } from '@shared/agents'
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
import { AgentDotWrap, AgentMark } from '@renderer/components/agents/agent-mark'
import { useAgentDot } from '@renderer/components/agents/use-agent-dot'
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
import { ModelMark } from './model-mark'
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

// 渐变色标由主题 CSS Token 控制（见 affect.css 中 .kettu-ultra-floor）。
const ULTRA_STOPS: [string, string, string] = ['currentColor', 'currentColor', 'currentColor']

const REASONING_MODEL_RE = /reasoner|thinking|\br1\b|\bo1\b|\bo3\b|\bo4\b/i

export interface ProviderModelSelection {
  /** 选中的第三方模型服务商，切回官方登录时为 null。 */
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

/** 首次读取智能体模型选项时的占位指示器。 */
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
 * 模型、思考强度与智能体开关选择菜单：
 * 当智能体已绑定第三方模型服务商时，按官方账号与各服务商分组展示模型、余额与切换衔接说明；
 * 未绑定时保持原有的单一模型列表。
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
  sessionProvider,
  hasTurns = false,
  onSelectProvider,
}: {
  agentId: AgentId
  /** 智能体所在主机 ID，本机为 null。 */
  hostId: string | null
  /** 跟随智能体默认设置的 harness 名称，例如 Claude Code。 */
  harness: string
  config: readonly ConfigOption[]
  running?: boolean
  onSelect: Select
  open?: boolean
  onOpenChange?: (open: boolean) => void
  outOfCredit?: boolean
  /** 模型来源的 harness 与版本号。 */
  source: string | null
  /** 切换智能体回调；缺省时不展示“切换智能体”菜单项。 */
  onSwitchAgent?: () => void
  /** 当前是否允许切换智能体（轮次间隙或 auth_required / failed 等非运行停滞态允许）。 */
  canSwitchAgent?: boolean
  /** 当前输入框展示的第三方模型服务商（含运行中预约或空闲交接预览），使用官方登录时为 null。 */
  activeProvider?: SessionProviderView | null
  /** 会话底层当前真实生效的模型服务商，用于准确判定切换策略与跨协议边界；缺省时回退 `activeProvider`。 */
  sessionProvider?: SessionProviderView | null
  /** 会话是否已发出过至少一轮对话，用于展示跨服务商交接提示。 */
  hasTurns?: boolean
  /** 分组菜单中选中某个服务商或官方模型时的回调。 */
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
  const [modelValue, pickModel] = useSelectPick(model, onSelect, { showPending: true })
  const [effortValue, pickEffort] = useSelectPick(effort, onSelect)
  const selectPicks = useSelectPicks(onSelect)
  const flips = useSwitchPicks(onSelect)
  const switchLine = useSwitchLine(harness)
  const effortControl = useSettingsStore((s) => s.settings.appearance.effortControl)
  const choices = model?.choices
  const cachedOptions = useAgentOptionsStore((s) => optionsOn(s, hostId)[agentId])
  const favorites = cachedOptions?.pinned
  const effortUnsupported = Boolean(
    model &&
    model.choices.length > 0 &&
    !effort &&
    (harnessId === 'claude-code' || Object.keys(cachedOptions?.levels ?? {}).length > 0),
  )
  const lists = useMemo(
    () => modelLists(choices ?? [], modelValue, { pinned: favorites }),
    [choices, modelValue, favorites],
  )

  const [innerOpen, setInnerOpen] = useState(false)
  const isOpen = open ?? innerOpen
  useOverlayPresence(isOpen, { dismissible: true })
  // 旋转表盘时，触发器同步预览当前档位名称。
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

  const baseProvider = sessionProvider !== undefined ? sessionProvider : activeProvider
  const useGroupedMenu =
    providerCapable &&
    (boundProviders.length > 0 || activeProvider !== null || baseProvider !== null)

  const activeProviderRecord = activeProvider
    ? providerById.get(activeProvider.providerId)
    : undefined
  const baseProviderRecord = baseProvider ? providerById.get(baseProvider.providerId) : undefined

  const currentTarget = useMemo<SessionProviderTarget>(
    () =>
      baseProvider
        ? {
            kind: 'provider',
            providerId: baseProvider.providerId,
            protocol: resolveProviderProtocol(harnessId, baseProvider, baseProviderRecord),
            model: baseProvider.model,
          }
        : { kind: 'official' },
    [baseProvider, baseProviderRecord, harnessId],
  )

  const actualModelChoice = model
    ? model.choices.find((choice) => choice.value === String(model.value))
    : undefined
  const currentReasoning = baseProvider
    ? modelHasReasoning(baseProvider.model, baseProviderRecord)
    : modelHasReasoning(actualModelChoice?.modelId ?? (model ? String(model.value) : undefined))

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

    // 即使当前服务商事后被从智能体解绑，仍保留当前会话正在使用的条目可见。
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
    if ((activeProvider || baseProvider) && onSelectProvider) {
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
  // 触发器显示非默认的思考强度档位。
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
        // 上下文窗口选定非首档（如 1M）时在触发器展示简短档位徽章，默认档位保持简洁。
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
    ...(useGroupedMenu
      ? [
          {
            id: 'manage-model-providers',
            label: t('providers.menuAction'),
            icon: <Glyph icon={ServerStack01Icon} />,
            onSelect: () => {
              openHostSettingsItem(hostId, 'agents', agentId)
            },
          },
        ]
      : []),
  ]

  const agentDot = useAgentDot(agentId, hostId)
  const triggerKind = resolveModelTriggerGlyphKind({
    hasActiveProvider: activeProvider !== null,
    agentId,
    agentDot,
  })
  const triggerGlyph =
    triggerKind === 'provider' && activeProvider ? (
      <AgentDotWrap color={agentDot} size={14}>
        <ProviderMark
          name={activeProviderRecord?.name ?? activeProvider.providerId}
          icon={activeProviderRecord?.icon}
          presetId={activeProviderRecord?.presetId}
          local={activeProviderRecord?.isLocal}
          size={14}
        />
      </AgentDotWrap>
    ) : triggerKind === 'agent' ? (
      <AgentMark agent={agentId} size={14} hostId={hostId} />
    ) : triggerKind === 'model-with-dot' ? (
      <ModelMark read={lists.chosen} agentId={agentId} size={14} dot={agentDot} />
    ) : undefined

  return (
    // 防止点击菜单项时输入框抢焦提前关闭浮层。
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
        effortUnavailable={effortUnsupported ? t('controls.effortUnsupported') : undefined}
        effortUnavailableHint={effortUnsupported ? t('controls.effortUnsupportedHint') : undefined}
        effortSlot={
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
