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

/**
 * Resolves a model string (alias, full model id, or dated/context-suffixed id) to a listed
 * `ModelInfo` entry:
 * 1. Exact or case-insensitive `value` match;
 * 2. Exact `resolvedModel` match;
 * 3. Canonical Claude model id match (matching context suffix when present, and matching
 *    versioned `displayName` on aliases when the CLI omits `resolvedModel`);
 * 4. Bare Claude alias (`fable`, `opus`, `sonnet`, `haiku`, etc.) to the newest listed concrete
 *    first-party model of the same family.
 */
export function resolveListedModel(
  models: readonly ModelInfo[],
  value: string,
  { allowDefault = false }: { allowDefault?: boolean } = {},
): ModelInfo | undefined {
  const trimmed = value.trim()
  if (!trimmed || models.length === 0) return undefined
  const exact = models.find((model) => model.value === trimmed)
  if (exact) return exact
  const lower = trimmed.toLowerCase()
  const byCase = models.find((model) => model.value.toLowerCase() === lower)
  if (byCase) return byCase
  if (lower === DEFAULT_MODEL) return undefined

  const eligible = allowDefault ? models : models.filter((model) => model.value !== DEFAULT_MODEL)
  const nonDefault = models.filter((model) => model.value !== DEFAULT_MODEL)

  const byResolved =
    nonDefault.find((model) => model.resolvedModel === trimmed) ??
    (allowDefault ? models.find((model) => model.resolvedModel === trimmed) : undefined)
  if (byResolved) return byResolved

  const target = canonicalClaudeModel(trimmed)
  const suffix = contextSuffixOf(trimmed)
  const targetVersion = claudeVersionedIdentity(trimmed)
  const matchesCanonical = (model: ModelInfo): boolean => {
    const candidate = model.resolvedModel ?? model.value
    if (canonicalClaudeModel(candidate) === target) return true
    if (targetVersion && aliasFamilyOf(model.value) === targetVersion.family) {
      const listedVersion = modelVersionedIdentity(model)
      if (
        listedVersion &&
        listedVersion.family === targetVersion.family &&
        listedVersion.major === targetVersion.major &&
        listedVersion.minor === targetVersion.minor
      ) {
        return true
      }
    }
    return false
  }
  const canonicalPool = nonDefault.filter(matchesCanonical)
  const canonicalMatches =
    canonicalPool.length > 0 ? canonicalPool : allowDefault ? eligible.filter(matchesCanonical) : []
  if (canonicalMatches.length > 0) {
    return (
      canonicalMatches.find(
        (model) => contextSuffixOf(model.resolvedModel ?? model.value) === suffix,
      ) ?? canonicalMatches[0]
    )
  }

  const aliasFamily = directAliasFamilyOf(trimmed)
  if (aliasFamily !== null) {
    const bareAliasMatches = nonDefault.filter(
      (model) => !model.value.includes('/') && directAliasFamilyOf(model.value) === aliasFamily,
    )
    if (bareAliasMatches.length > 0) {
      return (
        bareAliasMatches.find(
          (model) => contextSuffixOf(model.resolvedModel ?? model.value) === suffix,
        ) ?? bareAliasMatches[0]
      )
    }
    const familyMatches = nonDefault.filter((model) => {
      if (model.value.includes('/')) return false
      return modelVersionedIdentity(model)?.family === aliasFamily
    })
    if (familyMatches.length > 0) {
      const sameSuffix = familyMatches.filter(
        (model) => contextSuffixOf(model.resolvedModel ?? model.value) === suffix,
      )
      const candidates = sameSuffix.length > 0 ? sameSuffix : familyMatches
      let best = candidates[0]!
      let bestVersion = modelVersionedIdentity(best)
      for (const candidate of candidates.slice(1)) {
        const version = modelVersionedIdentity(candidate)
        if (compareClaudeVersions(version, bestVersion) > 0) {
          best = candidate
          bestVersion = version
        }
      }
      return best
    }
    if (allowDefault) {
      const def = models.find((model) => model.value === DEFAULT_MODEL)
      if (def && modelVersionedIdentity(def)?.family === aliasFamily) return def
    }
  }
  return undefined
}

/**
 * Resolves a requested Claude model alias or id against a `ConfigOption` select choice list
 * (e.g. `'fable'` <-> `'claude-fable-5-2'`), returning the target choice value or `null` when
 * unmatched or ambiguous across multiple slash-prefixed provider routes.
 */
