// A Codex session's settings as Kettu's config options. The ids, values and modes are the ones
// codex-acp offered, so sessions, their stored choices and Routines' modes carry over. Codex has
// no session settings of its own between turns: every turn sends them.

import { hasUsableEffortLevels, providerModelEffortLevels } from '@shared/agent-providers'
import { withCodexModes } from '@shared/codex-modes'
import { carriedEffort, loweredEffort } from '@shared/effort'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { ConfigOption } from '@shared/thread'
import { t } from '../i18n'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import type {
  ApprovalsReviewer,
  AskForApproval,
  CollaborationModeKind,
  Model,
  ModelServiceTier,
  SandboxPolicy,
  ThreadSettings,
} from './protocol'

export const MODE_ID = 'mode'
export const COLLABORATION_ID = 'collaboration_mode'
export const MODEL_ID = 'model'
export const EFFORT_ID = 'reasoning_effort'
export const FAST_ID = 'fast-mode'
export const SERVICE_TIER_ID = 'service-tier'
export const STANDARD_SERVICE_TIER = 'default'

export type ModeId =
  'read-only' | 'workspace-write' | 'agent' | 'danger-full-access-ask' | 'agent-full-access'

interface Mode {
  id: ModeId
  approvalPolicy: AskForApproval
  approvalsReviewer: ApprovalsReviewer
  sandbox: SandboxPolicy
}

const WORKSPACE_WRITE: SandboxPolicy = {
  type: 'workspaceWrite',
  writableRoots: [],
  networkAccess: false,
  excludeTmpdirEnvVar: false,
  excludeSlashTmp: false,
}

export const MODES: readonly Mode[] = [
  {
    id: 'read-only',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: { type: 'readOnly', networkAccess: false },
  },
  {
    id: 'workspace-write',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: WORKSPACE_WRITE,
  },
  {
    id: 'agent',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'auto_review',
    sandbox: WORKSPACE_WRITE,
  },
  {
    id: 'agent-full-access',
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    sandbox: { type: 'dangerFullAccess' },
  },
]

const FULL_ACCESS_ASK_MODE: Mode = {
  id: 'danger-full-access-ask',
  approvalPolicy: 'on-request',
  approvalsReviewer: 'user',
  sandbox: { type: 'dangerFullAccess' },
}

export const DEFAULT_MODE: ModeId = 'agent'

export function modeOf(id: string): Mode | null {
  if (id === FULL_ACCESS_ASK_MODE.id) return FULL_ACCESS_ASK_MODE
  return MODES.find((mode) => mode.id === id) ?? null
}

/**
 * Returns the sandbox policy for `mode` with `additionalDirectories` added to `writableRoots`
 * only when the mode uses `workspaceWrite`. `read-only` stays read-only and `agent-full-access`
 * stays `dangerFullAccess`.
 */
export function sandboxPolicyFor(
  mode: Pick<Mode, 'sandbox'>,
  additionalDirectories?: readonly string[],
): SandboxPolicy {
  if (mode.sandbox.type !== 'workspaceWrite') return mode.sandbox
  const extra = additionalDirectories?.filter((dir) => dir.length > 0) ?? []
  if (extra.length === 0) return mode.sandbox
  return {
    ...mode.sandbox,
    writableRoots: [...extra],
  }
}

/**
 * Augments Codex's resolved `workspaceWrite` sandbox with `additionalDirectories` when Kettu is
 * following Codex's local config. Preserves `networkAccess`, `excludeTmpdirEnvVar`,
 * `excludeSlashTmp`, and any existing `writableRoots`. Returns `null` when no override is needed.
 */
export function sandboxPolicyWithAdditionalDirs(
  sandbox: SandboxPolicy,
  additionalDirectories?: readonly string[],
): SandboxPolicy | null {
  if (sandbox.type !== 'workspaceWrite') return null
  const extra = additionalDirectories?.filter((dir) => dir.length > 0) ?? []
  if (extra.length === 0) return null
  const existing = sandbox.writableRoots ?? []
  const merged = [...new Set([...existing, ...extra])]
  if (merged.length === existing.length) return null
  return {
    ...sandbox,
    writableRoots: merged,
  }
}

const CODEX_MODE_RANK: Readonly<Record<ModeId, number>> = {
  'read-only': 1,
  'workspace-write': 2,
  agent: 3,
  'danger-full-access-ask': 4,
  'agent-full-access': 5,
}

