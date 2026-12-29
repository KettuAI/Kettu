import { describe, expect, it } from 'vitest'
import type { ProviderDiscoveredModel, ProviderModel } from '@shared/providers'
import { markEdits } from './model-edits'
import {
  applySyncedModels,
  mergeUpstreamModels,
  reconcileModelSync,
  type MergeUpstreamOptions,
} from './upstream-models'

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

  it('gives the disguised models of a gateway their real ids once it lists those', () => {
    const current = [
      stored('claude-opus-5-6'),
      stored('gpt-4o', { enabled: false, missingUpstream: true, missingSince: NOW - DAY }),
      stored('claude-fable-5-dd-o4-tpg'),
      stored('claude-fable-5-dd-5-mlg', { enabled: false }),
    ]
    const real = listed('claude-opus-5-6', 'gpt-4o', 'glm-5')

    // The user ticks models by hand, so the tick is a choice of the model it stands for.
    const byHand = merge(current, real, { picked: true, newModels: 'none' })
    expect([...byHand.keys()]).toEqual(['claude-opus-5-6', 'gpt-4o', 'glm-5'])
    expect(byHand.get('gpt-4o')).toEqual(stored('gpt-4o'))
    expect(byHand.get('glm-5')?.enabled).toBe(false)

    // New models are ticked by themselves, so what the user took out stays out.
    const byItself = merge(current, real, { picked: true })
    expect([...byItself.keys()]).toEqual(['claude-opus-5-6', 'gpt-4o', 'glm-5'])
    expect(byItself.get('gpt-4o')).toEqual(stored('gpt-4o', { enabled: false }))
  })

  it('keeps the place, tick, name and edits of a model that gets its real id', () => {
    const edited = stored('claude-fable-5-dd-5-mlg', {
      contextWindow: 5000,
      edits: { contextWindow: true },
    })
    const current = [
      stored('claude-fable-5-dd-o4-tpg', { enabled: false, name: 'GPT-4o' }),
      stored('claude-opus-5-6'),
      edited,
      stored('glm-5', { enabled: false }),
    ]
    const { models, renamed } = mergeUpstreamModels(
      current,
      listed('claude-opus-5-6', 'glm-5', 'gpt-4o'),
      { isLocal: true, now: NOW },
    )
    expect(models.map((model) => model.id)).toEqual(['gpt-4o', 'claude-opus-5-6', 'glm-5'])
    expect(models[0]).toEqual(stored('gpt-4o', { enabled: false, name: 'GPT-4o' }))
    expect(models[2]).toMatchObject({ contextWindow: 5000, enabled: false })
    expect(renamed).toEqual({
      'claude-fable-5-dd-o4-tpg': 'gpt-4o',
      'claude-fable-5-dd-5-mlg': 'glm-5',
    })
  })

  it('keeps disguised ids where the gateway lists nothing else', () => {
    const ids = ['claude-opus-5-6', 'claude-fable-5-dd-o4-tpg']
    const models = merge(
      ids.map((id) => stored(id)),
      listed(...ids),
    )
    expect([...models.values()]).toEqual(ids.map((id) => stored(id)))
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
    expect(merge([edited], listed('glm-5')).get('glm-5')).toMatchObject(edited)
  })

  it('keeps a model whose details the user edited for as long as it is missing (#10042)', () => {
    const price = { currency: 'USD', input: 3, output: 15 }
    const edits: Partial<ProviderModel>[] = [
      { name: 'Mine' },
      { contextWindow: 9 },
      { price },
      { price: null, priceCleared: true },
    ]
    for (const edit of edits) {
      for (const isLocal of [false, true]) {
        for (const enabled of [false, true]) {
          const edited = stored('glm-4', { ...edit, enabled, userModified: true })
          const options = { isLocal, picked: true }
          const gone = merge([stored('glm-5'), edited], listed('glm-5'), options)
          expect(gone.get('glm-4')).toEqual({ ...edited, missingUpstream: true, missingSince: NOW })

          const later = { ...options, now: NOW + 60 * DAY }
          const kept = merge([...gone.values()], listed('glm-5'), later)
          expect(kept.get('glm-4')).toEqual(gone.get('glm-4'))
          const back = merge([...kept.values()], listed('glm-5', 'glm-4'), later)
          expect(back.get('glm-4')).toMatchObject(edited)
          expect(back.get('glm-4')?.missingUpstream).toBeUndefined()
        }
      }
    }
  })

  it('follows the new catalog after another key, with the edits of models both have (#10042)', () => {
    const edited = stored('both', { name: 'Mine', contextWindow: 9, userModified: true })
    const models = merge(
      [edited, stored('old', { name: 'Old', userModified: true })],
      listed('both', 'new'),
      { reconnected: true },
    )
    expect([...models.keys()]).toEqual(['both', 'new'])
    expect(models.get('both')).toMatchObject(edited)
  })

  it('does not take a tick for an edit of the details', () => {
    const before = [stored('glm-5'), stored('glm-4')]
    const ticked = markEdits(
      before.map((model) => ({ ...model, userModified: true })),
      before,
    )
    const gone = merge(ticked, listed('glm-5'))
    expect(gone.get('glm-4')?.missingUpstream).toBe(true)
    expect(merge([...gone.values()], listed('glm-5'), { now: NOW + 14 * DAY }).has('glm-4')).toBe(
      false,
    )

    // An earlier version saved no difference, which the next listing with the model shows.
    const older = merge([stored('glm-5'), stored('glm-4', { userModified: true })], listed('glm-4'))
    expect(merge([...older.values()], listed('glm-5'), { isLocal: true }).has('glm-4')).toBe(false)
  })

  it('tells an edit of the details from a tick, whichever came first', () => {
    const plain = stored('glm-4', { contextFilled: true })
    const tick = (model: ProviderModel) => ({
      ...model,
      enabled: !model.enabled,
      userModified: true,
    })
    const mark = (next: ProviderModel, before: ProviderModel) => markEdits([next], [before])[0]!

    const ticked = mark(tick(plain), plain)
    expect(ticked.onlyTicked).toBe(true)
    // A client need not send the mark back.
    expect(mark({ ...tick(ticked), onlyTicked: undefined }, ticked).onlyTicked).toBe(true)
    const edited = mark({ ...ticked, name: 'Mine' }, ticked)
    expect(edited.onlyTicked).toBeUndefined()
    expect(mark(tick(edited), edited).onlyTicked).toBeUndefined()
    // Saving the form as it was changes nothing.
    expect(mark({ ...plain, reasoning: false, userModified: true }, plain).onlyTicked).toBe(true)
  })

  it('never flags manually added custom models as missingUpstream and clears stale flags (#14048)', () => {
    const custom = stored('cn:deepseek-v4.1-flash', {
      source: 'custom',
      enabled: true,
      userModified: true,
    })
    const staleCustom = stored('us:claude-opus-4-6', {
      source: 'custom',
      enabled: true,
      missingUpstream: true,
      missingSince: NOW - DAY,
    })
    const synced = stored('deepseek-v4.1-flash')

    for (const isLocal of [false, true]) {
      const merged = merge([custom, staleCustom, synced], listed('other-model'), { isLocal })
      expect(merged.get('cn:deepseek-v4.1-flash')).toMatchObject({
        enabled: true,
        source: 'custom',
      })
      expect(merged.get('cn:deepseek-v4.1-flash')?.missingUpstream).toBeUndefined()
      expect(merged.get('us:claude-opus-4-6')?.missingUpstream).toBeUndefined()
      expect(merged.get('us:claude-opus-4-6')?.missingSince).toBeUndefined()
      if (!isLocal) expect(merged.get('deepseek-v4.1-flash')?.missingUpstream).toBe(true)
    }

    // Complete empty listing on a local proxy marks synced models missing, not custom ones.
    const emptyLocal = mergeUpstreamModels([custom, staleCustom, synced], [], {
      isLocal: true,
      complete: true,
      now: NOW,
    })
    expect(emptyLocal.changed).toBe(true)
    const byId = new Map(emptyLocal.models.map((model) => [model.id, model]))
    expect(byId.get('cn:deepseek-v4.1-flash')?.missingUpstream).toBeUndefined()
    expect(byId.get('us:claude-opus-4-6')?.missingUpstream).toBeUndefined()
    expect(byId.get('deepseek-v4.1-flash')?.missingUpstream).toBe(true)

    // Partial or remote empty listing still clears stale missingUpstream on custom models.
    const emptyRemote = mergeUpstreamModels([staleCustom, synced], [], {
      isLocal: false,
      complete: true,
      now: NOW,
    })
    expect(emptyRemote.changed).toBe(true)
    expect(emptyRemote.models.find((m) => m.id === 'us:claude-opus-4-6')?.missingUpstream).toBe(
      undefined,
    )
    expect(emptyRemote.models.find((m) => m.id === 'deepseek-v4.1-flash')?.missingUpstream).toBe(
      undefined,
    )
  })
})

