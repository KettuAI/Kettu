// The model and effort of a session another session's agent starts: what each agent offers, read
// from the option cache, and the start values a pick becomes once checked against it.

import type { AgentOptions } from '@shared/agent-host'
import { decodeProviderModelChoice } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import { carriedLevel, modelHasNoLevels } from '@shared/effort'
import type { RemoteAgentCatalogEntry } from '@shared/host-dispatch'
import { modelHasNoSpeeds } from '@shared/speed-option'
import type { AgentId, ConfigOption } from '@shared/thread'
import {
  fallbackClaudeEffortOption,
  isKnownUnsupportedClaudeModel,
  OPTION_IDS as CLAUDE_OPTION_IDS,
} from './claude/config'
import { EFFORT_ID as CODEX_EFFORT_ID } from './codex/config'
import { isManagedProviderKey, managedProviderKey } from './providers/backup'
import { modelOption } from './workflow/host-agents'

/** A model an agent offers; `efforts` is null when Kettu has not yet seen the ones it offers. */
export interface OfferedModel {
  id: string
  name: string
  efforts: string[] | null
  /** Speed / service tiers offered by this model, when it exposes any. */
  serviceTiers?: OfferedServiceTier[]
}

/** A speed / service tier an agent offers (e.g. Codex fast-mode or proxy service_tier). */
export interface OfferedServiceTier {
  id: string
  name: string
  description?: string
}

/** A native mode option exposed by an unranked harness (e.g. OpenCode build/plan, Cline act/plan). */
export interface OfferedUnrankedModes {
  optionId: string
  modes: { id: string; name: string; description: string }[]
}

export interface Offered {
  /** Null when the agent offers no choice of model, or Kettu has not read its options. */
  models: OfferedModel[] | null
  /** The efforts of an agent that offers no choice of model; null for none. */
  efforts: string[] | null
  /** Speed tiers offered by the agent; null when none are exposed. */
  serviceTiers: OfferedServiceTier[] | null
}

export interface StartPick {
  model?: string
  effort?: string
  serviceTier?: string
}

// Past this many, an error points at list_agents instead of naming every value.
const NAMED_VALUES = 30

const SPEED_OPTION_IDS: ReadonlySet<string> = new Set([
  'service_tier',
  'service-tier',
  'fast-mode',
  'fast_mode',
])
const NON_SPEED_MODEL_CONFIG_IDS: ReadonlySet<string> = new Set(['context_window', 'context'])
const STANDARD_ALIASES: ReadonlySet<string> = new Set([
  'standard',
  'default',
  'normal',
  '1x',
  'off',
  'false',
])
const FAST_ALIASES: ReadonlySet<string> = new Set(['fast', 'fast-mode', 'on', 'true'])

function choicesOf(option: ConfigOption | undefined): string[] | null {
  const values = option?.choices?.map((choice) => choice.value) ?? []
  return values.length > 0 ? values : null
}

function genericLevel(options: AgentOptions | null): ConfigOption | undefined {
  return options?.config.find((o) => o.category === 'thought_level' && o.type === 'select')
}

/** Extracts the underlying `thought_level` option id from cached options, if any. */
export function offeredEffortOptionId(options: AgentOptions | null): string | null {
  if (!options) return null
  return (
    options.config.find((o) => o.category === 'thought_level')?.id ??
    Object.values(options.levels).find((o) => o.category === 'thought_level')?.id ??
    null
  )
}

/** Resolves the option id to send for `effort` to a remote catalog entry. */
export function remoteEffortOptionId(
  agent: Pick<RemoteAgentCatalogEntry, 'id' | 'effortOptionId'>,
): string {
  if (agent.effortOptionId) return agent.effortOptionId
  const harness = harnessOf(agent.id)
  if (harness === 'claude-code') return CLAUDE_OPTION_IDS.effort
  if (harness === 'codex') return CODEX_EFFORT_ID
  return 'thought_level'
}

function speedOptionOf(
  options: AgentOptions | null,
  modelValue?: string | null,
): ConfigOption | undefined {
  if (!options) return undefined
  if (typeof modelValue === 'string' && modelValue !== '') {
    if (modelHasNoSpeeds(options.noSpeeds, modelValue)) return undefined
    const perModel = options.speeds?.[modelValue]
    if (perModel) return perModel
  }
  return (
    options.config.find((o) => o.category === 'model_config' && SPEED_OPTION_IDS.has(o.id)) ??
    options.config.find(
      (o) =>
        o.category === 'model_config' &&
        !NON_SPEED_MODEL_CONFIG_IDS.has(o.id) &&
        (o.type === 'select' || o.type === 'boolean') &&
        /fast|speed|tier/i.test(o.id),
    )
  )
}

