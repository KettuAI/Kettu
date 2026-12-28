// Shared permission mode ranking and parent-to-child inheritance mapping across ranked and
// unranked harnesses. Used by both agent-host (authoritative enforcement and session startup)
// and renderer (optimistic initial mode display before a prepared sub-session answers).

import {
  ANTIGRAVITY_FULL_ACCESS,
  harnessOf,
  isAgentId,
  isFullAccessMode,
  isUnrestrictedSandboxMode,
  type HarnessId,
} from './agents'
import {
  isConfigValue,
  type AgentId,
  type ConfigOption,
  type PermissionKind,
  type ToolKind,
} from './thread'

/** Kettu-synthesized option id for session-scoped "Always allow in this session". */
export const KETTU_ALLOW_SESSION_OPTION_ID = '__kettu_allow_session__'

/** Kettu-synthesized option id for Bot-scoped persistent MCP tool authorization ("Always allow for this Bot"). */
export const KETTU_ALLOW_BOT_MCP_OPTION_ID = '__kettu_allow_bot_mcp__'

/** Cross-harness workflow permission tiers ordered narrow to wide (matching ModeRank 1..4). */
export const WORKFLOW_PERMISSION_MODES = ['ask', 'accept-edits', 'auto', 'full-access'] as const
export type WorkflowPermissionMode = (typeof WORKFLOW_PERMISSION_MODES)[number]

/**
 * Authoritative task-level permission policy captured when a workflow task starts, persisted on
 * the task record and resolved safely for each step session across harnesses.
 */
export interface TaskPermissionPolicy {
  /** Whether the policy was explicitly chosen by the user or inherited from the source session. */
  source: 'explicit' | 'inherited'
  /** Cross-harness permission level when known; null only for unranked non-full-access modes or ceiling-only policies. */
  level: WorkflowPermissionMode | null
  /** Source agent id when captured from a specific harness (preserves exact same-harness mode). */
  agentId?: AgentId
  /** Exact mode id captured on `agentId` (never `'plan'` on ranked harnesses). */
  mode?: string
  /** True when narrowed to explicit read-only enforcement (e.g. step `options.permission: read-only`). */
  readOnly?: boolean
  /**
   * Optional upper bound from a step-declared `options.permission` ceiling when no ranked base
   * level was known yet (null or unranked base). Acts strictly as a ceiling when resolving the
   * target agent's default mode and never widens a narrower base or default.
   */
  ceiling?: WorkflowPermissionMode
}

/** Strategy used when the user chooses "Always allow in this session" on a permission card. */
export type SessionAlwaysAllowAction =
  { kind: 'gate' } | { kind: 'mode'; optionId: string; value: string }

/** What a mode lets an agent do without asking: 1 asks before any change, 4 never asks. */
export type ModeRank = 1 | 2 | 3 | 4

/** The rank of Full access modes across all ranked harnesses. */
export const FULL_ACCESS_RANK: ModeRank = 4

/** Harnesses whose permission modes Kettu ranks on a shared 1..4 scale. */
export type RankedHarness =
  | 'claude-code'
  | 'codex'
  | 'deepseek'
  | 'codebuddy'
  | 'antigravity'
  | 'grok'
  | 'pi'
  | 'omp'
  | 'droid'

/** Collaboration option id used by Codex for plan mode alongside its permission mode. */
export const CODEX_COLLABORATION_OPTION_ID = 'collaboration_mode'

/** Permission mode option id used by Factory Droid over ACP. */
export const DROID_MODE_OPTION_ID = 'autonomy_level'

const PLAN_MODE = 'plan'
const DROID_PLAN_MODE = 'spec'

/** Whether `mode` is a read-only planning mode on `harness`. */
export function isPlanMode(harness: HarnessId, mode: string): boolean {
  return mode === PLAN_MODE || (harness === 'droid' && mode === DROID_PLAN_MODE)
}

