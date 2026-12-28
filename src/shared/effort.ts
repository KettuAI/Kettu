// The effort a session keeps when its model changes: the same level when the new model offers it,
// else the nearest lower one it offers, else none, so the new model's own default applies.

import { isConfigValue, type ConfigOption } from './thread'

// The levels agents name alike, from least to most.
const EFFORT_ORDER: readonly string[] = [
  'none',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
]

const LOW_EFFORT_RANK = EFFORT_ORDER.indexOf('low')
const MEDIUM_EFFORT_RANK = EFFORT_ORDER.indexOf('medium')
const DEFAULT_EFFORT_VALUE = 'default'

/**
 * Comparable rank for a standard effort level (`none`/`off` = 0 up to `persistent`), or -1 when
 * `level` is not a ranked effort tier.
 */
export function effortRank(level: string | null | undefined): number {
  if (typeof level !== 'string') return -1
  const normalized = level.trim().toLowerCase()
  if (normalized === 'off') return 0
  return EFFORT_ORDER.indexOf(normalized)
}

/**
 * The level of `offered` that `wanted` carries to: itself, or the highest offered level below it.
 * Null when there is none, or `wanted` is not a level Kettu can rank.
 */
export function carriedEffort(offered: readonly string[], wanted: string): string | null {
  if (offered.includes(wanted)) return wanted
  // `none` and `off` both mean disabled reasoning across harnesses (e.g. Codex `none` vs DSH `off`).
  if (wanted === 'none' && offered.includes('off')) return 'off'
  if (wanted === 'off' && offered.includes('none')) return 'none'
  const rank = EFFORT_ORDER.indexOf(wanted)
  if (rank < 0) return null
  let best: string | null = null
  let bestRank = -1
  for (const level of offered) {
    const at = EFFORT_ORDER.indexOf(level)
    if (at >= 0 && at < rank && at > bestRank) {
      best = level
      bestRank = at
    }
  }
  return best
}

/** `carriedEffort` on a model's level option; null for a model that offers none. */
export function carriedLevel(level: ConfigOption | undefined, wanted: string): string | null {
  const offered = level?.type === 'select' ? (level.choices ?? []).map((c) => c.value) : []
  return carriedEffort(offered, wanted)
}

function sameSelectChoiceValues(a: ConfigOption, b: ConfigOption): boolean {
  if (a.type !== 'select' || b.type !== 'select') return false
  const ac = a.choices ?? []
  const bc = b.choices ?? []
  if (ac.length !== bc.length) return false
  for (let i = 0; i < ac.length; i++) {
    if (ac[i]!.value !== bc[i]!.value) return false
  }
  return true
}

/**
 * Clamps any `thought_level` select option whose active value is not among its offered choices to
 * the nearest supported lower effort level (or the first offered choice when unranked).
 */
export function clampConfigThoughtLevel(config: readonly ConfigOption[]): {
  config: ConfigOption[]
  clamped: { id: string; value: string } | null
} {
  let clamped: { id: string; value: string } | null = null
  const next = config.map((option) => {
    if (
      option.category !== 'thought_level' ||
      option.type !== 'select' ||
      typeof option.value !== 'string' ||
      !option.choices ||
      option.choices.length === 0 ||
      isConfigValue(option, option.value)
    ) {
      return option
    }
    const target = carriedLevel(option, option.value) ?? option.choices[0]!.value
    clamped = { id: option.id, value: target }
    return { ...option, value: target }
  })
  return { config: clamped ? next : [...config], clamped }
}

/**
 * Canonical key for `rememberedEfforts`: resolves mutable model aliases (such as Claude Code's
 * `opus` or `default`) to the concrete model id they currently point to whenever unambiguous, so
 * retargeting an alias to a newer version never transfers an older model's preference.
 */
