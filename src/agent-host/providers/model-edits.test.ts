import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostSyncModelProviderItem } from '@shared/config-sync-bridge'
import { isFieldEdited, syncedModelEdits } from '@shared/model-edits'
import type { ProviderDiscoveredModel, ProviderModel } from '@shared/providers'
import { sanitizeModelProviderStructure } from '../../main/sync/provider'
import { createActiveRecord, earlierForms, mergeCollectionItem } from '../../main/sync/merge'
import { ProviderLibrary } from './library'
import { markEdits, syncedModels } from './model-edits'
import { mergeUpstreamModels } from './upstream-models'
import { validateProviderUpdate } from './validate'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const PRICE = { currency: 'USD', input: 3, output: 15 }
const OWN_PRICE = { currency: 'USD', input: 1, output: 2 }

function model(overrides: Partial<ProviderModel> = {}): ProviderModel {
  return {
    id: 'sample',
    name: 'Sample',
    contextWindow: 128_000,
    price: PRICE,
    enabled: true,
    source: 'synced',
    ...overrides,
  }
}

function listing(overrides: Partial<ProviderDiscoveredModel> = {}): ProviderDiscoveredModel {
  return { id: 'sample', name: 'Sample', contextWindow: 128_000, price: PRICE, ...overrides }
}

function refresh(current: ProviderModel, upstream = listing()): ProviderModel {
  return mergeUpstreamModels([current], [upstream], { isLocal: false, picked: true, now: 1 })
    .models[0]!
}

function save(before: ProviderModel, change: Partial<ProviderModel>): ProviderModel {
  return markEdits([{ ...before, ...change, userModified: true }], [before])[0]!
}

/** A provider's item as a computer with `models` sends it, and as 0.1.99 and earlier do. */
function sent(models: ProviderModel[]): Pick<HostSyncModelProviderItem, 'modelEdits'> {
  return { modelEdits: syncedModelEdits(models) }
}
const EARLIER = {}

function plain(current: ProviderModel): ProviderModel {
  const { userModified, onlyTicked, edits, reported, ...rest } = current
  void [userModified, onlyTicked, edits, reported]
  return rest
}

function sync(
  incoming: ProviderModel,
  item: Pick<HostSyncModelProviderItem, 'modelEdits' | 'replaces'>,
  current?: ProviderModel,
): ProviderModel {
  return syncedModels([plain(incoming)], item, current ? [current] : [])[0]!
}

describe('the fields of a model the user edited (#9769)', () => {
  it('pins only the field that changed', () => {
    const now = listing({ name: 'New', contextWindow: 256_000, price: OWN_PRICE, reasoning: true })
    const changes: [Partial<ProviderModel>, Partial<ProviderModel>][] = [
      [{ name: 'Mine' }, { contextWindow: 256_000, price: OWN_PRICE, reasoning: true }],
      [{ contextWindow: 64_000 }, { name: 'New', price: OWN_PRICE, reasoning: true }],
      [{ price: { ...PRICE, input: 9 } }, { name: 'New', contextWindow: 256_000, reasoning: true }],
      [
        { reasoning: true, reasoningLevels: ['high'] },
        { name: 'New', contextWindow: 256_000, price: OWN_PRICE },
      ],
    ]
    for (const [change, follows] of changes) {
      const refreshed = refresh(save(model(), change), now)
      expect(refreshed).toMatchObject({ ...change, ...follows, userModified: true })
      expect(refresh(refreshed, now)).toEqual(refreshed)
    }
  })

  it('pins a length fixed at what the provider says now, and gives it back', () => {
    const fixed = save(model(), { edits: { contextWindow: true } })
    expect(refresh(fixed, listing({ contextWindow: 256_000 })).contextWindow).toBe(128_000)
    const automatic = save(fixed, { contextWindow: null, edits: { contextWindow: false } })
    expect(isFieldEdited(automatic, 'contextWindow')).toBe(false)
    expect(refresh(automatic, listing({ contextWindow: 256_000 })).contextWindow).toBe(256_000)
  })

  it('keeps the marks over saves by clients that do not know them', () => {
    const edited = refresh(save(model(), { name: 'Mine' }))
    const { edits, reported, onlyTicked, userModified, ...known } = edited
    expect(edits).toEqual({ name: true })
    void [reported, onlyTicked, userModified]
    for (const phone of [
      { ...known, enabled: false, userModified: true },
      { ...known, enabled: false },
    ]) {
      const saved = markEdits([phone], [edited])[0]!
      expect(refresh(saved, listing({ name: 'New', contextWindow: 1 }))).toMatchObject({
        name: 'Mine',
        contextWindow: 1,
        enabled: false,
      })
    }
  })

  it('follows the provider in all that an added model leaves open', () => {
    const [added] = markEdits(
      [
        {
          id: 'sample',
          name: 'Mine',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'custom',
          userModified: true,
        },
      ],
      [],
    )
    const first = refresh(added!)
    expect(first).toMatchObject({ name: 'Mine', contextWindow: 128_000, price: PRICE })
    expect(refresh(first, listing({ contextWindow: 256_000 })).contextWindow).toBe(256_000)
  })
})

