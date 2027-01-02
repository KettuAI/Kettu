import type { AgentOptions, AgentStatus, HarnessReason } from '@shared/agent-host'
import {
  buildProviderEffortOption,
  decodeProviderModelChoice,
  isKettuManagedModelChoice,
  providerEffortOptionId,
} from '@shared/agent-providers'
import { providerStartLevels } from '@shared/provider-start-levels'
import { harnessOf, isStartMode } from '@shared/agents'
import {
  carriedLevel,
  modelHasNoLevels,
  rememberedEffortForModel,
  supportedRememberedEffort,
} from '@shared/effort'
import { shouldFillModelPickerList } from '@shared/model-picker-fill'
import type { ModelOrigin } from '@shared/provider-model-display'
import type { ModelProvider } from '@shared/providers'
import {
  isSpeedOption,
  modelHasNoSpeeds,
  speedValueForOption,
  translateSpeedValue,
} from '@shared/speed-option'
import { isConfigValue, type AgentId, type ConfigOption, type HarnessId } from '@shared/thread'
import { harnessReason, programHere, sharedReason } from '@renderer/features/agents/harness-problem'
import {
  namedModelText,
  providerModelOrigin,
  type ListedOrigin,
} from '@renderer/features/agents/model-origins'
import { cliOutdated, listedInstalled, readiness } from '@renderer/features/agents/readiness'
import {
  modelLists,
  moreInOrder,
  resolveProviderModelName,
  type KeptModels,
  type ModelLists,
  type ModelRead,
} from '@renderer/features/session/composer/model-list'
import type { OptionValues } from '@renderer/stores/agent-options'

/**
 * What an agent needs before New session can start it, by the checks Settings > Harnesses lists
 * it with. `adapter` is a package agent whose adapter is not installed yet, and `install` one
 * missing from the machine: neither can be chosen until Settings > Harnesses installs it. `update`
 * is the user's own program, found but older than Kettu needs: it cannot start until it is
 * updated. `blocked` is a harness on the machine that cannot run for something else, such as
 * Node.js or a program that does not answer: it cannot start until that is fixed. `setup` is an
 * agent with the user's own program but not yet its adapter: the user installed the agent, so it
 * can be chosen, and its first start installs the adapter.
 */
export type AgentNeed =
  | 'install'
  | 'update'
  | 'blocked'
  | 'installing'
  | 'failed'
  | 'adapter'
  | 'setup'
  | 'sign-in'
  | null

export function agentNeed(status: AgentStatus): AgentNeed {
  if (cliOutdated(status) !== null) return 'update'
  const r = readiness(status)
  if (r.kind === 'missing') return programHere(status) ? 'blocked' : 'install'
  if (r.kind === 'installing') return 'installing'
  if (r.kind === 'failed') return 'failed'
  if (!listedInstalled(status)) {
    return status.cli ? 'setup' : 'adapter'
  }
  return r.kind === 'sign-in' ? 'sign-in' : null
}

/** Whether New session lists the agent in its menu, even when it cannot start yet. */
function listable(status: AgentStatus): boolean {
  if (status.registered === false || status.disabled) return false
  const need = agentNeed(status)
  return need !== 'install' && need !== 'adapter'
}

/** Whether New session can start the agent. */
export function canStart(status: AgentStatus): boolean {
  const need = agentNeed(status)
  return listable(status) && need !== 'update' && need !== 'blocked'
}

/** Whether every agent New session could start failed to, so it has none to choose by itself. */
export function allFailed(statuses: AgentStatus[]): boolean {
  const startable = statuses.filter(canStart)
  return startable.length > 0 && startable.every((status) => status.state === 'failed')
}

/** What stops every agent New session could start: the reason, and the agents and harnesses. */
export interface NoAgentReason {
  /** Null when none has a reason of its harness, as when none is on. */
  reason: HarnessReason | null
  agents: string[]
  harnesses: HarnessId[]
}

// Which reason the line names first: installing Node.js serves every agent waiting for it.
const REASON_ORDER: HarnessReason['kind'][] = [
  'needs-node',
  'too-old',
  'needs-npm',
  'needs-uv',
  'cannot-run',
  'not-installed',
  'no-version',
]

/** While no agent can start, what stops them; null once one can start, or while none is known. */
export function noAgentCanStart(statuses: AgentStatus[]): NoAgentReason | null {
  if (statuses.some(canStart)) return null
  const stopped = statuses.flatMap((status) => {
    const reason = harnessReason(status)
    return reason ? [{ status, reason }] : []
  })
  for (const kind of REASON_ORDER) {
    const group = stopped.filter((entry) => entry.reason.kind === kind)
    if (group.length === 0) continue
    return {
      reason: sharedReason(group.map((entry) => entry.reason)),
      agents: group.map((entry) => entry.status.name),
      harnesses: [...new Set(group.map((entry) => entry.status.harnessId))],
    }
  }
  return { reason: null, agents: [], harnesses: [] }
}

