import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { redactLogText } from '@shared/log/process-log'
import type { ProviderPresetManifest } from '@shared/providers'
import { readProviderBalance } from './balance'
import { ProviderLibrary } from './library'
import { mergePresetIntoProvider, parseProviderManifest, verifyProviderManifest } from './manifest'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-providers-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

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
    expect(added.enabled).toBe(false)
    expect(added.contextWindow).toBe(262144)
  })
})

describe('ProviderLibrary security, persistence, local gateways, and sync', () => {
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
            data: [{ id: 'deepseek-chat', context_length: 131072 }, { id: 'deepseek-v4-preview' }],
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
      parts: [{ kind: 'remaining', amount: 15.2, currency: 'USD' }],
      fetchedAt: 1234,
      error: null,
    })
  })

  it('refreshes and caches signed remote preset manifests and reloads them on restart', async () => {
    const dir = await makeTempDir()
    const signer = makeSigningPair()
    const signed = signer.signDocument(SAMPLE_MANIFEST)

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
    expect(refreshed.sequence).toBe(2)
    expect(refreshed.presets[0]?.models.some((m) => m.id === 'deepseek-v4')).toBe(true)

    const reloaded = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      manifestKeys: [signer.publicKeyBase64],
    })
    await reloaded.load()
    const offline = await reloaded.presets()
    expect(offline.source).toBe('cached')
    expect(offline.sequence).toBe(2)
  })
})