/** Maps a Kettu workflow/enforced permission tier to Codex's corresponding mode (fail-closed to `read-only`). */
export function codexModeForWorkflowPermission(mode: WorkflowPermissionMode | undefined): ModeId {
  switch (mode) {
    case 'full-access':
      return 'agent-full-access'
    case 'auto':
      return 'agent'
    case 'accept-edits':
      return 'workspace-write'
    case 'ask':
    default:
      return 'read-only'
  }
}

/** Clamps `wanted` so it never exceeds `ceiling`. */
export function clampCodexMode(wanted: ModeId, ceiling: ModeId): ModeId {
  return CODEX_MODE_RANK[wanted] <= CODEX_MODE_RANK[ceiling] ? wanted : ceiling
}

/** The mode a thread's policy matches, as Codex resolved it from local config or overrides. */
export function modeFromPolicy(
  settings: Pick<ThreadSettings, 'approvalPolicy' | 'approvalsReviewer' | 'sandbox'>,
): ModeId {
  const sandbox = settings.sandbox?.type
  if (sandbox === 'dangerFullAccess' || sandbox === 'externalSandbox') {
    return settings.approvalPolicy === 'never' ? 'agent-full-access' : 'danger-full-access-ask'
  }
  if (sandbox === 'readOnly') return 'read-only'
  if (sandbox === 'workspaceWrite') {
    if (settings.approvalPolicy === 'never') return 'agent'
    return settings.approvalsReviewer === 'user' ? 'workspace-write' : 'agent'
  }
  return DEFAULT_MODE
}

function normalizedConfigString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return trimmed === '' ? null : trimmed
}

function activeCodexConfigTable(config: Record<string, unknown>): Record<string, unknown> {
  const profileName =
    typeof config.profile === 'string' && config.profile.trim() !== ''
      ? config.profile.trim()
      : null
  const profiles =
    typeof config.profiles === 'object' &&
    config.profiles !== null &&
    !Array.isArray(config.profiles)
      ? (config.profiles as Record<string, unknown>)
      : null
  const activeProfile =
    profileName &&
    profiles &&
    typeof profiles[profileName] === 'object' &&
    profiles[profileName] !== null &&
    !Array.isArray(profiles[profileName])
      ? (profiles[profileName] as Record<string, unknown>)
      : null
  return activeProfile ? { ...config, ...activeProfile } : config
}

/**
 * Maps a parsed Codex `config.toml` (honoring any active `profile`) or `config/read` effective
 * config object to Kettu's closest Codex permission mode id.
 */
export function modeFromCodexConfig(config: Record<string, unknown> | null | undefined): ModeId {
  if (!config) return DEFAULT_MODE
  const effective = activeCodexConfigTable(config)
  const sandbox =
    normalizedConfigString(effective.sandbox_mode) ?? normalizedConfigString(effective.sandboxMode)
  const rawApproval =
    effective.approval_policy !== undefined ? effective.approval_policy : effective.approvalPolicy
  const approvalPolicy = normalizedConfigString(rawApproval)
  const hasApprovalPolicy =
    rawApproval !== undefined &&
    rawApproval !== null &&
    (typeof rawApproval !== 'string' || approvalPolicy !== null)
  const approvalsReviewer =
    normalizedConfigString(effective.approvals_reviewer) ??
    normalizedConfigString(effective.approvalsReviewer)
  const autoReviewed =
    approvalsReviewer === 'auto_review' || approvalsReviewer === 'guardian_subagent'

  if (sandbox === 'danger-full-access') {
    return approvalPolicy === 'never' ? 'agent-full-access' : 'danger-full-access-ask'
  }
  if (sandbox === 'read-only') return 'read-only'
  if (sandbox === 'workspace-write') {
    if (approvalPolicy === 'never') return 'agent'
    return autoReviewed ? 'agent' : 'workspace-write'
  }
  if (sandbox === null) {
    if (approvalPolicy === 'never') return 'agent'
    if (autoReviewed) return 'agent'
    if (approvalsReviewer === 'user' || hasApprovalPolicy) return 'workspace-write'
    return DEFAULT_MODE
  }
  return DEFAULT_MODE
}

