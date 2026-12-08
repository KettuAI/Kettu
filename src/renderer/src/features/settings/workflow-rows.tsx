// The rows of Settings › Agents › workflow.

import { useEffect, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { AgentId } from '@shared/thread'
import {
  canRunWorkflowSteps,
  CUSTOM_MODEL_TIERS,
  DEFAULT_WORKFLOW_STEP_AGENT,
  WORKING_STEP_LIMITS,
  type CustomModelTier,
  type WorkflowDefaultStepAgent,
  type WorkingStepLimit,
} from '@shared/workflow'
import { AgentMark, AgentTile } from '@renderer/components/agents/agent-mark'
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
import { splitChoiceName } from '@renderer/features/session/composer/model-list'
import { readFirstOptions } from '@renderer/features/session/new-session/prepared'
import { errorMessage } from '@renderer/lib/host'
import { agentKey, optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentName, menuAgents } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { workflowsKey, useHostWorkflows, useWorkflowsStore } from '@renderer/stores/workflows'
import {
  ControlError,
  SelectFace,
  SetButton,
  SetInput,
  SettingSelect,
  SettingSwitch,
  Skel,
} from './controls'
import { BlockLine, ItemLine, PendingItemRow, RowLine, RowText, Thing } from './rows'
import { modelGroups, modelName, pinnedValue } from './model-picker-options'
import { useApply } from './use-apply'
import { changedAgents, changeWorkflowSettings } from './workflow-data'

const STEP_LIMITS = WORKING_STEP_LIMITS.map((n) => ({ value: String(n), label: String(n) }))

// 避免缺省配置时 selector 每次返回新对象引用，触发 React #185 无限更新循环。
const EMPTY_CUSTOM_MODELS: Partial<Record<AgentId, string[]>> = {}
const EMPTY_CUSTOM_MODEL_TIERS: Record<string, CustomModelTier> = {}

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
  const current = pinned ? pinnedValue(pinned.agentId, pinned.model) : value.mode
  const displayAgentName = (id: AgentId) => agentsById[id]?.name ?? agentName(id, hostId)
  const shown = pinned
    ? [
        displayAgentName(pinned.agentId),
        modelName(options[pinned.agentId], pinned.model) ?? pinned.model,
        pinned.effort ? pinned.effort : null,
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
          if (open) for (const agent of stepAgents) void readFirstOptions(hostId, agent.id)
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
                const groups = modelGroups(options[agent.id])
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
                        {groups.map(({ group, models }) => (
                          <DropdownMenuGroup key={group ?? ''}>
                            {group !== null && groups.length > 1 && (
                              <DropdownMenuLabel>{group}</DropdownMenuLabel>
                            )}
                            {models.map((model) => (
                              <DropdownMenuRadioItem
                                key={model.value}
                                value={pinnedValue(agent.id, model.value)}
                              >
                                <span className="min-w-0 truncate">
                                  {group !== null && groups.length > 1
                                    ? splitChoiceName(model)[1]
                                    : model.name}
                                </span>
                              </DropdownMenuRadioItem>
                            ))}
                          </DropdownMenuGroup>
                        ))}
                        {groups.length === 0 && saved.length === 0 && (
                          <DropdownMenuItem disabled>
                            {t(
                              firstReads[agentKey(hostId, agent.id)]?.reading === true
                                ? 'general.lightModel.reading'
                                : 'general.lightModel.noModels',
                            )}
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuRadioGroup>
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

/** 集中管理各 Agent 自定义/中转模型 ID 及 Auto 能力档位（Fast / Balanced / Strong）。 */
export function CustomModelsManager({ text }: { text: ReactNode }) {
  const { t } = useTranslation('settings')
  const { hostId, useSettingsStore, useAgentsStore } = useHostScope()
  const customModels = useSettingsStore(
    (s) => s.settings.workflow.customModels ?? EMPTY_CUSTOM_MODELS,
  )
  const customModelTiers = useSettingsStore(
    (s) => s.settings.workflow.customModelTiers ?? EMPTY_CUSTOM_MODEL_TIERS,
  )
  const stepAgents = useAgentsStore(
    useShallow((s) =>
      menuAgents(s.order, s.byId).filter(
        (agent) => !agent.uninstalled && agent.id !== 'fake-agent' && canRunWorkflowSteps(agent.id),
      ),
    ),
  )
  const [apply, error] = useApply()
  const [selectedAgent, setSelectedAgent] = useState<AgentId | ''>('')
  const [modelInput, setModelInput] = useState('')
  const activeAgent: AgentId | null =
    selectedAgent && stepAgents.some((a) => a.id === selectedAgent)
      ? selectedAgent
      : (stepAgents[0]?.id ?? null)

  const entries: { agentId: AgentId; model: string; tier: CustomModelTier }[] = []
  for (const [aid, list] of Object.entries(customModels)) {
    if (!Array.isArray(list)) continue
    for (const model of list) {
      const key = `${aid}:${model}`
      entries.push({
        agentId: aid as AgentId,
        model,
        tier: customModelTiers[key] ?? 'balanced',
      })
    }
  }

  const addModel = () => {
    const model = modelInput.trim()
    if (!activeAgent || !model) return
    const existing = customModels[activeAgent] ?? []
    if (!existing.includes(model)) {
      apply({
        workflow: {
          customModels: { ...customModels, [activeAgent]: [...existing, model] },
        },
      })
    }
    setModelInput('')
  }

  const removeModel = (agentId: AgentId, model: string) => {
    const nextList = (customModels[agentId] ?? []).filter((m) => m !== model)
    const nextCustom = { ...customModels }
    if (nextList.length > 0) nextCustom[agentId] = nextList
    else delete nextCustom[agentId]
    const nextTiers = { ...customModelTiers }
    delete nextTiers[`${agentId}:${model}`]
    apply({ workflow: { customModels: nextCustom, customModelTiers: nextTiers } })
  }

  const setTier = (agentId: AgentId, model: string, tier: CustomModelTier) => {
    apply({
      workflow: {
        customModelTiers: { ...customModelTiers, [`${agentId}:${model}`]: tier },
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
          onChange={(next) => setSelectedAgent(next as AgentId)}
        />
        <SetInput
          type="text"
          aria-label={t('agents.workflow.customModels.modelLabel')}
          value={modelInput}
          onChange={(event) => setModelInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter') {
              event.preventDefault()
              addModel()
            }
          }}
          placeholder={t('agents.workflow.customModels.placeholder')}
          spellCheck={false}
          autoComplete="off"
          className="k-mono k-custom-models__input"
        />
        <SetButton size="lg" disabled={!activeAgent || modelInput.trim() === ''} onClick={addModel}>
          {t('agents.workflow.customModels.add')}
        </SetButton>
      </div>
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
                <SettingSelect<CustomModelTier>
                  label={t('agents.workflow.customModels.tierLabel', { model: item.model })}
                  className="k-custom-models__tier"
                  value={item.tier}
                  options={CUSTOM_MODEL_TIERS.map((tier) => ({
                    value: tier,
                    label: t(`agents.workflow.customModels.tier.${tier}`),
                  }))}
                  onChange={(tier) => setTier(item.agentId, item.model, tier)}
                />
                <SetButton onClick={() => removeModel(item.agentId, item.model)}>
                  {t('agents.workflow.customModels.remove')}
                </SetButton>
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
      <SettingSelect
        label={label}
        value={String(limit)}
        options={STEP_LIMITS}
        onChange={(value) =>
          apply({ workflow: { maxWorkingSteps: Number(value) as WorkingStepLimit } })
        }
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

export function AutoPickRow({
  agentId,
  name,
  account,
  allowed,
  byDefault,
}: {
  agentId: AgentId
  name: string
  account: { label: string; email?: string | null } | null
  allowed: boolean
  byDefault: boolean
}) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const line = [
    account?.label.trim() || null,
    account?.email?.trim() || null,
    byDefault ? null : t('agents.workflow.auto.offByDefault'),
  ].filter(Boolean)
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

/** Back to the default for every agent: subscriptions on, API keys off. */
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
    changeWorkflowSettings(scope, { autoPick })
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
