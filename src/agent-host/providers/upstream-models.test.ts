import { describe, expect, it } from 'vitest'
import type { ProviderDiscoveredModel, ProviderModel } from '@shared/providers'
import { mergeUpstreamModels, type MergeUpstreamOptions } from './upstream-models'

const DAY = 24 * 60 * 60_000
const NOW = 100 * DAY

function stored(id: string, overrides: Partial<ProviderModel> = {}): ProviderModel {
  return { id, contextWindow: 1000, price: null, enabled: true, source: 'synced', ...overrides }
}

function listed(...ids: string[]): ProviderDiscoveredModel[] {
  return ids.map((id) => ({ id, contextWindow: 1000 }))
}

function merge(
  current: ProviderModel[],
  upstream: ProviderDiscoveredModel[],
  options: Partial<MergeUpstreamOptions> = {},
): Map<string, ProviderModel> {
  const { models } = mergeUpstreamModels(current, upstream, {
    isLocal: false,
    now: NOW,
    ...options,
  })
  return new Map(models.map((model) => [model.id, model]))
}

/** A catalog too large for the menu, with one series in it. */
const LARGE = Array.from(
  { length: 40 },
  (_, i) => `vendor-${String.fromCharCode(97 + (i % 26))}${i}`,
)

describe('mergeUpstreamModels', () => {
  it('puts what a small catalog adds into the menu, marked as new for a week', () => {
    const models = merge([stored('glm-5')], listed('glm-5', 'glm-5.2'))
    expect(models.get('glm-5.2')).toMatchObject({ enabled: true, isNew: true, newSince: NOW })

    const later = merge([...models.values()], listed('glm-5', 'glm-5.2'), { now: NOW + 8 * DAY })
    expect(later.get('glm-5.2')).toMatchObject({ enabled: true })
    expect(later.get('glm-5.2')?.isNew).toBeUndefined()
  })

  it('adds only newer models of a series in the menu from a large catalog', () => {
    const current = [
      stored('claude-opus-5-5'),
      ...LARGE.map((id) => stored(id, { enabled: false })),
    ]
    const models = merge(
      current,
      listed('claude-opus-5-5', ...LARGE, 'claude-opus-5-6', 'claude-haiku-5-5'),
      { picked: true },
    )
    expect(models.get('claude-opus-5-6')?.enabled).toBe(true)
    expect(models.get('claude-haiku-5-5')).toMatchObject({ enabled: false, isNew: true })
  })

  it('follows the choice for new models and keeps an emptied menu empty', () => {
    const current = [stored('glm-5')]
    const upstream = listed('glm-5', 'glm-5.2')
    expect(merge(current, upstream, { newModels: 'none' }).get('glm-5.2')?.enabled).toBe(false)
    expect(merge(current, upstream, { cleared: true }).get('glm-5.2')?.enabled).toBe(false)
  })

  it('starts an untouched large catalog with a few models, none of them new', () => {
    const models = merge([], listed('claude-opus-5-6', 'gpt-5.5', ...LARGE))
    const inMenu = [...models.values()].filter((model) => model.enabled).map((model) => model.id)
    expect(inMenu).toEqual(['claude-opus-5-6', 'gpt-5.5'])
    expect([...models.values()].some((model) => model.isNew)).toBe(false)
  })

  it('keeps a model of the menu that is gone upstream for two weeks, with its tick', () => {
    const gone = merge([stored('glm-5'), stored('glm-4')], listed('glm-5'))
    expect(gone.get('glm-4')).toMatchObject({
      enabled: true,
      missingUpstream: true,
      missingSince: NOW,
    })
    const back = merge([...gone.values()], listed('glm-5', 'glm-4'), { now: NOW + DAY })
    expect(back.get('glm-4')).toEqual(stored('glm-4'))
    const over = merge([...gone.values()], listed('glm-5'), { now: NOW + 14 * DAY })
    expect(over.has('glm-4')).toBe(false)
  })

  it('remembers a model the user took out while it is gone', () => {
    const current = [stored('glm-5'), stored('glm-4', { enabled: false })]
    const gone = merge(current, listed('glm-5'), { picked: true })
    const back = merge([...gone.values()], listed('glm-5', 'glm-4'), { picked: true })
    expect(back.get('glm-4')?.enabled).toBe(false)
  })

  it('drops the old catalog after another key or address was entered', () => {
    const models = merge([stored('model-a')], listed('model-b'), { reconnected: true })
    expect([...models.keys()]).toEqual(['model-b'])
  })

  it('leaves everything alone when only part of the catalog was listed', () => {
    const models = merge([stored('glm-5'), stored('glm-4')], listed('glm-5'), { complete: false })
    expect(models.get('glm-4')).toEqual(stored('glm-4'))
  })

  it('leaves out models no agent can run on and fills in a missing context length', () => {
    const models = merge(
      [],
      [
        { id: 'claude-opus-4-5', contextWindow: null },
        { id: 'text-embedding-3-large', contextWindow: null },
      ],
    )
    expect([...models.keys()]).toEqual(['claude-opus-4-5'])
    expect(models.get('claude-opus-4-5')).toMatchObject({ contextFilled: true })
    expect(models.get('claude-opus-4-5')?.contextWindow).toBeGreaterThan(100_000)
  })

  it('takes the prices a provider lists, unless the user or a preset gave one', () => {
    const price = { currency: 'USD', input: 3, output: 15 }
    const own = { currency: 'CNY', input: 1, output: 2 }
    const upstream = listed('a', 'b', 'c', 'd').map((model) => ({ ...model, price }))
    const models = merge(
      [
        stored('a', { price: own }),
        stored('b', { price: own, userModified: true }),
        stored('c', { price: own, source: 'preset' }),
      ],
      upstream,
    )
    expect(['a', 'b', 'c', 'd'].map((id) => models.get(id)?.price)).toEqual([
      price,
      own,
      own,
      price,
    ])
  })

  it('fills in a missing price, but not one the user took out (#9904)', () => {
    const price = { currency: 'USD', input: 3, output: 15 }
    const upstream = listed('ticked', 'synced', 'preset', 'custom').map((m) => ({ ...m, price }))
    const taken = { price: null, priceCleared: true, userModified: true }
    const models = merge(
      [
        // A tick marks the model as edited too, which says nothing about its price.
        stored('ticked', { userModified: true }),
        stored('synced', taken),
        stored('preset', { ...taken, source: 'preset' }),
        stored('custom', { ...taken, source: 'custom' }),
      ],
      upstream,
    )
    expect(models.get('ticked')?.price).toEqual(price)
    for (const id of ['synced', 'preset', 'custom']) {
      expect(models.get(id), id).toMatchObject({ price: null, priceCleared: true })
    }
  })

  it('keeps what the user edited', () => {
    const edited = stored('glm-5', { name: 'Mine', contextWindow: 9, userModified: true })
    expect(merge([edited], listed('glm-5')).get('glm-5')).toEqual(edited)
  })
})
