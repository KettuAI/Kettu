// A session's option values: what was chosen, what the agent reports and what it could not keep.

import type { StartNotice } from '@shared/agent-host'
import { canonicalClaudeModel, type HarnessId } from '@shared/agents'
import { DROID_MODE_OPTION_ID } from '@shared/permission-modes'
import { harnessOf, type AgentId, type ConfigOption, type PermissionOption } from '@shared/thread'
import { MODE_OPTION as AGY_MODE_OPTION } from '../acp/agy-plan'
import { GROK_MODE_OPTION } from '../acp/grok-access'
import { OMP_MODE_OPTION } from '../acp/omp-access'
import { CONFIG as PI_CONFIG } from '../pi/options'
import {
  isValueOf,
  resolveModelChoiceValue,
  resolveStartOption,
  type ReplacedValue,
} from '../agent-options'
import {
  DEFAULT_MODEL as CLAUDE_DEFAULT_MODEL,
  OPTION_IDS as CLAUDE_OPTION_IDS,
} from '../claude/config'
import { MODE_ID as CODEX_MODE_ID } from '../codex/config'
import { CONFIG as DSH_CONFIG } from '../dsh/options'
import { isInactiveWhenMissing } from '../config-notice'
import type { LastRequest } from '../outside-sessions'
import type { OutsideValues } from '../storage'

/** The values a session's last request outside Kettu ran with, to take on its first attach. */
export function outsideValuesOf(last: LastRequest): OutsideValues | null {
  const values: OutsideValues = {
    ...(last.model ? { model: last.model } : {}),
    ...(last.effort ? { effort: last.effort } : {}),
    ...(last.fast !== null ? { fast: last.fast } : {}),
    ...(last.mode ? { mode: last.mode } : {}),
  }
  return Object.keys(values).length > 0 ? values : null
}

/** The choice of a Claude Code model option that runs the model `id` names, suffix and all. */
function claudeModelChoice(option: ConfigOption, id: string): string | null {
  const choices = option.choices ?? []
  const named = (value: string | undefined): boolean =>
    value !== undefined && value.toLowerCase() === id.toLowerCase()
  const current = choices.find((choice) => choice.value === option.value)
  if (current && (named(current.modelId) || named(current.value))) return current.value
  return (
    choices.find((choice) => named(choice.modelId))?.value ??
    choices.find((choice) => named(choice.value))?.value ??
    null
  )
}

/**
 * The option values that make a Claude Code session's next request like its last one outside
 * Kettu: the model it named, its effort and fast mode, and its mode unless that was full access,
 * which is never taken.
 */
export function outsideOptionValues(
  config: readonly ConfigOption[],
  outside: OutsideValues,
): { values: Record<string, string | boolean>; fullAccess: boolean } {
  const values: Record<string, string | boolean> = {}
  const option = (id: string): ConfigOption | undefined => config.find((o) => o.id === id)
  const model = option(CLAUDE_OPTION_IDS.model)
  const modelValue = model && outside.model ? claudeModelChoice(model, outside.model) : null
  if (modelValue !== null) values[CLAUDE_OPTION_IDS.model] = modelValue
  const effort = option(CLAUDE_OPTION_IDS.effort)
  if (effort && outside.effort && isValueOf(effort, outside.effort)) {
    values[CLAUDE_OPTION_IDS.effort] = outside.effort
  }
  if (option(CLAUDE_OPTION_IDS.fast) && outside.fast !== undefined) {
    values[CLAUDE_OPTION_IDS.fast] = outside.fast
  }
  const fullAccess = outside.mode === 'bypassPermissions'
  const mode = option(CLAUDE_OPTION_IDS.mode)
  if (mode && outside.mode && !fullAccess && isValueOf(mode, outside.mode)) {
    values[CLAUDE_OPTION_IDS.mode] = outside.mode
  }
  return { values, fullAccess }
}

export function agentValues(config: readonly ConfigOption[]): Record<string, string | boolean> {
  return Object.fromEntries(config.map((option) => [option.id, option.value]))
}