export function rememberedEffortModelKey(
  modelValue: string,
  modelOption?: Pick<ConfigOption, 'choices'> | null,
): string {
  const choices = modelOption?.choices
  if (!choices || choices.length === 0) return modelValue
  const choice = choices.find((item) => item.value === modelValue)
  const rowValue = choice?.shownAs ?? modelValue
  const rowChoice = choices.find((item) => item.value === rowValue)
  const candidateModelId = choice?.modelId ?? rowChoice?.modelId
  if (typeof candidateModelId === 'string' && candidateModelId.length > 0) {
    const ambiguous = choices.some(
      (item) => item.modelId === candidateModelId && (item.shownAs ?? item.value) !== rowValue,
    )
    if (!ambiguous) return candidateModelId
  }
  const siblings = choices.filter(
    (item) => item.shownAs === rowValue && item.value.toLowerCase() !== DEFAULT_EFFORT_VALUE,
  )
  if (siblings.length === 1) {
    const concrete = siblings[0]!
    return concrete.modelId && concrete.modelId.length > 0 ? concrete.modelId : concrete.value
  }
  return rowValue
}

/**
 * Migrates legacy alias keys (such as `opus` or `default`) in `rememberedEfforts` to the concrete
 * model id they pointed to under `oldConfig` before `oldConfig` is replaced by a refreshed list.
 * Only migrates unambiguous keys when the concrete key has no saved value yet, removing the old
 * alias key once migrated and leaving ambiguous keys unchanged.
 */
export function migrateRememberedEffortAliases(
  rememberedEfforts: Readonly<Record<string, string>> | undefined,
  oldConfig: readonly ConfigOption[] | undefined,
): Record<string, string> | undefined {
  if (!rememberedEfforts) return undefined
  const modelOption = oldConfig?.find((o) => o.category === 'model' && o.type === 'select')
  const choices = modelOption?.choices
  if (!choices || choices.length === 0) return { ...rememberedEfforts }
  const out: Record<string, string> = { ...rememberedEfforts }
  for (const [key, value] of Object.entries(rememberedEfforts)) {
    if (!choices.some((item) => item.value === key)) continue
    const concrete = rememberedEffortModelKey(key, modelOption)
    if (concrete === key || concrete in out) continue
    out[concrete] = value
    delete out[key]
  }
  return out
}

/**
 * Looks up the user's last manually chosen effort for `modelValue` from `rememberedEfforts`,
 * resolving aliases to their concrete model key when `modelOption` is given.
 */
export function rememberedEffortForModel(
  rememberedEfforts: Readonly<Record<string, string>> | undefined,
  modelValue: string | null | undefined,
  modelOption?: Pick<ConfigOption, 'choices'> | null,
): string | undefined {
  if (!rememberedEfforts || typeof modelValue !== 'string' || modelValue.length === 0) {
    return undefined
  }
  const key = rememberedEffortModelKey(modelValue, modelOption)
  const byKey = rememberedEfforts[key]
  if (typeof byKey === 'string' && byKey.length > 0) return byKey
  const direct = rememberedEfforts[modelValue]
  if (typeof direct === 'string' && direct.length > 0) return direct
  const choices = modelOption?.choices
  if (!choices) return undefined
  const defaultAlias = choices.find(
    (item) => item.shownAs === modelValue && item.value.toLowerCase() === DEFAULT_EFFORT_VALUE,
  )
  if (defaultAlias) {
    const byDefault = rememberedEfforts[defaultAlias.value]
    if (typeof byDefault === 'string' && byDefault.length > 0) return byDefault
  }
  return undefined
}

/**
 * Returns the saved effort if `levelOption` currently offers it verbatim; otherwise returns `null`
 * so callers fall back to the model's own default without clamping down or deleting the saved value.
 */
export function supportedRememberedEffort(
  levelOption: ConfigOption | undefined,
  savedEffort: string | undefined,
): string | null {
  if (
    !levelOption ||
    levelOption.category !== 'thought_level' ||
    levelOption.type !== 'select' ||
    typeof savedEffort !== 'string' ||
    savedEffort.length === 0
  ) {
    return null
  }
  return isConfigValue(levelOption, savedEffort) ? savedEffort : null
}

