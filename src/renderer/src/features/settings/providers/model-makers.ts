// Groups a provider's models by who made them, so a relay with hundreds stays readable.

import type { ProviderModel } from '@shared/providers'
import { resolveBrandKey } from '@renderer/components/providers/brand-icons'
import { parseModelFamilyAndVariant, vendorDisplayName } from './helpers'

export interface ModelMaker {
  key: string
  /** Null for the models whose maker is unknown. */
  name: string | null
  brandKey: string | null
  models: ProviderModel[]
}

/** The makers people look for first, in this order; the others follow by how many they have. */
const LEADING_MAKERS: readonly string[] = [
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'kimi',
  'z.ai',
  'qwen',
  'minimax',
  'xai',
  'mistral',
  'meta',
]

/** Channels a relay prefixes its ids with, by whose models they carry. */
const CHANNEL_MAKERS: Readonly<Record<string, string>> = {
  codex: 'openai',
  claudecode: 'claude',
  geminicli: 'gemini',
}

const OTHER_KEY = 'other'

function makerBrandOf(model: Pick<ProviderModel, 'id' | 'name'>): string | null {
  const { modelBrandKey, vendorKey } = parseModelFamilyAndVariant(model)
  const brand = modelBrandKey ?? (vendorKey ? resolveBrandKey(vendorKey) : null)
  return brand ? (CHANNEL_MAKERS[brand] ?? brand) : null
}

function rankOf(makerKey: string): number {
  if (makerKey === OTHER_KEY) return LEADING_MAKERS.length + 1
  const at = LEADING_MAKERS.indexOf(makerKey)
  return at < 0 ? LEADING_MAKERS.length : at
}

/** Where a model's maker comes in the order they are listed. */
export function makerRank(model: Pick<ProviderModel, 'id' | 'name'>): number {
  const brand = makerBrandOf(model)
  return rankOf(brand ? vendorDisplayName(brand).toLowerCase() : OTHER_KEY)
}

export function groupModelsByMaker(models: readonly ProviderModel[]): ModelMaker[] {
  const makers = new Map<string, ModelMaker>()
  for (const model of models) {
    const brandKey = makerBrandOf(model)
    const name = brandKey ? vendorDisplayName(brandKey) : null
    // By name, since one maker goes by several brand keys, such as `claude` and `anthropic`.
    const key = name?.toLowerCase() ?? OTHER_KEY
    const maker = makers.get(key)
    if (maker) maker.models.push(model)
    else makers.set(key, { key, name, brandKey, models: [model] })
  }
  return [...makers.values()].sort(
    (a, b) => rankOf(a.key) - rankOf(b.key) || b.models.length - a.models.length,
  )
}