const MODE_RANKS: Record<RankedHarness, Readonly<Record<string, ModeRank>>> = {
  'claude-code': {
    plan: 1,
    default: 1,
    dontAsk: 1,
    acceptEdits: 2,
    auto: 3,
    bypassPermissions: 4,
  },
  codex: {
    'read-only': 1,
    'workspace-write': 2,
    agent: 3,
    'danger-full-access-ask': 3,
    'agent-full-access': 4,
  },
  deepseek: {
    plan: 1,
    'read-only': 1,
    'workspace-write': 2,
    'danger-full-access': 4,
  },
  codebuddy: {
    plan: 1,
    default: 1,
    dontAsk: 1,
    acceptEdits: 2,
    auto: 3,
    bypassPermissions: 4,
    fullAccess: 4,
  },
  antigravity: {
    default: 1,
    plan: 1,
    'accept-edits': 2,
    auto: 3,
    [ANTIGRAVITY_FULL_ACCESS]: 4,
  },
  grok: {
    plan: 1,
    default: 1,
    auto: 3,
    bypassPermissions: 4,
  },
  pi: {
    default: 1,
    'accept-edits': 2,
    auto: 3,
    plan: 1,
    'full-access': 4,
  },
  omp: {
    default: 1,
    auto: 3,
    plan: 1,
    'full-access': 4,
  },
  droid: {
    spec: 1,
    normal: 1,
    'auto-low': 2,
    'auto-medium': 2,
    'auto-high': 3,
  },
}

/** Modes offered by each ranked harness, ordered narrow to wide (matching agent menus). */
const RANKED_MODES: Record<RankedHarness, readonly string[]> = {
  'claude-code': ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
  codex: ['read-only', 'workspace-write', 'agent', 'agent-full-access'],
  deepseek: ['plan', 'read-only', 'workspace-write', 'danger-full-access'],
  codebuddy: ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
  antigravity: ['default', 'accept-edits', 'auto', 'plan', ANTIGRAVITY_FULL_ACCESS],
  grok: ['default', 'auto', 'plan', 'bypassPermissions'],
  pi: ['default', 'accept-edits', 'auto', 'plan', 'full-access'],
  omp: ['default', 'auto', 'plan', 'full-access'],
  droid: ['normal', 'auto-low', 'auto-medium', 'spec', 'auto-high'],
}

export function isRankedHarness(harness: HarnessId): harness is RankedHarness {
  return Object.hasOwn(MODE_RANKS, harness)
}

/** Returns the harness's native Full access mode id, or null when the harness offers none. */
export function fullAccessModeId(harness: RankedHarness): string | null {
  switch (harness) {
    case 'claude-code':
      return 'bypassPermissions'
    case 'codex':
      return 'agent-full-access'
    case 'deepseek':
      return 'danger-full-access'
    case 'codebuddy':
      return 'bypassPermissions'
    case 'antigravity':
      return ANTIGRAVITY_FULL_ACCESS
    case 'grok':
      return 'bypassPermissions'
    case 'pi':
      return 'full-access'
    case 'omp':
      return 'full-access'
    case 'droid':
      return null
  }
}

const MODE_TIER_ALIASES: Readonly<Record<string, WorkflowPermissionMode>> = {
  ask: 'ask',
  default: 'ask',
  'read-only': 'ask',
  read_only: 'ask',
  readonly: 'ask',
  'accept-edits': 'accept-edits',
  accept_edits: 'accept-edits',
  'accept edits': 'accept-edits',
  acceptedits: 'accept-edits',
  'workspace-write': 'accept-edits',
  workspace_write: 'accept-edits',
  auto: 'auto',
  agent: 'auto',
  'full-access': 'full-access',
  full_access: 'full-access',
  'full access': 'full-access',
  fullaccess: 'full-access',
  bypasspermissions: 'full-access',
  'bypass-permissions': 'full-access',
  bypass_permissions: 'full-access',
  'always-approve': 'full-access',
  always_approve: 'full-access',
  'agent-full-access': 'full-access',
  'danger-full-access': 'full-access',
}

/**
 * Normalizes cross-harness permission mode aliases (ask, accept-edits, auto, full-access, and
 * common native synonyms) to the target ranked harness's equivalent non-plan mode id. Exact native
 * mode ids on `harness` are preserved unchanged.
 */
export function normalizeModeAlias(harness: RankedHarness, value: string): string {
  const trimmed = value.trim()
  if (permissionModeRank(harness, trimmed) !== null) return trimmed
  const tier = MODE_TIER_ALIASES[trimmed.toLowerCase()]
  if (!tier) return trimmed
  if (tier === 'full-access') return fullAccessModeId(harness) ?? trimmed
  return widestAllowedRankedMode(harness, WORKFLOW_MODE_RANKS[tier], false, null) ?? trimmed
}