// The categories whose last chosen values always carry over across all start surfaces.
const REMEMBERED: ReadonlySet<ConfigOption['category']> = new Set([
  'model',
  'model_config',
  'thought_level',
])

function isRememberedCategory(
  category: ConfigOption['category'],
  flags: Pick<StartFlags, 'startMode'>,
): boolean {
  return REMEMBERED.has(category) || (flags.startMode === true && category === 'mode')
}

function takes(option: ConfigOption, value: string | boolean): boolean {
  return isConfigValue(option, value)
}

/** 允许显式挑选的自定义/中转模型 ID 透传，避免被内置静态 choices 列表吞掉。 */
function acceptsCustomModel(option: ConfigOption, value: string | boolean): boolean {
  return (
    option.category === 'model' &&
    option.type === 'select' &&
    typeof value === 'string' &&
    value.trim().length > 0
  )
}

/** The value the option holds for `value`: itself, or for a level the nearest lower one it offers. */
function heldBy(
  option: ConfigOption,
  value: string | boolean | undefined,
  allowCustomModel = false,
): string | boolean | null {
  if (value === undefined) return null
  if (takes(option, value)) return value
  if (allowCustomModel && acceptsCustomModel(option, value)) return value
  return option.category === 'thought_level' && typeof value === 'string'
    ? carriedLevel(option, value)
    : null
}

/**
 * How a new session's options are worked out: with `startMode`, the agent's start mode and
 * remembered permission mode apply; with `inheritedMode`, a sub-session inherits its parent's
 * effective permission mode until explicitly overridden; with `prepared`, the prepared session's
 * effective config stands under any unsettled `picks`.
 */
export interface StartFlags {
  startMode?: boolean
  inheritedMode?: { optionId: string; value: string } | null
  prepared?: readonly ConfigOption[]
  /** Option ids explicitly touched by the user on the current draft (even if already settled). */
  touched?: ReadonlySet<string>
  /** Lowest-precedence fallback values (e.g. same-harness account switch), below remembered/startMode. */
  fallback?: OptionValues
}

/**
 * Extracts compatible `mode` and `thought_level` values from a session's current config to act as
 * lowest-precedence fallbacks when previewing a switch to another account of the same harness
 * whose own remembered values and start mode do not specify them.
 */
export function sameHarnessSwitchFallback(
  fromAgentId: AgentId | null | undefined,
  toAgentId: AgentId | null | undefined,
  sourceConfig: readonly ConfigOption[] | null | undefined,
  options?: { allowMode?: (mode: string) => boolean },
): OptionValues | undefined {
  if (!fromAgentId || !toAgentId || fromAgentId === toAgentId) return undefined
  if (harnessOf(fromAgentId) !== harnessOf(toAgentId)) return undefined
  if (!sourceConfig || sourceConfig.length === 0) return undefined
  const fallback: OptionValues = {}
  for (const option of sourceConfig) {
    if (option.category === 'thought_level' && typeof option.value === 'string') {
      fallback[option.id] = option.value
    } else if (
      option.category === 'mode' &&
      typeof option.value === 'string' &&
      (options?.allowMode ? options.allowMode(option.value) : true)
    ) {
      fallback[option.id] = option.value
    }
  }
  return Object.keys(fallback).length > 0 ? fallback : undefined
}

/** The mode option the agent's start mode is set on, and that mode, when it offers it. */
function startModeOf(entry: AgentOptions): { optionId: string; value: string } | null {
  if (!isStartMode(entry.agentId, entry.startMode)) return null
  const option = entry.config.find((o) => o.category === 'mode' && o.type === 'select')
  return option && takes(option, entry.startMode)
    ? { optionId: option.id, value: entry.startMode }
    : null
}

/**
 * The options a new session with the agent starts with: the agent's own defaults, then the values
 * remembered from earlier sessions (including permission mode when `startMode` is enabled), then
 * any explicit Settings > Agents start mode, then a sub-session's inherited parent permission
 * mode, then what New session set. A value the option no longer takes is passed over. The level is
 * the one the chosen model offered when last seen, since an agent's levels can differ by model,
 * and one it lacks moves to the nearest lower level it offers.
 */
