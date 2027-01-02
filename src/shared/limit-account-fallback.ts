// Pure matching and ranking logic for same-harness, same-canonical-model backup account handoff
// when a plan limit window is reached. Shared between the renderer's limit-reached notice card
// ("Retry with <backup>") and the agent host's optional automatic limit relay.

import type { AgentState, AgentStatus, PlanLimit } from './agent-host'
import { carriedLevel } from './effort'
import type { ModeRank } from './permission-modes'
import { isLimitExhausted, limitsHoldingModel, modelOptionForValue } from './plan-limits'
import {
  harnessOf,
  isConfigValue,
  type AgentId,
  type ConfigOption,
  type SessionStatus,
} from './thread'

const OPAQUE_MODEL_ALIASES = new Set(['default', 'auto'])
const SLASH_EFFORT_SUFFIX_RE = /\/(?:minimal|low|medium|high|xhigh|extra-high|max|none)$/i
// Note: `-max` is intentionally excluded from hyphen stripping so model tiers like `qwen-max` never collapse.
const HYPHEN_EFFORT_SUFFIX_RE = /-(?:minimal|low|medium|high|xhigh|extra-high)$/i
const DATE_SUFFIX_RE = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/
const CONTEXT_BRACKET_RE = /\[[^\]]*\]$/

/**
 * Normalizes a model identifier into a canonical form for strict same-harness cross-account
 * comparison: lower-cased, without trailing context tags (`[1m]`), slash/hyphen reasoning effort
 * suffixes (`/high`, `-xhigh`), or snapshot date suffixes (`-20260301`, `-2026-03-01`).
 *
 * Preserves provider prefixes (`openai/gpt-5.4` stays distinct from `openrouter/gpt-5.4`) and
 * returns `''` for empty values or opaque aliases (`default`, `auto`) so callers never silently
 * match unresolved aliases across accounts.
 */
export function normalizeCanonicalModelId(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return ''
  let model = raw.trim().toLowerCase()
  if (!model || OPAQUE_MODEL_ALIASES.has(model)) return ''

  for (let pass = 0; pass < 4; pass += 1) {
    const before = model
    model = model
      .replace(CONTEXT_BRACKET_RE, '')
      .replace(SLASH_EFFORT_SUFFIX_RE, '')
      .replace(HYPHEN_EFFORT_SUFFIX_RE, '')
      .replace(DATE_SUFFIX_RE, '')
      .trim()
    if (model === before) break
  }

  if (!model || OPAQUE_MODEL_ALIASES.has(model)) return ''
  return model
}

export interface SourceModelIdentity {
  /** Raw option value currently selected on the source session (e.g. `sonnet[1m]`, `gemini-4-neon`). */
  rawValue: string
  /** Resolved underlying model ID when the choice exposes `modelId`, else `rawValue`. */
  resolvedModelId: string
  /** Strictly normalized canonical model ID, or `''` when unknown/unresolved. */
  canonicalId: string
  /** Human-readable model label for notices, falling back to `resolvedModelId`. */
  displayName: string
}

/**
 * Resolves the source session's active model identity from its live config options (preferring a
 * matched choice's explicit `modelId` over an alias like `default`) with `summaryModel` fallback.
 */
export function resolveSourceModelIdentity(
  config: readonly ConfigOption[] | undefined,
  summaryModel: string | null | undefined,
): SourceModelIdentity | null {
  const modelOption = config?.find(
    (option) => option.category === 'model' && option.type === 'select',
  )
  const configValue = typeof modelOption?.value === 'string' ? modelOption.value.trim() : ''
  const fallbackValue = typeof summaryModel === 'string' ? summaryModel.trim() : ''
  const rawValue = configValue || fallbackValue
  if (!rawValue) return null

  const choices = modelOption?.choices ?? []
  const rawLower = rawValue.toLowerCase()
  const matchedChoice =
    choices.find((choice) => choice.value === rawValue) ??
    choices.find((choice) => choice.modelId === rawValue) ??
    choices.find(
      (choice) =>
        choice.value.toLowerCase() === rawLower || choice.modelId?.toLowerCase() === rawLower,
    )

  const resolvedModelId = (matchedChoice?.modelId ?? rawValue).trim()
  const canonicalId =
    normalizeCanonicalModelId(resolvedModelId) || normalizeCanonicalModelId(rawValue)
  if (!canonicalId) return null

  return {
    rawValue,
    resolvedModelId,
    canonicalId,
    displayName: matchedChoice?.name?.trim() || resolvedModelId,
  }
}

