// The rows of Settings › Agents › workflow.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Add01Icon, Delete02Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { WORKFLOW_STEPS_NUMBER_FIELD } from '@shared/number-field'
import { LIGHT_MODEL_CHARS } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import {
  canRunWorkflowSteps,
  CUSTOM_MODEL_TIERS,
  DEFAULT_WORKFLOW_STEP_AGENT,
  isInAutoModelPool,
  normalizeAutoModelPool,
  type AutoModelCandidate,
  type CustomModelTier,
  type WorkflowDefaultStepAgent,
  type WorkingStepLimit,
} from '@shared/workflow'
import {
  addWorkflowCustomModel,
  buildWorkflowCustomModelOptions,
  extractDiscoveredModels,
  isImeComposingKeyEvent,
  listWorkflowCustomModels,
  MAX_CUSTOM_MODELS_PER_AGENT,
  removeWorkflowCustomModel,
  setWorkflowCustomModelTier,
  type WorkflowCustomModelOption,
} from '@shared/workflow-custom-models'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark, AgentTile } from '@renderer/components/agents/agent-mark'
import { ChooseModelsItems, ChooseModelsRows } from '@renderer/components/providers/choose-models'
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from '@renderer/components/ui/combobox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { readFirstOptions } from '@renderer/features/session/new-session/prepared'
import { useAutoPoolCatalog } from '@renderer/features/session/new-session/workflow-auto-pool'
import { AutoModelPoolPicker } from '@renderer/features/session/new-session/workflow-auto-pool-picker'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import {
  agentKey,
  optionsLoaded,
  optionsOn,
  readHostAgentOptions,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import { agentName, menuAgents } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { workflowsKey, useHostWorkflows, useWorkflowsStore } from '@renderer/stores/workflows'
import {
  ControlError,
  IconAction,
  LoadingDots,
  SelectFace,
  SetButton,
  SettingSelect,
  SettingSwitch,
  Skel,
} from './controls'
import { NumberField } from './number-field'
import { BlockLine, ItemLine, PendingItemRow, RowLine, RowText, Thing } from './rows'
import { supportsModelProviders } from '@shared/agent-providers'
import { clearedBoundProvidersFor, useHostModelProviders } from '@renderer/stores/agent-providers'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { modelGroups, modelName, pinnedValue, rowValue } from './model-picker-options'
import { useApply } from './use-apply'
import { changedAgents, changeWorkflowSettings } from './workflow-data'

const AUTO_POOL_LIST_GLIDE: GlideFillOptions = {
  resolve: (target) => {
    const row = target.closest('button[role="checkbox"]')
    if (row) return row.matches(':disabled') ? null : row
    if (target.closest('p')) return null
    return undefined
  },
  ownsFill: (row) => row.matches('[aria-checked="true"]'),
  followFocus: true,
}

function attachAutoPoolListGlide(el: HTMLDivElement | null): (() => void) | void {
  if (!el || !supportsFineHover()) return
  return attachGlideFill(el, AUTO_POOL_LIST_GLIDE)
}

// 避免缺省配置时 selector 每次返回新对象引用，触发 React #185 无限更新循环。
const EMPTY_CUSTOM_MODELS: Partial<Record<AgentId, string[]>> = {}
const EMPTY_CUSTOM_MODEL_TIERS: Record<string, CustomModelTier> = {}
const EMPTY_SAVED_MODELS: readonly string[] = []

/** Workflow 功能总开关（#2853）：关闭后隐藏普通会话的工作流入口、工具与内置技能。 */
export function WorkflowEnabledSwitch({ label }: { label: string }) {
  const { useSettingsStore } = useHostScope()
  const enabled = useSettingsStore((s) => s.settings.workflow.enabled !== false)
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={enabled}
        onChange={(next) => apply({ workflow: { enabled: next } })}
      />
    </>
  )
}

