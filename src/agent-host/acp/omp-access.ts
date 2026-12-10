// Kettu-managed permission modes and deterministic host-side approval policy for OMP (`omp acp`).
//
// Upstream `omp acp` exposes only `default` and `plan` modes while gating `bash`, `delete`,
// `move`, and destructive `edit` calls via ACP `session/request_permission`. Kettu adds `auto`
// (default for interactive sessions) and `full-access` in-process with zero restarts:
// - `default`: forwards every OMP permission request to the user.
// - `auto`: auto-approves safe shell commands via Kettu's deterministic command risk analyzer,
//   while prompting with risk badges, reasons, and fine-grained session prefix grants on risky
//   commands and destructive file operations.
// - `plan`: drives OMP's native read-only planning mode (`session/set_mode("plan")`).
// - `full-access`: auto-approves OMP permission requests (after PLUG-7 plugin preflight).
//
// Auto-approvals always answer `allow_once` (never OMP's process-sticky `allow_always`), and
// OMP's coarse `allow_always` / `reject_always` choices are stripped from cards so live mode
// transitions (`default <-> auto <-> plan <-> full-access`) stay 100% reversible without restart.

import type * as acp from '@agentclientprotocol/sdk/unstable'
import { isFullAccessMode } from '@shared/agents'
import { normalizeModeAlias } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import type { ConfigOption, PermissionOption } from '@shared/thread'
import { t } from '../i18n'
import {
  AgySessionGrants,
  buildSessionGrantOption,
  evaluateAgyCommand,
  parseShellCommand,
  SESSION_ALLOW_OPTION_ID,
  type AgyRiskLevel,
  type AgySessionGrantScope,
} from './agy-auto-policy'
import { mapPermissionOptions } from './mapper'

export {
  AgySessionGrants as OmpSessionGrants,
  SESSION_ALLOW_OPTION_ID as OMP_SESSION_ALLOW_OPTION_ID,
}
export type { AgyRiskLevel as OmpRiskLevel, AgySessionGrantScope as OmpSessionGrantScope }

export const OMP_MODE_OPTION = 'mode'
export const OMP_DEFAULT_MODE = 'default'
export const OMP_AUTO_MODE = 'auto'
export const OMP_PLAN_MODE = 'plan'
export const OMP_FULL_ACCESS_MODE = 'full-access'

/** Kettu-managed permission modes for OMP, ordered to match Kettu's mode menu. */
export const OMP_MODES = [
  OMP_DEFAULT_MODE,
  OMP_AUTO_MODE,
  OMP_PLAN_MODE,
  OMP_FULL_ACCESS_MODE,
] as const

export type OmpMode = (typeof OMP_MODES)[number]
export type OmpBuildMode = typeof OMP_DEFAULT_MODE | typeof OMP_AUTO_MODE

/** Default permission mode for new interactive OMP sessions. */
export const DEFAULT_OMP_MODE: OmpMode = OMP_AUTO_MODE

export const OMP_MODE_KEYS: Record<OmpMode, 'default' | 'auto' | 'plan' | 'fullAccess'> = {
  default: 'default',
  auto: 'auto',
  plan: 'plan',
  'full-access': 'fullAccess',
}

export function isOmpMode(value: string): value is OmpMode {
  return (OMP_MODES as readonly string[]).includes(value)
}

/**
 * Returns true if an upstream OMP release natively advertises a Full access mode option over ACP,
 * in which case Kettu defers mode synthesis to upstream.
 */
export function hasNativeOmpFullMode(config: readonly ConfigOption[]): boolean {
  return config.some(
    (option) =>
      option.category === 'mode' &&
      option.type === 'select' &&
      option.choices?.some((choice) => isFullAccessMode(choice.value)) === true,
  )
}

/** Returns true if upstream OMP advertises its native `plan` mode on this session. */
export function supportsOmpPlanMode(config: readonly ConfigOption[]): boolean {
  return config.some(
    (option) =>
      (option.id === OMP_MODE_OPTION || option.category === 'mode') &&
      option.type === 'select' &&
      option.choices?.some((choice) => choice.value === OMP_PLAN_MODE) === true,
  )
}

/** Builds Kettu's managed `mode` config option for OMP. */
export function ompModeOption(current: OmpMode, supportsPlan = true): ConfigOption {
  const offered = supportsPlan ? OMP_MODES : OMP_MODES.filter((mode) => mode !== OMP_PLAN_MODE)
  return {
    id: OMP_MODE_OPTION,
    name: t('omp.mode.name'),
    description: t('omp.mode.description'),
    category: 'mode',
    type: 'select',
    value: current,
    choices: offered.map((value) => {
      const key = OMP_MODE_KEYS[value]
      return {
        value,
        name: t(`omp.mode.${key}.name`),
        description: t(`omp.mode.${key}.description`),
      }
    }),
  }
}

