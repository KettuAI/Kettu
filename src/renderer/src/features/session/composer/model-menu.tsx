import { useMemo, useState } from 'react'
import {
  ArrowDataTransferHorizontalIcon,
  FlashIcon,
  Settings02Icon,
  WorkflowSquare01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isMultiVendorAgent } from '@shared/agents'
import type { AgentId, ConfigOption } from '@shared/thread'
import { GradientFloor } from '@renderer/components/affect/gradient-floor'
import {
  ModelPicker,
  type PickerAction,
  type PickerSelect,
  type PickerToggle,
} from '@renderer/components/affect/model-picker'
import { ShimmerText } from '@renderer/components/affect/shimmer-loader'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Spinner } from '@renderer/components/ui/spinner'
import { FAVORITE_MODELS_ROW, openHostSettingsRow } from '@renderer/features/settings/host-sections'
import { Glyph } from '@renderer/features/shell/glyph'
import { formatShortcut } from '@renderer/lib/platform'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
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
 * The model, its effort and the agent's switches on affectUI's Model Picker as it comes: the main
 * models, the agent's favorites when it has any, with their bars, the rest in a More models card
 * beside it, the switches as its switch rows, and effort on a dial or as segments, as Appearance
 * sets.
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
}) {
  const { t } = useTranslation('composer')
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

  const { models, more, byValue } = pickerModels(lists, agentId, t)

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

  const actions: PickerAction[] = onSwitchAgent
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
    : []

  return (
    // The composer focuses its field on a press anywhere else in it, which would close the menu
    // before a model row's click lands.
    <div data-composer-own className="contents">
      <ModelPicker
        className="kettu-model-picker"
        side="top"
        align="end"
        models={models}
        more={more}
        moreFilter={(m, query) => {
          const read = byValue.get(m.id)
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
        value={lists.chosen?.value}
        onChange={pickModel}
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
        // 多厂商 Agent（如 Pi / OpenCode）在触发器上固定显示当前 Agent 自身图标，避免选跨厂商模型时误导，
        // 同时保持视觉完整；展开后的下拉列表仍按模型展示对应厂商图标。
        triggerGlyph={
          isMultiVendorAgent(agentId) ? (
            <AgentMark agent={agentId} size={14} hostId={hostId} />
          ) : undefined
        }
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
          choose: model ? t('controls.chooseModel') : t('controls.options'),
        }}
      />
    </div>
  )
}