/** Default agent strategy for workflow steps without an explicit pin or role. */
export function DefaultStepAgentChoice({ label }: { label: string }) {
  const levelName = useLevelName()
  const { t } = useTranslation('settings')
  const { hostId, useSettingsStore, useAgentsStore } = useHostScope()
  const value: WorkflowDefaultStepAgent = useSettingsStore(
    (s) => s.settings.workflow.defaultStepAgent ?? DEFAULT_WORKFLOW_STEP_AGENT,
  )
  const customModels = useSettingsStore(
    (s) => s.settings.workflow.customModels ?? EMPTY_CUSTOM_MODELS,
  )
  const [apply, error] = useApply()
  const [customInput, setCustomInput] = useState('')
  const [effortInput, setEffortInput] = useState('')
  const options = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const firstReads = useAgentOptionsStore((s) => s.firstReads)
  const { providers: hostProviders, configs: hostProviderConfigs } = useHostModelProviders(hostId)
  const agentsLoaded = useAgentsStore((s) => s.loaded || s.order.length > 0)
  const agentsById = useAgentsStore((s) => s.byId)
  const stepAgents = useAgentsStore(
    useShallow((s) =>
      menuAgents(s.order, s.byId).filter(
        (agent) => !agent.uninstalled && agent.id !== 'fake-agent' && canRunWorkflowSteps(agent.id),
      ),
    ),
  )

  const pinned = value.mode === 'pinned' ? value : null
  const pinnedCustom = pinned && customModels[pinned.agentId]?.includes(pinned.model)
  const current = pinned
    ? pinnedValue(
        pinned.agentId,
        pinnedCustom ? pinned.model : rowValue(options[pinned.agentId], pinned.model),
      )
    : value.mode
  const displayAgentName = (id: AgentId) => agentsById[id]?.name ?? agentName(id, hostId)
  const pinnedProviderCtx = pinned
    ? {
        agentId: pinned.agentId,
        providers: hostProviders,
        config: hostProviderConfigs[pinned.agentId],
        officialLabel: t('agents.modelProviders.officialDefault'),
      }
    : undefined
  const shown = pinned
    ? [
        displayAgentName(pinned.agentId),
        modelName(options[pinned.agentId], pinned.model, pinnedProviderCtx) ?? pinned.model,
        pinned.effort ? levelName(pinned.effort) : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : t(`agents.workflow.defaultStepAgent.${value.mode}`)

  const pinnedAgentListed =
    pinned !== null && stepAgents.some((agent) => agent.id === pinned.agentId)
  // 自定义模型全链路透传放行，仅当目标 Agent 自身已被移除或禁用时才提示不可用。
  const unavailable =
    pinned && agentsLoaded && !pinnedAgentListed
      ? t('agents.workflow.defaultStepAgent.unavailableAgent', {
          agent: displayAgentName(pinned.agentId),
        })
      : null

  const choose = (next: WorkflowDefaultStepAgent) => {
    if (JSON.stringify(next) !== JSON.stringify(value)) {
      apply({ workflow: { defaultStepAgent: next } })
    }
  }

  return (
    <>
      <ControlError error={error ?? unavailable} />
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) {
            for (const agent of stepAgents) {
              const officialDisabled =
                supportsModelProviders(agent.harnessId) &&
                hostProviderConfigs[agent.id]?.officialDisabled === true
              if (!officialDisabled) void readFirstOptions(hostId, agent.id)
            }
          }
        }}
      >
        <DropdownMenuTrigger className="ui-ss-select k-select" aria-label={label}>
          <SelectFace
            mark={pinned ? <AgentMark agent={pinned.agentId} hostId={hostId} /> : undefined}
            value={shown}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-68">
          <DropdownMenuRadioGroup
            value={current}
            onValueChange={(mode: 'session' | 'auto') => choose({ mode })}
          >
            {(['session', 'auto'] as const).map((mode) => (
              <DropdownMenuRadioItem key={mode} value={mode}>
                <span className="flex min-w-0 flex-col">
                  <span>{t(`agents.workflow.defaultStepAgent.${mode}`)}</span>
                  <span className="text-hint text-tertiary">
                    {t(`agents.workflow.defaultStepAgent.${mode}Hint`)}
                  </span>
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('agents.workflow.defaultStepAgent.pinned')}</DropdownMenuLabel>
            {stepAgents.length === 0 ? (
              <DropdownMenuItem disabled>
                {t('agents.workflow.defaultStepAgent.noStepAgents')}
              </DropdownMenuItem>
            ) : (
              stepAgents.map((agent) => {
                const groups = modelGroups(options[agent.id], {
                  agentId: agent.id,
                  providers: hostProviders,
                  config: hostProviderConfigs[agent.id],
                  officialLabel: t('agents.modelProviders.officialDefault'),
                })
                const cleared = clearedBoundProvidersFor(
                  agent.id,
                  hostProviderConfigs[agent.id],
                  hostProviders,
                )
                const saved = customModels[agent.id] ?? []
                const mark = <AgentMark agent={agent.id} size={15} hostId={hostId} />
                return (
                  <DropdownMenuSub key={agent.id}>
                    <DropdownMenuSubTrigger>
                      {mark}
                      <span className="min-w-0 flex-1 truncate">{agent.name}</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="w-76">
                      <DropdownMenuRadioGroup
                        value={current}
                        onValueChange={(picked: string) =>
                          choose({
                            mode: 'pinned',
                            agentId: agent.id,
                            model: picked.slice(agent.id.length + 1),
                          })
                        }
                      >
                        {saved.length > 0 && (
                          <DropdownMenuGroup>
                            <DropdownMenuLabel>
                              {t('agents.workflow.defaultStepAgent.customGroup')}
                            </DropdownMenuLabel>
                            {saved.map((modelId) => (
                              <DropdownMenuRadioItem
                                key={modelId}
                                value={pinnedValue(agent.id, modelId)}
                              >
                                <span className="min-w-0 truncate font-mono text-code">
                                  {modelId}
                                </span>
                              </DropdownMenuRadioItem>
                            ))}
                          </DropdownMenuGroup>
                        )}
                        {groups.map(({ key, group, showHeader, models }) => (
                          <DropdownMenuGroup key={key}>
                            {showHeader && <DropdownMenuLabel>{group}</DropdownMenuLabel>}
                            {models.map((model) => {
                              const rowTitle =
                                model.rawModelId && model.rawModelId !== model.label
                                  ? `${model.label} · ${model.rawModelId}`
                                  : model.label
                              return (
                                <DropdownMenuRadioItem
                                  key={model.value}
                                  value={pinnedValue(agent.id, model.value)}
                                  title={rowTitle}
                                >
                                  <span className="min-w-0 flex-1 truncate">{model.label}</span>
                                  {model.disambiguator && (
                                    <span className="max-w-32 shrink-0 truncate text-hint text-tertiary">
                                      {model.disambiguator}
                                    </span>
                                  )}
                                </DropdownMenuRadioItem>
                              )
                            })}
                          </DropdownMenuGroup>
                        ))}
                        {groups.length === 0 && saved.length === 0 && cleared.length === 0 && (
                          <DropdownMenuItem disabled>
                            {t(
                              firstReads[agentKey(hostId, agent.id)]?.reading === true
                                ? 'general.lightModel.reading'
                                : 'general.lightModel.noModels',
                            )}
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuRadioGroup>
                      <ChooseModelsItems providers={cleared} hostId={hostId} />
                      <DropdownMenuSeparator />
                      {/* 支持在设置页直接手填自定义模型 ID 与可选思考深度 Effort。 */}
                      <div
                        className="flex flex-col gap-1.5 p-2"
                        onKeyDown={(event) => event.stopPropagation()}
                      >
                        <input
                          type="text"
                          value={customInput}
                          onChange={(event) => setCustomInput(event.target.value)}
                          placeholder={t('agents.workflow.defaultStepAgent.customModelPlaceholder')}
                          spellCheck={false}
                          className="h-7 w-full rounded-md border border-border bg-(--bg-surface) px-2 font-mono text-code text-foreground outline-none focus-visible:ring-1 focus-visible:ring-(--focus)"
                        />
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={effortInput}
                            onChange={(event) => setEffortInput(event.target.value)}
                            placeholder={t('agents.workflow.defaultStepAgent.effortPlaceholder')}
                            spellCheck={false}
                            className="h-7 min-w-0 flex-1 rounded-md border border-border bg-(--bg-surface) px-2 text-hint text-foreground outline-none focus-visible:ring-1 focus-visible:ring-(--focus)"
                          />
                          <SetButton
                            disabled={customInput.trim() === ''}
                            onClick={() => {
                              const model = customInput.trim()
                              const effort = effortInput.trim() || null
                              if (!model) return
                              choose({
                                mode: 'pinned',
                                agentId: agent.id,
                                model,
                                ...(effort ? { effort } : {}),
                              })
                              if (!saved.includes(model)) {
                                apply({
                                  workflow: {
                                    customModels: {
                                      ...customModels,
                                      [agent.id]: [...saved, model],
                                    },
                                  },
                                })
                              }
                              setCustomInput('')
                              setEffortInput('')
                            }}
                          >
                            {t('agents.workflow.defaultStepAgent.applyCustom')}
                          </SetButton>
                        </div>
                      </div>
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                )
              })
            )}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}

/** 集中管理各 Agent 自定义/中转模型 ID 及 Auto 能力档位（未标注 / Fast / Balanced / Strong）。 */
export function CustomModelsManager({ text }: { text: ReactNode }) {
  const { t } = useTranslation('settings')
  const { hostId, useSettingsStore, useAgentsStore } = useHostScope()
  const customModels = useSettingsStore(
    (s) => s.settings.workflow.customModels ?? EMPTY_CUSTOM_MODELS,
  )
  const customModelTiers = useSettingsStore(
    (s) => s.settings.workflow.customModelTiers ?? EMPTY_CUSTOM_MODEL_TIERS,
  )
  const options = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const firstReads = useAgentOptionsStore((s) => s.firstReads)
  const stepAgents = useAgentsStore(
    useShallow((s) =>
      menuAgents(s.order, s.byId).filter(
        (agent) => !agent.uninstalled && agent.id !== 'fake-agent' && canRunWorkflowSteps(agent.id),
      ),
    ),
  )
  const [apply, error] = useApply()
  const [selectedAgent, setSelectedAgent] = useState<AgentId | ''>('')
  const [openScope, setOpenScope] = useState<string | null>(null)
  const [draft, setDraft] = useState<{ text: string; pickedScope: string | null }>({
    text: '',
    pickedScope: null,
  })
  const highlightedRef = useRef<{ scope: string; choice: WorkflowCustomModelOption | undefined }>({
    scope: '',
    choice: undefined,
  })
  const comboboxAnchor = useComboboxAnchor()

  const activeAgent: AgentId | null =
    selectedAgent && stepAgents.some((a) => a.id === selectedAgent)
      ? selectedAgent
      : (stepAgents[0]?.id ?? null)
  const scopeKey = `${hostId ?? ''}\0${activeAgent ?? ''}`
  const open = openScope === scopeKey
  const modelInput = draft.pickedScope !== null && draft.pickedScope !== scopeKey ? '' : draft.text

  const loadAgentModels = (agentId: AgentId) => {
    if (hostId !== null && !optionsLoaded(useAgentOptionsStore.getState(), hostId)) {
      void readHostAgentOptions(hostId).then(() => readFirstOptions(hostId, agentId))
      return
    }
    void readFirstOptions(hostId, agentId)
  }

  const entries = useMemo(
    () => listWorkflowCustomModels(customModels, customModelTiers),
    [customModels, customModelTiers],
  )
  const discoveredModels = useMemo(
    () => (activeAgent ? extractDiscoveredModels(options[activeAgent]) : []),
    [activeAgent, options],
  )
  const savedForAgent = activeAgent
    ? (customModels[activeAgent] ?? EMPTY_SAVED_MODELS)
    : EMPTY_SAVED_MODELS
  const { options: modelOptions, validation } = useMemo(
    () => buildWorkflowCustomModelOptions(discoveredModels, savedForAgent, modelInput),
    [discoveredModels, savedForAgent, modelInput],
  )
  const hasDiscoveredOptions = modelOptions.some((choice) => !choice.custom)
  const readingModels =
    activeAgent !== null && firstReads[agentKey(hostId, activeAgent)]?.reading === true

  const inputMessage =
    validation.issue === 'duplicate'
      ? t('agents.workflow.customModels.alreadyAdded')
      : validation.issue === 'too_long'
        ? t('agents.workflow.customModels.tooLong', { max: LIGHT_MODEL_CHARS })
        : validation.issue === 'invalid_chars'
          ? t('agents.workflow.customModels.invalidId')
          : validation.issue === 'limit_reached'
            ? t('agents.workflow.customModels.limitReached', { max: MAX_CUSTOM_MODELS_PER_AGENT })
            : null
  const inputInvalid =
    validation.issue === 'too_long' ||
    validation.issue === 'invalid_chars' ||
    validation.issue === 'limit_reached'

  const addModel = (rawValue: string = modelInput) => {
    if (!activeAgent) return
    const result = addWorkflowCustomModel(customModels, activeAgent, rawValue)
    if (!result.added) return
    apply({ workflow: { customModels: result.next } })
    highlightedRef.current = { scope: scopeKey, choice: undefined }
    setDraft({ text: '', pickedScope: null })
    setOpenScope(null)
  }

  const removeModel = (agentId: AgentId, model: string) => {
    apply({
      workflow: removeWorkflowCustomModel(customModels, customModelTiers, agentId, model),
    })
  }

  const setTier = (agentId: AgentId, model: string, tier: CustomModelTier | null) => {
    apply({
      workflow: {
        customModelTiers: setWorkflowCustomModelTier(customModelTiers, agentId, model, tier),
      },
    })
  }

  // 无可用智能体时展示禁用的占位选项，避免触发器显示空白。
  const agentOptions =
    stepAgents.length > 0
      ? stepAgents.map((agent) => ({
          value: agent.id as string,
          label: agent.name,
          icon: <AgentMark agent={agent.id} size={14} hostId={hostId} />,
        }))
      : [
          {
            value: '',
            label: t('agents.workflow.defaultStepAgent.noStepAgents'),
            disabled: true,
          },
        ]

  const tierOptions: { value: CustomModelTier | ''; label: string }[] = [
    { value: '', label: t('agents.workflow.customModels.tier.unset') },
    ...CUSTOM_MODEL_TIERS.map((tier) => ({
      value: tier,
      label: t(`agents.workflow.customModels.tier.${tier}`),
    })),
  ]

  const emptyMessage =
    inputMessage ??
    (discoveredModels.length > 0 && savedForAgent.length > 0 && validation.id === ''
      ? t('agents.workflow.customModels.allSaved')
      : t('agents.workflow.customModels.noModels'))

  return (
    <>
      <BlockLine text={text}>{error && <ControlError error={error} />}</BlockLine>
      <div className="k-custom-models__form">
        <SettingSelect
          label={t('agents.workflow.customModels.agentLabel')}
          align="start"
          className="k-custom-models__agent"
          value={activeAgent ?? ''}
          disabled={stepAgents.length === 0}
          options={agentOptions}
          onChange={(next) => {
            setSelectedAgent(next as AgentId)
            setOpenScope(null)
            highlightedRef.current = { scope: '', choice: undefined }
            if (draft.pickedScope !== null) setDraft({ text: '', pickedScope: null })
          }}
        />
        <Combobox<WorkflowCustomModelOption>
          items={modelOptions}
          filteredItems={modelOptions}
          value={null}
          open={open}
          onOpenChange={(nextOpen) => {
            setOpenScope(nextOpen ? scopeKey : null)
            if (!nextOpen) highlightedRef.current = { scope: scopeKey, choice: undefined }
            else if (activeAgent) loadAgentModels(activeAgent)
          }}
          inputValue={modelInput}
          onInputValueChange={(nextValue, details) => {
            if (details.reason === 'input-change' || details.reason === 'clear-press') {
              setDraft({ text: nextValue, pickedScope: null })
            }
          }}
          onItemHighlighted={(choice) => {
            highlightedRef.current = { scope: scopeKey, choice }
          }}
          onValueChange={(choice) => {
            if (!choice) return
            highlightedRef.current = { scope: scopeKey, choice: undefined }
            if (choice.custom) {
              addModel(choice.id)
              return
            }
            setDraft({ text: choice.id, pickedScope: scopeKey })
            setOpenScope(null)
          }}
          itemToStringLabel={(choice) => choice.id}
          isItemEqualToValue={(a, b) => a.id === b.id && Boolean(a.custom) === Boolean(b.custom)}
          autoHighlight
          disabled={!activeAgent}
        >
          <div ref={comboboxAnchor} className="k-custom-models__combobox">
            <ComboboxInput
              showTrigger
              disabled={!activeAgent}
              aria-label={t('agents.workflow.customModels.modelLabel')}
              aria-invalid={inputInvalid || undefined}
              placeholder={t('agents.workflow.customModels.placeholder')}
              spellCheck={false}
              autoComplete="off"
              className="w-full k-custom-models__combobox-input"
              onKeyDown={(event) => {
                if (isImeComposingKeyEvent(event)) {
                  if (event.key === 'Enter') event.preventBaseUIHandler()
                  return
                }
                if (event.key !== 'Enter') return
                // 候选下拉展开且存在高亮项时，交由 Combobox 优先选中高亮候选项。
                const hasHighlighted =
                  highlightedRef.current.scope === scopeKey &&
                  highlightedRef.current.choice !== undefined
                if (open && hasHighlighted) return
                event.preventDefault()
                event.preventBaseUIHandler()
                addModel()
              }}
            />
          </div>
          <ComboboxContent
            anchor={comboboxAnchor}
            align="start"
            sideOffset={6}
            className="flex min-w-72 flex-col"
          >
            <ComboboxList className="max-h-72 px-1.5 pt-1 pb-1.5">
              {(choice: WorkflowCustomModelOption) => (
                <ComboboxItem
                  key={choice.custom ? `custom:${choice.id}` : choice.id}
                  value={choice}
                  className={cn(
                    'h-9 gap-2.5 rounded-lg py-1 pr-2 pl-2 [&>span.absolute]:hidden',
                    choice.custom &&
                      hasDiscoveredOptions &&
                      'mt-1.5 before:pointer-events-none before:absolute before:-top-1 before:right-1.5 before:left-1.5 before:h-px before:bg-border-soft',
                  )}
                >
                  {choice.custom ? (
                    <span className="flex min-w-0 flex-1 items-center gap-1.5 text-control-on">
                      <Icon icon={Add01Icon} size={13} />
                      <span className="truncate text-menu font-medium">
                        {t('agents.workflow.customModels.useCustom', { id: choice.id })}
                      </span>
                    </span>
                  ) : (
                    <span className="flex min-w-0 flex-1 items-baseline justify-between gap-2">
                      <span
                        className={cn(
                          'truncate text-menu text-primary',
                          choice.name === choice.id && 'font-mono',
                        )}
                      >
                        {choice.name}
                      </span>
                      {choice.name !== choice.id && (
                        <span className="max-w-[55%] shrink-0 truncate font-mono text-small text-tertiary">
                          {choice.id}
                        </span>
                      )}
                    </span>
                  )}
                </ComboboxItem>
              )}
            </ComboboxList>
            <ComboboxEmpty>
              {readingModels ? (
                <span className="flex items-center gap-2 text-small text-tertiary">
                  <LoadingDots decorative className="size-3" />
                  {t('general.lightModel.reading')}
                </span>
              ) : (
                emptyMessage
              )}
            </ComboboxEmpty>
            {readingModels && modelOptions.length > 0 && (
              <p
                role="status"
                className="flex items-center gap-2 px-3.5 pb-2 text-small text-tertiary"
              >
                <LoadingDots decorative className="size-3" />
                {t('general.lightModel.reading')}
              </p>
            )}
          </ComboboxContent>
        </Combobox>
        <SetButton
          size="lg"
          disabled={!activeAgent || validation.issue !== null}
          onClick={() => addModel()}
        >
          {t('agents.workflow.customModels.add')}
        </SetButton>
      </div>
      {inputMessage && (
        <p role="status" className={cn('k-block-note', inputInvalid && 'k-error')}>
          {inputMessage}
        </p>
      )}
      {entries.length === 0 ? (
        <p className="k-block-note">{t('agents.workflow.customModels.empty')}</p>
      ) : (
        <ul className="k-inset k-list k-custom-models__list">
          {entries.map((item) => (
            <li key={`${item.agentId}:${item.model}`} className="k-list__row k-custom-models__item">
              <div className="k-custom-models__meta">
                <AgentMark agent={item.agentId} size={14} hostId={hostId} />
                <span className="k-custom-models__agent-name">
                  {agentName(item.agentId, hostId)}
                </span>
                <span className="k-list__name k-mono" title={item.model}>
                  {item.model}
                </span>
              </div>
              <div className="k-custom-models__actions">
                <SettingSelect<CustomModelTier | ''>
                  label={t('agents.workflow.customModels.tierLabel', { model: item.model })}
                  className={cn(
                    'k-custom-models__tier',
                    item.tier === null && 'k-custom-models__tier--unset',
                  )}
                  value={item.tier ?? ''}
                  options={tierOptions}
                  onChange={(next) => setTier(item.agentId, item.model, next === '' ? null : next)}
                />
                <IconAction
                  label={t('agents.workflow.customModels.remove')}
                  icon={Delete02Icon}
                  danger
                  onClick={() => removeModel(item.agentId, item.model)}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

/** How many step sessions work at once across the host's tasks. */
export function StepLimitSelect({ label }: { label: string }) {
  const { useSettingsStore } = useHostScope()
  const limit = useSettingsStore((s) => s.settings.workflow.maxWorkingSteps)
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <NumberField
        label={label}
        value={limit}
        spec={WORKFLOW_STEPS_NUMBER_FIELD}
        data-number-field="workflow-steps"
        onChange={(next) => {
          if (next !== null) apply({ workflow: { maxWorkingSteps: next as WorkingStepLimit } })
        }}
      />
    </>
  )
}

/** Agents can suggest a workflow: read again each time the page shows, as agents come and go. */
export function SuggestSwitch() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const { hostId } = scope
  const suggest = useWorkflowsStore(
    (s) => s.byHost[workflowsKey(hostId)]?.settings?.suggest ?? null,
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    void useWorkflowsStore.getState().load(hostId)
  }, [hostId])
  if (suggest === null) return <Skel shape="switch" />
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={t('agents.workflow.suggest.name')}
        checked={suggest}
        disabled={busy}
        onChange={(next) => {
          setBusy(true)
          setError(null)
          changeWorkflowSettings(scope, { suggest: next })
            .catch((failure: unknown) => setError(errorMessage(failure)))
            .finally(() => setBusy(false))
        }}
      />
    </>
  )
}

/** Persisted default `(Agent, Model)` candidate pool configuration for workflow Auto mode. */
export function AutoModelPoolRow({ pool }: { pool: AutoModelCandidate[] | null }) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)

  const updatePool = (next: AutoModelCandidate[] | null) => {
    setBusy(true)
    setError(null)
    changeWorkflowSettings(scope, { autoModelPool: next })
      .catch((failure: unknown) => setError(errorMessage(failure)))
      .finally(() => setBusy(false))
  }

  const agentCount = pool ? new Set(pool.map((c) => c.agentId)).size : 0
  const summary =
    pool === null
      ? t('agents.workflow.auto.pool.unrestricted')
      : pool.length === 0
        ? t('agents.workflow.auto.pool.emptySummary')
        : t('agents.workflow.auto.pool.summary', { models: pool.length, agents: agentCount })

  return (
    <div className="flex flex-col gap-2.5 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="k-name">{t('agents.workflow.auto.pool.name')}</div>
          <ItemLine>{summary}</ItemLine>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <ControlError error={error} />
          {pool !== null && (
            <SetButton size="sm" variant="ghost" disabled={busy} onClick={() => updatePool(null)}>
              {t('agents.workflow.auto.pool.clearRestriction')}
            </SetButton>
          )}
          <SetButton size="sm" loading={busy} onClick={() => setOpen((prev) => !prev)}>
            {open ? t('agents.workflow.auto.pool.done') : t('agents.workflow.auto.pool.configure')}
          </SetButton>
        </div>
      </div>
      {(open || pool !== null) && (
        <div className="rounded-xl bg-subtle/40 p-2.5 shadow-[inset_0_0_0_0.5px_var(--border-subtle)]">
          <AutoModelPoolPicker
            hostId={scope.hostId}
            value={pool}
            onChange={updatePool}
            disabled={busy}
          />
        </div>
      )}
    </div>
  )
}

export function AutoPickRow({
  agentId,
  name,
  account,
  allowed,
  byDefault,
  pool,
}: {
  agentId: AgentId
  name: string
  account: { label: string; email?: string | null } | null
  allowed: boolean
  byDefault: boolean
  pool: AutoModelCandidate[] | null
}) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const { catalog } = useAutoPoolCatalog(scope.hostId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const agentCatalog = catalog.find((entry) => entry.agentId === agentId)
  const selectedModels = pool ? pool.filter((c) => c.agentId === agentId).map((c) => c.model) : null
  const modelScopeHint = !allowed
    ? null
    : selectedModels === null
      ? t('agents.workflow.auto.pool.agentAllModels')
      : selectedModels.length === 0
        ? t('agents.workflow.auto.pool.agentNoneInPool')
        : t('agents.workflow.auto.pool.agentSelectedCount', { count: selectedModels.length })
  const line = [
    account?.label.trim() || null,
    account?.email?.trim() || null,
    byDefault ? null : t('agents.workflow.auto.offByDefault'),
    modelScopeHint,
  ].filter(Boolean)

  const toggleModel = (model: string) => {
    setBusy(true)
    setError(null)
    const base = pool ?? []
    const exists = isInAutoModelPool(base, agentId, model)
    const next = exists
      ? base.filter((c) => !(c.agentId === agentId && c.model === model))
      : [...base, { agentId, model }]
    changeWorkflowSettings(scope, { autoModelPool: normalizeAutoModelPool(next) ?? [] })
      .catch((failure: unknown) => setError(errorMessage(failure)))
      .finally(() => setBusy(false))
  }

  return (
    <div className="ui-sg-row">
      <Thing
        mark={<AgentTile agent={agentId} size={24} />}
        name={<span className="k-name">{name}</span>}
      >
        {line.length > 0 && <ItemLine>{line.join(' · ')}</ItemLine>}
      </Thing>
      <span className="ui-sg-control">
        <ControlError error={error} />
        {allowed && (
          <Popover
            onOpenChange={(open) => {
              if (open) void readFirstOptions(scope.hostId, agentId)
            }}
          >
            <PopoverTrigger
              render={
                <SetButton size="sm" variant="ghost" disabled={busy}>
                  {selectedModels === null
                    ? t('agents.workflow.auto.pool.pickModels')
                    : t('agents.workflow.auto.pool.selectedModelsBtn', {
                        count: selectedModels.length,
                      })}
                </SetButton>
              }
            />
            <PopoverContent align="end" sideOffset={6} className="w-72 gap-2 p-2.5">
              <div className="flex items-center justify-between gap-2 text-small">
                <span className="font-medium text-primary">
                  {t('agents.workflow.auto.pool.agentModelsTitle', { agent: name })}
                </span>
                {pool !== null && selectedModels && selectedModels.length > 0 && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setBusy(true)
                      setError(null)
                      changeWorkflowSettings(scope, {
                        autoModelPool: pool.filter((c) => c.agentId !== agentId),
                      })
                        .catch((failure: unknown) => setError(errorMessage(failure)))
                        .finally(() => setBusy(false))
                    }}
                    className="text-small text-link hover:underline"
                  >
                    {t('agents.workflow.auto.pool.clearAgent')}
                  </button>
                )}
              </div>
              <div
                ref={attachAutoPoolListGlide}
                className="relative isolate flex max-h-56 flex-col gap-0.5 overflow-x-hidden overflow-y-auto [--glide-fill-bg:var(--bg-hover)]"
              >
                {(agentCatalog?.models ?? []).length === 0 ? (
                  <p className="px-1 py-1 text-small text-tertiary">
                    {agentCatalog?.reading
                      ? t('general.lightModel.reading')
                      : t('general.lightModel.noModels')}
                  </p>
                ) : (
                  (agentCatalog?.models ?? []).map((model) => {
                    const checked = pool !== null && isInAutoModelPool(pool, agentId, model.value)
                    return (
                      <button
                        key={model.value}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        disabled={busy}
                        onClick={() => toggleModel(model.value)}
                        className={cn(
                          'flex min-h-7 w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-small transition-colors',
                          checked
                            ? 'bg-subtle text-primary'
                            : 'text-secondary hover:bg-hover hover:text-primary',
                        )}
                      >
                        <span
                          className={cn(
                            'grid size-3.5 shrink-0 place-items-center rounded-[4px] border',
                            checked
                              ? 'border-(--control-on) bg-control-on text-switch-thumb'
                              : 'border-(--border-strong) bg-surface',
                          )}
                        >
                          {checked && <Icon icon={Tick02Icon} size={10} />}
                        </span>
                        <span className="min-w-0 flex-1 truncate">
                          <span className={cn(model.custom && 'font-mono text-code')}>
                            {model.name}
                          </span>
                        </span>
                      </button>
                    )
                  })
                )}
              </div>
              <ChooseModelsRows providers={agentCatalog?.cleared ?? []} hostId={scope.hostId} />
            </PopoverContent>
          </Popover>
        )}
        <SettingSwitch
          label={t('agents.workflow.auto.switch', { agent: name })}
          checked={allowed}
          disabled={busy}
          onChange={(next) => {
            setBusy(true)
            setError(null)
            changeWorkflowSettings(scope, { autoPick: { [agentId]: next } })
              .catch((failure: unknown) => setError(errorMessage(failure)))
              .finally(() => setBusy(false))
          }}
        />
      </span>
    </div>
  )
}

/** Back to the default for every agent: subscriptions on, API keys off, unrestricted model pool. */
export function ResetAuto() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const settings = useHostWorkflows(scope.hostId).settings
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reset = () => {
    const autoPick = Object.fromEntries(changedAgents(settings).map((id) => [id, null]))
    setBusy(true)
    setError(null)
    changeWorkflowSettings(scope, { autoPick, autoModelPool: null })
      .catch((failure: unknown) => setError(errorMessage(failure)))
      .finally(() => setBusy(false))
  }
  return (
    <>
      <ControlError error={error} />
      <SetButton size="sm" variant="ghost" loading={busy} onClick={reset}>
        {t('agents.workflow.auto.reset')}
      </SetButton>
    </>
  )
}

export function AgentsLoading() {
  return <PendingItemRow nameWidth={132} detailWidth={196} control={<Skel shape="switch" />} />
}

export function ReadFailed({ error }: { error: string }) {
  const { t } = useTranslation(['settings', 'common'])
  const { hostId } = useHostScope()
  const [busy, setBusy] = useState(false)
  return (
    <RowLine
      text={
        <RowText
          name={t('agents.workflow.auto.readFailed')}
          description={<span className="k-error">{error}</span>}
        />
      }
    >
      <SetButton
        loading={busy}
        onClick={() => {
          setBusy(true)
          void useWorkflowsStore
            .getState()
            .load(hostId)
            .finally(() => setBusy(false))
        }}
      >
        {t('common:actions.retry')}
      </SetButton>
    </RowLine>
  )
}
