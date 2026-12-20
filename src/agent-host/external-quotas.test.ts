import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  buildExternalQuotaCardKey,
  pluginQuotaSourceKey,
  providerQuotaSourceKey,
  type ExternalQuotaCard,
} from '@shared/external-quotas'
import type { ModelProvider } from '@shared/providers'
import { ExternalQuotaRegistry } from './external-quotas'
import type { InstalledQuotaSource } from './plugin-runtime/quota-source'

let baseUrl = ''
let server: ReturnType<typeof createServer>
let providerHits = 0

beforeAll(async () => {
  server = createServer((_req, res: ServerResponse) => {
    providerHits += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        version: 1,
        cards: [
          {
            id: 'h1',
            title: 'Gateway HTTP Card',
            brand: 'claude',
            observedAt: 1_770_000_000_000,
            limits: [{ window: 'five_hour', label: '5-hour', usedPercent: 60, resetsAt: null }],
          },
        ],
      }),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

function makeCard(
  sourceKey: string,
  id: string,
  usedPercent: number,
  observedAt: number,
): ExternalQuotaCard {
  return {
    key: buildExternalQuotaCardKey(sourceKey, id),
    id,
    sourceKey,
    sourceKind: 'plugin',
    sourceTitle: 'Gateway Plugin',
    title: 'Claude Pro',
    brand: 'claude',
    tier: 'Pro',
    pooled: null,
    accountIdentityHash: null,
    limits: [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent,
        resetsAt: observedAt + 3_600_000,
        state: 'ok',
        observedAt,
      },
    ],
    balances: [],
    state: 'ready',
    error: null,
    observedAt,
    route: null,
  }
}

function makeProvider(id: string, quotaMode: 'auto' | 'off' = 'auto'): ModelProvider {
  return {
    id,
    name: 'Local Gateway',
    icon: 'local',
    kind: 'local',
    presetId: null,
    isLocal: true,
    endpoints: { chat: `${baseUrl}/v1` },
    authKind: 'none',
    headers: {},
    key: { set: false, last4: null },
    currency: null,
    balanceSpec: null,
    quotaSpec: quotaMode === 'off' ? null : { mode: 'auto' },
    balance: null,
    followPresetUpdates: false,
    budget: null,
    models: [],
    status: { state: 'connected', checkedAt: 1_770_000_000_000, latencyMs: 5, error: null },
    createdAt: 1_770_000_000_000,
    updatedAt: 1_770_000_000_000,
  }
}

describe('ExternalQuotaRegistry', () => {
  it('aggregates plugin + provider sources, enforces throttle, preserves last good cards on error, and evicts on removal', async () => {
    providerHits = 0
    let now = 1_770_000_000_000
    let pluginSources: InstalledQuotaSource[] = [
      {
        pluginId: 'p1',
        decl: { id: 'gw', title: { en: 'Gateway Plugin' } },
        title: 'Gateway Plugin',
        description: null,
        state: 'ready',
        minRefreshSeconds: 60,
      },
    ]
    let providers: ModelProvider[] = [makeProvider('gw-http')]

    const pKey = pluginQuotaSourceKey('p1', 'gw')
    const hKey = providerQuotaSourceKey('gw-http')

    let pluginFail = false
    const readPlugin = vi.fn(async () => {
      if (pluginFail)
        return { ok: false as const, code: 'failed' as const, error: 'gateway offline' }
      return {
        ok: true as const,
        cards: [makeCard(pKey, 'c1', 35, now)],
        readAt: now,
      }
    })
    const onChange = vi.fn()

    const registry = new ExternalQuotaRegistry({
      locale: () => 'en',
      pluginQuotaSources: () => pluginSources,
      readPluginQuota: readPlugin,
      listProviders: () => providers,
      providerSecretKey: () => null,
      fetchFn: fetch,
      now: () => now,
      log: () => {},
    })
    registry.onChange(onChange)

    const snap1 = await registry.refresh({ force: true })
    expect(snap1.sources).toHaveLength(2)
    expect(snap1.cards).toHaveLength(2)
    expect(snap1.cards.some((c) => c.sourceKey === hKey)).toBe(true)
    expect(readPlugin).toHaveBeenCalledTimes(1)
    expect(providerHits).toBe(1)

    // Non-forced refresh within minRefreshSeconds is throttled (no upstream call)
    now += 10_000
    await registry.refresh({ force: false })
    expect(readPlugin).toHaveBeenCalledTimes(1)
    expect(providerHits).toBe(1)

    // Failure preserves last-good cards as stale and records error on source
    now += 70_000
    pluginFail = true
    const snap2 = await registry.refresh({ sourceKey: pKey, force: true })
    const failedSrc = snap2.sources.find((s) => s.sourceKey === pKey)
    const staleCard = snap2.cards.find((c) => c.sourceKey === pKey)
    expect(failedSrc?.state).toBe('error')
    expect(failedSrc?.error).toBe('gateway offline')
    expect(staleCard?.state).toBe('error')
    expect(staleCard?.limits[0]?.usedPercent).toBe(35)

    // Removing plugin & disabling provider quotaSpec immediately evicts cached cards and broadcasts
    const changesBefore = onChange.mock.calls.length
    pluginSources = []
    providers = [makeProvider('gw-http', 'off')]
    registry.reconcileSources()
    const snap3 = registry.snapshot()
    expect(snap3.sources).toHaveLength(0)
    expect(snap3.cards).toHaveLength(0)
    expect(onChange.mock.calls.length).toBeGreaterThan(changesBefore)
  })

  it('triggers a forced refresh when invalidatePlugin is called', async () => {
    const now = 1_770_000_000_000
    const pKey = pluginQuotaSourceKey('p1', 'gw')
    const readPlugin = vi.fn(async () => ({
      ok: true as const,
      cards: [makeCard(pKey, 'c1', 40, now)],
      readAt: now,
    }))
    const registry = new ExternalQuotaRegistry({
      locale: () => 'en',
      pluginQuotaSources: () => [
        {
          pluginId: 'p1',
          decl: { id: 'gw', title: { en: 'Gateway Plugin' } },
          title: 'Gateway Plugin',
          description: null,
          state: 'ready',
          minRefreshSeconds: 300,
        },
      ],
      readPluginQuota: readPlugin,
      listProviders: () => [],
      providerSecretKey: () => null,
      now: () => now,
      log: () => {},
    })

    await registry.refresh({ force: true })
    expect(readPlugin).toHaveBeenCalledTimes(1)
    registry.invalidatePlugin('p1')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(readPlugin).toHaveBeenCalledTimes(2)
  })
})