export function startConfig(
  entry: AgentOptions,
  picks: OptionValues = {},
  { startMode = false, inheritedMode = null, fallback }: StartFlags = {},
): ConfigOption[] {
  const start = startMode ? startModeOf(entry) : null
  const inherited = startMode ? inheritedMode : null
  const valueOf = (option: ConfigOption): string | boolean => {
    const pick = heldBy(option, picks[option.id], true)
    if (pick !== null) return pick
    if (inherited?.optionId === option.id) {
      const carried = heldBy(option, inherited.value)
      if (carried !== null) return carried
    }
    if (start?.optionId === option.id) return start.value
    const remembered = isRememberedCategory(option.category, { startMode })
      ? entry.remembered[option.id]
      : undefined
    const rememberedHeld = heldBy(option, remembered)
    if (rememberedHeld !== null) return rememberedHeld
    const fallbackRaw =
      fallback !== undefined && isRememberedCategory(option.category, { startMode })
        ? fallback[option.id]
        : undefined
    return heldBy(option, fallbackRaw) ?? option.value
  }
  const speedValueOf = (option: ConfigOption): string | boolean => {
    const pick = speedValueForOption(option, picks)
    if (pick !== null) return pick
    const remembered = isRememberedCategory(option.category, { startMode })
      ? speedValueForOption(option, entry.remembered)
      : null
    return remembered ?? option.value
  }
  const model = entry.config.find((o) => o.category === 'model' && o.type === 'select')
  const modelValue = model ? valueOf(model) : null
  const modelStr = typeof modelValue === 'string' ? modelValue : null
  const effortValueOf = (option: ConfigOption): string | boolean => {
    const pick = heldBy(option, picks[option.id])
    if (pick !== null) return pick
    if (isRememberedCategory(option.category, { startMode })) {
      if (modelStr !== null && entry.rememberedEfforts !== undefined) {
        const saved = rememberedEffortForModel(entry.rememberedEfforts, modelStr, model)
        if (saved !== undefined) {
          return supportedRememberedEffort(option, saved) ?? option.value
        }
        const fallbackRaw = fallback?.[option.id]
        return heldBy(option, fallbackRaw) ?? option.value
      }
      const rememberedHeld = heldBy(option, entry.remembered[option.id])
      if (rememberedHeld !== null) return rememberedHeld
    }
    const fallbackRaw =
      fallback !== undefined && isRememberedCategory(option.category, { startMode })
        ? fallback[option.id]
        : undefined
    return heldBy(option, fallbackRaw) ?? option.value
  }
  const noLevel = typeof modelValue === 'string' && modelHasNoLevels(entry.noLevels, modelValue)
  const hasLevel = entry.config.some((o) => o.category === 'thought_level')
  const addedLevel =
    !hasLevel && !noLevel && typeof modelValue === 'string' ? entry.levels[modelValue] : undefined
  const noSpeed = typeof modelValue === 'string' && modelHasNoSpeeds(entry.noSpeeds, modelValue)
  const hasSpeed = entry.config.some(isSpeedOption)
  const addedSpeed =
    !hasSpeed && !noSpeed && typeof modelValue === 'string' ? entry.speeds?.[modelValue] : undefined
  const resolved = entry.config.flatMap((option) => {
    if (option.category === 'thought_level' && typeof modelValue === 'string') {
      // 目标模型已观测为不提供思考等级时直接隐藏，避免错误回退到默认模型的思考等级。
      if (noLevel) return []
      const base = entry.levels[modelValue] ?? option
      return [{ ...base, value: effortValueOf(base) }]
    }
    if (isSpeedOption(option) && typeof modelValue === 'string') {
      // 目标模型已观测为不提供速度档位时直接隐藏，避免错误回退到默认模型的速度选项。
      if (noSpeed) return []
      const base = entry.speeds?.[modelValue] ?? option
      return [{ ...base, value: speedValueOf(base) }]
    }
    return [{ ...option, value: valueOf(option) }]
  })
  if (addedLevel) {
    // 默认模型无思考等级但切换到的模型已知支持时，补回对应思考等级选项。
    const modelIndex = resolved.findIndex((o) => o.category === 'model')
    const insertAt = modelIndex >= 0 ? modelIndex + 1 : resolved.length
    resolved.splice(insertAt, 0, { ...addedLevel, value: effortValueOf(addedLevel) })
  }
  if (addedSpeed) {
    // 默认模型无速度档位但切换到的模型已知支持时，补回对应速度选项。
    const levelIndex = resolved.findIndex((o) => o.category === 'thought_level')
    const modelIndex = resolved.findIndex((o) => o.category === 'model')
    const anchor = levelIndex >= 0 ? levelIndex : modelIndex
    const insertAt = anchor >= 0 ? anchor + 1 : resolved.length
    resolved.splice(insertAt, 0, { ...addedSpeed, value: speedValueOf(addedSpeed) })
  }
  return resolved
}

// A substituted menu is not evidence that its default model owns the live effort.
const substitutedModels = new WeakSet<ConfigOption>()

