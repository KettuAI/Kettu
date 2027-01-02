// The permission mode of a session another session's agent starts. Modes are ranked across
// harnesses by what runs without asking:
// - Within the same host and same project, a child session directly inherits its verified parent
//   session's current effective permission rank (including Full access when granted to the parent)
//   as both its ceiling and default, while still allowing a narrower mode to be chosen and never
//   escalating above the parent.
// - Across projects or hosts (or without a verified ranked parent session, such as plugins,
//   workflows, or unranked harnesses), Full access is never inherited automatically and the child
//   stays capped to STARTED_MAX (3) and the target agent's configured start mode.

import {
  ANTIGRAVITY_FULL_ACCESS,
  FULL_ACCESS_MODES,
  harnessOf,
  isFullAccessMode,
  type AgentId,
  type HarnessId,
} from '@shared/agents'
import {
  FULL_ACCESS_RANK,
  fullAccessModeId,
  isPlanMode,
  isRankedHarness,
  normalizeModeAlias,
  permissionModeRank,
  type ModeRank,
  type RankedHarness,
} from '@shared/permission-modes'
import { availableModes, modeDescription, modeName } from './claude/config'
import {
  DEFAULT_MODE as CODEX_DEFAULT,
  MODES as CODEX_MODES,
  modeOf as codexModeOf,
  type ModeId,
} from './codex/config'
import {
  DEFAULT_PRESET as DSH_DEFAULT,
  MODE_KEYS as DSH_KEYS,
  MODES as DSH_MODES,
  type Mode as DshMode,
} from './dsh/options'
import { tEnglish } from './i18n'
import { DEFAULT_OMP_MODE, OMP_MODE_KEYS, OMP_MODES, type OmpMode } from './acp/omp-access'
import { DEFAULT_PI_MODE, PI_MODE_KEYS, PI_MODES, type PiMode } from './pi/options'

export { FULL_ACCESS_RANK, fullAccessModeId, normalizeModeAlias, type ModeRank, type RankedHarness }

/** The widest rank a started session gets outside same-scope parent inheritance: full access never. */
export const STARTED_MAX: ModeRank = 3

/**
 * Server-verified scope relationship between a starter (parent) session and a target child session.
 * Full-access inheritance applies only under `'same-scope'` (same host and same project).
 */
export type StartedScope = 'same-scope' | 'cross-scope'

/** Server-verified identities used to decide whether a child inherits its parent's scope. */
export interface StartedScopeContext {
  verifiedParent: boolean
  parentHostId: string | null
  targetHostId: string | null
  parentProject: string | null
  targetProject: string | null
}

/**
 * Resolves the permission inheritance scope strictly from server-verified parent, host, and project
 * identities. Fails closed to `'cross-scope'` whenever any identity is missing or differs.
 */
export function resolveStartedScope(
  context: StartedScopeContext,
  sameProject: (a: string, b: string) => boolean,
): StartedScope {
  if (!context.verifiedParent) return 'cross-scope'
  if (context.parentHostId === null || context.targetHostId === null) return 'cross-scope'
  if (context.parentHostId !== context.targetHostId) return 'cross-scope'
  if (context.parentProject === null || context.targetProject === null) return 'cross-scope'
  return sameProject(context.parentProject, context.targetProject) ? 'same-scope' : 'cross-scope'
}

// agy's own modes, then Kettu's full access over its `--dangerously-skip-permissions`.
const AGY_MODES = ['default', 'accept-edits', 'auto', 'plan', ANTIGRAVITY_FULL_ACCESS] as const
type AgyMode = (typeof AGY_MODES)[number]
const AGY_KEYS: Record<AgyMode, 'default' | 'acceptEdits' | 'auto' | 'plan' | 'fullAccess'> = {
  default: 'default',
  'accept-edits': 'acceptEdits',
  auto: 'auto',
  plan: 'plan',
  [ANTIGRAVITY_FULL_ACCESS]: 'fullAccess',
}

// CodeBuddy Code's ACP permission modes, ordered narrow to wide.
const CODEBUDDY_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'] as const
const CODEBUDDY_MODE_KEYS = {
  default: 'default',
  acceptEdits: 'acceptEdits',
  plan: 'plan',
  auto: 'auto',
  dontAsk: 'dontAsk',
  bypassPermissions: 'bypassPermissions',
  fullAccess: 'fullAccess',
} as const
type CodebuddyMode = keyof typeof CODEBUDDY_MODE_KEYS

// Grok 经 ACP 扩展通知与 session/set_mode 托管的四档权限模式。
const GROK_MODES = ['default', 'auto', 'plan', 'bypassPermissions'] as const
type GrokMode = (typeof GROK_MODES)[number]