/**
 * Reconciles saved model option values in `values` against a freshly opened `offered` config:
 * - maps aliases <-> full model ids via `resolveModelChoiceValue` and the saved choice's
 *   `shownAs`/`modelId` metadata when the agent renamed or changed choice ids across processes;
 * - preserves the concrete model when a Claude session previously ran on `default` (pointing to
 *   e.g. `claude-fable-5-2`) and the reopened session's `default` now resolves to another model.
 */
export function resolveRestoredModelValues(
  sourceConfig: readonly ConfigOption[],
  offeredConfig: readonly ConfigOption[],
  values: Record<string, string | boolean>,
): void {
  for (const ownModel of sourceConfig) {
    if (ownModel.category !== 'model' || ownModel.type !== 'select') continue
    const wanted = values[ownModel.id]
    if (typeof wanted !== 'string') continue
    const offeredModel = offeredConfig.find(
      (option) => option.id === ownModel.id && option.type === 'select',
    )
    if (!offeredModel?.choices?.length) continue
    const ownChoice = ownModel.choices?.find((choice) => choice.value === wanted)
    if (wanted.toLowerCase() === CLAUDE_DEFAULT_MODEL) {
      const ownConcrete =
        ownChoice?.modelId ??
        (ownChoice?.shownAs && ownChoice.shownAs.toLowerCase() !== CLAUDE_DEFAULT_MODEL
          ? ownChoice.shownAs
          : undefined)
      const offeredDefault = offeredModel.choices.find(
        (choice) => choice.value.toLowerCase() === CLAUDE_DEFAULT_MODEL,
      )
      const offeredConcrete =
        offeredDefault?.modelId ??
        (offeredDefault?.shownAs && offeredDefault.shownAs.toLowerCase() !== CLAUDE_DEFAULT_MODEL
          ? offeredDefault.shownAs
          : undefined)
      if (
        ownConcrete &&
        offeredConcrete &&
        canonicalClaudeModel(ownConcrete) !== canonicalClaudeModel(offeredConcrete)
      ) {
        const mapped =
          (ownChoice?.shownAs && ownChoice.shownAs.toLowerCase() !== CLAUDE_DEFAULT_MODEL
            ? resolveModelChoiceValue(offeredModel, ownChoice.shownAs)
            : null) ?? resolveModelChoiceValue(offeredModel, ownConcrete)
        if (mapped !== null) values[ownModel.id] = mapped
      }
      continue
    }
    if (isValueOf(offeredModel, wanted)) continue
    const mapped =
      resolveModelChoiceValue(offeredModel, wanted) ??
      (ownChoice?.shownAs && ownChoice.shownAs.toLowerCase() !== CLAUDE_DEFAULT_MODEL
        ? resolveModelChoiceValue(offeredModel, ownChoice.shownAs)
        : null) ??
      (ownChoice?.modelId ? resolveModelChoiceValue(offeredModel, ownChoice.modelId) : null)
    if (mapped !== null) values[ownModel.id] = mapped
  }
}

/** True when `config` only holds a synthetic Claude ultracode fallback added to an empty thread. */
export function isSyntheticOnlyConfig(config: readonly ConfigOption[]): boolean {
  return config.length > 0 && config.every((option) => option.id === CLAUDE_OPTION_IDS.ultracode)
}

/** `config` with each option in `values` at that value when the option takes it. */
export function chosenConfig(
  config: readonly ConfigOption[],
  values: Record<string, string | boolean>,
): ConfigOption[] {
  const byId = new Map<string, string | boolean>()
  for (const [id, raw] of Object.entries(values)) {
    const resolved = resolveStartOption(config, id, raw)
    if (resolved && isValueOf(resolved.option, resolved.value)) {
      byId.set(resolved.option.id, resolved.value)
    }
  }
  return config.map((option) => {
    const value = byId.get(option.id)
    return value !== undefined ? { ...option, value } : option
  })
}

