// Who does a workflow's step, as option values the agent menu shows and as the pick a task stores.

import { FlowIcon } from '@hugeicons/core-free-icons'
import type { AgentOptions } from '@shared/agent-host'
import { modelHasNoLevels } from '@shared/effort'
import type { ModelOrigin } from '@shared/provider-model-display'
import type { ModelProvider } from '@shared/providers'
import {
  canRunWorkflowSteps,
  stepName,
  usableWorkflow,
  type Workflow,
  type WireWorkflowEntry,
  type WorkflowDefaultStepAgent,
  type WorkflowStep,
  type StepPick,
} from '@shared/workflow'
import type { AgentId, ConfigOption } from '@shared/thread'
import { ownModelName } from '@renderer/features/agents/model-origins'
import { i18n } from '@renderer/lib/i18n'
import { useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { resolveProviderChoiceEffortLabel, resolveProviderChoiceLabel } from './start-options'

/** The mark of a workflow wherever one is chosen or named. */
export const WORKFLOW_ICON = FlowIcon

/** Every harness Kettu supports can run a workflow's steps. */
export function runsSteps(status: { id?: AgentId; harnessId: string }): boolean {
  return canRunWorkflowSteps((status.id ?? status.harnessId) as AgentId)
}

const isSelect = (option: ConfigOption | undefined): option is ConfigOption =>
  !!option && option.type === 'select' && !!option.choices?.length

function modelOption(entry: AgentOptions | undefined): ConfigOption | undefined {
  const option = entry?.config.find((o) => o.category === 'model')
  return isSelect(option) ? option : undefined
}

function levelOption(
  entry: AgentOptions | undefined,
  model: string | null,
): ConfigOption | undefined {
  if (modelHasNoLevels(entry?.noLevels, model)) return undefined
  const own = model === null ? undefined : entry?.levels[model]
  const option = own ?? entry?.config.find((o) => o.category === 'thought_level')
  return isSelect(option) ? option : undefined
}

/** What a pick shows of its model and effort, as far as known. */
export interface PickNames {
  model: string | null
  /** Where the model comes from, after its name in one line. */
  origin: ModelOrigin | null
  effort: string | null
}

/** The names a pick shows: its model's and its effort's, as the agent lists them. */
export function pickNames(
  entry: AgentOptions | undefined,
  pick: Pick<StepPick, 'agentId' | 'model' | 'effort'>,
  providers?: readonly ModelProvider[],
): PickNames {
  const resolvedProviders =
    providers ?? useAgentProvidersStore.getState().byHost.__local__?.providers ?? []
  const providerModel = resolveProviderChoiceLabel(pick.model, resolvedProviders)
  if (providerModel) {
    return {
      model: providerModel.modelName,
      origin: providerModel.origin,
      effort: resolveProviderChoiceEffortLabel(
        pick.agentId,
        pick.model,
        pick.effort,
        resolvedProviders,
      ),
    }
  }
  const named = pick.model && ownModelName(modelOption(entry)?.choices ?? [], pick.model)
  const level = levelOption(entry, pick.model)
  return {
    model: named ? named.name : pick.model,
    origin: named ? named.origin : null,
    effort:
      pick.effort === null
        ? null
        : (level?.choices?.find((c) => c.value === pick.effort)?.name ?? pick.effort),
  }
}

/** A workflow's name in the interface's language. */
export function workflowName(entry: WireWorkflowEntry): string {
  return entry.workflow?.locales[i18n.language]?.name ?? entry.name
}

/** A step's name in the interface's language. */
export function localStepName(workflow: Workflow, stepId: string): string {
  return stepName(workflow, stepId, i18n.language)
}

/** Names as one phrase in the interface's language, "Design and Plan". */
export function listOf(names: string[]): string {
  return new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(names)
}

/** The steps in order as one line, "Research → Design → Build". */
export function stepChain(workflow: Workflow): string {
  return workflow.steps.map((step) => localStepName(workflow, step.id)).join(' → ')
}

/** Why a workflow cannot start a task, or null for one that can. */
export function workflowBlocked(
  entry: WireWorkflowEntry,
): 'approval' | 'changed' | 'unreadable' | null {
  if (entry.workflow === null || entry.problems.length > 0) return 'unreadable'
  if (usableWorkflow(entry)) return null
  return entry.approval === 'changed' ? 'changed' : 'approval'
}

/** How a step's agent is chosen, as its row says it. */
export type StepSource = 'first' | 'pinned' | 'task' | 'auto' | 'you'

export function stepSource(
  step: WorkflowStep,
  index: number,
  workflowPins: Record<string, StepPick>,
  taskPins: Record<string, StepPick>,
): StepSource {
  if (step.by === 'you') return 'you'
  if (index === 0) return 'first'
  if (taskPins[step.id]) return 'task'
  if (workflowPins[step.id]) return 'pinned'
  return 'auto'
}

/** 单步解析后的真实生效执行规格（所见即所得，与后端引擎执行 100% 对齐）。 */
export interface EffectiveStepSpec {
  kind: 'human' | 'agent' | 'auto'
  /** 'draft' 为本次临时覆盖；'workflow' 为工作流保存的固定配置；'session' 为跟随当前任务所选模型。 */
  source: 'human' | 'draft' | 'workflow' | 'session' | 'default-pinned' | 'auto'
  agentId: AgentId | null
  model: string | null
  effort: string | null
  hostSpec: string | null
  pinned: boolean
}

/** 计算单个步骤在点击启动时真实生效的执行规格（优先级：human > draftPin > workflowPin > defaultPinned > sessionPick > auto）。 */
export function resolveEffectiveStepSpec(
  step: WorkflowStep,
  options: {
    draftPin: StepPick | null
    workflowPin: StepPick | null
    sessionPick: StepPick | null
    defaultStepAgent?: WorkflowDefaultStepAgent | null
    autoMode?: boolean
  },
): EffectiveStepSpec {
  if (step.by === 'you') {
    return {
      kind: 'human',
      source: 'human',
      agentId: null,
      model: null,
      effort: null,
      hostSpec: null,
      pinned: false,
    }
  }
  if (options.draftPin) {
    return {
      kind: 'agent',
      source: 'draft',
      agentId: options.draftPin.agentId,
      model: options.draftPin.model,
      effort: options.draftPin.effort,
      hostSpec: options.draftPin.host ?? step.host ?? null,
      pinned: true,
    }
  }
  if (options.workflowPin) {
    return {
      kind: 'agent',
      source: 'workflow',
      agentId: options.workflowPin.agentId,
      model: options.workflowPin.model,
      effort: options.workflowPin.effort,
      hostSpec: options.workflowPin.host ?? step.host ?? null,
      pinned: true,
    }
  }
  if (options.autoMode || options.defaultStepAgent?.mode === 'auto' || step.role !== undefined) {
    return {
      kind: 'auto',
      source: 'auto',
      agentId: null,
      model: null,
      effort: null,
      hostSpec: step.host ?? null,
      pinned: false,
    }
  }
  if (options.defaultStepAgent?.mode === 'pinned') {
    return {
      kind: 'agent',
      source: 'default-pinned',
      agentId: options.defaultStepAgent.agentId,
      model: options.defaultStepAgent.model ?? null,
      effort: options.defaultStepAgent.effort ?? null,
      hostSpec: step.host ?? null,
      pinned: false,
    }
  }
  if (options.sessionPick) {
    return {
      kind: 'agent',
      source: 'session',
      agentId: options.sessionPick.agentId,
      model: options.sessionPick.model,
      effort: options.sessionPick.effort,
      hostSpec: step.host ?? null,
      pinned: false,
    }
  }
  return {
    kind: 'auto',
    source: 'auto',
    agentId: null,
    model: null,
    effort: null,
    hostSpec: step.host ?? null,
    pinned: false,
  }
}
