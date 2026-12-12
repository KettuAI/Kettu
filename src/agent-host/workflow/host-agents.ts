// The host's agents as the task engine sees them: what each lists and gets, read from their
// statuses, the options their last sessions offered, the catalog's model notes and the
// Marketplace; and the option values a pick starts a session with.

import type { AgentOptions, AgentStatus } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import { carriedLevel, modelHasNoLevels } from '@shared/effort'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { limitsForModel, modelOptionForValue } from '@shared/plan-limits'
import type { CustomModelTier, StepPick } from '@shared/workflow'
import { applyFastOption, explicitFastFromValues } from '@shared/workflow-fast'
import { isConfigValue, type AgentId, type ConfigOption } from '@shared/thread'
import { modelNoteOf, type AgentDefinition } from '../catalog'
import type { WorkflowAgent, WorkflowModel } from './picks'

/** Standard model, reasoning-effort and fast-mode option ids used when AgentOptions are not cached yet. */
export function fallbackOptionIds(agentId: AgentId): {
  model: string
  level: string | null
  fast: string | null
} {
  switch (harnessOf(agentId)) {
    case 'claude-code':
      return { model: 'model', level: 'effort', fast: 'fast' }
    case 'codex':
      return { model: 'model', level: 'reasoning_effort', fast: 'fast-mode' }
    case 'pi':
    case 'antigravity':
      return { model: 'model', level: 'thought_level', fast: null }
    default:
      return { model: 'model', level: null, fast: null }
  }
}

export function modelOption(options: AgentOptions | null): ConfigOption | undefined {
  return options?.config.find((o) => o.category === 'model' && o.type === 'select')
}

function genericLevelOption(options: AgentOptions | null): ConfigOption | undefined {
  return options?.config.find((o) => o.category === 'thought_level' && o.type === 'select')
}

/**
 * The effort option known to belong to `model`: its own cached entry, or the generic cached one
 * only when `model` is the agent's cached default (or when the agent exposes no model option).
 */
export function ownLevelOption(
  options: AgentOptions | null,
  model: string | null,
): ConfigOption | undefined {
  const modelOpt = modelOption(options)
  if (!modelOpt) return genericLevelOption(options)
  if (model === null || modelHasNoLevels(options?.noLevels, model)) return undefined
  return (
    options?.levels[model] ?? (model === modelOpt.value ? genericLevelOption(options) : undefined)
  )
}

function levelOptionId(
  options: AgentOptions | null,
  agentId: AgentId,
  model: string | null,
): string | null {
  return (
    ownLevelOption(options, model)?.id ??
    genericLevelOption(options)?.id ??
    fallbackOptionIds(agentId).level
  )
}

function choicesOf(option: ConfigOption | undefined): string[] | null {
  const values = option?.choices?.map((choice) => choice.value) ?? []
  return values.length > 0 ? values : null
}

export interface WorkflowAgentSources {
  statuses: readonly AgentStatus[]
  options(agentId: AgentId): AgentOptions | null
  catalog: readonly AgentDefinition[]
  marketplace: { mcp: readonly MarketServer[]; skills: readonly MarketSkill[] }
  /** 用户手填保存的各 Agent 自定义/中转模型 ID。 */
  customModels?: Partial<Record<AgentId, string[]>>
  /** 用户给自定义模型标注的能力档位（键格式：`${agentId}:${model}`）。 */
  customModelTiers?: Record<string, CustomModelTier>
}