/** What a session's turns run with. */
export interface Settings {
  mode: ModeId
  collaboration: CollaborationModeKind
  model: string
  effort: string | null
  /** Selected non-standard service tier id (e.g. `priority`, `fast`, `ultrafast`), or null for Standard. */
  serviceTier: string | null
}

const FAST_TIER_ALIASES = new Set(['fast', 'priority'])
const ULTRAFAST_TIER_ALIASES = new Set(['ultrafast', 'ultra_fast', 'ultra-fast', 'ultra fast'])
const STANDARD_TIER_ALIASES = new Set(['default', 'standard', 'off', 'normal'])

export function isStandardTier(value: string | null | undefined): boolean {
  if (!value) return true
  const normalized = value.trim().toLowerCase()
  return normalized === '' || STANDARD_TIER_ALIASES.has(normalized)
}

export function isFastAlias(value: string): boolean {
  return FAST_TIER_ALIASES.has(value.trim().toLowerCase())
}

/** Finds a Codex model entry by `id`, falling back to its `model` slug when they differ. */
export function findModel(models: readonly Model[], modelId: string): Model | undefined {
  return models.find((item) => item.id === modelId) ?? models.find((item) => item.model === modelId)
}

/** The other Codex speed option id (`service-tier` <-> `fast-mode`), or null for other options. */
export function peerSpeedOptionId(optionId: string): string | null {
  if (optionId === SERVICE_TIER_ID) return FAST_ID
  if (optionId === FAST_ID) return SERVICE_TIER_ID
  return null
}

/**
 * Translates a Codex speed option across single-tier (`fast-mode` boolean) and multi-tier
 * (`service-tier` select) models when `optionId` is absent from `config` but its peer is present.
 * Accepts both hyphenated (`service-tier`) and underscored (`service_tier`) callers.
 * Returns null when no equivalent tier exists on `config` (e.g. `ultrafast` on a Fast-only model).
 */
export function resolveCrossSpeedOption(
  config: readonly ConfigOption[],
  optionId: string,
  value: string | boolean,
): { option: ConfigOption; value: string | boolean } | null {
  if ((optionId === SERVICE_TIER_ID || optionId === 'service_tier') && typeof value === 'string') {
    const fast = config.find((o) => o.id === FAST_ID && o.type === 'boolean')
    if (fast) {
      if (isStandardTier(value)) return { option: fast, value: false }
      if (isFastAlias(value)) return { option: fast, value: true }
      return null
    }
    if (optionId === 'service_tier') {
      const speed = config.find((o) => o.id === SERVICE_TIER_ID && o.type === 'select')
      if (!speed?.choices) return null
      if (isStandardTier(value)) {
        const standard = speed.choices.find((c) => isStandardTier(c.value))
        return standard ? { option: speed, value: standard.value } : null
      }
      if (isFastAlias(value)) {
        const fastChoice = speed.choices.find((c) => isFastAlias(c.value) || isFastAlias(c.name))
        return fastChoice ? { option: speed, value: fastChoice.value } : null
      }
      if (isUltrafastAlias(value)) {
        const ultra = speed.choices.find(
          (c) => isUltrafastAlias(c.value) || isUltrafastAlias(c.name),
        )
        return ultra ? { option: speed, value: ultra.value } : null
      }
      const lower = value.trim().toLowerCase()
      const exact = speed.choices.find(
        (c) => c.value.toLowerCase() === lower || c.name.toLowerCase() === lower,
      )
      return exact ? { option: speed, value: exact.value } : null
    }
    return null
  }
  if (optionId === FAST_ID) {
    const speed = config.find((o) => o.id === SERVICE_TIER_ID && o.type === 'select')
    if (!speed?.choices) return null
    if (value === false || value === 'off') {
      const standard = speed.choices.find((c) => isStandardTier(c.value))
      return standard ? { option: speed, value: standard.value } : null
    }
    if (value === true || value === 'on') {
      const fast = speed.choices.find((c) => isFastAlias(c.value) || isFastAlias(c.name))
      return fast ? { option: speed, value: fast.value } : null
    }
  }
  return null
}

function isUltrafastAlias(value: string): boolean {
  return ULTRAFAST_TIER_ALIASES.has(value.trim().toLowerCase())
}

function isFastTier(tier: ModelServiceTier): boolean {
  return isFastAlias(tier.id) || isFastAlias(tier.name)
}

function isUltrafastTier(tier: ModelServiceTier): boolean {
  return isUltrafastAlias(tier.id) || isUltrafastAlias(tier.name)
}

