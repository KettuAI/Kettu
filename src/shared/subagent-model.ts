import { canonicalClaudeModel } from './agents'
import type { ConfigOption } from './thread'

/** Normalizes a sub-agent model id to a non-empty string, or null when unknown. */
export function normalizeSubagentModel(model: string | null | undefined): string | null {
  const raw = model?.trim()
  return raw ? raw : null
}

/**
 * The name the parent's model menu gives the model id a child reported, else the raw id itself;
 * returns null when no model id was reported.
 */
export function subagentModelName(
  config: ConfigOption[] | undefined,
  id: string | null | undefined,
): string | null {
  const raw = normalizeSubagentModel(id)
  if (!raw) return null
  const choices = config?.find((o) => o.category === 'model')?.choices ?? []
  const key = canonicalClaudeModel(raw)
  const choice =
    choices.find((c) => c.modelId && canonicalClaudeModel(c.modelId) === key) ??
    choices.find((c) => canonicalClaudeModel(c.value) === key)
  if (!choice) return raw
  const shownValue = choice.shownAs ?? choice.value
  return choices.find((c) => c.value === shownValue)?.name || choice.name || raw
}