/** A mode's rank on `harness`, or null when Kettu does not rank that mode id. */
export function permissionModeRank(harness: RankedHarness, mode: string): ModeRank | null {
  return Object.hasOwn(MODE_RANKS[harness], mode) ? MODE_RANKS[harness][mode]! : null
}

/** Whether a raw permission mode value represents an explicit read-only mode. */
export function isReadOnlyModeValue(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false
  const normalized = value.trim().toLowerCase()
  return normalized === 'read-only' || normalized === 'read_only' || normalized === 'readonly'
}

/** 校验某原生权限模式是否在 Bot 对话入口上限（read / write / commands / full）允许范围内。 */
export function botModeAllowedByCeiling(
  agentId: AgentId,
  mode: string,
  ceiling: 'read' | 'write' | 'commands' | 'full',
): boolean {
  if (ceiling === 'full') return true
  if (isFullAccessMode(mode, agentId) || isUnrestrictedSandboxMode(mode)) return false
  const harness = harnessOf(agentId)
  if (isRankedHarness(harness)) {
    const rank = permissionModeRank(harness, mode)
    const maxRank: ModeRank = ceiling === 'read' ? 1 : ceiling === 'write' ? 2 : 3
    return rank !== null ? rank <= maxRank : ceiling !== 'read'
  }
  if (ceiling === 'read') {
    return mode === 'plan' || mode === 'read-only' || mode === 'ask' || mode === 'default'
  }
  return true
}

/** Offered mode ids of `harness`, narrow to wide. */
export function rankedModesOf(harness: RankedHarness): readonly string[] {
  return RANKED_MODES[harness]
}

/** The canonical permission mode option id of a ranked agent, or null for unranked harnesses. */
export function modeOptionIdFor(agentId: AgentId): string | null {
  const harness = harnessOf(agentId)
  if (harness === 'droid') return DROID_MODE_OPTION_ID
  return isRankedHarness(harness) ? 'mode' : null
}

/** Effective permission mode extracted from a session's config options. */
export interface EffectiveMode {
  optionId: string
  value: string
  planning: boolean
}

/** Reads a session's current effective permission mode option from its config list. */
export function effectiveModeOf(
  agentId: AgentId,
  config: readonly ConfigOption[],
): EffectiveMode | null {
  const harness = harnessOf(agentId)
  const knownId = modeOptionIdFor(agentId)
  const option = config.find((candidate) =>
    knownId === null
      ? candidate.category === 'mode' && candidate.type === 'select'
      : candidate.id === knownId,
  )
  if (!option || typeof option.value !== 'string') return null
  // When an in-turn Full access upgrade is pending restart (e.g. Antigravity), the active turn
  // already auto-approves permissions, so treat the pending Full access mode as effective too.
  const effectiveValue =
    option.pending &&
    typeof option.pending.value === 'string' &&
    isFullAccessMode(option.pending.value, agentId)
      ? option.pending.value
      : option.value
  const planning =
    isPlanMode(harness, effectiveValue) ||
    (harness === 'codex' &&
      config.some(
        (candidate) =>
          candidate.id === CODEX_COLLABORATION_OPTION_ID && candidate.value === PLAN_MODE,
      ))
  return { optionId: option.id, value: effectiveValue, planning }
}

/** Finds the target mode option in `config`, if present. */
function targetModeOptionOf(
  targetAgentId: AgentId,
  targetConfig: readonly ConfigOption[] | undefined,
  preferredId?: string,
): ConfigOption | null {
  if (!targetConfig) return null
  const knownId = modeOptionIdFor(targetAgentId)
  if (knownId !== null) {
    return targetConfig.find((o) => o.id === knownId && o.type === 'select') ?? null
  }
  if (preferredId !== undefined) {
    const exact = targetConfig.find((o) => o.id === preferredId && o.type === 'select')
    if (exact) return exact
  }
  const modes = targetConfig.filter((o) => o.category === 'mode' && o.type === 'select')
  return modes.length === 1 ? modes[0]! : null
}

/** Unranked asking/read-only mode ids considered safe below Full access, ordered by clamping priority. */
const SAFE_UNRANKED_MODES: readonly string[] = [
  'default',
  'ask',
  'read-only',
  'read_only',
  'readonly',
  PLAN_MODE,
]