// Factory Droid ACP autonomy_level modes, ordered narrow to wide.
const DROID_MODES = ['normal', 'auto-low', 'auto-medium', 'spec', 'auto-high'] as const
const DROID_LABELS: Readonly<Record<(typeof DROID_MODES)[number], ModeLabel>> = {
  spec: { name: 'Spec', description: 'Plan changes without editing files or running commands.' },
  normal: { name: 'Normal', description: 'Ask before editing files or running commands.' },
  'auto-low': { name: 'Auto (Low)', description: 'Allow low-risk file edits without asking.' },
  'auto-medium': {
    name: 'Auto (Medium)',
    description: 'Allow file edits and routine development commands without asking.',
  },
  'auto-high': {
    name: 'Auto (High)',
    description: 'Allow edits and most commands automatically without Full access.',
  },
}

// The modes each harness's mode menu offers, narrow to wide.
const OFFERED: Record<RankedHarness, readonly string[]> = {
  'claude-code': availableModes(true),
  codex: CODEX_MODES.map((mode) => mode.id),
  deepseek: DSH_MODES,
  codebuddy: CODEBUDDY_MODES,
  antigravity: AGY_MODES,
  grok: GROK_MODES,
  pi: PI_MODES,
  omp: OMP_MODES,
  droid: DROID_MODES,
}

// A plan mode ends its turn waiting for the user to approve the plan.
const PLAN_MODE = 'plan'

// Unranked asking/read-only mode ids considered safe below Full access, ordered by clamping priority
// (preferring non-plan asking modes over plan when both are offered).
const SAFE_UNRANKED_ASKING_MODES: readonly string[] = [
  'default',
  'ask',
  'read-only',
  'read_only',
  'readonly',
]
const SAFE_UNRANKED_MODES: readonly string[] = [...SAFE_UNRANKED_ASKING_MODES, PLAN_MODE]

const UNRANKED_FULL_ACCESS_ALIASES: ReadonlySet<string> = new Set([
  ...FULL_ACCESS_MODES.map((mode) => mode.toLowerCase()),
  'full_access',
  'fullaccess',
  'full access',
  'always-approve',
  'always_approve',
  'bypass',
])

export function isRanked(harness: HarnessId): harness is RankedHarness {
  return isRankedHarness(harness)
}

/**
 * Effective permission rank ceiling for an unranked target harness:
 * - Under `'same-scope'`, inherits `starter` (or `FULL_ACCESS_RANK` for unranked owner starters).
 * - Under `'cross-scope'`, caps at `STARTED_MAX` (never Full access).
 */
export function unrankedCeiling(
  starter: ModeRank | null,
  scope: StartedScope = 'cross-scope',
): ModeRank {
  const maxRank: ModeRank = scope === 'same-scope' ? FULL_ACCESS_RANK : STARTED_MAX
  return Math.min(starter ?? maxRank, maxRank) as ModeRank
}

/** Whether a raw mode value names a Full access / never-ask mode on an unranked harness. */
export function isUnrankedFullAccessMode(mode: string, agent?: AgentId): boolean {
  const trimmed = mode.trim()
  const lower = trimmed.toLowerCase()
  if (agent !== undefined && harnessOf(agent) === 'kimi') {
    if (lower === 'auto') return true
    if (lower === 'yolo') return false
  }
  return isFullAccessMode(trimmed, agent) || UNRANKED_FULL_ACCESS_ALIASES.has(lower)
}

/** Whether an unranked harness mode id is an explicit read-only or asking mode. */
export function isSafeUnrankedMode(mode: string): boolean {
  return SAFE_UNRANKED_MODES.includes(mode.trim().toLowerCase())
}

/**
 * Whether an unranked harness mode id is allowed under `ceiling`:
 * - At `FULL_ACCESS_RANK` (same-scope Full access or unranked owner starter), every advertised
 *   mode is allowed.
 * - Below `FULL_ACCESS_RANK` (restricted rank 1..3 callers or any `cross-scope` caller), only
 *   explicit asking/read-only modes (`default`, `ask`, `read-only`, `plan`) are allowed so
 *   callers cannot escalate unranked harnesses into `yolo`, `act`, `build`, or write modes.
 */
export function unrankedModeAllowed(mode: string, ceiling: ModeRank, agent?: AgentId): boolean {
  if (ceiling >= FULL_ACCESS_RANK) return true
  if (isUnrankedFullAccessMode(mode, agent)) return false
  return isSafeUnrankedMode(mode)
}

/**
 * Picks the safest offered mode from an unranked harness's choices when clamping a restricted
 * sub-session (preferring non-plan asking modes such as `default`/`ask`/`read-only` over `plan`).
 */