export interface MatchedModelChoice {
  optionId: string
  value: string
  modelId: string
  name: string
}

/**
 * Finds the best choice in `targetModelOption` whose canonical model ID strictly equals
 * `source.canonicalId`. Returns `null` when the target option is missing or does not expose a
 * matching model.
 */
export function findMatchingModelChoice(
  targetModelOption: ConfigOption | undefined,
  source: SourceModelIdentity,
): MatchedModelChoice | null {
  if (
    !targetModelOption ||
    targetModelOption.category !== 'model' ||
    targetModelOption.type !== 'select'
  ) {
    return null
  }
  const choices = targetModelOption.choices ?? []
  if (choices.length === 0) {
    const raw = typeof targetModelOption.value === 'string' ? targetModelOption.value.trim() : ''
    if (!raw) return null
    if (normalizeCanonicalModelId(raw) !== source.canonicalId) return null
    return {
      optionId: targetModelOption.id,
      value: raw,
      modelId: raw,
      name: raw,
    }
  }

  const matches = choices.filter((choice) => {
    const canonicalFromModelId = choice.modelId ? normalizeCanonicalModelId(choice.modelId) : ''
    if (canonicalFromModelId) return canonicalFromModelId === source.canonicalId
    return normalizeCanonicalModelId(choice.value) === source.canonicalId
  })
  if (matches.length === 0) return null

  const sourceRawLower = source.rawValue.toLowerCase()
  const sourceModelLower = source.resolvedModelId.toLowerCase()
  const isAlias = (choice: (typeof matches)[number]): boolean =>
    Boolean(choice.shownAs) || OPAQUE_MODEL_ALIASES.has(choice.value.trim().toLowerCase())

  const rank = (choice: (typeof matches)[number]): number => {
    if (choice.value.toLowerCase() === sourceRawLower && !isAlias(choice)) return 0
    if (choice.modelId?.toLowerCase() === sourceModelLower && !isAlias(choice)) return 1
    if (!isAlias(choice)) return 2
    if (choice.value.toLowerCase() === sourceRawLower) return 3
    return 4
  }

  const chosen = [...matches].sort((a, b) => rank(a) - rank(b))[0]!
  return {
    optionId: targetModelOption.id,
    value: chosen.value,
    modelId: chosen.modelId ?? chosen.value,
    name: chosen.name?.trim() || chosen.modelId || chosen.value,
  }
}

export interface LimitBackupAccountCandidate {
  id: AgentId
  name: string
  state: AgentState
  registered?: boolean
  disabled?: boolean
  officialDisabled?: boolean
  hidden?: boolean
  uninstalled?: boolean
  signIn?: AgentStatus['signIn']
  credentialExpired?: boolean
  /** Optional surface-specific startability check (e.g. `canStart` in renderer). */
  startable?: boolean
  /** Cached config options for this candidate account (including its supported models). */
  config?: readonly ConfigOption[]
  /** Cached model-specific thought levels keyed by model value, if known. */
  levels?: Readonly<Record<string, ConfigOption>>
  /** Newest plan-limit readings for this candidate account. */
  limits?: readonly PlanLimit[]
}

export interface SelectLimitBackupAccountInput {
  currentAgentId: AgentId
  /** Live config options of the current session, if loaded. */
  sourceConfig?: readonly ConfigOption[]
  /** Fallback model value from session summary/record when `sourceConfig` lacks a model option. */
  summaryModel?: string | null
  candidates: readonly LimitBackupAccountCandidate[]
  now: number
  /** Optional accounts already attempted in the current auto-relay chain (loop prevention). */
  excludeAgentIds?: ReadonlySet<AgentId>
}