export function resolveClaudeModelChoiceValue(
  choices: readonly NonNullable<ConfigOption['choices']>[number][],
  wanted: string,
): string | null {
  const trimmed = wanted.trim()
  if (!trimmed || choices.length === 0) return null
  const visible = choices.filter((choice) => !choice.shownAs)
  const pool = visible.length > 0 ? visible : choices
  const target = canonicalClaudeModel(trimmed)
  const suffix = contextSuffixOf(trimmed)
  const slashMatches = pool.filter(
    (choice) =>
      choice.value.includes('/') && canonicalClaudeModel(choice.modelId ?? choice.value) === target,
  )
  if (slashMatches.length > 1) return null
  if (slashMatches.length === 1) {
    const match = slashMatches[0]!
    if (!suffix || contextSuffixOf(match.modelId ?? match.value) === suffix) return match.value
  }
  const toModelInfo = (choice: NonNullable<ConfigOption['choices']>[number]): ModelInfo => ({
    value: choice.value,
    displayName: choice.name,
    description: choice.description ?? '',
    ...(choice.modelId ? { resolvedModel: choice.modelId } : {}),
  })
  const resolved =
    resolveListedModel(pool.map(toModelInfo), trimmed) ??
    (pool !== choices ? resolveListedModel(choices.map(toModelInfo), trimmed) : undefined)
  if (!resolved) return null
  const hit = choices.find((choice) => choice.value === resolved.value)
  if (hit?.shownAs && choices.some((choice) => choice.value === hit.shownAs)) return hit.shownAs
  return resolved.value
}

/**
 * The model a value names: exact `value` match first, else matching `resolvedModel`, canonical
 * Claude model id, or alias family (preferring a concrete entry over `default`).
 */
export function modelInfo(models: readonly ModelInfo[], value: string): ModelInfo | undefined {
  return resolveListedModel(models, value, { allowDefault: true })
}

/** Where a session at its default effort takes the level from, before the model's own default. */
export interface InheritedEffort {
  /** `CLAUDE_CODE_EFFORT_LEVEL`. */
  env?: string
  /** The settings' `modelSettings`, whose entries may save a level per model. */
  modelSettings?: unknown
}

const EFFORT_ORDER: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']
const ALL_CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const CLAUDE_4_6_EFFORT_LEVELS = ['low', 'medium', 'high', 'max'] as const
const FALLBACK_SUPPORTED_EFFORT_LEVELS = ['low', 'medium', 'high'] as const

const LEGACY_CLAUDE_3_RE =
  /(?:^|[^a-z0-9])claude-3(?:[.-]\d{1,2})?-(?:opus|sonnet|haiku)(?=$|[^a-z0-9])/
const VERSIONED_CLAUDE_MODEL_RE =
  /(?:^|[^a-z0-9])(fable|opus|sonnet|haiku)[\s_-]+(\d{1,2})(?:[.-](\d{1,2})(?=$|[^0-9]))?(?=$|[^0-9])/

// Claude Code's documented default effort per model (code.claude.com/docs/en/model-config).
const MODEL_DEFAULT_EFFORT: [pattern: RegExp, level: string][] = [
  [/(opus|sonnet|haiku)-5-5/, 'medium'],
  [/fable-5-2/, 'medium'],
  [/opus-4-7/, 'xhigh'],
]
const DOCUMENTED_DEFAULT_EFFORT = 'high'

type ClaudeFamily = 'fable' | 'opus' | 'sonnet' | 'haiku'

const CONTEXT_SUFFIX_RE = /\[[^\]]+\]$/

interface ClaudeVersionedIdentity {
  family: ClaudeFamily
  major: number
  minor: number
}

function contextSuffixOf(value: string): string {
  return CONTEXT_SUFFIX_RE.exec(value.trim())?.[0]?.toLowerCase() ?? ''
}

function claudeVersionedIdentity(
  text: string | undefined,
  restrictFamily?: ClaudeFamily,
): ClaudeVersionedIdentity | null {
  if (!text) return null
  const normalized = canonicalClaudeModel(text)
  if (LEGACY_CLAUDE_3_RE.test(normalized)) return null
  const match = VERSIONED_CLAUDE_MODEL_RE.exec(normalized)
  if (!match) return null
  const family = match[1] as ClaudeFamily
  if (restrictFamily && family !== restrictFamily) return null
  return {
    family,
    major: Number(match[2]),
    minor: match[3] !== undefined ? Number(match[3]) : 0,
  }
}

function modelVersionedIdentity(model: ClaudeModelDescriptor): ClaudeVersionedIdentity | null {
  const aliasFamily = aliasFamilyOf(model.value)
  return (
    claudeVersionedIdentity(model.resolvedModel) ??
    claudeVersionedIdentity(model.value) ??
    claudeVersionedIdentity(model.displayName, aliasFamily ?? undefined) ??
    (model.value === DEFAULT_MODEL || aliasFamily !== null
      ? claudeVersionedIdentity(model.description, aliasFamily ?? undefined)
      : null)
  )
}

