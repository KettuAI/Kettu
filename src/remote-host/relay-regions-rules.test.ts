// The remote host's region rules against a main relay answered here: what it offers, its signed
// list, where each token may go, the regions a host signs in to with its devices' preferences, and
// the daily report.

import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REGION_KEYS, PREFERENCE_TTL_MS } from '@shared/remote/relay-regions'
import vectors from '@shared/remote/relay-vectors.json'
import type { RelayRegion } from '@shared/remote/relay'

const answers = vi.hoisted(() => ({
  features: [] as string[],
  posted: [] as { url: string; headers: Record<string, string>; body: unknown }[],
  signedList: null as unknown,
  pingRtt: {} as Record<string, number>,
  pings: [] as string[],
  onPing: null as ((url: string) => Promise<void> | void) | null,
  failMain: false,
  regionRequests: [] as { url: string; pin?: string }[],
}))

vi.mock('./relay-net', () => ({
  jsonOf: (text: string) => JSON.parse(text) as unknown,
  relayRequest: async (
    url: string,
    request: { method?: string; headers?: Record<string, string>; body?: string; pin?: string },
  ) => {
    const { origin, pathname } = new URL(url)
    const reply = (status: number, body: unknown = null) => ({
      status,
      header: (name: string) => (name === 'etag' ? '"42"' : null),
      text: JSON.stringify(body),
    })
    if (answers.failMain && origin === vectors.regions.main) {
      throw new Error('main relay unreachable')
    }
    if (pathname === '/v1') {
      return reply(200, { relay: 'kettu', protocol: 1, regions: [], features: answers.features })
    }
    if (pathname === '/v1/regions') {
      answers.regionRequests.push({ url, pin: request.pin })
      return reply(200, answers.signedList ?? vectors.regions.signed)
    }
    if (pathname === '/v1/ping') {
      answers.pings.push(origin)
      await answers.onPing?.(origin)
      return reply(204)
    }
    if (pathname === '/v1/reports' && request.method === 'POST') {
      answers.posted.push({ url, headers: request.headers ?? {}, body: JSON.parse(request.body!) })
      return reply(204)
    }
    return reply(404)
  },
}))

const { RemoteRegions } = await import('./relay-regions')

const MAIN = vectors.regions.main
const KEYS = { ...REGION_KEYS, [vectors.regions.key.id]: vectors.regions.key.publicKey }
const DEVICE = '0123456789abcdef0123456789abcdef'
const OTHER = 'fedcba9876543210fedcba9876543210'
const realSetTimeout = globalThis.setTimeout
const cleanups: (() => Promise<void> | void)[] = []

/** 在假时钟下使用真实定时器轮询条件，等待 WebCrypto 等异步线程池任务完成。 */
async function waitForCondition(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = vi.getRealSystemTime() + timeoutMs
  while (!check()) {
    if (vi.getRealSystemTime() >= deadline) break
    await new Promise((resolve) => realSetTimeout(resolve, 5))
  }
}

/** 在假时钟下交错让出事件循环与推进假定时器，确保异步验签与延迟探测均确定性完成。 */
async function settleWithFakeTimers<T>(
  promise: Promise<T>,
  stepMs = 500,
  timeoutMs = 10_000,
): Promise<T> {
  let settled = false
  const tracked = promise.finally(() => {
    settled = true
  })
  const deadline = vi.getRealSystemTime() + timeoutMs
  while (!settled) {
    if (vi.getRealSystemTime() >= deadline) {
      throw new Error('Timed out waiting for async work under fake timers')
    }
    await new Promise((resolve) => realSetTimeout(resolve, 5))
    await vi.advanceTimersByTimeAsync(stepMs)
  }
  return tracked
}
// The test key t1's private half, for lists the vectors do not hold.
const T1 = createPrivateKey({
  key: Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.from(vectors.regions.key.seed, 'base64url'),
  ]),
  format: 'der',
  type: 'pkcs8',
})

function signedList(
  serial: number,
  customRegions?: {
    id: string
    name: string
    names?: Record<string, string>
    country?: string
    url: string
    pin?: string
    state: 'active' | 'probe'
    penaltyMs?: number
  }[],
  stun: string[] = [],
) {
  const body = { v: 1, serial, issuedAt: 1763300000000, place: { country: 'CN', asn: 4134 } }
  const list = customRegions ?? [{ id: 'main', name: 'Global', url: MAIN, state: 'active' }]
  const payload = Buffer.from(JSON.stringify({ ...body, regions: list, stun })).toString(
    'base64url',
  )
  const text = Buffer.from(`${vectors.regions.context}${payload}`)
  return { key: 't1', payload, signature: sign(null, text, T1).toString('base64url') }
}

