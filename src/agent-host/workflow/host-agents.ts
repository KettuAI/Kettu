// The host's agents as the task engine sees them: what each lists and gets, read from their
// statuses, the options their last sessions offered, the catalog's model notes and the
// Marketplace; and the option values a pick starts a session with.

import type { AgentOptions, AgentStatus } from '@shared/agent-host'
import {
  decodeProviderModelChoice,
  effectiveDefaultSelection,
  encodeProviderModelChoice,
  isKettuManagedModelChoice,
  isKettuManagedModelValue,
  providerEffortOptionId,
  resolveProviderRoute,
  supportsModelProviders,
  type AgentProvidersConfig,
} from '@shared/agent-providers'
import { providerLevelsUnknown, providerStartLevels } from '@shared/provider-start-levels'
import { harnessOf } from '@shared/agents'
import { carriedEffort, carriedLevel, modelHasNoLevels } from '@shared/effort'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { limitsHoldingModel, modelOptionForValue } from '@shared/plan-limits'
import {
  defaultProviderModelId,
  offeredProviderModels,
  providerModelsCleared,
  type ModelProvider,
} from '@shared/providers'
import { findSpeedOption, modelHasNoSpeeds, speedValueForOption } from '@shared/speed-option'
import type { CustomModelTier, StepPick } from '@shared/workflow'
import {
  applyFastOption,
  applyStepTier,
  explicitFastFromValues,
  fallbackFastOptionId,
  fastValueFromConfig,
} from '@shared/workflow-fast'
import { isConfigValue, type AgentId, type ConfigOption } from '@shared/thread'
import { modelNoteOf, type AgentDefinition } from '../catalog'
import { DEEPSEEK_EFFORTS } from '../dsh/options'
import type { WorkflowAgent, WorkflowModel } from './picks'

/** Standard model, reasoning-effort and fast-mode option ids used when AgentOptions are not cached yet. */
export function fallbackOptionIds(agentId: AgentId): {
  model: string
  level: string | null
  fast: string | null
} {
  const harness = harnessOf(agentId)
  const fast = fallbackFastOptionId(harness)
  switch (harness) {
    case 'claude-code':
      return { model: 'model', level: 'effort', fast }
    case 'codex':
      return { model: 'model', level: 'reasoning_effort', fast }
    case 'deepseek':
      return { model: 'model', level: 'effort', fast }
    case 'pi':
    case 'antigravity':
      return { model: 'model', level: 'thought_level', fast }
    default:
      return { model: 'model', level: null, fast }
  }
}

/**
 * Clamps and normalizes a fallback effort value when target model choices are not cached yet.
 * DeepSeek Harness native models accept `off`, `low`, `high`, `max` (never `medium`/`xhigh`);
 * custom provider models still normalize `none` -> `off` while letting DSH clamp model-specific sets.
 */
export function normalizeFallbackEffort(
  agentId: AgentId,
  effort: string,
  isProviderModel = false,
): string | null {
  if (harnessOf(agentId) !== 'deepseek') return effort
  if (isProviderModel) return effort === 'none' ? 'off' : effort
  return carriedEffort(DEEPSEEK_EFFORTS, effort)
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
  /** Per-agent Model API bindings and official-source toggle. */
  agentProviders?: (agentId: AgentId) => AgentProvidersConfig | null | undefined
  /** Configured Model API providers on this host. */
  providers?: readonly ModelProvider[]
}