/** Whether an unranked harness mode id is an explicit asking or read-only mode. */
export function isSafeUnrankedModeValue(mode: string): boolean {
  return SAFE_UNRANKED_MODES.includes(mode.trim().toLowerCase())
}

/** Picks the safest offered mode from an unranked harness's choices (preferring asking over plan). */
export function safeUnrankedModeValue(choices: readonly string[]): string | null {
  for (const preferred of SAFE_UNRANKED_MODES) {
    const matched = choices.find((choice) => choice.trim().toLowerCase() === preferred)
    if (matched !== undefined) return matched
  }
  return null
}

/** Widest non-plan mode of `harness` with rank <= `ceiling`, respecting full-access & offered choices. */
export function widestAllowedRankedMode(
  harness: RankedHarness,
  ceiling: ModeRank,
  allowFullAccess: boolean,
  targetOption: ConfigOption | null,
): string | null {
  const candidates = RANKED_MODES[harness].filter((mode) => {
    if (isPlanMode(harness, mode)) return false
    const rank = permissionModeRank(harness, mode)
    if (rank === null || rank > ceiling) return false
    if (!allowFullAccess && rank === FULL_ACCESS_RANK) return false
    if (targetOption && !isConfigValue(targetOption, mode)) return false
    return true
  })
  return candidates.at(-1) ?? null
}

/**
 * Resolves the permission mode a child sub-session should inherit from its parent session:
 * - Same ranked harness: preserves the parent's exact mode when supported (clamping safely when
 *   full access is unavailable, when Codex is in collaboration plan mode, or when the target
 *   config does not offer that exact mode).
 * - Cross ranked harnesses: maps the parent's effective permission rank to the widest mode on
 *   the target harness that never widens beyond the parent's rank.
 * - Unranked target harness: preserves the exact mode when the parent uses the same harness and
 *   the target offers that value; otherwise returns null so the target's own default applies.
 */
export function resolveInheritedParentMode(input: {
  parentAgentId: AgentId
  parentConfig: readonly ConfigOption[]
  targetAgentId: AgentId
  targetConfig?: readonly ConfigOption[]
  allowFullAccess?: boolean
}): { optionId: string; value: string } | null {
  const { parentAgentId, parentConfig, targetAgentId, targetConfig, allowFullAccess = true } = input
  const parentMode = effectiveModeOf(parentAgentId, parentConfig)
  if (!parentMode) return null

  const parentHarness = harnessOf(parentAgentId)
  const targetHarness = harnessOf(targetAgentId)
  const targetOption = targetModeOptionOf(targetAgentId, targetConfig, parentMode.optionId)

  if (isRankedHarness(targetHarness)) {
    const optionId = targetOption?.id ?? modeOptionIdFor(targetAgentId)!
    if (parentHarness === targetHarness) {
      // Codex collaboration plan mode narrows effective permissions to rank 1; never widen it.
      if (parentHarness === 'codex' && parentMode.planning) {
        const clamped = widestAllowedRankedMode(targetHarness, 1, allowFullAccess, targetOption)
        return clamped ? { optionId, value: clamped } : null
      }
      const rank = permissionModeRank(targetHarness, parentMode.value)
      if (rank !== null) {
        const requiresFullAccess =
          isFullAccessMode(parentMode.value, targetAgentId) ||
          isUnrestrictedSandboxMode(parentMode.value)
        const allowedFull = !requiresFullAccess || allowFullAccess
        if (allowedFull && (!targetOption || isConfigValue(targetOption, parentMode.value))) {
          return { optionId, value: parentMode.value }
        }
        const clamped = widestAllowedRankedMode(targetHarness, rank, allowFullAccess, targetOption)
        return clamped ? { optionId, value: clamped } : null
      }
      // Unknown mode id on a ranked harness fails closed to rank 1.
      const fallback = widestAllowedRankedMode(targetHarness, 1, allowFullAccess, targetOption)
      return fallback ? { optionId, value: fallback } : null
    }

    if (!isRankedHarness(parentHarness)) return null
    const parentRank: ModeRank = parentMode.planning
      ? 1
      : (permissionModeRank(parentHarness, parentMode.value) ?? 1)
    const mapped = widestAllowedRankedMode(targetHarness, parentRank, allowFullAccess, targetOption)
    return mapped ? { optionId, value: mapped } : null
  }

  // Unranked target harness: only carry over when sharing the same harness.
  if (parentHarness !== targetHarness) return null
  if (!targetConfig) {
    return { optionId: parentMode.optionId, value: parentMode.value }
  }
  if (targetOption && isConfigValue(targetOption, parentMode.value)) {
    return { optionId: targetOption.id, value: parentMode.value }
  }
  return null
}