export function safeUnrankedModeFrom(choices: readonly string[]): string | null {
  for (const preferred of SAFE_UNRANKED_MODES) {
    const matched = choices.find((choice) => choice.trim().toLowerCase() === preferred)
    if (matched !== undefined) return matched
  }
  return null
}

/**
 * Matches a caller-supplied mode string against an unranked harness's offered modes. Supports
 * exact id, case-insensitive id/name, and cross-harness Full access aliases such as
 * `"full-access"` (mapping to an explicit full-access mode, default execution mode such as
 * OpenCode `build` or Cline `act`, or a single unambiguous non-read-only mode). Callers must still
 * enforce `unrankedModeAllowed(matched.id, ceiling, agent)`.
 */
export function matchUnrankedMode<T extends { id: string; name: string }>(
  modes: readonly T[],
  value: string,
  agent?: AgentId,
): T | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const lower = trimmed.toLowerCase()
  const direct =
    modes.find((m) => m.id === trimmed) ??
    modes.find((m) => m.id.toLowerCase() === lower || m.name.toLowerCase() === lower)
  if (direct) return direct
  if (!isUnrankedFullAccessMode(trimmed, agent)) return undefined
  const explicitFull = modes.find((m) => isUnrankedFullAccessMode(m.id, agent))
  if (explicitFull) return explicitFull
  const harness = agent !== undefined ? harnessOf(agent) : null
  if (harness === 'opencode') {
    const build = modes.find((m) => m.id.toLowerCase() === 'build')
    if (build) return build
  } else if (harness === 'cline') {
    const act = modes.find((m) => m.id.toLowerCase() === 'act')
    if (act) return act
  }
  const nonSafe = modes.filter((m) => !isSafeUnrankedMode(m.id))
  return nonSafe.length === 1 ? nonSafe[0] : undefined
}

/** A mode's rank, or null for one Kettu does not know. */
export function modeRank(harness: RankedHarness, mode: string): ModeRank | null {
  return permissionModeRank(harness, mode)
}

/**
 * The rank a starter's mode holds the sessions it starts to: planning, a missing mode and one Kettu
 * does not know count as asking. Null for a starter whose modes Kettu cannot rank.
 */
export function starterRank(
  harness: HarnessId,
  mode: string | undefined,
  planning: boolean,
): ModeRank | null {
  if (!isRanked(harness)) return null
  if (planning || mode === undefined) return 1
  return modeRank(harness, mode) ?? 1
}

/**
 * The widest rank a started session may have:
 * - Under `'same-scope'` with a ranked starter (`starter !== null`), the child inherits the
 *   parent's current effective rank directly (including Full access rank 4).
 * - Under `'same-scope'` with an unranked top-level owner starter (`starter === null`), Kettu
 *   allows up to `FULL_ACCESS_RANK` (4) so the target agent's configured/requested mode can take
 *   effect without forcing an artificial Auto cap (still bounded by `allowFullAccess`).
 * - Under `'cross-scope'`, the child is bounded by the target agent's configured/default mode,
 *   the starter's rank (when known), and `STARTED_MAX` (3), so Full access never carries over
 *   across unverified or restricted boundaries.
 */
export function startedCeiling(
  starter: ModeRank | null,
  harness: RankedHarness,
  agentMode: string | null,
  scope: StartedScope = 'cross-scope',
): ModeRank {
  if (scope === 'same-scope') {
    return starter ?? FULL_ACCESS_RANK
  }
  const effective = agentMode ?? defaultMode(harness)
  const agent = modeRank(harness, effective) ?? 1
  return Math.min(starter ?? STARTED_MAX, agent, STARTED_MAX) as ModeRank
}

/**
 * The ceiling of a session's start: a plugin's is the mode the user allowed it, or else the one
 * the user's own new session of the agent starts in; any other starter's is `startedCeiling`.
 */
export function heldCeiling(
  hold: { starter: ModeRank | null; scope: StartedScope; byPlugin?: true },
  harness: RankedHarness,
  agentMode: string,
): ModeRank {
  if (hold.byPlugin) return hold.starter ?? modeRank(harness, agentMode) ?? 1
  return startedCeiling(hold.starter, harness, agentMode, hold.scope)
}

/**
 * The modes a started session may be given under `ceiling`, narrow to wide; never a plan mode.
 * Set `allowFullAccess: false` when the host environment cannot offer Full access for `harness`.
 */
export function startableModes(
  harness: RankedHarness,
  ceiling: ModeRank,
  options?: { allowFullAccess?: boolean },
): string[] {
  const allowFull = options?.allowFullAccess ?? true
  return OFFERED[harness].filter((mode) => {
    const rank = modeRank(harness, mode)
    if (isPlanMode(harness, mode) || rank === null || rank > ceiling) return false
    if (!allowFull && rank === FULL_ACCESS_RANK) return false
    return true
  })
}

