// Shared permission mode ranking and parent-to-child inheritance mapping across ranked and
// unranked harnesses. Used by both agent-host (authoritative enforcement and session startup)
// and renderer (optimistic initial mode display before a prepared sub-session answers).

import { ANTIGRAVITY_FULL_ACCESS, harnessOf, isFullAccessMode, type HarnessId } from './agents'
import { isConfigValue, type AgentId, type ConfigOption } from './thread'

/** What a mode lets an agent do without asking: 1 asks before any change, 4 never asks. */
export type ModeRank = 1 | 2 | 3 | 4

/** The rank of Full access modes across all ranked harnesses. */
export const FULL_ACCESS_RANK: ModeRank = 4

/** Harnesses whose permission modes Kettu ranks on a shared 1..4 scale. */
export type RankedHarness = 'claude-code' | 'codex' | 'deepseek' | 'antigravity'

/** Collaboration option id used by Codex for plan mode alongside its permission mode. */
export const CODEX_COLLABORATION_OPTION_ID = 'collaboration_mode'

const PLAN_MODE = 'plan'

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
    'agent-full-access': 4,
  },
  deepseek: {
    plan: 1,
    'read-only': 1,
    'workspace-write': 2,
    'danger-full-access': 4,
  },
  antigravity: {
    default: 1,
    plan: 1,
    'accept-edits': 2,
    auto: 3,
    [ANTIGRAVITY_FULL_ACCESS]: 4,
  },
}

/** Modes offered by each ranked harness, ordered narrow to wide (matching agent menus). */
const RANKED_MODES: Record<RankedHarness, readonly string[]> = {
  'claude-code': ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
  codex: ['read-only', 'workspace-write', 'agent', 'agent-full-access'],
  deepseek: ['plan', 'read-only', 'workspace-write', 'danger-full-access'],
  antigravity: ['default', 'accept-edits', 'auto', 'plan', ANTIGRAVITY_FULL_ACCESS],
}

export function isRankedHarness(harness: HarnessId): harness is RankedHarness {
  return Object.hasOwn(MODE_RANKS, harness)
}

/** A mode's rank on `harness`, or null when Kettu does not rank that mode id. */
export function permissionModeRank(harness: RankedHarness, mode: string): ModeRank | null {
  return Object.hasOwn(MODE_RANKS[harness], mode) ? MODE_RANKS[harness][mode]! : null
}

/** Offered mode ids of `harness`, narrow to wide. */
export function rankedModesOf(harness: RankedHarness): readonly string[] {
  return RANKED_MODES[harness]
}

/** The canonical permission mode option id of a ranked agent, or null for unranked harnesses. */
export function modeOptionIdFor(agentId: AgentId): string | null {
  return isRankedHarness(harnessOf(agentId)) ? 'mode' : null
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
  const planning =
    option.value === PLAN_MODE ||
    (harness === 'codex' &&
      config.some(
        (candidate) =>
          candidate.id === CODEX_COLLABORATION_OPTION_ID && candidate.value === PLAN_MODE,
      ))
  return { optionId: option.id, value: option.value, planning }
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

/** Widest non-plan mode of `harness` with rank <= `ceiling`, respecting full-access & offered choices. */
function widestAllowedRankedMode(
  harness: RankedHarness,
  ceiling: ModeRank,
  allowFullAccess: boolean,
  targetOption: ConfigOption | null,
): string | null {
  const candidates = RANKED_MODES[harness].filter((mode) => {
    if (mode === PLAN_MODE) return false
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
        const allowedFull = !isFullAccessMode(parentMode.value) || allowFullAccess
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
