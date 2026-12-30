// The models an agent offers while its own configuration sends it to a gateway: those the gateway
// has, in place of the ones the agent brings, which the gateway may not serve. Without a list from
// the gateway the agent's own stands.

import { providerModelEffortLevels } from '@shared/agent-providers'
import { canonicalClaudeModel } from '@shared/agents'
import type { ProviderModel } from '@shared/providers'
import type { ModelInfo } from '../claude/sdk'
import { modelName } from '../codex/config'
import type { Model } from '../codex/protocol'

/** What the menu shows of a model the gateway has, besides its name. */
export interface GatewayRow {
  contextWindow?: number
  isNew?: true
  /** The value of the row that stands for this entry too. */
  shownAs?: string
}

export interface GatewayModelList {
  /** The gateway's host, port and path. */
  address: string
  /** Those in the agent's menu, new ones first. */
  offered: readonly ProviderModel[]
  /** The ids of all it has, also those the user took out of the menu. */
  known: ReadonlySet<string>
  /** The model ids the user wrote into the agent's configuration. */
  named: ReadonlySet<string>
  /** Those it spells out as the agent's menu, in its order. */
  menu: readonly string[]
}

const DEFAULT_MODEL = 'default'
/** What Claude Code gives a model when its 1M size is an entry of its own. */
const STANDARD_CONTEXT = 200_000

const nameOf = (model: ProviderModel): string => model.name?.trim() || model.id

function rowOf(model: ProviderModel): GatewayRow {
  return {
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
    ...(model.isNew ? { isNew: true as const } : {}),
  }
}

/** Finds the id among `ids` for the model an id means: the same, or one apart by date or size. */
export function servedIds(ids: Iterable<string>): (id: string) => string | undefined {
  const exact = new Set(ids)
  const canonical = new Map<string, string>()
  for (const id of exact) {
    const key = canonicalClaudeModel(id)
    if (!canonical.has(key)) canonical.set(key, id)
  }
  return (id) => {
    const plain = id.replace(/\[[^\]]*\]$/, '')
    return [id, plain].find((one) => exact.has(one)) ?? canonical.get(canonicalClaudeModel(id))
  }
}

/** New models first, then those the configuration spells out in its own order, then the others. */
function inOrder<T>(rows: readonly { isNew: boolean; at: number; row: T }[]): T[] {
  const place = ({ isNew, at }: { isNew: boolean; at: number }) =>
    isNew ? -1 : at < 0 ? Number.MAX_SAFE_INTEGER : at
  return [...rows].sort((a, b) => place(a) - place(b)).map(({ row }) => row)
}

const isLong = (model: ModelInfo): boolean =>
  /\[1m\]$/i.test(model.resolvedModel ?? '') || /\[1m\]$/i.test(model.value)

/**
 * Claude Code's models on a gateway. An alias such as `opus` whose model the gateway has stays the
 * row to pick, since the user's configuration may give it another context size, under the
 * gateway's name for the model. A model the configuration's own menu lists keeps the name and the
 * words it has there. One the gateway lacks goes, unless the user's configuration names it.
 */