export interface SelectedLimitBackupAccount {
  agentId: AgentId
  name: string
  canonicalModelId: string
  modelValue: string
  modelName: string
  /** Remaining quota percentage (0–100) on the tightest active window for this model, or null if unknown. */
  remainingPercent: number | null
  /** Maximum permission rank the takeover target may run at (never wider than source). */
  maxRank?: ModeRank
  /** Start option values to pass to `sessions.retry` / `handOver` (model + compatible effort/mode). */
  options: Record<string, string | boolean>
}

/** Whether a candidate account is installed, enabled, signed-in, and ready to take over immediately. */
export function isCandidateAccountReady(candidate: LimitBackupAccountCandidate): boolean {
  if (candidate.registered === false) return false
  if (
    candidate.disabled ||
    candidate.officialDisabled ||
    candidate.hidden ||
    candidate.uninstalled
  ) {
    return false
  }
  if (candidate.startable === false) return false
  if (candidate.state !== 'ready' && candidate.state !== 'available') return false
  if (candidate.signIn === 'required' || candidate.credentialExpired === true) return false
  return true
}

export type PreSendAccountSwitchReason =
  'limit' | 'disabled' | 'revoked' | 'unresponsive' | 'failed'

export interface PreSendAccountStateInput {
  registered?: boolean
  disabled?: boolean
  status?: Partial<
    Pick<
      AgentStatus,
      | 'state'
      | 'disabled'
      | 'officialDisabled'
      | 'uninstalled'
      | 'signIn'
      | 'credentialExpired'
      | 'limits'
    >
  > | null
  sessionStatus?: SessionStatus | null
  model?: ConfigOption
  /** When true, also switch before sending if the agent is currently in a failed/uninstalled state. */
  switchOnFailure?: boolean
  now: number
}

export interface PreSendAccountSwitchDecision {
  reason: PreSendAccountSwitchReason
  /** Exhausted active limit window when `reason === 'limit'`; null for disabled/revoked/failure states. */
  limit: PlanLimit | null
}

/**
 * Evaluates before sending a prompt whether the session's current account is already known to be
 * unavailable due to being disabled/turned off, having revoked/expired credentials, being in a
 * failed/unresponsive state (when `switchOnFailure` is enabled), or having an exhausted active
 * plan-limit window for the target model.
 */
export function evaluatePreSendAccountSwitch(
  input: PreSendAccountStateInput,
): PreSendAccountSwitchDecision | null {
  if (input.registered === false) return null
  if (
    input.disabled === true ||
    input.status?.disabled === true ||
    input.status?.officialDisabled === true
  ) {
    return { reason: 'disabled', limit: null }
  }
  if (
    input.status?.signIn === 'required' ||
    input.status?.credentialExpired === true ||
    input.sessionStatus === 'auth_required'
  ) {
    return { reason: 'revoked', limit: null }
  }
  if (
    input.switchOnFailure === true &&
    (input.status?.state === 'failed' || input.status?.uninstalled === true)
  ) {
    return { reason: 'unresponsive', limit: null }
  }
  const limits = input.status?.limits ?? []
  if (limits.length === 0) return null
  const exhausted = limitsHoldingModel(limits, input.model)
    .filter((limit) => isLimitExhausted(limit, input.now))
    .sort((a, b) => {
      const reachedDiff = Number(b.state === 'reached') - Number(a.state === 'reached')
      if (reachedDiff !== 0) return reachedDiff
      const resetA = a.resetsAt ?? Infinity
      const resetB = b.resetsAt ?? Infinity
      return resetB - resetA
    })[0]
  if (!exhausted) return null
  return { reason: 'limit', limit: exhausted }
}

interface ModelQuotaEvaluation {
  available: boolean
  remainingPercent: number | null
}

