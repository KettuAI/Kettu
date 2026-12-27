import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProviderEndpoints } from '@shared/providers'
import { ProviderLibrary } from './library'
import { fetchProviderModels, testProviderConnection } from './probe'

const ids = (from: number, to: number): string[] =>
  Array.from({ length: to - from }, (_, index) => `claude-made-up-${from + index}`)

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const page = (list: string[], more = false): Response =>
  json({ data: list.map((id) => ({ id })), has_more: more, last_id: list.at(-1) ?? null })

/** A made-up service: answers a GET by its query and keeps what it was asked. */
function service(answer: (query: URLSearchParams, asked: number, signal: AbortSignal) => unknown) {
  const urls: string[] = []
  const fetch = (async (input: unknown, init?: RequestInit) => {
    if (init?.method !== 'GET') return json({ error: { message: 'messages: required' } }, 400)
    urls.push(String(input))
    return answer(new URL(String(input)).searchParams, urls.length, init.signal!)
  }) as never
  return { urls, fetch }
}

const ANTHROPIC: ProviderEndpoints = { anthropic: 'https://models.example.com' }
const GEMINI: ProviderEndpoints = { gemini: 'https://gemini.example.com' }

const list = (endpoints: ProviderEndpoints, fetch: never, timeoutMs?: number) =>
  fetchProviderModels({
    endpoints,
    authKind: 'x-api-key',
    apiKey: 'made-up-key',
    fetch,
    ...(timeoutMs ? { timeoutMs } : {}),
  })

it('keeps the levels it knows of a list with others (#11973)', async () => {
  const levels = [['low', 'max', 'ultra', 'persistent'], ['low', 'turbo'], ['turbo'], []]
  const { fetch } = service(() =>
    json({ data: levels.map((listed, i) => ({ id: `made-up-${i}`, reasoning_levels: listed })) }),
  )
  const { models } = await list(ANTHROPIC, fetch)
  expect(models.map((model) => model.reasoningLevels)).toEqual([levels[0], ['low'], undefined, []])
})