function compareClaudeVersions(
  a: ClaudeVersionedIdentity | null,
  b: ClaudeVersionedIdentity | null,
): number {
  if (a && b) return a.major - b.major || a.minor - b.minor
  if (a) return 1
  if (b) return -1
  return 0
}

function sanitizeEffortLevels(levels: readonly string[] | undefined): string[] {
  if (!Array.isArray(levels) || levels.length === 0) return []
  const out: string[] = []
  for (const level of levels) {
    if (typeof level !== 'string') continue
    const trimmed = level.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function directAliasFamilyOf(value: string): ClaudeFamily | null {
  switch (canonicalClaudeModel(value)) {
    case 'fable':
      return 'fable'
    case 'opus':
      return 'opus'
    case 'sonnet':
      return 'sonnet'
    case 'haiku':
      return 'haiku'
    default:
      return null
  }
}

function aliasFamilyOf(value: string): ClaudeFamily | null {
  switch (canonicalClaudeModel(value)) {
    case 'fable':
      return 'fable'
    case 'opus':
    case 'best':
      return 'opus'
    case 'sonnet':
    case 'opusplan':
      return 'sonnet'
    case 'haiku':
      return 'haiku'
    default:
      return null
  }
}

/**
 * Resolves documented Claude Code effort levels from a versioned Claude model id or label
 * (`code.claude.com/docs/en/model-config`). Returns `null` when `text` does not name a versioned
 * Claude model, `[]` when it names a known version that does not support effort (e.g. Haiku 4.5,
 * Sonnet 4.5, Opus 4.5, Claude 3.x), or the supported level list otherwise.
 */
function documentedVersionedLevels(
  text: string | undefined,
  restrictFamily?: ClaudeFamily,
): string[] | null {
  if (!text) return null
  const normalized = canonicalClaudeModel(text)
  if (LEGACY_CLAUDE_3_RE.test(normalized)) return []
  const match = VERSIONED_CLAUDE_MODEL_RE.exec(normalized)
  if (!match) return null
  const family = match[1] as ClaudeFamily
  if (restrictFamily && family !== restrictFamily) return null
  const major = Number(match[2])
  const minor = match[3] !== undefined ? Number(match[3]) : 0
  switch (family) {
    case 'fable':
      return [...ALL_CLAUDE_EFFORT_LEVELS]
    case 'opus':
      if (major >= 5 || (major === 4 && minor >= 7)) return [...ALL_CLAUDE_EFFORT_LEVELS]
      if (major === 4 && minor === 6) return [...CLAUDE_4_6_EFFORT_LEVELS]
      return []
    case 'sonnet':
      if (major >= 5 || (major === 4 && minor >= 7)) return [...ALL_CLAUDE_EFFORT_LEVELS]
      if (major === 4 && minor === 6) return [...CLAUDE_4_6_EFFORT_LEVELS]
      return []
    case 'haiku':
      if (major >= 6 || (major === 5 && minor >= 5)) return [...ALL_CLAUDE_EFFORT_LEVELS]
      return []
  }
}

export interface ClaudeModelDescriptor {
  value: string
  resolvedModel?: string
  displayName?: string
  description?: string
  supportsEffort?: boolean
  supportedEffortLevels?: readonly string[]
}

/**
 * Fallback effort levels derived from `canonicalClaudeModel` and official Claude Code model docs
 * when the SDK/CLI omits `supportsEffort` / `supportedEffortLevels`.
 */
export function fallbackClaudeEffortLevels(model: ClaudeModelDescriptor): string[] {
  const fromResolved = documentedVersionedLevels(model.resolvedModel)
  if (fromResolved !== null) return fromResolved

  const fromValue = documentedVersionedLevels(model.value)
  if (fromValue !== null) return fromValue

  const fromDisplay = documentedVersionedLevels(model.displayName)
  if (fromDisplay !== null) return fromDisplay

  // Description often names the active model for `default` ("Opus 5.5 · ...") or an alias's own
  // version; guard non-default aliases by their own family so comparative copy cannot misfire.
  const aliasFamily = aliasFamilyOf(model.value)
  if (model.value === DEFAULT_MODEL || aliasFamily !== null) {
    const fromDescription = documentedVersionedLevels(model.description, aliasFamily ?? undefined)
    if (fromDescription !== null) return fromDescription
  }

  // Bare aliases without version metadata: `fable`, `opus`/`best`, and `sonnet`/`opusplan` point
  // to effort-capable models in Claude Code; bare `haiku` is left unsupported because it still
  // resolves to Haiku 4.5 (no effort) on Bedrock/Vertex/Foundry/AWS and older CLIs.
  if (aliasFamily === 'fable' || aliasFamily === 'opus' || aliasFamily === 'sonnet') {
    return [...ALL_CLAUDE_EFFORT_LEVELS]
  }
  if (model.supportsEffort === true) return [...FALLBACK_SUPPORTED_EFFORT_LEVELS]
  return []
}

/**
 * Whether `model` is explicitly known to be a Claude generation that does not support effort
 * (such as Haiku 4.5, Sonnet 4.5, Opus 4.5, or Claude 3.x), distinguishing known unsupported (`[]`)
 * from unknown (`null`) in `list_agents`.
 */
export function isKnownUnsupportedClaudeModel(model: ClaudeModelDescriptor): boolean {
  if (model.supportsEffort === false) return true
  const fromResolved = documentedVersionedLevels(model.resolvedModel)
  if (fromResolved !== null) return fromResolved.length === 0
  const fromValue = documentedVersionedLevels(model.value)
  if (fromValue !== null) return fromValue.length === 0
  const fromDisplay = documentedVersionedLevels(model.displayName)
  if (fromDisplay !== null) return fromDisplay.length === 0
  return false
}

function peerExplicitEffortLevels(
  models: readonly ModelInfo[],
  target: ModelInfo | undefined,
  value: string,
): string[] | null {
  const rawKey = target?.resolvedModel ?? (value !== DEFAULT_MODEL ? value : undefined)
  if (!rawKey) return null
  const key = canonicalClaudeModel(rawKey)
  for (const candidate of models) {
    if (candidate === target) continue
    const candidateRaw =
      candidate.resolvedModel ?? (candidate.value !== DEFAULT_MODEL ? candidate.value : undefined)
    if (!candidateRaw || canonicalClaudeModel(candidateRaw) !== key) continue
    if (candidate.supportsEffort === false) return []
    const explicit = sanitizeEffortLevels(candidate.supportedEffortLevels)
    if (explicit.length > 0) return explicit
  }
  return null
}

/**
 * Effective effort levels for `value` in a Claude Code session:
 * 1. Explicit SDK metadata (`supportsEffort: false` or non-empty `supportedEffortLevels`);
 * 2. Explicit SDK metadata from a sibling entry resolving to the same canonical Claude model;
 * 3. Documented Claude model family fallback via `canonicalClaudeModel`.
 */
export function effortLevelsForModel(models: readonly ModelInfo[], value: string): string[] {
  const current = modelInfo(models, value)
  if (current) {
    if (current.supportsEffort === false) return []
    const explicit = sanitizeEffortLevels(current.supportedEffortLevels)
    if (explicit.length > 0) return explicit
  }
  const peer = peerExplicitEffortLevels(models, current, value)
  if (peer !== null) return peer
  return fallbackClaudeEffortLevels(current ?? { value })
}

function buildEffortOption(
  model: ModelInfo,
  levels: readonly string[],
  chosenEffort: string,
  inherited: InheritedEffort,
): ConfigOption {
  return {
    id: OPTION_IDS.effort,
    name: 'Effort',
    description: 'Available effort levels for this model',
    category: 'thought_level',
    type: 'select',
    value: levels.includes(chosenEffort) ? chosenEffort : effortInEffect(model, levels, inherited),
    choices: levels.map((level) => ({ value: level, name: titleCase(level) })),
  }
}

/**
 * Builds the `thought_level` option for every listed Claude model (`null` when the model offers no
 * effort levels), so the host option cache and `list_agents` expose per-model efforts immediately
 * without requiring a session to switch to each alias first.
 */
export function buildModelLevels(
  models: readonly ModelInfo[],
  inherited: InheritedEffort = {},
): Record<string, ConfigOption | null> {
  const result: Record<string, ConfigOption | null> = {}
  for (const model of models) {
    const levels = effortLevelsForModel(models, model.value)
    result[model.value] =
      levels.length > 0 ? buildEffortOption(model, levels, DEFAULT_EFFORT, inherited) : null
  }
  return result
}

/**
 * Builds the `fast` speed option for every listed Claude model (`null` when a model does not
 * support fast mode), or undefined when no listed model reports fast-mode support.
 */
export function buildModelSpeeds(
  models: readonly ModelInfo[],
): Record<string, ConfigOption | null> | undefined {
  if (!models.some((model) => model.supportsFastMode)) return undefined
  const result: Record<string, ConfigOption | null> = {}
  for (const model of models) {
    result[model.value] = model.supportsFastMode
      ? {
          id: OPTION_IDS.fast,
          name: 'Fast mode',
          description: t('session.fastDescription'),
          category: 'model_config',
          type: 'boolean',
          value: false,
        }
      : null
  }
  return result
}

/**
 * Fallback `thought_level` option derived from a cached Claude model choice when `AgentOptions`
 * has not yet observed that alias's effort levels.
 */
export function fallbackClaudeEffortOption(choice: {
  value: string
  name?: string
  modelId?: string
  description?: string
}): ConfigOption | undefined {
  const model: ModelInfo = {
    value: choice.value,
    ...(choice.modelId ? { resolvedModel: choice.modelId } : {}),
    displayName: choice.name ?? choice.value,
    description: choice.description ?? '',
  }
  const levels = fallbackClaudeEffortLevels(model)
  if (levels.length === 0) return undefined
  return buildEffortOption(model, levels, DEFAULT_EFFORT, {})
}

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

function modelDefaultEffort(model: ModelInfo): string {
  const aliasFamily = aliasFamilyOf(model.value)
  const candidates: [text: string | undefined, restrict?: ClaudeFamily][] = [
    [model.resolvedModel],
    [model.value],
    [model.displayName],
    model.value === DEFAULT_MODEL || aliasFamily !== null
      ? [model.description, aliasFamily ?? undefined]
      : [undefined],
  ]
  for (const [candidate, restrict] of candidates) {
    if (!candidate) continue
    if (documentedVersionedLevels(candidate, restrict) === null) continue
    const normalized = canonicalClaudeModel(candidate).replace(/[\s.]+/g, '-')
    return (
      MODEL_DEFAULT_EFFORT.find(([pattern]) => pattern.test(normalized))?.[1] ??
      DOCUMENTED_DEFAULT_EFFORT
    )
  }
  return DOCUMENTED_DEFAULT_EFFORT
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
  const wanted =
    [inherited.env, savedEffort(inherited.modelSettings, model)].find(
      (level) => level !== undefined && EFFORT_ORDER.includes(level),
    ) ?? modelDefaultEffort(model)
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
  customEffortLevels?: readonly string[],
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
    const aliasOf = (value: string): ModelInfo | undefined => {
      const exact = aliases.find((a) => a.resolvedModel === value)
      if (exact) return exact
      const target = canonicalClaudeModel(value)
      const suffix = contextSuffixOf(value)
      const canonical = aliases.filter((a) => canonicalClaudeModel(a.resolvedModel!) === target)
      if (canonical.length === 0) return undefined
      return (
        canonical.find((a) => contextSuffixOf(a.resolvedModel!) === suffix) ??
        (suffix === '' ? canonical[0] : undefined)
      )
    }
    const listed: NonNullable<ConfigOption['choices']> = models.map((model) => {
      const same =
        model.value === DEFAULT_MODEL
          ? model.resolvedModel
            ? aliasOf(model.resolvedModel)
            : undefined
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
      const same = resolveListedModel(models, choices.model) ?? aliasOf(choices.model)
      const sameChoice = same ? listed.find((choice) => choice.value === same.value) : undefined
      const shownAs = sameChoice?.shownAs ?? same?.value
      const visible = shownAs ? listed.find((choice) => choice.value === shownAs) : undefined
      const fallbackModelId =
        choices.model !== DEFAULT_MODEL
          ? (same?.resolvedModel ??
            (same && same.value !== DEFAULT_MODEL ? same.value : choices.model))
          : undefined
      listed.push({
        value: choices.model,
        name: visible?.name ?? same?.displayName ?? choices.model,
        ...(fallbackModelId ? { modelId: fallbackModelId } : {}),
        ...(shownAs ? { shownAs } : {}),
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
  const levels =
    customEffortLevels !== undefined
      ? [...customEffortLevels]
      : effortLevelsForModel(models, choices.model)
  if (levels.length > 0) {
    // A session at its default shows the level that default runs at; there is no Default level.
    const activeModel: ModelInfo = current ?? {
      value: choices.model,
      displayName: choices.model,
      description: '',
    }
    options.push(buildEffortOption(activeModel, levels, choices.effort, inherited))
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

/** The settings' model, normalized to a listed model option value when one matches. */
export function settingsModel(models: readonly ModelInfo[], model: unknown): string {
  if (typeof model !== 'string' || model === '') return DEFAULT_MODEL
  return resolveListedModel(models, model, { allowDefault: true })?.value ?? model
}
