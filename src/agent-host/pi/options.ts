// A Pi session's options: its Kettu-managed permission mode, its model among the models of every
// provider pi is signed in to, and its thinking level among the levels its model takes. The ids
// and names are the ones Kettu's stored sessions and remembered choices already hold.

import type { ModelProvider } from '@shared/agent-host'
import { carriedEffort, formatEffortLabel } from '@shared/effort'
import type { ConfigOption } from '@shared/thread'
import { t } from '../i18n'
import type { PiModel } from './protocol'

export const CONFIG = { mode: 'mode', model: 'model', level: 'thought_level' } as const

/** Kettu-managed permission modes for Pi, ordered to match Kettu's mode menu. */
export const PI_MODES = ['default', 'accept-edits', 'auto', 'plan', 'full-access'] as const
export type PiMode = (typeof PI_MODES)[number]

/** Default permission mode for new interactive Pi sessions (matches Codex's auto-review tier). */
export const DEFAULT_PI_MODE: PiMode = 'auto'

export const PI_MODE_KEYS: Record<
  PiMode,
  'default' | 'acceptEdits' | 'auto' | 'plan' | 'fullAccess'
> = {
  default: 'default',
  'accept-edits': 'acceptEdits',
  auto: 'auto',
  plan: 'plan',
  'full-access': 'fullAccess',
}

export function isPiMode(value: string): value is PiMode {
  return (PI_MODES as readonly string[]).includes(value)
}

// The models an extension reports are bounded, since the extension runs in the agent.
const MAX_SCOPE = 10_000

const PI_THINKING_LEVELS: readonly string[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

/**
 * Derives the thinking levels a native Pi model supports from its `reasoning` flag and optional
 * `thinkingLevelMap` (matching Pi's `off..high` defaults, `null` exclusions, and opt-in `xhigh`/`max`).
 */
export function modelThinkingLevels(model: PiModel): string[] {
  if (model.reasoning !== true) return []
  const map = model.thinkingLevelMap
  return PI_THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return typeof mapped === 'string'
    return true
  })
}

function thinkingOption(levels: readonly string[], value: string): ConfigOption {
  return {
    id: CONFIG.level,
    name: 'Thinking',
    description: 'Set the reasoning effort for this session',
    category: 'thought_level',
    type: 'select',
    value,
    choices: levels.map((level) => ({ value: level, name: formatEffortLabel(level) ?? level })),
  }
}

/**
 * Pre-computed per-model `thought_level` options for native Pi models listed by
 * `get_available_models` (`null` for explicit `reasoning: false`; omitted when `reasoning` is unknown).
 */
export function modelLevels(models: readonly PiModel[]): Record<string, ConfigOption | null> {
  const result: Record<string, ConfigOption | null> = {}
  for (const model of models) {
    if (!model.provider || !model.id || model.provider.startsWith('kettu_')) continue
    const key = modelValue(model)
    if (model.reasoning === true) {
      const levels = modelThinkingLevels(model)
      result[key] =
        levels.length > 0
          ? thinkingOption(levels, levels.includes('medium') ? 'medium' : levels[0]!)
          : null
    } else if (model.reasoning === false) {
      result[key] = null
    }
  }
  return result
}

/** A model as the model option names it: its provider, then its id, which may hold slashes. */
export function modelValue(model: Pick<PiModel, 'provider' | 'id'>): string {
  return `${model.provider}/${model.id}`
}

/** The provider and id a model option's value names, or null when it names none. */
export function parseModelValue(value: string): { provider: string; modelId: string } | null {
  const at = value.indexOf('/')
  if (at <= 0 || at === value.length - 1) return null
  return { provider: value.slice(0, at), modelId: value.slice(at + 1) }
}

/** Whether pi has a model to run: with no provider signed in it names `unknown/unknown`. */
export function hasModel(model: PiModel | undefined | null): model is PiModel {
  return (
    !!model &&
    !!model.provider &&
    !!model.id &&
    !(model.provider === 'unknown' && model.id === 'unknown')
  )
}

/**
 * The models Kettu's extension reports pi scoped the session to, from the JSON it sends; null
 * when it reports none, as when pi has no scope.
 */
export function parseScope(text: string | undefined): ReadonlySet<string> | null {
  if (!text) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const models =
    typeof parsed === 'object' && parsed !== null ? (parsed as { models?: unknown }).models : null
  if (!Array.isArray(models)) return null
  const scope = new Set(
    models.filter((model): model is string => typeof model === 'string').slice(0, MAX_SCOPE),
  )
  return scope.size > 0 ? scope : null
}

/** Whether two model scopes name the same models in the same order. */
export function sameScope(a: ReadonlySet<string> | null, b: ReadonlySet<string> | null): boolean {
  if (a === b) return true
  if (!a || !b || a.size !== b.size) return false
  const iterB = b.values()
  for (const value of a) {
    if (value !== iterB.next().value) return false
  }
  return true
}

