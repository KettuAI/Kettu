// Which of Claude Code's models stand as rows of their own: two entries that are the same model but
// for the `[1m]` suffix are one row, unless both context sizes are really offered.

import { canonicalClaudeModel } from '@shared/agents'
import type { ModelInfo } from './sdk'

type Listed = Pick<ModelInfo, 'value' | 'resolvedModel' | 'displayName' | 'gateway'>

export interface ModelRow {
  /** The name, with the context size when the model is offered with both. */
  name: string
  /** The value of the row this entry shows as, when it has none of its own. */
  shownAs?: string
}

/** `opusplan` runs two models by turns, so it is never the same as the one it resolves to. */
const OWN_ROW: ReadonlySet<string> = new Set(['opusplan'])
const DEFAULT_MODEL = 'default'

const isLong = (id: string | undefined): boolean => /\[1m\]$/i.test(id?.trim() ?? '')

/** The model behind an entry, with its provider's prefix and without its context size. */
const modelKey = (model: Listed): string => canonicalClaudeModel(model.resolvedModel ?? model.value)

/** Whether the entry is a name for the model, such as `sonnet`, rather than its id. */
const isAlias = (model: Listed): boolean => canonicalClaudeModel(model.value) !== modelKey(model)

const runsLong = (model: Listed): boolean => isLong(model.value) || isLong(model.resolvedModel)

function sized(name: string, long: boolean): string {
  if (long) return /\b1\s?M\b/i.test(name) ? name : `${name} (1M context)`
  return /\b200\s?K\b/i.test(name) ? name : `${name} (200K context)`
}

/** A model id as Anthropic writes the name, such as `Opus 5.6`; another id stays as it is. */
export function claudeModelName(id: string): string {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/.exec(canonicalClaudeModel(id))
  if (!match) return id
  const [, family, major, minor] = match
  const version = minor === undefined ? major : `${major}.${minor}`
  return `${family!.charAt(0).toUpperCase()}${family!.slice(1)} ${version}`
}

/** The aliases a launch can point at another model, with the variable that does it. */
const ALIAS_VARIABLES: Readonly<Record<string, string>> = {
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
}

/** The models the user's own `modelPicker` setting gives a name. */
function namedInPicker(modelPicker: unknown): ReadonlySet<string> {
  const options = (modelPicker as { options?: unknown } | null | undefined)?.options
  if (!Array.isArray(options)) return new Set()
  return new Set(
    options.flatMap((option: { model?: unknown; label?: unknown } | null) =>
      typeof option?.model === 'string' && option.label ? [option.model] : [],
    ),
  )
}

/**
 * The models of a session whose launch points the aliases elsewhere than the user's settings do,
 * as on a model provider. The name their `modelPicker` or the alias's `_NAME` variable, which
 * `envOf` reads, gives it is of the model it stands for in those settings, so here the alias goes
 * by the name of the model it runs.
 */
export function namedAsLaunched(
  models: readonly ModelInfo[],
  modelPicker: unknown,
  launchEnv: Readonly<Record<string, string>>,
  envOf: (name: string) => string | null,
): ModelInfo[] {
  const named = namedInPicker(modelPicker)
  return models.map((model) => {
    const { value, resolvedModel, displayName } = model
    const variable = ALIAS_VARIABLES[canonicalClaudeModel(value)]
    if (!variable || !(variable in launchEnv) || !resolvedModel) return model
    if (!named.has(value) && displayName.trim() !== envOf(`${variable}_NAME`)) return model
    const own = models.find((other) => other.value === resolvedModel)
    return {
      ...model,
      displayName: own?.displayName ?? claudeModelName(resolvedModel),
      description: own?.description ?? '',
    }
  })
}

/** The row of every listed entry, by its value. */
export function modelRows(models: readonly Listed[]): Map<string, ModelRow> {
  const rows = new Map<string, ModelRow>(
    models.map((model) => [model.value, { name: model.displayName }]),
  )
  const groups = new Map<string, Listed[]>()
  for (const model of models) {
    // Each model of a gateway is a row of its own, which its list already settled.
    if (model.gateway) continue
    if (model.value === DEFAULT_MODEL || OWN_ROW.has(canonicalClaudeModel(model.value))) continue
    const key = modelKey(model)
    groups.set(key, [...(groups.get(key) ?? []), model])
  }
  const heads = new Map<string, { any: Listed; long?: Listed; short?: Listed }>()
  for (const [key, group] of groups) {
    const aliases = group.filter(isAlias)
    const ids = group.filter((model) => !isAlias(model))
    const both = [aliases, ids].some((list) => list.some(runsLong) && !list.every(runsLong))
    // An alias goes before the id: it is the name Claude Code's own menu shows.
    const head = (long: boolean) =>
      aliases.find((model) => runsLong(model) === long) ??
      ids.find((model) => runsLong(model) === long)
    const long = head(true)
    const short = head(false)
    const any = (long ?? short)!
    if (aliases.length > 0) heads.set(key, { any, ...(both ? { long, short } : {}) })
    for (const model of group) {
      const row = both ? head(runsLong(model))! : any
      rows.set(model.value, {
        name: both ? sized(model.displayName, runsLong(model)) : model.displayName,
        ...(row.value !== model.value ? { shownAs: row.value } : {}),
      })
    }
  }
  // Default shows as the alias of its model; without one it keeps a row of its own.
  const standard = models.find((model) => model.value === DEFAULT_MODEL)
  if (standard?.resolvedModel && !standard.gateway) {
    const head = heads.get(modelKey(standard))
    const row = head && ((runsLong(standard) ? head.long : head.short) ?? head.any)
    if (row) rows.set(DEFAULT_MODEL, { name: standard.displayName, shownAs: row.value })
  }
  return rows
}