describe('models an earlier version marked as a whole (#9769)', () => {
  it("takes a value that equals the provider's for automatic, and keeps any other", () => {
    const stored = model({ name: 'Mine', price: OWN_PRICE, userModified: true })
    expect(isFieldEdited(stored, 'contextWindow')).toBe(true)
    const first = refresh(stored)
    expect(first).toMatchObject({ name: 'Mine', contextWindow: 128_000, price: OWN_PRICE })
    const later = refresh(first, listing({ name: 'New', contextWindow: 256_000 }))
    expect(later).toMatchObject({ name: 'Mine', contextWindow: 256_000, price: OWN_PRICE })

    const apart = refresh(model({ contextWindow: 9_000, userModified: true }))
    expect(refresh(apart, listing({ contextWindow: 256_000 })).contextWindow).toBe(9_000)
  })

  it('loses nothing when it is saved again before a listing', () => {
    const stored = model({ name: 'Mine', contextWindow: 9_000, userModified: true })
    const saved = save(stored, { price: OWN_PRICE })
    expect(refresh(saved, listing({ name: 'New', contextWindow: 1 }))).toMatchObject({
      name: 'Mine',
      contextWindow: 9_000,
      price: OWN_PRICE,
    })
  })

  it('leaves an earlier version, and what comes back from it, every edit', () => {
    const edited = refresh(save(model(), { name: 'Mine', contextWindow: 9_000 }))
    // It goes by this mark, and saves a model without the fields it does not know.
    expect(edited.userModified).toBe(true)
    const { edits, reported, onlyTicked, ...saved } = { ...edited, enabled: false }
    void [edits, reported, onlyTicked]
    expect(refresh(saved, listing({ contextWindow: 256_000, name: 'New' }))).toMatchObject({
      name: 'Mine',
      contextWindow: 9_000,
      enabled: false,
    })
  })
})