export function botServiceTierOptions(
  options: AgentOptions | null,
  model: string | null,
  tier: string,
): Record<string, string | boolean> {
  const meta = offeredServiceTierMeta(options, model)
  if (!meta) return { service_tier: tier }
  const matched = matchServiceTier(meta.tiers, tier)
  if (!matched) return {}
  return { [meta.optionId]: meta.type === 'boolean' ? matched.id !== 'standard' : matched.id }
}

/** Extracts offered speed / service tiers and underlying option metadata from cached options. */
export function offeredServiceTierMeta(
  options: AgentOptions | null,
  modelValue?: string | null,
): {
  optionId: string
  type: 'select' | 'boolean'
  tiers: OfferedServiceTier[]
} | null {
  const option = speedOptionOf(options, modelValue)
  if (!option || (option.type !== 'select' && option.type !== 'boolean')) return null
  const tiers = offeredServiceTiers(options, modelValue)
  if (!tiers || tiers.length === 0) return null
  return { optionId: option.id, type: option.type, tiers }
}

/** Extracts offered speed / service tiers from an agent's cached config options. */
export function offeredServiceTiers(
  options: AgentOptions | null,
  modelValue?: string | null,
): OfferedServiceTier[] | null {
  const option = speedOptionOf(options, modelValue)
  if (!option) return null
  if (option.type === 'boolean') {
    return [
      { id: 'standard', name: 'Standard' },
      {
        id: 'fast',
        name: option.name || 'Fast',
        ...(option.description ? { description: option.description } : {}),
      },
    ]
  }
  const choices = option.choices ?? []
  if (choices.length === 0) return null
  return choices.map((choice) => ({
    id: choice.value,
    name: choice.name,
    ...(choice.description ? { description: choice.description } : {}),
  }))
}

/** Extracts a native select mode option for an unranked harness when unambiguous. */
export function unrankedModesOf(options: AgentOptions | null): OfferedUnrankedModes | null {
  if (!options) return null
  const modeOptions = options.config.filter(
    (o) => o.category === 'mode' && o.type === 'select' && (o.choices?.length ?? 0) > 0,
  )
  if (modeOptions.length !== 1) return null
  const option = modeOptions[0]!
  return {
    optionId: option.id,
    modes: option.choices!.map((choice) => ({
      id: choice.value,
      name: choice.name,
      description: choice.description ?? '',
    })),
  }
}

/**
 * Matches a caller-supplied speed / service tier string against an agent's offered speed tiers.
 * Supports exact id, case-insensitive id/name, and unambiguous multiplier tokens (such as `1.5x`).
 */
export function matchServiceTier(
  tiers: readonly OfferedServiceTier[],
  raw: string,
): OfferedServiceTier | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  const exactId = tiers.find((t) => t.id === trimmed)
  if (exactId) return exactId
  const ciId = tiers.find((t) => t.id.toLowerCase() === lower)
  if (ciId) return ciId
  const ciName = tiers.find((t) => t.name.toLowerCase() === lower)
  if (ciName) return ciName
  if (STANDARD_ALIASES.has(lower)) {
    const standard = tiers.find((t) => STANDARD_ALIASES.has(t.id.toLowerCase()))
    if (standard) return standard
  }
  if (FAST_ALIASES.has(lower)) {
    const fast = tiers.find((t) => t.id.toLowerCase() === 'fast')
    if (fast) return fast
  }
  // Match compact speed multiplier tokens such as "1.5x" or "1.5" against tier id/name/description.
  const multMatch = /^(\d+(?:\.\d+)?)\s*(?:x|倍速|倍)?$/i.exec(trimmed)
  if (multMatch) {
    const num = multMatch[1]!
    const escaped = num.replace('.', '\\.')
    const tokenRe = new RegExp(`(^|[^0-9.])${escaped}\\s*x?($|[^0-9.])`, 'i')
    const matched = tiers.filter((t) => tokenRe.test(`${t.id} ${t.name} ${t.description ?? ''}`))
    if (matched.length === 1) return matched[0]!
  }
  return null
}

/**
 * The effort option of the model `value`: its own as last seen, or the cached one when the model
 * is the agent's own (or linked to it via `shownAs`), or for Claude Code a documented family
 * fallback when the cache has not yet recorded that alias. Undefined when it is not known.
 */
