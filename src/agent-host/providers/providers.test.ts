import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer } from 'node:http'
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveProviderRoute } from '@shared/agent-providers'
import type { HostSyncModelProviderItem } from '@shared/config-sync-bridge'
import { redactLogText } from '@shared/log/process-log'
import type { ProviderModel, ProviderPresetManifest } from '@shared/providers'
import { applyProviderModelToggle, applyProviderModelUpsert } from '@shared/provider-mutation-queue'
import { withEditedPrice } from '@shared/provider-price'
import { sanitizeModelProviderStructure } from '../../main/sync/provider'
import { buildSessionProviderLaunch } from './adapters'
import { validateOptionalSessionProvider } from './agent-validate'
import { isValidModelId, matchExistingProvider, validateModelId } from './backup'
import { detectProviderBalance, readProviderBalance } from './balance'
import {
  LOCAL_MODELS_FRESH_MS,
  ProviderLibrary as HostProviderLibrary,
  BALANCE_FRESH_MS,
  REMOTE_MODELS_FRESH_MS,
} from './library'
import {
  loadBundledProviderManifest,
  mergePresetIntoProvider,
  parseProviderManifest,
  verifyProviderManifest,
} from './manifest'
import { createHostProviderLibraryPort } from './port'
import {
  NON_CHAT_MODEL_RE,
  deriveProtocolEndpointsFromBaseUrl,
  fetchProviderModels,
  inferenceEndpointUrl,
  modelsEndpointUrl,
  pickProbeModelForProtocol,
  pickProbeModelsForProtocol,
  testProviderConnection,
} from './probe'
import {
  validateProviderCreate,
  validateProviderRefreshBalances,
  validateProviderRefreshModels,
  validateProviderSyncApply,
  validateProviderTest,
  validateProviderUpdate,
} from './validate'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-providers-test-'))
  tempDirs.push(dir)
  return dir
}

const libraries: HostProviderLibrary[] = []

/** Remembered, since some of its writes are ones no test waits for. */
class ProviderLibrary extends HostProviderLibrary {
  constructor(...args: ConstructorParameters<typeof HostProviderLibrary>) {
    super(...args)
    libraries.push(this)
  }
}

/** Deletes the test's folders once the libraries that write in them are done. */
async function removeTempDirs(): Promise<void> {
  const used = libraries.splice(0)
  for (const library of used) library.stop()
  await Promise.all(used.map((library) => library.flush()))
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
}

afterEach(removeTempDirs)

function makeSigningPair(): {
  publicKeyBase64: string
  signDocument(doc: unknown): { payload: string; signature: string }
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const jwk = publicKey.export({ format: 'jwk' })
  const publicKeyBase64 = Buffer.from(jwk.x!, 'base64url').toString('base64')
  return {
    publicKeyBase64,
    signDocument(doc: unknown) {
      const payload = Buffer.from(JSON.stringify(doc), 'utf8').toString('base64url')
      const signature = sign(null, Buffer.from(payload, 'base64url'), privateKey).toString(
        'base64url',
      )
      return { payload, signature }
    },
  }
}

const SAMPLE_MANIFEST: ProviderPresetManifest = {
  sequence: 2,
  updatedAt: '2026-12-07T12:00:00Z',
  pricesAsOf: '2026-12-07',
  presets: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      icon: 'deepseek',
      category: 'official',
      currency: 'CNY',
      endpoints: {
        anthropic: 'https://api.deepseek.com/anthropic',
        chat: 'https://api.deepseek.com/v1',
      },
      authKind: 'bearer',
      balance: { reader: 'deepseek', url: 'https://api.deepseek.com/user/balance' },
      models: [
        {
          id: 'deepseek-reasoner',
          contextWindow: 131072,
          reasoning: true,
          recommended: true,
          price: { currency: 'CNY', input: 4, output: 16, cacheRead: 1 },
        },
        {
          id: 'deepseek-chat',
          contextWindow: 131072,
          recommended: true,
          price: { currency: 'CNY', input: 2, output: 8, cacheRead: 0.5 },
        },
        {
          id: 'deepseek-v4',
          contextWindow: 262144,
          price: { currency: 'CNY', input: 3, output: 12 },
        },
      ],
    },
  ],
}

describe('provider preset manifest signing and merging', () => {
  it('verifies Ed25519 signed envelopes, supports key rotation, and blocks tampering or rollback', () => {
    const current = makeSigningPair()
    const next = makeSigningPair()
    const keys = [current.publicKeyBase64, next.publicKeyBase64]

    const signedByCurrent = current.signDocument(SAMPLE_MANIFEST)
    const okCurrent = verifyProviderManifest(signedByCurrent, 1, keys)
    expect(okCurrent.ok).toBe(true)
    if (okCurrent.ok) expect(okCurrent.manifest.sequence).toBe(2)

    const signedByNext = next.signDocument({ ...SAMPLE_MANIFEST, sequence: 3 })
    expect(verifyProviderManifest(signedByNext, 2, keys).ok).toBe(true)

    // Rollback protection rejects older sequence numbers.
    const rollback = verifyProviderManifest(signedByCurrent, 3, keys)
    expect(rollback.ok).toBe(false)

    // Tampering with payload invalidates signature.
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...SAMPLE_MANIFEST, sequence: 99 }),
      'utf8',
    ).toString('base64url')
    expect(
      verifyProviderManifest(
        { payload: tamperedPayload, signature: signedByCurrent.signature },
        1,
        keys,
      ).ok,
    ).toBe(false)

    // Unknown signer is rejected.
    const rogue = makeSigningPair()
    expect(verifyProviderManifest(rogue.signDocument(SAMPLE_MANIFEST), 1, keys).ok).toBe(false)
    expect(parseProviderManifest('not json', 1, keys).ok).toBe(false)

    // Signed remote manifests preserve safe inline vector icons and strip unsafe ones.
    const safeSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#3662e3"/></svg>'
    const withSafeIcon = verifyProviderManifest(
      current.signDocument({
        ...SAMPLE_MANIFEST,
        sequence: 4,
        presets: [
          {
            ...SAMPLE_MANIFEST.presets[0],
            badge: '¥3 bonus',
            zhBadge: '送 ¥3',
            endpointHint: '  Official dedicated API domain.  ',
            zhEndpointHint: '  官方专用 API 域名。  ',
            iconSvg: safeSvg,
            banner: {
              text: ' Leading models in one place ',
              zhOffer: '最高省 80%',
              facts: [{ value: '97%', label: 'Uptime' }, { value: '1:1' }],
            },
          },
        ],
      }),
      2,
      keys,
    )
    expect(withSafeIcon.ok).toBe(true)
    if (withSafeIcon.ok) {
      expect(withSafeIcon.manifest.presets[0]?.badge).toBe('¥3 bonus')
      expect(withSafeIcon.manifest.presets[0]?.zhBadge).toBe('送 ¥3')
      expect(withSafeIcon.manifest.presets[0]?.endpointHint).toBe('Official dedicated API domain.')
      expect(withSafeIcon.manifest.presets[0]?.zhEndpointHint).toBe('官方专用 API 域名。')
      expect(withSafeIcon.manifest.presets[0]?.iconSvg).toBe(safeSvg)
      expect(withSafeIcon.manifest.presets[0]?.banner).toEqual({
        text: 'Leading models in one place',
        zhOffer: '最高省 80%',
        facts: [{ value: '97%', label: 'Uptime' }],
      })
    }

    const withUnsafeIcon = verifyProviderManifest(
      current.signDocument({
        ...SAMPLE_MANIFEST,
        sequence: 5,
        presets: [
          {
            ...SAMPLE_MANIFEST.presets[0],
            endpointHint: 'x'.repeat(257),
            zhEndpointHint: '   ',
            iconSvg: '<svg onload="alert(1)"><rect width="64" height="64"/></svg>',
            banner: { text: 'x'.repeat(97), offer: 'Save up to 80%' },
          },
        ],
      }),
      2,
      keys,
    )
    expect(withUnsafeIcon.ok).toBe(true)
    if (withUnsafeIcon.ok) {
      expect(withUnsafeIcon.manifest.presets[0]?.iconSvg).toBeUndefined()
      expect(withUnsafeIcon.manifest.presets[0]?.banner).toBeUndefined()
      expect(withUnsafeIcon.manifest.presets[0]?.endpointHint).toBeUndefined()
      expect(withUnsafeIcon.manifest.presets[0]?.zhEndpointHint).toBeUndefined()
    }
  })

  it('merges preset updates while preserving user-modified models and disabled toggles', async () => {
    const dir = await makeTempDir()
    const storedSecrets = new Map<string, string>()
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async (id, key) => {
        if (key === null) storedSecrets.delete(id)
        else storedSecrets.set(id, key)
      },
    })
    await library.load()

    const created = await library.create({
      name: 'DeepSeek',
      presetId: 'deepseek',
      endpoints: {
        anthropic: 'https://api.deepseek.com/anthropic',
        chat: 'https://api.deepseek.com/v1',
      },
      models: [
        {
          id: 'deepseek-reasoner',
          contextWindow: 65536,
          price: { currency: 'CNY', input: 99, output: 99 },
          enabled: true,
          source: 'preset',
          userModified: true,
        },
        {
          id: 'deepseek-chat',
          contextWindow: 65536,
          price: { currency: 'CNY', input: 1, output: 2 },
          enabled: false,
          source: 'preset',
        },
      ],
    })

    const merged = mergePresetIntoProvider(created, SAMPLE_MANIFEST.presets[0]!)
    expect(merged.changed).toBe(true)
    const reasoner = merged.models.find((m) => m.id === 'deepseek-reasoner')!
    expect(reasoner.contextWindow).toBe(65536)
    expect(reasoner.price?.input).toBe(99)

    const chat = merged.models.find((m) => m.id === 'deepseek-chat')!
    expect(chat.contextWindow).toBe(131072)
    expect(chat.price?.input).toBe(2)
    expect(chat.enabled).toBe(false)

    const added = merged.models.find((m) => m.id === 'deepseek-v4')!
    // A small catalog goes into the menu as a whole.
    expect(added).toMatchObject({ enabled: true, isNew: true })
    expect(added.contextWindow).toBe(262144)
  })
})

describe('ProviderLibrary security, persistence, local gateways, and sync', () => {
  it('knows whether the saved list was read in full, also after a later write', async () => {
    const dir = await makeTempDir()
    const file = path.join(dir, 'state', 'providers.json')
    const open = async () => {
      const library = new ProviderLibrary({ userDataPath: dir, saveSecretKey: async () => {} })
      await library.load()
      return library
    }
    const input = { name: 'One', endpoints: { chat: 'https://one.example.com/v1' } }
    const missing = await open()
    expect(missing.listComplete).toBe(false)
    missing.trustList()
    await missing.create(input)
    expect((await open()).listComplete).toBe(true)

    const saved = JSON.parse(await readFile(file, 'utf8')) as { providers: unknown[] }
    await writeFile(file, JSON.stringify({ ...saved, providers: [...saved.providers, {}] }))
    const partial = await open()
    expect(partial.listComplete).toBe(false)
    await partial.create({ name: 'Two', endpoints: { chat: 'https://two.example.com/v1' } })
    const afterPartial = await open()
    expect(afterPartial.list()).toHaveLength(2)
    expect(afterPartial.listComplete).toBe(false)

    await writeFile(file, '{')
    const broken = await open()
    expect(broken.listComplete).toBe(false)
    expect(broken.isUnread).toBe(false)
    broken.trustList()
    expect(broken.listComplete).toBe(false)
    await broken.create(input)
    const later = await open()
    expect(later.list()).toHaveLength(1)
    expect(later.listComplete).toBe(false)
  })

  it('never writes secrets to providers.json or returns them in client payloads or errors', async () => {
    const dir = await makeTempDir()
    const secret = 'sk-live-very-secret-provider-key-7f3a'
    const persistedKeys = new Map<string, string>()

    const fakeFetch: typeof fetch = async () =>
      new Response(`Invalid api key: ${secret}`, { status: 401 })

    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async (id, key) => {
        if (key === null) persistedKeys.delete(id)
        else persistedKeys.set(id, key)
      },
      fetch: fakeFetch,
    })
    await library.load()

    const created = await library.create({
      name: 'DeepSeek',
      presetId: 'deepseek',
      endpoints: {
        anthropic: 'https://api.deepseek.com/anthropic',
        chat: 'https://api.deepseek.com/v1',
      },
      apiKey: secret,
    })

    // Client payload only sees masked state, never the secret.
    expect(created.key).toEqual({ set: true, last4: '7f3a' })
    expect(JSON.stringify(created)).not.toContain(secret)
    expect(JSON.stringify(library.list())).not.toContain(secret)
    expect(persistedKeys.get(created.id)).toBe(secret)
    expect(library.getSecretKey(created.id)).toBe(secret)

    // Persisted providers.json contains no plaintext secret.
    const rawFile = await readFile(path.join(dir, 'state', 'providers.json'), 'utf8')
    expect(rawFile).not.toContain(secret)

    // Probe errors and log redaction mask the secret.
    const probe = await library.test({ providerId: created.id })
    expect(probe.outcome).toBe('auth_error')
    expect(probe.message).not.toContain(secret)
    expect(redactLogText(`leaked ${secret}`)).not.toContain(secret)

    // Removing the provider removes both metadata and secret without leftovers.
    await library.remove(created.id)
    expect(library.list()).toEqual([])
    expect(library.getSecretKey(created.id)).toBeNull()
    expect(persistedKeys.has(created.id)).toBe(false)
    const afterRemove = await readFile(path.join(dir, 'state', 'providers.json'), 'utf8')
    expect(JSON.parse(afterRemove).providers).toEqual([])
  })

  it('retains state on remove() write failure and completes persistence on retry (#7005)', async () => {
    const dir = await makeTempDir()
    const secret = 'sk-remove-retry-secret-9e4b'
    const persistedKeys = new Map<string, string>()
    let failSecretDelete = false

    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async (id, key) => {
        if (key === null) {
          if (failSecretDelete) throw new Error('keychain unavailable')
          persistedKeys.delete(id)
        } else {
          persistedKeys.set(id, key)
        }
      },
    })
    await library.load()

    const created = await library.create({
      name: 'Retry Provider',
      endpoints: { chat: 'https://api.example.com/v1' },
      apiKey: secret,
    })
    const providersFile = path.join(dir, 'state', 'providers.json')
    const originalJson = await readFile(providersFile, 'utf8')

    let changeEvents = 0
    library.onChange(() => {
      changeEvents++
    })

    // 1. Disk write fails on first remove(): entry and secret stay intact; retry persists cleanly.
    await rm(providersFile)
    await mkdir(providersFile)
    try {
      await expect(library.remove(created.id)).rejects.toThrow()
      expect(library.list().map((p) => p.id)).toEqual([created.id])
      expect(library.getSecretKey(created.id)).toBe(secret)
      expect(persistedKeys.get(created.id)).toBe(secret)
      expect(changeEvents).toBe(0)
    } finally {
      await rm(providersFile, { recursive: true, force: true })
      await writeFile(providersFile, originalJson, 'utf8')
    }

    await library.remove(created.id)
    expect(library.list()).toEqual([])
    expect(library.getSecretKey(created.id)).toBeNull()
    expect(persistedKeys.has(created.id)).toBe(false)
    expect(changeEvents).toBe(1)
    expect(JSON.parse(await readFile(providersFile, 'utf8')).providers).toEqual([])

    const restarted = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
    })
    await restarted.load()
    expect(restarted.list()).toEqual([])

    // 2. Disk write succeeds but secret deletion fails: retry clears secret and notifies once.
    const secondSecret = 'sk-remove-secret-fail-1a2c'
    const second = await library.create({
      name: 'Keychain Retry Provider',
      endpoints: { chat: 'https://api2.example.com/v1' },
      apiKey: secondSecret,
    })
    changeEvents = 0
    failSecretDelete = true
    await expect(library.remove(second.id)).rejects.toThrow(/keychain unavailable/)
    expect(library.list()).toEqual([])
    expect(library.getSecretKey(second.id)).toBe(secondSecret)
    expect(persistedKeys.get(second.id)).toBe(secondSecret)
    expect(redactLogText(`leak ${secondSecret}`)).not.toContain(secondSecret)
    expect(changeEvents).toBe(0)
    expect(JSON.parse(await readFile(providersFile, 'utf8')).providers).toEqual([])

    failSecretDelete = false
    await library.remove(second.id)
    expect(library.getSecretKey(second.id)).toBeNull()
    expect(persistedKeys.has(second.id)).toBe(false)
    expect(changeEvents).toBe(1)
  })

  it('serializes concurrent update() and remove() so deleted providers never resurrect (#12436)', async () => {
    const dir = await makeTempDir()
    const providersFile = path.join(dir, 'state', 'providers.json')
    const persistedKeys = new Map<string, string>()

    const makeLibrary = () =>
      new ProviderLibrary({
        userDataPath: dir,
        saveSecretKey: async (id, key) => {
          if (key === null) persistedKeys.delete(id)
          else persistedKeys.set(id, key)
        },
      })

    // Case 1: update() queued before remove(). Both succeed and final state is deleted.
    const lib1 = makeLibrary()
    await lib1.load()
    const first = await lib1.create({
      name: 'Alpha',
      endpoints: { chat: 'https://api.example.com/v1' },
      apiKey: 'sk-race-alpha-12436',
    })
    const [updateFirst, removeSecond] = await Promise.allSettled([
      lib1.update(first.id, { name: 'Edited' }),
      lib1.remove(first.id),
    ])
    await lib1.flush()
    expect(updateFirst.status).toBe('fulfilled')
    expect(removeSecond.status).toBe('fulfilled')
    expect(lib1.list()).toEqual([])
    expect(lib1.getSecretKey(first.id)).toBeNull()
    expect(persistedKeys.has(first.id)).toBe(false)
    expect(JSON.parse(await readFile(providersFile, 'utf8')).providers).toEqual([])

    const reloaded1 = makeLibrary()
    await reloaded1.load()
    expect(reloaded1.list()).toEqual([])

    // Case 2: remove() queued before update(). remove() succeeds, update() rejects with not_found,
    // and the provider stays deleted on disk and in memory.
    const second = await reloaded1.create({
      name: 'Beta',
      endpoints: { chat: 'https://api.example.com/v1' },
      apiKey: 'sk-race-beta-12436',
    })
    const [removeFirst, updateSecond] = await Promise.allSettled([
      reloaded1.remove(second.id),
      reloaded1.update(second.id, { name: 'Edited After Remove' }),
    ])
    await reloaded1.flush()
    expect(removeFirst.status).toBe('fulfilled')
    expect(updateSecond.status).toBe('rejected')
    expect(reloaded1.list()).toEqual([])
    expect(reloaded1.getSecretKey(second.id)).toBeNull()
    expect(persistedKeys.has(second.id)).toBe(false)
    expect(JSON.parse(await readFile(providersFile, 'utf8')).providers).toEqual([])

    const reloaded2 = makeLibrary()
    await reloaded2.load()
    expect(reloaded2.list()).toEqual([])
  })

  it('keeps providers of one preset apart: own ids, keys and log masks (#8988)', async () => {
    const dir = await makeTempDir()
    const persistedKeys = new Map<string, string>()
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async (id, key) => {
        await Promise.resolve()
        if (key) persistedKeys.set(id, key)
        else persistedKeys.delete(id)
      },
    })
    await library.load()
    const shared = 'sk-shared-by-two-9f3e'
    const own = 'sk-only-the-third-71bd'
    const input = { presetId: 'openai', endpoints: { chat: 'https://api.openai.com/v1' } }
    // Created at once, so the second picks its id while the first one's key is still being saved.
    const added = await Promise.all([
      library.create({ ...input, name: 'OpenAI', apiKey: shared }),
      library.create({ ...input, name: 'OpenAI 2', apiKey: shared }),
      library.create({ ...input, name: 'OpenAI 3', apiKey: own }),
    ])
    const [first, second, third] = added.map((provider) => provider.id) as [string, string, string]
    expect(new Set([first, second, third]).size).toBe(3)
    // Not the bare preset's name, which another computer's provider would get as well (#9003).
    for (const id of [first, second, third]) expect(id).toMatch(/^openai-[a-f0-9]{8}$/)
    expect(library.list().map((provider) => provider.name)).toEqual([
      'OpenAI',
      'OpenAI 2',
      'OpenAI 3',
    ])

    await library.remove(first)
    expect(library.getSecretKey(second)).toBe(shared)
    expect(persistedKeys.get(second)).toBe(shared)
    expect(redactLogText(`leak ${shared}`)).not.toContain(shared)

    await library.setKey(second, own)
    expect(library.getSecretKey(third)).toBe(own)
    await library.clearKey(third)
    expect(library.getSecretKey(second)).toBe(own)
    expect(redactLogText(`leak ${own}`)).not.toContain(own)
  })

  it('moves a provider with its key to a new id, or leaves both as they were (#9136)', async () => {
    const secret = 'sk-provider-move-5d6e'
    const persistedKeys = new Map<string, string>()
    let failClearing = false
    const library = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async (id, key) => {
        if (key !== null) persistedKeys.set(id, key)
        else if (failClearing && id === 'openai') throw new Error('keychain unavailable')
        else persistedKeys.delete(id)
      },
    })
    await library.load()
    library.setSecretKeys({})
    await library.create({
      id: 'openai',
      name: 'OpenAI',
      endpoints: { chat: 'https://api.example.com/v1' },
      apiKey: secret,
    })

    failClearing = true
    await expect(library.move('openai', 'openai-moved')).rejects.toThrow('keychain unavailable')
    expect(library.list().map((p) => p.id)).toEqual(['openai'])
    expect(library.getSecretKey('openai')).toBe(secret)
    expect([...persistedKeys]).toEqual([['openai', secret]])

    failClearing = false
    await library.move('openai', 'openai-moved')
    expect(library.list().map((p) => p.id)).toEqual(['openai-moved'])
    expect(library.get('openai-moved')?.endpoints.chat).toBe('https://api.example.com/v1')
    expect(library.getSecretKey('openai')).toBeNull()
    expect(library.getSecretKey('openai-moved')).toBe(secret)
    expect([...persistedKeys]).toEqual([['openai-moved', secret]])
    expect(redactLogText(`leak ${secret}`)).not.toContain(secret)
  })

  it('retains state on persist or secret-store failure in update(), setKey(), clearKey(), and syncUpsertStructure() (#7123)', async () => {
    const dir = await makeTempDir()
    const oldSecret = 'sk-provider-persist-old-7a1b'
    const newSecret = 'sk-provider-persist-new-8c2d'
    const localSecret = 'sk-local-proxy-secret-3e4f'
    const persistedKeys = new Map<string, string>()
    let failSecretSave = false
    let failSecretDelete = false
    let nowMs = 1_000_000

    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: 'USD', total_balance: '12.50' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )

    const library = new ProviderLibrary({
      userDataPath: dir,
      now: () => nowMs,
      fetch: fakeFetch,
      saveSecretKey: async (id, key) => {
        if (key === null) {
          if (failSecretDelete) throw new Error('keychain unavailable')
          persistedKeys.delete(id)
        } else {
          if (failSecretSave) throw new Error('keychain unavailable')
          persistedKeys.set(id, key)
        }
      },
    })
    await library.load()

    const remote = await library.create({
      name: 'Primary',
      endpoints: { chat: 'https://api.example.com/v1' },
      apiKey: oldSecret,
      balanceSpec: { reader: 'deepseek', url: 'https://api.example.com/user/balance' },
    })
    await library.refreshBalance(remote.id)
    const remoteBefore = library.get(remote.id)!
    expect(remoteBefore.balance?.total).toBe(12.5)

    const local = await library.create({
      name: 'Local Proxy',
      endpoints: { chat: 'http://127.0.0.1:4100/v1' },
    })
    expect(local.authKind).toBe('none')

    const providersFile = path.join(dir, 'state', 'providers.json')
    const originalJson = await readFile(providersFile, 'utf8')

    let changeEvents = 0
    library.onChange(() => {
      changeEvents++
    })

    const makeSyncedItem = (overrides: {
      id: string
      name: string
      endpoints: { chat: string }
      authKind: 'bearer' | 'x-api-key'
      headers?: Record<string, string>
    }) => ({
      kind: 'model_provider' as const,
      id: overrides.id,
      name: overrides.name,
      icon: 'custom',
      providerKind: 'custom' as const,
      presetId: null,
      followPresetUpdates: false,
      endpoints: overrides.endpoints,
      authKind: overrides.authKind,
      headers: overrides.headers ?? {},
      currency: null,
      budget: null,
      models: [],
      needsCredentials: true,
    })

    // 1. Disk write failures leave entries, secrets, and log redaction unchanged across all 4 methods.
    nowMs = 2_000_000
    await rm(providersFile)
    await mkdir(providersFile)
    try {
      await expect(
        library.update(remote.id, {
          name: 'Renamed',
          endpoints: { chat: 'https://api2.example.com/v1' },
          authKind: 'x-api-key',
        }),
      ).rejects.toThrow()
      expect(library.get(remote.id)).toEqual(remoteBefore)
      expect(changeEvents).toBe(0)

      await expect(
        library.syncUpsertStructure(
          makeSyncedItem({
            id: remote.id,
            name: 'Synced Name',
            endpoints: { chat: 'https://synced.example.com/v1' },
            authKind: 'x-api-key',
            headers: { 'X-Team': 'ops' },
          }),
        ),
      ).rejects.toThrow()
      expect(library.get(remote.id)).toEqual(remoteBefore)
      expect(changeEvents).toBe(0)

      await expect(
        library.syncUpsertStructure(
          makeSyncedItem({
            id: 'synced-new',
            name: 'Synced New',
            endpoints: { chat: 'https://new.example.com/v1' },
            authKind: 'bearer',
          }),
        ),
      ).rejects.toThrow()
      expect(library.get('synced-new')).toBeNull()
      expect(library.list().map((p) => p.id)).toEqual([remote.id, local.id])
      expect(changeEvents).toBe(0)

      await expect(library.setKey(remote.id, newSecret)).rejects.toThrow()
      expect(library.get(remote.id)).toEqual(remoteBefore)
      expect(library.getSecretKey(remote.id)).toBe(oldSecret)
      expect(persistedKeys.get(remote.id)).toBe(oldSecret)
      expect(redactLogText(`leak ${oldSecret}`)).not.toContain(oldSecret)
      expect(changeEvents).toBe(0)

      await expect(library.setKey(local.id, localSecret)).rejects.toThrow()
      expect(library.get(local.id)?.authKind).toBe('none')
      expect(library.get(local.id)?.key).toEqual({ set: false, last4: null })
      expect(library.getSecretKey(local.id)).toBeNull()
      expect(persistedKeys.has(local.id)).toBe(false)
      expect(changeEvents).toBe(0)

      await expect(library.clearKey(remote.id)).rejects.toThrow()
      expect(library.get(remote.id)).toEqual(remoteBefore)
      expect(library.getSecretKey(remote.id)).toBe(oldSecret)
      expect(persistedKeys.get(remote.id)).toBe(oldSecret)
      expect(redactLogText(`leak ${oldSecret}`)).not.toContain(oldSecret)
      expect(changeEvents).toBe(0)
    } finally {
      await rm(providersFile, { recursive: true, force: true })
      await writeFile(providersFile, originalJson, 'utf8')
    }

    // 2. Secret-store failures keep in-memory keys, metadata, and log redaction intact.
    failSecretDelete = true
    await expect(library.clearKey(remote.id)).rejects.toThrow(/keychain unavailable/)
    expect(library.get(remote.id)).toEqual(remoteBefore)
    expect(library.getSecretKey(remote.id)).toBe(oldSecret)
    expect(persistedKeys.get(remote.id)).toBe(oldSecret)
    expect(redactLogText(`leak ${oldSecret}`)).not.toContain(oldSecret)
    expect(changeEvents).toBe(0)
    failSecretDelete = false

    failSecretSave = true
    await expect(library.setKey(local.id, localSecret)).rejects.toThrow(/keychain unavailable/)
    expect(library.get(local.id)?.authKind).toBe('none')
    expect(library.getSecretKey(local.id)).toBeNull()
    expect(persistedKeys.has(local.id)).toBe(false)
    expect(changeEvents).toBe(0)
    failSecretSave = false

    // 3. Retries after recovery persist and commit cleanly.
    const renamed = await library.update(remote.id, { name: 'Renamed' })
    expect(renamed.name).toBe('Renamed')
    expect(changeEvents).toBe(1)

    const syncedCreated = await library.syncUpsertStructure(
      makeSyncedItem({
        id: 'synced-new',
        name: 'Synced New',
        endpoints: { chat: 'https://new.example.com/v1' },
        authKind: 'bearer',
      }),
    )
    expect(syncedCreated).toEqual({ status: 'created' })
    expect(library.get('synced-new')?.name).toBe('Synced New')
    expect(changeEvents).toBe(2)

    const syncedUpdated = await library.syncUpsertStructure(
      makeSyncedItem({
        id: remote.id,
        name: 'Synced Primary',
        endpoints: { chat: 'https://api.example.com/v1' },
        authKind: 'bearer',
        headers: { 'X-Team': 'ops' },
      }),
    )
    expect(syncedUpdated).toEqual({ status: 'updated' })
    expect(library.get(remote.id)?.name).toBe('Synced Primary')
    expect(changeEvents).toBe(3)

    const localWithKey = await library.setKey(local.id, localSecret)
    expect(localWithKey.authKind).toBe('bearer')
    expect(library.getSecretKey(local.id)).toBe(localSecret)
    expect(persistedKeys.get(local.id)).toBe(localSecret)
    expect(changeEvents).toBe(4)

    const remoteWithNewKey = await library.setKey(remote.id, newSecret)
    expect(remoteWithNewKey.balance).toBeNull()
    expect(library.getSecretKey(remote.id)).toBe(newSecret)
    expect(persistedKeys.get(remote.id)).toBe(newSecret)
    expect(changeEvents).toBe(5)

    const remoteCleared = await library.clearKey(remote.id)
    expect(remoteCleared.key).toEqual({ set: false, last4: null })
    expect(library.getSecretKey(remote.id)).toBeNull()
    expect(persistedKeys.has(remote.id)).toBe(false)
    expect(changeEvents).toBe(6)

    const restarted = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
    })
    await restarted.load()
    expect(restarted.list().map((p) => ({ id: p.id, name: p.name, authKind: p.authKind }))).toEqual(
      [
        { id: remote.id, name: 'Synced Primary', authKind: 'bearer' },
        { id: local.id, name: 'Local Proxy', authKind: 'bearer' },
        { id: 'synced-new', name: 'Synced New', authKind: 'bearer' },
      ],
    )
  })

  it('treats loopback endpoints as local gateways (no key, no balance, unreachable state)', async () => {
    const dir = await makeTempDir()
    let fetchCalled = false
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async () => {
        fetchCalled = true
        throw new Error('connect ECONNREFUSED 127.0.0.1:4000')
      },
    })
    await library.load()

    const local = await library.create({
      name: 'Local Gateway',
      endpoints: { chat: 'http://127.0.0.1:4000/v1' },
      balanceSpec: { reader: 'deepseek' },
    })

    expect(local.isLocal).toBe(true)
    expect(local.kind).toBe('local')
    expect(local.key).toEqual({ set: false, last4: null })
    expect(local.balanceSpec).toBeNull()

    // Balance is skipped completely for local gateways.
    expect(await library.refreshBalance(local.id)).toBeNull()
    expect(fetchCalled).toBe(false)

    // Probe reports unreachable state clearly when the local gateway is not running.
    const probe = await library.test({ providerId: local.id })
    expect(probe.outcome).toBe('unreachable')
    expect(probe.isLocal).toBe(true)
    expect(library.get(local.id)?.status.state).toBe('unreachable')
  })

  it('no longer calls a local gateway unreachable once it answers, even without models (#10582)', async () => {
    let status = 0
    const library = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async () => {},
      fetch: async () => {
        if (status === 0) throw new Error('connect ECONNREFUSED 127.0.0.1:4000')
        return new Response('{}', { status })
      },
    })
    await library.load()
    const { id } = await library.create({
      name: 'Local Gateway',
      endpoints: { chat: 'http://127.0.0.1:4000/v1' },
    })
    const check = () => library.refreshModels({ providerIds: [id], force: true })

    for (const answered of [401, 404, 500]) {
      status = 0
      await check()
      expect(library.get(id)?.status.state).toBe('unreachable')
      expect(await check()).toEqual({ updatedIds: [], failedIds: [id] })
      status = answered
      expect((await check()).updatedIds).toEqual([id])
      expect(library.get(id)?.status).toMatchObject({ state: 'unknown', error: null })
    }
  })

  it('preserves API key and authKind on loopback proxies (e.g. Magpie / CLIProxy)', async () => {
    const dir = await makeTempDir()
    const seenHeaders: Record<string, string>[] = []
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (_input, init) => {
        seenHeaders.push((init?.headers ?? {}) as Record<string, string>)
        return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    await library.load()

    // 带令牌创建本机反代时，默认使用 bearer 而非强制降为 none。
    const magpie = await library.create({
      name: 'Magpie',
      endpoints: { anthropic: 'http://127.0.0.1:3425' },
      apiKey: 'magpie-claude-code',
    })
    expect(magpie.isLocal).toBe(true)
    expect(magpie.authKind).toBe('bearer')
    expect(magpie.key.set).toBe(true)

    const tested = await library.test({ providerId: magpie.id })
    expect(tested.outcome).toBe('ok')
    expect(seenHeaders[0]?.Authorization).toBe('Bearer magpie-claude-code')

    // 先无密钥创建、后续补填密钥时，authKind 从 none 自动升级为 bearer。
    const cliproxy = await library.create({
      name: 'CLIProxy',
      endpoints: { chat: 'http://localhost:8317/v1' },
    })
    expect(cliproxy.authKind).toBe('none')
    const updated = await library.setKey(cliproxy.id, 'cliproxy-local-token')
    expect(updated.authKind).toBe('bearer')
    const retested = await library.test({ providerId: cliproxy.id })
    expect(retested.outcome).toBe('ok')
    expect(seenHeaders[1]?.Authorization).toBe('Bearer cliproxy-local-token')
  })

  it('syncs models from /v1/models and reads DeepSeek / OpenRouter balances', async () => {
    const dir = await makeTempDir()
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'deepseek-chat', context_length: 131072 },
              {
                id: 'deepseek-v4-preview',
                pricing: { prompt: '0.0000003', completion: '0.0000012', request: '0' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/user/balance')) {
        return new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              {
                currency: 'CNY',
                total_balance: '82.40',
                topped_up_balance: '78.90',
                granted_balance: '3.50',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: fakeFetch,
    })
    await library.load()

    const ds = await library.create({
      name: 'DeepSeek',
      presetId: 'deepseek',
      endpoints: { chat: 'https://api.deepseek.com/v1' },
      apiKey: 'sk-deepseek-key-1234',
      models: [
        {
          id: 'deepseek-chat',
          contextWindow: 131072,
          price: null,
          enabled: true,
          source: 'preset',
        },
        {
          id: 'deepseek-coder',
          contextWindow: 131072,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })

    const sync = await library.syncModels(ds.id)
    expect(sync.upstreamCount).toBe(2)
    expect(sync.added.map((m) => m.id)).toEqual(['deepseek-v4-preview'])
    expect(sync.added[0]?.price).toEqual({ currency: 'USD', input: 0.3, output: 1.2 })
    expect(sync.missing).toEqual(['deepseek-coder'])
    expect(sync.unchanged).toEqual(['deepseek-chat'])
    expect(library.get(ds.id)?.models.find((m) => m.id === 'deepseek-coder')?.missingUpstream).toBe(
      true,
    )

    const applied = await library.applyModelSync({
      providerId: ds.id,
      add: [
        {
          id: 'deepseek-v4-preview',
          contextWindow: null,
          price: null,
          enabled: false,
          source: 'synced',
        },
      ],
      remove: ['deepseek-coder'],
    })
    expect(applied.models.map((m) => m.id)).toEqual(['deepseek-chat', 'deepseek-v4-preview'])

    const balance = await library.refreshBalance(ds.id)
    expect(balance?.total).toBe(82.4)
    expect(balance?.currency).toBe('CNY')
    expect(balance?.parts).toEqual([
      { kind: 'topped_up', amount: 78.9, currency: 'CNY' },
      { kind: 'granted', amount: 3.5, currency: 'CNY' },
    ])

    const orBalance = await readProviderBalance(
      {
        isLocal: false,
        balanceSpec: { reader: 'openrouter' },
        currency: 'USD',
        headers: {},
      },
      'sk-or-test-key-9999',
      async () =>
        new Response(JSON.stringify({ data: { total_credits: 50, total_usage: 34.8 } }), {
          status: 200,
        }),
      1234,
    )
    expect(orBalance).toEqual({
      total: 15.2,
      currency: 'USD',
      scope: 'account',
      parts: [{ kind: 'remaining', amount: 15.2, currency: 'USD' }],
      fetchedAt: 1234,
      error: null,
    })
  })

  it('refreshes and caches signed remote preset manifests and reloads them on restart', async () => {
    const dir = await makeTempDir()
    const signer = makeSigningPair()
    // As new as the bundled catalog, so the remote one takes over.
    const { sequence: bundledSequence, updatedAt } = loadBundledProviderManifest()
    const sequence = bundledSequence + 1
    const signed = signer.signDocument({ ...SAMPLE_MANIFEST, sequence, updatedAt })

    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      manifestKeys: [signer.publicKeyBase64],
      manifestUrl: 'https://example.test/providers.json',
      fetch: async () => new Response(JSON.stringify(signed), { status: 200 }),
    })
    await library.load()

    const refreshed = await library.presets({ refresh: true })
    expect(refreshed.source).toBe('cached')
    expect(refreshed.sequence).toBe(sequence)
    expect(refreshed.presets[0]?.models.some((m) => m.id === 'deepseek-v4')).toBe(true)

    const reloaded = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      manifestKeys: [signer.publicKeyBase64],
    })
    await reloaded.load()
    const offline = await reloaded.presets()
    expect(offline.source).toBe('cached')
    expect(offline.sequence).toBe(sequence)
  })
})