function defaultEffortValueFor(
  target: ConfigOption,
  known: ConfigOption | undefined,
  prevValue: string | null,
  modelChanged: boolean,
): string {
  const knownDefault =
    known && typeof known.value === 'string' && isConfigValue(target, known.value)
      ? known.value
      : null
  const targetDefault =
    typeof target.value === 'string' && isConfigValue(target, target.value) ? target.value : null
  if (target === known) return targetDefault ?? target.choices![0]!.value
  // When switching models on an agent that leaves the previous model's effort value untouched,
  // prefer the cached default for the target model over the carried-over value.
  if (
    knownDefault !== null &&
    (targetDefault === null || (modelChanged && targetDefault === prevValue))
  ) {
    return knownDefault
  }
  return targetDefault ?? knownDefault ?? target.choices![0]!.value
}

/**
 * Reconciles a session's `thought_level` option after switching to `targetModel`:
 * - When `preferKnown` is true (pending/offline switches) or upstream returned the exact same
 *   effort choices as `previousConfig` on a different model (or omitted `thought_level`), applies
 *   the target model's cached `knownLevels[targetModel]` / `noLevels` and carries/clamps the
 *   active effort to a value supported by the target model.
 * - When `rememberedEffort` is given (and no explicit `pickedEffort` overrides it), restores the
 *   saved effort verbatim if supported, or falls back to the target model's default without
 *   clamping down.
 * - Always clamps any `thought_level` select option whose value is outside its offered choices.
 */
export function reconcileThoughtLevelForModelSwitch(input: {
  config: readonly ConfigOption[]
  targetModel: string
  previousConfig?: readonly ConfigOption[]
  knownLevels?: Readonly<Record<string, ConfigOption>>
  noLevels?: readonly string[]
  preferKnown?: boolean
  /** When true, keep an upstream-reported `thought_level` option's choices over cached `knownLevels`. */
  trustUpstreamChoices?: boolean
  pickedEffort?: string | null
  rememberedEffort?: string
}): {
  config: ConfigOption[]
  effortSync: { id: string; value: string } | null
} {
  const {
    config,
    targetModel,
    previousConfig,
    knownLevels,
    noLevels,
    preferKnown = false,
    trustUpstreamChoices = false,
    pickedEffort = null,
    rememberedEffort,
  } = input
  const currentThought = config.find(
    (option) => option.category === 'thought_level' && option.type === 'select',
  )
  const prevModel = previousConfig?.find((option) => option.category === 'model')?.value
  const prevThought = previousConfig?.find(
    (option) => option.category === 'thought_level' && option.type === 'select',
  )
  const modelChanged = typeof prevModel === 'string' && prevModel !== targetModel
  const known = knownLevels?.[targetModel]
  const noLevel = modelHasNoLevels(noLevels, targetModel)
  const upstreamUnchanged =
    currentThought !== undefined &&
    prevThought !== undefined &&
    sameSelectChoiceValues(currentThought, prevThought)

  const shouldApplyKnown =
    preferKnown ||
    (modelChanged && (currentThought === undefined || (!trustUpstreamChoices && upstreamUnchanged)))

  const upstreamValue = typeof currentThought?.value === 'string' ? currentThought.value : null
  const prevValue = typeof prevThought?.value === 'string' ? prevThought.value : null
  const wantedEffort = pickedEffort ?? upstreamValue ?? prevValue

  if (shouldApplyKnown && noLevel) {
    return {
      config: config.filter((option) => option.category !== 'thought_level'),
      effortSync: null,
    }
  }

  if (
    shouldApplyKnown &&
    known &&
    known.type === 'select' &&
    known.choices &&
    known.choices.length > 0 &&
    (preferKnown || currentThought === undefined || !sameSelectChoiceValues(currentThought, known))
  ) {
    const resolvedValue =
      pickedEffort !== null
        ? (carriedLevel(known, pickedEffort) ??
          defaultEffortValueFor(known, known, prevValue, modelChanged))
        : rememberedEffort !== undefined
          ? (supportedRememberedEffort(known, rememberedEffort) ??
            defaultEffortValueFor(known, known, prevValue, modelChanged))
          : ((wantedEffort ? carriedLevel(known, wantedEffort) : null) ??
            defaultEffortValueFor(known, known, prevValue, modelChanged))
    const nextOption: ConfigOption = { ...known, value: resolvedValue }
    const nextConfig =
      currentThought !== undefined
        ? config.map((option) => (option === currentThought ? nextOption : option))
        : (() => {
            const out = [...config]
            const modelIdx = out.findIndex((option) => option.category === 'model')
            out.splice(modelIdx >= 0 ? modelIdx + 1 : out.length, 0, nextOption)
            return out
          })()
    const knownDefault = typeof known.value === 'string' ? known.value : null
    const needsSyncWhenOmitted =
      (knownDefault !== null && resolvedValue !== knownDefault) ||
      (prevValue !== null && resolvedValue !== prevValue)
    const effortSync =
      upstreamValue !== null
        ? resolvedValue !== upstreamValue
          ? { id: nextOption.id, value: resolvedValue }
          : null
        : needsSyncWhenOmitted
          ? { id: nextOption.id, value: resolvedValue }
          : null
    return { config: nextConfig, effortSync }
  }

  if (
    pickedEffort &&
    currentThought &&
    currentThought.choices &&
    currentThought.choices.length > 0
  ) {
    const resolvedValue =
      carriedLevel(currentThought, pickedEffort) ??
      defaultEffortValueFor(currentThought, known, prevValue, modelChanged)
    const nextConfig = config.map((option) =>
      option === currentThought ? { ...option, value: resolvedValue } : option,
    )
    const effortSync =
      upstreamValue !== null && resolvedValue !== upstreamValue
        ? { id: currentThought.id, value: resolvedValue }
        : null
    return { config: nextConfig, effortSync }
  }

  if (
    rememberedEffort !== undefined &&
    currentThought &&
    currentThought.choices &&
    currentThought.choices.length > 0
  ) {
    const resolvedValue =
      supportedRememberedEffort(currentThought, rememberedEffort) ??
      defaultEffortValueFor(currentThought, known, prevValue, modelChanged)
    const nextConfig = config.map((option) =>
      option === currentThought ? { ...option, value: resolvedValue } : option,
    )
    const effortSync =
      upstreamValue !== null && resolvedValue !== upstreamValue
        ? { id: currentThought.id, value: resolvedValue }
        : null
    return { config: nextConfig, effortSync }
  }

  const { config: clampedConfig, clamped } = clampConfigThoughtLevel(config)
  return { config: clampedConfig, effortSync: clamped }
}