function levelOf(
  options: AgentOptions | null,
  model: ConfigOption | undefined,
  value: string | null,
): ConfigOption | undefined {
  if (!model) return genericLevel(options)
  if (value === null || modelHasNoLevels(options?.noLevels, value)) return undefined
  const direct = options?.levels[value]
  if (direct) return direct
  if (value === model.value) {
    const generic = genericLevel(options)
    if (generic) return generic
  }
  const choice = model.choices?.find((c) => c.value === value)
  const peer = choice?.shownAs ?? model.choices?.find((c) => c.shownAs === value)?.value
  if (peer && !modelHasNoLevels(options?.noLevels, peer)) {
    const peerLevel =
      options?.levels[peer] ?? (peer === model.value ? genericLevel(options) : undefined)
    if (peerLevel) return peerLevel
  }
  if (options && harnessOf(options.agentId) === 'claude-code') {
    return fallbackClaudeEffortOption(choice ?? { value, name: value })
  }
  return undefined
}

function isKnownUnsupportedChoice(
  options: AgentOptions | null,
  choice: NonNullable<ConfigOption['choices']>[number],
): boolean {
  if (modelHasNoLevels(options?.noLevels, choice.value)) return true
  if (!options || harnessOf(options.agentId) !== 'claude-code') return false
  return isKnownUnsupportedClaudeModel({
    value: choice.value,
    ...(choice.modelId ? { resolvedModel: choice.modelId } : {}),
    displayName: choice.name,
    ...(choice.description ? { description: choice.description } : {}),
  })
}

function mergeOfferedServiceTiers(models: readonly OfferedModel[]): OfferedServiceTier[] | null {
  const merged: OfferedServiceTier[] = []
  const seen = new Set<string>()
  for (const item of models) {
    for (const tier of item.serviceTiers ?? []) {
      const key = tier.id.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(tier)
    }
  }
  return merged.length > 0 ? merged : null
}

export function offered(options: AgentOptions | null): Offered {
  const model = modelOption(options)
  const defaultServiceTiers = offeredServiceTiers(options)
  if (!model?.choices?.length) {
    return {
      models: null,
      efforts: choicesOf(levelOf(options, undefined, null)),
      serviceTiers: defaultServiceTiers,
    }
  }
  const models: OfferedModel[] = model.choices.map((choice) => {
    const level = levelOf(options, model, choice.value)
    const modelTiers = offeredServiceTiers(options, choice.value)
    return {
      id: choice.value,
      name: choice.name,
      // Explicitly mark models known to lack effort levels as [] (distinct from unknown null).
      efforts: level ? choicesOf(level) : isKnownUnsupportedChoice(options, choice) ? [] : null,
      ...(modelTiers ? { serviceTiers: modelTiers } : {}),
    }
  })
  return {
    models,
    efforts: null,
    serviceTiers: defaultServiceTiers ?? mergeOfferedServiceTiers(models),
  }
}

function named(values: readonly string[], what: string, agentId: AgentId): string {
  return values.length <= NAMED_VALUES
    ? `Its ${what}: ${values.join(', ')}.`
    : `list_agents with agent ${agentId} lists its ${what}.`
}

/**
 * The start values of a session with `pick` over the `carried` ones, or what is wrong with it. A
 * carried effort goes on a picked model only as far as that model is known to offer it: itself,
 * else the nearest lower level, else none, so the first message is never held for an effort the
 * model lacks.
 */