describe('the cached provider list and the bundled one (#9872)', () => {
  // Served lists are numbered by the second they were published, bundled ones count up by one.
  const SERVED = 1_797_000_000
  const signer = makeSigningPair()

  function list(sequence: number, updatedAt: unknown, name = 'DeepSeek') {
    const presets = SAMPLE_MANIFEST.presets.map((preset) => ({ ...preset, name }))
    return { ...SAMPLE_MANIFEST, sequence, updatedAt, presets } as ProviderPresetManifest
  }

  /** Kettu as started with `bundled` inside it; `served` is what the service answers, if it does. */
  async function start(
    dir: string,
    bundled: ProviderPresetManifest,
    options: { served?: ProviderPresetManifest; githubOnly?: boolean } = {},
  ) {
    const service = { served: options.served, requests: 0 }
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      bundledManifest: bundled,
      manifestKeys: [signer.publicKeyBase64],
      manifestUrl: 'https://example.test/providers.json',
      canUseDownloadService: () => !options.githubOnly,
      fetch: async () => {
        service.requests++
        if (!service.served) throw new Error('offline')
        return new Response(JSON.stringify(signer.signDocument(service.served)))
      },
    })
    await library.load()
    return { library, service }
  }

  /** A data folder whose cache holds `cached`, as an earlier run left it. */
  async function cacheOf(cached: ProviderPresetManifest): Promise<string> {
    const dir = await makeTempDir()
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await writeFile(
      path.join(dir, 'state', 'providers-manifest.json'),
      JSON.stringify({ version: 1, readAt: 1, ...signer.signDocument(cached) }),
    )
    return dir
  }

  it.each([
    ['with GitHub only', true],
    ['with Automatic while offline', false],
  ])('an update brings its newer list over an older cached one %s', async (_name, githubOnly) => {
    const dir = await makeTempDir()
    const old = await start(dir, list(12, '2026-12-14T00:00:00Z'), {
      served: list(SERVED, '2026-12-18T09:00:00Z', 'Cached'),
    })
    expect(await old.library.refreshManifest()).toBe(true)
    expect(await old.library.presets()).toMatchObject({ source: 'cached', sequence: SERVED })

    const updated = await start(dir, list(13, '2026-12-23T00:00:00Z', 'Bundled'), { githubOnly })
    for (const refresh of [false, true]) {
      const presets = await updated.library.presets({ refresh })
      expect(presets).toMatchObject({ source: 'bundled', sequence: 13 })
      expect(presets.presets[0]?.name).toBe('Bundled')
    }
    expect(updated.service.requests).toBe(githubOnly ? 0 : 1)
  })

  it.each([
    ['newer', SERVED, '2026-12-23T00:00:01Z'],
    ['newer, whatever its sequence', 3, '2026-12-24'],
    ['of the same date', SERVED, '2026-12-23T00:00:00Z'],
    ['of the same moment in another form', SERVED, '2026-12-23T08:00:00.000+08:00'],
  ])('a cached list that is %s wins', async (_name, sequence, updatedAt) => {
    const dir = await cacheOf(list(sequence, updatedAt))
    const { library } = await start(dir, list(13, '2026-12-23T00:00:00Z'), { githubOnly: true })
    expect(await library.presets()).toMatchObject({ source: 'cached', sequence })
  })

  it.each([undefined, null, 1_900_000_000, '', 'tomorrow', '2099', '12/24/2099', '2099-13-45'])(
    'a cached list dated %j gives way to the bundled one',
    async (updatedAt) => {
      const dir = await cacheOf(list(SERVED, updatedAt))
      for (const bundledAt of ['2026-12-23T00:00:00Z', '']) {
        const { library } = await start(dir, list(13, bundledAt), { githubOnly: true })
        expect(await library.presets()).toMatchObject({ source: 'bundled', sequence: 13 })
      }
    },
  )

  it('a dated cached list wins over a bundled one without a date', async () => {
    const dir = await cacheOf(list(SERVED, '2026-12-18T09:00:00Z'))
    const { library } = await start(dir, list(13, ''), { githubOnly: true })
    expect(await library.presets()).toMatchObject({ source: 'cached', sequence: SERVED })
  })

  it('refuses a served list older than the last served one, also while the bundled is used', async () => {
    const dir = await cacheOf(list(SERVED, '2026-12-18T09:00:00Z'))
    const { library, service } = await start(dir, list(13, '2026-12-23T00:00:00Z'), {
      served: list(SERVED - 1, '2026-12-30T00:00:00Z'),
    })
    expect(await library.refreshManifest()).toBe(false)
    expect(await library.presets()).toMatchObject({ source: 'bundled', sequence: 13 })

    service.served = list(SERVED + 2, '2026-12-24T00:00:00Z')
    expect(await library.refreshManifest()).toBe(true)
    expect(await library.presets()).toMatchObject({ source: 'cached', sequence: SERVED + 2 })
    service.served = list(SERVED + 1, '2026-12-30T00:00:00Z')
    expect(await library.refreshManifest()).toBe(false)
    expect(await library.presets()).toMatchObject({ source: 'cached', sequence: SERVED + 2 })
  })

  it('applies the list in use, not a served one that is older than the bundled', async () => {
    const dir = await makeTempDir()
    const at = (host: string, manifest: ProviderPresetManifest) => ({
      ...manifest,
      presets: manifest.presets.map((preset) => ({
        ...preset,
        endpoints: { chat: `https://${host}.example.com/v1` },
      })),
    })
    const { library, service } = await start(dir, at('new', list(13, '2026-12-23T00:00:00Z')), {
      served: at('old', list(SERVED, '2026-12-18T09:00:00Z')),
    })
    const { id } = await library.create({
      name: 'DeepSeek',
      presetId: 'deepseek',
      endpoints: { chat: 'https://new.example.com/v1' },
    })
    let changes = 0
    library.onChange(() => changes++)
    expect(await library.refreshManifest()).toBe(true)
    expect(library.get(id)?.endpoints.chat).toBe('https://new.example.com/v1')
    expect(changes).toBe(0)

    service.served = at('newest', list(SERVED + 1, '2026-12-24T00:00:00Z'))
    expect(await library.refreshManifest()).toBe(true)
    expect(library.get(id)?.endpoints.chat).toBe('https://newest.example.com/v1')
    expect(changes).toBe(1)
  })
})