describe('Anthropic model lists', () => {
  it('asks for the largest page and follows the cursor to the end', async () => {
    const { urls, fetch } = service((query) =>
      query.get('after_id') ? page(ids(20, 25)) : page(ids(0, 20), true),
    )
    const result = await list(ANTHROPIC, fetch)
    expect(result.models.map((model) => model.id)).toEqual(ids(0, 25))
    expect(result.modelsComplete).toBe(true)
    expect(urls).toEqual([
      'https://models.example.com/v1/models?limit=1000',
      'https://models.example.com/v1/models?limit=1000&after_id=claude-made-up-19',
    ])
  })

  it('keeps the limit and query of the address', async () => {
    const { urls, fetch } = service(() => page(ids(0, 2)))
    await list({ anthropic: 'https://models.example.com?limit=5&team=a%2Fb' }, fetch)
    expect(urls).toEqual(['https://models.example.com/v1/models?limit=5&team=a%2Fb'])
  })

  it.each([
    ['a page that fails', () => json({ error: 'busy' }, 503)],
    ['a page refused', () => json({ error: 'slow down' }, 429)],
    ['a page that is no list', () => json({ ok: true })],
    ['a page that cannot be reached', () => Promise.reject(new Error('connection reset'))],
    ['the first page again', () => page(ids(0, 20))],
    ['the first page and cursor again', () => page(ids(0, 20), true)],
  ])('is incomplete after %s, with what was read', async (_, second) => {
    const { urls, fetch } = service((query) =>
      query.get('after_id') ? second() : page(ids(0, 20), true),
    )
    const result = await list(ANTHROPIC, fetch)
    expect(result.outcome).toBe('ok')
    expect(result.models.map((model) => model.id)).toEqual(ids(0, 20))
    expect(result.modelsComplete).toBe(false)
    expect(urls).toHaveLength(2)
  })

  it('is incomplete when more is said to follow without a cursor', async () => {
    const { fetch } = service(() => json({ data: [{ id: 'claude-made-up-0' }], has_more: true }))
    expect((await list(ANTHROPIC, fetch)).modelsComplete).toBe(false)
  })

  it('stops after 20 pages', async () => {
    const { urls, fetch } = service((_, asked) => page(ids(asked, asked + 1), true))
    const result = await list(ANTHROPIC, fetch)
    expect(urls).toHaveLength(20)
    expect(result.models).toHaveLength(20)
    expect(result.modelsComplete).toBe(false)
  })

  it('takes a 20th page that is the last', async () => {
    const { fetch } = service((_, asked) => page(ids(asked, asked + 1), asked < 20))
    expect((await list(ANTHROPIC, fetch)).modelsComplete).toBe(true)
  })

  it('gives all pages together the time of one', async () => {
    const signals = new Set<AbortSignal>()
    const { fetch } = service((query, _, signal) => {
      signals.add(signal)
      if (!query.get('after_id')) return page(ids(0, 20), true)
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason as Error))
      })
    })
    const result = await list(ANTHROPIC, fetch, 50)
    expect(signals.size).toBe(1)
    expect(result.models).toHaveLength(20)
    expect(result.modelsComplete).toBe(false)
  })

  it('asks a service that refuses the limit again without it, as incomplete', async () => {
    const { urls, fetch } = service((query) =>
      query.has('limit') ? json({ error: 'unknown parameter: limit' }, 400) : page(ids(0, 3)),
    )
    const result = await list(ANTHROPIC, fetch)
    expect(result.outcome).toBe('ok')
    expect(result.models).toHaveLength(3)
    expect(result.modelsComplete).toBe(false)
    expect(urls.at(-1)).toBe('https://models.example.com/v1/models')
  })

  it('keeps an outage from passing for a service without a list', async () => {
    const { fetch } = service((query) =>
      query.has('limit') ? json({ error: 'busy' }, 503) : json({}, 404),
    )
    const result = await list({ ...ANTHROPIC, chat: 'https://chat.example.com/v1' }, ((
      input: unknown,
      init: RequestInit,
    ) =>
      String(input).startsWith('https://chat.')
        ? Promise.resolve(page(ids(0, 1)))
        : (fetch as typeof globalThis.fetch)(String(input), init)) as never)
    expect(result.outcome).toBe('ok')
    expect(result.modelsComplete).toBe(false)
  })

  it('does not ask again after a refused key', async () => {
    const { urls, fetch } = service(() => json({ error: 'invalid api key' }, 401))
    expect((await list(ANTHROPIC, fetch)).outcome).toBe('auth_error')
    expect(urls).toHaveLength(1)
  })

  it('tells a connection test of an incomplete list', async () => {
    const { fetch } = service((query) =>
      query.get('after_id') ? json({}, 500) : page(ids(0, 20), true),
    )
    const result = await testProviderConnection({
      endpoints: ANTHROPIC,
      authKind: 'x-api-key',
      apiKey: 'made-up-key',
      fetch,
    })
    expect(result.outcome).toBe('ok')
    expect(result.modelsComplete).toBe(false)
  })
})

describe('Gemini model lists', () => {
  const models = (list: string[], next?: string) =>
    json({
      models: list.map((id) => ({ name: `models/${id}` })),
      ...(next ? { nextPageToken: next } : {}),
    })

  it('follows nextPageToken, past an empty page', async () => {
    const { urls, fetch } = service((query) => {
      const token = query.get('pageToken')
      if (!token) return models(['gemini-a'], 'two/2')
      return token === 'two/2' ? json({ nextPageToken: 'three' }) : models(['gemini-b'])
    })
    const result = await list(GEMINI, fetch)
    expect(result.models.map((model) => model.id)).toEqual(['gemini-a', 'gemini-b'])
    expect(result.modelsComplete).toBe(true)
    expect(urls[1]).toMatch(/\?pageSize=1000&pageToken=two%2F2$/)
  })

  it('is incomplete when a token comes back', async () => {
    const { urls, fetch } = service((query) =>
      models([query.get('pageToken') ? 'gemini-b' : 'gemini-a'], 'same'),
    )
    const result = await list(GEMINI, fetch)
    expect(result.models).toHaveLength(2)
    expect(result.modelsComplete).toBe(false)
    expect(urls).toHaveLength(2)
  })
})

describe('OpenAI model lists', () => {
  it.each([
    ['has_more', { has_more: true, last_id: 'gpt-a' }],
    ['nextPageToken', { nextPageToken: 'two' }],
  ])('is incomplete when %s says more follows', async (_, mark) => {
    const { urls, fetch } = service(() => json({ data: [{ id: 'gpt-a' }], ...mark }))
    const endpoints = { chat: 'https://chat.example.com/v1' }
    const result = await list(endpoints, fetch)
    expect(result.modelsComplete).toBe(false)
    expect(urls).toEqual(['https://chat.example.com/v1/models'])
    const detected = await testProviderConnection({
      baseUrl: 'https://chat.example.com',
      authKind: 'bearer',
      apiKey: 'made-up-key',
      fetch,
    })
    expect(detected.outcome).toBe('ok')
    expect(detected.modelsComplete).toBe(false)
  })
})

