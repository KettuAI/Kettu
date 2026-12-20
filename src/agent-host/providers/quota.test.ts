import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EXTERNAL_QUOTA_LIMITS } from '@shared/external-quotas'
import type { ModelProvider } from '@shared/providers'
import { probeProviderQuota, readProviderQuotas } from './quota'

let baseUrl = ''
let server: ReturnType<typeof createServer>
let lastHeaders: IncomingMessage['headers'] = {}
let lastMethod = ''

function makeProvider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: 'local-gw',
    name: 'Local Gateway',
    icon: 'local',
    kind: 'local',
    presetId: null,
    isLocal: true,
    endpoints: { chat: `${baseUrl}/v1` },
    authKind: 'bearer',
    headers: { 'X-Custom-Header': 'custom-val' },
    key: { set: true, last4: '1234' },
    currency: 'USD',
    balanceSpec: null,
    quotaSpec: { mode: 'auto' },
    balance: null,
    followPresetUpdates: false,
    budget: null,
    models: [],
    status: { state: 'connected', checkedAt: Date.now(), latencyMs: 5, error: null },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  }
}

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    lastHeaders = req.headers
    lastMethod = req.method ?? ''
    if (req.url === '/v1/kettu/quotas') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          version: 1,
          nextRefreshSeconds: 90,
          cards: [
            {
              id: 'claude-work',
              title: 'Claude Work',
              brand: 'anthropic',
              accountEmail: 'alice@example.com',
              observedAt: 1_770_000_000_000,
              limits: [
                {
                  window: 'five_hour',
                  label: '5-hour',
                  usedPercent: 42,
                  resetsAt: 2_000_000_000_000,
                },
              ],
              route: { active: true },
            },
          ],
        }),
      )
      return
    }
    if (req.url === '/custom-quotas') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          version: 1,
          cards: [
            {
              id: 'pool-1',
              title: 'Shared Pool',
              brand: 'codex',
              pooled: { count: 3 },
              observedAt: 1_770_000_000_000,
              limits: [{ window: 'five_hour', label: '5-hour', usedPercent: 20, resetsAt: null }],
            },
          ],
        }),
      )
      return
    }
    if (req.url === '/oversized') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('x'.repeat(EXTERNAL_QUOTA_LIMITS.maxHttpBytes + 1024))
      return
    }
    if (req.url === '/secret-error') {
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('invalid token sk-topsecret-token-value')
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('readProviderQuotas and probeProviderQuota', () => {
  it('reads standard /v1/kettu/quotas on an explicit loopback isLocal provider with auth and headers', async () => {
    const provider = makeProvider()
    const res = await readProviderQuotas(
      provider,
      'sk-topsecret-token-value',
      fetch,
      1_770_000_000_000,
    )

    expect(lastMethod).toBe('GET')
    expect(lastHeaders.authorization).toBe('Bearer sk-topsecret-token-value')
    expect(lastHeaders['x-custom-header']).toBe('custom-val')
    expect(res?.ok).toBe(true)
    if (!res?.ok) return
    expect(res.nextRefreshSeconds).toBe(90)
    expect(res.cards).toHaveLength(1)
    expect(res.cards[0]?.route).toEqual({ providerId: 'local-gw', active: true })
    expect(res.cards[0]?.accountIdentityHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('supports custom read-only GET URL (mode: kettu-v1) and x-api-key auth', async () => {
    const provider = makeProvider({
      authKind: 'x-api-key',
      quotaSpec: { mode: 'kettu-v1', url: `${baseUrl}/custom-quotas` },
    })
    const res = await readProviderQuotas(provider, 'my-key-123', fetch, 1_770_000_000_000)
    expect(lastHeaders['x-api-key']).toBe('my-key-123')
    expect(res?.ok).toBe(true)
    if (!res?.ok) return
    expect(res.cards[0]?.pooled).toEqual({ count: 3 })
  })

  it('returns null when quotaSpec is absent or off', async () => {
    const offProvider = makeProvider({ quotaSpec: { mode: 'off' } })
    expect(await readProviderQuotas(offProvider, null, fetch)).toBeNull()
    const nullProvider = makeProvider({ quotaSpec: null })
    expect(await readProviderQuotas(nullProvider, null, fetch)).toBeNull()
  })

  it('rejects embedded credentials in quota URL', async () => {
    const provider = makeProvider({
      quotaSpec: { mode: 'kettu-v1', url: `http://user:pass@127.0.0.1:8317/v1/kettu/quotas` },
    })
    const res = await readProviderQuotas(provider, null, fetch)
    expect(res?.ok).toBe(false)
  })

  it('enforces the 128 KiB response size limit', async () => {
    const provider = makeProvider({
      quotaSpec: { mode: 'kettu-v1', url: `${baseUrl}/oversized` },
    })
    const res = await readProviderQuotas(provider, null, fetch)
    expect(res?.ok).toBe(false)
  })

  it('redacts apiKey from error messages', async () => {
    const provider = makeProvider({
      quotaSpec: { mode: 'kettu-v1', url: `${baseUrl}/secret-error` },
    })
    const res = await readProviderQuotas(provider, 'sk-topsecret-token-value', fetch)
    expect(res?.ok).toBe(false)
    if (!res || res.ok) return
    expect(res.error).not.toContain('sk-topsecret-token-value')
  })

  it('probes quota endpoint during provider connection test', async () => {
    const okProbe = await probeProviderQuota(
      {
        endpoints: { chat: `${baseUrl}/v1` },
        authKind: 'bearer',
        quotaSpec: { mode: 'auto' },
      },
      'sk-test',
      fetch,
    )
    expect(okProbe?.ok).toBe(true)
    expect(okProbe?.cardCount).toBe(1)

    const offProbe = await probeProviderQuota(
      {
        endpoints: { chat: `${baseUrl}/v1` },
        authKind: 'none',
        quotaSpec: { mode: 'off' },
      },
      null,
      fetch,
    )
    expect(offProbe).toBeNull()
  })
})