/** Replaces or prepends the managed `mode` option while preserving OMP's model/thinking options. */
export function withOmpMode(
  config: readonly ConfigOption[],
  current: OmpMode,
  supportsPlan = true,
): ConfigOption[] {
  const modeOption = ompModeOption(current, supportsPlan)
  const index = config.findIndex(
    (option) => option.id === OMP_MODE_OPTION || option.category === 'mode',
  )
  if (index >= 0) {
    return config.map((option, i) => (i === index ? modeOption : option))
  }
  return [modeOption, ...config]
}

/**
 * Returns true if `option` is Kettu's managed OMP permission mode select (either the 4-mode set
 * with `plan` or the 3-mode set without `plan`), as opposed to an upstream native mode list.
 */
export function isManagedOmpModeOption(option: ConfigOption): boolean {
  if (option.id !== OMP_MODE_OPTION || option.category !== 'mode' || option.type !== 'select') {
    return false
  }
  const values = option.choices?.map((choice) => choice.value)
  if (!values || values.length === 0) return false
  const expected = values.includes(OMP_PLAN_MODE)
    ? OMP_MODES
    : OMP_MODES.filter((mode) => mode !== OMP_PLAN_MODE)
  return (
    values.length === expected.length && expected.every((mode, index) => values[index] === mode)
  )
}

/**
 * Maps a persisted or legacy OMP permission mode value to a Kettu-managed `OmpMode`:
 * preserves valid recorded modes (`default`, `auto`, `plan`, `full-access`), maps known legacy
 * aliases (e.g. `bypassPermissions`, `yolo`, `always-approve`, `ask`, `read-only`), falls back to
 * `default` for unrecognized non-empty values so permissions never silently widen, and uses
 * `DEFAULT_OMP_MODE` when no recorded mode exists.
 */
export function resolveStoredOmpMode(raw: unknown, supportsPlan = true): OmpMode {
  if (typeof raw !== 'string') return DEFAULT_OMP_MODE
  const trimmed = raw.trim()
  if (trimmed === '') return DEFAULT_OMP_MODE
  if (trimmed === OMP_PLAN_MODE) return supportsPlan ? OMP_PLAN_MODE : OMP_DEFAULT_MODE
  if (isOmpMode(trimmed)) return trimmed
  const lower = trimmed.toLowerCase()
  if (lower === OMP_PLAN_MODE || lower === 'read-only' || lower === 'readonly') {
    return supportsPlan ? OMP_PLAN_MODE : OMP_DEFAULT_MODE
  }
  if (lower === OMP_DEFAULT_MODE || lower === 'ask' || lower === 'standard') {
    return OMP_DEFAULT_MODE
  }
  if (lower === OMP_AUTO_MODE) {
    return OMP_AUTO_MODE
  }
  if (
    isFullAccessMode(trimmed) ||
    isFullAccessMode(lower) ||
    normalizeModeAlias('omp', trimmed) === OMP_FULL_ACCESS_MODE
  ) {
    return OMP_FULL_ACCESS_MODE
  }
  return OMP_DEFAULT_MODE
}

function legacyOmpModeValue(legacy: unknown): unknown {
  const record = asRecord(legacy)
  const saved = asRecord(record?.config)
  if (!saved) return undefined
  return saved[OMP_MODE_OPTION] ?? saved.__mode
}

/**
 * Upgrades and re-localizes a persisted unattached OMP session's config options via `withOmpMode()`
 * without spawning `omp acp`:
 * - Keeps empty configs empty so attach-time `record.config` fallback continues to work.
 * - Defers to upstream when a future OMP release natively advertises a non-managed Full access mode.
 * - Upgrades pre-v0.1.61 2-option English snapshots and re-localizes Kettu-managed mode options
 *   into the current host UI language while preserving the session's recorded mode value.
 */
export function restoreOmpConfig(
  config: readonly ConfigOption[],
  legacy?: unknown,
): ConfigOption[] {
  if (config.length === 0) return []
  const modeOption = config.find(
    (option) => option.id === OMP_MODE_OPTION || option.category === 'mode',
  )
  if (modeOption && hasNativeOmpFullMode([modeOption]) && !isManagedOmpModeOption(modeOption)) {
    return [...config]
  }
  const rawMode =
    modeOption && typeof modeOption.value === 'string'
      ? modeOption.value
      : legacyOmpModeValue(legacy)
  const rawLower = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : ''
  const supportsPlan =
    supportsOmpPlanMode(config) ||
    rawLower === OMP_PLAN_MODE ||
    rawLower === 'read-only' ||
    rawLower === 'readonly' ||
    modeOption === undefined
  const current = resolveStoredOmpMode(rawMode, supportsPlan)
  return withOmpMode(config, current, supportsPlan)
}

export type OmpPolicyDecision =
  | { action: 'allow'; source: 'full_access' | 'auto' | 'session_grant' }
  | {
      action: 'ask'
      risk: AgyRiskLevel
      reason?: string
      sessionGrant: AgySessionGrantScope | null
    }

