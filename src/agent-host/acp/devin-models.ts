// Devin names some of its models after the reasoning effort in their id, such as `SWE-2.1 Medium`
// for `swe-2-1-medium`, while the effort is an option of its own: with it at Max, the name shown
// would still say Medium.

import type { ConfigOption } from '@shared/thread'

const EFFORT_CATEGORY = 'thought_level'

function effortOf(config: readonly ConfigOption[]): ConfigOption | undefined {
  return config.find((option) => option.category === EFFORT_CATEGORY && option.type === 'select')
}

/** `name` without the effort at its end, when the model's id ends in the same one. */
function withoutEffort(id: string, name: string, effort: ConfigOption): string {
  const trimmed = name.trimEnd()
  const lowerId = id.toLowerCase()
  const lowerName = trimmed.toLowerCase()
  for (const level of effort.choices ?? []) {
    if (!lowerId.endsWith(`-${level.value.toLowerCase()}`)) continue
    for (const word of [level.name, level.value]) {
      const end = ` ${word.trim().toLowerCase()}`
      if (end.length > 1 && lowerName.length > end.length && lowerName.endsWith(end)) {
        return trimmed.slice(0, -end.length).trimEnd()
      }
    }
  }
  return name
}

/**
 * Leaves the effort out of the names of Devin's models that have an effort option of their own;
 * their ids stay. A session's config tells that only for its current model, so `efforts` holds the
 * options seen for the others by model id, and the current one is added to it.
 */
export function nameDevinModels(
  config: readonly ConfigOption[],
  efforts: Map<string, ConfigOption>,
): ConfigOption[] {
  const model = config.find((option) => option.category === 'model' && option.type === 'select')
  const current = effortOf(config)
  if (model && typeof model.value === 'string' && current) efforts.set(model.value, current)
  if (!model?.choices || efforts.size === 0) return [...config]
  const names = new Set(model.choices.map((choice) => choice.name))
  const choices = model.choices.map((choice) => {
    const effort = efforts.get(choice.value)
    const name = effort ? withoutEffort(choice.value, choice.name, effort) : choice.name
    // Two models never end up with one name.
    if (name === choice.name || names.has(name)) return choice
    names.add(name)
    return { ...choice, name }
  })
  return config.map((option) => (option === model ? { ...option, choices } : option))
}