/**
 * The default mode a same-scope child session inherits for `harness` given its parent's effective
 * rank `ceiling`: the widest startable mode of `harness` that does not exceed `ceiling`.
 */
export function inheritedMode(
  harness: RankedHarness,
  ceiling: ModeRank,
  options?: { allowFullAccess?: boolean },
): string {
  return startableModes(harness, ceiling, options).at(-1)!
}

/**
 * The mode a started session gets: `wanted` when it is one of the modes under the ceiling, else
 * the widest of them no wider than `wanted`.
 */
export function startedMode(
  harness: RankedHarness,
  wanted: string,
  ceiling: ModeRank,
  options?: { allowFullAccess?: boolean },
): string {
  const normalized = normalizeModeAlias(harness, wanted)
  const modes = startableModes(harness, ceiling, options)
  if (modes.includes(normalized)) return normalized
  const limit = Math.min(ceiling, modeRank(harness, normalized) ?? 1) as ModeRank
  // Each harness offers a mode of rank 1 that is no plan mode.
  return startableModes(harness, limit, options).at(-1)!
}

/**
 * The mode a harness's new session starts in when the user set none and its own settings files set
 * none. Callers that can resolve Claude Code's settings files should pass that resolved mode.
 */
export function defaultMode(harness: RankedHarness): string {
  switch (harness) {
    case 'codex':
      return CODEX_DEFAULT
    case 'deepseek':
      return DSH_DEFAULT
    case 'codebuddy':
      return 'default'
    case 'antigravity':
      return 'default'
    case 'grok':
      return 'default'
    case 'pi':
      return DEFAULT_PI_MODE
    case 'omp':
      return DEFAULT_OMP_MODE
    case 'droid':
      return 'normal'
    case 'claude-code':
      return 'default'
  }
}

export interface ModeLabel {
  name: string
  description: string
}

/** A mode's name and description, in English for agents; the id for a mode Kettu does not know. */
export function modeLabel(harness: RankedHarness, mode: string): ModeLabel {
  switch (harness) {
    case 'claude-code':
      return {
        name: modeName(mode, tEnglish),
        description: modeDescription(mode, tEnglish) ?? '',
      }
    case 'codex':
      return codexModeOf(mode) !== null
        ? {
            name: tEnglish(`codex.mode.${mode as ModeId}.name`),
            description: tEnglish(`codex.mode.${mode as ModeId}.description`),
          }
        : { name: mode, description: '' }
    case 'deepseek': {
      if (!Object.hasOwn(DSH_KEYS, mode)) return { name: mode, description: '' }
      const key = DSH_KEYS[mode as DshMode]
      return {
        name: tEnglish(`dsh.mode.${key}`),
        description: tEnglish(`dsh.mode.${key}Description`),
      }
    }
    case 'codebuddy': {
      if (!Object.hasOwn(CODEBUDDY_MODE_KEYS, mode)) return { name: mode, description: '' }
      const key = CODEBUDDY_MODE_KEYS[mode as CodebuddyMode]
      return {
        name: tEnglish(`codebuddy.mode.${key}.name`),
        description: tEnglish(`codebuddy.mode.${key}.description`),
      }
    }
    case 'antigravity': {
      if (!Object.hasOwn(AGY_KEYS, mode)) return { name: mode, description: '' }
      const key = AGY_KEYS[mode as AgyMode]
      return {
        name: tEnglish(`antigravity.mode.${key}.name`),
        description: tEnglish(`antigravity.mode.${key}.description`),
      }
    }
    case 'grok': {
      if (!(GROK_MODES as readonly string[]).includes(mode)) return { name: mode, description: '' }
      const key = mode as GrokMode
      return {
        name: tEnglish(`grok.mode.${key}.name`),
        description: tEnglish(`grok.mode.${key}.description`),
      }
    }
    case 'pi': {
      if (!Object.hasOwn(PI_MODE_KEYS, mode)) return { name: mode, description: '' }
      const key = PI_MODE_KEYS[mode as PiMode]
      return {
        name: tEnglish(`pi.mode.${key}.name`),
        description: tEnglish(`pi.mode.${key}.description`),
      }
    }
    case 'omp': {
      if (!Object.hasOwn(OMP_MODE_KEYS, mode)) return { name: mode, description: '' }
      const key = OMP_MODE_KEYS[mode as OmpMode]
      return {
        name: tEnglish(`omp.mode.${key}.name`),
        description: tEnglish(`omp.mode.${key}.description`),
      }
    }
    case 'droid':
      return Object.hasOwn(DROID_LABELS, mode)
        ? DROID_LABELS[mode as (typeof DROID_MODES)[number]]
        : { name: mode, description: '' }
  }
}
