import { canonicalClaudeModel } from './agents'
import type { ConfigOption, SubagentInfo } from './thread'

/** What a sub-agent ran on, as its agent reported it. */
export interface SubagentRan {
  /** The model's id; null when unknown. */
  model: string | null
  /** The effort's id; null when unknown, or when the model has no effort. */
  effort: string | null
}

/** Pi names a sub-agent's effort behind its model, as in `provider/model (medium)`. */
const WITH_EFFORT = /^(\S+) \((off|minimal|low|medium|high|xhigh|max)\)$/

/** The model and effort of a sub-agent, each null when its agent did not report it. */
export function subagentRan(
  info: Pick<SubagentInfo, 'model' | 'effort'> | null | undefined,
): SubagentRan {
  const model = normalizeSubagentModel(info?.model)
  const effort = info?.effort?.trim() || null
  const named = model && !effort ? WITH_EFFORT.exec(model) : null
  return named ? { model: named[1]!, effort: named[2]! } : { model, effort }
}

/** Normalizes a sub-agent model id to a non-empty string, or null when unknown. */
export function normalizeSubagentModel(model: string | null | undefined): string | null {
  const raw = model?.trim()
  return raw ? raw : null
}

type ModelChoice = NonNullable<ConfigOption['choices']>[number]

/** The model of the parent's menu that an id a child reported stands for, or null when none does. */
export function subagentModelChoice(
  config: readonly ConfigOption[] | undefined,
  id: string | null | undefined,
): ModelChoice | null {
  const raw = normalizeSubagentModel(id)
  if (!raw) return null
  const choices = config?.find((o) => o.category === 'model')?.choices ?? []
  const key = canonicalClaudeModel(raw)
  const choice =
    choices.find((c) => c.modelId && canonicalClaudeModel(c.modelId) === key) ??
    choices.find((c) => canonicalClaudeModel(c.value) === key)
  if (!choice) return null
  const shown = choice.shownAs && choices.find((c) => c.value === choice.shownAs)
  return shown && shown.name ? shown : choice
}

/**
 * The name the parent's model menu gives the model id a child reported, else the raw id itself;
 * returns null when no model id was reported.
 */
export function subagentModelName(
  config: ConfigOption[] | undefined,
  id: string | null | undefined,
): string | null {
  return subagentModelChoice(config, id)?.name || normalizeSubagentModel(id)
}