afterEach(async () => {
  vi.useRealTimers()
  answers.posted.length = 0
  answers.signedList = null
  answers.pingRtt = {}
  answers.pings.length = 0
  answers.onPing = null
  answers.failMain = false
  answers.regionRequests.length = 0
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function regions(options: {
  features: string[]
  relayToken: string | null
  device?: boolean
  selectedRegions?: readonly string[] | null
  hostId?: () => string | null
  hostLegRtt?: (url: string) => number | null
  measureHostLegs?: () => Promise<void>
  statusChanged?: () => void
  timesChanged?: (prefer: boolean) => void
  now?: () => number
}) {
  answers.features = options.features
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-region-rules-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const plans: (RelayRegion[] | null)[] = []
  let relayToken = options.relayToken
  const loaded = await RemoteRegions.load({
    userDataPath: dir,
    main: MAIN,
    app: 'desktop',
    keys: KEYS,
    device: options.device ?? false,
    accessToken: () => 'access-token',
    relayToken: () => relayToken,
    relayOn: () => true,
    plan: (plan) => plans.push(plan),
    hostChanged: () => {},
    timesChanged: (prefer) => options.timesChanged?.(prefer),
    ...(options.selectedRegions !== undefined ? { selectedRegions: options.selectedRegions } : {}),
    ...(options.hostId ? { hostId: options.hostId } : {}),
    ...(options.hostLegRtt ? { hostLegRtt: options.hostLegRtt } : {}),
    ...(options.measureHostLegs ? { measureHostLegs: options.measureHostLegs } : {}),
    ...(options.statusChanged ? { statusChanged: options.statusChanged } : {}),
    log: () => {},
    ...(options.now ? { now: options.now } : {}),
  })
  cleanups.push(() => loaded.stop())
  loaded.update()
  return { regions: loaded, plans, setRelayToken: (token: string | null) => (relayToken = token) }
}

describe('the remote host’s relay regions', () => {
  it('signs in by the region rules once it holds a relay token and the signed list', async () => {
    // 固定时钟，避免模拟瞬时 ping 跨越真实毫秒边界导致等权区域 RTT 排序抖动。
    const now = Date.now()
    const t = await regions({
      features: ['regions', 'relay-tokens'],
      relayToken: 'relay-token',
      now: () => now,
    })
    await expect.poll(() => t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'sh-1', 'hk-1'])
    expect(t.regions.allowed([MAIN, 'https://hk-1.relay.kettu.sh'])).toHaveLength(2)

    // The access token alone: the main relay alone, whatever the list and GET /v1 name.
    t.setRelayToken(null)
    t.regions.update()
    expect(t.plans.at(-1)).toEqual([{ id: 'main', url: MAIN }])
    expect(t.regions.allowed([MAIN, 'https://hk-1.relay.kettu.sh'])).toEqual([MAIN])
    expect(t.regions.ranked('any')).toBeNull()
    expect(t.regions.preferMessage()).toBeNull()
  })

  it('gives the access token to any relay named while the main relay takes no relay token', async () => {
    const t = await regions({ features: ['hosts'], relayToken: null })
    // Until the main relay said, the main relay alone.
    expect(t.plans[0]).toEqual([{ id: 'main', url: MAIN }])
    await expect.poll(() => t.regions.allowed([MAIN, 'https://hk.relay.kettu.sh'])).toHaveLength(2)
    expect(t.plans.at(-1)).toBeNull()
    expect(t.regions.offered).toBe(false)
  })

  it("keeps a device's preferred regions from a list that verifies, for 30 days", async () => {
    let now = Date.now()
    const t = await regions({
      features: ['regions', 'relay-tokens'],
      relayToken: 'relay-token',
      now: () => now,
    })
    await expect.poll(() => t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'sh-1', 'hk-1'])

    // A newer list the device holds; a region the rules refuse is never signed in to.
    await t.regions.preferred(DEVICE, {
      type: 'relay.prefer',
      regions: ['outside', 'sh-2'],
      list: vectors.regions.regionRules.signed,
    })
    expect(t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'sh-1', 'hk-1', 'sh-2'])
    expect(t.plans.at(-1)?.at(-1)?.pin).toBe(vectors.regions.list.regions[1]!.pin)

    // Neither a list that does not verify nor one older than the newest seen counts.
    await t.regions.preferred(OTHER, {
      type: 'relay.prefer',
      regions: ['hk-1'],
      list: vectors.regions.refused.badSignature,
    })
    await t.regions.preferred(OTHER, {
      type: 'relay.prefer',
      regions: ['hk-1'],
      list: vectors.regions.lowerSerial,
    })
    expect(t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'sh-1', 'hk-1', 'sh-2'])

    now += PREFERENCE_TTL_MS + 1
    await t.regions.preferred(OTHER, {
      type: 'relay.prefer',
      regions: ['main'],
      list: vectors.regions.regionRules.signed,
    })
    expect(t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'sh-1', 'hk-1'])
  })

  it('signs in to no region a device preferred from a list older than the newest seen', async () => {
    // 固定时钟，避免模拟瞬时 ping 跨越真实毫秒边界导致等权区域 RTT 排序抖动。
    const now = Date.now()
    const t = await regions({
      features: ['regions', 'relay-tokens'],
      relayToken: 'relay-token',
      now: () => now,
    })
    await expect.poll(() => t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'sh-1', 'hk-1'])
    await t.regions.preferred(DEVICE, {
      type: 'relay.prefer',
      regions: ['sh-2'],
      list: vectors.regions.regionRules.signed,
    })
    expect(t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'sh-1', 'hk-1', 'sh-2'])
    // Another device holds a newer list, in which sh-2 may be gone: the older choice waits for
    // the device to send it again from its own newer list.
    await t.regions.preferred(OTHER, { type: 'relay.prefer', regions: [], list: signedList(44) })
    expect(t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'sh-1', 'hk-1'])
  })

  it('preserves offline device preferences across unrelated serial bumps when still active in own list', async () => {
    const LA = 'https://la-1.relay.kettu.sh'
    const HK = 'https://hk-1.relay.kettu.sh'
    const GZ = 'https://203.0.113.8:7443'
    const SH = 'https://203.0.113.7:7443'
    const PIN_OLD = vectors.regions.list.regions[1]!.pin!
    const PIN_NEW = 'Q'.repeat(43)
    const now = Date.now()

    const list10 = signedList(10, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'la-1', name: 'Los Angeles', url: LA, state: 'active' },
      { id: 'hk-1', name: 'Hong Kong', url: HK, state: 'active' },
      { id: 'gz-1', name: 'Guangzhou', url: GZ, pin: PIN_OLD, state: 'active' },
      { id: 'sh-1', name: 'Shanghai', url: SH, pin: PIN_OLD, state: 'active' },
    ])
    answers.signedList = list10
    const t = await regions({
      features: ['regions', 'relay-tokens'],
      relayToken: 'relay-token',
      now: () => now,
    })
    await expect.poll(() => t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'la-1', 'hk-1'])

    // Offline phone prefers gz-1 (with old pin on serial 10).
    await t.regions.preferred(DEVICE, { type: 'relay.prefer', regions: ['gz-1'], list: list10 })
    expect(t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'la-1', 'hk-1', 'gz-1'])

    // Host refreshes to serial 11: unrelated node added and gz-1 rotated its certificate pin,
    // while sh-1 became a probe region.
    answers.signedList = signedList(11, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'la-1', name: 'Los Angeles', url: LA, state: 'active' },
      { id: 'hk-1', name: 'Hong Kong', url: HK, state: 'active' },
      { id: 'gz-1', name: 'Guangzhou', url: GZ, pin: PIN_NEW, state: 'active' },
      { id: 'sh-1', name: 'Shanghai', url: SH, pin: PIN_NEW, state: 'probe' },
      { id: 'tyo-1', name: 'Tokyo', url: 'https://tyo-1.relay.kettu.sh', state: 'active' },
    ])
    await t.regions.source.refresh()

    // gz-1 survives the serial bump and picks up the rotated pin from own.regions.
    const latest = t.plans.at(-1)!
    expect(latest.map((r) => r.id)).toEqual(['main', 'la-1', 'hk-1', 'gz-1'])
    expect(latest.find((r) => r.id === 'gz-1')?.pin).toBe(PIN_NEW)

    // activeRegions() returns verified active regions with pins only while relayToken is held.
    expect(t.regions.activeRegions().find((r) => r.id === 'gz-1')?.pin).toBe(PIN_NEW)
    expect(t.regions.activeRegions().some((r) => r.id === 'sh-1')).toBe(false)
    t.setRelayToken(null)
    expect(t.regions.activeRegions()).toEqual([])
  })

  it('refreshes the signed region list from cached pinned regional nodes when main is unreachable', async () => {
    const SH = 'https://203.0.113.7:7443'
    const PIN = vectors.regions.list.regions[1]!.pin!
    const now = Date.now()
    const list42 = signedList(42, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'sh-1', name: 'Shanghai', url: SH, pin: PIN, state: 'active' },
    ])
    answers.signedList = list42
    const t = await regions({
      features: ['regions', 'relay-tokens'],
      relayToken: 'relay-token',
      now: () => now,
    })
    await expect.poll(() => t.regions.source.list?.serial).toBe(42)

    // Now main becomes unreachable and serial bumps to 43 on the regional node.
    answers.failMain = true
    answers.regionRequests.length = 0
    answers.signedList = signedList(43, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'sh-1', name: 'Shanghai', url: SH, pin: PIN, state: 'active' },
      { id: 'hk-1', name: 'Hong Kong', url: 'https://hk-1.relay.kettu.sh', state: 'active' },
    ])
    await t.regions.source.refresh()
    expect(t.regions.source.list?.serial).toBe(43)
    expect(answers.regionRequests).toContainEqual({ url: `${SH}/v1/regions`, pin: PIN })
  })

  it('reports the day before once, with the relay token, to a main relay that takes reports', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'],
    })
    vi.setSystemTime(new Date(2026, 10, 14, 12))
    const t = await regions({
      features: ['regions', 'relay-tokens', 'reports'],
      relayToken: 'relay-token',
    })
    t.regions.hostMeasured({ id: 'main', url: MAIN }, 180)
    t.regions.hostConnected({ id: 'main', url: MAIN }, true)
    vi.setSystemTime(new Date(2026, 10, 15, 9))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(answers.posted).toHaveLength(1)
    expect(answers.posted[0]).toMatchObject({
      url: `${MAIN}/v1/reports`,
      headers: { authorization: 'Bearer relay-token' },
      body: {
        v: 1,
        day: '2026-11-14',
        app: 'desktop',
        regions: [{ id: 'main', rttMedian: 180, rttP90: 180, connects: 1, failures: 0 }],
      },
    })
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(answers.posted).toHaveLength(1)
  })

  it('does not count failed background RTT probes as connection failures in daily reports', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'],
    })
    vi.setSystemTime(new Date(2026, 10, 14, 12))
    const HK = 'https://hk-1.relay.kettu.sh'
    const SH = 'https://sh-1.relay.kettu.sh'
    answers.signedList = signedList(20, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'hk-1', name: 'Hong Kong', url: HK, state: 'active' },
      { id: 'sh-1', name: 'Shanghai', url: SH, state: 'active' },
    ])
    answers.onPing = (origin) => {
      if (origin === HK) throw new Error('probe timeout')
    }
    const t = await regions({
      features: ['regions', 'relay-tokens', 'reports'],
      relayToken: 'relay-token',
      device: true,
    })
    await waitForCondition(() => t.regions.source.list !== null)
    await vi.advanceTimersByTimeAsync(2_000)

    // Real dial failure on sh-1 counts, while failed RTT probe on hk-1 does not.
    t.regions.dialed(SH, 'unreachable')
    t.regions.dialed(MAIN, 'joined')

    vi.setSystemTime(new Date(2026, 10, 15, 9))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(answers.posted).toHaveLength(1)
    const body = answers.posted[0]!.body as {
      regions: { id: string; connects: number; failures: number }[]
    }
    expect(body.regions.find((r) => r.id === 'hk-1')).toBeUndefined()
    expect(body.regions.find((r) => r.id === 'sh-1')).toMatchObject({ connects: 0, failures: 1 })
    expect(body.regions.find((r) => r.id === 'main')).toMatchObject({ connects: 1, failures: 0 })
  })

  it('sends no report without a relay token', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'],
    })
    vi.setSystemTime(new Date(2026, 10, 14, 12))
    const t = await regions({ features: ['regions', 'relay-tokens', 'reports'], relayToken: null })
    t.regions.hostMeasured({ id: 'main', url: MAIN }, 180)
    vi.setSystemTime(new Date(2026, 10, 15, 9))
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
    expect(answers.posted).toEqual([])
  })

  it('measures all regions in host-only (daemon) mode, replans by RTT, supports manual selection, and reports standby regions', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(new Date(2026, 10, 28, 12))

    const LA = 'https://la-1.relay.kettu.sh'
    const HK = 'https://hk-1.relay.kettu.sh'
    const GZ = 'https://gz-1.relay.kettu.sh'
    const SH = 'https://sh-1.relay.kettu.sh'
    const PROBE = 'https://probe-1.relay.kettu.sh'
    answers.signedList = signedList(10, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      {
        id: 'la-1',
        name: 'Los Angeles',
        names: { en: 'Los Angeles', 'zh-CN': '洛杉矶' },
        url: LA,
        state: 'active',
      },
      {
        id: 'hk-1',
        name: 'Hong Kong',
        names: { en: 'Hong Kong', 'zh-CN': '香港' },
        url: HK,
        state: 'active',
      },
      {
        id: 'gz-1',
        name: 'Guangzhou',
        names: { en: 'Guangzhou', 'zh-CN': '广州' },
        url: GZ,
        state: 'active',
      },
      {
        id: 'sh-1',
        name: 'Shanghai',
        names: { en: 'Shanghai', 'zh-CN': '上海' },
        url: SH,
        state: 'active',
      },
      { id: 'probe-1', name: 'Probe', url: PROBE, state: 'probe' },
    ])

    const simulatedRtt: Record<string, number> = {
      [MAIN]: 220,
      [LA]: 210,
      [HK]: 150,
      [GZ]: 28,
      [SH]: 36,
      [PROBE]: 10,
    }
    answers.onPing = (origin) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, simulatedRtt[origin] ?? 50)
      })

    let statusChanges = 0
    const t = await regions({
      features: ['regions', 'relay-tokens'],
      relayToken: 'relay-token',
      device: false,
      statusChanged: () => {
        statusChanges++
      },
    })

    // 等待签名区域清单的异步 WebCrypto 验签完成，再推进假时钟使并发 RTT 探测确定性结算。
    await waitForCondition(() => t.regions.source.list !== null)
    expect(t.regions.source.list).not.toBeNull()
    await vi.advanceTimersByTimeAsync(1_000)

    // Host probes regions even when device === false and replans to the lowest-RTT active regions.
    expect(t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'gz-1', 'sh-1'])
    expect(statusChanges).toBeGreaterThan(0)

    // availableRegions merges live connected states/RTTs with standby regions and omits probes.
    const available = t.regions.availableRegions(
      [
        { id: 'main', url: MAIN, connection: { state: 'connected' }, rtt: 224 },
        { id: 'gz-1', url: GZ, name: 'Guangzhou', connection: { state: 'connected' }, rtt: 30 },
        { id: 'sh-1', url: SH, name: 'Shanghai', connection: { state: 'connecting' } },
      ],
      [
        { id: 'main', url: MAIN, hostRtt: 224 },
        { id: 'gz-1', url: GZ, hostRtt: 30 },
      ],
    )
    expect(available.map((r) => ({ id: r.id, state: r.connection.state, rtt: r.rtt }))).toEqual([
      { id: 'main', state: 'connected', rtt: 224 },
      { id: 'la-1', state: 'standby', rtt: 210 },
      { id: 'hk-1', state: 'standby', rtt: 150 },
      { id: 'gz-1', state: 'connected', rtt: 30 },
      { id: 'sh-1', state: 'connecting', rtt: 36 },
    ])
    expect(available.find((r) => r.id === 'gz-1')?.names).toEqual({
      en: 'Guangzhou',
      'zh-CN': '广州',
    })

    // Legacy manual selection is ignored so host planning stays automatic and never fights clients.
    t.regions.setSelectedRegions(['hk-1'])
    expect(t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'gz-1', 'sh-1'])

    t.regions.setSelectedRegions(null)
    expect(t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'gz-1', 'sh-1'])

    // measureNow forces a fresh measurement pass and replans when latencies shift.
    simulatedRtt[HK] = 15
    simulatedRtt[GZ] = 120
    const beforeStatus = statusChanges
    await settleWithFakeTimers(t.regions.measureNow())
    expect(statusChanges).toBeGreaterThan(beforeStatus)
    expect(t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'hk-1', 'sh-1'])
  })

  it('keeps officialNodes and availableRegions RTTs identical on the same host and refreshes both on speed tests', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(new Date(2026, 10, 28, 12))

    const GZ = 'https://gz-1.relay.kettu.sh'
    const SH = 'https://sh-1.relay.kettu.sh'
    const HK = 'https://hk-1.relay.kettu.sh'
    answers.signedList = signedList(12, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'gz-1', name: 'Guangzhou', url: GZ, state: 'active' },
      { id: 'sh-1', name: 'Shanghai', url: SH, state: 'active' },
      { id: 'hk-1', name: 'Hong Kong', url: HK, state: 'active' },
    ])

    // Simulate a cold startup HTTP spike on MAIN (806 ms) while the live control socket measures 154 ms.
    const httpRtt: Record<string, number> = {
      [MAIN]: 806,
      [GZ]: 27,
      [SH]: 15,
      [HK]: 158,
    }
    const liveLegRtt = new Map<string, number>([
      [MAIN, 154],
      [GZ, 26],
    ])
    answers.onPing = (origin) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, httpRtt[origin] ?? 50)
      })

    let statusChanges = 0
    let hostLegMeasures = 0
    const t = await regions({
      features: ['regions', 'relay-tokens'],
      relayToken: 'relay-token',
      device: true,
      hostLegRtt: (url) => liveLegRtt.get(url) ?? null,
      measureHostLegs: async () => {
        hostLegMeasures++
        // Fresh control-socket probe reflects updated live latencies.
        liveLegRtt.set(MAIN, httpRtt[MAIN]!)
        liveLegRtt.set(GZ, httpRtt[GZ]!)
      },
      statusChanged: () => {
        statusChanges++
      },
    })

    await waitForCondition(() => t.regions.source.list !== null)
    await vi.advanceTimersByTimeAsync(2_000)

    const connectedStatus = () => [
      {
        id: 'main',
        url: MAIN,
        connection: { state: 'connected' as const },
        rtt: liveLegRtt.get(MAIN) ?? null,
      },
      {
        id: 'gz-1',
        url: GZ,
        name: 'Guangzhou',
        connection: { state: 'connected' as const },
        rtt: liveLegRtt.get(GZ) ?? null,
      },
      // Retrying control keeps a stale status.rtt; both views must fall back to probed HTTP RTT instead.
      {
        id: 'sh-1',
        url: SH,
        name: 'Shanghai',
        connection: { state: 'retrying' as const, error: 'unreachable' as const },
        rtt: 999,
      },
    ]
    const connectedLegs = () => [
      { id: 'main', url: MAIN, hostRtt: liveLegRtt.get(MAIN) ?? null },
      { id: 'gz-1', url: GZ, name: 'Guangzhou', hostRtt: liveLegRtt.get(GZ) ?? null },
    ]

    const officialBefore = t.regions.officialNodes()
    const availableBefore = t.regions.availableRegions(connectedStatus(), connectedLegs())

    // officialNodes 按实测 RTT 升序排列，且每个节点的 RTT 与 availableRegions 完全一致。
    expect(officialBefore.map((r) => [r.id, r.rtt])).toEqual([
      ['sh-1', 15],
      ['gz-1', 26],
      ['main', 154],
      ['hk-1', 158],
    ])
    expect(new Map(availableBefore.map((r) => [r.id, r.rtt]))).toEqual(
      new Map(officialBefore.map((r) => [r.id, r.rtt])),
    )

    // 传入使用中集合时，使用中节点优先置顶，其余按实测 RTT 升序。
    expect(t.regions.officialNodes(new Set([HK])).map((r) => [r.id, r.rtt])).toEqual([
      ['hk-1', 158],
      ['sh-1', 15],
      ['gz-1', 26],
      ['main', 154],
    ])

    // Speed test from Remote access (measureNow) re-probes host control sockets and replans.
    httpRtt[MAIN] = 112
    httpRtt[GZ] = 190
    httpRtt[HK] = 12
    const statusBeforeNow = statusChanges
    await settleWithFakeTimers(t.regions.measureNow())

    expect(hostLegMeasures).toBe(1)
    expect(statusChanges).toBeGreaterThan(statusBeforeNow)
    expect(t.plans.at(-1)?.map((r) => r.id)).toEqual(['main', 'hk-1', 'sh-1'])
    expect(t.regions.officialNodes().map((r) => [r.id, r.rtt])).toEqual([
      ['hk-1', 12],
      ['sh-1', 15],
      ['main', 112],
      ['gz-1', 190],
    ])
    expect(
      new Map(
        t.regions.availableRegions(connectedStatus(), connectedLegs()).map((r) => [r.id, r.rtt]),
      ),
    ).toEqual(new Map(t.regions.officialNodes().map((r) => [r.id, r.rtt])))

    // Speed test from Computers (measureClientRelays) also re-probes host control sockets and refreshes status.
    httpRtt[MAIN] = 88
    httpRtt[GZ] = 22
    const statusBeforeClient = statusChanges
    await settleWithFakeTimers(t.regions.measureClientRelays())

    expect(hostLegMeasures).toBe(2)
    expect(statusChanges).toBeGreaterThan(statusBeforeClient)
    expect(t.regions.officialNodes().map((r) => [r.id, r.rtt])).toEqual([
      ['hk-1', 12],
      ['sh-1', 15],
      ['gz-1', 22],
      ['main', 88],
    ])
    expect(
      new Map(
        t.regions.availableRegions(connectedStatus(), connectedLegs()).map((r) => [r.id, r.rtt]),
      ),
    ).toEqual(new Map(t.regions.officialNodes().map((r) => [r.id, r.rtt])))
  })

  it('recognizes cross-region bare-IP official nodes from host-forwarded relay.regions and updates metadata on refresh', async () => {
    const LA = 'https://la-1.relay.kettu.sh'
    const GZ = 'https://203.0.113.8:7443'
    const PIN = vectors.regions.list.regions[1]!.pin!

    // Local client list (overseas/proxy) does not include the mainland bare-IP Guangzhou node.
    answers.signedList = signedList(20, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'la-1', name: 'Los Angeles', url: LA, state: 'active' },
    ])
    const t = await regions({
      features: ['regions', 'relay-tokens'],
      relayToken: 'relay-token',
      device: true,
    })
    await expect.poll(() => t.regions.source.list?.serial).toBe(20)
    expect(t.regions.isOfficialUrl(GZ)).toBe(false)
    expect(t.regions.regionName(GZ)).toBeNull()
    expect(t.regions.regionNames(GZ)).toBeNull()

    // Remote host forwards a verified list containing the bare-IP Guangzhou node.
    const hostForwarded = signedList(20, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      {
        id: 'gz-1',
        name: 'Guangzhou',
        names: { en: 'Guangzhou', 'zh-CN': '广州' },
        url: GZ,
        pin: PIN,
        state: 'active',
      },
    ])
    await t.regions.hostRegions(DEVICE, {
      type: 'relay.regions',
      list: hostForwarded,
      regions: [{ id: 'gz-1', rtt: 18 }],
    })

    expect(t.regions.isOfficialUrl(GZ)).toBe(true)
    expect(t.regions.isOfficialUrl('https://own.example.com')).toBe(false)
    expect(t.regions.regionId(GZ)).toBe('gz-1')
    expect(t.regions.regionName(GZ)).toBe('Guangzhou')
    expect(t.regions.regionNames(GZ)).toEqual({ en: 'Guangzhou', 'zh-CN': '广州' })

    // Local list refreshes to serial 21 with updated names for gz-1.
    answers.signedList = signedList(21, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      {
        id: 'gz-1',
        name: 'Guangzhou CN',
        names: { en: 'Guangzhou CN', 'zh-CN': '广州一区' },
        url: GZ,
        pin: PIN,
        state: 'active',
      },
    ])
    await t.regions.source.refresh()
    expect(t.regions.regionName(GZ)).toBe('Guangzhou CN')
    expect(t.regions.regionNames(GZ)).toEqual({ en: 'Guangzhou CN', 'zh-CN': '广州一区' })
  })

  it('refreshes the cached signed region list before probing on manual measureNow and measureClientRelays and sorts unmeasured nodes last', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(new Date(2026, 10, 28, 12))

    const US1 = 'https://us-1.relay.kettu.sh'
    const SH = 'https://sh-1.relay.kettu.sh'
    const GZ = 'https://gz-1.relay.kettu.sh'
    const BJ = 'https://bj-1.relay.kettu.sh'

    // 初始缓存模拟海外代理下发清单（含美西与上海，缺少广州）。
    answers.signedList = signedList(30, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'us-1', name: 'Los Angeles', url: US1, state: 'active' },
      { id: 'sh-1', name: 'Shanghai', url: SH, state: 'active' },
    ])
    const simulatedRtt: Record<string, number | 'fail'> = {
      [MAIN]: 156,
      [US1]: 148,
      [SH]: 16,
      [GZ]: 24,
      [BJ]: 'fail',
    }
    answers.onPing = (origin) => {
      const value = simulatedRtt[origin]
      if (value === 'fail') return Promise.reject(new Error('timeout'))
      return new Promise<void>((resolve) => {
        setTimeout(resolve, value ?? 50)
      })
    }

    const t = await regions({
      features: ['regions', 'relay-tokens'],
      relayToken: 'relay-token',
      device: true,
    })
    await waitForCondition(() => t.regions.source.list?.serial === 30)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(t.regions.officialNodes().map((n) => [n.id, n.rtt])).toEqual([
      ['sh-1', 16],
      ['us-1', 148],
      ['main', 156],
    ])

    // 关闭代理后，手动调用 measureClientRelays 即使已有本地清单，也必须先刷新区域清单再对新节点测速。
    answers.regionRequests.length = 0
    answers.pings.length = 0
    answers.signedList = signedList(31, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'bj-1', name: 'Beijing', url: BJ, state: 'active' },
      { id: 'gz-1', name: 'Guangzhou', url: GZ, state: 'active' },
      { id: 'sh-1', name: 'Shanghai', url: SH, state: 'active' },
    ])
    await settleWithFakeTimers(t.regions.measureClientRelays())

    expect(answers.regionRequests.length).toBeGreaterThanOrEqual(1)
    expect(t.regions.source.list?.serial).toBe(31)
    expect(answers.pings).toContain(GZ)
    // 排序：已测按 RTT 升序（上海 16 -> 广州 24 -> 主节点 156），未测/失败节点北京置后。
    expect(t.regions.officialNodes().map((n) => [n.id, n.rtt])).toEqual([
      ['sh-1', 16],
      ['gz-1', 24],
      ['main', 156],
      ['bj-1', null],
    ])
    // 传入使用中节点时，即使未测速也必须排在第一位。
    expect(t.regions.officialNodes(new Set([BJ])).map((n) => n.id)).toEqual([
      'bj-1',
      'sh-1',
      'gz-1',
      'main',
    ])

    // 再次通过 measureNow 手动重测：同样强制先刷新区域清单再测速。
    answers.regionRequests.length = 0
    answers.pings.length = 0
    simulatedRtt[BJ] = 11
    answers.signedList = signedList(32, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'bj-1', name: 'Beijing', url: BJ, state: 'active' },
      { id: 'gz-1', name: 'Guangzhou', url: GZ, state: 'active' },
    ])
    await settleWithFakeTimers(t.regions.measureNow())

    expect(answers.regionRequests.length).toBeGreaterThanOrEqual(1)
    expect(t.regions.source.list?.serial).toBe(32)
    expect(t.regions.officialNodes().map((n) => [n.id, n.rtt])).toEqual([
      ['bj-1', 11],
      ['gz-1', 24],
      ['main', 156],
    ])
  })

  it('propagates penaltyMs, steers relay.prefer away from repeatedly failing nodes, and plans cross-country backup with hostId', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(new Date(2026, 11, 11, 12))

    const SH = 'https://sh-1.relay.kettu.sh'
    const GZ = 'https://gz-1.relay.kettu.sh'
    const BJ = 'https://bj-1.relay.kettu.sh'
    const JP = 'https://jp-1.relay.kettu.sh'
    answers.signedList = signedList(50, [
      { id: 'main', name: 'Global', url: MAIN, state: 'active' },
      { id: 'sh-1', name: 'Shanghai', country: 'CN', url: SH, state: 'active', penaltyMs: 400 },
      { id: 'gz-1', name: 'Guangzhou', country: 'CN', url: GZ, state: 'active' },
      { id: 'bj-1', name: 'Beijing', country: 'CN', url: BJ, state: 'active' },
      { id: 'jp-1', name: 'Tokyo', country: 'JP', url: JP, state: 'active' },
    ])
    const simulatedRtt: Record<string, number> = {
      [MAIN]: 200,
      [SH]: 15,
      [GZ]: 25,
      [BJ]: 35,
      [JP]: 80,
    }
    answers.onPing = (origin) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, simulatedRtt[origin] ?? 50)
      })

    const preferNotifications: boolean[] = []
    const t = await regions({
      features: ['regions', 'relay-tokens'],
      relayToken: 'relay-token',
      device: true,
      hostId: () => 'eh7ddx5bksrgcytl7bkai36se4',
      timesChanged: (prefer) => preferNotifications.push(prefer),
    })
    await waitForCondition(() => t.regions.source.list?.serial === 50)
    await vi.advanceTimersByTimeAsync(2_000)

    // Host plan signs into main, 2 low-penalty domestic nodes (gz-1, bj-1) skipping sh-1 (penaltyMs=400),
    // and 1 cross-country backup (jp-1).
    const planIds = t.plans.at(-1)?.map((r) => r.id) ?? []
    expect(planIds[0]).toBe('main')
    expect(planIds.slice(1, 3).sort()).toEqual(['bj-1', 'gz-1'])
    expect(planIds[3]).toBe('jp-1')
    expect(planIds).not.toContain('sh-1')

    // activeRegions exposes penaltyMs and ranks gz-1/bj-1/jp-1 ahead of heavily penalized sh-1.
    expect(t.regions.regionPenalty(SH)).toBe(400)
    expect(t.regions.activeRegions().find((r) => r.id === 'sh-1')?.penaltyMs).toBe(400)
    expect(t.regions.preferMessage()?.regions).toEqual(['gz-1', 'bj-1'])

    // Two drops on gz-1 enter repeated-failure cooldown, exclude gz-1 from preferMessage(),
    // and push timesChanged(true) so connected hosts learn the updated preference.
    preferNotifications.length = 0
    t.regions.failed(GZ)
    t.regions.failed(GZ)
    expect(t.regions.preferMessage()?.regions).toEqual(['bj-1', 'jp-1'])
    expect(preferNotifications).toContain(true)
    // Cooling-down gz-1 sorts after healthy regions in activeRegions().
    const activeIds = t.regions.activeRegions().map((r) => r.id)
    expect(activeIds.indexOf('jp-1')).toBeLessThan(activeIds.indexOf('gz-1'))
  })

  it('logs stale device region lists at info without emitting a verification warning or replacing preference', async () => {
    const fakeMain = 'https://relay.example.test'
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
    const keys = { k1: rawPub.toString('base64url') }
    const makeSigned = (
      serial: number,
      listRegions: { id: string; name: string; country?: string; url: string; state: 'active' }[],
    ) => {
      const payload = Buffer.from(
        JSON.stringify({
          v: 1,
          serial,
          issuedAt: 1_770_000_000 + serial,
          place: { country: 'US', asn: 64512 },
          regions: listRegions,
        }),
      ).toString('base64url')
      const signature = sign(null, Buffer.from(`kettu-regions/1\n${payload}`), privateKey).toString(
        'base64url',
      )
      return { key: 'k1', payload, signature }
    }

    const baseRegions = [
      { id: 'main', name: 'Main', country: 'US', url: fakeMain, state: 'active' as const },
      {
        id: 'us-1',
        name: 'US West',
        country: 'US',
        url: 'https://us-1.relay.example.test',
        state: 'active' as const,
      },
      {
        id: 'us-2',
        name: 'US East',
        country: 'US',
        url: 'https://us-2.relay.example.test',
        state: 'active' as const,
      },
      {
        id: 'sg-1',
        name: 'Singapore',
        country: 'SG',
        url: 'https://sg-1.relay.example.test',
        state: 'active' as const,
      },
      {
        id: 'hk-1',
        name: 'Hong Kong',
        country: 'HK',
        url: 'https://hk-1.relay.example.test',
        state: 'active' as const,
      },
    ]
    const list18 = makeSigned(18, baseRegions)
    const list20 = makeSigned(20, baseRegions)
    const badSig = { ...list20, signature: 'A'.repeat(86) }

    answers.features = ['regions', 'relay-tokens']
    answers.signedList = list20
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-region-stale-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const plans: (RelayRegion[] | null)[] = []
    const logs: { level: string; message: string }[] = []
    const now = Date.now()
    const loaded = await RemoteRegions.load({
      userDataPath: dir,
      main: fakeMain,
      app: 'desktop',
      keys,
      device: false,
      accessToken: () => 'access-token',
      relayToken: () => 'relay-token',
      relayOn: () => true,
      plan: (plan) => plans.push(plan),
      hostChanged: () => {},
      timesChanged: () => {},
      log: (level, message) => logs.push({ level, message }),
      now: () => now,
    })
    cleanups.push(() => loaded.stop())
    loaded.update()
    await expect.poll(() => loaded.source.list?.serial).toBe(20)

    // Adopt a fresh preference first so we can verify a stale list leaves it untouched.
    await loaded.preferred(DEVICE, { type: 'relay.prefer', regions: ['hk-1'], list: list20 })
    expect(plans.at(-1)?.map((r) => r.id)).toContain('hk-1')

    logs.length = 0
    await loaded.preferred(DEVICE, { type: 'relay.prefer', regions: ['sg-1'], list: list18 })
    expect(plans.at(-1)?.map((r) => r.id)).toContain('hk-1')
    expect(logs.some((entry) => entry.level === 'warn')).toBe(false)
    expect(
      logs.some(
        (entry) =>
          entry.level === 'info' &&
          entry.message.includes('stale') &&
          entry.message.includes('18') &&
          entry.message.includes('20'),
      ),
    ).toBe(true)

    // A genuinely bad signature still warns as before.
    logs.length = 0
    await loaded.preferred(OTHER, { type: 'relay.prefer', regions: ['hk-1'], list: badSig })
    expect(
      logs.some(
        (entry) =>
          entry.level === 'warn' &&
          entry.message === `Device ${OTHER} sent a region list that does not verify`,
      ),
    ).toBe(true)
  })

  it('exposes verified STUN servers when relayOn is false, blocks them in Local Mode, and verifies peer-forwarded lists offline', async () => {
    const stunServers = ['stun-a.kettu.sh:3478', 'stun-b.kettu.sh:3478']
    const list30 = signedList(30, undefined, stunServers)
    answers.features = ['regions', 'relay-tokens']
    answers.signedList = list30

    const dir1 = mkdtempSync(path.join(os.tmpdir(), 'kettu-region-stun-'))
    cleanups.push(() => rmSync(dir1, { recursive: true, force: true }))
    let cloudAllowed = true
    const relayOffClient = await RemoteRegions.load({
      userDataPath: dir1,
      main: MAIN,
      app: 'desktop',
      keys: KEYS,
      device: false,
      cloudAllowed: () => cloudAllowed,
      accessToken: () => 'access-token',
      relayToken: () => 'relay-token',
      relayOn: () => false,
      plan: () => {},
      hostChanged: () => {},
      timesChanged: () => {},
      log: () => {},
    })
    cleanups.push(() => relayOffClient.stop())
    relayOffClient.update()

    // Official relay is off (`relayOn === false`), yet cloud is allowed so verified STUNs are exposed.
    await expect.poll(() => relayOffClient.stun()).toEqual(stunServers)
    expect(relayOffClient.signedList()).toEqual(list30)

    // Switching to Local Mode (`cloudAllowed === false`) immediately suppresses cloud STUNs and signedList.
    cloudAllowed = false
    relayOffClient.update()
    expect(relayOffClient.stun()).toEqual([])
    expect(relayOffClient.signedList()).toBeNull()
    expect(await relayOffClient.ingestSignedList(signedList(31, undefined, stunServers))).toBe(
      false,
    )

    // Cold unauthenticated daemon (`accessToken === null`, `relayToken === null`) makes zero cloud
    // requests and verifies a peer-forwarded SignedRegionList offline via Ed25519.
    answers.regionRequests.length = 0
    const dir2 = mkdtempSync(path.join(os.tmpdir(), 'kettu-region-cold-'))
    cleanups.push(() => rmSync(dir2, { recursive: true, force: true }))
    const coldDaemon = await RemoteRegions.load({
      userDataPath: dir2,
      main: MAIN,
      app: 'daemon',
      keys: KEYS,
      device: false,
      cloudAllowed: () => true,
      accessToken: () => null,
      relayToken: () => null,
      relayOn: () => false,
      plan: () => {},
      hostChanged: () => {},
      timesChanged: () => {},
      log: () => {},
    })
    cleanups.push(() => coldDaemon.stop())
    coldDaemon.update()

    expect(coldDaemon.stun()).toEqual([])
    expect(answers.regionRequests).toHaveLength(0)

    // Tampered signature is rejected offline.
    const tampered = { ...list30, signature: 'A'.repeat(86) }
    expect(await coldDaemon.ingestSignedList(tampered)).toBe(false)
    expect(coldDaemon.stun()).toEqual([])

    // Authentic signed list verifies offline and populates STUN servers with zero HTTP requests.
    expect(await coldDaemon.ingestSignedList(list30)).toBe(true)
    expect(coldDaemon.stun()).toEqual(stunServers)
    expect(answers.regionRequests).toHaveLength(0)
  })
})