describe('reconcileModelSync and applySyncedModels', () => {
  it('filters redundant disguised upstream ids and migrates stored disguised ids cleanly (#12217)', () => {
    const current = [
      stored('claude-opus-5-6'),
      stored('claude-fable-5-dd-o4-tpg', {
        contextWindow: 64_000,
        edits: { contextWindow: true },
        missingUpstream: true,
        missingSince: NOW - DAY,
      }),
    ]
    const upstream = listed('claude-opus-5-6', 'claude-fable-5-dd-o4-tpg', 'gpt-4o', 'glm-5')

    const sync = reconcileModelSync(current, upstream, { complete: true, checkedAt: NOW })
    expect(sync.added.map((model) => model.id)).toEqual(['glm-5'])
    expect(sync.missing).toEqual([])
    expect(sync.unchanged).toEqual(['claude-opus-5-6', 'gpt-4o'])
    expect(sync.renamed).toEqual({ 'claude-fable-5-dd-o4-tpg': 'gpt-4o' })
    expect(sync.modelsChanged).toBe(true)
    expect(sync.models.find((model) => model.id === 'gpt-4o')).toMatchObject({
      id: 'gpt-4o',
      contextWindow: 64_000,
      enabled: true,
    })
    expect(sync.models.find((model) => model.id === 'gpt-4o')?.missingUpstream).toBeUndefined()
  })

  it('drops disguised additions alongside real ids and records renames on applySyncedModels (#12217)', () => {
    const current = [stored('claude-fable-5-dd-o4-tpg')]
    const applied = applySyncedModels(current, {
      remove: ['claude-fable-5-dd-o4-tpg'],
      add: [stored('gpt-4o'), stored('claude-fable-5-dd-o4-tpg')],
    })
    expect(applied.models.map((model) => model.id)).toEqual(['gpt-4o'])
    expect(applied.renamed).toEqual({ 'claude-fable-5-dd-o4-tpg': 'gpt-4o' })

    const merged = applySyncedModels(current, {
      add: [stored('gpt-4o', { enabled: false })],
    })
    expect(merged.models.map((model) => model.id)).toEqual(['gpt-4o'])
    expect(merged.renamed).toEqual({ 'claude-fable-5-dd-o4-tpg': 'gpt-4o' })
  })

  it('keeps custom models out of missing and clears stale missingUpstream in reconcileModelSync (#14048)', () => {
    const current = [
      stored('deepseek-v4.1-flash'),
      stored('deepseek-old', { source: 'preset' }),
      stored('cn:deepseek-v4.1-flash', {
        source: 'custom',
        missingUpstream: true,
        missingSince: NOW - DAY,
      }),
    ]
    const sync = reconcileModelSync(current, listed('deepseek-v4.1-flash'), {
      complete: true,
      checkedAt: NOW,
    })
    expect(sync.unchanged).toEqual(['deepseek-v4.1-flash'])
    expect(sync.missing).toEqual(['deepseek-old'])
    expect(sync.modelsChanged).toBe(true)
    expect(sync.models.find((m) => m.id === 'deepseek-old')?.missingUpstream).toBe(true)
    expect(sync.models.find((m) => m.id === 'cn:deepseek-v4.1-flash')?.missingUpstream).toBe(
      undefined,
    )
    expect(sync.models.find((m) => m.id === 'cn:deepseek-v4.1-flash')?.missingSince).toBeUndefined()
  })
})