export function workflowAgents(sources: WorkflowAgentSources): WorkflowAgent[] {
  const providersById = new Map((sources.providers ?? []).map((p) => [p.id, p]))
  return sources.statuses
    .filter((status) => status.registered !== false)
    .map((status) => {
      const options = sources.options(status.id)
      const model = modelOption(options)
      const notes = sources.catalog.find((def) => def.id === status.harnessId)?.modelNotes
      const genericEfforts = choicesOf(genericLevelOption(options))
      const tiers = sources.customModelTiers ?? {}
      const providerCapable = supportsModelProviders(status.harnessId)
      const providerCfg = providerCapable ? sources.agentProviders?.(status.id) : undefined
      const officialDisabled = Boolean(providerCapable && providerCfg?.officialDisabled === true)

      const listedModels: WorkflowModel[] =
        !officialDisabled && model?.choices?.length
          ? model.choices
              .filter((choice) => !isKettuManagedModelChoice(choice))
              .map((choice) => {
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

      const providerModels: WorkflowModel[] = []
      const seenProviderChoices = new Set<string>()
      // Signed in to its own account, the agent has models to pick from without paying by the token.
      const hasOwnModels =
        listedModels.length > 0 && status.signIn !== 'required' && status.account?.kind !== 'none'
      if (providerCapable && providerCfg?.bindings.length) {
        for (const binding of providerCfg.bindings) {
          const provider = providersById.get(binding.providerId)
          if (!provider || providerModelsCleared(provider)) continue
          if (resolveProviderRoute(status.harnessId, provider, binding).kind === 'unavailable') {
            continue
          }
          const candidates = offeredProviderModels(provider)
          const list =
            candidates.length > 0
              ? candidates
              : binding.mainModel?.trim()
                ? [
                    {
                      id: binding.mainModel.trim(),
                      name: binding.mainModel.trim(),
                      reasoning: undefined,
                      reasoningLevels: undefined,
                    },
                  ]
                : []
          for (const entry of list) {
            const encoded = encodeProviderModelChoice(provider.id, entry.id)
            if (seenProviderChoices.has(encoded)) continue
            seenProviderChoices.add(encoded)
            const rawName = entry.name?.trim()
            const display = rawName && rawName !== entry.id ? rawName : entry.id
            const view = { providerId: provider.id, model: entry.id }
            const unknown = providerLevelsUnknown(
              status.harnessId,
              view,
              provider,
              options ?? undefined,
            )
            const tier = tiers[`${status.id}:${encoded}`] ?? tiers[`${status.id}:${entry.id}`]
            providerModels.push({
              value: encoded,
              name: `${provider.name} · ${display}`,
              modelId: entry.id,
              note: null,
              efforts: unknown
                ? null
                : providerStartLevels(status.harnessId, view, provider, options?.levels),
              ...(tier ? { tier } : {}),
              ...(binding.auto && hasOwnModels ? { byDefault: true } : {}),
            })
          }
        }
      }

      // 合并用户为该 Agent 保存的自定义/中转模型 ID，并附带可选能力档位。
      const savedCustom = officialDisabled
        ? []
        : (sources.customModels?.[status.id] ?? [])
            .map((id) => id.trim())
            .filter(
              (id) =>
                id.length > 0 &&
                !listedModels.some((m) => m.value === id) &&
                !seenProviderChoices.has(id),
            )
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
      const combined = [...listedModels, ...providerModels, ...customEntries]
      const models: WorkflowModel[] | null = combined.length > 0 ? combined : null

      const def = effectiveDefaultSelection(providerCfg, sources.providers ?? [])
      const resolveDefaultProviderModel = (): string | null => {
        if (def?.kind === 'provider') {
          const binding = providerCfg?.bindings.find((b) => b.providerId === def.providerId)
          const provider = binding ? providersById.get(binding.providerId) : undefined
          if (
            provider &&
            binding &&
            resolveProviderRoute(status.harnessId, provider, binding).kind !== 'unavailable'
          ) {
            const preferred =
              def.model?.trim() || binding.mainModel?.trim() || defaultProviderModelId(provider)
            if (preferred) {
              const encoded = encodeProviderModelChoice(provider.id, preferred)
              if (seenProviderChoices.has(encoded)) return encoded
            }
            const firstOfProvider = providerModels.find(
              (m) => decodeProviderModelChoice(m.value)?.providerId === provider.id,
            )
            if (firstOfProvider) return firstOfProvider.value
          }
        }
        return providerModels[0]?.value ?? null
      }

      const rememberedModel = model ? options?.remembered[model.id] : undefined
      const validRememberedModel =
        !officialDisabled &&
        model &&
        typeof rememberedModel === 'string' &&
        isConfigValue(model, rememberedModel)
          ? rememberedModel
          : null
      const defaultProviderModel = resolveDefaultProviderModel()
      const defaultModel = officialDisabled
        ? defaultProviderModel
        : def?.kind === 'provider' && defaultProviderModel
          ? defaultProviderModel
          : (validRememberedModel ??
            (typeof model?.value === 'string' ? model.value : null) ??
            defaultProviderModel)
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
        efforts: officialDisabled ? null : choicesOf(genericLevelOption(options)),
        limits: (value: string | null) => {
          if (officialDisabled) return []
          if (value !== null && decodeProviderModelChoice(value) !== null) return []
          const selected = modelOptionForValue(model, value)
          return selected ? limitsHoldingModel(status.limits, selected) : [...status.limits]
        },
        // A step names a tool by its name or its Marketplace entry's id.
        skills: new Set(
          sources.marketplace.skills.filter((s) => s.on).flatMap((s) => [s.name, s.id]),
        ),
        mcp: new Set(sources.marketplace.mcp.filter((s) => s.on).flatMap((s) => [s.name, s.id])),
      }
    })
}

function ownSpeedOption(
  options: AgentOptions | null,
  model: string | null,
): ConfigOption | undefined {
  if (!options) return undefined
  if (model !== null && modelHasNoSpeeds(options.noSpeeds, model)) return undefined
  return (model !== null ? options.speeds?.[model] : undefined) ?? findSpeedOption(options.config)
}

function applyRememberedSpeedOption(
  out: Record<string, string | boolean>,
  options: AgentOptions | null,
  targetModel: string | null,
  fallbackFast: string | null,
): void {
  if (!options) return
  if (targetModel !== null && decodeProviderModelChoice(targetModel) !== null) return
  if (targetModel !== null && modelHasNoSpeeds(options.noSpeeds, targetModel)) return
  const speedOpt = ownSpeedOption(options, targetModel)
  if (speedOpt) {
    const remembered = speedValueForOption(speedOpt, options.remembered)
    if (remembered !== null) out[speedOpt.id] = remembered
    return
  }
  const rememberedFast = explicitFastFromValues(options.remembered, options.config, fallbackFast)
  if (rememberedFast !== undefined) {
    applyFastOption(out, options.config, rememberedFast, fallbackFast)
  }
}

/** Valid remembered model, effort and speed options for `agentId`, used as safe fallback when omitted. */
function configuredFallbackOptions(
  options: AgentOptions | null,
  fallbackFast: string | null = null,
): Record<string, string | boolean> {
  if (!options) return {}
  const out: Record<string, string | boolean> = {}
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
  applyRememberedSpeedOption(out, options, effectiveModel, fallbackFast)
  return out
}

/**
 * The option values that start the agent with the pick's model, effort and optional fast mode.
 * When `pick.model` is null, falls back to the agent's valid remembered model/effort if any,
 * leaving them unset otherwise so the agent's own default applies. When `pick.fast` is omitted
 * (`undefined`), honors any remembered speed preference on the agent (such as `fast-mode: false`)
 * so an unpinned step never silently inherits a faster external default while the panel shows off;
 * `pick.fast: null` explicitly leaves the agent's own default untouched.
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
    Object.assign(out, configuredFallbackOptions(options, fallback.fast))
  }
  const outModel = model ? out[model.id] : out[fallback.model]
  const targetModel = pick.model ?? (typeof outModel === 'string' ? outModel : null)
  const isProviderModel = targetModel !== null && decodeProviderModelChoice(targetModel) !== null
  if (pick.effort !== null) {
    if (isProviderModel) {
      const ownLevel = ownLevelOption(options, targetModel)
      if (ownLevel && ownLevel.choices && ownLevel.choices.length > 0) {
        const carried = carriedLevel(ownLevel, pick.effort)
        if (carried !== null) out[ownLevel.id] = carried
      } else {
        const levelId =
          providerEffortOptionId(harnessOf(pick.agentId)) ??
          levelOptionId(options, pick.agentId, targetModel)
        const normalized = normalizeFallbackEffort(pick.agentId, pick.effort, true)
        if (levelId !== null && normalized !== null) out[levelId] = normalized
      }
    } else {
      const ownLevel = ownLevelOption(options, targetModel)
      if (ownLevel && ownLevel.choices && ownLevel.choices.length > 0) {
        const carried = carriedLevel(ownLevel, pick.effort)
        if (carried !== null) out[ownLevel.id] = carried
      } else {
        const levelId = levelOptionId(options, pick.agentId, targetModel)
        const normalized = normalizeFallbackEffort(pick.agentId, pick.effort, false)
        if (levelId !== null && normalized !== null) out[levelId] = normalized
      }
    }
  }
  if (pick.serviceTier) {
    for (const key of ['fast-mode', 'service-tier', 'fast'] as const) delete out[key]
    if (!isProviderModel) {
      applyStepTier(out, options, targetModel, pick.serviceTier, fallback.fast)
    }
  } else if (typeof pick.fast === 'boolean') {
    const speedOpt = isProviderModel ? undefined : ownSpeedOption(options, targetModel)
    const speedConfig = speedOpt ? [speedOpt] : options?.config
    // Clear any peer speed key copied by configuredFallbackOptions before writing the explicit pin.
    for (const key of ['fast-mode', 'service-tier', 'fast'] as const) delete out[key]
    applyFastOption(out, speedConfig, pick.fast, fallback.fast)
  } else if (pick.fast === null) {
    for (const key of ['fast-mode', 'service-tier', 'fast'] as const) delete out[key]
  } else if (pick.model !== null) {
    applyRememberedSpeedOption(out, options, targetModel, fallback.fast)
  }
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
  const targetFallback = fallbackOptionIds(targetAgentId)

  if (targetAgentId === sourceAgentId) {
    const isProviderSource = sourceModel !== null && decodeProviderModelChoice(sourceModel) !== null
    if (!isProviderSource && sourceModel !== null && isKettuManagedModelValue(sourceModel)) {
      return configuredFallbackOptions(targetOptions, targetFallback.fast)
    }
    if (
      !isProviderSource &&
      sourceModel !== null &&
      targetModelOpt?.choices &&
      targetModelOpt.choices.length > 0 &&
      !targetModelOpt.choices.some((choice) => choice.value === sourceModel)
    ) {
      return configuredFallbackOptions(targetOptions, targetFallback.fast)
    }
    const out: Record<string, string | boolean> = {}
    if (sourceModel !== null) {
      const modelId = sourceModelOpt?.id ?? targetModelOpt?.id ?? targetFallback.model
      out[modelId] = sourceModel
    }
    if (sourceEffort !== null) {
      if (isProviderSource) {
        const targetLevel = ownLevelOption(targetOptions, sourceModel)
        if (targetLevel?.choices && targetLevel.choices.length > 0) {
          const carried = carriedLevel(targetLevel, sourceEffort)
          if (carried !== null) out[targetLevel.id] = carried
        } else {
          const levelId =
            providerEffortOptionId(harnessOf(targetAgentId)) ??
            sourceLevelOpt?.id ??
            levelOptionId(targetOptions, targetAgentId, sourceModel)
          const normalized = normalizeFallbackEffort(targetAgentId, sourceEffort, true)
          if (levelId !== null && normalized !== null) out[levelId] = normalized
        }
      } else {
        const targetLevel = ownLevelOption(targetOptions, sourceModel)
        if (targetLevel?.choices && targetLevel.choices.length > 0) {
          const carried = carriedLevel(targetLevel, sourceEffort)
          if (carried !== null) out[targetLevel.id] = carried
        } else {
          const levelId =
            sourceLevelOpt?.id ?? levelOptionId(targetOptions, targetAgentId, sourceModel)
          const normalized = normalizeFallbackEffort(targetAgentId, sourceEffort, false)
          if (levelId !== null && normalized !== null) out[levelId] = normalized
        }
      }
    }
    if (!isProviderSource) {
      const sourceFast = fastValueFromConfig(sourceConfig)
      if (sourceFast !== undefined) {
        const targetSpeed = ownSpeedOption(targetOptions, sourceModel)
        applyFastOption(
          out,
          targetSpeed ? [targetSpeed] : (targetOptions?.config ?? sourceConfig),
          sourceFast,
          targetFallback.fast,
        )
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
    applyRememberedSpeedOption(out, targetOptions, sourceModel, targetFallback.fast)
    return out
  }

  return configuredFallbackOptions(targetOptions, targetFallback.fast)
}