describe('a model list that Anthropic shares with another protocol', () => {
  const SHARED: ProviderEndpoints = {
    anthropic: 'https://models.example.com',
    chat: 'https://models.example.com/v1',
  }

  it('is asked as Anthropic only when the other one fails', async () => {
    const { urls, fetch } = service((query) =>
      query.has('limit') ? page(ids(0, 2)) : json({ error: 'version required' }, 400),
    )
    const result = await list(SHARED, fetch)
    expect(result.models.map((model) => model.id)).toEqual(ids(0, 2))
    expect(result.modelsComplete).toBe(true)
    expect(urls).toEqual([
      'https://models.example.com/v1/models',
      'https://models.example.com/v1/models?limit=1000',
    ])
  })

  it('is read to the end as Anthropic when the other one gets a part', async () => {
    const { fetch } = service((query) =>
      query.has('limit') ? page(ids(0, 25)) : page(ids(0, 20), true),
    )
    const result = await list(SHARED, fetch)
    expect(result.models.map((model) => model.id)).toEqual(ids(0, 25))
    expect(result.modelsComplete).toBe(true)
  })

  it('is read to the end by connection test on shared endpoints and single-baseUrl detection (#12209)', async () => {
    const pagedFetch = (anthropicSupported: boolean) => {
      const getUrls: string[] = []
      const fetch = (async (input: unknown, init?: RequestInit) => {
        const url = String(input)
        if (init?.method !== 'GET') {
          if (url.endsWith('/v1/messages') && !anthropicSupported) {
            return json({ error: { message: 'not found' } }, 404)
          }
          return json({ error: { message: 'messages: required' } }, 400)
        }
        getUrls.push(url)
        const query = new URL(url).searchParams
        return query.has('limit') ? page(ids(0, 25)) : page(ids(0, 20), true)
      }) as never
      return { getUrls, fetch }
    }

    const configured = pagedFetch(true)
    const tested = await testProviderConnection({
      endpoints: SHARED,
      authKind: 'bearer',
      apiKey: 'made-up-key',
      fetch: configured.fetch,
    })
    expect(tested.outcome).toBe('ok')
    expect(tested.models.map((model) => model.id)).toEqual(ids(0, 25))
    expect(tested.modelsComplete).toBe(true)

    const detected = pagedFetch(true)
    const singleOk = await testProviderConnection({
      baseUrl: 'https://models.example.com',
      authKind: 'bearer',
      apiKey: 'made-up-key',
      fetch: detected.fetch,
    })
    expect(singleOk.outcome).toBe('ok')
    expect(singleOk.models.map((model) => model.id)).toEqual(ids(0, 25))
    expect(singleOk.modelsComplete).toBe(true)
    expect(detected.getUrls).toEqual([
      'https://models.example.com/v1/models',
      'https://models.example.com/v1/models?limit=1000',
    ])

    // When Anthropic inference is unavailable, single-baseUrl detection does not follow up as Anthropic.
    const chatOnly = pagedFetch(false)
    const singleChatOnly = await testProviderConnection({
      baseUrl: 'https://models.example.com',
      authKind: 'bearer',
      apiKey: 'made-up-key',
      fetch: chatOnly.fetch,
    })
    expect(singleChatOnly.outcome).toBe('ok')
    expect(singleChatOnly.models.map((model) => model.id)).toEqual(ids(0, 20))
    expect(singleChatOnly.modelsComplete).toBe(false)
    expect(chatOnly.getUrls).toEqual(['https://models.example.com/v1/models'])
  })
})