export function workflowAgents(sources: WorkflowAgentSources): WorkflowAgent[] {
  return sources.statuses
    .filter((status) => status.registered !== false)
    .map((status) => {
      const options = sources.options(status.id)
      const model = modelOption(options)
      const notes = sources.catalog.find((def) => def.id === status.harnessId)?.modelNotes
      const genericEfforts = choicesOf(genericLevelOption(options))
      const tiers = sources.customModelTiers ?? {}
      const listedModels: WorkflowModel[] = model?.choices?.length
        ? model.choices.map((choice) => {
            const tier = tiers[`${status.id}:${choice.value}`]
            return {
              value: choice.value,
              name: choice.name,
              ...(choice.modelId ? { modelId: choice.modelId } : {}),
              note: modelNoteOf(notes, choice),
              efforts: modelHasNoLevels(options?.noLevels, choice.value)
                ? []
                : choicesOf(options?.levels[choice.value]),
              ...(tier ? { tier } : {}),
            }
          })
        : []
      // 合并用户为该 Agent 保存的自定义/中转模型 ID，并附带可选能力档位。
      const savedCustom = (sources.customModels?.[status.id] ?? [])
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && !listedModels.some((m) => m.value === id))
      const customEntries: WorkflowModel[] = [...new Set(savedCustom)].map((value) => {
        const tier = tiers[`${status.id}:${value}`]
        return {
          value,
          name: value,
          note: null,
          efforts: genericEfforts,
          custom: true,
          ...(tier ? { tier } : {}),
        }
      })
      const models: WorkflowModel[] | null =
        listedModels.length > 0 || customEntries.length > 0
          ? [...listedModels, ...customEntries]
          : null
      const rememberedModel = model ? options?.remembered[model.id] : undefined
      const validRememberedModel =
        model && typeof rememberedModel === 'string' && isConfigValue(model, rememberedModel)
          ? rememberedModel
          : null
      const defaultModel =
        validRememberedModel ?? (typeof model?.value === 'string' ? model.value : null)
      const apiKey = status.account?.kind === 'api_key' || status.apiKey?.set === true
      return {
        id: status.id,
        name: status.name,
        harness: status.harnessId,
        disabled: status.disabled === true,
        missing: status.uninstalled === true || status.state === 'not-installed',
        account: status.account
          ? {
              kind: status.account.kind,
              label: status.account.label,
              ...(status.account.tier ? { tier: status.account.tier } : {}),
            }
          : null,
        apiKey,
        kettu: status.kettuServer?.runs !== false && status.capabilities?.mcpHttp !== false,
        models,
        defaultModel,
        efforts: choicesOf(genericLevelOption(options)),
        limits: (value: string | null) => {
          const selected = modelOptionForValue(model, value)
          return selected ? limitsForModel(status.limits, selected) : [...status.limits]
        },
        // A step names a tool by its name or its Marketplace entry's id.
        skills: new Set(
          sources.marketplace.skills.filter((s) => s.on).flatMap((s) => [s.name, s.id]),
        ),
        mcp: new Set(sources.marketplace.mcp.filter((s) => s.on).flatMap((s) => [s.name, s.id])),
      }
    })
}

/** Valid remembered model and effort options for `agentId`, used as safe fallback when omitted. */
function configuredFallbackOptions(options: AgentOptions | null): Record<string, string> {
  if (!options) return {}
  const out: Record<string, string> = {}
  const model = modelOption(options)
  const rememberedModel = model ? options.remembered[model.id] : undefined
  const validRememberedModel =
    model && typeof rememberedModel === 'string' && isConfigValue(model, rememberedModel)
      ? rememberedModel
      : null
  if (model && validRememberedModel !== null) out[model.id] = validRememberedModel
  const effectiveModel =
    validRememberedModel ?? (typeof model?.value === 'string' ? model.value : null)
  const level = ownLevelOption(options, effectiveModel)
  const rememberedLevel = level ? options.remembered[level.id] : undefined
  if (level && typeof rememberedLevel === 'string') {
    const carried = carriedLevel(level, rememberedLevel)
    if (carried !== null) out[level.id] = carried
  }
  return out
}

/**
 * The option values that start the agent with the pick's model, effort and optional fast mode.
 * When `pick.model` is null, falls back to the agent's valid remembered model/effort if any,
 * leaving them unset otherwise so the agent's own default applies.
 */
export function optionsOfPick(
  options: AgentOptions | null,
  pick: StepPick,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {}
  const model = modelOption(options)
  const fallback = fallbackOptionIds(pick.agentId)
  if (pick.model !== null) {
    out[model?.id ?? fallback.model] = pick.model
  } else {
    Object.assign(out, configuredFallbackOptions(options))
  }
  if (pick.effort !== null) {
    const outModel = model ? out[model.id] : undefined
    const targetModel = pick.model ?? (typeof outModel === 'string' ? outModel : null)
    const ownLevel = ownLevelOption(options, targetModel)
    if (ownLevel && ownLevel.choices && ownLevel.choices.length > 0) {
      const carried = carriedLevel(ownLevel, pick.effort)
      if (carried !== null) out[ownLevel.id] = carried
    } else {
      const levelId = levelOptionId(options, pick.agentId, targetModel)
      if (levelId !== null) out[levelId] = pick.effort
    }
  }
  applyFastOption(out, options?.config, pick.fast, fallback.fast)
  return out
}

/** The pick New session's tray stands for: its model, effort and optional fast mode values, or the agent's own. */
export function pickOfOptions(
  options: AgentOptions | null,
  agentId: AgentId,
  values: Record<string, string | boolean>,
): StepPick {
  const model = modelOption(options)
  const fallback = fallbackOptionIds(agentId)
  const modelId = model?.id ?? fallback.model
  const chosen = values[modelId]
  const modelValue =
    typeof chosen === 'string' ? chosen : typeof model?.value === 'string' ? model.value : null
  const ownLevel = ownLevelOption(options, modelValue)
  const levelId = levelOptionId(options, agentId, modelValue)
  const effort = levelId ? values[levelId] : undefined
  const fast = explicitFastFromValues(values, options?.config, fallback.fast)
  return {
    agentId,
    model: modelValue,
    effort:
      typeof effort === 'string'
        ? effort
        : typeof ownLevel?.value === 'string'
          ? ownLevel.value
          : null,
    ...(fast !== undefined ? { fast } : {}),
  }
}

