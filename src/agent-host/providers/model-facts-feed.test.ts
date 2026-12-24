import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Fetch } from '../proxy-fetch'
import { ProviderLibrary } from './library'
import { adoptModelData, BUNDLED_MODEL_DATA, makerFacts, publicContextWindow } from './model-facts'

const HOUR = 60 * 60_000
const START = Date.parse('2099-01-01T00:00:00Z')

const listed = (context: number, more: object = {}) => ({
  modalities: { input: ['text', 'image'], output: ['text'] },
  limit: { context, output: 64_000 },
  ...more,
})

/** models.dev's list, long enough to be taken for it. */
function modelsDev(context: number): string {
  const many = Array.from({ length: 1_100 }, (_, i) => [`reseller-${i}`, listed(8_000)])
  const own = Array.from({ length: 120 }, (_, i) => [`maker-${i}`, listed(16_000)])
  const fresh = listed(context, {
    canonical_model_id: 'anthropic/claude-next',
    reasoning: true,
    reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
    cost: { input: 3, output: 15, cache_read: 0.3 },
  })
  return JSON.stringify({
    anthropic: { models: { ...Object.fromEntries(own), 'claude-next': fresh } },
    reseller: {
      models: {
        ...Object.fromEntries(many),
        'claude-next': listed(1_000, { cost: { input: 9, output: 9 } }),
      },
    },
  })
}

describe('ModelFactsFeed', () => {
  let dir = ''
  let now = START
  let answer: () => Response
  let asked: { url: string; etag: string | null }[] = []
  const fetch: Fetch = async (input, init) => {
    const url = String(input)
    if (url.startsWith('https://relay.example/')) {
      return Response.json({ data: [{ id: 'claude-next' }, { id: 'claude-later' }] })
    }
    asked.push({ url, etag: new Headers(init?.headers).get('if-none-match') })
    return answer()
  }
  const open = async () => {
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch,
      now: () => now,
    })
    await library.load()
    return library
  }
  const add = (library: ProviderLibrary) =>
    library.create({
      name: 'Relay',
      endpoints: { chat: 'https://relay.example/v1' },
      models: [
        { id: 'claude-next', contextWindow: null, price: null, enabled: true, source: 'synced' },
      ],
    })

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-model-facts-'))
    now = START
    asked = []
    answer = () => new Response(modelsDev(200_000), { headers: { etag: '"one"' } })
  })
  afterEach(async () => {
    adoptModelData(BUNDLED_MODEL_DATA)
    await rm(dir, { recursive: true, force: true })
  })

  it('asks only with a provider, once a day, and fills in what the maker says', async () => {
    const library = await open()
    await library.modelFacts.check()
    expect(asked).toEqual([])

    const { id } = await add(library)
    await library.modelFacts.check()
    expect(asked).toEqual([{ url: 'https://models.dev/api.json', etag: null }])
    const model = library.get(id)!.models[0]!
    expect(model).toMatchObject({ contextWindow: 200_000, contextFilled: true, price: null })
    expect(model.makerFacts).toEqual({
      price: { currency: 'USD', input: 3, output: 15, cacheRead: 0.3 },
      maxOutputTokens: 64_000,
      reasoning: true,
      reasoningLevels: ['low', 'high'],
      images: true,
    })

    now += 23 * HOUR
    await library.modelFacts.check()
    expect(asked).toHaveLength(1)
    now += HOUR
    answer = () => new Response(null, { status: 304 })
    await library.modelFacts.check()
    expect(asked[1]!.etag).toBe('"one"')
    expect(publicContextWindow('claude-next')).toBe(200_000)
  })

  it('never stores what the maker says with the models', async () => {
    const library = await open()
    const { id } = await add(library)
    await library.modelFacts.check()
    await library.update(id, { models: library.get(id)!.models })
    await library.flush()
    const saved = await readFile(path.join(dir, 'state', 'providers.json'), 'utf8')
    expect(saved).toContain('claude-next')
    expect(saved).not.toContain('makerFacts')
  })

  it('goes by the last answer after a restart, and by the snapshot when that is damaged', async () => {
    const library = await open()
    await add(library)
    await library.modelFacts.check()

    adoptModelData(BUNDLED_MODEL_DATA)
    expect(makerFacts('claude-next')).toBeNull()
    await open()
    expect(makerFacts('claude-next')?.maxOutputTokens).toBe(64_000)

    adoptModelData(BUNDLED_MODEL_DATA)
    await writeFile(path.join(dir, 'state', 'model-facts.json'), '{"cut":1,"data":{')
    await open()
    expect(makerFacts('claude-next')).toBeNull()
  })

  it('keeps what it has when the answer is not the list', async () => {
    const library = await open()
    await add(library)
    const known = Object.keys(BUNDLED_MODEL_DATA.context)[0]!
    for (const bad of ['{}', 'not json', '{"anthropic":{"models":{"claude-next":7}}}']) {
      answer = () => new Response(bad)
      await library.modelFacts.check()
      now += HOUR
    }
    answer = () => new Response('', { status: 500 })
    await library.modelFacts.check()
    expect(asked).toHaveLength(4)
    expect(publicContextWindow(known)).toBe(BUNDLED_MODEL_DATA.context[known])
    expect(publicContextWindow('claude-next')).toBeNull()
  })

  it('asks sooner, once, for a new model the data does not know', async () => {
    const library = await open()
    const { id } = await add(library)
    await library.modelFacts.check()
    now += 2 * HOUR
    await library.refreshModels({ providerIds: [id], force: true })
    await library.modelFacts.check()
    expect(asked).toHaveLength(2)
    now += 2 * HOUR
    await library.refreshModels({ providerIds: [id], force: true })
    await library.modelFacts.check()
    expect(asked).toHaveLength(2)
  })
})
