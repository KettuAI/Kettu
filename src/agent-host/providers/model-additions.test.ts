import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProviderModel } from '@shared/providers'
import { ProviderLibrary } from './library'
import { validateProviderUpdate } from './validate'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const LISTED: ProviderModel = {
  id: 'example/chat',
  name: 'Example Chat',
  contextWindow: 200_000,
  price: { currency: 'USD', input: 3, output: 15 },
  reasoning: true,
  enabled: true,
  source: 'synced',
}
const OWN: ProviderModel = { ...LISTED, id: 'own', name: 'Own', source: 'custom' }

/** What the Add form sends for `id` with nothing else filled in. */
function added(id: string): ProviderModel {
  return {
    id,
    contextWindow: null,
    price: null,
    reasoning: false,
    enabled: true,
    source: 'custom',
    userModified: true,
  }
}

async function open() {
  const userDataPath = await mkdtemp(join(tmpdir(), 'kettu-model-additions-'))
  const library = new ProviderLibrary({
    userDataPath,
    saveSecretKey: async () => {},
    fetch: async () => new Response('{}', { status: 404 }),
  })
  cleanups.push(async () => {
    library.stop()
    await library.flush()
    await rm(userDataPath, { recursive: true, force: true })
  })
  await library.load()
  const { id } = await library.create({
    name: 'Example',
    endpoints: { chat: 'https://api.example.com/v1' },
    authKind: 'bearer',
    models: [LISTED, OWN],
  })
  const file = join(userDataPath, 'state', 'providers.json')
  return {
    stored: () => readFile(file, 'utf8'),
    models: () => library.list().find((item) => item.id === id)!.models,
    update: (patch: Record<string, unknown>) => {
      const valid = validateProviderUpdate({ providerId: id, patch })
      return library.update(valid.providerId, valid.patch)
    },
  }
}

describe('adding a model id the provider has (#9767)', () => {
  it('refuses it and leaves what is stored as it was', async () => {
    const { models, stored, update } = await open()
    const before = await stored()
    const [listed, own] = models()

    for (const patch of [
      { models: [added(LISTED.id), own], addedModelIds: [LISTED.id] },
      { models: [listed, added(OWN.id)], addedModelIds: [OWN.id] },
      // As 0.1.99 and earlier send it.
      { models: [added(LISTED.id), own] },
    ]) {
      await expect(update(patch)).rejects.toMatchObject({ code: 'invalid_params' })
    }
    expect(await stored()).toBe(before)
  })

  it('refuses it from a client whose list is older than the model', async () => {
    const { models, stored, update } = await open()
    const older = models()
    await update({
      models: [...older, { ...added('late'), name: 'Late' }],
      addedModelIds: ['late'],
    })
    const before = await stored()
    await expect(
      update({ models: [...older, added('late')], addedModelIds: ['late'] }),
    ).rejects.toThrow('Late')
    expect(await stored()).toBe(before)
  })

  it('adds an id that differs, if only in case, and still edits both kinds', async () => {
    const { models, update } = await open()
    await update({ models: [...models(), added('Example/Chat')], addedModelIds: ['Example/Chat'] })
    expect(models().map((model) => model.id)).toEqual(['example/chat', 'own', 'Example/Chat'])

    await update({
      models: models().map((model) => ({ ...model, name: 'Mine', userModified: true })),
    })
    expect(models().map((model) => model.name)).toEqual(['Mine', 'Mine', 'Mine'])
    expect(models()[0]).toMatchObject({ contextWindow: 200_000, source: 'synced' })
  })

  it('takes only ids of the models sent along', () => {
    const check = (patch: unknown) => () => validateProviderUpdate({ providerId: 'example', patch })
    for (const addedModelIds of ['own', [1], ['other']]) {
      expect(check({ models: [OWN], addedModelIds })).toThrow('addedModelIds')
    }
    expect(check({ addedModelIds: ['own'] })).toThrow('addedModelIds')
  })
})
