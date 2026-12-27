import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  buildExternalQuotaCardKey,
  pluginQuotaSourceKey,
  providerQuotaSourceKey,
  type ExternalQuotaCard,
} from '@shared/external-quotas'
import type { ModelProvider, ProviderQuotaSpec } from '@shared/providers'
import {
  ExternalQuotaRegistry,
  type ExternalQuotaPollTimers,
  type ExternalQuotaRegistryDeps,
} from './external-quotas'
import type { InstalledQuotaSource, PluginQuotaReadResult } from './plugin-runtime/quota-source'

let baseUrl = ''
let server: ReturnType<typeof createServer>
let providerHits = 0
const activeRegistries: ExternalQuotaRegistry[] = []

function createRegistry(deps: ExternalQuotaRegistryDeps): ExternalQuotaRegistry {
  const registry = new ExternalQuotaRegistry(deps)
  activeRegistries.push(registry)
  return registry
}

/**
 * Counts the registry's own pending poll timers. `vi.getTimerCount()` counts every timer on the fake
 * clock, so timers that other code leaves there, such as the HTTP client's, would count too.
 */
function trackPollTimers(): { pollTimers: ExternalQuotaPollTimers; pending(): number } {
  const live = new Set<ReturnType<typeof setTimeout>>()
  return {
    pollTimers: {
      set(callback, delayMs) {
        const timer = setTimeout(() => {
          live.delete(timer)
          callback()
        }, delayMs)
        live.add(timer)
        return timer
      },
      clear(timer) {
        live.delete(timer)
        clearTimeout(timer)
      },
    },
    pending: () => live.size,
  }
}