/** What a user reads for a value: its name in the session's list, else in the cached one. */
function nameOf(
  option: ConfigOption,
  value: string | boolean,
  cached: readonly ConfigOption[],
): string | boolean {
  if (typeof value === 'boolean') return value
  const choice =
    option.choices?.find((c) => c.value === value) ??
    cached.find((o) => o.id === option.id)?.choices?.find((c) => c.value === value)
  return choice?.name ?? value
}

export function replacedNotice(
  replaced: ReplacedValue,
  config: readonly ConfigOption[],
  cached: readonly ConfigOption[],
): StartNotice {
  const { option, wanted } = replaced
  const now = config.find((o) => o.id === option.id) ?? option
  return {
    reason: 'replaced',
    optionId: option.id,
    category: option.category,
    option: option.name,
    type: option.type,
    wanted: nameOf(option, wanted, cached),
    actual: nameOf(now, now.value, cached),
  }
}

/** The id of the permission mode option of a Claude Code or Codex agent; null for any other. */
export function modeOptionId(agentId: AgentId): string | null {
  switch (harnessOf(agentId)) {
    case 'claude-code':
      return CLAUDE_OPTION_IDS.mode
    case 'codex':
      return CODEX_MODE_ID
    case 'deepseek':
      return DSH_CONFIG.mode
    case 'codebuddy':
      return 'mode'
    case 'antigravity':
      return AGY_MODE_OPTION
    case 'grok':
      return GROK_MODE_OPTION
    case 'pi':
      return PI_CONFIG.mode
    case 'omp':
      return OMP_MODE_OPTION
    case 'droid':
      return DROID_MODE_OPTION_ID
    default:
      return null
  }
}

/** The values a prepared session was meant to start with and does not hold, and why. */
export function unmetValues(
  wanted: Record<string, string | boolean>,
  own: readonly ConfigOption[],
  config: readonly ConfigOption[],
  cached: readonly ConfigOption[],
): StartNotice[] {
  const out: StartNotice[] = []
  for (const [id, value] of Object.entries(wanted)) {
    const resolved = resolveStartOption(config, id, value, { carryThoughtLevel: false })
    if (resolved) {
      if (resolved.option.value === resolved.value) continue
      out.push({
        reason: isValueOf(resolved.option, resolved.value) ? 'refused' : 'not_offered',
        optionId: resolved.option.id,
        category: resolved.option.category,
        option: resolved.option.name,
        type: resolved.option.type,
        wanted: nameOf(resolved.option, resolved.value, cached),
        actual: nameOf(resolved.option, resolved.option.value, cached),
      })
      continue
    }
    const known = own.find((o) => o.id === id) ?? cached.find((o) => o.id === id)
    if (!known) continue
    // Per-model capability options (`thought_level` and `model_config`) are legitimately omitted
    // by models that do not support them (e.g. Antigravity Orchestrator or Codex models without
    // speed tiers); skip them here just as `adoptPrepared` and `create` do.
    if (known.category === 'thought_level' || known.category === 'model_config') continue
    if (isInactiveWhenMissing(known, value)) continue
    out.push({
      reason: 'not_offered',
      optionId: id,
      category: known.category,
      option: known.name,
      type: known.type,
      wanted: nameOf(known, value, cached),
      actual: null,
    })
  }
  return out
}

/**
 * Harness-managed persistent `allow_always` options that write outside Kettu's revocable Bot
 * grants (e.g. Claude Code `.claude/settings.local.json`, Codex persistent approval store,
 * OpenCode persistent permission rules, Cline auto-approve rules). Stripped on Bot MCP prompts
 * where Kettu offers its own revocable Bot-scoped `KETTU_ALLOW_BOT_MCP_OPTION_ID`.
 */
export function isPersistentHarnessAlwaysOption(
  harness: HarnessId,
  option: PermissionOption,
): boolean {
  if (option.kind !== 'allow_always') return false
  return (
    (harness === 'claude-code' && option.id === 'allow-with-updates') ||
    (harness === 'codex' && option.id === 'allow_always') ||
    (harness === 'opencode' && option.id === 'allow-always') ||
    (harness === 'cline' && option.id === 'allow-always')
  )
}