/**
 * The lowest effort level of `offered` that Kettu can rank (`none` through `persistent`), or null when
 * none of `offered` is ranked.
 */
export function lowestEffort(offered: readonly string[]): string | null {
  let best: string | null = null
  let bestRank = Infinity
  for (const level of offered) {
    const rank = EFFORT_ORDER.indexOf(level)
    if (rank >= 0 && rank < bestRank) {
      best = level
      bestRank = rank
    }
  }
  return best
}

/**
 * The target effort level to switch to when minimizing reasoning effort on a lightweight fork, or
 * null when `current` is already at or below every safer offered level.
 */
export function loweredEffort(offered: readonly string[], current: string | null): string | null {
  const best = lowestEffort(offered)
  const bestRank = best !== null ? EFFORT_ORDER.indexOf(best) : -1
  if (current === null) return best
  const currentRank = EFFORT_ORDER.indexOf(current)
  if (currentRank >= 0) {
    if (best !== null && bestRank < currentRank) {
      // When every ranked variant is `high` or above and `'default'` is offered (e.g. OpenCode),
      // drop the variant back to `'default'` instead of keeping `'high'`.
      if (bestRank > MEDIUM_EFFORT_RANK && offered.includes(DEFAULT_EFFORT_VALUE)) {
        return DEFAULT_EFFORT_VALUE
      }
      return best
    }
    if (currentRank > MEDIUM_EFFORT_RANK && offered.includes(DEFAULT_EFFORT_VALUE)) {
      return DEFAULT_EFFORT_VALUE
    }
    return null
  }
  // Unranked `current` (such as OpenCode's `'default'`): only move down to an explicit low or
  // minimal/off/none tier so `'default'` is never upgraded to `'medium'`/`'high'`/`'max'`.
  if (best !== null && bestRank <= LOW_EFFORT_RANK && best !== current) {
    return best
  }
  return null
}