export function pickedValues(
  options: AgentOptions | null,
  carried: Readonly<Record<string, string | boolean>>,
  pick: StartPick,
  agent: { id: AgentId; name: string },
): { values: Record<string, string | boolean> } | { error: string } {
  const values = { ...carried }
  const model = modelOption(options)
  if (pick.model !== undefined) {
    const choiceList = model?.choices ?? []
    const choices = choiceList.map((choice) => choice.value)
    if (!model || choices.length === 0) {
      return { error: `${agent.name} offers no choice of model here. Leave model out.` }
    }
    let resolvedModel: string | null = choices.includes(pick.model) ? pick.model : null
    if (resolvedModel === null) {
      const slash = pick.model.indexOf('/')
      if (slash > 0 && isManagedProviderKey(pick.model.slice(0, slash))) {
        const key = pick.model.slice(0, slash).toLowerCase()
        const bare = pick.model.slice(slash + 1).trim()
        if (bare) {
          const providerMatch = choiceList.find((choice) => {
            const decoded = decodeProviderModelChoice(choice.value)
            return (
              decoded !== null &&
              managedProviderKey(decoded.providerId) === key &&
              decoded.modelId === bare
            )
          })
          if (providerMatch) {
            resolvedModel = providerMatch.value
          } else {
            const nativeMatches = choiceList.filter(
              (choice) =>
                decodeProviderModelChoice(choice.value) === null &&
                (choice.modelId === bare ||
                  choice.value === bare ||
                  choice.value.endsWith(`/${bare}`)),
            )
            if (nativeMatches.length === 1) resolvedModel = nativeMatches[0]!.value
          }
        }
      }
    }
    if (resolvedModel === null) {
      const bareMatches = choiceList.filter(
        (choice) => decodeProviderModelChoice(choice.value)?.modelId === pick.model,
      )
      if (bareMatches.length === 1) resolvedModel = bareMatches[0]!.value
    }
    if (resolvedModel === null) {
      return {
        error: `${agent.name} has no model ${pick.model}. ${named(choices, 'models', agent.id)}`,
      }
    }
    values[model.id] = resolvedModel
  }
  const chosen = model ? (values[model.id] ?? model.value) : null
  const modelValue = typeof chosen === 'string' ? chosen : null
  const level = levelOf(options, model, modelValue)
  const levelIds = new Set(
    [...(options?.config ?? []), ...Object.values(options?.levels ?? {})]
      .filter((o) => o.category === 'thought_level')
      .map((o) => o.id),
  )
  if (pick.effort === undefined) {
    if (pick.model !== undefined) {
      for (const id of levelIds) {
        const value = values[id]
        if (value === undefined) continue
        const carried =
          level?.id === id && typeof value === 'string' ? carriedLevel(level, value) : null
        if (carried === null) delete values[id]
        else values[id] = carried
      }
    }
  } else if (level) {
    const efforts = choicesOf(level) ?? []
    if (!efforts.includes(pick.effort)) {
      const whose = modelValue === null ? agent.name : `${agent.name}'s model ${modelValue}`
      return {
        error:
          efforts.length === 0
            ? `${whose} offers no choice of effort. Leave effort out.`
            : `${whose} has no effort ${pick.effort}. ${named(efforts, 'efforts', agent.id)}`,
      }
    }
    values[level.id] = pick.effort
  } else if (
    modelHasNoLevels(options?.noLevels, modelValue) ||
    (options &&
      modelValue !== null &&
      harnessOf(options.agentId) === 'claude-code' &&
      isKnownUnsupportedChoice(
        options,
        model?.choices?.find((c) => c.value === modelValue) ?? {
          value: modelValue,
          name: modelValue,
        },
      ))
  ) {
    const whose = modelValue === null ? agent.name : `${agent.name}'s model ${modelValue}`
    return { error: `${whose} offers no choice of effort. Leave effort out.` }
  } else {
    // A model's efforts are seen only once a session runs on it, so the agent checks this one.
    const id = levelIds.values().next().value
    if (id === undefined) {
      return { error: `${agent.name} offers no choice of effort here. Leave effort out.` }
    }
    values[id] = pick.effort
  }

  if (pick.serviceTier !== undefined) {
    const speedOpt = speedOptionOf(options, modelValue)
    const tiers = offeredServiceTiers(options, modelValue)
    if (!speedOpt || !tiers || tiers.length === 0) {
      return {
        error: `${agent.name} offers no choice of service_tier here. Leave service_tier out.`,
      }
    }
    const matched = matchServiceTier(tiers, pick.serviceTier)
    if (!matched) {
      const tierLabels = tiers.map((t) => (t.name !== t.id ? `${t.id} (${t.name})` : t.id))
      return {
        error: `${agent.name} has no service_tier ${pick.serviceTier}. ${named(tierLabels, 'service_tiers', agent.id)}`,
      }
    }
    if (speedOpt.type === 'boolean') {
      values[speedOpt.id] = matched.id !== 'standard'
    } else {
      values[speedOpt.id] = matched.id
    }
  }
  return { values }
}

/**
 * Validates explicit remote `start_session` model, effort, and service_tier picks against the
 * remote host's catalog entry before calling `sessions.create`, preventing cold-starting a remote
 * SDK on an invalid option value.
 */