const WORKFLOW_MODE_RANKS: Readonly<Record<WorkflowPermissionMode, ModeRank>> = {
  ask: 1,
  'accept-edits': 2,
  auto: 3,
  'full-access': 4,
}

const RANK_TO_WORKFLOW_MODE: Readonly<Record<ModeRank, WorkflowPermissionMode>> = {
  1: 'ask',
  2: 'accept-edits',
  3: 'auto',
  4: 'full-access',
}

export function isWorkflowPermissionMode(value: unknown): value is WorkflowPermissionMode {
  return (
    typeof value === 'string' && (WORKFLOW_PERMISSION_MODES as readonly string[]).includes(value)
  )
}

export function workflowPermissionRank(mode: WorkflowPermissionMode): ModeRank {
  return WORKFLOW_MODE_RANKS[mode]
}

export function workflowPermissionForRank(rank: ModeRank): WorkflowPermissionMode {
  return RANK_TO_WORKFLOW_MODE[rank]
}

/**
 * Resolves the effective permission policy for an individual workflow step:
 * an explicit per-step `permissionMode` override takes precedence (including narrowing from a
 * wider task policy such as full-access -> auto); otherwise the task's policy is inherited.
 */
export function resolveStepPermissionPolicy(
  taskPolicy: TaskPermissionPolicy | null,
  stepOverride?: WorkflowPermissionMode | null,
): TaskPermissionPolicy | null {
  if (stepOverride !== undefined && stepOverride !== null) {
    return { source: 'explicit', level: stepOverride }
  }
  return taskPolicy
}

/**
 * Narrows a task permission policy by a step-declared ceiling without ever widening beyond the
 * task policy. When `cap` asks for a broader tier than `base`, `base` is returned unchanged.
 * For null or unranked bases (`level === null`), records the ceiling without turning it into a
 * granted `level` and preserves any unranked `agentId`/`mode`.
 */
export function narrowTaskPermissionPolicy(
  base: TaskPermissionPolicy | null,
  cap: { level: WorkflowPermissionMode; readOnly?: boolean } | null,
): TaskPermissionPolicy | null {
  if (!cap) return base
  if (!base) {
    if (cap.readOnly) {
      return {
        source: 'explicit',
        level: 'ask',
        readOnly: true,
      }
    }
    return {
      source: 'explicit',
      level: null,
      ceiling: cap.level,
    }
  }
  if (base.level === null) {
    const ceiling =
      base.ceiling !== undefined &&
      workflowPermissionRank(base.ceiling) < workflowPermissionRank(cap.level)
        ? base.ceiling
        : cap.level
    const readOnly = base.readOnly === true || cap.readOnly === true
    return {
      ...base,
      ceiling,
      ...(readOnly ? { readOnly: true } : {}),
    }
  }
  const baseRank = workflowPermissionRank(base.level)
  const capRank = workflowPermissionRank(cap.level)
  if (capRank < baseRank) {
    return {
      source: 'explicit',
      level: cap.level,
      ...(cap.readOnly ? { readOnly: true } : {}),
    }
  }
  if (capRank === baseRank && cap.readOnly && !base.readOnly) {
    return { ...base, readOnly: true }
  }
  return base
}

/**
 * Whether `policy` has no ranked level applicable to `targetAgentId` and should fall back to
 * `targetAgentId`'s configured default mode before applying any step ceiling.
 */
export function needsStepDefaultPermissionFallback(
  policy: TaskPermissionPolicy | null,
  targetAgentId: AgentId,
): boolean {
  return (
    policy === null ||
    (policy.level === null &&
      (policy.agentId === undefined || harnessOf(policy.agentId) !== harnessOf(targetAgentId)))
  )
}

/**
 * Combines a resolved agent default `fallback` with any `ceiling` / `readOnly` cap carried on
 * `policy`, narrowing without ever widening beyond the agent default.
 */