/** `loweredEffort` on a session's `thought_level` option; null when no safer lower level applies. */
export function loweredLevel(level: ConfigOption | undefined): string | null {
  if (level?.type !== 'select') return null
  const offered = (level.choices ?? []).map((c) => c.value)
  const current = typeof level.value === 'string' ? level.value : null
  return loweredEffort(offered, current)
}

/** 判断指定模型是否已被观测为不提供 `thought_level` 选项。 */
export function modelHasNoLevels(
  noLevels: readonly string[] | undefined,
  model: string | null | undefined,
): boolean {
  return typeof model === 'string' && !!noLevels?.includes(model)
}

const NAMED_EFFORT_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** A level the interface has a name for in its language. */
export type NamedEffortLevel = (typeof NAMED_EFFORT_LEVELS)[number]

/** The level a value or an agent's name stands for, or null when only the agent can name it. */
export function namedEffortLevel(text: string | null | undefined): NamedEffortLevel | null {
  const id = text?.trim().toLowerCase()
  return NAMED_EFFORT_LEVELS.find((known) => known === id) ?? null
}

const FAST_MODE_ID = /(?:^|[^a-z])fast(?:[_-]?mode)?$/i

/** Whether an option is the agent's fast mode, and not, say, the choice of a fast model. */
export function isFastModeOption(option: Pick<ConfigOption, 'id' | 'category'>): boolean {
  return (
    option.category !== 'model' &&
    option.category !== 'thought_level' &&
    FAST_MODE_ID.test(option.id)
  )
}

const KNOWN_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: 'None',
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Xhigh',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent',
}

const THINKING_COLON_PREFIX = /^thinking\s*:\s*(.+)$/i
const THINKING_SPACE_PREFIX = /^thinking\s+(.+)$/i
const THINKING_HEADING = /^thinking(?:\s+(?:level|effort))?$/i
const STRIPPABLE_THINKING_SUFFIXES: ReadonlySet<string> = new Set([
  'off',
  'on',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'extra high',
  'max',
  'ultra',
  'persistent',
  'default',
])

/**
 * Removes a redundant leading option heading or "Thinking" prefix from an effort choice label
 * (such as Pi's `"Thinking: high"` or Kimi Code's `"Thinking High"` / `"Thinking Max"`), leaving
 * standalone or descriptive names untouched.
 */
export function stripEffortPrefix(name: string, heading?: string | null): string {
  const trimmed = name.trim()
  if (!trimmed) return ''
  const cleanHeading = heading?.trim()
  if (cleanHeading) {
    const escaped = cleanHeading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const colonMatch = new RegExp(`^${escaped}\\s*:\\s*(.+)$`, 'i').exec(trimmed)
    if (colonMatch?.[1]?.trim()) return colonMatch[1].trim()
    const spaceMatch = new RegExp(`^${escaped}\\s+(.+)$`, 'i').exec(trimmed)
    if (spaceMatch?.[1]?.trim() && THINKING_HEADING.test(cleanHeading)) {
      return spaceMatch[1].trim()
    }
  }
  const colon = THINKING_COLON_PREFIX.exec(trimmed)
  if (colon?.[1]?.trim()) return colon[1].trim()
  const space = THINKING_SPACE_PREFIX.exec(trimmed)
  const rest = space?.[1]?.trim()
  if (rest && STRIPPABLE_THINKING_SUFFIXES.has(rest.toLowerCase())) {
    return rest
  }
  return trimmed
}

/**
 * Normalizes redundant heading / "Thinking" prefixes on `thought_level` select choice labels
 * (e.g. Kimi Code's `"Thinking High"` -> `"High"`, Pi's `"Thinking: low"` -> `"Low"`) so
 * agent-reported options and synthesized provider options use consistent tier names. Returns
 * `option` unchanged by reference when no choice label changes.
 */