/**
 * The prepared session's options with the agent's own models. One that runs on a model provider can
 * list nothing but the model Kettu gave its process, as Kimi Code's does, so the cached models stand
 * in for it and stay in the menu.
 */
export function withOwnModels(
  config: readonly ConfigOption[],
  entry: AgentOptions | undefined,
): readonly ConfigOption[] {
  const own = entry?.config.find((o) => o.category === 'model' && o.type === 'select')
  if (!own?.choices?.some((choice) => !isKettuManagedModelChoice(choice))) return config
  let menu: ConfigOption | null = null
  let changed = false
  const next = config.map((option) => {
    if (
      option.category === 'model' &&
      option.choices?.length &&
      option.choices.every(isKettuManagedModelChoice)
    ) {
      if (!menu) {
        menu = { ...own }
        substitutedModels.add(menu)
      }
      changed = true
      return menu
    }
    return option
  })
  return changed ? next : config
}

/**
 * The prepared session's options, as its agent reports them, with what New session set that the
 * agent has not answered yet. While a model is picked, the level and speed options are the ones
 * that model offered when last seen, and a picked level it lacks shows as the nearest lower one.
 */
export function preparedConfig(
  config: readonly ConfigOption[],
  levels: Record<string, ConfigOption>,
  picks: OptionValues = {},
  noLevels?: readonly string[],
  speeds?: Readonly<Record<string, ConfigOption>>,
  noSpeeds?: readonly string[],
  rememberedEfforts?: Readonly<Record<string, string>>,
): ConfigOption[] {
  const model = config.find((o) => o.category === 'model' && o.type === 'select')
  const modelPick = model ? picks[model.id] : undefined
  const pickedModel =
    model &&
    modelPick !== undefined &&
    (takes(model, modelPick) || acceptsCustomModel(model, modelPick))
      ? modelPick
      : null
  const sameModel = model && pickedModel === model.value && !substitutedModels.has(model)
  const noLevel =
    !sameModel && typeof pickedModel === 'string' && modelHasNoLevels(noLevels, pickedModel)
  const hasLevel = config.some((o) => o.category === 'thought_level')
  const addedLevel =
    !sameModel && !hasLevel && !noLevel && typeof pickedModel === 'string'
      ? levels[pickedModel]
      : undefined
  const noSpeed = typeof pickedModel === 'string' && modelHasNoSpeeds(noSpeeds, pickedModel)
  const hasSpeed = config.some(isSpeedOption)
  const addedSpeed =
    !hasSpeed && !noSpeed && typeof pickedModel === 'string' ? speeds?.[pickedModel] : undefined
  const previewEffortForPickedModel = (base: ConfigOption, targetModel: string): ConfigOption => {
    const pick = heldBy(base, picks[base.id])
    if (pick !== null) return { ...base, value: pick }
    if (rememberedEfforts !== undefined) {
      const saved = rememberedEffortForModel(rememberedEfforts, targetModel, model)
      const restored = supportedRememberedEffort(base, saved)
      return restored !== null ? { ...base, value: restored } : base
    }
    return base
  }
  const resolved = config.flatMap((option) => {
    if (!sameModel && option.category === 'thought_level' && typeof pickedModel === 'string') {
      // 目标模型已知不支持思考等级时，在等待上游返回前立即隐藏旧思考等级。
      if (noLevel) return []
      const base = levels[pickedModel] ?? option
      return [previewEffortForPickedModel(base, pickedModel)]
    }
    if (isSpeedOption(option) && typeof pickedModel === 'string') {
      // Hide speed immediately when the target model is known to offer no speed tiers.
      if (noSpeed) return []
      const base = speeds?.[pickedModel] ?? option
      const pick = speedValueForOption(base, picks)
      if (pick !== null) return [{ ...base, value: pick }]
      const carried = translateSpeedValue(base, option.id, option.value)
      if (carried !== null) return [{ ...base, value: carried }]
      if (base.type === 'boolean') return [{ ...base, value: false }]
      const standard = translateSpeedValue(base, 'service-tier', 'default')
      return [standard !== null ? { ...base, value: standard } : base]
    }
    const pick = heldBy(option, picks[option.id], true)
    return [pick !== null ? { ...option, value: pick } : option]
  })
  if (addedLevel && typeof pickedModel === 'string') {
    const option = previewEffortForPickedModel(addedLevel, pickedModel)
    const modelIndex = resolved.findIndex((o) => o.category === 'model')
    const insertAt = modelIndex >= 0 ? modelIndex + 1 : resolved.length
    resolved.splice(insertAt, 0, option)
  }
  if (addedSpeed) {
    const pick = speedValueForOption(addedSpeed, picks)
    const option = pick !== null ? { ...addedSpeed, value: pick } : addedSpeed
    const levelIndex = resolved.findIndex((o) => o.category === 'thought_level')
    const modelIndex = resolved.findIndex((o) => o.category === 'model')
    const anchor = levelIndex >= 0 ? levelIndex : modelIndex
    const insertAt = anchor >= 0 ? anchor + 1 : resolved.length
    resolved.splice(insertAt, 0, option)
  }
  return resolved
}