export function claudeModelsOn(
  own: readonly ModelInfo[],
  gateway: GatewayModelList | null,
  env?: (name: string) => string | null,
): ModelInfo[] {
  if (!gateway) return [...own]
  const custom = env?.('ANTHROPIC_CUSTOM_MODEL_OPTION')
  const configured = own.filter(({ value, displayName }) => {
    if (!displayName.trim()) return false
    if (value === custom) return displayName === env?.('ANTHROPIC_CUSTOM_MODEL_OPTION_NAME')
    const alias = canonicalClaudeModel(value).toUpperCase()
    return (
      ['FABLE', 'OPUS', 'SONNET', 'HAIKU'].includes(alias) &&
      displayName === env?.(`ANTHROPIC_DEFAULT_${alias}_MODEL_NAME`)
    )
  })
  const served = servedIds(gateway.known)
  const named = new Set([...gateway.named].map(canonicalClaudeModel))
  const offered = new Set(gateway.offered.map((model) => model.id))
  const spelled = (model: ModelInfo) => gateway.menu.includes(model.value)
  const standard = own.find((model) => model.value === DEFAULT_MODEL)
  const stands = new Map<string, ModelInfo[]>()
  const rows: { isNew: boolean; at: number; row: ModelInfo[] }[] = []
  const kept: typeof rows = []
  for (const model of own) {
    if (model === standard) continue
    const id = model.resolvedModel ?? model.value
    const itsId = served(id)
    if (itsId !== undefined) {
      if (offered.has(itsId) && (model.value !== itsId || spelled(model))) {
        stands.set(itsId, [...(stands.get(itsId) ?? []), model])
      }
    } else if ([id, model.value].some((name) => named.has(canonicalClaudeModel(name)))) {
      kept.push({ isNew: false, at: gateway.menu.indexOf(model.value), row: [model] })
    }
  }
  /** The row of each of the gateway's models, by its id: at the standard size and at 1M. */
  const heads = new Map<string, { short: string; long: string }>()
  for (const model of gateway.offered) {
    const entries = stands.get(model.id) ?? []
    const first = entries.find(spelled)
    const ordered = first ? [first, ...entries.filter((entry) => entry !== first)] : entries
    const long = ordered.find(isLong)
    const short = ordered.find((entry) => !isLong(entry))
    const both = long !== undefined && short !== undefined
    const head = short ?? long
    const labelFor = (entry: ModelInfo) => {
      if (spelled(entry)) return entry
      if (first) return first
      if (configured.includes(entry)) return entry
      return configured.find(
        (one) =>
          served(one.resolvedModel ?? one.value) === model.id && isLong(one) === isLong(entry),
      )
    }
    const levels = providerModelEffortLevels('claude-code', model)
    const itself: ModelInfo = {
      value: model.id,
      displayName: nameOf(model),
      description: '',
      supportsEffort: levels.length > 0,
      ...(levels.length > 0 ? { supportedEffortLevels: levels } : {}),
      ...(own.find((entry) => entry.value === model.id)?.supportsFastMode
        ? { supportsFastMode: true }
        : {}),
    }
    const main = head?.value ?? model.id
    heads.set(model.id, { short: main, long: both ? long.value : main })
    const label = labelFor(head ?? itself) ?? itself
    const row: ModelInfo[] = [
      {
        ...(head ?? itself),
        displayName: label.displayName,
        description: label.description,
        gateway: { ...rowOf(model), ...(both ? { contextWindow: STANDARD_CONTEXT } : {}) },
      },
    ]
    if (both) {
      const longLabel = labelFor(long)
      const { displayName, description } = longLabel ?? itself
      const needsSize = !longLabel || displayName === label.displayName
      row.push({
        ...long,
        displayName: needsSize ? `${displayName} (1M context)` : displayName,
        description,
        gateway: {},
      })
    }
    const others = entries.filter((entry) => entry !== head && !(both && entry === long))
    const listsItself = entries.some((entry) => entry.value === model.id)
    for (const entry of head ? [...(listsItself ? [] : [itself]), ...others] : []) {
      const shownAs = both && isLong(entry) ? long.value : main
      row.push({ ...entry, gateway: { shownAs } })
    }
    rows.push({
      isNew: model.isNew === true,
      at: first ? gateway.menu.indexOf(first.value) : -1,
      row,
    })
  }
  const listed = inOrder([...rows, ...kept]).flat()
  if (!standard) return listed
  const runs = standard.resolvedModel && served(standard.resolvedModel)
  const row = runs && heads.get(runs)
  const shown = row
    ? { ...standard, gateway: { shownAs: isLong(standard) ? row.long : row.short } }
    : standard
  return [shown, ...listed]
}

/**
 * Codex's models on a gateway. One Codex knows keeps what it knows of it, and its name when it is
 * from the user's own catalog; another gets the levels a provider's model has. What the gateway
 * does not offer stays known and leaves the menu.
 */
export function codexModelsOn(own: readonly Model[], gateway: GatewayModelList | null): Model[] {
  if (!gateway) return [...own]
  const ownOf = (id: string) => own.find((model) => model.id === id || model.model === id)
  const rows = gateway.offered.map((model) => {
    const known = ownOf(model.id)
    const at = gateway.menu.indexOf(model.id)
    const levels = known ? [] : providerModelEffortLevels('codex', model)
    const row: Model = {
      ...(known ?? {
        description: '',
        supportedReasoningEfforts: levels.map((level) => ({
          reasoningEffort: level,
          description: '',
        })),
        defaultReasoningEffort: levels.includes('medium') ? 'medium' : (levels[0] ?? 'medium'),
        isDefault: false,
      }),
      id: model.id,
      model: model.id,
      displayName: known && at >= 0 ? modelName(known.displayName) : nameOf(model),
      hidden: false,
      upgrade: null,
      gateway: rowOf(model),
    }
    return { isNew: model.isNew === true, at, row }
  })
  const offered = new Set(gateway.offered.map((model) => model.id))
  for (const model of own) {
    if (offered.has(model.id)) continue
    const stays = gateway.named.has(model.id) && !gateway.known.has(model.id)
    rows.push({
      isNew: false,
      at: stays ? gateway.menu.indexOf(model.id) : -1,
      row: stays ? model : { ...model, hidden: true },
    })
  }
  return inOrder(rows)
}