export interface OmpPolicyContext {
  readonly mode: OmpMode
  readonly cwd: string | null
  readonly enforced?: boolean
  readonly grants?: AgySessionGrants
  readonly platform?: Platform
  readonly homeDir?: string
  readonly tempDirs?: readonly string[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function extractOmpCommand(toolCall: acp.ToolCallUpdate): string | null {
  const raw = asRecord(toolCall.rawInput)
  if (typeof raw?.command === 'string' && raw.command.trim() !== '') {
    return raw.command.trim()
  }
  if (Array.isArray(toolCall.content)) {
    for (const item of toolCall.content) {
      if (item.type !== 'content') continue
      const inner = item.content
      if (inner.type === 'text' && inner.text.trim() !== '') {
        const stripped = inner.text
          .trim()
          .replace(/^\$\s+/, '')
          .trim()
        if (stripped) return stripped
      }
    }
  }
  if (
    toolCall.kind === 'execute' &&
    typeof toolCall.title === 'string' &&
    toolCall.title.trim() !== ''
  ) {
    return toolCall.title.trim()
  }
  return null
}

function isDestructiveFileIntent(toolCall: acp.ToolCallUpdate): boolean {
  if (toolCall.kind === 'delete' || toolCall.kind === 'move' || toolCall.kind === 'edit') {
    return true
  }
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim() : ''
  return /^(?:Delete|Move)\b/i.test(title)
}

function matchesCommandGrant(
  command: string,
  shell: 'posix' | 'powershell',
  grants: AgySessionGrants,
): boolean {
  const parsed = parseShellCommand(command, shell)
  if (parsed.unparseable || parsed.clauses.length === 0 || parsed.substitutions.length > 0) {
    return false
  }
  return parsed.clauses.every(
    (clause) =>
      clause.words.length > 0 &&
      clause.writeRedirects.length === 0 &&
      clause.heredocBody === null &&
      grants.allowsCommandWords(clause.words),
  )
}

/**
 * Evaluates one OMP ACP `session/request_permission` call against Kettu's active permission mode.
 */
export function evaluateOmpPermission(
  toolCall: acp.ToolCallUpdate,
  ctx: OmpPolicyContext,
): OmpPolicyDecision {
  const platform = ctx.platform ?? (process.platform as Platform)
  const allowSessionGrants = ctx.enforced !== true

  if (ctx.mode === OMP_FULL_ACCESS_MODE) {
    return { action: 'allow', source: 'full_access' }
  }

  const command = extractOmpCommand(toolCall)
  if (command !== null && !isDestructiveFileIntent(toolCall)) {
    const shell = platform === 'win32' ? 'powershell' : 'posix'
    const verdict = evaluateAgyCommand(command, {
      cwd: ctx.cwd,
      autoMode: ctx.mode === OMP_AUTO_MODE,
      allowed: undefined,
      ...(ctx.grants ? { sessionGrants: ctx.grants } : {}),
      platform,
      shell,
      ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      ...(ctx.tempDirs ? { tempDirs: ctx.tempDirs } : {}),
    })
    if (ctx.mode === OMP_AUTO_MODE && verdict.safe) {
      return { action: 'allow', source: 'auto' }
    }
    if (
      ctx.mode === OMP_AUTO_MODE &&
      allowSessionGrants &&
      ctx.grants &&
      verdict.risk !== 'destructive' &&
      matchesCommandGrant(command, shell, ctx.grants)
    ) {
      return { action: 'allow', source: 'session_grant' }
    }
    if (!verdict.safe) {
      return {
        action: 'ask',
        risk: verdict.risk,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
        sessionGrant:
          allowSessionGrants &&
          ctx.mode === OMP_AUTO_MODE &&
          verdict.risk !== 'destructive' &&
          verdict.grantPrefix
            ? {
                kind: 'command_prefix',
                prefix: verdict.grantPrefix,
                display: verdict.grantPrefix.join(' '),
              }
            : null,
      }
    }
    return { action: 'ask', risk: 'safe', sessionGrant: null }
  }

  if (isDestructiveFileIntent(toolCall)) {
    return { action: 'ask', risk: 'destructive', sessionGrant: null }
  }

  return { action: 'ask', risk: 'risky', sessionGrant: null }
}

/**
 * Shapes OMP's ACP permission options for Kettu's permission card:
 * - Drops OMP's process-sticky `allow_always` / `reject_always` options so Kettu's mode switcher
 *   remains authoritative and reversible without restarting OMP.
 * - Inserts Kettu's fine-grained session prefix grant option when `decision.sessionGrant` applies.
 */
export function ompPermissionOptions(
  acpOptions: readonly acp.PermissionOption[],
  decision: OmpPolicyDecision,
): PermissionOption[] {
  const mapped = mapPermissionOptions(acpOptions)
  const filtered = mapped.filter(
    (option) => option.kind !== 'allow_always' && option.kind !== 'reject_always',
  )
  const options = filtered.length > 0 ? filtered : mapped
  if (decision.action !== 'ask' || decision.sessionGrant === null) return options
  const allowOnceIdx = options.findIndex((option) => option.kind === 'allow_once')
  if (allowOnceIdx < 0) return options
  const next = [...options]
  next.splice(allowOnceIdx + 1, 0, buildSessionGrantOption(decision.sessionGrant))
  return next
}