export function normalizeEffortOption<T extends ConfigOption>(option: T): T {
  if (option.category !== 'thought_level' || option.type !== 'select' || !option.choices?.length) {
    return option
  }
  let changed = false
  const choices = option.choices.map((choice) => {
    const stripped = stripEffortPrefix(choice.name, option.name)
    if (!stripped || stripped === choice.name) return choice
    const known = KNOWN_EFFORT_LABELS[stripped.toLowerCase()]
    const nextName = known ?? `${stripped[0]!.toUpperCase()}${stripped.slice(1)}`
    if (nextName === choice.name) return choice
    changed = true
    return { ...choice, name: nextName }
  })
  return changed ? { ...option, choices } : option
}

/**
 * Extracts the confirmed concrete reasoning effort value from a session's agent-reported config
 * options, or returns `null` when the model does not offer `thought_level` or uses a bare
 * `'default'` placeholder without a concrete active tier.
 */
export function effectiveEffortOf(config: readonly ConfigOption[]): string | null {
  const option = config.find((o) => o.category === 'thought_level' && o.type === 'select')
  if (!option || typeof option.value !== 'string') return null
  if (option.choices && option.choices.length === 0) return null
  const value = option.value.trim()
  if (value === '' || /^default$/i.test(value)) return null
  return value
}

/** Formats a confirmed reasoning effort value into a compact display label (e.g. `High`, `Xhigh`, `Max`). */
export function formatEffortLabel(
  effort: string | null | undefined,
  option?: Pick<ConfigOption, 'name' | 'choices'> | null,
): string | null {
  if (typeof effort !== 'string') return null
  const raw = effort.trim()
  if (raw === '' || /^default$/i.test(raw)) return null
  const known = KNOWN_EFFORT_LABELS[raw.toLowerCase()]
  if (known) return known
  const choiceName = option?.choices?.find((choice) => choice.value === raw)?.name?.trim()
  if (choiceName) {
    const stripped = stripEffortPrefix(choiceName, option?.name)
    if (stripped !== '') {
      const strippedKnown = KNOWN_EFFORT_LABELS[stripped.toLowerCase()]
      return strippedKnown ?? `${stripped[0]!.toUpperCase()}${stripped.slice(1)}`
    }
  }
  const bare = stripEffortPrefix(raw, option?.name)
  const bareKnown = KNOWN_EFFORT_LABELS[bare.toLowerCase()]
  if (bareKnown) return bareKnown
  return `${bare[0]!.toUpperCase()}${bare.slice(1)}`
}

/** Whether `config` contains at least one real agent-reported option (not only Kettu synthetic toggles). */
function hasConfirmedAgentConfig(config: readonly ConfigOption[] | undefined): boolean {
  if (!config || config.length === 0) return false
  return config.some(
    (option) =>
      option.category === 'model' ||
      option.category === 'thought_level' ||
      option.category === 'mode' ||
      option.category === 'model_config',
  )
}

/**
 * Resolves the compact confirmed reasoning effort label to show on delegate/task cards.
 * Prefers live confirmed session config when loaded (returning `null` immediately for models
 * without `thought_level`), otherwise falls back to the target host's confirmed `summaryEffort`.
 * Never guesses from requested parameters or parent session defaults.
 */
export function resolveSessionEffectiveEffortLabel(input: {
  summaryEffort?: string | null
  config?: readonly ConfigOption[]
}): string | null {
  if (hasConfirmedAgentConfig(input.config)) {
    const option = input.config!.find((o) => o.category === 'thought_level' && o.type === 'select')
    return formatEffortLabel(effectiveEffortOf(input.config!), option)
  }
  return formatEffortLabel(input.summaryEffort)
}

/** Applies a supported per-model remembered effort to `option` without clamping down. */
export function applyRememberedEffort<T extends ConfigOption>(
  option: T | undefined,
  remembered: Readonly<Record<string, string>> | undefined,
  modelKey: string,
  modelOption?: ConfigOption,
): T | undefined {
  if (!option || !remembered) return option
  const saved = rememberedEffortForModel(remembered, modelKey, modelOption)
  const restored = supportedRememberedEffort(option, saved)
  return restored !== null && restored !== option.value ? { ...option, value: restored } : option
}