function modelQuotaAvailability(
  limits: readonly PlanLimit[],
  targetModelOption: ConfigOption,
  now: number,
): ModelQuotaEvaluation {
  const relevant = limitsHoldingModel(limits, targetModelOption).filter(
    (limit) => limit.resetsAt === null || (Number.isFinite(limit.resetsAt) && limit.resetsAt > now),
  )
  if (relevant.some((limit) => isLimitExhausted(limit, now))) {
    return { available: false, remainingPercent: 0 }
  }
  let maxUsed: number | null = null
  for (const limit of relevant) {
    if (limit.extraUsage) continue
    if (limit.usedPercent !== null && Number.isFinite(limit.usedPercent)) {
      if (maxUsed === null || limit.usedPercent > maxUsed) maxUsed = limit.usedPercent
    }
  }
  if (maxUsed === null) {
    return { available: true, remainingPercent: null }
  }
  return {
    available: true,
    remainingPercent: Math.max(0, Math.min(100, Math.round(100 - maxUsed))),
  }
}

function buildSwitchOptions(
  sourceConfig: readonly ConfigOption[] | undefined,
  candidate: LimitBackupAccountCandidate,
  matchedModel: MatchedModelChoice,
): Record<string, string | boolean> {
  const options: Record<string, string | boolean> = {
    [matchedModel.optionId]: matchedModel.value,
  }
  if (!sourceConfig || !candidate.config) return options

  const sourceEffort = sourceConfig.find((o) => o.category === 'thought_level')
  const targetEffort =
    candidate.levels?.[matchedModel.value] ??
    candidate.config.find((o) => o.category === 'thought_level')
  if (sourceEffort && targetEffort && typeof sourceEffort.value === 'string') {
    if (isConfigValue(targetEffort, sourceEffort.value)) {
      options[targetEffort.id] = sourceEffort.value
    } else {
      const carried = carriedLevel(targetEffort, sourceEffort.value)
      if (carried !== null) options[targetEffort.id] = carried
    }
  }

  const sourceMode = sourceConfig.find((o) => o.category === 'mode')
  const targetMode = candidate.config.find((o) => o.category === 'mode')
  if (sourceMode && targetMode && isConfigValue(targetMode, sourceMode.value)) {
    options[targetMode.id] = sourceMode.value
  }

  return options
}

/**
 * Selects the first ready backup account in candidate order on the **same harness** that supports
 * the **same canonical model ID** and is not currently exhausted on that model's plan-limit windows.
 *
 * Returns `null` when no strictly verified backup account qualifies.
 */
export function selectLimitBackupAccount(
  input: SelectLimitBackupAccountInput,
): SelectedLimitBackupAccount | null {
  return limitBackupAccounts(input)[0] ?? null
}

/** Every account that `selectLimitBackupAccount` would accept, preserving candidate order. */
export function limitBackupAccounts(
  input: SelectLimitBackupAccountInput,
): SelectedLimitBackupAccount[] {
  const source = resolveSourceModelIdentity(input.sourceConfig, input.summaryModel)
  if (!source) return []

  const sourceHarness = harnessOf(input.currentAgentId)
  const eligible: SelectedLimitBackupAccount[] = []

  for (const candidate of input.candidates) {
    if (candidate.id === input.currentAgentId) continue
    if (input.excludeAgentIds?.has(candidate.id)) continue
    if (harnessOf(candidate.id) !== sourceHarness) continue
    if (!isCandidateAccountReady(candidate)) continue

    const targetModelConfig = candidate.config?.find(
      (option) => option.category === 'model' && option.type === 'select',
    )
    const matched = findMatchingModelChoice(targetModelConfig, source)
    if (!matched) continue

    const targetModelForLimits = modelOptionForValue(targetModelConfig, matched.value)
    if (!targetModelForLimits) continue
    const quota = modelQuotaAvailability(candidate.limits ?? [], targetModelForLimits, input.now)
    if (!quota.available) continue

    eligible.push({
      agentId: candidate.id,
      name: candidate.name,
      canonicalModelId: source.canonicalId,
      modelValue: matched.value,
      modelName: matched.name,
      remainingPercent: quota.remainingPercent,
      options: buildSwitchOptions(input.sourceConfig, candidate, matched),
    })
  }

  return eligible
}