/** The providers pi lists models from, in its order, with how many models each lists. */
export function modelProviders(models: readonly PiModel[]): ModelProvider[] {
  const counts = new Map<string, number>()
  for (const model of models) {
    if (!model.provider || !model.id || model.provider.startsWith('kettu_')) continue
    counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1)
  }
  return [...counts].map(([id, count]) => ({ id, models: count }))
}

export interface Choices {
  /** Active permission mode, or null when the Pi CLI is too old for Kettu's extension gate. */
  mode?: PiMode | null
  model: PiModel | null
  level: string
  models: readonly PiModel[]
  levels: readonly string[]
  /** Configured effort levels for a custom provider model (`[]` when reasoning is disabled). */
  customLevels?: readonly string[]
  /** Pi's configured `enabledModels` scope prioritized in the primary list; null when unscoped. */
  scope: ReadonlySet<string> | null
}

/** Groups models by provider while preserving first-seen provider and per-provider order. */
function groupByProvider(models: readonly PiModel[]): PiModel[] {
  const byProvider = new Map<string, PiModel[]>()
  for (const model of models) {
    const group = byProvider.get(model.provider)
    if (group) group.push(model)
    else byProvider.set(model.provider, [model])
  }
  return [...byProvider.values()].flat()
}

export function configOptions(choices: Choices): ConfigOption[] {
  const options: ConfigOption[] = []
  if (choices.mode !== undefined && choices.mode !== null) {
    options.push({
      id: CONFIG.mode,
      name: t('pi.mode.name'),
      description: t('pi.mode.description'),
      category: 'mode',
      type: 'select',
      value: choices.mode,
      choices: PI_MODES.map((mode) => ({
        value: mode,
        name: t(`pi.mode.${PI_MODE_KEYS[mode]}.name`),
        description: t(`pi.mode.${PI_MODE_KEYS[mode]}.description`),
      })),
    })
  }
  const current = choices.model ? modelValue(choices.model) : null
  const currentIsManaged = choices.model?.provider.startsWith('kettu_') === true
  const listed = choices.models.filter(
    (model) => model.provider && model.id && !model.provider.startsWith('kettu_'),
  )
  if (listed.length > 0 || current) {
    // A native model pi runs but no longer lists stays in the menu; a Kettu-managed `kettu_*`
    // model keeps its active `value` without adding a duplicate entry to the native choice list.
    const known =
      current === null || currentIsManaged || listed.some((model) => modelValue(model) === current)
    const allNative = known || !choices.model ? listed : [choices.model, ...listed]
    const featuredSet = new Set<string>()
    let models: PiModel[]
    if (choices.scope && choices.scope.size > 0) {
      const byValue = new Map<string, PiModel>()
      for (const model of allNative) {
        const value = modelValue(model)
        if (!byValue.has(value)) byValue.set(value, model)
      }
      const scoped: PiModel[] = []
      for (const value of choices.scope) {
        const model = byValue.get(value)
        if (model && !featuredSet.has(value)) {
          scoped.push(model)
          featuredSet.add(value)
        }
      }
      const rest = allNative.filter((model) => !featuredSet.has(modelValue(model)))
      models = [...scoped, ...groupByProvider(rest)]
    } else {
      models = groupByProvider(allNative)
    }
    if (models.length > 0 || current) {
      const grouped = new Set(models.map((model) => model.provider).filter(Boolean)).size > 1
      options.push({
        id: CONFIG.model,
        name: 'Model',
        description: 'Select the model for this session',
        category: 'model',
        type: 'select',
        value: current ?? modelValue(models[0]!),
        choices: models.map((model) => {
          const value = modelValue(model)
          return {
            value,
            name: `${model.provider}/${model.name?.trim() || model.id}`,
            modelId: model.id,
            ...(grouped && model.provider ? { group: model.provider } : {}),
            ...(featuredSet.has(value) ? { featured: true as const } : {}),
          }
        }),
      })
    }
  }
  if (choices.customLevels !== undefined) {
    if (choices.customLevels.length > 0) {
      const value = choices.customLevels.includes(choices.level)
        ? choices.level
        : (carriedEffort(choices.customLevels, choices.level) ?? choices.customLevels[0]!)
      options.push(thinkingOption(choices.customLevels, value))
    }
  } else {
    const catalogModel = choices.model
      ? choices.models.find(
          (m) => m.provider === choices.model!.provider && m.id === choices.model!.id,
        )
      : undefined
    const activeModel = choices.model
      ? {
          ...catalogModel,
          ...choices.model,
          ...(choices.model.reasoning === undefined && catalogModel?.reasoning !== undefined
            ? { reasoning: catalogModel.reasoning }
            : {}),
          ...(choices.model.thinkingLevelMap === undefined &&
          catalogModel?.thinkingLevelMap !== undefined
            ? { thinkingLevelMap: catalogModel.thinkingLevelMap }
            : {}),
        }
      : null
    const baseLevels =
      choices.levels.length > 0
        ? choices.levels
        : activeModel?.reasoning === true
          ? modelThinkingLevels(activeModel)
          : []
    const levels = baseLevels.includes(choices.level) ? baseLevels : [...baseLevels, choices.level]
    options.push(thinkingOption(levels, choices.level))
  }
  return options
}