/**
 * Merges inherited main-session options with explicit start options.
 * Explicit values always win. When explicit options override the model to a different value
 * without specifying an effort, inherited effort values are dropped so the overridden model uses
 * its own default instead of an incompatible level.
 */
export function mergeWorkflowOptions(
  options: AgentOptions | null,
  agentId: AgentId,
  inherited: Readonly<Record<string, string | boolean>>,
  explicit: Readonly<Record<string, string | boolean>>,
): Record<string, string | boolean> {
  if (Object.keys(inherited).length === 0) return { ...explicit }
  const fallback = fallbackOptionIds(agentId)
  const modelId = modelOption(options)?.id ?? fallback.model
  const levelIds = new Set<string>(
    [...(options?.config ?? []), ...Object.values(options?.levels ?? {})]
      .filter((o) => o.category === 'thought_level')
      .map((o) => o.id),
  )
  if (fallback.level) levelIds.add(fallback.level)
  const explicitModel = explicit[modelId]
  const inheritedModel = inherited[modelId]
  const modelOverridden =
    typeof explicitModel === 'string' &&
    typeof inheritedModel === 'string' &&
    explicitModel !== inheritedModel
  const out: Record<string, string | boolean> = {}
  for (const [id, value] of Object.entries(inherited)) {
    if (modelOverridden && levelIds.has(id)) continue
    out[id] = value
  }
  return { ...out, ...explicit }
}

/**
 * Computes the model and reasoning-effort options inherited from a source session for a workflow
 * starting on `targetAgentId`.
 * - Same agent: inherits the source session's selected model and effort (never permission mode).
 * - Different agent: inherits the source model only when the target agent's model list explicitly
 *   offers it (never cross-harness `default`), adapting effort via `carriedLevel`; otherwise falls
 *   back safely to the target agent's valid remembered options (or empty for its default).
 */
export function workflowOptionsFromConfig(
  sourceAgentId: AgentId,
  sourceConfig: readonly ConfigOption[],
  sourceModelFallback: string | null,
  targetAgentId: AgentId,
  targetOptions: AgentOptions | null,
): Record<string, string | boolean> {
  const sourceModelOpt = sourceConfig.find((o) => o.category === 'model' && o.type === 'select')
  const sourceLevelOpt = sourceConfig.find(
    (o) => o.category === 'thought_level' && o.type === 'select',
  )
  const sourceModel =
    typeof sourceModelOpt?.value === 'string' ? sourceModelOpt.value : sourceModelFallback
  const sourceEffort = typeof sourceLevelOpt?.value === 'string' ? sourceLevelOpt.value : null

  const targetModelOpt = modelOption(targetOptions)

  if (targetAgentId === sourceAgentId) {
    if (
      sourceModel !== null &&
      targetModelOpt?.choices &&
      targetModelOpt.choices.length > 0 &&
      !targetModelOpt.choices.some((choice) => choice.value === sourceModel)
    ) {
      return configuredFallbackOptions(targetOptions)
    }
    const out: Record<string, string | boolean> = {}
    const fallback = fallbackOptionIds(targetAgentId)
    if (sourceModel !== null) {
      const modelId = sourceModelOpt?.id ?? targetModelOpt?.id ?? fallback.model
      out[modelId] = sourceModel
    }
    if (sourceEffort !== null) {
      const targetLevel = ownLevelOption(targetOptions, sourceModel)
      if (targetLevel?.choices && targetLevel.choices.length > 0) {
        const carried = carriedLevel(targetLevel, sourceEffort)
        if (carried !== null) out[targetLevel.id] = carried
      } else {
        const levelId =
          sourceLevelOpt?.id ?? levelOptionId(targetOptions, targetAgentId, sourceModel)
        if (levelId !== null) out[levelId] = sourceEffort
      }
    }
    return out
  }

  const sameHarness = harnessOf(targetAgentId) === harnessOf(sourceAgentId)
  const canInheritModel =
    sourceModel !== null &&
    (sourceModel !== 'default' || sameHarness) &&
    (targetModelOpt?.choices?.some((choice) => choice.value === sourceModel) ?? false)

  if (canInheritModel && targetModelOpt) {
    const out: Record<string, string | boolean> = { [targetModelOpt.id]: sourceModel }
    if (sourceEffort !== null) {
      const targetLevel = ownLevelOption(targetOptions, sourceModel)
      const carried = carriedLevel(targetLevel, sourceEffort)
      if (targetLevel && carried !== null) out[targetLevel.id] = carried
    }
    return out
  }

  return configuredFallbackOptions(targetOptions)
}