beforeAll(async () => {
  server = createServer((_req, res: ServerResponse) => {
    providerHits += 1
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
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

afterEach(() => {
  while (activeRegistries.length > 0) {
    activeRegistries.pop()?.dispose()
  }
  vi.useRealTimers()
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

function makeProvider(
  id: string,
  quotaMode: 'auto' | 'off' | ProviderQuotaSpec = 'auto',
  endpointUrl?: string,
): ModelProvider {
  const quotaSpec: ProviderQuotaSpec | null =
    typeof quotaMode === 'string' ? (quotaMode === 'off' ? null : { mode: quotaMode }) : quotaMode
  return {
    id,
    name: 'Local Gateway',
    icon: 'local',
    kind: 'local',
    presetId: null,
    isLocal: true,
    endpoints: { chat: endpointUrl ?? `${baseUrl}/v1` },
    authKind: 'none',
    headers: {},
    key: { set: false, last4: null },
    currency: null,
    balanceSpec: null,
    quotaSpec,
    balance: null,
    followPresetUpdates: false,
    budget: null,
    models: [],
    status: { state: 'connected', checkedAt: 1_770_000_000_000, latencyMs: 5, error: null },
    createdAt: 1_770_000_000_000,
    updatedAt: 1_770_000_000_000,
  }
}

function makePluginSource(
  pluginId: string,
  declId: string,
  minRefreshSeconds: number,
  state: InstalledQuotaSource['state'] = 'ready',
): InstalledQuotaSource {
  return {
    pluginId,
    decl: { id: declId, title: { en: `Plugin ${pluginId}` } },
    title: `Plugin ${pluginId}`,
    description: null,
    state,
    minRefreshSeconds,
  }
}

function makeHttpQuotaResponse(usedPercent: number, nextRefreshSeconds?: number): Response {
  return new Response(
    JSON.stringify({
      version: 1,
      ...(nextRefreshSeconds !== undefined ? { nextRefreshSeconds } : {}),
      cards: [
        {
          id: 'h1',
          title: 'Gateway HTTP Card',
          brand: 'claude',
          observedAt: Date.now(),
          limits: [
            {
              window: 'five_hour',
              label: '5-hour',
              usedPercent,
              resetsAt: null,
            },
          ],
        },
      ],
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  )
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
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

    const registry = createRegistry({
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
    const registry = createRegistry({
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

  it('schedules plugin polls with reason=poll honoring max(minRefreshSeconds, nextRefreshSeconds)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_770_000_000_000)

    const p1Key = pluginQuotaSourceKey('p1', 'fast')
    const p2Key = pluginQuotaSourceKey('p2', 'slow')
    const pluginSources = [makePluginSource('p1', 'fast', 15), makePluginSource('p2', 'slow', 45)]

    let p1Count = 0
    let p2Count = 0
    const readPlugin = vi.fn(async (pluginId: string): Promise<PluginQuotaReadResult> => {
      const now = Date.now()
      if (pluginId === 'p1') {
        p1Count += 1
        if (p1Count === 1) {
          return {
            ok: true,
            cards: [makeCard(p1Key, 'c1', 20, now)],
            nextRefreshSeconds: 15,
            readAt: now,
          }
        }
        if (p1Count === 2) {
          return {
            ok: true,
            cards: [makeCard(p1Key, 'c1', 50, now)],
            nextRefreshSeconds: 90,
            readAt: now,
          }
        }
        return {
          ok: true,
          cards: [makeCard(p1Key, 'c1', 75, now)],
          nextRefreshSeconds: 15,
          readAt: now,
        }
      }
      p2Count += 1
      // Returns nextRefreshSeconds (15) smaller than minRefreshSeconds (45); host must wait 45s.
      return {
        ok: true,
        cards: [makeCard(p2Key, 'c2', p2Count * 10, now)],
        nextRefreshSeconds: 15,
        readAt: now,
      }
    })

    const onChange = vi.fn()
    const registry = createRegistry({
      locale: () => 'en',
      pluginQuotaSources: () => pluginSources,
      readPluginQuota: readPlugin,
      listProviders: () => [],
      providerSecretKey: () => null,
      log: () => {},
    })
    registry.onChange(onChange)

    await registry.refresh({ force: false })
    expect(readPlugin).toHaveBeenNthCalledWith(1, 'p1', 'open', false)
    expect(readPlugin).toHaveBeenNthCalledWith(2, 'p2', 'open', false)
    expect(
      registry.snapshot().cards.find((c) => c.sourceKey === p1Key)?.limits[0]?.usedPercent,
    ).toBe(20)

    // 1ms before p1's 15s deadline: no poll has fired yet.
    await vi.advanceTimersByTimeAsync(14_999)
    expect(readPlugin).toHaveBeenCalledTimes(2)

    // At 15s: p1 polls with reason='poll', force=false, broadcasts change, and requests nextRefreshSeconds=90.
    const changesBeforePoll = onChange.mock.calls.length
    await vi.advanceTimersByTimeAsync(1)
    expect(readPlugin).toHaveBeenCalledTimes(3)
    expect(readPlugin).toHaveBeenNthCalledWith(3, 'p1', 'poll', false)
    expect(onChange.mock.calls.length).toBeGreaterThan(changesBeforePoll)
    expect(
      registry.snapshot().cards.find((c) => c.sourceKey === p1Key)?.limits[0]?.usedPercent,
    ).toBe(50)

    // At 44_999ms total: p2 (minRefreshSeconds=45 > nextRefreshSeconds=15) still has not polled.
    await vi.advanceTimersByTimeAsync(29_999)
    expect(readPlugin).toHaveBeenCalledTimes(3)

    // At 45_000ms total: p2 polls with reason='poll', while p1 still waits for its 90s interval (due at 105s).
    await vi.advanceTimersByTimeAsync(1)
    expect(readPlugin).toHaveBeenCalledTimes(4)
    expect(readPlugin).toHaveBeenNthCalledWith(4, 'p2', 'poll', false)
    expect(
      registry.snapshot().cards.find((c) => c.sourceKey === p2Key)?.limits[0]?.usedPercent,
    ).toBe(20)

    // Advance to 104_999ms (p2 fires again at 90s; p1 is still 1ms away from 105s).
    await vi.advanceTimersByTimeAsync(59_999)
    expect(readPlugin).toHaveBeenCalledTimes(5)
    expect(readPlugin).toHaveBeenNthCalledWith(5, 'p2', 'poll', false)

    // At 105_000ms: p1 fires its 90s poll.
    await vi.advanceTimersByTimeAsync(1)
    expect(readPlugin).toHaveBeenCalledTimes(6)
    expect(readPlugin).toHaveBeenNthCalledWith(6, 'p1', 'poll', false)
    expect(
      registry.snapshot().cards.find((c) => c.sourceKey === p1Key)?.limits[0]?.usedPercent,
    ).toBe(75)
  })

  it('schedules HTTP Model Provider GET polling honoring max(defaultRefreshSeconds, nextRefreshSeconds)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_770_000_000_000)

    const provider = makeProvider('gw-http', 'auto', 'http://127.0.0.1:8317/v1')
    const hKey = providerQuotaSourceKey('gw-http')

    let call = 0
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe('GET')
      call += 1
      if (call === 1) return makeHttpQuotaResponse(25, 20) // clamped up to provider default 60s
      if (call === 2) return makeHttpQuotaResponse(55, 120) // honors 120s > 60s
      return makeHttpQuotaResponse(80)
    })

    const onChange = vi.fn()
    const registry = createRegistry({
      locale: () => 'en',
      pluginQuotaSources: () => [],
      readPluginQuota: vi.fn(),
      listProviders: () => [provider],
      providerSecretKey: () => null,
      fetchFn: mockFetch as typeof fetch,
      log: () => {},
    })
    registry.onChange(onChange)

    await registry.refresh({ force: false })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(
      registry.snapshot().cards.find((c) => c.sourceKey === hKey)?.limits[0]?.usedPercent,
    ).toBe(25)

    // Provider default minRefreshSeconds is 60s even when payload asks for 20s.
    await vi.advanceTimersByTimeAsync(59_999)
    expect(mockFetch).toHaveBeenCalledTimes(1)

    const changesBefore = onChange.mock.calls.length
    await vi.advanceTimersByTimeAsync(1)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(onChange.mock.calls.length).toBeGreaterThan(changesBefore)
    expect(
      registry.snapshot().cards.find((c) => c.sourceKey === hKey)?.limits[0]?.usedPercent,
    ).toBe(55)

    // Second payload asked for nextRefreshSeconds=120.
    await vi.advanceTimersByTimeAsync(119_999)
    expect(mockFetch).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1)
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(
      registry.snapshot().cards.find((c) => c.sourceKey === hKey)?.limits[0]?.usedPercent,
    ).toBe(80)
  })

  it('applies exponential failure backoff, resets on recovery, and stops polling on non-runnable plugin codes', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_770_000_000_000)
    const timers = trackPollTimers()

    const pKey = pluginQuotaSourceKey('p1', 'gw')
    const hKey = providerQuotaSourceKey('gw-http')
    const pluginSources = [makePluginSource('p1', 'gw', 15)]
    const providers = [makeProvider('gw-http', 'auto', 'http://127.0.0.1:8317/v1')]

    let pluginAttempt = 0
    const readPlugin = vi.fn(async (): Promise<PluginQuotaReadResult> => {
      pluginAttempt += 1
      const now = Date.now()
      if (pluginAttempt === 1) {
        return { ok: true, cards: [makeCard(pKey, 'c1', 30, now)], readAt: now }
      }
      if (pluginAttempt === 2) {
        return { ok: false, code: 'failed', error: 'upstream 502' }
      }
      if (pluginAttempt === 3) {
        throw new Error('socket hang up')
      }
      if (pluginAttempt === 4) {
        return { ok: false, code: 'timeout', error: 'timed out' }
      }
      if (pluginAttempt <= 6) {
        return { ok: true, cards: [makeCard(pKey, 'c1', 42, now)], readAt: now }
      }
      return { ok: false, code: 'disabled', error: 'Quota source plugin is disabled.' }
    })

    let httpAttempt = 0
    const mockFetch = vi.fn(async () => {
      httpAttempt += 1
      if (httpAttempt <= 2) {
        return new Response('unavailable', { status: 503 })
      }
      return makeHttpQuotaResponse(65)
    })

    const registry = createRegistry({
      locale: () => 'en',
      pluginQuotaSources: () => pluginSources,
      readPluginQuota: readPlugin,
      listProviders: () => providers,
      providerSecretKey: () => null,
      fetchFn: mockFetch as typeof fetch,
      pollTimers: timers.pollTimers,
      log: () => {},
    })

    await registry.refresh({ sourceKey: pKey, force: false })
    expect(readPlugin).toHaveBeenCalledTimes(1)

    // 15s -> poll #1 fails -> 2x backoff = 30s, preserving last-good cards in error state.
    await vi.advanceTimersByTimeAsync(15_000)
    expect(readPlugin).toHaveBeenCalledTimes(2)
    const snapAfterFail1 = registry.snapshot()
    expect(snapAfterFail1.sources.find((s) => s.sourceKey === pKey)?.state).toBe('error')
    expect(snapAfterFail1.cards.find((c) => c.sourceKey === pKey)?.limits[0]?.usedPercent).toBe(30)

    // During 30s backoff, non-forced open refresh stays throttled.
    await vi.advanceTimersByTimeAsync(29_999)
    await registry.refresh({ sourceKey: pKey, force: false })
    expect(readPlugin).toHaveBeenCalledTimes(2)

    // 30s -> poll #2 throws -> 4x backoff = 60s.
    await vi.advanceTimersByTimeAsync(1)
    expect(readPlugin).toHaveBeenCalledTimes(3)
    expect(registry.snapshot().sources.find((s) => s.sourceKey === pKey)?.error).toBe(
      'socket hang up',
    )

    await vi.advanceTimersByTimeAsync(59_999)
    expect(readPlugin).toHaveBeenCalledTimes(3)

    // 60s -> poll #3 returns timeout -> 8x backoff = 120s.
    await vi.advanceTimersByTimeAsync(1)
    expect(readPlugin).toHaveBeenCalledTimes(4)

    await vi.advanceTimersByTimeAsync(119_999)
    expect(readPlugin).toHaveBeenCalledTimes(4)

    // 120s -> poll #4 recovers -> backoff resets to 15s.
    await vi.advanceTimersByTimeAsync(1)
    expect(readPlugin).toHaveBeenCalledTimes(5)
    expect(registry.snapshot().sources.find((s) => s.sourceKey === pKey)?.state).toBe('ready')
    expect(
      registry.snapshot().cards.find((c) => c.sourceKey === pKey)?.limits[0]?.usedPercent,
    ).toBe(42)

    // Next poll runs right at 15s again.
    await vi.advanceTimersByTimeAsync(15_000)
    expect(readPlugin).toHaveBeenCalledTimes(6)

    // Next poll returns non-runnable code='disabled' -> stops scheduling and evicts cache.
    await vi.advanceTimersByTimeAsync(15_000)
    expect(readPlugin).toHaveBeenCalledTimes(7)
    expect(timers.pending()).toBe(0)
    expect(registry.snapshot().cards.filter((c) => c.sourceKey === pKey)).toHaveLength(0)

    // Verify HTTP provider failure backoff (60s default -> 120s on 1st failure) and manual recovery reset.
    await registry.refresh({ sourceKey: hKey, force: false })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(registry.snapshot().sources.find((s) => s.sourceKey === hKey)?.state).toBe('error')

    await vi.advanceTimersByTimeAsync(119_999)
    expect(mockFetch).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(mockFetch).toHaveBeenCalledTimes(2)

    // Manual forced refresh bypasses 240s backoff, succeeds, and resets poll cadence to 60s.
    await registry.refresh({ sourceKey: hKey, force: true })
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(registry.snapshot().sources.find((s) => s.sourceKey === hKey)?.state).toBe('ready')

    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockFetch).toHaveBeenCalledTimes(4)
  })

  it('coalesces concurrent open/manual refreshes with in-flight polls and resets timers cleanly', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_770_000_000_000)

    const pKey = pluginQuotaSourceKey('p1', 'gw')
    const pluginSources = [makePluginSource('p1', 'gw', 30)]

    let pendingPoll: ReturnType<typeof deferred<PluginQuotaReadResult>> | null = null
    let pendingManual: ReturnType<typeof deferred<PluginQuotaReadResult>> | null = null
    const calls: Array<{ reason: string; force: boolean; at: number }> = []

    const readPlugin = vi.fn(
      async (
        _pluginId: string,
        reason: 'open' | 'manual' | 'poll' | 'invalidate',
        force: boolean,
      ): Promise<PluginQuotaReadResult> => {
        const at = Date.now()
        calls.push({ reason, force, at })
        if (reason === 'poll' && pendingPoll) {
          const gate = pendingPoll
          pendingPoll = null
          return await gate.promise
        }
        if (reason === 'manual' && pendingManual) {
          const gate = pendingManual
          pendingManual = null
          return await gate.promise
        }
        return {
          ok: true,
          cards: [makeCard(pKey, 'c1', calls.length * 10, at)],
          readAt: at,
        }
      },
    )

    const registry = createRegistry({
      locale: () => 'en',
      pluginQuotaSources: () => pluginSources,
      readPluginQuota: readPlugin,
      listProviders: () => [],
      providerSecretKey: () => null,
      log: () => {},
    })

    // Initial open refresh at t=0 -> schedules poll for t=30s.
    await registry.refresh({ force: false })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ reason: 'open', force: false })

    // Trigger scheduled poll at t=30s and keep it in-flight.
    const pollGate = deferred<PluginQuotaReadResult>()
    pendingPoll = pollGate
    await vi.advanceTimersByTimeAsync(30_000)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toMatchObject({ reason: 'poll', force: false })
    expect(registry.snapshot().sources[0]?.state).toBe('reading')

    // While poll is in-flight, open and manual coalesce without overlapping reads.
    const openPromise = registry.refresh({ force: false })
    const manualPromise = registry.refresh({ force: true })
    expect(calls).toHaveLength(2)

    // Resolve the in-flight poll 5s later (t=35s) -> next poll schedules for t=65s.
    await vi.advanceTimersByTimeAsync(5_000)
    pollGate.resolve({
      ok: true,
      cards: [makeCard(pKey, 'c1', 99, Date.now())],
      readAt: Date.now(),
    })
    const [openSnap, manualSnap] = await Promise.all([openPromise, manualPromise])
    expect(openSnap.cards[0]?.limits[0]?.usedPercent).toBe(99)
    expect(manualSnap.cards[0]?.limits[0]?.usedPercent).toBe(99)
    expect(calls).toHaveLength(2)

    // At t=55s (10s before scheduled t=65s poll), start a 2s manual refresh -> cancels old timer.
    await vi.advanceTimersByTimeAsync(20_000)
    const manualGate = deferred<PluginQuotaReadResult>()
    pendingManual = manualGate
    const manualRun = registry.refresh({ force: true })
    expect(calls).toHaveLength(3)
    expect(calls[2]).toMatchObject({ reason: 'manual', force: true })

    await vi.advanceTimersByTimeAsync(2_000)
    manualGate.resolve({
      ok: true,
      cards: [makeCard(pKey, 'c1', 55, Date.now())],
      readAt: Date.now(),
    })
    await manualRun // finishes at t=57s -> next poll must be at t=87s, NOT old t=65s.

    await vi.advanceTimersByTimeAsync(29_999)
    expect(calls).toHaveLength(3)

    await vi.advanceTimersByTimeAsync(1) // t=87s
    expect(calls).toHaveLength(4)
    expect(calls[3]).toMatchObject({ reason: 'poll', force: false })

    // At t=97s (10s into new 30s window), invalidatePlugin resets timer to t=127s (not t=117s).
    await vi.advanceTimersByTimeAsync(10_000)
    registry.invalidatePlugin('p1')
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toHaveLength(5)
    expect(calls[4]).toMatchObject({ reason: 'invalidate', force: true })

    await vi.advanceTimersByTimeAsync(29_999)
    expect(calls).toHaveLength(5)

    await vi.advanceTimersByTimeAsync(1) // t=127s
    expect(calls).toHaveLength(6)
    expect(calls[5]).toMatchObject({ reason: 'poll', force: false })
  })

  it('cancels and cleans up timers on start, reconfiguration, disable, uninstall, and dispose', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_770_000_000_000)
    const timers = trackPollTimers()

    const pKey = pluginQuotaSourceKey('p1', 'gw')
    let pluginSources: InstalledQuotaSource[] = [makePluginSource('p1', 'gw', 20)]
    let providers: ModelProvider[] = [
      makeProvider('gw-http', { mode: 'kettu-v1', url: 'http://127.0.0.1:8317/old-quotas' }),
    ]

    const readPlugin = vi.fn(async (): Promise<PluginQuotaReadResult> => {
      const now = Date.now()
      return { ok: true, cards: [makeCard(pKey, 'c1', 33, now)], readAt: now }
    })

    const requestedUrls: string[] = []
    let holdOldUrlFetch: ReturnType<typeof deferred<Response>> | null = null
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const textUrl = String(url)
      requestedUrls.push(textUrl)
      if (textUrl.endsWith('/old-quotas') && holdOldUrlFetch) {
        const gate = holdOldUrlFetch
        holdOldUrlFetch = null
        return await gate.promise
      }
      return makeHttpQuotaResponse(textUrl.endsWith('/new-quotas') ? 88 : 11)
    })

    const onChange = vi.fn()
    const registry = createRegistry({
      locale: () => 'en',
      pluginQuotaSources: () => pluginSources,
      readPluginQuota: readPlugin,
      listProviders: () => providers,
      providerSecretKey: () => null,
      fetchFn: mockFetch as typeof fetch,
      pollTimers: timers.pollTimers,
      log: () => {},
    })
    registry.onChange(onChange)

    // start() schedules initial polls for runnable sources without immediate calls.
    registry.start()
    expect(readPlugin).toHaveBeenCalledTimes(0)
    expect(mockFetch).toHaveBeenCalledTimes(0)
    expect(timers.pending()).toBe(2)

    // Advancing 20s fires plugin poll; provider (60s) still waiting.
    await vi.advanceTimersByTimeAsync(20_000)
    expect(readPlugin).toHaveBeenCalledTimes(1)
    expect(readPlugin).toHaveBeenNthCalledWith(1, 'p1', 'poll', false)
    expect(mockFetch).toHaveBeenCalledTimes(0)

    // Reconfiguring plugin minRefreshSeconds from 20s to 90s cancels the old 20s timer.
    pluginSources = [makePluginSource('p1', 'gw', 90)]
    registry.reconcileSources()
    expect(timers.pending()).toBe(2)

    // Advance 39_999ms (total 59_999ms): neither plugin (due at 110s) nor provider (due at 60s) fired.
    await vi.advanceTimersByTimeAsync(39_999)
    expect(readPlugin).toHaveBeenCalledTimes(1)
    expect(mockFetch).toHaveBeenCalledTimes(0)

    // At 60s: provider fires against /old-quotas; hold it in-flight and reconfigure to /new-quotas.
    const oldUrlGate = deferred<Response>()
    holdOldUrlFetch = oldUrlGate
    await vi.advanceTimersByTimeAsync(1)
    expect(requestedUrls).toEqual(['http://127.0.0.1:8317/old-quotas'])

    providers = [
      makeProvider('gw-http', { mode: 'kettu-v1', url: 'http://127.0.0.1:8317/new-quotas' }),
    ]
    registry.reconcileSources()

    // Old in-flight response resolves later -> must be ignored and must not populate stale cards.
    oldUrlGate.resolve(makeHttpQuotaResponse(11))
    await Promise.resolve()
    await Promise.resolve()
    expect(
      registry.snapshot().cards.filter((c) => c.sourceKey === providerQuotaSourceKey('gw-http')),
    ).toHaveLength(0)

    // Advance 60s (total 120s): plugin polls at 110s, and reconfigured provider polls /new-quotas at 120s.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(readPlugin).toHaveBeenCalledTimes(2)
    expect(requestedUrls).toEqual([
      'http://127.0.0.1:8317/old-quotas',
      'http://127.0.0.1:8317/new-quotas',
    ])
    expect(
      registry.snapshot().cards.find((c) => c.sourceKey === providerQuotaSourceKey('gw-http'))
        ?.limits[0]?.usedPercent,
    ).toBe(88)

    // Shortening plugin minRefreshSeconds from 90s to 15s (last read at 110s, now=120s) fires at 125s.
    pluginSources = [makePluginSource('p1', 'gw', 15)]
    registry.reconcileSources()
    expect(timers.pending()).toBe(2)

    await vi.advanceTimersByTimeAsync(4_999)
    expect(readPlugin).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(readPlugin).toHaveBeenCalledTimes(3)

    // Disabling plugin and turning provider quotaSpec off cancels every timer immediately.
    pluginSources = [makePluginSource('p1', 'gw', 15, 'disabled')]
    providers = [makeProvider('gw-http', 'off')]
    registry.reconcileSources()
    expect(timers.pending()).toBe(0)

    await vi.advanceTimersByTimeAsync(600_000)
    expect(readPlugin).toHaveBeenCalledTimes(3)
    expect(requestedUrls).toHaveLength(2)

    // Re-enabling plugin resumes scheduled polling because registry is started; uninstalling clears it.
    pluginSources = [makePluginSource('p1', 'gw', 15, 'ready')]
    registry.reconcileSources()
    expect(timers.pending()).toBe(1)

    pluginSources = []
    registry.reconcileSources()
    expect(timers.pending()).toBe(0)

    // If a source disappears mid-flight without reconcileSources(), settling broadcasts eviction and leaves 0 timers.
    pluginSources = [makePluginSource('p1', 'gw', 15, 'ready')]
    registry.reconcileSources()
    expect(timers.pending()).toBe(1)

    const disappearGate = deferred<PluginQuotaReadResult>()
    readPlugin.mockImplementationOnce(() => disappearGate.promise)
    const disappearingRefresh = registry.refresh({ force: true })
    expect(readPlugin).toHaveBeenCalledTimes(4)
    expect(registry.snapshot().sources[0]?.state).toBe('reading')

    const changesBeforeDisappear = onChange.mock.calls.length
    pluginSources = []
    disappearGate.resolve({
      ok: true,
      cards: [makeCard(pKey, 'c1', 77, Date.now())],
      readAt: Date.now(),
    })
    const disappearedSnap = await disappearingRefresh
    expect(disappearedSnap.sources).toHaveLength(0)
    expect(disappearedSnap.cards).toHaveLength(0)
    expect(onChange.mock.calls.length).toBeGreaterThan(changesBeforeDisappear)
    expect(timers.pending()).toBe(0)

    // Re-install plugin, start an in-flight read, and dispose() before it settles: zero timers, zero post-dispose writes/broadcasts.
    pluginSources = [makePluginSource('p1', 'gw', 15, 'ready')]
    registry.reconcileSources()
    expect(timers.pending()).toBe(1)

    const inflightGate = deferred<PluginQuotaReadResult>()
    readPlugin.mockImplementationOnce(() => inflightGate.promise)
    const pendingRefresh = registry.refresh({ force: true })
    expect(readPlugin).toHaveBeenCalledTimes(5)

    const changesAtDispose = onChange.mock.calls.length
    registry.dispose()
    expect(timers.pending()).toBe(0)

    inflightGate.resolve({
      ok: true,
      cards: [makeCard(pKey, 'c1', 95, Date.now())],
      readAt: Date.now(),
    })
    await pendingRefresh
    expect(timers.pending()).toBe(0)
    expect(onChange.mock.calls.length).toBe(changesAtDispose)

    // Post-dispose operations are no-ops and never leak timers.
    registry.start()
    registry.reconcileSources()
    registry.invalidatePlugin('p1')
    await registry.refresh({ force: true })
    expect(readPlugin).toHaveBeenCalledTimes(5)
    expect(timers.pending()).toBe(0)
  })

  it('preserves cached error and readAt across repeated snapshot() calls for error-state plugins (#8314)', async () => {
    vi.useFakeTimers()
    const firstReadAt = 1_770_000_000_000
    vi.setSystemTime(firstReadAt)
    const timers = trackPollTimers()

    const pKey = pluginQuotaSourceKey('p1', 'gw')
    let pluginSources: InstalledQuotaSource[] = [makePluginSource('p1', 'gw', 30, 'ready')]
    let shouldFail = false
    const readPlugin = vi.fn(async (): Promise<PluginQuotaReadResult> => {
      if (shouldFail) {
        return { ok: false, code: 'failed', error: 'gateway returned 502' }
      }
      return {
        ok: true,
        cards: [makeCard(pKey, 'c1', 45, Date.now())],
        readAt: Date.now(),
      }
    })

    const registry = createRegistry({
      locale: () => 'en',
      pluginQuotaSources: () => pluginSources,
      readPluginQuota: readPlugin,
      listProviders: () => [],
      providerSecretKey: () => null,
      pollTimers: timers.pollTimers,
      log: () => {},
    })

    await registry.refresh({ force: true })
    vi.advanceTimersByTime(10_000)
    shouldFail = true
    await registry.refresh({ force: true })
    expect(readPlugin).toHaveBeenCalledTimes(2)
    expect(timers.pending()).toBe(1)

    // Plugin transitions to error state: snapshot() must keep cached error + readAt across repeated calls
    // while omitting cards and cancelling any orphaned poll timer.
    pluginSources = [makePluginSource('p1', 'gw', 30, 'error')]
    const snap1 = registry.snapshot()
    const snap2 = registry.snapshot()
    registry.reconcileSources()
    const snap3 = registry.snapshot()

    for (const snap of [snap1, snap2, snap3]) {
      const src = snap.sources.find((s) => s.sourceKey === pKey)
      expect(src).toMatchObject({
        state: 'error',
        error: 'gateway returned 502',
        readAt: firstReadAt,
      })
      expect(snap.cards).toHaveLength(0)
    }
    expect(timers.pending()).toBe(0)

    // Transitioning to disabled or needs_setup still evicts cached state immediately.
    pluginSources = [makePluginSource('p1', 'gw', 30, 'disabled')]
    const disabledSnap = registry.snapshot()
    expect(disabledSnap.sources[0]).toMatchObject({
      state: 'disabled',
      error: null,
      readAt: null,
    })

    // Returning to error state after eviction falls back to the generic message.
    pluginSources = [makePluginSource('p1', 'gw', 30, 'error')]
    expect(registry.snapshot().sources[0]).toMatchObject({
      state: 'error',
      error: 'Plugin stopped after repeated errors.',
      readAt: null,
    })
  })

  it('queues a single follow-up refresh when invalidatePlugin() runs during an in-flight read (#8314)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_770_000_000_000)
    const timers = trackPollTimers()

    const pKey = pluginQuotaSourceKey('p1', 'gw')
    let pluginSources: InstalledQuotaSource[] = [makePluginSource('p1', 'gw', 30, 'ready')]
    const calls: Array<{ reason: string; force: boolean; at: number }> = []
    const gates: Array<ReturnType<typeof deferred<PluginQuotaReadResult>>> = []

    const readPlugin = vi.fn(
      async (
        _pluginId: string,
        reason: 'open' | 'manual' | 'poll' | 'invalidate',
        force: boolean,
      ): Promise<PluginQuotaReadResult> => {
        calls.push({ reason, force, at: Date.now() })
        const gate = deferred<PluginQuotaReadResult>()
        gates.push(gate)
        return await gate.promise
      },
    )

    const registry = createRegistry({
      locale: () => 'en',
      pluginQuotaSources: () => pluginSources,
      readPluginQuota: readPlugin,
      listProviders: () => [],
      providerSecretKey: () => null,
      pollTimers: timers.pollTimers,
      log: () => {},
    })

    // 1. Start an open refresh and hold it in-flight.
    const openRun = registry.refresh({ force: false })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ reason: 'open', force: false })

    // Multiple invalidatePlugin() calls while in-flight coalesce into one queued follow-up without overlapping.
    registry.invalidatePlugin('p1')
    registry.invalidatePlugin('p1')
    expect(calls).toHaveLength(1)

    // Settle the stale in-flight read with a long nextRefreshSeconds cooldown (300s).
    await vi.advanceTimersByTimeAsync(2_000)
    gates[0]!.resolve({
      ok: true,
      cards: [makeCard(pKey, 'c1', 10, Date.now())],
      nextRefreshSeconds: 300,
      readAt: Date.now(),
    })
    await openRun

    // A single follow-up invalidate read must start immediately rather than waiting for the 300s cooldown.
    expect(calls).toHaveLength(2)
    expect(calls[1]).toMatchObject({ reason: 'invalidate', force: true })
    expect(registry.snapshot().sources[0]?.state).toBe('reading')
    expect(timers.pending()).toBe(0)

    // Complete the follow-up invalidate read with fresh data and a 30s interval.
    await vi.advanceTimersByTimeAsync(1_000)
    gates[1]!.resolve({
      ok: true,
      cards: [makeCard(pKey, 'c1', 77, Date.now())],
      nextRefreshSeconds: 30,
      readAt: Date.now(),
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(registry.snapshot().sources[0]?.state).toBe('ready')
    expect(registry.snapshot().cards[0]?.limits[0]?.usedPercent).toBe(77)
    expect(calls).toHaveLength(2)

    // Scheduled poll follows the fresh 30s window, not the stale 300s cooldown.
    await vi.advanceTimersByTimeAsync(29_999)
    expect(calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toHaveLength(3)
    expect(calls[2]).toMatchObject({ reason: 'poll', force: false })

    // 2. If the in-flight poll fails after invalidatePlugin(), the queued invalidation still runs and recovers.
    registry.invalidatePlugin('p1')
    gates[2]!.resolve({ ok: false, code: 'failed', error: 'stale failure' })
    await Promise.resolve()
    await Promise.resolve()

    expect(calls).toHaveLength(4)
    expect(calls[3]).toMatchObject({ reason: 'invalidate', force: true })
    gates[3]!.resolve({
      ok: true,
      cards: [makeCard(pKey, 'c1', 88, Date.now())],
      readAt: Date.now(),
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(registry.snapshot().sources[0]?.state).toBe('ready')
    expect(registry.snapshot().cards[0]?.limits[0]?.usedPercent).toBe(88)

    // 3. Pending invalidation is cancelled if the plugin becomes non-runnable before the in-flight read settles.
    const manualRun = registry.refresh({ force: true })
    expect(calls).toHaveLength(5)
    registry.invalidatePlugin('p1')
    pluginSources = [makePluginSource('p1', 'gw', 30, 'disabled')]
    gates[4]!.resolve({
      ok: true,
      cards: [makeCard(pKey, 'c1', 99, Date.now())],
      readAt: Date.now(),
    })
    await manualRun
    expect(calls).toHaveLength(5)
    expect(timers.pending()).toBe(0)
  })

  it('does not broadcast onChange when a background poll only updates check timestamps while snapshot exposes latest readAt', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_770_000_000_000)

    const fixedResetAt = 1_770_003_600_000
    const pKey = pluginQuotaSourceKey('p1', 'gw')
    const pluginSources = [makePluginSource('p1', 'gw', 30)]
    const readPlugin = vi.fn(async () => {
      const now = Date.now()
      const card = makeCard(pKey, 'c1', 42, now)
      card.limits[0]!.resetsAt = fixedResetAt
      return {
        ok: true as const,
        cards: [card],
        readAt: now,
      }
    })

    const onChange = vi.fn()
    const registry = createRegistry({
      locale: () => 'en',
      pluginQuotaSources: () => pluginSources,
      readPluginQuota: readPlugin,
      listProviders: () => [],
      providerSecretKey: () => null,
      log: () => {},
    })
    registry.onChange(onChange)

    const initial = await registry.refresh({ force: true })
    expect(initial.sources[0]?.readAt).toBe(1_770_000_000_000)
    expect(initial.cards[0]?.observedAt).toBe(1_770_000_000_000)

    const changesAfterInitial = onChange.mock.calls.length

    // Scheduled background poll returns identical quota values with a newer timestamp.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(readPlugin).toHaveBeenCalledTimes(2)
    expect(onChange.mock.calls.length).toBe(changesAfterInitial)

    // Active query via snapshot() still sees the latest readAt and observedAt timestamps.
    const latest = registry.snapshot()
    expect(latest.sources[0]?.readAt).toBe(1_770_000_030_000)
    expect(latest.cards[0]?.observedAt).toBe(1_770_000_030_000)
  })
})