describe('a gateway that disguises ids to Anthropic clients', () => {
  const disguise = (id: string) => `claude-fable-5-dd-${[...id].reverse().join('')}`
  const answer = (plain: string[]) =>
    (async (_input: unknown, init?: RequestInit) =>
      page(
        new Headers(init?.headers).has('anthropic-version')
          ? ['claude-opus-5-6', 'claude-fable-5-dd-o4-tpg']
          : plain,
      )) as never

  it('is asked for the real ones where it has only an Anthropic address', async () => {
    const result = await list(ANTHROPIC, answer(['claude-opus-5-6', 'gpt-4o']))
    expect(result.models.map((model) => model.id)).toEqual(['claude-opus-5-6', 'gpt-4o'])
    expect(result.modelsComplete).toBe(true)
  })

  it('keeps an id that a relay knows by no other name', async () => {
    const ids = ['claude-opus-5-6', 'claude-fable-5-dd-o4-tpg']
    const result = await list(ANTHROPIC, answer(ids))
    expect(result.models.map((model) => model.id)).toEqual(ids)
  })

  it('resolves all real ids on a paged shared list when plain paging works (#12216)', async () => {
    const SHARED: ProviderEndpoints = {
      anthropic: 'https://paged-disguise.example.com',
      chat: 'https://paged-disguise.example.com/v1',
    }
    const real = ['claude-opus-5-6', ...Array.from({ length: 24 }, (_, i) => `gpt-model-${i}`)]
    const disguised = ['claude-opus-5-6', ...real.slice(1).map(disguise)]
    const fetch = (async (input: unknown, init?: RequestInit) => {
      if (init?.method !== 'GET') return json({ error: { message: 'messages: required' } }, 400)
      const url = new URL(String(input))
      const asAnthropic = new Headers(init.headers).has('anthropic-version')
      const source = asAnthropic ? disguised : real
      if (url.searchParams.has('limit')) {
        const after = url.searchParams.get('after_id')
        const start = after ? source.indexOf(after) + 1 : 0
        return page(source.slice(start), false)
      }
      return page(source.slice(0, 20), true)
    }) as never

    const refreshed = await list(SHARED, fetch)
    expect(refreshed.models.map((model) => model.id)).toEqual(real)
    expect(refreshed.modelsComplete).toBe(true)

    const tested = await testProviderConnection({
      endpoints: SHARED,
      authKind: 'bearer',
      apiKey: 'made-up-key',
      fetch,
    })
    expect(tested.models.map((model) => model.id)).toEqual(real)
    expect(tested.modelsComplete).toBe(true)

    const single = await testProviderConnection({
      baseUrl: 'https://paged-disguise.example.com',
      authKind: 'bearer',
      apiKey: 'made-up-key',
      fetch,
    })
    expect(single.models.map((model) => model.id)).toEqual(real)
    expect(single.modelsComplete).toBe(true)
  })

  it('never leaks disguised ids or marks complete when plain follow-up is truncated or fails (#12216)', async () => {
    const SHARED: ProviderEndpoints = {
      anthropic: 'https://truncated-plain.example.com',
      chat: 'https://truncated-plain.example.com/v1',
    }
    const real = ['claude-opus-5-6', ...Array.from({ length: 24 }, (_, i) => `gpt-model-${i}`)]
    const disguised = ['claude-opus-5-6', ...real.slice(1).map(disguise)]

    // Case 1: Plain listing ignores pagination and only ever returns page 1.
    const truncatedFetch = (async (_input: unknown, init?: RequestInit) => {
      if (init?.method !== 'GET') return json({ error: { message: 'messages: required' } }, 400)
      const asAnthropic = new Headers(init.headers).has('anthropic-version')
      return asAnthropic ? page(disguised, false) : page(real.slice(0, 20), true)
    }) as never

    const truncated = await list(SHARED, truncatedFetch)
    expect(truncated.models.map((model) => model.id)).toEqual(real.slice(0, 20))
    expect(truncated.models.some((model) => model.id.startsWith('claude-fable-5-dd-'))).toBe(false)
    expect(truncated.modelsComplete).toBe(false)

    // Case 2: Plain follow-up fails transiently (HTTP 503).
    const failedPlainFetch = (async (_input: unknown, init?: RequestInit) => {
      if (init?.method !== 'GET') return json({ error: { message: 'messages: required' } }, 400)
      const asAnthropic = new Headers(init.headers).has('anthropic-version')
      return asAnthropic
        ? page(['claude-opus-5-6', disguise('gpt-4o')], false)
        : json({ error: 'busy' }, 503)
    }) as never

    const failedPlain = await list(ANTHROPIC, failedPlainFetch)
    expect(failedPlain.outcome).toBe('ok')
    expect(failedPlain.models.map((model) => model.id)).toEqual(['claude-opus-5-6'])
    expect(failedPlain.modelsComplete).toBe(false)
  })
})