/**
 * New session's picks once `model` is picked: an effort picked before stays when the model offers
 * it and moves to the nearest lower level it offers, and goes when it offers neither or its levels
 * are not known, so the model's own default applies rather than a level it may lack.
 */
export function carryEffortPicks(
  config: readonly ConfigOption[],
  levels: Readonly<Record<string, ConfigOption>>,
  picks: OptionValues,
  model: string,
  noLevels?: readonly string[],
): OptionValues {
  const own = config.find((o) => o.category === 'model' && o.type === 'select')
  const level = modelHasNoLevels(noLevels, model)
    ? undefined
    : (levels[model] ??
      (own?.value === model ? config.find((o) => o.category === 'thought_level') : undefined))
  const ids = new Set(
    [...config, ...Object.values(levels)]
      .filter((o) => o.category === 'thought_level')
      .map((o) => o.id),
  )
  const next = { ...picks }
  for (const id of ids) {
    const value = next[id]
    if (value === undefined) continue
    const carried =
      level?.id === id && typeof value === 'string' ? carriedLevel(level, value) : null
    if (carried === null) delete next[id]
    else next[id] = carried
  }
  return next
}

/**
 * Reconciles speed picks (`fast-mode` / `service-tier`) when switching to `model` on a prepared
 * session: translates compatible values across boolean/select representations and drops picks that
 * the target model does not support (such as `ultrafast` on a Fast-only model).
 */
export function carrySpeedPicks(
  config: readonly ConfigOption[],
  speeds: Readonly<Record<string, ConfigOption>> | undefined,
  picks: OptionValues,
  model: string,
  noSpeeds?: readonly string[],
): OptionValues {
  const own = config.find((o) => o.category === 'model' && o.type === 'select')
  const target = modelHasNoSpeeds(noSpeeds, model)
    ? undefined
    : (speeds?.[model] ?? (own?.value === model ? config.find(isSpeedOption) : undefined))
  const ids = new Set(
    [...config, ...Object.values(speeds ?? {})].filter(isSpeedOption).map((o) => o.id),
  )
  if (ids.size === 0) return picks
  const hasAnyPick = [...ids].some((id) => picks[id] !== undefined)
  if (!hasAnyPick) return picks
  const next = { ...picks }
  const translated = target ? speedValueForOption(target, picks) : null
  for (const id of ids) delete next[id]
  if (target && translated !== null) next[target.id] = translated
  return next
}

/**
 * What `sessions.create` takes: the start values that differ from the agent's own defaults, or
 * every value for a provisional or missing entry, whose values need not be the agent's defaults.
 * With `startMode`, a pick of the mode is sent even when it is the agent's own, since it overrides
 * the start mode the session would otherwise start in. With `prepared`, the prepared session's
 * effective values stand under any unsettled `picks`, and its mode is always sent so a non-adopted
 * session (such as a new worktree) keeps the mode shown on New session even when the agent opened
 * the prepared session in full access or differs from `startMode`. On another model than the
 * agent's own, the level is always sent, since the agent's default level is its own model's.
 */
