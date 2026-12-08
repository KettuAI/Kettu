// A Claude Code session's options: its permission mode, model, effort and fast mode, with the ids
// and values the ACP adapter gave them, so the values a thread stored still apply.

import { canonicalClaudeModel } from '@shared/agents'
import type { ConfigOption } from '@shared/thread'
import { t } from '../i18n'
import type { ModelInfo, PermissionMode } from './sdk'

export const OPTION_IDS = {
  mode: 'mode',
  model: 'model',
  effort: 'effort',
  fast: 'fast',
  ultracode: '__ultracode',
} as const

export const DEFAULT_MODEL = 'default'
export const DEFAULT_EFFORT = 'default'

const MODES = [
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypassPermissions',
] as const satisfies readonly PermissionMode[]

type KnownMode = (typeof MODES)[number]

function known(mode: string): mode is KnownMode {
  return (MODES as readonly string[]).includes(mode)
}

/** The mode's name in the host's language, or in English where `translate` is `tEnglish`. */
export function modeName(mode: string, translate: typeof t = t): string {
  return known(mode) ? translate(`claude.mode.${mode}.name`) : mode
}

/** What a mode does, as the mode menu says it. */
export function modeDescription(mode: string, translate: typeof t = t): string | undefined {
  return known(mode) ? translate(`claude.mode.${mode}.description`) : undefined
}

/**
 * Whether Claude Code accepts `--allow-dangerously-skip-permissions` in `env`: always for non-root
 * processes, and for root only when `IS_SANDBOX=1` is set (matching Claude Code CLI's root check).
 */
export function allowsBypassPermissions(
  env: Readonly<Record<string, string | undefined>> = process.env,
  uid: number | undefined = process.getuid?.(),
): boolean {
  return uid !== 0 || env.IS_SANDBOX === '1'
}

/** The modes a session offers; bypass only where Claude Code allows it. */
export function availableModes(allowBypass: boolean): PermissionMode[] {
  return MODES.filter((id) => allowBypass || id !== 'bypassPermissions')
}

/** The permission mode resolved from Claude Code's settings values, falling back to `default`. */
export function defaultModeFromSettings(
  values: Record<string, unknown>,
  allowBypass: boolean = allowsBypassPermissions(),
): PermissionMode {
  const modes = availableModes(allowBypass)
  const permissions = (values.permissions ?? {}) as { defaultMode?: unknown }
  const wanted = typeof permissions.defaultMode === 'string' ? permissions.defaultMode : 'default'
  return modes.includes(wanted as PermissionMode) ? (wanted as PermissionMode) : 'default'
}

export interface SessionChoices {
  mode: string
  model: string
  effort: string
  fast: boolean
  ultracode: boolean | 'default'
}

/** Kettu's ultracode switch; `default` inherits the value Claude Code resolves. */
export function ultracodeOption(
  value: boolean | 'default' = 'default',
  defaultValue: boolean | null = null,
): ConfigOption {
  return {
    id: OPTION_IDS.ultracode,
    name: 'Ultracode',
    description: t('session.ultracodeDescription'),
    category: 'other',
    type: 'boolean',
    value,
    defaultValue,
    indicator: true,
    idleOnly: true,
  }
}

function titleCase(level: string): string {
  return level
    .split(/[_-]/)
    .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join(' ')
}

/** The model a value names, the default model's entry for `default`. */
export function modelInfo(models: readonly ModelInfo[], value: string): ModelInfo | undefined {
  return models.find((model) => model.value === value)
}

/** Where a session at its default effort takes the level from, before the model's own default. */
export interface InheritedEffort {
  /** `CLAUDE_CODE_EFFORT_LEVEL`. */
  env?: string
  /** The settings' `modelSettings`, whose entries may save a level per model. */
  modelSettings?: unknown
}

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max']

// Claude Code's documented default effort per model (code.claude.com/docs/en/model-config).
const MODEL_DEFAULT_EFFORT: [pattern: RegExp, level: string][] = [
  [/(opus|sonnet|haiku)-5-5/, 'medium'],
  [/opus-4-7/, 'xhigh'],
]
const DOCUMENTED_DEFAULT_EFFORT = 'high'

function savedEffort(modelSettings: unknown, model: ModelInfo): string | undefined {
  if (!modelSettings || typeof modelSettings !== 'object') return undefined
  const wanted = new Set(
    [model.value, model.resolvedModel ?? model.value].map(canonicalClaudeModel),
  )
  for (const [key, entry] of Object.entries(modelSettings)) {
    if (!wanted.has(canonicalClaudeModel(key)) || !entry || typeof entry !== 'object') continue
    const level = (entry as { effortLevel?: unknown }).effortLevel
    if (typeof level === 'string') return level
  }
  return undefined
}