export function applyStepDefaultPermissionFallback(
  policy: TaskPermissionPolicy | null,
  fallback: TaskPermissionPolicy | null,
): TaskPermissionPolicy | null {
  if (fallback === null) return policy
  const cap =
    policy?.ceiling !== undefined
      ? { level: policy.ceiling, ...(policy.readOnly ? { readOnly: true } : {}) }
      : policy?.readOnly === true
        ? { level: 'ask' as const, readOnly: true }
        : null
  return cap !== null ? narrowTaskPermissionPolicy(fallback, cap) : fallback
}

/**
 * Resolves a workflow step's effective permission policy from an explicit pin override, the task
 * policy, an optional agent-default fallback, and any step-declared ceiling cap.
 */
export function resolveStepEffectivePermission(
  taskPolicy: TaskPermissionPolicy | null,
  override: WorkflowPermissionMode | null,
  fallback: TaskPermissionPolicy | null,
  cap: { level: WorkflowPermissionMode; readOnly?: boolean } | null,
): TaskPermissionPolicy | null {
  if (override !== null) return resolveStepPermissionPolicy(taskPolicy, override)
  const base = applyStepDefaultPermissionFallback(taskPolicy, fallback)
  return cap ? narrowTaskPermissionPolicy(base, cap) : resolveStepPermissionPolicy(base, null)
}

/**
 * Computes the effective cross-harness permission level governing a workflow step session from its
 * live config and persisted task policy. Plan mode and read-only policies always clamp to `'ask'`,
 * and any unranked ceiling narrows without widening.
 */
export function effectiveTaskPermissionLevel(input: {
  agentId: AgentId
  config?: readonly ConfigOption[]
  policy?: TaskPermissionPolicy | null
}): WorkflowPermissionMode | null {
  const harness = harnessOf(input.agentId)
  const effective = input.config ? effectiveModeOf(input.agentId, input.config) : null
  if (effective?.planning) return 'ask'
  if (input.policy?.readOnly) return 'ask'
  const baseLevel =
    input.policy?.level ??
    (effective && isRankedHarness(harness)
      ? (() => {
          const rank = permissionModeRank(harness, effective.value)
          return rank !== null ? workflowPermissionForRank(rank) : null
        })()
      : null)
  const ceiling = input.policy?.ceiling
  if (baseLevel !== null) {
    if (
      ceiling !== undefined &&
      workflowPermissionRank(ceiling) < workflowPermissionRank(baseLevel)
    ) {
      return ceiling
    }
    return baseLevel
  }
  if (ceiling === 'ask' || ceiling === 'accept-edits') return ceiling
  return null
}

/** Validates a persisted `TaskPermissionPolicy` record. */
export function isTaskPermissionPolicy(value: unknown): value is TaskPermissionPolicy {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  if (o.source !== 'explicit' && o.source !== 'inherited') return false
  if (o.level !== null && !isWorkflowPermissionMode(o.level)) return false
  if (o.agentId !== undefined && !isAgentId(o.agentId)) return false
  if (
    o.mode !== undefined &&
    (typeof o.mode !== 'string' || o.mode.length === 0 || o.mode.length > 128)
  ) {
    return false
  }
  if (o.readOnly !== undefined && typeof o.readOnly !== 'boolean') return false
  if (o.ceiling !== undefined && !isWorkflowPermissionMode(o.ceiling)) return false
  return true
}

/**
 * Captures a task-level permission policy snapshot from an originating session's live or stored
 * config options. Planning modes are safely clamped to rank 1 (`'ask'`) without carrying `'plan'`
 * into workflow steps.
 */
export function captureTaskPermissionFromConfig(
  agentId: AgentId,
  config: readonly ConfigOption[],
  source: TaskPermissionPolicy['source'] = 'inherited',
): TaskPermissionPolicy | null {
  const effective = effectiveModeOf(agentId, config)
  if (!effective) return null
  const harness = harnessOf(agentId)
  if (isRankedHarness(harness)) {
    if (effective.planning) {
      return { source, level: 'ask', agentId }
    }
    const rank = permissionModeRank(harness, effective.value)
    if (rank === null) {
      return { source, level: 'ask', agentId }
    }
    return {
      source,
      level: workflowPermissionForRank(rank),
      agentId,
      mode: effective.value,
    }
  }
  return {
    source,
    level: null,
    agentId,
    mode: effective.value,
  }
}

/**
 * Builds an explicit task-level permission policy from either a cross-harness preset
 * (`permissionMode`) or a specific agent's mode id (e.g. chosen on New session's composer).
 */