describe('a model whose details the user edited (#10042)', () => {
  it('outlasts a listing without it, a restart and another key when both list it', async () => {
    const DAY = 24 * 60 * 60_000
    let now = 100 * DAY
    let upstream = ['kept', 'edited', 'ticked']
    const dir = await makeTempDir()
    const open = async () => {
      const library = new ProviderLibrary({
        userDataPath: dir,
        saveSecretKey: async () => {},
        now: () => now,
        fetch: async () =>
          new Response(
            JSON.stringify({ data: upstream.map((id) => ({ id, context_window: 1000 })) }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      })
      await library.load()
      return library
    }
    const library = await open()
    const { id } = await library.create({
      name: 'Proxy',
      endpoints: { chat: 'http://127.0.0.1:3425/v1' },
    })
    const refresh = (on: ProviderLibrary) => on.refreshModels({ providerIds: [id], force: true })
    const model = (on: ProviderLibrary, modelId: string) =>
      on.get(id)!.models.find((m) => m.id === modelId)
    const save = (on: ProviderLibrary, models: readonly ProviderModel[]) =>
      on.update(id, validateProviderUpdate({ providerId: id, patch: { models } }).patch)
    await refresh(library)

    const edited = { ...model(library, 'edited')!, name: 'Mine', contextWindow: 9 }
    await save(
      library,
      applyProviderModelUpsert(library.get(id)!.models, { ...edited, userModified: true }),
    )
    for (const enabled of [false, true]) {
      await save(library, applyProviderModelToggle(library.get(id)!.models, 'ticked', enabled))
    }

    upstream = ['kept']
    await refresh(library)
    now += 60 * DAY
    const restarted = await open()
    await refresh(restarted)
    expect(model(restarted, 'edited')).toMatchObject({
      name: 'Mine',
      contextWindow: 9,
      missingUpstream: true,
    })
    expect(model(restarted, 'ticked')).toBeUndefined()

    upstream = ['edited', 'other']
    await restarted.setKey(id, 'sk-other')
    await refresh(restarted)
    expect(restarted.get(id)!.models.map((m) => m.id)).toEqual(['edited', 'other'])
    expect(model(restarted, 'edited')).toMatchObject({ name: 'Mine', contextWindow: 9 })
    expect(model(restarted, 'edited')?.missingUpstream).toBeUndefined()

    upstream = ['other']
    await restarted.setKey(id, 'sk-third')
    await refresh(restarted)
    expect(restarted.get(id)!.models.map((m) => m.id)).toEqual(['other'])
  })
})

describe('a price the user took out (#9904)', () => {
  it('stays out over listings, preset updates, restarts, phones and sync until one is set', async () => {
    const upstream = {
      data: ['deepseek-chat', 'extra'].map((id) => ({
        id,
        pricing: { prompt: '0.000003', completion: '0.000015' },
      })),
    }
    const open = async (dir: string) => {
      const library = new ProviderLibrary({
        userDataPath: dir,
        saveSecretKey: async () => {},
        bundledManifest: SAMPLE_MANIFEST,
        fetch: async () =>
          new Response(JSON.stringify(upstream), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      })
      await library.load()
      return library
    }
    const dir = await makeTempDir()
    const library = await open(dir)
    const { id } = await library.create({
      name: 'DeepSeek',
      presetId: 'deepseek',
      endpoints: { chat: 'https://api.deepseek.com/v1' },
    })
    const refresh = (on: ProviderLibrary) => on.refreshModels({ providerIds: [id], force: true })
    const chat = (on: ProviderLibrary) => on.get(id)!.models.find((m) => m.id === 'deepseek-chat')!
    const save = (on: ProviderLibrary, model: ProviderModel) =>
      on.update(
        id,
        validateProviderUpdate({
          providerId: id,
          patch: { models: applyProviderModelUpsert(on.get(id)!.models, model) },
        }).patch,
      )
    await refresh(library)
    expect(library.get(id)!.models.find((m) => m.id === 'extra')?.price).toMatchObject({ input: 3 })

    await save(library, { ...withEditedPrice(chat(library), null), userModified: true })
    await refresh(library)
    expect(chat(library)).toMatchObject({ price: null, priceCleared: true })

    // A phone sends the models it knows the fields of, so without this one.
    const fromPhone = { ...chat(library), enabled: false }
    delete fromPhone.priceCleared
    await save(library, fromPhone)
    const restarted = await open(dir)
    await refresh(restarted)
    expect(chat(restarted)).toMatchObject({ price: null, priceCleared: true, enabled: false })

    // Another computer gets it by sync, without the mark of an edited model.
    const synced = sanitizeModelProviderStructure(restarted.get(id)!)
    const other = await open(await makeTempDir())
    await other.syncUpsertStructure(synced)
    await refresh(other)
    expect(chat(other)).toMatchObject({ price: null, priceCleared: true })
    const merged = mergePresetIntoProvider(other.get(id)!, SAMPLE_MANIFEST.presets[0]!)
    expect(merged.models.find((m) => m.id === 'deepseek-chat')).toMatchObject({
      price: null,
      priceCleared: true,
    })

    // A price set again ends it, also from a client that leaves the mark on.
    await save(other, { ...chat(other), price: { currency: 'USD', input: 1, output: 2 } })
    expect(chat(other).priceCleared).toBeUndefined()
    // Restoring the provider's data does too.
    const { id: modelId, enabled, source } = chat(restarted)
    await save(restarted, { id: modelId, enabled, source, contextWindow: null, price: null })
    await refresh(restarted)
    expect(chat(restarted).priceCleared).toBeUndefined()
    expect(chat(restarted).price).toMatchObject({ input: 3, output: 15 })
  })
})

describe('a saved key and the addresses it was entered for (#9003, #9080)', () => {
  const SECRET = 'sk-entered-for-one-address-4c1d'
  const OLD = { chat: 'https://old.example.com/v1' }
  const NEW = { chat: 'https://new.example.com/v1' }

  /** The library over a key store that, like the app's, keeps each key with its addresses. */
  async function open(
    dir: string,
    keys: Map<string, { key: string; addresses?: readonly string[] }>,
  ) {
    const requests: string[] = []
    const library = new ProviderLibrary({
      userDataPath: dir,
      fetch: async (input) => {
        requests.push(String(input))
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
      saveSecretKey: async (id, key, addresses) => {
        if (key === null) keys.delete(id)
        else keys.set(id, { key, addresses: addresses ?? [] })
      },
    })
    await library.load()
    library.setSecretKeys(
      Object.fromEntries([...keys].map(([id, { key }]) => [id, key])),
      false,
      Object.fromEntries(
        [...keys].flatMap(([id, { addresses }]) => (addresses ? [[id, addresses]] : [])),
      ),
    )
    return { library, requests }
  }

  const item = (
    id: string,
    endpoints: HostSyncModelProviderItem['endpoints'],
    extra: Partial<HostSyncModelProviderItem> = {},
  ): HostSyncModelProviderItem => ({
    kind: 'model_provider',
    id,
    name: 'Synced',
    icon: 'custom',
    providerKind: extra.presetId ? 'preset' : 'custom',
    presetId: null,
    followPresetUpdates: true,
    endpoints,
    authKind: 'bearer',
    headers: {},
    currency: null,
    budget: null,
    models: [],
    needsCredentials: true,
    ...extra,
  })

  it('holds a key back after a sync changes the address, until it is confirmed', async () => {
    const dir = await makeTempDir()
    const keys = new Map<string, { key: string; addresses?: readonly string[] }>()
    const { library, requests } = await open(dir, keys)
    const { id } = await library.create({ name: 'Relay', endpoints: OLD, apiKey: SECRET })
    expect(library.getSecretKey(id)).toBe(SECRET)

    await library.syncUpsertStructure(item(id, NEW))
    expect(library.getSecretKey(id)).toBeNull()
    expect(library.get(id)?.key).toMatchObject({ set: true, unconfirmed: true })
    await expect(library.test({ providerId: id })).rejects.toMatchObject({ code: 'unavailable' })
    await expect(library.syncModels(id)).rejects.toMatchObject({ code: 'unavailable' })
    expect(requests).toEqual([])
    expect(keys.get(id)?.key).toBe(SECRET)

    // A restart does not release it either.
    const restarted = await open(dir, keys)
    expect(restarted.library.getSecretKey(id)).toBeNull()

    // The user confirms the address they saw, not one that came in meanwhile.
    await expect(library.confirmKey(id, OLD)).rejects.toMatchObject({ code: 'invalid_params' })
    expect(library.getSecretKey(id)).toBeNull()
    const confirmed = await library.confirmKey(id, NEW)
    expect(confirmed.key.unconfirmed).toBeUndefined()
    expect(library.getSecretKey(id)).toBe(SECRET)

    // Both addresses are the user's now, so going back does not ask again.
    await library.syncUpsertStructure(item(id, OLD))
    expect(library.getSecretKey(id)).toBe(SECRET)
  })

  it('takes a key entered again for the new address, and never tests another with a saved one', async () => {
    const { library, requests } = await open(await makeTempDir(), new Map())
    const { id } = await library.create({ name: 'Relay', endpoints: OLD, apiKey: SECRET })
    await expect(
      library.test({ providerId: id, endpoints: { chat: 'https://else.example.com/v1' } }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(requests).toEqual([])

    await library.syncUpsertStructure(item(id, NEW))
    const again = await library.setKey(id, 'sk-entered-again-77aa')
    expect(again.key.unconfirmed).toBeUndefined()
    expect(library.getSecretKey(id)).toBe('sk-entered-again-77aa')
  })

  it('keeps using keys from before addresses were kept, and holds one of unknown origin', async () => {
    const dir = await makeTempDir()
    const keys = new Map<string, { key: string; addresses?: readonly string[] }>()
    const first = await open(dir, keys)
    const { id } = await first.library.create({ name: 'Relay', endpoints: OLD, apiKey: SECRET })

    keys.set(id, { key: SECRET })
    const upgraded = await open(dir, keys)
    expect(upgraded.library.getSecretKey(id)).toBe(SECRET)
    expect(keys.get(id)?.addresses).toEqual(['https://old.example.com/v1'])
    await upgraded.library.syncUpsertStructure(item(id, NEW))
    expect(upgraded.library.getSecretKey(id)).toBeNull()

    keys.set(id, { key: SECRET, addresses: [] })
    const unknown = await open(dir, keys)
    expect(unknown.library.getSecretKey(id)).toBeNull()
  })

  it('holds back headers that carry a key as well', async () => {
    const { library } = await open(await makeTempDir(), new Map())
    const port = createHostProviderLibraryPort(library)
    const headers = { Authorization: `Bearer ${SECRET}`, 'X-Team': 'ops' }
    const { id } = await library.create({ name: 'Relay', endpoints: OLD, headers })
    expect((await port.getProvider(id))?.headers).toEqual(headers)

    await library.syncUpsertStructure(item(id, NEW, { headers: { 'X-Team': 'ops' } }))
    expect(library.get(id)?.key.unconfirmed).toBe(true)
    expect((await port.getProvider(id))?.headers).toEqual({ 'X-Team': 'ops' })
    await expect(library.test({ providerId: id })).rejects.toMatchObject({ code: 'unavailable' })

    await library.confirmKey(id, NEW)
    expect((await port.getProvider(id))?.headers).toEqual(headers)

    // One entered along with another address is for that one.
    const other = { chat: 'https://other.example.com/v1' }
    const moved = await library.update(id, { endpoints: other })
    expect(moved.key.unconfirmed).toBe(true)
    const entered = { Authorization: 'Bearer sk-entered-again-88bb' }
    const updated = await library.update(id, { endpoints: other, headers: entered })
    expect(updated.key.unconfirmed).toBeUndefined()
  })

  it("keeps a synced address that is not the preset's, marked or from 0.1.94 and earlier", async () => {
    const dir = await makeTempDir()
    const { library } = await open(dir, new Map())
    const own = { chat: 'https://proxy.example.com/v1' }
    const preset = { presetId: 'deepseek' }
    await library.syncUpsertStructure(item('unmarked', own, preset))
    await library.syncUpsertStructure(item('marked', own, { ...preset, endpointsModified: true }))
    for (const { library: each } of [{ library }, await open(dir, new Map())]) {
      for (const id of ['unmarked', 'marked']) {
        expect(each.get(id)).toMatchObject({ endpoints: own, endpointsModified: true })
        expect(Object.keys(each.get(id)!.endpoints)).toEqual(['chat'])
      }
    }
  })

  it.each([true, false])('persists route edits with updates %s', async (followPresetUpdates) => {
    const dir = await makeTempDir()
    const [old, to] = loadBundledProviderManifest().presets.find((p) => p.id === 'qunaapi')!.routes!
    const saved = { kind: 'preset', presetId: 'qunaapi', routeId: old!.id, followPresetUpdates }
    const providers = [{ ...saved, id: 'pinned', name: 'Pinned', endpoints: to!.endpoints }]
    if (followPresetUpdates) providers.push({ ...saved, id: 'move', name: 'Move', endpoints: OLD })
    const file = path.join(dir, 'state', 'providers.json')
    await mkdir(path.dirname(file))
    await writeFile(file, JSON.stringify({ version: 1, providers }))
    const { library } = await open(dir, new Map())
    expect(JSON.parse(await readFile(file, 'utf8')).providers[0].routeId).toBe(to!.id)
    if (followPresetUpdates) {
      expect(library.get('move')?.endpoints).toEqual(old!.endpoints)
      expect((await library.update('move', { endpoints: to!.endpoints })).routeId).toBe(to!.id)
    }
    const view = (await open(dir, new Map())).library.get(followPresetUpdates ? 'move' : 'pinned')
    expect(view).toMatchObject({ routeId: to!.id, endpoints: to!.endpoints })
  })

  it('takes the route of a synced provider, given or found by its address', async () => {
    const { library } = await open(await makeTempDir(), new Map())
    const preset = loadBundledProviderManifest().presets.find((p) => (p.routes?.length ?? 0) > 1)!
    const [first, second] = preset.routes!
    const presetId = preset.id
    await library.syncUpsertStructure(
      item('routed', first!.endpoints, {
        presetId,
        endpointsModified: false,
        routeId: first!.id,
      }),
    )
    expect(library.get('routed')?.routeId).toBe(first!.id)

    await library.syncUpsertStructure(item('routed', second!.endpoints, { presetId }))
    expect(library.get('routed')).toMatchObject({
      routeId: second!.id,
      endpoints: second!.endpoints,
    })
    expect(library.get('routed')?.endpointsModified).toBeUndefined()
    const check = async (routeId: string, endpoints: typeof preset.endpoints, want = routeId) => {
      await library.syncUpsertStructure(item('sync', endpoints, { presetId, routeId }))
      expect.soft(library.get('sync')?.routeId).toBe(want)
      expect((await library.update('routed', { routeId, endpoints })).routeId).toBe(want)
    }
    await check(second!.id, first!.endpoints, first!.id)
    await check('future', { chat: `${first!.endpoints.chat}/custom` })
  })
})

describe('bundled 54-provider catalog, single-address detection, and protocol error kinds', () => {
  it('loads the bundled 54-entry catalog across all five groups including partner and local loopback presets', () => {
    const manifest = loadBundledProviderManifest()
    expect(manifest.presets.length).toBe(54)
    expect(manifest.presets.filter((p) => p.category === 'partner').map((p) => p.id)).toEqual([
      'packycode',
      'modelgo',
      'yuyu',
      'infistar',
      'hrouter',
      'apophiscode',
      'codecat',
      'nexa-api',
      'hualong-ai',
      'qunaapi',
      'flymux',
    ])
    const packycode = manifest.presets.find((p) => p.id === 'packycode')
    expect(packycode?.category).toBe('partner')
    expect(packycode?.iconSvg).toBeTruthy()
    expect(packycode?.balance).toEqual({ reader: 'new-api' })
    expect(packycode?.keyUrl).toBe('https://www.kettu.sh/go/packycode/app-provider')
    expect(packycode?.endpoints).toEqual({
      anthropic: 'https://cf.api.fan',
      chat: 'https://cf.api.fan/v1',
      responses: 'https://cf.api.fan/v1',
      gemini: 'https://cf.api.fan/v1beta',
    })
    expect(packycode?.routes?.map((r) => r.endpoints.anthropic)).toEqual([
      'https://cf.api.fan',
      'https://slb-v1.api.fan',
      'https://www.packyapi.ai',
    ])
    expect(packycode?.banner).toMatchObject({ zhOffer: '最高省 80%', facts: [{}, {}] })
    expect(manifest.presets.filter((p) => p.banner).map((p) => p.id)).toEqual(['packycode'])
    const modelgo = manifest.presets.find((p) => p.id === 'modelgo')
    expect(modelgo?.category).toBe('partner')
    expect(modelgo?.badge).toBe('Up to $25')
    expect(modelgo?.zhBadge).toBe('首充赠 $25')
    expect(modelgo?.currency).toBe('USD')
    expect(modelgo?.keyUrl).toBe('https://www.kettu.sh/go/modelgo/app-provider')
    expect(modelgo?.dashboardUrl).toBe('https://www.kettu.sh/go/modelgo/app-provider')
    expect(modelgo?.endpoints).toEqual({
      anthropic: 'https://api.modelgo.ai',
      chat: 'https://api.modelgo.ai/v1',
      responses: 'https://api.modelgo.ai/v1',
      gemini: 'https://api.modelgo.ai/v1beta',
    })
    expect(modelgo?.models.map((m) => m.id)).toEqual([
      'gpt-6.3-astra',
      'claude-opus-5.5',
      'claude-sonnet-5.5',
      'gemini-3.7-flash',
      'deepseek-flash',
    ])
    const yuyu = manifest.presets.find((p) => p.id === 'yuyu')
    expect(yuyu?.category).toBe('partner')
    expect(yuyu?.badge).toBe('Dual-route')
    expect(yuyu?.zhBadge).toBe('双线加速')
    expect(yuyu?.balance).toEqual({ reader: 'new-api' })
    expect(yuyu?.keyUrl).toBe('https://www.kettu.sh/go/yuyu-api/app-provider')
    expect(yuyu?.dashboardUrl).toBe('https://www.kettu.sh/go/yuyu-api/app-provider')
    expect(yuyu?.endpoints).toEqual({
      anthropic: 'https://www.anzhiyu.com',
      chat: 'https://www.anzhiyu.com/v1',
      responses: 'https://www.anzhiyu.com/v1',
      gemini: 'https://www.anzhiyu.com/v1beta',
    })
    expect(yuyu?.routes?.map((r) => ({ id: r.id, chat: r.endpoints.chat }))).toEqual([
      { id: 'cn', chat: 'https://www.anzhiyu.com/v1' },
      { id: 'cf', chat: 'https://cf.anzhiyu.com/v1' },
    ])
    const infistar = manifest.presets.find((p) => p.id === 'infistar')
    expect(infistar?.category).toBe('partner')
    expect(infistar?.badge).toBe('¥5 credit')
    expect(infistar?.zhBadge).toBe('送 ¥5')
    expect(infistar?.balance).toEqual({ reader: 'new-api' })
    expect(infistar?.keyUrl).toBe('https://www.kettu.sh/go/infistar/app-provider')
    expect(infistar?.dashboardUrl).toBe('https://www.kettu.sh/go/infistar/app-provider')
    expect(infistar?.endpoints).toEqual({
      anthropic: 'https://infistar.cc',
      chat: 'https://infistar.cc/v1',
      responses: 'https://infistar.cc/v1',
      gemini: 'https://infistar.cc/v1beta',
    })
    expect(infistar?.routes?.map((r) => ({ id: r.id, chat: r.endpoints.chat }))).toEqual([
      { id: 'cn', chat: 'https://infistar.cc/v1' },
      { id: 'global', chat: 'https://infistar.ai/v1' },
    ])
    const hrouter = manifest.presets.find((p) => p.id === 'hrouter')
    expect(hrouter?.category).toBe('partner')
    expect(hrouter?.badge).toBe('Invoices')
    expect(hrouter?.zhBadge).toBe('可开票')
    expect(hrouter?.currency).toBe('CNY')
    expect(hrouter?.balance).toEqual({ reader: 'sub2api' })
    expect(hrouter?.keyUrl).toBe('https://www.kettu.sh/go/hrouter/app-provider')
    expect(hrouter?.dashboardUrl).toBe('https://www.kettu.sh/go/hrouter/app-provider')
    expect(hrouter?.endpoints).toEqual({
      anthropic: 'https://hrouter.net',
      chat: 'https://hrouter.net/v1',
      responses: 'https://hrouter.net/v1',
      gemini: 'https://hrouter.net/v1beta',
    })
    const apophiscode = manifest.presets.find((p) => p.id === 'apophiscode')
    expect(apophiscode?.category).toBe('partner')
    expect(apophiscode?.badge).toBe('Free for OSS')
    expect(apophiscode?.zhBadge).toBe('开源项目领Token')
    expect(apophiscode?.currency).toBe('USD')
    expect(apophiscode?.balance).toEqual({ reader: 'new-api' })
    expect(apophiscode?.keyUrl).toBe('https://www.kettu.sh/go/apophiscode/app-provider')
    expect(apophiscode?.dashboardUrl).toBe('https://www.kettu.sh/go/apophiscode/app-provider')
    expect(apophiscode?.endpoints).toEqual({
      anthropic: 'https://www.apophiscode.com',
      chat: 'https://www.apophiscode.com/v1',
      responses: 'https://www.apophiscode.com/v1',
      gemini: 'https://www.apophiscode.com/v1beta',
    })
    expect(apophiscode?.routes?.map((r) => ({ id: r.id, chat: r.endpoints.chat }))).toEqual([
      { id: 'default', chat: 'https://www.apophiscode.com/v1' },
      { id: 'asia', chat: 'https://speed.apophiscode.com/v1' },
      { id: 'hk', chat: 'https://hk.apophiscode.com/v1' },
    ])
    const codecat = manifest.presets.find((p) => p.id === 'codecat')
    expect(codecat?.name).toBe('Anwenmao API')
    expect(codecat?.zhName).toBe('安稳猫 API')
    expect(codecat?.consoleName).toBe('Anwenmao API')
    expect(codecat?.zhConsoleName).toBe('安稳猫 API')
    expect(codecat?.category).toBe('partner')
    expect(codecat?.badge).toBe('Up to ¥6 Free')
    expect(codecat?.zhBadge).toBe('最高送 ¥6')
    expect(codecat?.currency).toBe('CNY')
    expect(codecat?.balance).toEqual({ reader: 'sub2api' })
    expect(codecat?.keyUrl).toBe('https://www.kettu.sh/go/codecat/app-provider')
    expect(codecat?.dashboardUrl).toBe('https://www.kettu.sh/go/codecat/app-provider')
    expect(codecat?.endpoints).toEqual({
      anthropic: 'https://ai.anwenapi.com',
      chat: 'https://ai.anwenapi.com/v1',
      responses: 'https://ai.anwenapi.com/v1',
      gemini: 'https://ai.anwenapi.com/v1beta',
    })
    expect(codecat?.endpointHint).toBeUndefined()
    expect(codecat?.zhEndpointHint).toBeUndefined()
    expect(codecat?.models.map((m) => m.id)).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'gpt-6.2-sol',
      'gpt-6.3-astra',
      'gemini-4-carbon',
    ])
    const nexa = manifest.presets.find((p) => p.id === 'nexa-api')
    expect(nexa?.category).toBe('partner')
    expect(nexa?.badge).toBe('Invoices')
    expect(nexa?.zhBadge).toBe('自营可开票')
    expect(nexa?.currency).toBe('USD')
    expect(nexa?.balance).toEqual({ reader: 'sub2api' })
    expect(nexa?.keyUrl).toBe('https://www.kettu.sh/go/nexa-api/app-provider')
    expect(nexa?.dashboardUrl).toBe('https://www.kettu.sh/go/nexa-api/app-provider')
    expect(nexa?.endpoints).toEqual({
      anthropic: 'https://sub.nexastore.cn',
      chat: 'https://sub.nexastore.cn/v1',
      responses: 'https://sub.nexastore.cn/v1',
      gemini: 'https://sub.nexastore.cn/v1beta',
    })
    expect(nexa?.models.map((m) => m.id)).toEqual([
      'gpt-6.3-astra',
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'gemini-4-carbon',
      'deepseek-v4-pro',
    ])
    const hualong = manifest.presets.find((p) => p.id === 'hualong-ai')
    expect(hualong?.category).toBe('partner')
    expect(hualong?.iconSvg).toBeTruthy()
    expect(hualong?.badge).toBe('$2 Free · Invoice')
    expect(hualong?.zhBadge).toBe('领$2 · 可开票')
    expect(hualong?.currency).toBe('USD')
    expect(hualong?.balance).toEqual({ reader: 'sub2api' })
    expect(hualong?.keyUrl).toBe('https://www.kettu.sh/go/hualong-ai/app-provider')
    expect(hualong?.dashboardUrl).toBe('https://www.kettu.sh/go/hualong-ai/app-provider')
    expect(hualong?.endpoints).toEqual({
      anthropic: 'https://api.hualong-ai.com',
      chat: 'https://api.hualong-ai.com/v1',
      responses: 'https://api.hualong-ai.com/v1',
      gemini: 'https://api.hualong-ai.com/v1beta',
    })
    expect(hualong?.models.map((m) => m.id)).toEqual([
      'gpt-6.3-astra',
      'gemini-4',
      'deepseek-flash',
    ])
    const qunaapi = manifest.presets.find((p) => p.id === 'qunaapi')
    expect(qunaapi?.category).toBe('partner')
    expect(qunaapi?.iconSvg).toBeTruthy()
    expect(qunaapi?.badge).toBe('Invoices')
    expect(qunaapi?.zhBadge).toBe('可开票')
    expect(qunaapi?.currency).toBe('CNY')
    expect(qunaapi?.balance).toEqual({ reader: 'new-api' })
    expect(qunaapi?.keyUrl).toBe('https://www.kettu.sh/go/qunaapi/app-provider')
    expect(qunaapi?.dashboardUrl).toBe('https://www.kettu.sh/go/qunaapi/app-provider')
    expect(qunaapi?.endpoints).toEqual({
      anthropic: 'https://qunaapi.com',
      chat: 'https://qunaapi.com/v1',
      responses: 'https://qunaapi.com/v1',
      gemini: 'https://qunaapi.com/v1beta',
    })
    expect(qunaapi?.routes?.map((r) => ({ id: r.id, chat: r.endpoints.chat }))).toEqual([
      { id: 'optimized', chat: 'https://qunaapi.com/v1' },
      { id: 'direct', chat: 'https://api.qunaapi.com/v1' },
    ])
    expect(qunaapi?.models.map((m) => m.id)).toEqual([
      'gpt-6.3-astra',
      'claude-opus-5.5',
      'claude-sonnet-5.5',
      'gemini-4-neon',
      'deepseek-flash',
    ])
    const flymux = manifest.presets.find((p) => p.id === 'flymux')
    expect(flymux?.category).toBe('partner')
    expect(flymux?.iconSvg).toBeTruthy()
    expect(flymux?.badge).toBe('¥5 Credit')
    expect(flymux?.zhBadge).toBe('送 ¥5')
    expect(flymux?.currency).toBe('CNY')
    expect(flymux?.balance).toEqual({ reader: 'new-api' })
    expect(flymux?.keyUrl).toBe('https://www.kettu.sh/go/flymux/app-provider')
    expect(flymux?.dashboardUrl).toBe('https://www.kettu.sh/go/flymux/app-provider')
    expect(flymux?.endpoints).toEqual({
      anthropic: 'https://api.flymux.com',
      chat: 'https://api.flymux.com/v1',
      responses: 'https://api.flymux.com/v1',
      gemini: 'https://api.flymux.com/v1beta',
    })
    expect(flymux?.models.map((m) => m.id)).toEqual([
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'claude-opus-5-5',
      'claude-opus-5-6',
      'deepseek-v4.1-flash',
    ])
    const locals = manifest.presets.filter((p) => p.category === 'local')
    expect(locals.map((p) => p.id)).toEqual(['magpie', 'cliproxy', 'ollama', 'lmstudio', 'vllm'])
    for (const preset of manifest.presets) {
      expect(Object.keys(preset.endpoints).length).toBeGreaterThan(0)
    }
  })

  it('derives protocol endpoints cleanly from one address and probes all three protocols while keeping loopback auth', async () => {
    expect(deriveProtocolEndpointsFromBaseUrl('http://127.0.0.1:8317/v1/chat/completions')).toEqual(
      {
        anthropic: 'http://127.0.0.1:8317',
        chat: 'http://127.0.0.1:8317/v1',
        responses: 'http://127.0.0.1:8317/v1',
        modelsUrl: 'http://127.0.0.1:8317/v1/models',
      },
    )
    expect(
      deriveProtocolEndpointsFromBaseUrl(
        'https://example.org/proxy/v1/chat/completions?api-version=2025-01-01',
      ),
    ).toEqual({
      anthropic: 'https://example.org/proxy?api-version=2025-01-01',
      chat: 'https://example.org/proxy/v1?api-version=2025-01-01',
      responses: 'https://example.org/proxy/v1?api-version=2025-01-01',
      modelsUrl: 'https://example.org/proxy/v1/models?api-version=2025-01-01',
    })
    expect(
      inferenceEndpointUrl('https://example.org/proxy/v1?api-version=2025-01-01', 'chat'),
    ).toBe('https://example.org/proxy/v1/chat/completions?api-version=2025-01-01')
    expect(
      inferenceEndpointUrl('https://example.org/proxy/v1?api-version=2025-01-01', 'responses'),
    ).toBe('https://example.org/proxy/v1/responses?api-version=2025-01-01')
    expect(
      inferenceEndpointUrl('https://example.org/proxy?api-version=2025-01-01', 'anthropic'),
    ).toBe('https://example.org/proxy/v1/messages?api-version=2025-01-01')
    expect(
      inferenceEndpointUrl(
        'https://example.org/proxy/v1beta?api-version=2025-01-01',
        'gemini',
        'gemini-x',
      ),
    ).toBe(
      'https://example.org/proxy/v1beta/models/gemini-x:generateContent?api-version=2025-01-01',
    )
    expect(modelsEndpointUrl('https://example.org/proxy/v1?api-version=2025-01-01', 'chat')).toBe(
      'https://example.org/proxy/v1/models?api-version=2025-01-01',
    )
    expect(
      modelsEndpointUrl('https://example.org/proxy/v1beta?api-version=2025-01-01', 'gemini'),
    ).toBe('https://example.org/proxy/v1beta/models?api-version=2025-01-01&pageSize=1000')
    expect(
      validateProviderCreate({
        name: 'Query Gateway',
        endpoints: { chat: 'https://example.org/proxy/v1?api-version=2025-01-01' },
      }).endpoints.chat,
    ).toBe('https://example.org/proxy/v1?api-version=2025-01-01')

    const dir = await makeTempDir()
    const requests: Array<{ url: string; method: string; auth?: string }> = []
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input, init) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        const headers = (init?.headers ?? {}) as Record<string, string>
        requests.push({ url, method, auth: headers.Authorization })
        if (url === 'http://127.0.0.1:8317/v1/models') {
          return new Response(
            JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }, { id: 'deepseek-chat' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url === 'http://127.0.0.1:8317/v1/messages') {
          // Validation 400 proves the endpoint is served without consuming tokens.
          return new Response(JSON.stringify({ error: { message: 'missing model' } }), {
            status: 400,
          })
        }
        if (url === 'http://127.0.0.1:8317/v1/chat/completions') {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 422,
          })
        }
        if (url === 'http://127.0.0.1:8317/v1/responses') {
          return new Response('not found', { status: 404 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await library.load()

    const result = await library.test({
      baseUrl: 'http://127.0.0.1:8317',
      apiKey: 'local-proxy-secret',
      authKind: 'bearer',
    })
    expect(result.outcome).toBe('ok')
    expect(result.isLocal).toBe(true)
    expect(result.errorKind).toBeNull()
    expect(result.models.map((m) => m.id)).toEqual(['claude-sonnet-4-6', 'deepseek-chat'])
    expect(result.detectedEndpoints).toEqual({
      anthropic: 'http://127.0.0.1:8317',
      chat: 'http://127.0.0.1:8317/v1',
    })
    expect(result.protocols?.anthropic?.status).toBe('ok')
    expect(result.protocols?.chat?.status).toBe('ok')
    expect(result.protocols?.responses?.status).toBe('unsupported')
    // Loopback bearer token must be forwarded on every request (never stripped).
    expect(requests.length).toBeGreaterThanOrEqual(4)
    expect(requests.every((r) => r.auth === 'Bearer local-proxy-secret')).toBe(true)
  })

  it('short-circuits remaining protocols as skipped on 402, keeps probing on 401/403, and classifies 429, 404, not_running, and partial ok', async () => {
    const dir = await makeTempDir()
    const runWithStatus = async (
      responder: (url: string) => Promise<Response>,
      endpoints: Record<string, string> = {
        anthropic: 'https://api.example.com/anthropic',
        chat: 'https://api.example.com/v1',
        responses: 'https://api.example.com/v1',
      },
    ) => {
      const seenUrls: string[] = []
      const library = new ProviderLibrary({
        userDataPath: dir,
        saveSecretKey: async () => {},
        fetch: async (input) => {
          const url = String(input)
          seenUrls.push(url)
          return responder(url)
        },
      })
      await library.load()
      const res = await library.test({
        endpoints,
        apiKey: 'sk-test-probe-key-1234',
        authKind: 'bearer',
      })
      return { res, seenUrls }
    }

    // 401 -> auth_invalid when every protocol rejects auth, without skipping remaining protocols.
    const r401 = await runWithStatus(async () => new Response('Unauthorized', { status: 401 }))
    expect(r401.res.outcome).toBe('auth_error')
    expect(r401.res.errorKind).toBe('auth_invalid')
    expect(
      Object.values(r401.res.protocols ?? {}).filter((p) => p.status === 'skipped').length,
    ).toBe(0)
    expect(r401.res.protocols?.anthropic?.httpStatus).toBe(401)
    expect(r401.res.protocols?.chat?.httpStatus).toBe(401)
    expect(r401.res.protocols?.responses?.httpStatus).toBe(401)

    // 403 -> auth_forbidden when every protocol denies access, without skipping remaining protocols.
    const r403 = await runWithStatus(async () => new Response('Forbidden', { status: 403 }))
    expect(r403.res.outcome).toBe('auth_error')
    expect(r403.res.errorKind).toBe('auth_forbidden')
    expect(
      Object.values(r403.res.protocols ?? {}).filter((p) => p.status === 'skipped').length,
    ).toBe(0)

    // Partial 403: Anthropic 403, OpenAI Chat 200 -> continues probing and succeeds overall.
    const rPartial403 = await runWithStatus(
      async (url) => {
        if (url.includes('/anthropic/')) {
          return new Response(
            JSON.stringify({ error: { message: 'group does not allow claude' } }),
            {
              status: 403,
            },
          )
        }
        return new Response(JSON.stringify({ data: [{ id: 'gpt-5' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
      {
        anthropic: 'https://api.example.com/anthropic',
        chat: 'https://api.example.com/v1',
      },
    )
    expect(rPartial403.res.outcome).toBe('ok')
    expect(rPartial403.res.errorKind).toBeNull()
    expect(rPartial403.res.protocols?.anthropic?.httpStatus).toBe(403)
    expect(rPartial403.res.protocols?.chat?.status).toBe('ok')

    // 402 -> insufficient_balance and remaining skipped.
    const r402 = await runWithStatus(async () => new Response('Payment Required', { status: 402 }))
    expect(r402.res.errorKind).toBe('insufficient_balance')
    expect(
      Object.values(r402.res.protocols ?? {}).filter((p) => p.status === 'skipped').length,
    ).toBe(2)

    // 429 -> rate_limited.
    const r429 = await runWithStatus(async () => new Response('Too Many Requests', { status: 429 }))
    expect(r429.res.errorKind).toBe('rate_limited')

    // All 404 -> invalid_address.
    const r404 = await runWithStatus(async () => new Response('Not Found', { status: 404 }))
    expect(r404.res.errorKind).toBe('invalid_address')

    // Loopback ECONNREFUSED -> not_running.
    const rLocal = await runWithStatus(
      async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8317')
      },
      { chat: 'http://127.0.0.1:8317/v1' },
    )
    expect(rLocal.res.outcome).toBe('unreachable')
    expect(rLocal.res.errorKind).toBe('not_running')

    // Partial success: Anthropic 404, OpenAI Chat 200 -> overall ok without red error alert.
    const rPartial = await runWithStatus(
      async (url) => {
        if (url.includes('/anthropic/')) return new Response('Not Found', { status: 404 })
        return new Response(JSON.stringify({ data: [{ id: 'gpt-5' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
      {
        anthropic: 'https://api.example.com/anthropic',
        chat: 'https://api.example.com/v1',
      },
    )
    expect(rPartial.res.outcome).toBe('ok')
    expect(rPartial.res.errorKind).toBeNull()
    expect(rPartial.res.protocols?.chat?.status).toBe('ok')
    expect(rPartial.res.protocols?.anthropic?.status).not.toBe('ok')
  })
  it('tests a Gemini endpoint with x-goog-api-key and reads its models/<id> listing', async () => {
    const dir = await makeTempDir()
    const requests: Array<{ url: string; headers: Record<string, string> }> = []
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input, init) => {
        const url = String(input)
        requests.push({ url, headers: (init?.headers ?? {}) as Record<string, string> })
        if (url === 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000') {
          return new Response(
            JSON.stringify({
              models: [
                {
                  name: 'models/gemini-3-pro-preview',
                  displayName: 'Gemini 3 Pro Preview',
                  inputTokenLimit: 1_048_576,
                  outputTokenLimit: 65_536,
                  supportedGenerationMethods: ['generateContent', 'countTokens'],
                  thinking: true,
                },
                {
                  name: 'models/gemini-embedding-001',
                  supportedGenerationMethods: ['embedContent'],
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response('not found', { status: 404 })
      },
    })
    await library.load()

    const result = await library.test({
      endpoints: { gemini: 'https://generativelanguage.googleapis.com/v1beta' },
      apiKey: 'google-api-key-secret',
      authKind: 'bearer',
    })
    expect(result.outcome).toBe('ok')
    expect(result.protocols?.gemini?.status).toBe('ok')
    expect(result.models).toEqual([
      {
        id: 'gemini-3-pro-preview',
        name: 'Gemini 3 Pro Preview',
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
        reasoning: true,
      },
    ])
    expect(requests).toHaveLength(1)
    expect(requests[0]!.headers['x-goog-api-key']).toBe('google-api-key-secret')
    expect(requests[0]!.headers.Authorization).toBeUndefined()
  })

  it('ships current Google Gemini preset models usable by new API keys', () => {
    const manifest = loadBundledProviderManifest()
    const gemini = manifest.presets.find((p) => p.id === 'gemini')
    expect(gemini).toBeDefined()
    const modelIds = gemini!.models.map((m) => m.id)
    expect(modelIds).not.toContain('gemini-2.5-pro')
    expect(modelIds).not.toContain('gemini-2.5-flash')
    expect(modelIds[0]).toBe('gemini-3-flash-preview')
    expect(modelIds).toEqual(
      expect.arrayContaining([
        'gemini-3-flash-preview',
        'gemini-3.1-pro-preview',
        'gemini-3.1-flash-lite',
        'gemini-flash-latest',
      ]),
    )
    expect(gemini!.models.filter((m) => m.recommended).length).toBeGreaterThanOrEqual(2)
  })

  it('continues single-address detection after 403 on Anthropic or /v1/models and sends discovered models in zero-token probes', async () => {
    const dir = await makeTempDir()

    // Case 1: Relay rejects `/v1/messages` with 403 (group restriction) while Chat & Responses work,
    // and enforces a token model whitelist (rejecting empty `{}` with 403 unless a permitted model is sent).
    const seenBodies: Record<string, unknown> = {}
    const relayLib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input, init) => {
        const url = String(input)
        if (url === 'https://relay.example.com/v1/models') {
          return new Response(
            JSON.stringify({
              data: [
                { id: 'text-embedding-3-small' },
                { id: 'claude-sonnet-4-6' },
                { id: 'gpt-5.4' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        const parsedBody = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {}
        seenBodies[url] = parsedBody
        if (url === 'https://relay.example.com/v1/messages') {
          return new Response(
            JSON.stringify({ error: { message: '当前分组不支持 /v1/messages' } }),
            { status: 403 },
          )
        }
        if (typeof parsedBody.model !== 'string' || parsedBody.model.length === 0) {
          return new Response(JSON.stringify({ error: { message: '该令牌无权使用模型 ' } }), {
            status: 403,
          })
        }
        if (url === 'https://relay.example.com/v1/chat/completions') {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 400,
          })
        }
        if (url === 'https://relay.example.com/v1/responses') {
          return new Response(JSON.stringify({ error: { message: 'missing input' } }), {
            status: 400,
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await relayLib.load()

    const partialRes = await relayLib.test({
      baseUrl: 'https://relay.example.com',
      apiKey: 'sk-relay-group-key',
      authKind: 'bearer',
    })
    expect(partialRes.outcome).toBe('ok')
    expect(partialRes.errorKind).toBeNull()
    // No agent runs on the embedding model, so it is left out.
    expect(partialRes.models.map((m) => m.id)).toEqual(['claude-sonnet-4-6', 'gpt-5.4'])
    expect(seenBodies['https://relay.example.com/v1/messages']).toEqual({
      model: 'claude-sonnet-4-6',
    })
    expect(seenBodies['https://relay.example.com/v1/chat/completions']).toEqual({
      model: 'gpt-5.4',
    })
    expect(seenBodies['https://relay.example.com/v1/responses']).toEqual({
      model: 'gpt-5.4',
    })
    expect(partialRes.protocols?.anthropic?.status).toBe('error')
    expect(partialRes.protocols?.anthropic?.httpStatus).toBe(403)
    expect(partialRes.protocols?.chat?.status).toBe('ok')
    expect(partialRes.protocols?.responses?.status).toBe('ok')
    expect(partialRes.detectedEndpoints).toEqual({
      chat: 'https://relay.example.com/v1',
      responses: 'https://relay.example.com/v1',
    })

    // Case 2: `GET /v1/models` returns 403, yet `POST /v1/chat/completions` succeeds — must not
    // short-circuit or misattribute `/v1/models` 403 to Anthropic.
    const models403Lib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://relay2.example.com/v1/models') {
          return new Response('models listing disabled', { status: 403 })
        }
        if (url === 'https://relay2.example.com/v1/messages') {
          return new Response('not allowed', { status: 403 })
        }
        if (url === 'https://relay2.example.com/v1/chat/completions') {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 400,
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await models403Lib.load()

    const models403Res = await models403Lib.test({
      baseUrl: 'https://relay2.example.com',
      apiKey: 'sk-relay2-key',
      authKind: 'bearer',
    })
    expect(models403Res.outcome).toBe('ok')
    expect(models403Res.detectedEndpoints).toEqual({
      chat: 'https://relay2.example.com/v1',
    })
    expect(models403Res.protocols?.anthropic?.httpStatus).toBe(403)
    expect(models403Res.protocols?.chat?.status).toBe('ok')
    expect(models403Res.protocols?.responses?.status).toBe('unsupported')

    // Case 3: `/v1/models` returns 200 but ALL 3 inference endpoints genuinely return 403 —
    // must report auth_forbidden without falsely falling back to Chat ok or skipping any protocol.
    const all403Lib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://relay3.example.com/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ error: { message: 'account suspended' } }), {
          status: 403,
        })
      },
    })
    await all403Lib.load()

    const all403Res = await all403Lib.test({
      baseUrl: 'https://relay3.example.com',
      apiKey: 'sk-suspended-key',
      authKind: 'bearer',
    })
    expect(all403Res.outcome).toBe('auth_error')
    expect(all403Res.errorKind).toBe('auth_forbidden')
    expect(all403Res.httpStatus).toBe(403)
    expect(all403Res.message).toContain('account suspended')
    expect(
      Object.values(all403Res.protocols ?? {}).filter((p) => p.status === 'skipped').length,
    ).toBe(0)
    expect(all403Res.detectedEndpoints).toEqual({})
  })

  it('classifies HTTP 403 INSUFFICIENT_BALANCE as insufficient_balance instead of auth_forbidden', async () => {
    const dir = await makeTempDir()
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async () =>
        new Response(
          JSON.stringify({
            code: 'INSUFFICIENT_BALANCE',
            message: 'Insufficient account balance',
          }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        ),
    })
    await library.load()

    const res = await library.test({
      presetId: 'yuyu',
      endpoints: {
        anthropic: 'https://www.anzhiyu.com',
        chat: 'https://www.anzhiyu.com/v1',
        responses: 'https://www.anzhiyu.com/v1',
        gemini: 'https://www.anzhiyu.com/v1beta',
      },
      apiKey: 'sk-zero-balance',
      authKind: 'bearer',
    })
    expect(res.outcome).toBe('error')
    expect(res.errorKind).toBe('insufficient_balance')
    expect(res.httpStatus).toBe(403)
  })

  it('reports a refused region as region_blocked, not as a key problem', async () => {
    const dir = await makeTempDir()
    const testAgainst = async (
      status: number,
      body: unknown,
      input: Parameters<ProviderLibrary['test']>[0],
    ) => {
      const library = new ProviderLibrary({
        userDataPath: dir,
        saveSecretKey: async () => {},
        fetch: async () => new Response(JSON.stringify(body), { status }),
      })
      await library.load()
      return library.test(input)
    }
    const key = { apiKey: 'sk-region-test-key', authKind: 'bearer' } as const
    const relay = 'https://relay.example.com/v1'
    const relayBody = {
      error: {
        code: 'region_unavailable',
        message: 'Our services are currently unavailable in your region.',
      },
    }

    const detected = await testAgainst(403, relayBody, { ...key, baseUrl: relay })
    expect(detected.outcome).toBe('error')
    expect(detected.errorKind).toBe('region_blocked')
    expect(detected.httpStatus).toBe(403)
    expect(detected.message).toContain('unavailable in your region')
    expect(detected.protocols?.responses?.errorKind).toBe('region_blocked')
    expect(detected.detectedEndpoints).toEqual({})

    for (const endpoints of [{ responses: relay }, { chat: relay, responses: relay }]) {
      const configured = await testAgainst(403, relayBody, { ...key, endpoints })
      expect(configured.outcome).toBe('error')
      expect(configured.errorKind).toBe('region_blocked')
    }

    const refusals: [number, string][] = [
      [403, 'Country, region, or territory not supported (unsupported_country_region_territory)'],
      [403, 'Access is not allowed from unsupported countries, regions, or territories.'],
      [403, '您所在的地区暂不支持使用本服务'],
      [451, 'This service is not available in your country.'],
    ]
    for (const [status, message] of refusals) {
      const res = await testAgainst(status, { error: { message } }, { ...key, baseUrl: relay })
      expect(res.errorKind, message).toBe('region_blocked')
    }

    // Google refuses a region with 400, which otherwise says the route exists.
    const gemini = await testAgainst(
      400,
      { error: { message: 'User location is not supported for the API use.' } },
      { ...key, endpoints: { gemini: 'https://generativelanguage.googleapis.com/v1beta' } },
    )
    expect(gemini.outcome).toBe('error')
    expect(gemini.errorKind).toBe('region_blocked')

    // A 403 about a cloud region or a key's permission stays what it was.
    for (const message of [
      'Model is not available in region us-central1',
      'This key is not allowed to use the API',
    ]) {
      const res = await testAgainst(403, { error: { message } }, { ...key, baseUrl: relay })
      expect(res.errorKind, message).toBe('auth_forbidden')
    }
  })

  it('keeps a saved key valid when a model refresh is refused for its region', async () => {
    const dir = await makeTempDir()
    let blocked = false
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async () =>
        blocked
          ? new Response(JSON.stringify({ error: { code: 'region_unavailable' } }), { status: 403 })
          : new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
    })
    await library.load()
    library.setSecretKeys({})
    const { id } = await library.create({
      name: 'Region Relay',
      icon: 'custom',
      endpoints: { chat: 'https://relay.example.com/v1' },
      authKind: 'bearer',
      apiKey: 'sk-region-refresh-key',
    })
    const refresh = () => library.refreshModels({ providerIds: [id], force: true })
    await refresh()
    expect(library.get(id)?.models.map((model) => model.id)).toEqual(['gpt-5.4'])
    const before = library.get(id)?.status.state
    blocked = true
    expect((await refresh()).failedIds).toEqual([id])
    expect(library.get(id)?.status.state).toBe(before)
  })

  it('prefers region_blocked over 401/403 key errors on mixed multi-protocol failures (#12263)', async () => {
    const dir = await makeTempDir()
    const key = { apiKey: 'sk-mixed-region-key', authKind: 'bearer' } as const
    const regionJson = () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'region_unavailable',
            message: 'Our services are currently unavailable in your region.',
          },
        }),
        { status: 403 },
      )
    const googleRegionJson = () =>
      new Response(
        JSON.stringify({
          error: { message: 'User location is not supported for the API use.' },
        }),
        { status: 400 },
      )
    const auth401 = () =>
      new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 })
    const forbidden403 = () =>
      new Response(JSON.stringify({ error: { message: 'This key is not allowed' } }), {
        status: 403,
      })

    // 1a. probeSingleBaseUrl: anthropic 401 + chat region_blocked -> region_blocked.
    const singleMixed = await testProviderConnection({
      ...key,
      baseUrl: 'https://mixed.example.com/v1',
      fetch: async (input, init) => {
        const url = String(input)
        if (init?.method === 'GET') return auth401()
        if (url.endsWith('/v1/messages')) return auth401()
        if (url.endsWith('/chat/completions')) return regionJson()
        return new Response('not found', { status: 404 })
      },
    })
    expect(singleMixed.outcome).toBe('error')
    expect(singleMixed.errorKind).toBe('region_blocked')
    expect(singleMixed.httpStatus).toBe(403)

    // 1b. probeSingleBaseUrl: Step 1 /v1/models region_blocked + Step 2 inference 401 -> region_blocked.
    const singleStep1Region = await testProviderConnection({
      ...key,
      baseUrl: 'https://step1-region.example.com/v1',
      fetch: async (_input, init) => (init?.method === 'GET' ? regionJson() : auth401()),
    })
    expect(singleStep1Region.outcome).toBe('error')
    expect(singleStep1Region.errorKind).toBe('region_blocked')

    // 1c. probeSingleBaseUrl: Step 1 /v1/models region_blocked, but chat inference succeeds -> ok.
    const singleStep1Ok = await testProviderConnection({
      ...key,
      baseUrl: 'https://step1-ok.example.com/v1',
      fetch: async (input, init) => {
        if (init?.method === 'GET') return regionJson()
        if (String(input).endsWith('/chat/completions')) {
          return new Response(JSON.stringify({ error: { message: 'messages required' } }), {
            status: 400,
          })
        }
        return auth401()
      },
    })
    expect(singleStep1Ok.outcome).toBe('ok')

    // 2a. testProviderConnection (shared /v1/models): anthropic 401 + chat region_blocked -> region_blocked.
    const connShared = await testProviderConnection({
      ...key,
      endpoints: {
        anthropic: 'https://shared-mixed.example.com',
        chat: 'https://shared-mixed.example.com/v1',
      },
      fetch: async (input, init) => {
        if (init?.method === 'GET') return auth401()
        return String(input).endsWith('/v1/messages') ? auth401() : regionJson()
      },
    })
    expect(connShared.outcome).toBe('error')
    expect(connShared.errorKind).toBe('region_blocked')

    // 2b. testProviderConnection (separate endpoints): chat 401 + gemini 400 region_blocked -> region_blocked.
    const connSplit = await testProviderConnection({
      ...key,
      endpoints: {
        chat: 'https://chat-mixed.example.com/v1',
        gemini: 'https://generativelanguage.googleapis.com/v1beta',
      },
      fetch: async (input) =>
        String(input).includes('googleapis.com') ? googleRegionJson() : auth401(),
    })
    expect(connSplit.outcome).toBe('error')
    expect(connSplit.errorKind).toBe('region_blocked')
    expect(connSplit.httpStatus).toBe(400)

    // 3a. fetchProviderModels: chat 401 + anthropic region_blocked -> region_blocked.
    const fetch401VsRegion = await fetchProviderModels({
      ...key,
      endpoints: {
        anthropic: 'https://fetch-mixed.example.com',
        chat: 'https://fetch-mixed.example.com/v1',
      },
      fetch: async (_input, init) =>
        new Headers(init?.headers).has('anthropic-version') ? regionJson() : auth401(),
    })
    expect(fetch401VsRegion.outcome).toBe('error')
    expect(fetch401VsRegion.errorKind).toBe('region_blocked')

    // 3b. fetchProviderModels: auth_forbidden + region_blocked in either order -> region_blocked.
    for (const regionOnAnthropic of [true, false]) {
      const fetchForbiddenVsRegion = await fetchProviderModels({
        ...key,
        endpoints: {
          anthropic: 'https://fetch-403.example.com',
          chat: 'https://fetch-403.example.com/v1',
        },
        fetch: async (_input, init) => {
          const isAnthropic = new Headers(init?.headers).has('anthropic-version')
          return isAnthropic === regionOnAnthropic ? regionJson() : forbidden403()
        },
      })
      expect(fetchForbiddenVsRegion.outcome).toBe('error')
      expect(fetchForbiddenVsRegion.errorKind).toBe('region_blocked')
    }

    // 3c. refreshModels keeps saved key valid when one protocol gets 401 and another gets region_blocked.
    let failMixed = false
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (_input, init) => {
        if (!failMixed) {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Headers(init?.headers).has('anthropic-version') ? regionJson() : auth401()
      },
    })
    await library.load()
    library.setSecretKeys({})
    const { id } = await library.create({
      name: 'Mixed Region Relay',
      icon: 'custom',
      endpoints: {
        anthropic: 'https://mixed-refresh.example.com',
        chat: 'https://mixed-refresh.example.com/v1',
      },
      ...key,
    })
    await library.refreshModels({ providerIds: [id], force: true })
    expect(library.get(id)?.status.state).toBe('connected')
    failMixed = true
    expect((await library.refreshModels({ providerIds: [id], force: true })).failedIds).toEqual([
      id,
    ])
    expect(library.get(id)?.status.state).toBe('connected')
  })

  it('heals legacy yuyuapi.com endpoints on load, preserves chosen preset routes on manifest refresh, and respects downloadService opt-out', async () => {
    const dir = await makeTempDir()
    const stateDir = path.join(dir, 'state')
    await mkdir(stateDir, { recursive: true })
    await writeFile(
      path.join(stateDir, 'providers.json'),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'yuyu',
            name: '鱼鱼API',
            icon: 'yuyu',
            kind: 'preset',
            presetId: 'yuyu',
            followPresetUpdates: false,
            endpoints: {
              anthropic: 'https://api.yuyuapi.com',
              chat: 'https://api.yuyuapi.com/v1',
              responses: 'https://api.yuyuapi.com/v1',
            },
            authKind: 'bearer',
            headers: {},
            currency: 'USD',
            balanceSpec: null,
            balance: null,
            budget: null,
            status: { state: 'unknown', checkedAt: null, latencyMs: null, error: null },
            models: [],
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
      'utf8',
    )

    const signer = makeSigningPair()
    let remoteCalls = 0
    let allowDownloadService = false
    const nextSequence = loadBundledProviderManifest().sequence + 1
    const remoteManifest = {
      ...loadBundledProviderManifest(),
      sequence: nextSequence,
    }
    const signedRemote = signer.signDocument(remoteManifest)

    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      manifestKeys: [signer.publicKeyBase64],
      manifestUrl: 'https://example.test/providers.json',
      canUseDownloadService: () => allowDownloadService,
      fetch: async () => {
        remoteCalls++
        return new Response(JSON.stringify(signedRemote), { status: 200 })
      },
    })
    await library.load()

    // Legacy `api.yuyuapi.com` is healed on startup even when followPresetUpdates was false.
    const healed = library.get('yuyu')!
    expect(healed.endpoints.chat).toBe('https://www.anzhiyu.com/v1')
    expect(healed.routeId).toBe('cn')

    // User switches to CF route and turns on followPresetUpdates.
    const switched = await library.update('yuyu', {
      routeId: 'cf',
      followPresetUpdates: true,
      endpoints: {
        anthropic: 'https://cf.anzhiyu.com',
        chat: 'https://cf.anzhiyu.com/v1',
        responses: 'https://cf.anzhiyu.com/v1',
        gemini: 'https://cf.anzhiyu.com/v1beta',
      },
    })
    expect(switched.routeId).toBe('cf')
    expect(switched.endpoints.chat).toBe('https://cf.anzhiyu.com/v1')

    // When downloadService is disabled (GitHub-only / local mode), refresh makes zero requests.
    expect(await library.refreshManifest()).toBe(false)
    expect(remoteCalls).toBe(0)

    // Enable downloadService: refresh succeeds, notifies listeners, and keeps user's `cf` route.
    allowDownloadService = true
    let changeNotifications = 0
    library.onChange(() => {
      changeNotifications++
    })
    expect(await library.refreshManifest()).toBe(true)
    expect(remoteCalls).toBe(1)
    expect(changeNotifications).toBe(1)
    const afterRefresh = library.get('yuyu')!
    expect(afterRefresh.routeId).toBe('cf')
    expect(afterRefresh.endpoints.chat).toBe('https://cf.anzhiyu.com/v1')
  })

  it('classifies missing multi-endpoint routes as unsupported and tolerates 401 on /v1/models during single-address detection', async () => {
    const dir = await makeTempDir()

    // Case 1: Multi-endpoint preset where Anthropic works, Chat & Responses return 404 everywhere.
    const multiLib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://claude-only.example.com/v1/messages') {
          return new Response(JSON.stringify({ error: { message: 'missing max_tokens' } }), {
            status: 400,
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await multiLib.load()

    const multiRes = await multiLib.test({
      endpoints: {
        anthropic: 'https://claude-only.example.com',
        chat: 'https://claude-only.example.com/v1',
        responses: 'https://claude-only.example.com/v1',
      },
      apiKey: 'sk-ant-only',
      authKind: 'bearer',
    })
    expect(multiRes.outcome).toBe('ok')
    expect(multiRes.protocols?.anthropic?.status).toBe('ok')
    expect(multiRes.protocols?.chat?.status).toBe('unsupported')
    expect(multiRes.protocols?.chat?.httpStatus).toBe(404)
    expect(multiRes.protocols?.responses?.status).toBe('unsupported')
    expect(multiRes.protocols?.responses?.httpStatus).toBe(404)

    // Case 2: Single-address auto-detect on an Anthropic-only server that rejects `/v1/models` with 401
    // yet accepts `/v1/messages` -> must not abort before probing Anthropic.
    const singleLib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://ant-401-models.example.com/v1/models') {
          return new Response('unauthorized for openai models', { status: 401 })
        }
        if (url === 'https://ant-401-models.example.com/v1/messages') {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 400,
          })
        }
        if (url === 'https://ant-401-models.example.com/v1/chat/completions') {
          return new Response('unauthorized for openai', { status: 401 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await singleLib.load()

    const singleRes = await singleLib.test({
      baseUrl: 'https://ant-401-models.example.com',
      apiKey: 'sk-ant-key',
      authKind: 'x-api-key',
    })
    expect(singleRes.outcome).toBe('ok')
    expect(singleRes.detectedEndpoints).toEqual({
      anthropic: 'https://ant-401-models.example.com',
    })
    expect(singleRes.protocols?.anthropic?.status).toBe('ok')
    expect(singleRes.protocols?.chat?.status).toBe('error')
    expect(singleRes.protocols?.chat?.httpStatus).toBe(401)
    expect(singleRes.protocols?.responses?.status).toBe('unsupported')

    // Case 3: Updating an endpoint URL clears its stale per-protocol probe result.
    const created = await multiLib.create({
      name: 'Claude Only',
      endpoints: {
        anthropic: 'https://claude-only.example.com',
        chat: 'https://claude-only.example.com/v1',
      },
      apiKey: 'sk-ant-only',
    })
    await multiLib.test({ providerId: created.id })
    expect(multiLib.get(created.id)?.status.protocols?.chat?.status).toBe('unsupported')

    const updated = await multiLib.update(created.id, {
      endpoints: {
        anthropic: 'https://claude-only.example.com',
        chat: 'https://openai-fixed.example.com/v1',
      },
    })
    expect(updated.status.protocols?.anthropic?.status).toBe('ok')
    expect(updated.status.protocols?.chat).toBeUndefined()
  })

  it('refreshes local proxy models live on /v1/models changes, preserves userModified toggles, and throttles within cooldown', async () => {
    const dir = await makeTempDir()
    let nowMs = 1_000_000
    let upstreamModels: Array<{ id: string; context_window?: number }> = [
      { id: 'claude-sonnet-4-6', context_window: 200_000 },
      { id: 'gpt-5.4', context_window: 400_000 },
    ]
    let fetchCount = 0
    const seenMethods: string[] = []

    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      now: () => nowMs,
      fetch: async (_input, init) => {
        fetchCount++
        seenMethods.push(init?.method ?? 'GET')
        return new Response(JSON.stringify({ data: upstreamModels }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    await library.load()

    let changeEvents = 0
    library.onChange(() => {
      changeEvents++
    })

    const magpie = await library.create({
      name: 'Magpie',
      presetId: 'magpie',
      endpoints: {
        anthropic: 'http://127.0.0.1:3425',
        chat: 'http://127.0.0.1:3425/v1',
        responses: 'http://127.0.0.1:3425/v1',
      },
      apiKey: 'local-magpie-token',
      authKind: 'bearer',
      models: [
        {
          id: 'claude-sonnet-4-6',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'manual-model',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    changeEvents = 0

    // First refresh fetches /v1/models only once (deduped across anthropic/chat/responses) with GET only.
    const first = await library.refreshModels({ providerIds: [magpie.id] })
    expect(first.updatedIds).toEqual([magpie.id])
    expect(fetchCount).toBe(1)
    expect(seenMethods).toEqual(['GET'])
    expect(changeEvents).toBe(1)

    const afterFirst = library.get(magpie.id)!
    expect(afterFirst.status.state).toBe('connected')
    expect(afterFirst.models.find((m) => m.id === 'gpt-5.4')).toMatchObject({
      enabled: true,
      contextWindow: 400_000,
      source: 'synced',
    })
    // Manually added custom model stays usable even when absent from `/v1/models`.
    expect(afterFirst.models.find((m) => m.id === 'manual-model')?.missingUpstream).toBeUndefined()

    // User manually disables gpt-5.4 -> must remain disabled across future refreshes.
    await library.update(magpie.id, {
      models: afterFirst.models.map((m) =>
        m.id === 'gpt-5.4' ? { ...m, enabled: false, userModified: true } : m,
      ),
    })
    changeEvents = 0

    // Within LOCAL_MODELS_FRESH_MS cooldown, non-forced refresh is skipped.
    nowMs += LOCAL_MODELS_FRESH_MS - 1
    upstreamModels = [
      { id: 'gpt-5.4', context_window: 400_000 },
      { id: 'gemini-3-pro', context_window: 1_048_576 },
    ]
    const skipped = await library.refreshModels({ providerIds: [magpie.id] })
    expect(skipped.updatedIds).toEqual([])
    expect(fetchCount).toBe(1)

    // After cooldown, refresh removes disappeared synced model (`claude-sonnet-4-6`), adds & enables
    // `gemini-3-pro`, and preserves user-disabled `gpt-5.4`.
    nowMs += 2
    const second = await library.refreshModels({ providerIds: [magpie.id] })
    expect(second.updatedIds).toEqual([magpie.id])
    expect(fetchCount).toBe(2)
    expect(changeEvents).toBe(1)

    const afterSecond = library.get(magpie.id)!
    expect(afterSecond.models.some((m) => m.id === 'claude-sonnet-4-6')).toBe(false)
    expect(afterSecond.models.find((m) => m.id === 'gpt-5.4')).toMatchObject({
      enabled: false,
      userModified: true,
    })
    expect(afterSecond.models.find((m) => m.id === 'gemini-3-pro')).toMatchObject({
      enabled: true,
      contextWindow: 1_048_576,
      source: 'synced',
    })

    // Unchanged upstream response after cooldown does not emit spurious change notifications.
    nowMs += LOCAL_MODELS_FRESH_MS + 100
    changeEvents = 0
    const unchanged = await library.refreshModels({ providerIds: [magpie.id] })
    expect(unchanged.updatedIds).toEqual([])
    expect(fetchCount).toBe(3)
    expect(changeEvents).toBe(0)

    // Forced refresh bypasses cooldown immediately and refreshes metadata when upstream later lists it.
    upstreamModels = [
      { id: 'gpt-5.4', context_window: 400_000 },
      { id: 'gemini-3-pro', context_window: 1_048_576 },
      { id: 'manual-model', context_window: 256_000 },
    ]
    const forced = await library.refreshModels({ providerIds: [magpie.id], force: true })
    expect(forced.updatedIds).toEqual([magpie.id])
    expect(fetchCount).toBe(4)
    expect(library.get(magpie.id)?.models.find((m) => m.id === 'manual-model')).toMatchObject({
      source: 'custom',
      contextWindow: 256_000,
    })
    expect(
      library.get(magpie.id)?.models.find((m) => m.id === 'manual-model')?.missingUpstream,
    ).toBeUndefined()
  })

  it('heals persisted custom models with missingUpstream on load and strips it on update (#14048)', async () => {
    const dir = await makeTempDir()
    const file = path.join(dir, 'state', 'providers.json')
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'relay',
            name: 'Relay',
            icon: 'custom',
            kind: 'custom',
            presetId: null,
            followPresetUpdates: false,
            endpoints: { chat: 'https://relay.example.com/v1' },
            authKind: 'bearer',
            headers: {},
            currency: 'CNY',
            balanceSpec: null,
            balance: null,
            budget: null,
            status: { state: 'connected', checkedAt: 1000, latencyMs: 50, error: null },
            models: [
              {
                id: 'cn:deepseek-v4.1-flash',
                contextWindow: null,
                price: null,
                enabled: true,
                source: 'custom',
                missingUpstream: true,
                missingSince: 1000,
                userModified: true,
              },
              {
                id: 'deepseek-v4.1-flash',
                contextWindow: 128_000,
                price: null,
                enabled: false,
                source: 'synced',
                missingUpstream: true,
                missingSince: 1000,
              },
            ],
            modelsPicked: true,
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
      }),
    )

    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async () =>
        new Response(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    })
    await library.load()

    const loadedCustom = library.get('relay')?.models.find((m) => m.id === 'cn:deepseek-v4.1-flash')
    expect(loadedCustom).toBeDefined()
    expect(loadedCustom?.missingUpstream).toBeUndefined()
    expect(loadedCustom?.missingSince).toBeUndefined()
    expect(
      library.get('relay')?.models.find((m) => m.id === 'deepseek-v4.1-flash')?.missingUpstream,
    ).toBe(true)

    // Persisted file is healed immediately on load.
    const saved = JSON.parse(await readFile(file, 'utf8')) as {
      providers: { models: ProviderModel[] }[]
    }
    const savedCustom = saved.providers[0]?.models.find((m) => m.id === 'cn:deepseek-v4.1-flash')
    expect(savedCustom?.missingUpstream).toBeUndefined()
    expect(savedCustom?.missingSince).toBeUndefined()

    // Older clients sending missingUpstream on custom models cannot re-introduce it.
    const validated = validateProviderUpdate({
      providerId: 'relay',
      patch: {
        models: [
          {
            id: 'cn:deepseek-v4.1-flash',
            contextWindow: null,
            price: null,
            enabled: true,
            source: 'custom',
            missingUpstream: true,
            missingSince: 2000,
          },
        ],
      },
    })
    expect(validated.patch.models?.[0]?.missingUpstream).toBeUndefined()
    expect(validated.patch.models?.[0]?.missingSince).toBeUndefined()

    await library.update('relay', {
      models: [
        {
          id: 'cn:deepseek-v4.1-flash',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'custom',
          missingUpstream: true,
          missingSince: 2000,
        },
      ],
    })
    const afterUpdate = library.get('relay')?.models.find((m) => m.id === 'cn:deepseek-v4.1-flash')
    expect(afterUpdate?.missingUpstream).toBeUndefined()
    expect(afterUpdate?.missingSince).toBeUndefined()

    // Refreshing `/v1/models` still keeps the custom model usable even though upstream does not list it.
    await library.refreshModels({ providerIds: ['relay'], force: true })
    const afterRefresh = library.get('relay')?.models.find((m) => m.id === 'cn:deepseek-v4.1-flash')
    expect(afterRefresh?.enabled).toBe(true)
    expect(afterRefresh?.missingUpstream).toBeUndefined()
  })

  it('respects remote cooldown, keeps curated remote presets clean, and reconciles models on library.test()', async () => {
    const dir = await makeTempDir()
    let nowMs = 2_000_000
    let upstream = ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4']
    let fetches = 0

    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      now: () => nowMs,
      fetch: async () => {
        fetches++
        return new Response(JSON.stringify({ data: upstream.map((id) => ({ id })) }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    await library.load()

    const presetProvider = await library.create({
      name: 'DeepSeek',
      presetId: 'deepseek',
      endpoints: { chat: 'https://api.deepseek.com/v1' },
      apiKey: 'sk-ds-secret-1234',
      models: [
        {
          id: 'deepseek-chat',
          contextWindow: 131_072,
          price: null,
          enabled: true,
          source: 'preset',
        },
        {
          id: 'deepseek-reasoner',
          contextWindow: 131_072,
          price: null,
          enabled: false,
          source: 'preset',
        },
      ],
    })

    // A model the provider adds to a small catalog goes into the menu, marked as new.
    const first = await library.refreshModels({ providerIds: [presetProvider.id] })
    expect(first.updatedIds).toEqual([presetProvider.id])
    expect(fetches).toBe(1)
    expect(
      library.get(presetProvider.id)?.models.find((m) => m.id === 'deepseek-v4'),
    ).toMatchObject({
      enabled: true,
      isNew: true,
      source: 'synced',
    })

    // Within REMOTE_MODELS_FRESH_MS (60s), refresh is throttled.
    nowMs += REMOTE_MODELS_FRESH_MS - 1
    upstream = ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4', 'deepseek-v5']
    expect((await library.refreshModels({ providerIds: [presetProvider.id] })).updatedIds).toEqual(
      [],
    )
    expect(fetches).toBe(1)

    // Calling library.test({ providerId }) reconciles discovered models immediately.
    const tested = await library.test({ providerId: presetProvider.id })
    expect(tested.outcome).toBe('ok')
    expect(library.get(presetProvider.id)?.models.some((m) => m.id === 'deepseek-v5')).toBe(true)
  })

  it('validates providers.refreshModels RPC parameters strictly', () => {
    expect(validateProviderRefreshModels(undefined)).toBeUndefined()
    expect(validateProviderRefreshModels({})).toEqual({})
    expect(
      validateProviderRefreshModels({ providerIds: ['magpie', 'magpie', 'deepseek'], force: true }),
    ).toEqual({
      providerIds: ['magpie', 'deepseek'],
      force: true,
    })
    expect(() => validateProviderRefreshModels({ providerIds: ['../bad'] })).toThrow()
    expect(() => validateProviderRefreshModels({ providerIds: 'magpie' })).toThrow()
    expect(() => validateProviderRefreshModels({ force: 'yes' })).toThrow()
  })

  it('reads Sub2API, New-API / One-API, and custom JSON balances with authKind and redaction', async () => {
    // 1. Sub2API with x-api-key authKind and auto-derived /v1/usage endpoint.
    const seenHeaders: Record<string, string>[] = []
    const sub2apiBalance = await readProviderBalance(
      {
        isLocal: false,
        endpoints: { anthropic: 'https://sub2.example.com', chat: 'https://sub2.example.com/v1' },
        authKind: 'x-api-key',
        headers: { 'X-Custom': '1' },
        currency: null,
        balanceSpec: { reader: 'sub2api' },
      },
      'sk-sub2-secret-key',
      async (input, init) => {
        expect(String(input)).toBe('https://sub2.example.com/v1/usage')
        seenHeaders.push((init?.headers ?? {}) as Record<string, string>)
        return new Response(JSON.stringify({ remaining: 18.5, unit: 'USD', today_cost: 0.25 }), {
          status: 200,
        })
      },
      1000,
    )
    expect(sub2apiBalance).toEqual({
      total: 18.5,
      currency: 'USD',
      scope: 'key',
      parts: [{ kind: 'remaining', amount: 18.5, currency: 'USD' }],
      fetchedAt: 1000,
      error: null,
    })
    expect(seenHeaders[0]?.['x-api-key']).toBe('sk-sub2-secret-key')
    expect(seenHeaders[0]?.['Authorization']).toBeUndefined()
    expect(seenHeaders[0]?.['X-Custom']).toBe('1')

    // 2. Sub2API window fallback when top-level remaining/balance are absent.
    const sub2Window = await readProviderBalance(
      {
        isLocal: false,
        endpoints: { chat: 'https://sub2.example.com/v1' },
        authKind: 'bearer',
        headers: {},
        currency: 'USD',
        balanceSpec: { reader: 'sub2api' },
      },
      'sk-sub2-window',
      async () =>
        new Response(JSON.stringify({ windows: { daily: { used: 20, limit: 100 } } }), {
          status: 200,
        }),
      1001,
    )
    expect(sub2Window?.total).toBe(80)
    expect(sub2Window?.currency).toBe('USD')

    // 3. New-API / One-API OpenAI billing pair (subscription hard_limit_usd - usage cents / 100).
    const newApiBilling = await readProviderBalance(
      {
        isLocal: false,
        endpoints: { chat: 'https://oneapi.example.com/v1' },
        authKind: 'bearer',
        headers: {},
        currency: null,
        balanceSpec: { reader: 'new-api' },
      },
      'sk-newapi-key',
      async (input) => {
        const url = String(input)
        if (url === 'https://oneapi.example.com/v1/dashboard/billing/subscription') {
          return new Response(JSON.stringify({ hard_limit_usd: 50 }), { status: 200 })
        }
        if (url.startsWith('https://oneapi.example.com/v1/dashboard/billing/usage?')) {
          return new Response(JSON.stringify({ total_usage: 1234 }), { status: 200 })
        }
        return new Response('not found', { status: 404 })
      },
      1002,
    )
    expect(newApiBilling).toEqual({
      total: 37.66,
      currency: 'USD',
      scope: 'key',
      parts: [{ kind: 'remaining', amount: 37.66, currency: 'USD' }],
      fetchedAt: 1002,
      error: null,
    })

    // 4. New-API fallback to /api/usage/token when billing route returns 404 (including unlimited_quota).
    const newApiTokenFallback = await readProviderBalance(
      {
        isLocal: false,
        endpoints: { chat: 'https://newapi.example.com/v1' },
        authKind: 'bearer',
        headers: {},
        currency: null,
        balanceSpec: { reader: 'new-api' },
      },
      'sk-newapi-fallback',
      async (input) => {
        const url = String(input)
        if (url.includes('/dashboard/billing/')) {
          return new Response('not found', { status: 404 })
        }
        if (url === 'https://newapi.example.com/api/usage/token') {
          return new Response(
            JSON.stringify({
              code: true,
              data: { total_granted: 5_000_000, total_used: 1_250_000, total_available: 3_750_000 },
            }),
            { status: 200 },
          )
        }
        return new Response('not found', { status: 404 })
      },
      1003,
    )
    expect(newApiTokenFallback?.total).toBe(7.5)
    expect(newApiTokenFallback?.currency).toBe('USD')

    const newApiUnlimited = await readProviderBalance(
      {
        isLocal: false,
        endpoints: { chat: 'https://newapi.example.com/v1' },
        authKind: 'bearer',
        headers: {},
        currency: null,
        balanceSpec: { reader: 'new-api', url: 'https://newapi.example.com/api/usage/token' },
      },
      'sk-newapi-unlimited',
      async () =>
        new Response(JSON.stringify({ code: true, data: { unlimited_quota: true } }), {
          status: 200,
        }),
      1004,
    )
    expect(newApiUnlimited).toEqual({
      total: null,
      currency: 'USD',
      unlimited: true,
      scope: 'key',
      fetchedAt: 1004,
      error: null,
    })

    const newApiSubscriptionUnlimited = await readProviderBalance(
      {
        isLocal: false,
        endpoints: { chat: 'https://newapi.example.com/v1' },
        authKind: 'bearer',
        headers: {},
        currency: null,
        balanceSpec: { reader: 'new-api' },
      },
      'sk-newapi-unbounded',
      async (input) => {
        if (String(input) === 'https://newapi.example.com/v1/dashboard/billing/subscription') {
          return new Response(JSON.stringify({ hard_limit_usd: 100_000_000 }), { status: 200 })
        }
        return new Response('not found', { status: 404 })
      },
      1004,
    )
    expect(newApiSubscriptionUnlimited).toEqual({
      total: null,
      currency: 'USD',
      unlimited: true,
      scope: 'key',
      fetchedAt: 1004,
      error: null,
    })

    // 5. Custom JSON path with array index, scale divisor, and currency override.
    const customJson = await readProviderBalance(
      {
        isLocal: false,
        endpoints: { chat: 'https://custom.example.com/v1' },
        authKind: 'bearer',
        headers: {},
        currency: null,
        balanceSpec: {
          reader: 'custom',
          url: 'https://custom.example.com/api/wallet',
          jsonPath: 'data.wallets.0.balance_cents',
          currency: 'CNY',
          scale: 100,
        },
      },
      'sk-custom-key',
      async () =>
        new Response(JSON.stringify({ data: { wallets: [{ balance_cents: '4280' }] } }), {
          status: 200,
        }),
      1005,
    )
    expect(customJson).toEqual({
      total: 42.8,
      currency: 'CNY',
      parts: [{ kind: 'remaining', amount: 42.8, currency: 'CNY' }],
      fetchedAt: 1005,
      error: null,
    })

    // 6. Error messages redact the API key.
    const errored = await readProviderBalance(
      {
        isLocal: false,
        endpoints: { chat: 'https://custom.example.com/v1' },
        authKind: 'bearer',
        headers: {},
        currency: 'USD',
        balanceSpec: { reader: 'sub2api' },
      },
      'sk-secret-must-not-leak',
      async () => {
        throw new Error('request failed for sk-secret-must-not-leak')
      },
      1006,
    )
    expect(errored?.error).not.toContain('sk-secret-must-not-leak')
  })

  it('validates custom balanceSpec security boundaries and persists updates across reloads', async () => {
    expect(() =>
      validateProviderCreate({
        name: 'Bad Custom',
        endpoints: { chat: 'https://relay.example.com/v1' },
        balanceSpec: { reader: 'custom', url: 'https://relay.example.com/bal' },
      }),
    ).toThrow(/jsonPath/)

    expect(() =>
      validateProviderCreate({
        name: 'Bad Proto Path',
        endpoints: { chat: 'https://relay.example.com/v1' },
        balanceSpec: {
          reader: 'custom',
          url: 'https://relay.example.com/bal',
          jsonPath: 'data.__proto__.polluted',
        },
      }),
    ).toThrow(/jsonPath/)

    expect(() =>
      validateProviderUpdate({
        providerId: 'relay',
        patch: {
          balanceSpec: {
            reader: 'custom',
            url: 'https://user:pass@relay.example.com/bal',
            jsonPath: 'data.balance',
          },
        },
      }),
    ).toThrow(/credentials/)

    expect(() =>
      validateProviderUpdate({
        providerId: 'relay',
        patch: {
          balanceSpec: {
            reader: 'custom',
            url: 'https://relay.example.com/bal',
            jsonPath: 'data.balance',
            scale: 0,
          },
        },
      }),
    ).toThrow(/scale/)

    const switches = { disabled: true, newModels: 'series' }
    expect(validateProviderUpdate({ providerId: 'relay', patch: switches }).patch).toEqual(switches)
    for (const patch of [{ disabled: 'yes' }, { newModels: 'some' }]) {
      expect(() => validateProviderUpdate({ providerId: 'relay', patch })).toThrow()
    }

    const validPatch = validateProviderUpdate({
      providerId: 'relay',
      patch: {
        balanceSpec: {
          reader: 'custom',
          url: 'https://relay.example.com/api/bal',
          jsonPath: 'data.remaining',
          currency: 'cny',
          scale: 100,
        },
      },
    })
    expect(validPatch.patch.balanceSpec).toEqual({
      reader: 'custom',
      url: 'https://relay.example.com/api/bal',
      jsonPath: 'data.remaining',
      currency: 'CNY',
      scale: 100,
    })

    // Persists custom balanceSpec across reload, resets stale balance when changed, and reads on test().
    const dir = await makeTempDir()
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-5.2' }] }), { status: 200 })
      }
      if (url.endsWith('/chat/completions')) {
        return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
          status: 400,
        })
      }
      if (url === 'https://relay.example.com/v1/usage') {
        return new Response(JSON.stringify({ remaining: 12.5, unit: 'USD' }), { status: 200 })
      }
      if (url === 'https://relay.example.com/api/bal') {
        return new Response(JSON.stringify({ data: { remaining: 9900 } }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const keys = new Map<string, string>()
    const lib1 = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async (id, key) => {
        if (key) keys.set(id, key)
        else keys.delete(id)
      },
      fetch: fakeFetch,
    })
    await lib1.load()

    const preTest = await lib1.test({
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-relay-1234',
      balanceSpec: { reader: 'sub2api' },
    })
    expect(preTest.outcome).toBe('ok')
    expect(preTest.balance?.total).toBe(12.5)

    const created = await lib1.create({
      name: 'MyRelay',
      endpoints: { chat: 'https://relay.example.com/v1' },
      apiKey: 'sk-relay-1234',
      balanceSpec: { reader: 'sub2api' },
    })
    const initialBal = await lib1.refreshBalance(created.id)
    expect(initialBal?.total).toBe(12.5)

    // Updating balanceSpec clears stale cached balance.
    const updated = await lib1.update(created.id, validPatch.patch)
    expect(updated.balanceSpec).toEqual(validPatch.patch.balanceSpec)
    expect(updated.balance).toBeNull()

    const refreshed = await lib1.refreshBalance(created.id)
    expect(refreshed?.total).toBe(99)
    expect(refreshed?.currency).toBe('CNY')

    // Reload from disk preserves extended balanceSpec fields.
    const lib2 = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: fakeFetch,
    })
    await lib2.load()
    expect(lib2.get(created.id)?.balanceSpec).toEqual(validPatch.patch.balanceSpec)
  })

  it('auto-detects Sub2API and New-API balance endpoints on test and respects explicit opt-out', async () => {
    // 1. Auto-detects New-API even when provider authKind is x-api-key.
    const seenAuth: string[] = []
    const detectedNewApi = await detectProviderBalance(
      {
        isLocal: false,
        endpoints: {
          anthropic: 'https://newapi-auto.example.com',
          chat: 'https://newapi-auto.example.com/v1',
        },
        authKind: 'x-api-key',
        headers: {},
        currency: null,
      },
      'sk-auto-newapi',
      async (input, init) => {
        const url = String(input)
        const hdrs = (init?.headers ?? {}) as Record<string, string>
        if (url === 'https://newapi-auto.example.com/v1/usage') {
          return new Response('not found', { status: 404 })
        }
        if (url === 'https://newapi-auto.example.com/v1/dashboard/billing/subscription') {
          seenAuth.push(hdrs['Authorization'] ?? '')
          return new Response(JSON.stringify({ hard_limit_usd: 25 }), { status: 200 })
        }
        if (url.startsWith('https://newapi-auto.example.com/v1/dashboard/billing/usage?')) {
          return new Response(JSON.stringify({ total_usage: 500 }), { status: 200 })
        }
        return new Response('not found', { status: 404 })
      },
      2000,
    )
    expect(detectedNewApi?.spec).toEqual({ reader: 'new-api' })
    expect(detectedNewApi?.balance.total).toBe(20)
    expect(seenAuth[0]).toBe('Bearer sk-auto-newapi')

    // 2. Auto-detects Sub2API during library.test() and persists detectedBalanceSpec onto existing providers.
    const dir = await makeTempDir()
    const sub2Fetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }] }), {
          status: 200,
        })
      }
      if (url.endsWith('/chat/completions')) {
        return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
          status: 400,
        })
      }
      if (url === 'https://auto-sub2.example.com/v1/usage') {
        return new Response(JSON.stringify({ remaining: 31.25, unit: 'USD' }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }
    const lib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: sub2Fetch,
    })
    await lib.load()

    const pre = await lib.test({
      baseUrl: 'https://auto-sub2.example.com/v1',
      apiKey: 'sk-auto-sub2',
      balanceSpec: { reader: 'auto' },
    })
    expect(pre.outcome).toBe('ok')
    expect(pre.detectedBalanceSpec).toEqual({ reader: 'sub2api' })
    expect(pre.balance?.total).toBe(31.25)

    // Explicit balanceSpec: null opts out of auto-detection.
    const optedOut = await lib.test({
      baseUrl: 'https://auto-sub2.example.com/v1',
      apiKey: 'sk-auto-sub2',
      balanceSpec: null,
    })
    expect(optedOut.outcome).toBe('ok')
    expect(optedOut.detectedBalanceSpec).toBeUndefined()
    expect(optedOut.balance).toBeUndefined()

    // Existing unconfigured custom provider upgrades to sub2api on test().
    const legacy = await lib.create({
      name: 'Legacy Relay',
      endpoints: { chat: 'https://auto-sub2.example.com/v1' },
      apiKey: 'sk-auto-sub2',
      balanceSpec: null,
    })
    expect(legacy.balanceSpec).toBeNull()
    const retested = await lib.test({ providerId: legacy.id })
    expect(retested.detectedBalanceSpec).toEqual({ reader: 'sub2api' })
    expect(lib.get(legacy.id)?.balanceSpec).toEqual({ reader: 'sub2api' })
    expect(lib.get(legacy.id)?.balance?.total).toBe(31.25)
  })

  it('does not mark inference ok when /v1/models succeeds but all inference probes fail or time out', async () => {
    const dir = await makeTempDir()

    // Case 1: `/v1/models` returns 200, while every inference POST times out.
    const timeoutLib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://slow.example.com/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        const err = new Error('The operation was aborted due to timeout')
        err.name = 'TimeoutError'
        throw err
      },
    })
    await timeoutLib.load()

    const timeoutRes = await timeoutLib.test({
      baseUrl: 'https://slow.example.com',
      apiKey: 'sk-slow-key',
      authKind: 'bearer',
    })
    expect(timeoutRes.outcome).toBe('unreachable')
    expect(timeoutRes.errorKind).toBe('timeout')
    expect(timeoutRes.httpStatus).toBeNull()
    expect(timeoutRes.detectedEndpoints).toEqual({})
    expect(timeoutRes.models.map((m) => m.id)).toEqual(['gpt-5.4'])
    expect(timeoutRes.protocols?.anthropic?.status).toBe('error')
    expect(timeoutRes.protocols?.chat?.status).toBe('error')
    expect(timeoutRes.protocols?.chat?.httpStatus).toBeNull()
    expect(timeoutRes.protocols?.chat?.errorKind).toBe('timeout')
    expect(timeoutRes.protocols?.responses?.status).toBe('error')

    // Case 2: `/v1/models` returns 200, while every inference POST returns 502/404.
    const failingLib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://broken.example.com/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url === 'https://broken.example.com/v1/chat/completions') {
          return new Response('bad gateway', { status: 502 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await failingLib.load()

    const failingRes = await failingLib.test({
      baseUrl: 'https://broken.example.com',
      apiKey: 'sk-broken-key',
      authKind: 'bearer',
    })
    expect(failingRes.outcome).toBe('error')
    expect(failingRes.httpStatus).toBe(502)
    expect(failingRes.detectedEndpoints).toEqual({})
    expect(failingRes.models.map((m) => m.id)).toEqual(['gpt-5.4'])
    expect(failingRes.protocols?.chat?.status).toBe('error')
    expect(failingRes.protocols?.chat?.httpStatus).toBe(502)
    expect(failingRes.protocols?.chat?.error).toContain('bad gateway')
    expect(failingRes.protocols?.anthropic?.status).toBe('unsupported')
    expect(failingRes.protocols?.responses?.status).toBe('unsupported')

    // Case 3: `/v1/models` returns 200, all inference endpoints return 404 -> error (not ok or no_models_endpoint).
    const modelsOnlyLib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://models-only.example.com/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await modelsOnlyLib.load()

    const modelsOnlyRes = await modelsOnlyLib.test({
      baseUrl: 'https://models-only.example.com',
      apiKey: 'sk-models-only',
      authKind: 'bearer',
    })
    expect(modelsOnlyRes.outcome).toBe('error')
    expect(modelsOnlyRes.errorKind).toBe('invalid_address')
    expect(modelsOnlyRes.detectedEndpoints).toEqual({})
    expect(modelsOnlyRes.protocols?.chat?.status).toBe('unsupported')
    expect(modelsOnlyRes.protocols?.chat?.httpStatus).toBe(404)
  })

  it('classifies Chinese/localized unsupported-endpoint HTTP 400 responses as unsupported instead of ok', async () => {
    const dir = await makeTempDir()

    // Case 1: Chat returns Chinese disabled-endpoint 400 while Responses succeeds.
    const responsesOnlyLib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://responses-only.example.com/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url === 'https://responses-only.example.com/v1/chat/completions') {
          return new Response(
            JSON.stringify({
              error: {
                message: '本站已停用 /v1/chat/completions 接口，请改用 /v1/responses',
              },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url === 'https://responses-only.example.com/v1/responses') {
          return new Response(JSON.stringify({ error: { message: '缺少必需参数 input' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await responsesOnlyLib.load()

    const responsesOnlyRes = await responsesOnlyLib.test({
      baseUrl: 'https://responses-only.example.com',
      apiKey: 'sk-responses-only',
      authKind: 'bearer',
    })
    expect(responsesOnlyRes.outcome).toBe('ok')
    expect(responsesOnlyRes.protocols?.chat?.status).toBe('unsupported')
    expect(responsesOnlyRes.protocols?.chat?.httpStatus).toBe(400)
    expect(responsesOnlyRes.protocols?.chat?.error).toContain('已停用')
    expect(responsesOnlyRes.protocols?.responses?.status).toBe('ok')
    expect(responsesOnlyRes.detectedEndpoints).toEqual({
      responses: 'https://responses-only.example.com/v1',
    })

    // Case 2: Chat returns Chinese disabled-endpoint 400 while Responses returns 403 ->
    // must NOT falsely detect or save Chat as ok.
    const blockedLib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://blocked-responses.example.com/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url === 'https://blocked-responses.example.com/v1/chat/completions') {
          return new Response(
            JSON.stringify({
              error: {
                message: '本站已停用 /v1/chat/completions 接口，请改用 /v1/responses',
              },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url === 'https://blocked-responses.example.com/v1/responses') {
          return new Response(JSON.stringify({ error: { message: 'client rejected' } }), {
            status: 403,
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await blockedLib.load()

    const blockedRes = await blockedLib.test({
      baseUrl: 'https://blocked-responses.example.com',
      apiKey: 'sk-blocked',
      authKind: 'bearer',
    })
    expect(blockedRes.outcome).toBe('auth_error')
    expect(blockedRes.errorKind).toBe('auth_forbidden')
    expect(blockedRes.protocols?.chat?.status).toBe('unsupported')
    expect(blockedRes.protocols?.responses?.status).toBe('error')
    expect(blockedRes.protocols?.responses?.httpStatus).toBe(403)
    expect(blockedRes.detectedEndpoints).toEqual({})
  })

  it('preserves unverified models during multi-endpoint partial failures while pruning on complete catalogs (#6665)', async () => {
    const dir = await makeTempDir()
    let nowMs = 3_000_000
    let chatResponse: () => Promise<Response> = async () =>
      new Response(JSON.stringify({ data: [{ id: 'model-a', context_window: 128_000 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    let anthropicResponse: () => Promise<Response> = async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'model-b', context_window: 200_000 },
            { id: 'model-b-disabled', context_window: 200_000 },
          ],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      )

    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      now: () => nowMs,
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://chat.example.com/v1/models') return chatResponse()
        if (url === 'https://messages.example.com/v1/models?limit=1000') return anthropicResponse()
        return new Response('not found', { status: 404 })
      },
    })
    await library.load()

    const custom = await library.create({
      name: 'Split Endpoints',
      endpoints: {
        chat: 'https://chat.example.com/v1',
        anthropic: 'https://messages.example.com',
      },
      apiKey: 'sk-split-key',
      models: [
        {
          id: 'manual-only',
          contextWindow: 64_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })

    // 1. Initial complete sync discovers model-a (chat) and model-b (anthropic) as synced,
    //    while keeping custom manual-only usable without flagging missingUpstream.
    const initial = await library.refreshModels({ providerIds: [custom.id], force: true })
    expect(initial.updatedIds).toEqual([custom.id])
    const afterInitial = library.get(custom.id)!
    expect(afterInitial.models.find((m) => m.id === 'model-a')).toMatchObject({
      source: 'synced',
      enabled: true,
      contextWindow: 128_000,
    })
    expect(afterInitial.models.find((m) => m.id === 'model-b')).toMatchObject({
      source: 'synced',
      enabled: true,
      contextWindow: 200_000,
    })
    expect(afterInitial.models.find((m) => m.id === 'manual-only')?.missingUpstream).toBeUndefined()

    // Clear missingUpstream on manual-only and disable model-b-disabled to verify partial
    // failures preserve both enabled and disabled synced models without flagging custom models.
    await library.update(custom.id, {
      models: [
        ...afterInitial.models
          .filter((m) => m.id !== 'manual-only')
          .map((m) =>
            m.id === 'model-b-disabled' ? { ...m, enabled: false, userModified: true } : m,
          ),
        {
          id: 'manual-only',
          contextWindow: 64_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })

    // 2. Partial failure (anthropic times out): chat updates model-a and adds model-c, while
    //    model-b (synced) is kept with enabled: true and manual-only is NOT flagged missingUpstream.
    let changeEvents = 0
    library.onChange(() => {
      changeEvents++
    })
    chatResponse = async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'model-a', context_window: 256_000 },
            { id: 'model-c', context_window: 128_000 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    anthropicResponse = async () => {
      const err = new Error('The operation was aborted due to timeout')
      err.name = 'TimeoutError'
      throw err
    }

    nowMs += REMOTE_MODELS_FRESH_MS + 100
    const partialRefresh = await library.refreshModels({ providerIds: [custom.id] })
    expect(partialRefresh.updatedIds).toEqual([custom.id])
    expect(changeEvents).toBe(1)

    const afterPartial = library.get(custom.id)!
    expect(afterPartial.models.find((m) => m.id === 'model-a')?.contextWindow).toBe(256_000)
    expect(afterPartial.models.find((m) => m.id === 'model-c')).toMatchObject({
      source: 'synced',
      enabled: true,
    })
    expect(afterPartial.models.find((m) => m.id === 'model-b')).toMatchObject({
      source: 'synced',
      enabled: true,
      contextWindow: 200_000,
    })
    expect(afterPartial.models.find((m) => m.id === 'model-b-disabled')).toMatchObject({
      source: 'synced',
      enabled: false,
      userModified: true,
    })
    expect(afterPartial.models.find((m) => m.id === 'manual-only')?.missingUpstream).toBeUndefined()

    // 3. Repeated partial refresh with no additions/updates emits no spurious change event.
    changeEvents = 0
    const partialNoop = await library.refreshModels({ providerIds: [custom.id], force: true })
    expect(partialNoop.updatedIds).toEqual([])
    expect(changeEvents).toBe(0)

    // 4. HTTP 503 on second endpoint also marks discovery partial across syncModels() and test().
    anthropicResponse = async () => new Response('service unavailable', { status: 503 })
    chatResponse = async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'model-a', context_window: 256_000 },
            { id: 'model-c', context_window: 128_000 },
            { id: 'model-d', context_window: 64_000 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )

    const partialSync = await library.syncModels(custom.id)
    expect(partialSync.modelsComplete).toBe(false)
    expect(partialSync.added.map((m) => m.id)).toEqual(['model-d'])
    expect(partialSync.missing).toEqual([])
    expect(partialSync.unchanged).toEqual(['model-a', 'model-c'])
    expect(library.get(custom.id)?.models.find((m) => m.id === 'model-b')).toMatchObject({
      enabled: true,
    })
    expect(library.get(custom.id)?.models.find((m) => m.id === 'model-b')?.missingUpstream).toBe(
      undefined,
    )
    expect(
      library.get(custom.id)?.models.find((m) => m.id === 'manual-only')?.missingUpstream,
    ).toBeUndefined()

    const partialTest = await library.test({ providerId: custom.id })
    expect(partialTest.outcome).toBe('ok')
    expect(partialTest.modelsComplete).toBe(false)
    expect(library.get(custom.id)?.models.find((m) => m.id === 'model-b')).toMatchObject({
      source: 'synced',
      enabled: true,
    })
    expect(library.get(custom.id)?.models.find((m) => m.id === 'model-d')).toMatchObject({
      source: 'synced',
    })
    expect(
      library.get(custom.id)?.models.find((m) => m.id === 'manual-only')?.missingUpstream,
    ).toBeUndefined()

    // 5. Recovery: when both endpoints succeed and model-b is genuinely absent upstream, the
    //    complete catalog flags synced model-b while keeping custom manual-only usable.
    anthropicResponse = async () =>
      new Response(JSON.stringify({ data: [{ id: 'model-e', context_window: 200_000 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })

    const recovered = await library.refreshModels({ providerIds: [custom.id], force: true })
    expect(recovered.updatedIds).toEqual([custom.id])
    const afterRecovery = library.get(custom.id)!
    expect(afterRecovery.models.find((m) => m.id === 'model-b')?.missingUpstream).toBe(true)
    expect(afterRecovery.models.find((m) => m.id === 'model-e')?.source).toBe('synced')
    expect(
      afterRecovery.models.find((m) => m.id === 'manual-only')?.missingUpstream,
    ).toBeUndefined()
  })

  it('treats same-URL deduplication and no-models adjacent protocols as complete catalogs while guarding local fallback tests (#6665)', async () => {
    const dir = await makeTempDir()

    // Case 1: Same-URL deduplication across anthropic/chat/responses makes 1 GET and prunes
    //         removed synced models as a complete catalog.
    let sharedRequests = 0
    const sharedFetch: typeof fetch = async (input) => {
      sharedRequests++
      expect(String(input)).toBe('https://shared.example.com/v1/models')
      return new Response(JSON.stringify({ data: [{ id: 'kept-model' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const sharedProbe = await fetchProviderModels({
      endpoints: {
        anthropic: 'https://shared.example.com',
        chat: 'https://shared.example.com/v1',
        responses: 'https://shared.example.com/v1',
      },
      authKind: 'bearer',
      apiKey: 'sk-shared',
      fetch: sharedFetch,
    })
    expect(sharedProbe.outcome).toBe('ok')
    expect(sharedProbe.modelsComplete).toBe(true)
    expect(sharedRequests).toBe(1)

    // Case 2: Same URL refuses anthropic-version, which a shared list is not asked with first.
    const sameUrlRetryProbe = await fetchProviderModels({
      endpoints: {
        anthropic: 'https://header-strict.example.com',
        chat: 'https://header-strict.example.com/v1',
      },
      authKind: 'bearer',
      apiKey: 'sk-strict',
      fetch: async (_input, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        if (headers['anthropic-version']) {
          return new Response('forbidden header', { status: 403 })
        }
        return new Response(JSON.stringify({ data: [{ id: 'chat-ok-model' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    expect(sameUrlRetryProbe.outcome).toBe('ok')
    expect(sameUrlRetryProbe.modelsComplete).toBe(true)
    expect(sameUrlRetryProbe.models.map((m) => m.id)).toEqual(['chat-ok-model'])

    // Case 3: Adjacent protocol does not expose /models (404 / HTML) while chat returns 200 ->
    //         still a complete catalog so disappeared synced models are pruned.
    let geminiReturns404 = true
    const adjacentLib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://api.deepseek.com/anthropic/v1/models') {
          return new Response('<html>not found</html>', { status: 200 })
        }
        if (url === 'https://api.deepseek.com/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url === 'https://gemini.example.com/v1beta/models?pageSize=1000') {
          if (geminiReturns404) return new Response('not found', { status: 404 })
          return new Response('bad gateway', { status: 502 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await adjacentLib.load()

    const adjacent = await adjacentLib.create({
      name: 'Adjacent No Models',
      endpoints: {
        anthropic: 'https://api.deepseek.com/anthropic',
        chat: 'https://api.deepseek.com/v1',
        gemini: 'https://gemini.example.com/v1beta',
      },
      apiKey: 'sk-adjacent',
      models: [
        {
          id: 'deepseek-chat',
          contextWindow: 131_072,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'deepseek-obsolete',
          contextWindow: 131_072,
          price: null,
          enabled: true,
          source: 'synced',
        },
      ],
    })

    // First check: gemini returns 502 alongside anthropic non-JSON and chat 200 -> partial!
    geminiReturns404 = false
    const partialWithAdjacent = await adjacentLib.refreshModels({
      providerIds: [adjacent.id],
      force: true,
    })
    expect(partialWithAdjacent.updatedIds).toEqual([adjacent.id])
    expect(adjacentLib.get(adjacent.id)?.models.map((m) => m.id)).toEqual([
      'deepseek-chat',
      'deepseek-obsolete',
    ])

    // Second check: gemini returns 404 (noModelsEndpoint) and anthropic returns non-JSON
    // (noModelsEndpoint) while chat returns 200 -> complete, so deepseek-obsolete is flagged!
    geminiReturns404 = true
    const completeWithAdjacent = await adjacentLib.refreshModels({
      providerIds: [adjacent.id],
      force: true,
    })
    expect(completeWithAdjacent.updatedIds).toEqual([adjacent.id])
    expect(
      adjacentLib
        .get(adjacent.id)
        ?.models.filter((m) => m.missingUpstream)
        .map((m) => m.id),
    ).toEqual(['deepseek-obsolete'])

    // Case 4: Local gateway with no /v1/models endpoint succeeds on inference probe ->
    //         modelsComplete is false so existing local models are not marked missingUpstream.
    const localLib = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'http://127.0.0.1:4100/v1/models') {
          return new Response('not found', { status: 404 })
        }
        if (url === 'http://127.0.0.1:4100/v1/chat/completions') {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 400,
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await localLib.load()

    const local = await localLib.create({
      name: 'Local No Models',
      endpoints: { chat: 'http://127.0.0.1:4100/v1' },
      models: [
        {
          id: 'local-llama',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const localTest = await localLib.test({ providerId: local.id })
    expect(localTest.outcome).toBe('ok')
    expect(localTest.modelsComplete).toBe(false)
    expect(
      localLib.get(local.id)?.models.find((m) => m.id === 'local-llama')?.missingUpstream,
    ).toBeUndefined()
  })

  it('clears cached balance on API key and auth config changes without falling back to old key balance (#6664)', async () => {
    const dir = await makeTempDir()
    const keyWithBalance = 'sk-fake-key-a-balance-0001'
    const keyNoBalance = 'sk-fake-key-b-nobal-0002'
    const keyUnlimited = 'sk-fake-key-c-unlim-0003'
    const keySecondBalance = 'sk-fake-key-d-bal2-0004'

    const persistedKeys = new Map<string, string>()
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      const auth = headers['Authorization'] ?? headers['authorization'] ?? ''
      const xApiKey = headers['x-api-key'] ?? ''
      const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : xApiKey

      if (url === 'https://quota.example.com/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'shared-model' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === 'https://quota.example.com/v1/chat/completions') {
        return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === 'https://quota.example.com/v1/usage') {
        if (token === keyWithBalance) {
          return new Response(JSON.stringify({ remaining: 42.5, unit: 'USD' }), { status: 200 })
        }
        if (token === keyUnlimited) {
          return new Response(JSON.stringify({ unlimited: true, unit: 'USD' }), { status: 200 })
        }
        if (token === keySecondBalance) {
          return new Response(JSON.stringify({ remaining: 9.75, unit: 'USD' }), { status: 200 })
        }
        if (token === keyNoBalance) {
          return new Response('forbidden', { status: 403 })
        }
      }
      return new Response('not found', { status: 404 })
    }

    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async (id, key) => {
        if (key === null) persistedKeys.delete(id)
        else persistedKeys.set(id, key)
      },
      fetch: fakeFetch,
    })
    await library.load()

    const created = await library.create({
      name: 'Quota Relay',
      endpoints: { chat: 'https://quota.example.com/v1' },
      apiKey: keyWithBalance,
      balanceSpec: { reader: 'sub2api' },
    })

    // 1. Key A succeeds and records numeric balance.
    const testA = await library.test({ providerId: created.id })
    expect(testA.outcome).toBe('ok')
    expect(testA.balance?.total).toBe(42.5)
    expect(library.get(created.id)?.balance?.total).toBe(42.5)

    // 2. Replace Key A with Key B (chat works, balance endpoint returns 403):
    //    setKey clears the cached balance immediately and test() must not fall back to Key A.
    const afterSetKeyB = await library.setKey(created.id, keyNoBalance)
    expect(afterSetKeyB.balance).toBeNull()
    expect(library.get(created.id)?.balance).toBeNull()

    const testB = await library.test({ providerId: created.id })
    expect(testB.outcome).toBe('ok')
    expect(testB.balance).toBeUndefined()
    const afterTestB = library.get(created.id)!
    expect(afterTestB.balance?.total ?? null).toBeNull()
    expect(afterTestB.balance?.unlimited).toBeFalsy()
    expect(afterTestB.balance?.error).toContain('403')

    // 3. Switch to unlimited Key C, then replace with Key B: unlimited flag must not linger.
    await library.setKey(created.id, keyUnlimited)
    const testC = await library.test({ providerId: created.id })
    expect(testC.outcome).toBe('ok')
    expect(library.get(created.id)?.balance?.unlimited).toBe(true)

    const afterSetKeyB2 = await library.setKey(created.id, keyNoBalance)
    expect(afterSetKeyB2.balance).toBeNull()
    await library.test({ providerId: created.id })
    expect(library.get(created.id)?.balance?.unlimited).toBeFalsy()
    expect(library.get(created.id)?.balance?.total ?? null).toBeNull()

    // 4. Switch to Key D -> displays Key D's own balance.
    await library.setKey(created.id, keySecondBalance)
    expect(library.get(created.id)?.balance).toBeNull()
    await library.test({ providerId: created.id })
    expect(library.get(created.id)?.balance?.total).toBe(9.75)

    // 5. Updating non-auth metadata with identical endpoints/authKind/headers preserves balance,
    //    whereas changing headers or authKind clears the cached balance.
    const renamed = await library.update(created.id, {
      name: 'Quota Relay Renamed',
      endpoints: { chat: 'https://quota.example.com/v1' },
      authKind: 'bearer',
      headers: {},
    })
    expect(renamed.balance?.total).toBe(9.75)

    const headerChanged = await library.update(created.id, {
      headers: { 'X-Tenant': 'tenant-b' },
    })
    expect(headerChanged.balance).toBeNull()

    await library.refreshBalance(created.id)
    expect(library.get(created.id)?.balance?.total).toBe(9.75)

    const authKindChanged = await library.update(created.id, {
      authKind: 'x-api-key',
    })
    expect(authKindChanged.balance).toBeNull()

    await library.refreshBalance(created.id)
    expect(library.get(created.id)?.balance?.total).toBe(9.75)

    // 6. Reloading from disk and hydrating the initial key preserves persisted balance,
    //    while a subsequent key push via setSecretKeys clears stale balance.
    const reloaded = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: fakeFetch,
    })
    await reloaded.load()
    reloaded.setSecretKeys({ [created.id]: keySecondBalance })
    expect(reloaded.get(created.id)?.balance?.total).toBe(9.75)

    reloaded.setSecretKeys({ [created.id]: keyNoBalance })
    expect(reloaded.get(created.id)?.balance).toBeNull()
  })

  it('isolates in-flight /models refreshes by auth generation and drops stale commits (#6664)', async () => {
    const dir = await makeTempDir()
    let nowMs = 4_000_000
    const keyA = 'sk-fake-models-key-a-1001'
    const keyB = 'sk-fake-models-key-b-1002'
    const keyC = 'sk-fake-models-key-c-1003'

    type DeferredResponse = {
      auth: string
      scope: string
      resolve: (models: string[]) => void
    }
    const pending: DeferredResponse[] = []
    const seenRequests: { auth: string; scope: string }[] = []

    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      now: () => nowMs,
      fetch: async (input, init) => {
        expect(String(input)).toBe('https://models-gen.example.com/v1/models')
        const headers = (init?.headers ?? {}) as Record<string, string>
        const auth = headers['Authorization'] ?? ''
        const scope = headers['X-Auth-Scope'] ?? ''
        seenRequests.push({ auth, scope })
        return await new Promise<Response>((resolve) => {
          pending.push({
            auth,
            scope,
            resolve: (models) => {
              resolve(
                new Response(JSON.stringify({ data: models.map((id) => ({ id })) }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                }),
              )
            },
          })
        })
      },
    })
    await library.load()

    const provider = await library.create({
      name: 'Gen Relay',
      endpoints: { chat: 'https://models-gen.example.com/v1' },
      apiKey: keyA,
    })

    // 1. Same-generation concurrent refreshModels calls still deduplicate to a single request.
    const refreshA1 = library.refreshModels({ providerIds: [provider.id] })
    const refreshA2 = library.refreshModels({ providerIds: [provider.id] })
    expect(seenRequests).toHaveLength(1)
    expect(seenRequests[0]?.auth).toBe(`Bearer ${keyA}`)

    // 2. While Key A's request is still in flight, switching to Key B must NOT reuse Key A's
    //    in-flight promise when refreshing again.
    await library.setKey(provider.id, keyB)
    const refreshB = library.refreshModels({ providerIds: [provider.id] })
    expect(seenRequests).toHaveLength(2)
    expect(seenRequests[1]?.auth).toBe(`Bearer ${keyB}`)

    // Key B finishes first and writes Key B's catalog.
    pending[1]!.resolve(['model-b-1', 'model-b-2'])
    expect((await refreshB).updatedIds).toEqual([provider.id])
    expect(library.get(provider.id)?.models.map((m) => m.id)).toEqual(['model-b-1', 'model-b-2'])

    // Delayed Key A finishes afterwards: must be ignored and must not overwrite Key B's catalog.
    pending[0]!.resolve(['model-a-only'])
    expect((await refreshA1).updatedIds).toEqual([])
    expect((await refreshA2).updatedIds).toEqual([])
    expect(library.get(provider.id)?.models.map((m) => m.id)).toEqual(['model-b-1', 'model-b-2'])

    // 3. Delayed old request resolving AFTER setKey (before any new refresh starts) must neither
    //    overwrite models nor mark the cache fresh (so a non-forced refresh runs immediately).
    nowMs += REMOTE_MODELS_FRESH_MS + 100
    const refreshBStale = library.refreshModels({ providerIds: [provider.id] })
    expect(seenRequests).toHaveLength(3)
    expect(seenRequests[2]?.auth).toBe(`Bearer ${keyB}`)

    await library.setKey(provider.id, keyC)
    pending[2]!.resolve(['model-b-late'])
    expect((await refreshBStale).updatedIds).toEqual([])
    expect(library.get(provider.id)?.models.some((m) => m.id === 'model-b-late')).toBe(false)

    // Non-forced refresh immediately afterwards (without advancing clock) must fetch Key C.
    const refreshC = library.refreshModels({ providerIds: [provider.id] })
    expect(seenRequests).toHaveLength(4)
    expect(seenRequests[3]?.auth).toBe(`Bearer ${keyC}`)
    pending[3]!.resolve(['model-c-1'])
    expect((await refreshC).updatedIds).toEqual([provider.id])
    expect(library.get(provider.id)?.models.map((m) => m.id)).toEqual(['model-c-1'])

    // 4. Changing auth headers while a refresh is in flight also starts a new generation.
    nowMs += REMOTE_MODELS_FRESH_MS + 100
    const refreshScopeOld = library.refreshModels({ providerIds: [provider.id] })
    expect(seenRequests).toHaveLength(5)
    expect(seenRequests[4]?.scope).toBe('')

    await library.update(provider.id, { headers: { 'X-Auth-Scope': 'scope-b' } })
    const refreshScopeNew = library.refreshModels({ providerIds: [provider.id] })
    expect(seenRequests).toHaveLength(6)
    expect(seenRequests[5]?.scope).toBe('scope-b')

    pending[5]!.resolve(['model-scope-b'])
    expect((await refreshScopeNew).updatedIds).toEqual([provider.id])
    expect(library.get(provider.id)?.models.map((m) => m.id)).toEqual(['model-scope-b'])

    pending[4]!.resolve(['model-scope-old'])
    expect((await refreshScopeOld).updatedIds).toEqual([])
    expect(library.get(provider.id)?.models.map((m) => m.id)).toEqual(['model-scope-b'])
  })

  describe('balances refreshed when needed (#6346)', () => {
    async function balanceLibrary() {
      const dir = await makeTempDir()
      const clock = { now: 5_000_000 }
      const asked: string[] = []
      const answer: { status: number; remaining: number; gate: Promise<void> | null } = {
        status: 200,
        remaining: 10,
        gate: null,
      }
      const options = {
        userDataPath: dir,
        saveSecretKey: async () => {},
        now: () => clock.now,
        fetch: (async (input, init) => {
          const headers = (init?.headers ?? {}) as Record<string, string>
          asked.push(`${String(input)} ${headers['Authorization'] ?? ''}`)
          const { status, remaining, gate } = answer
          if (gate) await gate
          return new Response(JSON.stringify({ remaining, unit: 'USD' }), { status })
        }) as typeof fetch,
      }
      const library = new ProviderLibrary(options)
      await library.load()
      const add = (name: string, balanceSpec: { reader: string } | null = { reader: 'sub2api' }) =>
        library.create({
          name,
          endpoints: { chat: `https://${name}.example.com/v1` },
          apiKey: `sk-fake-balance-${name}`,
          balanceSpec,
        })
      return { library, options, clock, asked, answer, add }
    }

    it('asks each provider at most once in two minutes, unless the user asks', async () => {
      const { library, clock, asked, answer, add } = await balanceLibrary()
      const one = await add('one')
      const two = await add('two')

      // A turn on one provider, then a menu and the usage page, from any number of clients.
      await library.refreshBalances({ providerIds: [one.id] })
      await library.refreshBalances({ providerIds: [one.id, two.id] })
      await library.refreshBalances()
      expect(asked).toHaveLength(2)

      clock.now += BALANCE_FRESH_MS - 1
      await library.refreshBalances()
      expect(asked).toHaveLength(2)

      answer.remaining = 7
      expect((await library.refreshBalance(one.id))?.total).toBe(7)
      expect(asked).toHaveLength(3)

      clock.now += 1
      await library.refreshBalances()
      expect(asked).toHaveLength(4)
      expect(library.get(two.id)?.balance).toMatchObject({ total: 7, fetchedAt: clock.now })
    })

    it('shares one read between requests made at the same time', async () => {
      const { library, asked, answer, add } = await balanceLibrary()
      const one = await add('one')
      let open = (): void => {}
      answer.gate = new Promise((resolve) => (open = resolve))
      const reads = [
        library.refreshBalances(),
        library.refreshBalances({ providerIds: [one.id] }),
        library.refreshBalance(one.id),
        library.refreshBalance(one.id),
      ]
      open()
      const results = await Promise.all(reads)
      expect(asked).toHaveLength(1)
      expect(results[2]).toMatchObject({ total: 10 })
    })

    it('keeps the last amount and its time when a read fails, and waits before the next', async () => {
      const { library, options, clock, asked, answer, add } = await balanceLibrary()
      const one = await add('one')
      await library.refreshBalances()
      const readAt = clock.now

      answer.status = 500
      clock.now += BALANCE_FRESH_MS
      await library.refreshBalances()
      const kept = library.get(one.id)?.balance
      expect(kept).toMatchObject({ total: 10, fetchedAt: readAt })
      expect(kept?.error).toContain('500')
      await library.refreshBalances()
      expect(asked).toHaveLength(2)

      const reloaded = new ProviderLibrary(options)
      await reloaded.load()
      expect(reloaded.get(one.id)?.balance).toEqual(kept)

      answer.status = 200
      clock.now += BALANCE_FRESH_MS
      await library.refreshBalances()
      expect(library.get(one.id)?.balance).toMatchObject({
        total: 10,
        fetchedAt: clock.now,
        error: null,
      })
    })

    it('asks nothing for a provider without a balance query, a key, or that is local', async () => {
      const { library, asked, add } = await balanceLibrary()
      await add('off', null)
      const keyless = await add('keyless')
      await library.clearKey(keyless.id)
      await library.create({ name: 'local', endpoints: { chat: 'http://127.0.0.1:4100/v1' } })
      await library.refreshBalances()
      await library.refreshBalances({ providerIds: ['gone'] })
      expect(asked).toEqual([])
    })

    it('drops the balance of another key or address, a late one included, and reads at once', async () => {
      const { library, asked, answer, add } = await balanceLibrary()
      const one = await add('one')
      await library.refreshBalances()

      await library.setKey(one.id, 'sk-fake-balance-other')
      expect(library.get(one.id)?.balance).toBeNull()
      answer.status = 500
      await library.refreshBalances()
      expect(asked.at(-1)).toContain('Bearer sk-fake-balance-other')
      expect(library.get(one.id)?.balance?.total).toBeNull()

      let open = (): void => {}
      Object.assign(answer, { status: 200, gate: new Promise<void>((resolve) => (open = resolve)) })
      const late = library.refreshBalance(one.id)
      await library.update(one.id, { endpoints: { chat: 'https://moved.example.com/v1' } })
      open()
      expect(await late).toBeNull()
      expect(library.get(one.id)?.balance).toBeNull()
    })

    it('validates the providers a client names', () => {
      expect(validateProviderRefreshBalances(undefined)).toBeUndefined()
      expect(validateProviderRefreshBalances({ providerIds: ['one', 'one'] })).toEqual({
        providerIds: ['one'],
      })
      expect(() => validateProviderRefreshBalances({ providerIds: ['../bad'] })).toThrow()
      expect(() => validateProviderRefreshBalances({ providerIds: 'one' })).toThrow()
    })
  })

  it('drops stale in-flight test(), refreshBalance(), and syncModels() writes after key change (#6664)', async () => {
    const dir = await makeTempDir()
    const keyA = 'sk-fake-race-key-a-2001'
    const keyB = 'sk-fake-race-key-b-2002'
    let nowMs = 5_000_000

    const pendingBalances: Array<() => void> = []
    const pendingModels: Array<(models: string[]) => void> = []

    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      now: () => nowMs,
      fetch: async (input, init) => {
        const url = String(input)
        const headers = (init?.headers ?? {}) as Record<string, string>
        const auth = headers['Authorization'] ?? ''

        if (url === 'https://race.example.com/v1/usage') {
          if (auth === `Bearer ${keyA}`) {
            return await new Promise<Response>((resolve) => {
              pendingBalances.push(() => {
                resolve(
                  new Response(JSON.stringify({ remaining: 99, unit: 'USD' }), { status: 200 }),
                )
              })
            })
          }
          return new Response('forbidden', { status: 403 })
        }
        if (url === 'https://race.example.com/v1/models') {
          if (auth === `Bearer ${keyA}`) {
            return await new Promise<Response>((resolve) => {
              pendingModels.push((models) => {
                resolve(
                  new Response(JSON.stringify({ data: models.map((id) => ({ id })) }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  }),
                )
              })
            })
          }
          return new Response(JSON.stringify({ data: [{ id: 'key-b-model' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url === 'https://race.example.com/v1/chat/completions') {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await library.load()

    const provider = await library.create({
      name: 'Race Relay',
      endpoints: { chat: 'https://race.example.com/v1' },
      apiKey: keyA,
      balanceSpec: { reader: 'sub2api' },
    })

    // 1. In-flight refreshBalance for Key A resolves after setKey(Key B) -> must not restore Key A's balance.
    const balPromise = library.refreshBalance(provider.id)
    expect(pendingBalances).toHaveLength(1)
    await library.setKey(provider.id, keyB)
    pendingBalances[0]!()
    expect(await balPromise).toBeNull()
    expect(library.get(provider.id)?.balance).toBeNull()

    // 2. In-flight test() for Key A resolves after setKey(Key B) -> must not write Key A's
    //    balance, models, or freshness timestamp.
    await library.setKey(provider.id, keyA)
    const testPromise = library.test({ providerId: provider.id })
    expect(pendingModels).toHaveLength(1)
    // Release models probe, wait for balance probe to start, then swap keys mid-test.
    pendingModels[0]!(['stale-key-a-model'])
    await new Promise((r) => setTimeout(r, 10))
    expect(pendingBalances).toHaveLength(2)
    await library.setKey(provider.id, keyB)
    pendingBalances[1]!()
    await testPromise

    expect(library.get(provider.id)?.balance).toBeNull()
    expect(library.get(provider.id)?.models.some((m) => m.id === 'stale-key-a-model')).toBe(false)
    // Freshness timestamp was not stamped by stale Key A test, so non-forced refresh fetches Key B.
    const refreshAfterStaleTest = await library.refreshModels({ providerIds: [provider.id] })
    expect(refreshAfterStaleTest.updatedIds).toEqual([provider.id])
    expect(library.get(provider.id)?.models.map((m) => m.id)).toEqual(['key-b-model'])

    // 3. In-flight syncModels for Key A rejects cleanly and does not stamp freshness after setKey(Key B).
    await library.setKey(provider.id, keyA)
    nowMs += REMOTE_MODELS_FRESH_MS + 100
    const syncPromise = library.syncModels(provider.id)
    expect(pendingModels).toHaveLength(2)
    await library.setKey(provider.id, keyB)
    pendingModels[1]!(['stale-sync-model'])
    await expect(syncPromise).rejects.toThrow(/configuration changed/i)
    expect(library.get(provider.id)?.models.map((m) => m.id)).toEqual(['key-b-model'])
  })

  it('treats HTTP 200 non-catalog JSON as unverified while keeping valid empty catalogs complete (#6975)', async () => {
    const dir = await makeTempDir()
    let chatBody: unknown = { data: [{ id: 'model-a', context_window: 128_000 }] }
    let anthropicBody: unknown = {
      data: [
        { id: 'model-b', context_window: 200_000 },
        { id: 'model-b-disabled', context_window: 200_000 },
      ],
    }

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url === 'https://chat.example.com/v1/models') {
        return new Response(JSON.stringify(chatBody), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === 'https://messages.example.com/v1/models?limit=1000') {
        return new Response(JSON.stringify(anthropicBody), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('not found', { status: 404 })
    }

    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: fakeFetch,
    })
    await library.load()

    const custom = await library.create({
      name: 'Split Endpoints Non-Catalog',
      endpoints: {
        chat: 'https://chat.example.com/v1',
        anthropic: 'https://messages.example.com',
      },
      apiKey: 'sk-split-non-catalog',
      models: [
        {
          id: 'manual-only',
          contextWindow: 64_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })

    // 1. Initial complete sync discovers model-a (chat) and model-b / model-b-disabled (anthropic).
    await library.refreshModels({ providerIds: [custom.id], force: true })
    const afterInitial = library.get(custom.id)!
    await library.update(custom.id, {
      models: [
        ...afterInitial.models
          .filter((m) => m.id !== 'manual-only')
          .map((m) =>
            m.id === 'model-b-disabled' ? { ...m, enabled: false, userModified: true } : m,
          ),
        {
          id: 'manual-only',
          contextWindow: 64_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })

    // 2. Endpoint B returns HTTP 200 JSON that is not a model catalog while Endpoint A succeeds:
    //    catalog must be incomplete so model-b and its enabled state stay intact across refresh,
    //    sync, and connection tests.
    chatBody = {
      data: [
        { id: 'model-a', context_window: 256_000 },
        { id: 'model-c', context_window: 128_000 },
      ],
    }
    anthropicBody = { message: 'maintenance' }

    const directProbe = await fetchProviderModels({
      endpoints: {
        chat: 'https://chat.example.com/v1',
        anthropic: 'https://messages.example.com',
      },
      authKind: 'bearer',
      apiKey: 'sk-split-non-catalog',
      fetch: fakeFetch,
    })
    expect(directProbe.outcome).toBe('ok')
    expect(directProbe.modelsComplete).toBe(false)
    expect(directProbe.protocols?.anthropic?.status).toBe('error')
    expect(directProbe.protocols?.anthropic?.errorKind).toBe('error')

    const refreshed = await library.refreshModels({ providerIds: [custom.id], force: true })
    expect(refreshed.updatedIds).toEqual([custom.id])
    const afterRefresh = library.get(custom.id)!
    expect(afterRefresh.models.find((m) => m.id === 'model-a')?.contextWindow).toBe(256_000)
    expect(afterRefresh.models.find((m) => m.id === 'model-c')).toMatchObject({
      source: 'synced',
      enabled: true,
    })
    expect(afterRefresh.models.find((m) => m.id === 'model-b')).toMatchObject({
      source: 'synced',
      enabled: true,
    })
    expect(afterRefresh.models.find((m) => m.id === 'model-b-disabled')).toMatchObject({
      source: 'synced',
      enabled: false,
      userModified: true,
    })
    expect(afterRefresh.models.find((m) => m.id === 'manual-only')?.missingUpstream).toBeUndefined()

    const synced = await library.syncModels(custom.id)
    expect(synced.modelsComplete).toBe(false)
    expect(synced.missing).toEqual([])
    expect(library.get(custom.id)?.models.find((m) => m.id === 'model-b')?.missingUpstream).toBe(
      undefined,
    )

    const tested = await library.test({ providerId: custom.id })
    expect(tested.outcome).toBe('ok')
    expect(tested.modelsComplete).toBe(false)
    expect(library.get(custom.id)?.models.find((m) => m.id === 'model-b')).toMatchObject({
      source: 'synced',
      enabled: true,
    })

    // 3. Unrecognized HTTP 200 JSON shapes on a single endpoint fail cleanly as an error rather
    //    than an empty catalog or missing endpoint.
    for (const badBody of [
      { message: 'maintenance' },
      {},
      null,
      'ok',
      { data: null },
      { models: {} },
    ]) {
      const singleProbe = await fetchProviderModels({
        endpoints: { chat: 'https://bad-json.example.com/v1' },
        authKind: 'bearer',
        apiKey: 'sk-bad-json',
        fetch: async () =>
          new Response(JSON.stringify(badBody), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      })
      expect(singleProbe.outcome).toBe('error')
      expect(singleProbe.errorKind).toBe('error')
    }

    // 4. Valid empty catalogs (`{ data: [] }`, `{ models: [] }`, `[]`) still count as complete.
    for (const validEmpty of [{ data: [] }, { models: [] }, []]) {
      anthropicBody = validEmpty
      const completeProbe = await fetchProviderModels({
        endpoints: {
          chat: 'https://chat.example.com/v1',
          anthropic: 'https://messages.example.com',
        },
        authKind: 'bearer',
        apiKey: 'sk-split-non-catalog',
        fetch: fakeFetch,
      })
      expect(completeProbe.outcome).toBe('ok')
      expect(completeProbe.modelsComplete).toBe(true)
    }

    anthropicBody = { data: [] }
    await library.refreshModels({ providerIds: [custom.id], force: true })
    const afterCompleteEmpty = library.get(custom.id)!
    expect(afterCompleteEmpty.models.find((m) => m.id === 'model-b')?.missingUpstream).toBe(true)
    // The user took it out of the menu, which holds when the provider lists it again.
    expect(afterCompleteEmpty.models.find((m) => m.id === 'model-b-disabled')).toMatchObject({
      enabled: false,
      missingUpstream: true,
    })
    expect(
      afterCompleteEmpty.models.find((m) => m.id === 'manual-only')?.missingUpstream,
    ).toBeUndefined()
  })

  it('excludes gpt-image and other non-chat/image-generation models from protocol probes and prefers enabled models (#7295)', async () => {
    const nonChatIds = [
      'gpt-image-1',
      'gpt-image-1-mini',
      'gpt-image-1.5',
      'gpt-image-2.5-flare',
      'openai/gpt-image-1',
      'openai.gpt-image-1',
      'chatgpt-image-latest',
      'imagine-image',
      'grok-imagine-image',
      'imagine-video',
      'grok-imagine-video',
      'grok-2-image-1212',
      'image-gen-1',
      'gemini-2.0-flash-preview-image-generation',
      'gemini-2.5-flash-image',
      'imagen-3.0-generate-002',
      'veo-3.1-generate-preview',
      'gpt-4o-transcribe',
      'gpt-realtime-mini',
      'gpt-audio',
      'gpt-4o-audio-preview',
      'gpt-3.5-turbo-instruct',
    ]
    for (const id of nonChatIds) {
      expect(NON_CHAT_MODEL_RE.test(id), `expected ${id} to be excluded`).toBe(true)
    }

    const chatIds = [
      'gpt-6.3-astra',
      'gpt-5.4',
      'gpt-5.3-codex',
      'gpt-4-vision-preview',
      'chatgpt-4o-latest',
      'o3-mini',
      'claude-sonnet-4-6',
      'gemini-2.5-pro',
      'llama-3.3-70b-instruct',
      'qwen2.5-vl-72b-instruct',
      'databricks-inkling',
    ]
    for (const id of chatIds) {
      expect(NON_CHAT_MODEL_RE.test(id), `expected ${id} to remain probeable`).toBe(false)
    }

    const discovered = [
      { id: 'gpt-image-2.5-flare', contextWindow: null },
      { id: 'gpt-image-1.5', contextWindow: null },
      { id: 'grok-imagine-image', contextWindow: null },
      { id: 'gpt-4o-transcribe', contextWindow: null },
      { id: 'gpt-5.4', contextWindow: null },
      { id: 'gpt-6.3-astra', contextWindow: null },
      { id: 'claude-sonnet-4-6', contextWindow: null },
    ]
    expect(pickProbeModelForProtocol('responses', discovered)).toBe('gpt-5.4')
    expect(pickProbeModelForProtocol('chat', discovered)).toBe('gpt-5.4')
    expect(pickProbeModelForProtocol('anthropic', discovered)).toBe('claude-sonnet-4-6')

    // Enabled configured models take precedence over arbitrary `/v1/models` order while
    // respecting protocol affinity and still filtering out non-chat models even if enabled.
    expect(
      pickProbeModelsForProtocol('responses', discovered, {
        preferredModels: [
          { id: 'gpt-image-2.5-flare', enabled: true },
          { id: 'claude-sonnet-4-6', enabled: true },
          { id: 'gpt-6.3-astra', enabled: true },
          { id: 'gpt-5.4', enabled: false },
        ],
      }),
    ).toEqual(['gpt-6.3-astra', 'gpt-5.4', 'claude-sonnet-4-6'])

    // When only a Claude model is enabled, responses probing still prefers a GPT model over Claude.
    expect(
      pickProbeModelForProtocol('responses', discovered, {
        preferredModels: [{ id: 'claude-sonnet-4-6', enabled: true }],
      }),
    ).toBe('gpt-5.4')

    // Fall back to the catalog when every model is image-only so the probe still sends a valid id.
    expect(
      pickProbeModelForProtocol('responses', [{ id: 'gpt-image-1.5', contextWindow: null }]),
    ).toBe('gpt-image-1.5')

    // End-to-end Case 1: Gateway lists `gpt-image-*` ahead of text models and returns 503 for
    // image models on `/v1/responses`. Both single-address detection and existing provider tests
    // must succeed on `/v1/responses` so Codex stays on direct Responses (not protocol-bridge).
    const responsesProbeModels: string[] = []
    const dir = await makeTempDir()
    const gatewayLib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input, init) => {
        const url = String(input)
        if (url === 'https://cliproxy.example.com/v1/models') {
          return new Response(
            JSON.stringify({
              data: [
                { id: 'gpt-image-2.5-flare' },
                { id: 'gpt-image-1.5' },
                { id: 'imagine-image' },
                { id: 'gpt-5.4' },
                { id: 'gpt-6.3-astra' },
                { id: 'claude-sonnet-4-6' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        const parsed = init?.body ? (JSON.parse(String(init.body)) as { model?: string }) : {}
        if (url === 'https://cliproxy.example.com/v1/messages') {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 400,
          })
        }
        if (url === 'https://cliproxy.example.com/v1/chat/completions') {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 400,
          })
        }
        if (url === 'https://cliproxy.example.com/v1/responses') {
          if (parsed.model) responsesProbeModels.push(parsed.model)
          if (parsed.model?.includes('image')) {
            return new Response(
              JSON.stringify({
                error: {
                  message: `model ${parsed.model} is only supported on /v1/images/generations and /v1/images/edits`,
                },
              }),
              { status: 503 },
            )
          }
          return new Response(
            JSON.stringify({ error: { message: "Missing required parameter: 'input'." } }),
            { status: 400 },
          )
        }
        return new Response('not found', { status: 404 })
      },
    })
    await gatewayLib.load()

    const singleRes = await gatewayLib.test({
      baseUrl: 'https://cliproxy.example.com',
      apiKey: 'sk-cliproxy',
      authKind: 'bearer',
    })
    expect(singleRes.outcome).toBe('ok')
    expect(singleRes.protocols?.responses?.status).toBe('ok')
    expect(singleRes.detectedEndpoints?.responses).toBe('https://cliproxy.example.com/v1')
    expect(responsesProbeModels).toEqual(['gpt-5.4'])

    // Existing provider with `gpt-6.3-astra` enabled prefers it over `gpt-5.4` and keeps Codex direct.
    responsesProbeModels.length = 0
    const provider = await gatewayLib.create({
      name: 'CLIProxy Gateway',
      endpoints: {
        chat: 'https://cliproxy.example.com/v1',
        responses: 'https://cliproxy.example.com/v1',
      },
      apiKey: 'sk-cliproxy',
      models: [
        {
          id: 'gpt-6.3-astra',
          contextWindow: 400_000,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'gpt-image-2.5-flare',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'synced',
        },
      ],
    })
    const existingRes = await gatewayLib.test({ providerId: provider.id })
    expect(existingRes.outcome).toBe('ok')
    expect(existingRes.protocols?.chat?.status).toBe('ok')
    expect(existingRes.protocols?.responses?.status).toBe('ok')
    expect(responsesProbeModels).toEqual(['gpt-6.3-astra'])
    const storedProvider = gatewayLib.get(provider.id)!
    expect(resolveProviderRoute('codex', storedProvider)).toEqual({
      kind: 'direct',
      protocol: 'responses',
    })

    // End-to-end Case 2: Unrecognized specialized model returns a model-specific 503 on
    // `/v1/responses` -> probe retries the next candidate model and succeeds without downgrading.
    const retrySeen: string[] = []
    const retryLib = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async () => {},
      fetch: async (input, init) => {
        const url = String(input)
        if (url === 'https://retry-gw.example.com/v1/models') {
          return new Response(
            JSON.stringify({
              data: [{ id: 'gpt-canvas-2' }, { id: 'gpt-6.3-astra' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        const parsed = init?.body ? (JSON.parse(String(init.body)) as { model?: string }) : {}
        if (url === 'https://retry-gw.example.com/v1/responses') {
          if (parsed.model) retrySeen.push(parsed.model)
          if (parsed.model === 'gpt-canvas-2') {
            return new Response(
              JSON.stringify({
                error: {
                  message:
                    'model gpt-canvas-2 is only supported on /v1/images/generations and /v1/images/edits',
                },
              }),
              { status: 503 },
            )
          }
          return new Response(
            JSON.stringify({ error: { message: "Missing required parameter: 'input'." } }),
            { status: 400 },
          )
        }
        return new Response('not found', { status: 404 })
      },
    })
    await retryLib.load()

    const retryProvider = await retryLib.create({
      name: 'Retry Gateway',
      endpoints: {
        chat: 'https://retry-gw.example.com/v1',
        responses: 'https://retry-gw.example.com/v1',
      },
      apiKey: 'sk-retry',
    })
    const retryRes = await retryLib.test({ providerId: retryProvider.id })
    expect(retryRes.outcome).toBe('ok')
    expect(retryRes.protocols?.responses?.status).toBe('ok')
    expect(retrySeen).toEqual(['gpt-canvas-2', 'gpt-6.3-astra'])
    expect(resolveProviderRoute('codex', retryLib.get(retryProvider.id)!)).toEqual({
      kind: 'direct',
      protocol: 'responses',
    })

    // End-to-end Case 3: Generic 503 (server outage, not model-specific) must not retry repeatedly.
    let generic503Calls = 0
    const outageLib = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://outage.example.com/v1/models') {
          return new Response(
            JSON.stringify({
              data: [{ id: 'gpt-5.4' }, { id: 'gpt-6.3-astra' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url === 'https://outage.example.com/v1/responses') {
          generic503Calls += 1
          return new Response('Service Unavailable', { status: 503 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await outageLib.load()

    const outageProvider = await outageLib.create({
      name: 'Outage Gateway',
      endpoints: {
        chat: 'https://outage.example.com/v1',
        responses: 'https://outage.example.com/v1',
      },
      apiKey: 'sk-outage',
    })
    const outageRes = await outageLib.test({ providerId: outageProvider.id })
    expect(outageRes.protocols?.responses?.status).toBe('error')
    expect(outageRes.protocols?.responses?.httpStatus).toBe(503)
    expect(generic503Calls).toBe(1)
  })

  it('probes shared /v1/models protocols independently and preserves verified protocol status across sync and refresh (#7754)', async () => {
    const dir = await makeTempDir()
    let nowMs = 6_000_000
    let upstreamAvailable = true
    let upstreamModels = ['gpt-5.4']
    const modelsCalls: Array<{ url: string; anthropicVersion?: string }> = []

    const sharedLib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      now: () => nowMs,
      fetch: async (input, init) => {
        const url = String(input)
        const headers = (init?.headers ?? {}) as Record<string, string>
        if (!upstreamAvailable) {
          throw new Error('connect ECONNREFUSED 127.0.0.1:4312')
        }
        if (url === 'http://127.0.0.1:4312/v1/models') {
          modelsCalls.push({ url, anthropicVersion: headers['anthropic-version'] })
          return new Response(JSON.stringify({ data: upstreamModels.map((id) => ({ id })) }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url === 'http://127.0.0.1:4312/v1/chat/completions') {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url === 'http://127.0.0.1:4312/v1/messages') {
          return new Response('not found', { status: 404 })
        }
        if (url === 'http://127.0.0.1:4312/v1/responses') {
          return new Response('not found', { status: 404 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await sharedLib.load()

    const provider = await sharedLib.create({
      name: 'Chat Only Shared Gateway',
      endpoints: {
        anthropic: 'http://127.0.0.1:4312',
        chat: 'http://127.0.0.1:4312/v1',
        responses: 'http://127.0.0.1:4312/v1',
      },
      apiKey: 'sk-shared-chat-only',
      authKind: 'bearer',
    })

    // 1. Connection test probes each sharing protocol's inference endpoint instead of marking
    //    `anthropic` ok from the shared `/v1/models` 200 response.
    const tested = await sharedLib.test({ providerId: provider.id })
    expect(tested.outcome).toBe('ok')
    expect(tested.modelsComplete).toBe(true)
    expect(tested.protocols?.anthropic?.status).toBe('unsupported')
    expect(tested.protocols?.anthropic?.httpStatus).toBe(404)
    expect(tested.protocols?.chat?.status).toBe('ok')
    expect(tested.protocols?.responses?.status).toBe('unsupported')
    expect(tested.protocols?.responses?.httpStatus).toBe(404)
    expect(modelsCalls).toHaveLength(1)
    expect(modelsCalls[0]?.anthropicVersion).toBeUndefined()
    expect(resolveProviderRoute('claude-code', sharedLib.get(provider.id)!)).toEqual({
      kind: 'convert',
      agentProtocol: 'anthropic',
      upstreamProtocol: 'chat',
    })

    // 2. Direct `fetchProviderModels` on a shared `/v1/models` URL does not claim `anthropic: ok`.
    const directFetch = await fetchProviderModels({
      endpoints: provider.endpoints,
      authKind: 'bearer',
      apiKey: 'sk-shared-chat-only',
      fetch: async (input) => {
        if (String(input) === 'http://127.0.0.1:4312/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    expect(directFetch.outcome).toBe('ok')
    expect(directFetch.protocols?.anthropic?.status).not.toBe('ok')

    // 3. `syncModels` updates models without overwriting `anthropic: unsupported` back to `ok`.
    upstreamModels = ['gpt-5.4', 'gpt-5.5']
    const synced = await sharedLib.syncModels(provider.id)
    expect(synced.added.map((m) => m.id)).toEqual(['gpt-5.5'])
    const afterSync = sharedLib.get(provider.id)!
    expect(afterSync.status.state).toBe('connected')
    expect(afterSync.status.protocols?.anthropic?.status).toBe('unsupported')
    expect(afterSync.status.protocols?.chat?.status).toBe('ok')
    expect(afterSync.status.protocols?.responses?.status).toBe('unsupported')
    expect(resolveProviderRoute('claude-code', afterSync)).toEqual({
      kind: 'convert',
      agentProtocol: 'anthropic',
      upstreamProtocol: 'chat',
    })

    // 4. Local outage -> recovery through `refreshModels` also preserves verified protocol results.
    upstreamAvailable = false
    nowMs += LOCAL_MODELS_FRESH_MS + 100
    const outageRefresh = await sharedLib.refreshModels({ providerIds: [provider.id] })
    expect(outageRefresh.updatedIds).toEqual([provider.id])
    expect(sharedLib.get(provider.id)?.status.state).toBe('unreachable')
    expect(sharedLib.get(provider.id)?.status.protocols?.anthropic?.status).toBe('unsupported')

    upstreamAvailable = true
    upstreamModels = ['gpt-5.4', 'gpt-5.5', 'gpt-5.6']
    nowMs += LOCAL_MODELS_FRESH_MS + 100
    const recoveredRefresh = await sharedLib.refreshModels({ providerIds: [provider.id] })
    expect(recoveredRefresh.updatedIds).toEqual([provider.id])
    const afterRecover = sharedLib.get(provider.id)!
    expect(afterRecover.status.state).toBe('connected')
    expect(afterRecover.status.protocols?.anthropic?.status).toBe('unsupported')
    expect(afterRecover.status.protocols?.chat?.status).toBe('ok')
    expect(afterRecover.status.protocols?.responses?.status).toBe('unsupported')
    expect(resolveProviderRoute('claude-code', afterRecover)).toEqual({
      kind: 'convert',
      agentProtocol: 'anthropic',
      upstreamProtocol: 'chat',
    })

    // 5. Shared `/v1/models` returning 200 when all inference routes return 404 must fail as `error`
    //    (never `ok` or `no_models_endpoint`).
    const modelsOnlyLib = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async () => {},
      fetch: async (input) => {
        if (String(input) === 'https://models-only-multi.example.com/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await modelsOnlyLib.load()
    const modelsOnlyRes = await modelsOnlyLib.test({
      endpoints: {
        anthropic: 'https://models-only-multi.example.com',
        chat: 'https://models-only-multi.example.com/v1',
      },
      apiKey: 'sk-models-only',
      authKind: 'bearer',
    })
    expect(modelsOnlyRes.outcome).toBe('error')
    expect(modelsOnlyRes.errorKind).toBe('invalid_address')
    expect(modelsOnlyRes.models.map((m) => m.id)).toEqual(['gpt-5.4'])
    expect(modelsOnlyRes.protocols?.anthropic?.status).toBe('unsupported')
    expect(modelsOnlyRes.protocols?.chat?.status).toBe('unsupported')

    // 6. Split endpoints where `/anthropic/v1/models` returns HTML while `/anthropic/v1/messages`
    //    works: `syncModels` must not clobber verified `anthropic: ok` with `error`.
    const splitLib = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://api.deepseek.com/anthropic/v1/models') {
          return new Response('<html>not found</html>', { status: 200 })
        }
        if (url === 'https://api.deepseek.com/anthropic/v1/messages') {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 400,
          })
        }
        if (url === 'https://api.deepseek.com/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await splitLib.load()
    const splitProvider = await splitLib.create({
      name: 'DeepSeek Split',
      endpoints: {
        anthropic: 'https://api.deepseek.com/anthropic',
        chat: 'https://api.deepseek.com/v1',
      },
      apiKey: 'sk-ds-split',
    })
    const splitTest = await splitLib.test({ providerId: splitProvider.id })
    expect(splitTest.outcome).toBe('ok')
    expect(splitTest.protocols?.anthropic?.status).toBe('ok')
    expect(splitTest.protocols?.chat?.status).toBe('ok')

    await splitLib.syncModels(splitProvider.id)
    expect(splitLib.get(splitProvider.id)?.status.protocols?.anthropic?.status).toBe('ok')
    expect(splitLib.get(splitProvider.id)?.status.protocols?.chat?.status).toBe('ok')
  })

  it('does not short-circuit remaining protocols when first protocol returns 401 in connection test or sync (#7754)', async () => {
    const dir = await makeTempDir()

    // Case 1: Shared-base multi-protocol gateway returns 401 for Anthropic (`/v1/models` with
    // `anthropic-version` and `/v1/messages`) while Chat (`Authorization: Bearer`) and Gemini
    // (`x-goog-api-key`) succeed.
    const bearerLib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input, init) => {
        const url = String(input)
        const headers = (init?.headers ?? {}) as Record<string, string>
        if (url === 'https://bearer-gw.example.com/v1/models') {
          if (headers['anthropic-version']) {
            return new Response('anthropic auth rejected', { status: 401 })
          }
          if (headers.Authorization === 'Bearer sk-bearer-only') {
            return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }
          return new Response('unauthorized', { status: 401 })
        }
        if (url === 'https://bearer-gw.example.com/v1/messages') {
          return new Response('x-api-key required for anthropic', { status: 401 })
        }
        if (url === 'https://bearer-gw.example.com/v1/chat/completions') {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url === 'https://bearer-gw.example.com/v1/responses') {
          return new Response('not found', { status: 404 })
        }
        if (url === 'https://bearer-gw.example.com/v1beta/models?pageSize=1000') {
          if (headers['x-goog-api-key'] === 'sk-bearer-only') {
            return new Response(
              JSON.stringify({
                models: [
                  {
                    name: 'models/gemini-2.5-pro',
                    supportedGenerationMethods: ['generateContent'],
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          }
          return new Response('unauthorized', { status: 401 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await bearerLib.load()

    const bearerProvider = await bearerLib.create({
      name: 'Bearer Gateway',
      endpoints: {
        anthropic: 'https://bearer-gw.example.com',
        chat: 'https://bearer-gw.example.com/v1',
        responses: 'https://bearer-gw.example.com/v1',
        gemini: 'https://bearer-gw.example.com/v1beta',
      },
      apiKey: 'sk-bearer-only',
      authKind: 'bearer',
    })

    const bearerTest = await bearerLib.test({ providerId: bearerProvider.id })
    expect(bearerTest.outcome).toBe('ok')
    expect(bearerTest.errorKind).toBeNull()
    expect(bearerTest.modelsComplete).toBe(true)
    expect(bearerTest.models.map((m) => m.id)).toEqual(['gpt-5.4', 'gemini-2.5-pro'])
    expect(bearerTest.protocols?.anthropic?.status).toBe('error')
    expect(bearerTest.protocols?.anthropic?.httpStatus).toBe(401)
    expect(bearerTest.protocols?.chat?.status).toBe('ok')
    expect(bearerTest.protocols?.responses?.status).toBe('unsupported')
    expect(bearerTest.protocols?.gemini?.status).toBe('ok')
    expect(
      Object.values(bearerTest.protocols ?? {}).filter((p) => p.status === 'skipped').length,
    ).toBe(0)
    expect(resolveProviderRoute('claude-code', bearerLib.get(bearerProvider.id)!)).toEqual({
      kind: 'convert',
      agentProtocol: 'anthropic',
      upstreamProtocol: 'gemini',
    })

    // Syncing models when `anthropic` receives 401 on `/v1/models` still retries `chat` and keeps
    // verified protocol statuses intact.
    const bearerSync = await bearerLib.syncModels(bearerProvider.id)
    expect(bearerSync.modelsComplete).toBe(true)
    expect(bearerSync.upstreamCount).toBe(2)
    expect(bearerLib.get(bearerProvider.id)?.status.protocols?.anthropic?.status).toBe('error')
    expect(bearerLib.get(bearerProvider.id)?.status.protocols?.anthropic?.httpStatus).toBe(401)
    expect(bearerLib.get(bearerProvider.id)?.status.protocols?.chat?.status).toBe('ok')
    expect(bearerLib.get(bearerProvider.id)?.status.protocols?.gemini?.status).toBe('ok')

    // Case 2: Split-path gateway where `anthropic` `/anthropic/v1/models` returns 401 yet
    // `/anthropic/v1/messages` succeeds, AND another where `/anthropic/*` returns 401 everywhere
    // while `chat` succeeds.
    const anthropicFallbackLib = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://ant-fallback.example.com/anthropic/v1/models') {
          return new Response('unauthorized', { status: 401 })
        }
        if (url === 'https://ant-fallback.example.com/anthropic/v1/messages') {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 400,
          })
        }
        if (url === 'https://ant-fallback.example.com/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await anthropicFallbackLib.load()

    const fallbackRes = await anthropicFallbackLib.test({
      endpoints: {
        anthropic: 'https://ant-fallback.example.com/anthropic',
        chat: 'https://ant-fallback.example.com/v1',
      },
      apiKey: 'sk-ant-fallback',
      authKind: 'x-api-key',
    })
    expect(fallbackRes.outcome).toBe('ok')
    expect(fallbackRes.protocols?.anthropic?.status).toBe('ok')
    expect(fallbackRes.protocols?.chat?.status).toBe('ok')

    const splitPartial401Lib = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url.startsWith('https://split-401.example.com/anthropic/')) {
          return new Response('unauthorized', { status: 401 })
        }
        if (url === 'https://split-401.example.com/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await splitPartial401Lib.load()

    const splitPartial401Res = await splitPartial401Lib.test({
      endpoints: {
        anthropic: 'https://split-401.example.com/anthropic',
        chat: 'https://split-401.example.com/v1',
      },
      apiKey: 'sk-split-401',
      authKind: 'bearer',
    })
    expect(splitPartial401Res.outcome).toBe('ok')
    expect(splitPartial401Res.protocols?.anthropic?.status).toBe('error')
    expect(splitPartial401Res.protocols?.anthropic?.httpStatus).toBe(401)
    expect(splitPartial401Res.protocols?.chat?.status).toBe('ok')
    expect(splitPartial401Res.models.map((m) => m.id)).toEqual(['gpt-5.4'])

    // Case 3: `x-api-key` provider where Anthropic/Chat/Responses all return 401, while Gemini
    // (`x-goog-api-key`) succeeds without being skipped.
    const geminiOnlyLib = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async () => {},
      fetch: async (input, init) => {
        const url = String(input)
        const headers = (init?.headers ?? {}) as Record<string, string>
        if (
          url === 'https://goog-only.example.com/v1beta/models?pageSize=1000' &&
          headers['x-goog-api-key'] === 'sk-goog-key'
        ) {
          return new Response(
            JSON.stringify({
              models: [
                {
                  name: 'models/gemini-3-flash-preview',
                  supportedGenerationMethods: ['generateContent'],
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response('unauthorized', { status: 401 })
      },
    })
    await geminiOnlyLib.load()

    const geminiRes = await geminiOnlyLib.test({
      endpoints: {
        anthropic: 'https://goog-only.example.com',
        chat: 'https://goog-only.example.com/v1',
        responses: 'https://goog-only.example.com/v1',
        gemini: 'https://goog-only.example.com/v1beta',
      },
      apiKey: 'sk-goog-key',
      authKind: 'x-api-key',
    })
    expect(geminiRes.outcome).toBe('ok')
    expect(geminiRes.protocols?.anthropic?.status).toBe('error')
    expect(geminiRes.protocols?.anthropic?.httpStatus).toBe(401)
    expect(geminiRes.protocols?.chat?.status).toBe('error')
    expect(geminiRes.protocols?.responses?.status).toBe('error')
    expect(geminiRes.protocols?.gemini?.status).toBe('ok')
    expect(
      Object.values(geminiRes.protocols ?? {}).filter((p) => p.status === 'skipped').length,
    ).toBe(0)

    // Case 4: Single-address detection where both `/v1/models` and `/v1/messages` return 401
    // yet `/v1/chat/completions` succeeds must not short-circuit Chat as skipped.
    const singleBaseLib = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://chat-401-ant.example.com/v1/chat/completions') {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 400,
          })
        }
        if (
          url === 'https://chat-401-ant.example.com/v1/models' ||
          url === 'https://chat-401-ant.example.com/v1/messages'
        ) {
          return new Response('unauthorized', { status: 401 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await singleBaseLib.load()

    const singleBaseRes = await singleBaseLib.test({
      baseUrl: 'https://chat-401-ant.example.com',
      apiKey: 'sk-chat-only',
      authKind: 'bearer',
    })
    expect(singleBaseRes.outcome).toBe('ok')
    expect(singleBaseRes.protocols?.anthropic?.status).toBe('error')
    expect(singleBaseRes.protocols?.anthropic?.httpStatus).toBe(401)
    expect(singleBaseRes.protocols?.chat?.status).toBe('ok')
    expect(singleBaseRes.protocols?.responses?.status).toBe('unsupported')
    expect(singleBaseRes.detectedEndpoints).toEqual({
      chat: 'https://chat-401-ant.example.com/v1',
    })
  })

  it('rejects text/html SPA fallback responses across single-address, per-protocol, and minimal probes (#7915)', async () => {
    const spaHtml = '<!doctype html><html lang="en"><body><div id="root"></div></body></html>'

    // 1. Single-address detection with a wrong prefix on a SPA fallback gateway must reject all
    //    three protocols instead of reporting Connected.
    const spaLib = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async () => {},
      fetch: async () =>
        new Response(spaHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    })
    await spaLib.load()

    const singleWrong = await spaLib.test({
      baseUrl: 'https://spa.example.com/wrongpath',
      apiKey: 'sk-spa-test',
      authKind: 'bearer',
    })
    expect(singleWrong.outcome).not.toBe('ok')
    expect(singleWrong.errorKind).toBe('invalid_address')
    expect(singleWrong.detectedEndpoints).toEqual({})
    expect(singleWrong.protocols?.anthropic?.status).toBe('unsupported')
    expect(singleWrong.protocols?.anthropic?.errorKind).toBe('invalid_address')
    expect(singleWrong.protocols?.chat?.status).toBe('unsupported')
    expect(singleWrong.protocols?.chat?.errorKind).toBe('invalid_address')
    expect(singleWrong.protocols?.responses?.status).toBe('unsupported')
    expect(singleWrong.protocols?.responses?.errorKind).toBe('invalid_address')
    expect(singleWrong.message).toMatch(/HTML/i)

    // 2. Single-address partial SPA fallback: `/v1/messages` and `/v1/chat/completions` work
    //    while `/v1/responses` falls through to HTML SPA -> responses stays unsupported.
    const partialSpaLib = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async () => {},
      fetch: async (input) => {
        const url = String(input)
        if (url === 'https://partial-spa.example.com/v1/models') {
          return new Response(
            JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }, { id: 'gpt-5.4' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (
          url === 'https://partial-spa.example.com/v1/messages' ||
          url === 'https://partial-spa.example.com/v1/chat/completions'
        ) {
          return new Response(JSON.stringify({ error: { message: 'missing messages' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(spaHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      },
    })
    await partialSpaLib.load()

    const partialSpaRes = await partialSpaLib.test({
      baseUrl: 'https://partial-spa.example.com',
      apiKey: 'sk-partial-spa',
      authKind: 'bearer',
    })
    expect(partialSpaRes.outcome).toBe('ok')
    expect(partialSpaRes.detectedEndpoints).toEqual({
      anthropic: 'https://partial-spa.example.com',
      chat: 'https://partial-spa.example.com/v1',
    })
    expect(partialSpaRes.protocols?.responses?.status).toBe('unsupported')
    expect(partialSpaRes.protocols?.responses?.errorKind).toBe('invalid_address')

    // 3. Per-protocol & minimal_request probes reject HTML on 200 (header or body), 400, and 422,
    //    and saved provider test status stays `error` (never `connected`).
    const htmlVariants: Array<{
      name: string
      status: number
      headers?: Record<string, string>
      body: string
    }> = [
      {
        name: '200 text/html div shell',
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '<div id="root"></div>',
      },
      {
        name: '200 text/plain doctype',
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: '  <!DOCTYPE html><html><body>SPA</body></html>',
      },
      {
        name: '400 text/html bad request page',
        status: 400,
        headers: { 'content-type': 'text/html' },
        body: '<html><body>400 Bad Request</body></html>',
      },
      {
        name: '400 text/html with auth/quota words',
        status: 400,
        headers: { 'content-type': 'text/html' },
        body: '<html><body>unauthorized quota page</body></html>',
      },
      {
        name: '422 xhtml',
        status: 422,
        headers: { 'content-type': 'application/xhtml+xml' },
        body: '<html><body>bad route</body></html>',
      },
    ]

    for (const variant of htmlVariants) {
      const variantLib = new ProviderLibrary({
        userDataPath: await makeTempDir(),
        saveSecretKey: async () => {},
        fetch: async () =>
          new Response(variant.body, {
            status: variant.status,
            headers: variant.headers,
          }),
      })
      await variantLib.load()

      const saved = await variantLib.create({
        name: variant.name,
        endpoints: { responses: 'https://spa.example.com/wrong' },
        apiKey: 'sk-spa-variant',
      })

      const defaultRes = await variantLib.test({ providerId: saved.id })
      expect(defaultRes.outcome, variant.name).not.toBe('ok')
      expect(defaultRes.errorKind, variant.name).toBe('invalid_address')
      expect(defaultRes.protocols?.responses?.status, variant.name).toBe('unsupported')
      expect(defaultRes.protocols?.responses?.errorKind, variant.name).toBe('invalid_address')
      expect(variantLib.get(saved.id)?.status.state, variant.name).toBe('error')
      expect(variantLib.get(saved.id)?.status.errorKind, variant.name).toBe('invalid_address')

      const minimalRes = await variantLib.test({
        endpoints: { responses: 'https://spa.example.com/wrong' },
        apiKey: 'sk-spa-variant',
        probeMode: 'minimal_request',
      })
      expect(minimalRes.outcome, variant.name).toBe('error')
      expect(minimalRes.errorKind, variant.name).toBe('invalid_address')
      expect(minimalRes.protocols?.responses?.status, variant.name).toBe('unsupported')
      expect(minimalRes.protocols?.responses?.errorKind, variant.name).toBe('invalid_address')
    }

    // 4. HTML error pages for 502 and 401 keep their server/auth error classifications.
    const gwErrorLib = new ProviderLibrary({
      userDataPath: await makeTempDir(),
      saveSecretKey: async () => {},
      fetch: async (input) => {
        if (String(input).includes('auth401')) {
          return new Response('<html><body>401 Unauthorized</body></html>', {
            status: 401,
            headers: { 'content-type': 'text/html' },
          })
        }
        return new Response('<html><body>502 Bad Gateway</body></html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        })
      },
    })
    await gwErrorLib.load()

    const r502 = await gwErrorLib.test({
      endpoints: { responses: 'https://proxy502.example.com/v1' },
      apiKey: 'sk-502',
      probeMode: 'minimal_request',
    })
    expect(r502.outcome).toBe('error')
    expect(r502.errorKind).toBe('error')
    expect(r502.httpStatus).toBe(502)

    const r401Html = await gwErrorLib.test({
      endpoints: { responses: 'https://auth401.example.com/v1' },
      apiKey: 'sk-401',
      probeMode: 'minimal_request',
    })
    expect(r401Html.outcome).toBe('auth_error')
    expect(r401Html.errorKind).toBe('auth_invalid')
  })

  describe('a gateway that answers the probe with HTTP 500 (#9172)', () => {
    async function testGateway(chat: string, responses: string) {
      const server = createServer((req, res) => {
        const listing = req.url === '/v1/models'
        res.writeHead(listing ? 200 : 500, { 'content-type': 'application/json' })
        if (listing) res.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }))
        else if (req.url === '/v1/chat/completions') res.end(chat)
        else if (req.url === '/v1/responses') res.end(responses)
        else res.end(JSON.stringify({ error: { message: 'internal error' } }))
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      try {
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('no port')
        const lib = new ProviderLibrary({
          userDataPath: await makeTempDir(),
          saveSecretKey: async () => {},
        })
        await lib.load()
        return await lib.test({
          baseUrl: `http://127.0.0.1:${address.port}`,
          apiKey: 'test-key-9172',
          authKind: 'bearer',
        })
      } finally {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
    }
    const failure = JSON.stringify({ error: { message: 'internal error' } })

    it('takes "field messages is required" as a working chat endpoint', async () => {
      const result = await testGateway(
        '{"error":{"message":"field messages is required","type":"upstream_error","param":"","code":"invalid_request"}}',
        failure,
      )
      expect(result.outcome).toBe('ok')
      expect(result.protocols?.chat?.status).toBe('ok')
      expect(result.protocols?.responses?.status).toBe('error')
      expect(Object.keys(result.detectedEndpoints ?? {})).toEqual(['chat'])
    })

    it('takes "input is required" as a working responses endpoint', async () => {
      const result = await testGateway(
        failure,
        '{"error":{"message":"input is required","type":"upstream_error","param":"","code":"invalid_request"}}',
      )
      expect(result.outcome).toBe('ok')
      expect(result.protocols?.responses?.status).toBe('ok')
      expect(result.protocols?.chat?.status).toBe('error')
      expect(Object.keys(result.detectedEndpoints ?? {})).toEqual(['responses'])
    })

    it('still fails sign-in, balance and unreadable errors, and keeps the models it read', async () => {
      for (const body of [
        '{"error":{"message":"invalid token","code":"invalid_request"}}',
        '{"error":{"message":"insufficient balance","code":"invalid_request"}}',
        'field messages is required',
      ]) {
        const result = await testGateway(body, body)
        expect(result.outcome, body).toBe('error')
        expect(result.protocols?.chat?.status, body).toBe('error')
        expect(result.protocols?.responses?.status, body).toBe('error')
        expect(result.detectedEndpoints, body).toEqual({})
        expect(
          result.models.map((m) => m.id),
          body,
        ).toEqual(['gpt-5.4'])
      }
    })
  })

  it('strips trailing endpoint paths consistently for per-protocol endpoints across validation, probing, and persistence (#7915)', async () => {
    // 1. Validation normalizes pasted operation suffixes across create, update, and test inputs.
    const createdInput = validateProviderCreate({
      name: 'Pasted Suffixes',
      endpoints: {
        anthropic: 'https://gw.example.com/v1/messages/',
        chat: 'https://gw.example.com/v1/chat/completions/',
        responses: 'https://gw.example.com/v1/responses',
        gemini: 'https://gw.example.com/v1beta/models/gemini-2.5-pro:generateContent',
      },
    })
    expect(createdInput.endpoints).toEqual({
      anthropic: 'https://gw.example.com',
      chat: 'https://gw.example.com/v1',
      responses: 'https://gw.example.com/v1',
      gemini: 'https://gw.example.com/v1beta',
    })

    const updatedInput = validateProviderUpdate({
      providerId: 'pasted-suffixes',
      patch: {
        endpoints: {
          anthropic: 'https://api.siliconflow.cn/v1',
          responses: 'https://gw.example.com/responses?api-version=2025-01-01',
        },
      },
    })
    expect(updatedInput.patch.endpoints).toEqual({
      anthropic: 'https://api.siliconflow.cn/v1',
      responses: 'https://gw.example.com?api-version=2025-01-01',
    })

    const testInput = validateProviderTest({
      endpoints: {
        anthropic: 'https://gw.example.com/anthropic/messages',
        chat: 'https://gw.example.com/v1/models',
        responses: 'https://gw.example.com/responses',
      },
    })
    expect(testInput.endpoints).toEqual({
      anthropic: 'https://gw.example.com/anthropic',
      chat: 'https://gw.example.com/v1',
      responses: 'https://gw.example.com',
    })

    // 2. Direct probe URL helpers never double-append `/responses`, `/chat/completions`, `/messages`, or `/models`.
    expect(modelsEndpointUrl('https://gw.example.com/responses', 'responses')).toBe(
      'https://gw.example.com/v1/models',
    )
    expect(inferenceEndpointUrl('https://gw.example.com/responses', 'responses')).toBe(
      'https://gw.example.com/responses',
    )
    expect(modelsEndpointUrl('https://gw.example.com/v1/responses', 'responses')).toBe(
      'https://gw.example.com/v1/models',
    )
    expect(inferenceEndpointUrl('https://gw.example.com/v1/responses', 'responses')).toBe(
      'https://gw.example.com/v1/responses',
    )
    expect(inferenceEndpointUrl('https://gw.example.com/v1/chat/completions', 'chat')).toBe(
      'https://gw.example.com/v1/chat/completions',
    )
    expect(inferenceEndpointUrl('https://gw.example.com/v1/messages', 'anthropic')).toBe(
      'https://gw.example.com/v1/messages',
    )
    expect(modelsEndpointUrl('https://gw.example.com/v1beta/models', 'gemini')).toBe(
      'https://gw.example.com/v1beta/models?pageSize=1000',
    )

    // 3. New-API SPA scenario: `GET /v1/models` and `POST /v1/responses` work while unknown paths
    //    (including `POST /responses`) return `200 text/html`.
    const seenRequests: Array<{ method: string; url: string }> = []
    const dir = await makeTempDir()
    const newApiLib = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async (input, init) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        seenRequests.push({ method, url })
        if (method === 'GET' && url === 'https://newapi.example.com/v1/models') {
          return new Response(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (method === 'POST' && url === 'https://newapi.example.com/v1/responses') {
          return new Response(JSON.stringify({ error: { message: 'missing input' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('<!doctype html><html><body>New API SPA</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      },
    })
    await newApiLib.load()

    // Missing `/v1` (`https://newapi.example.com/responses`) strips `/responses` -> `https://newapi.example.com`,
    // never hits `/responses/v1/models` or `/responses/responses`, and verifies `POST /responses` which rejects HTML.
    const missingV1Provider = await newApiLib.create({
      name: 'New API Missing v1',
      endpoints: { responses: 'https://newapi.example.com/responses' },
      apiKey: 'sk-newapi',
    })
    expect(missingV1Provider.endpoints.responses).toBe('https://newapi.example.com')

    const missingV1Res = await newApiLib.test({ providerId: missingV1Provider.id })
    expect(seenRequests.some((r) => r.url.includes('/responses/'))).toBe(false)
    expect(seenRequests).toContainEqual({
      method: 'POST',
      url: 'https://newapi.example.com/responses',
    })
    expect(missingV1Res.outcome).toBe('error')
    expect(missingV1Res.errorKind).toBe('invalid_address')
    expect(missingV1Res.protocols?.responses?.status).toBe('unsupported')
    expect(newApiLib.get(missingV1Provider.id)?.status.state).toBe('error')

    // Full endpoint URL (`https://newapi.example.com/v1/responses`) normalizes to `/v1` and succeeds.
    const fullUrlProvider = await newApiLib.create({
      name: 'New API Full URL',
      endpoints: { responses: 'https://newapi.example.com/v1/responses' },
      apiKey: 'sk-newapi',
    })
    expect(fullUrlProvider.endpoints.responses).toBe('https://newapi.example.com/v1')
    const fullUrlRes = await newApiLib.test({ providerId: fullUrlProvider.id })
    expect(fullUrlRes.outcome).toBe('ok')
    expect(fullUrlRes.protocols?.responses?.status).toBe('ok')
    expect(newApiLib.get(fullUrlProvider.id)?.status.state).toBe('connected')

    // 4. Reloading legacy persisted providers.json heals stored trailing suffixes.
    const legacyDir = await makeTempDir()
    const stateDir = path.join(legacyDir, 'state')
    await mkdir(stateDir, { recursive: true })
    await writeFile(
      path.join(stateDir, 'providers.json'),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'legacy-suffix',
            name: 'Legacy Suffix',
            icon: 'custom',
            kind: 'custom',
            presetId: null,
            followPresetUpdates: false,
            endpoints: {
              anthropic: 'https://legacy.example.com/v1/messages',
              chat: 'https://legacy.example.com/v1/chat/completions',
              responses: 'https://legacy.example.com/v1/responses',
            },
            authKind: 'bearer',
            headers: {},
            currency: null,
            balanceSpec: null,
            balance: null,
            budget: null,
            status: { state: 'unknown', checkedAt: null, latencyMs: null, error: null },
            models: [],
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    )
    const healedLib = new ProviderLibrary({
      userDataPath: legacyDir,
      saveSecretKey: async () => {},
    })
    await healedLib.load()
    expect(healedLib.get('legacy-suffix')?.endpoints).toEqual({
      anthropic: 'https://legacy.example.com',
      chat: 'https://legacy.example.com/v1',
      responses: 'https://legacy.example.com/v1',
    })
  })

  it('tells a single provider at an address apart by its key (#9139)', async () => {
    const only = { id: 'relay', endpoints: { chat: 'https://relay.example.com/v1' } }
    const match = async (key: string | null, saved: string | null) =>
      (
        await matchExistingProvider(
          'https://relay.example.com/v1',
          key,
          [only],
          async () => saved,
          ['relay'],
        )
      )?.id
    expect(await match('fake-key-b', 'fake-key-a')).toBeUndefined()
    expect(await match('fake-key-a', 'fake-key-a')).toBe('relay')
    // Without a key on either side there is nothing to compare, so the address decides.
    expect(await match('fake-key-b', null)).toBe('relay')
    expect(await match(null, 'fake-key-a')).toBe('relay')
  })

  it('records a pick made while adding a provider or by a model sync (#9142)', async () => {
    const dir = await makeTempDir()
    const deps = { userDataPath: dir, saveSecretKey: async () => {} }
    const library = new ProviderLibrary(deps)
    await library.load()
    const model = (id: string, enabled: boolean): ProviderModel => ({
      id,
      contextWindow: null,
      price: null,
      enabled,
      source: 'custom',
    })
    const endpoints = { chat: 'http://127.0.0.1:4000/v1' }
    const create = (name: string, models: ProviderModel[], modelsPicked?: boolean) =>
      library.create(validateProviderCreate({ name, endpoints, models, modelsPicked }))

    const cleared = await create('Cleared', [model('a', false), model('b', false)], true)
    const untouched = await create('Untouched', [model('a', false), model('b', false)])
    expect(untouched.modelsPicked).toBeUndefined()
    expect(() => validateProviderCreate({ name: 'Bad', endpoints, modelsPicked: 'yes' })).toThrow()

    const synced = await create('Synced', [model('a', true), model('b', true), model('c', false)])
    const oneLeft = await library.applyModelSync({ providerId: synced.id, remove: ['a'] })
    expect(oneLeft.modelsPicked).toBeUndefined()
    const noneLeft = await library.applyModelSync({ providerId: synced.id, remove: ['b'] })
    expect(noneLeft.modelsPicked).toBe(true)
    // Nothing was ticked before, so the sync takes no choice away.
    const stillUntouched = await library.applyModelSync({
      providerId: untouched.id,
      remove: ['a'],
    })
    expect(stillUntouched.modelsPicked).toBeUndefined()

    const reloaded = new ProviderLibrary(deps)
    await reloaded.load()
    expect(reloaded.get(cleared.id)?.modelsPicked).toBe(true)
    expect(reloaded.get(synced.id)?.modelsPicked).toBe(true)
    expect(reloaded.get(untouched.id)?.modelsPicked).toBeUndefined()
  })

  it('remembers across restarts that the user ticked or unticked models (#6990)', async () => {
    const dir = await makeTempDir()
    const deps = {
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async () =>
        new Response(JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }), {
          status: 200,
        }),
    }
    const library = new ProviderLibrary(deps)
    await library.load()
    const model = (id: string, enabled: boolean): ProviderModel => ({
      id,
      contextWindow: null,
      price: null,
      enabled,
      source: 'custom',
    })
    const created = await library.create({
      name: 'Local',
      endpoints: { chat: 'http://127.0.0.1:4000/v1' },
      models: [model('a', true), model('b', true)],
    })
    expect(created.modelsPicked).toBeUndefined()
    const renamed = await library.update(created.id, {
      models: [{ ...model('a', true), name: 'A' }, model('b', true)],
    })
    expect(renamed.modelsPicked).toBeUndefined()

    const cleared = await library.update(created.id, {
      models: [model('a', false), model('b', false)],
    })
    expect(cleared.modelsPicked).toBe(true)

    const reloaded = new ProviderLibrary(deps)
    await reloaded.load()
    expect(reloaded.get(created.id)?.modelsPicked).toBe(true)

    // A model the gateway adds later does not undo the choice of none.
    await reloaded.refreshModels({ providerIds: [created.id], force: true })
    expect(reloaded.get(created.id)?.models.map((m) => [m.id, m.enabled])).toEqual([
      ['a', false],
      ['b', false],
      ['c', false],
    ])
  })

  it('writes nothing more once flushed, not even what was asked for meanwhile', async () => {
    const dir = await makeTempDir()
    const library = new ProviderLibrary({ userDataPath: dir, saveSecretKey: async () => {} })
    const slowWrite = (name: string) =>
      library['runSerializedWrite'](async () => {
        await new Promise((resolve) => setTimeout(resolve, 100))
        await mkdir(path.join(dir, 'state'), { recursive: true })
        await writeFile(path.join(dir, 'state', name), '')
      })

    const first = slowWrite('first')
    const removed = removeTempDirs()
    const second = slowWrite('second')
    await Promise.all([first, second, removed])
    await expect(access(dir)).rejects.toThrow('ENOENT')
  })

  it('refuses to overwrite providers.json after an unreadable start and logs the error', async () => {
    const dir = await makeTempDir()
    const file = path.join(dir, 'state', 'providers.json')
    const logs: string[] = []
    const make = () =>
      new ProviderLibrary({
        userDataPath: dir,
        saveSecretKey: async () => {},
        canUseDownloadService: () => false,
        readRetryMs: [],
        log: (level, message) => logs.push(`${level}: ${message}`),
      })

    try {
      const first = make()
      await first.load()
      await first.create({ name: 'One', endpoints: { chat: 'https://one.example.com/v1' } })
      await first.create({ name: 'Two', endpoints: { chat: 'https://two.example.com/v1' } })
      await first.flush()

      await chmod(file, 0o000)
      const second = make()
      await second.load()
      expect(second.list()).toEqual([])
      expect(second.listComplete).toBe(false)
      expect(second.isUnread).toBe(true)
      expect(logs.some((line) => /providers\.json/i.test(line))).toBe(true)
      expect(second.unreadable.notices()).toMatchObject([
        { kind: 'providers', entries: null, copy: file, untouched: true },
      ])

      await chmod(file, 0o600)
      await expect(
        second.create({ name: 'Three', endpoints: { chat: 'https://three.example.com/v1' } }),
      ).rejects.toThrow()
      await expect(
        second.syncUpsertStructure({
          kind: 'model_provider',
          id: 'synced-one',
          name: 'Synced',
          icon: 'custom',
          providerKind: 'custom',
          presetId: null,
          followPresetUpdates: false,
          endpoints: { chat: 'https://synced.example.com/v1' },
          authKind: 'bearer',
          headers: {},
          currency: null,
          budget: null,
          models: [],
          needsCredentials: false,
        }),
      ).rejects.toThrow()
      await expect(second.syncRemoveStructure('synced-one')).rejects.toThrow()
      await second.flush()

      const saved = JSON.parse(await readFile(file, 'utf8')) as { providers: { name: string }[] }
      expect(saved.providers.map((p) => p.name)).toEqual(['One', 'Two'])

      // Reloading once readable restores the list and allows writes again.
      await second.load()
      expect(second.isUnread).toBe(false)
      expect(second.unreadable.notices()).toEqual([])
      expect(second.list().map((p) => p.name)).toEqual(['One', 'Two'])
    } finally {
      await chmod(file, 0o600).catch(() => {})
    }
  })

  it('backs up corrupt providers.json and allows saving anew, or stays read-only if backup fails', async () => {
    const dir = await makeTempDir()
    const stateDir = path.join(dir, 'state')
    const file = path.join(stateDir, 'providers.json')
    const brokenContent = '{"version":1,"providers":[{"id":"half'
    await mkdir(stateDir, { recursive: true })
    await writeFile(file, brokenContent)

    const logs: string[] = []
    const make = () =>
      new ProviderLibrary({
        userDataPath: dir,
        saveSecretKey: async () => {},
        canUseDownloadService: () => false,
        readRetryMs: [],
        log: (level, message) => logs.push(`${level}: ${message}`),
      })

    const library = make()
    await library.load()

    expect(library.list()).toEqual([])
    expect(library.listComplete).toBe(false)
    expect(library.isUnread).toBe(false)
    expect(logs.some((line) => /providers\.json/i.test(line))).toBe(true)

    const copies = (await readdir(stateDir)).filter((name) =>
      name.startsWith('providers.json.corrupt-'),
    )
    expect(copies).toHaveLength(1)
    expect(await readFile(path.join(stateDir, copies[0]!), 'utf8')).toBe(brokenContent)
    expect(library.unreadable.notices()).toEqual([
      {
        id: copies[0],
        kind: 'providers',
        entries: null,
        copy: path.join(stateDir, copies[0]!),
      },
    ])

    // Can create and persist a new provider while keeping listComplete false.
    const created = await library.create({
      name: 'Replacement',
      endpoints: { chat: 'https://new.example.com/v1' },
    })
    await library.flush()

    // Restart keeps the newly created provider, keeps the single backup, and adds no second backup.
    const reloaded = make()
    await reloaded.load()
    expect(reloaded.list().map((p) => p.id)).toEqual([created.id])
    expect(reloaded.listComplete).toBe(false)
    const copiesAfter = (await readdir(stateDir)).filter((name) =>
      name.startsWith('providers.json.corrupt-'),
    )
    expect(copiesAfter).toEqual(copies)
    expect(await readFile(path.join(stateDir, copiesAfter[0]!), 'utf8')).toBe(brokenContent)

    // When the backup cannot be created, stay read-only and leave the original bytes untouched.
    const lockedDir = await makeTempDir()
    const lockedState = path.join(lockedDir, 'state')
    const lockedFile = path.join(lockedState, 'providers.json')
    await mkdir(lockedState, { recursive: true })
    await writeFile(lockedFile, brokenContent)
    try {
      await chmod(lockedState, 0o500)
      const stuck = new ProviderLibrary({
        userDataPath: lockedDir,
        saveSecretKey: async () => {},
        canUseDownloadService: () => false,
        readRetryMs: [],
        log: (level, message) => logs.push(`${level}: ${message}`),
      })
      await stuck.load()
      expect(stuck.isUnread).toBe(true)
      expect(stuck.listComplete).toBe(false)
      expect(stuck.unreadable.notices()).toMatchObject([
        { kind: 'providers', entries: null, copy: lockedFile, untouched: true },
      ])
      await expect(
        stuck.create({ name: 'Blocked', endpoints: { chat: 'https://blocked.example.com/v1' } }),
      ).rejects.toThrow()
      expect(await readFile(lockedFile, 'utf8')).toBe(brokenContent)
    } finally {
      await chmod(lockedState, 0o700).catch(() => {})
    }
  })

  it('leaves a newer-version providers.json untouched without making a corrupt copy', async () => {
    const dir = await makeTempDir()
    const stateDir = path.join(dir, 'state')
    const file = path.join(stateDir, 'providers.json')
    const newerContent = JSON.stringify({ version: 99, providers: [] })
    await mkdir(stateDir, { recursive: true })
    await writeFile(file, newerContent)

    const logs: string[] = []
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      canUseDownloadService: () => false,
      readRetryMs: [],
      log: (level, message) => logs.push(`${level}: ${message}`),
    })
    await library.load()

    expect(library.isUnread).toBe(true)
    expect(library.listComplete).toBe(false)
    expect(logs.some((line) => /newer/i.test(line))).toBe(true)
    expect(
      (await readdir(stateDir)).filter((name) => name.startsWith('providers.json.corrupt-')),
    ).toEqual([])
    expect(library.unreadable.notices()).toMatchObject([
      { kind: 'providers', entries: null, copy: file, untouched: true },
    ])
    await expect(
      library.create({ name: 'Blocked', endpoints: { chat: 'https://new.example.com/v1' } }),
    ).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe(newerContent)
  })

  it('fills a default currency for legacy stored model prices missing price.currency', async () => {
    const dir = await makeTempDir()
    const stateDir = path.join(dir, 'state')
    const file = path.join(stateDir, 'providers.json')
    await mkdir(stateDir, { recursive: true })
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'legacy-relay',
            name: 'Legacy Relay',
            icon: 'custom',
            kind: 'custom',
            presetId: null,
            followPresetUpdates: false,
            endpoints: { chat: 'https://legacy.example.com/v1' },
            authKind: 'bearer',
            headers: {},
            currency: null,
            balanceSpec: null,
            balance: null,
            budget: null,
            status: { state: 'unknown', checkedAt: null, latencyMs: null, error: null },
            models: [
              {
                id: 'model-legacy-price',
                contextWindow: 128000,
                price: { input: 2.5, output: 10 },
                enabled: true,
                source: 'custom',
              },
              {
                id: 'model-edited',
                contextWindow: 128000,
                price: null,
                enabled: true,
                source: 'custom',
              },
            ],
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    )

    const library = new ProviderLibrary({ userDataPath: dir, saveSecretKey: async () => {} })
    await library.load()

    const loaded = library.get('legacy-relay')!
    expect(loaded.models[0]?.price).toEqual({ currency: 'USD', input: 2.5, output: 10 })

    const updatedModels = loaded.models.map((m) =>
      m.id === 'model-edited'
        ? { ...m, reasoning: true, reasoningLevels: ['low', 'high'] as const }
        : m,
    )
    const validated = validateProviderUpdate({
      providerId: 'legacy-relay',
      patch: { models: updatedModels },
    })
    const saved = await library.update(validated.providerId, validated.patch)
    expect(saved.models.find((m) => m.id === 'model-edited')?.reasoningLevels).toEqual([
      'low',
      'high',
    ])

    // Synced legacy models missing price.currency also receive the provider/default currency.
    const synced = await library.syncUpsertStructure({
      kind: 'model_provider',
      id: 'synced-legacy',
      name: 'Synced Legacy',
      icon: 'custom',
      providerKind: 'custom',
      presetId: null,
      followPresetUpdates: false,
      endpoints: { chat: 'https://synced-legacy.example.com/v1' },
      authKind: 'bearer',
      headers: {},
      currency: 'CNY',
      budget: null,
      models: [
        {
          id: 'model-cny',
          contextWindow: 64000,
          price: { input: 1, output: 4 } as never,
          enabled: true,
          source: 'custom',
        },
      ],
      needsCredentials: false,
    })
    expect(synced.status).toBe('created')
    expect(library.get('synced-legacy')?.models[0]?.price).toEqual({
      currency: 'CNY',
      input: 1,
      output: 4,
    })
  })

  it('leaves in-memory provider state unchanged when disk persistence fails during test(), refreshBalance(), syncModels(), and refreshModels()', async () => {
    const dir = await makeTempDir()
    let nowMs = 2_000_000
    const fakeFetch: typeof fetch = async (url) => {
      const target = String(url)
      if (target.endsWith('/user/balance')) {
        return new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [{ currency: 'USD', total_balance: '42.00' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (target.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fresh-model' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          choices: [{ message: { role: 'assistant', content: 'ok' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const library = new ProviderLibrary({
      userDataPath: dir,
      now: () => nowMs,
      fetch: fakeFetch,
      saveSecretKey: async () => {},
    })
    await library.load()

    const created = await library.create({
      name: 'Atomic Provider',
      endpoints: { chat: 'https://api.example.com/v1' },
      apiKey: 'sk-atomic-test-key-0001',
      balanceSpec: { reader: 'deepseek', url: 'https://api.example.com/user/balance' },
      models: [
        {
          id: 'stale-model',
          contextWindow: 128000,
          price: null,
          enabled: true,
          source: 'synced',
        },
      ],
    })

    const providersFile = path.join(dir, 'state', 'providers.json')
    const diskBefore = await readFile(providersFile, 'utf8')
    const snapshotBefore = structuredClone(library.get(created.id)!)

    let changeEvents = 0
    library.onChange(() => {
      changeEvents++
    })

    // Force writeAtomicJson to fail by replacing providers.json with a directory.
    await rm(providersFile)
    await mkdir(providersFile)
    try {
      nowMs += 5_000
      await expect(library.test({ providerId: created.id })).rejects.toThrow()
      expect(library.get(created.id)).toEqual(snapshotBefore)
      expect(changeEvents).toBe(0)

      nowMs += 5_000
      await expect(library.refreshBalance(created.id)).rejects.toThrow()
      expect(library.get(created.id)).toEqual(snapshotBefore)
      expect(changeEvents).toBe(0)

      nowMs += 5_000
      await expect(library.syncModels(created.id)).rejects.toThrow()
      expect(library.get(created.id)).toEqual(snapshotBefore)
      expect(changeEvents).toBe(0)

      nowMs += 5_000
      const refreshed = await library.refreshModels({ providerIds: [created.id], force: true })
      expect(refreshed.updatedIds).toEqual([])
      expect(refreshed.failedIds).toEqual([created.id])
      expect(library.get(created.id)).toEqual(snapshotBefore)
      expect(changeEvents).toBe(0)
    } finally {
      await rm(providersFile, { recursive: true, force: true })
      await writeFile(providersFile, diskBefore, 'utf8')
    }

    // Once disk writes recover, memory still matches disk and subsequent writes succeed cleanly.
    const reloaded = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
    })
    await reloaded.load()
    expect(reloaded.get(created.id)?.status).toEqual(snapshotBefore.status)
    expect(reloaded.get(created.id)?.balance).toEqual(snapshotBefore.balance)
    expect(reloaded.get(created.id)?.models).toEqual(snapshotBefore.models)
  })

  it('rejects test(), refreshBalance(), and syncModels() at entry when ProviderLibrary is read-only', async () => {
    const dir = await makeTempDir()
    const stateDir = path.join(dir, 'state')
    const file = path.join(stateDir, 'providers.json')
    await mkdir(stateDir, { recursive: true })
    // One valid provider + one corrupt entry in a read-only directory puts the library in read-only
    // mode while still keeping the valid provider loaded in memory.
    const originalContent = JSON.stringify({
      version: 1,
      providers: [
        {
          id: 'ro-provider',
          name: 'ReadOnly Provider',
          icon: 'custom',
          kind: 'custom',
          presetId: null,
          followPresetUpdates: false,
          endpoints: { chat: 'https://ro.example.com/v1' },
          authKind: 'bearer',
          headers: {},
          currency: 'USD',
          balanceSpec: { reader: 'deepseek', url: 'https://ro.example.com/user/balance' },
          balance: null,
          budget: null,
          status: { state: 'unknown', checkedAt: null, latencyMs: null, error: null },
          models: [
            {
              id: 'existing-model',
              contextWindow: 128000,
              price: null,
              enabled: true,
              source: 'synced',
            },
          ],
          createdAt: 1,
          updatedAt: 1,
        },
        { invalid: true },
      ],
    })
    await writeFile(file, originalContent)

    let fetchCalls = 0
    const countingFetch: typeof fetch = async () => {
      fetchCalls++
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }

    try {
      await chmod(stateDir, 0o500)
      const library = new ProviderLibrary({
        userDataPath: dir,
        fetch: countingFetch,
        saveSecretKey: async () => {},
        canUseDownloadService: () => false,
        readRetryMs: [],
      })
      await library.load()
      expect(library.isUnread).toBe(true)
      const before = structuredClone(library.get('ro-provider')!)
      expect(before).toBeDefined()

      await expect(library.test({ providerId: 'ro-provider' })).rejects.toThrow()
      await expect(library.refreshBalance('ro-provider')).rejects.toThrow()
      await expect(library.syncModels('ro-provider')).rejects.toThrow()
      expect(fetchCalls).toBe(0)
      expect(library.get('ro-provider')).toEqual(before)
      expect(await readFile(file, 'utf8')).toBe(originalContent)
    } finally {
      await chmod(stateDir, 0o700).catch(() => {})
    }

    // Newer-version read-only store also rejects at entry with the read-only error rather than not_found.
    const newerDir = await makeTempDir()
    const newerState = path.join(newerDir, 'state')
    await mkdir(newerState, { recursive: true })
    await writeFile(
      path.join(newerState, 'providers.json'),
      JSON.stringify({ version: 99, providers: [] }),
    )
    const newerLib = new ProviderLibrary({
      userDataPath: newerDir,
      fetch: countingFetch,
      saveSecretKey: async () => {},
      canUseDownloadService: () => false,
      readRetryMs: [],
    })
    await newerLib.load()
    expect(newerLib.isUnread).toBe(true)
    await expect(newerLib.test({ providerId: 'any' })).rejects.toThrow(/newer/i)
    await expect(newerLib.refreshBalance('any')).rejects.toThrow(/newer/i)
    await expect(newerLib.syncModels('any')).rejects.toThrow(/newer/i)
    expect(fetchCalls).toBe(0)
  })

  it('aligns non-ASCII and space-containing custom gateway model IDs across refreshModels, RPC validation, and session provider launch (#12884)', async () => {
    const cjkSpacedId = '前缀 名称/tier/claude-sonnet-4-6'
    const asciiSpacedId = 'My Gateway/claude opus 4.6'
    const controlId = 'bad\x01model'
    const newlineId = 'bad\nmodel'
    const tabId = 'bad\tmodel'
    const nulId = 'bad\0model'

    expect(isValidModelId(cjkSpacedId)).toBe(true)
    expect(isValidModelId(asciiSpacedId)).toBe(true)
    expect(validateModelId(`  ${cjkSpacedId}  `)).toBe(cjkSpacedId)
    for (const invalid of [controlId, newlineId, tabId, nulId, '   ', 'a'.repeat(257)]) {
      expect(isValidModelId(invalid)).toBe(false)
      expect(() => validateModelId(invalid)).toThrow('Invalid model identifier')
    }

    const dir = await makeTempDir()
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: cjkSpacedId },
              { id: asciiSpacedId },
              { id: controlId },
              { id: newlineId },
              { id: tabId },
              { id: nulId },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })
    await library.load()

    const createdInput = validateProviderCreate({
      name: 'Custom CJK Gateway',
      endpoints: { anthropic: 'https://gateway.example.com' },
      authKind: 'bearer',
      apiKey: 'sk-gateway-key',
      models: [
        {
          id: cjkSpacedId,
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const created = await library.create(createdInput)

    // refreshModels keeps non-ASCII and space-containing IDs while filtering out control chars/NULs.
    await library.refreshModels({ providerIds: [created.id], force: true })
    const refreshed = library.get(created.id)!
    expect(refreshed.models.map((m) => m.id)).toEqual([cjkSpacedId, asciiSpacedId])

    // RPC validators consistently accept non-ASCII/space model IDs and reject control chars/NULs.
    expect(
      validateProviderTest({
        providerId: created.id,
        modelId: cjkSpacedId,
      }).modelId,
    ).toBe(cjkSpacedId)
    expect(
      validateProviderSyncApply({
        providerId: created.id,
        remove: [asciiSpacedId],
      }).remove,
    ).toEqual([asciiSpacedId])
    expect(
      validateOptionalSessionProvider({
        providerId: created.id,
        model: cjkSpacedId,
        protocol: 'anthropic',
      }),
    ).toEqual({
      providerId: created.id,
      model: cjkSpacedId,
      protocol: 'anthropic',
    })
    for (const invalid of [controlId, newlineId, tabId, nulId]) {
      expect(() =>
        validateProviderUpdate({
          providerId: created.id,
          patch: {
            models: [
              { id: invalid, contextWindow: null, price: null, enabled: true, source: 'custom' },
            ],
          },
        }),
      ).toThrow()
      expect(() => validateProviderTest({ providerId: created.id, modelId: invalid })).toThrow()
      expect(() =>
        validateProviderSyncApply({ providerId: created.id, remove: [invalid] }),
      ).toThrow()
      expect(() =>
        validateOptionalSessionProvider({ providerId: created.id, model: invalid }),
      ).toThrow()
    }

    // buildSessionProviderLaunch succeeds end-to-end with the refreshed non-ASCII/space model ID.
    const launch = buildSessionProviderLaunch({
      harnessId: 'claude-code',
      provider: refreshed,
      binding: { providerId: created.id, mainModel: cjkSpacedId },
      protocol: 'anthropic',
      model: cjkSpacedId,
      baseUrl: 'https://gateway.example.com',
      apiKey: 'sk-gateway-key',
    })
    expect(launch.claudeFlagEnv).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://gateway.example.com',
      ANTHROPIC_AUTH_TOKEN: 'sk-gateway-key',
      ANTHROPIC_MODEL: cjkSpacedId,
      ANTHROPIC_SMALL_FAST_MODEL: cjkSpacedId,
      CLAUDE_CODE_SUBAGENT_MODEL: cjkSpacedId,
    })
  })
})