function defaultTierName(id: string): string {
  if (isFastAlias(id)) return t('codex.speed.fast')
  if (isUltrafastAlias(id)) return t('codex.speed.ultrafast')
  return id
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(capitalize)
    .join(' ')
}

function displayTierName(tier: ModelServiceTier): string {
  if (isFastTier(tier) && isFastAlias(tier.name)) return t('codex.speed.fast')
  if (isUltrafastTier(tier) && isUltrafastAlias(tier.name)) return t('codex.speed.ultrafast')
  return tier.name
}

function defaultTierDescription(tier: Pick<ModelServiceTier, 'id' | 'name'>): string | undefined {
  if (isFastAlias(tier.id) || isFastAlias(tier.name)) return t('codex.option.fastDescription')
  if (isUltrafastAlias(tier.id) || isUltrafastAlias(tier.name)) {
    return t('codex.speed.ultrafastDescription')
  }
  return undefined
}

/**
 * All non-standard speed tiers advertised by `model`, preferring `serviceTiers` and falling back
 * to deprecated `additionalSpeedTiers`.
 */
export function modelSpeedTiers(model: Model | undefined): ModelServiceTier[] {
  if (!model) return []
  const seen = new Set<string>()
  const result: ModelServiceTier[] = []
  if (model.serviceTiers && model.serviceTiers.length > 0) {
    for (const item of model.serviceTiers) {
      const id = item.id.trim()
      if (!id || isStandardTier(id)) continue
      const key = id.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      const name = item.name.trim() || defaultTierName(id)
      const description = item.description?.trim()
      result.push({ id, name, ...(description ? { description } : {}) })
    }
    return result
  }
  for (const raw of model.additionalSpeedTiers ?? []) {
    const id = raw.trim()
    if (!id || isStandardTier(id)) continue
    const key = id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const name = defaultTierName(id)
    const description = defaultTierDescription({ id, name })
    result.push({ id, name, ...(description ? { description } : {}) })
  }
  return result
}

/** The service tier that makes a model fast, or null for one that has none. */
export function fastTier(model: Model | undefined): string | null {
  return modelSpeedTiers(model).find(isFastTier)?.id ?? null
}

/** The service tier that makes a model ultrafast, or null for one that has none. */
export function ultrafastTier(model: Model | undefined): string | null {
  return modelSpeedTiers(model).find(isUltrafastTier)?.id ?? null
}

/**
 * Resolves a requested or reported tier against the tiers advertised by `model`, normalizing
 * `fast`/`priority` and `ultrafast` aliases to the model's exact advertised tier id.
 * Returns null when the tier represents Standard or is not supported by `model`.
 */
export function resolveServiceTier(
  tier: string | null | undefined,
  model: Model | undefined,
): string | null {
  if (isStandardTier(tier)) return null
  const tiers = modelSpeedTiers(model)
  if (tiers.length === 0) return null
  const norm = tier!.trim().toLowerCase()
  const byId = tiers.find((item) => item.id.toLowerCase() === norm)
  if (byId) return byId.id
  const byName = tiers.find((item) => item.name.toLowerCase() === norm)
  if (byName) return byName.id
  if (isFastAlias(norm)) return fastTier(model)
  if (isUltrafastAlias(norm)) return ultrafastTier(model)
  return null
}

/** Reads a thread's initial/resumed `serviceTier` into `Settings.serviceTier`. */
export function initialServiceTier(
  tier: string | null | undefined,
  model: Model | undefined,
): string | null {
  if (isStandardTier(tier)) return null
  return resolveServiceTier(tier, model) ?? tier!.trim()
}

/**
 * The `serviceTier` value to send on `turn/start` or `thread/settings/update`, or undefined to omit
 * the field when the model advertises no speed tiers. When the model advertises speed tiers, always
 * sends the exact tier shown by `buildSpeedOption` (falling back to `STANDARD_SERVICE_TIER` when
 * unset or unsupported by this model) so Codex's `config.toml` cannot silently override a Standard
 * or Off display.
 */
export function serviceTierParam(
  settings: Pick<Settings, 'serviceTier'>,
  model: Model | undefined,
): string | undefined {
  if (modelSpeedTiers(model).length === 0) return undefined
  if (settings.serviceTier === null) return STANDARD_SERVICE_TIER
  return resolveServiceTier(settings.serviceTier, model) ?? STANDARD_SERVICE_TIER
}