export function remotePickedValues(
  agent: Pick<
    RemoteAgentCatalogEntry,
    | 'id'
    | 'name'
    | 'models'
    | 'efforts'
    | 'effortOptionId'
    | 'serviceTiers'
    | 'serviceTierOptionId'
    | 'serviceTierOptionType'
  >,
  pick: StartPick,
  hostName: string,
): { options: Record<string, string | boolean> } | { error: string } {
  const options: Record<string, string | boolean> = {}
  let chosenModel: OfferedModel | undefined

  if (pick.model !== undefined) {
    let resolvedModel = pick.model
    if (agent.models !== null) {
      if (agent.models.length === 0) {
        return {
          error: `${agent.name} on "${hostName}" offers no choice of model here. Leave model out.`,
        }
      }
      chosenModel = agent.models.find((model) => model.id === pick.model)
      if (!chosenModel) {
        const bareMatches = agent.models.filter(
          (model) => decodeProviderModelChoice(model.id)?.modelId === pick.model,
        )
        if (bareMatches.length === 1) chosenModel = bareMatches[0]
      }
      if (!chosenModel) {
        const choices = agent.models.map((model) => model.id)
        return {
          error: `${agent.name} on "${hostName}" has no model ${pick.model}. ${named(choices, 'models', agent.id)}`,
        }
      }
      resolvedModel = chosenModel.id
    }
    options.model = resolvedModel
  }

  if (pick.effort !== undefined) {
    if (chosenModel !== undefined) {
      if (chosenModel.efforts !== null) {
        if (chosenModel.efforts.length === 0) {
          return {
            error: `${agent.name}'s model ${chosenModel.id} on "${hostName}" offers no choice of effort. Leave effort out.`,
          }
        }
        if (!chosenModel.efforts.includes(pick.effort)) {
          return {
            error: `${agent.name}'s model ${chosenModel.id} on "${hostName}" has no effort ${pick.effort}. ${named(chosenModel.efforts, 'efforts', agent.id)}`,
          }
        }
      }
    } else if (agent.efforts !== null) {
      if (agent.efforts.length === 0) {
        return {
          error: `${agent.name} on "${hostName}" offers no choice of effort. Leave effort out.`,
        }
      }
      if (!agent.efforts.includes(pick.effort)) {
        return {
          error: `${agent.name} on "${hostName}" has no effort ${pick.effort}. ${named(agent.efforts, 'efforts', agent.id)}`,
        }
      }
    } else if (
      agent.models !== null &&
      agent.models.length > 0 &&
      agent.models.every((model) => model.efforts !== null)
    ) {
      const union: string[] = []
      const seen = new Set<string>()
      for (const model of agent.models) {
        for (const effort of model.efforts!) {
          if (seen.has(effort)) continue
          seen.add(effort)
          union.push(effort)
        }
      }
      if (union.length === 0) {
        return {
          error: `${agent.name} on "${hostName}" offers no choice of effort. Leave effort out.`,
        }
      }
      if (!seen.has(pick.effort)) {
        return {
          error: `${agent.name} on "${hostName}" has no effort ${pick.effort}. ${named(union, 'efforts', agent.id)}`,
        }
      }
    }
    options[remoteEffortOptionId(agent)] = pick.effort
  }

  if (pick.serviceTier !== undefined) {
    const hasPerModelTiers = Boolean(agent.models?.some((m) => (m.serviceTiers?.length ?? 0) > 0))
    const modelTiers = chosenModel?.serviceTiers
    if (chosenModel !== undefined && hasPerModelTiers) {
      if (!modelTiers || modelTiers.length === 0) {
        return {
          error: `${agent.name}'s model ${chosenModel.id} on "${hostName}" offers no choice of service_tier. Leave service_tier out.`,
        }
      }
      const matched = matchServiceTier(modelTiers, pick.serviceTier)
      if (!matched) {
        const labels = modelTiers.map((tier) =>
          tier.name !== tier.id ? `${tier.id} (${tier.name})` : tier.id,
        )
        return {
          error: `${agent.name}'s model ${chosenModel.id} on "${hostName}" has no service_tier ${pick.serviceTier}. Its service_tiers: ${labels.join(', ')}.`,
        }
      }
      const sameAsAgent =
        agent.serviceTiers &&
        agent.serviceTierOptionId &&
        agent.serviceTiers.length === modelTiers.length &&
        agent.serviceTiers.every((t, i) => t.id === modelTiers[i]?.id)
      if (sameAsAgent) {
        options[agent.serviceTierOptionId!] =
          agent.serviceTierOptionType === 'boolean' ? matched.id !== 'standard' : matched.id
      } else {
        options.service_tier = matched.id
      }
    } else if (agent.serviceTiers && agent.serviceTiers.length > 0) {
      const matched = matchServiceTier(agent.serviceTiers, pick.serviceTier)
      if (!matched) {
        const labels = agent.serviceTiers.map((tier) =>
          tier.name !== tier.id ? `${tier.id} (${tier.name})` : tier.id,
        )
        return {
          error: `${agent.name} on "${hostName}" has no service_tier ${pick.serviceTier}. Its service_tiers: ${labels.join(', ')}.`,
        }
      }
      const optId = agent.serviceTierOptionId ?? 'service_tier'
      options[optId] =
        agent.serviceTierOptionType === 'boolean' ? matched.id !== 'standard' : matched.id
    } else {
      options.service_tier = pick.serviceTier
    }
  }

  return { options }
}