export function explicitTaskPermission(input: {
  permissionMode?: WorkflowPermissionMode
  agentId?: AgentId
  mode?: string
}): TaskPermissionPolicy | null {
  if (input.permissionMode !== undefined) {
    return { source: 'explicit', level: input.permissionMode }
  }
  if (!input.agentId || !input.mode) return null
  const harness = harnessOf(input.agentId)
  if (isRankedHarness(harness)) {
    if (isPlanMode(harness, input.mode)) {
      return { source: 'explicit', level: 'ask', agentId: input.agentId }
    }
    const rank = permissionModeRank(harness, input.mode)
    if (rank === null) {
      return { source: 'explicit', level: 'ask', agentId: input.agentId }
    }
    return {
      source: 'explicit',
      level: workflowPermissionForRank(rank),
      agentId: input.agentId,
      mode: input.mode,
    }
  }
  return {
    source: 'explicit',
    level: null,
    agentId: input.agentId,
    mode: input.mode,
  }
}

/**
 * Resolves a task-level permission policy into the concrete mode option (or Pi full-access gate
 * flag) for a workflow step running on `targetAgentId`. Never returns `'plan'` and never widens
 * beyond `policy` or the target harness's supported capabilities.
 */
export function resolveWorkflowStepPermission(input: {
  policy: TaskPermissionPolicy | null
  targetAgentId: AgentId
  targetConfig?: readonly ConfigOption[]
  allowFullAccess?: boolean
}): { mode: { optionId: string; value: string } | null; fullAccess: boolean } {
  const { policy, targetAgentId, targetConfig, allowFullAccess = true } = input
  if (!policy) return { mode: null, fullAccess: false }

  const targetHarness = harnessOf(targetAgentId)
  const sourceHarness = policy.agentId ? harnessOf(policy.agentId) : null
  const targetOption = targetModeOptionOf(targetAgentId, targetConfig)

  if (isRankedHarness(targetHarness)) {
    const optionId = targetOption?.id ?? modeOptionIdFor(targetAgentId)!
    if (policy.readOnly === true) {
      const clamped = widestAllowedRankedMode(targetHarness, 1, false, targetOption)
      return {
        mode: clamped ? { optionId, value: clamped } : null,
        fullAccess: false,
      }
    }
    if (
      sourceHarness === targetHarness &&
      policy.mode !== undefined &&
      !isPlanMode(targetHarness, policy.mode)
    ) {
      const rank = permissionModeRank(targetHarness, policy.mode)
      if (rank !== null) {
        const requiresFullAccess =
          isFullAccessMode(policy.mode, targetAgentId) || isUnrestrictedSandboxMode(policy.mode)
        const allowedFull = !requiresFullAccess || allowFullAccess
        if (allowedFull && (!targetOption || isConfigValue(targetOption, policy.mode))) {
          return {
            mode: { optionId, value: policy.mode },
            fullAccess: isFullAccessMode(policy.mode, targetAgentId),
          }
        }
        const clamped = widestAllowedRankedMode(targetHarness, rank, allowFullAccess, targetOption)
        return {
          mode: clamped ? { optionId, value: clamped } : null,
          fullAccess: clamped !== null && isFullAccessMode(clamped, targetAgentId),
        }
      }
      const fallback = widestAllowedRankedMode(targetHarness, 1, allowFullAccess, targetOption)
      return { mode: fallback ? { optionId, value: fallback } : null, fullAccess: false }
    }

    if (policy.level === null) return { mode: null, fullAccess: false }
    const rank = workflowPermissionRank(policy.level)
    const mapped = widestAllowedRankedMode(targetHarness, rank, allowFullAccess, targetOption)
    return {
      mode: mapped ? { optionId, value: mapped } : null,
      fullAccess: mapped !== null && isFullAccessMode(mapped, targetAgentId),
    }
  }

  // Other unranked target harnesses: only carry over an exact mode on the same harness.
  if (sourceHarness !== targetHarness || policy.mode === undefined) {
    return { mode: null, fullAccess: false }
  }
  const disallowsFull =
    !allowFullAccess ||
    policy.readOnly === true ||
    (policy.ceiling !== undefined && policy.ceiling !== 'full-access') ||
    (policy.level !== null && policy.level !== 'full-access')
  if (
    disallowsFull &&
    (isFullAccessMode(policy.mode, targetAgentId) || isUnrestrictedSandboxMode(policy.mode))
  ) {
    return { mode: null, fullAccess: false }
  }
  if (!targetConfig) {
    return { mode: { optionId: 'mode', value: policy.mode }, fullAccess: false }
  }
  if (targetOption && isConfigValue(targetOption, policy.mode)) {
    return { mode: { optionId: targetOption.id, value: policy.mode }, fullAccess: false }
  }
  return { mode: null, fullAccess: false }
}