/**
 * Whether a thread's reported service tier means fast mode: matches the model's advertised fast
 * tier or the `fast` / `priority` aliases Codex uses across versions and config files.
 */
export function isFastServiceTier(
  tier: string | null | undefined,
  model: Model | undefined,
): boolean {
  if (isStandardTier(tier)) return false
  const advertised = fastTier(model)
  if (advertised) {
    const resolved = resolveServiceTier(tier, model)
    return resolved !== null && resolved.toLowerCase() === advertised.toLowerCase()
  }
  return isFastAlias(tier!)
}

/** A model's name as codex-acp showed it: `gpt-5.6-luna` as `5.6 Luna`. */
export function modelName(displayName: string): string {
  if (!/^gpt-/i.test(displayName)) return displayName
  return displayName.replace(/^gpt-/i, '').split(/[-/]+/).filter(Boolean).map(capitalize).join(' ')
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

const effortsOf = (model: Model | undefined): string[] =>
  model?.supportedReasoningEfforts.map((e) => e.reasoningEffort) ?? []

/** The levels of a provider's model: those it lists with Codex's own modes, or the user's as set. */
export function launchEffortLevels(
  launch: Pick<SessionProviderLaunchSpec, 'effortLevels' | 'codexThreadConfig'> | undefined,
  models: readonly Model[],
): readonly string[] | undefined {
  const levels = launch?.effortLevels
  const thread = launch?.codexThreadConfig
  if (!levels || !thread?.listedLevels) return levels
  return withCodexModes(levels, effortsOf(findModel(models, thread.model)))
}

function resolvedModelEfforts(
  model: Model | undefined,
  customEffortLevels?: readonly string[],
): { source: 'model'; levels: string[] } | { source: 'custom'; levels: readonly string[] } | null {
  const modelLevels = effortsOf(model)
  if (customEffortLevels !== undefined) {
    if (customEffortLevels.length === 0) return null
    // Codex's own list stands in for the default levels, never for the ones the user set.
    const unset = customEffortLevels.join() === providerModelEffortLevels('codex', null).join()
    if (unset && model && hasUsableEffortLevels(modelLevels)) {
      return { source: 'model', levels: modelLevels }
    }
    return { source: 'custom', levels: customEffortLevels }
  }
  return model && modelLevels.length > 0 ? { source: 'model', levels: modelLevels } : null
}

/**
 * The effort a model runs `wanted` at: the same when it supports it, else the nearest lower one it
 * supports, else its default. When `model` is absent from Codex's catalog or reports no tunable
 * efforts on a custom provider, `customEffortLevels` provides the supported levels.
 */
export function effortFor(
  model: Model | undefined,
  wanted: string | null,
  customEffortLevels?: readonly string[],
): string | null {
  const resolved = resolvedModelEfforts(model, customEffortLevels)
  if (!resolved) {
    if (!model && customEffortLevels === undefined) return wanted
    return customEffortLevels !== undefined ? null : (model?.defaultReasoningEffort ?? null)
  }
  const carried = wanted ? carriedEffort(resolved.levels, wanted) : null
  if (resolved.source === 'model') {
    return carried ?? model?.defaultReasoningEffort ?? null
  }
  return carried ?? (resolved.levels.includes('medium') ? 'medium' : resolved.levels[0]!)
}

/**
 * Derives lightweight settings for an ephemeral Codex suggestion fork without mutating the parent
 * session's settings: preserves `model` for prompt-cache prefix hits, lowers reasoning effort to
 * the model's lowest supported tier, forces the standard service tier, and enforces read-only mode.
 */
export function suggestionSettings(
  settings: Settings,
  models: readonly Model[],
  customEffortLevels?: readonly string[],
): Settings {
  const model = findModel(models, settings.model)
  const resolved = resolvedModelEfforts(model, customEffortLevels)
  const supported = resolved?.levels ?? []
  const lowered = supported.length > 0 ? loweredEffort(supported, settings.effort) : null
  return {
    ...settings,
    mode: 'read-only',
    collaboration: 'default',
    effort:
      lowered ??
      (customEffortLevels !== undefined && supported.length === 0 ? null : settings.effort),
    serviceTier: null,
  }
}

/**
 * Derives settings for an ephemeral Codex side-chat fork with optional per-question model, effort
 * and fast-mode overrides without mutating the parent session's settings, while enforcing
 * read-only mode and default collaboration.
 */
export function sideQuestionSettings(
  settings: Settings,
  models: readonly Model[],
  overrides: {
    model?: string | null
    effort?: string | null
    fast?: boolean | null
  },
  customEffortLevels?: readonly string[],
): Settings {
  const wantedModel =
    typeof overrides.model === 'string' && overrides.model.trim() !== '' ? overrides.model : null
  const nextModel = wantedModel ?? settings.model
  const targetModel = findModel(models, nextModel)
  const wantedEffort =
    typeof overrides.effort === 'string' && overrides.effort.trim() !== '' ? overrides.effort : null
  const nextEffort =
    wantedEffort !== null
      ? effortFor(targetModel, wantedEffort, customEffortLevels)
      : wantedModel !== null
        ? effortFor(targetModel, settings.effort, customEffortLevels)
        : settings.effort
  let nextServiceTier = settings.serviceTier
  if (overrides.fast === true) {
    nextServiceTier = fastTier(targetModel) ?? 'priority'
  } else if (overrides.fast === false) {
    nextServiceTier = null
  }
  return {
    ...settings,
    mode: 'read-only',
    collaboration: 'default',
    model: nextModel,
    effort: nextEffort,
    serviceTier: nextServiceTier,
  }
}

/** Resolves the `serviceTier` parameter sent on `thread/fork` for an ephemeral side question. */
export function sideForkServiceTier(params: {
  forceStandard: boolean
  targetCustomProvider: boolean
  lightweight?: boolean
  fast?: boolean | null
  sourceServiceTier?: string | null
  targetModel?: Model
}): string | undefined {
  const { forceStandard, targetCustomProvider, lightweight, fast, sourceServiceTier, targetModel } =
    params
  if (forceStandard) return STANDARD_SERVICE_TIER
  if (targetCustomProvider) {
    return lightweight || fast === false || sourceServiceTier ? STANDARD_SERVICE_TIER : undefined
  }
  if (lightweight) {
    return (
      serviceTierParam({ serviceTier: null }, targetModel) ??
      (!targetModel && sourceServiceTier ? STANDARD_SERVICE_TIER : undefined)
    )
  }
  if (typeof fast === 'boolean') {
    const desiredTier = fast ? (fastTier(targetModel) ?? 'priority') : null
    return (
      serviceTierParam({ serviceTier: desiredTier }, targetModel) ??
      (!targetModel && fast === false && sourceServiceTier ? STANDARD_SERVICE_TIER : undefined)
    )
  }
  return undefined
}

const FAMILY_ID = /^gpt-(\d+(?:\.\d+)*)-([a-z]+)$/i

/** Dotted versions compared part by part, so 6.10 is newer than 6.9. */
function compareDotted(a: string, b: string): number {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/**
 * The models a newer one replaces: those Codex names an upgrade for, and of the ids shaped
 * `gpt-<version>-<family>`, each but the newest of its family. Codex marks no generation, so the
 * family names are the only sign; an id of another shape is never marked.
 */
export function olderModels(models: readonly Model[]): Set<string> {
  const older = new Set(models.filter((m) => m.upgrade).map((m) => m.id))
  const parsed = models.flatMap((m) => {
    const match = FAMILY_ID.exec(m.id)
    return match ? [{ id: m.id, version: match[1]!, family: match[2]!.toLowerCase() }] : []
  })
  const newest = new Map<string, string>()
  for (const { version, family } of parsed) {
    const best = newest.get(family)
    if (best === undefined || compareDotted(version, best) > 0) newest.set(family, version)
  }
  for (const { id, version, family } of parsed) {
    if (compareDotted(version, newest.get(family)!) < 0) older.add(id)
  }
  return older
}

function buildEffortOption(model: Model, effort: string): ConfigOption {
  return {
    id: EFFORT_ID,
    name: t('codex.option.effort'),
    description: t('codex.option.effortDescription'),
    category: 'thought_level',
    type: 'select',
    value: effort,
    choices: model.supportedReasoningEfforts.map((item) => ({
      value: item.reasoningEffort,
      name: capitalize(item.reasoningEffort),
      ...(item.description ? { description: item.description } : {}),
    })),
  }
}

function buildCustomEffortOption(levels: readonly string[], effort: string): ConfigOption {
  return {
    id: EFFORT_ID,
    name: t('codex.option.effort'),
    description: t('codex.option.effortDescription'),
    category: 'thought_level',
    type: 'select',
    value: effort,
    choices: levels.map((level) => ({
      value: level,
      name: capitalize(level),
    })),
  }
}

/** Builds the speed config option (`fast-mode` boolean or `service-tier` select) for `model`, or null when it offers no speed tiers. */
export function buildSpeedOption(
  model: Model | undefined,
  serviceTier: string | null = null,
): ConfigOption | null {
  const speedTiers = modelSpeedTiers(model)
  const activeTier = resolveServiceTier(serviceTier, model)
  if (speedTiers.length === 1 && isFastTier(speedTiers[0]!)) {
    const only = speedTiers[0]!
    return {
      id: FAST_ID,
      name: t('codex.option.fast'),
      description: only.description || t('codex.option.fastDescription'),
      category: 'model_config',
      type: 'boolean',
      value: activeTier !== null && activeTier.toLowerCase() === only.id.toLowerCase(),
    }
  }
  if (speedTiers.length > 0) {
    return {
      id: SERVICE_TIER_ID,
      name: t('codex.option.speed'),
      description: t('codex.option.speedDescription'),
      category: 'model_config',
      type: 'select',
      value: activeTier ?? STANDARD_SERVICE_TIER,
      choices: [
        {
          value: STANDARD_SERVICE_TIER,
          name: t('codex.speed.standard'),
          description: t('codex.speed.standardDescription'),
        },
        ...speedTiers.map((tier) => {
          const description = tier.description || defaultTierDescription(tier)
          return {
            value: tier.id,
            name: displayTierName(tier),
            ...(description ? { description } : {}),
          }
        }),
      ],
    }
  }
  return null
}

/** Pre-computed `thought_level` options for every model in Codex's catalog (`null` when a model has no reasoning efforts). */
export function buildModelLevels(models: readonly Model[]): Record<string, ConfigOption | null> {
  const result: Record<string, ConfigOption | null> = {}
  for (const model of models) {
    const effort = effortFor(model, null)
    result[model.id] =
      model.supportedReasoningEfforts.length > 0 && effort ? buildEffortOption(model, effort) : null
  }
  return result
}

/** Pre-computed speed options (`fast-mode` / `service-tier`) for every model in Codex's catalog (`null` when a model has no speed tiers). */
export function buildModelSpeeds(
  models: readonly Model[],
  defaultServiceTier: string | null = null,
): Record<string, ConfigOption | null> {
  const result: Record<string, ConfigOption | null> = {}
  for (const model of models) {
    result[model.id] = buildSpeedOption(model, defaultServiceTier)
  }
  return result
}

export function buildConfig(
  settings: Settings,
  models: readonly Model[],
  customEffortLevels?: readonly string[],
): ConfigOption[] {
  const listed = models.filter((model) => !model.hidden)
  const current = findModel(models, settings.model)
  const older = olderModels(listed)
  const modelChoices: NonNullable<ConfigOption['choices']> = listed.map((model) => ({
    value: model.id,
    name: model.gateway ? model.displayName : modelName(model.displayName),
    modelId: model.model || model.id,
    ...(model.description ? { description: model.description } : {}),
    ...(older.has(model.id) ? { older: true as const } : {}),
    ...model.gateway,
  }))
  if (!listed.some((model) => model.id === settings.model)) {
    const activeModelId = current?.model || settings.model
    modelChoices.unshift({
      value: settings.model,
      name: modelName(current?.displayName ?? settings.model),
      ...(activeModelId ? { modelId: activeModelId } : {}),
    })
  }
  const offeredModes =
    settings.mode === FULL_ACCESS_ASK_MODE.id
      ? [...MODES.slice(0, -1), FULL_ACCESS_ASK_MODE, MODES[MODES.length - 1]!]
      : MODES
  const options: ConfigOption[] = [
    {
      id: MODE_ID,
      name: t('codex.option.mode'),
      description: t('codex.option.modeDescription'),
      category: 'mode',
      type: 'select',
      value: settings.mode,
      choices: offeredModes.map((mode) => ({
        value: mode.id,
        name: t(`codex.mode.${mode.id}.name`),
        description: t(`codex.mode.${mode.id}.description`),
      })),
    },
    {
      id: COLLABORATION_ID,
      name: t('codex.option.collaboration'),
      description: t('codex.option.collaborationDescription'),
      category: 'other',
      type: 'select',
      value: settings.collaboration,
      choices: [
        { value: 'default', name: t('codex.collaboration.default') },
        {
          value: 'plan',
          name: t('codex.collaboration.plan'),
          description: t('codex.collaboration.planDescription'),
        },
      ],
    },
    {
      id: MODEL_ID,
      name: t('codex.option.model'),
      description: t('codex.option.modelDescription'),
      category: 'model',
      type: 'select',
      value: settings.model,
      choices: modelChoices,
    },
  ]
  const resolvedEfforts = resolvedModelEfforts(current, customEffortLevels)
  if (resolvedEfforts?.source === 'model' && current && settings.effort) {
    options.push(buildEffortOption(current, settings.effort))
  } else if (resolvedEfforts?.source === 'custom' && resolvedEfforts.levels.length > 0) {
    const resolvedEffort =
      (settings.effort ? carriedEffort(resolvedEfforts.levels, settings.effort) : null) ??
      (resolvedEfforts.levels.includes('medium') ? 'medium' : resolvedEfforts.levels[0]!)
    options.push(buildCustomEffortOption(resolvedEfforts.levels, resolvedEffort))
  }
  const speedOption = buildSpeedOption(current, settings.serviceTier)
  if (speedOption) options.push(speedOption)
  return options
}

export class ConfigValueError extends Error {
  constructor(optionId: string, value: unknown) {
    super(t('codex.noValue', { value: JSON.stringify(value), option: optionId }))
    this.name = 'ConfigValueError'
  }
}

/** The settings with one option changed; throws for an option or value Codex does not have. */
export function applyOption(
  settings: Settings,
  models: readonly Model[],
  optionId: string,
  value: string | boolean,
  customEffortLevels?: readonly string[],
): Settings {
  switch (optionId) {
    case MODE_ID:
      if (typeof value !== 'string' || !modeOf(value)) throw new ConfigValueError(optionId, value)
      return { ...settings, mode: value as ModeId }
    case COLLABORATION_ID:
      if (value !== 'default' && value !== 'plan') throw new ConfigValueError(optionId, value)
      return { ...settings, collaboration: value }
    case MODEL_ID: {
      if (typeof value !== 'string' || value === '') throw new ConfigValueError(optionId, value)
      const model = findModel(models, value)
      if (models.length > 0 && !model) throw new ConfigValueError(optionId, value)
      return {
        ...settings,
        model: value,
        effort: effortFor(model, settings.effort, customEffortLevels),
      }
    }
    case EFFORT_ID: {
      const model = findModel(models, settings.model)
      const resolved = resolvedModelEfforts(model, customEffortLevels)
      const supported =
        typeof value === 'string' &&
        (resolved ? resolved.levels.includes(value) : !model && customEffortLevels === undefined)
      if (!supported) throw new ConfigValueError(optionId, value)
      return { ...settings, effort: value as string }
    }
    case FAST_ID: {
      const model = findModel(models, settings.model)
      // codex-acp's select took `on` and `off`, which a stored choice may still hold.
      if (value === true || value === 'on') {
        return { ...settings, serviceTier: fastTier(model) ?? 'priority' }
      }
      if (value === false || value === 'off') return { ...settings, serviceTier: null }
      throw new ConfigValueError(optionId, value)
    }
    case SERVICE_TIER_ID: {
      if (typeof value !== 'string') throw new ConfigValueError(optionId, value)
      const trimmed = value.trim()
      if (trimmed === '') throw new ConfigValueError(optionId, value)
      if (isStandardTier(trimmed)) return { ...settings, serviceTier: null }
      const model = findModel(models, settings.model)
      const tiers = modelSpeedTiers(model)
      if (tiers.length > 0) {
        const resolved = resolveServiceTier(trimmed, model)
        if (!resolved) throw new ConfigValueError(optionId, value)
        return { ...settings, serviceTier: resolved }
      }
      if (!model && (isFastAlias(trimmed) || isUltrafastAlias(trimmed))) {
        return { ...settings, serviceTier: trimmed }
      }
      throw new ConfigValueError(optionId, value)
    }
    default:
      throw new ConfigValueError(optionId, value)
  }
}