describe('stored models', () => {
  let dir: string | null = null
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    dir = null
  })

  it('stay unmarked when a later page fails, and new ones are added', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-model-pages-'))
    let second = (): Response => page(ids(20, 25))
    const { fetch } = service((query) =>
      query.get('after_id') ? second() : page(['claude-new', ...ids(1, 20)], true),
    )
    const library = new ProviderLibrary({ userDataPath: dir, saveSecretKey: async () => {}, fetch })
    await library.load()
    const { id } = await library.create({
      name: 'Made-up service',
      endpoints: ANTHROPIC,
      apiKey: 'made-up-key',
      models: ids(0, 25).map((model) => ({
        id: model,
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'synced' as const,
      })),
    })
    const missing = () =>
      library
        .get(id)!
        .models.filter((model) => model.missingUpstream)
        .map((model) => model.id)

    second = () => json({}, 502)
    await library.refreshModels({ providerIds: [id], force: true })
    expect(library.get(id)!.models.map((model) => model.id)).toEqual([...ids(0, 25), 'claude-new'])
    expect(missing()).toEqual([])
    expect((await library.syncModels(id)).missing).toEqual([])

    second = () => page(ids(20, 25))
    await library.refreshModels({ providerIds: [id], force: true })
    expect(missing()).toEqual(['claude-made-up-0'])
  })

  it('are the same after a refresh and a connection test of a gateway that disguises ids', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-model-pages-'))
    const fetch = (async (_input: unknown, init?: RequestInit) => {
      if (init?.method !== 'GET') return json({ error: { message: 'messages: required' } }, 400)
      const asAnthropic = new Headers(init.headers).has('anthropic-version')
      return page(['claude-opus-5-6', asAnthropic ? 'claude-fable-5-dd-o4-tpg' : 'gpt-4o'])
    }) as never
    const library = new ProviderLibrary({ userDataPath: dir, saveSecretKey: async () => {}, fetch })
    await library.load()
    const { id } = await library.create({
      name: 'Made-up gateway',
      endpoints: { anthropic: 'http://192.0.2.7:8317', chat: 'http://192.0.2.7:8317/v1' },
      apiKey: 'made-up-key',
      models: [],
    })
    const models = () =>
      library.get(id)!.models.map((model) => [model.id, model.missingUpstream === true])
    const all = [
      ['claude-opus-5-6', false],
      ['gpt-4o', false],
    ]

    await library.test({ providerId: id })
    expect(models()).toEqual(all)
    await library.refreshModels({ providerIds: [id], force: true })
    expect(models()).toEqual(all)
    expect((await library.syncModels(id)).missing).toEqual([])
    await library.test({ providerId: id })
    expect(models()).toEqual(all)
  })

  it('get their real ids, and whoever refers to them is told', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-model-pages-'))
    const fetch = (async (_input: unknown, init?: RequestInit) =>
      page([
        new Headers(init?.headers).has('anthropic-version') ? 'claude-fable-5-dd-o4-tpg' : 'gpt-4o',
      ])) as never
    const library = new ProviderLibrary({ userDataPath: dir, saveSecretKey: async () => {}, fetch })
    await library.load()
    const { id } = await library.create({
      name: 'Made-up gateway',
      endpoints: ANTHROPIC,
      apiKey: 'made-up-key',
      models: [
        {
          id: 'claude-fable-5-dd-o4-tpg',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'synced',
        },
      ],
    })
    const told: unknown[] = []
    library.onModelsRenamed((providerId, models) => {
      told.push([providerId, models, library.get(id)!.models.map((model) => model.id)])
    })
    await library.refreshModels({ providerIds: [id], force: true })
    await library.refreshModels({ providerIds: [id], force: true })
    expect(told).toEqual([[id, { 'claude-fable-5-dd-o4-tpg': 'gpt-4o' }, ['gpt-4o']]])
  })

  it('keeps stored real models intact on refresh when a paged plain follow-up is truncated (#12216)', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-model-pages-'))
    const disguise = (id: string) => `claude-fable-5-dd-${[...id].reverse().join('')}`
    const real = ['claude-opus-5-6', ...Array.from({ length: 24 }, (_, i) => `gpt-model-${i}`)]
    const disguised = ['claude-opus-5-6', ...real.slice(1).map(disguise)]
    const fetch = (async (_input: unknown, init?: RequestInit) => {
      if (init?.method !== 'GET') return json({ error: { message: 'messages: required' } }, 400)
      const asAnthropic = new Headers(init.headers).has('anthropic-version')
      return asAnthropic ? page(disguised, false) : page(real.slice(0, 20), true)
    }) as never

    const library = new ProviderLibrary({ userDataPath: dir, saveSecretKey: async () => {}, fetch })
    await library.load()
    const { id } = await library.create({
      name: 'Paged Disguise Gateway',
      endpoints: {
        anthropic: 'https://paged-disguise.example.com',
        chat: 'https://paged-disguise.example.com/v1',
      },
      apiKey: 'made-up-key',
      models: real.map((modelId) => ({
        id: modelId,
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'synced' as const,
      })),
    })

    await library.refreshModels({ providerIds: [id], force: true })
    const afterRefresh = library.get(id)!.models
    expect(afterRefresh.map((model) => model.id)).toEqual(real)
    expect(afterRefresh.some((model) => model.missingUpstream)).toBe(false)

    await library.test({ providerId: id })
    const afterTest = library.get(id)!.models
    expect(afterTest.map((model) => model.id)).toEqual(real)
    expect(afterTest.some((model) => model.missingUpstream)).toBe(false)
  })

  it('filters disguised ids in test and sync results and migrates stored disguised ids with rename notifications (#12217)', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-model-pages-'))
    const fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (init?.method !== 'GET') return json({ error: { message: 'messages: required' } }, 400)
      if (url.startsWith('https://anth.example.com/')) {
        // Relay on Anthropic URL only lists the disguised id even to plain requests.
        return page(['claude-opus-5-6', 'claude-fable-5-dd-o4-tpg'])
      }
      return page(['claude-opus-5-6', 'gpt-4o', 'glm-5'])
    }) as never

    const library = new ProviderLibrary({ userDataPath: dir, saveSecretKey: async () => {}, fetch })
    await library.load()
    const endpoints: ProviderEndpoints = {
      anthropic: 'https://anth.example.com',
      chat: 'https://chat.example.com/v1',
    }

    // 1. Add-flow connection test never offers disguised ids alongside their real ids.
    const addTest = await library.test({ endpoints, apiKey: 'made-up-key' })
    expect(addTest.outcome).toBe('ok')
    expect(addTest.models.map((model) => model.id)).toEqual(['claude-opus-5-6', 'gpt-4o', 'glm-5'])

    // 2. Sync migrates pre-existing stored disguised ids and notifies reference listeners.
    const { id } = await library.create({
      name: 'Split URL Gateway',
      endpoints,
      apiKey: 'made-up-key',
      models: [
        {
          id: 'claude-opus-5-6',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'claude-fable-5-dd-o4-tpg',
          contextWindow: 123_456,
          edits: { contextWindow: true },
          price: null,
          enabled: true,
          source: 'synced',
        },
      ],
    })
    const renamedEvents: Array<[string, Readonly<Record<string, string>>]> = []
    library.onModelsRenamed((providerId, models) => {
      renamedEvents.push([providerId, models])
    })

    const sync = await library.syncModels(id)
    expect(sync.added.map((model) => model.id)).toEqual(['glm-5'])
    expect(sync.missing).toEqual([])
    expect(sync.unchanged).toEqual(['claude-opus-5-6', 'gpt-4o'])
    expect(renamedEvents).toEqual([[id, { 'claude-fable-5-dd-o4-tpg': 'gpt-4o' }]])
    const migrated = library.get(id)!.models.find((model) => model.id === 'gpt-4o')
    expect(migrated).toMatchObject({ id: 'gpt-4o', contextWindow: 123_456, enabled: true })

    // 3. applyModelSync ignores redundant disguised additions and notifies renames when removing a stored disguise.
    const { id: legacyId } = await library.create({
      name: 'Legacy Sync Apply',
      endpoints,
      apiKey: 'made-up-key',
      models: [
        {
          id: 'claude-fable-5-dd-o4-tpg',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'synced',
        },
      ],
    })
    renamedEvents.length = 0
    const applied = await library.applyModelSync({
      providerId: legacyId,
      remove: ['claude-fable-5-dd-o4-tpg'],
      add: [
        { id: 'gpt-4o', contextWindow: null, price: null, enabled: true, source: 'synced' },
        {
          id: 'claude-fable-5-dd-o4-tpg',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'synced',
        },
      ],
    })
    expect(applied.models.map((model) => model.id)).toEqual(['gpt-4o'])
    expect(renamedEvents).toEqual([[legacyId, { 'claude-fable-5-dd-o4-tpg': 'gpt-4o' }]])
  })
})