export function startValues(
  entry: AgentOptions | undefined,
  picks: OptionValues = {},
  flags: StartFlags = {},
): OptionValues {
  if (!entry && !flags.prepared) return {}
  const defaults = new Map(
    !entry || entry.provisional ? [] : entry.config.map((o) => [o.id, o.value]),
  )
  const start = entry && flags.startMode ? startModeOf(entry) : null
  const inherited = flags.startMode ? (flags.inheritedMode ?? null) : null
  const rawPrepared = flags.prepared ? withOwnModels(flags.prepared, entry) : undefined
  const config = rawPrepared
    ? preparedConfig(
        rawPrepared,
        entry?.levels ?? {},
        picks,
        entry?.noLevels,
        entry?.speeds,
        entry?.noSpeeds,
        entry?.rememberedEfforts,
      )
    : startConfig(entry!, picks, flags)
  const model = entry?.config.find((o) => o.category === 'model' && o.type === 'select')
  const selectedModel = model ? config.find((o) => o.id === model.id)?.value : undefined
  const ownModel = !model || selectedModel === model.value
  const hasPerModelEfforts = entry?.rememberedEfforts !== undefined
  const defaultValueOf = (option: ConfigOption): string | boolean | undefined => {
    if (entry && !entry.provisional && isSpeedOption(option) && typeof selectedModel === 'string') {
      const perModel = entry.speeds?.[selectedModel]
      if (perModel && perModel.id === option.id) return perModel.value
    }
    if (
      entry &&
      !entry.provisional &&
      option.category === 'thought_level' &&
      typeof selectedModel === 'string'
    ) {
      const perModel = entry.levels[selectedModel]
      if (perModel && perModel.id === option.id) return perModel.value
    }
    return defaults.get(option.id)
  }
  const values: OptionValues = {}
  for (const option of config) {
    // For a sub-session without a prepared session, leave an unpicked inherited mode to the host
    // so the host applies authoritative parent inheritance without overwriting global remembered mode.
    if (
      flags.prepared === undefined &&
      inherited?.optionId === option.id &&
      picks[option.id] === undefined
    ) {
      continue
    }
    if (
      option.category === 'thought_level' &&
      hasPerModelEfforts &&
      typeof selectedModel === 'string'
    ) {
      const explicitPick = picks[option.id] !== undefined
      const saved = rememberedEffortForModel(entry?.rememberedEfforts, selectedModel, model)
      const restored = supportedRememberedEffort(option, saved)
      const liveModel = rawPrepared?.find((o) => o.category === 'model' && o.type === 'select')
      const livePreparedOnSelected =
        rawPrepared !== undefined &&
        liveModel !== undefined &&
        !substitutedModels.has(liveModel) &&
        liveModel.value === selectedModel
      const touchedSettled = livePreparedOnSelected && flags.touched?.has(option.id) === true
      // Emit effort when explicitly picked (pending or settled on prepared), or when restoring a
      // remembered effort, so untouched upstream defaults are never persisted into rememberedEfforts.
      const sendEffort =
        rawPrepared !== undefined
          ? touchedSettled || (restored !== null && option.value === restored)
          : option.value !== (restored ?? defaultValueOf(option))
      if (explicitPick || sendEffort) {
        values[option.id] = option.value
      }
      continue
    }
    const picked =
      (start?.optionId === option.id || inherited?.optionId === option.id) &&
      picks[option.id] === option.value
    const speedPicked = isSpeedOption(option) && speedValueForOption(option, picks) === option.value
    const preparedMode = flags.prepared !== undefined && option.category === 'mode'
    const level = option.category === 'thought_level' && !ownModel
    const rememberedHeld =
      entry !== undefined && isRememberedCategory(option.category, flags)
        ? isSpeedOption(option)
          ? speedValueForOption(option, entry.remembered)
          : heldBy(option, entry.remembered[option.id])
        : null
    const overridesRemembered = rememberedHeld !== null && rememberedHeld !== option.value
    if (
      picked ||
      speedPicked ||
      preparedMode ||
      level ||
      overridesRemembered ||
      defaultValueOf(option) !== option.value
    ) {
      values[option.id] = option.value
    }
  }
  return values
}

/**
 * Supplies the live prepared session's `thought_level` for workflow starts (`remember: false`)
 * when `startValues()` omitted an untouched default, keeping `pickOfOptions()` off stale caches.
 */
export function withPreparedWorkflowEffort(
  kept: OptionValues,
  prepared: readonly ConfigOption[] | undefined,
  picks?: OptionValues,
): OptionValues {
  if (!prepared) return kept
  const liveModel = prepared.find((o) => o.category === 'model' && o.type === 'select')
  if (
    !liveModel ||
    substitutedModels.has(liveModel) ||
    (liveModel.choices?.length && liveModel.choices.every(isKettuManagedModelChoice))
  ) {
    return kept
  }
  const selectedModel = kept[liveModel.id] ?? picks?.[liveModel.id]
  if (selectedModel !== undefined && selectedModel !== liveModel.value) return kept
  const liveEffort = prepared.find((o) => o.category === 'thought_level')
  if (!liveEffort || liveEffort.id in kept) return kept
  return { ...kept, [liveEffort.id]: liveEffort.value }
}

/**
 * Builds `sessions.create` options for a custom provider model: removes any `thought_level` values
 * leaked from the agent's official/prepared config and keeps the provider effort option only when
 * explicitly picked on New session so the host can restore the target model's own remembered effort.
 */
export function providerStartOptions(params: {
  agentId: AgentId
  baseOptions: OptionValues | null
  picks: OptionValues | undefined
  entry: AgentOptions | undefined
  preparedConfig?: readonly ConfigOption[]
}): OptionValues | null {
  const { agentId, baseOptions, picks, entry, preparedConfig } = params
  const providerEffortId = providerEffortOptionId(harnessOf(agentId))
  const providerEffortPick = providerEffortId ? picks?.[providerEffortId] : undefined
  const next: OptionValues = baseOptions ? { ...baseOptions } : {}
  const thoughtIds = new Set<string>(providerEffortId ? [providerEffortId] : [])
  for (const option of [
    ...(preparedConfig ?? []),
    ...(entry?.config ?? []),
    ...Object.values(entry?.levels ?? {}),
  ]) {
    if (option.category === 'thought_level') thoughtIds.add(option.id)
  }
  for (const id of thoughtIds) delete next[id]
  if (providerEffortId && typeof providerEffortPick === 'string') {
    next[providerEffortId] = providerEffortPick
  }
  return Object.keys(next).length > 0 ? next : null
}