/**
 * The level a session that picked none runs at, as Claude Code resolves it: the environment, then
 * the level saved for the model, then the model's documented default, run as the highest level
 * the model offers at or below it.
 */
export function effortInEffect(
  model: ModelInfo,
  levels: readonly string[],
  inherited: InheritedEffort,
): string {
  const resolved = canonicalClaudeModel(model.resolvedModel ?? model.value)
  const wanted =
    [inherited.env, savedEffort(inherited.modelSettings, model)].find(
      (level) => level !== undefined && EFFORT_ORDER.includes(level),
    ) ??
    MODEL_DEFAULT_EFFORT.find(([pattern]) => pattern.test(resolved))?.[1] ??
    DOCUMENTED_DEFAULT_EFFORT
  if (levels.includes(wanted)) return wanted
  const rank = EFFORT_ORDER.indexOf(wanted)
  const below = levels.filter((level) => {
    const at = EFFORT_ORDER.indexOf(level)
    return at >= 0 && at <= rank
  })
  return below.at(-1) ?? levels[0]!
}

export function buildConfig(
  models: readonly ModelInfo[],
  choices: SessionChoices,
  modes: readonly string[],
  ultracodeDefault: boolean | null = null,
  inherited: InheritedEffort = {},
): ConfigOption[] {
  const options: ConfigOption[] = [
    {
      id: OPTION_IDS.mode,
      name: 'Mode',
      description: 'Session permission mode',
      category: 'mode',
      type: 'select',
      value: choices.mode,
      choices: MODES.filter((mode) => modes.includes(mode)).map((mode) => ({
        value: mode,
        name: modeName(mode),
        description: modeDescription(mode),
      })),
    },
  ]
  if (models.length > 0) {
    // Default, and a full id such as `claude-fable-5-2` that Claude Code lists beside its alias,
    // show as the alias, such as `opus` or `fable`, that resolves to the same model. Which models
    // are older is left to the menus, which compare versions within a family.
    const aliases = models.filter(
      (m) => m.value !== DEFAULT_MODEL && m.resolvedModel && m.resolvedModel !== m.value,
    )
    const aliasOf = (value: string) => aliases.find((a) => a.resolvedModel === value)
    const listed: NonNullable<ConfigOption['choices']> = models.map((model) => {
      const same =
        model.value === DEFAULT_MODEL
          ? aliases.find((a) => a.resolvedModel === model.resolvedModel)
          : aliasOf(model.value)
      const modelId =
        model.resolvedModel ?? (model.value === DEFAULT_MODEL ? undefined : model.value)
      return {
        value: model.value,
        name: model.displayName,
        ...(modelId ? { modelId } : {}),
        ...(model.description ? { description: model.description } : {}),
        ...(same ? { shownAs: same.value } : {}),
      }
    })
    // A model the settings name that the list leaves out still shows as the one in use.
    if (!listed.some((choice) => choice.value === choices.model)) {
      const same = aliasOf(choices.model)
      listed.push({
        value: choices.model,
        name: same?.displayName ?? choices.model,
        ...(choices.model !== DEFAULT_MODEL ? { modelId: choices.model } : {}),
        ...(same ? { shownAs: same.value } : {}),
      })
    }
    options.push({
      id: OPTION_IDS.model,
      name: 'Model',
      description: 'AI model to use',
      category: 'model',
      type: 'select',
      value: choices.model,
      choices: listed,
    })
  }
  const current = modelInfo(models, choices.model)
  const levels = current?.supportsEffort ? (current.supportedEffortLevels ?? []) : []
  if (current && levels.length > 0) {
    // A session at its default shows the level that default runs at; there is no Default level.
    options.push({
      id: OPTION_IDS.effort,
      name: 'Effort',
      description: 'Available effort levels for this model',
      category: 'thought_level',
      type: 'select',
      value: levels.includes(choices.effort)
        ? choices.effort
        : effortInEffect(current, levels, inherited),
      choices: levels.map((level) => ({ value: level, name: titleCase(level) })),
    })
  }
  if (current?.supportsFastMode) {
    options.push({
      id: OPTION_IDS.fast,
      name: 'Fast mode',
      description: t('session.fastDescription'),
      category: 'model_config',
      type: 'boolean',
      value: choices.fast,
    })
  }
  options.push(ultracodeOption(choices.ultracode, ultracodeDefault))
  return options
}

/** The settings' model, as the model option's value. */
export function settingsModel(models: readonly ModelInfo[], model: unknown): string {
  if (typeof model !== 'string' || model === '') return DEFAULT_MODEL
  return models.find((item) => item.value === model)?.value ?? model
}
