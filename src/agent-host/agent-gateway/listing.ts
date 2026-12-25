// The models an agent offers while its own configuration sends it to a gateway: those the gateway
// has, in place of the ones the agent brings, which the gateway may not serve. Without a list from
// the gateway the agent's own stands.

import { providerModelEffortLevels } from '@shared/agent-providers'
import { canonicalClaudeModel } from '@shared/agents'
import type { ProviderModel } from '@shared/providers'
import type { ModelInfo } from '../claude/sdk'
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

/** The gateway's id for the model `id` means: the same one, or one that differs by date or size. */
function servedAs(id: string, ids: Iterable<string>): string | undefined {
  const all = [...ids]
  const plain = id.replace(/\[[^\]]*\]$/, '')
  return (
    all.find((other) => other === id) ??
    all.find((other) => other === plain) ??
    all.find((other) => canonicalClaudeModel(other) === canonicalClaudeModel(id))
  )
}

const isLong = (model: ModelInfo): boolean =>
  /\[1m\]$/i.test(model.resolvedModel ?? '') || /\[1m\]$/i.test(model.value)

/**
 * Claude Code's models on a gateway. An alias such as `opus` whose model the gateway has stays the
 * row to pick, since the user's configuration may give it another context size, under the
 * gateway's name for the model. One the gateway lacks goes, unless the user's configuration names it.
 */
export function claudeModelsOn(
  own: readonly ModelInfo[],
  gateway: GatewayModelList | null,
): ModelInfo[] {
  if (!gateway) return [...own]
  const named = new Set([...gateway.named].map(canonicalClaudeModel))
  const offered = new Set(gateway.offered.map((model) => model.id))
  const standard = own.find((model) => model.value === DEFAULT_MODEL)
  const stands = new Map<string, ModelInfo[]>()
  const kept: ModelInfo[] = []
  for (const model of own) {
    if (model === standard) continue
    const id = model.resolvedModel ?? model.value
    const served = servedAs(id, gateway.known)
    if (served !== undefined) {
      if (offered.has(served) && model.value !== served) {
        stands.set(served, [...(stands.get(served) ?? []), model])
      }
    } else if ([id, model.value].some((name) => named.has(canonicalClaudeModel(name)))) {
      kept.push(model)
    }
  }
  const rows: ModelInfo[] = []
  /** The row of each of the gateway's models, by its id: at the standard size and at 1M. */
  const heads = new Map<string, { short: string; long: string }>()
  for (const model of gateway.offered) {
    const entries = stands.get(model.id) ?? []
    const long = entries.find(isLong)
    const short = entries.find((entry) => !isLong(entry))
    const both = long !== undefined && short !== undefined
    const head = short ?? long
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
    rows.push({
      ...(head ?? itself),
      displayName: nameOf(model),
      description: '',
      gateway: { ...rowOf(model), ...(both ? { contextWindow: STANDARD_CONTEXT } : {}) },
    })
    if (both) {
      const displayName = `${nameOf(model)} (1M context)`
      rows.push({ ...long, displayName, description: '', gateway: {} })
    }
    const others = entries.filter((entry) => entry !== head && !(both && entry === long))
    for (const entry of head ? [itself, ...others] : []) {
      const shownAs = both && isLong(entry) ? long.value : main
      rows.push({ ...entry, gateway: { shownAs } })
    }
  }
  if (!standard) return [...rows, ...kept]
  const runs = standard.resolvedModel && servedAs(standard.resolvedModel, gateway.known)
  const row = runs && heads.get(runs)
  const shown = row
    ? { ...standard, gateway: { shownAs: isLong(standard) ? row.long : row.short } }
    : standard
  return [shown, ...rows, ...kept]
}

/**
 * Codex's models on a gateway. One Codex knows keeps what it knows of it; another gets the levels a
 * provider's model has. What the gateway does not offer stays known and leaves the menu.
 */
export function codexModelsOn(own: readonly Model[], gateway: GatewayModelList | null): Model[] {
  if (!gateway) return [...own]
  const ownOf = (id: string) => own.find((model) => model.id === id || model.model === id)
  const offered = gateway.offered.map((model): Model => {
    const known = ownOf(model.id)
    const levels = known ? [] : providerModelEffortLevels('codex', model)
    return {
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
      displayName: nameOf(model),
      hidden: false,
      upgrade: null,
      gateway: rowOf(model),
    }
  })
  const listed = new Set(offered.map((model) => model.id))
  return [
    ...offered,
    ...own
      .filter((model) => !listed.has(model.id))
      .map((model) =>
        gateway.named.has(model.id) && !gateway.known.has(model.id)
          ? model
          : { ...model, hidden: true },
      ),
  ]
}