// An item of the agent menu's list: an agent's model, or the agent with its default model when
// its models are unknown. NUL cannot occur in an agent id or a model value.
const SEPARATOR = '\0'

export function itemKey(agentId: AgentId, model: string | null): string {
  return `${agentId}${SEPARATOR}${model ?? ''}`
}

export function parseItemKey(key: string): { agentId: AgentId; model: string | null } {
  const at = key.indexOf(SEPARATOR)
  return { agentId: key.slice(0, at) as AgentId, model: key.slice(at + 1) || null }
}

/** The key of the row that shows or hides an agent's older models. */
export function moreKey(agentId: AgentId): string {
  return `${agentId}${SEPARATOR}${SEPARATOR}`
}

export function isMoreKey(key: string): boolean {
  return key.endsWith(SEPARATOR + SEPARATOR)
}

/** An agent's model lists by the menus' rule, or null while its models are unknown. */
export function agentLists(agent: MenuAgent): ModelLists | null {
  const option = agent.model
  if (!option?.choices?.length) return null
  return modelLists(option.choices, String(option.value), agent.kept)
}

/** An agent's official/non-provider model lists alone, so Model API models stay outside More models. */
export function officialAgentLists(agent: MenuAgent): ModelLists | null {
  const option = agent.model
  if (!option?.choices?.length) return null
  const officialChoices = option.choices.filter((c) => decodeProviderModelChoice(c.value) === null)
  if (officialChoices.length === 0) return null
  return modelLists(officialChoices, String(option.value), agent.kept)
}

/** Resolves display metadata for an encoded Model API model choice, or null for native models. */
export function resolveProviderChoiceLabel(
  value: string | null | undefined,
  providers: readonly ModelProvider[],
  officialReads?: readonly ModelRead[],
): {
  providerId: string
  providerName: string | null
  modelId: string
  modelName: string
  /** Its source and upstream, as every one-line name puts them after the model. */
  origin: ModelOrigin | null
  fullName: string
} | null {
  if (!value) return null
  const decoded = decodeProviderModelChoice(value)
  if (!decoded) return null
  const provider = providers.find((p) => p.id === decoded.providerId)
  const entry = provider?.models.find((m) => m.id === decoded.modelId)
  const modelName = resolveProviderModelName(decoded.modelId, entry?.name, officialReads)
  const origin = providerModelOrigin(providers, decoded)
  return {
    providerId: decoded.providerId,
    providerName: provider?.name ?? null,
    modelId: decoded.modelId,
    modelName,
    origin,
    fullName: namedModelText({ origin, name: modelName }),
  }
}

/** Resolves a display name for an effort level on an encoded Model API model choice. */
export function resolveProviderChoiceEffortLabel(
  agentId: AgentId,
  modelValue: string | null | undefined,
  effortValue: string | null | undefined,
  providers: readonly ModelProvider[],
): string | null {
  if (!effortValue || !modelValue) return null
  const decoded = decodeProviderModelChoice(modelValue)
  if (!decoded) return null
  const provider = providers.find((p) => p.id === decoded.providerId)
  const modelMeta = provider?.models.find((m) => m.id === decoded.modelId) ?? {
    id: decoded.modelId,
  }
  const harnessId = harnessOf(agentId)
  const levels = providerStartLevels(
    harnessId,
    { providerId: decoded.providerId, model: decoded.modelId },
    provider,
    undefined,
  )
  const opt = buildProviderEffortOption(harnessId, modelMeta, effortValue, levels)
  return opt?.choices?.find((c) => c.value === effortValue)?.name ?? effortValue
}

/**
 * Updates an agent's option map after choosing `(agentId, model)` in `AgentMenu`:
 * works even when `entry` is uncached (using `'model'` and the harness's provider effort id),
 * and preserves encoded Model API choices plus their effort without clamping to official lists.
 */