describe('the marks of edited models in config sync (#10158)', () => {
  const edited = refresh(save(model(), { name: 'Mine' }))

  it('brings the marks along, so that a listing keeps the edit there too', () => {
    const other = sync(edited, sent([edited]))
    expect(refresh(other, listing({ name: 'New', contextWindow: 256_000 }))).toMatchObject({
      name: 'Mine',
      contextWindow: 256_000,
    })
    expect(syncedModelEdits([other])).toEqual(syncedModelEdits([edited]))

    const ticked = save(model(), { enabled: false })
    expect(ticked.onlyTicked).toBe(true)
    expect(sync(ticked, sent([ticked]))).toMatchObject({ userModified: true, onlyTicked: true })
    const whole = model({ name: 'Mine', userModified: true })
    expect(refresh(sync(whole, sent([whole])), listing({ name: 'New' })).name).toBe('Mine')
  })

  it('keeps the marks and the edits when an earlier version sends the provider back', () => {
    const cleared = refresh(save(model(), { price: null, priceCleared: true }))
    const all = [edited, cleared, refresh(save(model(), { contextWindow: 9_000 }))]
    for (const mine of all) {
      const back = plain(mine)
      delete back.priceCleared
      expect(sync(back, EARLIER, mine)).toMatchObject({ ...plain(mine), edits: mine.edits })
      // Its own refresh of the list put the provider's values over the edit.
      expect(sync(model(), EARLIER, mine)).toMatchObject({ ...plain(mine), edits: mine.edits })
    }
    // A model it dropped once the provider stopped listing it.
    expect(syncedModels([], EARLIER, [edited, model({ id: 'plain' })])).toEqual([edited])
    expect(syncedModels([], sent([]), [edited])).toEqual([])
  })

  it('takes over what the user changed on a computer with an earlier version', () => {
    const changed = sync(model({ name: 'Theirs' }), EARLIER, edited)
    expect(changed.name).toBe('Theirs')
    expect(refresh(changed, listing({ name: 'New' })).name).toBe('Theirs')
  })

  it('lets the other computer give a field back, and keeps an edit it does not know of', () => {
    const restored = save(edited, { name: 'Sample' })
    expect(restored.edits).toEqual({ name: false })
    const taken = sync(restored, sent([restored]), edited)
    expect(refresh(taken, listing({ name: 'New' })).name).toBe('New')
    expect(sync(model(), sent([model()]), edited).name).toBe('Mine')
  })

  it('takes the version the user chose as it is', () => {
    const chosen = sync(model(), { ...sent([model()]), replaces: true }, edited)
    expect(refresh(chosen, listing({ name: 'New' })).name).toBe('New')
    const earlier = sync(model({ name: 'Theirs' }), { replaces: true }, edited)
    expect(refresh(earlier, listing({ name: 'New' })).name).toBe('Theirs')
  })

  it('settles: both computers end with the same marks', () => {
    const states = [
      model(),
      edited,
      save(model(), { enabled: false }),
      save(edited, { name: 'Sample' }),
      model({ name: 'Mine', userModified: true }),
      save(edited, { contextWindow: 9_000 }),
    ]
    for (const a of states) {
      for (const b of states) {
        const first = sync(a, sent([a]), b)
        const second = sync(first, sent([first]), a)
        const third = sync(second, sent([second]), first)
        expect(plain(third)).toEqual(plain(second))
        expect(syncedModelEdits([third])).toEqual(syncedModelEdits([second]))
      }
    }
  })

  it('asks when both sides edited the same field, and not over marks alone', () => {
    const item = (deviceId: string, current: ProviderModel, earlier = false) => {
      const value = {
        kind: 'model_provider',
        id: 'p',
        models: [plain(current)],
        ...(earlier ? {} : sent([current])),
      }
      return createActiveRecord({
        domain: 'optional',
        itemId: 'model-provider:p',
        value: value as Record<string, unknown>,
        lamport: 1,
        updatedAt: 1,
        deviceId,
        baseChecksum: 'before',
      })
    }
    const theirs = save(model(), { name: 'Theirs' })
    expect(mergeCollectionItem(item('a', edited), item('b', theirs)).winner).toBe('conflict')
    expect(mergeCollectionItem(item('a', edited), item('b', edited, true)).conflict).toBeNull()
  })

  it('knows the item each earlier version sends back', () => {
    const price = { price: null, priceCleared: true }
    const item = { kind: 'model_provider', routeId: 'cn', models: [{ id: 'a', ...price }] }
    expect(earlierForms({ ...item, modelEdits: [] })).toEqual([
      item,
      { ...item, models: [{ id: 'a', price: null }] },
      { kind: 'model_provider', models: [{ id: 'a', price: null }] },
    ])
  })

  it('edits on one computer, syncs and refreshes on the other', async () => {
    let upstream = { id: 'sample', name: 'Sample', context_window: 128_000 }
    const open = async () => {
      const userDataPath = await mkdtemp(join(tmpdir(), 'kettu-model-edits-'))
      const library = new ProviderLibrary({
        userDataPath,
        saveSecretKey: async () => {},
        fetch: async () =>
          new Response(JSON.stringify({ data: [upstream] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      })
      cleanups.push(async () => {
        library.stop()
        await library.flush()
        await rm(userDataPath, { recursive: true, force: true })
      })
      await library.load()
      return library
    }
    const [a, b] = [await open(), await open()]
    const { id } = await a.create({ name: 'Proxy', endpoints: { chat: 'http://127.0.0.1:1/v1' } })
    const list = (on: ProviderLibrary) => on.refreshModels({ providerIds: [id], force: true })
    await list(a)
    const models = [{ ...a.get(id)!.models[0]!, name: 'Mine', userModified: true }]
    await a.update(id, validateProviderUpdate({ providerId: id, patch: { models } }).patch)
    await b.syncUpsertStructure(sanitizeModelProviderStructure(a.get(id)!))

    upstream = { ...upstream, name: 'New', context_window: 256_000 }
    for (const each of [a, b]) {
      await list(each)
      expect(each.get(id)!.models[0]).toMatchObject({ name: 'Mine', contextWindow: 256_000 })
    }
    expect(sanitizeModelProviderStructure(b.get(id)!)).toEqual(
      sanitizeModelProviderStructure(a.get(id)!),
    )
  })
})