/**
 * Determines whether Kettu can safely offer "Always allow in this session" on a pending tool
 * permission request that lacks a protocol-provided `allow_always` option, strictly respecting
 * session scope boundaries and real harness capabilities.
 */
export function resolveSessionAlwaysAllowAction(input: {
  agentId: AgentId
  origin: string
  config: readonly ConfigOption[]
  hasRoutineScope: boolean
  routineTurnEnded?: boolean
  isAutoFix?: boolean
  isPlainToolRequest: boolean
  toolKind?: ToolKind
  risk: 'safe' | 'risky' | 'destructive'
  heuristicRisky: boolean
  options: readonly { id: string; kind: PermissionKind }[]
  allowFullAccess?: boolean
  hasEnforcedGate?: boolean
}): SessionAlwaysAllowAction | null {
  const {
    agentId,
    origin,
    config,
    hasRoutineScope,
    routineTurnEnded = false,
    isAutoFix = false,
    isPlainToolRequest,
    toolKind,
    risk,
    heuristicRisky,
    options,
    allowFullAccess = true,
    hasEnforcedGate = false,
  } = input

  if (!isPlainToolRequest) return null
  if (risk === 'destructive' || heuristicRisky) return null
  if (!options.some((o) => o.kind === 'allow_once')) return null
  if (options.some((o) => o.kind === 'allow_always')) return null
  if (
    (origin === 'routine' && !routineTurnEnded) ||
    origin === 'bot_work' ||
    origin === 'subagent' ||
    hasRoutineScope ||
    isAutoFix
  ) {
    return null
  }

  const harness = harnessOf(agentId)

  if (!isRankedHarness(harness)) return null

  const modeId = modeOptionIdFor(agentId)
  const option = config.find((o) => o.id === modeId && o.type === 'select')
  if (!option) {
    // Kettu-gated Pi sessions without a live mode config option (workflow steps, or delegated
    // user sub-sessions while Pi permission modes are off) still enforce tool permissions
    // in-process through Kettu's gate, so fall back to the session gate allow (restricted to
    // safe requests on user sub-sessions so sensitive/risky prompts stay guarded).
    if (harness === 'pi' && origin === 'task') return { kind: 'gate' }
    return harness === 'pi' && origin === 'user' && hasEnforcedGate && risk === 'safe'
      ? { kind: 'gate' }
      : null
  }
  if (option.idleOnly || typeof option.value !== 'string') return null

  const effective = effectiveModeOf(agentId, config)

  // Antigravity switching into Full access requires a process restart with strict deadlock guards;
  // only offer switching from default/accept-edits into managed Auto mode (no restart required).
  if (harness === 'antigravity') {
    if (
      !effective?.planning &&
      (option.value === 'default' || option.value === 'accept-edits') &&
      isConfigValue(option, 'auto')
    ) {
      return { kind: 'mode', optionId: option.id, value: 'auto' }
    }
    return null
  }

  // While Pi or OMP is in read-only Plan mode, never offer to jump directly into Full access from
  // a permission prompt; the user exits Plan mode via the Plan approval card or mode picker.
  if ((harness === 'pi' || harness === 'omp') && effective?.planning) {
    return null
  }

  const currentRank: ModeRank = effective?.planning
    ? 1
    : (permissionModeRank(harness, option.value) ?? 1)
  const target = widestAllowedRankedMode(harness, FULL_ACCESS_RANK, allowFullAccess, option)
  if (!target) return null
  const targetRank = permissionModeRank(harness, target) ?? 1
  if (targetRank <= currentRank) return null
  // Rank 2 (accept-edits / workspace-write) only auto-approves edits; do not promise session-wide
  // auto-approval on commands or external tools when no broader mode (rank >= 3) is offered.
  if (targetRank <= 2 && toolKind !== 'edit') return null

  return { kind: 'mode', optionId: option.id, value: target }
}