export function applyMenuModelChoice(
  entry: AgentOptions | undefined,
  agentId: AgentId,
  seed: OptionValues,
  model: string | null,
): OptionValues {
  const modelOpt = entry?.config.find((o) => o.category === 'model')
  const modelId = modelOpt?.id ?? 'model'
  const next: OptionValues = { ...seed }
  if (model === null) {
    delete next[modelId]
    if (modelId !== 'model') delete next.model
  } else {
    next[modelId] = model
    if (modelId !== 'model') delete next.model
  }
  if (!entry) return next
  const decoded = model !== null ? decodeProviderModelChoice(model) : null
  if (!decoded) return startValues(entry, next)
  const settled = startValues(entry, next)
  settled[modelId] = model!
  const effortId = providerEffortOptionId(harnessOf(agentId))
  if (effortId && typeof next[effortId] === 'string') {
    settled[effortId] = next[effortId]
  }
  return settled
}

export interface MenuAgent {
  agentId: AgentId
  name: string
  /** The model option the session starts with; null when the agent's options are unknown. */
  model: ConfigOption | null
  /** The models the user pinned for it and used last. */
  kept?: KeptModels
  /** Where each of its models comes from. */
  origins?: ReadonlyMap<string, ListedOrigin>
  /** Whether it can be chosen: see `canStart`. */
  choosable: boolean
}

export type MenuGroup = {
  agentId: AgentId
  /** Item keys, in the agent's order. */
  items: string[]
}

/** Whether the query starts one of the name's words, so "co" finds Codex and Claude Code. */
function namedBy(name: string, query: string): boolean {
  const q = query.toLocaleLowerCase()
  const lower = name.toLocaleLowerCase()
  return lower.startsWith(q) || lower.split(/[\s/_-]+/).some((word) => word.startsWith(q))
}

/**
 * What the agent menu lists. Without a query, the shown agent's main models, then the More models
 * row, then the rest while `expanded` names it, by provider and family. With one, the matching
 * models of every agent, each agent's under its name; a query that starts a word of the agent's
 * name keeps all its models, and an agent with unknown models is kept by its name alone.
 */
export function menuGroups(
  agents: readonly MenuAgent[],
  shown: AgentId | null,
  query: string,
  contains: (text: string, query: string) => boolean,
  expanded: AgentId | null = null,
  extraCount = 0,
): MenuGroup[] {
  const q = query.trim()
  const groups: MenuGroup[] = []
  for (const agent of agents) {
    if (!q && agent.agentId !== shown) continue
    if (!agent.choosable) {
      if (!q) groups.push({ agentId: agent.agentId, items: [] })
      continue
    }
    const byName = !!q && namedBy(agent.name, q)
    if (!agent.model?.choices?.length) {
      if (!q || byName)
        groups.push({ agentId: agent.agentId, items: [itemKey(agent.agentId, null)] })
      continue
    }
    const lists = agentLists(agent)!
    if (!q) {
      const keys = (list: readonly ModelRead[]) => list.map((r) => itemKey(agent.agentId, r.value))
      const official = officialAgentLists(agent)
      const providerReads = lists.all.filter((r) => decodeProviderModelChoice(r.value) !== null)
      const items: string[] = []
      if (official) {
        const orderedMore = moreInOrder(official.more)
        const promoted = shouldFillModelPickerList({ hasFavorites: official.hasFavorites })
          ? Math.min(Math.max(0, extraCount), orderedMore.length)
          : 0
        const visibleMain =
          promoted > 0 ? [...official.main, ...orderedMore.slice(0, promoted)] : official.main
        const remainingMore = promoted > 0 ? orderedMore.slice(promoted) : orderedMore
        items.push(...keys(visibleMain))
        if (remainingMore.length > 0) items.push(moreKey(agent.agentId))
        if (expanded === agent.agentId && remainingMore.length > 0) {
          items.push(...keys(remainingMore))
        }
      }
      if (providerReads.length > 0) items.push(...keys(providerReads))
      groups.push({ agentId: agent.agentId, items })
      continue
    }
    const items = lists.all
      .filter(({ choice: c }) => {
        if (byName) return true
        const decoded = decodeProviderModelChoice(c.value)
        const searchableId = decoded ? decoded.modelId : c.value
        return contains(
          `${c.name} ${searchableId} ${c.modelId ?? ''} ${c.description ?? ''} ${c.group ?? ''}`,
          q,
        )
      })
      .map((r) => itemKey(agent.agentId, r.value))
    if (items.length > 0) groups.push({ agentId: agent.agentId, items })
  }
  return groups
}

/**
 * The agents New session can start, the installed first, each group in catalog order with each
 * harness's default agent first. Hidden default agents stay out, and the harnesses still to
 * install are installed in Settings > Harnesses, so the menu leaves them out too. With
 * `updates`, an agent whose own program needs updating is listed as well, to offer the update.
 */
export function menuAgents(statuses: AgentStatus[], updates = false): AgentStatus[] {
  const listed = statuses.filter((s) => (updates ? listable(s) : canStart(s)) && !s.hidden)
  return [...listed.filter(listedInstalled), ...listed.filter((s) => !listedInstalled(s))]
}
